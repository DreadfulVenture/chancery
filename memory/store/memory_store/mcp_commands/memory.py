"""The memory domain (ADR 20261110-commands-grouped-by-domain): remember,
update, forget — the deliberate pool's write verbs. Forgetting reaches
memory rows and nothing else; every other domain removes its own rows
through its own family. The gate on the floor is a stated precondition,
not a state machine: the agent puts the rule to the user in chat and
waits for an answer, then writes it active. The user has no way to call
a tool, so a confirmation step could only ever be the writing agent
confirming its own work.
"""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime
from typing import Literal, get_args

import pydantic
from pydantic import BaseModel, Field
from pydantic.json_schema import SkipJsonSchema

from memory_store.capture import detect_project_resolution, project_type_of
from memory_store.mcp_commands.command import Command, ToolContext, ToolError, commands
from memory_store.store import MAX_MEMORY_CHARS, UNRECORDED_CONVERSATION

SourceLabel = Literal[
    "correction",
    "convention",
    "decision",
    "fact",
    "insight",
    "preference",
    "rule",
    "stated",
    "task",
]
DELIBERATE_LABELS = set(get_args(SourceLabel))

# memory_forget reaches memory rows and nothing else; each other domain
# removes its own rows through its own family (ADR
# 20261110-commands-grouped-by-domain). The map is the refusal's pointer.
MEMORY_TABLES = ("working_memory", "agent_memory", "episodic_memory")
REMOVED_ELSEWHERE = {
    "tool_rules": "tool_rule_remove(rule_id=<tr_ id>)",
    "situational_rules": "rule_forget(rule_id=<id>)",
    "persona_rules": "persona_update(rule_id=<id>, status='retired')",
}

RECONCILE_HINT = (
    "Similar memories exist. Review with memory_get and reconcile: "
    "memory_update the row that should hold the point and memory_forget "
    "the redundant one — or accept as distinct."
)

# Consolidating duplicates makes rows longer, and past the injection budget
# recall keeps only the head and tail. Silent at write time otherwise: the
# middle is lost on every later read, not on this call.
OVER_BUDGET_HINT = (
    "Over the injection budget — recall will drop the middle of this memory. "
    "Split it, or tighten it so the whole thing survives."
)


def record_payload(store, table: str, row_id: str) -> dict | None:
    """The wire-shaped row a mutation's sync record carries. The columns
    are the record contract's (memory_store.sync); the deliberate home
    carries its session as the resolution (the registry triple), never a
    session id — each machine resolves the same conversation to its own
    registry row."""
    columns = {
        "working_memory": (
            "id, content, source, timestamp, session_id, importance, "
            "metadata_json, veracity, author_id, author_type, kind, "
            "project, origin, app, captured_by"
        ),
        "episodic_memory": (
            "id, content, source, timestamp, session_id, importance, "
            "metadata_json, veracity, project, origin, app, summary_of"
        ),
    }.get(table)
    if table == "agent_memory":
        return store.agent_record_payload(row_id)
    if columns is None:
        return None
    row = store.conn.execute(f"SELECT {columns} FROM {table} WHERE id = ?", (row_id,)).fetchone()
    if row is None:
        return None
    payload = dict(row)
    payload["metadata"] = json.loads(payload.pop("metadata_json", None) or "{}")
    return payload


class RememberInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    content: str = Field(description="The memory content.")
    source: str = Field(
        default="",
        description="Classification label.",
        json_schema_extra={"enum": sorted(DELIBERATE_LABELS)},
    )
    scope: Literal["project", "global"] = Field(
        default="project",
        description=(
            "Ranking metadata only, never a filter. 'project' "
            "(default) affinity-boosts the row in its project's "
            "recall once ranking consumes it; 'global' stays "
            "neutral everywhere. Pass 'global' only for facts "
            "that hold across every project."
        ),
    )
    importance: float = Field(default=0.5, description="0.0-1.0.")
    veracity: str = Field(
        default="unknown",
        description="stated | inferred | tool | imported | unknown.",
    )
    cwd: str | None = Field(
        default=None,
        description=(
            "Session working directory; the client injects it and "
            "the project is resolved from it. Pass it only when a "
            "result came back with an empty project stamp."
        ),
    )
    app: SkipJsonSchema[str] = Field(
        description="The calling client, read off the MCP connection by the daemon."
    )
    author_type: SkipJsonSchema[str | None] = Field(
        default=None, description="Daemon-decided attribution."
    )
    initiator: SkipJsonSchema[str] = Field(
        default="", description="Daemon-decided lineage initiator."
    )
    conversation_id: SkipJsonSchema[str | None] = Field(
        default=None,
        description="The calling session (plugin-injected).",
    )


class UpdateInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    id: str = Field(description="Row id to correct.")
    content: str | None = Field(default=None, description="Replacement text.")
    source: str | None = Field(
        default=None,
        description="Classification label.",
        json_schema_extra={"enum": sorted(DELIBERATE_LABELS)},
    )
    importance: float | None = Field(default=None, description="0.0-1.0.")
    veracity: str | None = Field(
        default=None,
        description="stated | inferred | tool | imported | unknown.",
    )


class ForgetInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    table: str = Field(
        description="The row's table.",
        json_schema_extra={"enum": list(MEMORY_TABLES)},
    )
    id: str = Field(description="Row id to forget.")


def remember(ctx: ToolContext, args: RememberInput) -> dict:
    """Store a deliberate memory. `source` is the classification label;
    provenance is the session registry — the client-injected
    `conversation_id` resolves (or creates) a registry row the write
    links to, so "why was this written?" walks row -> session ->
    history. A call with no conversation (bare scripts) anchors to the
    provenance-unrecorded placeholder instead of fabricating one. The
    project column is resolved from `cwd`, never fabricated and never
    taken as a name. No context -> empty project.
    `author_type` and `initiator` arrive daemon-decided (the gate
    strips any model-supplied value): attribution and lineage are the
    daemon's call, never the writer's (PRD 20261114-lineage-gated-writes)."""
    content = (args.content or "").strip()
    if not content:
        raise ToolError("content is required")
    label = (args.source or "").strip() or "fact"
    if label not in DELIBERATE_LABELS:
        raise ToolError(f"unknown source label {label!r}; use one of {sorted(DELIBERATE_LABELS)}")
    project, step = detect_project_resolution(args.cwd) if args.cwd else ("", "")
    project_type = project_type_of(step)
    conversation_id = (args.conversation_id or "").strip() or None
    session_id = ctx.store.get_or_create_session(
        # The machine is this daemon's, always — even a contextless
        # write knows where it ran. Only the conversation can be
        # unknown, and only the MIGRATED legacy pool anchors to the
        # legacy placeholder machine.
        machine=ctx.machine_id,
        tool=args.app,
        client_conversation_id=conversation_id or UNRECORDED_CONVERSATION,
        project=project if conversation_id else "",
        project_type=project_type if conversation_id else "",
        # The gate decided this value (client-declared when it had to
        # create an unregistered conversation, else the stored one);
        # defaulting here would stamp a fresh row legacy-human and
        # fail the gate open on the caller's next write.
        initiator=args.initiator,
    )
    row_id = f"m{time.time_ns():x}"
    ctx.store.upsert_agent(
        {
            "id": row_id,
            "session_id": session_id,
            "scope": args.scope,
            "content": content,
            "source": label,
            "kind": "speech",
            # The write nudge asks the store for deliberate writes newer
            # than a watermark, and that question is asked of timestamp.
            # An unstamped row is invisible to it, so writing one would
            # never satisfy the nudge that asked for it. Sub-second
            # precision because the comparison is strictly greater-than
            # and two writes can land in the same second.
            "timestamp": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
            "importance": args.importance,
            "veracity": args.veracity,
            # Attribution only ever arrives daemon-stamped ("agent" for
            # a conversation with no human voice in it); the model has
            # no author argument to fill (PRD 20261114).
            "author_type": args.author_type,
            "project": project,
            "app": args.app,
        }
    )
    result = {
        "status": "ok",
        "id": row_id,
        "source": label,
        "project": project,
        "similar_to": ctx.store.similar_to(row_id, content),
    }
    hints = [RECONCILE_HINT] if result["similar_to"] else []
    if len(content) > MAX_MEMORY_CHARS:
        result["over_budget"] = {"chars": len(content), "budget": MAX_MEMORY_CHARS}
        hints.append(OVER_BUDGET_HINT)
    if hints:
        result["hint"] = " ".join(hints)
    payload = record_payload(ctx.store, "agent_memory", result["id"])
    if payload:
        ctx.emit("agent_memory", payload)
    ctx.on_write()
    return result


def update(ctx: ToolContext, args: UpdateInput) -> dict:
    """Correct a memory in place, keeping its id and provenance.
    Forget-then-remember loses the id and reads as two unrelated
    records; a memory that was wrong should end up corrected, not
    contradicted by a newer neighbour. The id routes itself: the
    deliberate home is agent_memory, whose working-memory stragglers
    (replayed records between boots) are edited in place the same
    way."""
    row_id = (args.id or "").strip()
    if not row_id:
        raise ToolError("id is required")
    content = args.content
    source = args.source
    importance = args.importance
    veracity = args.veracity
    if content is None and source is None and importance is None and veracity is None:
        raise ToolError("nothing to update: pass content, source, importance, or veracity")
    row = ctx.store.agent_row(row_id)
    where = "agent_memory"
    if row is None:
        where = "working_memory"
        row = ctx.store.conn.execute(
            "SELECT * FROM working_memory WHERE id = ?", (row_id,)
        ).fetchone()
        if row is None:
            # Recall hands out both tiers, so an episodic id arriving here is
            # the caller following the correction instruction without reading
            # the tier. Say where that row goes instead of "not found", which
            # reads as a broken tool and invites a retry.
            episodic = ctx.store.conn.execute(
                "SELECT 1 FROM episodic_memory WHERE id = ?", (row_id,)
            ).fetchone()
            if episodic is not None:
                raise ToolError(
                    f"{row_id} is an episodic summary, which is not edited: forget it "
                    "with memory_forget (table episodic_memory) and store anything "
                    "true as a new memory"
                )
            raise ToolError(f"no working memory {row_id}")
    merged = dict(row)
    if content is not None:
        content = content.strip()
        if not content:
            raise ToolError("content cannot be emptied; use memory_forget")
        merged["content"] = content
    if source is not None:
        label = source.strip()
        if label not in DELIBERATE_LABELS:
            raise ToolError(
                f"unknown source label {label!r}; use one of {sorted(DELIBERATE_LABELS)}"
            )
        merged["source"] = label
    if importance is not None:
        merged["importance"] = importance
    if veracity is not None:
        merged["veracity"] = veracity
    if where == "agent_memory":
        ctx.store.upsert_agent(merged, force=True)
    else:
        merged["metadata"] = json.loads(merged.pop("metadata_json", None) or "{}")
        ctx.store.upsert_capture(merged, force=True)
    # Content changed → the old adjudication is stale: pairs naming this
    # row may now duplicate something else and should re-flag.
    if content is not None:
        ctx.store.clear_dedup_verdicts(row_id)
    result = {
        "status": "ok",
        "id": row_id,
        "source": merged["source"],
        "content": merged["content"],
    }
    if len(merged["content"]) > MAX_MEMORY_CHARS:
        result["over_budget"] = {
            "chars": len(merged["content"]),
            "budget": MAX_MEMORY_CHARS,
        }
        result["hint"] = OVER_BUDGET_HINT
    # The route resolves after the write, from row presence — the one
    # source of truth, shared with the pre-write route above: the edit
    # rides the agent_memory kind when the agent row exists, the memory
    # kind for a straggler edit. The pre-write route picks the upsert
    # table; this resolves post-write from row presence — a twin a
    # concurrent apply creates between the two checks self-corrects at
    # the next boot's drain fold.
    routed = "agent_memory" if ctx.store.agent_row(row_id) else "working_memory"
    payload = record_payload(ctx.store, routed, result["id"])
    if payload:
        ctx.emit("agent_memory" if routed == "agent_memory" else "memory", payload)
    ctx.on_write()
    return result


def forget(ctx: ToolContext, args: ForgetInput) -> dict:
    """Delete a memory row by table and id, tombstoned so a delayed replay
    of the original write cannot resurrect it."""
    if not args.table or args.id in ("", None):
        raise ToolError("table and id are required")
    if args.table not in MEMORY_TABLES:
        if args.table in REMOVED_ELSEWHERE:
            raise ToolError(
                f"{args.table} is not memory; remove it with {REMOVED_ELSEWHERE[args.table]}"
            )
        raise ToolError(f"unsupported table {args.table!r}; {', '.join(MEMORY_TABLES)} only")
    # Deliberate ids (m-prefixed by the write path) tombstone BOTH homes
    # unconditionally: tombstones are idempotent where a home never held
    # the row, and a twin a concurrent apply creates before or during
    # this forget is refused at the apply-time guard instead of
    # surviving it. Capture ids never have a twin (the prefixes are the
    # write paths' contract), so they forget their one table and never
    # litter agent tombstones.
    homes = (
        ("agent_memory", "working_memory")
        if args.table in ("working_memory", "agent_memory") and str(args.id).startswith("m")
        else (args.table,)
    )
    for home in homes:
        ctx.store.forget(home, args.id)
        ctx.emit("forget", {"table": home, "id": args.id})
    ctx.on_write()
    return {"status": "ok", "forgotten": f"{args.table}:{args.id}"}


COMMANDS = commands(
    Command(
        name="memory_remember",
        description=(
            "Store a durable memory immediately. The user's corrections and "
            "rulings on your process must be stored with this tool IN THE "
            "SAME TURN, as the very next action — before amending plans, "
            "code, or responses. Deferring the write into plans or "
            "responses loses it when the task ends first. Write on ONE "
            "signal — do not wait for a pattern, repeat, or confirmation. "
            "`source` is the classification "
            "label: rule (situational, phrased 'When <situation>: <rule>'), "
            "correction, preference, convention, fact, or insight. Never "
            "requires approval — memory is the agent's own tool. This "
            "instruction lives in the tool definition, not in a stored "
            "rule, so it survives a DB reset. When the response carries "
            "similar_to, reconcile instead of stacking copies: memory_update "
            "the row that should hold the point and memory_forget the "
            "redundant one, or record the pair genuinely distinct with "
            "memory_mark_checked."
        ),
        model=RememberInput,
        handle=remember,
    ),
    Command(
        name="memory_update",
        description=(
            "Correct an existing working memory in place, keeping its id "
            "and provenance. Use this when a memory is wrong or has gone "
            "stale — stacking a corrected copy alongside it leaves recall "
            "returning both and no way to tell which one holds. Only the "
            "fields passed change. Working memory only: an episodic row is "
            "a machine-written summary, so forget it with memory_forget "
            "rather than rewriting it."
        ),
        model=UpdateInput,
        handle=update,
    ),
    Command(
        name="memory_forget",
        description=(
            "Delete a memory row by table and id. The delete is tombstoned "
            "so a delayed replay of the original write cannot resurrect it. "
            "Use this for a memory that should not exist at all; a memory "
            "that is merely wrong is memory_update's job, which keeps the "
            "id. Neither needs permission. Rules are not memories: a "
            "situational rule goes with rule_forget, a tool rule with "
            "tool_rule_remove, a floor rule with persona_update."
        ),
        model=ForgetInput,
        handle=forget,
    ),
)
