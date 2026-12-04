"""The store's MCP command surface, scoped by domain.

Each module defines its commands against mcp_commands.command.Command —
name, description, pydantic input model (validation and the published
schema from one definition), handler — and exports them via
commands(...). This file is barrel exports only.
"""

from memory_store.mcp_commands import (
    compliance,
    dedup,
    entity,
    kb,
    memory,
    persona,
    recall,
    rules,
    tool_rule,
)
from memory_store.mcp_commands.command import Command, ToolContext, ToolError

TOOL_RULE_COMMANDS = tool_rule.COMMANDS

# Every command the daemon serves, in module order. Consumers dispatch by
# name over this tuple; a new domain appends its COMMANDS here.
ALL_COMMANDS = (
    *TOOL_RULE_COMMANDS,
    *memory.COMMANDS,
    *recall.COMMANDS,
    *kb.COMMANDS,
    *dedup.COMMANDS,
    *persona.COMMANDS,
    *rules.COMMANDS,
    *compliance.COMMANDS,
    *entity.COMMANDS,
)

__all__ = [
    "ALL_COMMANDS",
    "TOOL_RULE_COMMANDS",
    "Command",
    "ToolContext",
    "ToolError",
    "compliance",
    "dedup",
    "entity",
    "kb",
    "memory",
    "persona",
    "recall",
    "rules",
]
