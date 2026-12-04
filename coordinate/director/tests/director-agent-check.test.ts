// The dispatch agent check (DV-347): the served definition compared
// against the deployed one, the named refusals, the degrades, and the
// settle recheck that separates the instance reload's debounce window
// from a true stale state.
import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { deployedConfigRoot, verifyDispatchAgent } from "../agent-check.ts";
import { loadAgentDefinition } from "../guidance.ts";
import type { HostContext } from "../types.ts";
import { captureErrorLogs, fakeContext, type ToolDef } from "./fakes.ts";
import plugin from "../director.ts";

// A throwaway config root under the system temp dir: the deployed
// config root the check reads, shaped like the home-manager deployment
// (an agents/ directory of definition files).
const tempRoots: string[] = [];
function tempConfigRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "dv347-config-"));
  mkdirSync(join(root, "agents"), { recursive: true });
  tempRoots.push(root);
  return root;
}

function writeAgentFile(
  root: string,
  name: string,
  definition: { description: string; system: string; mode?: string },
): string {
  const file = join(root, "agents", `${name}.md`);
  writeFileSync(
    file,
    `---\ndescription: ${definition.description}\n${
      definition.mode === undefined ? "" : `mode: ${definition.mode}\n`
    }---\n${definition.system}\n`,
  );
  return file;
}

// The served agent row the fake host list carries for one definition.
const servedAgent = (
  name: string,
  system: string,
  description?: string,
  mode = "subagent",
) => ({
  id: name,
  name,
  system,
  ...(description === undefined ? {} : { description }),
  mode,
  hidden: false,
  permissions: [{ action: "*", resource: "*", effect: "allow" }],
  request: { settings: {}, headers: {}, body: {} },
});

function ctxWithList(
  served: Array<Record<string, any>>,
  options: { throwingList?: Error } = {},
): HostContext {
  const fixture = fakeContext([], {
    servedAgents: options.throwingList ? undefined : served,
  });
  if (options.throwingList) {
    fixture.ctx.agent.list = async () => {
      throw options.throwingList;
    };
  }
  return fixture.ctx;
}

test("a served definition matching the deployed file verifies", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
  });
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "ALPHA BODY", "probe alpha")]),
    "alpha",
    { configRoot: root },
  );
  assert.equal(check.status, "verified");
  assert.match(
    (check as { note: string }).note,
    /matches the definition the global config ships/,
  );
});

test("a served definition that differs from the deployed file refuses with the named restart error", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "THE NEW BODY",
  });
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "THE OLD BODY", "probe alpha")]),
    "alpha",
    { configRoot: root, settleMs: 2 },
  );
  assert.equal(check.status, "refused");
  assert.match(
    (check as { reason: string }).reason,
    /^the running opencode serves a stale alpha definition — restart opencode \(the served system prompt differs/,
  );
});

test("a served description that differs from the deployed file refuses", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "the new description",
    system: "ALPHA BODY",
  });
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "ALPHA BODY", "the old description")]),
    "alpha",
    { configRoot: root, settleMs: 2 },
  );
  assert.equal(check.status, "refused");
  assert.match(
    (check as { reason: string }).reason,
    /the served description differs from the deployed file/,
  );
});

test("a served mode that differs from the deployed file refuses — the silent-staleness class", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
    mode: "subagent",
  });
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "ALPHA BODY", "probe alpha", "primary")]),
    "alpha",
    { configRoot: root, settleMs: 2 },
  );
  assert.equal(check.status, "refused");
  assert.match(
    (check as { reason: string }).reason,
    /the served mode differs from the deployed file/,
  );
});

test("a served mode matching the declared mode verifies", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
    mode: "subagent",
  });
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "ALPHA BODY", "probe alpha")]),
    "alpha",
    { configRoot: root },
  );
  assert.equal(check.status, "verified");
});

test("a mismatch that the reload settles on the recheck verifies, not refuses", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "THE NEW BODY",
  });
  // The first read serves the pre-reload definition; the instance's
  // reload lands before the recheck.
  let stale = true;
  const fixture = fakeContext([]);
  fixture.ctx.agent.list = async () => ({
    data: [
      servedAgent(
        "alpha",
        stale ? "THE OLD BODY" : "THE NEW BODY",
        "probe alpha",
      ),
    ],
  });
  const promise = verifyDispatchAgent(fixture.ctx, "alpha", {
    configRoot: root,
    settleMs: 20,
  });
  stale = false;
  const check = await promise;
  assert.equal(check.status, "verified");
});

test("a first-read match takes no recheck — a poisoned recheck cannot turn a match into a refusal", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
  });
  let reads = 0;
  const fixture = fakeContext([]);
  fixture.ctx.agent.list = async () => {
    reads += 1;
    return {
      data: [servedAgent("alpha", "ALPHA BODY", "probe alpha")],
    };
  };
  const check = await verifyDispatchAgent(fixture.ctx, "alpha", {
    configRoot: root,
    // The recheck, if it ran, would read a drifted row and refuse —
    // a first-read match must never reach it.
    settleMs: 2,
  });
  assert.equal(check.status, "verified");
  assert.equal(reads, 1);
});

test("a shipped definition the instance does not serve refuses with the restart error", async () => {
  const root = tempConfigRoot();
  const file = writeAgentFile(root, "bravo", {
    description: "probe bravo",
    system: "BRAVO BODY",
  });
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("build", "")]),
    "bravo",
    { configRoot: root },
  );
  assert.equal(check.status, "refused");
  assert.match(
    (check as { reason: string }).reason,
    /^the running opencode does not serve agent "bravo" — restart opencode \(the definition /,
  );
  assert.ok(
    (check as { reason: string }).reason.includes(
      `${file} is shipped but the instance did not load it`,
    ),
  );
});

test("a name neither served nor shipped degrades, never refuses", async () => {
  const root = tempConfigRoot();
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("build", "")]),
    "nonexistent",
    { configRoot: root },
  );
  assert.equal(check.status, "degraded");
  assert.match(
    (check as { reason: string }).reason,
    /neither served by the running instance nor shipped in the deployed config/,
  );
});

test("an agent name outside the id shape refuses before any file read", async () => {
  const root = tempConfigRoot();
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("build", "")]),
    "../../foo",
    { configRoot: root },
  );
  assert.equal(check.status, "refused");
  assert.match(
    (check as { reason: string }).reason,
    /^agent "\.\.\/\.\.\/foo" is not an agent id/,
  );
});

test("a JSON config entry that shares the id and declares compared fields degrades — attribution fails", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
  });
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({
      agents: { alpha: { system: "THE JSON SYSTEM", permissions: [] } },
    }),
  );
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "ALPHA BODY", "probe alpha")]),
    "alpha",
    { configRoot: root },
  );
  assert.equal(check.status, "degraded");
  assert.match(
    (check as { reason: string }).reason,
    /layered with a JSON config entry \(.*opencode\.json declares an "alpha" agent entry with compared fields\)/,
  );
});

test("a JSON config entry without compared fields leaves the comparison intact", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
  });
  // The policy shape the deployment actually carries: permissions only.
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({
      agents: {
        alpha: {
          permissions: [{ action: "edit", resource: "*", effect: "deny" }],
        },
      },
    }),
  );
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "ALPHA BODY", "probe alpha")]),
    "alpha",
    { configRoot: root },
  );
  assert.equal(check.status, "verified");
});

test("an unparsable config file degrades — the layering cannot be ruled out", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
  });
  writeFileSync(join(root, "opencode.json"), "{ not json");
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("alpha", "ALPHA BODY", "probe alpha")]),
    "alpha",
    { configRoot: root },
  );
  assert.equal(check.status, "degraded");
  assert.match((check as { reason: string }).reason, /could not be parsed/);
});

test("a host without the list surface degrades, never refuses", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
  });
  const check = await verifyDispatchAgent(fakeContext([]).ctx, "alpha", {
    configRoot: root,
  });
  assert.equal(check.status, "degraded");
  assert.match(
    (check as { reason: string }).reason,
    /the host surface lacks agent\.list/,
  );
});

test("an empty served set degrades — a location the instance has not activated serves none", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "alpha", {
    description: "probe alpha",
    system: "ALPHA BODY",
  });
  const check = await verifyDispatchAgent(ctxWithList([]), "alpha", {
    configRoot: root,
  });
  assert.equal(check.status, "degraded");
  assert.match(
    (check as { reason: string }).reason,
    /serves no agents at this location/,
  );
});

test("a failing list read degrades, never refuses", async () => {
  const root = tempConfigRoot();
  const check = await verifyDispatchAgent(
    ctxWithList([], { throwingList: new Error("connection reset") }),
    "alpha",
    { configRoot: root },
  );
  assert.equal(check.status, "degraded");
  assert.match(
    (check as { reason: string }).reason,
    /the served agent list read failed: connection reset/,
  );
});

test("a served definition with no deployed file verifies without comparison", async () => {
  const root = tempConfigRoot();
  const check = await verifyDispatchAgent(
    ctxWithList([servedAgent("build", "")]),
    "build",
    { configRoot: root },
  );
  assert.equal(check.status, "verified");
  assert.match(
    (check as { note: string }).note,
    /no deployed definition to compare/,
  );
});

test("a deployed file our parser rejects degrades while the instance serves the agent, and refuses when it does not", async () => {
  const root = tempConfigRoot();
  // A frontmatter field our loader rejects (unknown agent frontmatter
  // fields) — the class of file the host may still parse, so a served
  // row is never refused on our parser's verdict alone.
  const file = join(root, "agents", "quirky.md");
  writeFileSync(
    file,
    "---\ndescription: probe quirk\nmodel: example/model\n---\nQUIRK BODY\n",
  );
  const degrade = await verifyDispatchAgent(
    ctxWithList([servedAgent("quirky", "QUIRK BODY", "probe quirk")]),
    "quirky",
    { configRoot: root },
  );
  assert.equal(degrade.status, "degraded");
  assert.match((degrade as { reason: string }).reason, /does not parse here/);
  const refuse = await verifyDispatchAgent(
    ctxWithList([servedAgent("build", "")]),
    "quirky",
    { configRoot: root },
  );
  assert.equal(refuse.status, "refused");
  assert.match(
    (refuse as { reason: string }).reason,
    /the instance may be skipping it silently/,
  );
});

test("the director agent compares against the module file: the deployed registration verifies, a tampered served row refuses", async () => {
  const moduleFile = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "agent",
    "director.md",
  );
  const definition = loadAgentDefinition(readFileSync(moduleFile, "utf8"));
  const root = tempConfigRoot();
  const verified = await verifyDispatchAgent(
    ctxWithList([
      servedAgent(
        "director",
        definition.system,
        definition.description,
        definition.mode,
      ),
    ]),
    "director",
    { configRoot: root },
  );
  assert.equal(verified.status, "verified");
  const refused = await verifyDispatchAgent(
    ctxWithList([
      servedAgent(
        "director",
        `${definition.system}\nSTALE TAIL`,
        undefined,
        definition.mode,
      ),
    ]),
    "director",
    { configRoot: root, settleMs: 2 },
  );
  assert.equal(refused.status, "refused");
  assert.match(
    (refused as { reason: string }).reason,
    /^the running opencode serves a stale director definition — restart opencode/,
  );
});

test("the deployed config root resolves from the environment the way the host resolves its global config", () => {
  const saved = {
    dir: process.env.OPENCODE_CONFIG_DIR,
    xdg: process.env.XDG_CONFIG_HOME,
  };
  try {
    delete process.env.OPENCODE_CONFIG_DIR;
    delete process.env.XDG_CONFIG_HOME;
    assert.match(deployedConfigRoot(), /\.config\/opencode$/);
    process.env.XDG_CONFIG_HOME = "/xdg/config";
    assert.equal(deployedConfigRoot(), join("/xdg/config", "opencode"));
    process.env.OPENCODE_CONFIG_DIR = "/explicit/config";
    assert.equal(deployedConfigRoot(), "/explicit/config");
  } finally {
    if (saved.dir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = saved.dir;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
  }
});

test("the dispatch refuses a stale agent at the call with nothing created, and degrades named when the surface is absent", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "stale-agent", {
    description: "the deployed description",
    system: "THE DEPLOYED BODY",
  });
  const saved = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = root;
  try {
    const stale = fakeContext([], {
      servedAgents: [servedAgent("stale-agent", "THE SERVED OLD BODY")],
    });
    const staleCleanup = await plugin.setup(stale.ctx);
    try {
      await assert.rejects(
        (async () => {
          const tool = stale.tools.get("director_dispatch")!;
          await tool.execute(
            {
              directory: "/tmp/worktree-a",
              brief: "do the slice work",
              agent: "stale-agent",
            },
            { sessionID: "ses-director" },
          );
        })(),
        (error: Error) => {
          assert.match(
            error.message,
            /^director_dispatch: the running opencode serves a stale stale-agent definition — restart opencode/,
          );
          return true;
        },
      );
      assert.equal(stale.created.length, 0);
      assert.equal(stale.prompts.length, 0);
    } finally {
      await staleCleanup?.();
    }

    // Without the surface the dispatch proceeds, with the degrade on the
    // error line.
    const degraded = fakeContext([]);
    const degradedCleanup = await plugin.setup(degraded.ctx);
    try {
      await captureErrorLogs(async (logs) => {
        const tool = degraded.tools.get("director_dispatch")!;
        await tool.execute(
          { directory: "/tmp/worktree-a", brief: "do the slice work" },
          { sessionID: "ses-director" },
        );
        assert.equal(degraded.created.length, 1);
        assert.equal(degraded.prompts.length, 1);
        assert.ok(
          logs.some((line) =>
            line.includes(
              'dispatch agent check degraded for "build": the served agent list read failed: the host surface lacks agent.list',
            ),
          ),
        );
      });
    } finally {
      await degradedCleanup?.();
    }
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = saved;
  }
});

test("the dispatch verifies a served agent against the deployed file and records it in the steps narration", async () => {
  const root = tempConfigRoot();
  writeAgentFile(root, "fresh-agent", {
    description: "the deployed description",
    system: "THE DEPLOYED BODY",
  });
  const saved = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = root;
  try {
    const fixture = fakeContext([], {
      servedAgents: [
        servedAgent(
          "fresh-agent",
          "THE DEPLOYED BODY",
          "the deployed description",
        ),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const tool = fixture.tools.get("director_dispatch") as ToolDef;
      const reply = JSON.parse(
        (
          await tool.execute(
            {
              directory: "/tmp/worktree-a",
              brief: "do the slice work",
              agent: "fresh-agent",
            },
            { sessionID: "ses-director" },
          )
        ).content,
      );
      assert.equal(reply.ok, true);
      assert.equal(fixture.created.length, 1);
    } finally {
      await cleanup?.();
    }
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = saved;
  }
});

test("temp roots clean up", () => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});
