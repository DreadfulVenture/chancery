/**
 * The pending sweep (DV-620): the classification walk over the allowed
 * repos, the trigger gate against the journal (never heard = fire), the
 * pass's fire cap, and the answer the status surface reads.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PENDING_SWEEP_PER_PASS_FIRES,
  STAMP_LEG_BOUND_PASSES,
  SWEEP_REQUESTER_LOGIN,
  createPendingSweeper,
  type PendingSweepSummary,
} from "../src/pending-sweep.js";
import type { Config } from "../src/config.js";
import { ForgeDouble, type SeededPr } from "../src/adapters/forge-double.js";
import { makeReviewRequested } from "../src/adapters/forge-double.js";
import type { ForgeEvent } from "../src/contracts/forge.js";
import type { ReviewRequestedEvent } from "../src/pipeline.js";
import { appendJournal, journalPath } from "../src/journal.js";
import {
  EVENT_TOKEN,
  POSTED_REPLY,
  REPO,
  intakeUrl,
  startHarness,
  waitFor,
  type Harness,
} from "./helpers.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const stateDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "zenigata-pending-"));
  dirs.push(dir);
  return dir;
};

const iso = (epochMs: number): string => new Date(epochMs).toISOString();
const HOUR = 3600_000;
const NOW = 1_700_000_000_000;

/** A review event or start record the journal might carry. */
const reviewRecord = (
  ts: string,
  over: Partial<{ type: string; outcome: string }> = {},
): Record<string, unknown> => ({
  ts,
  type: over.type ?? "review",
  reviewId: "r-1",
  eventId: "evt-1",
  repo: "acme/widget",
  pr: 1,
  requester: "wemmick",
  phases: [],
  inlineComments: 0,
  outcome: over.outcome ?? "posted",
});

const config = (stateDirPath: string): Config =>
  ({
    listenPort: 0,
    stateDir: stateDirPath,
    worktreesDir: stateDirPath,
    allowedLogins: [SWEEP_REQUESTER_LOGIN, "wemmick"],
    humans: [],
    adapterUrl: "http://127.0.0.1:9",
    forgeUrl: "https://forge.example",
    adapterToken: "x",
    eventToken: "x",
    opencodeUrl: "http://127.0.0.1:9",
    memoryUrl: "http://127.0.0.1:9",
    reviewTimeoutSeconds: 300,
    agent: "build",
    turnPollSeconds: 5,
    turnBudgetSeconds: 600,
    retentionWindowSeconds: 0,
    retryPolicy: "never",
  }) as unknown as Config;

/** A seeded PR the unit double never reads beyond its key. */
const barePr = (repo: string, pr: number): SeededPr => ({
  repo,
  pr,
  headSha: "head",
  baseSha: "base",
  headRef: "feature",
  baseRef: "main",
  cloneUrl: "https://forge.example/.git",
  title: "t",
  body: "b",
  isFork: false,
  diff: "diff",
});

/** A unit double: PRs seeded for the list walk, pending states set per test. */
function forgeWithPending(
  prs: Array<{ repo: string; pr: number }> = [{ repo: "acme/widget", pr: 1 }],
): ForgeDouble {
  const seeded: Record<string, SeededPr> = {};
  for (const { repo, pr } of prs) {
    seeded[`${repo}#${pr}`] = barePr(repo, pr);
  }
  return new ForgeDouble({ prs: seeded });
}

/**
 * The audit seed: one old journal record naming a repo, the history the
 * sweeps' walk scope comes from. Its stamp sits two hours back, older
 * than every pending marker the tests make, so the stamp leg never
 * holds a generation on it.
 */
const auditSeed = (repo = "acme/widget", pr = 1): Record<string, unknown> => ({
  ts: iso(NOW - 2 * HOUR),
  type: "review",
  reviewId: `audit-${repo}-${pr}`,
  eventId: `audit-${repo}-${pr}`,
  repo,
  pr,
  requester: "wemmick",
  phases: [],
  inlineComments: 0,
  outcome: "posted",
});

const sweeper = (
  forge: ForgeDouble | (SeededPr extends never ? never : object),
  opts: {
    dir: string;
  },
  fire: (event: ReviewRequestedEvent) => void,
): PendingSweeper =>
  createPendingSweeper({
    config: config(opts.dir),
    forge: forge as Parameters<typeof createPendingSweeper>[0]["forge"],
    fire,
    logger: { info: () => {}, error: (message: string) => void message },
    clock: { now: () => NOW },
  });

const pending = (
  requestRowId: string,
  submittedAt?: string,
): {
  requestedBy: string[];
  requestRowId: string;
  submittedAt?: string;
} => ({
  requestedBy: ["zenigata"],
  requestRowId,
  ...(submittedAt ? { submittedAt } : {}),
});

const fired = (summary: PendingSweepSummary): PendingSweepSummary["rows"] =>
  summary.rows.filter((row) => row.status === "fired");

describe("the pending sweep's pass", () => {
  it("fires what it has never heard a review request for", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    // The audit seed: the journal names the repo, so the walk's scope
    // carries it, and the record's stamp sits older than the marker.
    await appendJournal(journalPath(dir), auditSeed());
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(NOW - HOUR)),
    );
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.rows).toEqual([
      {
        repo: "acme/widget",
        pr: 1,
        requestedBy: ["zenigata"],
        requestRowId: "341",
        submittedAt: iso(NOW - HOUR),
        status: "fired",
      },
    ]);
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
      },
    ]);
  });

  it("blocks a request the journal already heard", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The bot heard this generation: a run settled (posted) after the
    // request's stamp. The sweep answers blocked and fires nothing.
    await appendJournal(journalPath(dir), reviewRecord(iso(markerAt + 60_000)));
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.rows).toEqual([
      {
        repo: "acme/widget",
        pr: 1,
        requestedBy: ["zenigata"],
        requestRowId: "341",
        submittedAt: iso(markerAt),
        status: "blocked",
        detail: "the review run posted",
      },
    ]);
    expect(sent).toEqual([]);
  });

  it("counts a review start as the hearing, and a reply as never one", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 30_000),
      type: "review-start",
      eventId: "evt-2",
      repo: "acme/widget",
      pr: 1,
      commentId: "c-1",
      eventKind: "review_requested",
    });
    // A reply settles after the marker but is a different lane: the
    // hearing reads only review and review-start records.
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 45_000),
      type: "reply",
      replyId: "p-1",
      eventId: "evt-3",
      repo: "acme/widget",
      pr: 1,
      author: "example-user",
      inReplyTo: "r0",
      outcome: "posted",
    });
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.rows[0]?.status).toBe("blocked");
    expect(summary.rows[0]?.detail).toBe("the review run started");
    expect(sent).toEqual([]);
  });

  it("frees the pull request when a newer request arrives", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    // The bot heard the old request (a posted run); the forge now carries
    // a fresh marker younger than that record.
    await appendJournal(journalPath(dir), reviewRecord(iso(NOW - 2 * HOUR)));
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("350", iso(NOW - HOUR)),
    );
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.rows[0]?.status).toBe("fired");
    expect(summary.rows[0]?.requestRowId).toBe("350");
    expect(sent).toHaveLength(1);
  });

  it("keeps a request without a comparable stamp pending, never fired", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    forge.setPendingReviewRequest("acme/widget", 1, pending("341"));
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.rows[0]?.status).toBe("pending");
    expect(summary.rows[0]?.detail).toContain("comparable submission stamp");
    expect(sent).toEqual([]);
  });

  it("caps the pass's fires and leaves the rest pending", async () => {
    const dir = await stateDir();
    const firstRepo = Array.from(
      { length: PENDING_SWEEP_PER_PASS_FIRES - 1 },
      (_v, i) => ({ repo: "acme/widget", pr: i + 1 }),
    );
    const secondRepo = Array.from({ length: 4 }, (_v, i) => ({
      repo: "acme/other",
      pr: 100 + i,
    }));
    const forge = forgeWithPending([...firstRepo, ...secondRepo]);
    for (const { repo, pr } of [...firstRepo, ...secondRepo]) {
      forge.setPendingReviewRequest(
        repo,
        pr,
        pending(`gen-${repo}-${pr}`, iso(NOW - HOUR)),
      );
    }
    // One audit record per repo walks it: the repo scope rides the
    // journal, not a config list. The audited set walks in its sorted
    // order, so the other repo goes first.
    await appendJournal(journalPath(dir), auditSeed("acme/widget", 1));
    await appendJournal(journalPath(dir), auditSeed("acme/other", 100));
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    // The budget is the pass's, not the repo's: the four other-repo
    // fires spend it, the next repo gets the last one, and everything
    // else waits for the next pass. (A per-repo budget would fire eight
    // here.)
    expect(fired(summary)).toHaveLength(PENDING_SWEEP_PER_PASS_FIRES);
    const firedPrs = fired(summary).map((row) => `${row.repo}#${row.pr}`);
    expect(firedPrs).toEqual([
      "acme/other#100",
      "acme/other#101",
      "acme/other#102",
      "acme/other#103",
      "acme/widget#1",
    ]);
    const left = summary.rows.filter((row) => row.status === "pending");
    expect(left.map((row) => row.repo)).toEqual([
      "acme/widget",
      "acme/widget",
      "acme/widget",
    ]);
    expect(left[0]?.detail).toBe("the pass's fire cap");
  });

  it("carries the true remainder across three repos (the 2/1/2 trace)", async () => {
    const dir = await stateDir();
    // The carry trace the round-one review pinned (21923): repo A holds
    // two pending, repo B one, repo C two. Five fires should happen in
    // the walk; the corrupted carry the old math returned — a spend
    // derived from the caller's handover — fired three and stopped C
    // with both of its rows blaming a cap that was never consumed.
    const repos = ["acme/alpha", "acme/beta", "acme/gamma"];
    const layout: Array<{ repo: string; pr: number }> = [
      { repo: "acme/alpha", pr: 1 },
      { repo: "acme/alpha", pr: 2 },
      { repo: "acme/beta", pr: 1 },
      { repo: "acme/gamma", pr: 1 },
      { repo: "acme/gamma", pr: 2 },
    ];
    const forge = forgeWithPending(layout);
    for (const { repo, pr } of layout) {
      forge.setPendingReviewRequest(
        repo,
        pr,
        pending(`gen-${repo}-${pr}`, iso(NOW - HOUR)),
      );
    }
    for (const repo of repos) {
      await appendJournal(journalPath(dir), auditSeed(repo, 1));
    }
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(fired(summary).map((row) => `${row.repo}#${row.pr}`)).toEqual([
      "acme/alpha#1",
      "acme/alpha#2",
      "acme/beta#1",
      "acme/gamma#1",
      "acme/gamma#2",
    ]);
    // The cap never bound this walk, so no row blames it.
    expect(summary.rows.filter((row) => row.status === "pending")).toEqual([]);
    expect(sent).toHaveLength(5);
  });

  it("lifts the stamp leg's block after its pass bound", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // A record that landed after the marker's stamp — as an older
    // generation's late-journaled start would — holds the stamp leg's
    // word for the bound's passes, then the sweep acts.
    await appendJournal(journalPath(dir), reviewRecord(iso(markerAt + 60_000)));
    const sent: ReviewRequestedEvent[] = [];
    const s = sweeper(forge, { dir }, (e) => sent.push(e));
    for (let pass = 1; pass <= STAMP_LEG_BOUND_PASSES; pass += 1) {
      const summary = await s.sweepOnce();
      expect(summary.rows[0]?.status).toBe("blocked");
      expect(summary.rows[0]?.detail).toBe("the review run posted");
    }
    const lifted = await s.sweepOnce();
    expect(lifted.rows[0]?.status).toBe("fired");
    expect(sent).toHaveLength(1);
    // The fire's own acceptance owns the generation from here: the next
    // pass stands down on the identity leg, whichever way the stamps
    // point.
    const after = await s.sweepOnce();
    expect(after.rows[0]?.status).toBe("blocked");
    expect(sent).toHaveLength(1);
  });

  it("names an unreadable read, redacted, instead of guessing the state", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    forge.setPendingReviewRequest("acme/widget", 1, null);
    forge.getReviewRequest = async (_repo: string, pr: number) => {
      if (pr === 1) {
        throw new Error(
          "the reviews page for acme/widget#1 refused after the url read x-access-token:sk-tokensecret@forge.example",
        );
      }
      return null;
    };
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.failures).toBe(1);
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]?.status).toBe("unreadable");
    // The row's detail carries no credentials: the status lane's redaction
    // drops the url's userinfo wholesale and keeps the host (21860).
    expect(summary.rows[0]?.detail).not.toContain("sk-tokensecret");
    expect(summary.rows[0]?.detail).not.toContain("x-access-token");
    expect(summary.rows[0]?.detail).toContain("forge.example");
    expect(sent).toEqual([]);
  });

  it("stands down on identity when the forge's clock leads the bot's", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    // The marker's stamp sits a day ahead of every journal record the bot
    // wrote: the wall-stamp leg can never close the gate under this skew.
    const markerAt = iso(NOW + 24 * HOUR);
    forge.setPendingReviewRequest("acme/widget", 1, pending("341", markerAt));
    // The fire the previous pass left: its review-start record carries the
    // sweep's own event id. The identity leg hears it and stands down.
    await appendJournal(journalPath(dir), {
      ts: iso(NOW - 60_000),
      type: "review-start",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      commentId: "",
      eventKind: "review_requested",
    });
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.rows[0]?.status).toBe("blocked");
    expect(summary.rows[0]?.detail).toBe("the review run started");
    expect(sent).toEqual([]);
  });

  it("rides out a failed walk and reports the repo failure", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    forge.listOpenPullRequests = async () => {
      throw new Error("the forge is unreachable");
    };
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(forge, { dir }, (e) =>
      sent.push(e),
    ).sweepOnce();
    expect(summary.failures).toBe(1);
    expect(summary.rows).toEqual([]);
    expect(summary.repos).toBe(1);
    expect(sent).toEqual([]);
  });

  it("walks nothing when the journal's audit history names no repos", async () => {
    const dir = await stateDir();
    const sent: ReviewRequestedEvent[] = [];
    const s = sweeper(forgeWithPending(), { dir }, (e) => sent.push(e));
    const summary = await s.sweepOnce();
    expect(summary).toEqual({
      syncedAt: iso(NOW),
      repos: 0,
      failures: 0,
      rows: [],
    });
    expect(sent).toEqual([]);
  });

  it("hands the latest pass's answer to the status surface", async () => {
    const dir = await stateDir();
    const forge = forgeWithPending();
    await appendJournal(journalPath(dir), auditSeed());
    const s = sweeper(forge, { dir }, () => {});
    expect(s.lastSummary()).toBeNull();
    await s.sweepOnce();
    expect(s.lastSummary()?.syncedAt).toBe(iso(NOW));
    expect(s.lastSummary()?.repos).toBe(1);
  });

  it("closes its own gate on the hearing the fire journals", async () => {
    const dir = await stateDir();
    const markerAt = NOW - HOUR;
    const forge = forgeWithPending();
    forge.setPendingReviewRequest(
      "acme/widget",
      1,
      pending("341", iso(markerAt)),
    );
    // The audit seed walks the repo, older than the marker, so pass 1's
    // fire is the never-heard fire.
    await appendJournal(journalPath(dir), auditSeed());
    const sent: ReviewRequestedEvent[] = [];
    const s = sweeper(forge, { dir }, (e) => sent.push(e));
    // Pass 1 rides the boot walk (no records): it fires. The pipeline's
    // own fan-out journals the acceptance; a unit test appends the
    // shape the review-start write leaves.
    await s.sweepOnce();
    expect(sent).toHaveLength(1);
    await appendJournal(journalPath(dir), {
      ts: iso(markerAt + 5_000),
      type: "review-start",
      eventId: "sweep-pinned-341",
      repo: "acme/widget",
      pr: 1,
      commentId: "",
      eventKind: "review_requested",
    });
    // Pass 2 rides the journal re-walk: the fire's own start record
    // postdates the marker, so the sweep stands down.
    const second = await s.sweepOnce();
    expect(second.rows[0]?.status).toBe("blocked");
    expect(sent).toHaveLength(1);
  });
});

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
    // second fire.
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

// ---------------------------------------------------------------------------
// The sweep through the real pipeline (the harness)
// ---------------------------------------------------------------------------

const harnesses: Harness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.handle.close()));
});

describe("the pending sweep through the real pipeline", () => {
  it("fires at boot with only human logins granted, runs the review, and stands down on its own hearing", async () => {
    const markerAt = new Date(Date.now() - HOUR).toISOString();
    const h = await startHarness({
      script: [POSTED_REPLY],
      // The deployment grants human requesters only (DV-784's live case):
      // no sweep identity in the list, and the boot fire proceeds anyway —
      // the fire is the bot's own internal actor, and the
      // external-requester gate does not apply to it.
      allowedLogins: "example-user, coworker",
      // The audit seed: the journal names the repo, so the boot pass
      // walks it, with the seed's stamp older than the marker.
      seedJournal: [
        {
          ts: new Date(Date.now() - 2 * HOUR).toISOString(),
          type: "review",
          reviewId: "audit-1",
          eventId: "audit-1",
          repo: REPO,
          pr: 1,
          requester: "example-user",
          phases: [],
          inlineComments: 0,
          outcome: "posted",
        },
      ],
      pendingRequests: [
        {
          repo: REPO,
          pr: 1,
          pending: {
            requestedBy: ["zenigata"],
            requestRowId: "341",
            submittedAt: markerAt,
          },
        },
      ],
    });
    harnesses.push(h);
    void EVENT_TOKEN;

    // The boot pass fired unawaited: the run settles through the review
    // session, the double posts the verdict, and the journal carries the
    // sweep's own identity as the requester.
    const record = await waitFor(async () => {
      const rows = (await h.journal()) as Array<Record<string, unknown>>;
      return rows.find(
        (row) =>
          row.eventId === "sweep-pinned-341" &&
          row.type === "review" &&
          row.outcome !== undefined,
      );
    });
    expect(record?.requester).toBe(SWEEP_REQUESTER_LOGIN);
    expect(record?.outcome).toBe("posted");

    // The sweep's own hearing closes its gate: the double still answers
    // pending (the seeded marker stands), and the pass answers blocked.
    const second = await h.handle.pendingSweep();
    expect(second.rows).toEqual([
      {
        repo: REPO,
        pr: 1,
        requestedBy: ["zenigata"],
        requestRowId: "341",
        submittedAt: markerAt,
        status: "blocked",
        detail: `the review run ${record?.outcome}`,
      },
    ]);

    // The status surface carries the pass's answer.
    const status = await (await fetch(`${intakeUrl(h)}/status`)).json();
    expect(status.pendingReviews?.rows).toEqual(second.rows);
    expect(status.pendingReviews?.syncedAt).toBeTruthy();
  });

  it("refuses an unlisted external requester, even one claiming the sweep's identity", async () => {
    const h = await startHarness({
      script: [POSTED_REPLY],
      // The deployment grants human requesters only; the gate keeps its
      // strict reading for everything that arrives from the forge
      // (DV-620 review thread 21861, DV-784).
      allowedLogins: "example-user, coworker",
    });
    harnesses.push(h);

    // A delivered event names its requester from the forge's review
    // request; an unlisted one is refused and journaled skipped.
    const stranger = makeReviewRequested({
      repo: REPO,
      pr: 1,
      requesterLogin: "stranger",
      eventId: "evt-stranger",
    });
    const strangerResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      stranger,
    );
    expect(strangerResponse.status).toBe(202);
    await h.handle.awaitSettled(stranger.eventId);

    // The internal origin never rides the wire: the intake's schema
    // strips what it does not name, so a delivery claiming the sweep's
    // requester and the internal origin is still an external requester,
    // and the gate refuses it all the same.
    const spoof = {
      ...makeReviewRequested({
        repo: REPO,
        pr: 1,
        requesterLogin: SWEEP_REQUESTER_LOGIN,
        eventId: "evt-spoof",
      }),
      origin: "internal",
    } as unknown as ForgeEvent;
    const spoofResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      spoof,
    );
    expect(spoofResponse.status).toBe(202);
    await h.handle.awaitSettled(spoof.eventId);

    // Both refusals journal their why, settled skipped at the intake
    // stage with no run behind either: the spoof's record carries the
    // requester it claimed, and no review session ever ran.
    const rows = (await h.journal()) as Array<Record<string, unknown>>;
    const refusals = rows.filter(
      (row) =>
        row.type === "review" &&
        (row.eventId === "evt-stranger" || row.eventId === "evt-spoof"),
    );
    expect(refusals).toHaveLength(2);
    for (const refusal of refusals) {
      expect(refusal.outcome).toBe("skipped");
      expect(refusal.phases).toHaveLength(1);
      expect((refusal.phases as Array<Record<string, unknown>>)[0]?.phase).toBe(
        "intake",
      );
    }
    expect(
      refusals.find((row) => row.eventId === "evt-stranger")?.requester,
    ).toBe("stranger");
    expect(refusals.find((row) => row.eventId === "evt-spoof")?.requester).toBe(
      SWEEP_REQUESTER_LOGIN,
    );
    // The acceptance journals an accepted-start line per event before the
    // run's intake stage refuses; no review session ever ran.
    expect(
      rows.filter(
        (row) =>
          row.type === "review-start" &&
          (row.eventId === "evt-stranger" || row.eventId === "evt-spoof"),
      ),
    ).toHaveLength(2);
    expect(h.sessions.prompts).toHaveLength(0);
  });
});
