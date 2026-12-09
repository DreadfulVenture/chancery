/**
 * The review run's git stage and its intake guard, extracted from
 * review.ts (the file grew past the lint cap). Every ref-controlled
 * value is validated before git runs: the argv must never gain an
 * option, and the URL must parse as a clone url.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { promisify } from "node:util";
import type { Ctx } from "../ctx.js";
import type { ReviewRequestedEvent } from "../pipeline.js";
import type { RunState } from "../review.js";
import {
  addReviewWorktree,
  ensureCanonicalClone,
  fetchCanonicalClone,
  pruneCanonicalWorktrees,
  removeReviewWorktree,
} from "../canonical-clone.js";
import { redactSecrets } from "../redact.js";

const execFileAsync = promisify(execFile);

/** Guard failure: no session, no review, outcome skipped. */
export class GuardSkip extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardSkip";
  }
}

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

// The git stage's body: validated refs, the canonical clone fetched
// current, the per-PR worktree rebuilt at the head SHA (prune-then-add,
// one deregister-retry on a stale registration), and the checked-out
// SHA verified against the request. Every ref-controlled value is
// validated before git runs: the argv must never gain an option.
export async function reviewWorktree(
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

// The intake guard: the requester's allowlist and the fork check. A
// guard refusal is a GuardSkip — the run settles skipped, and the
// journal keeps the why. No repository gate: the bot's config names no
// repositories, and the adapter's webhook registrations govern what a
// delivery can arrive for. The allowlist gates delivered events; the
// bot's own fire is exempt (DV-784).
export async function intakeGuard(
  ctx: Ctx,
  event: ReviewRequestedEvent,
  state: RunState,
) {
  const { config, forge } = ctx;
  if (
    event.origin !== "internal" &&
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
  state.headSha = fetched.headSha;
  return fetched;
}
