// The db family's scenarios, split from the status suite (PRJ-582).

import { Logger, consoleLogger } from "../src/ctx.js";
import {
  FAILED_DRAFT_CAP,
  JournalRecord,
  appendJournal,
  capFailedDraft,
  journalPath,
} from "../src/journal.js";
import { StatusDb, statusDbPath } from "../src/status-db.js";
import { REPO } from "./helpers.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  capturingLog,
  countRows,
  unitStart,
  unitTerminal,
  asLines,
  states,
  projectionClock,
} from "./status-helpers.js";

describe("status db projection", () => {
  it("the typed schema the module serves mirrors the table the CREATE statement builds", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });
    try {
      const file = new DatabaseSync(statusDbPath(stateDir));
      try {
        // The column set, in order, with the nullability and the key the
        // drizzle schema expects: name, type, NOT NULL flag, PK flag.
        const columns = file.prepare("PRAGMA table_info(runs)").all() as Array<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }>;
        expect(
          columns.map(({ name, type, notnull, pk }) => ({
            name,
            type,
            notnull,
            pk,
          })),
        ).toEqual([
          { name: "eventId", type: "TEXT", notnull: 0, pk: 1 },
          { name: "repo", type: "TEXT", notnull: 1, pk: 0 },
          { name: "pr", type: "INTEGER", notnull: 1, pk: 0 },
          { name: "commentId", type: "TEXT", notnull: 0, pk: 0 },
          { name: "eventKind", type: "TEXT", notnull: 0, pk: 0 },
          { name: "kind", type: "TEXT", notnull: 1, pk: 0 },
          { name: "state", type: "TEXT", notnull: 1, pk: 0 },
          { name: "verdict", type: "TEXT", notnull: 0, pk: 0 },
          { name: "outcome", type: "TEXT", notnull: 0, pk: 0 },
          { name: "startedAt", type: "TEXT", notnull: 1, pk: 0 },
          { name: "finishedAt", type: "TEXT", notnull: 0, pk: 0 },
          { name: "lastStage", type: "TEXT", notnull: 0, pk: 0 },
          { name: "stages", type: "TEXT", notnull: 0, pk: 0 },
          { name: "failureStage", type: "TEXT", notnull: 0, pk: 0 },
          { name: "failureMessage", type: "TEXT", notnull: 0, pk: 0 },
          { name: "failedDrafts", type: "TEXT", notnull: 0, pk: 0 },
          { name: "sessionId", type: "TEXT", notnull: 0, pk: 0 },
          { name: "updatedAt", type: "TEXT", notnull: 1, pk: 0 },
        ]);
        // The idempotency contract rides on the unique key: the primary
        // key the replay tests exercise exists as a unique index on
        // eventId, and only on eventId.
        const key = file
          .prepare(
            "SELECT name, \"unique\" FROM pragma_index_list('runs') WHERE origin = 'pk'",
          )
          .get() as { name: string; unique: number } | undefined;
        expect(key?.unique).toBe(1);
        const keyColumn = key
          ? (file
              .prepare(`SELECT name FROM pragma_index_info('${key.name}')`)
              .get() as { name: string } | undefined)
          : undefined;
        expect(keyColumn?.name).toBe("eventId");
      } finally {
        file.close();
      }
    } finally {
      db.close();
    }
  });

  it("a runs table from an older build gains its missing drafts column at open and takes a failed record with drafts", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const path = statusDbPath(stateDir);

    // The pre-drafts table, built by hand exactly as the older build's
    // CREATE made it, already holding one settled row.
    const older = new DatabaseSync(path);
    try {
      older.exec(`
        CREATE TABLE runs (
          eventId        TEXT PRIMARY KEY,
          repo           TEXT NOT NULL,
          pr             INTEGER NOT NULL,
          commentId      TEXT,
          eventKind      TEXT,
          kind           TEXT NOT NULL,
          state          TEXT NOT NULL,
          verdict        TEXT,
          outcome        TEXT,
          startedAt      TEXT NOT NULL,
          finishedAt     TEXT,
          lastStage      TEXT,
          stages         TEXT,
          failureStage   TEXT,
          failureMessage TEXT,
          updatedAt      TEXT NOT NULL
        )`);
      older.exec(`
        INSERT INTO runs (eventId, repo, pr, kind, state, startedAt, updatedAt)
        VALUES ('evt-older', '${REPO}', 9, 'review', 'done',
                '2026-11-16T09:00:00.000Z', '2026-11-16T09:00:00.000Z')`);
    } finally {
      older.close();
    }

    const captured = capturingLog();
    const db = new StatusDb({
      path,
      logger: captured.logger,
      clock: projectionClock(),
    });
    try {
      // The open named its migration.
      expect(
        captured.lines.some((line) =>
          line.includes(
            "the status db migrated its runs table: added failedDrafts",
          ),
        ),
      ).toBe(true);

      // The migrated table takes the newer write — no no-such-column.
      db.apply(
        unitTerminal("evt-migrated", "2026-11-16T10:00:00.000Z", {
          outcome: "failed",
          failure: {
            stage: "context",
            message: "context draft failed validation twice",
          },
          failedDrafts: [
            {
              stage: "context",
              attempt: 0,
              reply: '{"verdict":',
              parseError: "unexpected end of JSON",
            },
          ],
        }),
        "the failed review record",
      );
      const pageRows = db.recentRunsWithWallTime();
      const migrated = pageRows.find((row) => row.failedDrafts !== undefined);
      expect(migrated?.failedDrafts).toEqual([
        {
          stage: "context",
          attempt: 0,
          reply: '{"verdict":',
          parseError: "unexpected end of JSON",
          truncated: false,
        },
      ]);

      // The pre-existing row survived the migration untouched.
      expect(states(path).find((row) => row.eventId === "evt-older")).toEqual(
        expect.objectContaining({ state: "done" }),
      );

      // A second open re-checks and adds nothing — the migration is
      // idempotent, and no second migration line appears.
      const reopenLog = capturingLog();
      const reopened = new StatusDb({
        path,
        logger: reopenLog.logger,
        clock: projectionClock(),
      });
      reopened.close();
      expect(
        reopenLog.lines.filter((line) =>
          line.includes("the status db migrated its runs table"),
        ),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("a PRJ-428-era review record whose dropped comments carry no source still projects (PRJ-442)", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });
    try {
      // The record shape PRJ-428 wrote: droppedComments entries without
      // the `source` field PRJ-440 later made required. The projection
      // validates only the fields it consumes, so the row reads and
      // settles instead of being refused.
      const reason = db.apply(
        {
          ts: "2026-11-16T09:00:00.000Z",
          type: "review",
          reviewId: "rev-pre-source",
          repo: REPO,
          pr: 9,
          eventId: "evt-pre-source",
          commentId: "c-9",
          requester: "example-user",
          phases: [{ phase: "intake", durationMs: 3 }],
          inlineComments: 0,
          humanizer: { changed: false },
          outcome: "failed",
          failure: {
            stage: "context",
            message: "context draft failed validation twice",
          },
          droppedComments: [
            {
              path: "notes.md",
              line: 99,
              reason:
                "comment on notes.md line 99 is outside the diff's changed lines",
              body: "Agent-generated:\n\nissue (blocking): this line does not exist in the diff.",
            },
          ],
        },
        "the pre-source record",
      );
      expect(reason).toBeNull();
      expect(
        states(statusDbPath(stateDir)).find(
          (row) => row.eventId === "evt-pre-source",
        ),
      ).toEqual(
        expect.objectContaining({ state: "failed", outcome: "failed" }),
      );
    } finally {
      db.close();
    }
  });

  it("settles one event's start and terminal records into one row, and an exact replay changes nothing", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });
    const startTs = "2026-11-16T09:00:00.000Z";
    db.apply(unitStart("evt-merge", startTs), "the accepted-start record");

    // The opened run is a 'running' row no status read surfaces yet.
    expect(states(statusDbPath(stateDir))).toEqual([
      expect.objectContaining({
        state: "running",
        startedAt: startTs,
        lastStage: "queued",
        finishedAt: null,
      }),
    ]);
    expect(db.recentRuns()).toEqual([]);

    const terminalTs = "2026-11-16T09:05:00.000Z";
    const terminal = unitTerminal("evt-merge", terminalTs, {
      phases: [
        { phase: "intake", durationMs: 3 },
        { phase: "blind", durationMs: 40 },
      ],
    });
    db.apply(terminal, "the review record");
    db.apply(terminal, "the review record");

    expect(countRows(statusDbPath(stateDir))).toBe(1);
    expect(db.recentRuns()).toHaveLength(1);
    expect(db.recentRuns()[0]).toEqual({
      ts: startTs,
      repo: REPO,
      pr: 9,
      outcome: "posted",
      verdict: null,
      phases: [
        { phase: "intake", durationMs: 3 },
        { phase: "blind", durationMs: 40 },
      ],
      failure: undefined,
    });
    db.close();
  });

  it("a replayed or re-accepted start never unsettles a settled row, and a real terminal after it still re-settles", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });

    // The 2am shape: a failed run settled, the event's redelivery was
    // re-accepted under retryPolicy "once", and the fresh start landed
    // before the retry's own terminal ever did. The settled row keeps
    // its outcome, verdict, and finish — the run keeps answering.
    const failedTs = "2026-11-16T10:00:00.000Z";
    db.apply(
      unitTerminal("evt-once-more", failedTs, {
        outcome: "failed",
        failure: { stage: "blind", message: "first run failed" },
      }),
      "the failed review record",
    );
    db.apply(
      unitStart("evt-once-more", "2026-11-16T10:01:00.000Z"),
      "the replayed start record",
    );
    expect(
      states(statusDbPath(stateDir)).find(
        (row) => row.eventId === "evt-once-more",
      ),
    ).toEqual(
      expect.objectContaining({
        state: "failed",
        outcome: "failed",
        verdict: null,
        startedAt: failedTs,
        finishedAt: failedTs,
        failureStage: "blind",
      }),
    );

    // Terminal-after-settled, deliberately: the retry's own terminal
    // re-sets the row it re-ran.
    db.apply(
      unitTerminal("evt-once-more", "2026-11-16T10:05:00.000Z", {
        outcome: "posted",
        verdict: "APPROVE",
      }),
      "the retry's review record",
    );
    expect(
      states(statusDbPath(stateDir)).find(
        (row) => row.eventId === "evt-once-more",
      ),
    ).toEqual(
      expect.objectContaining({
        state: "done",
        outcome: "posted",
        verdict: "APPROVE",
        failureStage: null,
      }),
    );
    db.close();
  });

  it("one bad line rolls the whole backfill back: the projection stays empty and the next walk retries for free", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const captured = capturingLog();
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: captured.logger,
      clock: projectionClock(),
    });

    // A valid start and terminal land before the bad line: without the
    // transaction they would survive a half-filled walk the emptiness
    // gate then refuses to repair.
    const bad = {
      ts: "2026-11-16T09:02:00.000Z",
      type: "review",
      reviewId: "rev-bad",
      repo: REPO,
      pr: "nine",
      outcome: "posted",
    };
    const lines = asLines([
      unitStart("evt-b2", "2026-11-16T09:00:00.000Z"),
      unitTerminal("evt-b2", "2026-11-16T09:01:00.000Z"),
      bad,
      unitTerminal("evt-b3", "2026-11-16T09:03:00.000Z"),
    ]);
    expect(db.backfill(lines)).toBe(0);
    expect(countRows(statusDbPath(stateDir))).toBe(0);
    expect(
      captured.lines.some((line) =>
        line.includes(
          "the status db backfill rolled back every row of its walk (stopped at journal line 3 of 4, reason: review record failed validation at pr",
        ),
      ),
    ).toBe(true);

    // The db is empty again, so the next boot's walk retries — and lands.
    const retry = asLines([
      unitStart("evt-retry", "2026-11-16T09:10:00.000Z"),
      unitTerminal("evt-retry", "2026-11-16T09:11:00.000Z"),
    ]);
    expect(db.backfill(retry)).toBe(1);
    expect(countRows(statusDbPath(stateDir))).toBe(1);
    db.close();
  });

  it("a refused replay's skipped record never demotes a settled row, while a real retry settlement does", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });

    // A posted run, then the same event replayed and refused: the refusal
    // (outcome skipped, stage intake) writes a journal record but must
    // not rewrite the settlement's row.
    db.apply(
      unitTerminal("evt-replay", "2026-11-16T10:00:00.000Z"),
      "the review record",
    );
    db.apply(
      unitTerminal("evt-replay", "2026-11-16T10:01:00.000Z", {
        outcome: "skipped",
        failure: { stage: "intake", message: "refused the redelivery" },
      }),
      "the skipped review record",
    );
    expect(db.recentRuns()[0]).toEqual(
      expect.objectContaining({ outcome: "posted", verdict: null }),
    );

    // A settled row only yields to a real settlement — the retry policy's
    // one re-run of a failed event.
    db.apply(
      unitTerminal("evt-once", "2026-11-16T11:00:00.000Z", {
        outcome: "failed",
        failure: { stage: "blind", message: "first run failed" },
      }),
      "the review record",
    );
    db.apply(
      unitTerminal("evt-once", "2026-11-16T11:02:00.000Z", {
        outcome: "posted",
        verdict: "APPROVE",
      }),
      "the retry's review record",
    );
    const rows = states(statusDbPath(stateDir));
    const retried = rows.find((row) => row.eventId === "evt-once");
    expect(retried).toEqual(
      expect.objectContaining({
        state: "done",
        outcome: "posted",
        verdict: "APPROVE",
        failureStage: null,
      }),
    );
    // And a refused replay of that failed event leaves it settled.
    db.apply(
      unitTerminal("evt-once", "2026-11-16T11:03:00.000Z", {
        outcome: "skipped",
        failure: { stage: "intake", message: "refused again" },
      }),
      "the skipped review record",
    );
    expect(
      states(statusDbPath(stateDir)).find((row) => row.eventId === "evt-once"),
    ).toEqual(expect.objectContaining({ outcome: "posted" }));
    db.close();
  });

  it("the terminal record's retained session id rides the row, and a replayed start never unsets it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });
    db.apply(
      unitStart("evt-ses", "2026-11-16T09:00:00.000Z"),
      "the accepted-start record",
    );
    // The running row never surfaces; only the settled one carries the
    // session id the page reads the transcript through.
    expect(db.recentRunsWithWallTime()).toEqual([]);
    db.apply(
      unitTerminal("evt-ses", "2026-11-16T09:05:00.000Z", {
        outcome: "failed",
        failure: { stage: "blind", message: "boom" },
        sessionId: "ses-reviewer-1",
      }),
      "the failed review record",
    );
    expect(db.recentRunsWithWallTime()[0]?.sessionId).toBe("ses-reviewer-1");
    // A replayed start carries no session of its own and must not
    // unsettle the settled row's id.
    db.apply(
      unitStart("evt-ses", "2026-11-16T09:06:00.000Z"),
      "the replayed start record",
    );
    expect(db.recentRunsWithWallTime()[0]?.sessionId).toBe("ses-reviewer-1");
    db.close();
  });

  it("a run that arrives without a start keys per run, and equal start times order by arrival", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });

    // A record predating identities keys on its own review id: two runs
    // of it stay two rows.
    db.apply(
      unitTerminal("evt-old", "2026-11-16T10:00:00.000Z", {
        eventId: undefined,
      }),
      "the legacy review record",
    );
    expect(states(statusDbPath(stateDir))).toHaveLength(1);

    // Two settled runs sharing a start moment: the later arrival renders
    // first (rowid breaks the tie), never an arbitrary one.
    const sameTs = "2026-11-16T10:01:00.000Z";
    db.apply(
      unitTerminal("evt-tie-a", sameTs, {
        outcome: "posted",
        verdict: "APPROVE",
      }),
      "the first tie record",
    );
    db.apply(
      unitTerminal("evt-tie-b", sameTs, {
        outcome: "failed",
        failure: { stage: "blind", message: "boom" },
      }),
      "the second tie record",
    );
    const window = db.recentRuns();
    // Newest first, ties broken by arrival: the two same-moment records
    // first, the older per-run row behind them.
    expect(window.map((run) => run.outcome)).toEqual([
      "failed",
      "posted",
      "posted",
    ]);
    db.close();
  });

  it("backfill syncs an empty projection from the boot walk exactly once", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const journalRecords: JournalRecord[] = [
      unitStart("evt-b1", "2026-11-16T09:00:00.000Z"),
      unitTerminal("evt-b1", "2026-11-16T09:05:00.000Z"),
    ];
    for (const record of journalRecords) {
      await appendJournal(journalPath(stateDir), record);
    }
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });
    const lines = asLines(journalRecords);

    // The return counts the rows the walk landed, not the lines it was
    // fed: a start and its terminal are one row.
    expect(db.backfill(lines)).toBe(1);
    expect(countRows(statusDbPath(stateDir))).toBe(1);
    // A projection that already holds rows never syncs again: a second
    // boot walk (or a re-walk) applies nothing.
    expect(db.backfill(lines)).toBe(0);
    expect(countRows(statusDbPath(stateDir))).toBe(1);
    db.close();
  });

  it("a failed projection write logs its label and moves on, and never throws", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const captured: string[] = [];
    const logger: Logger = {
      info: () => {},
      error: (message) => captured.push(message),
    };
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger,
      clock: projectionClock(),
    });
    db.close();

    expect(() =>
      db.apply(
        unitTerminal("evt-after-close", "2026-11-16T10:00:00.000Z"),
        "the closed db write",
      ),
    ).not.toThrow();
    expect(
      captured.some((line) =>
        line.includes("skipped: the status db is closed"),
      ),
    ).toBe(true);
    expect(countRows(statusDbPath(stateDir))).toBe(0);
  });

  it("the page's runs read derives each settled run's wall time, and the machine contract's read stays the pinned shape", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });

    // A run the projection saw from its start: five minutes on the wall.
    db.apply(
      unitStart("evt-wall-a", "2026-11-16T09:00:00.000Z"),
      "the accepted-start record",
    );
    db.apply(
      unitTerminal("evt-wall-a", "2026-11-16T09:05:00.000Z"),
      "the review record",
    );
    // A record predating identities: terminal-only, its row's start and
    // finish share the one stamp, and the run's wall is zero.
    db.apply(
      unitTerminal("evt-wall-b", "2026-11-16T10:00:00.000Z"),
      "the legacy review record",
    );

    // The page read, newest first: each row carrying the wall time its
    // own stamps make.
    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows.map((run) => run.wallSeconds)).toEqual([0, 300]);
    expect(pageRows[1]).toEqual({
      ts: "2026-11-16T09:00:00.000Z",
      repo: REPO,
      pr: 9,
      outcome: "posted",
      verdict: null,
      phases: [{ phase: "intake", durationMs: 3 }],
      failure: undefined,
      wallSeconds: 300,
    });

    // The machine contract's read keeps its exact pinned shape — the same
    // rows, no wall time among the columns.
    expect(db.recentRuns()[0]).toEqual({
      ts: "2026-11-16T10:00:00.000Z",
      repo: REPO,
      pr: 9,
      outcome: "posted",
      verdict: null,
      phases: [{ phase: "intake", durationMs: 3 }],
      failure: undefined,
    });
    expect(Object.keys(db.recentRuns()[0] ?? {})).toEqual([
      "ts",
      "repo",
      "pr",
      "outcome",
      "verdict",
      "phases",
      "failure",
    ]);
    db.close();
  });

  it("a settled row whose stamps do not parse as time renders no wall time and names it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const captured = capturingLog();
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: captured.logger,
      clock: projectionClock(),
    });

    // The projection's shapes check that a stamp is a string, not that it
    // parses: a record like this backfills, so the read meets stamps it
    // cannot subtract — named on the log, no wall time rendered, no throw.
    db.apply(unitTerminal("evt-nan", "not-a-timestamp"), "the review record");

    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows).toHaveLength(1);
    expect(pageRows[0]?.wallSeconds).toBeNull();
    expect(
      captured.lines.some((line) =>
        line.includes(
          "the status db read for evt-nan: the run's stamps do not parse as time, rendering no wall time",
        ),
      ),
    ).toBe(true);
    db.close();
  });

  it("a settled row carrying no finish stamp — the state the settlement rules rule out — renders no wall time and names it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const captured = capturingLog();
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: captured.logger,
      clock: projectionClock(),
    });
    db.apply(
      unitStart("evt-unstamped", "2026-11-16T09:00:00.000Z"),
      "the accepted-start record",
    );
    db.apply(
      unitTerminal("evt-unstamped", "2026-11-16T09:05:00.000Z"),
      "the review record",
    );

    // No write path reaches this state; the row is written through raw SQL
    // to pin what the read does should the projection violate its own
    // rules anyway.
    const file = new DatabaseSync(statusDbPath(stateDir));
    try {
      file.exec(
        "UPDATE runs SET finishedAt = NULL WHERE eventId = 'evt-unstamped'",
      );
    } finally {
      file.close();
    }

    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows).toHaveLength(1);
    expect(pageRows[0]?.wallSeconds).toBeNull();
    expect(
      captured.lines.some((line) =>
        line.includes(
          "the status db read for evt-unstamped: the settled row carries no finish stamp, rendering no wall time",
        ),
      ),
    ).toBe(true);
    // The machine contract's read is untouched by the missing stamp.
    expect(db.recentRuns()[0]).toEqual({
      ts: "2026-11-16T09:00:00.000Z",
      repo: REPO,
      pr: 9,
      outcome: "posted",
      verdict: null,
      phases: [{ phase: "intake", durationMs: 3 }],
      failure: undefined,
    });
    db.close();
  });

  it("a settled row whose record carries a real finish stamp renders the real wall its phases make", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });

    // The defect's exact shape: the record's ts is the run's start stamp,
    // its finishedAt the real settle moment, and the phases sum to the
    // same five minutes. Stamping the start over itself (the old path)
    // rendered <1s while the stage column read five minutes.
    db.apply(
      unitStart("evt-real", "2026-11-16T09:00:00.000Z"),
      "the accepted-start record",
    );
    db.apply(
      unitTerminal("evt-real", "2026-11-16T09:00:00.000Z", {
        phases: [
          { phase: "intake", durationMs: 60_000 },
          { phase: "git", durationMs: 240_000 },
        ],
        finishedAt: "2026-11-16T09:05:00.000Z",
      }),
      "the review record",
    );

    const [row] = states(statusDbPath(stateDir));
    expect(row?.startedAt).toBe("2026-11-16T09:00:00.000Z");
    expect(row?.finishedAt).toBe("2026-11-16T09:05:00.000Z");
    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows[0]?.wallSeconds).toBe(300);
    db.close();
  });

  it("a record without a finish stamp takes the ts fallback and renders the wall that fallback makes", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });

    // A pre-retention record carries no finishedAt: the fallback stamps
    // the record's own ts (the run's start stamp) as the finish, so the
    // wall reads the accept-to-start drift and never pretends the
    // retention shape it has no stamp for.
    db.apply(
      unitStart("evt-fallback", "2026-11-16T10:00:00.000Z"),
      "the accepted-start record",
    );
    db.apply(
      unitTerminal("evt-fallback", "2026-11-16T10:04:00.000Z"),
      "the review record",
    );

    const [row] = states(statusDbPath(stateDir));
    expect(row?.finishedAt).toBe("2026-11-16T10:04:00.000Z");
    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows[0]?.wallSeconds).toBe(240);
    db.close();
  });

  it("a start row plus a terminal settles with the accept-time start and the record's finish", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });
    db.apply(
      unitStart("evt-both", "2026-11-16T11:00:00.000Z"),
      "the accepted-start record",
    );
    db.apply(
      unitTerminal("evt-both", "2026-11-16T11:01:00.000Z", {
        finishedAt: "2026-11-16T11:09:00.000Z",
      }),
      "the review record",
    );

    // The upsert's conflict clause never touches startedAt: the row keeps
    // the accept-time start, and the finish stamp comes from the record —
    // the wall is the record's own nine minutes.
    const [row] = states(statusDbPath(stateDir));
    expect(row?.startedAt).toBe("2026-11-16T11:00:00.000Z");
    expect(row?.finishedAt).toBe("2026-11-16T11:09:00.000Z");
    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows[0]?.wallSeconds).toBe(540);
    db.close();
  });

  it("a failed run's drafts land on the row with their truncation flags, a posting run's stay journal-only, and a retry settlement drops them", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: consoleLogger,
      clock: projectionClock(),
    });

    db.apply(
      unitTerminal("evt-drafts", "2026-11-16T10:00:00.000Z", {
        outcome: "failed",
        failure: {
          stage: "context",
          message: "context draft failed validation twice",
        },
        failedDrafts: [
          {
            stage: "context",
            attempt: 0,
            reply: '{"verdict":',
            parseError: "unexpected end of JSON",
          },
          { stage: "context", attempt: 1, reply: '{"verdict":"APPROVE"}' },
          {
            stage: "humanize",
            attempt: 0,
            reply: capFailedDraft("y".repeat(FAILED_DRAFT_CAP + 10)),
          },
        ],
      }),
      "the failed review record",
    );

    // The page read carries the drafts with the truncation flag computed
    // from the marker — only the capped one reads truncated.
    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows[0]?.failedDrafts).toEqual([
      {
        stage: "context",
        attempt: 0,
        reply: '{"verdict":',
        parseError: "unexpected end of JSON",
        truncated: false,
      },
      {
        stage: "context",
        attempt: 1,
        reply: '{"verdict":"APPROVE"}',
        parseError: undefined,
        truncated: false,
      },
      {
        stage: "humanize",
        attempt: 0,
        reply: capFailedDraft("y".repeat(FAILED_DRAFT_CAP + 10)),
        parseError: undefined,
        truncated: true,
      },
    ]);

    // The machine contract's read stays the pinned shape: no drafts there.
    expect(db.recentRuns()[0]).not.toHaveProperty("failedDrafts");

    // The scope: the same failed attempts on a run that posted never
    // enter the row — journal-only.
    db.apply(
      unitTerminal("evt-posted-drafts", "2026-11-16T11:00:00.000Z", {
        failedDrafts: [{ stage: "context", attempt: 0, reply: "refused" }],
      }),
      "the posted review record",
    );
    const postedRow = states(statusDbPath(stateDir)).find(
      (row) => row.eventId === "evt-posted-drafts",
    );
    expect(postedRow?.failedDrafts).toBeNull();

    // A retry that re-settles the failed run posted drops the drafts with
    // its own outcome: the row then speaks for the posted settlement.
    db.apply(
      unitTerminal("evt-drafts", "2026-11-16T10:05:00.000Z", {
        outcome: "posted",
        verdict: "APPROVE",
      }),
      "the retry's review record",
    );
    const retriedRow = states(statusDbPath(stateDir)).find(
      (row) => row.eventId === "evt-drafts",
    );
    expect(retriedRow?.failedDrafts).toBeNull();

    // The render alignment: a failed record whose drafts ride without a
    // failure object stores none — the page's failure cell would never
    // draw them.
    db.apply(
      unitTerminal("evt-failureless", "2026-11-16T12:00:00.000Z", {
        outcome: "failed",
        failedDrafts: [{ stage: "context", attempt: 0, reply: "refused" }],
      }),
      "the failureless failed review record",
    );
    const failurelessRow = states(statusDbPath(stateDir)).find(
      (row) => row.eventId === "evt-failureless",
    );
    expect(failurelessRow?.failedDrafts).toBeNull();
    db.close();
  });

  it("a row whose stored drafts do not parse renders none and names it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "zenigata-projection-"));
    const captured = capturingLog();
    const db = new StatusDb({
      path: statusDbPath(stateDir),
      logger: captured.logger,
      clock: projectionClock(),
    });
    db.apply(
      unitTerminal("evt-bad-drafts", "2026-11-16T09:00:00.000Z", {
        outcome: "failed",
        failure: { stage: "blind", message: "boom" },
      }),
      "the review record",
    );

    // No write path reaches this state; the drafts column is corrupted
    // through raw SQL to pin what the read does should the projection
    // violate its own storage contract anyway.
    const file = new DatabaseSync(statusDbPath(stateDir));
    try {
      file.exec(
        "UPDATE runs SET failedDrafts = '[not json' WHERE eventId = 'evt-bad-drafts'",
      );
    } finally {
      file.close();
    }

    const pageRows = db.recentRunsWithWallTime();
    expect(pageRows[0]?.failedDrafts).toBeUndefined();
    expect(
      captured.lines.some((line) =>
        line.includes(
          "the status db read for evt-bad-drafts: the stored failed drafts did not parse, rendering none",
        ),
      ),
    ).toBe(true);
    db.close();
  });
});
