# Zenigata

Zenigata is the pull-request review bot of the chancery house: an operator tags a pull request for review, the bot runs
a reviewer session over it, and the review lands on the pull request as comments — verdict, summary, and inline notes.
Replies to its comments get answers in thread, and what those exchanges surface about the repository is stored for the
next review. The bot never merges, never labels, and never publishes anything beyond its own comments.

A review is the reviewer session's own work: the pipeline dispatches one prompt with the pull request's material, and
the session runs its shipped skill flow — `review-pr` for the two passes over the diff, `humanizer` for the prose — and
posts the review itself with the forge tools the deployment passes it. The pipeline records what the session reports:
the reply's final line is the run's outcome for the journal, the runs table, and the notifications — and when the reply
carries no status line, the forged review itself answers: a review that landed counts as posted whatever the reply said.
A failed run is not the end of a request: the bot re-arms it — up to two resume attempts in the same reviewer session,
re-prompting with what went wrong, and a moved-head resume folds in the new diff after a ten-minute de-bounce hold. When
the budget is spent, the program posts one failure comment carrying what the error was, and once that comment is on the
pull request the chain clears the request's pending review-request row — a re-request after that re-arms instantly. A
comment that failed to post clears nothing: the row stays pending and the pending sweep stands behind it (see
`docs/deployment.md`, "The rearm chain and the program's error post").

## Architecture

The bot core consumes two contracts and nothing concrete: a `ForgeAdapter`, which isolates it from whatever forge the
deployment runs, and a `SessionDriver`, which isolates it from the agent runtime. The concrete adapters — HTTP for the
forge side, the opencode background service for the sessions — live in `src/adapters/`, so a deployment can swap either
side without touching the pipeline. Memory lives in the session itself (DV-626): the runtime's serve composes the
operator's memory plugin, and the sessions recall and store through its tools the way the operator's own sessions do.
The intake server accepts adapter events, the review pipeline dispatches and records — the worktree build, the one
prompt, the status bookkeeping — and everything the bot does lands in an append-only journal and a set of metrics.

## Layout

| What                        | Where                                   |
| --------------------------- | --------------------------------------- |
| Bot core and pipeline       | `src/`                                  |
| Contracts                   | `src/contracts/`                        |
| Adapters and test doubles   | `src/adapters/`                         |
| Review agent definition     | `agent/reviewer.md`                     |
| Persona (packaged default)  | `persona.md`                            |
| Status page icon (packaged) | `assets/favicon.svg`                    |
| Nix packages                | `package.nix`, `runtime.nix` (this dir) |
| Docs                        | `docs/`                                 |

## Local development

Node and npm come from the flake's dev shell:

```sh
nix develop -c npm test        # the full suite
nix develop -c npm run build   # tsc into dist/
nix develop -c npm run typecheck
```

The tests are hermetic: they run against a bare git fixture, the in-tree adapter doubles, and an in-memory MCP server —
no forge, no network, no agent runtime.

## Building the package

```sh
nix build .#zenigata
```

The output carries `bin/zenigata`, the packaged persona at `persona.md`, and the agent definition at
`share/zenigata/agent/`. A deployment runs `.#zenigata-runtime`'s `bin/zenigata-stack` under its own service manager;
`docs/deployment.md` lists what it has to provide.

## Docs

- `docs/forge-adapter.md` — the HTTP contract an adapter author implements.
- `docs/session-driver.md` — the session driver contract and the version-pin rationale.
- `docs/deployment.md` — every environment variable, what a deployment wires itself, metrics, the journal schema, and
  the memory plugin's wiring.
