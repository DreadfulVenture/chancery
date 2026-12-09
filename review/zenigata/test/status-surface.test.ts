// The surface family's scenarios, split from the status suite (PRJ-582).

import { makeReviewRequested } from "../src/adapters/forge-double.js";
import {
  ReviewRecord,
  ReviewStartRecord,
  appendJournal,
  journalPath,
} from "../src/journal.js";
import { REVIEW_SLOTS } from "../src/pipeline.js";
import {
  ADAPTER_TOKEN,
  EVENT_TOKEN,
  PR,
  REPO,
  happyScript,
  intakeUrl,
  postReviewEvent,
  waitFor,
} from "./helpers.js";
import { mkdtemp, writeFile } from "node:fs/promises";
import { AddressInfo, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  harness,
  capturingLog,
  fetchStatus,
  fetchPage,
  gated,
  hangingTranscript,
  settledRecord,
  fatRecord,
} from "./status-helpers.js";

describe("status surface", () => {
  it("GET /status serves the shape a completed run and the config produce", async () => {
    const h = await harness({ script: happyScript() });

    const before = await fetchStatus(h);
    expect(before.sessions).toEqual([]);
    expect(before.droppedStarts).toEqual({ count: 0, starts: [] });
    expect(before.runs).toEqual([]);

    await postReviewEvent(h);

    const body = await fetchStatus(h);
    expect(body.uptime.listenPort).toBe(h.handle.port);
    expect(body.uptime.adapterUrl).toBe("http://adapter.invalid");
    expect(typeof body.uptime.startedAt).toBe("string");
    expect(Number.isNaN(Date.parse(body.uptime.startedAt))).toBe(false);
    expect(body.uptime.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(body.sessions).toEqual([]);

    // The config echo: counts, policy, timeouts — no token, no URLs with
    // credentials. The listen port is the configured one (0 = OS-assigned);
    // the bound one lives on the uptime line.
    expect(body.config).toEqual({
      listenPort: 0,
      allowedLogins: 2,
      retryPolicy: "never",
      reviewTimeoutSeconds: 1800,
      turnPollSeconds: 3,
      turnBudgetSeconds: 1800,
      agent: "zenigata-reviewer",
    });

    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).toMatchObject({
      repo: REPO,
      pr: PR,
      outcome: "posted",
      verdict: null,
    });
    expect(body.runs[0]?.failure).toBeUndefined();
    expect(body.runs[0]?.phases.map((phase) => phase.phase)).toEqual([
      "intake",
      "git",
      "review",
      "bookkeeping",
    ]);
    for (const phase of body.runs[0]?.phases ?? []) {
      expect(phase.durationMs).toBeGreaterThanOrEqual(0);
    }

    expect(body.droppedStarts).toEqual({ count: 0, starts: [] });
  });

  it("carries no token anywhere in the /status payload", async () => {
    const h = await harness({ script: happyScript() });
    await postReviewEvent(h);
    const response = await fetch(`${intakeUrl(h)}/status`);
    const body = await response.text();
    expect(body).not.toContain(EVENT_TOKEN);
    expect(body).not.toContain(ADAPTER_TOKEN);
  });

  it("shows a running review with its stage, then forgets it once settled", async () => {
    const h = await harness({ script: happyScript() });
    const releaseGets = h.forge.parkGetPullRequests();

    const event = makeReviewRequested({ repo: REPO, pr: PR });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(response.status).toBe(202);
    await waitFor(() => h.forge.parkedGets === 1);

    const body = await fetchStatus(h);
    // The journaled start carries the identity fields; the live row adds
    // only the requester, the stage, and the timing. The event this boot
    // accepted is live, not a restart-dropped start.
    expect(body.sessions).toEqual([
      {
        eventId: event.eventId,
        repo: REPO,
        pr: PR,
        eventKind: "review_requested",
        requester: "example-user",
        commentId: event.commentId,
        stage: "intake",
        acceptedAt: expect.any(String),
        lastActivityAt: expect.any(String),
      },
    ]);
    expect(body.droppedStarts.count).toBe(0);

    // The page feed's NOW row carries the ledger's started stamp — the
    // age the UI derives its running chip from — while /status's pinned
    // session shape carries no started field at all.
    const page = await fetchPage(h);
    expect(page.sessions[0]?.startedAtMs).toEqual(expect.any(Number));
    const statusText = await (await fetch(`${intakeUrl(h)}/status`)).text();
    expect(statusText).not.toContain("startedAtMs");

    releaseGets();
    await h.handle.awaitSettled(event.eventId);

    const settled = await fetchStatus(h);
    expect(settled.sessions).toEqual([]);
    expect(settled.runs[0]).toMatchObject({
      repo: REPO,
      pr: PR,
      outcome: "posted",
      verdict: null,
    });
  });

  it("shows the pipeline's own stage as the run moves", async () => {
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const h = await harness({
      script: happyScript(),
      wrapSessions: gated(promptGate),
    });
    const releaseGets = h.forge.parkGetPullRequests();

    const event = makeReviewRequested({ repo: REPO, pr: PR });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(response.status).toBe(202);
    await waitFor(() => h.forge.parkedGets === 1);

    const inIntake = await fetchStatus(h);
    expect(inIntake.sessions[0]?.stage).toBe("intake");

    releaseGets();
    // The run leaves the intake stage, crosses the git stage, and parks
    // in its one prompt; the surface's stage moves with it.
    const inReview = await waitFor(async () => {
      const body = await fetchStatus(h);
      return body.sessions.find((session) => session.stage === "review");
    });
    expect(inReview.stage).toBe("review");
    expect(inReview.lastActivityAt).not.toBe(inIntake.sessions[0]?.acceptedAt);

    releasePrompt();
    await h.handle.awaitSettled(event.eventId);
  });

  it("the running row carries its reviewer session's log once the pipeline created it (PRJ-538)", async () => {
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const h = await harness({
      script: happyScript(),
      wrapSessions: gated(promptGate),
    });
    const releaseGets = h.forge.parkGetPullRequests();

    const event = makeReviewRequested({ repo: REPO, pr: PR });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, event);
    await waitFor(() => h.forge.parkedGets === 1);

    // Parked in the intake stage, before the session exists: the page
    // feed's row carries no session id and no log.
    const before = await fetchPage(h);
    expect(before.sessions[0]?.sessionId).toBeUndefined();
    expect(before.sessions[0]?.log).toBeUndefined();

    releaseGets();
    await waitFor(async () => {
      const body = await fetchStatus(h);
      return body.sessions.find((session) => session.stage === "review");
    });

    // The session exists now; its log is empty while the prompt is
    // parked — the found state with no text, which the UI renders as
    // its "recorded nothing yet" note.
    const during = await fetchPage(h);
    expect(during.sessions[0]?.log).toMatchObject({
      state: "found",
      text: "",
    });

    releasePrompt();
    await h.handle.awaitSettled(event.eventId);
    // Settled: the live row is gone, so the failed-run transcript path
    // would carry it — a posted run carries none.
    const after = await fetchPage(h);
    expect(after.sessions).toEqual([]);
    expect(after.runs[0]?.transcript).toBeUndefined();
  });

  it("the live log cell renders the log through the failed rows' own bounded read", async () => {
    // A run parked with its transcript recorded — the read hangs to the
    // bound and the cell names it, without hanging the page.
    let aborted = false;
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const h = await harness({
      script: happyScript(),
      wrapSessions: (inner) =>
        hangingTranscript(() => {
          aborted = true;
        })(gated(promptGate)(inner)),
    });
    const releaseGets = h.forge.parkGetPullRequests();
    const event = makeReviewRequested({ repo: REPO, pr: PR });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, event);
    releaseGets();
    await waitFor(async () => {
      const body = await fetchStatus(h);
      return body.sessions.find((session) => session.stage === "review");
    });

    const started = Date.now();
    const page = await fetchPage(h);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(aborted).toBe(true);
    // The bound turned the hung read into the unavailable state, which
    // the UI renders as its "could not be read" note.
    expect(page.sessions[0]?.log).toEqual({ state: "unavailable" });

    releasePrompt();
    await h.handle.awaitSettled(event.eventId);
  });

  it("shows reviews queued behind a full review limiter", async () => {
    const h = await harness({
      script: happyScript(),
      extraPrs: Array.from({ length: REVIEW_SLOTS }, (_, i) => ({
        repo: REPO,
        pr: i + 2,
      })),
    });
    const releaseGets = h.forge.parkGetPullRequests();

    // Fill every slot and post one more: only the newest review queues.
    const events = Array.from({ length: REVIEW_SLOTS + 1 }, (_, i) =>
      makeReviewRequested({ repo: REPO, pr: i + 1 }),
    );
    for (const event of events) {
      const response = await h.source.postToIntake(
        intakeUrl(h),
        EVENT_TOKEN,
        event,
      );
      expect(response.status).toBe(202);
    }
    await waitFor(() => h.forge.parkedGets === REVIEW_SLOTS);

    const body = await fetchStatus(h);
    expect(body.sessions).toHaveLength(REVIEW_SLOTS + 1);
    // Running sessions sit in a pipeline stage; the queued one has not
    // entered the pipeline at all.
    const running = body.sessions.filter(
      (session) => session.stage !== "queued",
    );
    expect(running).toHaveLength(REVIEW_SLOTS);
    for (const session of running) {
      expect(session.stage).toBe("intake");
    }
    const queued = body.sessions.find((session) => session.stage === "queued");
    expect(queued?.pr).toBe(events[events.length - 1].pr);
    expect(body.droppedStarts.count).toBe(0);

    // The page feed carries what the UI's parked/running chips derive
    // from: the running rows hold their started stamps, the queued row
    // has not left the queue and carries none.
    const page = await fetchPage(h);
    const pageQueued = page.sessions.find(
      (session) => session.stage === "queued",
    );
    expect(pageQueued?.startedAtMs).toBeUndefined();
    for (const session of page.sessions.filter(
      (row) => row.stage !== "queued",
    )) {
      expect(session.startedAtMs).toEqual(expect.any(Number));
    }

    releaseGets();
    await Promise.all(
      events.map((event) => h.handle.awaitSettled(event.eventId)),
    );
    const settled = await fetchStatus(h);
    expect(settled.sessions).toEqual([]);
    expect(settled.runs).toHaveLength(events.length);
  });

  it("reports the starts a restart dropped, with the journal's failure redacted", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    const droppedStart = {
      ts: "2026-11-16T09:00:00.000Z",
      type: "review-start",
      eventId: "evt-dropped",
      repo: REPO,
      pr: 9,
      commentId: "c-9",
      eventKind: "review_requested",
    };
    // A terminal record with a credentialed URL in the failure message:
    // the projection must redact it, exactly as the composition sites do.
    const settled: ReviewRecord = {
      ts: "2026-11-16T10:00:00.000Z",
      type: "review",
      reviewId: "rev-done",
      repo: REPO,
      pr: PR,
      eventId: "evt-done",
      commentId: "c-1",
      requester: "example-user",
      phases: [],
      inlineComments: 0,
      humanizer: { changed: false },
      outcome: "failed",
      failure: {
        stage: "git",
        message: "clone https://user:hunter2-clone@forge.invalid/x failed",
      },
    };
    await appendJournal(journalPath(stateDir), droppedStart);
    await appendJournal(journalPath(stateDir), settled);

    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
    });

    const body = await fetchStatus(h);
    expect(body.droppedStarts.count).toBe(1);
    expect(body.droppedStarts.starts).toEqual([
      {
        eventId: "evt-dropped",
        repo: REPO,
        pr: 9,
        eventKind: "review_requested",
        acceptedAt: "2026-11-16T09:00:00.000Z",
      },
    ]);
    // The settled event closed its start: it is a run, not a dropped row,
    // and its failure message carries the URL without the credential.
    expect(body.runs[0]).toMatchObject({
      repo: REPO,
      pr: PR,
      outcome: "failed",
      failure: { stage: "git" },
    });
    const text = await (await fetch(`${intakeUrl(h)}/status`)).text();
    expect(text).toContain("https://forge.invalid/x failed");
    expect(text).not.toContain("hunter2-clone");
    expect(text).not.toContain(EVENT_TOKEN);
    const page = await fetchPage(h);
    expect(page.droppedStarts.count).toBe(1);
    // The page feed carries no credential either — the redaction ran at
    // the projection, one source both feeds render from.
    expect(JSON.stringify(page)).not.toContain("hunter2-clone");
  });

  it("redacts a credentialed adapter URL the configuration carried", async () => {
    const credentialed = await harness({
      script: happyScript(),
      env: {
        ZENIGATA_ADAPTER_URL:
          "https://zenigata-bot:hunter2-secret@forge.invalid/x",
      },
    });
    const body = await fetchStatus(credentialed);
    expect(body.uptime.adapterUrl).toBe("https://forge.invalid/x");
    const page = await fetchPage(credentialed);
    expect(page.uptime.adapterUrl).toBe("https://forge.invalid/x");
    expect(JSON.stringify(page)).not.toContain("hunter2-secret");
    expect(JSON.stringify(page)).not.toContain(EVENT_TOKEN);

    const tokenInQuery = await harness({
      script: happyScript(),
      env: {
        ZENIGATA_ADAPTER_URL: "http://forge.invalid/x?token=shh-query-value",
      },
    });
    const body2 = await fetchStatus(tokenInQuery);
    expect(body2.uptime.adapterUrl).toBe(
      "http://forge.invalid/x?token=[redacted]",
    );
  });

  it("keeps the newest 10 review runs, newest first", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    for (let n = 1; n <= 12; n++) {
      await appendJournal(
        journalPath(stateDir),
        settledRecord(n, n % 2 === 0 ? undefined : "APPROVE"),
      );
    }
    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
    });

    const body = await fetchStatus(h);
    expect(body.runs).toHaveLength(10);
    const prs = body.runs.map((run) => run.pr);
    expect(prs).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(body.runs[0]).toMatchObject({
      verdict: null,
      outcome: "failed",
      failure: { stage: "blind", message: "run 12 failed" },
    });
    expect(body.runs[1]).toMatchObject({
      verdict: "APPROVE",
      outcome: "posted",
    });
    expect(body.droppedStarts.count).toBe(0);
  });

  it("the runs table renders each settled run's wall time, and /status carries none", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    // Three walls the seeds make exact: a terminal-only record (start and
    // finish share the one stamp, so under a second), four hours on the
    // stamp pair, and five and a half minutes.
    await appendJournal(journalPath(stateDir), settledRecord(1, "APPROVE"));
    const wallStart = (eventId: string, ts: string): ReviewStartRecord => ({
      ts,
      type: "review-start",
      eventId,
      repo: REPO,
      pr: 1,
      commentId: "c-1",
      eventKind: "review_requested",
    });
    const wallTerminal = (
      eventId: string,
      pr: number,
      ts: string,
    ): ReviewRecord => ({
      ts,
      type: "review",
      reviewId: `rev-wall-${eventId}`,
      repo: REPO,
      pr,
      eventId,
      commentId: `c-${pr}`,
      requester: "example-user",
      phases: [],
      inlineComments: 0,
      humanizer: { changed: false },
      verdict: "APPROVE",
      outcome: "posted",
    });
    await appendJournal(
      journalPath(stateDir),
      wallStart("evt-wall-4h", "2026-11-16T09:00:00.000Z"),
    );
    await appendJournal(
      journalPath(stateDir),
      wallTerminal("evt-wall-4h", 2, "2026-11-16T13:00:00.000Z"),
    );
    await appendJournal(
      journalPath(stateDir),
      wallStart("evt-wall-330s", "2026-11-16T10:01:00.000Z"),
    );
    await appendJournal(
      journalPath(stateDir),
      wallTerminal("evt-wall-330s", 3, "2026-11-16T10:06:30.000Z"),
    );
    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
    });

    // The page feed gains the wall times, in seconds, each run's stamps
    // make; the UI renders the human forms from them. The projection's
    // row order is its own rule — the three values are the pin.
    const page = await fetchPage(h);
    expect(
      page.runs
        .map((run) => run.wallSeconds)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([0, 330, 14400]);

    // The machine contract stays byte-shape pinned: no wall time on the wire.
    const body = await (await fetch(`${intakeUrl(h)}/status`)).text();
    expect(body).not.toContain("wallSeconds");
    expect(body).not.toContain("wall time");
  });

  it("a journal larger than the status window still yields the newest 10 runs, and a torn tail line skips by its number", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    // Twelve posted records at ~20 KiB each: the file outgrows the tail
    // window, so no single windowed read covers the whole runs window.
    for (let n = 1; n <= 12; n++) {
      await appendJournal(journalPath(stateDir), fatRecord(n, 20_000));
    }
    await writeFile(journalPath(stateDir), '{"ts":"2026-11-16T12:0', {
      flag: "a",
    });
    const captured = capturingLog();
    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
      logger: captured.logger,
    });

    const body = await fetchStatus(h);
    expect(body.runs).toHaveLength(10);
    expect(body.runs.map((run) => run.pr)).toEqual([
      12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
    ]);
    expect(body.droppedStarts.count).toBe(0);
    // The torn line is skipped, loudly, with its line number — never
    // silently, and without faulting a healthy record.
    expect(
      captured.lines.some((line) => line.includes("skipped: unparseable JSON")),
    ).toBe(true);
  });

  it("GET / serves the UI-app placeholder with no secrets, and /ui is retired", async () => {
    const h = await harness({ script: happyScript() });
    const releaseGets = h.forge.parkGetPullRequests();
    const event = makeReviewRequested({ repo: REPO, pr: PR });
    const posted = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(posted.status).toBe(202);
    await waitFor(() => h.forge.parkedGets === 1);

    const response = await fetch(`${intakeUrl(h)}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const body = await response.text();
    // The root names the UI app that renders the human page and the
    // machine surface; it renders no run data itself.
    expect(body).toContain("zenigata-ui");
    expect(body).toContain("/status");
    expect(body).not.toContain(EVENT_TOKEN);
    expect(body).not.toContain(ADAPTER_TOKEN);
    expect(body).not.toContain(REPO);
    const retired = await fetch(`${intakeUrl(h)}/ui`);
    expect(retired.status).toBe(404);

    releaseGets();
    await h.handle.awaitSettled(event.eventId);
    // The settled run's outcome rides /page for the UI to render.
    const page = await fetchPage(h);
    expect(page.runs[0]).toMatchObject({ outcome: "posted" });
  });

  it("GET /page serves the empty boot's honest zeros", async () => {
    const h = await harness({ script: happyScript() });
    const page = await fetchPage(h);
    expect(page.sessions).toEqual([]);
    expect(page.runs).toEqual([]);
    expect(page.droppedStarts).toEqual({ count: 0, starts: [] });
    expect(page.renderedAt).toEqual(expect.any(String));
    expect(page.uptime.listenPort).toBe(h.handle.port);
    // The boot reconcile's pass rides unawaited; its summary lands on the
    // feed once it reports. The empty boot's rows are empty.
    await waitFor(
      async () => (await fetchPage(h)).pendingReviews !== null,
      15_000,
    );
    const afterPass = await fetchPage(h);
    expect(afterPass.pendingReviews?.rows).toEqual([]);
    expect(afterPass.pendingReviews?.syncedAt).not.toBe("");
  });

  it("the page feed answers the adapter's reachability, checked at each read", async () => {
    // The default harness points the adapter at a host that cannot
    // resolve: the feed reads unreachable.
    const down = await harness({ script: happyScript() });
    const downPage = await fetchPage(down);
    expect(downPage.adapterReachable).toBe(false);

    // A local fake the test spins up itself answers on any path with any
    // status: the probe reads reachable, it asked for nothing sensitive,
    // and it arrived bare — no Authorization header of ours, ever.
    let lastAuth: string | undefined;
    let requests = 0;
    const fake = createServer((request, response) => {
      requests += 1;
      lastAuth = request.headers.authorization;
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const adapterPort = (fake.address() as AddressInfo).port;
    try {
      const up = await harness({
        script: happyScript(),
        env: { ZENIGATA_ADAPTER_URL: `http://127.0.0.1:${adapterPort}` },
      });
      const page = await fetchPage(up);
      expect(page.adapterReachable).toBe(true);
      expect(requests).toBe(1);
      expect(lastAuth).toBeUndefined();
    } finally {
      fake.closeAllConnections();
      await new Promise((resolve) => fake.close(resolve));
    }
  });

  it("an adapter that accepts but never answers reads unreachable inside its bound", async () => {
    const hanging = createServer(() => {
      // Accepted, never answered: the probe gives up on its own bound.
    });
    await new Promise<void>((resolve) =>
      hanging.listen(0, "127.0.0.1", resolve),
    );
    const adapterPort = (hanging.address() as AddressInfo).port;
    try {
      const h = await harness({
        script: happyScript(),
        env: { ZENIGATA_ADAPTER_URL: `http://127.0.0.1:${adapterPort}` },
      });
      const started = Date.now();
      const page = await fetchPage(h);
      const waitedMs = Date.now() - started;
      // Bounded, not hung: the 1500ms probe gives up, the feed answers.
      expect(waitedMs).toBeGreaterThanOrEqual(1400);
      expect(waitedMs).toBeLessThan(10_000);
      expect(page.adapterReachable).toBe(false);
    } finally {
      hanging.closeAllConnections();
      await new Promise((resolve) => hanging.close(resolve));
    }
  }, 15_000);

  it("GET /page serves the feed the UI renders its first screen from", async () => {
    const h = await harness({ script: happyScript() });

    // Honest empty states on the fresh boot, before any run.
    const empty = await fetchPage(h);
    expect(empty.sessions).toEqual([]);
    expect(empty.runs).toEqual([]);
    expect(empty.log.length).toBeGreaterThan(0);
    // The forge URL the PR links compose from, and the config echo, ride
    // the feed.
    expect(empty.forgeUrl).toBe("https://forge.invalid");
    expect(empty.config.agent).toBe("zenigata-reviewer");

    await postReviewEvent(h);

    const page = await fetchPage(h);
    // The settled run, its wall time, and the narration tail are all on
    // the feed; the UI renders them in its reading order.
    expect(page.runs).toHaveLength(1);
    expect(page.runs[0]).toMatchObject({ outcome: "posted" });
    expect(
      page.log.some((line) => line.includes("intake listening on port")),
    ).toBe(true);
  });
});
