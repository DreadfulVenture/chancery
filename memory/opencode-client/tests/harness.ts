import { createServer } from "node:http";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { HOME, QUEUE_DIR, QUEUE_FILE, writeClientConfig } from "./sandbox.ts";
import plugin from "../memory.ts";

export { HOME, QUEUE_DIR, QUEUE_FILE, writeClientConfig, plugin };

// The plugin as OpenCode 2 loads it: setup() registers hooks against the
// domain objects, and a hook receives one mutable event.

export const SILENT = {
  json: { status: "ok", memories: [], rules: [], sections: {} },
};

// Records what setup() registers and hands back the callbacks, so a test
// can deliver the payload shape OpenCode would and read what the plugin did
// to it. subscribe() stays open until the cleanup function aborts it, the
// way the real stream does.
export function fakeContext() {
  const session = new Map<string, Function[]>();
  const tool = new Map<string, Function[]>();
  const mcp: Record<string, unknown> = {};
  // The heal leg's view of the location: the memory row's status
  // (checked by ctx.mcp.list), whether the daemon is reachable (a
  // cycle's re-register connects when it is and stays failed when it
  // is not), and every registration setup or a cycle created, with its
  // dispose flag.
  const mcpServers = new Map<string, string>([["memory", "connected"]]);
  let mcpReachable = true;
  // The pinned host's failure modes, off by default: the deep-equal
  // skip (a set of an unchanged config is a no-op), a dispose that
  // hangs or reports refusal after doing its work, a transform that
  // never resolves, and a transform whose resolution waits for the
  // test's release (the late resolution the heal's timeout must
  // survive, deterministic where a timer would race). The heal's
  // blockers lived exactly where the friendly default was silent
  // about them.
  let mcpDeepEqualSkip = false;
  let mcpDisposeBehavior: "ok" | "hang" | "refuse" = "ok";
  let mcpTransformHangs = false;
  let mcpTransformHoldArmed = false;
  let mcpTransformRelease: (() => void) | undefined;
  const mcpRegistrations: Array<{
    sets: Array<{ name: string; config: unknown }>;
    disposed: boolean;
  }> = [];
  const queue: { type: string; data: unknown }[] = [];
  const synthetics: Array<{ sessionID: string; text: string }> = [];
  // The session rows the host would carry, keyed by id: the plugin reads
  // them through ctx.session.get (the dispatch stamp lives in durable
  // metadata). A session with no row throws, the way the host does.
  const sessions = new Map<string, { metadata?: Record<string, unknown> }>();
  // The session ids the plugin read live, in order: the stamp lookup's
  // cost is one host read per prompt, and the tests count them.
  const sessionGetLog: string[] = [];
  let push: (() => void) | undefined;

  const register = (map: Map<string, Function[]>) => (name, callback) => {
    map.set(name, [...(map.get(name) || []), callback]);
    return Promise.resolve({ dispose: async () => {} });
  };

  const ctx = {
    location: { directory: HOME },
    mcp: {
      transform: async (callback) => {
        const registration = {
          sets: [] as Array<{ name: string; config: unknown }>,
          disposed: false,
        };
        callback({
          set: (name, config) => {
            // The pinned host's reconcile: a set of an unchanged config
            // is a no-op — the entry and its connection survive
            // untouched. Modeled when enabled; the friendly default
            // always applies the set.
            if (mcpDeepEqualSkip && isDeepStrictEqual(mcp[name], config))
              return;
            mcp[name] = config;
            registration.sets.push({ name, config });
            // A registration against a reachable daemon connects; the
            // unreachable case leaves the status where it was, the way
            // a failed handshake does.
            if (name === "memory" && mcpReachable)
              mcpServers.set("memory", "connected");
          },
        });
        mcpRegistrations.push(registration);
        // The set lands at call time, like the pinned host's; the
        // resolution is what a hold or a hang pushes late — the
        // eventual handle comes back only then.
        if (mcpTransformHoldArmed)
          await new Promise((resolve) => {
            mcpTransformRelease = resolve;
          });
        if (mcpTransformHangs) return new Promise(() => {});
        return {
          dispose: async () => {
            // The pinned host's dispose removes the registration's own
            // sets — the closure is gone and the entry's config source
            // with it. Refusal reports after the work, the way a
            // dispose whose notify failed does.
            if (mcpDisposeBehavior === "hang") return new Promise(() => {});
            for (const { name } of registration.sets) delete mcp[name];
            registration.disposed = true;
            if (mcpDisposeBehavior === "refuse")
              throw new Error("dispose refused");
          },
        };
      },
      list: async () => ({
        data: Array.from(mcpServers, ([name, status]) => ({
          name,
          status: { status },
        })),
      }),
    },
    session: {
      hook: register(session),
      get: async ({ sessionID }: { sessionID: string }) => {
        sessionGetLog.push(sessionID);
        const row = sessions.get(sessionID);
        if (!row) throw new Error("Session.NotFoundError");
        return structuredClone(row);
      },
      // The session-start block and informational tool moments persist as
      // synthetics; the tests assert on what was handed to the session API.
      synthetic: async (input: { sessionID: string; text: string }) => {
        synthetics.push(input);
      },
    },
    tool: { hook: register(tool) },
    event: {
      subscribe: async function* ({ signal }) {
        while (!signal.aborted) {
          while (queue.length) yield queue.shift()!;
          await new Promise<void>((resolve) => {
            push = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    },
  };

  return {
    ctx,
    mcp,
    synthetics,
    sessions,
    sessionGetLog,
    // The heal leg's knobs: set the memory row's status directly, flip
    // the daemon's reachability for a cycle, and read or drop the
    // registrations setup and the cycles created.
    setMemoryStatus(status: string | null) {
      if (status === null) mcpServers.delete("memory");
      else mcpServers.set("memory", status);
    },
    setMcpReachable(reachable: boolean) {
      mcpReachable = reachable;
    },
    setMcpDeepEqualSkip(enabled: boolean) {
      mcpDeepEqualSkip = enabled;
    },
    setMcpDisposeBehavior(behavior: "ok" | "hang" | "refuse") {
      mcpDisposeBehavior = behavior;
    },
    setMcpTransformHeld(enabled: boolean) {
      mcpTransformHoldArmed = enabled;
    },
    releaseMcpTransform() {
      const release = mcpTransformRelease;
      mcpTransformRelease = undefined;
      release?.();
    },
    setMcpTransformHangs(hangs: boolean) {
      mcpTransformHangs = hangs;
    },
    mcpRegistrations,
    async fire(map: Map<string, Function[]>, name: string, event: unknown) {
      for (const callback of map.get(name) || []) await callback(event);
      return event;
    },
    sessionHooks: session,
    toolHooks: tool,
    // Delivers one event and waits for the subscriber to come back for the
    // next one, so an assertion never races the handler.
    async emit(type: string, data: unknown) {
      queue.push({ type, data });
      push?.();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

// The plugin's config read prefers the process env over client.json
// (memory-core loadConfig), so a suite run on a deployed host — whose
// shell exports MEMORY_DAEMON_URL and kin — would aim the plugin at
// the live daemon and its queue. The boot takes the ambient MEMORY_*
// values out of the environment, applies only the env a test passes
// explicitly, and hands the ambient values back when the test ends.
function takeMemoryEnv(): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("MEMORY_") && value !== undefined) {
      taken[name] = value;
      delete process.env[name];
    }
  }
  return taken;
}

function restoreMemoryEnv(taken: Record<string, string>): void {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("MEMORY_")) delete process.env[name];
  }
  Object.assign(process.env, taken);
}

// Brings the plugin up against a fake daemon answering `reply`. The
// connection rides client.json, the way a deployment writes it, so no
// environment juggling leaks between tests; the sandbox default is
// restored when the test ends. `env` sets process-env values the boot
// itself should carry: the sanctioned way to exercise the env-over-config
// precedence, kept apart from whatever the host's shell exports.
export async function withDaemon(reply, run, config = {}, env = {}) {
  const bodies: unknown[] = [];
  const headers: unknown[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      bodies.push({ path: req.url, body });
      // The request headers, so a test can assert what the client carried
      // (the write credential's Authorization header, DV-268).
      headers.push({
        path: req.url,
        authorization: req.headers.authorization || "",
      });
      const answer = reply(body, req.url);
      // A connection-level failure (fetch rejects, no HTTP status), the
      // way a daemon crash mid-request behaves for the client.
      if (answer && answer.crash) {
        req.socket.destroy();
        return;
      }
      res.writeHead(answer.status || 200, {
        "Content-Type": "application/json",
      });
      res.end(JSON.stringify(answer.json || {}));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ambient = takeMemoryEnv();
  Object.assign(process.env, env);
  try {
    // The plugin parses client.json once at setup, so per-test knobs ride
    // the initial write; nothing mid-run can re-aim an already-built core.
    writeClientConfig({
      daemon_url: `http://127.0.0.1:${server.address().port}`,
      ...config,
    });
    rmSync(QUEUE_DIR, { recursive: true, force: true });
    const harness = fakeContext();
    const cleanup = await plugin.setup(harness.ctx);
    try {
      await run({ ...harness, bodies, headers });
    } finally {
      await cleanup?.();
    }
  } finally {
    restoreMemoryEnv(ambient);
    writeClientConfig();
    await new Promise((resolve) => server.close(resolve));
  }
}

export function queued() {
  if (!existsSync(QUEUE_FILE)) return [];
  return readFileSync(QUEUE_FILE, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
