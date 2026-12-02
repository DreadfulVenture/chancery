"""The persona domain (ADR 20261110-commands-grouped-by-domain): the
operator's floor — always-on rules rendered into every session. The gate
on the floor is a stated precondition, not a state machine: the agent
puts the rule to the user in chat and waits for an answer, then writes
it active. The user has no way to call a tool, so a confirmation step
could only ever be the writing agent confirming its own work. Cap
enforcement (the global floor budget) lives in the store; the tool layer
surfaces the refusal with roster accounting."""

from __future__ import annotations

import time

import pydantic
from pydantic import BaseModel, Field

from memory_store.mcp_commands.command import Command, ToolContext, ToolError, commands
from memory_store.store import DEFAULT_PERSONA_TOPIC


class CodifyInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    statement: str = Field(description="The rule text.")
    topic: str = Field(
        default="",
        description=(
            "Heading the rule renders under in the published floor "
            "(free text, e.g. comments, communication, git, review). "
            "Call persona_list first and reuse an existing topic "
            "unless the rule genuinely starts a new one."
        ),
    )
    provenance: str | None = Field(default=None, description="Where it came from.")


class UpdateInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    rule_id: int = Field(description="The rule to edit.")
    statement: str | None = Field(default=None, description="New rule text.")
    status: str | None = Field(
        default=None,
        json_schema_extra={"enum": ["active", "retired"]},
    )
    topic: str | None = Field(default=None, description="New heading for the rule.")


class ReinforceInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    rule_id: int = Field(description="The rule that was applied.")


class ListInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")


def codify(ctx: ToolContext, args: CodifyInput) -> dict:
    """Write an active floor rule. The user has already agreed to it in
    conversation — nothing here can check that, which is the whole
    reason the precondition is stated rather than enforced.

    Enforces the global budget; an over-budget write is refused with
    the roster attached so the compensating trade is composed
    in-session. Any rule may be reworded or retired to make room, via
    ordinary persona_update calls, then retry."""
    statement = (args.statement or "").strip()
    if not statement:
        raise ToolError("statement is required")
    rule_id = int(time.time_ns() % (10**9))
    result = ctx.store.upsert_persona(
        {
            "id": rule_id,
            "statement": statement,
            "status": "active",
            "topic": args.topic or DEFAULT_PERSONA_TOPIC,
            "provenance": args.provenance,
            "origin_machine": ctx.machine_id,
        }
    )
    if result["status"] == "refused":
        return {
            "status": "refused",
            "reason": "floor budget exceeded",
            "budget_state": result["budget_state"],
            "hint": "reword or retire any rule (persona_update) to make room, then retry",
        }
    result["id"] = rule_id
    ctx.on_write()
    row = ctx.store.conn.execute(
        "SELECT id, statement, status, topic, origin_machine, "
        "provenance FROM persona_rules WHERE id = ?",
        (result["id"],),
    ).fetchone()
    if row:
        payload = dict(row)
        payload["target"] = "persona"
        ctx.emit("rule", payload)
    return result


def update(ctx: ToolContext, args: UpdateInput) -> dict:
    """Reword, retopic, or retire any floor rule. Budget enforced at the
    write; refusal carries roster accounting for composing the trade.
    Same precondition as persona_codify: the user agreed to this edit in
    chat first."""
    if not args.rule_id:
        raise ToolError("rule_id is required")
    row = ctx.store.conn.execute(
        "SELECT statement, status, topic FROM persona_rules WHERE id = ?", (args.rule_id,)
    ).fetchone()
    if row is None:
        raise ToolError(f"no persona rule {args.rule_id}")
    result = ctx.store.upsert_persona(
        {
            "id": args.rule_id,
            "statement": args.statement or row["statement"],
            "status": args.status or row["status"],
            "topic": args.topic if args.topic is not None else row["topic"],
        }
    )
    ctx.on_write()
    emit_row = ctx.store.conn.execute(
        "SELECT id, statement, status, topic, origin_machine, "
        "provenance FROM persona_rules WHERE id = ?",
        (result.get("id") or args.rule_id,),
    ).fetchone()
    if emit_row:
        payload = dict(emit_row)
        payload["target"] = "persona"
        ctx.emit("rule", payload)
    return result


def reinforce(ctx: ToolContext, args: ReinforceInput) -> dict:
    """Record that a floor rule was applied this session."""
    if not args.rule_id:
        raise ToolError("rule_id is required")
    ctx.store.apply_feedback(args.rule_id, "persona", "apply", 1.0, ctx.machine_id)
    return {"status": "ok", "reinforced": args.rule_id}


def list_rules(ctx: ToolContext, args: ListInput) -> dict:
    rows = ctx.store.conn.execute(
        """SELECT id, statement, status, topic, apply_count, last_applied_at,
                  created_at, updated_at
           FROM persona_rules WHERE status != 'retired'
           ORDER BY topic, id"""
    ).fetchall()
    return {"status": "ok", "count": len(rows), "rules": [dict(r) for r in rows]}


COMMANDS = commands(
    Command(
        name="persona_codify",
        description=(
            "Write a floor rule (always-on, every session, every project). "
            "PRECONDITION: propose the rule to the user in chat, in full, "
            "and wait for an answer before calling this. Unlike a memory, "
            "which is yours to write, the floor is text the user pays for on "
            "every request — the user decides what goes in it. The floor has a "
            "global character budget; an over-budget write is refused with "
            "the roster — reword or retire a rule to make room, then retry."
        ),
        model=CodifyInput,
        handle=codify,
    ),
    Command(
        name="persona_list",
        description="List floor rules with budget accounting.",
        model=ListInput,
        handle=list_rules,
    ),
    Command(
        name="persona_update",
        description=(
            "Reword, retopic, or retire any floor rule. Budget enforced at "
            "the write; refusal carries roster accounting for composing "
            "the trade."
        ),
        model=UpdateInput,
        handle=update,
    ),
    Command(
        name="persona_reinforce",
        description="Record that a floor rule was applied this session.",
        model=ReinforceInput,
        handle=reinforce,
    ),
)
