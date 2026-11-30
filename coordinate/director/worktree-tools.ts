// The worktree lifecycle tools (add, remove, list) and their reply
// shapes, over the git helpers in worktree.ts (PRJ-582 split).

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

import type { DebugLog } from "./debug.ts";
import { scanEveryRow } from "./scan.ts";
import type {
  HostContext,
  ToolContext,
  ToolDefinition,
  WorktreeRow,
} from "./types.ts";
import { asRow } from "./types.ts";
import {
  WORKTREE_PREFIX,
  decodeWorktreeRow,
  failWithSteps,
  gitRun,
  liveSessionsIn,
  mainRepoOf,
  parseWorktreeList,
  sameWorktreePath,
  trackWorktree,
  worktreeState,
} from "./worktree.ts";
import {
  branchTicketRefusal,
  ticketGateStep,
  type CheckedTicket,
} from "./ticket-gate.ts";

const worktreeAddSchema = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Absolute path of the worktree to create.",
    },
    branch: {
      type: "string",
      description:
        "Branch to create at `base` and check out in the new worktree. When a local branch of this name already exists, it is checked out instead, and `base`, when also given, must then be exactly its tip.",
    },
    base: {
      type: "string",
      description:
        'Commit the new branch starts from — a ref ("origin/main", a branch name) or a sha. Omitted: the repository\'s current HEAD.',
    },
    repo: {
      type: "string",
      description:
        "Repository to add the worktree to (any directory inside it works). Omitted: this session's own directory.",
    },
  },
  required: ["path", "branch"],
  additionalProperties: false,
};

// A given base resolves once, before anything runs: the branch-exists
// tip check and the row's baseCommit read the same resolution.
async function resolveBaseCommit(
  repo: string,
  base: string | undefined,
): Promise<string | null> {
  return base === undefined
    ? null
    : await gitRun(repo, ["rev-parse", "--verify", `${base}^{commit}`]);
}

// The branch already exists: it is checked out, and a given base must be
// exactly its tip.
async function addExistingBranch(
  repo: string,
  path: string,
  branch: string,
  base: string | undefined,
  baseCommit: string | null,
  steps: string[],
): Promise<void> {
  steps.push(`branch ${branch} exists; checking it out`);
  if (baseCommit !== null) {
    const tip = await gitRun(repo, [
      "rev-parse",
      "--verify",
      `refs/heads/${branch}^{commit}`,
    ]);
    if (tip !== baseCommit)
      throw new Error(
        `branch ${branch} is at ${tip}, not at ${base} (${baseCommit}) — name the base it is really at, or rebase the branch`,
      );
    steps.push(`branch ${branch} is at ${base} (${baseCommit})`);
  }
  await gitRun(repo, ["worktree", "add", path, branch]);
  steps.push(`created worktree ${path} on ${branch}`);
}

async function addNewBranch(
  repo: string,
  path: string,
  branch: string,
  base: string | undefined,
  baseCommit: string | null,
  steps: string[],
): Promise<void> {
  const args = ["worktree", "add", "-b", branch, path];
  if (baseCommit !== null) args.push(base!);
  await gitRun(repo, args);
  steps.push(
    baseCommit !== null
      ? `created worktree ${path} on new branch ${branch} at ${base} (${baseCommit})`
      : `created worktree ${path} on new branch ${branch} at the repo HEAD`,
  );
}

// The add's validated input: an absolute path and branch, an optional
// base ref, and the repo the git calls run in.
function validatedAdd(
  raw: unknown,
  here: string | undefined,
): { path: string; branch: string; base?: string; repo: string } {
  const row = asRow(raw);
  const path = String(row.path || "").trim();
  if (!path) throw new Error("worktree_add: path is required");
  if (!path.startsWith("/"))
    throw new Error(`worktree_add: path must be absolute, got "${path}"`);
  const branch = String(row.branch || "").trim();
  if (!branch) throw new Error("worktree_add: branch is required");
  const base =
    row.base === undefined || row.base === null
      ? undefined
      : String(row.base).trim();
  if (base !== undefined && !base)
    throw new Error("worktree_add: base, when given, must be a ref or a sha");
  const repo = String(row.repo || "").trim() || here;
  if (!repo)
    throw new Error(
      "worktree_add: no repo to add to — pass repo, or run from a session with a directory",
    );
  return { path, branch, base, repo };
}

// The branch gate leg (PRJ-576): the branch created here resolved
// through the injected ticket resolver before anything is created.
// Outside the execute's try, so the refusal stays bare-named pre-flight,
// like the base mismatch is.
async function addBranchGate(
  ctx: HostContext,
  owner: string | undefined,
  branch: string,
): Promise<CheckedTicket | undefined> {
  const gate = await branchTicketRefusal(ctx, owner, branch);
  if (gate.gate === "refuse") throw new Error(`worktree_add: ${gate.reason}`);
  return gate.ticket;
}

function makeWorktreeAddTool(
  ctx: HostContext,
  debug: DebugLog,
): ToolDefinition {
  return {
    name: "worktree_add",
    description: `Create a git worktree on a branch and track it. Runs \`git worktree add\` in \`repo\` (this session's directory when omitted): a new branch \`branch\` starting at \`base\` (the repo's HEAD when omitted) is created and checked out at \`path\`; when a local branch named \`branch\` already exists it is checked out instead, and a given \`base\` must then be exactly its tip. The tracking row (worktree_list's source) records the path, branch, head, base, and this session as owner. A branch name is gated the way the dispatch gates one: the deployment's ticket resolver reads the name and rules on the binding under the deployment's own ticket convention before anything is created, and the result carries the checked ticket — absent when no resolver is wired or the lookup could not rule on the branch, which log their consult. Fails named — never silently — when git refuses: a path that already exists, a branch already checked out in another worktree, a base that does not resolve.`,
    input: worktreeAddSchema,
    output: { type: "object", additionalProperties: true },
    execute: (raw, context) => executeAdd(ctx, debug, raw, context),
  };
}

// The add's git sequence, narrated in steps for the failure path: the
// repo resolved, the branch added (existing or new), the row tracked.
async function executeAdd(
  ctx: HostContext,
  debug: DebugLog,
  raw: unknown,
  context: ToolContext | undefined,
): Promise<{ content: string; output: unknown }> {
  const owner = context?.sessionID;
  if (!owner)
    throw new Error("worktree_add: tool context carried no session id");
  const { path, branch, base, repo } = validatedAdd(
    raw,
    ctx.location?.directory,
  );
  const ticket = await addBranchGate(ctx, owner, branch);
  const steps: string[] = [];
  if (ticket) steps.push(ticketGateStep(ticket));
  try {
    // The repo resolves first, so a path that is no repository at
    // all refuses before the branch logic runs — a show-ref failure
    // there would otherwise read as "branch does not exist".
    await gitRun(repo, ["rev-parse", "--git-dir"]);
    steps.push(`resolved the repository at ${repo}`);
    const baseCommit = await resolveBaseCommit(repo, base);
    const exists = await gitRun(repo, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]).then(
      () => true,
      () => false,
    );
    if (exists) {
      await addExistingBranch(repo, path, branch, base, baseCommit, steps);
    } else {
      await addNewBranch(repo, path, branch, base, baseCommit, steps);
    }
    return await addReply(ctx, debug, owner, {
      path,
      branch,
      base,
      baseCommit,
      steps,
      ticket,
    });
  } catch (error) {
    throw failWithSteps("worktree_add", error, steps);
  }
}

// The live state read and the tracking row the add lands, and the
// reply built from them.
async function addReply(
  ctx: HostContext,
  debug: DebugLog,
  owner: string,
  input: {
    path: string;
    branch: string;
    base: string | undefined;
    baseCommit: string | null;
    steps: string[];
    ticket?: CheckedTicket;
  },
): Promise<{ content: string; output: unknown }> {
  const state = await worktreeState(input.path);
  const mainRepo = await mainRepoOf(input.path);
  await trackWorktree(ctx, {
    path: input.path,
    repo: mainRepo,
    branch: state.branch ?? input.branch,
    head: state.head,
    base: input.base ?? null,
    baseCommit: input.baseCommit,
    owner,
    session: null,
  });
  input.steps.push(`tracked the worktree for this session`);
  debug("worktree.added", {
    path: input.path,
    branch: input.branch,
    owner,
  });
  const reply = {
    ok: true,
    path: input.path,
    branch: state.branch ?? input.branch,
    head: state.head,
    base: input.base ?? null,
    repo: mainRepo,
    ...(input.ticket ? { ticket: input.ticket } : {}),
  };
  return { content: JSON.stringify(reply), output: reply };
}

const worktreeRemoveSchema = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description:
        "Absolute path of the worktree to remove. It must be tracked by the director module (worktree_add, or a dispatch that validated it) — the claims that make removal safe live in its row.",
    },
  },
  required: ["path"],
  additionalProperties: false,
};

// The live-session refusal: each session named, and the way out.
function liveRefusal(
  path: string,
  live: {
    sessions: Array<{
      sessionID: string;
      state: string;
      lastTurnEnd: number | null;
    }>;
  },
): Error {
  const named = live.sessions
    .map(
      (session) =>
        `${session.sessionID} (${session.state}${
          session.lastTurnEnd === null ? ", never ended a turn" : ""
        })`,
    )
    .join(", ");
  return new Error(
    `${live.sessions.length} live session${
      live.sessions.length === 1 ? "" : "s"
    } in ${path}: ${named} — steer or wait out the session first; removal never drops a worktree out from under a live session`,
  );
}

// The remove's validated input: an absolute path.
function validatedRemove(raw: unknown): string {
  const path = String(asRow(raw).path || "").trim();
  if (!path) throw new Error("worktree_remove: path is required");
  if (!path.startsWith("/"))
    throw new Error(`worktree_remove: path must be absolute, got "${path}"`);
  return path;
}

// The tracking row the claims live in: a path the module does not track
// is refused.
async function trackedRow(
  ctx: HostContext,
  path: string,
): Promise<WorktreeRow> {
  const key = `${WORKTREE_PREFIX}${encodeURIComponent(path)}`;
  const stored = await ctx.storage.get(key);
  const row = (
    stored && typeof stored === "object" ? stored : null
  ) as WorktreeRow | null;
  if (!row || typeof row.path !== "string" || typeof row.repo !== "string")
    throw new Error(
      `worktree_remove: no tracked worktree at ${path} — the module removes only what it tracks (worktree_add, or a dispatch that validated the worktree), because the claims that make removal safe live in its row`,
    );
  return row;
}

function makeWorktreeRemoveTool(
  ctx: HostContext,
  debug: DebugLog,
): ToolDefinition {
  return {
    name: "worktree_remove",
    description: `Remove a tracked git worktree, claims-safe. Before \`git worktree remove\` runs, the tool checks the claims and refuses with the reason named, never force-dropping silently: uncommitted work in the tree (tracked changes and untracked files both count — commit, stash, or discard first), and any live session in the path (busy, or waiting on a first turn — steer or wait them out first). A path the module does not track is refused: the claims that make removal safe live in the tracking row. The branch survives removal — only the worktree directory goes — and the tracking row is dropped with the worktree. A tracked path whose worktree is already gone from its repo prunes the stale row instead (the result says pruned, not removed).`,
    input: worktreeRemoveSchema,
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const caller = context?.sessionID;
      if (!caller)
        throw new Error("worktree_remove: tool context carried no session id");
      const path = validatedRemove(raw);
      const row = await trackedRow(ctx, path);
      const key = `${WORKTREE_PREFIX}${encodeURIComponent(path)}`;
      const steps: string[] = [];
      try {
        const live = await liveSessionsIn(ctx, path, row);
        if (live.sessions.length) throw liveRefusal(path, live);
        return await removeTracked(
          ctx,
          debug,
          caller,
          row,
          path,
          key,
          steps,
          live.mode,
        );
      } catch (error) {
        throw failWithSteps("worktree_remove", error, steps);
      }
    },
  };
}

// The removal itself, claims already checked: a path whose worktree is
// already gone prunes the stale row instead; uncommitted work refuses;
// otherwise git removes the worktree and the row drops with it.
async function removeTracked(
  ctx: HostContext,
  debug: DebugLog,
  caller: string,
  row: WorktreeRow,
  path: string,
  key: string,
  steps: string[],
  liveMode: "list" | "tracked",
): Promise<{ content: string; output: unknown }> {
  const listing = parseWorktreeList(
    await gitRun(row.repo, ["worktree", "list", "--porcelain"]),
  );
  const liveTree = listing.find((tree) => sameWorktreePath(tree.path, path));
  if (!liveTree) {
    await ctx.storage.remove(key);
    steps.push(`the worktree was already gone from ${row.repo}`);
    debug("worktree.pruned", { path, caller });
    const prunedReply = {
      ok: true,
      pruned: path,
      liveSessionCheck: liveMode,
      note: "no worktree existed at the path; the stale tracking row was dropped",
    };
    return { content: JSON.stringify(prunedReply), output: prunedReply };
  }
  const status = await gitRun(path, ["status", "--porcelain"]);
  if (status !== "") {
    const count = status.split("\n").length;
    throw new Error(
      `${path} carries uncommitted work — ${count} ${
        count === 1 ? "entry" : "entries"
      } in git status (tracked changes and untracked files both count). Commit, stash, or discard first; removal never discards silently`,
    );
  }
  await gitRun(row.repo, ["worktree", "remove", path]);
  steps.push(`removed the worktree at ${path}`);
  await ctx.storage.remove(key);
  steps.push("dropped the tracking row");
  debug("worktree.removed", { path, caller });
  const reply = {
    ok: true,
    removed: path,
    branch: liveTree.branch,
    head: liveTree.head,
    liveSessionCheck: liveMode,
  };
  return { content: JSON.stringify(reply), output: reply };
}

const worktreeListSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

// The listing for the row's repo, memoized across the rows of this one
// read: one git call per repo.
async function listingFor(
  row: WorktreeRow,
  listings: Map<
    string,
    Array<{ path: string; head: string | null; branch: string | null }>
  >,
): Promise<
  Array<{ path: string; head: string | null; branch: string | null }>
> {
  if (!listings.has(row.repo))
    listings.set(
      row.repo,
      parseWorktreeList(
        await gitRun(row.repo, ["worktree", "list", "--porcelain"]),
      ),
    );
  return listings.get(row.repo)!;
}

// The tree-present branch of the live read: the dirty status, and the
// base-grounded checks when the row carries a base. The error channel
// carries the status failure or the unresolvable base, whichever the
// row's own evidence leaves.
async function liveFromTree(
  row: WorktreeRow,
  tree: { path: string; head: string | null; branch: string | null },
  baseTips: Map<string, string | null>,
): Promise<{
  dirty: boolean | null;
  upToDate: boolean | null;
  merged: boolean | null;
  stale: boolean | null;
  error?: string;
}> {
  let error: string | undefined;
  let dirty: boolean | null;
  try {
    dirty = (await gitRun(row.path, ["status", "--porcelain"])) !== "";
  } catch (statusError) {
    dirty = null;
    error =
      statusError instanceof Error ? statusError.message : String(statusError);
  }
  if (row.base) {
    const base = await baseChecks(row, tree, baseTips, error);
    return {
      dirty,
      upToDate: base.upToDate,
      merged: base.merged,
      stale: base.stale,
      error: base.error ?? error,
    };
  }
  return { dirty, upToDate: null, merged: null, stale: null, error };
}

type LiveState = {
  state: string;
  branch: string | null;
  head: string | null;
  dirty: boolean | null;
  upToDate: boolean | null;
  merged: boolean | null;
  stale: boolean | null;
};

// The live git checks one tracked row answers, from the memoized
// listing and the memoized base tips: dirty, upToDate, merged, stale —
// each null when the tree is gone or the base no longer resolves, with
// the why on the error channel.
async function liveChecks(
  row: WorktreeRow,
  listings: Map<
    string,
    Array<{ path: string; head: string | null; branch: string | null }>
  >,
  baseTips: Map<string, string | null>,
): Promise<LiveState & { error?: string }> {
  const live: LiveState = {
    state: "missing",
    branch: null,
    head: null,
    dirty: null,
    upToDate: null,
    merged: null,
    stale: null,
  };
  let error: string | undefined;
  try {
    const tree = (await listingFor(row, listings)).find(
      (found) => found.path === row.path,
    );
    if (!tree) {
      error = `no worktree at ${row.path} in ${row.repo} anymore`;
    } else {
      live.state = "live";
      live.branch = tree.branch;
      live.head = tree.head;
      const checks = await liveFromTree(row, tree, baseTips);
      live.dirty = checks.dirty;
      live.upToDate = checks.upToDate;
      live.merged = checks.merged;
      live.stale = checks.stale;
      error = checks.error;
    }
  } catch (liveError) {
    error = liveError instanceof Error ? liveError.message : String(liveError);
  }
  return { ...live, ...(error ? { error } : {}) };
}

// The base-grounded checks: the base tip re-resolves against the live
// tree (memoized per repo and ref), then the branch (or detached head)
// is an ancestor of that tip when merged, and strictly behind it when
// stale. An unresolvable base reads as an error, never as a check; the
// error keeps a status error already recorded rather than replacing it.
async function baseChecks(
  row: WorktreeRow,
  tree: { path: string; head: string | null; branch: string | null },
  baseTips: Map<string, string | null>,
  priorError: string | undefined,
): Promise<{
  upToDate: boolean | null;
  merged: boolean | null;
  stale: boolean | null;
  error?: string;
}> {
  const tipKey = `${row.repo}\u0000${row.base}`;
  if (!baseTips.has(tipKey))
    baseTips.set(
      tipKey,
      await gitRun(row.repo, [
        "rev-parse",
        "--verify",
        `${row.base}^{commit}`,
      ]).catch(() => null),
    );
  const tip = baseTips.get(tipKey);
  if (!tip)
    return {
      upToDate: null,
      merged: null,
      stale: null,
      error:
        priorError ??
        `base ${row.base} does not resolve in ${row.repo} anymore`,
    };
  const upToDate = tree.head === tip;
  const subject = (tree.branch ?? tree.head)!;
  const isAncestor = (from: string) =>
    gitRun(row.repo, ["merge-base", "--is-ancestor", from, tip]).then(
      () => true,
      () => false,
    );
  const merged = await isAncestor(subject);
  const stale = !upToDate && (await isAncestor(tree.head!));
  return { upToDate, merged, stale };
}

function makeWorktreeListTool(
  ctx: HostContext,
  debug: DebugLog,
): ToolDefinition {
  return {
    name: "worktree_list",
    description: `Read the tracked worktrees with their live git state, whole in one call: per worktree, its path, repo, branch and head as they are now, the base it was checked against and that base's recorded commit, the owning session, the worker session living in it (when a validated dispatch named one), and the checks that answer the lifecycle questions — dirty (uncommitted work in the tree), upToDate (head is exactly at the base ref's current tip), merged (the branch, or a detached head, is an ancestor of that tip), stale (the head sits strictly behind that tip). A worktree no longer present in its repo reads state "missing" with the git-derived checks null and an error naming why. Worktrees added without a base carry null for the base checks: the checks answer only what a base can ground. Sorted newest-tracked first; a scan that cannot exhaust fails named instead of composing from a partial set.`,
    input: worktreeListSchema,
    output: { type: "object", additionalProperties: true },
    execute: (raw, context) => executeList(ctx, debug, raw, context),
  };
}

// The tracked rows, newest first. A scan that cannot exhaust fails
// named instead of composing from a partial set; an unreadable row is
// skipped named.
async function trackedRows(ctx: HostContext): Promise<WorktreeRow[]> {
  const scan = await scanEveryRow(ctx.storage, WORKTREE_PREFIX);
  const rows: WorktreeRow[] = [];
  for (const entry of scan) {
    const row = decodeWorktreeRow(entry);
    if (row) rows.push(row);
    else
      console.error(
        `[director] worktree_list: skipping unreadable row ${entry.key}`,
      );
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return rows;
}

// One tracked row's rendered entry: the row's own fields beside the
// live checks, the error named when the read left one.
function rowEntry(
  row: WorktreeRow,
  checks: Awaited<ReturnType<typeof liveChecks>>,
): Record<string, unknown> {
  return {
    path: row.path,
    repo: row.repo,
    branch: checks.branch,
    head: checks.head,
    base: row.base ?? null,
    baseCommit: row.baseCommit ?? null,
    owner: row.owner,
    session: row.session ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
    state: checks.state,
    dirty: checks.dirty,
    upToDate: checks.upToDate,
    merged: checks.merged,
    stale: checks.stale,
    ...(checks.error ? { error: checks.error } : {}),
  };
}

async function executeList(
  ctx: HostContext,
  debug: DebugLog,
  raw: unknown,
  context: ToolContext | undefined,
): Promise<{ content: string; output: unknown }> {
  const caller = context?.sessionID;
  if (!caller)
    throw new Error("worktree_list: tool context carried no session id");
  if (
    raw !== undefined &&
    raw !== null &&
    typeof raw === "object" &&
    Object.keys(raw).length > 0
  )
    throw new Error(
      "worktree_list: takes no arguments — the tracked set renders whole",
    );
  const rows = await trackedRows(ctx);
  // One git call per question per repo, memoized across the rows of
  // this one read: the listing per repo, a base ref's tip per
  // (repo, base).
  const listings = new Map<
    string,
    Array<{ path: string; head: string | null; branch: string | null }>
  >();
  const baseTips = new Map<string, string | null>();
  const worktrees: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const checks = await liveChecks(row, listings, baseTips);
    worktrees.push(rowEntry(row, checks));
  }
  debug("worktree.listed", { caller, worktrees: worktrees.length });
  const reply = {
    ok: true,
    worktrees,
    count: worktrees.length,
  };
  return { content: JSON.stringify(reply), output: reply };
}

// The three lifecycle tools share the git helpers and the tracking row.
export function makeWorktreeTools(
  ctx: HostContext,
  debug: DebugLog,
): { add: ToolDefinition; remove: ToolDefinition; list: ToolDefinition } {
  return {
    add: makeWorktreeAddTool(ctx, debug),
    remove: makeWorktreeRemoveTool(ctx, debug),
    list: makeWorktreeListTool(ctx, debug),
  };
}
