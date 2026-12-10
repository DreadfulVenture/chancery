/**
 * The boot reconcile's unit scenarios (DV-713): the forge's truth is
 * the trigger, the head the key — a request the journal has not already
 * answered at the pull request's current head enqueues a run, a head
 * move since the journaled fire re-fires, and the same head holds.
 */

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  PENDING_SWEEP_PER_PASS_FIRES,
  SWEEP_REQUESTER_LOGIN,
} from "../src/pending-sweep.js";
import type { ReviewRequestedEvent } from "../src/pipeline.js";
import { appendJournal, journalPath } from "../src/journal.js";
import { skipReview } from "../src/review.js";
import type { Ctx } from "../src/ctx.js";
import { makeReviewRequested } from "../src/adapters/forge-double.js";
import {
  HOUR,
  NOW,
  auditSeed,
  fired,
  forgeWithPending,
  iso,
  pending,
  reviewRecord,
  stateDir,
  sweeper,
} from "./pending-sweep-helpers.js";

describe("the boot reconcile (DV-713)", () => {
  it("fires a request a failed run left outstanding at boot", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The bot ran for this generation and failed: the journal's record
    // postdates the marker. The hourly pass would hold the stamp leg's
    // block for its passes; the boot's reconcile answers the strand.
    await appendJournal(
      journalPath(dir),
      reviewRecord(iso(markerAt + 60_000), { outcome: "failed" }),
    );
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toEqual([
      {
        kind: "review_requested",
        eventId: "sweep-pinned-341",
        repo: "acme/widget",
        pr: 1,
        requesterLogin: SWEEP_REQUESTER_LOGIN,
        commentId: "",
        text: "",
        origin: "internal",
        // The boot fire records the head it fired for: the acceptance's
        // journal line carries it beside the generation, the fact the
        // next boot's head comparison reads.
        headSha: "head",
      },
    ]);
    expect(summary.rows).toEqual([
      {
        repo: "acme/widget",
        pr: 1,
        requestedBy: ["zenigata"],
        requestRowId: "341",
        submittedAt: iso(markerAt),
        status: "fired",
      },
    ]);
  });

  it("stands down a generation its own boot fire already ran", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // A previous boot fired this generation and its run failed: the
    // acceptance (the sweep-pinned start record, then the run's failed
    // record) is the journal's hearing, and the next boot stands down —
    // the rearm chain the failed run scheduled is the answer owed, not a
    // second fire. The records name no head: the comparison cannot prove
    // a move, and the fire-once discipline stands.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 60_000),
      type: "review-start",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      commentId: "",
      eventKind: "review_requested",
    });
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 120_000),
      type: "review",
      reviewId: "r-1",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      requester: SWEEP_REQUESTER_LOGIN,
      phases: [],
      inlineComments: 0,
      outcome: "failed",
    });
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toEqual([]);
    expect(summary.rows[0]).toMatchObject({
      repo: "acme/widget",
      pr: 1,
      status: "blocked",
      detail: "the review run failed",
    });
  });

  it("re-fires a generation the journal heard at a different head", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The boot fire the journal heard ran at head-a and posted; the pull
    // request's head has since moved to head-b. The head comparison is
    // the trigger — a head move owes a fresh answer — and the refire
    // pins the new head in its event id, a fresh identity the retry
    // gate has never counted.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 60_000),
      type: "review",
      reviewId: "r-1",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      requester: SWEEP_REQUESTER_LOGIN,
      phases: [],
      inlineComments: 0,
      outcome: "posted",
      headSha: "head-a",
    });
    forge.setHead("acme/widget", 1, "head-b");
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toEqual([
      {
        kind: "review_requested",
        eventId: "sweep-pinned-341@head-b",
        repo: "acme/widget",
        pr: 1,
        requesterLogin: SWEEP_REQUESTER_LOGIN,
        commentId: "",
        text: "",
        origin: "internal",
        headSha: "head-b",
      },
    ]);
    expect(summary.rows[0]?.status).toBe("fired");
  });

  it("holds a generation its own boot fire heard at the current head", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The head-keyed refire's own record: the fire ran at head-b, the
    // pull request's head is still head-b, and the run failed. The boot
    // stands down — the rearm chain the failed run scheduled is the
    // answer owed, the retry policy's business, not a second fire.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 60_000),
      type: "review",
      reviewId: "r-1",
      eventId: "sweep-pinned-341@head-b",
      repo: "acme/widget",
      pr: 1,
      requester: SWEEP_REQUESTER_LOGIN,
      phases: [],
      inlineComments: 0,
      outcome: "failed",
      headSha: "head-b",
    });
    forge.setHead("acme/widget", 1, "head-b");
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toEqual([]);
    expect(summary.rows[0]).toMatchObject({
      repo: "acme/widget",
      pr: 1,
      status: "blocked",
      detail: "the review run failed",
    });
  });

  it("holds when the journal owns a fire at the current head, whatever came after", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The head revisited: a fire answered head-a, a refire answered
    // head-b, and the pull request is back at head-a. The journal owns
    // a fire at the current head — the match-any hold the docs promise
    // — so the newest-headed word (head-b) does not fire a third time
    // for content an existing verdict covers.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 60_000),
      type: "review",
      reviewId: "r-1",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      requester: SWEEP_REQUESTER_LOGIN,
      phases: [],
      inlineComments: 0,
      outcome: "posted",
      headSha: "head-a",
    });
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 120_000),
      type: "review",
      reviewId: "r-2",
      eventId: "sweep-pinned-341@head-b",
      repo: "acme/widget",
      pr: 1,
      requester: SWEEP_REQUESTER_LOGIN,
      phases: [],
      inlineComments: 0,
      outcome: "failed",
      headSha: "head-b",
    });
    forge.setHead("acme/widget", 1, "head-a");
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toEqual([]);
    expect(summary.rows[0]).toMatchObject({
      repo: "acme/widget",
      pr: 1,
      status: "blocked",
      detail: "the review run posted",
    });
  });

  it("a refire the queue refused keeps the row's head evidence", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // Boot 1's fire answered head-a; boot 2's refire was accepted at
    // head-b and the queue bound refused its run — the refusal's record
    // rides the head the event carried, so the newest word is headed.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 60_000),
      type: "review",
      reviewId: "r-1",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      requester: SWEEP_REQUESTER_LOGIN,
      phases: [],
      inlineComments: 0,
      outcome: "posted",
      headSha: "head-a",
    });
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 120_000),
      type: "review-start",
      eventId: "sweep-pinned-341@head-b",
      repo: "acme/widget",
      pr: 1,
      commentId: "",
      eventKind: "review_requested",
      headSha: "head-b",
    });
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 150_000),
      type: "review",
      reviewId: "r-2",
      eventId: "sweep-pinned-341@head-b",
      repo: "acme/widget",
      pr: 1,
      requester: SWEEP_REQUESTER_LOGIN,
      phases: [],
      inlineComments: 0,
      outcome: "skipped",
      failure: { stage: "intake", message: "the review queue is full" },
      headSha: "head-b",
    });
    const sent: ReviewRequestedEvent[] = [];
    const s = sweeper(forge, { dir }, (e) => sent.push(e));
    // The restart meets the refused refire's own head: the hold stands
    // — the refusal owns it, the same blind spot a first fire's skip
    // carries, and no pass cap lifts it here.
    forge.setHead("acme/widget", 1, "head-b");
    const held = await s.reconcileBoot();
    expect(held.rows[0]).toMatchObject({
      repo: "acme/widget",
      pr: 1,
      status: "blocked",
      detail: "the review run skipped",
    });
    expect(sent).toEqual([]);
    // The head moves on: the refused refire's head evidence survives
    // the refusal — the newest-headed word is head-b, not a headless
    // record — and the boot owes head-c a fresh answer.
    forge.setHead("acme/widget", 1, "head-c");
    const fired = await s.reconcileBoot();
    expect(fired.rows[0]?.status).toBe("fired");
    expect(sent).toEqual([
      {
        kind: "review_requested",
        eventId: "sweep-pinned-341@head-c",
        repo: "acme/widget",
        pr: 1,
        requesterLogin: SWEEP_REQUESTER_LOGIN,
        commentId: "",
        text: "",
        origin: "internal",
        headSha: "head-c",
      },
    ]);
  });

  it("names the head read's refusal as its own row", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The pending read answered and the head read refused: the row says
    // WHICH read failed, and the boot fires nothing.
    forge.getPullRequest = async () => {
      throw new Error("the forge is unreachable");
    };
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(summary.failures).toBe(1);
    expect(summary.rows[0]).toMatchObject({
      repo: "acme/widget",
      pr: 1,
      status: "unreadable",
    });
    expect(summary.rows[0]?.detail).toContain("the pull-request head read");
    expect(summary.rows[0]?.detail).toContain("the forge is unreachable");
    expect(summary.rows[0]?.detail).not.toContain("the review-request read");
    expect(sent).toEqual([]);
  });

  it("journals a refused fire's head beside its generation, and none a delivered event never claimed", async () => {
    const dir = await stateDir();
    // The write side of the head evidence: skipReview's record inherits
    // the head its event carried (the queue-bound refusal of a refire
    // keeps the row's newest word headed), and a delivered event —
    // which the wire strips of any claimed head — journals none.
    const ctx = {
      config: { stateDir: dir },
      logger: { info: () => {}, error: (message: string) => void message },
      clock: { now: () => NOW },
      metrics: { inc: () => {} },
      statusDb: { apply: () => null },
    } as unknown as Ctx;
    await skipReview(
      ctx,
      {
        kind: "review_requested",
        eventId: "sweep-pinned-341@head-b",
        repo: "acme/widget",
        pr: 1,
        requesterLogin: SWEEP_REQUESTER_LOGIN,
        commentId: "",
        text: "",
        origin: "internal",
        headSha: "head-b",
      },
      "the review queue is full",
    );
    await skipReview(
      ctx,
      makeReviewRequested({ repo: "acme/widget", pr: 1, eventId: "evt-1" }),
      "the event already ran (retry policy never)",
    );
    const text = await readFile(journalPath(dir), "utf8");
    const records = text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records[0]).toMatchObject({
      outcome: "skipped",
      eventId: "sweep-pinned-341@head-b",
      headSha: "head-b",
    });
    expect(records[1]).toMatchObject({
      outcome: "skipped",
      eventId: "evt-1",
    });
    expect(records[1].headSha).toBeUndefined();
  });

  it("reads the journaled fire's head from the acceptance's start record", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The boot fire's acceptance carries the head it fired for; a
    // restart that cut the run before any settlement still leaves the
    // head comparison a fact to read, and the moved head re-fires.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 60_000),
      type: "review-start",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      commentId: "",
      eventKind: "review_requested",
      headSha: "head-a",
    });
    forge.setHead("acme/widget", 1, "head-b");
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.eventId).toBe("sweep-pinned-341@head-b");
    expect(summary.rows[0]?.status).toBe("fired");
  });

  it("fires a stranded start the restart dropped", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The run was accepted, its start journaled, and the restart cut it
    // before any outcome: the boot reconciles this strand too.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 60_000),
      type: "review-start",
      eventId: "evt-2",
      repo: "acme/widget",
      pr: 1,
      commentId: "c-1",
      eventKind: "review_requested",
    });
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.eventId).toBe("sweep-pinned-341");
    expect(summary.rows[0]?.status).toBe("fired");
  });

  it("does not re-run a PR whose submission answered the request", async () => {
    const dir = await stateDir();
    // The forge's classification read answers nothing pending: the bot
    // submitted its review over this request, so the boot re-runs
    // nothing.
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    forge.setPendingReviewRequest("acme/widget", 1, null);
    forge.listOpenPullRequests = async () => [{ pr: 1 }];
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toEqual([]);
    expect(summary.rows).toEqual([]);
    expect(summary.failures).toBe(0);
  });

  it("enqueues the whole outstanding backlog, past the hourly pass's cap", async () => {
    const dir = await stateDir();
    const prs = Array.from(
      { length: PENDING_SWEEP_PER_PASS_FIRES + 2 },
      (_v, i) => ({ repo: "acme/widget", pr: i + 1 }),
    );
    const forge = forgeWithPending(prs);
    await appendJournal(journalPath(dir), auditSeed("acme/widget", 1));
    for (const { repo, pr } of prs) {
      forge.setPendingReviewRequest(
        repo,
        pr,
        pending(`gen-${pr}`, iso(NOW - HOUR)),
      );
    }
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(sent).toHaveLength(prs.length);
    expect(fired(summary)).toHaveLength(prs.length);
    expect(summary.rows.filter((row) => row.status === "pending")).toEqual([]);
  });

  it("hands the boot pass's answer to the status surface", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    const s = sweeper(forge, { dir }, () => {});
    expect(s.lastSummary()).toBeNull();
    await s.reconcileBoot();
    expect(s.lastSummary()?.syncedAt).toBe(iso(NOW));
    expect(s.lastSummary()?.repos).toBe(1);
  });

  it("walks nothing when the journal's audit history names no repos", async () => {
    const dir = await stateDir();
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forgeWithPending(), { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(summary).toEqual({
      syncedAt: iso(NOW),
      repos: 0,
      failures: 0,
      rows: [],
    });
    expect(sent).toEqual([]);
  });

  it("names an unreadable read instead of guessing the state", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    forge.getReviewRequest = async () => {
      throw new Error(
        "the reviews page for acme/widget#1 refused after the url read x-access-token:sk-tokensecret@forge.example",
      );
    };
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).reconcileBoot();
    expect(summary.failures).toBe(1);
    expect(summary.rows[0]?.status).toBe("unreadable");
    expect(summary.rows[0]?.detail).not.toContain("sk-tokensecret");
    expect(summary.rows[0]?.detail).toContain("forge.example");
    expect(sent).toEqual([]);
  });
});
