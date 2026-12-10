---
name: check-linear-queue
description:
  "Instructions for checking a Linear project's queue, use to select new work to get done when the operator uses Linear"
---

# Check Linear queue

Load the linear-mcp skill before calling any Linear tool.

## The three tiers

Tickets should be worked in the following order:

1. started: If any work in started is stalled and not waiting on operator action, these should be checked on and resumed
   if needed.
2. unstarted: Unstarted tickets have been queued for next steps purposely, this is the next bucket to get working on.
3. backlog: Backlog fills any slots the higher tiers leave open. Started and unstarted need not be empty first.

## Filter each call to the tier's state type

Every `list_issues` call carries the `state` filter set to the tier being queried: `started` for tier 1, `unstarted` for
tier 2, `backlog` for tier 3. Without the filter the call returns tickets in every state, completed and canceled
included.

Completed and canceled tickets are never part of queue selection. If a result contains either type, the state filter was
not applied: fix the call, do not filter the result in your head. Looking up a completed or canceled ticket is fine when
the operator asks about its state; that is never a way to select work.

## Scope every call to the coordinator's project

The sweep's scope is the calling coordinator's own project by default: the standard lane is one repo, and its Linear
project is the scope. A coordinator whose brief explicitly covers cross-repo concerns may pick across the projects the
brief names — the brief is the scope for those, and the orchestration registry entry carries it (lane, role, scope).

Every `list_issues` call carries the `project` filter set to a project the scope covers — a multi-project brief sweeps
each of its projects with its own call. The filter enforces the scope at the call instead of trusting the result shape:
what an unfiltered call returns is whatever this deployment serves, never the sweep's scope.

A ticket whose project is outside the coordinator's scope — own project by default, brief-named projects for a
cross-repo brief — is never picked, dispatched, or steered. It belongs to its own lane's sweep, and at most it is
surfaced to the operator.

## Run each tier through the shared setup

Every tier runs the same pipeline:

- **Paginate.** `list_issues` returns one page. Loop with the cursor until the result set is exhausted before reporting
  anything. The result set is limited by default, you may request more in a single page, or paginate with the cursor if
  necessary. Do not immediately trust that your resultset is the complete list of all tickets.
- **Filter to not-assigned-to-the-operator.** Keep unassigned tickets and tickets assigned to the calling agent; drop
  everything the operator (or any other human) is assigned. Resolve the calling agent's identity with Linear's
  whoami/viewer call when needed.
- **Sort.** Priority in urgency order — Linear's numbers run backwards for this: Urgent is 1 and Low is 4. The order is
  1, 2, 3, 4, then no-priority (0) last. Never a naive numeric descending sort — it buries the urgent tickets. Ties
  break by `createdAt` ascending, oldest first.

## The pick rule

Run up to 3 to 5 tickets in parallel when the work allows. Pick from the highest tier that has work. When the in-flight
count sits below the target, fill the remaining slots from the next tiers in order, backlog included. Tier order is a
priority order over picks, never a gate that idles slots. The coordinator's scope is the one gate: a pick outside it is
not a pick, however idle the slots.

Reading the ticket is part of the pick. Before a ticket is picked, dispatched, or steered, read its description and
every comment on it, and verify the ticket's project is one the coordinator's scope covers before the pick commits.
Carry what the comments hold in the dispatch brief. A ticket whose comments carry an ask for a response gets that
response before or with the pick. Comments the picker never reads make the tracker a diary instead of a record.

## Never invent or truncate identifiers

Every identifier comes from tool output.
