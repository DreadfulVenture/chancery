/**
 * The rearm ledger (DV-703): a failed review run's resume chain. A
 * failed run with attempts left schedules one entry; the moved-head case
 * holds the resume for REARM_HOLD_MS so rapid pushes collapse into one
 * folded resume; a fresh accepted review request cancels the chain and
 * re-arms instantly. At most one chain lives per repo#pr. The chain's
 * budget is MAX_RESUME_ATTEMPTS: after the last attempt settles the run
 * posts the program's error comment, and the ledger holds nothing.
 *
 * The chain survives a restart by riding the journal: a `rearm-scheduled`
 * line adds its entry, a `rearm-cancelled` line drops the chain, and a
 * review record whose eventId equals an entry's resume id closes it (the
 * attempt ran and settled — anything it owed, its own settle tail did).
 * The drain and the dispatch never hold a run or a semaphore slot: the
 * entry parks outside the review limiter until its hold expires, and the
 * resume re-enters the pipeline through `processResume`.
 */

import type { Clock, Logger } from "./ctx.js";
import {
  appendJournal,
  journalPath,
  type JournalLine,
  type RearmCancelledRecord,
  type RearmScheduledRecord,
} from "./journal.js";
import { redactSecrets } from "./redact.js";

/** The budget of automatic resume attempts per failed run (DV-703). */
export const MAX_RESUME_ATTEMPTS = 2;

/** How long a moved-head resume holds before it fires (DV-703's de-bounce). */
export const REARM_HOLD_MS = 10 * 60 * 1000;

/** The drain's cadence: one pass over the live entries this often. */
export const REARM_DRAIN_MS = 30_000;

/** The failure note a scheduled entry and its journal line carry, capped. */
export const FAILURE_NOTE_LIMIT = 2_000;

export interface RearmEntry {
  repo: string;
  pr: number;
  /** The event the failed run ran under; the chain's identity with the PR. */
  originalEventId: string;
  /** The event id the entry's resume will run under, one per attempt. */
  resumeEventId: string;
  /** Which resume attempt this entry schedules, 1-based. */
  attempt: number;
  requester: string;
  /** Epoch ms the resume may fire from; the drain compares the clock on it. */
  holdUntilMs: number;
  /** What went wrong in the failed run, redacted and capped at schedule time. */
  failure: { stage: string; message: string };
  /** The head the failed run ran against; the resume folds in the current one. */
  headSha?: string;
  /** The parked work the resume reuses when it still exists. */
  sessionId?: string;
  worktreeDir?: string;
}

export interface ScheduleInput {
  repo: string;
  pr: number;
  originalEventId: string;
  requester: string;
  /** The attempt this entry schedules; past the budget it refuses and logs. */
  attempt: number;
  failure: { stage: string; message: string };
  /** True when the failed run's head moved and the de-bounce hold applies. */
  headMoved: boolean;
  headSha?: string;
  sessionId?: string;
  worktreeDir?: string;
}

/** The resume dispatch the drain hands due entries to (the pipeline); false defers the entry to the next tick. */
export type RearmDispatch = (entry: RearmEntry) => boolean;

/**
 * A cancelled chain's disposal of its held session: fire-and-forget, as
 * the cancel itself is. The window's condition rides the implementation
 * (a parked session's only pointers are the entry and, at a non-zero
 * window, the failed run's journal ids the sweep retires from — so only
 * window 0 needs the cancel to dispose); the ledger calls it with
 * whatever session id an entry carries.
 */
export type RearmDispose = (sessionId: string) => void;

/** The ledger's bound dependencies: state dir, clock, log, and dispatch. */
export interface LedgerIo {
  stateDir: string;
  clock: Clock;
  logger: Logger;
  dispatch: RearmDispatch;
  /** The held-session disposal a cancel hands its entries' session to. */
  dispose?: RearmDispose;
}

export interface RearmLedger {
  /** Schedule a chain's next resume; the newest entry per repo#pr stands. */
  schedule(input: ScheduleInput): void;
  /**
   * Drop a live entry for the pull request and journal the cancel,
   * fire-and-forget; a silent no-op when none stands.
   */
  cancel(repo: string, pr: number, reason: string): void;
  /** One drain pass: dispatch every entry whose hold expired; drops those. */
  sweepOnce(): number;
  /** Live entries after the boot walk's restore (the drain takes it from here). */
  restore(lines: JournalLine[]): void;
  /** The live entries, for reads (the ledger owns none of their lifecycle). */
  live(): RearmEntry[];
  /**
   * Awaits this ledger's journal writes in flight. The writes are
   * fire-and-forget in production (log-and-move-on), so a reader that
   * must see the file settled awaits this instead of polling the file.
   */
  flush(): Promise<void>;
}

const entryKey = (repo: string, pr: number): string => `${repo}#${pr}`;

const failureNote = (failure: {
  stage: string;
  message: string;
}): {
  stage: string;
  message: string;
} => ({
  stage: failure.stage,
  message: redactSecrets(failure.message).slice(0, FAILURE_NOTE_LIMIT),
});

// The restore's entry field reads: the identity trio and requester with
// the parsed hold, shaped tolerantly over an old or torn row.
const entryShape = (
  probe: Record<string, unknown>,
  holdUntilMs: number,
): Omit<RearmEntry, "failure" | "headSha" | "sessionId" | "worktreeDir"> => ({
  repo: String(probe.repo ?? ""),
  pr: typeof probe.pr === "number" ? probe.pr : Number.NaN,
  originalEventId: String(probe.originalEventId ?? ""),
  resumeEventId: String(probe.resumeEventId ?? ""),
  attempt: typeof probe.attempt === "number" ? probe.attempt : 0,
  requester: String(probe.requester ?? ""),
  holdUntilMs,
});

// The journal's write leg: fire-and-forget, the failure said loud, the
// write promise tracked for the drain that awaits them all. The writes
// serialize on one tail — an append starts only after the previous one
// settled — so the file's row order is the ledger calls' order, and a
// boot's walk replays a schedule before the cancel that names it.
interface JournalWrites {
  enqueue(record: RearmScheduledRecord | RearmCancelledRecord): void;
  drain(): Promise<void>;
}

const createJournalWrites = (io: LedgerIo): JournalWrites => {
  const writes = new Set<Promise<unknown>>();
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue: (record) => {
      const write = tail
        .then(() => appendJournal(journalPath(io.stateDir), record))
        .catch((error) => {
          io.logger.error(
            `appending the rearm ${record.type} record for ${record.repo}#${record.pr} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        })
        .finally(() => {
          writes.delete(write);
        });
      writes.add(write);
      tail = write;
    },
    // The flush drains recursively: each pass snapshots the writes in
    // flight, settles them with allSettled, and re-snapshots, so writes
    // enqueued while the flush runs are awaited by the same flush, and
    // an empty set ends it. There is no rejection path: every enqueued
    // write carries its own catch (a failed append logs and resolves),
    // so the waiter settles — the contract server.ts's journalSettled
    // reads.
    drain: (): Promise<void> => {
      const drainOnce = (): Promise<void> => {
        const inFlight = [...writes];
        if (inFlight.length === 0) {
          return Promise.resolve();
        }
        return Promise.allSettled(inFlight).then(drainOnce);
      };
      return drainOnce();
    },
  };
};

const buildScheduledEntry = (
  input: ScheduleInput,
  nowMs: number,
): RearmEntry => ({
  repo: input.repo,
  pr: input.pr,
  originalEventId: input.originalEventId,
  resumeEventId: `rearm-${input.originalEventId}-${input.attempt}`,
  attempt: input.attempt,
  requester: input.requester,
  holdUntilMs: nowMs + (input.headMoved ? REARM_HOLD_MS : 0),
  failure: failureNote(input.failure),
  ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
  ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
  ...(input.worktreeDir === undefined
    ? {}
    : { worktreeDir: input.worktreeDir }),
});

const buildScheduledRecord = (
  entry: RearmEntry,
  tsMs: number,
): RearmScheduledRecord => ({
  ts: new Date(tsMs).toISOString(),
  type: "rearm-scheduled",
  repo: entry.repo,
  pr: entry.pr,
  originalEventId: entry.originalEventId,
  resumeEventId: entry.resumeEventId,
  attempt: entry.attempt,
  requester: entry.requester,
  holdUntil: new Date(entry.holdUntilMs).toISOString(),
  failure: entry.failure,
  ...(entry.headSha === undefined ? {} : { headSha: entry.headSha }),
  ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
  ...(entry.worktreeDir === undefined
    ? {}
    : { worktreeDir: entry.worktreeDir }),
});

const scheduleEntry = (
  io: LedgerIo,
  live: Map<string, RearmEntry>,
  writes: JournalWrites,
  input: ScheduleInput,
): void => {
  if (input.attempt < 1 || input.attempt > MAX_RESUME_ATTEMPTS) {
    // A refuse is not an error: past the budget the run's error post
    // already answered the requester, and an attempt the span never
    // admits schedules nothing to run.
    io.logger.info(
      `the rearm ledger refused a reschedule for ${input.repo}#${input.pr}: the attempt ${input.attempt} is outside the budget's span 1..${MAX_RESUME_ATTEMPTS}`,
    );
    return;
  }
  const entry = buildScheduledEntry(input, io.clock.now());
  live.set(entryKey(entry.repo, entry.pr), entry);
  writes.enqueue(buildScheduledRecord(entry, io.clock.now()));
  io.logger.info(
    `the rearm ledger scheduled the resume attempt ${entry.attempt} for ${entry.repo}#${entry.pr} (holds until ${new Date(entry.holdUntilMs).toISOString()})`,
  );
};

const cancelEntry = (
  io: LedgerIo,
  live: Map<string, RearmEntry>,
  writes: JournalWrites,
  repo: string,
  pr: number,
  reason: string,
): void => {
  const entry = live.get(entryKey(repo, pr));
  if (entry === undefined) {
    return;
  }
  live.delete(entryKey(repo, pr));
  // The entry was the session's last pointer; where the cancel strands
  // the session (window 0 stores no journal ids for the sweep to retire
  // it from — DV-709), the cancel itself disposes. The io carries the
  // window's condition; a dispose-less io (tests, the ledger without a
  // pipeline) strands nothing it can reach.
  if (entry.sessionId !== undefined) {
    io.dispose?.(entry.sessionId);
  }
  writes.enqueue({
    ts: new Date(io.clock.now()).toISOString(),
    type: "rearm-cancelled",
    repo,
    pr,
    originalEventId: entry.originalEventId,
    resumeEventId: entry.resumeEventId,
    reason,
  });
  io.logger.info(`the rearm chain for ${repo}#${pr} was cancelled: ${reason}`);
};

/**
 * One drain pass: dispatch every entry whose hold expired. The due set
 * snapshots before the dispatch loop walks it: a failing dispatch
 * re-parks its entry, and a Map iteration that met the re-inserted key
 * would dispatch it again this pass — the parked entry re-arms on the
 * NEXT tick, not this one.
 */
const drainEntries = (io: LedgerIo, live: Map<string, RearmEntry>): number => {
  const now = io.clock.now();
  const due: RearmEntry[] = [];
  for (const entry of live.values()) {
    if (entry.holdUntilMs <= now) {
      due.push(entry);
    }
  }
  let dispatched = 0;
  for (const entry of due) {
    live.delete(entryKey(entry.repo, entry.pr));
    try {
      if (!io.dispatch(entry)) {
        // The pipeline deferred the entry (a review in flight, the
        // queue full): it re-arms next tick, never dropped.
        live.set(entryKey(entry.repo, entry.pr), entry);
        io.logger.info(
          `the rearm ledger deferred the resume for ${entry.repo}#${entry.pr}; it re-arms on the next tick`,
        );
        continue;
      }
      dispatched += 1;
    } catch (error) {
      // The dispatch must not lose the chain: park it for the next
      // tick and say so.
      live.set(entryKey(entry.repo, entry.pr), entry);
      io.logger.error(
        `dispatching the rearm entry for ${entry.repo}#${entry.pr} failed; it re-arms on the next tick: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  if (dispatched > 0) {
    io.logger.info(`the rearm ledger dispatched ${dispatched} resume run(s)`);
  }
  return dispatched;
};

const restoreScheduledEntry = (probe: Record<string, unknown>): RearmEntry => {
  const holdUntilMs = Date.parse(String(probe.holdUntil ?? ""));
  const failure = probe.failure as
    | { stage?: unknown; message?: unknown }
    | undefined;
  return {
    ...entryShape(probe, holdUntilMs),
    failure: {
      stage: typeof failure?.stage === "string" ? failure.stage : "",
      message: typeof failure?.message === "string" ? failure.message : "",
    },
    ...(typeof probe.headSha === "string" ? { headSha: probe.headSha } : {}),
    ...(typeof probe.sessionId === "string"
      ? { sessionId: probe.sessionId }
      : {}),
    ...(typeof probe.worktreeDir === "string"
      ? { worktreeDir: probe.worktreeDir }
      : {}),
  };
};

const restoreScheduledLine = (
  io: LedgerIo,
  live: Map<string, RearmEntry>,
  label: string,
  probe: Record<string, unknown>,
  repo: string,
  pr: number,
): void => {
  // A torn holdUntil reads as the restore's refusal: the chain stands
  // aside rather than firing on a guessable clock read.
  const entry = restoreScheduledEntry(probe);
  if (Number.isNaN(entry.holdUntilMs)) {
    io.logger.error(
      `${label}: the scheduled rearm entry for ${repo}#${pr} carries no comparable hold stamp; it stands aside`,
    );
    return;
  }
  // The newest scheduled line for the pull request stands, the way the
  // live ledger's schedule replaces in memory.
  const standing = live.get(entryKey(repo, pr));
  if (standing !== undefined) {
    io.logger.info(
      `${label}: a rearm schedule for ${repo}#${pr} replaces the standing entry at attempt ${standing.attempt}`,
    );
  }
  live.set(entryKey(repo, pr), entry);
};

const restoreCancelledLine = (
  live: Map<string, RearmEntry>,
  probe: Record<string, unknown>,
  repo: string,
  pr: number,
): void => {
  // The cancel names its own resume id, so the walk drops the chain it
  // names whether the file appends landed in call order or not; a later
  // schedule rides on after it.
  const resumeId =
    typeof probe.resumeEventId === "string" ? probe.resumeEventId : "";
  for (const [key, standing] of live) {
    if (
      standing.repo === repo &&
      standing.pr === pr &&
      (resumeId === "" || standing.resumeEventId === resumeId)
    ) {
      live.delete(key);
    }
  }
};

const closeSettledResume = (
  live: Map<string, RearmEntry>,
  probe: Record<string, unknown>,
  repo: string,
  pr: number,
): void => {
  // A settled resume closes the chain: a review record carrying the
  // entry's resume id — posted or failed — proves the attempt ran and
  // settled, its own records the whole trace.
  const standing = live.get(entryKey(repo, pr));
  if (standing !== undefined && standing.resumeEventId === probe.eventId) {
    live.delete(entryKey(repo, pr));
  }
};

const restoreEntries = (
  io: LedgerIo,
  live: Map<string, RearmEntry>,
  lines: JournalLine[],
): void => {
  for (const { label, value } of lines) {
    const probe = value as Record<string, unknown>;
    const repo = typeof probe.repo === "string" ? probe.repo : "";
    const pr = typeof probe.pr === "number" ? probe.pr : Number.NaN;
    if (repo === "" || !Number.isInteger(pr) || pr <= 0) {
      continue;
    }
    if (probe.type === "rearm-scheduled") {
      restoreScheduledLine(io, live, label, probe, repo, pr);
      continue;
    }
    if (probe.type === "rearm-cancelled") {
      restoreCancelledLine(live, probe, repo, pr);
      continue;
    }
    if (probe.type === "review" && typeof probe.eventId === "string") {
      closeSettledResume(live, probe, repo, pr);
    }
  }
};

/** Factory so the bot core consumes only the RearmLedger contract. */
export function createRearmLedger(io: LedgerIo): RearmLedger {
  const live = new Map<string, RearmEntry>();
  // This ledger's journal writes: fire-and-forget, serialized in call
  // order, drained by the flush seam so a reader that must see the file
  // settled never polls it.
  const writes = createJournalWrites(io);
  return {
    schedule: (input) => scheduleEntry(io, live, writes, input),
    cancel: (repo, pr, reason) =>
      cancelEntry(io, live, writes, repo, pr, reason),
    sweepOnce: () => drainEntries(io, live),
    restore: (lines) => restoreEntries(io, live, lines),
    live: () => [...live.values()],
    flush: () => writes.drain(),
  };
}
