---
name: steer-worker
description: >-
  Continue, probe, unblock, or close out an existing worker session: resume it with the next instruction, continue it
  without waiting, probe idle state through the session's own record and the worktree git log, route BLOCKED exchanges
  to the operator, and verify the worktree before reporting anything finished. Use for every interaction with a worker
  after its first dispatch, and before any completion claim.
---

# Steer worker

## OpenCode

**Resume, the common case.** `director_steer(sessionID, instruction)` delivers the next instruction as a waking prompt
and returns immediately; each turn end files a report and wakes this session with a fixed notice — call `report_read`
for the bodies. A steer to an archived session refuses named instead of queuing: an archived session is a closed lane,
so the work goes to a fresh dispatch, not a steer (the operator archives finished sessions; only they unarchive one).

**Continue without waiting.** Steering is already non-waiting: the coordinator moves on, and the wake notice finds this
session when the turn settles. The coordinator does not wait on parked workers.

The same non-waiting covers every wait this session does not need its hands on at this moment: a CI run, a timer check,
or a parked worker turn waits in the background with its own wake — a turn's report, a registered watch's mail, or a
background shell command that notifies on completion — and the session stays available to the operator while it runs.
Foreground blocking is reserved for the turn this session is actively supervising right now; a wait held in the
foreground instead freezes the session, and the operator's messages queue behind it. When a backgrounded wait lands,
resume, verify what changed in the worktree, and report with a status computed fresh at send time.

**Probe an idle worker.** Two sources, in this order:

1. The session: `director_worker_status(sessionID)` reads the worker's live state — busy or idle, its last outcome,
   `archived: true` on an archived one, and the unread-report counts — from the session API.
2. The worktree: `git log --oneline` and `git status --short` show whether anything landed.

## The report is the signal, not the truth

`director_dispatch` and `director_steer` return before the worker's turn runs; each turn end files a report that
`report_read` returns. The report is the turn-result signal and a claim, never truth: verify against the worktree (the
close-out rule in this skill's body) before reporting anything done, and read a worker's BLOCKED question out of the
pulled report itself.

## BLOCKED routing

On `BLOCKED:` from a worker:

1. Route the blocker to the operator as a self-contained message (not a continuation of an earlier turn): name the thing
   and slice, state where it came from (which ticket, ruling, and/or session, as applicable), state what is blocked and
   in what worker/session, what was already tried, and what is being asked and why now. Include the worker's question
   verbatim, the worker's session id, and the manifest row. A ticket number is never a substitute for naming the thing.
   One question per message; wait for the answer.
2. The operator's answer is the next instruction, not advice to interpret: append the exchange to the manifest's
   decision ledger (question, answer, date) and resume the worker with it.

## Close out, only before reporting done

Verify with the worktree itself, never with the worker's word:

- `git log --oneline -5` and `git status --short` show what exists.
- The tests or builds the brief named ran, and the worker said what ran.
- The diff shape or commit list matches the slice.

Anything short of that reports as `WORKING`, not done. A close-out message names the session id, what exists in the
worktree, and what ran.

Beside the verification, the coordinator performs its own maintenance, not a check of the worker's worktree: the lane's
main checkout sits on `main` at `origin/main`'s tip — fetch and fast-forward it, and switch it back when it sits
elsewhere. Never report done with it stale, and when it cannot be made current, the report says why rather than
improvising on the operator's tree.

When the slice's outcome is final, the coordinator disposes the worktree: remove it and discard untracked state, and do
not leave debris or ask the operator to clean it up. Dispose on close when the slice is merged, abandoned, or
superseded. The slice's auto-watches dispose beside the worktree: each dispatch's reply carried the watch ids it
registered (`watch.id`, and `watch.prReviews.id` when one landed), and `watcher_forget` takes them down when the slice's
outcome is final, so a merged, abandoned, or superseded branch stops polling. The watcher's own dissolves cover a branch
deleted on the forge; a forget that answers no such watch, or refuses named because another session claims the row,
means the watch is already down or not yours — dispose the worktree either way. An abandoned branch that still exists
polls until it is forgotten, so the forget is the coordinator's close-out step, not an optional one. A worktree with an
open PR stays until its pull request is ready to merge, per the ready-to-merge definition the repo-root AGENTS.md
carries. A steered fixup counts as a push, so don't steer one while a review request is pending on the branch. If the
head moves mid-review, the reviewer's run dies and the wait starts over. Disposing a worktree does not replace
verification; verify what exists and what ran before reporting done, and keep the worktree in place while its PR remains
open.

## Status vocabulary

The coordinator's upward report uses exactly three words: `done` (verified against the worktree), `working` (in flight),
`blocked` (question stated and waiting). A live-system change made outside an authorized route is reported as `blocked`,
never as `done` — and so is one by the coordinator's own hands, with the main-checkout duty above the single exception:
its fetch, fast-forward, and switch-back are the coordinator's work by design and report normally. There is no fourth
word; "almost" is `working`.

Each status is verified against the worktree and live service state at send time; a status computed earlier in the
conversation is stale and gets re-verified before it is repeated. While an operator discussion is open, hold status
interjections and recaps until the discussion closes or the operator asks for status.
