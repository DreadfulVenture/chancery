"""Test dispatch over the mcp_commands registry.

Mirrors the daemon's command path — registry lookup, pydantic validation
wrapped as ToolError with the daemon's detail rendering, then the handler
on a composed ToolContext — so a test exercises the same seam the wire
does. Import sandbox before this module: the daemon constants it binds
resolve against the relocated environment (the same contract every test
module follows for its own imports).
"""

from __future__ import annotations

import pydantic

from memory_store.mcp_commands import ALL_COMMANDS
from memory_store.mcp_commands.command import ToolContext, ToolError
from memory_store.server.daemon import (
    CURSOR_HOOK_COMMAND,
    CURSOR_HOOKS_PATH,
    FLOOR_RULE_PATH,
    emit_record,
    render_tool_matcher,
    write_floor,
)


class Harness:
    """The command surface composed for a test.

    call(name, **kwargs) validates the arguments against the command's
    model and dispatches, the way the daemon does. `sync` wires the emit
    hook the wire tests assert on; without one the context keeps the
    no-op defaults, which is what the plain verb tests want. The render
    paths default to the daemon constants (already relocated by sandbox),
    so an on_write that carries them renders exactly what the daemon's
    would."""

    def __init__(
        self,
        store,
        machine_id,
        sync=None,
        floor_path: str = "",
        floor_rule_path: str | None = None,
        cursor_hooks_path: str | None = None,
        cursor_hook_command: str | None = None,
    ):
        self.store = store
        self.sync = sync
        self.floor_path = floor_path
        self.floor_rule_path = FLOOR_RULE_PATH if floor_rule_path is None else floor_rule_path
        self.cursor_hooks_path = (
            CURSOR_HOOKS_PATH if cursor_hooks_path is None else cursor_hooks_path
        )
        self.cursor_hook_command = (
            CURSOR_HOOK_COMMAND if cursor_hook_command is None else cursor_hook_command
        )
        self.tool_matcher = None
        if sync is None:
            self.ctx = ToolContext(store=store, machine_id=machine_id)
        else:
            self.ctx = ToolContext(
                store=store,
                machine_id=machine_id,
                emit=self._emit,
                on_write=self._on_write,
            )

    def _emit(self, kind: str, payload: dict, record_id=None) -> bool:
        return emit_record(self.sync, kind, payload, record_id)

    def _on_write(self) -> None:
        if self.floor_path:
            write_floor(self.store, self.floor_path, self.floor_rule_path)
        self.tool_matcher = render_tool_matcher(
            self.store, self.cursor_hooks_path, self.cursor_hook_command, self.tool_matcher
        )

    def call(self, name: str, **kwargs) -> dict:
        command = next((c for c in ALL_COMMANDS if c.name == name), None)
        if command is None:
            raise ToolError(f"unknown tool {name!r}")
        try:
            parsed = command.model.model_validate(kwargs)
        except pydantic.ValidationError as error:
            details = "; ".join(
                f"{'.'.join(str(part) for part in item['loc'])}: {item['msg']}"
                for item in error.errors()[:5]
            )
            raise ToolError(details) from None
        return command.handle(self.ctx, parsed)
