// The emitted-event ingest arm (the probe slice, 2026-12-07): the
// daemon-side rules behind the route's POST /emit and GET /events. An
// agent's watcher_emit proxies here with its session id; the arm
// validates against the type contract, appends the buffer row (the
// always-sink — the write commits before any sink runs), then dispatches
// the requested sinks and answers their outcomes. The buffer is the
// once-record: no stamps, no delivered markers, no dedup — emitted
// events are a separate family from the watch rows, and two emits are
// two rows and two deliveries.
//
// The event's privacy contract: a fixed type verb, structured subject
// fields (repo, pr, url — identity data), and nothing else. No note, no
// title, no free text; the notification headline and the session mail
// are fixed per-type templates over those fields. Deliberately cheap
// (the operator's probe ruling: rearchitect on what we learn): one type
// today, and adding a second is one map entry plus its templates — not
// a taxonomy.

import { execFile } from "node:child_process";

import type { Debug } from "../kernel/contract.ts";

// One emitted event's row, the buffer's shape exactly.
export type EventRow = {
  id: string;
  type: string;
  repo: string | null;
  pr: number | null;
  url: string | null;
  emitter: string;
  emittedAt: string;
};

export type SinkOutcome = { sink: string; ok: boolean; why?: string };

export type EmitOutcome = {
  ok: true;
  id: string;
  buffered: true;
  sinks: SinkOutcome[];
};

// The buffer read's query: the route's GET /events filters.
export type EventQuery = {
  repo?: string | null;
  session?: string | null;
  limit?: number;
};

// The projection's event-buffer legs, as the ingest arm reads them —
// the append and the recent read over the shared drizzle handle.
export type ProjectionEvents = {
  eventAppend: (row: EventRow) => void;
  events: (query: EventQuery) => EventRow[];
};

// The type contract: the fixed verb set, each type's required subject
// fields, and its two fixed templates — the desktop headline and the
// session mail — over the validated subject only. The map entry is the
// contract's single source: the required list drives the validation
// (a type requiring a subset validates by construction), and the
// templates read what their type requires.
export type EventType = {
  required: string[];
  headline: (subject: Subject) => string;
  mail: (subject: Subject) => string;
};

const TYPES: Record<string, EventType> = {
  "review-ready": {
    required: ["repo", "pr", "url"],
    headline: (s) => `review-ready: ${s.repo}#${s.pr}`,
    mail: (s) =>
      `watcher event review-ready — ${s.repo}#${s.pr} is ready for review; the operator's approval is owed\n${s.url}`,
  },
};

// The validated subject: the identity fields the type requires, the
// templates and the buffer row reading what their type named.
type Subject = { repo?: string; pr?: number; url?: string };

// The subject fields' validators, shared across types — a repo is a
// repo in any event; the type's required list picks from these.
// Identity data only: anything outside the field's shape refuses
// named.
const SUBJECT_FIELDS: Record<
  string,
  (req: Record<string, unknown>, type: string) => string | number
> = {
  repo: (req, type) => {
    const repo = String(req.repo ?? "").trim();
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new Error(
        `watcher_emit: ${type} requires repo as owner/name (got ${JSON.stringify(req.repo ?? null)})`,
      );
    }
    return repo;
  },
  pr: (req, type) => {
    const prRaw = req.pr;
    if (typeof prRaw === "number" && Number.isInteger(prRaw) && prRaw > 0) {
      return prRaw;
    }
    // Decimal digits only: the hex and exponent spellings Number()
    // would silently transmute ("0x10", "1e2") refuse named instead.
    const prText = typeof prRaw === "string" ? prRaw.trim() : "";
    if (/^\d+$/.test(prText) && Number(prText) > 0) {
      return Number(prText);
    }
    throw new Error(
      `watcher_emit: ${type} requires pr as a number (got ${JSON.stringify(prRaw ?? null)})`,
    );
  },
  url: (req, type) => {
    const url = String(req.url ?? "").trim();
    if (!/^https?:\/\//.test(url)) {
      throw new Error(
        `watcher_emit: ${type} requires url as an http(s) url (got ${JSON.stringify(req.url ?? null)})`,
      );
    }
    return url;
  },
};

// The subject's validation, driven by the type's required list. A
// required field with no validator is the map author's bug, named —
// never a silent skip.
const subjectOf = (
  req: Record<string, unknown>,
  contract: EventType,
  type: string,
): Subject => {
  const subject: Subject = {};
  for (const field of contract.required) {
    const validate = SUBJECT_FIELDS[field];
    if (!validate) {
      throw new Error(
        `watcher_emit: the type ${type} requires an unknown subject field ${JSON.stringify(field)}`,
      );
    }
    (subject as Record<string, unknown>)[field] = validate(req, type);
  }
  return subject;
};

// The desktop sink's runner seam: the real execFile by default, a
// recorder for the tests — the smallest seam that keeps the suite
// hermetic (no test ever fires a real notification).
export type DesktopRun = (bin: string, args: string[]) => Promise<void>;

// The desktop exec's deadline, matching the session sink's client
// bound (the route client's 15s): a wedged osascript or an unanswered
// permission prompt must not hold the emit open indefinitely — the
// timed-out exec answers like any failed sink, the row stays
// buffered.
const DESKTOP_EXEC_TIMEOUT_MS = 15_000;

export const execRunner =
  (timeoutMs: number = DESKTOP_EXEC_TIMEOUT_MS): DesktopRun =>
  (bin, args) =>
    new Promise((resolve, reject) => {
      execFile(bin, args, { timeout: timeoutMs }, (error) =>
        error ? reject(error) : resolve(),
      );
    });

// AppleScript string source: the structured fields ride inside a
// double-quoted AppleScript literal, so quotes and backslashes escape.
const applescriptQuote = (value: string): string =>
  `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// The sinks' validation: optional, empty or omitted means buffer-only;
// the names are the dispatch table's keys; a name twice is said once in
// the answer's order below. The target session rides only with the
// session sink.
const SINK_NAMES = ["session", "desktop"] as const;

const sinksOf = (req: Record<string, unknown>): string[] => {
  const raw = req.sinks ?? [];
  if (!Array.isArray(raw)) {
    throw new Error("watcher_emit: sinks must be an array of sink names");
  }
  const names = raw.map((sink) => String(sink).trim());
  for (const sink of names) {
    if (!(SINK_NAMES as readonly string[]).includes(sink)) {
      throw new Error(
        `watcher_emit: sink must be one of ${SINK_NAMES.join(", ")} (got ${JSON.stringify(sink)})`,
      );
    }
  }
  return names;
};

const targetOf = (req: Record<string, unknown>, sinks: string[]): string => {
  const target = String(req.targetSession ?? "").trim();
  if (target && !sinks.includes("session")) {
    throw new Error(
      "watcher_emit: targetSession names a mail target but the sinks carry no session sink",
    );
  }
  return target;
};

// The two sink legs. Each answers its outcome and never throws: a sink
// failure is the answer's say-so, and the event is already buffered.
const sessionSink = async (
  synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>,
  caller: string,
  target: string,
  text: string,
): Promise<SinkOutcome> => {
  const to = target || caller;
  try {
    await synthetic({ sessionID: to, text });
    return { sink: "session", ok: true };
  } catch (error) {
    return {
      sink: "session",
      ok: false,
      why: `the session sink's mail to ${to} failed: ${(error as Error)?.message ?? error}`,
    };
  }
};

const desktopSink = async (
  run: DesktopRun,
  platform: string,
  headline: string,
): Promise<SinkOutcome> => {
  if (platform !== "darwin") {
    return {
      sink: "desktop",
      ok: false,
      why: "the desktop sink cannot fire on this host: it is not darwin",
    };
  }
  try {
    await run("osascript", [
      "-e",
      `display notification ${applescriptQuote(headline)} with title ${applescriptQuote("chancery")}`,
    ]);
    return { sink: "desktop", ok: true };
  } catch (error) {
    return {
      sink: "desktop",
      ok: false,
      why: `the desktop sink's notification failed: ${(error as Error)?.message ?? error}`,
    };
  }
};

// The sink dispatch: each named sink once, in the order named, each
// outcome the answer's say-so.
const dispatchSinks = async (
  sinks: string[],
  mail: (input: { sessionID: string; text: string }) => Promise<unknown>,
  caller: string,
  target: string,
  contract: EventType,
  subject: Subject,
  runner: DesktopRun,
  platform: string,
): Promise<SinkOutcome[]> => {
  const outcomes: SinkOutcome[] = [];
  for (const sink of sinks) {
    if (sink === "session") {
      outcomes.push(
        await sessionSink(mail, caller, target, contract.mail(subject)),
      );
    }
    if (sink === "desktop") {
      outcomes.push(
        await desktopSink(runner, platform, contract.headline(subject)),
      );
    }
  }
  return outcomes;
};

// The emit's front half: the validation, the id mint, and the row's
// shape — everything before the buffer write. The type contract rides
// in so the injected map (the tests' knob) reads exactly as the
// module's own.
const emitRequestOf = (
  req: Record<string, unknown>,
  caller: string,
  types: Record<string, EventType>,
) => {
  const type = String(req.type ?? "").trim();
  const contract = types[type];
  if (!contract) {
    throw new Error(
      `watcher_emit: type must be one of ${Object.keys(types).join(", ")} (got ${JSON.stringify(req.type ?? null)})`,
    );
  }
  const subject = subjectOf(req, contract, type);
  const sinks = [...new Set(sinksOf(req))];
  return {
    contract,
    subject,
    sinks,
    target: targetOf(req, sinks),
    row: {
      id: `evt-${crypto.randomUUID()}`,
      type,
      repo: subject.repo ?? null,
      pr: subject.pr ?? null,
      url: subject.url ?? null,
      emitter: caller,
      emittedAt: new Date().toISOString(),
    },
  };
};

// The emit arc's legs, bound once: the buffer, the mail leg, the
// debug line, the desktop exec's runner and platform, the type map.
type EmitLegs = {
  projection: () => ProjectionEvents;
  synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
  debug: Debug;
  runner: DesktopRun;
  platform: string;
  types: Record<string, EventType>;
};

// The emit arc, with the arm's legs bound: validate and mint, buffer
// first, dispatch the sinks, answer with their outcomes. A standalone
// helper so the factory below stays a wiring shape.
const emitOf = ({
  projection,
  synthetic,
  debug,
  runner,
  platform,
  types,
}: EmitLegs) => {
  const dispatch = (
    sinks: string[],
    contract: EventType,
    subject: Subject,
    caller: string,
    target: string,
  ): Promise<SinkOutcome[]> =>
    dispatchSinks(
      sinks,
      synthetic,
      caller,
      target,
      contract,
      subject,
      runner,
      platform,
    );
  return async (
    req: Record<string, unknown>,
    caller: string,
  ): Promise<EmitOutcome> => {
    const { row, contract, subject, sinks, target } = emitRequestOf(
      req,
      caller,
      types,
    );
    // The buffer first, always: the write commits before any sink
    // runs, so a sink failure never costs the row and a buffer
    // failure refuses the whole emit named.
    projection().eventAppend(row);
    const outcomes = await dispatch(sinks, contract, subject, caller, target);
    debug("event.emitted", {
      id: row.id,
      type: row.type,
      sinks: sinks.join(","),
    });
    return { ok: true, id: row.id, buffered: true, sinks: outcomes };
  };
};

// The ingest arm over its legs: the projection's buffer append and
// read (reached lazily, the projectionDb accessor), the host session
// client (the session sink's mail), the desktop sink's runner and
// platform, and the type contract (the module's map by default, the
// tests' injected map). The route wires emit and events to this arm.
type IngestOptions = {
  projection: () => ProjectionEvents;
  session: {
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
  };
  debug: Debug;
  run?: DesktopRun;
  platform?: string;
  types?: Record<string, EventType>;
};

export const eventIngestOf = ({
  projection,
  session,
  debug,
  run,
  platform = process.platform,
  types = TYPES,
}: IngestOptions) => ({
  emit: emitOf({
    projection,
    synthetic: session.synthetic,
    debug,
    runner: run ?? execRunner(),
    platform,
    types,
  }),
  events: (query: EventQuery): EventRow[] => projection().events(query),
});
