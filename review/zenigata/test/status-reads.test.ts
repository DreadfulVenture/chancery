// The reads family's scenarios, split from the status suite (PRJ-582).

import {
  FAILED_DRAFT_CAP,
  FAILED_DRAFT_TRUNCATION_MARKER,
  ReviewRecord,
  appendJournal,
  capFailedDraft,
  journalPath,
} from "../src/journal.js";
import { statusDbPath } from "../src/status-db.js";
import {
  PR,
  REPO,
  happyScript,
  intakeUrl,
  postReviewEvent,
} from "./helpers.js";
import { mkdtemp, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  harness,
  capturingLog,
  fetchStatus,
  fetchPage,
  countRows,
  settledRecord,
} from "./status-helpers.js";

describe("status surface reads the projection", () => {
  it("the boot backfill fills the projection once, and the runs table answers from it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    for (let n = 1; n <= 12; n++) {
      await appendJournal(
        journalPath(stateDir),
        settledRecord(n, n % 2 === 0 ? undefined : "APPROVE"),
      );
    }
    const bootLog = capturingLog();
    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
      logger: bootLog.logger,
    });

    // Every seeded record landed in the projection exactly once; the
    // surface's window is the SQL read over it.
    expect(countRows(statusDbPath(stateDir))).toBe(12);
    // The boot log reports rows landed, not lines fed.
    expect(
      bootLog.lines.some((line) =>
        line.includes(
          "the status db was empty; the boot backfill landed 12 rows from the journal",
        ),
      ),
    ).toBe(true);
    const body = await fetchStatus(h);
    expect(body.runs).toHaveLength(10);
    expect(body.runs.map((run) => run.pr)).toEqual([
      12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
    ]);
  });

  it("GET /status reads the projection, never the journal, after boot", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    for (let n = 1; n <= 3; n++) {
      await appendJournal(journalPath(stateDir), settledRecord(n, "APPROVE"));
    }
    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
    });

    // After boot the journal is audit only: removing it cannot change an
    // answer, and the runs a fresh event settles reach /status through
    // the write-through, not through any file walk.
    await unlink(journalPath(stateDir));
    await postReviewEvent(h);

    const body = await fetchStatus(h);
    expect(body.runs).toHaveLength(4);
    expect(body.runs[0]).toMatchObject({
      repo: REPO,
      pr: PR,
      outcome: "posted",
      verdict: null,
    });
    expect(countRows(statusDbPath(stateDir))).toBe(4);
  });
});

describe("the failed report on the page", () => {
  /** One failed terminal record for a pre-seeded journal. */
  const failedDraftsRecord = (
    over: Partial<ReviewRecord> = {},
  ): ReviewRecord => ({
    ts: "2026-11-16T10:00:00.000Z",
    type: "review",
    reviewId: "rev-drafts",
    repo: REPO,
    pr: 7,
    eventId: "evt-drafts",
    commentId: "c-7",
    requester: "example-user",
    phases: [{ phase: "context", durationMs: 40 }],
    inlineComments: 0,
    humanizer: { changed: false },
    outcome: "failed",
    failure: {
      stage: "context",
      message: "context draft failed validation twice",
    },
    ...over,
  });

  it("a seeded failed run carries each draft's stage, attempt, refusal, and reply; a clean run carries none; /status gains nothing", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    await appendJournal(journalPath(stateDir), {
      ts: "2026-11-16T09:55:00.000Z",
      type: "review-start",
      eventId: "evt-drafts",
      repo: REPO,
      pr: 7,
      commentId: "c-7",
      eventKind: "review_requested",
    });
    await appendJournal(
      journalPath(stateDir),
      failedDraftsRecord({
        failedDrafts: [
          {
            stage: "context",
            attempt: 0,
            reply: '{"verdict":',
            parseError: "unexpected token <end> at position 12",
          },
          {
            stage: "humanize",
            attempt: 1,
            reply:
              '<script>alert("draft")</script> https://user:hunter2-draft@forge.invalid/x',
          },
        ],
      }),
    );
    // One clean posted run beside the failed one: its row stays draft-free.
    await appendJournal(journalPath(stateDir), settledRecord(1, "APPROVE"));

    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
    });

    const page = await fetchPage(h);
    // The failure message rides the row; the failed run is the one with
    // drafts (the clean run beside it stays draft-free).
    const failed = page.runs.find((run) => run.failedDrafts !== undefined);
    expect(failed?.failure).toEqual({
      stage: "context",
      message: "context draft failed validation twice",
    });
    // The drafts carry through exactly as journaled: stage, attempt,
    // the parse refusal, and the reply verbatim — model output, carried
    // and stored as-is, never redacted (the raw reply is what the 2am
    // reader came for). Rendering escapes it; the feed does not touch it.
    expect(failed?.failedDrafts).toEqual([
      {
        stage: "context",
        attempt: 0,
        reply: '{"verdict":',
        parseError: "unexpected token <end> at position 12",
        truncated: false,
      },
      {
        stage: "humanize",
        attempt: 1,
        reply:
          '<script>alert("draft")</script> https://user:hunter2-draft@forge.invalid/x',
        truncated: false,
      },
    ]);
    // Exactly the failed run's two drafts; the clean run contributed none.
    expect(page.runs).toHaveLength(2);
    const clean = page.runs.find((run) => run.verdict === "APPROVE");
    expect(clean?.failedDrafts).toBeUndefined();
    // The machine contract stays byte-shape pinned: no drafts on the wire.
    const wire = await (await fetch(`${intakeUrl(h)}/status`)).text();
    expect(wire).not.toContain("failedDrafts");
    expect(wire).not.toContain("draft-reply");
    expect(wire).not.toContain("draft-refusal");
  });

  it("a truncated draft carries the capped text with its marker, and the flag says so", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-status-"));
    await appendJournal(
      journalPath(stateDir),
      failedDraftsRecord({
        failedDrafts: [
          {
            stage: "context",
            attempt: 0,
            reply: capFailedDraft("z".repeat(FAILED_DRAFT_CAP + 10)),
          },
          { stage: "humanize", attempt: 0, reply: '{"verdict":"APPROVE"}' },
        ],
      }),
    );
    const h = await harness({
      script: happyScript(),
      env: { ZENIGATA_STATE_DIR: stateDir },
    });

    const page = await fetchPage(h);
    const drafts = page.runs[0]?.failedDrafts ?? [];
    // The cap and its marker carry through unchanged: the reply's own
    // tail sits against the marker, nothing lost between, and the flag
    // names the cut for the UI to label.
    expect(drafts[0]?.truncated).toBe(true);
    expect(drafts[0]?.reply.endsWith(FAILED_DRAFT_TRUNCATION_MARKER)).toBe(
      true,
    );
    expect(drafts[1]?.truncated).toBe(false);
  });
});
