// The Linear ticket resolver for OpenCode: the adapter product behind the
// director plugin's `ticket_resolve` contract (DV-577). The director's
// dispatch and worktree gates hand the whole branch name to whichever
// registered tool answers that contract; this plugin is the Linear
// implementation, so a branch name that binds a Linear issue under the
// deployment's convention resolves before anything links the PR to an
// invented or wrong ticket.
//
// The convention is the deployment's (DV-607): which Linear team keys
// bind branch names rides the plugin entry's options (`teamKeys`), and
// the id shape is Linear's own issue identifier, <TeamKey>-<number> with
// any team key. The whole pattern — boundary rules included — lives in
// the one schema below, never as fragments elsewhere. An entry without
// configured keys keeps the tool but its consults throw, named: an
// unconfigured deployment rules nothing instead of guessing a key.
//
// The contract's reply is constructed here, never parsed, so the
// adapter carries one schema dependency (the branch convention) and
// nothing else; the only validator that matters is the gate's, and
// anything this returns either parses or the gate degrades.
//
// Linear access rides the host's own Linear MCP surface — the adapter
// looks the issue-lookup tool up in the tool registry per call (MCP
// tools register lazily as their servers connect, so the read cannot be
// hoisted to setup) and calls it through the registry, reusing the
// host's existing connection and credential. It names no endpoint and
// mints no credential of its own.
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
  name: string;
  description: string;
  input: unknown;
  output?: unknown;
  execute: (
    input: any,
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
  // The entry's options ride the object-form config entry; the
  // deployment's team keys arrive here.
  options?: { teamKeys?: unknown };
}

// The registry spelling of the host's Linear issue lookup: an MCP tool
// namespaced under its configured server key (e.g. an `llmProxy` server
// registers `llmProxy_Linear-get_issue`), so the match is on the tool-name
// suffix and survives a differently spelled server key. The gateway's own
// tool name carries the product prefix; that prefix is what the suffix
// matches.
const LINEAR_LOOKUP = /(^|_)linear-get_issue$/i;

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

type BranchConvention = ReturnType<typeof branchTicketId>;

// The deployment's team keys, from the entry's options: a nonempty list
// of Linear team keys, matched case-insensitively and normalized to
// Linear's uppercase identifier form. Anything else is unconfigured.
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
// or the name's end, and the number ends at the next boundary or the
// name's end. The lookarounds keep the boundaries unconsumed, so tokens
// meeting back to back (`dv-607-eng-123`) each read as their own
// candidate and the leftmost candidate under a configured key wins.
const branchTicketId = (keys: readonly string[]) =>
  z.string().transform((branch, ctx) => {
    const candidates = branch.matchAll(
      /(?:^|(?<=[/_-]))([a-z][a-z0-9]*)-(\d+)(?=[-_/]|$)/gi,
    );
    for (const candidate of candidates) {
      const key = candidate[1].toUpperCase();
      if (keys.includes(key)) return `${key}-${candidate[2]}`;
    }
    ctx.addIssue({
      code: "custom",
      message: "the branch name binds no configured team key",
    });
    return z.NEVER;
  });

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

function ticketResolveTool(
  ctx: HostContext,
  convention: BranchConvention | undefined,
): ToolDefinition {
  return {
    name: "ticket_resolve",
    description: `Interpret a branch name against this deployment's configured Linear team keys and resolve the binding: replies {status: "no-ticket"} when the name binds no ticket under the deployment's convention, {status: "found", id, title} when it binds a real Linear issue, and {status: "not-found", id} when the bound id does not exist. Read-only. The director plugin's dispatch and worktree gates call it with the branch name before creating anything — the id shape is the deployment's own convention, configured on this plugin entry — and any session can call it directly. It refuses to invent: with no Linear lookup tool on the host, an auth or transport failure, an unconfigured entry, or a reply it cannot read, it throws instead of replying, and the gates degrade to a named log.`,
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
    execute: async (raw, context) =>
      resolveTicket(ctx, convention, raw, context),
  };
}

// The tool's execute: the contract's input checked here because the gate
// calls the tool directly (the host's argument validation sits on the
// model-call path, not on a registry execute), then the branch name
// interpreted under the deployment's convention and the bound id ruled
// on through the host's Linear lookup.
async function resolveTicket(
  ctx: HostContext,
  convention: BranchConvention | undefined,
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
  if (!convention)
    throw new Error(
      "ticket_resolve: the deployment's Linear team keys are not configured on this plugin entry (options.teamKeys) — which branch names bind tickets is unknown, so nothing can be ruled on here",
    );

  const checked = convention.safeParse(branch);
  if (!checked.success) {
    const reply: ResolveReply = { status: "no-ticket" };
    return { content: JSON.stringify(reply), output: reply };
  }
  const id = checked.data;

  const linear = await linearLookupTool(ctx);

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

// The host's Linear issue-lookup tool, named or refused: with no lookup
// tool on the host, the id cannot be ruled on here.
async function linearLookupTool(ctx: HostContext): Promise<ToolDefinition> {
  let linear: ToolDefinition | undefined;
  try {
    linear = (await ctx.tool.list()).find((tool) =>
      LINEAR_LOOKUP.test(String(tool?.name ?? "")),
    );
  } catch (error) {
    throw new Error(
      `ticket_resolve: the tool registry read failed: ${String((error as Error)?.message ?? error)}`,
    );
  }
  if (!linear)
    throw new Error(
      "ticket_resolve: no Linear issue-lookup tool is registered on this host (looked for a tool named *_Linear-get_issue) — the id cannot be ruled on here",
    );
  return linear;
}

export default {
  id: "linear-adapter",
  setup: async (ctx: HostContext) => {
    const keys = teamKeysFromOptions(ctx.options?.teamKeys);
    const convention = keys ? branchTicketId(keys) : undefined;
    await ctx.tool.transform((editor) => {
      editor.add(ticketResolveTool(ctx, convention));
    });
  },
};
