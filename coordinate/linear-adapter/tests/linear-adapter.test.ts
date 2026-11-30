import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../linear-adapter.ts";

// The adapter through its host surface: setup registers one tool through a
// ToolEditor, and the tool's execute applies the deployment's branch
// convention (the entry's teamKeys options) and looks the host's Linear
// issue lookup up in the tool registry, calling it there. The tests fake
// that registry the way the director's tests fake the tool domain — the
// fake answers the shapes the deployment's Linear surface is observed to
// carry, replayed as fixtures, never the live service. The convention's
// configured keys here are ENG, a stand-in team key: the deployment's own
// key is its config story, not the tests'.
//
// Captured from the deployment's Linear MCP surface (the llm-proxy gateway),
// read-only, 2026-11-28: a found issue answers {id, title} (the test asks
// the title field only), and a missing id answers
// {error: "invalid_request", message: "Could not find referenced Issue.",
// status: 400, requestId}. The data shapes are the fixture; the resolver
// under test is the adapter.

const ENG = { teamKeys: ["ENG"] };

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

function fakeHost(linearTool?: ToolDef, options?: unknown) {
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
    options,
  };
  return { ctx, registered };
}

// The contract the reply must satisfy, as the gate validates it: a strict
// { branch } input and a reply of { status: "no-ticket" } | { status:
// "not-found", id } | { status: "found", id, title? }, with an object
// reply's extra fields riding through. This mirrors the zod-typed contract
// the director module declares and its gate parses; it is local so the
// suites stay order-independent.
function assertReplyShape(reply: unknown): void {
  if (typeof reply !== "object" || reply === null || Array.isArray(reply))
    throw new Error(`not a reply object: ${JSON.stringify(reply)}`);
  const record = reply as Record<string, unknown>;
  if (record.status === "found") {
    if (typeof record.id !== "string" || record.id.length < 1)
      throw new Error(`found reply without an id: ${JSON.stringify(reply)}`);
    if (
      record.title !== undefined &&
      record.title !== null &&
      typeof record.title !== "string"
    )
      throw new Error(`off-contract title: ${JSON.stringify(reply)}`);
    return;
  }
  if (record.status === "not-found") {
    if (typeof record.id !== "string" || record.id.length < 1)
      throw new Error(
        `not-found reply without an id: ${JSON.stringify(reply)}`,
      );
    return;
  }
  if (record.status === "no-ticket") {
    assert.deepEqual(Object.keys(record).sort(), ["status"]);
    return;
  }
  throw new Error(`off-contract status: ${JSON.stringify(reply)}`);
}

async function adapterTool(linearTool?: ToolDef, options?: unknown) {
  const { ctx, registered } = fakeHost(linearTool, options);
  await plugin.setup(ctx as never);
  assert.equal(registered.length, 1);
  return registered[0];
}

test("the plugin registers one tool named ticket_resolve with the contract's shapes", async () => {
  const tool = await adapterTool(undefined, ENG);
  assert.equal(tool.name, "ticket_resolve");
  // The director's gate finds the resolver by this spelling: bare on a
  // direct registration, server-namespaced otherwise.
  assert.match(tool.name, /(^|_)ticket_resolve$/);
  assert.deepEqual(tool.input, {
    type: "object",
    properties: {
      branch: {
        type: "string",
        description: "The branch name to interpret, e.g. jody/eng-123-slug.",
      },
    },
    required: ["branch"],
    additionalProperties: false,
  });
  const output = tool.output as Record<string, unknown>;
  assert.equal(output.type, "object");
  assert.deepEqual(output.required, ["status"]);
  assert.deepEqual((output.properties as Record<string, unknown>).status, {
    type: "string",
    enum: ["found", "not-found", "no-ticket"],
  });
});

test("a bound name resolves to { status: found, id, title } through the registry's Linear lookup", async () => {
  const calls: InnerCall[] = [];
  const linear = fakeLinearTool(
    {
      output: { id: "ENG-123", title: "the other team's live slice" },
      content: [{ type: "text", text: '{"id":"ENG-123","title":"..."}' }],
    },
    {},
    calls,
  );
  const tool = await adapterTool(linear, ENG);
  const result = await tool.execute(
    { branch: "jody/eng-123-slug" },
    { sessionID: "ses-director" },
  );
  assert.deepEqual(result.output, {
    status: "found",
    id: "ENG-123",
    title: "the other team's live slice",
  });
  assertReplyShape(result.output);
  assert.deepEqual(JSON.parse(result.content as string), result.output);
  // The lookup rides the host's Linear surface: one call, the convention's
  // extracted id in Linear's uppercase identifier form, the title-only
  // selection, and the gate's own session context handed on so the
  // lookup's permission check runs as that session.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input, { id: "ENG-123", fields: ["title"] });
  assert.deepEqual(calls[0].context, { sessionID: "ses-director" });
});

test("the convention reads the boundaries the way the director's gate did", async () => {
  for (const [branch, expected] of [
    ["eng-123", "ENG-123"],
    ["ENG-123", "ENG-123"],
    ["Eng-123-Fix", "ENG-123"],
    ["jody/eng-123-slug", "ENG-123"],
    ["feat_eng-123_a", "ENG-123"],
    ["eng-123_lint", "ENG-123"],
    ["fix/eng-999-typo", "ENG-999"],
  ] as const) {
    const calls: InnerCall[] = [];
    const linear = fakeLinearTool(
      { output: { id: expected, title: "t" } },
      {},
      calls,
    );
    const tool = await adapterTool(linear, ENG);
    const result = await tool.execute({ branch }, {});
    assert.deepEqual(
      result.output,
      { status: "found", id: expected, title: "t" },
      branch,
    );
    assert.deepEqual(
      calls[0]?.input,
      { id: expected, fields: ["title"] },
      branch,
    );
  }
});

test("a name binding no configured key answers no-ticket, and asks Linear nothing", async () => {
  for (const branch of [
    "web-456-fix",
    // The candidate key here is "fix", not a configured team key.
    "fix-2-things",
    // No boundary tail: the digits run into the slug.
    "eng-123x-slug",
    // Its own candidate key is XENG, not the configured ENG.
    "xeng-123",
    "feature/u",
  ]) {
    const calls: InnerCall[] = [];
    const linear = fakeLinearTool(
      { output: { id: "ENG-123", title: "t" } },
      {},
      calls,
    );
    const tool = await adapterTool(linear, ENG);
    const result = await tool.execute({ branch }, {});
    assert.deepEqual(result.output, { status: "no-ticket" }, branch);
    assertReplyShape(result.output);
    assert.deepEqual(calls, [], branch);
  }
});

test("back-to-back candidates each read as their own, and the leftmost configured key wins", async () => {
  // dv-607 sits ahead of eng-123: with DV unconfigured the scan reaches
  // the ENG candidate; with both configured the leftmost wins.
  const eng = fakeLinearTool({ output: { id: "ENG-123", title: "t" } });
  const engTool = await adapterTool(eng, ENG);
  const engResult = await engTool.execute({ branch: "dv-607-eng-123" }, {});
  assert.deepEqual(engResult.output, {
    status: "found",
    id: "ENG-123",
    title: "t",
  });
  const both = fakeLinearTool({ output: { id: "DV-607", title: "t" } });
  const bothTool = await adapterTool(both, { teamKeys: ["ENG", "DV"] });
  const bothResult = await bothTool.execute({ branch: "dv-607-eng-123" }, {});
  assert.deepEqual(bothResult.output, {
    status: "found",
    id: "DV-607",
    title: "t",
  });
});

test("an invented id resolves to { status: not-found, id } from Linear's missing-issue shape", async () => {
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
  const tool = await adapterTool(linear, ENG);
  const result = await tool.execute(
    { branch: "eng-999999-invented" },
    { sessionID: "ses-director" },
  );
  assert.deepEqual(result.output, { status: "not-found", id: "ENG-999999" });
  assertReplyShape(result.output);
  assert.deepEqual(calls[0].input, { id: "ENG-999999", fields: ["title"] });
});

test("an error the host surfaces as a rejection is not-found when it rules the id out", async () => {
  const linear = fakeLinearTool(undefined, {
    throw: new Error(
      'Could not find referenced Issue. ({"error":"invalid_request","message":"Could not find referenced Issue.","status":400})',
    ),
  });
  const tool = await adapterTool(linear, ENG);
  const result = await tool.execute({ branch: "eng-999999-invented" }, {});
  assert.deepEqual(result.output, { status: "not-found", id: "ENG-999999" });
  assertReplyShape(result.output);
});

test("the reply rides the registry's text-only shape too", async () => {
  const linear = fakeLinearTool({
    content: [{ type: "text", text: '{"id":"ENG-123","title":"the slice"}' }],
  });
  const tool = await adapterTool(linear, ENG);
  const result = await tool.execute({ branch: "eng-123" }, {});
  assert.deepEqual(result.output, {
    status: "found",
    id: "ENG-123",
    title: "the slice",
  });
});

test("a found issue without a title replies the id alone", async () => {
  const linear = fakeLinearTool({ output: { id: "ENG-123" } });
  const tool = await adapterTool(linear, ENG);
  const result = await tool.execute({ branch: "eng-123" }, {});
  assert.deepEqual(result.output, { status: "found", id: "ENG-123" });
  assertReplyShape(result.output);
});

test("a found issue with a null title replies the id alone", async () => {
  const linear = fakeLinearTool({ output: { id: "ENG-123", title: null } });
  const tool = await adapterTool(linear, ENG);
  const result = await tool.execute({ branch: "eng-123" }, {});
  assert.deepEqual(result.output, { status: "found", id: "ENG-123" });
  assertReplyShape(result.output);
});

test("no Linear surface on the host throws — never a not-found", async () => {
  const tool = await adapterTool(undefined, ENG);
  await assert.rejects(
    tool.execute({ branch: "eng-123" }, {}),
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
    const tool = await adapterTool(linear, ENG);
    await assert.rejects(
      tool.execute({ branch: "eng-123" }, {}),
      /the Linear lookup failed/,
      JSON.stringify(reply),
    );
  }
});

test("a transport failure throws — never a not-found", async () => {
  const linear = fakeLinearTool(undefined, {
    throw: new Error('MCP server "llmProxy" is not available'),
  });
  const tool = await adapterTool(linear, ENG);
  await assert.rejects(
    tool.execute({ branch: "eng-123" }, {}),
    /is not available/,
  );
});

test("a reply the resolver cannot read throws — never a not-found", async () => {
  for (const reply of [
    undefined,
    { output: null },
    { output: "gateway maintenance" },
  ]) {
    const linear = fakeLinearTool(reply as never);
    const tool = await adapterTool(linear, ENG);
    await assert.rejects(
      tool.execute({ branch: "eng-123" }, {}),
      /cannot read|cannot be ruled on/,
      JSON.stringify(reply),
    );
  }
});

test("off-contract input is refused named, and reaches no lookup", async () => {
  const calls: InnerCall[] = [];
  const linear = fakeLinearTool(
    { output: { id: "ENG-123", title: "x" } },
    {},
    calls,
  );
  const tool = await adapterTool(linear, ENG);
  for (const input of [
    undefined,
    {},
    { branch: "" },
    { branch: 42 },
    // The contract's earlier id-shaped input is not this contract.
    { id: "ENG-123" },
  ]) {
    await assert.rejects(
      tool.execute(input as never, {}),
      /input must be \{ branch/,
      JSON.stringify(input),
    );
  }
  assert.deepEqual(calls, []);
});

test("an entry without configured team keys throws named — it rules nothing, and asks nothing", async () => {
  for (const options of [
    undefined,
    {},
    { teamKeys: [] },
    { teamKeys: ["", "  "] },
  ]) {
    const calls: InnerCall[] = [];
    const linear = fakeLinearTool(
      { output: { id: "ENG-123", title: "x" } },
      {},
      calls,
    );
    const tool = await adapterTool(linear, options);
    await assert.rejects(
      tool.execute({ branch: "eng-123" }, {}),
      /not configured/,
      JSON.stringify(options),
    );
    assert.deepEqual(calls, [], JSON.stringify(options));
  }
});

test("the registry read failing throws — never a not-found", async () => {
  const registered: ToolDef[] = [];
  await plugin.setup({
    options: ENG,
    tool: {
      list: async () => {
        throw new Error("the registry is wedged");
      },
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
    tool.execute({ branch: "eng-123" }, {}),
    /registry read failed/,
  );
});
