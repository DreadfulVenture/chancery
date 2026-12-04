/**
 * The retention sweep (PRJ-382): review and reply work a run left
 * standing — its opencode session and the per-PR review worktree — is
 * retired here once the journal record's finished stamp is older than
 * the retention window. The journal is the source of truth for both the
 * candidates and their age, so pre-restart records are covered for free;
 * scanning the file at each pass, with no index, is the whole mechanism.
 * Every step is bounded by the cleanup timeout shape the run's old
 * finally block used and idempotent — work already gone is a logged
 * no-op — and one step's failure never stops the pass.
 */

import { stat } from "node:fs/promises";
import type { Config } from "./config.js";
import { canonicalCloneDir, removeReviewWorktree } from "./canonical-clone.js";
import type { Clock, Logger } from "./ctx.js";
import type { SessionDriver } from "./contracts/session.js";
import { journalPath, walkJournal, type JournalLine } from "./journal.js";
import { withTimeout } from "./with-timeout.js";

/**
 * Per-step bound, the same shape the settled run's cleanup used: the
 * worktree-removal step abandons at this bound, which is also the
 * dispose step's default, and moves on to the next candidate.
 */
export const SWEEP_STEP_TIMEOUT_MS = 15_000;

/** The sweep timer's cadence: one pass an hour, plus one at boot. */
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface SweepSummary {
  /** Sessions the pass disposed. */
  disposed: number;
  /** Worktree directories the pass removed. */
  removed: number;
  /** Candidates still inside the window. */
  kept: number;
  /** Steps that found the work already gone: the idempotent no-op. */
  noops: number;
  /** Steps that failed past their bound; each carries its log line. */
  failed: number;
}

export interface Sweeper {
  /**
   * One pass over the journal. The boot pass is fed the server's own
   * boot walk (`lines`) so the boot pays for one read; later passes
   * re-scan the file.
   */
  sweepOnce(lines?: JournalLine[]): Promise<SweepSummary>;
}

/**
 * opencode answers `session.remove` for an already-removed session with
 * the protocol's SessionNotFoundError ("Session not found: <id>"); the
 * client may carry it as that message or as the 404 status, per
 * @opencode/protocol. A second pass over a swept record is exactly that
 * case: the logged no-op the sweep's idempotency contract asks for, not
 * a failure. A driver whose error surfaces neither signal (an SDK that
 * drops the body, say) degrades safely into a logged failure — the work
 * is still gone, and the next pass repeats it.
 *
 * The status page's transcript view (PRJ-461's transcript scope) reads
 * through the same driver and classifies its read failures with the
 * same answer: a session the sweep disposed reads as the swept note,
 * not a failure. Exported for that caller.
 */
export const isSessionAlreadyGone = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 404) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /session not found/i.test(message);
};

// One session's disposal, bounded by the dispose timeout: a session the
// forge-side already disposed reads as the logged no-op, and the
// onSessionGone hook fires either way — the composed view can change.
async function disposeExpiredSession(
  deps: {
    sessions: SessionDriver;
    logger: Logger;
    disposeTimeoutMs: number;
    onSessionGone?: (sessionId: string) => void;
  },
  sessionId: string,
  repo: string,
  pr: number,
): Promise<"done" | "noop" | "failed"> {
  const { sessions, logger, onSessionGone } = deps;
  try {
    await withTimeout(sessions.dispose(sessionId), deps.disposeTimeoutMs);
    logger.info(
      `retention sweep: disposed the expired session ${sessionId} (${repo}#${pr})`,
    );
    onSessionGone?.(sessionId);
    return "done";
  } catch (error) {
    if (isSessionAlreadyGone(error)) {
      logger.info(
        `retention sweep: session ${sessionId} (${repo}#${pr}) is already gone; skipping`,
      );
      onSessionGone?.(sessionId);
      return "noop";
    }
    logger.error(
      `retention sweep: disposing the expired session ${sessionId} (${repo}#${pr}) failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return "failed";
  }
}

// One worktree's removal, bounded by the step timeout. An absent
// directory is the logged no-op: a second pass over a swept record finds
// nothing to do. The presence check also keeps the pass's count honest
// (nothing was removed twice).
async function removeExpiredWorktree(
  deps: { config: Config; logger: Logger },
  worktreeDir: string,
  repo: string,
  pr: number,
): Promise<"done" | "noop" | "failed"> {
  const { config, logger } = deps;
  const present = await stat(worktreeDir).then(
    () => true,
    () => false,
  );
  if (!present) {
    logger.info(
      `retention sweep: worktree ${worktreeDir} (${repo}#${pr}) is already gone; skipping`,
    );
    return "noop";
  }
  try {
    await withTimeout(
      removeReviewWorktree({
        worktreesDir: config.worktreesDir,
        worktreeDir,
        canonicalCloneDir: canonicalCloneDir(config.stateDir, repo),
      }),
      SWEEP_STEP_TIMEOUT_MS,
    );
    logger.info(
      `retention sweep: removed the expired review worktree for ${repo}#${pr} (${worktreeDir})`,
    );
    return "done";
  } catch (error) {
    logger.error(
      `retention sweep: removing the expired worktree for ${repo}#${pr} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return "failed";
  }
}

// One journal line's swept-work candidate, read and validated against
// the pass's clock. Undefined: the line carries no retained work (starts,
// refusals, window-0 records, anything written before this retention —
// the projection and the index consume some of those lines and the sweep
// passes all of them untouched), or it fails validation (a settle moment
// that cannot be clocked, a record without its repo#pr), which is said
// on its line and counted failed.

// One candidate's validation: a settle moment that cannot be clocked
// against the window, or a record without the repo#pr the log line and
// the canonical clone need — each refused with its named line rather
// than guessed at.
function validateCandidate(label: string, value: unknown): string | undefined {
  const probe = value as { finishedAt?: unknown; repo?: unknown; pr?: unknown };
  if (
    typeof probe.finishedAt !== "string" ||
    Number.isNaN(Date.parse(probe.finishedAt))
  ) {
    // A record naming work but carrying no comparable settle moment
    // cannot be clocked against the window; say so and leave it
    // standing rather than guessing an age for it.
    return "a retained-work record carries no finished stamp";
  }
  if (typeof probe.repo !== "string" || typeof probe.pr !== "number") {
    // Every record the runs write for retained work names the repo#pr
    // the log line and the canonical clone need; a line without them
    // would be a corrupted record, not a candidate.
    return "a retained-work record carries no repo#pr";
  }
  return undefined;
}

function retainedCandidate(
  label: string,
  value: unknown,
  now: number,
  config: Config,
  summary: SweepSummary,
):
  | {
      sessionId?: string;
      worktreeDir?: string;
      repo: string;
      pr: number;
    }
  | undefined {
  const probe = value as {
    sessionId?: unknown;
    worktreeDir?: unknown;
    finishedAt?: unknown;
    repo?: unknown;
    pr?: unknown;
  };
  const sessionId =
    typeof probe.sessionId === "string" ? probe.sessionId : undefined;
  const worktreeDir =
    typeof probe.worktreeDir === "string" ? probe.worktreeDir : undefined;
  if (sessionId === undefined && worktreeDir === undefined) return undefined;
  const refusal = validateCandidate(label, value);
  if (refusal !== undefined) {
    summary.failed += 1;
    return undefined;
  }
  const finishedAtMs = Date.parse(probe.finishedAt as string);
  if (now - finishedAtMs < config.retentionWindowSeconds * 1000) {
    summary.kept += 1;
    return undefined;
  }
  return {
    sessionId,
    worktreeDir,
    repo: probe.repo as string,
    pr: probe.pr as number,
  };
}

// One candidate's disposal: the expired session first, then the
// expired worktree, each counting into the pass's summary by its own
// outcome. A worktree that failed removal may still stand; the next
// pass retries it.
async function sweepCandidate(
  candidate: {
    sessionId?: string;
    worktreeDir?: string;
    repo: string;
    pr: number;
  },
  deps: {
    config: Config;
    sessions: SessionDriver;
    logger: Logger;
    disposeTimeoutMs: number;
    onSessionGone?: (sessionId: string) => void;
  },
  summary: SweepSummary,
): Promise<void> {
  if (candidate.sessionId !== undefined) {
    const step = await disposeExpiredSession(
      deps,
      candidate.sessionId,
      candidate.repo,
      candidate.pr,
    );
    if (step === "done") summary.disposed += 1;
    else if (step === "noop") summary.noops += 1;
    else summary.failed += 1;
  }
  if (candidate.worktreeDir !== undefined) {
    const step = await removeExpiredWorktree(
      deps,
      candidate.worktreeDir,
      candidate.repo,
      candidate.pr,
    );
    if (step === "done") summary.removed += 1;
    else if (step === "noop") summary.noops += 1;
    else summary.failed += 1;
  }
}

export function createSweeper(deps: {
  config: Config;
  sessions: SessionDriver;
  logger: Logger;
  clock: Clock;
  disposeTimeoutMs?: number;
  /**
   * Called when a pass's session step reports the session gone —
   * disposed here, or found already gone. The status page's transcript
   * cache (server.ts) binds this: the disposal is the one moment the
   * composed view can change, so the entry drops and the next page
   * view re-reads.
   */
  onSessionGone?: (sessionId: string) => void;
}): Sweeper {
  const { config, logger, clock } = deps;
  const disposeTimeoutMs = deps.disposeTimeoutMs ?? SWEEP_STEP_TIMEOUT_MS;
  return {
    async sweepOnce(lines?: JournalLine[]): Promise<SweepSummary> {
      const summary: SweepSummary = {
        disposed: 0,
        removed: 0,
        kept: 0,
        noops: 0,
        failed: 0,
      };
      const walked =
        lines ?? (await walkJournal(journalPath(config.stateDir), logger));
      const now = clock.now();
      const candidateDeps = { ...deps, disposeTimeoutMs };
      for (const { label, value } of walked) {
        const candidate = retainedCandidate(label, value, now, config, summary);
        if (candidate === undefined) continue;
        await sweepCandidate(candidate, candidateDeps, summary);
      }
      return summary;
    },
  };
}
