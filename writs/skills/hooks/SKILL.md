---
name: hooks
description:
  Configure a repository's hook gates — what a hook config is, the checked-in shape, hook anatomy, formatter and checker
  hooks, the fleet's custom checks shipped as real script files beside this skill, the verification pass, and the
  never-bypass discipline. Runner-agnostic; the runner's concrete mechanics ride in a lens skill, and the Lenses section
  names this fleet's lens.
license: MIT
metadata:
  audience: agents
  workflow: hook-gates
---

# Hook gates

Hook gates are the checks and fixers a repository runs on every commit and push — formatters, linters, and structural
checks that keep the tree in one style and catch contract violations before review does. One config file declares them,
and git fires them at its hook points. This skill states the discipline the configuration carries and the custom checks
the fleet ships; the runner's concrete mechanics ride in a lens skill loaded alongside this one (see Lenses).

## The checked-in config

A repository's hook gates are declared by one config file checked in at the repo root, plus any companion config the
hooks read by convention (a linter's rule file checked in beside the main config, so the hooks and CI read the same
rules). The checked-in config is the reviewable contract of which gates run:

- A reviewer reading a diff sees exactly which hooks run, on which files, with which excludes. Changing a gate is itself
  a reviewable change.
- Every clone and every linked worktree reads the same bytes from checkout. Nothing regenerates, and no two trees drift.

A config a tool generates does not do this. A generated config is rendered into a store path and reaches a checkout
through a symlink that a dev-shell entry creates. A fresh clone or a linked worktree has no such entry until someone
enters the shell in that tree — so to every other shell there, the config does not exist, and every commit reports a
missing config. The checked-in shape wins because it carries the gates everywhere from clone, and the dev shell's job
shrinks to providing the hook binaries and installing the git hooks that fire the gates.

## Hook anatomy

Every hook entry carries the same levers:

- **id** — the hook's stable name, which CI and the verification pass key on.
- **stages** — when the hook fires: on commit, on push, or only when run by hand.
- **types / types_or** — which files the hook inspects, selected by file type (text, python, shell, yaml); a
  files/exclude pair narrows the selection by path pattern.
- **args** — flags passed through to the hook's tool.
- **run behavior** — whether the hook receives filenames or runs over the whole tree, and whether it runs even when no
  file of its type is staged.

Hooks split into two kinds, and the difference changes how you react to a rejection:

- A **checker** inspects and reports — merge-conflict markers, byte-order marks, shebang scripts that should be
  executable. Its rejection names something to fix by hand.
- A **formatter (fixer)** inspects and rewrites — trailing whitespace, end-of-file newlines, formatting. Its rejection
  is a proposed fix already applied to the working tree: review the rewrite and commit it. Never retry blind and never
  skip.

A mutation fixer must not touch a generated surface. Where files are machine-generated — an ORM's migration journal,
build output — a formatter's rewrite is a standing diff against the next generate, so the hook carries an exclude for
that surface with the reason recorded beside it.

## The custom checks

Three custom checks extend the builtins, and they are runner-agnostic: the wiring is pre-commit config format, which
every runner this fleet uses reads. The scripts ship as real files beside this skill, under `scripts/` — one home, so
the bodies the skill teaches and the bodies a repo adopts cannot drift. An adopting repository copies each script from
there into its tree at `scripts/hooks/<hook-id>`, makes it executable with a shebang, and wires it as a `repo: local`
entry whose `entry` names the repo-relative path. The scripts are plain shell and inspect the filenames the runner hands
them. A check that passes exits zero; a check that rejects writes one line per offending file to stderr and exits
nonzero.

- **forbid-binary** — flags every binary file the filter hands it.
- **script-must-have-extension** — non-executable shell scripts must carry `.sh`/`.bash`/`.zsh`/`.ksh`/`.bats`. The
  script classifies the files the filter hands it: it reads the shebang line and rejects a file only when the shebang
  names a shell interpreter while the filename lacks one of the accepted extensions. The wiring hands it every
  non-executable text file (`types: [text]`, `exclude_types: [executable]`) because a runner tags a shell script by
  extension or by an executable shebang — a non-executable extension-less script carries no `shell` tag for a filter to
  select.
- **script-must-not-have-extension** — executable shell scripts must not.

Two worked wiring entries:

```yaml
- id: forbid-binary
  name: forbid-binary
  language: system
  entry: scripts/hooks/forbid-binary
  types: [binary]
  exclude: ^assets/
```

```yaml
- id: script-must-have-extension
  name: script-must-have-extension
  language: system
  entry: scripts/hooks/script-must-have-extension
  types: [text]
  exclude_types: [executable]
  exclude: \.envrc
```

The three are self-consistent with each other: a hook script at `scripts/hooks/script-must-have-extension` is an
executable shell script with no extension, exactly what script-must-not-have-extension asks for. A check wired against
`types: [binary]` never runs on text files, and the `exclude` on each entry carves out the paths where the rule
legitimately does not apply. The `exclude` lines above are this repo's own carve-outs, shown as examples of the lever —
an adopting repository drops or replaces them for its own tree.

## The verification pass

Per-commit hooks see only the files a commit stages. Before changing the hook config, and after resolving conflicts by
hand, run the whole hook set over every file in the tree: the tree-wide pass sees conflicts and formatting drift the
per-commit pass cannot, and CI runs the same config the hooks do, so green locally predicts green there. The lens
carries the concrete commands.

## The never-bypass discipline

A hook rejection is information, never a reason to skip the hook. Diagnose what the hook rejected and fix that: enter
the environment that provides the hook's binaries, commit the fixer's output, or correct what the checker flagged.
Disabling a hook — by environment variable, by command-line flag, or by uninstalling it — is banned in every lane, and
doing it is grounds for an operator ban. A missing-config rejection never justifies a bypass: it means the shell never
entered the environment that provides the gates, and the fix is entering it.

## Lenses

The discipline is runner-agnostic: it speaks of a hook config, hook entries, and a verification pass, and never names a
runner. The runner-specific mechanics live in lens skills — one lens per runner, loaded by its ID through the skill
tool:

- `hooks-prek` — this fleet's gates run on prek.
