// The rearm ledger's unit scenarios (DV-703): scheduling and its hold,
// the drain's due compare, the budget bound, cancel, restore, and the
// journal rows each step leaves.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RESUME_ATTEMPTS,
  REARM_HOLD_MS,
  createRearmLedger,
  type RearmDispatch,
  type RearmEntry,
  type RearmLedger,
  type ScheduleInput,
} from "../src/rearm.js";
import { journalPath, walkJournal } from "../src/journal.js";
import type { Clock, Logger } from "../src/ctx.js";

// The failed-append injection seam (DV-747): the ledger's journal sink
// is the journal module's appendJournal, so the mock swaps that one
// function and the file layer itself stays untouched — a flagged call
// rejects once, and every later call runs the real append.
const appendFailure = vi.hoisted(() => ({ failNext: false }));
vi.mock("../src/journal.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/journal.js")>();
  return {
    ...actual,
    appendJournal: async (...args: Parameters<typeof actual.appendJournal>) => {
      if (appendFailure.failNext) {
        appendFailure.failNext = false;
        throw new Error("the injected append failure");
      }
      return actual.appendJournal(...args);
    },
  };
});

const dirs: string[] = [];
// Ledgers whose journal writes may still be in flight at teardown: the
// afterEach awaits their flush before removing the state dirs, or an
// in-flight append's open('a') recreates the file the rm just unlinked
// and the rmdir dies on ENOTEMPTY.
const flushes: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(flushes.splice(0).map((flush) => flush()));
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "rearm-"));
  dirs.push(dir);
  return dir;
};

const capturingLogger = (): Logger & { lines: string[] } => {
  const lines: string[] = [];
  return {
    lines,
    info: (message) => lines.push(message),
    error: (message) => lines.push(message),
  };
};

interface Rig {
  clock: { now(): number; jump(ms: number): void };
  logger: ReturnType<typeof capturingLogger>;
  stateDir: string;
  ledger: RearmLedger;
  dispatched: RearmEntry[];
}

// A ledger over a mutable clock with a recording dispatch; the dispatch
// can be swapped for a refusing one so a drain dispatch can throw.
const rig = async (
  startMs = 1_700_000_000_000,
  hook?: (dispatched: RearmEntry[]) => RearmDispatch,
  dispose?: (sessionId: string) => void,
): Promise<Rig> => {
  const stateDir = await tempDir();
  const logger = capturingLogger();
  const clock = {
    ms: startMs,
    now() {
      return clock.ms;
    },
    jump(ms: number) {
      clock.ms += ms;
    },
  };
  const dispatched: RearmEntry[] = [];
  const dispatch: RearmDispatch =
    hook === undefined
      ? (entry) => {
          dispatched.push(entry);
          return true;
        }
      : hook(dispatched);
  const ledger = createRearmLedger({
    stateDir,
    clock: clock as Clock,
    logger,
    dispatch,
    ...(dispose === undefined ? {} : { dispose }),
  });
  flushes.push(() => ledger.flush());
  return { clock, logger, stateDir, ledger, dispatched };
};

const scheduleInput = (overrides?: Partial<ScheduleInput>): ScheduleInput => ({
  repo: "acme/widget",
  pr: 1,
  originalEventId: "evt-1",
  requester: "example-user",
  attempt: MAX_RESUME_ATTEMPTS,
  failure: { stage: "bookkeeping", message: "the run broke" },
  headMoved: false,
  sessionId: "ses-parked-1",
  worktreeDir: "/state/worktrees/widget-1",
  ...overrides,
});

const journalTypes = async (stateDir: string): Promise<string[]> =>
  (await walkJournal(journalPath(stateDir))).flatMap((line) => {
    const probe = line.value as { type?: unknown };
    return typeof probe.type === "string" ? [probe.type] : [];
  });

describe("rearm ledger", () => {
  it("schedules and journals an immediate resume for an unmoved head", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput());

    const entry = r.ledger.live();
    expect(entry).toHaveLength(1);
    expect(entry[0]).toMatchObject({
      repo: "acme/widget",
      pr: 1,
      originalEventId: "evt-1",
      resumeEventId: `rearm-evt-1-${MAX_RESUME_ATTEMPTS}`,
      attempt: MAX_RESUME_ATTEMPTS,
      sessionId: "ses-parked-1",
      worktreeDir: "/state/worktrees/widget-1",
    });
    // The unmoved-head resume fires at once: the hold stands at now.
    expect(entry[0]?.holdUntilMs).toBe(r.clock.now());
    await r.ledger.flush();
    expect(await journalTypes(r.stateDir)).toEqual(["rearm-scheduled"]);
  });

  it("holds a moved-head resume for the de-bounce window", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput({ headMoved: true }));

    const entry = r.ledger.live();
    expect(entry[0]?.holdUntilMs).toBe(r.clock.now() + REARM_HOLD_MS);
    expect(entry[0]?.failure).toEqual({
      stage: "bookkeeping",
      message: "the run broke",
    });
  });

  it("refuses attempts past the budget and schedules nothing", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput({ attempt: 0 }));
    r.ledger.schedule(scheduleInput({ attempt: MAX_RESUME_ATTEMPTS + 1 }));

    expect(r.ledger.live()).toHaveLength(0);
    expect(await journalTypes(r.stateDir)).toEqual([]);
    // The refusal says the span for both legs — a malformed attempt is
    // a caller bug, not a spent budget, and the log never names one for
    // the other (DV-709).
    const span = r.logger.lines.filter((line) =>
      line.includes("is outside the budget's span"),
    );
    expect(span).toHaveLength(2);
    expect(span[0]).toContain("attempt 0");
    expect(span[1]).toContain(`attempt ${MAX_RESUME_ATTEMPTS + 1}`);
    expect(span[0]).not.toContain("budget (0 left) is spent");
  });

  it("cancels with the entry's disposal when a dispose hook stands", async () => {
    const disposed: string[] = [];
    const r = await rig(1_700_000_000_000, undefined, (sessionId) => {
      disposed.push(sessionId);
    });
    r.ledger.schedule(scheduleInput()); // carries ses-parked-1
    r.ledger.cancel(
      "acme/widget",
      1,
      "a fresh review request replaced the chain",
    );
    // The entry was the session's last pointer; the cancel disposes it
    // where the cancel strands it (window 0's leaked session, DV-709).
    expect(disposed).toEqual(["ses-parked-1"]);
    // A cancel with nothing standing disposes nothing further.
    r.ledger.cancel("acme/widget", 1, "nothing stood");
    expect(disposed).toEqual(["ses-parked-1"]);
  });

  it("cancels an entry without a session without calling the dispose hook", async () => {
    const disposed: string[] = [];
    const r = await rig(1_700_000_000_000, undefined, (sessionId) => {
      disposed.push(sessionId);
    });
    r.ledger.schedule(scheduleInput({ sessionId: undefined }));
    r.ledger.cancel("acme/widget", 1, "replaced");
    expect(r.ledger.live()).toHaveLength(0);
    expect(disposed).toEqual([]);
  });

  it("replaces the entry when the same PR schedules again", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput({ originalEventId: "evt-1", attempt: 1 }));
    r.ledger.schedule(scheduleInput({ originalEventId: "evt-2", attempt: 2 }));

    // One chain per repo#pr: the newest entry stands, whatever rode before.
    expect(r.ledger.live()).toHaveLength(1);
    expect(r.ledger.live()[0]).toMatchObject({
      originalEventId: "evt-2",
      resumeEventId: "rearm-evt-2-2",
    });
  });

  it("dispatches only at the hold's expiry and drops the entry", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput({ headMoved: true }));

    // Before the hold expires the drain dispatches nothing.
    r.clock.jump(REARM_HOLD_MS - 1_000);
    expect(r.ledger.sweepOnce()).toBe(0);
    expect(r.dispatched).toHaveLength(0);
    expect(r.ledger.live()).toHaveLength(1);

    r.clock.jump(1_000);
    expect(r.ledger.sweepOnce()).toBe(1);
    expect(r.dispatched).toHaveLength(1);
    expect(r.dispatched[0]).toMatchObject({
      resumeEventId: `rearm-evt-1-${MAX_RESUME_ATTEMPTS}`,
    });
    // The dispatch drops the entry; the resume run's own records carry on.
    expect(r.ledger.live()).toHaveLength(0);
  });

  it("parks an entry back for the next tick when the dispatch throws", async () => {
    const r = await rig(1_700_000_000_000, (dispatched) => (entry) => {
      dispatched.push(entry);
      throw new Error("the pipeline is not ready");
    });
    r.ledger.schedule(scheduleInput());

    expect(r.ledger.sweepOnce()).toBe(0);
    expect(r.dispatched).toHaveLength(1);
    // The chain stands: the next tick dispatches again.
    expect(r.ledger.live()).toHaveLength(1);
    expect(
      r.logger.lines.some((line) => line.includes("re-arms on the next tick")),
    ).toBe(true);
  });

  it("defers an entry when the dispatch declines it", async () => {
    const r = await rig(1_700_000_000_000, (dispatched) => {
      let decline = true;
      return (entry) => {
        if (decline) {
          decline = false;
          return false;
        }
        dispatched.push(entry);
        return true;
      };
    });
    r.ledger.schedule(scheduleInput());

    // A review in flight or a full queue answers false; the entry
    // stands and re-arms, never dropped.
    expect(r.ledger.sweepOnce()).toBe(0);
    expect(r.dispatched).toHaveLength(0);
    expect(r.ledger.live()).toHaveLength(1);
    expect(
      r.logger.lines.some((line) => line.includes("deferred the resume")),
    ).toBe(true);

    // The declined entry runs on the next tick.
    expect(r.ledger.sweepOnce()).toBe(1);
    expect(r.dispatched).toHaveLength(1);
    expect(r.ledger.live()).toHaveLength(0);
  });

  it("cancels the chain and journals the cancel", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput());
    r.ledger.cancel("acme/widget", 1, "a fresh review request replaced it");

    expect(r.ledger.live()).toHaveLength(0);
    // The schedule's and the cancel's appends serialize in call order,
    // so the file's row order is a fact, not a race with wall time —
    // the walk replays the schedule before the cancel that names it.
    await r.ledger.flush();
    await r.ledger.flush();
    expect(await journalTypes(r.stateDir)).toEqual([
      "rearm-scheduled",
      "rearm-cancelled",
    ]);

    // A cancel with nothing standing writes no row.
    r.ledger.cancel("acme/widget", 1, "nothing stood");
    await r.ledger.flush();
    expect(await journalTypes(r.stateDir)).toEqual([
      "rearm-scheduled",
      "rearm-cancelled",
    ]);
  });

  it("restores the live chains from the walk", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput()); // unmoved: holds until now
    r.ledger.schedule(
      scheduleInput({
        pr: 2,
        originalEventId: "evt-2",
        attempt: 2,
        headMoved: true,
      }),
    ); // moved: holds until now + the de-bounce window    // The ledger's journal writes are fire-and-forget; the flush lands
    // both lines on disk before the walk restores against them.
    await r.ledger.flush();

    // A fresh ledger over the same walked state: the entries come back
    // with their holds, and the drain dispatches the due one while the
    // held one stands.
    const lines = await walkJournal(journalPath(r.stateDir));
    const rearm = createRearmLedger({
      stateDir: r.stateDir,
      clock: { now: () => r.clock.now() + REARM_HOLD_MS - 1_000 },
      logger: capturingLogger(),
      dispatch: (entry) => {
        r.dispatched.push(entry);
        return true;
      },
    });
    rearm.restore(lines);
    expect(
      rearm
        .live()
        .map((entry) => entry.pr)
        .sort(),
    ).toEqual([1, 2]);

    expect(rearm.sweepOnce()).toBe(1);
    expect(r.dispatched[0]?.pr).toBe(1);
    expect(rearm.live()).toHaveLength(1);
    expect(rearm.live()[0]?.pr).toBe(2);
  });

  it("closes a chain whose resume already settled at boot", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput({ attempt: 1, originalEventId: "evt-1" }));
    // The schedule's line lands before the closing append: the walk
    // replays the order the flushes pin.
    await r.ledger.flush();
    // The resume run's own review record lands after the schedule line,
    // carrying the resume id as its eventId; a boot over the walked file
    // closes the chain on it — the attempt ran and settled, and its own
    // settle tail did whatever the outcome owed.
    const { appendJournal } = await import("../src/journal.js");
    await appendJournal(journalPath(r.stateDir), {
      ts: new Date(r.clock.now()).toISOString(),
      type: "review",
      reviewId: "rev-1",
      repo: "acme/widget",
      pr: 1,
      eventId: "rearm-evt-1-1",
      requester: "example-user",
      phases: [],
      inlineComments: 0,
      outcome: "failed",
    });
    // The closing record was appended awaited; the flush is a belt.
    await r.ledger.flush();
    const lines = await walkJournal(journalPath(r.stateDir));
    const rearm = createRearmLedger({
      stateDir: r.stateDir,
      clock: { now: () => r.clock.now() },
      logger: capturingLogger(),
      dispatch: () => {},
    });
    rearm.restore(lines);
    // The walk sees the schedule line but the review record closes it:
    // one live entry turns into zero, and the restore stands empty.
    expect(rearm.live()).toHaveLength(0);
  });

  it("drops a restored chain at the cancel's streaming position", async () => {
    const r = await rig();
    r.ledger.schedule(scheduleInput());
    await r.ledger.flush();
    r.ledger.cancel("acme/widget", 1, "a fresh review request replaced it");
    await r.ledger.flush();
    // A later chain for the same PR rides on after the cancel.
    r.ledger.schedule(scheduleInput({ originalEventId: "evt-2", attempt: 1 }));
    await r.ledger.flush();

    const lines = await walkJournal(journalPath(r.stateDir));
    const rearm = createRearmLedger({
      stateDir: r.stateDir,
      clock: { now: () => r.clock.now() },
      logger: capturingLogger(),
      dispatch: () => {},
    });
    rearm.restore(lines);
    // The journal's order is pinned: [scheduled, cancelled, scheduled].
    // The cancel names its own resume id, so only the chain it named
    // falls; the later schedule for the same PR stands.
    expect(await journalTypes(r.stateDir)).toEqual([
      "rearm-scheduled",
      "rearm-cancelled",
      "rearm-scheduled",
    ]);
    expect(rearm.live()).toHaveLength(1);
    expect(rearm.live()[0]).toMatchObject({ originalEventId: "evt-2" });
  });

  it("skips a scheduled line with no comparable hold stamp", async () => {
    // A torn holdUntil reads as the restore's refusal; the chain stands
    // aside rather than firing with a guessable clock read.
    const r = await rig();
    const lines = await walkJournal(journalPath(r.stateDir));
    const rearm = createRearmLedger({
      stateDir: r.stateDir,
      clock: { now: () => r.clock.now() },
      logger: r.logger,
      dispatch: () => {},
    });
    rearm.restore([
      ...lines,
      {
        line: lines.length + 1,
        label: `journal line ${lines.length + 1}`,
        value: {
          type: "rearm-scheduled",
          repo: "acme/widget",
          pr: 9,
          originalEventId: "evt-9",
          resumeEventId: "rearm-evt-9-1",
          attempt: 1,
          requester: "example-user",
          holdUntil: "not-a-timestamp",
          failure: { stage: "bookkeeping", message: "the run broke" },
        },
      },
    ]);
    expect(rearm.live()).toHaveLength(0);
    expect(
      r.logger.lines.some((line) =>
        line.includes("carries no comparable hold stamp"),
      ),
    ).toBe(true);
  });

  it("isolates a failed append: the row skips, the failure logs loud, the ledger keeps working", async () => {
    const r = await rig();
    appendFailure.failNext = true;
    r.ledger.schedule(scheduleInput());

    // The append's rejection logs loud and the flush still settles: the
    // write promise carries its own catch, so there is no rejection path.
    await r.ledger.flush();
    expect(
      r.logger.lines.some((line) =>
        line.includes(
          "appending the rearm rearm-scheduled record for acme/widget#1 failed: the injected append failure",
        ),
      ),
    ).toBe(true);
    // The failed row skipped: the journal file holds nothing for it.
    expect(await journalTypes(r.stateDir)).toEqual([]);

    // The ledger keeps working: the next append lands and walks back as
    // the only row the failed one never poisoned.
    r.ledger.schedule(
      scheduleInput({ pr: 2, originalEventId: "evt-2", attempt: 1 }),
    );
    await r.ledger.flush();
    expect(await journalTypes(r.stateDir)).toEqual(["rearm-scheduled"]);
    const lines = await walkJournal(journalPath(r.stateDir));
    expect(lines[0]?.value).toMatchObject({
      repo: "acme/widget",
      pr: 2,
      originalEventId: "evt-2",
    });
  });
});
