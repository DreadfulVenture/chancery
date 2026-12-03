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

export async function registerAgent(
  ctx: HostContext,
  debug: DebugLog,
): Promise<void> {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  try {
    const definition = loadAgentDefinition(
      readFileSync(join(moduleDir, "agent", "director.md"), "utf8"),
    );
    await ctx.agent?.transform((editor) => {
      applyAgentDefinition(definition)(editor);
      // Inside the transform: a host without the domain doesn't run it,
      // so the span cannot claim a registration that did not happen.
      debug("agent.registered", {});
    });
  } catch (error) {
    console.error(`[director] agent registration skipped: ${error}`);
  }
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
