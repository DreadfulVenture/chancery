/**
 * The resume run's session seat (DV-703), extracted from review.ts (the
 * file grew past the lint cap). The parked session re-prompted with
 * what went wrong when it still answers; a vanished one is replaced by
 * a fresh seat running the full review prompt with the failure note
 * riding it.
 */

import type { Ctx } from "../ctx.js";
import type { RearmEntry } from "../rearm.js";
import type { ReviewRequestedEvent } from "../pipeline.js";
import type { RunState } from "../review.js";
import { reviewPrompt } from "../review.js";

/**
 * The resume re-prompt: the same session learning what went wrong and
 * what the run owes now. When the chain's failed run ran at a different
 * head, the fold framing carries the new head and the diff it sits on;
 * otherwise the run owes the same review at the same head.
 */
function resumePrompt(input: {
  repo: string;
  pr: number;
  headRef: string;
  baseRef: string;
  headSha: string;
  previousHeadSha?: string;
  failure: { stage: string; message: string };
}): string {
  const fold =
    input.previousHeadSha === undefined ||
    input.previousHeadSha === input.headSha
      ? ""
      : `
The pull request's head has moved since your run started:
${input.previousHeadSha} → ${input.headSha} (base ${input.baseRef}).
The worktree you sit in is checked out at the new head. Re-read the
changed files and fold the new diff into your review — judge the pull
request as it stands now.
`;
  return `Your review run for ${input.repo}#${input.pr} did not complete. The run failed in ${input.failure.stage}: ${input.failure.message}
${fold}
Resume the review now and post it on the pull request yourself, with
your forge tools — an earlier landed post, if one exists, is superseded
by your new one. Before you judge, recall at least once with your memory
tools — memory_memory_recall ("review corrections") — and weigh the
stored corrections; a failed or empty recall changes nothing.

End your final reply with exactly one status line and nothing after it —
"review-status: posted" once the review is on the pull request,
"review-status: failed" if it is not.`;
}

/**
 * Whether the driver still holds the session: a transcript read is the
 * probe, and any refusal — the runtime's session-not-found above all —
 * reads as gone. The resume's fresh-seat fallback is safe to run even
 * when the probe failed spuriously, so no retry logic sits on the read.
 */
async function sessionAlive(ctx: Ctx, sessionId: string): Promise<boolean> {
  try {
    await ctx.sessions.transcript(sessionId);
    return true;
  } catch {
    return false;
  }
}

/** The seat's fresh leg: a new session on the full review prompt. */
async function freshSeat(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  entry: RearmEntry,
  shape: {
    headRef: string;
    baseRef: string;
    headSha: string;
    title: string;
    body: string;
  },
  dir: string,
  controller: AbortController,
  state: RunState,
): Promise<string | undefined> {
  if (entry.sessionId !== undefined) {
    ctx.logger.info(
      `the resume run for ${event.repo}#${event.pr} found the parked session gone; a fresh seat takes the failure note instead`,
    );
  }
  state.sessionId = await ctx.sessions.createSession(dir, ctx.config.agent, {
    signal: controller.signal,
  });
  ctx.tracker.markSession(event.eventId, state.sessionId);
  await ctx.sessions.prompt(
    state.sessionId,
    reviewPrompt({
      persona: ctx.persona,
      repo: event.repo,
      pr: event.pr,
      headRef: shape.headRef,
      baseRef: shape.baseRef,
      headSha: shape.headSha,
      title: shape.title,
      body: shape.body,
      resumeNote:
        `A previous attempt at this review failed in ${entry.failure.stage}: ${entry.failure.message}` +
        (entry.headSha === undefined || entry.headSha === shape.headSha
          ? ""
          : ` The pull request's head has since moved to ${shape.headSha}; this run reviews it as it stands now.`),
    }),
    { signal: controller.signal },
  );
  return ctx.sessions.readOutput(state.sessionId, {
    signal: controller.signal,
  });
}

/** The seat's resumed leg: the parked session, re-prompted in place. */
async function resumedSeat(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  entry: RearmEntry,
  shape: {
    headRef: string;
    baseRef: string;
    headSha: string;
  },
  controller: AbortController,
  state: RunState,
  sessionId: string,
): Promise<string | undefined> {
  state.sessionId = sessionId;
  ctx.tracker.markSession(event.eventId, sessionId);
  await ctx.sessions.prompt(
    sessionId,
    resumePrompt({
      repo: event.repo,
      pr: event.pr,
      headRef: shape.headRef,
      baseRef: shape.baseRef,
      headSha: shape.headSha,
      previousHeadSha: entry.headSha,
      failure: entry.failure,
    }),
    { signal: controller.signal },
  );
  return ctx.sessions.readOutput(sessionId, { signal: controller.signal });
}

/**
 * The resume run's review stage: the parked session re-prompted when it
 * still answers, a fresh seat when it does not. Both paths read the
 * output the bookkeeping stage records, and both mark the live row.
 */
export async function resumeSession(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  entry: RearmEntry,
  shape: {
    headRef: string;
    baseRef: string;
    headSha: string;
    title: string;
    body: string;
  },
  dir: string,
  controller: AbortController,
  state: RunState,
): Promise<string | undefined> {
  const alive =
    entry.sessionId !== undefined
      ? await sessionAlive(ctx, entry.sessionId)
      : false;
  if (!alive || entry.sessionId === undefined) {
    return freshSeat(ctx, event, entry, shape, dir, controller, state);
  }
  return resumedSeat(
    ctx,
    event,
    entry,
    shape,
    controller,
    state,
    entry.sessionId,
  );
}
