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

export type WatchReply =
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
  | { registered: false; reason: string };

// The registry spelling of the watcher family's register tool: the
// mail-watcher registers it under its plain name, and a namespaced
// spelling (an MCP server key prefix) survives the suffix match, the way
// the ticket gate's Linear lookup matches.
const WATCHER_REGISTER = /(^|_)watcher_register$/i;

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
  return isSlugPart(owner) && isSlugPart(name)
    ? { host: host.toLowerCase(), slug: `${owner}/${name}` }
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
    const read = await watcherToolOf(ctx, WATCHER_REGISTER);
    if (read.state !== "resolved") return unresolvedWatch(read);
    const branch = await watchBranchOf(directory, branchHint);
    if ("reason" in branch) return branch;
    const repo = await watchRepoOf(directory, forgejoHostsOf(ctx));
    if ("reason" in repo) return repo;
    return await registerWatch(
      read.tool,
      sessionID,
      branch.branch,
      repo,
      context,
      debug,
    );
  } catch (error) {
    return {
      registered: false,
      reason: `the auto-watch leg failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// The registry read's unresolved shapes, each reporting itself as what it
// is, never as a deployment choice.
function unresolvedWatch(
  read: Exclude<RegistryRead, { state: "resolved" }>,
): WatchReply {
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
      reason: `the worktree's branch is unreadable: ${error instanceof Error ? error.message : String(error)}`,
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
      reason: `the worktree's origin remote is unreadable: ${error instanceof Error ? error.message : String(error)}`,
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
): Promise<WatchReply> {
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
      reason: `watcher_register failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return watchReplyOf(result, { sessionID, repo, branch, kind }, debug);
}

// The register reply's shape: a watch id from the structured half, then
// a claimed watch (another session owns it — its verdict rides mail to
// the claimer) or a self-owned one (fresh or re-registered), kept apart
// the way the watcher family's own register replies do.
function watchReplyOf(
  result: { output?: unknown; content?: unknown } | undefined | null,
  keyed: { sessionID: string; repo: string; branch: string; kind: WatchKind },
  debug: DebugLog,
): WatchReply {
  const reply = replyObjectOf(result);
  const id = typeof reply?.id === "string" ? reply.id : undefined;
  if (!id)
    return {
      registered: false,
      reason: `watcher_register returned no watch id: ${JSON.stringify(result ?? null).slice(0, 200)}`,
    };
  debug("watch.registered", {
    session: keyed.sessionID,
    watch: id,
    kind: keyed.kind,
    repo: keyed.repo,
    branch: keyed.branch,
  });
  const claimedBy =
    typeof reply?.claimedBy === "string" && reply.claimedBy
      ? reply.claimedBy
      : undefined;
  if (claimedBy)
    return {
      registered: true,
      id,
      kind: keyed.kind,
      repo: keyed.repo,
      branch: keyed.branch,
      claimed: true,
      claimedBy,
    };
  return {
    registered: true,
    id,
    kind: keyed.kind,
    repo: keyed.repo,
    branch: keyed.branch,
    claimed: false,
    existing: reply?.existing === true,
  };
}
