import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot as harnessBoot } from "./watcher-harness.ts";
import { PagerDutySource } from "../pagerduty/source.ts";

// The PagerDuty source's test file hosts its side: a session registers
// the watch through the real watcher_register tool (kind "pagerduty",
// the service id as the ref) against the fake PagerDuty REST server
// here on 127.0.0.1. The fake serves the routes the source reads the
// way the live api does: /incidents honors the service_ids[] filter
// (each service's read answers that service's incidents alone), the
// page size clamps what the limit asked, the `more` flag carries the
// walk's end; /services/{id} and /incidents/{id} answer the register
// probe and the wake's detail read. The statuses[] filter is
// deliberately NOT honored — the fake serves acknowledged and resolved
// rows beside triggered ones — so the source's post-read filter is
// exercised too. The Forgejo legs the watcher always runs beside this
// source answer from a loopback fake of their own (startForgejoFake),
// so no test in this file dials DNS: every fixture url is loopback, and
// no test leaves the loopback fakes or writes outside tmpdir.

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
  repo?: string;
  ref?: string;
  note?: string;
  delivered?: Record<string, boolean>;
  markedAt?: Record<string, string>;
};

type SessionRow = {
  id: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

type IncidentSpec = {
  id: string;
  number?: number;
  title?: string;
  status?: string;
  url?: string;
  createdAt?: string;
  service?: string;
};

type PdState = {
  incidents: IncidentSpec[];
  // The fake's own page-size clamp: the walk must page around it.
  pageSize: number;
  calls: Array<{ path: string; query: Record<string, string> }>;
  auth: string[];
  outage: boolean;
  // Service ids the fake answers 404 for: the register probe's refusal.
  missing: string[];
  // Incident ids the fake's detail read answers 404 for while the page
  // still serves them — an incident deleted between the page read and
  // the wake's detail read.
  goneFromDetail: string[];
  // A status message the failures carry — the redaction test fills it.
  // It is the tripwire's channel (review 346's 16410): the client no
  // longer reads statusText, so the test's whole value is catching a
  // re-add, and the runtime is proven to surface a custom reason phrase
  // as response.statusText (the red run: re-adding statusText to the
  // client's error put this echo and the reflected credential into the
  // log and went red).
  echo: string;
  // A per-response delay for the incidents route, in ms: the leg-budget
  // test's slow upstream.
  delayMs?: number;
};

export function pdState(): PdState {
  return {
    incidents: [],
    pageSize: 100,
    calls: [],
    auth: [],
    outage: false,
    missing: [],
    goneFromDetail: [],
    echo: "",
  };
}

export async function startPagerduty(state: PdState) {
  const server = http.createServer((req, res) => {
    const route = new URL(req.url ?? "/", "http://x");
    state.auth.push(String(req.headers.authorization ?? ""));
    const reject = (code: number, text: string) => {
      // The tripwire's channel (review 346's 16410): Node's fetch
      // surfaces a custom reason phrase as response.statusText — proven
      // once by re-adding statusText to the client's error, which put
      // both this echo and the reflected credential into a log line and
      // went red. The moment the client copies that channel back into
      // an error, the redaction test fails.
      const reason = state.echo ? `${text}${state.echo}` : text;
      const credential = String(req.headers.authorization ?? "").trim();
      res.writeHead(code, credential ? `${reason} ${credential}` : reason, {
        "content-type": "text/plain",
      });
      res.end(reason);
    };
    if (state.outage) {
      reject(500, "pagerduty outage");
      return;
    }
    const path = route.pathname;
    state.calls.push({
      path,
      query: Object.fromEntries(route.searchParams.entries()),
    });
    if (path === "/incidents") {
      const answer = () => {
        // The service_ids[] filter rides the wire, honored like the live
        // route; statuses[] is ignored so the watcher's post-read filter
        // never leans on the wire's answer alone.
        const service = route.searchParams.get("service_ids[]") ?? "";
        const limit = Math.max(
          1,
          Math.min(
            state.pageSize,
            Number(route.searchParams.get("limit") ?? 100),
          ),
        );
        const offset = Math.max(
          0,
          Number(route.searchParams.get("offset") ?? 0),
        );
        const matches = state.incidents.filter(
          (row) => (row.service ?? "PIJ90N7") === service,
        );
        const windowed = matches.slice(offset, offset + limit);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            incidents: windowed.map(wireRow),
            limit,
            offset,
            more: offset + limit < matches.length,
          }),
        );
      };
      if (state.delayMs) {
        setTimeout(answer, state.delayMs);
        return;
      }
      answer();
      return;
    }
    const single = path.match(/^\/incidents\/([^/]+)$/);
    if (single) {
      const incidentId = decodeURIComponent(single[1]);
      const row = state.incidents.find(
        (candidate) => candidate.id === incidentId,
      );
      if (!row || state.goneFromDetail.includes(incidentId)) {
        reject(404, "no such incident");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ incident: wireRow(row) }));
      return;
    }
    const service = path.match(/^\/services\/([^/]+)$/);
    if (service) {
      if (state.missing.includes(decodeURIComponent(service[1]))) {
        reject(404, "no such service");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          service: {
            id: decodeURIComponent(service[1]),
            type: "service_reference",
            summary: "watched service",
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
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    },
  };
}

// The Forgejo legs' loopback fake: the watcher always runs its Forgejo side
// beside the pagerduty one (the config throws without it), and every
// pass polls it before the pagerduty source. The answer here is an empty
// JSON array for every /api/v1 route — an empty open-PR list for the
// projection's walk, an unnamable run record for a run watch — so no
// watch of these tests ever reaches a verdict, and every read Forgejo
// legs make stays on the loopback.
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
  const queue: Array<{ type: string; data: unknown }> = [];
  let push: (() => void) | undefined;

  const ctx: any = {
    options,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const row = sessions.get(sessionID);
        if (!row) throw new Error("Session.NotFoundError");
        return structuredClone(row);
      },
      list: async (_input?: unknown) => ({
        // The live session list, not the fixture's original rows: a
        // stamp written mid-life is visible to the reload adoption
        // walk, exactly as the real host's list is.
        data: [...sessions.values()].map((row) => structuredClone(row)),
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
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        while (!signal.aborted) {
          while (queue.length) yield queue.shift()!;
          await new Promise<void>((resolve) => {
            push = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    },
  };

  const emit = async (type: string, data: unknown) => {
    queue.push({ type, data });
    push?.();
    await settleOnce();
  };

  return { ctx, tools, sessions, mails, emit };
}

export const TOKEN = "forgejo-token";
export const PD_TOKEN = "pagerduty-token";
// The projection's default db path would land in the operator's real
// state home; a sandboxed db keeps the header's no-writes-outside-tmpdir
// claim true.
export const DB_PATH = join(
  mkdtempSync(join(tmpdir(), "pagerduty-watcher-state-")),
  "pr-state.db",
);

// The watcher's plugins entry: the Forgejo legs pointed at the loopback
// fake every test starts, plus the pagerduty block under test — the
// token and the api url, the deployment-stable half; what is watched
// rides registrations now.
export const optionsWith = (forgejoUrl: string, pagerduty: unknown) => ({
  watcher: {
    forgejoUrl,
    forgejoToken: TOKEN,
    dbPath: DB_PATH,
    ...(pagerduty !== undefined ? { pagerduty } : {}),
  },
});

export const ENV_KEYS = [
  "WATCHER_POLL_SECONDS",
  "FORGEJO_BASE_URL",
  "FORGEJO_TOKEN",
  "PAGERDUTY_TOKEN",
  "PAGERDUTY_API_URL",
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

export const mkIncident = (over: Partial<IncidentSpec>): IncidentSpec => ({
  id: "PT4KHLK",
  number: 1234,
  title: "The server is on fire.",
  status: "triggered",
  url: "https://example.invalid/incidents/PT4KHLK",
  createdAt: "2026-11-19T00:00:00Z",
  service: "PIJ90N7",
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

export const pagerdutyRow = (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
  service: string,
): WatchRow | undefined =>
  stampedWatches(fixture, sessionID).find(
    (row) => row.kind === "pagerduty" && row.ref === service,
  );

export const incidentCalls = (state: PdState) =>
  state.calls.filter((call) => call.path === "/incidents");
// The wire row the fake serves for a spec — the direct-poll tests read
// through this shape, since the source reads the api's own answers.
export const wireRow = (row: IncidentSpec) => ({
  id: row.id,
  ...(row.number !== undefined ? { incident_number: row.number } : {}),
  ...(row.title !== undefined ? { title: row.title } : {}),
  status: row.status ?? "triggered",
  ...(row.createdAt ? { created_at: row.createdAt } : {}),
  ...(row.url ? { html_url: row.url } : {}),
  service: {
    id: row.service ?? "PIJ90N7",
    type: "service_reference",
    summary: "watched service",
  },
});
export { PagerDutySource };
