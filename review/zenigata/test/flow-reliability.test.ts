// The reliability family's scenarios, split from the flow suite (PRJ-582).

import {
  ForgeDouble,
  makeReply,
  makeReviewRequested,
} from "../src/adapters/forge-double.js";
import { ForgeAdapter, ForgeEvent } from "../src/contracts/forge.js";
import { SessionDriver } from "../src/contracts/session.js";
import { MAX_REVIEW_WAITERS, REVIEW_SLOTS } from "../src/pipeline.js";
import {
  EVENT_TOKEN,
  happyScript,
  PR,
  REPO,
  expectGone,
  intakeUrl,
  postReviewEvent,
  startHarness,
  waitFor,
  Harness,
} from "./helpers.js";
import { stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  harness,
  fetchMetrics,
  runRecords,
  worktreeDir,
} from "./flow-helpers.js";

describe("cancelled-run invariants and reconciliation", () => {
  it("21. a timed-out run creates no session and no worktree", async () => {
    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_REVIEW_TIMEOUT_SECONDS: "1" },
    });
    const releaseGets = h.forge.parkGetPullRequests();

    const event = makeReviewRequested({ repo: REPO, pr: PR });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(response.status).toBe(202);
    // The body parks in the intake stage; the deadline fires there.
    await waitFor(() => h.forge.parkedGets === 1);
    await h.handle.awaitSettled(event.eventId);

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.forge.postedFailures).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });

    // The abandoned body resumes and hits the cancelled gate at the git
    // stage entry: no clone, so no worktree directory ever exists.
    releaseGets();
    await waitFor(() => h.forge.parkedGets === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.sessions.createdSessions).toHaveLength(0);
    await expectGone(worktreeDir(h));
  });

  it("25. abandons a hung session dispose at its bound during the sweep", async () => {
    // PRJ-382 moved teardown off the run and onto the sweep; the
    // bounded-abandonment contract moved with it. A dispose that never
    // resolves gives up at the sweep's dispose bound, the pass moves
    // on, and the same pass still removes the worktree it owes. The
    // dispose bound comes from the harness's sweepDisposeTimeoutMs
    // option: 1s instead of the production 15s, so the test stages the
    // abandon without riding a real 15-second wait a loaded runner
    // could stretch past every ceiling. The removal step stays on the
    // production bound: its real work (two git spawns, an rm -rf; the
    // canonical clone is reused, never rebuilt) is what the pass still
    // owes, not the staged hang.
    const h = await harness({
      script: happyScript(),
      sweepNowMs: Date.now() + 30 * 60 * 60 * 1000,
      sweepDisposeTimeoutMs: 1_000,
      wrapSessions: (inner: SessionDriver): SessionDriver => ({
        createSession: (d, a, opts) => inner.createSession(d, a, opts),
        prompt: (sid, text, opts) => inner.prompt(sid, text, opts),
        readOutput: (sid, opts) => inner.readOutput(sid, opts),
        dispose: () => new Promise<string>(() => {}),
      }),
    });

    await postReviewEvent(h);
    // The sweep clock is frozen ahead of the run's stamp: the retained
    // record is already past the 24h window.
    const started = Date.now();
    const summary = await h.handle.sweep();
    const elapsedMs = Date.now() - started;

    // The hung dispose was abandoned at the injected 1s bound — the
    // elapsed floor proves the bound fired — and the pass still
    // completed: the worktree went away, the failed step carries its
    // count, and nothing hung. The elapsed span is the two-bound
    // envelope: the injected 1s dispose bound plus the removal's real
    // work under the production 15s bound. The ceiling sits inside
    // that envelope — a fall-back to the 15s dispose default lands
    // past it and still fails — while a conforming sweep's removal
    // keeps most of the window.
    expect(elapsedMs).toBeGreaterThanOrEqual(900);
    expect(elapsedMs).toBeLessThan(14_000);
    expect(summary).toMatchObject({ disposed: 0, failed: 1, removed: 1 });
    await expectGone(worktreeDir(h));
  }, 60_000);
});

describe("reliability: transport failure, wedge discipline, retry policy", () => {
  /**
   * The happy one-prompt script, served from the first prompt of every
   * session except the first: session 1's opening prompt dies in
   * transport (the forced failure), while every later session — a fresh
   * run reviews from the top — proceeds normally.
   */
  const happyExceptFirstSession = () => {
    return (sessionId: string, index: number): string => {
      if (sessionId.endsWith("-1") && index === 0) {
        throw new Error(
          "fetch failed: ECONNRESET (forced transport failure, loopback)",
        );
      }
      return happyScript()[index] ?? "";
    };
  };

  /** Post one review event, built explicitly, and wait for its settlement. */
  const postEvent = async (
    h: Harness,
    overrides: Parameters<typeof makeReviewRequested>[0] = {},
  ): Promise<ForgeEvent> => {
    const event = makeReviewRequested({ repo: REPO, pr: PR, ...overrides });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(response.status).toBe(202);
    await h.handle.awaitSettled(event.eventId);
    return event;
  };

  it("1. settles a run whose prompt died in transport and consumes the next event", async () => {
    const h = await harness({
      script: happyExceptFirstSession(),
    });

    // First event: the review's first prompt dies mid-transport.
    const first = await postEvent(h);
    let records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      commentId: first.commentId,
      failure: { stage: "review" },
    });
    // PRJ-382: the dead run leaves its work standing — the failed class
    // is exactly the one whose transcript must survive — and the record
    // names the session and the worktree for the sweep.
    expect(h.sessions.disposed).toHaveLength(0);
    await expect(stat(worktreeDir(h))).resolves.toBeDefined();
    const failed = records[0] as Record<string, unknown>;
    expect(failed.sessionId).toBe(h.sessions.createdSessions[0]?.sessionId);
    expect(failed.worktreeDir).toBe(worktreeDir(h));
    expect(h.forge.postedFailures).toHaveLength(0);

    // The next event (a fresh @review, its own comment id) is consumed:
    // the dead run released its slot and the pipeline kept serving.
    const second = await postEvent(h);
    records = await runRecords(h);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      outcome: "posted",
      commentId: second.commentId,
    });
    expect(h.forge.postedFailures).toHaveLength(0);
    // Two full real runs (git fixture, HTTP server, worktree clones,
    // settled sessions) ride no fakeable clock, so the ceiling covers
    // the work a loaded runner can stretch (DV-661, DV-394's pattern).
  }, 60_000);

  it("2. spends one delivery once in the default configuration; a fresh delivery runs", async () => {
    const h = await harness({
      script: happyExceptFirstSession(),
    });

    const first = await postEvent(h);
    let records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      commentId: first.commentId,
      failure: { stage: "review" },
    });

    // The same delivery replayed (same event identity) is the spend gate:
    // under `never` the run already happened, so the replay is refused.
    await postEvent(h, {
      commentId: first.commentId,
      eventId: first.eventId,
    });
    records = await runRecords(h);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      outcome: "skipped",
      commentId: first.commentId,
      failure: { stage: "intake" },
    });
    // The refusal was free: no new session, no second comment.
    expect(h.sessions.createdSessions).toHaveLength(1);
    expect(h.forge.postedFailures).toHaveLength(0);
    expect(h.forge.postedReviews).toHaveLength(0);

    // A re-request of the same PR rides its own forge delivery: same
    // reviewer metadata, a new delivery id — a fresh identity, and it
    // runs. The gate keys on the identity, never on the comment anchor.
    const reRequest = await postEvent(h, {
      commentId: first.commentId,
      eventId: `${first.eventId}-re-request`,
    });
    const after = await runRecords(h);
    expect(after).toHaveLength(3);
    expect(after[2]).toMatchObject({
      outcome: "posted",
      commentId: reRequest.commentId,
    });
    // Two full real runs (git fixture, HTTP server, worktree clones,
    // settled sessions) ride no fakeable clock, so the ceiling covers
    // the work a loaded runner can stretch (DV-661, DV-394's pattern).
  }, 60_000);

  it("3. allows one automatic retry of a failed event under the explicit once policy", async () => {
    const h = await harness({
      env: { ZENIGATA_RETRY_POLICY: "once" },
      script: happyExceptFirstSession(),
    });

    const first = await postEvent(h); // run 1: failed in transport
    // Replay of the same delivery (the same event identity): the one
    // allowed automatic retry, which this time completes the review.
    let replay = await postEvent(h, {
      commentId: first.commentId,
      eventId: first.eventId,
    });
    let records = await runRecords(h);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      outcome: "posted",
      commentId: replay.commentId,
    });

    // A further replay of the same delivery: the spend is exhausted, so
    // it refuses for free.
    await postEvent(h, {
      commentId: first.commentId,
      eventId: first.eventId,
    });
    records = await runRecords(h);
    expect(records).toHaveLength(3);
    expect(records[2]).toMatchObject({ outcome: "skipped" });

    // A fresh delivery is a fresh identity: it runs even after the same
    // comment's other deliveries are all spent.
    replay = await postEvent(h, {
      commentId: first.commentId,
      eventId: `${first.eventId}-re-request`,
    });
    records = await runRecords(h);
    expect(records).toHaveLength(4);
    expect(records[3]).toMatchObject({
      outcome: "posted",
      commentId: replay.commentId,
    });
    // Three settled real runs behind the 5s-default ceiling had no
    // margin under a loaded runner (DV-661); same explicit ceiling as
    // the rest of the real-work family.
  }, 60_000);
});

describe("accepted-start records and the rejected-run surface", () => {
  /**
   * Poll an async condition until it holds or the timeout expires.
   */
  const waitForAsync = async (
    condition: () => Promise<boolean>,
    timeoutMs = 2000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
      if (Date.now() > deadline) {
        throw new Error("waitForAsync timed out");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it("journals the accepted start and the failed run when the review pipeline rejects before its first phase", async () => {
    const errorLines: string[] = [];
    const h = await harness({
      script: happyScript(),
      // The pipeline throws in its setup region: the chain rejects with
      // no session, no forge write, and no settlement record of its own.
      runReview: async () => {
        throw new Error(
          "boom in setup: https://user:supersecrettoken@host/repo is the clone url",
        );
      },
      logger: {
        info: () => {},
        error: (message) => errorLines.push(message),
      },
    });

    const event = makeReviewRequested({ repo: REPO, pr: PR });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(response.status).toBe(202);

    // The intake answers 202 before anything runs; the original chain
    // rejection still reaches the event's awaiter.
    await expect(h.handle.awaitSettled(event.eventId)).rejects.toThrow(
      "boom in setup",
    );

    // The rejected run's journal writes are fire-and-forget; the settle
    // seam lands them, so the read below is a fact.
    await h.handle.journalSettled();
    const records = (await h.journal()) as Array<Record<string, unknown>>;
    // start, the failed run, and the chain's schedule line: the failed
    // run carries budget, so the dispatch-stage rejection joins the
    // rearm ledger (DV-703) — no recorded head, so with no hold.
    expect(records).toHaveLength(3);
    const start = records.find((r) => r.type === "review-start");
    const failed = records.find((r) => r.type === "review");
    expect(start).toMatchObject({
      type: "review-start",
      eventId: event.eventId,
      repo: REPO,
      pr: PR,
      commentId: event.commentId,
      eventKind: "review_requested",
    });
    expect(failed).toMatchObject({
      type: "review",
      repo: REPO,
      pr: PR,
      eventId: event.eventId,
      commentId: event.commentId,
      outcome: "failed",
      failure: {
        stage: "dispatch",
        message: expect.stringContaining("boom in setup"),
      },
    });
    const scheduled = records.find((r) => r.type === "rearm-scheduled") as
      | Record<string, unknown>
      | undefined;
    expect(scheduled).toMatchObject({
      type: "rearm-scheduled",
      repo: REPO,
      pr: PR,
      originalEventId: event.eventId,
      resumeEventId: `rearm-${event.eventId}-1`,
      attempt: 1,
      failure: {
        stage: "dispatch",
        message: expect.stringContaining("boom in setup"),
      },
    });
    // Nothing parked: the run never reached a session or a worktree.
    expect(scheduled?.sessionId).toBeUndefined();
    expect(scheduled?.worktreeDir).toBeUndefined();
    // The error went through the redaction path before any surface.
    const failure = failed?.failure as { message: string } | undefined;
    expect(failure?.message).not.toContain("supersecrettoken");
    expect(failure?.message).toContain("https://host/repo");
    // Loud on the logger, same redaction, naming the phase position.
    const failureLine = errorLines.find((line) =>
      line.includes("failed before/at a pipeline phase"),
    );
    expect(failureLine).toContain("boom in setup");
    expect(failureLine).not.toContain("supersecrettoken");
    expect(failureLine).toContain("https://host/repo");

    // The run never reached the pipelines: no session, and the failed-run
    // metric the empty catch used to swallow is on the counter.
    expect(h.sessions.createdSessions).toHaveLength(0);
    const metricsText = await fetchMetrics(h);
    expect(metricsText).toContain(
      'zenigata_reviews_total{repo="acme/widget",status="failed"} 1',
    );
  });

  it("journals the failed reply run when the reply pipeline rejects before its first phase", async () => {
    const h = await harness({
      script: happyScript(),
      runReply: async () => {
        throw new Error("reply boom in setup");
      },
    });

    const replyEvent = makeReply({ repo: REPO, pr: PR });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      replyEvent,
    );
    expect(response.status).toBe(202);

    await expect(h.handle.awaitSettled(replyEvent.eventId)).rejects.toThrow(
      "reply boom in setup",
    );

    await waitForAsync(async () => (await h.journal()).length >= 1);
    const records = (await h.journal()) as Array<Record<string, unknown>>;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      type: "reply",
      repo: REPO,
      pr: PR,
      author: replyEvent.authorLogin,
      inReplyTo: replyEvent.inReplyTo,
      outcome: "failed",
      failure: {
        stage: "dispatch",
        message: expect.stringContaining("reply boom in setup"),
      },
    });
    expect(h.sessions.createdSessions).toHaveLength(0);
    expect(await fetchMetrics(h)).toContain(
      'zenigata_replies_total{repo="acme/widget"} 1',
    );
  });

  it("leaves only the accepted start record when a limiter never dispatches the run", async () => {
    // Reviews fill the limiter's slots and park in them: every
    // getPullRequest awaits a gate that never opens. The events beyond
    // the slots, for other PRs, queue and are never dispatched.
    const gate = new Promise<void>(() => {});
    let parkedCalls = 0;
    const h = await harness({
      script: happyScript(),
      extraPrs: Array.from({ length: REVIEW_SLOTS + 1 }, (_, i) => ({
        repo: REPO,
        pr: PR + i + 1,
      })),
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: async (repo, pr) => {
          parkedCalls += 1;
          await gate;
          return inner.getPullRequest(repo, pr);
        },
        getPostedReview: (repo, pr, headSha) =>
          inner.getPostedReview(repo, pr, headSha),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => inner.postFailureComment(input),
      }),
    });

    const events: ForgeEvent[] = Array.from(
      { length: REVIEW_SLOTS + 2 },
      (_, i) => makeReviewRequested({ repo: REPO, pr: PR + i }),
    );
    for (const event of events) {
      const response = await h.source.postToIntake(
        intakeUrl(h),
        EVENT_TOKEN,
        event,
      );
      expect(response.status).toBe(202);
    }
    // The limiter fills; only then is a later event's enqueue
    // guaranteed to queue instead of dispatching.
    await waitForAsync(async () => parkedCalls >= REVIEW_SLOTS);

    // The queued accepted events ride their start records alone.
    await waitForAsync(async () => {
      const rows = (await h.journal()) as Array<Record<string, unknown>>;
      if (rows.filter((r) => r.type !== "review-start").length > 0) {
        throw new Error("a run settled for a parked or queued run");
      }
      return rows.length >= events.length;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const records = (await h.journal()) as Array<Record<string, unknown>>;
    expect(records).toHaveLength(events.length);
    // Every accepted event carries exactly its own start line.
    expect(new Set(records.map((r) => r.eventId as string))).toEqual(
      new Set(events.map((e) => e.eventId)),
    );
    expect(new Set(records.map((r) => r.commentId as string))).toEqual(
      new Set(events.map((e) => e.commentId)),
    );
    for (const record of records) {
      expect(record.type).toBe("review-start");
      expect(record.eventKind).toBe("review_requested");
    }
    // None of those runs ever settled.
    expect(h.sessions.createdSessions).toHaveLength(0);
  });

  it("skips a review past the queue cap instead of queueing it", async () => {
    // The slots park on a never-opening forge gate; MAX_REVIEW_WAITERS
    // further events fill the queue; the one after the cap journals a
    // skipped record instead of piling onto the queue (DV-284).
    const h = await harness({
      script: happyScript(),
      extraPrs: Array.from(
        { length: MAX_REVIEW_WAITERS + REVIEW_SLOTS },
        (_, i) => ({ repo: REPO, pr: PR + i + 1 }),
      ),
    });
    h.forge.parkGetPullRequests();

    // REVIEW_SLOTS running + MAX_REVIEW_WAITERS queued + one past the cap.
    const events: ForgeEvent[] = Array.from(
      { length: REVIEW_SLOTS + MAX_REVIEW_WAITERS + 1 },
      (_, i) => makeReviewRequested({ repo: REPO, pr: PR + i }),
    );
    for (const event of events) {
      const response = await h.source.postToIntake(
        intakeUrl(h),
        EVENT_TOKEN,
        event,
      );
      expect(response.status).toBe(202);
    }
    // No park wait: the intake dispatches each event inside its own
    // request handler, so the past-cap event's settle implies every
    // earlier event already claimed a slot, queued, or was capped. The
    // slotted runs hold inside the guard fetch — the review's first
    // forge call — so no settled record or session can precede the gate.

    // The past-cap event settled skipped, and the record names the why.
    const pastCap = events[events.length - 1];
    await h.handle.awaitSettled(pastCap.eventId);
    // The accepted-start records are the pipeline's fire-and-forget
    // writes; the settle seam lands them, so the read below is a fact.
    await h.handle.journalSettled();
    const records = (await h.journal()) as Array<Record<string, unknown>>;
    expect(
      records.find((r) => r.eventId === pastCap.eventId && r.type === "review"),
    ).toMatchObject({
      type: "review",
      repo: REPO,
      pr: pastCap.pr,
      eventId: pastCap.eventId,
      outcome: "skipped",
      failure: { stage: "intake", message: "the review queue is full" },
    });
    // A cap-refused event was accepted but never enqueued: no start record.
    expect(
      records.some(
        (r) => r.type === "review-start" && r.eventId === pastCap.eventId,
      ),
    ).toBe(false);
    // Every other accepted event carries its start record; nothing ran.
    expect(records.filter((r) => r.type === "review-start")).toHaveLength(
      REVIEW_SLOTS + MAX_REVIEW_WAITERS,
    );
    expect(h.sessions.createdSessions).toHaveLength(0);
    expect(await fetchMetrics(h)).toContain(
      'zenigata_reviews_total{repo="acme/widget",status="skipped"} 1',
    );
    // The 104 real intake round-trips ride no fakeable clock, so the
    // ceiling covers the work a loaded runner can stretch (DV-661,
    // DV-394's pattern).
  }, 60_000);

  it("keeps the PRJ-330 redelivery refusal keyed on ran/settled records only", async () => {
    // Bot A accepts an event whose run parks queued forever: its journal
    // gains only the accepted-start record. Nothing ran; nothing was spent.
    const parkGate = new Promise<void>(() => {});
    const hA = await startHarness({
      script: happyScript(),
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: async (repo, pr) => {
          await parkGate;
          return inner.getPullRequest(repo, pr);
        },
        getPostedReview: (repo, pr, headSha) =>
          inner.getPostedReview(repo, pr, headSha),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => inner.postFailureComment(input),
      }),
    });
    const first = makeReviewRequested({ repo: REPO, pr: PR });
    try {
      const response = await hA.source.postToIntake(
        intakeUrl(hA),
        EVENT_TOKEN,
        first,
      );
      expect(response.status).toBe(202);
      await waitForAsync(async () => (await hA.journal()).length >= 1);
      const rowsA = (await hA.journal()) as Array<Record<string, unknown>>;
      expect(rowsA).toHaveLength(1);
      expect(rowsA[0]).toMatchObject({
        type: "review-start",
        commentId: first.commentId,
      });
    } finally {
      await hA.handle.close();
    }

    // Bot B restarts on the same state dir and redelivers the same forge
    // comment behind a fresh delivery: the start record must not consume
    // the gate (a fresh identity), so the redelivery re-runs free (its
    // pipeline rejects in setup, which at least proves it ran). A replay
    // of that now-failed delivery — the same event identity — refuses for
    // free, still keyed on ran/settled records.
    const hB = await startHarness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: hA.stateDir },
      runReview: async () => {
        throw new Error("boom on the redelivered re-run");
      },
    });
    try {
      const replay = makeReviewRequested({
        repo: REPO,
        pr: PR,
        commentId: first.commentId,
        eventId: `${first.eventId}-redelivered`,
      });
      const replayResponse = await hB.source.postToIntake(
        intakeUrl(hB),
        EVENT_TOKEN,
        replay,
      );
      expect(replayResponse.status).toBe(202);
      // The redelivery ran: its chain rejected, and the intake journaled
      // the failed run with the gate's counters.
      await expect(hB.handle.awaitSettled(replay.eventId)).rejects.toThrow(
        "boom on the redelivered re-run",
      );
      // The rejected run's journal writes are fire-and-forget; the settle
      // seam lands them, so the read below is a fact.
      await hB.handle.journalSettled();

      const second = makeReviewRequested({
        repo: REPO,
        pr: PR,
        commentId: first.commentId,
        eventId: replay.eventId,
      });
      const secondResponse = await hB.source.postToIntake(
        intakeUrl(hB),
        EVENT_TOKEN,
        second,
      );
      expect(secondResponse.status).toBe(202);
      await hB.handle.awaitSettled(second.eventId);

      const records = (await hB.journal()) as Array<Record<string, unknown>>;
      // start(A), start(replay), failed(replay), the failed run's chain
      // schedule (DV-703), skipped(refusal)
      expect(records).toHaveLength(5);
      const failed = records.find(
        (r) => r.type === "review" && r.outcome === "failed",
      );
      expect(failed).toMatchObject({
        type: "review",
        commentId: first.commentId,
        outcome: "failed",
        failure: {
          stage: "dispatch",
          message: expect.stringContaining("boom on the redelivered re-run"),
        },
      });
      const scheduled = records.find((r) => r.type === "rearm-scheduled") as
        | Record<string, unknown>
        | undefined;
      expect(scheduled).toMatchObject({
        type: "rearm-scheduled",
        originalEventId: replay.eventId,
        resumeEventId: `rearm-${replay.eventId}-1`,
        attempt: 1,
      });
      const skipped = records.find(
        (r) => r.type === "review" && r.outcome === "skipped",
      );
      expect(skipped).toMatchObject({
        type: "review",
        commentId: first.commentId,
        outcome: "skipped",
      });
      // The second run consumed exactly one refused redelivery and the
      // two start records never landed in the gate.
      expect(records.filter((r) => r.type === "review-start")).toHaveLength(2);
      expect(
        new Set(
          records
            .filter((r) => r.type === "review-start")
            .map((r) => r.eventId as string),
        ),
      ).toEqual(new Set([first.eventId, replay.eventId]));
      expect(hB.forge.postedReviews).toHaveLength(0);
      expect(hB.sessions.createdSessions).toHaveLength(0);
    } finally {
      await hB.handle.close();
    }
  });
});
