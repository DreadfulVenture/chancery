import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../linear-adapter.ts";

// The adapter through its host surface: setup registers one tool through a
// ToolEditor, and the tool's execute looks the host's Linear issue lookup up
// in the tool registry and calls it there. The tests fake that registry the
// way the director's tests fake the tool domain — the fake answers the
// shapes the deployment's Linear surface is observed to carry, replayed as
// fixtures, never the live service.
//
// Captured from the deployment's Linear MCP surface (the llm-proxy gateway),
// read-only, 2026-11-28: a found issue answers {id, title} (the test asks
// the title field only), and a missing id answers
// {error: "invalid_request", message: "Could not find referenced Issue.",
// status: 400, requestId}. The data shapes are the fixture; the resolver
// under test is the adapter.

type ToolDef = {
  name: string;
  description: string;
  input: unknown;
  output?: unknown;
  execute: (
    input: unknown,
    context?: unknown,
    // The registry hands the content parts array through, so the return's
    // content is not typed to the schema's string here.
  ) => Promise<{ content: unknown; output?: unknown }>;
};

type InnerCall = { input: unknown; context: unknown };

function fakeLinearTool(
  reply: { output?: unknown; content?: unknown } | undefined,
  options: { name?: string; throw?: unknown } = {},
  calls: InnerCall[] = [],
): ToolDef {
  return {
    name: options.name ?? "llmProxy_Linear-get_issue",
    description: "the host's Linear issue lookup",
    input: {},
    execute: async (input: unknown, context: unknown) => {
      calls.push({ input, context });
      if (options.throw !== undefined) throw options.throw;
      if (reply === undefined) return { content: "", output: undefined };
      return {
        content: reply.content ?? [],
        output: reply.output,
      };
    },
  };
}

function fakeHost(linearTool?: ToolDef) {
  const registered: ToolDef[] = [];
  const ctx = {
    tool: {
      transform: async (
        callback: (editor: { add: (tool: ToolDef) => void }) => void,
      ) => {
        callback({ add: (tool) => registered.push(tool) });
        return { dispose: async () => {} };
      },
      list: async () => (linearTool ? [linearTool] : []),
    },
  };
  return { ctx, registered };
}

// The contract the reply must satisfy, as the gate validates it: a strict
// { id } input and a reply of { status: "found", title? } | { status:
// "not-found" }, with an object reply's extra fields riding through. This
// mirrors the zod-typed contract the director module declares and its gate
// parses; it is local so the suites stay order-independent.
function assertReplyShape(reply: unknown): void {
  if (typeof reply !== "object" || reply === null || Array.isArray(reply))
    throw new Error(`not a reply object: ${JSON.stringify(reply)}`);
  const record = reply as Record<string, unknown>;
  if (record.status === "found") {
    if (
      record.title !== undefined &&
      record.title !== null &&
      typeof record.title !== "string"
    )
      throw new Error(`off-contract title: ${JSON.stringify(reply)}`);
    return;
  }
  if (record.status === "not-found") {
    assert.deepEqual(Object.keys(record).sort(), ["status"]);
    return;
  }
  throw new Error(`off-contract status: ${JSON.stringify(reply)}`);
}

async function adapterTool(linearTool?: ToolDef) {
  const { ctx, registered } = fakeHost(linearTool);
  await plugin.setup(ctx as never);
  assert.equal(registered.length, 1);
  return registered[0];
}

test("the plugin registers one tool named ticket_resolve with the contract's shapes", async () => {
  const tool = await adapterTool();
  assert.equal(tool.name, "ticket_resolve");
  // The director's gate finds the resolver by this spelling: bare on a
  // direct registration, server-namespaced otherwise.
  assert.match(tool.name, /(^|_)ticket_resolve$/);
  assert.deepEqual(tool.input, {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "The ticket id or identifier to resolve, e.g. PRJ-577.",
      },
    },
    required: ["id"],
    additionalProperties: false,
  });
  const output = tool.output as Record<string, unknown>;
  assert.equal(output.type, "object");
  assert.deepEqual(output.required, ["status"]);
  assert.deepEqual((output.properties as Record<string, unknown>).status, {
    type: "string",
    enum: ["found", "not-found"],
  });
});

test("a real id resolves to { status: found, title } through the registry's Linear lookup", async () => {
  const calls: InnerCall[] = [];
  const linear = fakeLinearTool(
    {
      output: {
        id: "PRJ-577",
        title:
          "deployment: inject a ticket resolver implementing the director's ticket_resolve contract (Linear adapter)",
      },
      content: [{ type: "text", text: '{"id":"PRJ-577","title":"..."}' }],
    },
    {},
    calls,
  );
  const tool = await adapterTool(linear);
  const result = await tool.execute(
    { id: "PRJ-577" },
    { sessionID: "ses-director" },
  );
  assert.deepEqual(result.output, {
    status: "found",
    title:
      "deployment: inject a ticket resolver implementing the director's ticket_resolve contract (Linear adapter)",
  });
  assertReplyShape(result.output);
  assert.deepEqual(JSON.parse(result.content as string), result.output);
  // The lookup rides the host's Linear surface: one call, the id passed
  // through, the title-only selection, and the gate's own session context
  // handed on so the lookup's permission check runs as that session.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input, { id: "PRJ-577", fields: ["title"] });
  assert.deepEqual(calls[0].context, { sessionID: "ses-director" });
});

test("an invented id resolves to { status: not-found } from Linear's missing-issue shape", async () => {
  const calls: InnerCall[] = [];
  const linear = fakeLinearTool(
    {
      output: {
        error: "invalid_request",
        message: "Could not find referenced Issue.",
        status: 400,
        requestId: "fixture",
      },
      content: [
        {
          type: "text",
          text: '{"error":"invalid_request","message":"Could not find referenced Issue.","status":400,"requestId":"fixture"}',
        },
      ],
    },
    {},
    calls,
  );
  const tool = await adapterTool(linear);
  const result = await tool.execute(
    { id: "PRJ-999999" },
    { sessionID: "ses-director" },
  );
  assert.deepEqual(result.output, { status: "not-found" });
  assertReplyShape(result.output);
  assert.deepEqual(calls[0].input, { id: "PRJ-999999", fields: ["title"] });
});

test("an error the host surfaces as a rejection is not-found when it rules the id out", async () => {
  const linear = fakeLinearTool(undefined, {
    throw: new Error(
      'Could not find referenced Issue. ({"error":"invalid_request","message":"Could not find referenced Issue.","status":400})',
    ),
  });
  const tool = await adapterTool(linear);
  const result = await tool.execute({ id: "PRJ-999999" }, {});
  assert.deepEqual(result.output, { status: "not-found" });
  assertReplyShape(result.output);
});

test("the reply rides the registry's text-only shape too", async () => {
  const linear = fakeLinearTool({
    content: [{ type: "text", text: '{"id":"PRJ-577","title":"the slice"}' }],
  });
  const tool = await adapterTool(linear);
  const result = await tool.execute({ id: "PRJ-577" }, {});
  assert.deepEqual(result.output, { status: "found", title: "the slice" });
});

test("a found issue without a title replies a bare found", async () => {
  const linear = fakeLinearTool({ output: { id: "PRJ-577" } });
  const tool = await adapterTool(linear);
  const result = await tool.execute({ id: "PRJ-577" }, {});
  assert.deepEqual(result.output, { status: "found" });
  assertReplyShape(result.output);
});

test("a found issue with a null title replies a bare found", async () => {
  const linear = fakeLinearTool({ output: { id: "PRJ-577", title: null } });
  const tool = await adapterTool(linear);
  const result = await tool.execute({ id: "PRJ-577" }, {});
  assert.deepEqual(result.output, { status: "found" });
  assertReplyShape(result.output);
});

test("no Linear surface on the host throws — never a not-found", async () => {
  const tool = await adapterTool(undefined);
  await assert.rejects(
    tool.execute({ id: "PRJ-577" }, {}),
    /no Linear issue-lookup tool is registered/,
  );
});

test("auth, rate-limit and server errors throw — never a not-found", async () => {
  for (const reply of [
    { error: "unauthorized", message: "Unauthorized", status: 401 },
    { error: "rate_limit", message: "Too Many Requests", status: 429 },
    { error: "server_error", message: "Internal Server Error", status: 500 },
    { error: "invalid_request", message: "Validation failed", status: 400 },
  ]) {
    const linear = fakeLinearTool({ output: reply });
    const tool = await adapterTool(linear);
    await assert.rejects(
      tool.execute({ id: "PRJ-577" }, {}),
      /the Linear lookup failed/,
      JSON.stringify(reply),
    );
  }
});

test("a transport failure throws — never a not-found", async () => {
  const linear = fakeLinearTool(undefined, {
    throw: new Error('MCP server "llmProxy" is not available'),
  });
  const tool = await adapterTool(linear);
  await assert.rejects(tool.execute({ id: "PRJ-577" }, {}), /is not available/);
});

test("a reply the resolver cannot read throws — never a not-found", async () => {
  for (const reply of [
    undefined,
    { output: null },
    { output: "gateway maintenance" },
  ]) {
    const linear = fakeLinearTool(reply as never);
    const tool = await adapterTool(linear);
    await assert.rejects(
      tool.execute({ id: "PRJ-577" }, {}),
      /cannot read|cannot be ruled on/,
      JSON.stringify(reply),
    );
  }
});

test("off-contract input is refused named, and reaches no lookup", async () => {
  const calls: InnerCall[] = [];
  const linear = fakeLinearTool(
    { output: { id: "PRJ-577", title: "x" } },
    {},
    calls,
  );
  const tool = await adapterTool(linear);
  for (const input of [undefined, {}, { id: "" }, { id: 42 }]) {
    await assert.rejects(
      tool.execute(input as never, {}),
      /input must be \{ id/,
      JSON.stringify(input),
    );
  }
  assert.deepEqual(calls, []);
});

test("the registry read failing throws — never a not-found", async () => {
  const ctx = {
    tool: {
      transform: async () => ({}),
      list: async () => {
        throw new Error("the registry is wedged");
      },
    },
  };
  const registered: ToolDef[] = [];
  await plugin.setup({
    tool: {
      ...ctx.tool,
      transform: async (
        callback: (editor: { add: (tool: ToolDef) => void }) => void,
      ) => {
        callback({ add: (tool) => registered.push(tool) });
        return {};
      },
    },
  } as never);
  const tool = registered[0];
  await assert.rejects(
    tool.execute({ id: "PRJ-577" }, {}),
    /registry read failed/,
  );
});
