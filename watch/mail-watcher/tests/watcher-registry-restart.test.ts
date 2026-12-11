// The watch registry's durability scenarios (DV-689 half one): the
// registry's own store file, a restart against the same store with the
// delivered markers intact, the recovery-backlog rule (a review landing
// while the table was down is found on the next poll after recovery),
// a boot whose host adoption cannot run, and the degraded start's named
// refusals. Every leg runs against loopback fakes the test spins up
// itself — never the live forge.

import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startDaemon } from "../daemon/daemon.ts";
import { routeClient, routeConfig } from "../route-client.ts";
import { openWatchRegistry } from "../kernel/watch-store.ts";

const TOKEN = "sekrit-forgejo-token-e59";
const HOST_PASSWORD = "sekrit-host-password-1d9";
const REPO = "acme/widgets";
const PR = 7;

async function waitFor(
  probe: () => boolean | Promise<boolean>,
  limit = 2000,
): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    let held = false;
    try {
      held = await probe();
    } catch {
      held = false;
    }
    if (held) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("waitFor: condition never held");
}

// The fake Forgejo: repo acme/widgets, open pull request 7, no reviews
// until the test feeds some, one Actions run for the run watch.
async function startForgejo() {
  const pulls: Record<number, Record<string, unknown>> = {
    [PR]: {
      index: PR,
      title: "watched change",
      state: "open",
      draft: false,
      head: { ref: "dv-689-branch", sha: "sha-7" },
      base: { ref: "main" },
      merged: false,
      merged_at: null,
      closed_at: null,
    },
  };
  let reviews: Array<Record<string, unknown>> = [];
  const runs: Record<number, Record<string, unknown>> = {
    18197: {
      id: 18197,
      status: "running",
      head_sha: "sha-7",
      run_number: 62,
      html_url: `https://example.invalid/${REPO}/actions/runs/18197`,
    },
  };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const route = url.pathname.replace(/^\/api\/v1/, "");
      const answer = (payload: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      const refuse = () => {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end("{}");
      };
      if (request.method === "GET" && route === `/repos/${REPO}/pulls`) {
        const limit = Math.max(1, Number(url.searchParams.get("limit") ?? 50));
        const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
        const open = Object.values(pulls).filter((row) => row.state === "open");
        answer(open.slice((page - 1) * limit, page * limit));
        return;
      }
      const pr = route.match(new RegExp(`^/repos/${REPO}/pulls/(\\d+)$`));
      if (request.method === "GET" && pr) {
        const row = pulls[Number(pr[1])];
        if (!row) {
          refuse();
          return;
        }
        answer(row);
        return;
      }
      const reviewsOf = route.match(
        new RegExp(`^/repos/${REPO}/pulls/(\\d+)/reviews$`),
      );
      if (request.method === "GET" && reviewsOf) {
        answer(reviews);
        return;
      }
      // The issue timeline's route (DV-787): the scheduled-merge read's surface; the
      // scenarios here never schedule a merge, so it answers an empty page.
      const timeline = route.match(
        new RegExp(`^/repos/${REPO}/issues/(\\d+)/timeline$`),
      );
      if (request.method === "GET" && timeline) {
        answer([]);
        return;
      }
      const runsList = route.match(new RegExp(`^/repos/${REPO}/actions/runs$`));
      if (request.method === "GET" && runsList) {
        const sha = url.searchParams.get("head_sha") ?? "";
        const matches = Object.values(runs).filter(
          (run) => run.head_sha === sha,
        );
        answer({ workflow_runs: matches });
        return;
      }
      const oneRun = route.match(
        new RegExp(`^/repos/${REPO}/actions/runs/(\\d+)$`),
      );
      if (request.method === "GET" && oneRun) {
        const run = runs[Number(oneRun[1])];
        if (!run) {
          refuse();
          return;
        }
        answer(run);
        return;
      }
      const runJobs = route.match(
        new RegExp(`^/repos/${REPO}/actions/runs/(\\d+)/jobs$`),
      );
      if (request.method === "GET" && runJobs) {
        answer([]);
        return;
      }
      refuse();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
    setReviews: (next: Array<Record<string, unknown>>) => {
      reviews = next;
    },
    finishRun: (id: number, status: string) => {
      const run = runs[id];
      if (run) run.status = status;
    },
    // The head push: a new head sha and the run that head's CI carries.
    pushHead: (sha: string, runId: number) => {
      pulls[PR].head.sha = sha;
      runs[runId] = {
        id: runId,
        status: "running",
        head_sha: sha,
        run_number: 63,
        html_url: `https://example.invalid/${REPO}/actions/runs/${runId}`,
      };
    },
  };
}

// The fake opencode server, shared across daemon restarts so a second
// daemon adopts the first one's stamps: the sessions persist, the
// synthetic posts are the mail. `paged` turns /api/session into a
// one-session-per-request walk with cursored continuation — the real
// host's pagination, which the plain shape answers all at once — and
// `getFails` breaks the single-session read, the confident-empty
// scenario's lever.
async function startFakeHost(
  options: { listFails?: boolean; getFails?: boolean; paged?: boolean } = {},
) {
  const sessions = new Map<
    string,
    { id: string; metadata: Record<string, unknown> }
  >([["ses-coordinator", { id: "ses-coordinator", metadata: {} }]]);
  const pageOrder: string[] = ["ses-coordinator"];
  const mails: Array<{ sessionID: string; text: string }> = [];
  const eventStreams: Array<http.ServerResponse> = [];
  let listBroken = options.listFails ?? false;
  let getBroken = options.getFails ?? false;
  // The paged walk's failure lever and its read record: failListAt
  // makes every /api/session read at or past that page offset answer
  // 500 until it is cleared, and pageReads records every offset the
  // walk asked for — the no-re-read pin's evidence.
  let listFailAt: number | null = null;
  const pageReads: number[] = [];
  if (options.paged) {
    sessions.clear();
    pageOrder.length = 0;
  }

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const answer = (payload: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "GET" && url.pathname === "/api/session") {
        if (listBroken) {
          response.writeHead(500, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        if (options.paged) {
          const offset = Number(url.searchParams.get("cursor") ?? 0) || 0;
          pageReads.push(offset);
          if (listFailAt !== null && offset >= listFailAt) {
            response.writeHead(500, { "Content-Type": "application/json" });
            response.end("{}");
            return;
          }
          const id = pageOrder[offset];
          if (id === undefined) {
            answer({ data: [], cursor: {} });
            return;
          }
          answer({
            data: [structuredClone(sessions.get(id))],
            cursor:
              offset + 1 < pageOrder.length ? { next: String(offset + 1) } : {},
          });
          return;
        }
        answer({ data: [...sessions.values()], cursor: {} });
        return;
      }
      const synthetic = url.pathname.match(
        /^\/api\/session\/([^/]+)\/synthetic$/,
      );
      if (request.method === "POST" && synthetic) {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          text?: string;
        };
        mails.push({
          sessionID: decodeURIComponent(synthetic[1]),
          text: parsed.text ?? "",
        });
        answer({ data: { ok: true } });
        return;
      }
      const record = url.pathname.match(/^\/api\/session\/([^/]+)$/);
      if (request.method === "GET" && record) {
        if (getBroken) {
          response.writeHead(500, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        const row = sessions.get(decodeURIComponent(record[1]));
        if (!row) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        answer({ data: structuredClone(row) });
        return;
      }
      if (request.method === "PATCH" && record) {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          metadata?: Record<string, unknown>;
        };
        const row = sessions.get(decodeURIComponent(record[1]));
        if (!row) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        row.metadata = structuredClone(parsed.metadata ?? {});
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/event") {
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          Connection: "keep-alive",
        });
        response.write('data: {"type":"server.connected","data":{}}\n\n');
        eventStreams.push(response);
        request.on("close", () => {
          const at = eventStreams.indexOf(response);
          if (at >= 0) eventStreams.splice(at, 1);
        });
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    mails,
    close: () =>
      new Promise<void>((done) => {
        for (const stream of eventStreams) stream.end();
        server.close(() => done());
      }),
    setListBroken: (broken: boolean) => {
      listBroken = broken;
    },
    setGetBroken: (broken: boolean) => {
      getBroken = broken;
    },
    failListAt: (page: number | null) => {
      listFailAt = page;
    },
    pageReads: () => [...pageReads],
    // A session the paginated /api/session walk serves in order; the
    // plain shape ignores it.
    pageSession: (row: { id: string; metadata: Record<string, unknown> }) => {
      sessions.set(row.id, structuredClone(row));
      pageOrder.push(row.id);
    },
  };
}

// The boot leg the scenarios share: the host's registration file under
// a private XDG_STATE_HOME, the forge url, and the projection database
// whose watch_registry table is the registry's durable store.
type Boot = {
  stateHome: string;
  forgejoUrl: string;
  dbPath: string;
  hostUrl: string;
};

const bootBlock = (boot: Boot) => ({
  forgejoUrl: boot.forgejoUrl,
  pollSeconds: 0.02,
  dbPath: boot.dbPath,
});

const writeFileOf = (boot: Boot, hostUrl: string) => {
  mkdirSync(join(boot.stateHome, "opencode"), { recursive: true });
  writeFileSync(
    join(boot.stateHome, "opencode", "service.json"),
    JSON.stringify({ url: hostUrl, password: HOST_PASSWORD }),
    { mode: 0o600 },
  );
};

test("the watch store round-trips rows across an open over the projection database", () => {
  const dir = mkdtempSync(join(tmpdir(), "watcher-store-"));
  const path = join(dir, "pr-state.db");
  try {
    const store = openWatchRegistry(path);
    store.put({
      id: "w-1",
      session: "ses-1",
      kind: "pr-reviews",
      repo: "acme/widgets",
      ref: "7",
      delivered: { "163": true },
    });
    store.put({
      id: "w-2",
      session: "ses-1",
      kind: "run",
      repo: "acme/widgets",
      ref: "18197",
      delivered: {},
    });
    assert.deepEqual(
      store.loadAll().map((row) => row.id),
      ["w-1", "w-2"],
    );
    store.del("w-1");
    assert.deepEqual(
      store.loadAll().map((row) => row.id),
      ["w-2"],
    );
    store.close();
    // A fresh open over the same file keeps what the last one wrote.
    const reopened = openWatchRegistry(path);
    assert.deepEqual(
      reopened.loadAll().map((row) => row.id),
      ["w-2"],
    );
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("register, restart the daemon against the same store, and the watches stay live with their delivered markers intact; a review landing while the table was down wakes after recovery", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-restart-"));
  const boot: Boot = {
    stateHome,
    forgejoUrl: forgejo.url,
    dbPath: join(stateHome, "pr-state.db"),
    hostUrl: host.url,
  };
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileOf(boot, host.url);
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const reviewsWatch = (await client.register(
      {
        kind: "pr-reviews",
        repo: REPO,
        ref: String(PR),
        note: "auto: dispatch ses-coordinator",
      },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(reviewsWatch.outcome, "registered");
    const runWatch = (await client.register(
      {
        kind: "run",
        repo: REPO,
        ref: "18197",
        note: "auto: dispatch ses-coordinator",
      },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(runWatch.outcome, "registered");

    // A review lands and wakes before the restart: the delivered marker
    // is the restart-survival assert.
    forgejo.setReviews([
      {
        id: 163,
        user: { login: "zenigata" },
        state: "APPROVED",
        submitted_at: "2026-12-04T17:30:00Z",
        html_url: `https://example.invalid/${REPO}/pulls/${PR}#issuecomment-15302`,
      },
    ]);
    await waitFor(() => host.mails.length === 1);
    assert.ok(host.mails[0].text.includes("review 163 by zenigata"));

    // The restart: the deploy wave's shape — the daemon stops, the
    // store and the host's stamps keep their rows.
    await daemon.stop();
    daemon = undefined;
    assert.equal(host.mails.length, 1);

    // A review lands while the table is down: no daemon serves it.
    forgejo.setReviews([
      {
        id: 163,
        user: { login: "zenigata" },
        state: "APPROVED",
        submitted_at: "2026-12-04T17:30:00Z",
        html_url: `https://example.invalid/${REPO}/pulls/${PR}#issuecomment-15302`,
      },
      {
        id: 164,
        user: { login: "nalabelle" },
        state: "REQUEST_CHANGES",
        submitted_at: "2026-12-04T17:40:00Z",
        html_url: `https://example.invalid/${REPO}/pulls/${PR}#issuecomment-15303`,
      },
    ]);

    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client2 = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const listed = (await client2.list("ses-coordinator")) as {
      rows?: Array<Record<string, unknown>>;
    };
    const rows = listed.rows ?? [];
    assert.deepEqual(
      rows.map((row) => row.kind).sort(),
      ["pr-reviews", "run"],
      "the watches are live after the restart",
    );
    const reviewRow = rows.find((row) => row.kind === "pr-reviews")!;
    assert.deepEqual(
      Object.keys(reviewRow.delivered as Record<string, unknown>),
      ["163"],
      "the delivered markers survived",
    );

    // The downtime review: unmarked, found on the next poll after
    // recovery — the recovery-backlog rule.
    await waitFor(() => host.mails.length === 2);
    assert.ok(host.mails[1].text.includes("review 164 by nalabelle"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(host.mails.length, 2, "no replay of the spent review");

    // The projection database carries the rows the second boot loaded.
    const db = new DatabaseSync(boot.dbPath, { readOnly: true });
    const stored = db
      .prepare("SELECT id, session FROM watch_registry ORDER BY id")
      .all() as Array<{ id: string; session: string }>;
    db.close();
    assert.equal(stored.length, 2);
    assert.ok(stored.every((row) => row.session === "ses-coordinator"));
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("a boot whose host adoption cannot run keeps the watches the store carries, and adopts nothing silently empty", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-adoption-"));
  const boot: Boot = {
    stateHome,
    forgejoUrl: forgejo.url,
    dbPath: join(stateHome, "pr-state.db"),
    hostUrl: host.url,
  };
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileOf(boot, host.url);
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    await client.register(
      { kind: "pr-reviews", repo: REPO, ref: String(PR) },
      "ses-coordinator",
    );
    await daemon.stop();
    daemon = undefined;

    // The deploy wave's boot-order shape: the second daemon starts while
    // the host's session walk cannot run. The store's rows answer
    // anyway — the registry is not silently empty.
    host.setListBroken(true);
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client2 = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const listed = (await client2.list("ses-coordinator")) as {
      rows?: Array<Record<string, unknown>>;
    };
    assert.deepEqual(
      (listed.rows ?? []).map((row) => row.kind),
      ["pr-reviews"],
    );

    // The walk retries: when the host starts answering, the stamps
    // adopt (the same row, markers intact).
    host.setListBroken(false);
    forgejo.setReviews([
      {
        id: 165,
        user: { login: "zenigata" },
        state: "APPROVED",
        submitted_at: "2026-12-04T17:50:00Z",
        html_url: `https://example.invalid/${REPO}/pulls/${PR}#issuecomment-15304`,
      },
    ]);
    await waitFor(() => host.mails.length === 1);
    assert.ok(host.mails[0].text.includes("review 165 by zenigata"));
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("a watch table that cannot load starts degraded: the named error on the route's list and register, never a silent empty list", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-degraded-"));
  const boot: Boot = {
    stateHome,
    forgejoUrl: forgejo.url,
    dbPath: join(stateHome, "pr-state.db"),
    hostUrl: host.url,
  };
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileOf(boot, host.url);
    // The store file is not a database: the open throws, the kernel
    // degrades, the route answers the named error.
    writeFileSync(boot.dbPath, "this is not a sqlite file");
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    // The route answers the named error and the client throws it: the
    // tool surface says the degraded reason, never a silent empty list.
    await assert.rejects(
      client.list("ses-coordinator"),
      /watch registry is degraded.*failed to open/s,
    );
    await assert.rejects(
      client.register(
        { kind: "pr-reviews", repo: REPO, ref: String(PR) },
        "ses-coordinator",
      ),
      /watch registry is degraded/s,
    );
    assert.equal(host.mails.length, 0);
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("the composite end to end: register, a review wake, a head push, and the new head's CI verdict wake — through the real daemon", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-dv689-e2e-"));
  const boot: Boot = {
    stateHome,
    forgejoUrl: forgejo.url,
    dbPath: join(stateHome, "pr-state.db"),
    hostUrl: host.url,
  };
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileOf(boot, host.url);
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const watch = (await client.register(
      { kind: "pr-ci", repo: REPO, ref: String(PR) },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(watch.outcome, "registered");

    // The backlog: no reviews, the head's run still running — nothing
    // wakes at register.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(host.mails.length, 0);

    // A review lands: one wake.
    forgejo.setReviews([
      {
        id: 163,
        user: { login: "zenigata" },
        state: "APPROVED",
        submitted_at: "2026-12-04T17:30:00Z",
        html_url: `https://example.invalid/${REPO}/pulls/${PR}#issuecomment-15302`,
      },
    ]);
    await waitFor(() => host.mails.length === 1);
    assert.ok(host.mails[0].text.includes("Forgejo mail — watch review"));

    // The run finishes: the head's CI verdict wakes.
    forgejo.finishRun(18197, "success");
    await waitFor(() => host.mails.length === 2);
    assert.ok(
      host.mails[1].text.includes("Forgejo mail — watch verdict"),
      host.mails[1].text,
    );
    assert.ok(host.mails[1].text.includes("run 18197 (#62) — success"));

    // A head push: the new head's run is a fresh round and its verdict
    // wakes, one mail per event so far.
    forgejo.pushHead("sha-8", 18200);
    await new Promise((resolve) => setTimeout(resolve, 60));
    forgejo.finishRun(18200, "success");
    await waitFor(() => host.mails.length === 3);
    assert.ok(host.mails[2].text.includes("run 18200 (#63) — success"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(host.mails.length, 3, "delivered once, ever");
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

// The adoption bound's pin (DV-689): a watch-bearing session beyond the
// old 10-page cap — and beyond the walk's per-attempt bound, so the pin
// crosses the pause-and-resume too — is adopted: the walk exhausts the
// host's session list, the row lands in the durable store, and the
// route's list serves it.
test("adoption reaches a watch-bearing session beyond the old page cap: the walk exhausts the list, pausing and resuming at its bound", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost({ paged: true });
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-cap-"));
  const boot: Boot = {
    stateHome,
    forgejoUrl: forgejo.url,
    dbPath: join(stateHome, "pr-state.db"),
    hostUrl: host.url,
  };
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileOf(boot, host.url);
    // 51 filler sessions ahead of the watch-bearing one: page 52 sits
    // past the old 10-page cap and past the walk's 50-page bound, so
    // the boot must pause at the bound and resume from the cursor.
    for (let i = 0; i < 51; i += 1) {
      host.pageSession({ id: `ses-filler-${i}`, metadata: {} });
    }
    host.pageSession({
      id: "ses-far",
      metadata: {
        chancery: {
          watches: [
            {
              id: "w-far",
              session: "ses-far",
              kind: "pr-reviews",
              repo: REPO,
              ref: String(PR),
              delivered: {},
            },
          ],
        },
      },
    });
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );

    // The adoption's store backfill: the row the stamps held is now the
    // store's too, so no restart can lose it again.
    await waitFor(() => {
      const db = new DatabaseSync(boot.dbPath, { readOnly: true });
      try {
        const stored = db
          .prepare("SELECT id, session FROM watch_registry")
          .all() as Array<{ id: string; session: string }>;
        return stored.length === 1 && stored[0].id === "w-far";
      } finally {
        db.close();
      }
    });
    const listed = (await client.list("ses-far")) as {
      rows?: Array<Record<string, unknown>>;
    };
    assert.deepEqual(
      (listed.rows ?? []).map((row) => row.id),
      ["w-far"],
    );
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

// The confident-empty pin (DV-689): the host's single-session read
// fails, the stamps leg of the list is down, and the list still serves
// the store's rows — a failed read never presents as a confident empty
// table. The duplicate check rides the same store-loaded registry and
// answers existing for the row it holds.
test("a failed session read never presents as a confident empty list: the store's rows answer", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost({ getFails: true });
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-blindread-"));
  const boot: Boot = {
    stateHome,
    forgejoUrl: forgejo.url,
    dbPath: join(stateHome, "pr-state.db"),
    hostUrl: host.url,
  };
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileOf(boot, host.url);
    // The store holds the row; the host's single-session read is down,
    // so the stamps leg answers nothing and adoption adopts nothing.
    const store = openWatchRegistry(boot.dbPath);
    store.put({
      id: "w-blind",
      session: "ses-coordinator",
      kind: "pr-reviews",
      repo: REPO,
      ref: String(PR),
      delivered: { "163": true },
    });
    store.close();
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const listed = (await client.list("ses-coordinator")) as {
      rows?: Array<Record<string, unknown>>;
    };
    assert.deepEqual(
      (listed.rows ?? []).map((row) => row.id),
      ["w-blind"],
      "the store's rows answer while the session read is down",
    );
    const again = (await client.register(
      { kind: "pr-reviews", repo: REPO, ref: String(PR) },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(again.outcome, "existing");
    assert.equal(again.id, "w-blind");
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

// The retry's pin (DV-689 review 24142): a walk that fails mid-list
// resumes from the last completed page's cursor when the host
// recovers — the pages before the cursor are not read again. A
// regression back to restart-from-page-one fails this: every
// early-page offset would be served twice.
test("a mid-walk failure resumes from the cursor: the pages before it are not re-read", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost({ paged: true });
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-resume-"));
  const boot: Boot = {
    stateHome,
    forgejoUrl: forgejo.url,
    dbPath: join(stateHome, "pr-state.db"),
    hostUrl: host.url,
  };
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileOf(boot, host.url);
    for (let i = 0; i < 51; i += 1) {
      host.pageSession({ id: `ses-filler-${i}`, metadata: {} });
    }
    host.pageSession({
      id: "ses-far",
      metadata: {
        chancery: {
          watches: [
            {
              id: "w-far",
              session: "ses-far",
              kind: "pr-reviews",
              repo: REPO,
              ref: String(PR),
              delivered: {},
            },
          ],
        },
      },
    });
    // The walk's read of page 30 fails until the host recovers a
    // moment later; the retry then continues from the cursor.
    host.failListAt(30);
    setTimeout(() => host.failListAt(null), 500);
    daemon = await startDaemon({
      watcherBlock: bootBlock(boot),
      port: 0,
      webhookPort: 0,
    });

    // The adoption completed after the recovery: the row is the
    // store's, and the route's list serves it.
    await waitFor(() => {
      const db = new DatabaseSync(boot.dbPath, { readOnly: true });
      try {
        const stored = db
          .prepare("SELECT id, session FROM watch_registry")
          .all() as Array<{ id: string; session: string }>;
        return stored.length === 1 && stored[0].id === "w-far";
      } finally {
        db.close();
      }
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const listed = (await client.list("ses-far")) as {
      rows?: Array<Record<string, unknown>>;
    };
    assert.deepEqual(
      (listed.rows ?? []).map((row) => row.id),
      ["w-far"],
    );

    // Pages 0-29 were read exactly once: the retry continued from
    // page 30's cursor instead of starting over. (Page 30 itself is
    // read twice — the failed read, then the resume at it.)
    const early = host.pageReads().filter((offset) => offset < 30);
    assert.equal(early.length, 30, `pages before the cursor re-read: ${early}`);
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});
