import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot as harnessBoot } from "./watcher-harness.ts";
import {
  classifyMessages,
  floorOf,
  parseHistoryPage,
  readConfig,
  slackClient,
  SlackSource,
  tsValue,
} from "../slack/source.ts";

// The Slack source as the Forgejo watches' test files host its side:
// setup() reads the operator's config — the Forgejo legs it always
// carries, plus the slack block (token, optional api base) — and polls
// the fake Slack Web API here on 127.0.0.1. The fake serves
// /api/conversations.history and /api/users.info the way the live
// endpoints do: the channel filter and the temporal bound (ts strictly
// after oldest) are honored, the newest message comes first, and the
// page size clamps what `limit` asked. The Forgejo legs the watcher
// always runs beside this source answer from a loopback fake of their
// own (startForgejoFake), so no test in this file dials DNS: every
// fixture url is loopback, and no test leaves the loopback fakes or
// writes outside tmpdir.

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
  baseline?: string;
  baselineAt?: number;
  delivered?: Record<string, boolean>;
};

type SessionRow = {
  id: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

type MessageSpec = {
  ts: string;
  text?: string;
  user?: string;
  username?: string;
  bot_id?: string;
  subtype?: string;
  hidden?: boolean;
  channel?: string;
};

type SlackState = {
  messages: MessageSpec[];
  // The fake's own page clamp: the read takes what the limit asks and
  // no more, and has_more says whether rows were left unserved.
  pageSize: number;
  // The temporal bound is honored like the live api (ts strictly after
  // `oldest`) unless a test turns it off — the source's post-read
  // re-check must hold either way.
  honorOldest: boolean;
  calls: Array<{ path: string; query: URLSearchParams }>;
  auth: string[];
  outage: boolean;
  // A rate-limited read: the next `rateLimitReads` conversations.history
  // reads answer HTTP 429 naming `rateLimit` (seconds) as the
  // Retry-After — the burst-overrun answer the live api gives.
  rateLimit?: number;
  rateLimitReads?: number;
  // A failure window narrower than a pass: history reads past this many
  // recorded calls fail with a 500 — the poll read lands, the prepare
  // read fails.
  failReadsAfter?: number;
  // An api-level failure (HTTP 200, ok:false) when set.
  apiError?: string;
  // A status phrase the failures carry — the redaction tripwire fills it.
  echo: string;
  // user id → display name, served by users.info.
  users: Record<string, string | null>;
};

export function slackState(): SlackState {
  return {
    messages: [],
    pageSize: 200,
    honorOldest: true,
    calls: [],
    auth: [],
    outage: false,
    echo: "",
    users: {},
  };
}

export async function startSlack(state: SlackState) {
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
    const url = new URL(req.url ?? "/", "http://x");
    state.auth.push(String(req.headers.authorization ?? ""));
    if (state.outage) {
      reject(500, "slack outage");
      return;
    }
    if (url.pathname.endsWith("/conversations.history")) {
      state.calls.push({
        path: "conversations.history",
        query: url.searchParams,
      });
      // The rate-limited read: a 429 naming the Retry-After, the burst
      // overrun the live api answers with. The refused read counts as a
      // call, so the client's retry shows as the next call.
      if (state.rateLimitReads && state.rateLimitReads > 0) {
        state.rateLimitReads -= 1;
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": String(state.rateLimit ?? 1),
        });
        res.end(JSON.stringify({ ok: false, error: "rate_limited" }));
        return;
      }
      // The windowed failure: past this many calls the history read
      // 500s — a window the poll read lands inside and the prepare read
      // falls into.
      if (
        state.failReadsAfter !== undefined &&
        state.calls.length > state.failReadsAfter
      ) {
        reject(500, "slack outage");
        return;
      }
      const asked = Number(url.searchParams.get("limit") ?? "") || 200;
      const limit = Math.max(1, Math.min(state.pageSize, asked));
      const oldest = url.searchParams.has("oldest")
        ? Number(url.searchParams.get("oldest") ?? "")
        : null;
      const latest = url.searchParams.has("latest")
        ? Number(url.searchParams.get("latest") ?? "")
        : null;
      let rows = state.messages.filter(
        (row) =>
          (row.channel ?? CHANNEL_ID) ===
          (url.searchParams.get("channel") ?? ""),
      );
      if (state.honorOldest && oldest !== null && Number.isFinite(oldest)) {
        rows = rows.filter((row) => Number.parseFloat(row.ts) > oldest);
      }
      if (latest !== null && Number.isFinite(latest)) {
        rows = rows.filter((row) => Number.parseFloat(row.ts) < latest);
      }
      // Newest first, like the live api.
      rows.sort((a, b) => Number.parseFloat(b.ts) - Number.parseFloat(a.ts));
      const answer = {
        ok: true,
        messages: rows.slice(0, limit).map((row) => ({
          type: "message",
          ts: row.ts,
          ...(row.text !== undefined ? { text: row.text } : {}),
          ...(row.user !== undefined ? { user: row.user } : {}),
          ...(row.username !== undefined ? { username: row.username } : {}),
          ...(row.bot_id !== undefined ? { bot_id: row.bot_id } : {}),
          ...(row.subtype !== undefined ? { subtype: row.subtype } : {}),
          ...(row.hidden !== undefined ? { hidden: row.hidden } : {}),
        })),
        has_more: rows.length > limit,
      };
      if (state.apiError) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: state.apiError }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
      return;
    }
    if (url.pathname.endsWith("/users.info")) {
      state.calls.push({ path: "users.info", query: url.searchParams });
      const userId = url.searchParams.get("user") ?? "";
      if (!(userId in state.users)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "user_not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          user: {
            id: userId,
            name: userId,
            profile: { display_name: state.users[userId], real_name: null },
          },
        }),
      );
      return;
    }
    reject(404, "no such route");
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address() as { port: number };
  return {
    state,
    url: `http://127.0.0.1:${address.port}/api`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    },
  };
}

// The Forgejo legs' loopback fake: the watcher always runs its Forgejo side
// beside the slack one (the config throws without it), and every pass
// polls it before the slack source. The answer here is an empty JSON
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
export const SLACK_TOKEN = "slack-token";
export const CHANNEL_ID = "C0123456789";
// The projection's default db path would land in the operator's real
// state home; a sandboxed db keeps the header's no-writes-outside-tmpdir
// claim true.
export const DB_PATH = join(
  mkdtempSync(join(tmpdir(), "slack-watcher-state-")),
  "pr-state.db",
);

// The watcher's plugins entry: the Forgejo legs pointed at the loopback
// fake every test starts, plus the slack block under test.
export const optionsWith = (forgejoUrl: string, slack: unknown) => ({
  watcher: {
    forgejoUrl,
    forgejoToken: TOKEN,
    ...(slack !== undefined ? { slack } : {}),
  },
});

export const ENV_KEYS = [
  "WATCHER_POLL_SECONDS",
  "FORGEJO_BASE_URL",
  "FORGEJO_TOKEN",
  "SLACK_TOKEN",
  "SLACK_API_URL",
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

// The composition's kernel rides the fixture (fixture.kernel) through
// the harness's withKernel hook, the watcher-suite's shape: the tests
// that need a deterministic pass timing call fixture.kernel.wake()
// instead of racing the poll interval.
export async function boot(fixture: ReturnType<typeof fakeContext>) {
  return harnessBoot(fixture.ctx, {
    withKernel: (kernel) => {
      (fixture as { kernel?: { wake: () => void } }).kernel = kernel;
    },
  });
}

export const tool = (
  fixture: ReturnType<typeof fakeContext>,
  name: string,
): ToolDef => fixture.tools.get(name)!;

// Slack ts's: whole seconds off a base an hour back, microsecond field
// fixed — distinct ts's sort by their second part.
export const BASE_S = Math.floor(Date.now() / 1000) - 3600;
export const tsAt = (n: number) => `${BASE_S + n}.000001`;

export const stampedWatches = (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
): WatchRow[] => {
  const metadata = fixture.sessions.get(sessionID)?.metadata ?? {};
  const rows = (metadata as Record<string, any>).chancery?.watches;
  return Array.isArray(rows) ? rows : [];
};

export const slackRow = (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
): WatchRow | undefined =>
  stampedWatches(fixture, sessionID).find(
    (row) => row.kind === "slack-channel",
  );

export const historyCalls = (state: SlackState) =>
  state.calls.filter((call) => call.path === "conversations.history");

export const envelope = (text: string) => {
  assert.ok(text.startsWith("<system-reminder>"), text);
  assert.ok(text.endsWith("</system-reminder>"), text);
  return text;
};
export { SlackSource };
export { classifyMessages };
export { floorOf };
export { parseHistoryPage };
export { readConfig };
export { slackClient };
export { tsValue };
