import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchStamps, readStamps } from "../index.ts";
import { boot as harnessBoot } from "./watcher-harness.ts";
import { LinearSource, classifyWakes } from "../linear/source.ts";

// The Linear source (PRJ-475) as the Forgejo watches' test files host its
// side: setup() reads the operator's config — the Forgejo legs it already
// carried, plus the linear block (token, optional api base, and the
// project-to-director mapping) — and polls the fake Linear GraphQL
// server here on 127.0.0.1. The fake serves /graphql the way the live
// endpoint does: the project filter rides the variables and is honored
// (each watched project's read answers that project's issues alone),
// the page size clamps what `first` asked, and pageInfo carries the
// walk's end. The temporal filter (updatedAt gte) is deliberately NOT
// honored — the fake serves old and new issues alike — so the source's
// post-read re-check against its own registration cursor is exercised
// too. The Forgejo legs the watcher always runs beside this source answer
// from a loopback fake of their own (startForgejoFake), so no test in
// this file dials DNS: every fixture url is loopback, and no test
// leaves the loopback fakes or writes outside tmpdir.

type ToolDef = {
  name: string;
  description: string;
  input: unknown;
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
};

type WatchRow = {
  id: string;
  session: string;
  kind: string;
  ref?: string;
  note?: string;
  since?: string;
  delivered?: Record<string, boolean>;
  markedAt?: Record<string, string>;
};

type SessionRow = {
  id: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

type CommentSpec = {
  id: string;
  createdAt: string;
  author?: string;
  // The body is the tripwire: it must never reach a mail line.
  body?: string;
};

type IssueSpec = {
  id: string;
  identifier: string;
  title?: string;
  url?: string;
  updatedAt: string;
  stateName?: string;
  comments?: CommentSpec[];
  project?: string;
};

type LnState = {
  issues: IssueSpec[];
  // The fake's own page-size clamp: the walk must page around it.
  pageSize: number;
  calls: Array<{ variables?: Record<string, unknown> }>;
  auth: string[];
  outage: boolean;
  // A query-level GraphQL error, when the test wants one.
  gqlError: boolean;
  // A status message the failures carry — the redaction test fills it.
  echo: string;
  // A per-response delay for the issues route, in ms: the leg-budget
  // test's slow upstream.
  delayMs?: number;
  // The drift the source must not read as a list end: the page claims
  // more without carrying a cursor to walk with.
  noEndCursor: boolean;
  // One node per page the boundary cannot name: served without an
  // identifier, dropped by the source's boundary.
  dropOne: boolean;
};

export function lnState(): LnState {
  return {
    issues: [],
    pageSize: 50,
    calls: [],
    auth: [],
    outage: false,
    gqlError: false,
    echo: "",
    noEndCursor: false,
    dropOne: false,
  };
}

export async function startLinear(state: LnState) {
  const server = http.createServer((req, res) => {
    const reject = (code: number, text: string) => {
      // The tripwire's channel: Node's fetch surfaces a custom reason
      // phrase as response.statusText — proven by the pagerduty red
      // run (review 346's 16410). The moment the client copies that
      // channel back into an error, the redaction test fails.
      const reason = state.echo ? `${text}${state.echo}` : text;
      const credential = String(req.headers.authorization ?? "").trim();
      res.writeHead(code, credential ? `${reason} ${credential}` : reason, {
        "content-type": "text/plain",
      });
      res.end(reason);
    };
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      state.auth.push(String(req.headers.authorization ?? ""));
      if (state.outage) {
        reject(500, "linear outage");
        return;
      }
      if (!new URL(req.url ?? "/", "http://x").pathname.endsWith("/graphql")) {
        reject(404, "no such route");
        return;
      }
      let body: { query?: string; variables?: Record<string, unknown> };
      try {
        body = JSON.parse(raw);
      } catch {
        reject(400, "unparseable body");
        return;
      }
      state.calls.push({ variables: body.variables });
      if (state.gqlError) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ errors: [{ message: "query failed" }] }));
        return;
      }
      const variables = body.variables ?? {};
      const filter = (variables.filter ?? {}) as {
        project?: { id?: { eq?: string } };
        updatedAt?: { gte?: string };
      };
      // The project filter is honored like the live api; the temporal
      // filter is deliberately ignored (served old and new alike).
      const project = filter.project?.id?.eq ?? "";
      const limit = Math.max(1, Math.min(state.pageSize, 50));
      const after = typeof variables.after === "string" ? variables.after : "";
      const offset = after === "" ? 0 : Number(after.slice(5)) || 0;
      const matches = state.issues.filter(
        (issue) => (issue.project ?? PROJECT_ID) === project,
      );
      const windowed = matches.slice(offset, offset + limit);
      const nodes = windowed.map((issue, index) => {
        if (state.dropOne && index === 0) {
          // The node the boundary cannot name: no identifier, no id.
          return { updatedAt: issue.updatedAt };
        }
        return {
          id: issue.id,
          identifier: issue.identifier,
          ...(issue.title !== undefined ? { title: issue.title } : {}),
          ...(issue.url !== undefined ? { url: issue.url } : {}),
          updatedAt: issue.updatedAt,
          ...(issue.stateName !== undefined
            ? { state: { name: issue.stateName } }
            : {}),
          comments: {
            nodes: (issue.comments ?? []).map((comment) => ({
              id: comment.id,
              createdAt: comment.createdAt,
              ...(comment.body !== undefined ? { body: comment.body } : {}),
              ...(comment.author !== undefined
                ? { user: { name: comment.author } }
                : {}),
            })),
          },
        };
      });
      const answer = {
        data: {
          issues: {
            nodes,
            pageInfo: {
              hasNextPage: offset + limit < matches.length,
              ...(state.noEndCursor
                ? {}
                : { endCursor: `after${offset + limit}` }),
            },
          },
        },
      };
      const reply = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(answer));
      };
      if (state.delayMs) {
        setTimeout(reply, state.delayMs);
        return;
      }
      reply();
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address() as { port: number };
  return {
    state,
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    },
  };
}

// The Forgejo legs' loopback fake: the watcher always runs its Forgejo side
// beside the linear one (the config throws without it), and every pass
// polls it before the linear leg. The answer here is an empty JSON
// array for every /api/v1 route — an empty open-PR list for the
// projection's walk — so nothing here ever reaches a Forgejo verdict, and
// every read the Forgejo legs make stays on the loopback.
export async function startForgejoFake() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    },
  };
}

export async function settleOnce() {
  return new Promise((resolve) => setTimeout(resolve, 2));
}

export async function waitFor(
  probe: () => boolean,
  limit = 800,
): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    let held = false;
    try {
      held = probe();
    } catch {
      held = false;
    }
    if (held) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("waitFor: condition never held");
}

export async function settle(ticks: number): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await settleOnce();
}

// The fake host: sessions, tools, mails, the stamp writes (the watcher
// settles through ctx.session.update, which the host applies as a
// whole-record replace — the fake does the same).
export function fakeContext(
  listRows: SessionRow[] = [],
  options: unknown = {},
) {
  const sessions = new Map<
    string,
    SessionRow & { metadata?: Record<string, unknown> }
  >();
  for (const row of listRows) {
    sessions.set(row.id, structuredClone(row));
  }
  const tools = new Map<string, ToolDef>();
  const mails: Array<{ sessionID: string; text: string }> = [];

  const ctx: any = {
    options,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const row = sessions.get(sessionID);
        if (!row) throw new Error("Session.NotFoundError");
        return structuredClone(row);
      },
      list: async (_input?: unknown) => ({
        data: structuredClone(listRows),
        cursor: {},
      }),
      update: async (input: {
        sessionID: string;
        metadata: Record<string, unknown>;
      }) => {
        const row = sessions.get(input.sessionID);
        if (!row) throw new Error("Session.NotFoundError");
        row.metadata = structuredClone(input.metadata);
        return { id: row.id };
      },
      synthetic: async (input: { sessionID: string; text: string }) => {
        mails.push(structuredClone(input));
      },
    },
    tool: {
      transform: async (
        fn: (editor: { add: (tool: ToolDef) => void }) => void,
      ) => {
        const added: ToolDef[] = [];
        fn({
          add: (tool: ToolDef) => {
            added.push(tool);
            tools.set(tool.name, tool);
          },
        });
        return { dispose: async () => {} };
      },
    },
    event: {
      subscribe: async function* (_input: { signal: AbortSignal }) {},
    },
  };

  return { ctx, tools, sessions, mails };
}

export const TOKEN = "forgejo-token";
export const LN_TOKEN = "linear-token";
export const PROJECT_ID = "9f1b2c3d-0000-4000-8000-000000000001";
// The projection's default db path would land in the operator's real
// state home; a sandboxed db keeps the header's no-writes-outside-tmpdir
// claim true.
export const DB_PATH = join(
  mkdtempSync(join(tmpdir(), "linear-watcher-state-")),
  "pr-state.db",
);

// The watcher's plugins entry: the Forgejo legs pointed at the loopback
// fake every test starts, plus the linear block under test.
export const optionsWith = (forgejoUrl: string, linear: unknown) => ({
  watcher: {
    forgejoUrl,
    forgejoToken: TOKEN,
    dbPath: DB_PATH,
    ...(linear !== undefined ? { linear } : {}),
  },
});

export const ENV_KEYS = [
  "WATCHER_POLL_SECONDS",
  "FORGEJO_BASE_URL",
  "FORGEJO_TOKEN",
  "LINEAR_TOKEN",
  "LINEAR_API_URL",
] as const;

export async function withEnv(
  values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<void>,
) {
  const previous = new Map(
    ENV_KEYS.map((key) => [key, process.env[key] ?? undefined]),
  );
  try {
    for (const key of ENV_KEYS) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function boot(fixture: ReturnType<typeof fakeContext>) {
  return harnessBoot(fixture.ctx);
}

export const tool = (
  fixture: ReturnType<typeof fakeContext>,
  name: string,
): ToolDef => fixture.tools.get(name)!;

export const mkIssue = (over: Partial<IssueSpec>): IssueSpec => ({
  id: "9f1b2c3d-0000-4000-8000-000000000abc",
  identifier: "PRJ-475",
  title: "the linear watcher",
  url: "https://example.invalid/ticket/PRJ-475",
  updatedAt: new Date(Date.now() - 60_000).toISOString(),
  stateName: "Backlog",
  comments: [],
  project: PROJECT_ID,
  ...over,
});

export const stampedWatches = (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
): WatchRow[] => {
  const metadata = fixture.sessions.get(sessionID)?.metadata ?? {};
  const rows = (metadata as Record<string, any>).chancery?.watches;
  return Array.isArray(rows) ? rows : [];
};

export const linearRow = (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
  project: string,
): WatchRow | undefined =>
  stampedWatches(fixture, sessionID).find(
    (row) => row.kind === "linear" && row.ref === project,
  );

export const issueCalls = (state: LnState) => state.calls;

export const envelope = (text: string) => {
  assert.ok(text.startsWith("<system-reminder>"), text);
  assert.ok(text.endsWith("</system-reminder>"), text);
  return text;
};
export { LinearSource };
export { classifyWakes };
export { patchStamps };
export { readStamps };
