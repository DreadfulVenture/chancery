import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot as harnessBoot } from "./watcher-harness.ts";

// The GitHub source (github.ts) as the Forgejo watches' test files host its
// side: setup() reads the operator's config — the Forgejo legs it always
// carried, plus the github block (token, optional api base) — and polls
// the fake GitHub REST server here on 127.0.0.1. The fake serves the
// pulls/issues/reviews/comments routes, the branch record, and a head
// sha's workflow runs, check runs, and combined status the way the live api does: the
// review list is ordered ascending and walks Link headers (the source's
// tail-page read), the comment list honors direction=desc, and the
// statusText channel carries the redaction tripwire the pagerduty red
// run proven (review 346's 16410). Nothing reads the github api until a
// watch registers (tool-registered kinds poll through the registry), so
// every test registers through the real watcher_register tool first. The
// Forgejo legs the watcher always runs beside this source answer from a
// loopback fake of their own (startForgejoFake), so no test in this file
// dials DNS: every fixture url is loopback, and no test leaves the
// loopback fakes or writes outside tmpdir.

type ToolDef = {
  name: string;
  description: string;
  input: unknown;
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
};

type WatchRow = {
  id?: string;
  session?: string;
  kind?: string;
  repo?: string;
  ref?: string;
  note?: string;
  delivered?: Record<string, boolean>;
  [key: string]: unknown;
};

type SessionRow = {
  id: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

type GhState = {
  // The token user (GET /user) and the token user's teams
  // (GET /user/teams) — the reviewer watch's identity reads.
  user: Record<string, unknown> | null;
  userTeams: Array<Record<string, unknown>>;
  pull: Record<string, unknown> | null;
  issue: Record<string, unknown> | null;
  reviews: Array<Record<string, unknown>>;
  comments: Array<Record<string, unknown>>;
  // The PR's issue timeline (GET .../issues/N/timeline), the rows as
  // the api carries them — ascending by created_at, Link-paged.
  timeline: Array<Record<string, unknown>>;
  // Branch name to head sha; a name absent here answers 404.
  branches: Record<string, string>;
  // The token user's notifications feed (GET /notifications), the rows
  // as the api carries them.
  notifications: Array<Record<string, unknown>>;
  // When true, the notifications route answers an object that is not a
  // page of rows — the parse-null path's shape.
  notificationsBad: boolean;
  // When true, the notifications route answers an array whose every
  // row fails the row boundary — the drifted wire a healthy empty feed
  // must never read as.
  notificationsDrifted: boolean;
  // When set, the pulls/issues record route answers 403: with the
  // api's SSO challenge header ("sso" — the org's SAML enforcement
  // refusing this token), without one ("plain" — every other
  // forbidden).
  record403?: "sso" | "plain";
  // Per head sha: the workflow runs, the check runs, and the combined
  // status. A sha absent from one answers that surface empty
  // (total_count 0).
  workflowRuns: Record<string, Array<Record<string, unknown>>>;
  checkRuns: Record<string, Array<Record<string, unknown>>>;
  statuses: Record<
    string,
    { state: string; statuses: Array<Record<string, unknown>> }
  >;
  // When set, the reviews route's first page carries a Link header whose
  // rel="last" names this page — the tail the source must walk to.
  reviewsLinkLast?: number;
  outage: boolean;
  // When true, only the CI routes answer 500.
  ciDown: boolean;
  // When true, the check-run route answers 403 with rate-limit headers
  // that show quota left, the way GitHub refuses a fine-grained token.
  checksForbidden: boolean;
  // When set, the CI routes' total_count claims this many rows more than
  // they serve, the way a list that shrank between pages answers.
  ciTotalAhead?: number;
  // A status message the failures carry — the redaction test fills it.
  echo: string;
  // When true, reads answer 403 with the rate-limit headers until the
  // reset the header names passes — the api's own behavior, so the
  // refusal and the source's hold end at the same wall-clock instant.
  rateLimit: boolean;
  rateLimitReset: number;
  // When set, every answer the rate-limit gate passes sleeps this long
  // first — the leg budget's slow-read shape, the pagerduty suite's
  // per-response delay precedent.
  delayMs?: number;
  calls: string[];
  auth: string[];
};

export function ghState(): GhState {
  return {
    user: null,
    userTeams: [],
    pull: null,
    issue: null,
    reviews: [],
    comments: [],
    timeline: [],
    branches: {},
    notifications: [],
    notificationsBad: false,
    notificationsDrifted: false,
    workflowRuns: {},
    checkRuns: {},
    statuses: {},
    outage: false,
    ciDown: false,
    checksForbidden: false,
    echo: "",
    rateLimit: false,
    rateLimitReset: 0,
    calls: [],
    auth: [],
  };
}

export async function startGithub(state: GhState) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    // The method rides the record: a call is "GET /path?query" — the
    // never-marks-read promise is assertable against it.
    state.calls.push(`${req.method} ${url.pathname}${url.search}`);
    state.auth.push(String(req.headers.authorization ?? ""));
    const reply = (
      code: number,
      body: unknown,
      headers: Record<string, string> = {},
    ) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const reject = (code: number, text: string) => {
      // The tripwire's channel: Node's fetch surfaces a custom reason
      // phrase as response.statusText. The moment the client copies that
      // channel back into an error, the redaction test fails.
      const reason = state.echo ? `${text}${state.echo}` : text;
      const credential = String(req.headers.authorization ?? "").trim();
      res.writeHead(code, credential ? `${reason} ${credential}` : reason, {
        "content-type": "text/plain",
      });
      res.end(reason);
    };
    if (state.rateLimit && Date.now() < state.rateLimitReset * 1000) {
      res.writeHead(403, "rate limit exceeded", {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(state.rateLimitReset),
      });
      res.end(JSON.stringify({ message: "API rate limit exceeded" }));
      return;
    }
    if (state.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    }
    if (state.outage) {
      reject(500, "github outage");
      return;
    }
    if (url.pathname === "/notifications") {
      reply(
        200,
        state.notificationsBad
          ? { message: "not a page of rows" }
          : state.notificationsDrifted
            ? [{ gone: "a row the boundary cannot read" }]
            : state.notifications,
      );
      return;
    }
    if (url.pathname === "/user") {
      if (state.user === null) {
        reply(404, { message: "no such row" });
        return;
      }
      reply(200, state.user);
      return;
    }
    if (url.pathname === "/user/teams") {
      const perPage = Math.max(
        1,
        Math.min(100, Number(url.searchParams.get("per_page") ?? 30)),
      );
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      reply(200, state.userTeams.slice((page - 1) * perPage, page * perPage));
      return;
    }
    const timeline = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/timeline$/.exec(
      url.pathname,
    );
    if (timeline) {
      const perPage = Math.max(
        1,
        Math.min(100, Number(url.searchParams.get("per_page") ?? 30)),
      );
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      const slice = state.timeline.slice((page - 1) * perPage, page * perPage);
      const headers: Record<string, string> = {};
      if (state.timeline.length > page * perPage) {
        const target = `http://${url.host}${url.pathname}?per_page=${perPage}`;
        const last = Math.ceil(state.timeline.length / perPage);
        headers.Link = `<${target}&page=${page + 1}>; rel="next", <${target}&page=${last}>; rel="last"`;
      }
      reply(200, slice, headers);
      return;
    }
    const branch = /^\/repos\/[^/]+\/[^/]+\/branches\/(.+)$/.exec(url.pathname);
    if (branch) {
      const sha = state.branches[decodeURIComponent(branch[1])];
      if (sha === undefined) reply(404, { message: "Branch not found" });
      else reply(200, { name: branch[1], commit: { sha } });
      return;
    }
    const commit = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/status$/.exec(
      url.pathname,
    );
    const checks = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/check-runs$/.exec(
      url.pathname,
    );
    const runs = /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(url.pathname);
    if (commit || checks || runs) {
      if (state.ciDown) {
        reject(500, "ci surface down");
        return;
      }
      if (checks && state.checksForbidden) {
        res.writeHead(403, "Forbidden", {
          "content-type": "application/json",
          "x-ratelimit-remaining": "4999",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
        });
        res.end(
          JSON.stringify({
            message: "Resource not accessible by personal access token",
          }),
        );
        return;
      }
      if (runs && !url.searchParams.get("head_sha")) {
        reply(422, { message: "the fake answers runs by head_sha only" });
        return;
      }
      const sha = commit
        ? commit[1]
        : checks
          ? checks[1]
          : url.searchParams.get("head_sha")!;
      const combined = state.statuses[sha];
      const [key, rows, extra] = commit
        ? [
            "statuses",
            combined?.statuses ?? [],
            { sha, state: combined?.state ?? "pending" },
          ]
        : checks
          ? ["check_runs", state.checkRuns[sha] ?? [], {}]
          : ["workflow_runs", state.workflowRuns[sha] ?? [], {}];
      const perPage = Math.max(
        1,
        Math.min(100, Number(url.searchParams.get("per_page") ?? 30)),
      );
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      reply(200, {
        ...extra,
        total_count: rows.length + (state.ciTotalAhead ?? 0),
        [key]: rows.slice((page - 1) * perPage, page * perPage),
      });
      return;
    }
    const route =
      /^\/repos\/[^/]+\/[^/]+\/(pulls|issues)\/(\d+)(\/(reviews|comments))?$/.exec(
        url.pathname,
      );
    if (!route) {
      reply(404, { message: "no such route" });
      return;
    }
    const [, kind, , , sub] = route;
    if (!sub) {
      if (state.record403) {
        res.writeHead(403, "Forbidden", {
          "content-type": "application/json",
          "x-ratelimit-remaining": "4999",
          ...(state.record403 === "sso"
            ? {
                "x-github-sso":
                  "required; url=https://sso.example.invalid/sso_authorize",
              }
            : {}),
        });
        res.end(
          JSON.stringify({
            message: "Resource not accessible by personal access token",
          }),
        );
        return;
      }
      const record = kind === "pulls" ? state.pull : state.issue;
      if (record === null) {
        reply(404, { message: "no such row" });
        return;
      }
      reply(200, record);
      return;
    }
    if (sub === "reviews") {
      const perPage = Math.max(
        1,
        Math.min(100, Number(url.searchParams.get("per_page") ?? 30)),
      );
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      const slice = state.reviews.slice((page - 1) * perPage, page * perPage);
      const headers: Record<string, string> = {};
      if (
        state.reviewsLinkLast !== undefined &&
        page === 1 &&
        state.reviews.length > perPage
      ) {
        const target = `http://${url.host}${url.pathname}?per_page=${perPage}&page=${state.reviewsLinkLast}`;
        headers.Link = `<${target}&after=next>; rel="next", <${target}>; rel="last"`;
      }
      reply(200, slice, headers);
      return;
    }
    // The comments route: newest-first when the wire asks for it — the
    // fake sorts by id desc, the stand-in for created desc.
    const perPage = Math.max(
      1,
      Math.min(50, Number(url.searchParams.get("per_page") ?? 30)),
    );
    const sorted = [...state.comments].sort(
      (a, b) => Number(a.id) - Number(b.id),
    );
    if (url.searchParams.get("direction") === "desc") sorted.reverse();
    reply(200, sorted.slice(0, perPage));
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
// beside the github one (the config throws without it), and the answer
// here is an empty JSON array for every /api/v1 route — an empty open-PR
// list for the projection's walk — so nothing here ever reaches a Forgejo
// verdict, and every read the Forgejo legs make stays on the loopback.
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
export const GH_TOKEN = "gh-token";
// The projection's default db path would land in the operator's real
// state home; a sandboxed db keeps the header's no-writes-outside-tmpdir
// claim true.
export const DB_PATH = join(
  mkdtempSync(join(tmpdir(), "github-watcher-state-")),
  "pr-state.db",
);

// The watcher's plugins entry: the Forgejo legs pointed at the loopback
// fake every test starts, plus the github block under test.
export const optionsWith = (forgejoUrl: string, github: unknown) => ({
  watcher: {
    forgejoUrl,
    forgejoToken: TOKEN,
    ...(github !== undefined ? { github } : {}),
  },
});

export const ENV_KEYS = [
  "WATCHER_POLL_SECONDS",
  "FORGEJO_BASE_URL",
  "FORGEJO_TOKEN",
  "GITHUB_TOKEN",
  "GITHUB_API_URL",
  "MEMORY_SPAN_LOG",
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

export const REPO = "acme/widgets";
export const PULL_URL = "https://github.example.invalid/acme/widgets/pull/12";
export const ISSUE_URL = "https://github.example.invalid/acme/widgets/issues/7";

export const mkPull = (
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  number: 12,
  state: "open",
  draft: false,
  merged: false,
  merged_at: null,
  closed_at: null,
  updated_at: new Date(Date.now() - 60_000).toISOString(),
  html_url: PULL_URL,
  ...over,
});

export const mkIssue = (
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  number: 7,
  state: "open",
  closed_at: null,
  updated_at: new Date(Date.now() - 60_000).toISOString(),
  html_url: ISSUE_URL,
  ...over,
});

export const mkReview = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  state: "APPROVED",
  submitted_at: new Date(Date.now() - 60_000).toISOString(),
  user: { login: "ada" },
  html_url: `${PULL_URL}#review-${id}`,
  ...over,
});

export const mkComment = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  created_at: new Date(Date.now() - 60_000).toISOString(),
  user: { login: "grace" },
  html_url: `https://github.example.invalid/acme/widgets#comment-${id}`,
  body: "the body text the mail must never carry",
  ...over,
});

// The subject url's api shape, under the api host the subject urls
// carry: the path is what the parser reads the repo and number off.
export const PR_SUBJECT_URL =
  "https://api.github.example.invalid/repos/acme/widgets/pulls/12";

// A notification row (GET /notifications): a review request aimed at
// the token user unless the test says otherwise. The subject's title
// stands in for the free text the mail must never carry.
export const mkNotification = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: String(id),
  unread: true,
  reason: "review_requested",
  updated_at: new Date(Date.now() - 60_000).toISOString(),
  subject: {
    title: "the PR title the mail must never carry",
    url: PR_SUBJECT_URL,
    type: "PullRequest",
  },
  ...over,
});

// The token user's record (GET /user): the login the reviewer watch's
// aim filter matches against.
export const USER_LOGIN = "lovelace";

export const mkUser = (
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  login: USER_LOGIN,
  id: 7,
  type: "User",
  ...over,
});

// A team row of GET /user/teams. name carries free text the mail must
// never misread — it stands in for the display name.
export const mkTeam = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name: `team-${id}`,
  slug: `team-${id}-slug`,
  ...over,
});

// A timeline row (GET .../issues/N/timeline): the common event
// properties, plus the per-type fields the row's event names. body
// stands in for the free text the mail must never carry.
export const mkTimelineRow = (
  id: number,
  event: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  node_id: `node-${id}`,
  event,
  actor: { login: "grace" },
  created_at: new Date(Date.now() - 60_000).toISOString(),
  body: "the comment text the mail must never carry",
  ...over,
});

// A review_requested timeline row: the docs' fields (review_requester
// and requested_reviewer), or requested_team when the test says so.
export const mkRequestRow = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> =>
  mkTimelineRow(id, "review_requested", {
    review_requester: { login: "grace" },
    requested_reviewer: { login: USER_LOGIN },
    ...over,
  });

// A mentioned timeline row: the docs' actor sentence is the pin — the
// actor is the user mentioned.
export const mkMentionRow = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> =>
  mkTimelineRow(id, "mentioned", {
    actor: { login: USER_LOGIN },
    ...over,
  });

// A workflow run row; each id is its own workflow unless the test says
// otherwise. display_title carries the commit or pull request title on
// the wire, so it stands in for free text the mail must never carry.
export const mkWorkflowRun = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name: `workflow-${id}`,
  display_title: "the run title the mail must never carry",
  workflow_id: 1000 + id,
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  created_at: "2026-11-30T04:25:00Z",
  html_url: `https://github.example.invalid/acme/widgets/actions/runs/${id}`,
  ...over,
});

// A check run row from an app other than Actions unless the test says
// otherwise. output.summary stands in for free text the mail must never
// carry.
export const mkCheckRun = (
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name: `check-${id}`,
  status: "completed",
  conclusion: "success",
  started_at: "2026-11-30T04:25:00Z",
  html_url: `https://github.example.invalid/acme/widgets/runs/${id}`,
  app: { slug: "review-bot" },
  output: { summary: "the check summary the mail must never carry" },
  ...over,
});

export const mkStatus = (
  context: string,
  state: string,
): Record<string, unknown> => ({
  context,
  state,
  description: "the status description the mail must never carry",
  target_url: `https://ci.example.com/${context}`,
});

export const stampedWatches = (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
): WatchRow[] => {
  const metadata = fixture.sessions.get(sessionID)?.metadata ?? {};
  const rows = (metadata as Record<string, any>).chancery?.watches;
  return Array.isArray(rows) ? rows : [];
};

export const ghRow = (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
  kind: string,
): WatchRow | undefined =>
  stampedWatches(fixture, sessionID).find((row) => row.kind === kind);

export const register = async (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
  input: Record<string, unknown>,
): Promise<Record<string, any>> =>
  JSON.parse(
    (
      await tool(fixture, "watcher_register").execute(input, {
        sessionID,
      })
    ).content,
  );

export const envelope = (text: string) => {
  assert.ok(text.startsWith("<system-reminder>"), text);
  assert.ok(text.endsWith("</system-reminder>"), text);
  return text;
};

export const githubOptions = (gh: { url: string }) => ({
  token: GH_TOKEN,
  url: gh.url,
});

// One booted watcher over a fresh fake, for the body to drive.
export async function withWatcher(
  state: GhState,
  body: (fixture: ReturnType<typeof fakeContext>) => Promise<void>,
  env: Parameters<typeof withEnv>[0] = {},
) {
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([
      { id: "ses-1", metadata: {} },
      { id: "ses-2", metadata: {} },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05", ...env }, async () => {
      const cleanup = await boot(fixture);
      try {
        await body(fixture);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
}

// Waits until the fake has answered `count` more reads on the route, so a
// "nothing woke" assertion stands on passes that really ran.
export async function passesOver(state: GhState, route: string, count: number) {
  const seen = () => state.calls.filter((call) => call.includes(route)).length;
  const floor = seen();
  await waitFor(() => seen() >= floor + count);
}

// Registers a branch watch on the state's head with debug notes on, and
// returns the first head.ci.incomplete line once no mail has woken.
export async function incompleteLine(state: GhState): Promise<string> {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    let line = "";
    await withWatcher(
      state,
      async (fixture) => {
        await register(fixture, "ses-1", {
          kind: "github-branch",
          repo: REPO,
          ref: "main",
        });
        await waitFor(() =>
          logged.some((entry) => entry.includes("head.ci.incomplete")),
        );
        line = logged.find((entry) => entry.includes("head.ci.incomplete"))!;
        assert.equal(fixture.mails.length, 0);
      },
      { MEMORY_SPAN_LOG: "debug" },
    );
    return line;
  } finally {
    console.error = original;
  }
}
