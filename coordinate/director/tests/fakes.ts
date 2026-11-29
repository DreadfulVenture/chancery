// The director suite's shared fake harness: the fake host (session
// store, kv, mail, transcript, catalog, event stream) and the fake
// activation context the suites drive the real plugin through, plus the
// cross-suite flow helpers (dispatch, pull, multi-activation). One
// definition here; the per-suite files import what they use.

import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import plugin from "../director.ts";

// The director module as OpenCode hosts it: setup() registers tools through a
// ToolEditor and subscribes to the event stream; the tools run against the
// session domain, and the pump files one report per turn end into
// ctx.storage and wakes the director with a fixed synthetic notice — the
// bodies come back only through report_read.
// The host runs one activation per location, so the fake can carry several
// activations over one shared session store, event stream, and kv table
// (what ctx.storage sits on), and each
// fake event is fanned out to every activation, as the host's plugin event
// stream is (it is not filtered by location). This fake hosts those
// domains only — the module has no
// daemon leg, so the memory tests' fake-daemon harness stays untouched.

export type ToolDef = {
  name: string;
  description: string;
  input: unknown;
  output?: unknown;
  execute: (
    input: unknown,
    context: unknown,
  ) => Promise<{ content: string; output?: unknown }>;
};

export type SessionRow = {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  metadata?: Record<string, unknown>;
  permissions?: Array<{
    action: string;
    resource: string;
    effect: "allow" | "deny" | "ask";
  }>;
  location?: { directory: string };
  outcome?: "succeeded" | "failed" | "interrupted";
  time?: { created: number; updated: number; busy?: number; idle?: number };
};

export const settleOnce = () =>
  new Promise((resolve) => setTimeout(resolve, 2));

// Swap console.error for a collector and restore the original when the
// body ends, even on a throw. The swap is process-global, so it holds only
// under sequential execution: the body must run to completion inside this
// call, with no concurrent test or in-flight work logging through the
// swapped console.error — node:test runs these bodies sequentially, which
// is the assumption this helper pins. The body receives the log lines.
export async function captureErrorLogs(
  body: (logs: string[]) => Promise<void>,
): Promise<void> {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  try {
    await body(logs);
  } finally {
    console.error = originalError;
  }
}

export async function waitFor(
  probe: () => boolean,
  limit = 200,
): Promise<void> {
  for (let i = 0; i < limit && !probe(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  if (!probe()) throw new Error("waitFor: condition never held");
}

export type FakeEvent = { id: string; type: string; data: unknown };
export type Mail = {
  sessionID: string;
  text: string;
  description?: string;
  metadata?: Record<string, unknown>;
};

// Every delivery claims a key in the module's process-global claim set.
// Event ids are unique across the process, like the host's, so keys from
// one test never collide with another's.
let eventSeq = 0;
export const claimsHeld = () =>
  (globalThis as Record<symbol, Map<string, number> | undefined>)[
    Symbol.for("chancery.director.claims")
  ] ?? new Map<string, number>();

// What every activation of one host shares: the session store, the
// director inboxes, the event stream, and the kv table ctx.storage sits
// on (the host's SQLite kv; the fake is an in-memory map).
export function fakeHost() {
  const sessions = new Map<string, SessionRow>();
  const kv = new Map<string, unknown>();
  const mails: Mail[] = [];
  // PRJ-522: the transcript store the session.context read walks, and
  // the model catalog the usage read resolves against — shared across
  // the host's activations like the store and the kv are.
  const messages = new Map<string, any[]>();
  const models: any[] = [];
  const listeners = new Set<{ queue: FakeEvent[]; wake?: () => void }>();
  let sessionSeq = 0;
  // An explicit id re-sends an event a subscriber already saw.
  const emit = async (type: string, data: unknown, id?: string) => {
    eventSeq += 1;
    const event = { id: id ?? `evt_${eventSeq}`, type, data };
    for (const listener of listeners) {
      listener.queue.push(event);
      listener.wake?.();
    }
    await settleOnce();
    return event.id;
  };
  return {
    sessions,
    kv,
    mails,
    messages,
    models,
    listeners,
    emit,
    nextSessionID: () => `ses-worker-${(sessionSeq += 1)}`,
  };
}

// The default location is where most tests dispatch their worker, so a
// single activation is also the worker's own location activation.
// The list rows are typed unknown on purpose: several tests seed the
// session list with malformed rows to assert the enumeration's skipping
// behavior, and SessionRow[] would refuse them at compile time.
export function fakeContext(
  listRows: unknown[] = [],
  options: {
    host?: ReturnType<typeof fakeHost>;
    directory?: string;
    pluginOptions?: Record<string, unknown>;
    registry?: ToolDef[];
  } = {},
) {
  const host = options.host ?? fakeHost();
  const directory = options.directory ?? "/tmp/worktree-a";
  const { sessions, mails, emit, kv, messages, models } = host;
  const created: Array<Record<string, any>> = [];
  const prompts: Array<{ sessionID: string; text: string; delivery?: string }> =
    [];
  const switched: Array<{
    sessionID: string;
    model: { providerID: string; id: string };
  }> = [];
  const switchedAgents: Array<{ sessionID: string; agent: string }> = [];
  // The registration domains, shaped like the host's. The agent editor
  // upserts from the same default Info the host starts a missing agent
  // from, so a test asserts the exact fields the module sets on top of it.
  const agents = new Map<string, Record<string, any>>();
  const defaultAgent = (id: string): Record<string, any> => ({
    id,
    name: id,
    mode: "primary",
    hidden: false,
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*.env.*", effect: "ask" },
      { action: "read", resource: "*.env.example", effect: "allow" },
    ],
    request: { settings: {}, headers: {}, body: {} },
  });
  const skills: Array<{
    id: string;
    name: string;
    description?: string;
    path: string;
    content: string;
  }> = [];
  // The agent transforms in registration order, and a replay that models
  // the host's agent state: every read after a change rebuilds from the
  // defaults and replays every registered transform in insertion order
  // (packages/core/src/state.ts). Immediate application models one
  // replay; replayAgents() runs the whole chain again, so a test that
  // registers a transform between two replays sees the host's ordering.
  const agentTransforms: Array<
    (editor: {
      update: (
        id: string,
        update: (agent: Record<string, any>) => void,
      ) => void;
    }) => void
  > = [];
  const applyAgentTransform = (
    fn: (editor: {
      update: (
        id: string,
        update: (agent: Record<string, any>) => void,
      ) => void;
    }) => void,
  ) => {
    agentTransforms.push(fn);
    fn({
      update: (id, update) => {
        const current = agents.get(id) ?? defaultAgent(id);
        agents.set(id, current);
        update(current);
      },
    });
  };
  const replayAgents = () => {
    agents.clear();
    for (const fn of agentTransforms) {
      fn({
        update: (id, update) => {
          const current = agents.get(id) ?? defaultAgent(id);
          agents.set(id, current);
          update(current);
        },
      });
    }
  };
  // The last matching rule for an action, the host's evaluation
  // (Permission.evaluate's findLast over the merged ruleset; Wildcard
  // matching is exact for the names these tests use).
  const lastRule = (
    agentId: string,
    action: string,
  ): { action: string; resource: string; effect: string } | undefined => {
    const rules = agents.get(agentId)?.permissions ?? [];
    for (let i = rules.length - 1; i >= 0; i -= 1) {
      const rule = rules[i] as {
        action: string;
        resource: string;
        effect: string;
      };
      if (rule.action === action || rule.action === "*") return rule;
    }
    return undefined;
  };
  // The session hooks the module registered, with a fire helper per name.
  const hooks: Array<{
    name: string;
    callback: (input: unknown) => Promise<void> | void;
  }> = [];
  const hookDisposals: string[] = [];
  const fireHook = async (name: string, input: unknown) => {
    for (const hook of hooks) {
      if (hook.name !== name) continue;
      await hook.callback(input);
    }
  };
  const commands: Array<{
    name: string;
    description?: string;
    execute: (invocation: {
      sessionID: string;
      prompt?: { text?: unknown };
      delivery?: string;
    }) => Promise<void>;
  }> = [];
  // The call log across the session domain, so a test can assert the order
  // the dispatch tool fires legs in (create, switchModel, prompt).
  const order: string[] = [];
  const tools = new Map<string, ToolDef>();
  // The host's tool registry as the auto-watch (PRJ-581) probes it: the
  // watcher family's tools a test seeds, read per call the way the host
  // registers MCP tools lazily.
  const registry: ToolDef[] = [...(options.registry ?? [])];

  const ctx: any = {
    location: {
      directory,
      project: { directory },
    },
    options: options.pluginOptions,
    tool: {
      transform: async (
        fn: (editor: { add: (tool: ToolDef) => void }) => void,
      ) => {
        const added: ToolDef[] = [];
        fn({
          add: (tool: ToolDef) => {
            added.push(tool);
            tools.set(tool.name, tool);
          },
        });
        return { dispose: async () => {} };
      },
      list: async () => [...registry],
    },
    session: {
      create: async (input: {
        title?: string;
        agent?: string;
        metadata?: Record<string, unknown>;
        permissions?: SessionRow["permissions"];
        location?: { directory: string };
      }) => {
        order.push("create");
        created.push(input);
        const row: SessionRow = {
          id: host.nextSessionID(),
          title: input.title,
          agent: input.agent,
          metadata: structuredClone(input.metadata ?? {}),
          // The host projects the permission stamp onto the durable session
          // row before any turn runs; the fake mirrors that.
          permissions: input.permissions
            ? structuredClone(input.permissions)
            : undefined,
          location: { directory: input.location?.directory ?? "/nowhere" },
        };
        sessions.set(row.id, row);
        return structuredClone(row);
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const row = sessions.get(sessionID);
        if (!row) throw new Error("Session.NotFoundError");
        return structuredClone(row);
      },
      switchModel: async (input: {
        sessionID: string;
        model: { providerID: string; id: string };
      }) => {
        order.push("switchModel");
        switched.push(structuredClone(input));
        const row = sessions.get(input.sessionID);
        if (!row) throw new Error("Session.NotFoundError");
        row.model = structuredClone(input.model);
        return undefined;
      },
      list: async (_input?: unknown) => ({
        data: structuredClone(listRows),
        cursor: {},
      }),
      // The host's Session.context: the transcript the model replays,
      // unknown ids refused like the row read refuses them.
      context: async ({ sessionID }: { sessionID: string }) => {
        const row = sessions.get(sessionID);
        if (!row) throw new Error("Session.NotFoundError");
        return structuredClone(messages.get(sessionID) ?? []);
      },
      prompt: async (input: {
        sessionID: string;
        text: string;
        delivery?: string;
      }) => {
        order.push("prompt");
        prompts.push(structuredClone(input));
        return { id: `msg-${prompts.length}`, sessionID: input.sessionID };
      },
      switchAgent: async (input: { sessionID: string; agent: string }) => {
        switchedAgents.push(structuredClone(input));
        return undefined;
      },
      hook: async (
        name: string,
        callback: (input: unknown) => Promise<void> | void,
      ) => {
        hooks.push({ name, callback });
        return {
          dispose: async () => {
            hookDisposals.push(name);
          },
        };
      },
      synthetic: async (input: Mail) => {
        mails.push(structuredClone(input));
      },
    },
    model: {
      list: async () => structuredClone(models),
    },
    agent: {
      transform: async (
        fn: (editor: {
          update: (
            id: string,
            update: (agent: Record<string, any>) => void,
          ) => void;
        }) => void,
      ) => {
        applyAgentTransform(fn);
        return undefined;
      },
    },
    skill: {
      transform: async (
        fn: (editor: {
          add: (skill: {
            id: string;
            name: string;
            description?: string;
            path: string;
            content: string;
          }) => void;
        }) => void,
      ) => {
        fn({
          add: (skill) => {
            skills.push(skill);
          },
        });
        return undefined;
      },
    },
    command: {
      transform: async (
        fn: (editor: {
          add: (definition: {
            name: string;
            description?: string;
            execute: (invocation: {
              sessionID: string;
              prompt?: { text?: unknown };
              delivery?: string;
            }) => Promise<void>;
          }) => void;
        }) => void,
      ) => {
        fn({
          add: (definition) => {
            commands.push(definition);
          },
        });
        return undefined;
      },
    },
    storage: {
      get: async (key: string) =>
        kv.has(key) ? structuredClone(kv.get(key)) : undefined,
      set: async (key: string, value: unknown) => {
        kv.set(key, structuredClone(value));
      },
      remove: async (key: string) => {
        kv.delete(key);
      },
      scan: async (options: {
        prefix: string;
        after?: string;
        limit?: number;
      }) => {
        // The host's kv.scan: sorted keys, after-cursor, and a limit+1
        // peek whose overflow names the next cursor.
        const limit = Math.min(
          Math.max(Math.floor(options.limit ?? 100), 1),
          1000,
        );
        const keys = [...kv.keys()]
          .filter(
            (key) =>
              key.startsWith(options.prefix) &&
              (options.after === undefined || key > options.after),
          )
          .sort();
        const peeked = keys.slice(0, limit + 1);
        const entries = peeked
          .slice(0, limit)
          .map((key) => ({ key, value: structuredClone(kv.get(key)) }));
        return peeked.length > limit
          ? { entries, next: entries[entries.length - 1].key }
          : { entries };
      },
    },
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        const listener: { queue: FakeEvent[]; wake?: () => void } = {
          queue: [],
        };
        host.listeners.add(listener);
        try {
          while (!signal.aborted) {
            while (listener.queue.length) yield listener.queue.shift()!;
            await new Promise<void>((resolve) => {
              listener.wake = resolve;
              signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
          }
        } finally {
          host.listeners.delete(listener);
        }
      },
    },
  };

  return {
    ctx,
    tools,
    sessions,
    kv,
    messages,
    models,
    created,
    prompts,
    switched,
    switchedAgents,
    agents,
    agentTransforms,
    skills,
    commands,
    mails,
    emit,
    order,
    hooks,
    hookDisposals,
    fireHook,
    replayAgents,
    lastRule,
  };
}

export async function dispatchWorker(
  fixture: ReturnType<typeof fakeContext>,
  input: Record<string, unknown>,
  director = "ses-director",
) {
  const dispatch = fixture.tools.get("director_dispatch")!;
  const result = await dispatch.execute(input, { sessionID: director });
  return JSON.parse(result.content);
}

// The pull half of the flow: run report_read as the calling director and
// parse the page.
export async function readReports(
  fixture: ReturnType<typeof fakeContext>,
  caller: string,
  input: Record<string, unknown> = {},
) {
  const tool = fixture.tools.get("report_read")!;
  const result = await tool.execute(input, { sessionID: caller });
  return JSON.parse(result.content);
}

// The stored rows under the report/ prefix of a host's kv, oldest key
// first. A fixture and its host share the same kv map, so either works.
export function storedRows(shared: { kv: Map<string, unknown> }) {
  return [...shared.kv.entries()]
    .filter(([key]) => key.startsWith("report/"))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => ({ key, row: value as Record<string, any> }));
}

// One turn's text through the whole pull path: file the report, wake,
// then read it back as the director. Returns the parsed page and the
// first report's body.
export async function pullText(
  text: string,
  terminal = "session.execution.succeeded",
) {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    await fixture.emit("session.execution.started", {
      sessionID: dispatched.sessionID,
    });
    await fixture.emit("session.text.ended", {
      sessionID: dispatched.sessionID,
      text,
    });
    await fixture.emit(terminal, {
      sessionID: dispatched.sessionID,
      error: { type: "ProviderError", message: "502" },
    });
    await waitFor(() => fixture.mails.length === 1);
    const page = await readReports(fixture, "ses-director");
    return { page, body: page.reports[0].body, worker: dispatched.sessionID };
  } finally {
    await cleanup?.();
  }
}

export async function activations(
  host: ReturnType<typeof fakeHost>,
  directories: string[],
) {
  const fixtures = directories.map((directory) =>
    fakeContext([], { host, directory }),
  );
  const cleanups = await Promise.all(
    fixtures.map((fixture) => plugin.setup(fixture.ctx)),
  );
  return {
    fixtures,
    cleanup: async () => {
      for (const cleanup of cleanups) await cleanup?.();
    },
  };
}

// text. Every terminal files exactly one row and sends exactly one
// notice, no matter how many activations share the stream.
export async function runEachTerminal(
  host: ReturnType<typeof fakeHost>,
  worker: string,
) {
  const terminals: Array<[string, Record<string, unknown>, boolean, string]> = [
    ["session.execution.succeeded", {}, true, "report"],
    [
      "session.execution.failed",
      { error: { type: "ProviderError", message: "502" } },
      true,
      "failed",
    ],
    // No reason field: not the host's shutdown shape, so it files as a
    // failed turn whose reason says the interrupt.
    ["session.execution.interrupted", {}, false, "failed"],
  ];
  for (const [index, [type, extra, withText, kind]] of terminals.entries()) {
    await host.emit("session.execution.started", { sessionID: worker });
    if (withText) {
      await host.emit("session.text.ended", {
        sessionID: worker,
        assistantMessageID: `msg-turn-${index}`,
        text: `turn ${index}`,
      });
    }
    await host.emit(type, { sessionID: worker, ...extra });
    await waitFor(() => host.mails.length >= index + 1);
    await settleOnce();
    await settleOnce();
    assert.equal(host.mails.length, index + 1, `${type} delivered once`);
    assert.equal(host.mails[index].sessionID, "ses-director");
    assert.equal(storedRows(host).length, index + 1, `${type} stored once`);
    assert.equal(
      storedRows(host)[index].row.kind,
      kind,
      `${type} filed as ${kind}`,
    );
    assert.equal(storedRows(host)[index].row.to, "ses-director");
  }
}

export async function gitIn(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await promisify(execFileCallback)("git", args, { cwd });
    return stdout.trim();
  } catch (error) {
    const failure = error as { stderr?: string; message: string };
    throw new Error(
      `git ${args.join(" ")} in ${cwd}: ${
        failure.stderr?.trim() || failure.message
      }`,
    );
  }
}

// A throwaway repository with one commit on main, nested inside its own
// per-test root: the worktrees the tests add live BESIDE the repo (the
// module's worktree_add refuses a path inside a repo), so the root is the
// per-test dir and the siblings are unique per test and per run — a
// leftover from yesterday's run cannot collide with today's. The roots
// go away whole when the file's tests end.
const repoRoots: string[] = [];
export function removeRepoRoots() {
  for (const root of repoRoots) {
    rmSync(root, { recursive: true, force: true });
  }
}
export async function seedRepo(): Promise<string> {
  // The root is spelled as the filesystem really spells it (realpath):
  // git normalizes symlinked components (/var/folders → /private/var/folders
  // on darwin), so the rows the tools record and the paths the tests
  // assert against must agree in spelling with git's own answers.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "director-worktree-")));
  repoRoots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  await gitIn(repo, ["init", "-q", "-b", "main", "."]);
  await gitIn(repo, ["config", "user.email", "test@example.com"]);
  await gitIn(repo, ["config", "user.name", "test"]);
  writeFileSync(join(repo, "file.txt"), "one\n");
  await gitIn(repo, ["add", "."]);
  await gitIn(repo, ["commit", "-qm", "one"]);
  return repo;
}

// Worktrees live beside their repo, not inside it; the repo is nested
// inside its per-test root, so the sibling lands in the root — unique
// per test and per run, and removed with it.
export const sibling = (repo: string, name: string) => join(repo, "..", name);

export function trackedWorktrees(shared: { kv: Map<string, unknown> }) {
  return [...shared.kv.entries()]
    .filter(([key]) => key.startsWith("worktree/"))
    .map(([key, value]) => ({ key, row: value as Record<string, any> }));
}

export async function runTool(
  fixture: ReturnType<typeof fakeContext>,
  name: string,
  input: Record<string, unknown>,
  caller = "ses-director",
) {
  const tool = fixture.tools.get(name)!;
  return JSON.parse((await tool.execute(input, { sessionID: caller })).content);
}
