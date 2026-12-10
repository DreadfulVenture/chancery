// Everything the daemon round trip needs. setup() binds these operations
// to the hook payload shapes, so a behaviour change lands in one place
// rather than drifting across hooks. The core (memory-capture.ts) owns
// the state and the legs; this entry owns the hook wiring.

import {
  TOOLS_WITH_SESSION,
  isMomentTool,
  disposeOf,
  wakingTextOf,
  type ContextHookEvent,
  type HostContext,
  type PromptHookEvent,
  type ToolHookEvent,
  asString,
} from "./memory-core.ts";
import {
  memoryServerConfig,
  recordSurfaceTools,
  type McpHealSurface,
} from "./memory-mcp.ts";
import { createCore, type Core } from "./memory-capture.ts";
import { formatSessionOpen } from "./memory-core.ts";

const setup = async (ctx: HostContext): Promise<() => void> => {
  const core = createCore({
    directory: ctx.location?.directory,
    sessionApi: ctx.session,
  });

  // The location's MCP registration: opencode v2.4.4 scopes it to the
  // plugin activation (packages/plugin/src/promise/adapter.ts runs ctx
  // methods on the activation scope captured at setup), so the handle
  // outlives any turn and the heal leg cycles it later.
  const registered = await ctx.mcp.transform((editor) => {
    editor.set("memory", memoryServerConfig(core.mcpUrl));
  });
  const dispose = disposeOf(registered);
  if (dispose) core.mcpHeal.mcpRegistration.current = { dispose };

  // The session-start block's routes: persisted as a synthetic for
  // interactive sessions (lowers to a user-role message at the tail,
  // never renders in the TUI, and stays in history for the daemon's
  // dedupe), coalesced into the waking prompt for a director-dispatched
  // worker (PRJ-344 — the brief never waits behind one at a turn
  // boundary), and request-scoped through the context hook when that
  // waking turn is itself a synthetic (sessionOpenContext — no prompt
  // hook runs for it). The standing contract and floor ride the config
  // `instructions` route, re-delivered on change.
  await ctx.session.hook("prompt", (event) => promptHook(ctx, core, event));

  // The context hook: the tool-surface record the heal leg reads and the
  // session-start block's request-scoped delivery for sessions whose
  // waking turn was a synthetic (the prompt hook never ran for them).
  await ctx.session.hook("context", (event) => contextHook(ctx, core, event));

  await ctx.session.hook("compaction", (event) => {
    const note = core.compacting(event.sessionID);
    if (note) event.system.push({ type: "text", text: note });
  });

  await ctx.tool.hook("execute.before", (event) =>
    toolBeforeHook(ctx, core, event),
  );

  await ctx.tool.hook("execute.after", (event) =>
    toolAfterHook(ctx, core, event),
  );

  return startEventPump(ctx, core);
};

// The MCP surface the heal leg rides, narrowed from ctx (the stamps
// legs' sessionApi shape). A host without the list surface — opencode
// v2.4.4 exposes ctx.mcp.list — answers undefined and the leg takes
// its silent no-op.
function mcpSurface(ctx: HostContext): McpHealSurface | undefined {
  if (typeof ctx.mcp.list !== "function") return undefined;
  return { list: ctx.mcp.list, transform: ctx.mcp.transform };
}

// The context hook: the tool-surface record the heal leg reads — what
// the session's last model request actually carried, recording only,
// the prompt hook owning the repair moment — and the session-start
// block's request-scoped delivery for sessions whose waking turn was
// a synthetic (the prompt hook never ran for them).
async function contextHook(
  ctx: HostContext,
  core: Core,
  event: ContextHookEvent,
): Promise<void> {
  recordSurfaceTools(core.mcpHeal, event.tools);
  if (!Array.isArray(event.system)) return;
  await core.sessionOpenContext(
    event.sessionID,
    event.system,
    wakingTextOf(event.messages),
  );
}

// The prompt hook: the session-start block, the turn capture, and the
// compliance ladder's turn leg.
async function promptHook(
  ctx: HostContext,
  core: Core,
  event: PromptHookEvent,
): Promise<void> {
  // The text as this prompt arrived — the operator's words, or a
  // coordinator's brief, depending on the session. Capture and the
  // compliance leg below key on it rather than on the value routing
  // leaves in event.prompt.text: memory content delivered here is
  // context for the turn, not the turn's own words, and must not be
  // recorded as either.
  const text = event.prompt.text;
  // The MCP live-recovery leg runs ahead of everything else the hook
  // delivers, so a recovered server serves this same turn's tool
  // snapshot and daemon round trips. A cycle that could not confirm
  // the connection answers the session's one-time note.
  const note = await core.mcpRecover(mcpSurface(ctx), event.sessionID);
  if (note)
    await ctx.session.synthetic({ sessionID: event.sessionID, text: note });
  const open = await core.sessionOpen(event.sessionID, text);
  if (open) {
    if (await core.isDirectorDispatched(event.sessionID)) {
      // Coalesce, through the hook's mutable prompt contract: the
      // waking prompt's own inbox item carries the block, so the brief
      // and the block promote together at the first boundary.
      event.prompt.text = `${event.prompt.text}${open}`;
    } else {
      await ctx.session.synthetic({
        sessionID: event.sessionID,
        text: open,
      });
    }
  }
  // Capture only — content never rides message arrival.
  await core.userPrompt(event.sessionID, text);
  // The compliance ladder's turn leg (PRD-179): the daemon decides
  // whether this many silent active turns deserve a reminder, and the
  // reminder is the only thing this hook delivers — no memory content.
  const compliance = await core.complianceTurn(event.sessionID, text);
  if (compliance)
    await ctx.session.synthetic({
      sessionID: event.sessionID,
      text: compliance,
    });
}

// The execute.before hook: the cwd and session-link injections, the
// compliance pull report, the seat refusal, and the tool-moment hold.
async function toolBeforeHook(
  ctx: HostContext,
  core: Core,
  event: ToolHookEvent,
): Promise<void> {
  if (
    core.wantsCwd(event.tool) &&
    event.input &&
    typeof event.input === "object"
  ) {
    event.input.cwd = core.root;
  }
  stampSessionLink(core, event);
  // The compliance pull report (PRD-179) rides ahead of the hold so the
  // ladder's reset lands even when the hold throws below: the agent
  // pulled, regardless of what the gate did with the call.
  await core.compliancePull(event.sessionID, event.tool);
  const refusal = await refusedBySeat(core, event.tool, event.sessionID);
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  // Tool-moment holds run here because this is the only hook that can
  // reject a call: with the holds flag on, a bound tool's first
  // execution in the conversation throws, and the thrown message — the
  // daemon's rendered rule text — is the error the model reads. A
  // before-hook returns void otherwise; informational delivery rides
  // execute.after, beside the tool's own output.
  return core.toolMomentHold(
    event.sessionID,
    event.id,
    event.tool,
    event.input,
  );
}

// The session link rides exactly the way cwd does: this plugin is the
// only layer that knows the session, so it injects conversation_id
// before the call reaches the wire, overwriting whatever landed in
// input — the model's own value never survives this client. The lineage
// initiator does NOT ride here: the daemon reads it off the connection
// URL, which the deployment built, so a model-supplied lineage is
// stripped at the gate no matter what lands in input (PRD
// 20261114-lineage-gated-writes). The write tools need the conversation
// for the daemon's lineage gate; knowledge_read needs it to find the
// facts deferred at session start; the redacted reads need it so the
// gate can decide whether provenance pointers may be shown. A client
// without this plugin stamps the link at its own layer; a write that
// carries none anchors to the provenance-unrecorded placeholder
// honestly.
function stampSessionLink(core: Core, event: ToolHookEvent): void {
  if (
    TOOLS_WITH_SESSION.has(event.tool) &&
    event.input &&
    typeof event.input === "object"
  ) {
    event.input.conversation_id = event.sessionID;
  }
}

// The creation seat's write denial (DV-626 review 22016): the write
// tools a denied session refuses — the observation write the reply would
// store, the update/forget pair over rows that store could create, and
// the entity directory's writes, which teach the same store about
// people. The steering families (persona, rule) already refuse for every
// program-lineage session at the daemon's gate, so the client layer adds
// nothing for them; this refusal is the seat's own word about teaching.
const MEMORY_WRITE_TOOLS = new Set([
  "memory_remember",
  "memory_update",
  "memory_forget",
  "memory_entity_save",
  "memory_entity_merge",
  "memory_entity_observe",
  "memory_entity_forget",
]);

async function refusedBySeat(
  core: Core,
  tool: string,
  sessionID: string,
): Promise<string | undefined> {
  if (!MEMORY_WRITE_TOOLS.has(tool)) {
    return undefined;
  }
  const denied = await core.memoryWriteDenied(sessionID);
  if (!denied) {
    return undefined;
  }
  return "this session's memory writes are denied: the reply's author does not teach this store. State what you learned in your answer instead.";
}

// The execute.after hook: the pending moment block is consumed
// unconditionally — a call that failed or was canceled after its fetch
// must not leave its block to narrate the next tool's output.
async function toolAfterHook(
  ctx: HostContext,
  core: Core,
  event: ToolHookEvent,
): Promise<void> {
  if (isMomentTool(event.tool)) {
    const moment = await core.toolMomentInfo(event.sessionID, event.id);
    if (event.status === "completed" && moment) {
      await ctx.session.synthetic({
        sessionID: event.sessionID,
        text: moment,
      });
    }
  }
}

// The event pump: the session lifecycle's capture side. A throw inside
// the loop is said and the pump keeps its subscription — one malformed
// event never ends the mail.
function startEventPump(ctx: HostContext, core: Core): () => void {
  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        signal: controller.signal,
      })) {
        const data = event.data || {};
        switch (event.type) {
          case "session.created":
            core.sessionCreated(
              asString(data.sessionID),
              asString(data.parentID) || undefined,
            );
            break;
          // The replayable boundary for one assistant text block; the
          // streaming deltas beside it are live-only fragments.
          case "session.text.ended":
            core.assistantText(asString(data.sessionID), asString(data.text));
            break;
          // The end of a turn is the end of its execution, however it ended.
          case "session.execution.succeeded":
          case "session.execution.failed":
          case "session.execution.interrupted":
            core.sessionIdle(asString(data.sessionID));
            break;
          case "session.compacted":
            core.sessionCompacted(asString(data.sessionID));
            break;
          case "session.deleted":
            core.sessionDeleted(asString(data.sessionID));
            break;
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error(`[memory] event subscription failed: ${error}`);
      }
    }
  })();

  return () => controller.abort();
}

export default {
  id: "memory-store",
  setup,
  formatSessionOpen,
};
