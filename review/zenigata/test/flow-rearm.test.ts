// The rearm chain's scenarios (DV-703): the same-session re-prompt, the
// moved-head hold and its folded resume, the program's error post at
// the spent budget, the instant re-arm on a fresh re-request, the
// fresh-seat fallback for a gone session, and the boot restore.

import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { SessionTurn } from "../src/contracts/session.js";
import {
  FAILED_REPLY,
  POSTED_REPLY,
  REPO,
  PR,
  postReviewEvent,
  startHarness,
  waitFor,
  type GitFixture,
} from "./helpers.js";
import type { Harness } from "./helpers.js";
import { harness, runRecords } from "./flow-helpers.js";
import { REARM_HOLD_MS } from "../src/rearm.js";
import {
  SWEEP_REQUESTER_LOGIN,
  type PendingRow,
  type PendingSweepSummary,
} from "../src/pending-sweep.js";
import type { ForgeAdapter } from "../src/contracts/forge.js";
import {
  ForgeDouble,
  makeReviewRequested,
} from "../src/adapters/forge-double.js";
import { intakeUrl, EVENT_TOKEN } from "./helpers.js";
import type {
  SessionDriver,
  SessionScript,
} from "../src/adapters/session-double.js";
import type { Clock } from "../src/ctx.js";

const exec = promisify(execFile);

/**
 * A real third commit on the fixture's feature branch, pushed to the
 * fixture's origin: the moved head the scenarios must fold must be one
 * the canonical clone can fetch and check out.
 */
const pushMovedHead = async (fixture: GitFixture): Promise<string> => {
  const work = join(fixture.root, "work");
  await writeFile(
    join(work, fixture.file),
    "alpha line\nbeta line\nadded one\nadded two\ngamma line\ndelta line\nepsilon line\nmoved tail\n",
    "utf8",
  );
  await exec("git", ["commit", "-am", "moved head"], { cwd: work });
  // The fixture's work repo carries no remote; the push names the bare
  // origin path (the fixture's cloneUrl names it with the file scheme):
  // it is the only remote the work repo has ever pushed to.
  await exec(
    "git",
    ["push", fixture.cloneUrl.replace("file://", ""), "feature"],
    {
      cwd: work,
    },
  );
  const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: work });
  return stdout.trim();
};

/**
 * The forge wrapper: the intake read sees the original; later reads see
 * the moved head once the test has pushed it (the holder stays empty
 * until then, and the move does nothing).
 */
interface MovedShaHolder {
  sha: string;
}

const moveAfterIntake = (
  inner: ForgeDouble,
  holder: MovedShaHolder,
): ForgeAdapter => ({
  getPullRequest: async (repo, pr, opts) => {
    const shape = await inner.getPullRequest(repo, pr, opts);
    if (holder.sha !== "") {
      inner.setHead(repo, pr, holder.sha);
    }
    return shape;
  },
  getPostedReview: (repo, pr, headSha, opts) =>
    inner.getPostedReview(repo, pr, headSha, opts),
  getDiff: (repo, pr) => inner.getDiff(repo, pr),
  postReview: (review, opts) => inner.postReview(review, opts),
  postReply: (input) => inner.postReply(input),
  postFailureComment: (input) => inner.postFailureComment(input),
  listOpenPullRequests: (repo, opts) => inner.listOpenPullRequests(repo, opts),
  getReviewRequest: (repo, pr, opts) => inner.getReviewRequest(repo, pr, opts),
});

/** The adapter over the double whose intake read dies once the gate closes. */
const failIntakeRead = (
  inner: ForgeDouble,
  gate: { closed: boolean },
): ForgeAdapter => ({
  getPullRequest: async (repo, pr, opts) => {
    if (gate.closed) {
      throw new Error("the intake read failed");
    }
    return inner.getPullRequest(repo, pr, opts);
  },
  getPostedReview: (repo, pr, headSha, opts) =>
    inner.getPostedReview(repo, pr, headSha, opts),
  getDiff: (repo, pr) => inner.getDiff(repo, pr),
  postReview: (review, opts) => inner.postReview(review, opts),
  postReply: (input) => inner.postReply(input),
  postFailureComment: (input) => inner.postFailureComment(input),
  listOpenPullRequests: (repo, opts) => inner.listOpenPullRequests(repo, opts),
  getReviewRequest: (repo, pr, opts) => inner.getReviewRequest(repo, pr, opts),
});

/** A mutable Clock the test jumps between drain passes. */
const stepClock = (start: number): Clock & { jump(ms: number): void } => {
  const clock = {
    ms: start,
    now() {
      return clock.ms;
    },
    jump(ms: number) {
      clock.ms += ms;
    },
  };
  return clock;
};

/** The journal's one direct read, after the settle seam landed its writes. */
const readJournalLine = (
  h: Harness,
  type: string,
): Record<string, unknown> | undefined => {
  const lines = h.journalLines();
  const found = lines.find((line) => line.type === type);
  return found;
};

describe("the rearm chain", () => {
  describe("the reconcile rule (DV-703's success shape)", () => {
    it("reconciles as posted when the reply carried no status line but the review landed", async () => {
      const h = await harness({
        script: [
          "The review is on the pull request; I never sent the status line.",
        ],
      });
      await h.forge.postReview({
        repo: REPO,
        pr: PR,
        expectedHeadSha: h.fixture.headSha,
        verdict: "REQUEST_CHANGES",
        body: "The case: two lines land and neither one says what it adds.",
        comments: [
          {
            path: "notes.md",
            line: 3,
            body: "Agent-generated:\n\nissue (blocking): 'added one' names nothing.",
          },
        ],
      });

      await postReviewEvent(h);

      // The landed review leaves the request answered: whatever the reply
      // did or did not say, the outcome is the landed truth and no error
      // post or retry is owed.
      const records = await runRecords(h);
      expect(records[0]).toMatchObject({
        outcome: "posted",
        reconciled: true,
        verdict: "REQUEST_CHANGES",
        inlineComments: 1,
      });
      expect(h.sessions.prompts).toHaveLength(1);
      expect(h.forge.postedFailures).toHaveLength(0);
    });

    it("reconciles as posted when the session reported failed but a review landed", async () => {
      const h = await harness({ script: [FAILED_REPLY] });
      await h.forge.postReview({
        repo: REPO,
        pr: PR,
        expectedHeadSha: h.fixture.headSha,
        verdict: "APPROVE",
        body: "The case: the change is sound.",
        comments: [],
      });

      await postReviewEvent(h);

      const records = await runRecords(h);
      expect(records[0]).toMatchObject({
        outcome: "posted",
        reconciled: true,
        verdict: "APPROVE",
      });
      expect(h.sessions.prompts).toHaveLength(1);
      expect(h.forge.postedFailures).toHaveLength(0);
    });

    it("keeps the degenerate refusal when the reply carried no status line", async () => {
      const h = await harness({
        script: ["I never sent the status line."],
      });
      // The landed review is contentless: the reconcile read finds it, the
      // degenerate guard applies, and the run fails with the shape named.
      await h.forge.postReview({
        repo: REPO,
        pr: PR,
        expectedHeadSha: h.fixture.headSha,
        verdict: "APPROVE",
        body: "",
        comments: [],
      });

      await postReviewEvent(h);

      const records = await runRecords(h);
      expect(records[0]).toMatchObject({
        outcome: "failed",
        failure: {
          stage: "bookkeeping",
          message:
            "the landed review is degenerate: verdict APPROVE with an empty body and no inline comments",
        },
      });
    });
  });

  it("re-prompts the same session with what went wrong when the head did not move", async () => {
    const h = await harness({ script: [FAILED_REPLY, POSTED_REPLY] });

    await postReviewEvent(h, { eventId: "evt-a" });
    // The failed run scheduled the resume; the immediate hold stands at
    // now, so one drain pass dispatches it.
    await h.handle.journalSettled();
    expect(readJournalLine(h, "rearm-scheduled")).toMatchObject({
      type: "rearm-scheduled",
      originalEventId: "evt-a",
      resumeEventId: "rearm-evt-a-1",
      attempt: 1,
      headSha: h.fixture.headSha,
    });

    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-evt-a-1");

    const prompts = h.sessions.prompts;
    expect(prompts).toHaveLength(2);
    // The SAME session: the resume re-prompted it, with the failure
    // report and the status contract restated.
    expect(prompts[0]?.sessionId).toBe(prompts[1]?.sessionId);
    expect(prompts[1]?.text).toContain("did not complete");
    expect(prompts[1]?.text).toContain("review-status: posted");
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({
      type: "review",
      eventId: "rearm-evt-a-1",
      outcome: "posted",
    });
    // No error post: the resume answered the request.
    expect(h.forge.postedFailures).toHaveLength(0);
    const metrics = await (async () => {
      const response = await fetch(`http://127.0.0.1:${h.handle.port}/metrics`);
      return response.text();
    })();
    expect(metrics).toContain(
      `zenigata_review_resumes_total{repo="${REPO}"} 1`,
    );
  });

  it("holds a moved-head resume for the de-bounce and folds the new diff at fire", async () => {
    const clock = stepClock(1_800_000_000_000);
    const holder: MovedShaHolder = { sha: "" };
    const h = await harness({
      script: [FAILED_REPLY, POSTED_REPLY],
      rearmClock: clock,
      wrapForge: (inner) => moveAfterIntake(inner, holder),
    });
    // The moved head is a real pushed commit: the resume must be able
    // to fetch and check it out.
    holder.sha = await pushMovedHead(h.fixture);

    await postReviewEvent(h, { eventId: "evt-b" });
    await h.handle.journalSettled();
    expect(readJournalLine(h, "rearm-scheduled")).toMatchObject({
      originalEventId: "evt-b",
      resumeEventId: "rearm-evt-b-1",
      headSha: h.fixture.headSha,
    });

    // Before the hold expires the drain dispatches nothing.
    expect(h.handle.rearmSweep()).toBe(0);
    expect(h.sessions.prompts).toHaveLength(1);

    clock.jump(REARM_HOLD_MS + 1_000);
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-evt-b-1");

    // The resume ran in the SAME session, with the fold framing and the
    // moved head named.
    const prompts = h.sessions.prompts;
    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.sessionId).toBe(prompts[1]?.sessionId);
    expect(prompts[1]?.text).toContain("The pull request's head has moved");
    expect(prompts[1]?.text).toContain(holder.sha);
    // The run's own head is the moved one: the new diff is the run's
    // subject now.
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({
      eventId: "rearm-evt-b-1",
      outcome: "posted",
      headSha: holder.sha,
    });
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("posts the program's error comment once the resume budget is spent", async () => {
    // The two forge legs in call order: the clear pairs with the posted
    // comment, so the comment's call precedes the clear's.
    const forgeOrder: string[] = [];
    const h = await harness({
      script: [FAILED_REPLY, FAILED_REPLY, FAILED_REPLY],
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: (repo, pr, opts) =>
          inner.getPullRequest(repo, pr, opts),
        getPostedReview: (repo, pr, headSha, opts) =>
          inner.getPostedReview(repo, pr, headSha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => {
          forgeOrder.push("comment");
          return inner.postFailureComment(input);
        },
        listOpenPullRequests: (repo, opts) =>
          inner.listOpenPullRequests(repo, opts),
        getReviewRequest: (repo, pr, opts) =>
          inner.getReviewRequest(repo, pr, opts),
        clearReviewRequest: (repo, pr, opts) => {
          forgeOrder.push("clear");
          return inner.clearReviewRequest(repo, pr, opts);
        },
      }),
    });

    await postReviewEvent(h, { eventId: "evt-c" });
    // Attempt 1 and attempt 2, each drained in turn.
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-evt-c-1");
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-evt-c-2");

    // The budget is spent: the program — not the agent session —
    // posted what the error was, one verdictless comment, and the
    // program's own hands never touched a review post.
    expect(h.forge.postedFailures).toHaveLength(1);
    const body = h.forge.postedFailures[0]?.body ?? "";
    expect(body).toContain("@example-user");
    expect(body).toContain("did not complete");
    expect(body).toContain("bookkeeping");
    expect(body).toContain("forge review re-request");
    expect(h.forge.postedReviews).toHaveLength(0);

    // The chain is over: nothing stands to dispatch, and no session
    // re-prompt was owed.
    expect(h.handle.rearmSweep()).toBe(0);
    expect(h.sessions.prompts).toHaveLength(3);
    // The program posted the error comment AND cleared the pending
    // review request (DV-703's post-exhaust leg): the forge's request
    // state reads nothing pending now.
    expect(h.forge.clearedRequests).toEqual([{ repo: REPO, pr: PR }]);
    expect(await h.forge.getReviewRequest(REPO, PR)).toBeNull();
    // The pairing's order: the comment landed, then the clear rode it.
    expect(forgeOrder).toEqual(["comment", "clear"]);
    const response = await fetch(`http://127.0.0.1:${h.handle.port}/metrics`);
    const metrics = await response.text();
    expect(metrics).toContain(
      `zenigata_review_error_posts_total{repo="${REPO}"} 1`,
    );
    expect(metrics).toContain(
      `zenigata_review_resumes_total{repo="${REPO}"} 2`,
    );

    // A re-request after the exhaust runs instantly: the request state
    // never gates it, and the fresh event needs no drain pass.
    const fresh = makeReviewRequested({
      repo: REPO,
      pr: PR,
      eventId: "evt-c2",
    });
    const freshResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      fresh,
    );
    expect(freshResponse.status).toBe(202);
    await h.handle.awaitSettled(fresh.eventId);
    expect(h.sessions.prompts).toHaveLength(4);
    expect(h.forge.postedFailures).toHaveLength(1);
  });

  // The boot reconcile fires for the seeded pending row at boot, so the
  // chain's comment-refusal story rides the boot fire's own chain: the
  // sweep's later passes stand the generation down on its acceptance
  // (one fire per request generation), and a fresh delivery runs free
  // of that gate — the retry gate keys on the event's own identity.
  it("leaves the pending request standing when the error comment fails to post, and the sweep stands down its own boot fire", async () => {
    // The pending row is seeded the way the boot reconcile meets it in
    // production: the request predates the journal records the failed
    // runs leave, and the reconcile fires for it at boot.
    const markerMs = Date.now() - 60_000;
    const h = await harness({
      script: [FAILED_REPLY, FAILED_REPLY, FAILED_REPLY, FAILED_REPLY],
      allowedLogins: `example-user, coworker, ${SWEEP_REQUESTER_LOGIN}`,
      pendingRequests: [
        {
          repo: REPO,
          pr: PR,
          pending: {
            requestedBy: ["zenigata"],
            requestRowId: "row-1",
            submittedAt: new Date(markerMs).toISOString(),
          },
        },
      ],
      seedJournal: [
        {
          ts: new Date(markerMs + 1_000).toISOString(),
          type: "review",
          reviewId: "r-seed",
          eventId: "evt-seed",
          repo: REPO,
          pr: PR,
          requester: "example-user",
          phases: [],
          inlineComments: 0,
          outcome: "failed",
          failure: { stage: "intake", message: "the seeded earlier run" },
        },
      ],
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: (repo, pr, opts) =>
          inner.getPullRequest(repo, pr, opts),
        getPostedReview: (repo, pr, headSha, opts) =>
          inner.getPostedReview(repo, pr, headSha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: async () => {
          throw new Error("the forge refused the comment");
        },
        listOpenPullRequests: (repo, opts) =>
          inner.listOpenPullRequests(repo, opts),
        getReviewRequest: (repo, pr, opts) =>
          inner.getReviewRequest(repo, pr, opts),
        clearReviewRequest: (repo, pr, opts) =>
          inner.clearReviewRequest(repo, pr, opts),
      }),
    });

    // The boot reconcile fired for the standing row at boot, unawaited;
    // the journal's review record is the wait's answer.
    await waitFor(async () => {
      const rows = (await h.journal()) as Array<Record<string, unknown>>;
      return rows.find(
        (row) =>
          row.type === "review" &&
          row.eventId === "sweep-pinned-row-1" &&
          row.outcome !== undefined,
      );
    });

    // Attempt 1 and attempt 2, each drained in turn; the spent budget
    // then reaches the error post, whose comment the forge refuses.
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-sweep-pinned-row-1-1");
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-sweep-pinned-row-1-2");

    // The comment never landed, so the clear never ran: the request
    // stays pending on the forge, the same row the sweep keys on.
    expect(h.forge.postedFailures).toHaveLength(0);
    expect(h.forge.clearedRequests).toEqual([]);
    const stillPending = await h.forge.getReviewRequest(REPO, PR);
    expect(stillPending).toMatchObject({ requestRowId: "row-1" });

    // The sweep stands the generation down on the boot fire's own
    // acceptance: one fire per request generation — the row stays on
    // the forge, visible on the status surface, and no further pass
    // fires for it. The statuses record outside the walk — oxlint's
    // no-conditional-expect.
    const rowOf = (summary: PendingSweepSummary): PendingRow => {
      const row = summary.rows.find((r) => r.repo === REPO && r.pr === PR);
      if (row === undefined) {
        throw new Error(
          "the pending sweep's summary carries no row for the pull request",
        );
      }
      return row;
    };
    const after = rowOf(await h.handle.pendingSweep());
    expect(after).toMatchObject({
      status: "blocked",
      requestRowId: "row-1",
    });

    // A fresh delivery — the forge's re-ask as a new event — still runs
    // free of the gate: the retry gate keys on the event's own identity,
    // and the fresh request row is a generation the journal has never
    // heard.
    const fresh = makeReviewRequested({ repo: REPO, pr: PR, eventId: "evt-g" });
    const freshResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      fresh,
    );
    expect(freshResponse.status).toBe(202);
    await h.handle.awaitSettled(fresh.eventId);
    expect(h.sessions.prompts).toHaveLength(4);
  });

  it("a resume that dies before its seat stage schedules the next entry still holding the entry's seats", async () => {
    const gate = { closed: false };
    const h = await harness({
      script: [FAILED_REPLY, FAILED_REPLY],
      wrapForge: (inner) => failIntakeRead(inner, gate),
    });

    // The first run fails after its seat stage: the chain holds the
    // parked session.
    await postReviewEvent(h, { eventId: "evt-g" });
    await h.handle.journalSettled();
    const scheduled = h
      .journalLines()
      .filter((line) => line.type === "rearm-scheduled");
    expect(scheduled).toHaveLength(1);
    const parked = h.sessions.prompts[0]?.sessionId;
    expect(scheduled[0]).toMatchObject({
      originalEventId: "evt-g",
      resumeEventId: "rearm-evt-g-1",
      sessionId: parked,
    });

    // The resume dies in its intake stage, before any seat adoption:
    // the run's own state carries no seats, so the chain relays the
    // entry's — the next entry holds the same parked work (DV-709).
    gate.closed = true;
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-evt-g-1");
    await h.handle.journalSettled();
    const next = h
      .journalLines()
      .filter((line) => line.type === "rearm-scheduled");
    expect(next).toHaveLength(2);
    expect(next[1]).toMatchObject({
      originalEventId: "evt-g",
      resumeEventId: "rearm-evt-g-2",
      sessionId: parked,
      attempt: 2,
    });
    // The parked session still stands; the next resume re-adopts it.
    expect(h.sessions.disposed).not.toContain(parked);
  });

  it("a cancel disposes the parked session at window 0, where no journal ids stand for the sweep", async () => {
    const h = await harness({
      script: [FAILED_REPLY, POSTED_REPLY],
      env: { ZENIGATA_RETENTION_WINDOW_SECONDS: "0" },
    });

    await postReviewEvent(h, { eventId: "evt-h" });
    await h.handle.journalSettled();
    const parked = h.sessions.prompts[0]?.sessionId;
    expect(parked).toBeDefined();
    // Window 0 journals the failed run with no ids: the chain's entry
    // is the session's only pointer.
    expect(h.sessions.disposed).not.toContain(parked);

    // The fresh re-request cancels the chain: the cancel itself
    // disposes the session the entry held.
    const fresh = makeReviewRequested({
      repo: REPO,
      pr: PR,
      eventId: "evt-h2",
    });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      fresh,
    );
    expect(response.status).toBe(202);
    await h.handle.awaitSettled(fresh.eventId);
    expect(h.sessions.disposed).toContain(parked);
    // The fresh run made its own seat: the dispose names the parked
    // one only.
    expect(h.sessions.prompts[1]?.sessionId).not.toBe(parked);
  });

  it("re-arms instantly when a fresh re-request lands during the hold", async () => {
    let promptCount = 0;
    const script: SessionScript = () =>
      (promptCount += 1) === 1 ? FAILED_REPLY : POSTED_REPLY;
    const clock = stepClock(1_800_000_000_000);
    const holder: MovedShaHolder = { sha: "" };
    const h = await harness({
      script,
      rearmClock: clock,
      wrapForge: (inner) => moveAfterIntake(inner, holder),
    });
    holder.sha = await pushMovedHead(h.fixture);

    await postReviewEvent(h, { eventId: "evt-d" });
    await h.handle.journalSettled();
    // The chain is held; the fresh re-request cancels it and runs now.
    await postReviewEvent(h, { eventId: "evt-d2" });

    const prompts = h.sessions.prompts;
    expect(prompts).toHaveLength(2);
    // The instant re-arm ran as the fresh request's own run: a fresh
    // session, the standard prompt shape.
    expect(prompts[0]?.sessionId).not.toBe(prompts[1]?.sessionId);
    expect(prompts[1]?.index).toBe(0);
    // The held resume never fired, and the cancel rode the journal.
    expect(h.handle.rearmSweep()).toBe(0);
    await h.handle.journalSettled();
    const cancelled = readJournalLine(h, "rearm-cancelled");
    expect(cancelled).toMatchObject({
      type: "rearm-cancelled",
      originalEventId: "evt-d",
      resumeEventId: "rearm-evt-d-1",
    });
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("seat-falls back to a fresh session when the parked session is gone", async () => {
    let promptCount = 0;
    const script: SessionScript = () =>
      (promptCount += 1) === 1 ? FAILED_REPLY : POSTED_REPLY;
    const h = await harness({
      script,
      wrapSessions: (inner: SessionDriver): SessionDriver => ({
        createSession: (directory, agent, opts) =>
          inner.createSession(directory, agent, opts),
        prompt: (sessionId, text, opts) => inner.prompt(sessionId, text, opts),
        readOutput: (sessionId, opts) => inner.readOutput(sessionId, opts),
        // The probe reads gone: any resume takes the fresh-seat path.
        transcript: (): Promise<SessionTurn[]> => {
          throw new Error("Session not found: ses-double-1");
        },
        dispose: (sessionId) => inner.dispose(sessionId),
      }),
    });

    await postReviewEvent(h, { eventId: "evt-f" });
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled("rearm-evt-f-1");

    // A dead session cannot resume: the fresh seat carries the full
    // review prompt with the failure note riding it (DV-703's open
    // question, answered: the error post is NOT the dead-session path).
    const prompts = h.sessions.prompts;
    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.sessionId).not.toBe(prompts[1]?.sessionId);
    expect(prompts[1]?.text).toContain(
      "A previous attempt at this review failed",
    );
    expect(prompts[1]?.text).toContain("review-status: posted");
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({ outcome: "posted" });
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("restores the chain at boot and resumes it when the hold stands in the past", async () => {
    const shared = await mkdtemp(join(tmpdir(), "rearm-shared-"));
    const clock = stepClock(1_800_000_000_000);

    // The first boot is not the registry's (no afterEach close for it):
    // the restart's second server shares the state dir alone.
    const first = await startHarness({
      script: [FAILED_REPLY],
      rearmClock: clock,
      env: { ZENIGATA_STATE_DIR: shared },
    });
    try {
      await postReviewEvent(first, { eventId: "evt-e" });
      await first.handle.journalSettled();
    } finally {
      await first.handle.close();
    }

    // The restart: the boot walk restores the held chain, and the
    // clock's step past it puts the entry in the drain's due set.
    clock.jump(REARM_HOLD_MS + 1_000);
    const second = await harness({
      script: [POSTED_REPLY],
      rearmClock: clock,
      env: { ZENIGATA_STATE_DIR: shared },
    });

    expect(second.handle.rearmSweep()).toBe(1);
    await second.handle.awaitSettled("rearm-evt-e-1");

    const prompts = second.sessions.prompts;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toContain("did not complete");
    // The shared journal carries both the first boot's failed run and
    // the restored chain's resume.
    const records = await runRecords(second);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      eventId: "rearm-evt-e-1",
      outcome: "posted",
    });
  });
});
