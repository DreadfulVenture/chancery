// The guidance registration: the director's surface rides the package
// beside the entry — the agent definition, the three orchestration
// skills, and the two commands. This module registers all of it, so a
// deployment links one folder and the host gets the whole surface.
// Registration is an enhancement, not a load requirement. The tools and
// the mail leg run without these domains (a host whose surface lacks
// one, and the tests' fake, carry none). A missing domain or a
// malformed file gets logged and skipped; the load doesn't fail. The
// files resolve beside the module, which is why the packaged artifact
// must mirror the source layout (package.nix).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { DebugLog } from "./debug.ts";
import {
  loadAgentDefinition,
  loadCommandDefinition,
  loadSkillDefinition,
  type AgentDefinition,
} from "./guidance.ts";
import type { AgentRow, HostContext } from "./types.ts";

// The agent definition registration: the upsert is the host's contract —
// update creates the agent from Info.default(id) when the id is missing,
// then applies the callback (the update branch in packages/core/src/
// agent.ts; upstream #45841). The file link that used to guarantee the
// agent is gone, so this registration is the agent's only path into a
// deployment.
function applyAgentDefinition(
  definition: AgentDefinition,
): (editor: {
  update: (id: string, fn: (agent: AgentRow) => void) => void;
}) => void {
  return (editor) => {
    editor.update("director", (agent: AgentRow) => {
      if (definition.description !== undefined)
        agent.description = definition.description;
      if (definition.mode !== undefined) agent.mode = definition.mode;
      agent.system = definition.system;
      // The rules land after the host's default set, and the host
      // evaluates last-match-wins (Permission.evaluate takes the last
      // rule matching the action and resource, in
      // packages/core/src/permission.ts), so the shipped denies hold. A
      // consumer's own agents.director rules load after configured
      // plugins and land after these, so the consumer wins per rule.
      agent.permissions.push(...definition.permissions);
      if (definition.request && agent.request?.body)
        Object.assign(agent.request.body, definition.request.body);
    });
  };
}

// The agent definition's permission entries, kept for the permission
// re-assert below. Empty when the agent file failed to load: the
// re-assert then has nothing to re-assert and doesn't register
// anything.
export async function registerAgent(
  ctx: HostContext,
  debug: DebugLog,
): Promise<AgentDefinition["permissions"]> {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  let directorPermissions: AgentDefinition["permissions"] = [];
  try {
    const definition = loadAgentDefinition(
      readFileSync(join(moduleDir, "agent", "director.md"), "utf8"),
    );
    directorPermissions = definition.permissions;
    await ctx.agent?.transform((editor) => {
      applyAgentDefinition(definition)(editor);
      // Inside the transform: a host without the domain doesn't run it,
      // so the span cannot claim a registration that did not happen.
      debug("agent.registered", {});
    });
  } catch (error) {
    console.error(`[director] agent registration skipped: ${error}`);
  }
  return directorPermissions;
}

export async function registerSkills(
  ctx: HostContext,
  debug: DebugLog,
): Promise<void> {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  try {
    const skills = ["orchestrate", "dispatch-worker", "steer-worker"].map(
      (id) => {
        const path = join(moduleDir, "skills", id, "SKILL.md");
        return {
          id,
          path,
          skill: loadSkillDefinition(readFileSync(path, "utf8")),
        };
      },
    );
    await ctx.skill?.transform((editor) => {
      for (const { id, path, skill } of skills) {
        editor.add({
          id,
          name: skill.name,
          ...(skill.description === undefined
            ? {}
            : { description: skill.description }),
          path,
          content: skill.body,
        });
        debug("skill.registered", { id });
      }
    });
  } catch (error) {
    console.error(`[director] skill registration skipped: ${error}`);
  }
}

// The command's execute: the template's $ARGUMENTS replaced by the
// invocation's prompt text — the function replacement form, so a string
// replacement honors the $$ and $& patterns and an argument carrying
// them would reach the director rewritten.
function commandExecute(
  ctx: HostContext,
  command: { agent?: string; template: string },
): (invocation: {
  sessionID: string;
  prompt?: { text?: unknown };
  delivery?: string;
}) => Promise<void> {
  return async (invocation) => {
    const arguments_ =
      typeof invocation.prompt?.text === "string" ? invocation.prompt.text : "";
    if (command.agent !== undefined && ctx.session.switchAgent) {
      // The absent domain is the documented degrade: the prompt
      // fires for the session's current agent. A failed switch is
      // not a degrade; it propagates and the command fails named,
      // instead of running its template as the wrong agent.
      await ctx.session.switchAgent({
        sessionID: invocation.sessionID,
        agent: command.agent,
      });
    }
    await ctx.session.prompt({
      sessionID: invocation.sessionID,
      text: command.template.replaceAll("$ARGUMENTS", () => arguments_),
      ...(invocation.delivery === undefined
        ? {}
        : { delivery: invocation.delivery }),
    });
  };
}

export async function registerCommands(
  ctx: HostContext,
  debug: DebugLog,
): Promise<void> {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  try {
    const commands = ["drive-project.md", "status-report.md"].map((file) => {
      const path = join(moduleDir, "commands", file);
      return loadCommandDefinition(file, readFileSync(path, "utf8"));
    });
    await ctx.command?.transform((editor) => {
      for (const command of commands) {
        editor.add({
          name: command.name,
          ...(command.description === undefined
            ? {}
            : { description: command.description }),
          execute: commandExecute(ctx, command),
        });
        debug("command.registered", { name: command.name });
      }
    });
  } catch (error) {
    console.error(`[director] command registration skipped: ${error}`);
  }
}

// PRJ-469: the permission re-assert. A plugin-registered agent's own
// rules land before the config-level rules, because the host replays
// agent transforms in registration order and the config agent plugin
// (post-internal, packages/core/src/plugin/internal.ts) registers after
// every external plugin — so on the merged array a config-level
// wildcard deny is the last matching rule and tool.ts whollyDisabled()
// strips the tools from the director agent's catalog, on every opencode
// version (byte-identical v2.2.5 through dev). A markdown-file agent
// gets its own rules appended after the config ones and wins; the
// director agent, registered by this plugin, does not.
//
// The correction re-asserts the parity the file agent gets. The
// session.prompt hook fires inside the prompt request — awaited, before
// admission and wake, so before the runner builds the first tool
// snapshot (packages/core/src/session/prompt.ts; the runner's drain
// starts one tick after wake) — and inside it this activation registers
// a NEW agent transform. Transforms replay in registration order on
// every agent-state rebuild, so one registered after the config
// plugin's appends the definition's rules last on every rebuild,
// forever: the definition's allows become the last matching rule and
// the tools survive the strip check. The registration is one-time per
// activation: the handler flips the flag synchronously, before the
// awaited transform, and resets it in the catch, so the check-and-set
// runs in the handler fiber across no await — two concurrent first
// prompts cannot both register. A failed transform retries on the next
// prompt when prompts don't overlap; a prompt firing while a failing
// transform is still in flight sees the flag set and skips, so its
// retry lands on the prompt after next. A plugin reload brings a fresh
// activation whose own first prompt registers its own transform —
// duplicate rules are harmless under last-match-wins. A host without
// the prompt hook logs the error below once at registration and skips
// the re-assert; a host with the hook but no agent domain to transform
// returns silently per prompt, where a per-prompt log would spam. The
// strip stands as before this fix either way.
export async function registerPermissionReassert(
  ctx: HostContext,
  directorPermissions: AgentDefinition["permissions"],
  debug: DebugLog,
): Promise<{ dispose: () => Promise<void> } | undefined> {
  let reasserted = false;
  try {
    if (!ctx.session?.hook) {
      console.error(
        `[director] permission re-assert unavailable: the host session domain doesn't have a prompt hook, so the re-assert can't register — the config floor's deny keeps stripping the write-half tools from the director agent`,
      );
    }
    const registration = await ctx.session?.hook?.("prompt", async () => {
      if (!ctx.agent || reasserted || directorPermissions.length === 0) return;
      // The flag flips before the await: the check-and-set is
      // synchronous in this fiber, so a concurrent prompt sees it set.
      reasserted = true;
      try {
        await ctx.agent.transform((editor) => {
          editor.update("director", (agent: AgentRow) => {
            agent.permissions.push(...directorPermissions);
          });
        });
        debug("agent.permissions.reasserted", {});
      } catch (error) {
        reasserted = false;
        // Not flagged as reasserted: the next prompt retries. A
        // persistent failure logs once per prompt, which is the
        // visible shape of a broken re-assert.
        console.error(`[director] permission re-assert failed: ${error}`);
      }
    });
    return registration ?? undefined;
  } catch (error) {
    console.error(
      `[director] permission re-assert registration skipped: ${error}`,
    );
    return undefined;
  }
}
