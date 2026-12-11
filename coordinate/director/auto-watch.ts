// The dispatch's auto-watch (PRJ-581). The worktree's branch watch (the
// mail-watcher's register shape the orchestrate flow uses while a pull
// request does not exist yet: kind "branch", repo as owner/name, ref the
// branch name) is registered by the dispatch itself, so a pushed head's
// CI verdict mails the coordinator unasked instead of sitting unwatched
// (PRJ-580's class). An origin on GitHub registers the watcher's
// "github-branch" kind instead, in the same shape. Which other origins
// get the Forgejo branch watch turns on the `forgejoHosts` plugin
// option, the hosts the watcher's Forgejo source serves: with it set,
// only a listed host does and every other host degrades named; without
// it the director cannot tell a Forgejo host from any other, so only
// gitlab.com and bitbucket.org degrade and every remaining host is taken
// as the watcher's Forgejo. The watcher tools are reached the way
// the ticket gate reaches Linear's: through the host's tool registry, looked up per
// call (MCP tools register lazily as their servers connect), then called
// directly — the mail-watcher's own tools.ts defines the surface.
// The reply's registered shapes stay apart the way the watcher family's
// own register replies do (watch/mail-watcher's tools.ts): a fresh watch
// and a self-owned re-register carry `existing`; a watch another session
// already owns carries `claimed` and that session's id — its verdict
// rides mail to the claimer, not to the dispatching director, so the
// two never collapse into one shape.

import { gitRun } from "./worktree.ts";
import type { HostContext, ToolContext, ToolDefinition } from "./types.ts";
import type { DebugLog } from "./debug.ts";

type WatchKind = "branch" | "github-branch";

// The pr-reviews leg's reply: the branch's open pull request resolved
// from the watcher's projection and its review watch registered, or
// the named reason it was not — a gap that never fails the dispatch.
// The registered replies carry the base sha the board named for the PR
// when it named one: the field the base-move wake (DV-665) watches,
// read at registration so the dispatch names the base the PR sits on.
export type PrReviewsWatch =
  | {
      registered: true;
      id: string;
      pr: number;
      base?: string;
      claimed: true;
      claimedBy: string;
    }
  | {
      registered: true;
      id: string;
      pr: number;
      base?: string;
      claimed: false;
      existing: boolean;
    }
  | {
      registered: false;
      reason: string;
      // The designed not-yet degrades (no open pull request yet, a
      // stale row): the next dispatch re-resolves them, so they ride
      // the debug surface, never the degrade's error line.
      designed?: boolean;
    };

// The branch watch's own reply: what the register call shaped.
type WatchCore =
  | {
      registered: true;
      id: string;
      kind: WatchKind;
      repo: string;
      branch: string;
      claimed: true;
      claimedBy: string;
    }
  | {
      registered: true;
      id: string;
      kind: WatchKind;
      repo: string;
      branch: string;
      claimed: false;
      existing: boolean;
    }
  | {
      registered: false;
      reason: string;
      // The designed skip (the branch has no upstream): the next dispatch
      // re-probes it, so it rides the debug surface, never the degrade's
      // error line.
      designed?: boolean;
    };

// The leg's full reply: a registered branch watch carries its
// pr-reviews leg's outcome beside it; a degraded one is the core.
export type WatchReply =
  | (Extract<WatchCore, { registered: true }> & {
      prReviews: PrReviewsWatch;
    })
  | Extract<WatchCore, { registered: false }>;

// A thrown error's own text, the shape every leg's degrade carries.
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// The registry spelling of the watcher family's register tool: the
// mail-watcher registers it under its plain name, and a namespaced
// spelling (an MCP server key prefix) survives the suffix match, the way
// the ticket gate's Linear lookup matches.
const WATCHER_REGISTER = /(^|_)watcher_register$/i;

// The projection's tool: the branch's open pull request resolves from
// its board, the same suffix-match rule.
const WATCHER_STATE = /(^|_)forgejo_state$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// What the registry read returned. The unresolved shapes are kept apart
// so each reports itself as what it is, never as a deployment choice —
// the same shapes the branch gate (PRJ-576) keeps apart: `absent` is the
// genuine no-watcher-family case, `no-list` a host without a registry
// read at all, `list-failed` a throwing read, `malformed-list` a read
// that came back non-array.
type RegistryRead =
  | { state: "resolved"; tool: ToolDefinition }
  | { state: "absent" }
  | { state: "no-list" }
  | { state: "list-failed"; reason: string }
  | { state: "malformed-list" };

async function watcherToolOf(
  ctx: HostContext,
  pattern: RegExp,
): Promise<RegistryRead> {
  if (typeof (ctx.tool as { list?: unknown } | undefined)?.list !== "function")
    return { state: "no-list" };
  let list: ToolDefinition[];
  try {
    list = await (ctx.tool as { list: () => Promise<ToolDefinition[]> }).list();
  } catch (error) {
    return {
      state: "list-failed",
      reason: String((error as Error)?.message ?? error),
    };
  }
  if (!Array.isArray(list)) return { state: "malformed-list" };
  const tool = list.find((tool) => pattern.test(String(tool?.name ?? "")));
  return tool ? { state: "resolved", tool } : { state: "absent" };
}

// The structured half of a registry tool's reply: the declared output
// when the tool carries one, else the JSON its content text holds.
function replyObjectOf(
  result: { output?: unknown; content?: unknown } | undefined | null,
): Record<string, unknown> | undefined {
  if (isRecord(result?.output)) return result.output;
  const text = typeof result?.content === "string" ? result.content : "";
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// The host and owner/name a remote URL names, or undefined when the URL
// is not a remote URL at all (a local path names no forge repo).
// Handled: the scp-like spelling (git@host:owner/name) and any scheme
// (https://host/owner/name, ssh://git@host:22/owner/name), with a
// trailing .git. The host is read lowercase without a user or a port.
// The owner and the name hold only letters, digits, -, _, and . (the
// characters GitHub and Forgejo allow), so a URL carrying a query, a
// fragment, or anything else past the name keys no repo.
function remoteOf(url: string): { host: string; slug: string } | undefined {
  const text = url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(text);
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(text);
  // A local path names no forge repo: a file:// origin's tail is a
  // filesystem path, and a slug derived from it would register a watch
  // no forge can key — so file:// returns nothing and the watch
  // degrades, exactly as a remote-less directory does.
  if (scheme && /^file$/i.test(scheme[1])) return undefined;
  const tail = scp ? scp[2] : scheme ? scheme[2] : undefined;
  if (tail === undefined) return undefined;
  const host = scp
    ? scp[1]
    : tail
        .split("/")[0]
        .replace(/^[^@]*@/, "")
        .replace(/:\d*$/, "");
  const segments = tail.split("/").filter(Boolean);
  if (segments.length < 2) return undefined;
  const [owner, name] = segments.slice(-2);
  // The slug reads lowercase. Both forges' repo paths resolve
  // case-insensitively (a mixed-case GET answers 200, no redirect), so
  // the fold is not an API requirement on either side — it is
  // consistency: the watcher's Forgejo board carries its rows
  // owner/name lowercase, the watcher family's own claim matching is
  // exact-equality, and a mixed-case origin would key a watch no board
  // row or claim group matches.
  return isSlugPart(owner) && isSlugPart(name)
    ? {
        host: host.toLowerCase(),
        slug: `${owner.toLowerCase()}/${name.toLowerCase()}`,
      }
    : undefined;
}

const isSlugPart = (part: string | undefined): boolean =>
  !!part && /^[A-Za-z0-9_.-]+$/.test(part) && !/^\.+$/.test(part);

// GitHub's own git hosts: an origin here watches through the watcher's
// GitHub source.
const GITHUB_HOSTS = new Set([
  "github.com",
  "www.github.com",
  "ssh.github.com",
]);
// Hosted services that are never a Forgejo host: a Forgejo branch watch
// keyed there would poll a repo the watcher's Forgejo does not hold.
const UNWATCHED_HOSTS = new Set(["gitlab.com", "bitbucket.org"]);

// The `forgejoHosts` option, lowercased to match remoteOf's host;
// undefined when the option is not a list, which keeps the unset mode.
function forgejoHostsOf(ctx: HostContext): Set<string> | undefined {
  const hosts = ctx.options?.forgejoHosts;
  if (!Array.isArray(hosts)) return undefined;
  return new Set(
    hosts
      .filter((host): host is string => typeof host === "string")
      .map((host) => host.trim().toLowerCase()),
  );
}

// The upstream probe (the auto-watch leak's dispatch half): a branch the
// origin remote does not have — a local-only branch, a review-pr branch
// never pushed — cannot have CI or reviews, so its auto-watch is noise by
// construction (the accreted registry that exhausted the token's hourly
// quota, 2026-12-09). One ls-remote against the origin answers it: a
// non-empty answer names the branch present, an empty answer names it
// absent (the ref match is exact — refs/heads/<branch>, never a tag's).
// A probe that cannot run (an unreachable remote, an auth refusal) says
// nothing either way: the register proceeds — the forge register's own
// probe and the sources' branch dissolves carry the absent case from
// here — and the next dispatch probes again. The unread answer rides
// the debug surface with the failure's text, so a remote that fails
// every dispatch is diagnosable rather than silent. GIT_TERMINAL_PROMPT
// is off for the probe: a remote that wants credentials must fail fast
// (the unread path), not hang the dispatch to the full timeout waiting
// for a prompt nobody can answer. The probe runs before the
// repo resolution: the absence answer is the branch's, not the repo's.
const upstreamProbeOf = async (
  directory: string,
  branch: string,
  debug: DebugLog,
): Promise<"present" | "absent" | "unread"> => {
  try {
    const answer = await gitRun(
      directory,
      ["ls-remote", "origin", `refs/heads/${branch}`],
      10_000,
      { GIT_TERMINAL_PROMPT: "0" },
    );
    return answer.trim() === "" ? "absent" : "present";
  } catch (error) {
    debug("watch.upstream.unread", {
      branch,
      directory,
      error: errorText(error),
    });
    return "unread";
  }
};

// The designed skip: the branch has no upstream — no watch YET. The
// reply carries the designed flag, so the dispatch's watch leg rides the
// debug surface with it, never the degrade's error line, and the reason
// names the remedy: the slice branch's first push registers the watch
// (orchestrate's publication step), so a head exists exactly when a
// watch can watch it and nothing ever polls a branch the remote does
// not have.
const upstreamSkipOf = async (
  directory: string,
  branch: string,
  sessionID: string,
  debug: DebugLog,
): Promise<Extract<WatchCore, { registered: false }> | null> => {
  if ((await upstreamProbeOf(directory, branch, debug)) !== "absent")
    return null;
  debug("watch.upstream.absent", { session: sessionID, branch, directory });
  return {
    registered: false,
    reason: `branch ${branch} is absent on the origin remote — no watch was registered yet, and the slice proceeds without one; the branch's first push registers the watch, so a head exists exactly when a watch can watch it`,
    designed: true,
  };
};

// The auto-watch leg itself. Every gap degrades named — the watcher
// family is not enrolled on every host's daemon — and the leg never
// throws: the watch rides mail, the dispatch's work does not. Exported
// for the tests: the branchHint short-circuit (a hint rides verbatim,
// without consulting HEAD) is a direct call's assertion.
export async function autoWatchBranch(
  ctx: HostContext,
  sessionID: string,
  directory: string,
  branchHint: string | undefined,
  context: ToolContext | undefined,
  debug: DebugLog,
): Promise<WatchReply> {
  try {
    return await watchLegOf(
      ctx,
      sessionID,
      directory,
      branchHint,
      context,
      debug,
    );
  } catch (error) {
    return {
      registered: false,
      reason: `the auto-watch leg failed: ${errorText(error)}`,
    };
  }
}

// The leg's body: the tool lookup, the branch and repo reads, the
// upstream probe's skip, the register, and the pr-reviews leg beside it.
async function watchLegOf(
  ctx: HostContext,
  sessionID: string,
  directory: string,
  branchHint: string | undefined,
  context: ToolContext | undefined,
  debug: DebugLog,
): Promise<WatchReply> {
  const read = await watcherToolOf(ctx, WATCHER_REGISTER);
  if (read.state !== "resolved") return unresolvedWatch(read);
  const branch = await watchBranchOf(directory, branchHint);
  if ("reason" in branch) return branch;
  const skip = await upstreamSkipOf(directory, branch.branch, sessionID, debug);
  if (skip) return skip;
  const repo = await watchRepoOf(directory, forgejoHostsOf(ctx));
  if ("reason" in repo) return repo;
  const watch = await registerWatch(
    read.tool,
    sessionID,
    branch.branch,
    repo,
    context,
    debug,
  );
  if (!watch.registered) return watch;
  // The branch watch landed: the pr-reviews leg resolves the branch's
  // open pull request from the projection and watches its reviews —
  // a review on it wakes this session as mail, not just the head's CI
  // verdicts. A gap here degrades named inside the reply.
  const prReviews = await registerPrReviews(
    ctx,
    read.tool,
    sessionID,
    repo.repo,
    branch.branch,
    watch.kind,
    context,
    debug,
  );
  return { ...watch, prReviews };
}

// The registry read's unresolved shapes, each reporting itself as what it
// is, never as a deployment choice.
function unresolvedWatch(
  read: Exclude<RegistryRead, { state: "resolved" }>,
): Extract<WatchCore, { registered: false }> {
  switch (read.state) {
    case "absent":
      return {
        registered: false,
        reason:
          "no watcher_register tool on this host (looked for a tool named *watcher_register) — the mail-watcher family is not enrolled on this deployment",
      };
    case "no-list":
      return {
        registered: false,
        reason:
          "the host exposes no tool registry list, so no watcher tool can be looked up",
      };
    case "list-failed":
      return {
        registered: false,
        reason: `the tool registry read failed: ${read.reason}`,
      };
    default:
      return {
        registered: false,
        reason: "the tool registry read returned no list of tools",
      };
  }
}

// The branch the watch keys on: the validated worktree's branch when the
// base preflight read it, else the worktree's HEAD, degraded when the
// ref is unreadable or detached.
async function watchBranchOf(
  directory: string,
  branchHint: string | undefined,
): Promise<{ branch: string } | { registered: false; reason: string }> {
  if (branchHint) return { branch: branchHint };
  let ref: string;
  try {
    ref = await gitRun(directory, ["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch (error) {
    return {
      registered: false,
      reason: `the worktree's branch is unreadable: ${errorText(error)}`,
    };
  }
  const branch = ref === "HEAD" ? null : ref;
  if (!branch)
    return {
      registered: false,
      reason: `worktree ${directory} has a detached HEAD — no branch to watch`,
    };
  return { branch };
}

// The repo the watch keys on and the kind that watches it: the origin
// remote's owner/name, a github-branch watch on a GitHub origin and the
// Forgejo branch watch otherwise, degraded when the remote is
// unreadable, names no repo, or sits on a host neither source serves.
async function watchRepoOf(
  directory: string,
  forgejoHosts: Set<string> | undefined,
): Promise<
  { repo: string; kind: WatchKind } | { registered: false; reason: string }
> {
  let remote: { host: string; slug: string } | undefined;
  try {
    remote = remoteOf(await gitRun(directory, ["remote", "get-url", "origin"]));
  } catch (error) {
    return {
      registered: false,
      reason: `the worktree's origin remote is unreadable: ${errorText(error)}`,
    };
  }
  if (!remote)
    return {
      registered: false,
      reason:
        "the worktree's origin remote does not name an owner/name repo the watcher can key",
    };
  if (GITHUB_HOSTS.has(remote.host))
    return { repo: remote.slug, kind: "github-branch" };
  if (UNWATCHED_HOSTS.has(remote.host))
    return {
      registered: false,
      reason: `the worktree's origin remote is on ${remote.host}, which neither the Forgejo source nor the GitHub source watches`,
    };
  if (forgejoHosts && !forgejoHosts.has(remote.host))
    return {
      registered: false,
      reason: `the worktree's origin remote is on ${remote.host}, which is not GitHub and not in the director's forgejoHosts list`,
    };
  return { repo: remote.slug, kind: "branch" };
}

// The register call and its reply shaping: a claimed watch (another
// session owns it — its verdict rides mail to the claimer) and a
// self-owned one (fresh or re-registered) stay apart, the way the
// watcher family's own register replies do.
async function registerWatch(
  registerTool: ToolDefinition,
  sessionID: string,
  branch: string,
  target: { repo: string; kind: WatchKind },
  context: ToolContext | undefined,
  debug: DebugLog,
): Promise<WatchCore> {
  const { repo, kind } = target;
  let result: { output?: unknown; content?: unknown };
  try {
    result = await registerTool.execute(
      {
        kind,
        repo,
        ref: branch,
        note: `auto: dispatch ${sessionID}`.slice(0, 200),
      },
      context,
    );
  } catch (error) {
    return {
      registered: false,
      reason: `watcher_register failed: ${errorText(error)}`,
    };
  }
  return watchReplyOf(result, { sessionID, repo, branch, kind }, debug);
}

// The dispatch's auto-watch leg (PRJ-581): the watcher family registers
// the worktree branch's watch, so the head's CI verdicts mail this
// session unasked. A named degrade never fails the dispatch; the
// degrade is the deployment-side residual (the watcher family may not
// be enrolled on every host's daemon). The leg's narration lives beside
// the reply types it narrates.
export async function dispatchWatchLeg(
  ctx: HostContext,
  debug: DebugLog,
  context: ToolContext | undefined,
  steps: string[],
  io: { sessionID: string; directory: string; branch: string | undefined },
): Promise<WatchReply> {
  const watch = await autoWatchBranch(
    ctx,
    io.sessionID,
    io.directory,
    io.branch,
    context,
    debug,
  );
  if (watch.registered) {
    steps.push(
      `${io.sessionID} watched: ${watch.kind} ${watch.repo}@${watch.branch} (watch ${watch.id}${watch.claimed ? `, claimed by ${watch.claimedBy}` : watch.existing ? ", self-owned" : ""})${watch.prReviews.registered ? `, reviews watch ${watch.prReviews.id} on pr ${watch.prReviews.pr}${watch.prReviews.base ? ` (base ${watch.prReviews.base})` : ""}` : ""}`,
    );
    if (!watch.prReviews.registered) {
      // The designed not-yet degrades (no open pull request yet, a
      // stale row) are the leg's common path — the next dispatch
      // re-resolves them — so they ride the debug surface, and the
      // genuine degrades keep the error line.
      if (watch.prReviews.designed)
        debug("watch.prReviews.not-yet", {
          session: io.sessionID,
          reason: watch.prReviews.reason,
        });
      else
        console.error(
          `[director] dispatch auto-watch pr-reviews degraded for ${io.sessionID}: ${watch.prReviews.reason}`,
        );
    }
  } else if (watch.designed) {
    debug("watch.auto.skipped", {
      session: io.sessionID,
      reason: watch.reason,
    });
  } else
    console.error(
      `[director] dispatch auto-watch degraded for ${io.sessionID}: ${watch.reason}`,
    );
  return watch;
}

// The pr-reviews leg (DV-659): the branch's open pull request, resolved
// from the watcher's projection (the forgejo_state tool's board — the
// credential-free mirror, never a session-side forge read), then a
// pr-reviews watch registered on it, so a review landing on the
// branch's pull request wakes this session as mail, not just the head's
// CI verdicts. Every gap degrades named — no open pull request yet is
// the common and honest one (the branch watch exists for exactly that
// stretch, before the pull request exists) — and the leg never fails
// the dispatch.
async function registerPrReviews(
  ctx: HostContext,
  registerTool: ToolDefinition,
  sessionID: string,
  repo: string,
  branch: string,
  kind: WatchKind,
  context: ToolContext | undefined,
  debug: DebugLog,
): Promise<PrReviewsWatch> {
  if (kind === "github-branch") {
    return {
      registered: false,
      reason:
        "the branch's open pull request is not resolved for a github-branch watch — the forgejo_state projection serves Forgejo repos only",
    };
  }
  const stateRead = await watcherToolOf(ctx, WATCHER_STATE);
  if (stateRead.state !== "resolved") {
    return {
      registered: false,
      reason: `the branch's open pull request is not resolved: ${
        stateRead.state === "absent"
          ? "no forgejo_state tool on this host (looked for a tool named *forgejo_state)"
          : unresolvedWatch(stateRead).reason
      }`,
    };
  }
  const resolved = await openPrOf(
    stateRead.tool,
    repo,
    branch,
    context,
    rowStaleMsOf(ctx),
  );
  if ("reason" in resolved) return resolved;
  return registerPrWatch(
    registerTool,
    sessionID,
    repo,
    resolved.pr,
    resolved.base,
    context,
    debug,
  );
}

// The branch's open pull request, from the projection's board: the open
// rows matched on the head ref the mirror carries — the PR's head
// branch name — the field the projection's head_ref column serves.
// Every gap names itself: an unavailable board, a board with no open
// row for the branch (the not-yet-pulled case — a pull request born
// later is the next dispatch's re-resolution), an ambiguous one, and a
// stale one (below).

// The matched row's staleness bound: three poll cadences. The cadence
// is a two-knob design, stated plainly: the watcher daemon's cadence
// is its own `pollSeconds` (watch/mail-watcher/forgejo/config.ts, the
// daemon's config block); this bound reads the director's own
// `watcherPollSeconds` option (PluginOptions, README's Configure) — a
// second knob a deployment that widens the watcher's cadence sets with
// it, defaulting to the watcher's 30s when unset. A deployment that
// sets only the daemon's side keeps the 30s default bound, and a
// slower daemon than that degrades every dispatch as stale — the
// option's documented job is to ride the same value. The parse agrees
// with the knob it mirrors (pollMsOf): a positive number, quoted or
// bare, and a named throw on what the daemon's would refuse — a
// silently-ignored value would degrade every dispatch as stale with no
// line saying why.
const rowStaleMsOf = (ctx: HostContext): number => {
  const raw = ctx.options?.watcherPollSeconds;
  let seconds = 30;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(
        `[director] watcherPollSeconds must be a positive number (got ${JSON.stringify(raw)})`,
      );
    }
    seconds = parsed;
  }
  return 3 * seconds * 1000;
};

// The board the projection tool answers: the fetch and its two
// refusals (a call that failed, a board that is not one or says the
// projection is unavailable), each named.
async function boardOf(
  stateTool: ToolDefinition,
  repo: string,
  context: ToolContext | undefined,
): Promise<
  { board: Record<string, unknown> } | { registered: false; reason: string }
> {
  let board: Record<string, unknown> | undefined;
  try {
    board = replyObjectOf(await stateTool.execute({ repo }, context));
  } catch (error) {
    return {
      registered: false,
      reason: `the branch's open pull request is not resolved: forgejo_state failed: ${errorText(error)}`,
    };
  }
  if (!board) {
    return {
      registered: false,
      reason:
        "the branch's open pull request is not resolved: forgejo_state answered no board",
    };
  }
  if (board.ok === false) {
    return {
      registered: false,
      reason: `the branch's open pull request is not resolved: ${
        typeof board.error === "string"
          ? board.error
          : "the projection is unavailable"
      }`,
    };
  }
  return { board };
}

// The matched row's staleness verdict: the row's syncedAt against the
// bound, the reason line named when it is past it (a row the pass has
// stopped refreshing may name a pull request that has closed since — a
// watch registered against it cannot wake).
function staleRowReasonOf(
  row: Record<string, unknown>,
  repo: string,
  boundMs: number,
): string | undefined {
  const stamped =
    typeof row.syncedAt === "string" ? Date.parse(row.syncedAt) : NaN;
  if (Number.isFinite(stamped) && Date.now() - stamped <= boundMs) {
    return undefined;
  }
  return `the board's row for pr ${row.pr} on ${repo} is stale (last synced ${
    Number.isFinite(stamped) ? new Date(stamped).toISOString() : "never"
  }, bound ${Math.round(boundMs / 1000)}s); the next dispatch on this branch re-resolves`;
}

async function openPrOf(
  stateTool: ToolDefinition,
  repo: string,
  branch: string,
  context: ToolContext | undefined,
  rowStaleMs: number,
): Promise<
  | { pr: number; base?: string }
  | { registered: false; reason: string; designed?: boolean }
> {
  const fetched = await boardOf(stateTool, repo, context);
  if ("registered" in fetched) return fetched;
  const open = (
    Array.isArray(fetched.board.prs) ? fetched.board.prs.filter(isRecord) : []
  ).filter((row) => row.state === "open" && typeof row.pr === "number");
  const matches = open.filter((row) => row.headRef === branch);
  if (matches.length === 0) {
    return {
      registered: false,
      reason: `no open pull request for branch ${branch} on ${repo} in the projection's board (${open.length} open ${open.length === 1 ? "row" : "rows"}${open.length === 0 ? " — the repo may not have synced yet" : ""}); a pull request born later is the next dispatch's re-resolution`,
      designed: true,
    };
  }
  if (matches.length > 1) {
    return {
      registered: false,
      reason: `branch ${branch} on ${repo} matches ${matches.length} open pull requests in the projection's board (${matches.map((row) => row.pr).join(", ")}) — ambiguous, no pr-reviews watch`,
    };
  }
  const matched = matches[0];
  const stale = staleRowReasonOf(matched, repo, rowStaleMs);
  if (stale) return { registered: false, reason: stale, designed: true };
  return {
    pr: matched.pr as number,
    base: typeof matched.baseSha === "string" ? matched.baseSha : undefined,
  };
}

// The pr-reviews watch registered on the resolved pull request, the
// register reply shaped like the branch watch's own (a claimed watch —
// another session owns it — stays apart from a self-owned one). The
// board's base sha rides the reply when the row named one.
async function registerPrWatch(
  registerTool: ToolDefinition,
  sessionID: string,
  repo: string,
  pr: number,
  base: string | undefined,
  context: ToolContext | undefined,
  debug: DebugLog,
): Promise<PrReviewsWatch> {
  let result: { output?: unknown; content?: unknown };
  try {
    result = await registerTool.execute(
      {
        kind: "pr-reviews",
        repo,
        ref: String(pr),
        note: `auto: dispatch ${sessionID}`.slice(0, 200),
      },
      context,
    );
  } catch (error) {
    return {
      registered: false,
      reason: `watcher_register failed for the pr-reviews watch on pr ${pr}: ${errorText(error)}`,
    };
  }
  const reply = prWatchReplyOf(result, { sessionID, repo, pr }, debug);
  if (reply.registered && base !== undefined) return { ...reply, base };
  return reply;
}

// One shaper for both watches' register replies (the branch watch's
// and the pr-reviews watch's — they cannot drift): a watch id from the
// structured half, then a claimed watch (another session owns it — its
// verdict rides mail to the claimer) or a self-owned one (fresh or
// re-registered), kept apart the way the watcher family's own register
// replies render them — the claimed reply carries who it went to and
// never an existing stamp the family's claimed reply does not state;
// the self-owned one carries the stamp. The caller spreads its own
// identity fields (the branch watch's kind and branch, the pr-reviews
// watch's pr) and labels its own no-id message.
type RegisterVerdict =
  | { id: string; claimed: true; claimedBy: string }
  | { id: string; claimed: false; existing: boolean }
  | { reason: string };

function registerVerdictOf(
  result: { output?: unknown; content?: unknown } | undefined | null,
  debugAttrs: (id: string) => Record<string, unknown>,
  debug: DebugLog,
  label = "",
): RegisterVerdict {
  const reply = replyObjectOf(result);
  const id = typeof reply?.id === "string" ? reply.id : undefined;
  if (!id)
    return {
      reason: `watcher_register returned no watch id${label ? ` ${label}` : ""}: ${JSON.stringify(result ?? null).slice(0, 200)}`,
    };
  debug("watch.registered", debugAttrs(id));
  const claimedBy =
    typeof reply?.claimedBy === "string" && reply.claimedBy
      ? reply.claimedBy
      : undefined;
  if (claimedBy) return { id, claimed: true, claimedBy };
  return { id, claimed: false, existing: reply?.existing === true };
}

// The pr-reviews watch's reply: the shared register verdict, the
// pr-reviews identity spread on.
function prWatchReplyOf(
  result: { output?: unknown; content?: unknown } | undefined | null,
  keyed: { sessionID: string; repo: string; pr: number },
  debug: DebugLog,
): PrReviewsWatch {
  const verdict = registerVerdictOf(
    result,
    (id) => ({
      session: keyed.sessionID,
      watch: id,
      kind: "pr-reviews",
      repo: keyed.repo,
      pr: keyed.pr,
    }),
    debug,
    `for the pr-reviews watch on pr ${keyed.pr}`,
  );
  if ("reason" in verdict) return { registered: false, reason: verdict.reason };
  if (verdict.claimed)
    return {
      registered: true,
      id: verdict.id,
      pr: keyed.pr,
      claimed: true,
      claimedBy: verdict.claimedBy,
    };
  return {
    registered: true,
    id: verdict.id,
    pr: keyed.pr,
    claimed: false,
    existing: verdict.existing,
  };
}

// The branch watch's reply: the shared register verdict, the branch
// identity spread on.
function watchReplyOf(
  result: { output?: unknown; content?: unknown } | undefined | null,
  keyed: { sessionID: string; repo: string; branch: string; kind: WatchKind },
  debug: DebugLog,
): WatchCore {
  const verdict = registerVerdictOf(
    result,
    (id) => ({
      session: keyed.sessionID,
      watch: id,
      kind: keyed.kind,
      repo: keyed.repo,
      branch: keyed.branch,
    }),
    debug,
  );
  if ("reason" in verdict) return { registered: false, reason: verdict.reason };
  if (verdict.claimed)
    return {
      registered: true,
      id: verdict.id,
      kind: keyed.kind,
      repo: keyed.repo,
      branch: keyed.branch,
      claimed: true,
      claimedBy: verdict.claimedBy,
    };
  return {
    registered: true,
    id: verdict.id,
    kind: keyed.kind,
    repo: keyed.repo,
    branch: keyed.branch,
    claimed: false,
    existing: verdict.existing,
  };
}
