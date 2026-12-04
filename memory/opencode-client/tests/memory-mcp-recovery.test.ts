import assert from "node:assert/strict";
import test from "node:test";
import { withDaemon, SILENT } from "./harness.ts";

// The MCP live-recovery leg: the prompt hook checks the memory row's
// status, cycles the plugin's registration when it sits absent, failed
// or disabled, and answers the one-time note when a cycle cannot
// confirm the connection. It also reads the tool-surface record the
// context hook keeps (what the session's last model request actually
// carried) and cycles a connected server whose surface lost the memory
// tools — the loss a status check cannot see. The mechanism the cycle
// leans on is pinned to opencode v2.4.4; the fake host stands in for
// the ctx.mcp surface.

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

test("unconfirmable recovery notes once per session, and a fresh session gets its own", async () => {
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
      // A different session has its own note to receive.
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

test("the backoff window's expiry retries the cycle", async () => {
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
        "the zero backoff lets the next prompt retry",
      );
    },
    { mcp_heal_backoff_ms: "0" },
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
