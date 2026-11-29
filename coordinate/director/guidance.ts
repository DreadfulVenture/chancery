// The shipped guidance files' frontmatter mapped onto their definitions:
// the agent definition the plugin registers, the skills, and the commands.
// Exported for the tests and the package load check.

import { FrontmatterError, parseFrontmatter } from "./frontmatter.ts";
import type { FrontmatterValue } from "./frontmatter.ts";

// V1 action names onto the v2 tool actions, the same mapping the host
// applies when it reads a legacy agent file (normalizeAction,
// packages/core/src/v1/config/migrate.ts), so the shipped rules keep
// matching whatever spelling the floor uses.
function normalizeAction(action: string): string {
  if (action === "write" || action === "patch" || action === "apply_patch")
    return "edit";
  if (action === "task") return "subagent";
  if (action === "bash") return "shell";
  return action;
}

export type AgentDefinition = {
  description?: string;
  mode?: string;
  system: string;
  permissions: Array<{ action: string; resource: string; effect: string }>;
  request?: { body?: Record<string, unknown> };
};

function effectOf(effect: string): string {
  if (!["allow", "deny", "ask"].includes(effect))
    throw new FrontmatterError(`unknown permission effect: ${effect}`);
  return effect;
}

// One permission map entry (an action onto a bare effect, or onto a
// resource/effect map), normalized onto the host's action names.
function agentPermissionsOf(
  action: string,
  rule: FrontmatterValue,
): AgentDefinition["permissions"] {
  const normalized = normalizeAction(action);
  if (typeof rule === "string") {
    return [{ action: normalized, resource: "*", effect: effectOf(rule) }];
  }
  if (typeof rule !== "object" || rule === null)
    throw new FrontmatterError(
      `permission for ${action} must be an effect or a map`,
    );
  const permissions: AgentDefinition["permissions"] = [];
  for (const [resource, effect] of Object.entries(rule)) {
    if (typeof effect !== "string")
      throw new FrontmatterError(
        `permission effect for ${action} ${resource} must be a string`,
      );
    permissions.push({
      action: normalized,
      resource,
      effect: effectOf(effect),
    });
  }
  return permissions;
}

// The agent definition file's frontmatter, mapped onto the host's
// Agent.Info fields. The permission map's shape is the legacy one (an
// action to a bare effect, or to a resource/effect map); temperature rides
// the request body overlay the same way the host's own migration puts it.
export function loadAgentDefinition(text: string): AgentDefinition {
  const { data, body } = parseFrontmatter(text);
  const allowed = ["description", "mode", "temperature", "permission"];
  const unknown = Object.keys(data).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw new FrontmatterError(
      `unknown agent frontmatter fields: ${unknown.join(", ")}`,
    );
  const definition: AgentDefinition = { system: body.trim(), permissions: [] };
  if (data.description !== undefined && typeof data.description !== "string")
    throw new FrontmatterError("description must be a string");
  if (typeof data.description === "string")
    definition.description = data.description;
  if (data.mode !== undefined && typeof data.mode !== "string")
    throw new FrontmatterError("mode must be a string");
  if (typeof data.mode === "string") {
    if (!["primary", "subagent", "all"].includes(data.mode))
      throw new FrontmatterError(`unknown agent mode: ${data.mode}`);
    definition.mode = data.mode;
  }
  const temperature = data.temperature;
  if (temperature !== undefined && typeof temperature !== "number")
    throw new FrontmatterError("temperature must be a number");
  if (temperature !== undefined) definition.request = { body: { temperature } };
  const permissionMap = data.permission;
  if (permissionMap !== undefined) {
    if (typeof permissionMap !== "object" || permissionMap === null)
      throw new FrontmatterError("permission must be a map");
    for (const [action, rule] of Object.entries(permissionMap)) {
      definition.permissions.push(...agentPermissionsOf(action, rule));
    }
  }
  return definition;
}

export type SkillDefinition = {
  name: string;
  description?: string;
  body: string;
};

// A skill file's frontmatter: exactly the two fields the shipped skills
// carry. Exported for the tests and the package load check.
export function loadSkillDefinition(text: string): SkillDefinition {
  const { data, body } = parseFrontmatter(text);
  const unknown = Object.keys(data).filter(
    (key) => key !== "name" && key !== "description",
  );
  if (unknown.length)
    throw new FrontmatterError(
      `unknown skill frontmatter fields: ${unknown.join(", ")}`,
    );
  if (typeof data.name !== "string")
    throw new FrontmatterError("skill frontmatter needs a name");
  if (data.description !== undefined && typeof data.description !== "string")
    throw new FrontmatterError("description must be a string");
  const definition: SkillDefinition = { name: data.name, body: body.trim() };
  if (typeof data.description === "string")
    definition.description = data.description;
  return definition;
}

export type CommandFile = {
  name: string;
  description?: string;
  agent?: string;
  template: string;
};

// A command file's frontmatter: exactly description and agent, and the
// body as the prompt template. The file's stem is the command name.
// Exported for the tests and the package load check.
export function loadCommandDefinition(file: string, text: string): CommandFile {
  const { data, body } = parseFrontmatter(text);
  const unknown = Object.keys(data).filter(
    (key) => key !== "description" && key !== "agent",
  );
  if (unknown.length)
    throw new FrontmatterError(
      `unknown command frontmatter fields in ${file}: ${unknown.join(", ")}`,
    );
  if (data.description !== undefined && typeof data.description !== "string")
    throw new FrontmatterError(`${file}: description must be a string`);
  if (data.agent !== undefined && typeof data.agent !== "string")
    throw new FrontmatterError(`${file}: agent must be a string`);
  const definition: CommandFile = {
    name: file.replace(/\.md$/, ""),
    template: body.trim(),
  };
  if (typeof data.description === "string")
    definition.description = data.description;
  if (typeof data.agent === "string") definition.agent = data.agent;
  return definition;
}
