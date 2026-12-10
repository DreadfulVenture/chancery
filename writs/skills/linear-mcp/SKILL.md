---
name: linear-mcp
description:
  Use when calling Linear MCP tools to save, filter, or change state. Unknown or wrong-shaped parameters are silently
  dropped, so a bad save or filter returns a plausible-looking wrong result.
---

# Linear MCP

## Unknown parameters are silently dropped

The Linear MCP tools do not error on unknown or wrong-shaped parameters: they drop the parameter and answer the call
without it. The result looks plausible and is wrong. The tell is in the response: the echoed or returned state does not
match what you asked for.

## save_issue: the state parameter is `state`

The workflow-state parameter is `state`, a plain string — a state type, a name, or an ID (`state: "In Progress"`). A
`status: { name: "..." }` object is silently dropped: the save returns success, the echoed issue shows the old state,
and the state never changes. A brand-new issue can mask the drop, because Triage is the new-issue default — the creation
"worked" and looked correct.

## list_issues: the Triage filter is `state: "triage"`

Filter issues in Triage with `state: "triage"`, lowercase — issues still in triage have no `triagedAt` date. A
`status: { name: "Triage" }` filter is silently ignored, and the call returns the team's recent issues across all
statuses, capped by the limit. A "25 in Triage" count can be a page cap over a mixed-status sample.

## Confirm the state moved

After a state-changing Linear call, re-read the issue and confirm the field actually moved before reporting success. The
success response is not evidence: the calls that dropped the parameter returned success too.
