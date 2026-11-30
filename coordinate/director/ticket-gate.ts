// The branch-name ticket gate (DV-576, redesigned in DV-607): a branch
// name that binds a ticket under the deployment's convention links the
// work on it to that ticket, and the two surfaces that create that
// binding — the dispatch (its worktree's checked-out branch) and the
// worktree creation (its `branch` argument) — consult the deployment's
// ticket surface before anything is created. There is no earlier single
// point covering both: dispatch validates a worktree that already
// exists, worktree creation is a separate call, so both call the gate,
// and each refusal is bare-named pre-flight like the base-commit check
// beside it.
//
// The interpretation is the deployment's (Nik's round-one review on
// DV-607): the runtime ships no id pattern and no tracker assumption.
// The gate hands the whole branch name to whichever registered tool
// implements this contract — an enabled adapter or the deployment's own
// MCP tool — and the surface's reply carries both the ruling and the id
// its convention extracted. Which names bind tickets is the
// deployment's convention, and nothing here matches an id shape. A
// definitive no-ticket reply is the gate ruling "binds no ticket" and
// passing, silently — the ordinary ungated branch. What cannot be ruled
// — no surface wired, a registry read failure, an off-contract reply, a
// throw — degrades to a named log naming the consulted surface, and
// only that: an outage invents nothing, so nothing rides the reply's
// ticket record and the narration stays as any ungated branch's.

import { z } from "zod";
import type { HostContext, ToolContext, ToolDefinition } from "./types.ts";

// The contract's input and reply, as an implementing surface answers
// them. The input is strict (the gate is its only caller); the reply
// objects strip nothing, so an implementer's extra fields ride through
// the parse. The id on found and not-found is the id the surface's own
// convention extracted — the gate never derives an id, so the reply is
// the contract's only way to name what it ruled on.
export const TicketResolveInput = z.strictObject({
  branch: z.string().min(1),
});

export const TicketResolveReply = z.union([
  z.object({
    status: z.literal("found"),
    id: z.string().min(1),
    title: z.string().nullish(),
  }),
  z.object({
    status: z.literal("not-found"),
    id: z.string().min(1),
  }),
  z.object({ status: z.literal("no-ticket") }),
]);

// The contract name as registered: bare on a direct MCP server, or
// server-namespaced. Naming the contract is not naming a convention —
// every tracker surface answers under this one name.
const TICKET_RESOLVE = /(^|_)ticket_resolve$/;

export type CheckedTicket = { checked: true; id: string; title: string | null };

export type BranchTicketGate =
  | { gate: "pass"; ticket?: CheckedTicket }
  | { gate: "refuse"; ticket: string; reason: string };

// What the lookup concluded, kept apart so the callers fail open only
// on what the surface did not rule on.
type TicketLookup =
  | { state: "found"; id: string; title: string | null }
  | { state: "absent"; id: string }
  | { state: "no-ticket" }
  | { state: "unavailable"; reason: string };

async function resolveBranchTicket(
  tool: ToolDefinition,
  branch: string,
  context: ToolContext,
): Promise<TicketLookup> {
  let result: { output?: unknown };
  try {
    result = await tool.execute({ branch }, context);
  } catch (error) {
    return {
      state: "unavailable",
      reason: String(error instanceof Error ? error.message : error),
    };
  }
  // The MCP wrapper hands the structured output when the resolved tool
  // declared one, and the parsed JSON text when it did not — either way
  // the contract parse is the only validator. The shape summary names
  // the degrade; the stringify is guarded because the unparseable reply
  // this branch exists to handle can itself be unserializable (a
  // circular structure, a BigInt).
  let shape: string;
  try {
    shape = JSON.stringify(result?.output ?? null);
  } catch {
    shape = "<unserializable reply>";
  }
  const parsed = TicketResolveReply.safeParse(result?.output);
  if (!parsed.success) {
    return {
      state: "unavailable",
      reason: `the ticket resolver's reply did not match the ticket_resolve contract: ${shape.slice(0, 200)}`,
    };
  }
  if (parsed.data.status === "no-ticket") return { state: "no-ticket" };
  if (parsed.data.status === "not-found")
    return { state: "absent", id: parsed.data.id };
  return {
    state: "found",
    id: parsed.data.id,
    title: parsed.data.title ?? null,
  };
}

// What the registry read returned. The four unresolved shapes are kept
// apart so each reports itself to the model as what it is, never as a
// deployment choice: `absent` is the genuine no-surface-wired case,
// `no-list` a host without a registry read at all, `list-failed` a
// throwing read, `malformed-list` a read that came back non-array.
type ResolverSurface =
  | { state: "resolved"; tool: ToolDefinition }
  | { state: "absent" }
  | { state: "no-list" }
  | { state: "list-failed"; reason: string }
  | { state: "malformed-list" };

// Found per call: the host registers tools lazily as their servers
// connect, so the read cannot be hoisted to setup — and the transform
// surface would register one permanent callback per call, where `list()`
// registers nothing.
async function ticketResolverTool(ctx: HostContext): Promise<ResolverSurface> {
  if (typeof ctx.tool?.list !== "function") return { state: "no-list" };
  let tools: ToolDefinition[];
  try {
    tools = await ctx.tool.list();
  } catch (error) {
    return {
      state: "list-failed",
      reason: String(error instanceof Error ? error.message : error),
    };
  }
  if (!Array.isArray(tools)) return { state: "malformed-list" };
  const tool = tools.find((tool) =>
    TICKET_RESOLVE.test(String(tool?.name ?? "")),
  );
  return tool ? { state: "resolved", tool } : { state: "absent" };
}

function unresolvedResolverNote(
  surface: Exclude<ResolverSurface, { state: "resolved" }>,
): string {
  switch (surface.state) {
    case "absent":
      return "no ticket resolver is wired on this host (an adapter or the deployment's own ticket_resolve tool)";
    case "no-list":
      return "the host exposes no tool registry list, so no resolver can be looked up";
    case "list-failed":
      return `the tool registry read failed: ${surface.reason}`;
    case "malformed-list":
      return "the tool registry read returned no list of tools";
  }
}

// The step line a passing gate leaves in the dispatch narration, and
// the reply's ticket record. A consult that could not rule does not
// reach here — its degrade rides the log only.
export function ticketGateStep(ticket: CheckedTicket): string {
  return ticket.title
    ? `validated branch ticket ${ticket.id} against the deployment's ticket resolver: "${ticket.title}"`
    : `validated branch ticket ${ticket.id} against the deployment's ticket resolver`;
}

// `sessionID` is the calling session's id, so the lookup's permission
// check runs as that session's own context. Exported for the tests.
export async function branchTicketRefusal(
  ctx: HostContext,
  sessionID: string | undefined,
  branch: string,
): Promise<BranchTicketGate> {
  // A branch name the gate never saw — an unreadable worktree reads as
  // none — carries nothing for any convention to interpret, so the gate
  // passes before any surface is consulted.
  if (!branch) return { gate: "pass" };
  const surface = await ticketResolverTool(ctx);
  if (surface.state !== "resolved") {
    // Not a ruling: the degrade rides the log only, and the reply
    // carries no ticket record — the narration stays as any ungated
    // branch's.
    console.error(
      `[director] branch "${branch}" is ungated: ${unresolvedResolverNote(surface)} — the gate cannot interpret the name and the dispatch proceeds`,
    );
    return { gate: "pass" };
  }
  const lookup = await resolveBranchTicket(surface.tool, branch, { sessionID });
  if (lookup.state === "no-ticket") return { gate: "pass" };
  if (lookup.state === "absent") {
    return {
      gate: "refuse",
      ticket: lookup.id,
      reason: `branch "${branch}" names ticket ${lookup.id}, which the deployment's ticket resolver reported as not-found — an invented or mistyped ticket id in a branch name links the PR to the wrong ticket and the merge can close it. Create the ticket or fix the branch name.`,
    };
  }
  if (lookup.state === "unavailable") {
    console.error(
      `[director] branch "${branch}" consults the deployment's ticket resolver \`${surface.tool.name}\`, but the lookup failed (${lookup.reason}) — the gate cannot confirm a binding and the dispatch proceeds`,
    );
    return { gate: "pass" };
  }
  return {
    gate: "pass",
    ticket: { checked: true, id: lookup.id, title: lookup.title },
  };
}
