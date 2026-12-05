import assert from "node:assert/strict";
import test from "node:test";
import { queued, withDaemon, SILENT } from "./harness.ts";

// Write auth (DV-268), client side: the deployment's credential rides
// everything the client sends the daemon — the POST routes' Authorization
// header, the MCP connection's URL, and every capture line — read at each
// point of use from MEMORY_DAEMON_TOKEN in the environment, never carried
// through the plugin's state. A client with no token sends
// none and stamps none; enforcement lives on the daemon, so these tests
// pin what the client carries, never what is refused.
const TOKEN = "test-write-token";
const PROMPT = { text: "this is a long enough test prompt message" };
// The credential's source is the environment, so the tests set it the
// harness's sanctioned way: the env param rides the whole withDaemon body.
const ENV = { MEMORY_DAEMON_TOKEN: TOKEN };

test("the POST routes carry the write credential in the Authorization header", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, headers }) => {
      await fire(sessionHooks, "prompt", {
        sessionID: "s-auth-1",
        prompt: PROMPT,
      });
      assert.ok(headers.length > 0, "the prompt fired at least one route");
      for (const h of headers) {
        assert.equal(h.authorization, `Bearer ${TOKEN}`, h.path);
      }
    },
    {},
    ENV,
  );
});

test("every capture line carries the token", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, sessions }) => {
      sessions.set("s-auth-2", { metadata: {} });
      await fire(sessionHooks, "prompt", {
        sessionID: "s-auth-2",
        prompt: PROMPT,
      });
      const rows = queued();
      assert.ok(rows.length > 0, "the prompt queued at least one line");
      for (const row of rows) assert.equal(row.token, TOKEN);
    },
    {},
    ENV,
  );
});

test("the MCP registration's URL carries the token, percent-encoded", async () => {
  // A deployment secret may hold & = % # and kin: the URL composer
  // encodes it, and the daemon reads the decoded value back off the query
  // string, so the check compares the credential, not its encoding.
  const reserved = "d&=x%#z";
  await withDaemon(
    () => SILENT,
    async ({ mcpRegistrations }) => {
      const sets = mcpRegistrations
        .flatMap((r) => r.sets)
        .filter((s) => s.name === "memory");
      assert.ok(sets.length > 0, "the memory server was registered");
      for (const set of sets) {
        assert.match(set.config.url, /[?&]token=d%26%3Dx%25%23z$/);
      }
    },
    {},
    { MEMORY_DAEMON_TOKEN: reserved },
  );
});

test("a client with no token sends no header and stamps no line", async () => {
  await withDaemon(
    () => SILENT,
    async ({ fire, sessionHooks, headers, sessions }) => {
      sessions.set("s-auth-3", { metadata: {} });
      await fire(sessionHooks, "prompt", {
        sessionID: "s-auth-3",
        prompt: PROMPT,
      });
      assert.ok(headers.length > 0, "the prompt fired at least one route");
      for (const h of headers) assert.equal(h.authorization, "", h.path);
      const rows = queued().filter(
        (line) => line.conversation_id === "s-auth-3",
      );
      assert.ok(rows.length > 0, "the turn was captured");
      for (const row of rows) assert.equal("token" in row, false);
    },
  );
});
