/**
 * The review pipeline: guards, a per-PR git worktree (kept past the run
 * for the retention sweep, PRJ-382), one prompt through the SessionDriver,
 * status bookkeeping, and the failure/abort paths. The reviewer session
 * runs its own skill flow — review-pr, then humanizer — recalls the
 * repository's stored corrections through its own memory tools (DV-626:
 * memory lives in the session, the way the operator's sessions carry it),
 * and posts the review itself with the forge tools the deployment passes
 * it (review 665); the pipeline dispatches and records. runReview is
 * exported pure enough to drive from tests; startServer wires it into the
 * intake.
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { promisify } from "node:util";
import type { Ctx } from "./ctx.js";
import { TimedOutError } from "./errors.js";
import {
  addReviewWorktree,
  ensureCanonicalClone,
  fetchCanonicalClone,
  pruneCanonicalWorktrees,
  removeReviewWorktree,
  canonicalCloneDir,
} from "./canonical-clone.js";
import { redactSecrets } from "./redact.js";
import { withTimeout } from "./with-timeout.js";
import type {
  ForgeEvent,
  InlineComment,
  PostedReview,
  Verdict,
} from "./contracts/forge.js";
import {
  appendJournal,
  journalPath,
  type PhaseTiming,
  type ReviewRecord,
} from "./journal.js";
import { outputHead } from "./review/validate.js";
import { deliverHeadMoveNotice } from "./review/notice.js";

const execFileAsync = promisify(execFile);

/** Bounds so a finally block and the bookkeeping never await unbounded work. */
const CLEANUP_TIMEOUT_MS = 15_000;
const LOOKUP_TIMEOUT_MS = 30_000;

export interface RunSummary {
  outcome: ReviewRecord["outcome"];
  verdict?: Verdict;
  inlineComments: number;
  headSha?: string;
  phases: PhaseTiming[];
  failure?: { stage: string; message: string };
}

/** Guard failure: no session, no review, outcome skipped. */
class GuardSkip extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardSkip";
  }
}

type ReviewRequestedEvent = Extract<ForgeEvent, { kind: "review_requested" }>;

// ---------------------------------------------------------------------------
// Git helpers — execFile with argv arrays only; repo-controlled strings are
// never passed through a shell.
// ---------------------------------------------------------------------------

async function git(
  args: string[],
  opts: { cwd?: string } = {},
): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: opts.cwd,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const err = error as { stderr?: string; message: string };
    const detail = err.stderr?.trim() ?? err.message;
    // The args carry the adapter's credentialed cloneUrl and git's stderr
    // echoes it; redact before truncating or the slice can cut a URL
    // mid-userinfo, where no pattern matches any more.
    throw new Error(
      redactSecrets(`git ${args.join(" ")} failed: ${detail}`).slice(0, 500),
    );
  }
}

const slugifyRepo = (repo: string): string => repo.replace(/\//g, "-");

/**
 * Worktree directory name for one review: the slug plus a hash of the raw
 * repo string. Slugging collapses "acme/widget" and a repo literally named
 * "acme-widget" to the same name; the hash keeps them on distinct paths.
 */
export function worktreeDirName(repo: string, pr: number): string {
  const hash = createHash("sha1").update(repo).digest("hex").slice(0, 8);
  return `${slugifyRepo(repo)}-${pr}-${hash}`;
}

/** Schemes a clone URL may use; anything else is refused. */
const CLONE_SCHEMES = new Set(["https", "ssh", "git", "file"]);

// `http` is refused (DV-279): the adapter contract composes credentials
// into the URL, and an http clone would ship them in cleartext. A guard
// that exists to keep dangerous transports out does not pass one that
// leaks secrets.
// `file` stays on the list because the test fixtures clone from bare
// file:// URLs.

/**
 * Parse and allowlist the clone URL. `ext::` and other transports run
 * arbitrary local commands, and http would carry credentials in
 * cleartext, so only the schemes above get through.
 */
function parseCloneUrl(cloneUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(cloneUrl);
  } catch {
    // The raw cloneUrl may itself be credentialed; redact before the
    // message reaches the journal record, the logs, and any error reply.
    throw new Error(
      redactSecrets(`cloneUrl ${cloneUrl} is not an absolute URL`),
    );
  }
  const scheme = parsed.protocol.slice(0, -1);
  if (!CLONE_SCHEMES.has(scheme)) {
    throw new Error(`cloneUrl scheme ${parsed.protocol} is not allowed`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// The prompt and the status contract
// ---------------------------------------------------------------------------

/**
 * The one driving prompt: the ask, the material the harness holds, and
 * the status contract. The session runs its own skill flow — review-pr,
 * then humanizer — computes the diff in the worktree it sits in, recalls
 * the repository's stored corrections through its own memory tools
 * before it judges (a failed recall reads as a tool error the session
 * continues past; a memory outage never reaches this pipeline), reads
 * what else it needs with the forge tools the deployment passes it, and
 * posts the review itself (review 665). The pipeline stages nothing
 * beyond this.
 */
function reviewPrompt(input: {
  persona: string;
  repo: string;
  pr: number;
  headRef: string;
  baseRef: string;
  headSha: string;
  title: string;
  body: string;
}): string {
  return `${input.persona}

Review pull request ${input.repo}#${input.pr} and post the review
yourself, with the forge tools you have. Head ${input.headRef} @ ${input.headSha}, base ${input.baseRef}.

Title: ${input.title}
Body:
${input.body}

Before you judge the diff, recall at least once with your memory tools —
memory_memory_recall ("review corrections", scoped to the worktree you
sit in) — and weigh the corrections stored for this repository; a failed
or empty recall changes nothing.

End your final reply with exactly one status line and nothing after it —
"review-status: posted" once the review is on the pull request,
"review-status: failed" if it is not.`;
}

/**
 * The status contract's read side: the final reply's last non-empty line
 * is the run's outcome for the runs table. Anything else — no line, a
 * reworded one — leaves the outcome unrecorded, and the run fails with
 * the reply's head in the failure record; a re-prompt would re-run the
 * whole review, so none is sent.
 */
function parseStatusReply(reply: string): "posted" | "failed" | undefined {
  const lines = reply.split("\n").reverse();
  const last = lines.find((l) => l.trim() !== "");
  const line = last?.trim() ?? "";
  if (line === "review-status: posted") return "posted";
  if (line === "review-status: failed") return "failed";
  return undefined;
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

interface RunState {
  phases: PhaseTiming[];
  sessionId?: string;
  worktreeDir?: string;
  verdict?: Verdict;
  inlineComments: number;
  outcome: ReviewRecord["outcome"];
  failure?: { stage: string; message: string };
  headSha?: string;
  /** What the session posted, filled by the bookkeeping lookup. */
  body?: string;
  comments?: InlineComment[];
  posted?: PostedReview;
  /** Set when the bookkeeping guard refused a contentless landed review. */
  degenerate?: boolean;
}

// The pipeline's trigger lives on the contract: runReview takes a forge
// review re-request, the whole trigger surface.

// The git stage's body: validated refs, the canonical clone fetched
// current, the per-PR worktree rebuilt at the head SHA (prune-then-add,
// one deregister-retry on a stale registration), and the checked-out
// SHA verified against the request. Every ref-controlled value is
// validated before git runs: the argv must never gain an option.
async function reviewWorktree(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  shape: {
    headRef: string;
    baseRef: string;
    headSha: string;
    cloneUrl: string;
  },
  state: RunState,
): Promise<{ dir: string }> {
  validateGitInputs(shape);
  const worktreeDir = `${ctx.config.worktreesDir}/${worktreeDirName(event.repo, event.pr)}`;
  state.worktreeDir = worktreeDir;
  const cloneDir = await refreshCanonicalClone(ctx, event, shape);
  await addWorktreeWithRecovery(ctx, event, shape, cloneDir, worktreeDir);
  await verifyCheckedOutSha(ctx, worktreeDir, shape.headSha);
  return { dir: worktreeDir };
}

// The ref/SHA/URL validation the git stage runs before any git argv: the
// argv must never gain an option, and the URL must parse as a clone url
// (validation only — the URL itself reaches git, not this parsed value).
function validateGitInputs(shape: {
  headRef: string;
  baseRef: string;
  headSha: string;
  cloneUrl: string;
}): void {
  if (shape.headRef.startsWith("-") || shape.baseRef.startsWith("-")) {
    throw new Error(
      `ref name looks like a git option (head ${shape.headRef}, base ${shape.baseRef})`,
    );
  }
  if (!/^[0-9a-fA-F]{40}$/.test(shape.headSha)) {
    throw new Error(`head SHA ${shape.headSha} is not a 40-hex commit id`);
  }
  parseCloneUrl(shape.cloneUrl);
}

// The canonical clone, fetched current for this run's refs: ensured, then
// fetched with the credentialed URL so the clone stays fresh without a
// persisted remote. The "--" ends option parsing: a ref name can never
// become an option again.
async function refreshCanonicalClone(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  shape: { headRef: string; baseRef: string; cloneUrl: string },
): Promise<string> {
  const cloneDir = await ensureCanonicalClone({
    stateDir: ctx.config.stateDir,
    repo: event.repo,
    cloneUrl: shape.cloneUrl,
  });
  await fetchCanonicalClone({
    dir: cloneDir,
    cloneUrl: shape.cloneUrl,
    refs: [shape.headRef, shape.baseRef],
  });
  return cloneDir;
}

// The per-PR worktree rebuilt at the head SHA: rm the old directory,
// prune the clone's stale registrations, add, and on a stale-registration
// refusal deregister through the cleanup helper and retry exactly once.
async function addWorktreeWithRecovery(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  shape: { headSha: string },
  cloneDir: string,
  worktreeDir: string,
): Promise<void> {
  await mkdir(ctx.config.worktreesDir, { recursive: true });
  await rm(worktreeDir, { recursive: true, force: true });
  // A registration for this path can survive the rm above: a run
  // that died between add and cleanup, a failed install, or a manual
  // state-dir tidy leaves the clone holding an entry whose directory
  // is gone, and `worktree add` then refuses the path. Prune first so
  // the stale case needs no recovery attempt; if the add still fails,
  // deregister through the cleanup helper and retry the add exactly
  // once. A failure after that surfaces as any stage failure does.
  await pruneCanonicalWorktrees({ canonicalCloneDir: cloneDir });
  try {
    await addReviewWorktree({
      canonicalCloneDir: cloneDir,
      worktreeDir,
      sha: shape.headSha,
    });
  } catch (error) {
    ctx.logger.info(
      `the review worktree add for ${event.repo}#${event.pr} failed; deregistering and retrying once: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await removeReviewWorktree({
      worktreesDir: ctx.config.worktreesDir,
      worktreeDir,
      canonicalCloneDir: cloneDir,
    });
    await addReviewWorktree({
      canonicalCloneDir: cloneDir,
      worktreeDir,
      sha: shape.headSha,
    });
  }
}

// The checked-out SHA verified against the request: a mismatched
// worktree is a clone fault, never a review input.
async function verifyCheckedOutSha(
  ctx: Ctx,
  worktreeDir: string,
  headSha: string,
): Promise<void> {
  const checkedOut = (
    await git(["rev-parse", "HEAD"], { cwd: worktreeDir })
  ).trim();
  if (checkedOut !== headSha) {
    throw new Error(
      `checked-out SHA ${checkedOut} does not match requested ${headSha}`,
    );
  }
}

// The intake guard: the requester's login and the repo allowlists, and
// the PR must not be a fork. A guard refusal is a GuardSkip — the run
// settles skipped, and the journal keeps the why.
async function intakeGuard(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  state: RunState,
) {
  const { config, forge } = ctx;
  if (
    !config.allowedLogins.some(
      (login) => login.toLowerCase() === event.requesterLogin.toLowerCase(),
    )
  ) {
    throw new GuardSkip(
      `requester ${event.requesterLogin} is not in the allowed logins`,
    );
  }
  const fetched = await forge.getPullRequest(event.repo, event.pr);
  if (fetched.isFork) {
    throw new GuardSkip(`PR ${event.repo}#${event.pr} is from a fork`);
  }
  if (
    config.allowedRepos.length > 0 &&
    !config.allowedRepos.includes(event.repo)
  ) {
    throw new GuardSkip(`repository ${event.repo} is not in the allowed repos`);
  }
  state.headSha = fetched.headSha;
  return fetched;
}

// The review stage: one prompt, the session's own skill flow, its own
// memory recall (DV-626), and its posting. The session ends its reply
// with the status line the bookkeeping stage records.
async function reviewSession(
  ctx: Ctx,
  event: ReviewRequestedEvent,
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
  const { config, sessions, persona } = ctx;
  state.sessionId = await sessions.createSession(dir, config.agent, {
    signal: controller.signal,
  });
  // The live row carries the session id from here on (PRJ-538): the
  // status page reads the session's turn-by-turn log through the
  // driver with it while the run runs.
  ctx.tracker.markSession(event.eventId, state.sessionId);
  await sessions.prompt(
    state.sessionId!,
    reviewPrompt({
      persona,
      repo: event.repo,
      pr: event.pr,
      headRef: shape.headRef,
      baseRef: shape.baseRef,
      headSha: shape.headSha,
      title: shape.title,
      body: shape.body,
    }),
    { signal: controller.signal },
  );
  return sessions.readOutput(state.sessionId!, { signal: controller.signal });
}

// A contentless official review is a broken run, not a thin record: an
// empty body and no inline comment leave the author nothing to address,
// and a REQUEST_CHANGES one stands on the pull request as a
// merge-blocking verdict. The message names the landed shape so the
// journal record, the status row, and the server log all carry the why;
// the post itself stays on the forge, and the re-request's review
// supersedes it.
function degenerateReviewFailure(state: RunState): string | undefined {
  if (state.inlineComments !== 0) return undefined;
  if ((state.body ?? "").trim() !== "") return undefined;
  return `the landed review is degenerate: verdict ${state.verdict ?? "unknown"} with an empty body and no inline comments`;
}

// The landed-content read both status paths run: the lookup, then the
// degenerate check against a review it actually found. The found gate is
// the tolerance — a thin record is the status line's word standing, not
// a contentless post to refuse. The caller decides what a refusal means:
// the posted path throws it, the failed path keeps the flag beside the
// session's own report.
async function lookupAndCheckDegenerate(
  lookupPostedReview: () => Promise<boolean>,
  state: RunState,
): Promise<{ found: boolean; degenerate?: string }> {
  const found = await lookupPostedReview();
  if (!found) {
    return { found: false };
  }
  const degenerate = degenerateReviewFailure(state);
  if (degenerate !== undefined) {
    state.degenerate = true;
  }
  return { found: true, degenerate };
}

// The bookkeeping stage: the status line is the run's outcome; the
// adapter lookup fills the record with what actually landed, so the
// runs table and the reply index keep their shape.
async function bookkeep(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  finalReply: string | undefined,
  lookupPostedReview: () => Promise<boolean>,
  state: RunState,
): Promise<void> {
  const { logger } = ctx;
  if (finalReply === undefined) {
    throw new Error("the session produced no reply");
  }
  const status = parseStatusReply(finalReply);
  if (status === undefined) {
    throw new Error(
      `the final reply carried no review-status line: ${JSON.stringify(outputHead(finalReply))}`,
    );
  }
  if (status === "posted") {
    const { found, degenerate } = await lookupAndCheckDegenerate(
      lookupPostedReview,
      state,
    );
    if (degenerate !== undefined) {
      throw new Error(degenerate);
    }
    state.outcome = "posted";
    if (!found) {
      logger.info(
        `bookkeeping for ${event.repo}#${event.pr}: the session reported posted and no landed review matched (repo, pr, head); the record stays thin and the reply index goes unfilled`,
      );
    }
    return;
  }
  // The failed-status path runs the same read: the flag and the landed
  // shape ride when a degenerate review landed, and a failed lookup sets
  // no flag. The session's own report is what settles the run.
  await lookupAndCheckDegenerate(lookupPostedReview, state);
  throw new Error("the session reported the review failed");
}

// The run's deadline: the race abandons the body on timeout but does not
// stop it, so every stage after intake checks the cancelled flag at its
// entry: a timed-out run creates no clone, no session, and no prompt. A
// failed or timed-out run records itself and reaches for nothing — the
// journal is the failure surface, and the review the session may have
// posted is on the forge regardless. The stage name rides the timer so
// the TimedOutError names the stage in flight.

/**
 * Bookkeeping's one read: ask the adapter what the session posted for
 * this (repo, pr, head). The runs table and the reply index want the
 * review's landed shape — verdict, comment refs, body — and the
 * adapter is the read surface for what actually landed. Bounded twice
 * — the signal aborts the fetch at 30s and the race gives up at 30s —
 * so a hung adapter cannot wedge the run. A lookup that fails or finds
 * nothing leaves the record thin (outcome stands as the status line
 * said it; the reply index goes unfilled for that review).
 */
async function lookupPostedReview(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  state: RunState,
): Promise<boolean> {
  const { forge, logger } = ctx;
  try {
    const found = await withTimeout(
      forge.getPostedReview(event.repo, event.pr, state.headSha ?? "", {
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      }),
      LOOKUP_TIMEOUT_MS,
    );
    if (found === null) {
      return false;
    }
    state.posted = {
      reviewCommentId: found.reviewCommentId,
      commentRefs: found.commentRefs,
    };
    state.body = found.body;
    state.comments = found.comments;
    state.verdict = found.verdict;
    state.inlineComments = found.comments.length;
    return true;
  } catch (error) {
    logger.error(
      `the bookkeeping lookup for ${event.repo}#${event.pr} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

// The settled run's counter: the retry policy's gate reads it live here
// and from the journal at the next boot.
function recordSettledRun(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  outcome: ReviewRecord["outcome"],
): void {
  ctx.index.recordRun({
    repo: event.repo,
    pr: event.pr,
    eventId: event.eventId,
    outcome,
  });
}
// The race's settlement: a GuardSkip settles the run skipped; anything
// else names the stage and settles failed. A failed run records itself
// and reaches for nothing: the journal (with the stage and the failure
// message) is the operator surface, and the review the session may have
// posted is on the forge regardless.
function settleRunFailure(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  error: unknown,
  currentStage: string,
  state: RunState,
): void {
  const { logger } = ctx;
  if (error instanceof GuardSkip) {
    state.outcome = "skipped";
    logger.info(`skipped ${event.repo}#${event.pr}: ${error.message}`);
    return;
  }
  const stageName = error instanceof TimedOutError ? error.stage : currentStage;
  const message = error instanceof Error ? error.message : String(error);
  state.outcome = "failed";
  state.failure = { stage: stageName, message };
  logger.error(
    `review failed for ${event.repo}#${event.pr} in ${stageName}: ${message}`,
  );
  logger.info(
    `failed run for ${event.repo}#${event.pr}; the journal record is the record`,
  );
}

// The settlement ledger: the reply index current before the journal
// append (a reply may target this review's comments moments after the
// forge post, and the index must already know them), then the journal,
// the projection row, and the metric. Everything here is settlement
// bookkeeping: a failure (an index or journal write the disk refuses, a
// metrics family typo) must settle the run, not crash the process.

// The posted review's reply index, kept current before the journal
// append: a reply may target this review's comments moments after the
// forge post, and the index must already know them. A failed index write
// is said and the run still settles.
function indexPostedReview(
  ctx: Ctx,
  record: ReviewRecord,
  state: RunState,
): void {
  if (
    state.outcome !== "posted" ||
    state.posted === undefined ||
    state.comments === undefined
  ) {
    return;
  }
  try {
    ctx.index.addPosted({
      repo: record.repo,
      pr: record.pr,
      reviewId: record.reviewId,
      body: state.body ?? "",
      comments: state.comments,
      posted: state.posted,
    });
  } catch (error) {
    ctx.logger.error(
      `indexing the posted review failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function settleLedger(
  ctx: Ctx,
  record: ReviewRecord,
  state: RunState,
): Promise<void> {
  const { config, logger, metrics } = ctx;
  indexPostedReview(ctx, record, state);
  try {
    await appendJournal(journalPath(config.stateDir), record);
  } catch (error) {
    logger.error(
      `appending the review record failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  // The projection row follows the journal line at the same lifecycle
  // point; the write logs and moves on when it fails.
  ctx.statusDb.apply(record, "the review record");
  try {
    metrics.inc("zenigata_reviews_total", {
      repo: record.repo,
      status: state.outcome,
    });
    if (state.degenerate) {
      metrics.inc("zenigata_degenerate_reviews_total", {
        repo: record.repo,
      });
    }
  } catch (error) {
    logger.error(
      `counting the review failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

// The immediate teardown (window 0): neither cleanup step may await
// unbounded work, so each races a 15s timeout and logs-and-moves-on when
// it fires. With the retention window on, the run leaves its session and
// worktree standing and hands them to the sweep through the journal
// record (it carries their ids and the finished stamp), which retires
// them once they are older than the window. The abandoned promise's
// eventual rejection is handled by the race above.
async function settleCleanup(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  state: RunState,
): Promise<void> {
  const { config, sessions, logger } = ctx;
  if (config.retentionWindowSeconds !== 0) return;
  if (state.sessionId !== undefined) {
    try {
      await withTimeout(sessions.dispose(state.sessionId), CLEANUP_TIMEOUT_MS);
    } catch (error) {
      logger.error(
        `disposing the review session failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (state.worktreeDir !== undefined) {
    try {
      await withTimeout(
        removeReviewWorktree({
          worktreesDir: config.worktreesDir,
          worktreeDir: state.worktreeDir,
          canonicalCloneDir: canonicalCloneDir(config.stateDir, event.repo),
        }),
        CLEANUP_TIMEOUT_MS,
      );
    } catch (error) {
      logger.error(
        `removing the worktree failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export async function runReview(
  ctx: Ctx,
  event: ReviewRequestedEvent,
): Promise<RunSummary> {
  const state: RunState = {
    phases: [],
    inlineComments: 0,
    outcome: "failed",
  };
  const frame = reviewFrame(ctx, event, state);
  try {
    // The race abandons the body on timeout, but the body keeps running:
    // the no-op catch keeps the abandoned body's eventual rejection (the
    // bookkeeping refusal, a late error) from crashing the process, and
    // the surviving failure path has already journaled the run.
    const bodyPromise = reviewBody(ctx, event, frame, state);
    bodyPromise.catch(() => {});
    await Promise.race([bodyPromise, frame.timeout]).catch((error) =>
      settleRunFailure(ctx, event, error, frame.currentStage(), state),
    );

    return await settleRun(ctx, event, state, frame.startedAt);
  } finally {
    frame.clearTimer();
    await settleCleanup(ctx, event, state);
  }
}

// The settle tail: the run's record, the ledger, and the head-move
// notice (DV-371) that delivers the requester's why once the outcome is
// on record.
async function settleRun(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  state: RunState,
  startedAt: number,
): Promise<RunSummary> {
  const record = reviewRecord(
    event,
    state,
    startedAt,
    ctx.config.retentionWindowSeconds > 0,
    ctx.clock.now(),
  );
  // The retry policy's run counter must see this run whether it settled
  // in this process or after a restart: the live index counts it here,
  // and loadIndex counts it from the journal at the next boot.
  recordSettledRun(ctx, event, state.outcome);
  await settleLedger(ctx, record, state);
  // A failed run whose head moved owes the requester a delivered why
  // (DV-371): the record above is the run's record, and the notice is
  // best-effort delivery that can never fail the settled outcome.
  if (state.outcome === "failed" && state.headSha !== undefined) {
    await deliverHeadMoveNotice(ctx, event, state.headSha);
  }
  return {
    outcome: state.outcome,
    verdict: state.verdict,
    inlineComments: state.inlineComments,
    headSha: state.headSha,
    phases: state.phases,
    failure: state.failure,
  };
}

// The stage tracker: one phase's duration rides the histogram at the
// stage's close, and the live tracker carries the stage name while it
// runs. A cancelled run already settled elsewhere: the abandoned body's
// phase durations would distort the histogram, so only the journal
// record keeps them (via the phases push above).
function stageTracker(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  state: RunState,
  stageName: { stage: string },
  cancelled: () => boolean,
) {
  return async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const started = ctx.clock.now();
    stageName.stage = name;
    ctx.tracker.markStage(event.eventId, name);
    try {
      return await fn();
    } finally {
      const durationMs = ctx.clock.now() - started;
      state.phases.push({ phase: name, durationMs });
      if (!cancelled()) {
        ctx.metrics.observe(
          "zenigata_review_phase_seconds",
          { phase: name },
          durationMs / 1000,
        );
      }
    }
  };
}

// The run's frame: the stage tracker (each phase's duration rides the
// histogram), the deadline and its timer, the cancelled flag the stage
// bodies check at their entry, the controller whose abort cuts the
// session calls' in-flight fetches, and the timeout promise the race
// runs against.
function reviewFrame(ctx: Ctx, event: ReviewRequestedEvent, state: RunState) {
  const { config, clock } = ctx;
  // The in-flight stage's name, written by the stage tracker and read by
  // the timeout's TimedOutError and the race's failure settlement.
  const stageName = { stage: "intake" };
  const stage = stageTracker(ctx, event, state, stageName, () => fired);

  const startedAt = clock.now();
  const deadline = startedAt + config.reviewTimeoutSeconds * 1000;
  let timer: NodeJS.Timeout | undefined;
  // Set the moment the deadline fires. The race abandons the body but
  // does not stop it, so every stage after intake checks this flag at its
  // entry: a timed-out run creates no clone, no session, and no prompt.
  // A failed or timed-out run records itself and reaches for nothing —
  // the journal is the failure surface, and the review the session may
  // have posted is on the forge regardless.
  let fired = false;
  const controller = new AbortController();
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        fired = true;
        controller.abort();
        reject(new TimedOutError(stageName.stage));
      },
      Math.max(1, deadline - clock.now()),
    );
  });
  return {
    startedAt,
    stage,
    currentStage: () => stageName.stage,
    cancelled: () => fired,
    controller,
    timeout,
    clearTimer: () => timer !== undefined && clearTimeout(timer),
  };
}

// The staged body: intake's guards, the git stage's worktree, the review
// stage's session, and the bookkeeping stage's status-line read. Each
// stage after intake checks the frame's cancelled flag at its entry: a
// timed-out run creates no clone, no session, and no prompt.
async function reviewBody(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  frame: ReturnType<typeof reviewFrame>,
  state: RunState,
): Promise<void> {
  const shape = await frame.stage("intake", () =>
    intakeGuard(ctx, event, state),
  );

  // Git stage: ensure the persistent canonical clone, fetch the requested
  // refs into it, and build a disposable per-PR worktree at the head SHA.
  // Every ref-controlled value is validated before git runs: the argv must
  // never gain an option.
  const { dir } = await frame.stage("git", async () => {
    if (frame.cancelled()) {
      throw new Error("run cancelled");
    }
    return reviewWorktree(ctx, event, shape, state);
  });

  // Review stage: one prompt, the session's own skill flow, and its
  // posting. The session ends its reply with the status line the
  // bookkeeping stage records.
  const finalReply = await frame.stage("review", () =>
    reviewSession(ctx, event, shape, dir, frame.controller, state),
  );

  await frame.stage("bookkeeping", () =>
    bookkeep(
      ctx,
      event,
      finalReply,
      () => lookupPostedReview(ctx, event, state),
      state,
    ),
  );
}

function reviewRecord(
  event: ReviewRequestedEvent,
  state: RunState,
  startedAt: number,
  /** True when the retention window keeps the run's work past settle. */
  retain: boolean,
  finishedAtMs: number,
): ReviewRecord {
  const record: ReviewRecord = {
    ts: new Date(startedAt).toISOString(),
    type: "review",
    reviewId: randomUUID(),
    repo: event.repo,
    pr: event.pr,
    eventId: event.eventId,
    commentId: event.commentId,
    headSha: state.headSha,
    requester: event.requesterLogin,
    // A copy, not the live array: an abandoned body keeps pushing phase
    // timings after the record is built, and the recorded phases must
    // stay frozen at record time.
    phases: [...state.phases],
    verdict: state.verdict,
    inlineComments: state.inlineComments,
    outcome: state.outcome,
    failure: state.failure,
    body: state.body,
    comments: state.comments,
    posted: state.posted,
  };
  if (retain) {
    // PRJ-382: the retained work is the sweep's input, the stamp is its
    // clock compare. A run that never created a session or worktree
    // (a guard skip, a failure before the git stage) leaves its fields
    // unset; JSON drops them and the record never becomes a candidate.
    record.sessionId = state.sessionId;
    record.worktreeDir = state.worktreeDir;
    record.finishedAt = new Date(finishedAtMs).toISOString();
  }
  return record;
}

/**
 * Settle a review event that never ran: journal a `skipped` record and
 * count it. Used when the retry policy refuses a redelivered event; the
 * refusal is not a run, and its record must not count as one (the
 * index's run counter ignores skipped outcomes).
 */
export async function skipReview(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  reason: string,
): Promise<{ outcome: ReviewRecord["outcome"] }> {
  const { config, logger, clock, metrics } = ctx;
  logger.info(`skipped review for ${event.repo}#${event.pr}: ${reason}`);
  const record: ReviewRecord = {
    ts: new Date(clock.now()).toISOString(),
    type: "review",
    reviewId: randomUUID(),
    repo: event.repo,
    pr: event.pr,
    eventId: event.eventId,
    commentId: event.commentId,
    requester: event.requesterLogin,
    phases: [],
    inlineComments: 0,
    humanizer: { changed: false },
    outcome: "skipped",
    failure: { stage: "intake", message: reason },
  };
  try {
    await appendJournal(journalPath(config.stateDir), record);
  } catch (error) {
    logger.error(
      `appending the skipped review record failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  ctx.statusDb.apply(record, "the skipped review record");
  try {
    metrics.inc("zenigata_reviews_total", {
      repo: event.repo,
      status: "skipped",
    });
  } catch (error) {
    logger.error(
      `counting the skipped review failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return { outcome: "skipped" };
}
