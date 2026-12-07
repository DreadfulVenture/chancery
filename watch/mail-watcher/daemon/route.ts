// The daemon's local route (PRJ-540): the registration surface the
// watcher tools in opencode sessions proxy to. The daemon binds
// loopback only, and the route is unauthenticated: loopback is every
// local uid, not one user, so any process on the host can register,
// list, and forget watches for any session id, and a watch's note
// rides the mail verbatim — free text into any session's mail. This
// serves a single-operator host, where the operator's own processes
// are the whole uid set; the day a second uid appears on that host,
// the route needs a token before it serves them. It carries no
// credentials in either direction: the Forgejo and source tokens live in
// the daemon's own environment and are never part of any request or
// answer here. A caller names the session it acts for (the session id
// the tool context carries); the route is id-addressable, exactly as
// the host's wake schedule is.
//
// The seven routes map one to one onto the watcher tools' needs:
//
// - POST /register {sessionID, kind, repo, ref, note}  → the kernel's
//   register outcome (claimed / existing / registered), or a named
//   error — the same error text the kernel throws, surfaced by the tool.
// - POST /forget {sessionID, id}                       → {ok, id}.
// - POST /wait-reviews {sessionID, kind, prs}          → {ok, prs: [the
//   per-PR wait outcomes]} — the kernel's batched wait arm, answered
//   immediately, per PR (PRJ-403).
// - POST /emit {sessionID, type, repo, pr, url, sinks,
//   targetSession?}                                    → the event
//   ingest's outcome (the probe slice): the buffer row's id and the
//   per-sink outcomes — the validation lives in the ingest arm, this
//   leg is transport, as everywhere else here.
// - GET  /list?session=<id>                            → the session's
//   stamp rows, raw; the tool renders them.
// - GET  /state?repo=<owner/name>                      → the projection's
//   board answer, raw; the tool wraps it.
// - GET  /events?repo=&session=&limit=                 → the emitted-event
//   buffer's recent rows, raw, newest first; the tool and the future UI
//   read these.
//
// The route is transport only: every rule (claim groups, owner checks,
// the stamp discipline, the batched wait's per-PR outcomes) stays in the
// kernel this file calls. The HTTP surface is a hono app served through
// the node adapter (the house shape for product servers): routing, the
// 404, and the thrown-error answer sit on the framework; the handlers
// below are the kernel's and the projection's reads and writes,
// carried verbatim.

import type { Server } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { isRecord } from "../kernel/kernel.ts";
import type {
  RegisterOutcome,
  StampRow,
  WaitBatchRequest,
  WaitEntryOutcome,
} from "../kernel/kernel.ts";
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
  emit: (
    req: Record<string, unknown>,
    caller: string,
  ) => Promise<Record<string, unknown>>;
  events: (query: {
    repo?: string | null;
    session?: string | null;
    limit?: number;
  }) => unknown[];
};

export type RouteServer = {
  url: string;
  port: number;
  /** The node server itself; a test attaches its request capture here. */
  server: Server;
  close: () => Promise<void>;
};

// The POST body's record: an empty body is an empty record; anything
// else must parse to a JSON record.
const bodyOf = async (text: string): Promise<Record<string, unknown>> => {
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

// The caller a request acts for: the body names the session id, trimmed.
const sessionOf = (body: Record<string, unknown>): string =>
  typeof body.sessionID === "string" ? body.sessionID.trim() : "";

const registerPost = async (deps: RouteDeps, c: Context): Promise<Response> => {
  const body = await bodyOf(await c.req.text());
  const sessionID = sessionOf(body);
  if (!sessionID) {
    return c.json({ error: "the register request carries no session id" }, 400);
  }
  return c.json(await deps.register(body, sessionID), 200);
};

const forgetPost = async (deps: RouteDeps, c: Context): Promise<Response> => {
  const body = await bodyOf(await c.req.text());
  const sessionID = sessionOf(body);
  if (!sessionID) {
    return c.json({ error: "the forget request carries no session id" }, 400);
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) {
    return c.json({ error: "the forget request carries no watch id" }, 400);
  }
  await deps.forget(id, sessionID);
  return c.json({ ok: true, id }, 200);
};

const waitReviewsPost = async (
  deps: RouteDeps,
  c: Context,
): Promise<Response> => {
  const body = await bodyOf(await c.req.text());
  const sessionID = sessionOf(body);
  if (!sessionID) {
    return c.json(
      { error: "the wait-reviews request carries no session id" },
      400,
    );
  }
  if (!Array.isArray(body.prs)) {
    return c.json(
      { error: "the wait-reviews request carries no prs batch" },
      400,
    );
  }
  const prs = await deps.waitReviews(body as WaitBatchRequest, sessionID);
  return c.json({ ok: true, prs }, 200);
};

const listStamps = async (deps: RouteDeps, c: Context): Promise<Response> => {
  const sessionID = c.req.query("session")?.trim() ?? "";
  if (!sessionID) {
    return c.json({ error: "the list request carries no session id" }, 400);
  }
  const rows = await deps.stampsOf(sessionID);
  return c.json({ ok: true, rows: rows ?? [] }, 200);
};

const readState = async (deps: RouteDeps, c: Context): Promise<Response> => {
  const repo = c.req.query("repo")?.trim() ?? "";
  const board = await deps.stateOf(repo || null);
  if (isRecord(board) && typeof board.unavailable === "string") {
    return c.json({ ok: false, error: board.unavailable }, 200);
  }
  return c.json({ ok: true, ...(repo ? { repo } : {}), ...board }, 200);
};

// The emitted-event legs (the probe slice): the emit's transport, and
// the buffer's read with its query filters. The read's limit is
// bounded here — a client's unbounded page is a route concern, not the
// entity's.
const emitPost = async (deps: RouteDeps, c: Context): Promise<Response> => {
  const body = await bodyOf(await c.req.text());
  const sessionID = sessionOf(body);
  if (!sessionID) {
    return c.json({ error: "the emit request carries no session id" }, 400);
  }
  return c.json(await deps.emit(body, sessionID), 200);
};

const EVENTS_LIMIT_DEFAULT = 50;
const EVENTS_LIMIT_MAX = 200;

const listEvents = (deps: RouteDeps, c: Context): Response => {
  const repo = c.req.query("repo")?.trim() || null;
  const session = c.req.query("session")?.trim() || null;
  const limitRaw = Number(c.req.query("limit") ?? "");
  const limit =
    Number.isInteger(limitRaw) && limitRaw > 0
      ? Math.min(limitRaw, EVENTS_LIMIT_MAX)
      : EVENTS_LIMIT_DEFAULT;
  return c.json({ ok: true, rows: deps.events({ repo, session, limit }) }, 200);
};

// The route's wiring: the seven handlers on the framework, the 404 for
// anything they do not cover, and the thrown-error answer — a domain
// error (a bad kind, a claimed watch, a stamp write that failed) is the
// caller's to see as the kernel's own error text, unchanged; anything
// else is the same answer, so the route never leaks a stack, and it has
// no credential to leak.
const routeApp = (deps: RouteDeps): Hono => {
  const app = new Hono();
  app.post("/register", (c) => registerPost(deps, c));
  app.post("/forget", (c) => forgetPost(deps, c));
  app.post("/wait-reviews", (c) => waitReviewsPost(deps, c));
  app.post("/emit", (c) => emitPost(deps, c));
  app.get("/list", (c) => listStamps(deps, c));
  app.get("/state", (c) => readState(deps, c));
  app.get("/events", (c) => listEvents(deps, c));
  app.notFound((c) =>
    c.json({ error: `no route ${c.req.method} ${c.req.path}` }, 404),
  );
  app.onError((error, c) =>
    c.json(
      { error: error instanceof Error ? error.message : String(error) },
      400,
    ),
  );
  return app;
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
  emit,
  events,
}: RouteDeps & { host?: string; port: number }): Promise<RouteServer> => {
  const deps = {
    register,
    forget,
    waitReviews,
    stampsOf,
    stateOf,
    emit,
    events,
  };
  const inner = createAdaptorServer({ fetch: routeApp(deps).fetch }) as Server;
  return new Promise((resolve, reject) => {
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
};
