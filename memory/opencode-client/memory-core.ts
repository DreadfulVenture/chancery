import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

// The hook payloads and host surface the plugin reads, shaped by what
// each hook touches. The host's own types are not importable from here,
// so these rows are the client's declared seam: fields read as unknown
// values, narrowed where a leg needs a concrete one. The daemon replies
// validate through the zod schemas below.
export type Row = { [key: string]: unknown };

export const asRow = (value: unknown): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : {};

export const asString = (value: unknown): string =>
  typeof value === "string" ? value : "";

// The request's waking text: the newest user-role message's text parts,
// joined. A synthetic-led wake (a dispatched worker's brief, watch mail)
// carries its words there — synthetic and typed prompts lower to the same
// user role at the model boundary. An unreadable shape answers empty and
// the caller skips its fetch, the way every absent field degrades.
export const wakingTextOf = (messages: unknown): string => {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = asRow(messages[index]);
    if (message.role !== "user") continue;
    if (typeof message.content === "string") return message.content.trim();
    if (!Array.isArray(message.content)) return "";
    return message.content
      .map((part) =>
        asRow(part).type === "text" ? asString(asRow(part).text) : "",
      )
      .join("")
      .trim();
  }
  return "";
};

// The dispose handle a ctx.mcp.transform registration carries (opencode
// v2.4.4 resolves the Registration { dispose } shape), read defensively:
// a host may hand back anything, and only a function counts.
export const disposeOf = (
  registration: unknown,
): (() => Promise<void>) | undefined => {
  const dispose = asRow(registration).dispose;
  return typeof dispose === "function"
    ? (dispose as () => Promise<void>)
    : undefined;
};

// The session hook payloads: prompt (read, and rewritten for the
// coalesced delivery), compaction (the note pushes into the hook's
// system array), and context (the request's tool map, read for the
// heal leg's surface record).
export type PromptHookEvent = { sessionID: string; prompt: { text: string } };
export type CompactionHookEvent = {
  sessionID: string;
  system: Array<{ type: string; text: string }>;
};
// opencode v2.4.4 SessionContext (packages/plugin/src/effect/session.ts):
// the model request under construction — `tools` keyed by the names the
// request will offer, `system` the live system-part array a hook can push
// into (the compaction hook's pattern), `messages` the provider-shaped
// request history, synthetic and typed prompts alike lowered to user-role
// messages at the boundary.
export type ContextHookEvent = {
  sessionID: string;
  tools?: Record<string, unknown>;
  system?: Array<{ type: string; text: string }>;
  messages?: unknown;
};

// The tool hook payload: before reads and overwrites input fields, after
// reads the call's status.
export type ToolHookEvent = {
  sessionID: string;
  id: string;
  tool: string;
  input: Record<string, unknown>;
  status?: string;
};

// The event pump's envelope: the session lifecycle events the capture
// legs read.
export type HostEvent = { type: string; data?: Record<string, unknown> };

// The event a tool call maps to, or the hook sees no moment.
export type MomentEvent = { kind: string; command?: unknown; tool?: string };

// The daemon-reply schemas: the one validator each reply passes at the
// fetch leg, and the source the reply types below infer from. Every
// field degrades to its own absence — absent, empty, or wrong-typed
// reads undefined (or the row's empty-string fallbacks), a row that is
// not an object rides nothing, and a reply that is not an object reads
// as an empty reply — so a malformed daemon reply renders its
// fallbacks instead of failing the leg or taxing it a backoff.
const absentString = z
  .string()
  .catch("")
  .transform((value) => value || undefined);

const deliveryRow = z.object({
  section: z.string().catch(""),
  created_at: absentString,
  scope: z.string().catch(""),
  project: absentString,
  note: z.string().catch(""),
  rule_id: z.union([z.string(), z.number()]).optional().catch(undefined),
});

type MomentDelivery = z.infer<typeof deliveryRow>;

// The daemon's tool-moment response: the hold leg reads held and error;
// the deliveries array parks in the pending map for the after-hook.
export const toolMomentReply = z
  .object({
    held: z.boolean().optional().catch(undefined),
    error: absentString,
    deliveries: z
      .array(deliveryRow.optional().catch(undefined))
      .optional()
      .catch(undefined)
      .transform((rows) => rows?.filter((row) => row !== undefined)),
  })
  .catch({ held: undefined, error: undefined, deliveries: undefined });

export type ToolMomentResponse = z.infer<typeof toolMomentReply>;

const factRow = z.object({
  id: absentString,
  timestamp: absentString,
  veracity: absentString,
  author_type: absentString,
  content: z.string().catch(""),
});

export const sessionOpenReply = z
  .object({
    project: absentString,
    doc_created_at: absentString,
    inputs_count: z.number().optional().catch(undefined),
    doc: absentString,
    topk: z
      .array(factRow.optional().catch(undefined))
      .optional()
      .catch(undefined)
      .transform((rows) => rows?.filter((row) => row !== undefined)),
  })
  .catch({
    project: undefined,
    doc_created_at: undefined,
    inputs_count: undefined,
    doc: undefined,
    topk: undefined,
  });

type SessionOpenData = z.infer<typeof sessionOpenReply>;

// The compliance turn reply: the framed section is the whole read.
export const complianceReply = z
  .object({ section: z.string().catch("") })
  .catch({ section: "" });

// A capture-queue row: the payload enqueued for the daemon's drain. The
// daemon's own envelope fields ride through the index signature.
export type CaptureRecord = {
  kind?: string;
  role?: string;
  conversation_id?: string;
  text?: string;
  [key: string]: unknown;
};

// The deployment's write credential (DV-268), read at the point of use
// from the process environment and never carried through the plugin's
// state: a settings struct gets serialized, logged, and passed around,
// which is how a credential leaks. The value rides to the
// daemon as the Authorization header on the POST routes and the token
// parameter on the MCP connection's URL.
export function daemonToken(): string {
  return process.env.MEMORY_DAEMON_TOKEN || "";
}

// The config getter loadConfig() returns: an indexed lookup with the
// raw settings object riding along for the optional keys.
export type ConfigGetter = {
  (key: string, envVar: string): string;
  settings: Record<string, unknown>;
};

interface HostSession {
  get(input: { sessionID: string }): Promise<unknown>;
  hook(
    name: "prompt",
    callback: (event: PromptHookEvent) => unknown,
  ): Promise<unknown>;
  hook(
    name: "compaction",
    callback: (event: CompactionHookEvent) => unknown,
  ): Promise<unknown>;
  hook(
    name: "context",
    callback: (event: ContextHookEvent) => unknown,
  ): Promise<unknown>;
  hook(name: string, callback: (event: unknown) => unknown): Promise<unknown>;
  synthetic(input: {
    sessionID: string;
    text: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface HostContext {
  location?: { directory?: string };
  session: HostSession;
  mcp: {
    transform(
      callback: (editor: {
        set: (name: string, config: unknown) => void;
      }) => unknown,
    ): Promise<unknown>;
    // The connected set and per-server status (opencode v2.4.4,
    // Mcp.servers(): { data: [{ name, status }] }). Optional: a host
    // without it takes the recovery leg's silent no-op.
    list?: () => Promise<unknown>;
  };
  tool: {
    hook(
      name: string,
      callback: (event: ToolHookEvent) => unknown,
    ): Promise<unknown>;
  };
  event: {
    subscribe(input: { signal: AbortSignal }): AsyncIterable<HostEvent>;
  };
}

// Whoever installs the daemon records its address and the paths it owns
// here. A plugin inherits the environment OpenCode was launched from, which
// knows none of them, so every value is read rather than assumed: talking
// to a port nobody serves and appending captures to a directory nothing
// drains both fail silently, and a deployment that chose its own port is
// indistinguishable from one that did not.
// Point observations, off unless the level says otherwise. The level name
// and the line shape match the daemon's so one setting turns on both sides
// of a round trip and the two logs read alike. Set by the factory once the
// config has been read, since the deployment carries the level too.
let debugging = false;

export function debug(op: string, attrs: Record<string, unknown>): void {
  if (!debugging) return;
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const parts = Object.entries(attrs).map(([key, value]) => `${key}=${value}`);
  console.error(`${stamp} level=debug op=${op} ${parts.join(" ")}`);
}

export function configPath(): string {
  return (
    process.env.MEMORY_CLIENT_CONFIG ||
    join(process.env.HOME || ".", ".local/services/memory/client.json")
  );
}

export function loadConfig(): ConfigGetter {
  const path = configPath();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    parsed = null;
  }
  const settings =
    parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  debugging =
    String(
      process.env.MEMORY_SPAN_LOG || settings.log_level || "",
    ).toLowerCase() === "debug";
  // Throwing here costs the whole plugin, which is the intent: OpenCode
  // catches it and logs "failed to load plugin", where a fallback would
  // have produced a session that looks wired up and stores nothing.
  const getter = ((key: string, envVar: string): string => {
    const value = process.env[envVar] || settings[key];
    if (!value) {
      throw new Error(
        `[memory] no ${key}: set ${envVar}, or have the deployment write it to ${path}`,
      );
    }
    return String(value);
  }) as ConfigGetter;
  // Optional keys have no throwing lookup; the raw object rides along.
  getter.settings = settings;
  return getter;
}

// The optional backoff knobs' parse (env first, then the client.json
// setting): a missing or empty value takes the fallback, a present
// number rides as given — zero included, so a deployment that asks for
// no backoff gets none — and an unreadable value falls back too.
export function msKnob(
  env: string | undefined,
  setting: unknown,
  fallback: number,
): number {
  const raw = env !== undefined && env !== "" ? env : setting;
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const MAX_MEMORY_CHARACTERS = 1200;
export const MEMORY_ELISION = "…[truncated]…";
// Compliance-ladder delivery (PRD-179): the turn report is the ladder's only
// per-prompt round trip, so the same failure economics apply — a wedged
// daemon must not collect a timeout from every prompt.
export const COMPLIANCE_TIMEOUT_MS = 1000;
export const COMPLIANCE_BACKOFF_MS = 30_000;

// Session-start KB delivery: one fetch per session, on the first prompt.
// The daemon renders nothing for a repo without a KB, so a miss is
// recorded as delivered — the session that opened before its KB was
// composed simply catches the next one, and the plugin stops paying a
// round trip per prompt asking. A failed fetch backs off (a wedged
// daemon must not collect a timeout from every prompt), and the
// retry-after-backoff is the pending-list heal.
export const SESSION_OPEN_TIMEOUT_MS = 5000;
export const SESSION_OPEN_BACKOFF_MS_DEFAULT = 30_000;
// Tool-moment delivery: same failure economics as session-open — a wedged
// daemon must not collect a timeout from every tool call.
export const TOOL_MOMENT_TIMEOUT_MS = 2000;
export const TOOL_MOMENT_BACKOFF_MS = 30_000;

// MCP live recovery: when the location's memory MCP server sits absent
// or failed, the prompt hook cycles the plugin's registration — a
// disabled server stays down, the user's deliberate disconnect. A cycle
// that cannot confirm the connection backs off — a down daemon
// must not collect a dispose-and-re-register per prompt.
export const MCP_HEAL_BACKOFF_MS_DEFAULT = 30_000;
// The cycle's transform bound: the await resolves only after the host
// has replaced the server and run its connection start, so a wedged
// daemon must not hang the prompt hook on it. A timed-out cycle answers
// unconfirmed and backs off.
export const MCP_HEAL_TIMEOUT_MS = 5_000;

// The memory MCP connection's URL (memory-mcp.ts registers and heals it
// with this): the client name and the lineage initiator ride on the URL
// rather than on each tool call — the daemon stamps writes from the
// first and gates them on the second, and one client cannot claim to be
// another by editing a payload. The write credential rides the same URL
// (DV-268), read here at the composition point from its own source and
// percent-encoded, since the deployment's secret may hold & = % # and
// kin, and the daemon reads the decoded value back off the query string.
export const mcpUrlOf = (input: {
  daemonUrl: string;
  declaredApp: string;
  declaredInitiator: string;
}): string =>
  `${input.daemonUrl}/mcp?app=${input.declaredApp}&initiator=${input.declaredInitiator}` +
  (daemonToken() ? `&token=${encodeURIComponent(daemonToken())}` : "");
// MCP tool names this daemon serves, as opencode decorates them: every
// tool of a server named `memory` carries the `memory_` prefix (the
// canonical name rides behind it — memory_tool_rule_add is
// tool_rule_add's decorated form, memory_persona_codify is
// persona_codify's). A tool from any other server never matches this
// prefix, so builtins and foreign tools skip the round trip without an
// allowlist that drifts from the daemon's actual surface.
const MCP_SERVER_PREFIX = "memory_";
const SHELL_TOOL = "shell";

// The reading verbs (PRJ-178's stamp set), as opencode decorates them: the
// daemon's canonical name rides behind the server prefix. This set decides
// which tool events report a compliance pull; the daemon re-checks
// membership on the canonical name, so the two definitions can only agree.
export const COMPLIANCE_PULL_TOOLS = new Set(
  [
    "recall",
    "get",
    "list",
    "find_conversations",
    "find_duplicates",
    "knowledge_read",
    "rule_recall",
  ].map((tool) => `${MCP_SERVER_PREFIX}${tool}`),
);

export function isMomentTool(tool: string): boolean {
  return tool === SHELL_TOOL || tool.startsWith(MCP_SERVER_PREFIX);
}

// The event a tool call maps to, or null when this tool binds nothing:
// shell commands match command keys; this daemon's MCP tools match their
// canonical names (the daemon strips the decoration).
export function momentEvent(tool: string, input: unknown): MomentEvent | null {
  if (tool === SHELL_TOOL) {
    const command =
      input && typeof input === "object"
        ? (input as { command?: unknown }).command
        : "";
    return command ? { kind: "command", command } : null;
  }
  if (tool.startsWith(MCP_SERVER_PREFIX)) {
    return { kind: "mcp", tool: tool.slice(MCP_SERVER_PREFIX.length) };
  }
  return null;
}

// Everything the daemon round trip needs. setup() binds these operations
export const TOOLS_WITH_CWD = new Set([
  "memory_remember",
  "memory_rule_recall",
  "memory_recall",
  "memory_tool_rule_add",
  "memory_tool_rule_lookup",
  "memory_tool_rule_copy",
  "memory_rule_codify",
  "memory_entity_save",
  "memory_entity_merge",
  "memory_entity_observe",
  "memory_entity_forget",
]);

// The tools whose session link the plugin injects, overwriting whatever
// landed in input: every lineage-gated write (the daemon's gate resolves
// the conversation), the entity directory's writes (their rows record
// the writing session; entity_observe rides the observation grant
// outside WRITE_TOOLS and records its session all the same),
// knowledge_read (the deferred-facts pointer), and the reads whose
// provenance pointers the gate redacts for unanchored callers — those
// need the conversation to decide whether pointers may be shown (PRD
// 20261114-lineage-gated-writes). Same decoration rule as above.
export const TOOLS_WITH_SESSION = new Set(
  [
    "remember",
    "update",
    "forget",
    "mark_checked",
    "persona_codify",
    "persona_update",
    "persona_reinforce",
    "rule_codify",
    "rule_forget",
    "rule_feedback",
    "tool_rule_add",
    "tool_rule_remove",
    "tool_rule_promote",
    "tool_rule_copy",
    "knowledge_read",
    "recall",
    "list",
    "find_conversations",
    "entity_save",
    "entity_merge",
    "entity_observe",
    "entity_forget",
  ].map((tool) => `${MCP_SERVER_PREFIX}${tool}`),
);

export function enqueue(queueDir: string, record: CaptureRecord): void {
  try {
    mkdirSync(queueDir, { recursive: true });
    // The deployment's write credential on every line (DV-268), read here
    // at the write point from its own source: the queue file is the one
    // surface a same-user process can append to directly, so the drain
    // accepts only lines that carry it.
    const token = daemonToken();
    const stamped = token ? { ...record, token } : record;
    appendFileSync(
      join(queueDir, "capture.jsonl"),
      `${JSON.stringify(stamped)}\n`,
    );
    debug("capture.queued", {
      kind: record.kind || record.role,
      conversation: record.conversation_id,
      chars: (record.text || "").length,
    });
  } catch (error) {
    console.error(`[memory] capture failed: ${error}`);
  }
}

export function requestWithTimeout(
  url: string,
  body: unknown,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // The write credential rides the header on the plain POST routes
  // (DV-268), read here at the request point from its own source; the
  // MCP connection carries its own in the URL.
  const token = daemonToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
}

// The bounded await for a host call that rides the daemon's round trip
// without a fetch of its own (the heal's transform resolves only after
// the host's connection start answers): the wait is timed like every
// daemon-facing one, the rejection carries the operation's name, and the
// call itself keeps running — only the wait gives up.
export async function awaitWithTimeout<T>(
  what: string,
  timeoutMs: number,
  run: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The session-start block (PRJ-176): the standing KB doc plus the opening
// request's top-k facts, provenance-framed per the PRD's framing
// requirements — what it is and when it was composed, the advisory
// framing, the correction protocol, attribution on use, and the pull
// pointer for everything the render cap left out. Facts elide head+tail
// at the same budget and in the same shape as every other injected
// surface, so all of them agree byte-for-byte.
export function formatSessionOpen(data: SessionOpenData): string {
  const parts = [
    `Project knowledge: ${data.project} — composed ${data.doc_created_at}, folded from ${data.inputs_count} recorded row(s).`,
    "",
    data.doc,
  ];
  const facts = (data.topk || []).map((item) => {
    const truncated = item.content.length > MAX_MEMORY_CHARACTERS;
    const content = truncated
      ? `${item.content.slice(0, MAX_MEMORY_CHARACTERS / 2)}${MEMORY_ELISION}${item.content.slice(
          -MAX_MEMORY_CHARACTERS / 2,
        )}`
      : item.content;
    return `- ${item.id ?? "unknown-id"} [${item.timestamp || "unknown time"}] (${
      item.veracity || "unknown"
    }, ${item.author_type || "unknown"}) ${content}${truncated ? " [truncated]" : ""}`;
  });
  if (facts.length) {
    parts.push("", "Facts matching this request:", ...facts);
  }
  parts.push(
    "",
    "Judge relevance and ignore what does not apply; this never assigns tasks. Correct it the same way you correct any memory: write the truer fact with memory_remember (a newer fact wins at the next build) or forget the row that carried the claim. When a reply uses this material, say it came from the memory store. The standing doc and everything beyond this block: knowledge_read.",
  );
  return `\n\n<system-reminder>\n${parts.join("\n")}\n</system-reminder>`;
}

// One fired tool rule, informational: the daemon's framing section with
// the note as the body — the same system-reminder frame every injected
// block rides in.
export function formatToolMoment(delivery: MomentDelivery): string {
  return `\n\n<system-reminder>
${delivery.section}

- [${delivery.created_at || "unknown time"}] (${delivery.scope}${
    delivery.project ? `: ${delivery.project}` : ""
  }) ${delivery.note}${delivery.rule_id ? ` (rule ${delivery.rule_id})` : ""}
</system-reminder>`;
}

// The compliance reminder (PRD-179): the daemon's framed section — heading,
// tier text, tail — inside the same system-reminder frame as everything
// else this plugin delivers.
export function formatCompliance(section: string): string {
  return `\n\n<system-reminder>\n${section}\n</system-reminder>`;
}

// Throwaway prompts never reach capture, and never reach the compliance
// ladder's turn count: the ladder measures real work, not acknowledgements.
export const TRIVIAL_PROMPT =
  /^(yes|no|ok|okay|thanks|continue|go ahead|do it)\b[.!]*$/i;
