// PRJ-444: worktree lifecycle. The director module runs `git worktree`
// itself. opencode's own worktree tooling cannot serve the director case:
// its worktree_create has detached worktrees at a stale snapshot
// (2026-11-15: two dispatches landed one commit behind the work the brief
// named, and the workers found it out mid-turn), and its worktree_remove
// hardcodes an edit assertion a headless session cannot answer (verified
// live; PR #40 reverted the config carve-out as the wrong price). Three
// tools own the lifecycle here: add creates a worktree on a branch,
// remove takes one down claims-safe, list reads the tracked set with its
// live git state. The tracking store rides ctx.storage beside the report
// ledger and the manifest — one row per worktree path, keyed
// worktree/<encoded path>, whole-row upserts like the manifest's rows:
//
//   { path, repo, branch, head, base, baseCommit, owner, session,
//     createdAt }
//
// `owner` is the session that added the worktree or last dispatched
// into it; `session` is the worker session living there, when a
// validated dispatch named one; `base`/`baseCommit` record what the
// head was checked against when the row was written, and list-time
// checks re-resolve the base ref against the live tree, so "merged"
// and "stale" are answers about now, not about add time. Nothing
// delivers on its own: the surface is read-when-read, like the rest.

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";

import { epoch, stateOf } from "./session-state.ts";
import { LIVE_SESSION_PAGE_CAP } from "./scan.ts";
import type { HostContext, SessionRow, WorktreeRow } from "./types.ts";

// PRJ-444 helpers: the module runs `git worktree` itself (node:child_process
// execFile, no shell — every argument is passed verbatim), and refusal texts
// carry the command and stderr verbatim, so a director can re-run the
// failing command by hand.
export function gitRun(
  cwd: string,
  args: string[],
  timeoutMs = 30000,
  env?: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || "").trim() || error.message;
          reject(new Error(`git ${args.join(" ")} in ${cwd}: ${detail}`));
          return;
        }
        resolve(String(stdout).trim());
      },
    );
  });
}

// The main repo a worktree belongs to: the common dir minus its trailing
// .git, or the common dir itself when the repo is bare. Removal and
// list-time git calls run there or in the worktree — never from inside
// the worktree being removed. The paths one worktree, as spelled by
// different writers: git normalizes symlinked path components
// (/tmp → /private/tmp on darwin), so a tracking row's path and the
// listing's can disagree in spelling and still name the same tree — a raw
// string compare would read a live worktree as already gone and prune its
// row over the directory. The strict compare first — the common case —
// then the filesystem's own answer, when both paths still exist.
export function sameWorktreePath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

export async function mainRepoOf(directory: string): Promise<string> {
  const common = await gitRun(directory, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const stripped = common.replace(/\/\.git$/, "");
  return stripped === "" ? common : stripped;
}

// `git worktree list --porcelain`, parsed: one {path, head, branch} block
// per worktree, in the order git listed them. A detached worktree carries
// branch null (the porcelain says `detached`, the branch line is absent);
// a bare main repo row carries both null and matches by path like any
// other block.
export function parseWorktreeList(text: string): Array<{
  path: string;
  head: string | null;
  branch: string | null;
}> {
  const worktrees: Array<{
    path: string;
    head: string | null;
    branch: string | null;
  }> = [];
  let current:
    | { path: string; head: string | null; branch: string | null }
    | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = {
        path: line.slice("worktree ".length),
        head: null,
        branch: null,
      };
      worktrees.push(current);
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .replace(/^refs\/heads\//, "");
    }
  }
  return worktrees;
}

// The live git state of one worktree: HEAD sha, checked-out branch (null
// when detached), and whether uncommitted changes sit in the tree —
// tracked modifications and untracked files both count. Any leg failing
// (no repository, no commits yet) rejects with the command and stderr
// named, which the callers turn into the refusal's wording.
export async function worktreeState(directory: string): Promise<{
  head: string;
  branch: string | null;
  dirty: boolean;
}> {
  const head = await gitRun(directory, ["rev-parse", "--verify", "HEAD"]);
  const ref = await gitRun(directory, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = await gitRun(directory, ["status", "--porcelain"]);
  return {
    head,
    branch: ref === "HEAD" ? null : ref,
    dirty: status !== "",
  };
}

export const WORKTREE_PREFIX = "worktree/";

export function decodeWorktreeRow(entry: {
  value: unknown;
}): WorktreeRow | null {
  const row = entry.value;
  if (typeof row !== "object" || row === null) return null;
  const record = row as Record<string, unknown>;
  return typeof record.path === "string" &&
    typeof record.repo === "string" &&
    typeof record.head === "string" &&
    typeof record.owner === "string" &&
    typeof record.createdAt === "number"
    ? (record as WorktreeRow)
    : null;
}

// Whole-row upsert keyed on the path, like the manifest's rows: a
// re-add or a validated dispatch overwrites the row whole, keeping the
// row's createdAt (when the module first tracked the worktree).
export async function trackWorktree(
  ctx: HostContext,
  record: Omit<WorktreeRow, "createdAt">,
): Promise<WorktreeRow> {
  const key = `${WORKTREE_PREFIX}${encodeURIComponent(record.path)}`;
  const prior = (await ctx.storage.get(key)) as WorktreeRow | null | undefined;
  const row: WorktreeRow = {
    ...record,
    createdAt:
      prior && typeof prior.createdAt === "number"
        ? prior.createdAt
        : Date.now(),
  };
  await ctx.storage.set(key, row);
  return row;
}

// The dispatch contract's branch-vs-worktree validation: the directory
// must be a readable git worktree sitting on a branch, its HEAD exactly
// at the named base, each refusal naming both sides of the mismatch —
// rebase, recreate, or name the base it is really at.
export async function validateDispatchBase(
  directory: string,
  base: string,
): Promise<{ head: string; branch: string; baseCommit: string }> {
  let state: { head: string; branch: string | null; dirty: boolean };
  try {
    state = await worktreeState(directory);
  } catch (error) {
    throw new Error(
      `director_dispatch: cannot validate the worktree at ${directory} against base ${base}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!state.branch)
    throw new Error(
      `director_dispatch: worktree ${directory} has a detached HEAD at ${state.head}; dispatches land on a branch — recreate or switch the worktree to ${base} first`,
    );
  let baseCommit;
  try {
    baseCommit = await gitRun(directory, [
      "rev-parse",
      "--verify",
      `${base}^{commit}`,
    ]);
  } catch (error: unknown) {
    throw new Error(
      `director_dispatch: base ${base} does not resolve in ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (state.head !== baseCommit)
    throw new Error(
      `director_dispatch: worktree ${directory} (branch ${state.branch}) HEAD ${state.head} is not at ${base} (${baseCommit}) — rebase or recreate the worktree, or dispatch without base if its position is intentional`,
    );
  return { head: state.head, branch: state.branch, baseCommit };
}

// Removal is claims-safe. Before a worktree goes, every session the
// host knows that lives in the path must be neither busy nor waiting
// on a first turn — a session that has never ended a turn may still be
// about to run its waking prompt (the host emits no time.idle until a
// turn has ended, so absence there is the "maybe about to run" case,
// the same reading director_sessions uses for lastTurnEnd). Without
// session.list, the check falls back to the tracked sessions the row
// names, read one by one; the mode rides the result either way.
export async function liveSessionsIn(
  ctx: HostContext,
  directory: string,
  row?: WorktreeRow | null,
): Promise<{
  sessions: Array<{
    sessionID: string;
    state: string;
    lastTurnEnd: number | null;
  }>;
  mode: "list" | "tracked";
}> {
  if (typeof ctx.session?.list === "function")
    return { sessions: await liveByList(ctx, directory), mode: "list" };
  return { sessions: await liveByTracked(ctx, row), mode: "tracked" };
}

const blocking = (info: SessionRow | undefined): boolean =>
  stateOf(info) === "busy" || epoch(info?.time?.idle) === undefined;

// The page walk: to exhaustion (PRJ-472) — the cap bounds the loop, it
// never stops it — a live session in an unseen page is the exact danger
// the check exists for. A host that keeps serving cursors past the
// bound fails the call named, like scanEveryRow. Each page is filtered
// as it arrives (zenigata review 579): the walk's footprint stays at
// the sessions actually in this tree instead of scaling with the host's
// whole list.
async function liveByList(
  ctx: HostContext,
  directory: string,
): Promise<
  Array<{ sessionID: string; state: string; lastTurnEnd: number | null }>
> {
  let cursor: string | undefined;
  const found: Array<{
    sessionID: string;
    state: string;
    lastTurnEnd: number | null;
  }> = [];
  for (let page = 0; page < LIVE_SESSION_PAGE_CAP; page += 1) {
    const list = ctx.session.list as NonNullable<
      HostContext["session"]["list"]
    >;
    const listed = await list(cursor ? { cursor } : undefined);
    const pageRows = Array.isArray(listed) ? listed : (listed?.data ?? []);
    cursor = Array.isArray(listed) ? undefined : listed?.cursor?.next;
    collectBlocking(pageRows, directory, found);
    if (!cursor) break;
  }
  if (cursor)
    throw new Error(
      `the live-session walk did not exhaust within the ${LIVE_SESSION_PAGE_CAP}-page cap; refusing to act on a partial session list`,
    );
  return found;
}

// What the page found, deduped by session id — after the blocking
// test, never the sightings (zenigata review 579): an already-ended
// sighting marks nothing seen on the check's behalf, so a live
// sighting later is still refused, and a live session the host listed
// twice renders once in the refusal.
function collectBlocking(
  pageRows: SessionRow[],
  directory: string,
  found: Array<{
    sessionID: string;
    state: string;
    lastTurnEnd: number | null;
  }>,
): void {
  const foundIDs = new Set(found.map((session) => session.sessionID));
  for (const candidate of pageRows) {
    if (candidate?.location?.directory !== directory) continue;
    if (typeof candidate?.id !== "string" || !candidate.id) continue;
    if (!blocking(candidate)) continue;
    if (foundIDs.has(candidate.id)) continue;
    foundIDs.add(candidate.id);
    found.push({
      sessionID: candidate.id,
      state: stateOf(candidate),
      lastTurnEnd: epoch(candidate?.time?.idle) ?? null,
    });
  }
}

async function liveByTracked(
  ctx: HostContext,
  row?: WorktreeRow | null,
): Promise<
  Array<{ sessionID: string; state: string; lastTurnEnd: number | null }>
> {
  const found: Array<{
    sessionID: string;
    state: string;
    lastTurnEnd: number | null;
  }> = [];
  for (const sessionID of [row?.session].filter(Boolean) as string[]) {
    let info: SessionRow | undefined;
    try {
      info = await ctx.session.get({ sessionID });
    } catch {
      continue; // the session is gone; nothing live to block on
    }
    if (blocking(info))
      found.push({
        sessionID,
        state: stateOf(info),
        lastTurnEnd: epoch(info?.time?.idle) ?? null,
      });
  }
  return found;
}

// The git-driven tools' shared failure narration: what completed, per
// the steps pushed before the failure.
export function failWithSteps(
  label: string,
  error: unknown,
  steps: string[],
): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(
    `${label} failed: ${reason}. Completed steps: ${
      steps.length ? steps.join("; ") : "none"
    }.`,
  );
}

// The lifecycle tools ride worktree-tools.ts; the entry and the tests
// keep importing them from here.
export { makeWorktreeTools } from "./worktree-tools.ts";
