/**
 * The reply flow: answer a question on the bot's own review or inline
 * comment, optionally store one durable observation through the memory
 * gateway. The verdict and every Conventional Comments label never move
 * under questioning; a fresh review run — which a forge review
 * re-request starts — changes a verdict.
 */

import type { Ctx } from "./ctx.js";
import type { ForgeEvent } from "./contracts/forge.js";
import type { ObservationSource } from "./contracts/memory.js";
import { z } from "zod";
import { TimedOutError } from "./errors.js";
import {
  appendJournal,
  journalPath,
  capFailedDraft,
  type FailedDraft,
  type ReplyRecord,
} from "./journal.js";
import { ensureCanonicalClone } from "./canonical-clone.js";
import {
  extractJsonDetailed,
  outputHead,
  parseRefusalLine,
  parseRefusalMessage,
  type ExtractFailure,
} from "./review/validate.js";
import { withTimeout } from "./with-timeout.js";
import { operatorSpeech } from "./operator-speech.js";

/** Bounds so the deadline races and cleanup never await unbounded work. */
const MEMORY_WRITE_TIMEOUT_MS = 30_000;
const CLEANUP_TIMEOUT_MS = 15_000;

/** The posted answer is capped; a model-side megabyte never lands on the PR. */
const ANSWER_LIMIT = 8000;
const ANSWER_TRUNCATION_MARKER = "[answer truncated]";

function capAnswer(text: string): string {
  if (text.length <= ANSWER_LIMIT) {
    return text;
  }
  return `${text.slice(0, ANSWER_LIMIT)}\n\n${ANSWER_TRUNCATION_MARKER}`;
}

type ReplyEvent = Extract<ForgeEvent, { kind: "reply" }>;

export interface ReplySummary {
  outcome: ReplyRecord["outcome"];
  learning?: ObservationSource;
}

const replyOutputSchema = z.object({
  answer: z.string().min(1),
  learning: z
    .object({
      source: z.enum(["fact", "insight", "decision", "task"]),
      content: z.string().min(1),
    })
    .optional(),
});

/**
 * The re-fire sentences every post path states when it names the trigger
 * surface: exactly the shipped set — a forge review re-request runs the
 * review, PR comments trigger nothing, each forge delivery runs at most
 * once under the current retry policy. The reply texts and the head-move
 * notice import this one wording.
 */
export const REFIRE_SENTENCES =
  "Reviews fire on a forge review re-request. PR comments trigger nothing. Each forge delivery runs at most once.";

/**
 * Posted in the thread when the reply points at a comment the bot has no
 * record of.
 */
const NO_RECORD_REPLY = [
  "I have no record of the comment this reply points at; it may predate my records.",
  "",
  REFIRE_SENTENCES,
].join("\n");

/** Posted in the thread when the answer run itself fails. */
const FAILED_REPLY = [
  "The answer run failed; the question stands.",
  "",
  "Nothing about the review moved. Ask again and I will take another pass.",
].join("\n");

/** The reply text admitted into the prompt is capped; long pastes are cut. */
const REPLY_TEXT_LIMIT = 4000;
const TRUNCATION_MARKER = "[reply truncated]";

function capReplyText(text: string): string {
  if (text.length <= REPLY_TEXT_LIMIT) {
    return text;
  }
  return `${text.slice(0, REPLY_TEXT_LIMIT)}\n\n${TRUNCATION_MARKER}`;
}

function replyPrompt(input: {
  persona: string;
  repo: string;
  originalBody: string;
  authorReply: string;
  /** The forge login of the account whose reply this answers (PRJ-514). */
  author: string;
  /** The deployment's humans list, for the operator-speech rule. */
  humans: string[];
}): string {
  return `${input.persona}${operatorSpeech(input.humans)}

${input.author} replied to your review comment. Answer in thread.

Your original comment:

${input.originalBody}

Their reply:

${input.authorReply}

Write a threaded answer addressed to them. Two things do not move under
questioning: the verdict and every Conventional Comments label. You may
clarify, correct mechanics, concede a factual point, or stand your
ground, but a verdict changes only when a fresh review run works — and a
forge review re-request starts one. Keep the answer under 8000
characters; longer ones are cut with a "[answer truncated]" marker.

Reply with ONLY a JSON object:

{
  "answer": "<the threaded reply to post>",
  "learning": { "source": "fact" | "insight" | "decision" | "task", "content": "<one durable observation worth storing>" }
}

"learning" is optional; include it only when the exchange surfaced
something durable about this repository. State the observation plainly;
repo scoping is carried structurally by the memory write, not by a text
label. No prose before or after the JSON object; a fenced \`\`\`json block
is tolerated, nothing else.`;
}

/**
 * Settle a reply that never ran: journal a `skipped` record and count it.
 * Used for a reply to a repository outside allowedRepos and for a reply
 * that arrived past the reply semaphore's waiter cap.
 */
export async function skipReply(
  ctx: Ctx,
  event: ReplyEvent,
  reason: string,
): Promise<ReplySummary> {
  ctx.logger.info(`skipped reply on ${event.repo}#${event.pr}: ${reason}`);
  const record: ReplyRecord = {
    ts: new Date(ctx.clock.now()).toISOString(),
    type: "reply",
    repo: event.repo,
    pr: event.pr,
    author: event.authorLogin,
    inReplyTo: event.inReplyTo,
    outcome: "skipped",
  };
  try {
    await appendJournal(journalPath(ctx.config.stateDir), record);
  } catch (error) {
    ctx.logger.error(
      `appending the skipped reply record failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  ctx.statusDb.apply(record, "the skipped reply record");
  try {
    ctx.metrics.inc("zenigata_replies_total", { repo: event.repo });
  } catch (error) {
    ctx.logger.error(
      `counting the skipped reply failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return { outcome: "skipped" };
}

// The reply flow's legs: the scoped lookup, the answer run's validation
// loop, the forge posts, the observation write, and the journal legs —
// the shapes the reply flow settles through. runReply (below) composes
// them over one mutable run state.

// The reply's mutable run state.
type ReplyState = {
  sessionId: string | undefined;
  outcome: ReplyRecord["outcome"];
  learning: ObservationSource | undefined;
  postedCommentId: string | undefined;
  postedAnswer: string | undefined;
  // The learning captured from the successful parse; written only after
  // the answer posts.
  pendingLearning: { source: ObservationSource; content: string } | undefined;
  // PRJ-381: the raw outputs of failed validation attempts, journaled
  // with the record for any outcome.
  failedDrafts: FailedDraft[];
};

function replyState(): ReplyState {
  return {
    sessionId: undefined,
    outcome: "failed",
    learning: undefined,
    postedCommentId: undefined,
    postedAnswer: undefined,
    pendingLearning: undefined,
    failedDrafts: [],
  };
}

// The reply's timer: the deadline wiring, the cancelled flag, and the
// controller the session calls ride.
function replyTimer(ctx: Ctx): {
  controller: AbortController;
  timeout: Promise<never>;
  cancel: () => void;
  isCancelled: () => boolean;
} {
  // Same timer + cancelled-flag shape as runReview: the race abandons the
  // answer run at the deadline and the flag gates the post. The deadline
  // also aborts the reply's controller, which cuts the session calls'
  // in-flight fetches the way the review's controller does. The reply
  // shares the review timeout; no separate knob exists for it.
  let cancelled = false;
  const controller = new AbortController();
  const { timeout, cancel } = replyTimeout(ctx, controller, () => {
    cancelled = true;
  });
  return { controller, timeout, cancel, isCancelled: () => cancelled };
}

// The reply's scoped lookup: a comment id only answers for the repo and
// PR it was posted on — anything else takes the no-record path instead of
// quoting a foreign body. The observation gate rides the same read: only
// replies from the allowed logins teach the bot anything.
function replyTarget(
  ctx: Ctx,
  event: ReplyEvent,
): {
  posted: ReturnType<Ctx["index"]["lookup"]>;
  authorAllowed: boolean;
} {
  const { config, index, logger } = ctx;
  const found = index.lookup(event.inReplyTo);
  const posted =
    found !== undefined && found.repo === event.repo && found.pr === event.pr
      ? found
      : undefined;
  if (found !== undefined && posted === undefined) {
    logger.info(
      `reply ${event.inReplyTo} on ${event.repo}#${event.pr} points at a comment from another PR; treating it as unknown`,
    );
  }
  const authorAllowed = config.allowedLogins.some(
    (login) => login.toLowerCase() === event.authorLogin.toLowerCase(),
  );
  return { posted, authorAllowed };
}

// The answer run's deadline (the review timeout — the reply shares it; no
// separate knob exists): the race abandons the answer run and the flag
// gates the post. The deadline also aborts the reply's controller, which
// cuts the session calls' in-flight fetches the way the review's
// controller does.
function replyTimeout(
  ctx: Ctx,
  controller: AbortController,
  onFire: () => void,
): { timeout: Promise<never>; cancel: () => void } {
  const deadline = ctx.clock.now() + ctx.config.reviewTimeoutSeconds * 1000;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        onFire();
        controller.abort();
        reject(new TimedOutError("answer"));
      },
      Math.max(1, deadline - ctx.clock.now()),
    );
  });
  return {
    timeout,
    cancel: () => timer !== undefined && clearTimeout(timer),
  };
}

// The answer run: the session created in the state dir, then the
// validation loop driven with the run's deadline cancellation and the
// learning recorded into the shared state.
async function replyAnswerRun(
  ctx: Ctx,
  event: ReplyEvent,
  posted: NonNullable<ReturnType<Ctx["index"]["lookup"]>>,
  controller: AbortController,
  isCancelled: () => boolean,
  state: ReplyState,
): Promise<string> {
  if (isCancelled()) {
    throw new Error("run cancelled");
  }
  state.sessionId = await ctx.sessions.createSession(
    ctx.config.stateDir,
    ctx.config.agent,
    { signal: controller.signal },
  );
  // The deadline fired while the turn ran: the abandoned body may not
  // overwrite the shared pendingLearning.
  return answerLoop(ctx, event, posted, {
    controller,
    sessionId: state.sessionId,
    cancelled: isCancelled,
    failedDrafts: state.failedDrafts,
    recordLearning: (learning) => {
      state.pendingLearning = learning;
    },
  }).then((result) => result.answer);
}

// The answer run's validation loop (PRJ-381's remediation order, shared
// with the review pipeline's JSON stages): parse in hand, the local
// transposition repair inside extractJsonDetailed, one corrective retry
// with the real parse error; only both attempts failing together fails
// the run. The corrective prompt carries the previous attempt's real
// failure lines and — on the parse-refusal path — the rejected output's
// first bytes as received.
async function answerLoop(
  ctx: Ctx,
  event: ReplyEvent,
  posted: NonNullable<ReturnType<Ctx["index"]["lookup"]>>,
  io: {
    controller: AbortController;
    sessionId: string;
    cancelled: () => boolean;
    failedDrafts: FailedDraft[];
    recordLearning: (learning: {
      source: ObservationSource;
      content: string;
    }) => void;
  },
): Promise<{ answer: string }> {
  const base = replyPrompt({
    persona: ctx.persona,
    repo: event.repo,
    originalBody:
      posted.kind === "inline"
        ? `${posted.body}\n(file: ${posted.path}, line: ${posted.line})`
        : posted.body,
    authorReply: capReplyText(event.text),
    author: event.authorLogin,
    humans: ctx.config.humans,
  });
  let errors: string[] = [];
  let rejectedHead: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const prompt = correctivePrompt(base, attempt, errors, rejectedHead);
    await ctx.sessions.prompt(io.sessionId, prompt, {
      signal: io.controller.signal,
    });
    const output = await ctx.sessions.readOutput(io.sessionId, {
      signal: io.controller.signal,
    });
    if (io.cancelled()) {
      throw new Error("run cancelled");
    }
    const verdict = validateAttempt(io, attempt, output);
    if (verdict.retry) {
      errors = verdict.errors;
      rejectedHead = verdict.rejectedHead;
      continue;
    }
    return { answer: verdict.answer! };
  }
}

// The retry attempt's prompt: the base on attempt 0, else the corrective
// retry carrying the real failure lines and — on the parse-refusal path —
// the rejected output's first bytes as received.
function correctivePrompt(
  base: string,
  attempt: number,
  errors: string[],
  rejectedHead: string | undefined,
): string {
  if (attempt === 0) return base;
  return [
    "Your previous reply failed validation:",
    ...errors.map((e) => `- ${e}`),
    ...(rejectedHead === undefined
      ? []
      : [
          "",
          "The rejected output's first bytes as received:",
          "",
          rejectedHead,
        ]),
    "",
    "Reply again with ONLY the corrected JSON object:",
    `{ "answer": "...", "learning": { "source": "fact" | "insight" | "decision" | "task", "content": "..." } }`,
  ].join("\n");
}

// The parse-refusal verdict: the draft journaled, the retry inputs (or
// the second-attempt failure) built from the real refusal.
function parseRefusalVerdict(
  io: { failedDrafts: FailedDraft[] },
  attempt: number,
  output: string,
  extraction: ExtractFailure,
): { retry: boolean; errors: string[]; rejectedHead?: string } {
  io.failedDrafts.push({
    stage: "answer",
    attempt,
    reply: capFailedDraft(output),
    parseError: parseRefusalMessage(extraction),
  });
  if (attempt >= 1) {
    throw new Error(
      `reply output failed validation twice: ${parseRefusalLine(extraction)}`,
    );
  }
  return {
    retry: true,
    errors: [parseRefusalLine(extraction)],
    rejectedHead: outputHead(output),
  };
}
// One attempt's validation: the JSON extraction, the reply shape, and the
// failedDrafts push per refusal. Returns the retry inputs when the
// attempt can still be corrected, and the answer when it validated.
function validateAttempt(
  io: {
    failedDrafts: FailedDraft[];
    recordLearning: (learning: {
      source: ObservationSource;
      content: string;
    }) => void;
  },
  attempt: number,
  output: string,
): {
  retry: boolean;
  errors: string[];
  rejectedHead?: string;
  answer?: string;
} {
  const extraction = extractJsonDetailed(output);
  if (!extraction.ok)
    return parseRefusalVerdict(io, attempt, output, extraction);
  const parsed = replyOutputSchema.safeParse(extraction.value);
  if (!parsed.success) {
    io.failedDrafts.push({
      stage: "answer",
      attempt,
      reply: capFailedDraft(output),
    });
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "output"}: ${issue.message}`,
    );
    if (attempt >= 1) {
      throw new Error(
        `reply output failed validation twice: ${issues.join("; ")}`,
      );
    }
    return { retry: true, errors: issues };
  }
  // The schema's learning is optional: a reply may carry none.
  if (parsed.data.learning !== undefined)
    io.recordLearning(parsed.data.learning);
  return { retry: false, errors: [], answer: parsed.data.answer };
}

// The answer's forge post: the outcome set from the post's result, and
// the reply index kept current — a second reply in the thread (a reply to
// the bot's answer) resolves instead of taking the no-record path; an
// index failure is settlement bookkeeping that must not fail the reply.
// A failed post falls back to the short failure reply.
async function postAnswerReply(
  ctx: Ctx,
  event: ReplyEvent,
  postedAnswer: string,
  postFailureReply: () => Promise<void>,
): Promise<{ outcome: ReplyRecord["outcome"]; postedCommentId?: string }> {
  const { forge, index, logger } = ctx;
  try {
    const posted = await forge.postReply({
      repo: event.repo,
      pr: event.pr,
      inReplyTo: event.inReplyTo,
      body: postedAnswer,
    });
    try {
      index.addReply({
        repo: event.repo,
        pr: event.pr,
        commentId: posted.commentId,
        body: postedAnswer,
      });
    } catch (indexError) {
      logger.error(
        `indexing the posted reply failed: ${
          indexError instanceof Error ? indexError.message : String(indexError)
        }`,
      );
    }
    return { outcome: "posted", postedCommentId: posted.commentId };
  } catch (error) {
    logger.error(
      `posting the reply to ${event.repo}#${event.pr} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await postFailureReply();
    return { outcome: "failed" };
  }
}

// The short failure reply posted in the thread — but only when the
// lookup found one of our own comments to answer in; before any context
// exists the run logs and journals only.
async function postShortFailureReply(
  ctx: Ctx,
  event: ReplyEvent,
  hasRecord: boolean,
): Promise<void> {
  if (!hasRecord) return;
  try {
    await ctx.forge.postReply({
      repo: event.repo,
      pr: event.pr,
      inReplyTo: event.inReplyTo,
      body: FAILED_REPLY,
    });
  } catch (error) {
    ctx.logger.error(
      `posting the failure reply for ${event.repo}#${event.pr} also failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

// The observation stores only after the answer landed: a failed post
// stores nothing, and only an allowed author teaches the bot. Repo-stamped
// writes need a real cwd the daemon can resolve to this repository's
// project (a persistent per-repo checkout under the bot's state dir,
// lazily cloned from the forge-reported clone URL); never fabricate a
// path or fall back to a text label. The daemon call races a 30s bound: a
// hung write must give up its semaphore slot, and the answer and journal
// are unaffected either way. A memory failure (or a cwd the forge cannot
// resolve) must not fail the reply.
async function storeObservation(
  ctx: Ctx,
  event: ReplyEvent,
  learning: { source: ObservationSource; content: string },
): Promise<ObservationSource | undefined> {
  const { config, forge, memory, logger, metrics } = ctx;
  try {
    const shape = await forge.getPullRequest(event.repo, event.pr);
    const repoCwd = await ensureCanonicalClone({
      stateDir: config.stateDir,
      repo: event.repo,
      cloneUrl: shape.cloneUrl,
    });
    await withTimeout(
      memory.write(learning.source, learning.content, { cwd: repoCwd }),
      MEMORY_WRITE_TIMEOUT_MS,
    );
    metrics.inc("zenigata_memory_observations_total", {
      source: learning.source,
    });
    return learning.source;
  } catch (error) {
    logger.error(
      `memory write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

// The reply session's window-0 teardown: the dispose is bounded — a hung
// one must not wedge the settled-event promise (and with it, future
// duplicate handling) forever.
async function disposeReplySession(
  ctx: Ctx,
  sessionId: string | undefined,
): Promise<void> {
  if (ctx.config.retentionWindowSeconds !== 0 || sessionId === undefined) {
    return;
  }
  try {
    await withTimeout(ctx.sessions.dispose(sessionId), CLEANUP_TIMEOUT_MS);
  } catch (error) {
    ctx.logger.error(
      `disposing the reply session failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

// The reply record's journal + projection + metric legs: the record
// carries the session's retained-work fields only under a retention
// window (a run before the session was created carries neither; JSON
// drops them and the record never becomes a sweep candidate), and the
// raw failing outputs ride the record (PRJ-381). Each write logs and
// moves on when it fails, never throwing.

// The reply's settlement: the window-0 teardown — the dispose is bounded,
// a hung one must not wedge the settled-event promise forever — then the
// journal + projection + metric legs over the run's state.
async function settleReplyRun(
  ctx: Ctx,
  event: ReplyEvent,
  state: ReplyState,
): Promise<void> {
  // PRJ-382: with the retention window on, the reply session survives
  // its answer and the record below hands it to the sweep. At window 0,
  // immediate teardown applies: the dispose is bounded — a hung one
  // must not wedge the settled-event promise forever.
  await disposeReplySession(ctx, state.sessionId);
  await journalReply(ctx, event, state);
}

async function journalReply(
  ctx: Ctx,
  event: ReplyEvent,
  state: ReplyState,
): Promise<void> {
  const record = replyRecord(ctx, event, state);
  try {
    await appendJournal(journalPath(ctx.config.stateDir), record);
  } catch (error) {
    console.error(
      `appending the reply record failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  // The projection row follows the journal line; the write logs and
  // moves on when it fails, never throwing.
  ctx.statusDb.apply(record, "the reply record");
  try {
    ctx.metrics.inc("zenigata_replies_total", { repo: event.repo });
  } catch (error) {
    console.error(
      `counting the reply failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

// The reply's journal record: the run's fields, the session's
// retained-work fields only under a retention window (a run before the
// session was created carries neither; JSON drops them and the record
// never becomes a sweep candidate), and the raw failing outputs ride the
// record (PRJ-381).
function replyRecord(
  ctx: Ctx,
  event: ReplyEvent,
  state: ReplyState,
): ReplyRecord {
  const record: ReplyRecord = {
    ts: new Date(ctx.clock.now()).toISOString(),
    type: "reply",
    repo: event.repo,
    pr: event.pr,
    author: event.authorLogin,
    inReplyTo: event.inReplyTo,
    outcome: state.outcome,
    learning: state.learning,
    postedCommentId: state.postedCommentId,
    body: state.postedAnswer,
  };
  if (ctx.config.retentionWindowSeconds > 0) {
    record.sessionId = state.sessionId;
    record.finishedAt = new Date(ctx.clock.now()).toISOString();
  }
  if (state.failedDrafts.length > 0) {
    record.failedDrafts = state.failedDrafts;
  }
  return record;
}

// The race's post legs: the answer rides the race's winner (a timed-out
// run's late answer refuses to post — the deadline fired the instant the
// answer landed), the forge post indexes the bot's own comment, and the
// observation stores only after the answer landed — a failed post stores
// nothing, and only an allowed author teaches the bot.

// The observation stores only after the answer landed: a failed post
// stores nothing, and only an allowed author teaches the bot.
async function settleReplyObservation(
  ctx: Ctx,
  event: ReplyEvent,
  io: {
    authorAllowed: boolean;
    settleFailed: () => void;
    pendingLearning: () =>
      | {
          source: ObservationSource;
          content: string;
        }
      | undefined;
    settleLearning: (learning: ObservationSource | undefined) => void;
  },
): Promise<void> {
  const learning = io.pendingLearning();
  if (learning === undefined) return;
  if (!io.authorAllowed) {
    ctx.logger.info(
      `dropping the learning from ${event.authorLogin}: not in the allowed logins`,
    );
    return;
  }
  io.settleLearning(await storeObservation(ctx, event, learning));
}

// One race's winner: the answer or the failure the timeout (or the run
// itself) raised. A timed-out run's late answer refuses to post — the
// deadline fired the instant the answer landed.
async function raceAnswer(io: {
  answerPromise: Promise<string>;
  timeout: Promise<never>;
}): Promise<{ answer: string | undefined; failure: unknown }> {
  let answer: string | undefined;
  let failure: unknown;
  try {
    answer = await Promise.race([io.answerPromise, io.timeout]);
  } catch (error) {
    failure = error;
  }
  return { answer, failure };
}

type ReplyIo = {
  answerPromise: Promise<string>;
  timeout: Promise<never>;
  isCancelled: () => boolean;
  authorAllowed: boolean;
  postFailureReply: () => Promise<void>;
  acceptAnswer: (answer: string) => void;
  settlePosted: (
    outcome: ReplyRecord["outcome"],
    postedCommentId?: string,
  ) => void;
  settleFailed: () => void;
  pendingLearning: () =>
    | { source: ObservationSource; content: string }
    | undefined;
  settleLearning: (learning: ObservationSource | undefined) => void;
};

async function replyPostLeg(
  ctx: Ctx,
  event: ReplyEvent,
  io: ReplyIo,
): Promise<void> {
  const raced = await raceAnswer(io);
  let answer = raced.answer;
  if (answer !== undefined && io.isCancelled()) {
    // The deadline fired the instant the answer landed; the post refuses.
    raced.failure = new TimedOutError("answer");
    answer = undefined;
  }

  if (answer !== undefined) {
    io.acceptAnswer(answer);
    const posted = await postAnswerReply(ctx, event, capAnswer(answer), () =>
      io.postFailureReply(),
    );
    io.settlePosted(posted.outcome, posted.postedCommentId);
  } else {
    io.settleFailed();
    ctx.logger.error(
      `reply to ${event.repo}#${event.pr} failed: ${
        raced.failure instanceof Error
          ? raced.failure.message
          : String(raced.failure)
      }`,
    );
    await io.postFailureReply();
  }

  await settleReplyObservation(ctx, event, io);
}

// The repo allowlist guard: a reply for a repository the deployment does
// not serve settles as a skipped record (the why named for the caller).
async function replyRepoRefusal(
  ctx: Ctx,
  event: ReplyEvent,
): Promise<ReplySummary | undefined> {
  if (
    ctx.config.allowedRepos.length > 0 &&
    !ctx.config.allowedRepos.includes(event.repo)
  ) {
    return skipReply(
      ctx,
      event,
      `repository ${event.repo} is not in the allowed repos`,
    );
  }
  return undefined;
}

export async function runReply(
  ctx: Ctx,
  event: ReplyEvent,
): Promise<ReplySummary> {
  const refusal = await replyRepoRefusal(ctx, event);
  if (refusal !== undefined) return refusal;

  const state = replyState();
  const { posted, authorAllowed } = replyTarget(ctx, event);
  const hasRecord = posted !== undefined;
  const { controller, timeout, cancel, isCancelled } = replyTimer(ctx);
  const postFailureReply = () => postShortFailureReply(ctx, event, hasRecord);
  const io = replyIo(ctx, event, state, {
    posted: posted!,
    hasRecord,
    authorAllowed,
    controller,
    isCancelled,
    timeout,
    postFailureReply,
  });
  try {
    // Second handler: if the race abandons the body at the deadline and it
    // rejects later, the rejection must never surface unhandled.
    io.answerPromise.catch(() => {});
    await replyPostLeg(ctx, event, io);
  } finally {
    cancel();
    await settleReplyRun(ctx, event, state);
  }

  return { outcome: state.outcome, learning: state.learning };
}

// The reply's io wiring: the callbacks that move the run's state between
// the legs, over one mutable ReplyState.
function replyIo(
  ctx: Ctx,
  event: ReplyEvent,
  state: ReplyState,
  io: {
    posted: NonNullable<ReturnType<Ctx["index"]["lookup"]>>;
    hasRecord: boolean;
    authorAllowed: boolean;
    controller: AbortController;
    isCancelled: () => boolean;
    timeout: Promise<never>;
    postFailureReply: () => Promise<void>;
  },
): ReplyIo {
  return {
    answerPromise: replyAnswerPromise(
      ctx,
      event,
      io.posted,
      io.hasRecord,
      io.controller,
      io.isCancelled,
      state,
    ),
    timeout: io.timeout,
    isCancelled: io.isCancelled,
    authorAllowed: io.authorAllowed,
    postFailureReply: io.postFailureReply,
    acceptAnswer: (answer) => {
      state.postedAnswer = capAnswer(answer);
    },
    settlePosted: (outcome, postedCommentId) => {
      state.outcome = outcome;
      state.postedCommentId = postedCommentId;
    },
    settleFailed: () => {
      state.outcome = "failed";
    },
    pendingLearning: () => state.pendingLearning,
    settleLearning: (learning) => {
      state.learning = learning;
    },
  };
}
// A reply with no record of our own comment takes the no-record path:
// the run answers nothing and journals only.
function replyAnswerPromise(
  ctx: Ctx,
  event: ReplyEvent,
  posted: NonNullable<ReturnType<Ctx["index"]["lookup"]>>,
  hasRecord: boolean,
  controller: AbortController,
  isCancelled: () => boolean,
  state: ReplyState,
): Promise<string> {
  if (!hasRecord) return Promise.resolve(NO_RECORD_REPLY);
  return replyAnswerRun(ctx, event, posted, controller, isCancelled, state);
}
