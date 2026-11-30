import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../linear-adapter.ts";

// The adapter through its host surface: setup registers one tool through a
// ToolEditor, and the tool's execute applies the deployment's branch
// convention (team keys read from Linear's team list, optionally narrowed
// by the entry's teamKeys option) and looks the host's Linear tools up in
// the tool registry by registry id, calling them there. The tests fake
// that registry the way the director's tests fake the tool domain — the
// fake answers the shapes the deployment's Linear surface is observed to
// carry, replayed as fixtures, never the live service. The workspace's
// teams here are ENG and DV, stand-in keys.
//
// Captured from the deployment's Linear MCP surface (the llm-proxy gateway),
// read-only, 2026-11-28: a found issue answers {id, title} (the test asks
// the title field only), and a missing id answers
// {error: "invalid_request", message: "Could not find referenced Issue.",
// status: 400, requestId}. The team list, read 2026-11-30, answers
// {teams: [{id, key, name, ...}], hasNextPage, cursor}. The data shapes
// are the fixture; the resolver under test is the adapter.

const ENG = { teamKeys: ["ENG"] };
const TEAMS = ["ENG", "DV"];

type ToolDef = {
  id?: string;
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
  options: { id?: string; name?: string; throw?: unknown } = {},
  calls: InnerCall[] = [],
): ToolDef {
  return {
    id: options.id ?? "llmProxy_Linear-get_issue",
    name: options.name ?? "Linear-get_issue",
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

// The host's team list: `teams` is read per call, so a test can add a team
// between reads; `pages` splits the keys into paged replies.
function fakeTeamsTool(
  teams: () => string[] | { throw: unknown } | { output: unknown },
  options: { id?: string; name?: string; pages?: number } = {},
  calls: InnerCall[] = [],
): ToolDef {
  return {
    id: options.id ?? "llmProxy_Linear-list_teams",
    name: options.name ?? "Linear-list_teams",
    description: "the host's Linear team list",
    input: {},
    execute: async (input: unknown, context: unknown) => {
      calls.push({ input, context });
      const answer = teams();
      if (!Array.isArray(answer)) {
        if ("throw" in answer) throw answer.throw;
        return { content: [], output: answer.output };
      }
      const pages = options.pages ?? 1;
      const cursor = (input as { cursor?: string }).cursor;
      const page = cursor === undefined ? 0 : Number(cursor);
      const size = Math.ceil(answer.length / pages);
      const output = {
        teams: answer
          .slice(page * size, (page + 1) * size)
          .map((key) => ({ id: `team-${key}`, key, name: key })),
        hasNextPage: page + 1 < pages,
        ...(page + 1 < pages ? { cursor: String(page + 1) } : {}),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        output,
      };
    },
  };
}

function fakeHost(tools: ToolDef[], options?: unknown) {
  const registered: ToolDef[] = [];
  const ctx = {
    tool: {
      transform: async (
        callback: (editor: { add: (tool: ToolDef) => void }) => void,
      ) => {
        callback({ add: (tool) => registered.push(tool) });
        return { dispose: async () => {} };
      },
      list: async () => tools,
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

async function registryTool(tools: ToolDef[], options?: unknown) {
  const { ctx, registered } = fakeHost(tools, options);
  await plugin.setup(ctx as never);
  assert.equal(registered.length, 1);
  return registered[0];
}

// The common host: the given issue lookup beside a team list naming the
// workspace's teams.
async function adapterTool(
  linearTool?: ToolDef,
  options?: unknown,
  teams: string[] = TEAMS,
) {
  return registryTool(
    [...(linearTool ? [linearTool] : []), fakeTeamsTool(() => teams)],
    options,
  );
}

test("the plugin registers one tool named ticket_resolve with the contract's shapes", async () => {
  const tool = await adapterTool(undefined);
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

test("a name binding no team key answers no-ticket, and looks no issue up", async () => {
  for (const branch of [
    "web-456-fix",
    // The candidate key here is "fix", not a Linear team key.
    "fix-2-things",
    // The candidate is UTF-8, and UTF is no team.
    "fix-utf-8",
    // No boundary tail: the digits run into the slug.
    "eng-123x-slug",
    // Its own candidate key is XENG, not the team ENG.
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

test("back-to-back candidates each read as their own, and the leftmost counted key wins", async () => {
  // dv-607 sits ahead of eng-123, and both are Linear teams: with the
  // entry restricted to ENG the scan reaches the ENG candidate; with both
  // allowed the leftmost wins.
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
    /no Linear get_issue tool is registered/,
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

const statusOf = (result: { output?: unknown }) =>
  (result.output as { status?: unknown }).status;

// A decoy another tracker's MCP server registers: the same bare tool name,
// never a Linear tool.
const decoy = (tool: string, calls: InnerCall[]): ToolDef => ({
  id: `github_${tool}`,
  name: tool,
  description: "another tracker's tool",
  input: {},
  execute: async (input, context) => {
    calls.push({ input, context });
    return { content: [], output: { id: "ENG-123", title: "decoy" } };
  },
});

test("the Linear tools are found by registry id under the direct and the gateway spellings", async () => {
  for (const [issueId, teamsId] of [
    ["linear_get_issue", "linear_list_teams"],
    ["llmProxy_Linear-get_issue", "llmProxy_Linear-list_teams"],
    ["LINEAR_GET_ISSUE", "Linear_List_Teams"],
  ]) {
    const decoyCalls: InnerCall[] = [];
    const calls: InnerCall[] = [];
    const tool = await registryTool([
      decoy("get_issue", decoyCalls),
      decoy("list_teams", decoyCalls),
      fakeLinearTool(
        { output: { id: "ENG-123", title: "t" } },
        { id: issueId, name: issueId.replace(/^[^_]*_/, "") },
        calls,
      ),
      fakeTeamsTool(() => TEAMS, {
        id: teamsId,
        name: teamsId.replace(/^[^_]*_/, ""),
      }),
    ]);
    const result = await tool.execute({ branch: "eng-123" }, {});
    assert.deepEqual(
      result.output,
      { status: "found", id: "ENG-123", title: "t" },
      issueId,
    );
    assert.equal(calls.length, 1, issueId);
    assert.deepEqual(decoyCalls, [], issueId);
  }
});

test("a bare get_issue from another server is never picked, so the lookup throws named", async () => {
  const decoyCalls: InnerCall[] = [];
  const tool = await registryTool([
    decoy("get_issue", decoyCalls),
    fakeTeamsTool(() => TEAMS, { id: "linear_list_teams", name: "list_teams" }),
  ]);
  await assert.rejects(
    tool.execute({ branch: "eng-123" }, {}),
    /no Linear get_issue tool is registered.*linear_get_issue or \*_Linear-get_issue/,
  );
  assert.deepEqual(decoyCalls, []);
});

test("a listing without ids matches on the name, and a bare name stays unmatched", async () => {
  const gateway = fakeLinearTool({ output: { id: "ENG-123", title: "t" } });
  delete gateway.id;
  gateway.name = "llmProxy_Linear-get_issue";
  const teams = fakeTeamsTool(() => TEAMS);
  delete teams.id;
  teams.name = "llmProxy_Linear-list_teams";
  const found = await registryTool([gateway, teams]);
  assert.equal(
    statusOf(await found.execute({ branch: "eng-123" }, {})),
    "found",
  );

  const bare = fakeLinearTool({ output: { id: "ENG-123", title: "t" } });
  delete bare.id;
  bare.name = "get_issue";
  const refused = await registryTool([bare, teams]);
  await assert.rejects(
    refused.execute({ branch: "eng-123" }, {}),
    /no Linear get_issue tool is registered/,
  );
});

test("the server option names a different key, normalized the way the host normalizes it, and only that key matches", async () => {
  const calls: InnerCall[] = [];
  const tool = await registryTool(
    [
      fakeLinearTool({ output: { id: "ENG-1", title: "default" } }, {}),
      fakeLinearTool(
        { output: { id: "ENG-1", title: "custom" } },
        { id: "work_linear_get_issue", name: "get_issue" },
        calls,
      ),
      fakeTeamsTool(() => TEAMS, {
        id: "work_linear_list_teams",
        name: "list_teams",
      }),
    ],
    { server: "work.linear" },
  );
  const result = await tool.execute({ branch: "eng-1" }, {});
  assert.deepEqual(result.output, {
    status: "found",
    id: "ENG-1",
    title: "custom",
  });
  assert.equal(calls.length, 1);

  const elsewhere = await registryTool(
    [
      fakeLinearTool({ output: { id: "ENG-1", title: "default" } }, {}),
      fakeTeamsTool(() => TEAMS),
    ],
    { server: "work.linear" },
  );
  await assert.rejects(
    elsewhere.execute({ branch: "eng-1" }, {}),
    /no Linear list_teams tool is registered.*work_linear_list_teams/,
  );
});

test("team keys come from Linear's team list, every page of it, read once and cached", async () => {
  const teamCalls: InnerCall[] = [];
  const tool = await registryTool([
    fakeLinearTool({ output: { id: "X-1", title: "t" } }),
    fakeTeamsTool(() => ["ENG", "DV", "OPS", "WEB"], { pages: 3 }, teamCalls),
  ]);
  for (const [branch, id] of [
    ["ops-1", "OPS-1"],
    ["web-2", "WEB-2"],
    ["eng-3", "ENG-3"],
  ]) {
    const result = await tool.execute({ branch }, { sessionID: "ses-a" });
    assert.deepEqual(
      result.output,
      { status: "found", id, title: "t" },
      branch,
    );
  }
  assert.deepEqual(
    teamCalls.map(({ input }) => input),
    [{ limit: 250 }, { limit: 250, cursor: "1" }, { limit: 250, cursor: "2" }],
  );
  assert.deepEqual(teamCalls[0].context, { sessionID: "ses-a" });
});

test("a name with no candidate token asks Linear nothing at all", async () => {
  const teamCalls: InnerCall[] = [];
  const tool = await registryTool([
    fakeLinearTool({ output: { id: "ENG-1", title: "t" } }),
    fakeTeamsTool(() => TEAMS, {}, teamCalls),
  ]);
  const result = await tool.execute({ branch: "feature/u" }, {});
  assert.deepEqual(result.output, { status: "no-ticket" });
  assert.deepEqual(teamCalls, []);
});

test("a team added in Linear is picked up by a refresh on a miss, and refreshes are rate limited", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const teams = ["ENG"];
  const teamCalls: InnerCall[] = [];
  const tool = await registryTool([
    fakeLinearTool({ output: { id: "NEW-1", title: "t" } }),
    fakeTeamsTool(() => [...teams], {}, teamCalls),
  ]);

  assert.equal(statusOf(await tool.execute({ branch: "eng-1" }, {})), "found");
  assert.equal(teamCalls.length, 1);

  // A miss right after a read does not read again, so a key that is no
  // team cannot turn every resolve into a team-list call.
  teams.push("NEW");
  for (const branch of ["new-1", "fix-utf-8", "fix-utf-8"])
    assert.deepEqual(
      (await tool.execute({ branch }, {})).output,
      { status: "no-ticket" },
      branch,
    );
  assert.equal(teamCalls.length, 1);

  // Once the interval passes, the next miss reads again and the new team
  // counts.
  t.mock.timers.tick(60_000);
  assert.deepEqual((await tool.execute({ branch: "new-1" }, {})).output, {
    status: "found",
    id: "NEW-1",
    title: "t",
  });
  assert.equal(teamCalls.length, 2);

  // A hit reads nothing, and a miss inside the new interval reads nothing.
  await tool.execute({ branch: "eng-1" }, {});
  await tool.execute({ branch: "fix-utf-8" }, {});
  assert.equal(teamCalls.length, 2);
  t.mock.timers.tick(60_000);
  assert.deepEqual((await tool.execute({ branch: "fix-utf-8" }, {})).output, {
    status: "no-ticket",
  });
  assert.equal(teamCalls.length, 3);
});

test("the teamKeys option restricts the counted keys to those also in Linear", async () => {
  const teamCalls: InnerCall[] = [];
  const calls: InnerCall[] = [];
  const tool = await registryTool(
    [
      fakeLinearTool({ output: { id: "ENG-1", title: "t" } }, {}, calls),
      fakeTeamsTool(() => ["ENG", "DV"], {}, teamCalls),
    ],
    // GONE is no Linear team; DV is a team outside the restriction.
    { teamKeys: ["eng", "gone"] },
  );
  assert.equal(statusOf(await tool.execute({ branch: "eng-1" }, {})), "found");
  for (const branch of ["dv-1", "gone-1"])
    assert.deepEqual(
      (await tool.execute({ branch }, {})).output,
      { status: "no-ticket" },
      branch,
    );
  assert.equal(calls.length, 1);
  // A candidate outside the restriction is not a miss, so it reads
  // nothing; GONE is a miss inside the interval.
  assert.equal(teamCalls.length, 1);
});

test("an empty or blank teamKeys option restricts nothing", async () => {
  for (const options of [{}, { teamKeys: [] }, { teamKeys: ["", "  "] }]) {
    const tool = await adapterTool(
      fakeLinearTool({ output: { id: "DV-1", title: "t" } }),
      options,
    );
    assert.equal(
      statusOf(await tool.execute({ branch: "dv-1" }, {})),
      "found",
      JSON.stringify(options),
    );
  }
});

test("a team-list failure throws named — never a no-ticket", async () => {
  for (const [answer, pattern] of [
    [
      { throw: new Error('MCP server "linear" is not available') },
      /is not available/,
    ],
    [
      {
        output: { error: "unauthorized", message: "Unauthorized", status: 401 },
      },
      /the Linear team list failed/,
    ],
    [
      { output: "gateway maintenance" },
      /team list returned a reply the resolver cannot read/,
    ],
    [
      { output: { teams: "ENG" } },
      /team list returned a reply the resolver cannot read/,
    ],
    [{ output: { teams: [] } }, /team list named no teams/],
  ] as const) {
    const calls: InnerCall[] = [];
    const tool = await registryTool([
      fakeLinearTool({ output: { id: "ENG-1", title: "t" } }, {}, calls),
      fakeTeamsTool(() => answer as never),
    ]);
    await assert.rejects(
      tool.execute({ branch: "eng-1" }, {}),
      pattern,
      JSON.stringify(answer),
    );
    assert.deepEqual(calls, [], JSON.stringify(answer));
  }
});

test("a missing team-list tool throws named — never a no-ticket", async () => {
  const tool = await registryTool([
    fakeLinearTool({ output: { id: "ENG-1", title: "t" } }),
  ]);
  await assert.rejects(
    tool.execute({ branch: "eng-1" }, {}),
    /no Linear list_teams tool is registered/,
  );
});

test("a paged team list without a cursor to its next page throws named", async () => {
  const tool = await registryTool([
    fakeLinearTool({ output: { id: "ENG-1", title: "t" } }),
    fakeTeamsTool(() => ({
      output: { teams: [{ key: "ENG" }], hasNextPage: true },
    })),
  ]);
  await assert.rejects(
    tool.execute({ branch: "eng-1" }, {}),
    /next page but no cursor/,
  );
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
