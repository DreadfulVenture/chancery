"""The dedup domain (ADR 20261110-commands-grouped-by-domain): the store-
tending cycle — duplicate-candidate discovery over the deliberate pool,
and the verdicts that stop a pair re-flagging. Warn-only at the write
(store.similar_to); this is the cleanup half, not a harder gate."""

from __future__ import annotations

from typing import Literal

import pydantic
from pydantic import BaseModel, Field

from memory_store.curated import _cosine
from memory_store.mcp_commands.command import Command, ToolContext, ToolError, commands
from memory_store.store import SIMILAR_WARN_THRESHOLD


class FindDuplicatesInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    threshold: float = Field(
        default=SIMILAR_WARN_THRESHOLD,
        description="Minimum cosine similarity (default 0.85).",
    )
    limit: int = Field(default=20, description="Maximum pairs returned (default 20).")


class MarkCheckedInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    a: str = Field(description="First row id.")
    b: str = Field(description="Second row id.")
    verdict: Literal["duplicate", "supplement", "contradiction", "unrelated"] = Field(
        description="The pair's relationship."
    )
    grounds: str | None = Field(
        default=None,
        description="Why this verdict (audit trail).",
    )


def _marked_pairs(store) -> set[tuple[str, str]]:
    with store._lock:
        rows = store.conn.execute("SELECT row_a, row_b FROM dedup_verdicts").fetchall()
    return {(r["row_a"], r["row_b"]) for r in rows}


def _clusters(pairs: list[dict]) -> list[list[str]]:
    adjacency: dict[str, set[str]] = {}
    for pair in pairs:
        adjacency.setdefault(pair["a"], set()).add(pair["b"])
        adjacency.setdefault(pair["b"], set()).add(pair["a"])
    seen: set[str] = set()
    clusters: list[list[str]] = []
    for node in adjacency:
        if node in seen:
            continue
        component: list[str] = []
        stack = [node]
        while stack:
            current = stack.pop()
            if current in seen:
                continue
            seen.add(current)
            component.append(current)
            stack.extend(adjacency[current] - seen)
        if len(component) >= 3:
            clusters.append(sorted(component))
    clusters.sort()
    return clusters


def find_duplicates(ctx: ToolContext, args: FindDuplicatesInput) -> dict:
    """Duplicate-candidate pairs over the deliberate pool, strongest
    first, grouped into clusters. A cluster is a connected component:
    its members are joined by a chain of above-threshold pairs, so the
    ends of a long one are often unrelated to each other and it is not
    evidence that the group is a single topic. Verdict-marked pairs are
    skipped — the agent decides duplicates via memory_mark_checked."""
    if not ctx.store.vec_available:
        return {"status": "ok", "pairs": [], "clusters": []}
    rows = ctx.store.deliberate_pool()
    vec_by_id = ctx.store.pool_vectors(rows)
    marked = _marked_pairs(ctx.store)
    pairs: list[dict] = []
    for i, a in enumerate(rows):
        va = vec_by_id.get(a["id"])
        if va is None:
            continue
        for b in rows[i + 1 :]:
            vb = vec_by_id.get(b["id"])
            if vb is None:
                continue
            score = _cosine(va, vb)
            if score < args.threshold:
                continue
            pair_key = tuple(sorted((a["id"], b["id"])))
            if pair_key in marked:
                continue
            pairs.append(
                {
                    "a": a["id"],
                    "a_source": a["source"],
                    "b": b["id"],
                    "b_source": b["source"],
                    "score": round(score, 4),
                }
            )
    pairs.sort(key=lambda p: p["score"], reverse=True)
    # Clusters come from every pair above threshold, not from the page
    # of pairs being returned — grouping the truncated list makes the
    # membership an artifact of where `limit` happened to cut.
    clusters = _clusters(pairs)
    returned = pairs[: args.limit]
    # The agent's eyes landed on the returned page plus every cluster
    # member; the rest of the pool was machine-crunched, not read, so
    # only those names stamp.
    seen_ids = {m for pair in returned for m in (pair["a"], pair["b"])}
    for cluster in clusters:
        seen_ids.update(cluster)
    ctx.store.stamp_usage([(row_id, "working") for row_id in sorted(seen_ids)])
    return {"status": "ok", "pairs": returned, "clusters": clusters}


def mark_checked(ctx: ToolContext, args: MarkCheckedInput) -> dict:
    """Record the verdict for a duplicate-candidate pair so it stops
    re-flagging: duplicate (merge — update one, forget the other),
    supplement (keep both), contradiction (resolve, then update),
    unrelated (similar wording, different point). Verdicts are
    machine-local and cleared on either member's next content change
    (a merge may create new duplicate relationships — re-flagging is
    intended)."""
    row_a = (args.a or "").strip()
    row_b = (args.b or "").strip()
    if not row_a or not row_b or row_a == row_b:
        raise ToolError("two distinct row ids are required (a, b)")
    lo, hi = sorted((row_a, row_b))
    with ctx.store._lock, ctx.store.conn:
        for row_id in (lo, hi):
            known = ctx.store.conn.execute(
                "SELECT 1 FROM agent_memory WHERE id = ? "
                "UNION ALL SELECT 1 FROM working_memory WHERE id = ?",
                (row_id, row_id),
            ).fetchone()
            if known is None:
                raise ToolError(f"no working memory {row_id}")
        ctx.store.conn.execute(
            """INSERT INTO dedup_verdicts (row_a, row_b, verdict,
                          grounds, origin_machine, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'),
                       strftime('%Y-%m-%dT%H:%M:%SZ','now'))
               ON CONFLICT(row_a, row_b) DO UPDATE SET
                 verdict = excluded.verdict,
                 grounds = excluded.grounds,
                 origin_machine = excluded.origin_machine,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')""",
            (lo, hi, args.verdict, args.grounds, ctx.machine_id),
        )
    return {"status": "ok", "pair": [lo, hi], "verdict": args.verdict}


COMMANDS = commands(
    Command(
        name="memory_find_duplicates",
        description=(
            "Duplicate-candidate pairs over the deliberate memory pool, "
            "strongest first, grouped into clusters. A cluster is a chain: "
            "its members are linked by above-threshold pairs, so a large one "
            "is usually several topics rather than one, and its ends may be "
            "unrelated. Read the rows before deciding anything is redundant. "
            "Verdict-marked pairs are skipped. The first step of store "
            "tending; resolve pairs with memory_mark_checked."
        ),
        model=FindDuplicatesInput,
        handle=find_duplicates,
    ),
    Command(
        name="memory_mark_checked",
        description=(
            "Record the verdict for a duplicate-candidate pair so it stops "
            "re-flagging: duplicate (merge via memory_update + memory_forget), "
            "supplement (keep both), contradiction (resolve first), unrelated "
            "(similar wording, different point). Verdicts clear on either "
            "member's next content change — a merge may create new duplicate "
            "relationships, and re-flagging is intended."
        ),
        model=MarkCheckedInput,
        handle=mark_checked,
    ),
)
