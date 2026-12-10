# Repository agent guidance

This is a monorepo for multiple agent tooling projects.

## Background work belongs with the product that owns it

When a design in this repo needs background, periodic, watching, or scheduled behavior, name the product that owns that
behavior before choosing where it runs. Chancery is a monorepo of multiple products: the memory daemon and its plugin,
zenigata (`review/zenigata`), the forgejo-adapter (`review/forgejo-adapter`), the mail-watcher and its daemon
(`watch/mail-watcher`), the director (`coordinate/director`), and the skill tree (`writs/skills`). Each product owns its
own surface. If no product owns the behavior, choosing that product's home is part of the design, not an afterthought.

## Chancery ships packages, not deployments

The flake exports packages, checks, and the `opencodeConfig` fragment. It carries no NixOS or home-manager modules and
no service units: each deployment links the packages, sets their environment, and runs their bins under its own service
manager. A product's deployment contract (its environment variables, the files it reads, the bins a service runs) lives
in that product's README or docs, so a deployment can wire it without reading nix.

## The memory daemon is not a hosting service

The memory daemon hosts memory-platform behavior only: capture, sync, recall, nudges, consolidation, and their kin.
Reading or extending memory behavior in the daemon is normal work; adding unrelated background behavior to the daemon is
not. A daemon that exists is not a hosting service.

The memory daemon sits on the critical path of memory reliability for every host that adopts it. A job stapled onto the
daemon widens its failure surface, its lock contention, and its deploy risk for every consumer that only wanted memory.
One running process is not a claim on another product's work; keeping work with its owning product keeps each product's
failures inside that product.

## Gates and hooks

The hook set lives in the checked-in `.pre-commit-config.yaml`, run by prek. Gates run under `nix develop`, whose shell
hook keeps the `.git/hooks` pre-commit and pre-push shims fresh — files linked worktrees share through the common
gitdir. A brand-new clone needs one `nix develop` run before its first commit in a bare shell, so those shims exist;
linked worktrees already have them. `nix develop -c prek run --all-files` and `nix flake check` are the verification
pass. The hooks are never silenced or bypassed.

## Smokes and test artifacts stay off live services

A smoke script or test artifact in this repo never sends a request to a live production service (ruled 2026-11-15, after
the forgejo-adapter's smoke was built to fetch from the operator's live forge). A smoke spins up its own local fake — an
in-process server on 127.0.0.1 answering fixture responses — and validates its target leg against that: no credentials,
no live host named. Validation against the live server belongs only to the deployment flow, where credentials are
materialized.

## A pull request is ready to merge

A pull request is ready to merge when all three hold, and the answer is computed fresh at read time — never reused from
an earlier turn.

1. **Reviews are not waiting.** Every review owed on the head's content has landed, and every landed review is addressed
   or explicitly waived by the operator. No armed-but-unconsumed marker remains (the "waiting for zenigata" class), and
   no review is newer than the current head. When the operator has read the PR himself and merges with no review landed,
   his own read carries the merge — an absent review is never a blocker.
2. **CI is green on the current head.** The head SHA itself carries green in every expected job — not a green from an
   older head — and the branch is mergeable with its base: no conflicts.
3. **No worker is cooking or pending to cook.** No live worker session is editing the pull request's branch or its
   files, and no dispatched-but-queued slice would touch the branch once a worker frees.

Pull requests stand alone. No pull request is ordered against another — unless the operator says different. If two pull
requests conflict, deal with the conflict. When one workstream truly requires another, the dependency goes on the
ticket, the ticket is marked blocked, and the work sits down until it is unblocked.

A green pull request that a free worker is about to extend is not ready: the worker touching the branch is the pull
request's own state, not an order between pull requests. A push after a review restarts the waiting, so "ready" is a
claim about the current SHA, never a standing state.

## Source language

New source code is TypeScript. Raw JavaScript does not enter the repo without the operator's express approval (ruled
2026-11-19): no new `.js` sources, no new extensionless JS scripts. The existing raw js — the mail-watcher's modules and
the oc-wake bin — converts to TypeScript; until a file converts, edits to it ride the conversion instead of growing the
js surface. The loader is not a constraint: opencode runs on Bun, which imports TypeScript natively. `tool/` is the home
for agent-operating tools — `agenix-secrets` is its first product — and its helper is python, the one new-language
exception: it ships as a nix-built binary from `tool/agenix-secrets/package.nix`, and python is a sanctioned repo
language (memory/store runs it).

## Skill references resolve at runtime

A skill's ID is the directory name on its deployment path, exact and case-sensitive; the frontmatter name is only a
display label (`opencode.ai/docs/skills`, "IDs" and "Loading"). When prose tells an agent to use a skill, the reference
has to resolve where the prose is read: "Load the `humanizer` skill" resolves everywhere, because the agent loads it
through the `skill` tool with that ID. A repo-relative path (`writs/skills/humanizer/SKILL.md`) resolves only in a
checkout; deployed rule files live in the operator's home directory, where the repo tree does not follow. In chat, the
operator loads a skill by mentioning it as `@skill-id`.

Skills ship from `writs/skills` to the deployed clients. Repo-specific skills that must NOT ship globally live in
`.agents/skills/` in the repo tree instead — an in-repo home a checkout resolves but the deployment story never carries
(the chancery licensing lens is there, because it describes this repo's own provenance system). Record any new home a
skill takes here, so the delivery story and the tree tell one story.

## State that keeps needing line math lives in the director plugin's manifest surface

When a working state — a run manifest, a plan, a slice's fact sheet — starts needing exact-match edits, `grep -n`, or
line-number surgery to update, the file has rotted as that state's home: write the state as facts into the director
plugin's manifest surface instead. `manifest_write({key, fact, supersedes?})` stores one fact under a stable key,
`manifest_read()` renders the composed view (the newest fact per key, superseded rows folded out), and
`manifest_drop({key | id})` retires rows you own. Files are exports of the view, never the source of truth: generate a
file from `manifest_read()` when one is needed, and never hand-edit that file back as if it were the state itself.
Nothing delivers on its own — the surface is read-when-read, and every session shares the same view. The same surface
carries the orchestration registry: on its first turn, a director or coordinator session announces itself in an
`orchestration-registry/<session id>` entry with its lane, role, scope, and how to reach it. A coordinator reads the
registry before steering an unfamiliar lane, addressing sessions by role instead of guessing.

## Publication hygiene

The surfaces this section governs, named once: everything the tree publishes (skills, product docs, the instruction
files the tree ships, and AGENTS.md itself), a pull request's title and body (the squash merge bakes them into the
mirrored history), and commit messages. Linear tickets are not publication surfaces — they stay private and carry
process narration.

The privacy axis applies to all of them, no exceptions. This repo is published to a public mirror while the private
forge host stays the working origin. Nothing private enters the tree, the history, or a commit message. New prose and
new code never name: the private forge or its domains, employer systems or addresses, the machine names of the
operator's hosts, other private repos or trackers (other systems' PR or project numbers), internal tool names, or
personal usernames in fixtures. Use the neutral placeholders the tree already carries: the example.com forge, git, and
service hosts, the neutral login, "the operator", and host role words ("the hub host", "a client host", "a laptop").
PRJ-### ids and "the operator" are expected and fine. Before creating a PR or updating its title or body, run a
publication pass over the exact text — host names become role words ("the forge host", "the sessions host", "the daemon
host"), private domains and paths go unnamed, deployment forensics and incident specifics reduce to the defect class,
and process narration stays out (it lives in the ticket). The pass is a required step, not a style habit.

The audience axis applies to prose written for a reader to act on: skills, product docs, and the instruction files the
tree ships. It does not apply to repo-internal coordination text — AGENTS.md, commit messages, and pull request titles
and bodies are written for the team. On that reader-facing prose: it addresses the public reader, any deployment's
agent, any user; the operator is one reader, never the assumed one. A ruling written for the operator alone reads as
instruction to every user's agent: a note about this repo's own review process, written as if only the operator would
read it, once read as an invitation for every user's agent to file pull requests against the repo. House process and
internal rulings stay out of reader-facing prose, or are stated as one deployment's configuration, not as instruction to
the reader.
