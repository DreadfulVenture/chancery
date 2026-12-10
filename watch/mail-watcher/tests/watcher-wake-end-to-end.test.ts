import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../daemon/daemon.ts";
import { routeClient, routeConfig } from "../route-client.ts";

// The wake pipeline end to end (DV-659): the real daemon against
// loopback fakes only, with the fixed state leg underneath. Both watch
// kinds register through the route — the branch watch (the CI verdicts
// a pushed head mails) and the pr-reviews watch (a review landing on
// the branch's pull request mails) — the poll pass mirrors the PR (its
// head_ref riding the projection for the dispatch's branch-to-PR
// resolution), a review arrives through the poll, and the wake the
// daemon would push is asserted at its push target: the host session
// API's synthetic post, captured here by the fake server.

type Captured = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
};

const TOKEN = "sekrit-forgejo-token-e59";
const HOST_PASSWORD = "sekrit-host-password-1d9";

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

// The fake Forgejo: repo acme/widgets, open pull request 7 whose head
// ref names the dispatched branch, no reviews until the test feeds one.
async function startForgejo() {
  const pulls: Record<number, Record<string, unknown>> = {
    7: {
      index: 7,
      title: "watched change",
      state: "open",
      draft: false,
      head: { ref: "dv-659-branch", sha: "sha-7" },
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
        // The walk pages to its empty end: honor the page and limit it
        // asked for, never answer the same rows to every page.
        const limit = Math.max(1, Number(url.searchParams.get("limit") ?? 50));
        const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
        const open = Object.values(pulls).filter((row) => row.state === "open");
        answer(open.slice((page - 1) * limit, page * limit));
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
        // The branch the dispatch's auto-watch registers on: the
        // register-time probe walks this listing, and the branch watch's
        // poll resolves its head from it.
        answer([{ name: "dv-659-branch", commit: { id: "d".repeat(40) } }]);
        return;
      }
      if (
        request.method === "GET" &&
        route === "/repos/acme/widgets/actions/runs"
      ) {
        answer({ total_count: 0, workflow_runs: [] });
        return;
      }
      if (
        request.method === "GET" &&
        /^\/repos\/acme\/widgets\/commits\/[^/]+\/check-runs$/.test(route)
      ) {
        answer({ total_count: 0, check_runs: [] });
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
    setReviews: (next: Array<Record<string, unknown>>) => {
      reviews = next;
    },
  };
}

// The fake opencode server — the daemon's push target, mocked: the
// synthetic posts it captures are the mail the daemon would wake the
// coordinator with.
async function startFakeHost() {
  const sessions = new Map<
    string,
    { id: string; metadata: Record<string, unknown> }
  >([["ses-coordinator", { id: "ses-coordinator", metadata: {} }]]);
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

test("both watch kinds register, the projection carries the PR's head ref, and a review through the poll wakes as mail", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-wake-"));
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
      // Scratch ports for both servers: the route takes 0 above, and
      // the webhook receiver must not reach for its default 8474 —
      // this host's own daemon holds it.
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );

    // Both kinds register through the route, the dispatch leg's shape:
    // the branch watch (CI verdicts per pushed head) and the pr-reviews
    // watch (one wake per review that arrives after it).
    const branchWatch = (await client.register(
      {
        kind: "branch",
        repo: "acme/widgets",
        ref: "dv-659-branch",
        note: "auto: dispatch ses-coordinator",
      },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(branchWatch.outcome, "registered");
    const reviewsWatch = (await client.register(
      {
        kind: "pr-reviews",
        repo: "acme/widgets",
        ref: "7",
        note: "auto: dispatch ses-coordinator",
      },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(reviewsWatch.outcome, "registered");

    // The fixed state leg: the projection serves the pull request, its
    // head ref naming the branch — the field the dispatch's
    // branch-to-PR resolution keys on — and its board is queryable
    // through the same route the forgejo_state tool proxies. The board
    // is the poll pass's mirror: the first pass lands it.
    await waitFor(async () => {
      const board = (await client.state("acme/widgets")) as {
        ok?: boolean;
        prs?: Array<Record<string, unknown>>;
      };
      return board.ok === true && (board.prs?.length ?? 0) === 1;
    });
    const board = (await client.state("acme/widgets")) as {
      ok?: boolean;
      prs?: Array<Record<string, unknown>>;
    };
    assert.equal(board.ok, true);
    assert.deepEqual(
      board.prs?.map((row) => ({
        pr: row.pr,
        state: row.state,
        head_ref: row.headRef,
      })),
      [{ pr: 7, state: "open", head_ref: "dv-659-branch" }],
    );

    // No review yet: the backlog at register is spent, nothing wakes.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(host.mails.length, 0);

    // A review arrives through the poll: the pr-reviews watch wakes the
    // coordinator as mail — the delivery the daemon pushes.
    forgejo.setReviews([
      {
        id: 163,
        user: { login: "zenigata" },
        state: "APPROVED",
        submitted_at: "2026-12-03T17:30:00Z",
        html_url:
          "https://example.invalid/acme/widgets/pulls/7#issuecomment-15302",
      },
    ]);
    await waitFor(() => host.mails.length === 1);
    const mail = host.mails[0];
    assert.equal(mail.sessionID, "ses-coordinator");
    assert.ok(mail.text.startsWith("<system-reminder>"));
    assert.ok(mail.text.includes("Forgejo mail — watch review"));
    assert.ok(
      mail.text.includes(
        `watch ${reviewsWatch.id} — pr-reviews 7 on acme/widgets`,
      ),
    );
    assert.ok(
      mail.text.includes("review 163 by zenigata — APPROVED on acme/widgets#7"),
    );

    // Delivered once, ever: further passes re-send nothing.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(host.mails.length, 1);
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});
