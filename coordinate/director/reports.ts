// The report ledger: one stored row per worker turn end, the bodies read
// on demand, and the delivery claims that keep overlapping plugin
// activations to one row and one wake notice.

import { scanRows } from "./scan.ts";
import type {
  HostContext,
  ReportRow,
  ToolContext,
  ToolDefinition,
  WorkerEntry,
} from "./types.ts";
import { asRow } from "./types.ts";

function describe(sessionID: string, entry: WorkerEntry | ReportRow): string {
  return `session ${sessionID} "${entry.title}" (${entry.directory || "directory unknown"}), agent ${entry.agent}`;
}

// Report body size budget (characters), applied where the body is
// rendered — report_read returns it as a tool result, and compaction cuts
// an old tool result to 1,250 characters in the checkpoint (a synthetic
// message, by contrast, is kept verbatim: opencode compaction.ts
// messageToText). A body near that size costs a director's checkpoint
// about what a tool result does, and the wake notice above it is fixed
// and small.
export const REPORT_HEAD_CHARS = 1200;
export const REPORT_STATUS_CHARS = 300;
export const REPORT_BLOCKED_CHARS = 800;

// A cut never ends between the two halves of a surrogate pair.
export function cutAt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

// A tail cut never starts between the two halves of a surrogate pair.
export function cutTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const start = text.length - limit;
  const first = text.charCodeAt(start);
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start - 1 : start);
}

type Marker = { start: number; text: string };

// The last STATUS line and the last BLOCKED paragraph, as spans over the
// original text. A STATUS line inside the shown part of the BLOCKED
// paragraph is already shown there, so it is dropped.
function keptSpans(
  lines: string[],
  starts: number[],
  statusAt: number,
  blockedAt: number,
): { status?: Marker; blocked?: Marker } {
  let blocked: Marker | undefined;
  if (blockedAt !== -1) {
    const end = lines.findIndex(
      (line, index) => index > blockedAt && !line.trim(),
    );
    blocked = {
      start: starts[blockedAt],
      text: lines.slice(blockedAt, end === -1 ? lines.length : end).join("\n"),
    };
  }
  const insideBlocked =
    blocked &&
    statusAt >= blockedAt &&
    starts[statusAt] + lines[statusAt].length <=
      blocked.start + cutAt(blocked.text, REPORT_BLOCKED_CHARS).length;
  const status =
    statusAt === -1 || insideBlocked
      ? undefined
      : { start: starts[statusAt], text: lines[statusAt] };
  return { status, blocked };
}

// The kept parts that reach past the head, with the not-shown count the
// pointer states: each marker rides cut to its budget, skipped when the
// head already holds what would be shown.
function pastHead(
  head: string,
  parts: Array<[Marker | undefined, number]>,
): { kept: string[]; shownPastHead: number } {
  const kept: string[] = [];
  let shownPastHead = 0;
  for (const [part, limit] of parts) {
    if (!part) continue;
    // What would be shown is already inside the head: skip it, whether or
    // not the whole part ends there.
    const shown = cutAt(part.text, limit);
    if (part.start + shown.length <= head.length) continue;
    kept.push(shown.length < part.text.length ? `${shown}…` : shown);
    shownPastHead += Math.max(
      0,
      part.start + shown.length - Math.max(part.start, head.length),
    );
  }
  return { kept, shownPastHead };
}

// The cut's pointer line: where the full text and the work itself can be
// read, and how much of the original was not shown.
function pointerLine(
  sessionID: string,
  where: string,
  notShown: number,
  fromStart: boolean,
): string {
  const placement = fromStart ? " at the start" : "";
  return `[… ${notShown} more UTF-16 code units${placement} not shown. Full text: opencode session export ${sessionID}. The work itself is in ${where}.]`;
}

// A long final text is cut to its head; the worker's last STATUS line and
// last BLOCKED paragraph ride verbatim ahead of it unless the head already
// holds them, and a pointer names where the full text and the work itself
// can be read. Lengths and the cut count are UTF-16 code units (JavaScript
// string length).
export function reportBody(
  sessionID: string,
  entry: WorkerEntry | ReportRow,
  text: string,
): string[] {
  if (text.length <= REPORT_HEAD_CHARS) return [text];
  const where = entry.directory || "the worker's directory";
  const lines = text.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const statusAt = lines.findLastIndex((line) => /^\s*STATUS:/.test(line));
  const blockedAt = lines.findLastIndex((line) => /^\s*BLOCKED\b/.test(line));
  // A turn that carried neither marker renders its ENDING, not its head.
  // The ending is the completion evidence — a mid-flow cut ends
  // mid-sentence there — while a head cut lands mid-word and mimics the
  // truncation it should reveal (PRJ-499).
  if (statusAt === -1 && blockedAt === -1) {
    const tail = cutTail(text, REPORT_HEAD_CHARS);
    return [
      tail,
      "",
      pointerLine(sessionID, where, text.length - tail.length, true),
    ];
  }
  const { status, blocked } = keptSpans(lines, starts, statusAt, blockedAt);
  const head = cutAt(text, REPORT_HEAD_CHARS);
  const { kept, shownPastHead } = pastHead(head, [
    [status, REPORT_STATUS_CHARS],
    [blocked, REPORT_BLOCKED_CHARS],
  ]);
  const notShown = Math.max(0, text.length - head.length - shownPastHead);
  return [
    ...kept,
    ...(kept.length ? [""] : []),
    head,
    "",
    pointerLine(sessionID, where, notShown, false),
  ];
}

// The pump sees only live events, so an activation that adopted a worker
// on a text block, after its turn started, holds only the text after it.
export const PARTIAL_LINE = (sessionID: string): string =>
  `PARTIAL: this report began mid-turn; text from before it is missing. Full text: opencode session export ${sessionID}.`;

// The report store: one row per terminal event, keyed
// report/<director>/<worker>/<terminal event id> in ctx.storage — the
// plugin-scoped view of the host's kv table, which survives a plugin
// reload and a host restart. The delivery claim serializes writers, so
// the first claimant's row stands and a later activation for the same
// terminal event never reaches a store call.
export const REPORT_PREFIX = "report/";

// The row key one terminal event's report is stored under. The name is
// shared by storeReport's write and the durable dedupe's check (PRJ-345),
// so the two can never drift apart.
export const reportRowKey = (
  director: string,
  worker: string,
  eventID: string,
): string => `${REPORT_PREFIX}${director}/${worker}/${eventID}`;

export const KINDS: Record<string, string> = {
  report: "Worker turn report",
  failed: "Worker turn NOT COMPLETED (turn-not-completed)",
  interrupted: "Worker turn interrupted (no recorded reason)",
  truncated: "Worker turn TRUNCATED (final step produced no text)",
};

// Read rows are the director's own trail; a week of them answers "what
// did this worker say" without the session export. Pruned on the next
// store for the same director, so the walk stays one director's prefix.
const READ_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// Unread rows carry no expiry — pending mail is never aged out — but a
// director that never pulls cannot grow the store without bound. Past
// this cap the oldest rows go, oldest first, on the next store for the
// same director.
const DIRECTOR_ROW_CAP = 100;

export function decodeRow(entry: { value: unknown }): ReportRow | null {
  const row = entry.value;
  if (typeof row !== "object" || row === null) return null;
  const record = row as Record<string, unknown>;
  return typeof record.worker === "string" &&
    typeof record.text === "string" &&
    typeof record.created === "number"
    ? (record as ReportRow)
    : null;
}

// The read-row sweep a store runs next: read rows past a week go, and a
// never-pulling director's rows past the cap go oldest first. Pruning is
// hygiene, never delivery — a failed sweep leaves the new row stored.
async function pruneRows(
  ctx: HostContext,
  director: string,
  created: number,
): Promise<void> {
  try {
    const scan = await scanRows(ctx.storage, `${REPORT_PREFIX}${director}/`);
    const cutoff = created - READ_RETENTION_MS;
    const kept: Array<{ key: string; row: ReportRow }> = [];
    for (const found of scan.rows) {
      const old = decodeRow(found);
      if (!old) continue;
      if (old.read && (old.readAt ?? old.created) < cutoff) {
        await ctx.storage.remove(found.key);
        continue;
      }
      kept.push({ key: found.key, row: old });
    }
    // The cap bounds a never-pulling director: past it, the oldest
    // surviving rows (read or unread) go.
    if (kept.length > DIRECTOR_ROW_CAP) {
      kept.sort(
        (a, b) =>
          a.row.created - b.row.created ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );
      for (const drop of kept.slice(0, kept.length - DIRECTOR_ROW_CAP))
        await ctx.storage.remove(drop.key);
      console.error(
        `[director] report store for ${director} passed its ${DIRECTOR_ROW_CAP}-row cap; ${kept.length - DIRECTOR_ROW_CAP} oldest rows dropped`,
      );
    }
  } catch (error) {
    console.error(`[director] read-row prune failed: ${error}`);
  }
}

export async function storeReport(
  ctx: HostContext,
  director: string,
  worker: string,
  eventID: string | null | undefined,
  kind: string,
  entry: WorkerEntry,
  text: string,
): Promise<void> {
  const row: ReportRow = {
    to: director,
    worker,
    eventID: eventID || null,
    kind,
    title: entry.title,
    directory: entry.directory,
    agent: entry.agent,
    reason: entry.reason ?? null,
    partial: Boolean(entry.midTurn),
    text,
    created: Date.now(),
    read: false,
  };
  await ctx.storage.set(
    eventID
      ? reportRowKey(director, worker, eventID)
      : `${REPORT_PREFIX}${director}/${worker}/noid-${row.created}-${Math.random().toString(36).slice(2, 8)}`,
    row,
  );
  await pruneRows(ctx, director, row.created);
}

export async function unreadReports(
  ctx: HostContext,
  director: string,
): Promise<{
  unread: Array<{ key: string; row: ReportRow }>;
  truncated: boolean;
}> {
  const scan = await scanRows(ctx.storage, `${REPORT_PREFIX}${director}/`);
  const unread: Array<{ key: string; row: ReportRow }> = [];
  for (const found of scan.rows) {
    const row = decodeRow(found);
    if (row && row.read === false) unread.push({ key: found.key, row });
  }
  unread.sort(
    (a, b) =>
      a.row.created - b.row.created ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  return { unread, truncated: scan.truncated };
}

// The worker contract's completion marker, anywhere in the turn's text —
// the same line reportBody's keep rules look for.
export const hasStatusLine = (text: string): boolean =>
  /^\s*STATUS:/m.test(text);

// The pulled body: the kind header, the worker/session line, the PARTIAL
// label when the storing activation joined mid-turn, and the text under
// today's cap rules. Worker text enters the model here and only here —
// as a tool result.
export function renderReportBody(row: ReportRow): string {
  const lines = [KINDS[row.kind] || KINDS.report, describe(row.worker, row)];
  if ((row.kind === "failed" || row.kind === "truncated") && row.reason)
    lines.push(`reason: ${row.reason}`);
  if (row.kind === "interrupted")
    lines.push(
      "",
      "The turn was interrupted with no recorded reason, as a host shutdown is. The host may resume it after a restart; if resumed, it reports when it ends. A worker that stays busy across a restart may never report, so check its session (director_worker_status) before re-dispatching or steering it.",
      `Full text: opencode session export ${row.worker}.`,
    );
  if (row.kind === "failed")
    lines.push(
      "",
      "The worker's turn did not complete. Treat its outputs as unverified.",
    );
  if (row.kind === "truncated")
    lines.push(
      "",
      "The turn's final step ended with no text and no tool call — a provider cut mid-execution produces exactly this shape. Treat the turn's outputs as unverified.",
    );
  if (row.kind === "report" && row.text && !hasStatusLine(row.text))
    lines.push(
      "",
      "note: the turn filed as succeeded but its final text carries no STATUS line — the worker's completion signal is missing.",
    );
  if (row.partial) lines.push(PARTIAL_LINE(row.worker));
  lines.push(
    "",
    ...(row.text
      ? reportBody(row.worker, row, row.text)
      : ["(no final text from this turn reached the report)"]),
  );
  return lines.join("\n");
}

// The wake notice: fixed apart from the worker session id, the unread
// count, and the worker's context share when it is past the threshold.
// It is sent as a plain-text synthetic on purpose — see the
// UP-direction note in the entry's header — with the description and
// metadata pair that renders it as a "◈ Notice" row.
export const NOTICE_DESCRIPTION =
  "Director module: worker report ready to read";
export const NOTICE_SOURCE = "director";

export function noticeText(
  worker: string,
  unread: number,
  share?: number,
): string {
  const noun = unread === 1 ? "report" : "reports";
  const base = `Worker turn report filed by session ${worker}: ${unread} ${noun} unread for you. Call the report_read tool to read ${unread === 1 ? "it" : "them"}.`;
  if (share === undefined) return base;
  return `${base} Its context is at ${Math.round(share * 100)}% of its model's window; start its next slice in a fresh session — state rides the manifest.`;
}

// Delivery claims: worker session plus terminal event id. Every plugin
// activation runs in the host's one JS realm, re-imports on a plugin
// reload included (opencode loads plugins with a plain import() in the
// main context), so one Map on globalThis is shared by all of them and
// survives this module being evaluated again. Claim and check are
// synchronous, so no other activation's handler runs between them. Keys
// are pruned after a day; overlapping activations claim one terminal
// event within seconds of each other.
const CLAIMS = Symbol.for("chancery.director.claims");
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

function claims(): Map<string, number> {
  const host = globalThis as Record<symbol, Map<string, number> | undefined>;
  host[CLAIMS] ??= new Map<string, number>();
  return host[CLAIMS]!;
}

export function claimDelivery(key: string): boolean {
  const held = claims();
  const now = Date.now();
  for (const [existing, at] of held) {
    if (now - at >= CLAIM_TTL_MS) held.delete(existing);
  }
  if (held.has(key)) return false;
  held.set(key, now);
  return true;
}

export function releaseDelivery(key: string): void {
  claims().delete(key);
}

// Numbers out of a JSON-schema-typed tool input: absent or malformed
// falls to the default, everything is clamped into range.
function clampNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const numeric =
    typeof value === "number" && Number.isFinite(value)
      ? Math.floor(value)
      : NaN;
  return Number.isNaN(numeric)
    ? fallback
    : Math.min(Math.max(numeric, min), max);
}

const reportReadSchema = {
  type: "object",
  // Budgets are numbers, not strings: the caller states caps, never
  // free text, and the tool clamps rather than parsing.
  properties: {
    limit: {
      type: "number",
      description:
        "Most reports returned in one call, 1–20. Default 5. The rest stay unread for the next call.",
    },
    maxChars: {
      type: "number",
      description:
        "Character budget over the returned bodies, 200–100000. Default 4000. The first unread report is always returned; later ones stop at the budget.",
    },
  },
  additionalProperties: false,
};

// PRJ-347: the pull leg's tool. The bodies render fresh per call; reading
// marks a report read.
export function makeReportReadTool(ctx: HostContext): ToolDefinition {
  return {
    name: "report_read",
    description: `Read the worker reports filed for this session: each watched worker's turn end files one report for the session its stamp names — final text under the cap rules (a long text is cut to its head — to its tail when the text carries no STATUS line — with the last STATUS line and any BLOCKED paragraph kept verbatim), and failures, interrupts, and truncated final steps file as their own kinds. A fixed wake notice names the worker session and the unread count, and adds the worker's context share when it is at or past half its model's window (the gate is the inclusive \`share >= 0.5\`); this tool returns the bodies. Reading marks a report read. Unread reports return oldest first, up to \`limit\` reports and \`maxChars\` body characters, with the count still unread stated; call again for the rest. Reports address only the session they were filed for — this session's unread reports and no others. When a turn's text is needed beyond what a report kept, opencode session export <worker session> holds the full text.`,
    input: reportReadSchema,
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const caller = context?.sessionID;
      if (!caller)
        throw new Error("report_read: tool context carried no session id");
      const input = asRow(raw);
      const limit = clampNumber(input.limit, 1, 20, 5);
      const maxChars = clampNumber(input.maxChars, 200, 100000, 4000);
      const { unread, truncated } = await unreadReports(ctx, caller);
      const { reports, taken } = pageReports(unread, limit, maxChars);
      const marked = await markRead(ctx, taken);
      const remaining = unread.length - marked;
      const notes = [];
      if (remaining > 0 || marked < taken.length)
        notes.push("more reports are unread; call report_read again");
      if (truncated)
        notes.push("the report scan hit its page cap; counts are a floor");
      const reply = {
        ok: true,
        returned: reports.length,
        unreadRemaining: remaining,
        ...(marked < taken.length ? { unmarked: taken.length - marked } : {}),
        ...(truncated ? { truncated } : {}),
        ...(notes.length ? { note: notes.join(" ") } : {}),
        reports,
      };
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}

// Oldest first, within both budgets. The first unread report is always
// taken, so a budget below one body still makes progress; what a call
// does not return stays unread and is counted.
function pageReports(
  unread: Array<{ key: string; row: ReportRow }>,
  limit: number,
  maxChars: number,
): {
  reports: Array<Record<string, unknown>>;
  taken: Array<{ key: string; row: ReportRow; body: string }>;
} {
  const taken: Array<{ key: string; row: ReportRow; body: string }> = [];
  let chars = 0;
  for (const { key, row } of unread) {
    if (taken.length >= limit) break;
    const body = renderReportBody(row);
    if (taken.length > 0 && chars + body.length > maxChars) break;
    taken.push({ key, row, body });
    chars += body.length;
  }
  const reports = taken.map(({ row, body }) => ({
    worker: row.worker,
    kind: row.kind,
    title: row.title,
    directory: row.directory,
    agent: row.agent,
    reason: row.reason,
    partial: row.partial,
    createdAt: new Date(row.created).toISOString(),
    body,
  }));
  return { reports, taken };
}

// Deliver first, mark after: a failed mark must never strand a row as
// read-but-never-delivered. The bodies above go out even when the marking
// below fails, and a failed mark leaves the row unread, so the next call
// returns it again.
async function markRead(
  ctx: HostContext,
  taken: Array<{ key: string; row: ReportRow; body?: string }>,
): Promise<number> {
  let marked = 0;
  for (const { key, row } of taken) {
    try {
      await ctx.storage.set(key, {
        ...row,
        read: true,
        readAt: Date.now(),
      });
      marked += 1;
    } catch (error) {
      console.error(`[director] mark-read failed for ${key}: ${error}`);
    }
  }
  return marked;
}
