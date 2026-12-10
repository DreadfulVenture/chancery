// The mail pump's working state and delivery: children this activation
// delivers for, the text buffered toward the next mail, the lazy
// adoption from the dispatch stamp, and the turn-end delivery that
// stores one report and sends at most one wake notice.

import type { DebugLog } from "./debug.ts";
import {
  CONTEXT_WARN_SHARE,
  measureUsage,
  promptTokensOf,
  tokensOf,
  transcriptSample,
  type ContextUsage,
  type UsageSample,
} from "./usage.ts";
import {
  NOTICE_DESCRIPTION,
  NOTICE_SOURCE,
  claimDelivery,
  noticeText,
  releaseDelivery,
  reportRowKey,
  storeReport,
  unreadReports,
} from "./reports.ts";
import { stampOf, stampRowOf } from "./stamps.ts";
import { archivedOf } from "./session-state.ts";
import {
  asRow,
  asString,
  type HostContext,
  type HostEvent,
  type SessionRow,
  type WorkerEntry,
} from "./types.ts";

// The pump's state, bounded like the original setup's maps — one entry
// per watched session, pruned by forget(). The maps' roles:
// - track/buffers/foreign: the adopted workers, their turn text, and the
//   sessions already checked and found unstamped or elsewhere.
// - usageSamples/stepModels/spentFallbacks: the usage stream's state
//   (PRJ-525) — one sample and one model ref per watched session, plus
//   the restart fallback's budget: one transcript read per session,
//   spent on the first read that finds no sample, whatever it finds.
// - stepStates/finalSteps: the step evidence the truncation verdict
//   reads (PRJ-499) — one open step's text sighting between its start
//   and its end, and the turn's newest ended step. A step whose start
//   was never seen (a mid-turn join) records nothing, so the verdict
//   stays "report": no evidence, no verdict.
export type Tracker = {
  track: Map<string, WorkerEntry>;
  buffers: Map<string, Array<{ text: string }>>;
  foreign: Set<string>;
  usageSamples: Map<string, UsageSample>;
  stepModels: Map<string, { providerID: string; id: string }>;
  spentFallbacks: Set<string>;
  stepStates: Map<string, { textSeen: boolean; open: boolean }>;
  finalSteps: Map<string, { finish: string; output: number; hadText: boolean }>;
  adopted: (
    sessionID: string,
    opts?: { onText?: boolean },
  ) => Promise<WorkerEntry | undefined>;
  forget: (sessionID: string) => void;
  contextUsage: (sessionID: string) => Promise<ContextUsage | undefined>;
};

// The worker record one adopted session gets: the stamp's fields, with
// the settled-turn flags a fresh adoption starts under.
function entryOf(
  info: SessionRow,
  director: string,
  onText: boolean,
): WorkerEntry {
  const stamp = stampRowOf(info.metadata);
  return {
    director,
    title: asString(info.title || stamp.slice) || "worker",
    directory: info.location?.directory,
    agent: info.agent || "worker",
    // The model pin rides the stamp, nothing recomputed.
    model: asString(stamp.model) || undefined,
    // A fresh adoption's next terminal settles one turn: either the one
    // already in flight (adopted mid-turn, buffered blocks are partial)
    // or the next one. Either way, a duplicate terminal after it is
    // dropped by the settled rule in deliver().
    pendingTurn: true,
    // Adopted on a text block: this activation missed the turn's start,
    // so text before that block is missing. Adopted at the start or at a
    // terminal, it missed no text it could have held.
    midTurn: onText,
  };
}

// The adoption read over the pump state: lazy adoption from the dispatch
// stamp. The session's directory must equal this activation's exactly; a
// subagent child carries its parent's stamp and location but is part of
// the parent's turn, not a worker.
function adoptedOf(
  ctx: HostContext,
  state: {
    track: Map<string, WorkerEntry>;
    foreign: Set<string>;
    here?: string;
  },
  debug: DebugLog,
): Tracker["adopted"] {
  const { track, foreign, here } = state;
  return async (
    sessionID: string,
    { onText = false }: { onText?: boolean } = {},
  ): Promise<WorkerEntry | undefined> => {
    if (!sessionID) return undefined;
    const known = track.get(sessionID);
    if (known) return known;
    if (foreign.has(sessionID)) return undefined;
    let info: SessionRow | undefined;
    try {
      info = await ctx.session.get({ sessionID });
    } catch {
      foreign.add(sessionID);
      return undefined;
    }
    if (!info) {
      foreign.add(sessionID);
      return undefined;
    }
    const director = stampOf(info.metadata);
    if (
      !director ||
      info.parentID ||
      !here ||
      info.location?.directory !== here
    ) {
      foreign.add(sessionID);
      return undefined;
    }
    const entry = entryOf(info, director, onText);
    track.set(sessionID, entry);
    debug("worker.adopted", { session: sessionID, director });
    return entry;
  };
}

function forgetOf(state: {
  track: Map<string, WorkerEntry>;
  buffers: Map<string, Array<{ text: string }>>;
  foreign: Set<string>;
  usageSamples: Map<string, UsageSample>;
  stepModels: Map<string, { providerID: string; id: string }>;
  spentFallbacks: Set<string>;
  stepStates: Map<string, { textSeen: boolean; open: boolean }>;
  finalSteps: Map<string, { finish: string; output: number; hadText: boolean }>;
}): Tracker["forget"] {
  return (sessionID: string): void => {
    state.track.delete(sessionID);
    state.buffers.delete(sessionID);
    state.foreign.delete(sessionID);
    state.usageSamples.delete(sessionID);
    state.stepModels.delete(sessionID);
    state.spentFallbacks.delete(sessionID);
    state.stepStates.delete(sessionID);
    state.finalSteps.delete(sessionID);
  };
}

// The read the callers use (PRJ-525): the recorded sample first, the
// transcript exactly once when the pump holds none for the session —
// the shape a host restart leaves. The attempt is spent whether or
// not it finds an anchor, because a dead transcript must never become
// a per-wake cost again; the stream re-arms the map on the worker's
// next turn either way.
function contextUsageOf(
  ctx: HostContext,
  state: {
    usageSamples: Map<string, UsageSample>;
    spentFallbacks: Set<string>;
  },
): Tracker["contextUsage"] {
  return async (sessionID: string): Promise<ContextUsage | undefined> => {
    const sample = state.usageSamples.get(sessionID);
    if (sample) return measureUsage(ctx, sample, sessionID);
    if (state.spentFallbacks.has(sessionID)) return undefined;
    state.spentFallbacks.add(sessionID);
    const read = await transcriptSample(ctx, sessionID);
    if (!read) return undefined;
    state.usageSamples.set(sessionID, read);
    return measureUsage(ctx, read, sessionID);
  };
}

export function createTracker(ctx: HostContext, debug: DebugLog): Tracker {
  // Only workers whose session lives in this activation's location are
  // tracked.
  const state = {
    here: ctx.location?.directory,
    track: new Map<string, WorkerEntry>(),
    buffers: new Map<string, Array<{ text: string }>>(),
    foreign: new Set<string>(),
    usageSamples: new Map<string, UsageSample>(),
    stepModels: new Map<string, { providerID: string; id: string }>(),
    spentFallbacks: new Set<string>(),
    stepStates: new Map<string, { textSeen: boolean; open: boolean }>(),
    finalSteps: new Map<
      string,
      { finish: string; output: number; hadText: boolean }
    >(),
  };
  return {
    track: state.track,
    buffers: state.buffers,
    foreign: state.foreign,
    usageSamples: state.usageSamples,
    stepModels: state.stepModels,
    spentFallbacks: state.spentFallbacks,
    stepStates: state.stepStates,
    finalSteps: state.finalSteps,
    adopted: adoptedOf(ctx, state, debug),
    forget: forgetOf(state),
    contextUsage: contextUsageOf(ctx, state),
  };
}

// The durable half of the per-terminal dedupe (PRJ-345): the claim set
// lives in the process, so a replayed terminal reaching a fresh
// activation — a host restart the settled turn outlived, a pump
// re-subscribed against a replaying feed — passes the claim and would
// re-store the row (flipping it unread) and wake the director again for
// a turn it already holds. A stored report row answers "was this turn
// delivered before" across restarts. An unreadable ledger is not a
// refusal: the report delivers, and the store below says its own
// failure if the kv is truly down.
async function alreadyDelivered(
  ctx: HostContext,
  entry: WorkerEntry,
  sessionID: string,
  eventID: string,
  debug: DebugLog,
): Promise<boolean> {
  let delivered: unknown;
  try {
    delivered = await ctx.storage.get(
      reportRowKey(entry.director, sessionID, eventID),
    );
  } catch (error) {
    console.error(
      `[director] delivered-row read for ${sessionID} failed (delivery proceeds): ${error}`,
    );
  }
  if (delivered !== undefined) {
    debug("report.duplicate", { session: sessionID, eventID });
    return true;
  }
  return false;
}

// The unread count the notice states: the row for this terminal event
// was just stored, so the count cannot honestly be zero — but a
// report_read running between the store and this scan can drain it. The
// notice never says zero while the report it names is stored.
async function unreadCount(
  ctx: HostContext,
  director: string,
): Promise<number> {
  let unread = 1;
  try {
    const scan = await unreadReports(ctx, director);
    unread = Math.max(1, scan.unread.length);
    if (scan.truncated)
      console.error(
        `[director] unread scan hit its page cap; the notice's count is a floor, not the total`,
      );
  } catch (error) {
    console.error(
      `[director] unread count failed (the notice understates it): ${error}`,
    );
  }
  return unread;
}

// PRJ-522: the worker's context share rides the notice while it is
// at or past half the window (the gate is
// `share >= CONTEXT_WARN_SHARE` — the report_read description's
// "at or past half" wording states this gate's inclusive shape) — a
// state made visible on every wake while it holds, so growth past
// the threshold stays seen until the director starts the worker's
// next slice fresh. A failed read stays quiet: the report is
// stored either way, and the wake's job is the report's.
async function warnShareOf(
  tracker: Tracker,
  sessionID: string,
): Promise<number | undefined> {
  try {
    const usage = await tracker.contextUsage(sessionID);
    if (usage && usage.share >= CONTEXT_WARN_SHARE) return usage.share;
  } catch (error) {
    console.error(
      `[director] context usage read for ${sessionID} failed: ${error}`,
    );
  }
  return undefined;
}

// The wake notice itself: a plain-text synthetic on purpose — see the
// UP-direction note in the entry's header — with the description and
// metadata pair that renders it as a "◈ Notice" row. The row is stored,
// so the report is safe — the next terminal event's notice counts it,
// and report_read drains it. The claim is kept on failure: releasing it
// would let a sibling activation re-notice the same terminal event, and
// overwrite the row with its own buffer's text.
// DV-806: the gate follows the wake target. The host (v2.4.1) admits a
// synthetic into an archived session without a guard, so the notice
// reads the director's archive state first — an archived director
// receives the stored report (report_read drains it) and no wake.
async function sendNotice(
  ctx: HostContext,
  sessionID: string,
  entry: WorkerEntry,
  unread: number,
  warnShare: number | undefined,
  eventType: string,
  debug: DebugLog,
): Promise<void> {
  try {
    const director = await ctx.session.get({ sessionID: entry.director });
    if (archivedOf(director) !== undefined) {
      debug("notice.archived", {
        session: sessionID,
        director: entry.director,
      });
      console.error(
        `[director] report for ${sessionID} stored for archived director ${entry.director} — no wake; report_read drains it when the lane reopens.`,
      );
      return;
    }
  } catch (error) {
    // A failed archive read never loses the wake: the notice below
    // proceeds the way the pre-gate code did.
    console.error(
      `[director] director archive read for ${entry.director} failed (${error}) — the wake proceeds.`,
    );
  }
  try {
    await ctx.session.synthetic({
      sessionID: entry.director,
      text: noticeText(sessionID, unread, warnShare),
      description: NOTICE_DESCRIPTION,
      metadata: { source: NOTICE_SOURCE },
    });
    debug("notice.delivered", {
      session: sessionID,
      director: entry.director,
      unread,
      type: eventType,
    });
  } catch (error) {
    console.error(
      `[director] wake notice to ${entry.director} failed for ${sessionID}: ${error}. The report is stored and stays unread until the next wake. Full text: opencode session export ${sessionID}.`,
    );
  }
}

// The turn's settle prologue: adopt the session, and a terminal with a
// turn marker behind it (or buffered text not flushed yet) clears both
// and takes the delivery claim. A terminal with neither is a duplicate
// terminal for a turn already settled and drops.
async function settleTurn(
  tracker: Tracker,
  debug: DebugLog,
  event: HostEvent,
): Promise<{
  entry: WorkerEntry;
  blocks: Array<{ text: string }>;
  key: string | null;
  midTurn: boolean;
} | null> {
  const sessionID = asString(event.data?.sessionID);
  const entry = await tracker.adopted(sessionID);
  if (!entry) return null;
  const blocks = tracker.buffers.get(sessionID) || [];
  if (!entry.pendingTurn && blocks.length === 0) return null;
  entry.pendingTurn = false;
  tracker.buffers.delete(sessionID);
  // midTurn rides the entry's flag (undefined reads as not mid-turn).
  const midTurn = entry.midTurn ?? false;
  entry.midTurn = false;
  // The delivery key is the worker session plus the terminal event's
  // id. Overlapping activations can hold different buffers for one
  // turn, but the event id is the same in every one of them. With no
  // id, only the in-process settled rule above applies.
  const key = event.id ? `${sessionID}:${event.id}` : null;
  if (key && !claimDelivery(key)) {
    debug("report.duplicate", { session: sessionID, key });
    return null;
  }
  return { entry, blocks, key, midTurn };
}

export function makeDeliver(
  ctx: HostContext,
  tracker: Tracker,
  debug: DebugLog,
): (event: HostEvent, kind: string, reason: string | null) => Promise<void> {
  return async (event, kind, reason) => {
    const settled = await settleTurn(tracker, debug, event);
    if (!settled) return;
    await fileAndWake(ctx, tracker, debug, event, settled, kind, reason);
  };
}

// The settled turn's store and wake: the durable dedupe first, then the
// report row, the unread count, and the fixed notice.
async function fileAndWake(
  ctx: HostContext,
  tracker: Tracker,
  debug: DebugLog,
  event: HostEvent,
  settled: NonNullable<Awaited<ReturnType<typeof settleTurn>>>,
  kind: string,
  reason: string | null,
): Promise<void> {
  const { entry, blocks, key, midTurn } = settled;
  const sessionID = asString(event.data?.sessionID);
  if (
    event.id &&
    (await alreadyDelivered(ctx, entry, sessionID, event.id, debug))
  )
    return;
  const text = blocks
    .map((block) => block.text)
    .join("\n\n")
    .trim();
  try {
    await storeReport(
      ctx,
      entry.director,
      sessionID,
      event.id,
      kind,
      { ...entry, reason, midTurn },
      text,
    );
  } catch (error) {
    // No row, no notice: a notice without a pullable report would lie.
    // The claim is given back so a sibling activation can try, and the
    // export pointer says where the turn's text lives either way.
    if (key) releaseDelivery(key);
    console.error(
      `[director] report store failed for ${sessionID} (${event.type}); the director was not woken. Full text: opencode session export ${sessionID}. Error: ${error}`,
    );
    return;
  }
  const unread = await unreadCount(ctx, entry.director);
  const warnShare = await warnShareOf(tracker, sessionID);
  await sendNotice(ctx, sessionID, entry, unread, warnShare, event.type, debug);
}

// The next terminal is a new turn's, not a repeat of the last one, and
// this activation sees the turn from its start: text left over from a
// turn that never mailed is dropped. A new turn also re-checks a
// session found foreign before.
//
// A turn the host resumes after a restart starts again here like any
// other turn; its mail cannot tell that text from before the restart is
// missing, because the started event carries nothing that marks a
// resume.
async function onExecutionStarted(
  tracker: Tracker,
  data: Record<string, unknown>,
): Promise<void> {
  const sessionID = asString(data.sessionID);
  tracker.foreign.delete(sessionID);
  tracker.buffers.delete(sessionID);
  const entry = await tracker.adopted(sessionID);
  if (entry) {
    entry.pendingTurn = true;
    entry.midTurn = false;
    // PRJ-499: the new turn's step evidence starts empty — the
    // truncation verdict reads only this turn's final step, never the
    // previous turn's.
    tracker.stepStates.set(sessionID, { textSeen: false, open: false });
    tracker.finalSteps.delete(sessionID);
  }
}

// The full value of one assistant text block; streaming deltas beside it
// are live-only fragments.
async function onTextEnded(
  tracker: Tracker,
  data: Record<string, unknown>,
): Promise<void> {
  const sessionID = asString(data.sessionID);
  const entry = await tracker.adopted(sessionID, { onText: true });
  if (!entry) return;
  const buffer = tracker.buffers.get(sessionID) || [];
  buffer.push({ text: asString(data.text) });
  tracker.buffers.set(sessionID, buffer);
  // PRJ-499: text arrived during an open step — the step produced its
  // own text.
  const stepState = tracker.stepStates.get(sessionID);
  if (stepState?.open) stepState.textSeen = true;
}

// The usage stream (PRJ-525): a step's start carries the model ref its
// usage is measured under, so the ref is remembered per session and
// paired with the tokens the step's end carries. The start adopts the
// worker like an execution start — it is the turn's beginning, and a
// just-dispatched worker's first turn records its usage this way.
async function onStepStarted(
  tracker: Tracker,
  data: Record<string, unknown>,
): Promise<void> {
  const sessionID = asString(data.sessionID);
  const entry = await tracker.adopted(sessionID);
  if (entry) {
    // PRJ-499: the open step's text sighting resets here, and any
    // earlier step's record stops being the turn's newest.
    tracker.stepStates.set(sessionID, { textSeen: false, open: true });
    tracker.finalSteps.delete(sessionID);
  }
  const ref = asRow(data.model);
  if (entry && typeof ref.providerID === "string" && typeof ref.id === "string")
    tracker.stepModels.set(sessionID, {
      providerID: ref.providerID,
      id: ref.id,
    });
}

// A step's end carries the step's full TokenUsage.Info. It is recorded
// only for already-tracked workers — adopting here could mislabel a
// mid-turn activation, since a start-less end means this activation
// came in mid-turn — and only when the tokens pass the anchor's own
// usability test, so a zero-token step never overwrites a good sample.
// A failed step's partial tokens (session.step.failed) are never
// recorded: the turn's last completed step is the anchor equivalent,
// not its failure.
async function onStepEnded(
  tracker: Tracker,
  data: Record<string, unknown>,
): Promise<void> {
  const sessionID = asString(data.sessionID);
  if (tracker.foreign.has(sessionID) || !tracker.track.has(sessionID)) return;
  // PRJ-499: the step's shape rides its end — the finish reason and the
  // output-token count, with whether the step produced any text. A step
  // whose start was never seen here records nothing.
  const stepState = tracker.stepStates.get(sessionID);
  if (stepState?.open) {
    tracker.finalSteps.set(sessionID, {
      finish: typeof data.finish === "string" ? data.finish : "",
      output: Number(asRow(data.tokens).output ?? 0),
      hadText: stepState.textSeen,
    });
    stepState.open = false;
  }
  const model = tracker.stepModels.get(sessionID);
  const tokens = tokensOf(data.tokens);
  if (!model || !tokens) return;
  if (!(promptTokensOf(tokens) > 0)) return;
  tracker.usageSamples.set(sessionID, { tokens, model });
}

// PRJ-499: a turn whose final step ended (provider finish "stop")
// without producing one text block is a degenerate completion — the
// model cut out mid-execution, and the host's drain reads it as a
// normal end. It files as its own kind, the way a failure or an
// interrupt does. No recorded step (a mid-turn join, a restart) keeps
// kind "report": no evidence, no verdict.
function turnVerdict(
  tracker: Tracker,
  sessionID: string,
): { kind: string; reason: string | null } {
  const finalStep = tracker.finalSteps.get(sessionID);
  const truncated =
    finalStep !== undefined &&
    finalStep.finish === "stop" &&
    !finalStep.hadText;
  return truncated
    ? {
        kind: "truncated",
        reason: `the turn's final step ended with no text and no tool call (provider finish=stop, ${finalStep.output} output tokens)`,
      }
    : { kind: "report", reason: null };
}

// A failed turn's reason: the error's type and message joined, or the
// no-reason wording when the wire carried neither.
function failureReason(data: Record<string, unknown>): string {
  const error = asRow(data.error);
  return (
    [error.type, error.message].filter(Boolean).join(": ") ||
    "the turn failed without a recorded reason"
  );
}

// "shutdown" is the host's reason for any interrupt that names none. The
// host may resume that turn, but its resumed end is not guaranteed to
// reach here, so it gets its own report.
async function onInterrupted(
  event: HostEvent,
  deliver: (
    event: HostEvent,
    kind: string,
    reason: string | null,
  ) => Promise<void>,
  data: Record<string, unknown>,
): Promise<void> {
  if (data.reason === "shutdown") {
    await deliver(event, "interrupted", null);
    return;
  }
  await deliver(
    event,
    "failed",
    `the turn was interrupted before it completed${data.reason ? ` (${data.reason})` : ""}`,
  );
}

// One event's dispatch: the terminal and stream events onto their
// handlers. A moved session is re-checked against its new location; a
// deleted one stays ignored.
async function onEvent(
  tracker: Tracker,
  deliver: (
    event: HostEvent,
    kind: string,
    reason: string | null,
  ) => Promise<void>,
  event: HostEvent,
): Promise<void> {
  const data = event.data || {};
  switch (event.type) {
    case "session.execution.started":
      await onExecutionStarted(tracker, data);
      break;
    case "session.text.ended":
      await onTextEnded(tracker, data);
      break;
    case "session.step.started":
      await onStepStarted(tracker, data);
      break;
    case "session.step.ended":
      await onStepEnded(tracker, data);
      break;
    case "session.execution.succeeded": {
      const { kind, reason } = turnVerdict(tracker, asString(data.sessionID));
      await deliver(event, kind, reason);
      break;
    }
    case "session.execution.failed":
      await deliver(event, "failed", failureReason(data));
      break;
    case "session.execution.interrupted":
      await onInterrupted(event, deliver, data);
      break;
    case "session.moved":
      tracker.forget(asString(data.sessionID));
      break;
    case "session.deleted":
      tracker.forget(asString(data.sessionID));
      tracker.foreign.add(asString(data.sessionID));
      break;
  }
}

// The pump: one unfiltered event subscription per activation, each
// event handled with its own blast radius — a throw inside one handler
// must not end the loop, because a dead pump means no mail ever arrives
// again, and the miss would be silent.
// from @sysread/thatch (src/opencode/v2.ts ~472-476, MIT): the same
// per-event try/catch shape around the pump's event body.
export function startPump(
  ctx: HostContext,
  tracker: Tracker,
  deliver: (
    event: HostEvent,
    kind: string,
    reason: string | null,
  ) => Promise<void>,
): AbortController {
  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        signal: controller.signal,
      })) {
        try {
          await onEvent(tracker, deliver, event);
        } catch (handlerError) {
          console.error(
            `[director] event handler failed (${event.type}): ${handlerError}`,
          );
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error(`[director] event subscription failed: ${error}`);
      }
    }
  })();
  return controller;
}
