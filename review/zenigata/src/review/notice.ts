/**
 * The failure notice (DV-371, reworked by DV-703): the PROGRAM's own
 * post. After a failed run's resume budget is spent, one comment
 * carries what the error was. The reads and the post are best-effort:
 * each bounds, each logs and moves on, and none can fail the settle the
 * record already made.
 */

import type { Ctx } from "../ctx.js";
import { MAX_RESUME_ATTEMPTS, FAILURE_NOTE_LIMIT } from "../rearm.js";
import { REFIRE_SENTENCES } from "../replies.js";
import { redactSecrets } from "../redact.js";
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

/**
 * The comment body: who asked, what failed, and the recovery lever. The
 * program's posts carry no verdict — this composer answers a failed
 * chain, and nothing it says can be REQUEST_CHANGES or APPROVED.
 */
export function failureNotice(input: {
  requester: string;
  failure: { stage: string; message: string };
  moved?: { oldHeadSha: string; newHeadSha: string };
}): string {
  const lines = [
    `@${input.requester} my review run for this pull request did not complete. The run spent its ${MAX_RESUME_ATTEMPTS} automatic resume attempts and the failure stands in ${input.failure.stage}: ${input.failure.message}`,
  ];
  if (input.moved !== undefined) {
    lines.push(
      "",
      `The pull request's head also moved while the chain ran: ${input.moved.oldHeadSha} → ${input.moved.newHeadSha}.`,
    );
  }
  lines.push(
    "",
    "Re-request the review when the branch settles and I will review the current head.",
    "",
    REFIRE_SENTENCES,
  );
  return lines.join("\n");
}

/**
 * The program's error post (DV-703): after the resume attempts are
 * spent, the chain posts one failure comment carrying what the error
 * was. Best-effort delivery — a failed post logs, and the run stays
 * journal-only, exactly as before. Answers whether the comment posted:
 * the chain's pending-request clear pairs with the posted comment, so
 * this answer is the clear's gate.
 */
export async function postReviewFailureNotice(
  ctx: Ctx,
  run: HeadMoveRun,
  failure: { stage: string; message: string },
  moved?: { oldHeadSha: string; newHeadSha: string },
): Promise<boolean> {
  const body = failureNotice({
    requester: run.requesterLogin,
    failure: {
      stage: failure.stage,
      message: redactSecrets(failure.message).slice(0, FAILURE_NOTE_LIMIT),
    },
    moved,
  });
  try {
    await withTimeout(
      ctx.forge.postFailureComment({ repo: run.repo, pr: run.pr, body }),
      NOTICE_READ_TIMEOUT_MS,
    );
    ctx.logger.info(
      `the program posted the failed review chain's error comment for ${run.repo}#${run.pr}`,
    );
    return true;
  } catch (error) {
    ctx.logger.error(
      `posting the failed review chain's error comment for ${run.repo}#${run.pr} failed; the run stays journal-only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

// The head-read leg. The read bounds itself, and a failure logs and
// returns an absence the chain step cannot turn into a claim — the run
// stays journal-only, exactly as before the notice existed.

/** The PR's head now; undefined names the read's failure. */
export async function readCurrentHead(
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
      `the head-read for the rearm chain's ${run.repo}#${run.pr} failed; the run stays journal-only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}
