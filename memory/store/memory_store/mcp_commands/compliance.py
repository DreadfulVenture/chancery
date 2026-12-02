"""The compliance domain (ADR 20261110-commands-grouped-by-domain): the
compliance ladder's review aggregates (PRJ-179). The ladder itself —
turn arithmetic, tier timing — is the daemon's; this module is the one
read the operator's review runs against."""

from __future__ import annotations

import pydantic
from pydantic import BaseModel, Field

from memory_store.mcp_commands.command import Command, ToolContext, commands


class ComplianceReportInput(BaseModel):
    model_config = pydantic.ConfigDict(extra="ignore")

    window_days: int | None = Field(
        default=None,
        description="Restrict events to this many days; omit for all time.",
    )


def compliance_report(ctx: ToolContext, args: ComplianceReportInput) -> dict:
    """The compliance ladder's review aggregates (PRJ-179): how many
    conversations were observed and how many pulled (the no-nudge base
    rate), the escalation events with their per-level conversion, and
    the max level reached. The operator's review reads this — dead tiers are
    removed by a code change on what it shows, never a runtime switch."""
    report = ctx.store.compliance_aggregates(args.window_days)
    report["status"] = "ok"
    return report


COMMANDS = commands(
    Command(
        name="compliance_report",
        description=(
            "The compliance ladder's review aggregates: conversations "
            "observed vs pulled (the no-nudge base rate), escalation "
            "events with per-level conversion, and the max level reached. "
            "Not memory content — no pull credit for reading it."
        ),
        model=ComplianceReportInput,
        handle=compliance_report,
    ),
)
