"""The rules domain (ADR 20261110-commands-grouped-by-domain): curated
situational rules — behaviors (grader=agent) and predictions
(grader=user) — and their whole agent-facing lifecycle: recall by
situation, codify/amend with the store's reconcile ask, feedback
grading, the listing, and the forget. No user gate: a wrong rule fires
when matched and gets feedback-trained out."""

from __future__ import annotations

import os
import time

import pydantic
from pydantic import BaseModel, Field
from pydantic.json_schema import SkipJsonSchema

from memory_store.capture import resolve_workspace
from memory_store.curated import FIRE_THRESHOLD, RECONCILE_THRESHOLD, rule_neighbors, rule_search
from memory_store.mcp_commands.command import Command, ToolContext, ToolError, commands
from memory_store.store import SITUATIONAL_GRADERS, SITUATIONAL_STANCES, normalize_signal


class RecallInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    situation: str = Field(
        description="The moment, as a short statement of what is happening or imminent."
    )
    limit: int = Field(default=8, description="Maximum rules to return (default 8).")
    cwd: str | None = Field(
        default=None,
        description=(
            "Session working directory; the client injects it and "
            "it boosts project-scoped rules. Pass it only when a "
            "result came back without one."
        ),
    )
    workspace: SkipJsonSchema[str | None] = Field(
        default=None,
        description="Optional override; resolved from cwd by default.",
    )


class CodifyInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    situation: str = Field(description="When this applies.")
    statement: str = Field(description="The rule itself.")
    rationale: str | None = Field(default=None, description="Why it exists.")
    grader: str = Field(
        default="",
        description=(
            "agent for your own discipline, user for the user's "
            "decision tendencies. Required; there is no default."
        ),
        json_schema_extra={"enum": ["agent", "user"]},
    )
    stance: str = Field(
        default="",
        description=(
            "prescriptive for a rule to follow, descriptive for a "
            "prediction of what the user tends to do. Required; "
            "there is no default."
        ),
        json_schema_extra={"enum": ["prescriptive", "descriptive"]},
    )
    provenance: str | None = Field(default=None, description="Origin context.")
    cwd: str | None = Field(
        default=None,
        description=(
            "Session working directory; the client injects it and "
            "the scope is resolved from it. Pass it only when a "
            "result came back with an empty scope."
        ),
    )
    id: int | None = Field(
        default=None,
        description=(
            "Amend an existing rule in place (from a reconcile "
            "result or rule_list): the situation/statement are "
            "rewritten on that row and the edit converges fleet-wide."
        ),
    )


class FeedbackInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    rule_id: int | str = Field(
        default=0,
        description=(
            "The graded rule: a situational rule's numeric id, "
            "or a tool rule's tr_ id as a delivery or lookup "
            "rendered it."
        ),
    )
    id: int | str | None = Field(
        default=None,
        description=(
            "Alias for rule_id — the id as rendered in fired-rule "
            "injections and rule_list output, numeric or tr_."
        ),
    )
    signal: str = Field(
        default="",
        json_schema_extra={"enum": ["confirm", "disconfirm", "soft"]},
    )
    delta: float = Field(default=1.0, description="Weight of the signal.")
    polarity: str = Field(
        default="",
        description=(
            "Required when signal is soft, which has no direction "
            "of its own. Rejected if omitted — there is no default."
        ),
        json_schema_extra={"enum": ["confirm", "disconfirm"]},
    )
    grounds: str | None = Field(
        default=None,
        description="Why this signal: the observed relevance or irrelevance.",
    )


class ListInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    kind: str = Field(
        default="",
        description=(
            "Filter by grader stance: behavior lists the agent's own discipline "
            "rules, prediction lists the predictions about the user; empty lists both."
        ),
        json_schema_extra={"enum": ["behavior", "prediction", ""]},
    )


class ForgetInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    rule_id: int = Field(default=0, description="The rule to forget.")
    id: int | None = Field(
        default=None,
        description=(
            "Alias for rule_id — the id as rendered in fired-rule injections and rule_list output."
        ),
    )


def recall(ctx: ToolContext, args: RecallInput) -> dict:
    """Ask the store what its rules already say about a situation: the
    agent formulates the moment it is in; the store answers (PRJ-172).
    Same engine as the automatic fire path — embed + cosine, shared
    confidence, sibling suppression — with pull-shaped gates: a lower
    threshold, low-confidence rules returned and marked quiet, no fire
    telemetry. Read tools stamp usage (PRJ-178); the compliance ladder
    credits this verb through the client pull report, not usage rows —
    rules carry no usage_counters row."""
    if not (args.situation or "").strip():
        raise ToolError("situation is required")
    resolved_workspace = args.workspace or (resolve_workspace(args.cwd) if args.cwd else None)
    results = rule_search(ctx.store, args.situation, limit=args.limit, workspace=resolved_workspace)
    return {
        "status": "ok",
        "count": len(results),
        "workspace": resolved_workspace,
        "rules": results,
    }


def codify(ctx: ToolContext, args: CodifyInput) -> dict:
    """Codify (or with `id`, amend in place) a situational rule —
    behavior when grader=agent, prediction when grader=user. No user
    gate: a wrong rule fires when matched and gets feedback-trained
    out; the ask the write performs is the STORE's (PRJ-172) — a
    candidate whose situation is near-identical to a standing rule
    comes back as a reconcile result (grade that one, or pass its id
    here with the amended text) instead of a silent clone, and a
    0.6x sibling rides the response as a post-write warning. Scope is
    resolved from `cwd`, never named directly; no context -> empty
    scope: 'fires everywhere' is a judgment, never a default.

    `grader` and `stance` have no defaults for the same reason. Each
    decides what kind of row this is — whose behaviour it describes,
    and whether it directs or predicts — and a default would file a
    prediction about the user as the agent's own directive whenever
    the caller left them out (ADR 20260918)."""
    situation = (args.situation or "").strip()
    statement = (args.statement or "").strip()
    rationale = (args.rationale or "").strip() or None
    if not situation or not statement:
        raise ToolError("situation and statement are required")
    if args.grader not in SITUATIONAL_GRADERS:
        raise ToolError(
            "grader is required: 'agent' for your own discipline, 'user' for "
            "the user's decision tendencies"
        )
    if args.stance not in SITUATIONAL_STANCES:
        raise ToolError(
            "stance is required: 'prescriptive' for a rule to follow, "
            "'descriptive' for a prediction of what the user tends to do"
        )
    try:
        max_length = int(os.environ.get("MEMORY_RULE_LENGTH_MAX", "1200"))
    except ValueError as error:
        raise ToolError("MEMORY_RULE_LENGTH_MAX must be an integer") from error
    if max_length < 1:
        raise ToolError("MEMORY_RULE_LENGTH_MAX must be positive")
    payload_length = len(situation) + len(statement) + len(rationale or "")
    if payload_length > max_length:
        raise ToolError(
            f"situational rule payload is {payload_length} characters; "
            f"MEMORY_RULE_LENGTH_MAX is {max_length}"
        )

    if args.id is not None:
        row = ctx.store.conn.execute(
            "SELECT id, situation, statement, rationale, scope, "
            "provenance, origin_machine FROM situational_rules WHERE id = ?",
            (args.id,),
        ).fetchone()
        if row is None:
            raise ToolError(f"rule id {args.id} does not exist")
        ctx.store.upsert_situational(
            {
                "id": row["id"],
                "situation": situation,
                "statement": statement,
                "rationale": rationale if rationale is not None else row["rationale"],
                "grader": args.grader,
                "stance": args.stance,
                "scope": resolve_workspace(args.cwd) if args.cwd else (row["scope"] or ""),
                "status": "active",
                "provenance": args.provenance if args.provenance is not None else row["provenance"],
                "origin_machine": row["origin_machine"],
            }
        )
        result = {
            "status": "ok",
            "updated": row["id"],
            "grader": args.grader,
            "stance": args.stance,
            "scope": resolve_workspace(args.cwd) if args.cwd else (row["scope"] or ""),
        }
    else:
        resolved_scope = resolve_workspace(args.cwd) if args.cwd else ""
        # The duplicate check degrades explicitly: without embeddings the
        # write proceeds and the response names the missed check.
        try:
            neighbors = rule_neighbors(ctx.store, situation, limit=3)
            embed_ok = True
        except Exception:
            neighbors = []
            embed_ok = False
        if neighbors and neighbors[0]["similarity"] >= RECONCILE_THRESHOLD:
            match = neighbors[0]
            return {
                "status": "reconcile",
                "matched": {k: match[k] for k in ("id", "situation", "statement", "similarity")},
                "guidance": (
                    "a rule with this situation already stands: grade it with "
                    f"rule_feedback(id={match['id']}), or pass id={match['id']} "
                    "here with the amended text — do not write a second copy"
                ),
            }
        row_id = int(time.time_ns() % (10**9))
        ctx.store.upsert_situational(
            {
                "id": row_id,
                "situation": situation,
                "statement": statement,
                "rationale": rationale,
                "grader": args.grader,
                "stance": args.stance,
                "scope": resolved_scope,
                "status": "active",
                "provenance": args.provenance,
                "origin_machine": ctx.machine_id,
            }
        )
        result = {
            "status": "ok",
            "rule_id": row_id,
            "grader": args.grader,
            "scope": resolved_scope,
        }
        if not embed_ok:
            result["reconcile_skipped"] = (
                "no embeddings available; the situation-duplicate check did not run"
            )
        else:
            siblings = [
                {"id": n["id"], "situation": n["situation"], "similarity": n["similarity"]}
                for n in neighbors
                if n["similarity"] >= FIRE_THRESHOLD
            ]
            if siblings:
                result["similar"] = siblings
                result["reconcile"] = (
                    "the write landed beside an existing sibling: grade the older "
                    "rule with rule_feedback and forget the clone with "
                    "rule_forget(rule_id=<this rule_id>) "
                    "when the pair restates one fact — keep both only when they "
                    "describe different moments"
                )
    # A new rule reports rule_id and an amend reports updated; both
    # wrote a row that has to ride the journal, or sync never carries it.
    # Reconcile returned above without one: the write was refused, so
    # there is no new row to journal and the caller rediscovers the
    # standing rule it names.
    rule_id = result.get("rule_id") or result.get("updated")
    row = ctx.store.conn.execute(
        "SELECT id, situation, statement, rationale, grader, stance, "
        "scope, status, provenance, origin_machine FROM situational_rules "
        "WHERE id = ?",
        (rule_id,),
    ).fetchone()
    if row:
        payload = dict(row)
        payload["target"] = "situational"
        ctx.emit("rule", payload)
    return result


def feedback(ctx: ToolContext, args: FeedbackInput) -> dict:
    """Grade a surfaced rule. signal confirm/disconfirm are full weight;
    'soft' is a weak signal (0.25) and carries no direction of its own,
    so it requires `polarity`. There is deliberately no default: a
    caller who says nothing and a caller who means disconfirm are
    different, and collapsing them wrote soft_refute rows nobody
    chose. `grounds` records WHY
    (audit data, never interpreted). Accumulative; confidence is
    derived. The store normalizes onto the canonical wire vocabulary
    (confirm|soft_confirm|soft_refute|refute) — the returned `signal`
    is that canonical value and the returned `delta` is the EFFECTIVE
    weight (0.25 for soft), both of which are what the sync record
    carries — the wire must not ship the agent-facing shorthand or the
    pre-weight delta. The handler-minted `record_id` binds the local
    apply to the wire record so the hub's relay-back replay is deduped
    instead of doubling the origin's counters.

    `rule_id` accepts either id an agent can be holding: the numeric
    id of a situational rule, or the tr_ content-hash id of a tool
    rule, which is the only id its fired delivery and lookups render
    (PRJ-321). A tool rule's grade keys its stable tr_ id locally
    (feedback_log.tool_rule_id) and never rides the wire — tool rules
    have no confidence counters, and the wire's feedback records
    refuse a tool kind (validate_record)."""
    # The record_id is generated HERE, once, and used for both the
    # local apply and the wire record: the hub relays this record back,
    # and feedback applies accumulatively — sharing the id is what
    # makes the relay-back replay a store-level no-op instead of a
    # second counter bump on the origin machine.
    record_id = f"{ctx.machine_id}-{time.time_ns():x}"
    # `id` is the key every agent-facing surface renders (fired-rule
    # injections, rule_list output); the schema name is `rule_id`.
    # Accepting the rendered key at this boundary keeps both correct
    # paths converging (ADR 20260921). Stringified ids tolerated: the
    # injection's JSON has been copied with the id as a string.
    raw = args.rule_id or args.id or 0
    if args.signal not in ("confirm", "disconfirm", "soft"):
        raise ToolError("rule_id and signal (confirm|disconfirm|soft) required")
    if args.signal == "soft" and args.polarity not in ("confirm", "disconfirm"):
        # Names the argument: the caller who trips this is usually one
        # who stated a direction in `grounds` prose, not knowing
        # polarity is passed separately.
        raise ToolError(
            "signal 'soft' requires the separate polarity argument "
            "(confirm|disconfirm) — stating it in grounds does not set it"
        )
    effective = 1.0 if args.signal != "soft" else 0.25
    canonical = normalize_signal(args.signal, args.polarity)
    text = str(raw).strip()
    if text.startswith("tr_"):
        rule = ctx.store.tool_rule(text)
        if rule is None:
            raise ToolError(f"no tool rule {text!r}")
        ctx.store.apply_feedback(
            0,
            "tool",
            canonical,
            effective,
            ctx.machine_id,
            grounds=args.grounds,
            record_id=record_id,
            tool_rule_id=rule["rule_id"],
        )
        return {
            "status": "ok",
            "rule_id": text,
            "rule_kind": "tool",
            "signal": canonical,
            "delta": effective,
        }
    # Coerced so the emitted wire payload carries the integer, not a
    # copied string.
    try:
        rule_id = int(raw)
    except (TypeError, ValueError):
        raise ToolError("rule_id and signal (confirm|disconfirm|soft) required") from None
    if not rule_id:
        raise ToolError("rule_id and signal (confirm|disconfirm|soft) required")
    ctx.store.apply_feedback(
        rule_id,
        "situational",
        canonical,
        effective,
        ctx.machine_id,
        grounds=args.grounds,
        record_id=record_id,
    )
    result = {"status": "ok", "rule_id": rule_id, "signal": canonical, "delta": effective}
    ctx.emit(
        "feedback",
        {
            "rule_id": rule_id,
            "rule_kind": result.get("rule_kind", "situational"),
            "signal": result.get("signal", args.signal),
            "delta": result.get("delta", args.delta),
            "grounds": args.grounds,
            "origin_machine": ctx.machine_id,
        },
        record_id=record_id,
    )
    return result


def list_rules(ctx: ToolContext, args: ListInput) -> dict:
    """kind filters by grader: 'behavior' -> agent, 'prediction' -> user."""
    if args.kind == "behavior":
        where, params = "WHERE grader = 'agent'", ()
    elif args.kind == "prediction":
        where, params = "WHERE grader = 'user'", ()
    else:
        where, params = "", ()
    rows = ctx.store.conn.execute(
        f"""SELECT id, situation, statement, rationale, grader, stance, scope,
               status, confirm_count, disconfirm_count, fire_count,
               last_fired_at
        FROM situational_rules {where} ORDER BY id""",
        params,
    ).fetchall()
    return {"status": "ok", "count": len(rows), "rules": [dict(r) for r in rows]}


def forget(ctx: ToolContext, args: ForgetInput) -> dict:
    """Tombstone a situational rule that should not exist at all, such
    as a clone rule_codify flagged. A rule that is merely wrong is graded
    down with rule_feedback instead, which keeps its evidence."""
    try:
        rule_id = int(args.rule_id or args.id or 0)
    except (TypeError, ValueError):
        raise ToolError("rule_id must be a situational rule id") from None
    if not rule_id:
        raise ToolError("rule_id is required")
    exists = ctx.store.conn.execute(
        "SELECT 1 FROM situational_rules WHERE id = ?", (rule_id,)
    ).fetchone()
    if exists is None:
        raise ToolError(f"no situational rule {rule_id}")
    ctx.store.forget("situational_rules", rule_id)
    ctx.emit("forget", {"table": "situational_rules", "id": str(rule_id)})
    return {"status": "ok", "forgotten": f"situational_rules:{rule_id}", "rule_id": rule_id}


COMMANDS = commands(
    Command(
        name="rule_recall",
        description=(
            "Ask the store what its rules already say about a situation "
            "you are in or are about to enter. Compose the moment "
            "('I am about to force-push a reviewed branch'); returns "
            "matching rules strongest-first with situation, statement, "
            "grades, and origin scope. Low-confidence rules come back "
            "marked quiet. Ask before gated actions and before writing a "
            "rule — the answer may already stand."
        ),
        model=RecallInput,
        handle=recall,
    ),
    Command(
        name="rule_codify",
        description=(
            "Codify a situational rule. grader='agent' for own discipline "
            "(behavior), grader='user' for the user's decision tendencies "
            "(prediction). No user confirmation needed; rules encode "
            "discipline, not shortcuts. The store is asked first: a "
            "near-identical standing rule returns as a reconcile result "
            "(grade or amend it) instead of writing a clone."
        ),
        model=CodifyInput,
        handle=codify,
    ),
    Command(
        name="rule_feedback",
        description=(
            "Grade a surfaced rule: confirm (relevant/ham), disconfirm "
            "(spam), or soft (weak signal, 0.25 weight, requires polarity). "
            "Trains the classifier; low-confidence rules stop firing. A "
            "fired tool rule is graded by its tr_ id."
        ),
        model=FeedbackInput,
        handle=feedback,
    ),
    Command(
        name="rule_list",
        description="List curated rules with confidence accounting.",
        model=ListInput,
        handle=list_rules,
    ),
    Command(
        name="rule_forget",
        description=(
            "Forget a situational rule that should not exist at all, such "
            "as a clone rule_codify flagged beside an existing sibling. The "
            "delete is tombstoned so a delayed replay cannot resurrect it. A "
            "rule that is merely wrong in this situation is graded down "
            "with rule_feedback instead. Needs no permission."
        ),
        model=ForgetInput,
        handle=forget,
    ),
)
