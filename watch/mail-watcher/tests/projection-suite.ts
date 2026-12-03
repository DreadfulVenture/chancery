import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boot as harnessBoot } from "./watcher-harness.ts";

// The PR-state projection (PRJ-406) as the watcher's poll pass writes it:
// per watched repo, the pass walks the open-PR list to its empty page,
// reads the reviews per open PR and the commit statuses per head sha, and
// mirrors them into a local SQLite file through zod — wholesale, with
// every row stamped by its syncedAt. The reads ride the Forgejo REST API
// (the fake here serves the same routes on a loopback port); a PR the
// list does not name gets a direct pull-request read before its row
// closes or leaves — the list's silence is never a removal's license.
// Every URL is example.invalid or loopback; no real host name appears
// here.

type ToolDef = {
  name: string;
  description: string;
  input: unknown;
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
};

type ReviewSpec = {
  id: number;
  reviewer: string;
  state: string;
  body?: string;
  submittedAt: string;
  url?: string;
};

// `flavor` picks the field name the status leaf carries its state in —
// `status` on the gitea-shaped leaf, `state` on the combined-status
// flavor — so both spellings get a leg.
type StatusSpec = {
  context: string;
  state: string;
  description?: string;
  flavor?: "state" | "status";
};

type PrSpec = {
  index: number;
  title: string;
  state: string;
  draft?: boolean;
  headSha: string;
  // The PR's head ref as Forgejo serves it: the source branch's name.
  // A branch-like default; a fixture row can name the exact branch.
  headRef?: string;
  baseRef: string;
  reviews: ReviewSpec[];
  statuses: StatusSpec[];
};

// The direct pull-request read's override for one PR — what the sweep's
// live word says when it differs from the list. `notFound` makes the
// route answer 404.
type RecordOverride = {
  notFound?: boolean;
  state?: string;
  merged?: boolean;
  mergedAt?: string | null;
  closedAt?: string | null;
};

type FakeState = {
  repos: Map<string, PrSpec[]>;
  // When set, the PR list read answers this raw value instead of the
  // fixture rows — a shape the projection must refuse.
  listAnswer?: unknown;
  listFails?: boolean;
  // Pages of the PR list walk whose read fails (1-based).
  listPagesFails?: Set<number>;
  reviewsFails?: Set<number>;
  statusesFails?: Set<string>;
  // The sweep's direct reads answer these per PR; absent, the record
  // derives from the list's spec.
  records: Map<number, RecordOverride>;
  calls: Array<{ method: string; path: string; query: Record<string, string> }>;
};

type SessionRow = { id: string; metadata?: Record<string, unknown> };

export async function waitFor(
  probe: () => boolean,
  limit = 1200,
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

export function settleOnce() {
  return new Promise((resolve) => setTimeout(resolve, 2));
}

// The fake host: sessions, tools, and the entry options the watcher's
// setup reads. The mcp domain is gone from the watcher's surface — the
// reads ride the REST client the options carry.
export function fakeContext(
  listRows: SessionRow[] = [],
  options: unknown = {},
) {
  const sessions = new Map<
    string,
    SessionRow & { metadata?: Record<string, unknown> }
  >();
  for (const row of listRows) sessions.set(row.id, structuredClone(row));
  const tools = new Map<string, ToolDef>();
  const mails: Array<{ sessionID: string; text: string }> = [];
  const ctx: any = {
    options,
    tool: {
      transform: async (
        fn: (editor: { add: (tool: ToolDef) => void }) => void,
      ) => {
        fn({
          add: (tool: ToolDef) => {
            tools.set(tool.name, tool);
          },
        });
        return { dispose: async () => {} };
      },
    },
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
    event: { subscribe: async function* () {} },
  };
  return { ctx, tools, sessions, mails };
}

// The fake Forgejo: a REST server on loopback answering the routes the
// watcher reads, with the fixtures' paging honored — a page shorter than
// the limit asked is the tail, an empty page the end.
export function mcpState(): FakeState {
  return {
    repos: new Map(),
    listAnswer: undefined,
    listFails: false,
    listPagesFails: new Set<number>(),
    reviewsFails: new Set<number>(),
    statusesFails: new Set<string>(),
    records: new Map(),
    calls: [],
  };
}

export async function startForgejo(state: FakeState) {
  const server = http.createServer((req, res) => {
    const route = new URL(req.url ?? "/", "http://x");
    const fail = (code: number, text: string) => {
      res.writeHead(code, { "content-type": "text/plain" });
      res.end(text);
    };
    const answer = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    state.calls.push({
      method: req.method ?? "",
      path: route.pathname,
      query: Object.fromEntries(route.searchParams.entries()),
    });
    const match = /^\/api\/v1\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(
      route.pathname,
    );
    if (!match) {
      fail(404, "no such route");
      return;
    }
    const [, owner, name, rest] = match;
    const rows = state.repos.get(`${owner}/${name}`) ?? [];
    const limit = Math.max(1, Number(route.searchParams.get("limit") ?? 50));
    const page = Math.max(1, Number(route.searchParams.get("page") ?? 1));
    const window = <T>(rowsIn: T[]): T[] =>
      rowsIn.slice((page - 1) * limit, page * limit);
    if (rest === "pulls") {
      if (state.listFails || state.listPagesFails?.has(page)) {
        fail(500, "the repo's pull-request list could not be read");
        return;
      }
      if (state.listAnswer !== undefined) {
        answer(state.listAnswer);
        return;
      }
      answer(
        window(rows).map((pr) => ({
          index: pr.index,
          title: pr.title,
          state: pr.state,
          draft: pr.draft === true,
          head: {
            ref: pr.headRef ?? `pr-${pr.index}`,
            sha: pr.headSha,
          },
          base: { ref: pr.baseRef, sha: "0".repeat(40) },
          merged: false,
          merged_at: null,
          closed_at: null,
        })),
      );
      return;
    }
    const pull = /^pulls\/(\d+)(\/reviews)?$/.exec(rest);
    if (pull) {
      const index = Number(pull[1]);
      const pr = rows.find((row) => row.index === index);
      if (pull[2] === "/reviews") {
        if (!pr || state.reviewsFails?.has(index)) {
          fail(500, "the pull request's reviews could not be read");
          return;
        }
        answer(
          window(pr.reviews).map((review) => ({
            id: review.id,
            user: { login: review.reviewer },
            state: review.state,
            ...(review.body !== undefined ? { body: review.body } : {}),
            submitted_at: review.submittedAt,
            ...(review.url ? { html_url: review.url } : {}),
          })),
        );
        return;
      }
      const override = state.records.get(index);
      if (override?.notFound) {
        fail(404, "the pull request does not exist");
        return;
      }
      if (override) {
        answer({
          index,
          state: override.state ?? "open",
          merged: override.merged ?? false,
          merged_at: override.mergedAt ?? null,
          closed_at: override.closedAt ?? null,
          head: { sha: pr?.headSha ?? `s${index}` },
          base: { ref: pr?.baseRef ?? "main" },
        });
        return;
      }
      if (!pr) {
        fail(404, "the pull request does not exist");
        return;
      }
      answer({
        index,
        state: pr.state,
        merged: false,
        merged_at: null,
        closed_at: null,
        head: { sha: pr.headSha },
        base: { ref: pr.baseRef },
      });
      return;
    }
    const statuses = /^commits\/([^/]+)\/statuses$/.exec(rest);
    if (statuses) {
      const sha = decodeURIComponent(statuses[1]);
      const pr = rows.find((row) => row.headSha === sha);
      if (!pr || state.statusesFails?.has(sha)) {
        fail(500, "the commit's statuses could not be read");
        return;
      }
      answer(
        window(pr.statuses).map((leaf) => ({
          context: leaf.context,
          [leaf.flavor ?? "status"]: leaf.state,
          ...(leaf.description !== undefined
            ? { description: leaf.description }
            : {}),
        })),
      );
      return;
    }
    fail(404, "no such route");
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

export const fixtureOptions = (dbPath: string, url: string) => ({
  watcher: {
    forgejoUrl: url,
    forgejoToken: "fake-token",
    pollSeconds: 0.05,
    dbPath,
  },
});

export async function boot(fixture: ReturnType<typeof fakeContext>) {
  const cleanup = await harnessBoot(fixture.ctx);
  return cleanup;
}

export const makePr = (over: Partial<PrSpec> & { index: number }): PrSpec => ({
  title: `pr ${over.index} change`,
  state: "open",
  headSha: `sha-${over.index}-${"a".repeat(32)}`,
  baseRef: "main",
  reviews: [],
  statuses: [],
  ...over,
});

export const newDb = () =>
  join(mkdtempSync(join(tmpdir(), "forgejo-projection-")), "pr-state.db");

// node:sqlite answers rows with null prototypes; the deepEquals compare
// plain literals.
export const plain = (rows: unknown) => JSON.parse(JSON.stringify(rows));

// A second connection over the projection file for the assertions; the
// projection file does not exist until the first sync creates it, and a
// query against it before that says so — both read as "nothing yet", so
// a waitFor keeps polling instead of tripping.
export function openReader(dbPath: string) {
  const rows = (sql: string, ...params: unknown[]) => {
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath);
    } catch {
      return [];
    }
    try {
      return db.prepare(sql).all(...(params as never[]));
    } catch (error) {
      if (String(error).includes("no such table")) return [];
      throw error;
    } finally {
      db.close();
    }
  };
  return { rows };
}

export const captureErrors = async (fn: () => Promise<void>) => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return logged;
};

export const callsOf = (state: FakeState, fragment: string) =>
  state.calls.filter((call) => call.path.includes(fragment)).length;

// The list read's own path, matched whole: a fragment match would also
// count the per-PR direct reads the sweep makes.
export const listCalls = (state: FakeState, owner: string, name: string) =>
  state.calls.filter(
    (call) => call.path === `/api/v1/repos/${owner}/${name}/pulls`,
  ).length;
