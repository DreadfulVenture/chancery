import assert from "node:assert/strict";
import test from "node:test";
import { withDaemon, SILENT } from "./harness.ts";
import { MCP_HEAL_TIMEOUT_MS } from "../memory-core.ts";

// The MCP live-recovery leg: the prompt hook checks the memory row's
// status, cycles the plugin's registration when it sits absent or
// failed, and answers the one-time note when a cycle cannot confirm
// the connection or the server sits deliberately disabled. It also
// reads the tool-surface record the context hook keeps (what the
// session's last model request actually carried) and cycles a
// connected server whose surface lost the memory tools — the loss a
// status check cannot see. The mechanism the cycle leans on is pinned
// to opencode v2.4.4; the fake host stands in for the ctx.mcp
// surface, with a mode that models the pinned host's failure
// behaviors: the deep-equal skip, a dispose that hangs or reports
// refusal, and a transform that resolves late.

const prompt = (sessionID: string, text = "fix the flaky kb test") => ({
  sessionID,
  prompt: { text },
});

// The context hook's event: the tools map the session's last model
// request carried. `withMemory` decides whether a memory tool rides it.
const contextEvent = (withMemory: boolean) => ({
  sessionID: "s1",
  tools: withMemory
    ? { memory_memory_recall: { description: "", input: {} } }
    : { read: { description: "", input: {} } },
});

test("a healthy connection is never cycled", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations }) => {
      await fire(sessionHooks, "prompt", prompt("s1"));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        1,
        "setup's registration is the only one",
      );
      assert.equal(
        mcpRegistrations[0].disposed,
        false,
        "a healthy row never disposes the handle",
      );
    },
  );
});

test("a lost memory server is re-registered on the next prompt", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations, setMemoryStatus }) => {
      const setupUrl = (mcpRegistrations[0].sets[0].config as { url: string })
        .url;
      setMemoryStatus("failed");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 2, "the cycle registered once");
      assert.equal(
        mcpRegistrations[0].disposed,
        true,
        "the cycle disposed setup's handle",
      );
      assert.equal(
        (mcpRegistrations[1].sets[0].config as { url: string }).url,
        setupUrl,
        "the re-registration carries the same connection URL",
      );
      assert.equal(
        mcpRegistrations[1].disposed,
        false,
        "the new handle is the one held for later cycles",
      );
    },
  );
});

test("an absent memory row cycles too", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations, setMemoryStatus }) => {
      setMemoryStatus(null);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        2,
        "an absent row registered again",
      );
    },
  );
});

test("a re-registered server answers no note", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, synthetics, setMemoryStatus }) => {
      setMemoryStatus("failed");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        synthetics.length,
        0,
        "recovery confirmed: the session degrades never",
      );
    },
  );
});

test("unconfirmable recovery notes once per session, and a fresh session gets its own", async (t) => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      synthetics,
      mcpRegistrations,
      setMemoryStatus,
      setMcpReachable,
    }) => {
      t.mock.timers.enable({ apis: ["Date"] });
      setMemoryStatus("failed");
      setMcpReachable(false);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(synthetics.length, 1, "the unconfirmed note rode once");
      assert.match(synthetics[0].text, /memory MCP server is not connected/);
      assert.match(synthetics[0].text, /restarting OpenCode/);
      assert.equal(
        mcpRegistrations.length,
        2,
        "one cycle happened (setup's plus the heal's)",
      );
      // The second prompt sits inside the backoff window: no second
      // cycle, and the note stays once for the session.
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        2,
        "the backoff window suppresses the immediate retry",
      );
      assert.equal(synthetics.length, 1, "the note is once per session");
      // A different session gets its own note from its own failed
      // cycle, once the window has lapsed — the busy window never
      // spends a session's note for it.
      t.mock.timers.tick(30_000);
      await fire(sessionHooks, "prompt", prompt("s2"));
      assert.equal(synthetics.length, 2, "the fresh session noted once too");
      assert.equal(synthetics[1].sessionID, "s2");
    },
  );
});

test("a pending server is never cycled", async () => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      mcpRegistrations,
      synthetics,
      setMemoryStatus,
    }) => {
      setMemoryStatus("pending");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        1,
        "an attempt in flight is not the leg's to disturb",
      );
      assert.equal(synthetics.length, 0, "and it notes nothing");
    },
  );
});

test("a host without ctx.mcp.list takes the silent no-op", async () => {
  await withDaemon(
    () => SILENT,
    async ({
      ctx,
      fire,
      sessionHooks,
      synthetics,
      mcpRegistrations,
      setMemoryStatus,
    }) => {
      delete (ctx.mcp as { list?: unknown }).list;
      setMemoryStatus("failed");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 1, "no surface, no cycle");
      assert.equal(synthetics.length, 0, "no surface, no note");
    },
  );
});

test("the backoff window's expiry retries the cycle", async (t) => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      mcpRegistrations,
      setMemoryStatus,
      setMcpReachable,
    }) => {
      t.mock.timers.enable({ apis: ["Date"] });
      setMemoryStatus("failed");
      setMcpReachable(false);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 2, "the failed cycle ran");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        2,
        "the backoff window suppresses the immediate retry",
      );
      // The window lapses: the next prompt cycles again.
      t.mock.timers.tick(30_000);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        3,
        "the expired window retries the cycle",
      );
    },
  );
});

test("the busy window takes no note", async (t) => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      synthetics,
      setMemoryStatus,
      setMcpReachable,
    }) => {
      t.mock.timers.enable({ apis: ["Date"] });
      setMemoryStatus("failed");
      setMcpReachable(false);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(synthetics.length, 1, "s1's own failed cycle noted");
      // s2's first prompt lands inside s1's backoff window: a heal is
      // still trying, so s2's note is not spent on it.
      await fire(sessionHooks, "prompt", prompt("s2"));
      assert.equal(synthetics.length, 1, "the busy window answers no note");
      // Once the window lapses, s2's own cycle fails and s2 gets the
      // note it never burned.
      t.mock.timers.tick(30_000);
      await fire(sessionHooks, "prompt", prompt("s2"));
      assert.equal(synthetics.length, 2, "s2's own failed cycle noted");
      assert.equal(synthetics[1].sessionID, "s2");
    },
  );
});

test("a confirmed recovery resets the note ledger", async (t) => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      synthetics,
      setMemoryStatus,
      setMcpReachable,
    }) => {
      t.mock.timers.enable({ apis: ["Date"] });
      setMemoryStatus("failed");
      setMcpReachable(false);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(synthetics.length, 1, "the outage noted once");
      // The daemon returns, the window lapses: the next prompt's cycle
      // confirms recovery.
      setMcpReachable(true);
      t.mock.timers.tick(30_000);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(synthetics.length, 1, "recovery answers no note");
      // A later genuine outage notes the same session again — the
      // ledger the recovery reset is why this is possible.
      setMemoryStatus("failed");
      setMcpReachable(false);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(synthetics.length, 2, "the next outage notes again");
    },
  );
});

test("a zero backoff is a value, not a missing one", async () => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      mcpRegistrations,
      setMemoryStatus,
      setMcpReachable,
    }) => {
      setMemoryStatus("failed");
      setMcpReachable(false);
      await fire(sessionHooks, "prompt", prompt("s1"));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        3,
        "the numeric zero retried on the next prompt, not the 30s default",
      );
    },
    { mcp_heal_backoff_ms: 0 },
  );
});

test("a throwing dispose still ends with a live handle", async () => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      mcpRegistrations,
      setMemoryStatus,
      setMcpDisposeBehavior,
    }) => {
      // Every dispose does its removal work, then reports failure —
      // the way a dispose whose notify failed does.
      setMcpDisposeBehavior("refuse");
      const errors: string[] = [];
      const originalError = console.error;
      console.error = (line: unknown) => errors.push(String(line));
      try {
        setMemoryStatus("failed");
        await fire(sessionHooks, "prompt", prompt("s1"));
        assert.equal(mcpRegistrations.length, 2);
        setMemoryStatus("failed");
        await fire(sessionHooks, "prompt", prompt("s1"));
        assert.equal(
          mcpRegistrations.length,
          3,
          "a refusing dispose did not strand the cycle",
        );
        setMemoryStatus("failed");
        await fire(sessionHooks, "prompt", prompt("s1"));
        assert.equal(mcpRegistrations.length, 4);
      } finally {
        console.error = originalError;
      }
      assert.match(
        errors.join("\n"),
        /mcp heal dispose failed/,
        "the refusing dispose was said",
      );
      assert.equal(
        mcpRegistrations[2].disposed,
        true,
        "the cycle after the refusal disposed the newest handle",
      );
      assert.equal(
        mcpRegistrations[3].disposed,
        false,
        "the cycle ends holding the newest handle",
      );
    },
  );
});

test("a hung dispose fails named and the next cycle retries", async (t) => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      mcpRegistrations,
      synthetics,
      setMemoryStatus,
      setMcpReachable,
      setMcpDisposeBehavior,
    }) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
      // The wedged-daemon shape: the dispose queues on a hung
      // connection.start and never comes back on its own.
      setMcpDisposeBehavior("hang");
      setMemoryStatus("failed");
      setMcpReachable(false);
      const errors: string[] = [];
      const originalError = console.error;
      console.error = (line: unknown) => errors.push(String(line));
      try {
        const first = fire(sessionHooks, "prompt", prompt("s1"));
        // One macrotask turn lets the hook reach its wait on the hung
        // dispose; the tick then fires the bound.
        await new Promise((resolve) => setImmediate(resolve));
        t.mock.timers.tick(MCP_HEAL_TIMEOUT_MS + 1_000);
        await first;
        assert.equal(
          mcpRegistrations.length,
          2,
          "the cycle went on past the hung dispose: the transform ran",
        );
        assert.equal(synthetics.length, 1, "the unconfirmed note rode");
        assert.match(
          errors.join("\n"),
          /mcp heal dispose timed out/,
          "the hung dispose failed named",
        );
        // The window lapses: the next cycle retries the dispose.
        t.mock.timers.tick(30_000);
        const second = fire(sessionHooks, "prompt", prompt("s1"));
        await new Promise((resolve) => setImmediate(resolve));
        t.mock.timers.tick(MCP_HEAL_TIMEOUT_MS + 1_000);
        await second;
        assert.equal(
          mcpRegistrations.length,
          3,
          "the next cycle retried despite the hang",
        );
      } finally {
        console.error = originalError;
        t.mock.timers.reset();
      }
    },
  );
});

test("a hung transform fails named instead of hanging the prompt", async (t) => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      synthetics,
      setMemoryStatus,
      setMcpTransformHangs,
    }) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
      // The heal's transform never comes back: the wait must.
      setMcpTransformHangs(true);
      setMemoryStatus("failed");
      const errors: string[] = [];
      const originalError = console.error;
      console.error = (line: unknown) => errors.push(String(line));
      try {
        const fired = fire(sessionHooks, "prompt", prompt("s1"));
        // One macrotask turn lets the hook reach its wait on the hung
        // transform; the tick then fires the wrapper's timer.
        await new Promise((resolve) => setImmediate(resolve));
        t.mock.timers.tick(MCP_HEAL_TIMEOUT_MS + 1_000);
        await fired;
      } finally {
        console.error = originalError;
        t.mock.timers.reset();
      }
      assert.equal(synthetics.length, 1, "the timed-out cycle still noted");
      assert.match(
        errors.join("\n"),
        /mcp heal transform timed out/,
        "the failure names the transform, not a bare hang",
      );
    },
  );
});

test("the deep-equal skip mode models the pinned reconcile", async () => {
  await withDaemon(
    () => SILENT,
    async ({ ctx, mcpRegistrations, setMcpDeepEqualSkip }) => {
      setMcpDeepEqualSkip(true);
      await ctx.mcp.transform(
        (editor: { set: (n: string, c: unknown) => void }) => {
          const config = { type: "remote", url: "http://example.com/other" };
          editor.set("other", config);
          editor.set("other", config);
        },
      );
      assert.equal(
        mcpRegistrations[1].sets.length,
        1,
        "the second set of an unchanged config is a no-op",
      );
    },
  );
});

test("a timed-out transform's late registration cannot strand the heal", async (t) => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      mcpRegistrations,
      synthetics,
      setMemoryStatus,
      setMcpReachable,
      setMcpDeepEqualSkip,
      setMcpTransformHeld,
      releaseMcpTransform,
    }) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
      // The set lands at call time but the handle waits for the
      // release — and the entry it creates is exactly the one the
      // deep-equal reconcile would protect forever, had nobody
      // recorded the late handle.
      setMcpDeepEqualSkip(true);
      setMcpTransformHeld(true);
      setMemoryStatus("failed");
      setMcpReachable(false);
      const first = fire(sessionHooks, "prompt", prompt("s1"));
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(MCP_HEAL_TIMEOUT_MS + 1_000);
      await first;
      assert.equal(
        mcpRegistrations.length,
        2,
        "the set landed at call time while the wait timed out",
      );
      assert.equal(synthetics.length, 1, "the timed-out wait noted");
      // The transform resolves after the wait gave up: its handle
      // records anyway.
      releaseMcpTransform();
      await new Promise((resolve) => setImmediate(resolve));
      // The daemon returns, the window lapses: the next cycle finds
      // the eventual handle, disposes it, and its set lands fresh —
      // the deep-equal skip never meets an equal config.
      setMcpTransformHeld(false);
      setMcpReachable(true);
      t.mock.timers.tick(30_000);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations[1].disposed,
        true,
        "the next cycle disposed the eventual handle",
      );
      assert.equal(
        mcpRegistrations[2].sets.length,
        1,
        "the re-register landed instead of deep-equal-skipping",
      );
      assert.equal(synthetics.length, 1, "recovery answered no note");
    },
  );
});

test("a disabled server takes the note and is never cycled", async () => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      synthetics,
      mcpRegistrations,
      setMemoryStatus,
    }) => {
      setMemoryStatus("disabled");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        1,
        "a deliberate disconnect is never cycled",
      );
      assert.match(synthetics[0].text, /disabled/);
      assert.match(synthetics[0].text, /does not re-register/);
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 1, "still never cycled");
      assert.equal(synthetics.length, 1, "the note is once per session");
    },
  );
});

test("a recovered later cycle keeps the newest handle", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations, setMemoryStatus }) => {
      setMemoryStatus("failed");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 2);
      // The server broke again, and this time the daemon is reachable:
      // the cycle disposes the second handle, not setup's again.
      setMemoryStatus("failed");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 3, "the second break cycled again");
      assert.equal(mcpRegistrations[0].disposed, true);
      assert.equal(mcpRegistrations[1].disposed, true);
      assert.equal(mcpRegistrations[2].disposed, false);
    },
    { mcp_heal_backoff_ms: "0" },
  );
});

test("every registration pins codemode false", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations, setMemoryStatus }) => {
      const codemodeOf = (registration: { sets: Array<{ config: unknown }> }) =>
        (registration.sets[0].config as { codemode?: boolean }).codemode;
      assert.equal(
        codemodeOf(mcpRegistrations[0]),
        false,
        "setup's registration carries the pinned codemode",
      );
      setMemoryStatus("failed");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        codemodeOf(mcpRegistrations[1]),
        false,
        "the heal's re-registration carries it too",
      );
    },
  );
});

test("a connected server whose surface lost the memory tools cycles and notes once", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations, synthetics }) => {
      // The status reads connected the whole time; the request's tool
      // map is what lost the memory tools.
      await fire(sessionHooks, "context", contextEvent(false));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        2,
        "the surface loss cycled the registration",
      );
      assert.equal(synthetics.length, 1, "the surface loss noted once");
      assert.match(
        synthetics[0].text,
        /gone missing from this session's tool surface/,
      );
      assert.match(synthetics[0].text, /stayed connected/);
      // The next request carries the tools again (the cycle landed
      // them), so the record turns present and the heal stands down.
      await fire(sessionHooks, "context", contextEvent(true));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 2, "a present record never cycles");
      assert.equal(synthetics.length, 1, "and notes nothing new");
    },
  );
});

test("a connected server with the memory tools present is never cycled", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations, synthetics }) => {
      await fire(sessionHooks, "context", contextEvent(true));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        1,
        "a present record is the healthy case",
      );
      assert.equal(synthetics.length, 0);
    },
  );
});

test("a pending server is never cycled even when the record reads absent", async () => {
  await withDaemon(
    () => SILENT,
    async ({
      fire,
      sessionHooks,
      mcpRegistrations,
      synthetics,
      setMemoryStatus,
    }) => {
      await fire(sessionHooks, "context", contextEvent(false));
      setMemoryStatus("pending");
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        1,
        "an attempt in flight is not the leg's to disturb",
      );
      assert.equal(synthetics.length, 0, "and it notes nothing");
    },
  );
});

test("surface cycles stop at the cap and a present record re-arms them", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, mcpRegistrations, synthetics }) => {
      // Two cycles without a present record in between reach the cap.
      await fire(sessionHooks, "context", contextEvent(false));
      await fire(sessionHooks, "prompt", prompt("s1"));
      await fire(sessionHooks, "context", contextEvent(false));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 3, "two surface cycles ran");
      await fire(sessionHooks, "context", contextEvent(false));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(mcpRegistrations.length, 3, "the cap stops the cycling");
      assert.equal(synthetics.length, 1, "the note stayed once per session");
      // A request carrying the tools resets the count, so a later loss
      // cycles again.
      await fire(sessionHooks, "context", contextEvent(true));
      await fire(sessionHooks, "prompt", prompt("s1"));
      await fire(sessionHooks, "context", contextEvent(false));
      await fire(sessionHooks, "prompt", prompt("s1"));
      assert.equal(
        mcpRegistrations.length,
        4,
        "the re-armed leg cycles the fresh loss",
      );
    },
  );
});
