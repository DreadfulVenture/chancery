// The branch-name ticket gate (PRJ-576): a branch whose name carries a
// ticket identifier binds the work on it to a ticket, and the two
// surfaces that create that binding — the dispatch (its worktree's
// checked-out branch) and the worktree creation (its `branch`
// argument) — resolve the id before anything is created. There is no
// earlier single point covering both: dispatch validates a worktree
// that already exists, worktree creation is a separate call, so both
// call the gate, and each refusal is bare-named pre-flight like the
// base-commit check beside it.
//
// The resolver is a deployment-injected surface, on the PRJ-501
// precedent: the runtime ships no client and no product name, the
// deployment injects whichever ticket system resolves ids, and the
// contract below is what the injected surface answers. Nothing here
// names a product; the adapter that turns a real tracker's client into
// this contract belongs to the deployment that wired it. A definitive
// not-found refuses, and only that: an outage invents nothing, so what
// the resolver could not rule on degrades to a named log instead.

import { z } from "zod";
import type { HostContext, ToolContext, ToolDefinition } from "./types.ts";

// The contract's input and reply, as an injected resolver implements
// them. Default-stripping reply objects, so an implementer's extra
// fields ride through the parse.
export const TicketResolveInput = z.strictObject({
  id: z.string().min(1),
});

export const TicketResolveReply = z.union([
  z.object({
    status: z.literal("found"),
    title: z.string().nullish(),
  }),
  z.object({ status: z.literal("not-found") }),
]);

// The branch shape the gate binds: the identifier between boundary
// characters (`/`, `_`, `-`) or the name's ends. Exported for the tests.
export const BranchTicketId = z
  .string()
  .regex(/(?:^|[/_-])prj-(\d+)(?:[-_/]|$)/i, "no prj-### ticket identifier")
  .transform((branch, ctx) => {
    const digits = /(?:^|[/_-])prj-(\d+)(?:[-_/]|$)/i.exec(branch)?.[1];
    if (digits === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "the prj-### match carried no ticket number",
      });
      return z.NEVER;
    }
    return `PRJ-${digits}`;
  });

// The contract name as registered: bare on a direct MCP server, or
// server-namespaced.
const TICKET_RESOLVE = /(^|_)ticket_resolve$/;

export type CheckedTicket =
  | { id: string; checked: true; title: string | null }
  | { id: string; checked: false; note: string };

export type BranchTicketGate =
  | { gate: "pass"; ticket?: CheckedTicket }
  | { gate: "refuse"; ticket: string; reason: string };

// What the lookup concluded, kept apart so the callers fail open only on
// what the resolver did not rule on.
type TicketLookup =
  | { state: "found"; title: string | null }
  | { state: "absent" }
  | { state: "unavailable"; reason: string };

async function resolveTicketId(
  tool: ToolDefinition,
  id: string,
  context: ToolContext,
): Promise<TicketLookup> {
  let result: { output?: unknown };
  try {
    result = await tool.execute({ id }, context);
  } catch (error) {
    return {
      state: "unavailable",
      reason: String((error as any)?.message ?? error),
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
      reason: `the injected ticket resolver's reply did not match the ticket_resolve contract: ${shape.slice(0, 200)}`,
    };
  }
  if (parsed.data.status === "not-found") return { state: "absent" };
  return { state: "found", title: parsed.data.title ?? null };
}

// What the registry read returned. The four unresolved shapes are kept
// apart so each reports itself to the model as what it is, never as a
// deployment choice: `absent` is the genuine no-resolver-injected case,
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
      reason: String((error as any)?.message ?? error),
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
      return "no ticket resolver is injected on this host";
    case "no-list":
      return "the host exposes no tool registry list, so no resolver can be looked up";
    case "list-failed":
      return `the tool registry read failed: ${surface.reason}`;
    case "malformed-list":
      return "the tool registry read returned no list of tools";
  }
}

// The step line a passing gate leaves in the dispatch narration, and the
// reply's ticket record.
export function ticketGateStep(ticket: CheckedTicket): string {
  if (!ticket.checked)
    return `ticket ${ticket.id} was not checked against the injected ticket resolver: ${ticket.note}`;
  return ticket.title
    ? `validated branch ticket ${ticket.id} against the injected ticket resolver: "${ticket.title}"`
    : `validated branch ticket ${ticket.id} against the injected ticket resolver`;
}

// `sessionID` is the calling session's id, so the lookup's permission
// check runs as that session's own context. Exported for the tests.
export async function branchTicketRefusal(
  ctx: HostContext,
  sessionID: string | undefined,
  branch: string,
): Promise<BranchTicketGate> {
  const parsed = BranchTicketId.safeParse(branch);
  if (!parsed.success) return { gate: "pass" };
  const ticket = parsed.data;
  const surface = await ticketResolverTool(ctx);
  if (surface.state !== "resolved") {
    const note = unresolvedResolverNote(surface);
    console.error(
      `[director] branch ${branch} names ticket ${ticket}, but ${note} — the gate cannot check it and the dispatch proceeds`,
    );
    return { gate: "pass", ticket: { id: ticket, checked: false, note } };
  }
  const lookup = await resolveTicketId(surface.tool, ticket, { sessionID });
  if (lookup.state === "absent") {
    return {
      gate: "refuse",
      ticket,
      reason: `branch "${branch}" names ticket ${ticket}, which the injected ticket resolver reported as not-found — an invented or mistyped ticket id in a branch name links the PR to the wrong ticket and the merge can close it. Create the ticket or fix the branch name.`,
    };
  }
  if (lookup.state === "unavailable") {
    console.error(
      `[director] branch ${branch} names ticket ${ticket}, but the ticket resolver lookup failed (${lookup.reason}) — the gate cannot confirm the ticket and the dispatch proceeds`,
    );
    return {
      gate: "pass",
      ticket: {
        id: ticket,
        checked: false,
        note: `ticket resolver lookup failed: ${lookup.reason}`,
      },
    };
  }
  return {
    gate: "pass",
    ticket: { id: ticket, checked: true, title: lookup.title },
  };
}
