---
name: bugbot
description:
  Use when judging Cursor Bugbot findings on a pull request — deciding whether Bugbot is clear on the current head, or
  whether a pushed fix cleared a finding. Bugbot is a check run: read its posted comment and the inline threads'
  resolve states, never its SUCCESS conclusion or its review-shaped object.
---

# Bugbot

## Bugbot is a check run, not a reviewer

Cursor Bugbot runs as the "Cursor Bugbot" check in a pull request's statusCheckRollup. Each push triggers a run. The run
posts its findings as comments on the pull request. It also leaves a COMMENTED, review-shaped object on the pull
request. That object is not review state. You judge from the check run and the comments it posted, never from that
object and never from the reviews API.

## What "Bugbot clear" means

"Bugbot clear" means three things about the current head: the "Cursor Bugbot" check run is COMPLETED, Bugbot's posted
comment for that head reports no findings ("found 0 potential issues" or a comment with no findings), and no inline
thread on the latest head sits unresolved (GraphQL `reviewThreads.isResolved`).

## The SUCCESS conclusion is not the clear signal

The check run can conclude SUCCESS while a finding still stands. A real round's check reached SUCCESS while its posted
comment still reported a finding. The conclusion only says the run finished. You read what the run posted, never its
conclusion.

## Read the posted comment, then the thread states

"found N potential issues" means findings are present, with an inline thread per finding. An unresolved thread on the
latest head means the finding is still present by Bugbot's judgment, even though the code fix is already pushed. When a
newer head fixes a finding, Bugbot marks the old thread Resolved. So a resolved marker on an old thread is Bugbot's own
record that it cleared that finding.

## Stale comments still carry the signal

Comments from earlier rounds never disappear. Each stays on the pull request under a "Stale Bugbot comment from a
previous run" header. Its thread resolve states still carry the signal.

## Verify before claiming clear

Before you claim Bugbot is clear, check the "Cursor Bugbot" check run for the current head, read its posted comment for
that head, and read the inline threads' resolve states. The claim is about what Bugbot posted for the current head,
nothing else.
