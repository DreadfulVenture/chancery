// The MCP live-recovery leg: the prompt hook's repair of the location's
// memory MCP registration, and the one-time note when a repair cannot
// be confirmed. Background, pinned to opencode v2.4.4:
//
// The memory MCP server exists only because the plugin registered it
// (memory.ts setup, ctx.mcp.transform), and that registration is scoped
// to the plugin activation (core/src/state.ts: closing the owning Scope
// removes the transform). When the registration's connection dies — a
// daemon restart in a deploy severs it — the entry fails and, without
// the mcp_resilience flag (off in release builds), never revives; the
// connection's stop announces the tool loss and every session's tool
// list drops the memory tools. A prompt is the repair moment: the
// session prompt hook runs at prompt admission (core/src/session/
// prompt.ts SessionPrompt.prepare), before the turn's tool snapshot
// (core/src/session/context.ts select, whose mcpTools.flush gives a
// still-connecting server a startup grace), so a heal here lands on
// this same turn's tool list.
//
// The leg reads the memory row's status; absent, failed or disabled
// cycles the registration — never pending, which is an attempt in
// flight. opencode v2.4.4 resolves an awaited ctx.mcp.transform only
// after the Mcp service has replaced the server and run its connection
// start (core/src/state.ts State.transform awaits its notify;
// core/src/mcp/index.ts replaceServer awaits entry.connection.start,
// which connects and lists tools), so the re-read right after decides
// the outcome honestly. A cycle that cannot confirm the connection
// backs off, and the session that prompted answers the note.
//
// The status alone cannot see every loss. Both of a session's tool
// surfaces — the direct list and the Code Mode catalog — are cut from
// one registry snapshot (core/src/tool.ts Tool.snapshot), and the
// registry's MCP tools track mcp.tools(), which serves a server's
// listing only while its connection holds it (core/src/mcp/index.ts
// serverTools). A deploy can leave the connection reading connected
// while the surface dropped the tools anyway; the heal therefore also
// reads what the session's last model request actually carried, via
// the context hook's record (recordSurfaceTools), and cycles a
// connected server whose surface lost the memory tools.

import {
  MCP_HEAL_BACKOFF_MS_DEFAULT,
  debug,
  disposeOf,
  asRow,
  asString,
  mcpUrlOf,
  type ConfigGetter,
} from "./memory-core.ts";

// The heal's own state, one subgroup of the core: the registration
// handle setup stored, the in-flight guard and backoff window (one
// slot, not a map — the registration is the location's, and
// overlapping prompts of different sessions contend for the same
// cycle), the sessions that received the note (once per session,
// the way sessionOpenDone settles its block), and the tool-surface
// record: whether the session's last model request actually carried
// memory tools, and how many surface-driven cycles ran without the
// record turning present again.
export type McpHealState = {
  setting: ConfigGetter;
  daemonUrl: string;
  declaredApp: string;
  declaredInitiator: "agent" | "human";
  mcpRegistration: { current: { dispose: () => Promise<void> } | undefined };
  mcpHealBusy: boolean;
  mcpHealBusyUntil: number;
  mcpNoted: Set<string>;
  surface: { current: "present" | "absent" | undefined };
  surfaceCycles: number;
};

export function healStateOf(input: {
  setting: ConfigGetter;
  daemonUrl: string;
  declaredApp: string;
  declaredInitiator: "agent" | "human";
}): McpHealState {
  return {
    setting: input.setting,
    daemonUrl: input.daemonUrl,
    declaredApp: input.declaredApp,
    declaredInitiator: input.declaredInitiator,
    mcpRegistration: { current: undefined },
    mcpHealBusy: false,
    mcpHealBusyUntil: 0,
    mcpNoted: new Set(),
    surface: { current: undefined },
    surfaceCycles: 0,
  };
}

// The registration's config, in both places that register the server
// (setup and the heal's cycle), so the two never drift. `codemode:
// false` is pinned, not defaulted: opencode v2.4.4 keeps an MCP
// server's tools off the Code Mode catalog only when the server
// config says so (core/src/tool/mcp.ts registers each tool with the
// config's codemode; core/src/tool.ts Tool.snapshot splits on it),
// and the memory tools' surface is the direct list, where they have
// always been called. An explicit false survives any change to what
// an unset field is read as.
export function memoryServerConfig(url: string): {
  type: "remote";
  url: string;
  codemode: false;
} {
  return { type: "remote", url, codemode: false };
}

// The context hook's record: the tool names the session's last model
// request actually carried. The hook fires after that request's
// snapshot was cut, so the record trails the surface by one request;
// the heal reads it as evidence of the surface's state, and the next
// prompt acts on it. A session that has made no request yet records
// nothing — no claim, no cycle.
export function recordSurfaceTools(state: McpHealState, tools: unknown): void {
  const names = tools && typeof tools === "object" ? Object.keys(tools) : [];
  state.surface.current = names.some((name) => name.startsWith("memory_"))
    ? "present"
    : "absent";
}

// The MCP surface the heal leg rides, narrowed to what it touches (the
// stamps legs' sessionApi shape). The list reply is read defensively:
// the Promise adapter returns the endpoint's decoded success
// ({ location, data }); anything else rides the fallbacks.
export type McpHealSurface = {
  list: () => Promise<unknown>;
  transform: (
    callback: (editor: {
      set: (name: string, config: unknown) => void;
    }) => unknown,
  ) => Promise<unknown>;
};

// The memory row's status, one read of a ctx.mcp.list reply. "absent"
// is an unregistered server; "unknown" is a row whose status could not
// be read — untellable, and never worth a cycle against.
type McpHealth = { row: "absent" } | { row: "present"; status: string };
async function memoryServerStatus(surface: McpHealSurface): Promise<McpHealth> {
  let reply: unknown;
  try {
    reply = await surface.list();
  } catch (error) {
    debug("mcp.heal.list.failed", { error: String(error) });
    return { row: "present", status: "unknown" };
  }
  const list = Array.isArray(reply) ? reply : asRow(reply).data;
  if (!Array.isArray(list)) return { row: "present", status: "unknown" };
  for (const item of list) {
    const row = asRow(item);
    if (asString(row.name) !== "memory") continue;
    const status = asRow(row.status).status;
    return { row: "present", status: asString(status) || "unknown" };
  }
  return { row: "absent" };
}

// The heal's backoff: the optional knob (client.json / env) the tests
// shrink to exercise the retry; deployments get the 30s default.
const mcpHealBackoffMs = (state: McpHealState): number => {
  const raw =
    process.env.MEMORY_MCP_HEAL_BACKOFF_MS ||
    state.setting.settings.mcp_heal_backoff_ms;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : MCP_HEAL_BACKOFF_MS_DEFAULT;
};

// The one-time note a session reads when a cycle could not confirm the
// connection: the condition, the attempt, the remedies, and the
// discipline while the tools are gone.
const MCP_UNCONFIRMED_NOTE =
  "The memory tools are unavailable in this session: the memory MCP server is not connected, and the plugin's re-registration could not confirm a connection. Later prompts retry the reconnection, and restarting OpenCode also restores it. Until the server connects, memory reads and writes fail — if memory matters to this task, say plainly that it is unavailable.";

// The one-time note when the tools dropped from the session's surface
// while the server stayed connected — the failure a status check alone
// cannot see. The cycle has run; whether it landed is the next
// request's record to tell.
const MCP_SURFACE_NOTE =
  "The memory tools had gone missing from this session's tool surface while the memory MCP server stayed connected; the plugin re-registered the server to bring them back. If memory calls still fail, say plainly that memory is unavailable.";

// Surface-driven cycles without the record turning present in between.
// Two: the first cycle's tools may land after the record that triggered
// it was written, so one retry is fair; beyond that the loss is not one
// a registration cycle fixes (a deployment denying the tools by policy,
// say), and cycling would only churn a healthy connection. A record
// reading present resets the count.
const SURFACE_CYCLE_LIMIT = 2;

// One heal's outcome. "surface" marks the connected-but-empty path: the
// cycle ran and confirmed a connection, and the session still reads its
// note, because the loss itself is the reportable event.
type McpHealOutcome = "healthy" | "recovered" | "surface" | "unconfirmed";

// The registration cycle both paths share: dispose the old handle (its
// transform drops out and the Mcp service removes the entry), then
// register again. A plain set alone cannot revive an entry whose config
// is unchanged — the reconcile skips deep-equal configs (opencode
// v2.4.4, core/src/mcp/index.ts). `now` is the caller's clock reading,
// so the backoff lands on the decision moment, not the cycle's end.
async function cycleRegistration(
  state: McpHealState,
  surface: McpHealSurface,
  now: number,
): Promise<"recovered" | "unconfirmed"> {
  state.mcpHealBusy = true;
  try {
    const handle = state.mcpRegistration.current;
    if (handle) await handle.dispose();
    const registered = await surface.transform((editor) => {
      editor.set("memory", memoryServerConfig(mcpUrlOf(state)));
    });
    const dispose = disposeOf(registered);
    state.mcpRegistration.current = dispose ? { dispose } : undefined;
    const after = await memoryServerStatus(surface);
    if (after.row === "present" && after.status === "connected") {
      state.mcpHealBusyUntil = 0;
      return "recovered";
    }
    state.mcpHealBusyUntil = now + mcpHealBackoffMs(state);
    return "unconfirmed";
  } catch (error) {
    // A cycle that threw — a refusing dispose, a failed re-register —
    // answers unconfirmed and backs off like a failed fetch.
    state.mcpHealBusyUntil = now + mcpHealBackoffMs(state);
    console.error(`[memory] mcp heal failed: ${error}`);
    return "unconfirmed";
  } finally {
    state.mcpHealBusy = false;
  }
}

// The connected-but-empty path: the server reads connected while the
// session's last request carried no memory tools. Cycle, within the
// cap; a cycle the guard refuses or that cannot confirm answers
// unconfirmed like any other.
async function surfaceLossHeal(
  state: McpHealState,
  surface: McpHealSurface,
): Promise<McpHealOutcome> {
  const now = Date.now();
  if (state.mcpHealBusy || now < state.mcpHealBusyUntil) return "unconfirmed";
  if (state.surfaceCycles >= SURFACE_CYCLE_LIMIT) return "unconfirmed";
  state.surfaceCycles++;
  const outcome = await cycleRegistration(state, surface, now);
  return outcome === "recovered" ? "surface" : "unconfirmed";
}

// One prompt's heal attempt: cycle at most once. The outcome folds the
// no-action cases (connected with the tools present, pending, an
// unreadable status) into "healthy": none of them cycles, and none of
// them notes.
async function doMcpHeal(
  state: McpHealState,
  surface: McpHealSurface,
): Promise<McpHealOutcome> {
  const before = await memoryServerStatus(surface);
  if (before.row === "present") {
    if (before.status === "connected") {
      state.mcpHealBusyUntil = 0;
      // The connection lives; the last request's record decides. No
      // record yet — a session that has made no request — claims
      // nothing either way.
      if (state.surface.current !== "absent") {
        state.surfaceCycles = 0;
        return "healthy";
      }
      return surfaceLossHeal(state, surface);
    }
    if (before.status !== "failed" && before.status !== "disabled")
      return "healthy";
  }
  const now = Date.now();
  if (state.mcpHealBusy || now < state.mcpHealBusyUntil) return "unconfirmed";
  return cycleRegistration(state, surface, now);
}

// The prompt hook's entry: the heal plus the note's one-time discipline.
// A host without the list surface takes the silent no-op. The note
// marks its session even when the injection later fails — the next
// prompt retries the cycle regardless, and a per-session note is once
// per session. A surface loss notes too: the tools dropping while the
// connection lives is the event the session should hear about, whether
// or not the cycle that followed landed.
export async function doMcpRecover(
  state: McpHealState,
  surface: McpHealSurface | undefined,
  sessionID: string,
): Promise<string | undefined> {
  if (!surface) return undefined;
  const outcome = await doMcpHeal(state, surface);
  if (outcome === "healthy" || outcome === "recovered") return undefined;
  if (state.mcpNoted.has(sessionID)) return undefined;
  state.mcpNoted.add(sessionID);
  return outcome === "surface" ? MCP_SURFACE_NOTE : MCP_UNCONFIRMED_NOTE;
}
