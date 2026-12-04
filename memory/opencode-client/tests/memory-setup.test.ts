import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { join } from "node:path";
import { withDaemon, queued, SILENT, HOME } from "./harness.ts";

// The plugin as OpenCode 2 loads it: setup() registers hooks against the
// domain objects, and each hook receives one mutable event.

test("the memory server is registered as the plugin loads", async () => {
  await withDaemon(
    () => SILENT,
    async ({ mcp }) => {
      // The daemon stamps writes with the client named in the query string
      // and gates them on the lineage initiator the URL declares, so both
      // are part of the registration rather than decoration.
      assert.equal(mcp.memory.type, "remote");
      assert.match(mcp.memory.url, /\/mcp\?app=opencode&initiator=human$/);
    },
  );
});

test("a deployment declares its client identity", async () => {
  // The registry keys sessions on the pair the daemon sees, so the
  // declared app rides the MCP URL and every capture row together.
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, sessions, mcp }) => {
      assert.match(mcp.memory.url, /app=zenigata&/);
      sessions.set("s-app", { metadata: {} });
      await fire(sessionHooks, "prompt", {
        sessionID: "s-app",
        messageID: "um-1",
        prompt: { text: "this is a long enough test prompt message" },
      });
      const user = queued().find(
        (line) => line.role === "user" && line.conversation_id === "s-app",
      );
      assert.equal(user?.app, "zenigata");
    },
    { app: "zenigata" },
  );
});

test("MEMORY_APP overrides the client.json declaration", async () => {
  // The env-over-config precedence is product behavior; the env rides
  // the boot's explicit `env` argument, kept apart from whatever the
  // host's shell exports (the boot scrubs the ambient MEMORY_* set).
  await withDaemon(
    () => SILENT,
    async ({ mcp }) => {
      assert.match(mcp.memory.url, /app=zenigata&/);
    },
    { app: "other-app" },
    { MEMORY_APP: "zenigata" },
  );
});

test("the harness boot ignores ambient MEMORY_* values", async () => {
  // The config read prefers the process env over client.json, so a
  // suite run on a deployed host once aimed the plugin at the live
  // daemon: its shell exports MEMORY_DAEMON_URL and kin. The boot
  // scrubs them. A fake daemon on another port stands in for the live
  // one and must record nothing, whatever the environment carries.
  const ambientBodies: unknown[] = [];
  const ambient = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      ambientBodies.push({ path: req.url, body: JSON.parse(raw || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(SILENT.json));
    });
  });
  await new Promise((resolve) => ambient.listen(0, "127.0.0.1", resolve));
  process.env.MEMORY_DAEMON_URL = `http://127.0.0.1:${ambient.address().port}`;
  process.env.MEMORY_QUEUE_DIR = join(HOME, "ambient-queue");
  process.env.MEMORY_APP = "ambient-app";
  process.env.MEMORY_INITIATOR = "agent";
  try {
    await withDaemon(
      () => SILENT,
      async ({ fire, sessionHooks, sessions, bodies, mcp }) => {
        // The registration declares the sandbox client, not the ambient
        // env: app and initiator come from client.json's defaults.
        assert.match(mcp.memory.url, /\/mcp\?app=opencode&initiator=human$/);
        sessions.set("s-isolated", { metadata: {} });
        await fire(sessionHooks, "prompt", {
          sessionID: "s-isolated",
          messageID: "um-1",
          prompt: { text: "this is a long enough test prompt message" },
        });
        // The prompt's daemon fetches landed on the harness's daemon and
        // the ambient one saw nothing; the capture row went to the
        // sandbox queue under the sandbox declaration.
        assert.deepEqual(
          bodies.map((b) => b.path),
          ["/session-open", "/compliance"],
        );
        assert.deepEqual(ambientBodies, []);
        const user = queued().find(
          (line) =>
            line.role === "user" && line.conversation_id === "s-isolated",
        );
        assert.equal(user?.app, "opencode");
      },
    );
  } finally {
    for (const name of [
      "MEMORY_DAEMON_URL",
      "MEMORY_QUEUE_DIR",
      "MEMORY_APP",
      "MEMORY_INITIATOR",
    ])
      delete process.env[name];
    await new Promise((resolve) => ambient.close(resolve));
  }
});

test("a seat-denied session's memory writes refuse at the client layer", async () => {
  // DV-626 review 22016: the creation seat's decision rides the session
  // metadata, and a denied session's write calls die at the before-hook —
  // a gate the model's own words cannot bypass — while its reads run on.
  await withDaemon(
    () => SILENT,
    async ({ fire, toolHooks, sessions }) => {
      sessions.set("s-denied", {
        metadata: { chancery_memory_writes: "denied" },
      });
      sessions.set("s-allowed", {
        metadata: { chancery_memory_writes: "allowed" },
      });
      sessions.set("s-unmarked", { metadata: {} });

      await assert.rejects(
        fire(toolHooks, "execute.before", {
          sessionID: "s-denied",
          id: "c1",
          tool: "memory_memory_remember",
          input: { content: "x", source: "fact" },
        }),
        /memory writes are denied/,
        "the denied session's store refused at the hook",
      );
      await assert.rejects(
        fire(toolHooks, "execute.before", {
          sessionID: "s-denied",
          id: "c2",
          tool: "memory_memory_update",
          input: { id: "x", content: "y" },
        }),
        /memory writes are denied/,
        "the denied session's update refused at the hook",
      );
      // The entity directory's writes teach the same store, so the
      // seat's denial covers every MEMORY_WRITE_TOOLS member: the four
      // entity tools refuse here too, not only at the daemon's gate.
      for (const tool of [
        "memory_entity_save",
        "memory_entity_merge",
        "memory_entity_observe",
        "memory_entity_forget",
      ]) {
        await assert.rejects(
          fire(toolHooks, "execute.before", {
            sessionID: "s-denied",
            id: `c-entity-${tool}`,
            tool,
            input: { kind: "human", display_name: "X" },
          }),
          /memory writes are denied/,
          `${tool} refused at the hook for the denied seat`,
        );
      }
      await fire(toolHooks, "execute.before", {
        sessionID: "s-denied",
        id: "c3",
        tool: "memory_memory_recall",
        input: { query: "q" },
      });
      // An allowed or unmarked session's writes pass untouched.
      await fire(toolHooks, "execute.before", {
        sessionID: "s-allowed",
        id: "c4",
        tool: "memory_memory_remember",
        input: { content: "x", source: "fact" },
      });
      await fire(toolHooks, "execute.before", {
        sessionID: "s-unmarked",
        id: "c5",
        tool: "memory_memory_remember",
        input: { content: "x", source: "fact" },
      });
    },
  );
});

test("a prompt is captured and persists no synthetic", async () => {
  // Nothing rides message arrival: capture is the only prompt-time work,
  // and the retired channels (/nudge, /tool-recall) never fire.
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, synthetics, bodies, sessions }) => {
      const typed = "this is a long enough test prompt message";
      // The host row a live session has: the stamp lookup reads it once
      // and settles on no dispatch link.
      sessions.set("s-capture", { metadata: {} });
      const admitted = await fire(sessionHooks, "prompt", {
        sessionID: "s-capture",
        messageID: "um-7",
        prompt: { text: typed },
      });

      const user = queued().find((line) => line.role === "user");
      assert.ok(user, "user turn captured");
      assert.equal(user.conversation_id, "s-capture");
      assert.equal(user.text, typed);
      assert.equal(admitted.prompt.text, typed, "the prompt stays untouched");

      assert.equal(synthetics.length, 0);
      // The two fetches a real prompt makes now: session-open, and the
      // compliance turn report (capture rides the queue, not the daemon).
      // The per-message channels are gone from this client entirely.
      assert.deepEqual(
        bodies.map((b) => b.path),
        ["/session-open", "/compliance"],
      );
    },
  );
});

test("a short acknowledgement is captured by nothing", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, synthetics, bodies, sessions }) => {
      sessions.set("s-ack", { metadata: {} });
      const event = await fire(sessionHooks, "prompt", {
        sessionID: "s-ack",
        messageID: "msg-1",
        prompt: { text: "ok" },
      });
      assert.equal(event.prompt.text, "ok");
      // Session-open still fetches (it makes no LLM call, so a short
      // opening stays cheap); the compliance turn skips the keystroke,
      // and what a keystroke turn never gets is a capture row or a
      // delivered block.
      assert.deepEqual(
        bodies.map((b) => b.path),
        ["/session-open"],
      );
      assert.equal(synthetics.length, 0);
      assert.equal(
        queued().filter((line) => line.conversation_id === "s-ack").length,
        0,
      );
      assert.equal(synthetics.length, 0);
    },
  );
});

test("the compaction boundary is announced to the summarizing request", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks }) => {
      const event = await fire(sessionHooks, "compaction", {
        sessionID: "s-compact",
        system: [],
      });
      assert.ok(
        event.system.some((part) => part.text?.includes("compaction boundary")),
        "the summarizing request is told to recall",
      );
    },
  );
});

test("an assistant turn is captured when its execution ends", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, emit, sessions }) => {
      sessions.set("s-reply", { metadata: {} });
      await fire(sessionHooks, "prompt", {
        sessionID: "s-reply",
        messageID: "msg-1",
        prompt: { text: "this is a long enough test prompt message" },
      });

      // session.text.ended is the replayable boundary for one text block;
      // the turn ends with its execution.
      await emit("session.text.ended", {
        sessionID: "s-reply",
        text: "x".repeat(150),
      });
      await emit("session.execution.succeeded", { sessionID: "s-reply" });

      const reply = queued().find(
        (line) =>
          line.role === "assistant" && line.conversation_id === "s-reply",
      );
      assert.ok(reply, "assistant turn captured");
      assert.equal(reply.text.length, 150);
    },
  );
});

test("a subagent's turns are left to its parent", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, emit, bodies }) => {
      await emit("session.created", {
        sessionID: "s-child",
        parentID: "s-parent",
      });

      const typed = "this is a long enough test prompt message";
      const event = await fire(sessionHooks, "prompt", {
        sessionID: "s-child",
        messageID: "msg-1",
        prompt: { text: typed },
      });
      assert.equal(event.prompt.text, typed);
      // A child captures no turns; the kind:"session" registration line it
      // enqueues is provenance, not turn content (the lifecycle suite
      // asserts its exact shape). The compliance turn leg is the one
      // exception and it is deliberate: a subagent is a session whose
      // pulls are counted, so its active turns are reported too — the
      // ladder observes the session, not the org chart.
      assert.deepEqual(
        bodies.map((b) => ({ path: b.path, body: { ...b.body } })),
        [
          {
            path: "/compliance",
            body: {
              type: "turn",
              app: "opencode",
              conversation_id: "s-child",
            },
          },
        ],
      );
      assert.equal(
        queued().filter(
          (line) =>
            line.conversation_id === "s-child" && line.kind !== "session",
        ).length,
        0,
      );

      const context = await fire(sessionHooks, "context", {
        sessionID: "s-child",
        system: [],
        messages: [
          {
            id: "msg-1",
            role: "user",
            content: [{ type: "text", text: typed }],
          },
        ],
      });
      assert.equal(
        context.messages[0].content.length,
        1,
        "no recalled block for a subagent",
      );
    },
  );
});
