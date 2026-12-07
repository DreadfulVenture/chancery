/**
 * The failed review run's chain step and the program's error post legs
 * (DV-703). The step is the settle tail's one decision: with resume
 * budget left it schedules the next attempt — held for the de-bounce
 * window when the run's head moved — and with the budget spent the
 * PROGRAM posts one comment carrying what the error was. Neither leg
 * ever fails the settle the run's record already made.
 */

import type { Ctx } from "../ctx.js";
import { FAILURE_NOTE_LIMIT, MAX_RESUME_ATTEMPTS } from "../rearm.js";
import { redactSecrets } from "../redact.js";
import { postReviewFailureNotice, readCurrentHead } from "./notice.js";

/** The dispatch-rejection failure the pipeline's catch feeds the chain step. */
export const dispatchFailureOf = (
  error: unknown,
): {
  stage: string;
  message: string;
} => ({
  stage: "dispatch",
  message: redactSecrets(
    error instanceof Error ? error.message : String(error),
  ).slice(0, FAILURE_NOTE_LIMIT),
});

const readChainHead = async (
  ctx: Ctx,
  event: { repo: string; pr: number; requesterLogin: string },
): Promise<string | undefined> =>
  readCurrentHead(
    { forge: ctx.forge, logger: ctx.logger },
    { repo: event.repo, pr: event.pr, requesterLogin: event.requesterLogin },
  );

const movedHeads = (
  headSha: string | undefined,
  currentHead: string | undefined,
): { oldHeadSha: string; newHeadSha: string } | undefined =>
  headSha !== undefined && currentHead !== undefined && currentHead !== headSha
    ? { oldHeadSha: headSha, newHeadSha: currentHead }
    : undefined;

// The budget is spent: the program — never the agent session — posts
// what the error was. The comment is a failure comment: no verdict,
// never REQUEST_CHANGES or APPROVED, and the program's own posts never
// touch postReview. The pending-request clear pairs with the posted
// comment (DV-703's post-exhaust leg): a failure comment does not
// answer the request on the forge's books, so once the comment is on
// the pull request the chain also clears the pending review request —
// a fresh re-request then generates a new request row the instant
// re-arm accepts. A comment that failed to post clears nothing: the
// request stays pending, the pending sweep stands behind it (one fire
// per request generation — the identity leg stands the generation down
// after), and the row stays visible on the status surface until a
// re-request or a verdict answers it. The leg is awaited by the chain
// step (both pieces bounded at the client's own timeout), so a reader
// of the run's settlement sees the receipts without polling; every
// failure logs and moves on.
const postChainError = async (
  ctx: Ctx,
  event: { repo: string; pr: number; requesterLogin: string },
  failure: { stage: string; message: string },
  headSha: string | undefined,
): Promise<void> => {
  const movedHead = await readChainHead(ctx, event);
  const posted = await postReviewFailureNotice(
    ctx,
    { repo: event.repo, pr: event.pr, requesterLogin: event.requesterLogin },
    failure,
    movedHeads(headSha, movedHead),
  );
  if (posted) {
    try {
      await ctx.forge.clearReviewRequest(event.repo, event.pr);
      ctx.logger.info(
        `the pending review request for ${event.repo}#${event.pr} was cleared with the chain's error comment`,
      );
    } catch (error) {
      ctx.logger.error(
        `clearing the pending review request for ${event.repo}#${event.pr} failed; the pending sweep stays the backstop: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  } else {
    ctx.logger.info(
      `the chain's error comment for ${event.repo}#${event.pr} did not post; the pending review request stays and the pending sweep stands behind it`,
    );
  }
  try {
    ctx.metrics.inc("zenigata_review_error_posts_total", {
      repo: event.repo,
    });
  } catch (error) {
    ctx.logger.error(
      `counting the program's error post failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
};

// The budget stands. A run that recorded a head compares it with the
// current one: a moved head holds the resume for the de-bounce window
// and the resume folds in the diff it finds at fire time; a run with no
// recorded head (it died before the shape read) resumes at once.
const scheduleNextResume = async (
  ctx: Ctx,
  event: { repo: string; pr: number; requesterLogin: string },
  failure: { stage: string; message: string },
  nextAttempt: number,
  originalEventId: string,
  headSha: string | undefined,
  parked: { sessionId?: string; worktreeDir?: string } | undefined,
): Promise<boolean> => {
  const ledger = ctx.rearm;
  if (ledger === undefined) {
    ctx.logger.info(
      `no rearm ledger stands for ${event.repo}#${event.pr}; the failed run stays journal-only`,
    );
    return false;
  }
  const currentHead =
    headSha === undefined ? undefined : await readChainHead(ctx, event);
  ledger.schedule({
    repo: event.repo,
    pr: event.pr,
    originalEventId,
    requester: event.requesterLogin,
    attempt: nextAttempt,
    failure: {
      stage: failure.stage,
      message: redactSecrets(failure.message).slice(0, FAILURE_NOTE_LIMIT),
    },
    headMoved: movedHeads(headSha, currentHead) !== undefined,
    ...(headSha === undefined ? {} : { headSha }),
    ...(parked === undefined ? {} : { ...parked }),
  });
  return true;
};

/**
 * The chain step. Answers true only when a chain entry now holds this
 * run's parked work.
 */
export async function stepReviewFailureChain(
  ctx: Ctx,
  event: { repo: string; pr: number; requesterLogin: string },
  failure: { stage: string; message: string },
  spentAttempts: number,
  originalEventId: string,
  headSha?: string,
  parked?: { sessionId?: string; worktreeDir?: string },
): Promise<boolean> {
  const nextAttempt = spentAttempts + 1;
  if (ctx.rearm === undefined) {
    ctx.logger.info(
      `no rearm ledger stands for ${event.repo}#${event.pr}; the failed run stays journal-only`,
    );
    return false;
  }
  if (nextAttempt > MAX_RESUME_ATTEMPTS) {
    await postChainError(ctx, event, failure, headSha);
    return false;
  }
  return scheduleNextResume(
    ctx,
    event,
    failure,
    nextAttempt,
    originalEventId,
    headSha,
    parked,
  );
}
