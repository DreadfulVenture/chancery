// The director suite's the shipped guidance registration, the strict frontmatter, and the commands.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import plugin, {
  FrontmatterError,
  loadAgentDefinition,
  loadCommandDefinition,
  loadSkillDefinition,
  parseFrontmatter,
} from "../director.ts";
import { fakeContext } from "./fakes.ts";

test("setup registers the director agent from the shipped definition file", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const agent = fixture.agents.get("director");
    assert.ok(agent, "the director agent was registered");
    // The file's own fields, mapped onto the host's Agent.Info shape.
    assert.equal(
      agent.description,
      "Project coordinator: drives the orchestration loop for objectives handed to this session",
    );
    assert.equal(agent.mode, "primary");
    assert.equal(agent.request.body.temperature, 0.2);
    assert.ok(
      agent.system.includes("You are the user's director"),
      "the file's body rides as the system prompt",
    );
    // The permission map, migrated action names included: task is the v2
    // subagent action and bash is shell.
    const rules = agent.permissions;
    const find = (action: string, resource: string) =>
      rules.find(
        (rule: { action: string; resource: string }) =>
          rule.action === action && rule.resource === resource,
      );
    assert.equal(find("subagent", "*")?.effect, "deny");
    assert.equal(find("subagent", "implementer")?.effect, "allow");
    assert.equal(find("edit", "*")?.effect, "deny");
    assert.equal(find("edit", "*.md")?.effect, "allow");
    assert.equal(find("opencode_session_move", "*")?.effect, "deny");
    assert.equal(find("shell", "*")?.effect, "ask");
    assert.equal(find("shell", "git status*")?.effect, "allow");
    // The host's default rules ride ahead of the shipped ones; the
    // last-match rule evaluation gives the shipped ones precedence.
    assert.deepEqual(rules[0], {
      action: "*",
      resource: "*",
      effect: "allow",
    });
  } finally {
    await cleanup?.();
  }
});

test("setup registers exactly the three orchestration skills from the shipped files", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    assert.deepEqual(
      fixture.skills.map((skill: { id: string }) => skill.id).sort(),
      ["dispatch-worker", "orchestrate", "steer-worker"],
    );
    const orchestrate = fixture.skills.find(
      (skill: { id: string }) => skill.id === "orchestrate",
    );
    assert.ok(orchestrate, "the orchestrate skill is registered");
    const description = orchestrate.description;
    assert.ok(description, "the orchestrate skill carries its description");
    assert.equal(orchestrate.name, "orchestrate");
    // The folded description reads as one continuous string, the way the
    // host's own YAML fold renders it.
    assert.ok(description.startsWith("The coordinator's operating loop"));
    assert.ok(!orchestrate.description!.includes("\n"));
    // The content is the body only: no frontmatter, no client marker.
    assert.ok(orchestrate.content.startsWith("# Orchestrate"));
    assert.ok(!orchestrate.content.includes("@clientBlock@"));
    assert.ok(
      orchestrate.path.endsWith(join("skills", "orchestrate", "SKILL.md")),
    );
    for (const skill of fixture.skills) {
      assert.ok(
        skill.path.startsWith("/"),
        `skill path is absolute: ${skill.path}`,
      );
      assert.ok(skill.content.length > 0, `${skill.id} carries content`);
    }
  } finally {
    await cleanup?.();
  }
});

test("setup registers the two commands; drive-project retargets the session at the director", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    assert.deepEqual(
      fixture.commands.map((command: { name: string }) => command.name).sort(),
      ["drive-project", "status-report"],
    );
    const drive = fixture.commands.find(
      (command: { name: string }) => command.name === "drive-project",
    )!;
    assert.equal(
      drive.description,
      "Re-wake the director session and continue via its orchestration loop",
    );
    await drive.execute({
      sessionID: "ses-caller",
      prompt: { text: "finish the export feature" },
      delivery: "queue",
    });
    // The frontmatter's agent field first, then the template with every
    // $ARGUMENTS placeholder filled.
    assert.deepEqual(fixture.switchedAgents, [
      { sessionID: "ses-caller", agent: "director" },
    ]);
    assert.equal(fixture.prompts.length, 1);
    assert.equal(fixture.prompts[0].sessionID, "ses-caller");
    assert.equal(fixture.prompts[0].delivery, "queue");
    assert.ok(
      fixture.prompts[0].text.startsWith("Re-wake or continue the director"),
    );
    assert.ok(fixture.prompts[0].text.includes("finish the export feature"));
    assert.ok(!fixture.prompts[0].text.includes("$ARGUMENTS"));

    // status-report carries no agent field: no switch, a plain prompt.
    const report = fixture.commands.find(
      (command: { name: string }) => command.name === "status-report",
    )!;
    assert.ok(report.description!.startsWith("Produce a lane status report"));
    await report.execute({
      sessionID: "ses-caller",
      prompt: { text: "" },
    });
    assert.equal(fixture.switchedAgents.length, 1);
    assert.equal(fixture.prompts.length, 2);
    assert.ok(fixture.prompts[1].text.startsWith("Produce a self-contained"));
    assert.ok(fixture.prompts[1].text.includes("Arguments:"));
    // A missing delivery rides as its absence, not as an invented value.
    assert.equal("delivery" in fixture.prompts[1], false);
  } finally {
    await cleanup?.();
  }
});

test("the debug switch rides the plugin options, not the environment", async () => {
  const lines: string[] = [];
  const originalError = console.error;
  console.error = (...parts: unknown[]) => {
    lines.push(parts.join(" "));
  };
  try {
    const fixture = fakeContext([], { pluginOptions: { logLevel: "debug" } });
    const cleanup = await plugin.setup(fixture.ctx);
    await cleanup?.();
    assert.ok(
      lines.some((line) => line.includes("op=agent.registered")),
      `the debug log carries the registration spans: ${lines.join("\n")}`,
    );

    // Without options (the discovered plugin's shape) the same setup is
    // silent.
    lines.length = 0;
    const quiet = fakeContext();
    const quietCleanup = await plugin.setup(quiet.ctx);
    await quietCleanup?.();
    assert.deepEqual(lines, []);
  } finally {
    console.error = originalError;
  }
});

test("the frontmatter parser and the loaders reject malformed files named", () => {
  const readShipped = (...parts: string[]) =>
    readFileSync(join(import.meta.dirname, "..", ...parts), "utf8");

  // The shipped files parse, so the strict grammar below is the one they
  // actually use.
  const agent = loadAgentDefinition(readShipped("agent", "director.md"));
  assert.equal(agent.mode, "primary");
  const skill = loadSkillDefinition(
    readShipped("skills", "steer-worker", "SKILL.md"),
  );
  assert.equal(skill.name, "steer-worker");

  assert.throws(() => parseFrontmatter("no fence here\n"), FrontmatterError);
  assert.throws(() => parseFrontmatter("---\nkey: value\n"), FrontmatterError);
  assert.throws(
    () => loadAgentDefinition("---\ndescription: x\nsurprise: 1\n---\nbody"),
    /unknown agent frontmatter fields: surprise/,
  );
  assert.throws(
    () => loadAgentDefinition("---\ndescription: 4\n---\nbody"),
    /description must be a string/,
  );
  assert.throws(
    () => loadAgentDefinition("---\nmode: 42\n---\nbody"),
    /mode must be a string/,
  );
  assert.throws(
    () => loadAgentDefinition("---\nmode: sideways\n---\nbody"),
    /unknown agent mode/,
  );
  assert.throws(
    () =>
      loadAgentDefinition(
        '---\npermission:\n  task:\n    "*": sideways\n---\nbody',
      ),
    /unknown permission effect/,
  );
  assert.throws(
    () => loadSkillDefinition("---\nname: x\nextra: y\n---\nbody"),
    /unknown skill frontmatter fields: extra/,
  );
  assert.throws(
    () => loadSkillDefinition("---\nname: x\ndescription: 4\n---\nbody"),
    /description must be a string/,
  );
  assert.throws(
    () => loadCommandDefinition("x.md", "---\nagent: 42\n---\nbody"),
    /x\.md: agent must be a string/,
  );
  assert.throws(
    () =>
      loadCommandDefinition("x.md", "---\ndescription: y\nextra: 1\n---\nbody"),
    /unknown command frontmatter fields in x\.md: extra/,
  );
});

test("command arguments ride verbatim: the $$ and $& replacement patterns are not interpreted", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const drive = fixture.commands.find(
      (command: { name: string }) => command.name === "drive-project",
    )!;
    await drive.execute({
      sessionID: "ses-caller",
      prompt: { text: "check the $$out and $& escaping" },
    });
    assert.equal(fixture.prompts.length, 1);
    assert.ok(
      fixture.prompts[0].text.includes("check the $$out and $& escaping"),
      "the arguments reach the director exactly as typed",
    );
    assert.ok(!fixture.prompts[0].text.includes("$ARGUMENTS"));
  } finally {
    await cleanup?.();
  }
});

test("a failed agent switch fails the command named instead of prompting as the wrong agent", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    fixture.ctx.session.switchAgent = async () => {
      throw new Error("switch refused");
    };
    const drive = fixture.commands.find(
      (command: { name: string }) => command.name === "drive-project",
    )!;
    await assert.rejects(
      drive.execute({ sessionID: "ses-caller", prompt: { text: "x" } }),
      /switch refused/,
    );
    assert.equal(fixture.prompts.length, 0);

    // The absent domain stays the documented degrade: no switch, prompt
    // fires anyway.
    const plain = fakeContext();
    plain.ctx.session.switchAgent = undefined;
    const plainCleanup = await plugin.setup(plain.ctx);
    try {
      const drive2 = plain.commands.find(
        (command: { name: string }) => command.name === "drive-project",
      )!;
      await drive2.execute({ sessionID: "ses-caller", prompt: { text: "x" } });
      assert.equal(plain.prompts.length, 1);
    } finally {
      await plainCleanup?.();
    }
  } finally {
    await cleanup?.();
  }
});

// PRJ-522: the watched worker's context usage — status renders it, the
// wake notice carries one clause past the threshold, and every absent or
// failed read degrades to today's output.

// A transcript ending in one tokened assistant turn: measured is
// compaction's formula (input + cache.read + cache.write + output +
// reasoning) against the model's window (the smaller of input and
