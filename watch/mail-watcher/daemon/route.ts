// The daemon's local route (PRJ-540): the registration surface the
// watcher tools in opencode sessions proxy to. The daemon binds
// loopback only, and the route is unauthenticated: loopback is every
// local uid, not one user, so any process on the host can register,
// list, and forget watches for any session id, and a watch's note
// rides the mail verbatim — free text into any session's mail. This
// serves a single-operator host, where the operator's own processes
// are the whole uid set; the day a second uid appears on that host,
// the route needs a token before it serves them. It carries no
// credentials in either direction: the forge and source tokens live in
// the daemon's own environment and are never part of any request or
// answer here. A caller names the session it acts for (the session id
// the tool context carries); the route is id-addressable, exactly as
// the host's wake schedule is.
//
// The five routes map one to one onto the watcher tools' needs:
//
// - POST /register {sessionID, kind, repo, ref, note}  → the kernel's
//   register outcome (claimed / existing / registered), or a named
//   error — the same error text the kernel throws, surfaced by the tool.
// - POST /forget {sessionID, id}                       → {ok, id}.
// - POST /wait-reviews {sessionID, kind, prs}          → {ok, prs: [the
//   per-PR wait outcomes]} — the kernel's batched wait arm, answered
//   immediately, per PR (PRJ-403).
// - GET  /list?session=<id>                            → the session's
//   stamp rows, raw; the tool renders them.
// - GET  /state?repo=<owner/name>                      → the projection's
//   board answer, raw; the tool wraps it.
//
// The route is transport only: every rule (claim groups, owner checks,
// the stamp discipline, the batched wait's per-PR outcomes) stays in the
// kernel this file calls.

import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "../kernel.ts";
import type {
  RegisterOutcome,
  StampRow,
  WaitBatchRequest,
  WaitEntryOutcome,
} from "../kernel.ts";

export type RouteDeps = {
  register: (
    req: Record<string, unknown>,
    caller: string,
  ) => Promise<RegisterOutcome>;
  forget: (id: string, caller: string) => Promise<void>;
  waitReviews: (
    req: WaitBatchRequest,
    caller: string,
  ) => Promise<WaitEntryOutcome[]>;
  stampsOf: (sessionID: string) => Promise<StampRow[] | null | undefined>;
  stateOf: (repo: string | null) => Promise<unknown>;
};

export type RouteServer = {
  url: string;
  port: number;
  /** The node server itself; a test attaches its request capture here. */
  server: http.Server;
  close: () => Promise<void>;
};

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
};

// The POST body's record: an empty body is an empty record; anything
// else must parse to a JSON record.
const bodyOf = async (
  request: IncomingMessage,
): Promise<Record<string, unknown>> => {
  const text = await readBody(request);
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("the request body is not JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the request body is not a JSON record");
  }
  return parsed as Record<string, unknown>;
};

// The route's start: binds the loopback address (never a wildcard —
// the registration surface is for the host's own processes, and a
// route that answered off-host would serve it to the network) and
// resolves once listening, so a caller knows the url is live.
export const startRoute = ({
  host = "127.0.0.1",
  port,
  register,
  forget,
  waitReviews,
  stampsOf,
  stateOf,
}: RouteDeps & { host?: string; port: number }): Promise<RouteServer> =>
  new Promise((resolve, reject) => {
    // Pre-ruling surface, still on its raw server. Pending the hono
    // conversion, which is undecided for this file.
    // oxlint-disable-next-line no-restricted-properties
    const inner = http.createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", `http://127.0.0.1`);
      const deps = { register, forget, waitReviews, stampsOf, stateOf };
      try {
        await routeRequest(deps, request, response, url);
      } catch (error) {
        // A domain error (a bad kind, a claimed watch, a stamp write
        // that failed) is the caller's to see: the kernel's own error
        // text, unchanged. Anything else is the same answer — the route
        // never leaks a stack, and it has no credential to leak.
        json(response, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    inner.on("error", reject);
    inner.listen(port, host, () => {
      const address = inner.address();
      const bound =
        typeof address === "object" && address !== null ? address.port : port;
      resolve({
        url: `http://${host}:${bound}`,
        port: bound,
        server: inner,
        close: () =>
          new Promise<void>((done) => {
            inner.close(() => done());
          }),
      });
    });
  });

type Incoming = IncomingMessage & { method?: string };

// One request's route: the three register-family posts, the two reads,
// and the 404 for anything else.
const routeRequest = async (
  deps: RouteDeps,
  request: Incoming,
  response: ServerResponse,
  url: URL,
): Promise<void> => {
  if (
    request.method === "POST" &&
    (url.pathname === "/register" ||
      url.pathname === "/forget" ||
      url.pathname === "/wait-reviews")
  ) {
    await registerOrForget(deps, request, response, url);
    return;
  }
  if (request.method === "GET" && url.pathname === "/list") {
    await listStamps(deps, response, url);
    return;
  }
  if (request.method === "GET" && url.pathname === "/state") {
    await readState(deps, response, url);
    return;
  }
  json(response, 404, {
    error: `no route ${request.method} ${url.pathname}`,
  });
};

// The body is read exactly once per request: the stream does not
// replay.
const registerOrForget = async (
  deps: RouteDeps,
  request: Incoming,
  response: ServerResponse,
  url: URL,
): Promise<void> => {
  const body = await bodyOf(request);
  const sessionID =
    typeof body.sessionID === "string" ? body.sessionID.trim() : "";
  if (!sessionID) {
    json(response, 400, {
      error: `the ${url.pathname.slice(1)} request carries no session id`,
    });
    return;
  }
  if (url.pathname === "/register") {
    const outcome = await deps.register(body, sessionID);
    json(response, 200, outcome);
    return;
  }
  if (url.pathname === "/wait-reviews") {
    if (!Array.isArray(body.prs)) {
      json(response, 400, {
        error: "the wait-reviews request carries no prs batch",
      });
      return;
    }
    const prs = await deps.waitReviews(body as WaitBatchRequest, sessionID);
    json(response, 200, { ok: true, prs });
    return;
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) {
    json(response, 400, {
      error: "the forget request carries no watch id",
    });
    return;
  }
  await deps.forget(id, sessionID);
  json(response, 200, { ok: true, id });
};

const listStamps = async (
  deps: RouteDeps,
  response: ServerResponse,
  url: URL,
): Promise<void> => {
  const sessionID = url.searchParams.get("session")?.trim() ?? "";
  if (!sessionID) {
    json(response, 400, {
      error: "the list request carries no session id",
    });
    return;
  }
  const rows = await deps.stampsOf(sessionID);
  json(response, 200, { ok: true, rows: rows ?? [] });
};

const readState = async (
  deps: RouteDeps,
  response: ServerResponse,
  url: URL,
): Promise<void> => {
  const repo = url.searchParams.get("repo")?.trim() ?? "";
  const board = await deps.stateOf(repo || null);
  if (isRecord(board) && typeof board.unavailable === "string") {
    json(response, 200, { ok: false, error: board.unavailable });
    return;
  }
  json(response, 200, {
    ok: true,
    ...(repo ? { repo } : {}),
    ...board,
  });
};
