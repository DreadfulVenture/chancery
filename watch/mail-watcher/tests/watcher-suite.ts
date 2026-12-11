import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot as harnessBoot } from "./watcher-harness.ts";

// The watcher as OpenCode 2 hosts it, reading the Forgejo REST API
// directly (the operator's ruling on #89): setup() reads the operator's
// config — Forgejo's base url and token (the adapter's own environment
// names), the poll cadence, the projection's db path — registers the
// watch tools through a ToolEditor, and polls the fake REST server here
// on 127.0.0.1. The fake serves the routes the poller reads with fixture
// responses: the pull-request records, their reviews, the commit-status
// leaves, the branch listing, and the Actions run/job/log reads. There
// is no MCP layer anymore and none is faked: no tools/list, no
// handshake, no session — the transport tests died with the MCP client.
// The projection's own routes are deliberately absent (the pulls list
// answers 404), so this file exercises the watches alone; the
// projection's surfaces live in mail-watcher-projection.test.ts.
// Every fixture URL is example.invalid or loopback; no test leaves the
// loopback fake or writes outside tmpdir.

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
  repo: string;
  ref: string;
  claimedBy?: string;
  note?: string;
  delivered?: Record<string, boolean>;
};

type SessionRow = {
  id: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

type RunSpec = {
  id: number;
  index_in_repo: number;
  status: string;
  commit_sha: string;
  html_url: string;
  title: string;
  event: string;
  duration: string | number;
};

type JobSpec = { id: number; name: string; status: string };

// The review record a reviews read answers, in the fields the live
// surface carries.
type ReviewSpec = {
  id: number;
  reviewer: string;
  state: string;
  url?: string;
  submittedAt?: string;
};

// One issue-timeline fixture row (DV-787), in the fields the live route
// carries: the row's type word, the acting user's login, and the row's
// timestamp the scheduled-merge read's since filter compares.
export type TimelineFixture = {
  id: number;
  type: string;
  user?: string;
  createdAt?: string;
};

// The pull request's own state fields a test wants the PR read to carry;
// absent ones answer as an open, unmerged pull request.
type PullState = {
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
};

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
// registers and settles through ctx.session.update, which the host applies
// as a whole-record replace — the fake does the same). The mcp domain is
// gone from the watcher's surface and from the fake.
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

// The fake Forgejo: one loopback REST server answering /api/v1 routes from
// the fixtures below. Every request is recorded (route and query); a
// route whose gate is held answers what the request arrived to and
// sends the composed bytes when the gate opens; an outage fails
// everything.
type ForgejoState = {
  runs: Map<number, RunSpec>;
  jobs: Map<number, JobSpec[]>;
  logs: Map<number, string>;
  prHeads: Map<string, string>;
  // The PR record's base sha, served when named: the base-move wake's
  // lever (the test moves it to wake the pr watch).
  prBases: Map<string, string>;
  // The PR record's mergeable word, served when named: the mergeable
  // wake's lever (DV-812). Null is the forge's not-yet-computed word;
  // absent from the map is the field's absence.
  prMergeable: Map<string, boolean | null>;
  // When set, the runs listing answers this raw value instead of the
  // fixture rows — an answer the parser must refuse.
  runsAnswer?: unknown;
  prStates: Map<string, PullState>;
  branches: Array<{ name: string; sha: string }>;
  // When set, the branches listing clamps every served page to this many
  // rows whatever the asked limit — the forge's own max_response_items
  // behavior, read live at 50 — and the settings route names the same
  // number. Unset: the listing serves the asked window and the settings
  // route names 100.
  branchClamp?: number;
  reviews: Map<string, ReviewSpec[]>;
  // The issue timeline's rows, per PR index (DV-787): the scheduled-merge
  // read's fixture. Rows answer in the order listed (the live route
  // pages ascending); `since` filters them by their created_at.
  timeline: Map<string, TimelineFixture[]>;
  // The timeline route's per-page clamp (DV-787): the live forge pages
  // over a join-superset and drops rows past its cap, so a page yields
  // fewer rows than the ask without being the end. Set per test to make
  // short pages ordinary; unset serves the ask's exact window.
  timelineClamp?: number;
  calls: Array<{ method: string; path: string; query: Record<string, string> }>;
  auth: string[];
  outage: boolean;
  // Routes that fail on their own name (a path fragment), whatever the
  // outage gate holds — the per-read failure the batch arm's isolation
  // rides.
  fail: Set<string>;
  // Routes that answer 404 on their own name (a path fragment) — the
  // absent-record refusal the wait arm's 404 text rides.
  notFound: Set<string>;
  // A route's answer waits on its gate (matched by a path fragment).
  gates: Map<string, Promise<void>>;
  held: string[];
  // The timeline route's verbatim answer: set per test, the route
  // answers it instead of the fixture rows — the unparsed branch's
  // non-array shape.
  timelineAnswer?: unknown;
  // The status text the failures carry — a body a redaction test fills.
  echo: string;
};

export function forgejoState(): ForgejoState {
  return {
    runs: new Map(),
    jobs: new Map(),
    logs: new Map(),
    prHeads: new Map(),
    prBases: new Map(),
    prMergeable: new Map(),
    prStates: new Map(),
    branches: [],
    reviews: new Map(),
    timeline: new Map(),
    calls: [],
    auth: [],
    outage: false,
    fail: new Set(),
    notFound: new Set(),
    gates: new Map(),
    held: [],
    echo: "",
  };
}

export async function startForgejo(state: ForgejoState) {
  const server = http.createServer((req, res) => {
    const route = new URL(req.url ?? "/", "http://x");
    state.auth.push(String(req.headers.authorization ?? ""));
    // A gated route composes its answer against the state the request
    // arrived with and holds the composed bytes until the gate opens:
    // the straddle tests need a response that predates a later state
    // change, which compose-at-open cannot answer.
    let out: typeof res = res;
    const reject = (code: number, text: string) => {
      out.writeHead(code, { "content-type": "text/plain" });
      out.end(state.echo ? `${text}${state.echo}` : text);
    };
    if (state.outage) {
      reject(500, "Forgejo outage");
      return;
    }
    const path = route.pathname;
    state.calls.push({
      method: req.method ?? "",
      path,
      query: Object.fromEntries(route.searchParams.entries()),
    });
    if ([...state.fail].some((fragment) => path.includes(fragment))) {
      reject(500, "Forgejo read refused");
      return;
    }
    if ([...state.notFound].some((fragment) => path.includes(fragment))) {
      reject(404, "the pull request is not there");
      return;
    }
    const gateKey = state.gates.size
      ? [...state.gates.keys()].find((fragment) => path.includes(fragment))
      : undefined;
    const answerJson = (body: unknown) => {
      out.writeHead(200, { "content-type": "application/json" });
      out.end(JSON.stringify(body));
    };
    const answerText = (text: string) => {
      out.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      out.end(state.echo ? `${text}${state.echo}` : text);
    };
    // The settings endpoint's api block: the page ceiling the branch
    // walk's ask rides. A request under the outage gate answered above.
    if (route.pathname === "/api/v1/settings/api") {
      answerJson({ max_response_items: state.branchClamp ?? 100 });
      return;
    }
    const respond = () => {
      const limit = Math.max(1, Number(route.searchParams.get("limit") ?? 30));
      const page = Math.max(1, Number(route.searchParams.get("page") ?? 1));
      const window = <T>(rows: T[]): T[] =>
        rows.slice((page - 1) * limit, page * limit);

      // /repos/{owner}/{repo}/… for the one repo the fixtures carry.
      const repoMatch = /^\/api\/v1\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
      if (!repoMatch) {
        reject(404, "no such route");
        return;
      }
      const [, owner, name, rest] = repoMatch;
      if (rest === "pulls") {
        // The projection's list route: deliberately absent in this
        // file's fake — the watches alone are exercised here.
        reject(404, "the pulls list is not served here");
        return;
      }
      const pull = /^pulls\/(\d+)(\/reviews)?$/.exec(rest);
      if (pull) {
        const index = pull[1];
        const head = state.prHeads.get(index);
        const reviews = pull[2] === "/reviews";
        if (reviews) {
          const rows = state.reviews.get(index) ?? [];
          answerJson(
            window(rows).map((review) => ({
              id: review.id,
              user: { login: review.reviewer },
              state: review.state,
              ...(review.url ? { html_url: review.url } : {}),
              ...(review.submittedAt
                ? { submitted_at: review.submittedAt }
                : {}),
            })),
          );
          return;
        }
        if (!head) {
          reject(404, "get pull request err: The target couldn't be found.");
          return;
        }
        const own = state.prStates.get(index) ?? {};
        answerJson({
          number: Number(index),
          state: own.state ?? "open",
          merged: own.merged ?? false,
          merged_at: own.merged_at ?? null,
          closed_at: own.closed_at ?? null,
          head: { ref: `refs/pull/${index}/head`, sha: head },
          ...(state.prBases.has(index)
            ? {
                base: {
                  ref: "main",
                  sha: state.prBases.get(index),
                },
              }
            : {}),
          // The mergeable word the test set, and the record's own url:
          // the wake's mail reads both (DV-812).
          ...(state.prMergeable.has(index)
            ? { mergeable: state.prMergeable.get(index) }
            : {}),
          html_url: `https://forge.example.invalid/${owner}/${name}/pulls/${index}`,
        });
        return;
      }
      // The issue timeline's route (DV-787): the rows in fixture order
      // (the live route pages ascending), the since filter comparing
      // the rows' created_at, and the deployed forge's paging shape —
      // pages run over a join-superset and drop rows past its cap, so
      // the timelineClamp makes a page yield fewer rows than the ask
      // without being the end, and a past-end page answers 200 with the
      // body null (the nil slice marshals as null, never []; verified
      // live 2026-12-10). The clamp is the fixture knob the tests set;
      // unset, the route serves the ask's exact window.
      const timeline = /^issues\/(\d+)\/timeline$/.exec(rest);
      if (timeline) {
        if (state.timelineAnswer !== undefined) {
          answerJson(state.timelineAnswer);
          return;
        }
        const since = route.searchParams.get("since");
        const rows = (state.timeline.get(timeline[1]) ?? []).filter(
          (row) =>
            since === null ||
            row.createdAt === undefined ||
            Date.parse(row.createdAt) >= Date.parse(since),
        );
        const clamp = state.timelineClamp;
        const served =
          clamp !== undefined
            ? rows.slice((page - 1) * clamp, page * clamp)
            : window(rows);
        answerJson(
          served.length > 0
            ? served.map((row) => ({
                id: row.id,
                type: row.type,
                ...(row.user ? { user: { login: row.user } } : {}),
                ...(row.createdAt ? { created_at: row.createdAt } : {}),
              }))
            : null,
        );
        return;
      }
      if (rest === "branches") {
        // The clamp: the forge's own ceiling bounds every served page
        // whatever the ask, so the walk's termination must never key on
        // a short page.
        const ask = Math.max(1, Number(route.searchParams.get("limit") ?? 30));
        const askPage = Math.max(
          1,
          Number(route.searchParams.get("page") ?? 1),
        );
        const effective = Math.min(ask, state.branchClamp ?? ask);
        answerJson(
          state.branches
            .slice((askPage - 1) * effective, askPage * effective)
            .map((branch) => ({
              name: branch.name,
              commit: { id: branch.sha },
            })),
        );
        return;
      }
      const runs = rest === "actions/runs";
      const oneRun = /^actions\/runs\/(\d+)$/.exec(rest);
      const runJobs = /^actions\/runs\/(\d+)\/jobs$/.exec(rest);
      const jobLogs = /^actions\/runs\/(\d+)\/jobs\/(\d+)\/logs$/.exec(rest);
      if (runs) {
        if (state.runsAnswer !== undefined) {
          answerJson(state.runsAnswer);
          return;
        }
        const sha = route.searchParams.get("head_sha") ?? "";
        const matches = [...state.runs.values()]
          .filter((run) => run.commit_sha === sha)
          .sort((left, right) => left.id - right.id);
        answerJson({ workflow_runs: window(matches).map(runRow) });
        return;
      }
      if (oneRun) {
        const run = state.runs.get(Number(oneRun[1]));
        if (!run) {
          reject(
            404,
            `failed to get workflow run: run with id ${oneRun[1]}: resource does not exist`,
          );
          return;
        }
        answerJson(runRow(run));
        return;
      }
      if (runJobs) {
        const jobs = state.jobs.get(Number(runJobs[1])) ?? [];
        answerJson(jobs);
        return;
      }
      if (jobLogs) {
        const log = state.logs.get(Number(jobLogs[2]));
        if (log === undefined) {
          reject(404, "the job's log could not be found");
          return;
        }
        answerText(log);
        return;
      }
      reject(404, "no such route");
    };

    const gate = gateKey ? state.gates.get(gateKey) : undefined;
    if (gate) {
      state.held.push(gateKey!);
      const held: Array<() => void> = [];
      out = {
        writeHead: (...args: Parameters<typeof res.writeHead>) => {
          held.push(() => res.writeHead(...args));
        },
        end: (...args: Parameters<typeof res.end>) => {
          held.push(() => res.end(...args));
          void gate.then(() => {
            for (const send of held) send();
          });
        },
      } as unknown as typeof res;
      respond();
      return;
    }
    respond();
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

// The fixture run as the REST row the API answers.
export const runRow = (run: RunSpec) => ({
  id: run.id,
  title: run.title,
  status: run.status,
  run_number: run.index_in_repo,
  head_sha: run.commit_sha,
  html_url: run.html_url,
  duration: run.duration,
});

export const gated = () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { gate, open: () => open() };
};

export const TOKEN = "forgejo-token";
// The projection's default db path would land in the operator's real
// state home: this file's syncs open it even when the walk refuses (the
// sweep's stale read). A sandboxed db keeps the header's
// no-writes-outside-tmpdir claim true.
export const DB_PATH = join(
  mkdtempSync(join(tmpdir(), "mail-watcher-state-")),
  "pr-state.db",
);
export const serverOptions = (url: string) => ({
  watcher: { forgejoUrl: url, forgejoToken: TOKEN },
});

// The watcher's plugins entry with just the environment legs overridden
// per test.
export const NAMED = (url: string) => serverOptions(url);

export const ENV_KEYS = [
  "WATCHER_POLL_SECONDS",
  "FORGEJO_BASE_URL",
  "FORGEJO_TOKEN",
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

// Setup as the host runs it: inside the plugin batch, then the batch
// ends and the host's next read of its mcp state rebuilds it. The
// composition's kernel rides the fixture (fixture.kernel) through the
// harness's withKernel hook: the suites that need a deterministic pass
// timing call fixture.kernel.wake() instead of racing the poll interval
// — a re-call's zero-read window is exactly the shape the 50ms fixture
// interval can tick across on a slow host.
export async function boot(fixture: ReturnType<typeof fakeContext>) {
  const cleanup = await harnessBoot(fixture.ctx, {
    withKernel: (kernel) => {
      (fixture as { kernel?: { wake: () => void } }).kernel = kernel;
    },
    withIngest: (ingest) => {
      (
        fixture as { ingest?: { push: (repo: string, entry: unknown) => void } }
      ).ingest = ingest as {
        push: (repo: string, entry: unknown) => void;
      };
    },
  });
  return cleanup;
}

export const tool = (
  fixture: ReturnType<typeof fakeContext>,
  name: string,
): ToolDef => fixture.tools.get(name)!;

export const makeRun = (over: Partial<RunSpec>): RunSpec => ({
  id: 18197,
  index_in_repo: 62,
  status: "success",
  commit_sha: "8945c5b991e63715f176ab7d29b451627a577f92",
  html_url: "https://example.invalid/acme/widgets/actions/runs/62",
  title: "watched change",
  event: "pull_request",
  // The api's own answer: Forgejo serves the run's duration as int64
  // nanoseconds (24s of them here).
  duration: 24_000_000_000,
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

export const routeCount = (state: ForgejoState, pattern: RegExp): number =>
  state.calls.filter((call) => pattern.test(call.path)).length;

// The pr watch's per-pass lifecycle read.
export const prReadCount = (state: ForgejoState): number =>
  routeCount(state, /\/pulls\/\d+$/);
