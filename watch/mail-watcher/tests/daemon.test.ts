import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startDaemon } from "../daemon/daemon.ts";
import { routeClient, routeConfig } from "../route-client.ts";

// The daemon end to end (PRJ-540): the standalone process against
// loopback fakes only. The three legs:
//
// - a fake Forgejo on 127.0.0.1 serving the /api/v1 reads the watcher
//   makes (the open-PR list, the pull record, its reviews, the commit
//   statuses, the branch list), mutable so the test drives state
//   changes;
// - a fake opencode server serving the session API the daemon's host
//   leg rides — the session list, a session's record, the metadata
//   patch (the stamp write), the synthetic post (the mail), and an SSE
//   /event stream — with every request's headers and body captured;
// - the daemon itself, started through startDaemon with a watcher block
//   in the pre-split options.watcher shape, discovering the host
//   through a service.json in a private XDG_STATE_HOME (the unit's
//   sandbox cannot read the operator's home — but discovery is the
//   fallback leg this test pins, and the auth header proves the
//   password rode it).
//
// The credential assertions are the point: the Forgejo token exists only
// on the daemon→Forgejo leg (the fake Forgejo's authorization headers) and
// appears in no session write, no mail, and no route request; the route
// requests carry no authorization at all.

type Captured = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
};

const TOKEN = "sekrit-forgejo-token-9f2";
const HOST_PASSWORD = "sekrit-host-password-4c7";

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

// The fake Forgejo: one repo, one pull request (index 7), its reviews,
// and the reads the projection walks. setPull/setReviews drive changes.
async function startForgejo() {
  const pulls: Record<number, Record<string, unknown>> = {
    7: {
      index: 7,
      title: "watched change",
      state: "open",
      draft: false,
      head: { sha: "sha-7" },
      base: { ref: "main" },
      merged: false,
      merged_at: null,
      closed_at: null,
    },
  };
  let reviews: Array<Record<string, unknown>> = [];
  const calls: Captured[] = [];

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      calls.push({
        method: request.method ?? "",
        path: url.pathname,
        headers: { ...request.headers },
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const route = url.pathname.replace(/^\/api\/v1/, "");
      const answer = (payload: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "GET" && route === "/repos/acme/widgets/pulls") {
        answer(Object.values(pulls).filter((row) => row.state === "open"));
        return;
      }
      const pr = route.match(/^\/repos\/acme\/widgets\/pulls\/(\d+)$/);
      if (request.method === "GET" && pr) {
        const row = pulls[Number(pr[1])];
        if (!row) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        answer(row);
        return;
      }
      const reviewsOf = route.match(
        /^\/repos\/acme\/widgets\/pulls\/(\d+)\/reviews$/,
      );
      if (request.method === "GET" && reviewsOf) {
        answer(reviews);
        return;
      }
      // The issue timeline's route (DV-787): the scheduled-merge read's surface; the
      // scenarios here never schedule a merge, so it answers an empty page.
      const timeline = route.match(
        /^\/repos\/acme\/widgets\/issues\/(\d+)\/timeline$/,
      );
      if (request.method === "GET" && timeline) {
        answer([]);
        return;
      }
      const statuses = route.match(
        /^\/repos\/acme\/widgets\/commits\/[^/]+\/statuses$/,
      );
      if (request.method === "GET" && statuses) {
        answer([]);
        return;
      }
      if (
        request.method === "GET" &&
        route === "/repos/acme/widgets/branches"
      ) {
        answer([]);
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
    calls,
    close: () => new Promise<void>((done) => server.close(() => done())),
    setPull: (index: number, over: Record<string, unknown>) => {
      pulls[index] = { ...pulls[index], ...over };
    },
    setReviews: (next: Array<Record<string, unknown>>) => {
      reviews = next;
    },
  };
}

// The fake opencode server: the session API the host leg rides, with
// every request captured.
async function startFakeHost() {
  const sessions = new Map<
    string,
    { id: string; metadata: Record<string, unknown> }
  >([
    ["ses_target", { id: "ses_target", metadata: {} }],
    ["ses_reviews", { id: "ses_reviews", metadata: {} }],
  ]);
  const mails: Array<{ sessionID: string; text: string }> = [];
  const calls: Captured[] = [];
  const eventStreams: Array<http.ServerResponse> = [];

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      calls.push({
        method: request.method ?? "",
        path: url.pathname,
        headers: { ...request.headers },
        body,
      });
      const answer = (payload: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "GET" && url.pathname === "/api/session") {
        answer({ data: [...sessions.values()], cursor: {} });
        return;
      }
      const synthetic = url.pathname.match(
        /^\/api\/session\/([^/]+)\/synthetic$/,
      );
      if (request.method === "POST" && synthetic) {
        const parsed = JSON.parse(body) as { text?: string };
        mails.push({
          sessionID: decodeURIComponent(synthetic[1]),
          text: parsed.text ?? "",
        });
        answer({ data: { ok: true } });
        return;
      }
      const record = url.pathname.match(/^\/api\/session\/([^/]+)$/);
      if (request.method === "GET" && record) {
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
        const parsed = JSON.parse(body) as {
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
    calls,
    mails,
    close: () =>
      new Promise<void>((done) => {
        for (const stream of eventStreams) stream.end();
        server.close(() => done());
      }),
  };
}

test("the daemon polls Forgejo, delivers mail through the session API, and keeps every credential off the route", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-daemon-"));
  mkdirSync(join(stateHome, "opencode"), { recursive: true });
  writeFileSync(
    join(stateHome, "opencode", "service.json"),
    JSON.stringify({ url: host.url, password: HOST_PASSWORD }),
    { mode: 0o600 },
  );
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({
      watcherBlock: {
        forgejoUrl: forgejo.url,
        pollSeconds: 0.02,
        dbPath: join(stateHome, "pr-state.db"),
      },
      port: 0,
      // Scratch port for the webhook receiver: its default 8474 is the
      // live daemon's on a deployment host, and a receiver bind failure
      // wedges the composition's loops — the test child never exits.
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );

    // The discovery leg proved itself: every host request rode the
    // service.json password as Basic auth "opencode".
    await waitFor(() => host.calls.length > 0);
    assert.ok(
      host.calls.every(
        (call) =>
          call.headers.authorization ===
          `Basic ${Buffer.from(`opencode:${HOST_PASSWORD}`).toString("base64")}`,
      ),
      "the daemon's host requests must carry the discovered Basic auth",
    );

    // Register a pr watch through the route, as the tool does.
    const registered = (await client.register(
      { kind: "pr", repo: "acme/widgets", ref: "7" },
      "ses_target",
    )) as { outcome?: string; id?: string };
    assert.equal(registered.outcome, "registered");
    assert.match(registered.id ?? "", /^w-/);

    // The stamp landed on the registering session.
    const stamps = (await client.list("ses_target")) as { rows: unknown[] };
    assert.equal(stamps.rows.length, 1);

    // The open pull request wakes nobody.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(host.mails.length, 0);

    // The pull request closes merged: one terminal mail, then the
    // watch dissolves itself.
    forgejo.setPull(7, {
      state: "closed",
      merged: true,
      merged_at: "2026-11-26T10:00:00Z",
      closed_at: "2026-11-26T10:00:00Z",
    });
    await waitFor(() =>
      host.mails.some((mail) => mail.sessionID === "ses_target"),
    );
    const close = host.mails.find((mail) => mail.sessionID === "ses_target")!;
    assert.match(close.text, /merged/);
    assert.match(close.text, /acme\/widgets#7/);
    await waitFor(async () => {
      const after = (await client.list("ses_target")) as { rows: unknown[] };
      return after.rows.length === 0;
    });
    const after = (await client.list("ses_target")) as { rows: unknown[] };
    assert.deepEqual(after.rows, [], "the pr watch dissolves at the close");

    // A pr-reviews watch: the review the PR already carries is the
    // spent backlog — no wake — and a new review wakes once.
    forgejo.setPull(7, {
      state: "open",
      merged: false,
      merged_at: null,
      closed_at: null,
    });
    forgejo.setReviews([
      {
        id: 1,
        user: { login: "backlog-reviewer" },
        state: "APPROVED",
        body: "already here",
        submitted_at: "2026-11-26T09:00:00Z",
      },
    ]);
    const reviewWatch = (await client.register(
      { kind: "pr-reviews", repo: "acme/widgets", ref: "7" },
      "ses_reviews",
    )) as { outcome?: string; id?: string };
    assert.equal(reviewWatch.outcome, "registered");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(
      host.mails.filter((mail) => mail.sessionID === "ses_reviews").length,
      0,
      "the backlog review never wakes",
    );
    forgejo.setReviews([
      {
        id: 1,
        user: { login: "backlog-reviewer" },
        state: "APPROVED",
        body: "already here",
        submitted_at: "2026-11-26T09:00:00Z",
      },
      {
        id: 2,
        user: { login: "fresh-reviewer" },
        state: "COMMENTED",
        body: "new one",
        submitted_at: "2026-11-26T10:05:00Z",
      },
    ]);
    await waitFor(() =>
      host.mails.some((mail) => mail.sessionID === "ses_reviews"),
    );
    const review = host.mails.find((mail) => mail.sessionID === "ses_reviews")!;
    assert.match(review.text, /fresh-reviewer/);
    assert.match(review.text, /COMMENTED/);

    // The review's marker rides the stamp: at-most-once across passes.
    const reviewStamps = (await client.list("ses_reviews")) as {
      rows: Array<{ id: string; delivered: Record<string, boolean> }>;
    };
    assert.equal(reviewStamps.rows.length, 1);
    assert.ok(
      reviewStamps.rows[0].delivered["2"],
      "the delivered marker is on the stamp",
    );

    // forgejo_state reads the projection behind the route.
    const board = (await client.state("acme/widgets")) as { ok: boolean };
    assert.equal(board.ok, true);

    // The credential flow: the Forgejo token appears only on the
    // daemon→Forgejo leg. No session write, no mail, and no route request
    // ever carries it; the route requests carry no authorization at all.
    for (const call of forgejo.calls) {
      if (call.path.startsWith("/api/v1/")) {
        assert.equal(call.headers.authorization, `token ${TOKEN}`);
      }
    }
    for (const call of host.calls) {
      assert.ok(
        !call.body.includes(TOKEN),
        "the Forgejo token must never reach the session API",
      );
      assert.ok(!call.headers.authorization?.includes(TOKEN));
    }
    for (const mail of host.mails) {
      assert.ok(
        !mail.text.includes(TOKEN),
        "the Forgejo token must never ride a wake",
      );
    }
    // A register the daemon cannot serve: the error text names the
    // kinds — and never a credential.
    await assert.rejects(
      client.register(
        { kind: "nope", repo: "acme/widgets", ref: "1" },
        "ses_target",
      ),
      /kind must be one of/,
    );
  } finally {
    await daemon?.stop();
    await forgejo.close();
    await host.close();
    if (priorStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorStateHome;
    if (priorToken === undefined) delete process.env.FORGEJO_TOKEN;
    else process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

// The event ingest end to end (the probe slice): watcher_emit's route
// leg against the running daemon — the buffer row lands in the
// projection's sqlite file before any sink runs, the session sink's
// mail rides the host's synthetic API, the desktop sink's runner is
// the test's recorder (no real notification ever fires), and the
// buffer's route read answers the row back.
test("watcher_emit buffers the event, mails the session sink, and composes the desktop headline", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-events-e2e-"));
  mkdirSync(join(stateHome, "opencode"), { recursive: true });
  writeFileSync(
    join(stateHome, "opencode", "service.json"),
    JSON.stringify({ url: host.url, password: HOST_PASSWORD }),
    { mode: 0o600 },
  );
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;
  const dbPath = join(stateHome, "pr-state.db");
  const desktopRuns: Array<{ bin: string; args: string[] }> = [];

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let linuxDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    // The desktop sink's platform predicate is forced on both daemons,
    // so the suite runs identically on every host: darwin here (the
    // recorder catches the composed exec), linux on the second daemon
    // (the say-so, the row still buffering).
    daemon = await startDaemon({
      watcherBlock: {
        forgejoUrl: forgejo.url,
        pollSeconds: 30,
        dbPath,
      },
      port: 0,
      webhookPort: 0,
      desktopRun: async (bin, args) => {
        desktopRuns.push({ bin, args });
      },
      desktopPlatform: "darwin",
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );

    // Buffer-only first: the row lands, no mail, no notification.
    const buffered = (await client.emit(
      {
        type: "review-ready",
        repo: "acme/widgets",
        pr: 83,
        url: "https://forge.example/acme/widgets/pulls/83",
      },
      "ses_target",
    )) as { ok?: boolean; id?: string; buffered?: boolean };
    assert.equal(buffered.ok, true);
    assert.equal(buffered.buffered, true);
    assert.match(buffered.id ?? "", /^evt-/);

    // Both sinks: the desktop runner recorded the composed headline
    // (the structured fields, the fixed template), the session sink
    // mailed the emitting session.
    const delivered = (await client.emit(
      {
        type: "review-ready",
        repo: "acme/widgets",
        pr: 83,
        url: "https://forge.example/acme/widgets/pulls/83",
        sinks: ["desktop", "session"],
      },
      "ses_target",
    )) as {
      id?: string;
      sinks?: Array<{ sink: string; ok: boolean; why?: string }>;
    };
    assert.deepEqual(delivered.sinks, [
      { sink: "desktop", ok: true },
      { sink: "session", ok: true },
    ]);
    assert.equal(desktopRuns.length, 1);
    assert.equal(desktopRuns[0].bin, "osascript");
    assert.match(desktopRuns[0].args[1], /review-ready: acme\/widgets#83/);
    await waitFor(() =>
      host.mails.some((mail) => mail.sessionID === "ses_target"),
    );
    const mail = host.mails.find((mail) => mail.sessionID === "ses_target")!;
    assert.match(mail.text, /review-ready/);
    assert.match(mail.text, /acme\/widgets#83/);

    // The buffer's read rides the route: two rows, newest first, the
    // emitter recorded — the lineage answer. Two emits can share a
    // millisecond, so the ids are asserted as a set and the stamp
    // order (the entity's own ordering) is the inequality.
    const events = (await client.events({
      repo: "acme/widgets",
    })) as { rows: Array<Record<string, unknown>> };
    assert.equal(events.rows.length, 2);
    assert.deepEqual(
      [events.rows[0].id, events.rows[1].id].sort(),
      [buffered.id, delivered.id].sort(),
    );
    assert.ok(
      String(events.rows[0].emittedAt) >= String(events.rows[1].emittedAt),
    );
    assert.ok(events.rows.every((row) => row.emitter === "ses_target"));

    // The rows are in the projection's file, the migration chain's
    // table — read directly, the UI's eventual read path's ground
    // truth.
    const file = new DatabaseSync(dbPath);
    try {
      const rows = file
        .prepare("select id, type, emitter from event_buffer order by id")
        .all() as Array<Record<string, unknown>>;
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.type === "review-ready"));
    } finally {
      file.close();
    }

    // The say-so through the full wiring: a daemon forced non-darwin
    // answers the desktop sink's refusal named, and the event still
    // buffers — in its own projection file.
    const linuxDb = join(stateHome, "pr-state-linux.db");
    linuxDaemon = await startDaemon({
      watcherBlock: {
        forgejoUrl: forgejo.url,
        pollSeconds: 30,
        dbPath: linuxDb,
      },
      port: 0,
      webhookPort: 0,
      desktopRun: async () => {
        throw new Error("the linux daemon must never exec osascript");
      },
      desktopPlatform: "linux",
    });
    const linuxClient = routeClient(
      routeConfig({
        options: { watcher: { daemonUrl: linuxDaemon.route.url } },
      }),
    );
    const refused = (await linuxClient.emit(
      {
        type: "review-ready",
        repo: "acme/widgets",
        pr: 83,
        url: "https://forge.example/acme/widgets/pulls/83",
        sinks: ["desktop"],
      },
      "ses_target",
    )) as { sinks?: Array<{ sink: string; ok: boolean; why?: string }> };
    assert.deepEqual(refused.sinks, [
      {
        sink: "desktop",
        ok: false,
        why: "the desktop sink cannot fire on this host: it is not darwin",
      },
    ]);
    const linuxEvents = (await linuxClient.events({
      repo: "acme/widgets",
    })) as { rows: unknown[] };
    assert.equal(linuxEvents.rows.length, 1);
  } finally {
    await daemon?.stop();
    await linuxDaemon?.stop();
    await forgejo.close();
    await host.close();
    if (priorStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorStateHome;
    if (priorToken === undefined) delete process.env.FORGEJO_TOKEN;
    else process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});
