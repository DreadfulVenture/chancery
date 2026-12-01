// The director module's host-surface types: the plugin's own view of the
// domains it touches, shaped by what it reads since the host's own types
// are not importable from here. Wire-controlled values stay unknown; the
// consumers narrow.

// A row read off the wire or the host: fields of unknown shape,
// narrowed one level at a time — a miss or a non-object returns an
// empty row, never a throw.
export type Row = { [key: string]: unknown };

export const asRow = (value: unknown): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : {};

export const asString = (value: unknown): string =>
  typeof value === "string" ? value : "";

// The director module's tools as the host's ToolEditor sees them: a plain JSON Schema
// object for `input`, and an execute the host calls with the raw tool
// input and a context carrying the calling session's id.
export type ToolContext = { sessionID?: string };
export type ToolDefinition = {
  name: string;
  description: string;
  input: unknown;
  output: unknown;
  execute: (
    input: unknown,
    context?: ToolContext,
  ) => Promise<{
    content: string;
    output: unknown;
  }>;
};

// The worker record one activation tracks per adopted session.
export type WorkerEntry = {
  director: string;
  title?: string | null;
  directory?: string | null;
  agent?: string | null;
  model?: string;
  pendingTurn?: boolean;
  midTurn?: boolean;
  reason?: string | null;
};

// A stored report row (report/<director>/<worker>/<event id>).
export type ReportRow = {
  to: string;
  worker: string;
  eventID: string | null;
  kind: string;
  title?: string | null;
  directory?: string | null;
  agent?: string | null;
  reason?: string | null;
  partial: boolean;
  text: string;
  created: number;
  read: boolean;
  readAt?: number;
};

// A stored manifest row (manifest/<owner>/<key>/<row id>).
export type ManifestRow = {
  id: string;
  key: string;
  fact: string;
  owner: string;
  at: number;
  supersedes?: string;
};

// A stored worktree row (worktree/<encoded path>). `branch` is the
// checked-out branch at write time; `base`/`baseCommit` record what the
// head was checked against when the row was written.
export type WorktreeRow = {
  path: string;
  repo: string;
  branch: string;
  head: string;
  base: string | null;
  baseCommit: string | null;
  owner: string;
  session: string | null;
  createdAt: number;
};

// A host event on the module's pump; the handlers read type, id, and the
// per-type data.
export type HostEvent = {
  id?: string;
  type: string;
  data?: Record<string, unknown>;
};

// The host's session row, the fields the module reads. get() may throw
// on a dead id (the callers catch); the row's own fields are read
// optionally.
export type SessionRow = {
  id?: string;
  title?: string;
  agent?: string;
  parentID?: string;
  model?: unknown;
  outcome?: unknown;
  location?: { directory?: string };
  time?: { busy?: unknown; idle?: unknown };
  metadata?: Record<string, unknown>;
};

// The agent domain's list: the session rows a page walk serves, either
// as one array or as a page with the next cursor.
export type SessionListPage = {
  data?: SessionRow[];
  cursor?: { next?: string };
};

// The agent row the agent domain's editor mutates: the fields the
// registration writes.
export type AgentRow = {
  description?: string;
  mode?: string;
  system?: string;
  permissions: Array<{ action: string; resource: string; effect: string }>;
  request?: { body?: Record<string, unknown> };
};

// The plugin host surface the module touches. The host's own types are not
// importable from here, so the domains are shaped by what it reads.
export interface StorageDomain {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
  remove(key: string): Promise<unknown>;
  scan(input: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: Array<{ key: string; value: unknown }>;
    next?: string;
  }>;
}

export interface SessionDomain {
  get(input: { sessionID: string }): Promise<SessionRow | undefined>;
  create(input: {
    title?: string;
    agent?: string;
    permissions?: Array<{ action: string; resource: string; effect: string }>;
    metadata?: Record<string, unknown>;
    location?: { directory: string };
  }): Promise<SessionRow | undefined>;
  switchModel(input: {
    sessionID: string;
    model: { providerID: string; id: string; variant?: string };
  }): Promise<unknown>;
  prompt(input: {
    sessionID: string;
    text: string;
    delivery?: string;
  }): Promise<unknown>;
  synthetic(input: {
    sessionID: string;
    text: string;
    description?: string;
    metadata?: Record<string, unknown>;
    // PRJ-534: the persistence flag the host gates the wake on
    // (resume !== false wakes, packages/core/src/session/session.ts:286-310
    // at v2.3.0); the reminder's persistence carries resume:false so a
    // stored reminder never wakes the session — no empty turns.
    resume?: boolean;
  }): Promise<unknown>;
  // director_sessions and the worktree removal's live-session check
  // require the enumeration surface and fail named when it is absent.
  list?(input?: { cursor?: string }): Promise<SessionRow[] | SessionListPage>;
  // PRJ-522: the transcript read the usage surfaces ride — the host's
  // Session.context, the same message list the model replays
  // (packages/core/src/session/store.ts:201 at v2.3.0). Absent: the
  // usage reads return nothing. The message rows are untrusted wire
  // data; usage.ts narrows them itself.
  context?(input: { sessionID: string }): Promise<unknown>;
  // drive-project re-targets the session it runs in to the director agent;
  // the command degrades to a plain prompt when the surface lacks it.
  switchAgent?(input: { sessionID: string; agent: string }): Promise<unknown>;
  // The prompt hook fires inside the prompt request, awaited, before the
  // runner builds the session's tool snapshot
  // (packages/core/src/session/prompt.ts hooks.trigger → admission.admit →
  // execution.wake). The permission re-assert registers its late agent
  // transform here (PRJ-469). A host without this hook logs the error
  // below and skips the re-assert, so the config floor's deny strips the
  // write-half tools from the director agent's catalog as before the fix.
  // The callback's input is the host's SessionPrompt shape, whose
  // messageID is required on the prompt event — verified in the opencode
  // tree, in the SessionPrompt interface
  // (packages/plugin/src/effect/session.ts). The union below marks it
  // optional because the context event carries no messageID.
  // The context hook is the model-request assembly hook: the host fires it
  // per model call over the LLM transcript, whose messages carry
  // {role, content, id?, metadata?} — messages is required and content is
  // always an array of parts, never a string: Message.make normalizes
  // string input into a parts array before the event flows
  // (packages/ai/src/schema/messages.ts at v2.2.5; the event is built from
  // SessionModelRequest.baseTranscript's toLLMMessages output,
  // packages/core/src/session/runner/llm.ts, also at v2.2.5). The
  // delegation reminder's splice registers here (PRJ-529). The two events
  // share the hook name, not the shape.
  hook?(
    name: string,
    callback: (input: {
      sessionID: string;
      messageID?: string;
      agent?: string;
      messages: Array<{
        id?: string;
        role: string;
        content: Array<{
          type: string;
          text?: string;
          [key: string]: unknown;
        }>;
        metadata?: Record<string, unknown>;
      }>;
      prompt?: unknown;
      metadata?: Record<string, unknown>;
      delivery?: unknown;
    }) => Promise<void> | void,
  ): Promise<{ dispose: () => Promise<void> }>;
}

// The plugin options ride the object-form config entry; a discovered
// plugin has none. `logLevel` is the debug switch; `forgejoHosts` lists
// the hosts the watcher's Forgejo source serves, for the auto-watch.
export type PluginOptions = { logLevel?: unknown; forgejoHosts?: unknown };

// The registration domains, optional like every surface the module reads:
// the tools and the mail leg are the load requirement; the agent, skills,
// and commands registered from the shipped files are the enhancement, and
// a host without a domain (or the tests' fake) runs without them.
export interface AgentDomain {
  transform(
    callback: (editor: {
      update: (id: string, fn: (agent: AgentRow) => void) => void;
    }) => unknown,
  ): Promise<unknown>;
}

export interface SkillDomain {
  transform(
    callback: (editor: {
      add: (skill: {
        id: string;
        name: string;
        description?: string;
        path: string;
        content: string;
      }) => void;
    }) => unknown,
  ): Promise<unknown>;
}

export interface CommandDomain {
  transform(
    callback: (editor: {
      add: (definition: {
        name: string;
        description?: string;
        execute: (invocation: {
          sessionID: string;
          prompt?: { text?: unknown };
          delivery?: string;
        }) => Promise<void>;
      }) => void;
    }) => unknown,
  ): Promise<unknown>;
}

export interface HostContext {
  location?: { directory?: string; project?: { directory?: string } };
  options?: PluginOptions;
  storage: StorageDomain;
  session: SessionDomain;
  // The model catalog (ModelDomain extends ModelApi, v2.3.0
  // packages/plugin/src/promise/plugin.ts:44): the usage read resolves
  // the anchor's model ref against it. Optional like the enhancement
  // domains; without it the usage reads return nothing.
  model?: {
    list(input?: { providerID?: string }): Promise<
      Array<{
        providerID: string;
        id: string;
        modelID: string;
        limit?: { context?: number; input?: number };
      }>
    >;
  };
  tool: {
    transform(
      callback: (editor: { add: (tool: ToolDefinition) => void }) => unknown,
    ): Promise<{ dispose?: () => unknown } | undefined>;
    // The stateless registry read two features probe: the branch gate
    // (PRJ-576) reaches the injected ticket resolver through it, the
    // dispatch's auto-watch (PRJ-581) reaches the watcher family.
    // Absent: each degrades named, nothing to find.
    list?: () => Promise<ToolDefinition[]>;
  };
  // The promise adapter's event surface (packages/plugin/src/promise/
  // adapter.ts:331-335 at v2.3.0): an AsyncIterable over the host's event
  // stream, with an optional server-side types filter. The mail pump rides
  // it unfiltered with an abort signal; the reminder's persistence leg
  // rides it types-filtered, the way plan.ts's subscription does.
  event: {
    subscribe(input?: {
      signal?: AbortSignal;
      types?: string[];
    }): AsyncIterable<HostEvent>;
  };
  agent?: AgentDomain;
  skill?: SkillDomain;
  command?: CommandDomain;
}
