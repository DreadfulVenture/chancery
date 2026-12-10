// The boot reconcile's scenarios (DV-713): a request outstanding at
// boot produces a run, a failing boot run answers through the rearm
// chain exactly as any run does (the plain comment and the pending
// request cleared), a PR whose review is already on the forge is not
// re-run, and a chained generation the next boot meets stands down to
// the chain instead of re-firing.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FAILED_REPLY,
  POSTED_REPLY,
  REPO,
  PR,
  startHarness,
  intakeUrl,
  waitFor,
  type Harness,
} from "./helpers.js";
import { harness, runRecords } from "./flow-helpers.js";

const ROW_ID = "341";

const pending = () => ({
  requestedBy: ["example-user"],
  requestRowId: ROW_ID,
  submittedAt: new Date(Date.now() - 60_000).toISOString(),
});

// The audit seed: the journal carries the repo, so the boot reconcile
// walks it. A review-start record rides outside the runs table's filter
// and the wait's probe, so the seeds never pollute the assertions.
const auditSeed = () => ({
  ts: new Date(Date.now() - 6 * 3600_000).toISOString(),
  type: "review-start",
  eventId: "audit-1",
  repo: REPO,
  pr: PR,
  commentId: "c-1",
  eventKind: "review_requested",
});

// The deployment grants a human requester only (DV-784): the boot fire
// and its chain's resumes are the bot's own internal actor, and the
// external-requester gate does not apply to either.
const grant = {
  allowedLogins: "example-user",
};

// The boot reconcile fires unawaited; the journal's run record is the
// wait's answer.
const waitForBootRecord = async (
  journal: Harness["journal"],
): Promise<Record<string, unknown>> => {
  const deadline = Date.now() + 2000;
  for (;;) {
    const rows = (await journal()) as Array<Record<string, unknown>>;
    const found = rows.find(
      (row) =>
        row.type === "review" &&
        row.eventId === `sweep-pinned-${ROW_ID}` &&
        row.outcome !== undefined,
    );
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("the boot reconcile", () => {
  it("answers a failing boot run through the rearm chain: the comment and the cleared request", async () => {
    const h = await harness({
      script: [FAILED_REPLY, FAILED_REPLY, FAILED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      pendingRequests: [{ repo: REPO, pr: PR, pending: pending() }],
    });

    // The boot run settled failed; the chain schedules the first resume.
    const failed = await waitForBootRecord(h.journal);
    expect(failed.outcome).toBe("failed");
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled(`rearm-sweep-pinned-${ROW_ID}-1`);
    expect(h.handle.rearmSweep()).toBe(1);
    await h.handle.awaitSettled(`rearm-sweep-pinned-${ROW_ID}-2`);

    // The budget is spent: the program posted the plain comment — never
    // a verdict — and cleared the pending review request, so the
    // restart leaves no request stranded.
    expect(h.forge.postedFailures).toHaveLength(1);
    expect(h.forge.clearedRequests).toEqual([{ repo: REPO, pr: PR }]);
    expect(await h.forge.getReviewRequest(REPO, PR)).toBeNull();
    expect(h.forge.postedReviews).toHaveLength(0);
    const body = h.forge.postedFailures[0]?.body ?? "";
    expect(body).toContain("did not complete");
    expect(h.sessions.prompts).toHaveLength(3);
  });

  it("does not re-run a PR whose review is already on the forge at boot", async () => {
    const h = await harness({
      script: [POSTED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      // The forge's classification read answers nothing pending: the
      // bot's submitted review answered the request, so the boot re-runs
      // nothing.
      pendingRequests: [{ repo: REPO, pr: PR, pending: null }],
    });

    await h.handle.journalSettled();
    expect(h.sessions.prompts).toHaveLength(0);
    expect(await runRecords(h)).toHaveLength(0);
    const status = await (await fetch(`${intakeUrl(h)}/status`)).json();
    expect(status.pendingReviews?.rows).toEqual([]);
  });

  it("stands down a chained generation the next boot meets, and lets the chain answer", async () => {
    const shared = await mkdtemp(join(tmpdir(), "boot-shared-"));
    // First boot: the outstanding request's boot run fails, and the
    // chain schedules before the restart.
    const first = await startHarness({
      script: [FAILED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      pendingRequests: [{ repo: REPO, pr: PR, pending: pending() }],
      env: { ZENIGATA_STATE_DIR: shared },
    });
    try {
      await waitForBootRecord(first.journal);
      await first.handle.journalSettled();
    } finally {
      await first.handle.close();
    }

    // The restart: the head has not moved (the double's shape carries
    // the first boot's head sha), the boot reconcile's identity hearing
    // reads the first boot's fire (the start record and the failed run
    // under the sweep-pinned id, both at that head) and stands down; the
    // restore revives the chain, and the chain's resume — not a second
    // fire — answers.
    const second = await harness({
      script: [POSTED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      forgeOverrides: { headSha: first.fixture.headSha },
      pendingRequests: [{ repo: REPO, pr: PR, pending: pending() }],
      env: { ZENIGATA_STATE_DIR: shared },
    });

    await second.handle.journalSettled();
    expect(second.sessions.prompts).toHaveLength(0);

    expect(second.handle.rearmSweep()).toBe(1);
    await second.handle.awaitSettled(`rearm-sweep-pinned-${ROW_ID}-1`);

    const records = await runRecords(second);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      eventId: `sweep-pinned-${ROW_ID}`,
      outcome: "failed",
    });
    expect(records[1]).toMatchObject({
      eventId: `rearm-sweep-pinned-${ROW_ID}-1`,
      outcome: "posted",
    });
    expect(second.forge.postedFailures).toHaveLength(0);
  });

  it("re-fires a head the journaled fire did not run at, across restarts", async () => {
    const shared = await mkdtemp(join(tmpdir(), "boot-shared-"));
    // First boot: the boot fire's run posts, the run's record carries
    // the head it reviewed, and the acceptance's own line carries the
    // head beside the generation — the ledger's head record rides the
    // journal row.
    const first = await startHarness({
      script: [POSTED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      pendingRequests: [{ repo: REPO, pr: PR, pending: pending() }],
      env: { ZENIGATA_STATE_DIR: shared },
    });
    try {
      const posted = await waitForBootRecord(first.journal);
      expect(posted.headSha).toBe(first.fixture.headSha);
      await first.handle.journalSettled();
      const accepted = first
        .journalLines()
        .find(
          (row) =>
            row.type === "review-start" &&
            row.eventId === `sweep-pinned-${ROW_ID}`,
        );
      expect(accepted?.headSha).toBe(first.fixture.headSha);
    } finally {
      await first.handle.close();
    }

    // The restart: the head has moved (the second boot's own fixture
    // builds a fresh commit), the request row still stands, and the
    // forge's stale flag on the old review is its display state, not
    // the trigger — the head comparison fires a fresh run for the new
    // head, the refire's identity pinning it.
    const second = await harness({
      script: [POSTED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      pendingRequests: [{ repo: REPO, pr: PR, pending: pending() }],
      env: { ZENIGATA_STATE_DIR: shared },
    });

    // The refire's run rebuilds the per-PR worktree at the new head and
    // fetches the second fixture's objects, so the settle wait rides a
    // generous deadline.
    const refire = await waitFor(async () => {
      const rows = (await second.journal()) as Array<Record<string, unknown>>;
      return rows.find(
        (row) =>
          row.type === "review" &&
          row.eventId === `sweep-pinned-${ROW_ID}@${second.fixture.headSha}` &&
          row.outcome !== undefined,
      );
    }, 10_000);
    expect(refire.headSha).toBe(second.fixture.headSha);
    expect(refire.outcome).toBe("posted");
    // Two boots, two full real runs (git fixtures, HTTP servers,
    // worktree clones, settled sessions) ride no fakeable clock, so
    // the ceiling covers the work a loaded runner can stretch
    // (DV-661's pattern).
  }, 60_000);

  it("holds the fire-once discipline for the same head across restarts", async () => {
    const shared = await mkdtemp(join(tmpdir(), "boot-shared-"));
    // First boot: the boot fire's run posts at the head its record
    // carries.
    const first = await startHarness({
      script: [POSTED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      pendingRequests: [{ repo: REPO, pr: PR, pending: pending() }],
      env: { ZENIGATA_STATE_DIR: shared },
    });
    let sweepRecords: Array<Record<string, unknown>>;
    try {
      const posted = await waitForBootRecord(first.journal);
      expect(posted.headSha).toBe(first.fixture.headSha);
      await first.handle.journalSettled();
      sweepRecords = first
        .journalLines()
        .filter(
          (row) =>
            typeof row.eventId === "string" &&
            row.eventId.startsWith("sweep-pinned-"),
        );
    } finally {
      await first.handle.close();
    }

    // The restart meets the same head (the double's shape carries the
    // first boot's head sha): the journaled fire's head equals the
    // current one, and the boot stands down — no second run for the
    // same content.
    const second = await harness({
      script: [POSTED_REPLY],
      ...grant,
      seedJournal: [auditSeed()],
      forgeOverrides: { headSha: first.fixture.headSha },
      pendingRequests: [{ repo: REPO, pr: PR, pending: pending() }],
      env: { ZENIGATA_STATE_DIR: shared },
    });

    // The boot pass answered (the status surface carries its summary)
    // and fired nothing.
    await waitFor(async () => {
      const status = await (await fetch(`${intakeUrl(second)}/status`)).json();
      return status.pendingReviews === null ? false : status.pendingReviews;
    });
    expect(second.sessions.prompts).toHaveLength(0);
    expect(
      second
        .journalLines()
        .filter(
          (row) =>
            typeof row.eventId === "string" &&
            row.eventId.startsWith("sweep-pinned-"),
        ),
    ).toEqual(sweepRecords);

    // The hourly pass answers blocked on the same hearing: one fire per
    // request generation still holds across boots and hourly passes.
    const hourly = await second.handle.pendingSweep();
    expect(hourly.rows[0]?.status).toBe("blocked");
  });
});
