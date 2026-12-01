/**
 * The head-move notice (DV-371): a failed run's requester learns why
 * nothing posted. After the run's record settles, a bounded read
 * compares the head the run committed to with the PR's current head; a
 * genuinely moved head posts one failure comment carrying both heads
 * and the re-fire sentences (one export shared with the reply texts).
 * The reads and the post are best-effort: each bounds, each logs and
 * moves on, and neither can fail the settle the record already made.
 */

import type { Ctx } from "../ctx.js";
import { REFIRE_SENTENCES } from "../replies.js";
import { withTimeout } from "../with-timeout.js";

/** Bounds so the settle-time reads never hold a review slot open. */
const NOTICE_READ_TIMEOUT_MS = 30_000;

/** What one notice needs from the run: the requester and the two heads. */
export interface HeadMoveRun {
  repo: string;
  pr: number;
  requesterLogin: string;
}

/** The forge and logger legs the notice's helpers share. */
interface NoticeIo {
  forge: Ctx["forge"];
  logger: Ctx["logger"];
}

/** The comment body: who asked, what happened, and the recovery lever. */
export function headMoveNotice(input: {
  requester: string;
  oldHeadSha: string;
  newHeadSha: string;
}): string {
  const heads = `${input.oldHeadSha} → ${input.newHeadSha}`;
  return [
    `@${input.requester} my review run for this pull request posted nothing. The pull request's head changed while the run was in flight: ${heads}.`,
    "",
    "Re-request the review when the branch settles and I will review the current head.",
    "",
    REFIRE_SENTENCES,
  ].join("\n");
}

// The notice's legs. Each bounds its read, and each failure logs and
// returns an absence the deliverer cannot turn into a claim — the run
// stays journal-only, exactly as before the notice existed.

/** The PR's head at settle; undefined names the read's failure. */
async function readCurrentHead(
  io: NoticeIo,
  run: HeadMoveRun,
): Promise<string | undefined> {
  try {
    const fetched = await withTimeout(
      io.forge.getPullRequest(run.repo, run.pr, {
        signal: AbortSignal.timeout(NOTICE_READ_TIMEOUT_MS),
      }),
      NOTICE_READ_TIMEOUT_MS,
    );
    return fetched.headSha;
  } catch (error) {
    io.logger.error(
      `the head-move notice's PR read for ${run.repo}#${run.pr} failed; the run stays journal-only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/**
 * Whether the forge holds the bot's review at the recorded head;
 * undefined names the lookup's failure. This is the gate (review 1032):
 * bookkeeping can settle a run failed after the session's post
 * succeeded, so a "posted nothing" claim needs the absence as evidence.
 */
async function lookupLandedReview(
  io: NoticeIo,
  run: HeadMoveRun,
  recordedHeadSha: string,
): Promise<boolean | undefined> {
  try {
    const found = await withTimeout(
      io.forge.getPostedReview(run.repo, run.pr, recordedHeadSha, {
        signal: AbortSignal.timeout(NOTICE_READ_TIMEOUT_MS),
      }),
      NOTICE_READ_TIMEOUT_MS,
    );
    return found !== null;
  } catch (error) {
    io.logger.error(
      `the head-move notice's landed lookup for ${run.repo}#${run.pr} failed; the run stays journal-only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/** The one post: undelivered now, and still never a settle failure. */
async function postNotice(
  io: NoticeIo,
  run: HeadMoveRun,
  oldHeadSha: string,
  newHeadSha: string,
): Promise<void> {
  try {
    await io.forge.postFailureComment({
      repo: run.repo,
      pr: run.pr,
      body: headMoveNotice({
        requester: run.requesterLogin,
        oldHeadSha,
        newHeadSha,
      }),
    });
    io.logger.info(
      `the head-move notice posted for ${run.repo}#${run.pr}: the review requested on ${oldHeadSha} never landed, and the head is ${newHeadSha}`,
    );
  } catch (error) {
    io.logger.error(
      `posting the head-move notice for ${run.repo}#${run.pr} failed; the run stays journal-only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Deliver the notice when the head genuinely moved and nothing landed.
 * A run that settled before the PR was fetched carries no head to
 * compare, and the caller fires it only for failed runs, so a posted or
 * skipped run reaches nothing here. A failed read or a delivered review
 * at the recorded head skips the claim — the strand stays journal-only.
 */
export async function deliverHeadMoveNotice(
  ctx: Ctx,
  run: HeadMoveRun,
  recordedHeadSha: string,
): Promise<void> {
  const io: NoticeIo = { forge: ctx.forge, logger: ctx.logger };
  const currentHead = await readCurrentHead(io, run);
  if (currentHead === undefined || currentHead === recordedHeadSha) {
    return;
  }
  const landed = await lookupLandedReview(io, run, recordedHeadSha);
  if (landed !== false) {
    // undefined: the lookup failed and no claim carries without the
    // evidence; true: the review was delivered, and a "posted nothing"
    // comment would sit under the review it denies.
    if (landed === true) {
      io.logger.info(
        `skipping the head-move notice for ${run.repo}#${run.pr}: the review is on the forge at the recorded head ${recordedHeadSha}`,
      );
    }
    return;
  }
  await postNotice(io, run, recordedHeadSha, currentHead);
}
