// The plugin core: the state the daemon round trips ride, and the leg
// factories that bind the hook payload shapes to it — the origin and
// lineage legs, the tool-moment delivery, the compliance ladder, the
// session-start block, and the capture legs. Everything here was the
// entry module's createCore; the entry composes the legs and owns the
// hook wiring.

import {
  COMPLIANCE_BACKOFF_MS,
  COMPLIANCE_PULL_TOOLS,
  COMPLIANCE_TIMEOUT_MS,
  SESSION_OPEN_BACKOFF_MS_DEFAULT,
  SESSION_OPEN_TIMEOUT_MS,
  TOOL_MOMENT_BACKOFF_MS,
  TOOL_MOMENT_TIMEOUT_MS,
  TRIVIAL_PROMPT,
  debug,
  enqueue,
  formatCompliance,
  formatSessionOpen,
  formatToolMoment,
  loadConfig,
  momentEvent,
  requestWithTimeout,
  msKnob,
  configPath,
  mcpUrlOf,
  TOOLS_WITH_CWD,
  type CaptureRecord,
  type ConfigGetter,
  type ToolMomentResponse,
  asRow,
  asString,
  complianceReply,
  sessionOpenReply,
  toolMomentReply,
} from "./memory-core.ts";
import {
  healStateOf,
  doMcpRecover,
  type McpHealState,
  type McpHealSurface,
} from "./memory-mcp.ts";

// The core the entry's hooks drive: createCore's bound legs. The entry
// wires these against the hook payloads; the type rides the factory's
// own inference.
export type Core = ReturnType<typeof createCore>;

// One client instance's mutable state: the config surfaces, the project
// root, and the per-session maps every leg reads and prunes. The maps'
// roles carry their comments.
export type CoreState = {
  setting: ConfigGetter;
  queueDir: string;
  daemonUrl: string;
  root: string;
  compacting: Set<string>;
  childSessions: Set<string>;
  topLevelSessions: Set<string>;
  // Driven `opencode run` sessions register their parent link once — the
  // first prompt is the reliable moment (session.created does not always
  // fire in run mode), and the guard keeps it a one-time line.
  drivenRegistered: Set<string>;
  assistantParts: Map<string, string[]>;
  // Sessions whose session-start block is settled: either delivered or
  // answered with the honest silence of "no KB for this repo". Survives
  // compaction — once per session means once per session. Overlapping
  // prompts must not double-fetch, and a wedged daemon must not collect
  // a timeout from every prompt.
  sessionOpenDone: Set<string>;
  sessionOpenBusy: Set<string>;
  sessionOpenBusyUntil: Map<string, number>;
  // The session-start blocks riding the context hook (the request-scoped
  // route, doSessionOpenContext): sessions whose waking turn was a
  // synthetic — the prompt hook never ran — hold their settled block text
  // here, and every primary request re-pushes it onto the system array.
  // The prompt-hook routes never enter this map; their block lives in
  // stored history, and re-pushing on top of it would deliver twice.
  sessionOpenRiding: Map<string, string>;
  toolMomentBusyUntil: Map<string, number>;
  // The compliance turn leg backs off the same way a refused delivery does:
  // a wedged daemon must not collect a timeout from every prompt.
  complianceBusyUntil: Map<string, number>;
  // The informational block a before-hook fetch produced, waiting for the
  // after-hook that renders it beside the tool's output. Keyed by
  // `session\0call` — concurrent tool calls in one session correlate
  // their halves through the call id, not the session.
  toolMomentPending: Map<string, ToolMomentResponse>;
  declaredInitiator: "agent" | "human";
  // The MCP live-recovery leg's state, the leg's own module owns the
  // shape (memory-mcp.ts): the registration handle, the cycle's guard
  // and backoff, the noted sessions.
  mcpHeal: McpHealState;
  // The client identity the daemon keys sessions by and stamps onto
  // writes: the deployment's declaration, riding the MCP connection's
  // URL and every payload row together (the daemon keys lineage and
  // compliance on the pair, so split values would split the registry).
  // One client serves several surfaces; the plugin's opencode default
  // covers every deployment that declares nothing.
  declaredApp: string;
};

// The deployment's declarations the registry keys on: who starts this
// client's sessions (the lineage gate's initiator, PRD
// 20261114-lineage-gated-writes) and which client it is. A deployment
// whose sessions are all agent-driven (the webhook bot) declares both in
// client.json or env; a session with a parent, one driven through
// MEMORY_PARENT_CONVERSATION_ID, or one whose registered origin link
// marks it agent-started, is agent-started by construction; everything
// else is the human's own session. Each value rides the connection URL
// (the deployment's default for this client) and every capture row's
// payload — never a model-supplied argument.
function declaredDeclarations(setting: ConfigGetter): {
  initiator: "agent" | "human";
  app: string;
} {
  const initiator = (
    process.env.MEMORY_INITIATOR ||
    asString(setting.settings.initiator) ||
    ""
  ).toLowerCase();
  return {
    initiator: initiator === "agent" ? "agent" : "human",
    app: process.env.MEMORY_APP || asString(setting.settings.app) || "opencode",
  };
}

// The read inside the factory: tests point this at a fake daemon and a
// queue by writing client.json before calling setup().
export function coreState(input: {
  directory?: string;
  worktree?: string;
}): CoreState {
  const setting = loadConfig();
  const queueDir = setting("queue_dir", "MEMORY_QUEUE_DIR");
  const daemonUrl = setting("daemon_url", "MEMORY_DAEMON_URL");
  const declarations = declaredDeclarations(setting);
  const root = input.directory || input.worktree || process.cwd();
  // Every location the plugin resolved. A client pointed at the wrong port
  // or a stale queue behaves exactly like one with nothing to say.
  debug("plugin.start", {
    config: configPath(),
    daemon: daemonUrl,
    queue: queueDir,
    root,
    app: declarations.app,
  });
  return {
    setting,
    queueDir,
    daemonUrl,
    root,
    declaredApp: declarations.app,
    compacting: new Set(),
    childSessions: new Set(),
    topLevelSessions: new Set(),
    drivenRegistered: new Set(),
    assistantParts: new Map(),
    sessionOpenDone: new Set(),
    sessionOpenBusy: new Set(),
    sessionOpenBusyUntil: new Map(),
    sessionOpenRiding: new Map(),
    toolMomentBusyUntil: new Map(),
    complianceBusyUntil: new Map(),
    toolMomentPending: new Map(),
    mcpHeal: healStateOf({
      setting,
      daemonUrl,
      declaredApp: declarations.app,
      declaredInitiator: declarations.initiator,
    }),
    declaredInitiator: declarations.initiator,
  };
}

// The dispatch stamp's keys (PRJ-343): a worker session carries
// `chancery.coordinatedBy` in durable session metadata, naming the
// session that dispatched it. The plugin runs in the worker's process,
// so the worker's own session row is the record of it; read live through
// the session domain rather than from the event pump, whose delivery can
// race the brief's first prompt. The coordinator stamp keeps driving the
// director's mail machinery and the wake ordering: the coalescing check
// reads it and nothing else.
const DIRECTOR_STAMP = "chancery";
const DIRECTOR_DIRECTOR = "coordinatedBy";
// The origin declaration (ADR 20261124-session-origin-signal): the
// create-time record a programmatic spawn stamps beside the
// coordinator stamp, `{ initiator, parent }` — the cross-tool lineage
// signal. Whatever tool spawned the session declares it, and the
// vocabulary deliberately avoids opencode's `agent` word (that names
// the persona role); the store's own vocabulary is applied at this
// client, the signal's one mapping point.
const ORIGIN_STAMP = "chancery_origin";
// The memory-write declaration (DV-626 review 22016): the creation seat
// stamps its gate decision beside the origin record, and the before-hook
// refuses the write tools for a session whose seat decided "denied".
const MEMORY_WRITES_STAMP = "chancery_memory_writes";

// The origin record parsed, or null — undeclared. A value that does
// not parse exactly (an initiator outside the vocabulary, or a parent
// that is missing, non-string, or blank after trimming) reads as
// undeclared, never as programmatic: absence is the human default, so
// a half-written record or an unrelated stamp under a different key
// cannot invent a parent link. The one exception the vocabulary grants
// is the parentless-program declaration (review 589's reconciliation,
// PRJ-514): a programmatic spawn whose creating side is not itself a
// session declares parent null explicitly, and the row registers as an
// agent root. The parent trims before it is trusted, the way the
// driven path trims its external pointer: only a usable, trimmed id
// registers or declares a parent.
export type OriginRecord =
  | { initiator: "human" | "program"; parent: string }
  | { initiator: "program"; parent: null };
export const originRecordOf = (raw: unknown): OriginRecord | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as { initiator?: unknown; parent?: unknown };
  if (value.initiator === "program" && value.parent === null) {
    return { initiator: "program", parent: null };
  }
  if (
    (value.initiator === "human" || value.initiator === "program") &&
    typeof value.parent === "string" &&
    value.parent.trim()
  ) {
    return { initiator: value.initiator, parent: value.parent.trim() };
  }
  return null;
};

// One lookup, every stamp consumer shared (PRJ-510): the coordinator
// stamp and the origin declaration ride one durable metadata bag, so
// one session.get answers the coalescing boolean (PRJ-344) and the
// lineage registration together, and one prompt pays one session.get.
// A failed live read answers nothing and caches nothing — the session
// keeps today's route for this prompt and the lookup is paid again
// next prompt, so a transient blip never hardens into an answer. A
// settled read caches both fields; an absent stamp parses as null,
// never as a read failure.
export type SessionStamps = {
  coordinator: string | null;
  origin: OriginRecord | null;
  // The creation seat's memory-write declaration (DV-626 review
  // 22016): "denied" refuses the session's memory-write calls at the
  // client, a gate the model's own words cannot bypass — the seat that
  // created the session already decided who its words may teach.
  // Absent or any other value reads as allowed: the denial is the
  // caller's explicit word, not the plugin's inference.
  memoryWrites: string | null;
};
export type StampState = CoreState & {
  // The sessions' settled stamp reads.
  sessionStamps: Map<string, SessionStamps>;
  // The sessions whose declaration registered a lineage link: one-time
  // per session lifetime, the way driven adoption is; cleared on
  // delete, so a re-prompted session re-looks-up and re-links.
  dispatchLinked: Set<string>;
};

export async function stampsOf(
  state: StampState,
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> },
  sessionID: string,
): Promise<SessionStamps | undefined> {
  const cached = state.sessionStamps.get(sessionID);
  if (cached) return cached;
  try {
    const info = await sessionApi.get({ sessionID });
    const metadata = asRow(asRow(info).metadata);
    const raw = asRow(metadata[DIRECTOR_STAMP])[DIRECTOR_DIRECTOR];
    const writes = metadata[MEMORY_WRITES_STAMP];
    const settled: SessionStamps = {
      coordinator: typeof raw === "string" && raw ? raw : null,
      origin: originRecordOf(metadata[ORIGIN_STAMP]),
      memoryWrites: typeof writes === "string" ? writes : null,
    };
    state.sessionStamps.set(sessionID, settled);
    return settled;
  } catch {
    debug("session.dispatch.lookup.failed", { session: sessionID });
    return undefined;
  }
}

// The client-side half of the allowed-author gate (DV-626 review
// 22016): a session whose creation seat declared its memory writes
// denied refuses the write tools here, before the call leaves the
// process. The gate is structural — the model's own prompt and words
// cannot bypass a client-layer refusal — and it rides the same one
// session.get the stamps already pay: a failed read answers no and the
// call proceeds, the same failure economics the stamps carry (the
// daemon's lineage gate still holds every steering write; the hole this
// leaves is at most one observation from one session whose host read
// failed, in the process that just served that read for the prompt).
export async function memoryWriteDeniedOf(
  state: StampState,
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> },
  sessionID: string,
): Promise<boolean> {
  const stamps = await stampsOf(state, sessionApi, sessionID);
  return stamps?.memoryWrites === "denied";
}

export async function isDirectorDispatched(
  state: StampState,
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> },
  sessionID: string,
): Promise<boolean> {
  const stamps = await stampsOf(state, sessionApi, sessionID);
  return Boolean(stamps?.coordinator);
}

// The dispatch carries no parent link, so the worker's registration
// line is the only way the session registry learns the structure
// (PRJ-510): parent = the declared record's parent session, initiator
// agent, the conversation chaining worker -> director session -> human
// root. That keeps the full write surface the lineage gate grants a
// line under a human root and attributes the worker's captured turns
// as agent voice (PRD 20261114-lineage-gated-writes).
// PRJ-344: opencode 2.2.5 promotes one inbox item per turn boundary.
// The director module queues the brief as the waking prompt, and this
// hook runs inside that prompt's admission — an item injected here as
// its own inbox entry lands ahead of the brief and wins the first
// boundary, leaving the brief to a boundary that may never come (a
// session whose first turn stalls dispatches zero tokens). For a
// director-dispatched session the block therefore coalesces into the
// waking prompt itself, through the hook's mutable prompt contract.
// Interactive sessions keep the synthetic injection: the contract
// there is configured and shipped as is. A dispatched wake whose
// waking turn is itself a synthetic runs no prompt hook at all; its
// block takes the context hook's request-scoped route instead
// (doSessionOpenContext below).
// One-time registration of the link the origin declaration carries,
// mirroring the driven adoption. A record declaring initiator
// "program" with a parent other than this session registers the row:
// a usable parent id chains the conversation under it, and a null
// parent — the parentless-program declaration — registers with no
// parent field at all, which the store's payload read resolves to no
// parent (memory/store memory_store/sync.py: `parent =
// payload.get("parent_conversation_id") or None`) and its walk seats
// as an agent root: unanchored, the observation-only grant. No
// record, a record that parses as undeclared, or a parent equal to
// this session's own id registers nothing and stays silent — the
// human default. A failed read enqueues nothing and marks nothing —
// the next prompt retries. Returns false when the read failed, so the
// caller knows the session's lineage state is still unresolved.
export async function adoptDispatchParent(
  state: StampState,
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> },
  sessionID: string,
): Promise<boolean> {
  const stamps = await stampsOf(state, sessionApi, sessionID);
  if (stamps === undefined) return false;
  const origin = stamps.origin;
  if (
    origin &&
    origin.initiator === "program" &&
    origin.parent !== sessionID &&
    !state.dispatchLinked.has(sessionID)
  ) {
    state.dispatchLinked.add(sessionID);
    const row: CaptureRecord = {
      kind: "session",
      conversation_id: sessionID,
      cwd: state.root,
      app: state.declaredApp,
      // A declared-programmatic session is started by its creating
      // agent, whatever the root above it is — the lineage walk
      // decides anchoring (the same rationale as a child session's
      // registration).
      initiator: "agent",
      ts: Date.now() / 1000,
    };
    if (origin.parent !== null) {
      row.parent_conversation_id = origin.parent;
    }
    enqueue(state.queueDir, row);
  }
  return true;
}

// The per-session initiator: a session with a parent, one driven
// through MEMORY_PARENT_CONVERSATION_ID, or one whose registered
// origin link marks it agent-started is agent-started by construction;
// everything else is the deployment's declaration.
export const initiatorOf = (
  state: StampState,
  sessionID: string,
): "agent" | "human" => {
  if (
    state.childSessions.has(sessionID) ||
    state.drivenRegistered.has(sessionID) ||
    state.dispatchLinked.has(sessionID)
  ) {
    return "agent";
  }
  return state.declaredInitiator;
};

// A driven `opencode run` has no session.created parent event: the
// outer side hands the pointer over through the environment, and this
// registration line is how the daemon learns the link (and that the
// session is agent-started). The outer side's own trusted layer set
// the variable; a model inside this session cannot change the fact
// that its process was launched with it. Unlike a native child, a
// driven session keeps capturing — its turns are the agent voice the
// drain stamps, and they stay in session search (PRD req 4).
export const adoptDrivenParent = (
  state: StampState,
  sessionID: string,
): void => {
  if (state.drivenRegistered.has(sessionID)) return;
  const parent = (process.env.MEMORY_PARENT_CONVERSATION_ID || "").trim();
  if (!parent || parent === sessionID) return;
  state.drivenRegistered.add(sessionID);
  enqueue(state.queueDir, {
    kind: "session",
    conversation_id: sessionID,
    parent_conversation_id: parent,
    cwd: state.root,
    app: state.declaredApp,
    initiator: "agent",
    ts: Date.now() / 1000,
  });
};

// The session-start block's backoff: the optional knob (client.json /
// env) the tests shrink to exercise the retry; deployments get the 30s
// default. A zero is a value — the deployment asked for no window.
const sessionOpenBackoffMs = (state: CoreState): number =>
  msKnob(
    process.env.MEMORY_SESSION_OPEN_BACKOFF_MS,
    state.setting.settings.session_open_backoff_ms,
    SESSION_OPEN_BACKOFF_MS_DEFAULT,
  );

// Tool-moment delivery (PRJ-170): what the enrolled tool_rules say
// when a bound tool is about to run. Deterministic on the daemon —
// a token comparison, not a similarity roll — so every fire
// delivers, and there is no per-session busy guard here: the route
// is cheap (no scorer, no gate), and skipping the fetch on overlap
// would skip the hold check, which is the one skip this channel
// must never take. Concurrent calls in one session correlate their
// before/after halves through the call id, not the session.
export async function doToolMoment(
  state: CoreState,
  sessionID: string,
  callID: string,
  tool: string,
  input: unknown,
): Promise<ToolMomentResponse | null> {
  if (!sessionID) return null;
  if (Date.now() < (state.toolMomentBusyUntil.get(sessionID) || 0)) return null;
  try {
    const event = momentEvent(tool, input);
    if (!event) return null;
    const response = await requestWithTimeout(
      `${state.daemonUrl}/tool-moment`,
      {
        app: state.declaredApp,
        conversation_id: sessionID,
        cwd: state.root,
        event,
      },
      TOOL_MOMENT_TIMEOUT_MS,
    );
    if (!response.ok) {
      debug("tool.moment.refused", {
        session: sessionID,
        status: response.status,
      });
      state.toolMomentBusyUntil.set(
        sessionID,
        Date.now() + TOOL_MOMENT_BACKOFF_MS,
      );
      return null;
    }
    return toolMomentReply.parse(await response.json());
  } catch (error) {
    state.toolMomentBusyUntil.set(
      sessionID,
      Date.now() + TOOL_MOMENT_BACKOFF_MS,
    );
    console.error(`[memory] tool-moment failed: ${error}`);
    return null;
  }
}

// The before-hook's hold leg: fetch the moment, and throw when the
// daemon held this execution. An informational fetch parks its block
// under the call id for the after-hook to render — the fire happened
// here, but the read lands beside the tool's own output.
export async function doToolMomentHold(
  state: CoreState,
  sessionID: string,
  callID: string,
  tool: string,
  input: unknown,
): Promise<void> {
  const data = await doToolMoment(state, sessionID, callID, tool, input);
  if (!data) return;
  if (data.held) {
    // The rejection IS the delivery (PRD req 2, holds ON): the error
    // text is the daemon's rendered block, and the call never ran.
    throw new Error(data.error);
  }
  if (data.deliveries && data.deliveries.length) {
    state.toolMomentPending.set(`${sessionID}\u0000${callID}`, data);
  }
}

// The after-hook's informational leg: renders and clears the pending
// block the before-hook's fetch parked under this call's id. No
// second fetch, and the entry is consumed unconditionally — a call
// that failed or was canceled after its fetch still clears it, so a
// stale block never narrates the wrong tool's output.
export function doToolMomentInfo(
  state: CoreState,
  sessionID: string,
  callID: string,
): string | null {
  const pendingKey = `${sessionID}\u0000${callID}`;
  const pending = state.toolMomentPending.get(pendingKey);
  state.toolMomentPending.delete(pendingKey);
  if (!pending || !pending.deliveries || !pending.deliveries.length)
    return null;
  return pending.deliveries.map(formatToolMoment).join("");
}

// The compliance ladder (PRD-179) — turn leg: one active prompt arrived.
// Content never leaves the client: the daemon sees only the event kind
// and the conversation. Child sessions count too — subagents do real
// work, and the ladder observes the session, not the org chart. Returns
// the framed reminder when a tier fired, null otherwise.
export async function doComplianceTurn(
  state: CoreState,
  sessionID: string,
  text: string,
): Promise<string | null> {
  if (
    !sessionID ||
    !text ||
    text.startsWith("/") ||
    TRIVIAL_PROMPT.test(text) ||
    state.compacting.has(sessionID)
  )
    return null;
  if (Date.now() < (state.complianceBusyUntil.get(sessionID) || 0)) return null;
  try {
    const response = await requestWithTimeout(
      `${state.daemonUrl}/compliance`,
      { type: "turn", app: state.declaredApp, conversation_id: sessionID },
      COMPLIANCE_TIMEOUT_MS,
    );
    if (!response.ok) {
      debug("compliance.refused", {
        session: sessionID,
        status: response.status,
      });
      state.complianceBusyUntil.set(
        sessionID,
        Date.now() + COMPLIANCE_BACKOFF_MS,
      );
      return null;
    }
    const section = complianceReply.parse(await response.json()).section;
    return section ? formatCompliance(section) : null;
  } catch (error) {
    state.complianceBusyUntil.set(
      sessionID,
      Date.now() + COMPLIANCE_BACKOFF_MS,
    );
    console.error(`[memory] compliance turn failed: ${error}`);
    return null;
  }
}

// The pull leg: the agent executed one of the reading verbs — the
// ladder's whole reset. Awaited so the state write settles before the
// tool's own execution continues; skipped silently when the daemon is
// unreachable, because a missed reset is corrected by the next pull.
export async function doCompliancePull(
  state: CoreState,
  sessionID: string,
  tool: string,
): Promise<null> {
  if (!sessionID || !COMPLIANCE_PULL_TOOLS.has(tool)) return null;
  try {
    const response = await requestWithTimeout(
      `${state.daemonUrl}/compliance`,
      {
        type: "pull",
        app: state.declaredApp,
        conversation_id: sessionID,
        tool,
      },
      COMPLIANCE_TIMEOUT_MS,
    );
    if (!response.ok) {
      debug("compliance.refused", {
        session: sessionID,
        status: response.status,
      });
    }
  } catch {
    debug("compliance.pull.failed", { session: sessionID });
  }
  return null;
}

// Marks the boundary and returns the note for the summarizing request,
// or nothing when this session is a subagent's.
export function doCompacting(
  state: CoreState,
  sessionID: string,
): string | undefined {
  if (state.childSessions.has(sessionID)) return;
  state.compacting.add(sessionID);
  enqueue(state.queueDir, {
    kind: "compaction",
    conversation_id: sessionID,
    trigger: "opencode",
    cwd: state.root,
    app: state.declaredApp,
    ts: Date.now() / 1000,
  });
  return "Memory store has consolidated the conversation at this compaction boundary. Recall before relying on details that may have been summarized away.";
}

// The session-start block, at most once per session: the standing KB
// doc plus the opening request's top-k facts. Rides the first real
// prompt because that is where the request exists to match against;
// this route makes no LLM call, and a "continue" opening still
// deserves the arc. A failed fetch leaves the gate unset, so the next
// prompt retries (the pending-list heal pattern); an answer — block
// or honest silence — settles the session for good.
export async function doSessionOpen(
  state: CoreState,
  sessionID: string,
  text: string,
): Promise<string | undefined> {
  if (state.sessionOpenDone.has(sessionID)) return;
  if (state.childSessions.has(sessionID) || state.compacting.has(sessionID))
    return;
  if (!text || text.startsWith("/")) return;
  if (Date.now() < (state.sessionOpenBusyUntil.get(sessionID) || 0)) return;
  if (state.sessionOpenBusy.has(sessionID)) return;
  state.sessionOpenBusy.add(sessionID);
  try {
    const response = await requestWithTimeout(
      `${state.daemonUrl}/session-open`,
      { prompt: text, cwd: state.root, conversation_id: sessionID },
      SESSION_OPEN_TIMEOUT_MS,
    );
    if (!response.ok) {
      debug("session.open.refused", {
        session: sessionID,
        status: response.status,
      });
      state.sessionOpenBusyUntil.set(
        sessionID,
        Date.now() + sessionOpenBackoffMs(state),
      );
      return;
    }
    const data = sessionOpenReply.parse(await response.json());
    state.sessionOpenDone.add(sessionID);
    if (!data.doc) return;
    return formatSessionOpen(data);
  } catch (error) {
    console.error(`[memory] session-open failed: ${error}`);
    state.sessionOpenBusyUntil.set(
      sessionID,
      Date.now() + sessionOpenBackoffMs(state),
    );
  } finally {
    state.sessionOpenBusy.delete(sessionID);
  }
}

// The session-start block's request-scoped route — the synthetic-led twin
// of the coalescing route above: a dispatched session whose waking turn
// arrived as a synthetic (watch mail, a director brief admitted to the
// inbox) never runs the prompt hook, so nothing settles the block through
// it. The context hook fires for that session's first primary request
// anyway, and this leg rides it: the same guards and the same one fetch,
// the block pushed onto the request's live system array instead of
// stored history. Request-scoped on purpose — the block re-rides every
// request, so it survives compaction by re-injection, and it never
// occupies history, where the deployed provider folds a reminder-only
// lead into a bare period (director.ts:85-110 recon): a persisted
// block-synthetic would promote at the next boundary, folded and too
// late for the first turn. A fetch that failed or a session settled
// elsewhere answers undefined and nothing rides yet — the retry and the
// prompt-hook routes own their own turns.
export async function doSessionOpenContext(
  state: StampState,
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> },
  sessionID: string,
  system: Array<{ type: string; text: string }>,
  wakingText: string,
): Promise<void> {
  const riding = state.sessionOpenRiding.get(sessionID);
  if (riding !== undefined) {
    system.push({ type: "text", text: riding });
    return;
  }
  if (!(await isDirectorDispatched(state, sessionApi, sessionID))) return;
  const open = await doSessionOpen(state, sessionID, wakingText);
  if (open === undefined) return;
  state.sessionOpenRiding.set(sessionID, open);
  system.push({ type: "text", text: open });
}

// Captures the turn for the store. Nothing is delivered here: content
// never rides message arrival (ADR 20261104-retire-per-message-delivery)
// — this is the capture boundary, not a recall one.
export async function doUserPrompt(
  state: StampState,
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> },
  sessionID: string,
  text: string,
): Promise<void> {
  adoptDrivenParent(state, sessionID);
  if (state.childSessions.has(sessionID) || state.compacting.has(sessionID))
    return;
  // The origin declaration's registration row must precede this session's
  // first capture row in the queue: the drain registers a conversation
  // from the first payload that names it, and a turn registering
  // first would create the row with the deployment's default
  // initiator — agent prose stamped human voice. A failed stamp read
  // captures nothing this prompt and retries on the next one.
  if (!(await adoptDispatchParent(state, sessionApi, sessionID))) return;
  if (!text || text.startsWith("/") || TRIVIAL_PROMPT.test(text)) return;
  state.topLevelSessions.add(sessionID);
  enqueue(state.queueDir, {
    role: "user",
    text,
    cwd: state.root,
    app: state.declaredApp,
    conversation_id: sessionID,
    initiator: initiatorOf(state, sessionID),
    ts: Date.now() / 1000,
  });
}

export function doSessionCreated(
  state: StampState,
  sessionID: string,
  parentID?: string,
): void {
  if (parentID) {
    state.childSessions.add(sessionID);
    // Children skip capture, so this registration line is the registry's
    // only signal about them: provenance and the structural parent link
    // ride it. The daemon's drain handles kind:"session" upstream.
    enqueue(state.queueDir, {
      kind: "session",
      conversation_id: sessionID,
      parent_conversation_id: parentID,
      cwd: state.root,
      app: state.declaredApp,
      // A child session is started by its parent agent, whatever the
      // root above it is — the lineage walk decides anchoring.
      initiator: "agent",
      ts: Date.now() / 1000,
    });
    return;
  }
  adoptDrivenParent(state, sessionID);
}

// Assistant turns flush at the end of the turn: long enough to be
// useful, never partial (the drain classifies anyway — the plugin
// stays dumb).
export function doAssistantText(
  state: CoreState,
  sessionID: string,
  text: string,
): void {
  if (!state.topLevelSessions.has(sessionID)) return;
  const parts = state.assistantParts.get(sessionID) || [];
  parts.push(text || "");
  state.assistantParts.set(sessionID, parts);
}

export function doSessionIdle(state: StampState, sessionID: string): void {
  const parts = state.assistantParts.get(sessionID);
  if (!parts || !state.topLevelSessions.has(sessionID)) return;
  const text = parts.join(" ").trim();
  if (text.length >= 100) {
    enqueue(state.queueDir, {
      role: "assistant",
      text,
      cwd: state.root,
      app: state.declaredApp,
      conversation_id: sessionID,
      initiator: initiatorOf(state, sessionID),
      ts: Date.now() / 1000,
    });
  }
  state.assistantParts.delete(sessionID);
}

export function doSessionCompacted(state: CoreState, sessionID: string): void {
  state.compacting.delete(sessionID);
}

export function doSessionDeleted(state: StampState, sessionID: string): void {
  state.compacting.delete(sessionID);
  state.topLevelSessions.delete(sessionID);
  state.childSessions.delete(sessionID);
  state.assistantParts.delete(sessionID);
  state.sessionOpenDone.delete(sessionID);
  state.sessionOpenBusy.delete(sessionID);
  state.sessionOpenBusyUntil.delete(sessionID);
  state.sessionOpenRiding.delete(sessionID);
  state.sessionStamps.delete(sessionID);
  state.dispatchLinked.delete(sessionID);
  state.toolMomentBusyUntil.delete(sessionID);
  state.complianceBusyUntil.delete(sessionID);
  state.mcpHeal.mcpNoted.delete(sessionID);
  for (const key of state.toolMomentPending.keys()) {
    if (key.startsWith(`${sessionID}\u0000`))
      state.toolMomentPending.delete(key);
  }
}

// The core the entry's hooks drive: the legs bound to one state. The
// object's methods were the entry's createCore methods, byte for byte
// in behavior; each rides its module-level do* leg above.
export function createCore({
  directory,
  worktree,
  sessionApi,
}: {
  directory?: string;
  worktree?: string;
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> };
}) {
  const state = coreState({ directory, worktree }) as StampState;
  state.sessionStamps = new Map();
  state.dispatchLinked = new Set();
  return {
    root: state.root,
    initiatorOf: (sessionID: string) => initiatorOf(state, sessionID),
    // The heal leg's state: setup stores the registration handle here,
    // the leg cycles it (memory-mcp.ts).
    mcpHeal: state.mcpHeal,
    isDirectorDispatched: (sessionID: string) =>
      isDirectorDispatched(state, sessionApi, sessionID),
    // The request-scoped delivery leg (doSessionOpenContext): the
    // context hook's block push for sessions the prompt hook never saw.
    sessionOpenContext: (
      sessionID: string,
      system: Array<{ type: string; text: string }>,
      wakingText: string,
    ) => doSessionOpenContext(state, sessionApi, sessionID, system, wakingText),
    // The creation seat's write gate (DV-626 review 22016), resolved
    // against the same stamps the dispatch link reads.
    memoryWriteDenied: (sessionID: string) =>
      memoryWriteDeniedOf(state, sessionApi, sessionID),
    mcpUrl: mcpUrlOf(state),
    wantsCwd: (tool: string) => TOOLS_WITH_CWD.has(tool),
    ...momentSurface(state),
    ...lifecycleSurface(state, sessionApi),
  };
}

// The tool-moment moments: capture and the gates bound to a single tool
// call's lifetime.
function momentSurface(state: StampState) {
  return {
    toolMoment: (
      sessionID: string,
      callID: string,
      tool: string,
      input: unknown,
    ) => doToolMoment(state, sessionID, callID, tool, input),
    toolMomentHold: (
      sessionID: string,
      callID: string,
      tool: string,
      input: unknown,
    ) => doToolMomentHold(state, sessionID, callID, tool, input),
    toolMomentInfo: (sessionID: string, callID: string) =>
      doToolMomentInfo(state, sessionID, callID),
    complianceTurn: (sessionID: string, text: string) =>
      doComplianceTurn(state, sessionID, text),
    compliancePull: (sessionID: string, tool: string) =>
      doCompliancePull(state, sessionID, tool),
    // The MCP live-recovery leg: the heal plus the note's one-time
    // discipline. The surface narrows ctx.mcp (memory.ts); a host
    // without the list surface answers undefined — the silent no-op.
    mcpRecover: (surface: McpHealSurface | undefined, sessionID: string) =>
      doMcpRecover(state.mcpHeal, surface, sessionID),
  };
}

// The session lifecycle moments: open through deleted, each one state
// transition the daemon's conversation tracking rides.
function lifecycleSurface(
  state: StampState,
  sessionApi: { get(input: { sessionID: string }): Promise<unknown> },
) {
  return {
    compacting: (sessionID: string) => doCompacting(state, sessionID),
    sessionOpen: (sessionID: string, text: string) =>
      doSessionOpen(state, sessionID, text),
    userPrompt: (sessionID: string, text: string) =>
      doUserPrompt(state, sessionApi, sessionID, text),
    sessionCreated: (sessionID: string, parentID?: string) =>
      doSessionCreated(state, sessionID, parentID),
    assistantText: (sessionID: string, text: string) =>
      doAssistantText(state, sessionID, text),
    sessionIdle: (sessionID: string) => doSessionIdle(state, sessionID),
    sessionCompacted: (sessionID: string) =>
      doSessionCompacted(state, sessionID),
    sessionDeleted: (sessionID: string) => doSessionDeleted(state, sessionID),
  };
}
