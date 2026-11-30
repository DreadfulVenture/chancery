// The Linear ticket resolver for OpenCode: the adapter product behind the
// director plugin's `ticket_resolve` contract (DV-577). The director's
// dispatch and worktree gates hand the whole branch name to whichever
// registered tool answers that contract; this plugin is the Linear
// implementation, so a branch name that binds a Linear issue under the
// deployment's convention resolves before anything links the PR to an
// invented or wrong ticket.
//
// The convention is the deployment's (DV-607): the id shape is Linear's
// own issue identifier, <TeamKey>-<number>, and the team keys that bind
// branch names are the workspace's real teams, read from Linear's own
// team list — so a team added in Linear counts without a config edit.
// The entry's options may narrow them (`teamKeys`): only keys both in
// Linear and in that list count. The whole pattern — boundary rules
// included — lives in the one scan below, never as fragments elsewhere.
//
// The contract's reply is constructed here, never parsed, so the
// adapter carries one schema dependency (the branch convention) and
// nothing else; the only validator that matters is the gate's, and
// anything this returns either parses or the gate degrades.
//
// Linear access rides the host's own Linear MCP surface — the adapter
// looks the issue-lookup and team-list tools up in the tool registry per
// call (MCP tools register lazily as their servers connect, so the read
// cannot be hoisted to setup) and calls them through the registry,
// reusing the host's existing connection and credential. It names no
// endpoint and mints no credential of its own.
//
// The degrade discipline is the gate's own: "an outage invents nothing".
// A definitive not-found is the only not-found — a missing Linear
// surface, an auth or transport failure, or an unreadable reply throws,
// which the gate reads as unavailable and proceeds with a named log.
// Inventing not-found on an outage would refuse real tickets.

import { z } from "zod";

interface ToolContext {
  sessionID?: string;
}

// The registration surface, typed the way the director module types its
// host: the tool domain is the load requirement; a host without it (or
// the tests' fake) has nothing to register into and nothing to look up.
interface ToolDefinition {
  // The registry id a listed tool carries (an MCP tool's is
  // `<server key>_<tool name>`); a definition being added has none.
  id?: string;
  name: string;
  description: string;
  input: unknown;
  output?: unknown;
  execute: (
    input: unknown,
    context?: ToolContext,
  ) => Promise<{ content: string; output: unknown }>;
}

interface HostContext {
  tool: {
    transform(
      callback: (editor: { add: (tool: ToolDefinition) => void }) => unknown,
    ): Promise<unknown>;
    list(): Promise<ToolDefinition[]>;
  };
  // The entry's options ride the object-form config entry: an optional
  // team-key restriction and an optional Linear server key.
  options?: { teamKeys?: unknown; server?: unknown };
}

// The registry spellings of the host's Linear tools. The host ids an MCP
// tool `<server key>_<tool name>`, so a direct Linear server keyed
// `linear` registers `linear_get_issue`, and a gateway that prefixes its
// tools with the product registers `<its key>_Linear-get_issue`. Those two
// are the defaults; the entry's `server` option names any other key, and
// then only `<server>_<tool>` matches. A bare `get_issue` suffix never
// matches: other trackers' MCP servers expose the same tool name.
type LinearTool = "get_issue" | "list_teams";

// The host's own normalization of a server key into its id namespace.
const serverNamespace = (server: string) =>
  server.replace(/[^a-zA-Z0-9_-]/g, "_");

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function linearToolPattern(tool: LinearTool, server?: string): RegExp {
  if (server !== undefined)
    return new RegExp(
      `^${escapeRegExp(serverNamespace(server))}_${tool}$`,
      "i",
    );
  return new RegExp(`^(?:linear_${tool}|.+_linear-${tool})$`, "i");
}

function serverFromOptions(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

// Team keys are cached for the process and refreshed on a miss, but no
// sooner than this after the last read: a branch whose candidate key is
// no team (fix-utf-8) must not cost a team-list call on every resolve.
const TEAM_REFRESH_MIN_MS = 60_000;
// Linear's page ceiling, and a bound on how far a paged list is followed.
const TEAM_PAGE_LIMIT = 250;
const TEAM_PAGE_MAX = 20;

// Linear's own wording for a lookup that named no issue (captured from the
// deployment's Linear surface, 2026-11-28: a missing id answers
// `invalid_request` / "Could not find referenced Issue."). Only this
// wording — or an explicit 404 — is definitive enough to refuse; anything
// else an error reply could mean (auth, rate limit, a gateway change) must
// degrade instead.
const NOT_FOUND = /could not find referenced issue/i;

type ResolveReply =
  | { status: "found"; id: string; title?: string }
  | { status: "not-found"; id: string }
  | { status: "no-ticket" };

// The entry's team-key restriction: a nonempty list of Linear team keys,
// matched case-insensitively and normalized to Linear's uppercase
// identifier form. Anything else restricts nothing.
function teamKeysFromOptions(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const keys = raw
    .filter((key): key is string => typeof key === "string")
    .map((key) => key.trim().toUpperCase())
    .filter(Boolean);
  return keys.length ? keys : undefined;
}

// The deployment's branch convention, in one schema: the whole pattern —
// boundary rules included — lives here, never as fragments elsewhere.
// Linear issue identifiers are <TeamKey>-<number> with any team key; in
// a branch name the key runs from a boundary character (`/`, `_`, `-`)
// or the name's start, and the number ends at the next boundary or the
// name's end. The lookarounds keep the boundaries unconsumed, so tokens
// meeting back to back (`dv-607-eng-123`) each read as their own
// candidate; the leftmost candidate under a real team key wins.
const branchCandidates = z.string().transform((branch) =>
  [
    ...branch.matchAll(/(?:^|(?<=[/_-]))([a-z][a-z0-9]*)-(\d+)(?=[-_/]|$)/gi),
  ].map((candidate) => ({
    key: candidate[1].toUpperCase(),
    id: `${candidate[1].toUpperCase()}-${candidate[2]}`,
  })),
);

// The workspace's team keys, read from the host's Linear team list and
// held for the process. A read happens on first use, and again when a
// branch candidate's key is not among them — at most once per refresh
// interval — so a team added in Linear counts on its first branch. A
// failed read throws; it never reads as a workspace without that team.
function teamKeyCache(ctx: HostContext, server: string | undefined) {
  let keys: Set<string> | undefined;
  let readAt = -Infinity;
  let inFlight: Promise<Set<string>> | undefined;

  const read = (context: ToolContext | undefined) => {
    inFlight ??= (async () => {
      readAt = Date.now();
      try {
        keys = await readTeamKeys(ctx, server, context);
        return keys;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };

  return {
    // The keys, with a refresh when any of `wanted` is missing and the
    // last read is old enough.
    async get(
      wanted: readonly string[],
      context: ToolContext | undefined,
    ): Promise<Set<string>> {
      if (!keys) return read(context);
      const missing = wanted.some((key) => !keys!.has(key));
      if (missing && Date.now() - readAt >= TEAM_REFRESH_MIN_MS)
        return read(context);
      return keys;
    },
  };
}

type TeamKeyCache = ReturnType<typeof teamKeyCache>;

// One read of the workspace's team list, every page of it. The reply is
// read the way the issue lookup's is: structured output or JSON text,
// `{ teams: [{ key, ... }], hasNextPage, cursor }`. An error reply, a
// shape without a team array, or an empty workspace throws.
async function readTeamKeys(
  ctx: HostContext,
  server: string | undefined,
  context: ToolContext | undefined,
): Promise<Set<string>> {
  const teams = await linearTool(ctx, "list_teams", server);
  const keys = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < TEAM_PAGE_MAX; page++) {
    const result = await teams.execute(
      cursor === undefined
        ? { limit: TEAM_PAGE_LIMIT }
        : { limit: TEAM_PAGE_LIMIT, cursor },
      context,
    );
    const reply = replyObject(result) ?? {};
    if (reply.error !== undefined)
      throw new Error(
        `ticket_resolve: the Linear team list failed: ${JSON.stringify(reply).slice(0, 300)}`,
      );
    if (!Array.isArray(reply.teams))
      throw new Error(
        `ticket_resolve: the Linear team list returned a reply the resolver cannot read: ${JSON.stringify(reply).slice(0, 300)}`,
      );
    for (const team of reply.teams)
      if (isRecord(team) && typeof team.key === "string" && team.key.trim())
        keys.add(team.key.trim().toUpperCase());
    if (reply.hasNextPage !== true) {
      if (!keys.size)
        throw new Error(
          "ticket_resolve: the Linear team list named no teams — which branch names bind tickets is unknown, so nothing can be ruled on here",
        );
      return keys;
    }
    if (typeof reply.cursor !== "string" || !reply.cursor)
      throw new Error(
        "ticket_resolve: the Linear team list has a next page but no cursor to reach it",
      );
    cursor = reply.cursor;
  }
  throw new Error(
    `ticket_resolve: the Linear team list ran past ${TEAM_PAGE_MAX} pages — the read stops here rather than rule on part of it`,
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

// The registry hands a structured `output` when the resolved tool declared
// an output schema (or its text was JSON), and raw text when it did not —
// read either shape.
function replyObject(
  result: { output?: unknown; content?: unknown } | undefined | null,
): Record<string, unknown> | undefined {
  if (isRecord(result?.output)) return result.output;
  const text =
    typeof result?.output === "string"
      ? result.output
      : Array.isArray(result?.content)
        ? result.content
            .map((part) =>
              isRecord(part) &&
              part.type === "text" &&
              typeof part.text === "string"
                ? part.text
                : "",
            )
            .join("")
        : typeof result?.content === "string"
          ? result.content
          : "";
  const parsed = parseJsonObject(text.trim());
  return parsed;
}

// The one classification the contract can carry, thrown errors aside.
// The found case is any readable issue row: its title when it carries
// one, a bare id when the row has none (the contract allows the title
// to be absent or null). An error reply is not-found only when it rules
// the id out; every other error is unreadable here and throws.
function classifyLinearReply(
  id: string,
  reply: Record<string, unknown>,
): ResolveReply {
  if (reply.error !== undefined) {
    const status = typeof reply.status === "number" ? reply.status : undefined;
    const blob =
      typeof reply.message === "string" ? reply.message : JSON.stringify(reply);
    if (status === 404 || NOT_FOUND.test(blob))
      return { status: "not-found", id };
    throw new Error(
      `ticket_resolve: the Linear lookup failed: ${JSON.stringify(reply).slice(0, 300)}`,
    );
  }
  if (typeof reply.title === "string")
    return { status: "found", id, title: reply.title };
  if (
    (reply.title === undefined || reply.title === null) &&
    typeof reply.id === "string"
  )
    return { status: "found", id };
  throw new Error(
    `ticket_resolve: the Linear lookup returned a reply the resolver cannot read: ${JSON.stringify(reply).slice(0, 300)}`,
  );
}

// What one adapter instance resolves against: the host's Linear server
// key when the entry names one, the entry's team-key restriction, and
// the workspace's team keys as last read.
interface Resolver {
  server: string | undefined;
  restriction: readonly string[] | undefined;
  teams: TeamKeyCache;
}

function ticketResolveTool(
  ctx: HostContext,
  resolver: Resolver,
): ToolDefinition {
  return {
    name: "ticket_resolve",
    description: `Interpret a branch name against the Linear workspace's team keys and resolve the binding: replies {status: "no-ticket"} when the name binds no ticket under the deployment's convention, {status: "found", id, title} when it binds a real Linear issue, and {status: "not-found", id} when the bound id does not exist. Read-only. The director plugin's dispatch and worktree gates call it with the branch name before creating anything — a <TeamKey>-<number> token under a real Linear team key, optionally narrowed on this plugin entry — and any session can call it directly. It refuses to invent: with no Linear lookup or team-list tool on the host, an auth or transport failure, or a reply it cannot read, it throws instead of replying, and the gates degrade to a named log.`,
    input: {
      type: "object",
      properties: {
        branch: {
          type: "string",
          description: "The branch name to interpret, e.g. jody/eng-123-slug.",
        },
      },
      required: ["branch"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["found", "not-found", "no-ticket"],
        },
        id: { type: "string" },
        title: { type: "string" },
      },
      required: ["status"],
      additionalProperties: true,
    },
    execute: async (raw, context) => resolveTicket(ctx, resolver, raw, context),
  };
}

// The tool's execute: the contract's input checked here because the gate
// calls the tool directly (the host's argument validation sits on the
// model-call path, not on a registry execute), then the branch name
// interpreted under the deployment's convention and the bound id ruled
// on through the host's Linear lookup.
async function resolveTicket(
  ctx: HostContext,
  resolver: Resolver,
  raw: unknown,
  context: ToolContext | undefined,
) {
  const branch =
    typeof (raw as { branch?: unknown })?.branch === "string"
      ? (raw as { branch: string }).branch
      : undefined;
  if (!branch)
    throw new Error(
      'ticket_resolve: input must be { branch: "<branch name>" }',
    );
  const id = await boundId(resolver, branch, context);
  if (!id) {
    const reply: ResolveReply = { status: "no-ticket" };
    return { content: JSON.stringify(reply), output: reply };
  }

  const linear = await linearTool(ctx, "get_issue", resolver.server);

  let result: { output?: unknown; content?: unknown };
  try {
    // `title` only: the gate needs the id's existence and its title, and
    // the narrower selection keeps every lookup a small reply.
    result = await linear.execute({ id, fields: ["title"] }, context);
  } catch (error) {
    // An error result the host surfaced as a rejection still carries the
    // wording; a transport or permission failure does not rule on the id.
    const text = String((error as Error)?.message ?? error);
    if (NOT_FOUND.test(text)) {
      const reply: ResolveReply = { status: "not-found", id };
      return { content: JSON.stringify(reply), output: reply };
    }
    throw error;
  }

  const reply = classifyLinearReply(id, replyObject(result) ?? {});
  return { content: JSON.stringify(reply), output: reply };
}

// The id a branch name binds: its leftmost candidate under a Linear team
// key the entry counts, or none. Candidates outside the entry's
// restriction never count, so they never cost a team-list read either.
async function boundId(
  resolver: Resolver,
  branch: string,
  context: ToolContext | undefined,
): Promise<string | undefined> {
  const candidates = branchCandidates
    .parse(branch)
    .filter(
      ({ key }) => !resolver.restriction || resolver.restriction.includes(key),
    );
  if (!candidates.length) return undefined;
  const teams = await resolver.teams.get(
    candidates.map(({ key }) => key),
    context,
  );
  return candidates.find(({ key }) => teams.has(key))?.id;
}

// One of the host's Linear tools, found by registry id (the name when a
// listing carries no id) or refused: with no such tool on the host,
// nothing can be ruled on here.
async function linearTool(
  ctx: HostContext,
  tool: LinearTool,
  server: string | undefined,
): Promise<ToolDefinition> {
  const pattern = linearToolPattern(tool, server);
  let linear: ToolDefinition | undefined;
  try {
    linear = (await ctx.tool.list()).find((entry) =>
      pattern.test(String(entry?.id ?? entry?.name ?? "")),
    );
  } catch (error) {
    throw new Error(
      `ticket_resolve: the tool registry read failed: ${String((error as Error)?.message ?? error)}`,
    );
  }
  if (!linear) {
    const spellings =
      server === undefined
        ? `linear_${tool} or *_Linear-${tool}`
        : `${serverNamespace(server)}_${tool}`;
    throw new Error(
      `ticket_resolve: no Linear ${tool} tool is registered on this host (looked for ${spellings}) — nothing can be ruled on here`,
    );
  }
  return linear;
}

export default {
  id: "linear-adapter",
  setup: async (ctx: HostContext) => {
    const server = serverFromOptions(ctx.options?.server);
    const resolver: Resolver = {
      server,
      restriction: teamKeysFromOptions(ctx.options?.teamKeys),
      teams: teamKeyCache(ctx, server),
    };
    await ctx.tool.transform((editor) => {
      editor.add(ticketResolveTool(ctx, resolver));
    });
  },
};
