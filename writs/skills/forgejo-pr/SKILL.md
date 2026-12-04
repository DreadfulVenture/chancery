---
name: forgejo-pr
description:
  "Change Forgejo PR state — close and reopen through the issue state-change operation, the update_pull_request
  silent-ignore trap, and the fresh state read discipline"
license: MIT
metadata:
  audience: agents
  workflow: pr-lifecycle
---

# Changing Forgejo PR state — close, reopen, and the fresh state read

A Forgejo pull request is an issue with a diff attached. The open/closed state of both runs through one operation,
`issue_state_change`, and the pull-request update operation carries no state field at all — handed one, it ignores the
key silently and reports success while the pull request stays open. This skill carries the state-change mechanics, the
silent-ignore trap, and the read-after-write discipline.

The behaviors here were verified against the deployed Forgejo MCP server's tool schemas on 2026-12-04. The schemas can
change: the day `update_pull_request` carries a state field, the trap stops being a trap.

Throughout, `{owner}` is the repo owner.

## The state-change mechanics

`issue_state_change({owner, repo, index, state})` closes and reopens issues and pull requests alike: a PR is an issue,
so the PR's number is its issue index and one operation serves both. `state` takes `open` or `closed`:

- Close a PR: `issue_state_change({owner, repo, index, state: "closed"})`.
- Reopen one: the same call with `state: "open"`.

The Forgejo surface carries no PR-specific state operation. Closing is not an update to the pull request; it is a state
change on the issue beneath it.

## The silent-ignore trap

`update_pull_request` carries no state field. Its editable surface is title, body, base, assignee, and milestone —
nothing else. Handed a key outside that surface, it ignores the key silently and returns a clean result: the call
succeeds and the pull request stays open. The response is a false success, and nothing in it distinguishes the no-op
from a change. The defect class generalizes: a write operation that silently drops keys it does not carry reports
success for work it did not do.

## The fresh state read is part of the action

A call returning clean is not the action having happened. After any state-changing call, re-read the state before
claiming it: `get_pull_request_by_index({owner, repo, index})` returns the pull request's current row, and its `state`
field says `open` or `closed`. The order is change, then read, then claim. If the fresh row still says `open`, the write
did not land — move the write to the surface that carries the operation (state changes go through `issue_state_change`)
rather than repeating the call that answered clean and did nothing.

## Naming tools by their bare operation names

Name tools by their bare operation names — `issue_state_change`, `update_pull_request`, `get_pull_request_by_index` —
never by a client's wrapper path. The skill must resolve on every client, and one client's wrapper prefix is that
client's detail. An MCP server prefixes operation names with its own server-specific prefix; when matching a capability
by tool name, read past the prefix and prefer the Forgejo flavor over the GitHub flavor — a bare operation-name match
can land on the GitHub flavor instead.

## The traps

1. State changes through `update_pull_request`: clean return, pull request still open. The state field does not exist on
   that operation; state changes go through `issue_state_change`.
2. Claiming the change from the write call's own response. The response is not state; the fresh read is.
   `get_pull_request_by_index` before any claim.
3. Tool names carrying a wrapper prefix from one client: the text stops resolving everywhere. Bare operation names only.
