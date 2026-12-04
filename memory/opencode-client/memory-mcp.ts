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
// cycle), and the sessions that received the note (once per session,
// the way sessionOpenDone settles its block).
export type McpHealState = {
  setting: ConfigGetter;
  daemonUrl: string;
  declaredApp: string;
  declaredInitiator: "agent" | "human";
  mcpRegistration: { current: { dispose: () => Promise<void> } | undefined };
  mcpHealBusy: boolean;
  mcpHealBusyUntil: number;
  mcpNoted: Set<string>;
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
  };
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

// One prompt's heal attempt: cycle at most once. The outcome folds the
// no-action cases (connected, pending, an unreadable status) into
// "healthy": none of them cycles, and none of them notes.
async function doMcpHeal(
  state: McpHealState,
  surface: McpHealSurface,
): Promise<"healthy" | "recovered" | "unconfirmed"> {
  const before = await memoryServerStatus(surface);
  if (before.row === "present") {
    if (before.status === "connected") state.mcpHealBusyUntil = 0;
    if (before.status !== "failed" && before.status !== "disabled")
      return "healthy";
  }
  const now = Date.now();
  if (state.mcpHealBusy || now < state.mcpHealBusyUntil) return "unconfirmed";
  state.mcpHealBusy = true;
  try {
    // The cycle: dispose the old registration (its transform drops out
    // and the Mcp service removes the entry), then register again. A
    // plain set alone cannot revive an entry whose config is unchanged —
    // the reconcile skips deep-equal configs (opencode v2.4.4,
    // core/src/mcp/index.ts).
    const handle = state.mcpRegistration.current;
    if (handle) await handle.dispose();
    const registered = await surface.transform((editor) => {
      editor.set("memory", {
        type: "remote",
        url: mcpUrlOf(state),
      });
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

// The prompt hook's entry: the heal plus the note's one-time discipline.
// A host without the list surface takes the silent no-op. The note
// marks its session even when the injection later fails — the next
// prompt retries the cycle regardless, and a per-session note is once
// per session.
export async function doMcpRecover(
  state: McpHealState,
  surface: McpHealSurface | undefined,
  sessionID: string,
): Promise<string | undefined> {
  if (!surface) return undefined;
  const outcome = await doMcpHeal(state, surface);
  if (outcome !== "unconfirmed") return undefined;
  if (state.mcpNoted.has(sessionID)) return undefined;
  state.mcpNoted.add(sessionID);
  return MCP_UNCONFIRMED_NOTE;
}
