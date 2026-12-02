"""The knowledge-base domain (ADR 20261110-commands-grouped-by-domain):
the standing per-project doc's agent-facing read. The doc is composed by
sleep; correcting it is correcting any memory, so the write verbs live in
the memory domain and this module is read-only by design."""

from __future__ import annotations

import pydantic
from pydantic import BaseModel, Field
from pydantic.json_schema import SkipJsonSchema

from memory_store.mcp_commands.command import Command, ToolContext, commands
from memory_store.store import elide_content


class KnowledgeReadInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    project: str = Field(default="", description="Project name (repo). Empty = all projects.")
    conversation_id: SkipJsonSchema[str | None] = Field(
        default=None,
        description="The calling session (plugin-injected); fetches its deferred facts.",
    )


def knowledge_read(ctx: ToolContext, args: KnowledgeReadInput) -> dict:
    """The standing knowledge-base doc per project (or every project).
    Read-only by design: the doc is composed by sleep, and correcting
    it is correcting any memory — write the truer fact (a
    contradicting row wins by recency) or forget the row that carried
    a claim (its text rides the tombstone out of the sheet at the
    next build).

    A conversation whose client deferred its session-start facts gets
    them here, current content in ranked order, and the fetch clears
    that conversation's first-tool hold. The doc already arrived with
    the session-start block, so a call naming no project returns the
    facts alone."""
    name = (args.project or "").strip() or None
    conversation_id = (args.conversation_id or "").strip()
    deferred = ctx.store.session_facts_for(conversation_id) if conversation_id else None
    out: dict = {"status": "ok"}
    if deferred:
        facts = []
        for row in ctx.store.deliberate_rows(deferred["fact_ids"]):
            content, truncated = elide_content(row["content"])
            fact = {
                key: row.get(key)
                for key in ("id", "timestamp", "created_at", "veracity", "author_type")
            }
            fact["content"] = content
            if truncated:
                fact["truncated"] = True
            facts.append(fact)
        ctx.store.session_facts_mark_fetched(conversation_id)
        ctx.store.stamp_usage([(fact["id"], "working") for fact in facts])
        out["project"] = deferred["project"]
        out["facts"] = facts
        if name is None:
            return out
    docs = ctx.store.kb_current(name)
    ctx.store.stamp_usage([(doc["id"], "kb") for doc in docs])
    out["docs"] = docs
    return out


COMMANDS = commands(
    Command(
        name="knowledge_read",
        description=(
            "Read the project knowledge base: the standing composed doc "
            "per project (inputs lists the memory row ids it reflects). "
            "Correcting it is the same as correcting any memory: write "
            "the truer fact with memory_remember (it wins by recency at "
            "the next build) or forget the row that carried the claim "
            "(its text rides the tombstone out of the sheet). When the "
            "session-start block says this conversation's matched facts are "
            "waiting, call this with no arguments: it returns those facts "
            "(the doc already arrived with the block)."
        ),
        model=KnowledgeReadInput,
        handle=knowledge_read,
    ),
)
