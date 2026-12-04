// The MCP live-recovery leg: the prompt hook's repair of the location's
// memory MCP registration, and the one-time note when a repair cannot
// be confirmed or the server sits deliberately disabled. Background,
// pinned to opencode v2.4.4:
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
// The leg reads the memory row's status; absent or failed cycles the
// registration — never pending, which is an attempt in flight, and
// never disabled, which is a deliberate disconnect: the user's choice
// stays down, and the session that prompted takes the note instead.
// opencode v2.4.4 resolves an awaited ctx.mcp.transform only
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
  MCP_HEAL_TIMEOUT_MS,
  awaitWithTimeout,
  debug,
  disposeOf,
  asRow,
  asString,
  mcpUrlOf,
  msKnob,
  type ConfigGetter,
} from "./memory-core.ts";

// The heal's own state, one subgroup of the core: the registration
// handle setup stored, the in-flight guard and backoff window (one
// slot, not a map — the registration is the location's, and
// overlapping prompts of different sessions contend for the same
// cycle), the sessions that received the note (once per session per
// outage episode — a connected observation with the tools back clears
// the ledger, so a later outage warns again), and the tool-surface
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
// shrink to exercise the retry; deployments get the 30s default. A zero
// is a value — the deployment asked for no window.
const mcpHealBackoffMs = (state: McpHealState): number =>
  msKnob(
    process.env.MEMORY_MCP_HEAL_BACKOFF_MS,
    state.setting.settings.mcp_heal_backoff_ms,
    MCP_HEAL_BACKOFF_MS_DEFAULT,
  );

// The one-time note a session reads when a cycle could not confirm the
// connection: the condition, the attempt, the remedies, and the
// discipline while the tools are gone.
const MCP_UNCONFIRMED_NOTE =
  "The memory tools are unavailable in this session: the memory MCP server is not connected, and the plugin's re-registration could not confirm a connection. Later prompts retry the reconnection, and restarting OpenCode also restores it. Until the server connects, memory reads and writes fail — if memory matters to this task, say plainly that it is unavailable.";

// The one-time note for a deliberately disconnected server: no cycle
// runs against the user's choice, and the session still learns why its
// memory tools are gone.
const MCP_DISABLED_NOTE =
  "The memory tools are unavailable in this session: the memory MCP server is disabled. The plugin treats a disabled server as a deliberate disconnect and does not re-register it; re-enabling the server restores the tools on a later prompt. Until then, memory reads and writes fail — if memory matters to this task, say plainly that it is unavailable.";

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
// note, because the loss itself is the reportable event. "busy" is the
// guard's no-action (a heal still trying never notes), and "disabled"
// is the deliberate disconnect (no cycle, but the note).
type McpHealOutcome =
  | "healthy"
  | "recovered"
  | "surface"
  | "busy"
  | "disabled"
  | "unconfirmed";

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
    state.mcpRegistration.current = undefined;
    // The dispose is bounded like every daemon-facing await: at
    // opencode v2.4.4 a hung connection.start holds the per-name lock
    // and this dispose queues on it, so an unbounded await hangs the
    // leg and the prompt hook with it. A hung or refusing dispose is
    // said, the cycle goes on, and the next cycle retries with
    // whatever handle the state holds.
    if (handle) {
      try {
        await awaitWithTimeout(
          "mcp heal dispose",
          MCP_HEAL_TIMEOUT_MS,
          handle.dispose(),
        );
      } catch (error) {
        console.error(`[memory] mcp heal dispose failed: ${error}`);
      }
    }
    await registerHealServer(state, surface);
    const after = await memoryServerStatus(surface);
    if (after.row === "present" && after.status === "connected") {
      state.mcpHealBusyUntil = 0;
      return "recovered";
    }
    state.mcpHealBusyUntil = now + mcpHealBackoffMs(state);
    return "unconfirmed";
  } catch (error) {
    // A cycle that threw — a failed re-register, a transform that
    // outlived its wait — answers unconfirmed and backs off like a
    // failed fetch.
    state.mcpHealBusyUntil = now + mcpHealBackoffMs(state);
    console.error(`[memory] mcp heal failed: ${error}`);
    return "unconfirmed";
  } finally {
    state.mcpHealBusy = false;
  }
}

// The re-register: the same URL through a fresh transform, in the one
// shared config (memoryServerConfig) setup and the heal both use. The
// wait is bounded like every daemon-facing await; the handle capture is
// not — the transform's own promise records its dispose whenever it
// resolves, including after a timed-out wait whose registration may
// still complete, so the state ends holding the newest registration's
// handle and the next cycle can remove what this cycle created. That
// newest-handle outcome rests on the host's ordering: opencode v2.4.4
// serializes every Mcp reconcile on one semaphore (core/src/mcp/index.ts),
// so a later registration settles after an earlier one and the recorder
// keeps the later handle.
async function registerHealServer(
  state: McpHealState,
  surface: McpHealSurface,
): Promise<void> {
  const registered = surface.transform((editor) => {
    editor.set("memory", memoryServerConfig(mcpUrlOf(state)));
  });
  registered.then(
    (value) => {
      const dispose = disposeOf(value);
      if (dispose) state.mcpRegistration.current = { dispose };
    },
    () => {},
  );
  await awaitWithTimeout("mcp heal transform", MCP_HEAL_TIMEOUT_MS, registered);
}

// The connected-but-empty path: the server reads connected while the
// session's last request carried no memory tools. Cycle, within the
// cap; a cycle the guard refuses answers busy (a heal still trying
// never notes), one that cannot confirm answers unconfirmed like any
// other.
async function surfaceLossHeal(
  state: McpHealState,
  surface: McpHealSurface,
): Promise<McpHealOutcome> {
  const now = Date.now();
  if (state.mcpHealBusy || now < state.mcpHealBusyUntil) return "busy";
  if (state.surfaceCycles >= SURFACE_CYCLE_LIMIT) return "unconfirmed";
  state.surfaceCycles++;
  const outcome = await cycleRegistration(state, surface, now);
  return outcome === "recovered" ? "surface" : "unconfirmed";
}

// One prompt's heal attempt: cycle at most once. The no-action cases:
// "healthy" (connected with the tools present, pending, an unreadable
// status — none of them cycle, none of them note), "busy" (a cycle in
// flight or inside its backoff window — a heal still trying is not a
// failed one, so it never notes), and "disabled" (a deliberate
// disconnect — no cycle, but the session takes the note).
async function doMcpHeal(
  state: McpHealState,
  surface: McpHealSurface,
): Promise<McpHealOutcome> {
  const before = await memoryServerStatus(surface);
  if (before.row === "present") {
    if (before.status === "connected") {
      state.mcpHealBusyUntil = 0;
      // The connection lives; the last request's record decides. A
      // record not reading absent — the tools present, or no request
      // yet to claim either way — ends the outage episode: the
      // surface cap re-arms and the note ledger clears. An absent
      // record is the surface loss, the connected-but-empty path
      // below, and the session's note stays once.
      if (state.surface.current !== "absent") {
        state.surfaceCycles = 0;
        state.mcpNoted.clear();
        return "healthy";
      }
      return surfaceLossHeal(state, surface);
    }
    if (before.status === "disabled") return "disabled";
    if (before.status !== "failed") return "healthy";
  }
  const now = Date.now();
  if (state.mcpHealBusy || now < state.mcpHealBusyUntil) return "busy";
  const outcome = await cycleRegistration(state, surface, now);
  // The note ledger clears here, not in the shared cycle: a
  // surface-driven cycle's recovery is not a connection recovery, and
  // its session's note stays once.
  if (outcome === "recovered") state.mcpNoted.clear();
  return outcome;
}

// The prompt hook's entry: the heal plus the note's one-time discipline.
// A host without the list surface takes the silent no-op. The note
// marks its session even when the injection later fails — the next
// prompt retries the cycle regardless, and a per-session note is once
// per session. A disabled server never cycles but still notes: the
// session's memory tools are gone and it deserves to know why. A
// surface loss notes too: the tools dropping while the connection
// lives is the event the session should hear about, whether or not the
// cycle that followed landed.
export async function doMcpRecover(
  state: McpHealState,
  surface: McpHealSurface | undefined,
  sessionID: string,
): Promise<string | undefined> {
  if (!surface) return undefined;
  const outcome = await doMcpHeal(state, surface);
  if (outcome === "healthy" || outcome === "recovered" || outcome === "busy")
    return undefined;
  const note =
    outcome === "disabled"
      ? MCP_DISABLED_NOTE
      : outcome === "surface"
        ? MCP_SURFACE_NOTE
        : MCP_UNCONFIRMED_NOTE;
  if (state.mcpNoted.has(sessionID)) return undefined;
  state.mcpNoted.add(sessionID);
  return note;
}
