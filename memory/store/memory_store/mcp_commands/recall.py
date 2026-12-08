"""The recall domain (ADR 20261110-commands-grouped-by-domain): the read
verbs over the judged tiers — explicit recall, per-session pointer
discovery, the metadata listing, and the by-id fetch. Usage stamps
originate only here (PRD 20261104, pull-based recall): every
agent-initiated read counts, machine-side lookups never do."""

from __future__ import annotations

import pydantic
from pydantic import BaseModel, Field

from memory_store.capture import resolve_project
from memory_store.mcp_commands.command import Command, ToolContext, ToolError, commands
from memory_store.recall import explicit_recall, fts_search_working
from memory_store.store import elide_content

MEMORY_TABLES = ("working_memory", "agent_memory", "episodic_memory")
POINTER_PREVIEW_CHARS = 120
POINTER_DEFAULT_LIMIT = 8
LIST_DEFAULT_LIMIT = 50


class RecallInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    query: str = Field(description="Natural-language query.")
    limit: int = Field(default=12, description="Maximum results.")
    project: str | None = Field(
        default=None,
        description="Optional override; resolved from cwd by default.",
    )
    cwd: str | None = Field(
        default=None, description="Session working directory (plugin-injected)."
    )


class FindConversationsInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    query: str = Field(description="Natural-language query.")
    limit: int = Field(default=POINTER_DEFAULT_LIMIT, description="Maximum pointers (default 8).")


class ListInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    table: str = Field(
        default="working_memory",
        description="Default working_memory.",
        json_schema_extra={"enum": list(MEMORY_TABLES)},
    )
    origin: str | None = Field(
        default=None, description="Filter: capture | deliberate | consolidated."
    )
    project: str | None = Field(default=None, description="Filter by project stamp.")
    source: str | None = Field(default=None, description="Filter by source label.")
    session_id: str | None = Field(
        default=None,
        description=(
            "One conversation's rows (summary_of on episodic; "
            "the provenance drill on agent_memory)."
        ),
    )
    limit: int = Field(default=LIST_DEFAULT_LIMIT, description="Maximum rows (default 50).")


class GetInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    id: str = Field(description="Row id.")
    table: str | None = Field(
        default=None,
        description="Override; resolved from the id prefix by default.",
        json_schema_extra={"enum": list(MEMORY_TABLES)},
    )


def recall(ctx: ToolContext, args: RecallInput) -> dict:
    """Explicit recall over the judged tiers: deliberate memories +
    episodic summaries, head+tail elided at 1200 chars. Raw captured
    turns are NOT content results — they surface as per-session pointers
    through memory_find_conversations, and full text is reached via
    memory_list(session_id=...) / memory_get. The length penalty does
    not apply on this channel. Project stamp from `cwd` (plugin-injected)
    or explicit override; no context -> no project boost."""
    if not (args.query or "").strip():
        raise ToolError("query is required")
    resolved_project = args.project or (resolve_project(args.cwd) if args.cwd else None)
    results = explicit_recall(
        ctx.store,
        args.query,
        limit=args.limit,
        project=resolved_project,
    )
    framed = []
    for result in results:
        row = dict(result)
        content, truncated = elide_content(row["content"])
        row["content"] = content
        if truncated:
            row["truncated"] = True
        framed.append(row)
    ctx.store.stamp_usage([(result["id"], result["tier"]) for result in results])
    return {
        "status": "ok",
        "count": len(framed),
        "project": resolved_project,
        "results": framed,
    }


def find_conversations(ctx: ToolContext, args: FindConversationsInput) -> dict:
    """Which raw conversations match a query — one pointer per session,
    never turn content. Discovery for the raw transcript tier: pull a
    conversation's actual turns with memory_list(session_id=...), one
    turn's full text with memory_get."""
    if not (args.query or "").strip():
        raise ToolError("query is required")
    matched: dict[str, dict] = {}
    for hit in fts_search_working(ctx.store.conn, args.query, k=120):
        row = ctx.store.conn.execute(
            """SELECT id, content, session_id, timestamp FROM working_memory
               WHERE id = ? AND origin = 'capture'""",
            (hit["id"],),
        ).fetchone()
        if row is None or not row["session_id"]:
            continue
        session = row["session_id"]
        # fts_search_working orders by rank, so the first hit seen for a
        # session is its best-matching turn and "best" is never replaced.
        entry = matched.setdefault(
            session,
            {
                "session_id": session,
                "matched_count": 0,
                "best": row,
            },
        )
        entry["matched_count"] += 1
    pointers = []
    for session, entry in matched.items():
        best = entry["best"]
        totals = ctx.store.conn.execute(
            """SELECT COUNT(*) AS n, MIN(timestamp) AS first_ts,
                      MAX(timestamp) AS last_ts
               FROM working_memory WHERE session_id = ?""",
            (session,),
        ).fetchone()
        # Already well under the injection budget, so elide_content here
        # could never fire; memory_list's preview slices the same way.
        preview = best["content"][:POINTER_PREVIEW_CHARS]
        pointers.append(
            {
                "session_id": session,
                "matched_count": entry["matched_count"],
                "total_count": totals["n"],
                "first_ts": totals["first_ts"],
                "last_ts": totals["last_ts"],
                "preview": preview,
                "tier": "pointer",
                "_best_id": best["id"],
            }
        )
    pointers.sort(key=lambda p: p["matched_count"], reverse=True)
    pointers = pointers[: max(args.limit, 0)]
    # The pointer surfaces a conversation; the row the agent actually
    # read into that pointer is the best-matching turn, which is what
    # the usage stamp marks (PRD 20261104, pull-based recall).
    ctx.store.stamp_usage([(p.pop("_best_id"), "working") for p in pointers])
    return {"status": "ok", "count": len(pointers), "pointers": pointers}


def list_rows(ctx: ToolContext, args: ListInput) -> dict:
    """Inventory over metadata — no content in the listing. Default view
    is the judged tiers (deliberate working rows; episodic with
    table='episodic_memory'), the check-before-write browse surface.
    session_id switches to one conversation's rows, chronological —
    the drill-down step from a summary's source_conversation or a
    find_conversations pointer; episodic mode answers 'which summaries
    cover this session' (summary_of keyed read). The deliberate pool's
    home is agent_memory, so the deliberate view and the agent session
    drill read it there, with the working-table stragglers still
    carrying the origin tag folded into the deliberate view."""
    table = args.table
    origin = args.origin
    project = args.project
    source = args.source
    session_id = args.session_id
    if table not in MEMORY_TABLES:
        raise ToolError(
            f"unsupported table {table!r}; working_memory, agent_memory or episodic_memory only"
        )
    if table == "agent_memory" and origin not in (None, "deliberate"):
        raise ToolError("agent_memory carries deliberate rows only")
    preview = POINTER_PREVIEW_CHARS
    deliberate_view = (
        table in ("working_memory", "agent_memory")
        and origin in (None, "deliberate")
        and not session_id
    )
    order = "timestamp ASC" if session_id else "timestamp DESC"
    if deliberate_view:
        # Both homes in one UNION ALL; the agent side joins the registry
        # so its session_id renders the same drill key the pointer
        # surfaces carry (the conversation id).
        clauses = ["1 = 1"]
        params: list = []
        if project:
            clauses.append("project = ?")
            params.append(project)
        if source:
            clauses.append("source = ?")
            params.append(source)
        rows = ctx.store.conn.execute(
            f"""SELECT * FROM (
                   SELECT a.id AS id, a.source AS source, a.timestamp AS timestamp,
                          s.client_conversation_id AS session_id,
                          a.importance AS importance, a.veracity AS veracity,
                          a.project AS project, 'deliberate' AS origin,
                          a.app AS app, a.kind AS kind,
                          length(a.content) AS length,
                          substr(a.content, 1, {preview}) AS preview
                   FROM agent_memory a LEFT JOIN session s ON a.session_id = s.id
                   UNION ALL
                   SELECT id AS id, source AS source, timestamp AS timestamp,
                          session_id AS session_id,
                          importance AS importance, veracity AS veracity,
                          project AS project, origin AS origin, app AS app, kind AS kind,
                          length(content) AS length,
                          substr(content, 1, {preview}) AS preview
                   FROM working_memory
                   WHERE origin = 'deliberate'
                     AND id NOT IN (SELECT id FROM agent_memory))
            WHERE {" AND ".join(clauses)}
            ORDER BY {order}
            LIMIT ?""",
            (*params, max(args.limit, 0)),
        ).fetchall()
    elif session_id and table == "agent_memory":
        # Provenance drill: one session's written rows through the
        # registry join — the drill key is the same conversation id the
        # pointer surfaces carry.
        drill = ["s.client_conversation_id = ?"]
        drill_params: list = [session_id]
        if project:
            drill.append("a.project = ?")
            drill_params.append(project)
        if source:
            drill.append("a.source = ?")
            drill_params.append(source)
        rows = ctx.store.conn.execute(
            f"""SELECT a.id, a.source, a.timestamp,
                       s.client_conversation_id AS session_id,
                       a.importance, a.veracity, a.project, 'deliberate' AS origin,
                       a.app, a.kind,
                       length(a.content) AS length,
                       substr(a.content, 1, {preview}) AS preview
                FROM agent_memory a LEFT JOIN session s ON a.session_id = s.id
                WHERE {" AND ".join(drill)}
                ORDER BY a.timestamp
                LIMIT ?""",
            (*drill_params, max(args.limit, 0)),
        ).fetchall()
    else:
        clauses: list[str] = []
        params: list = []
        if session_id:
            # Episodic rows link to their source conversation through
            # summary_of, not their own session_id (which is 'default').
            key = "summary_of" if table == "episodic_memory" else "session_id"
            clauses.append(f"{key} = ?")
            params.append(session_id)
        if origin:
            clauses.append("origin = ?")
            params.append(origin)
        elif not session_id:
            # Default view excludes the raw capture tier; the working
            # table's deliberate tier is served by the deliberate_view
            # union instead of this branch, so the default here only
            # reaches episodic rows, which are all consolidated.
            clauses.append("origin = 'consolidated'")
        if project:
            clauses.append("project = ?")
            params.append(project)
        if source:
            clauses.append("source = ?")
            params.append(source)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        # kind is a working-memory column only — episodic rows have no kind.
        kind_select = "kind" if table == "working_memory" else "'' AS kind"
        rows = ctx.store.conn.execute(
            f"""SELECT id, source, timestamp, session_id, importance, veracity,
                       project, origin, app, {kind_select},
                       length(content) AS length,
                       substr(content, 1, {preview}) AS preview
                FROM {table}{where}
                ORDER BY {order}
                LIMIT ?""",
            (*params, max(args.limit, 0)),
        ).fetchall()
    listing = [
        {
            "id": r["id"],
            "source": r["source"],
            "tier": "episodic" if table == "episodic_memory" else "working",
            "project": r["project"],
            "origin": r["origin"],
            "app": r["app"],
            "kind": r["kind"],
            "timestamp": r["timestamp"],
            "importance": r["importance"],
            "veracity": r["veracity"],
            "length": r["length"],
            "preview": r["preview"],
        }
        for r in rows
    ]
    ctx.store.stamp_usage([(r["id"], r["tier"]) for r in listing])
    return {"status": "ok", "count": len(listing), "table": table, "rows": listing}


def get(ctx: ToolContext, args: GetInput) -> dict:
    """Fetch one record by id. Ids route themselves: 'ep…' -> episodic,
    otherwise agent_memory first (the deliberate home) then working —
    recall cannot match ids (lexical search matches content), so this
    is the verification path for a specific record."""
    row_id = (args.id or "").strip()
    if not row_id:
        raise ToolError("id is required")
    if args.table:
        if args.table not in MEMORY_TABLES:
            raise ToolError(
                f"unsupported table {args.table!r}; working_memory, agent_memory "
                "or episodic_memory only"
            )
        homes: tuple[str, ...] = (args.table,)
    elif row_id.startswith("ep"):
        homes = ("episodic_memory",)
    else:
        homes = ("agent_memory", "working_memory")
    row = None
    for home in homes:
        row = ctx.store.conn.execute(f"SELECT * FROM {home} WHERE id = ?", (row_id,)).fetchone()
        if row is not None:
            ctx.store.stamp_usage(
                [(row_id, "episodic" if home == "episodic_memory" else "working")]
            )
            return {"status": "ok", "found": True, "table": home, "record": dict(row)}
    tombstoned = any(ctx.store.is_tombstoned(home, row_id) for home in homes)
    return {"status": "ok", "found": False, "table": homes[0], "tombstoned": tombstoned}


COMMANDS = commands(
    Command(
        name="memory_recall",
        description=(
            "Search the judged tiers: deliberate memories and episodic "
            "summaries, head+tail elided at 1200 chars (truncated: true) "
            "with full rows one memory_get away. Episodic rows carry "
            "source_conversation, the session they summarize. Raw captured "
            "turns are NOT returned here — discover which conversations "
            "matched with memory_find_conversations, then pull turns with "
            "memory_list(session_id=...)."
        ),
        model=RecallInput,
        handle=recall,
    ),
    Command(
        name="memory_find_conversations",
        description=(
            "Which raw conversations match a query — one pointer per "
            "session (matched turn count, time span, first-line preview), "
            "strongest first, never turn content. The drill-down path: "
            "memory_list(session_id=...) for the conversation's rows, "
            "memory_get for one turn's full text."
        ),
        model=FindConversationsInput,
        handle=find_conversations,
    ),
    Command(
        name="memory_list",
        description=(
            "Inventory over metadata — no content rows. Default view: the "
            "judged tiers (deliberate memories; episodic summaries with "
            "table='episodic_memory') for check-before-write. session_id "
            "switches to one conversation's rows chronologically — the "
            "drill-down from a summary's source_conversation or a "
            "find_conversations pointer; episodic mode with session_id "
            "answers 'which summaries cover this session'. Full text of "
            "any row: memory_get."
        ),
        model=ListInput,
        handle=list_rows,
    ),
    Command(
        name="memory_get",
        description=(
            "Fetch one record by id: full row with veracity/tier framing. "
            "recall is query-based and cannot match ids, so use this to "
            "verify or inspect a specific record (id prefix routes the "
            "table: 'ep…' -> episodic, otherwise agent_memory first, then "
            "working)."
        ),
        model=GetInput,
        handle=get,
    ),
)
