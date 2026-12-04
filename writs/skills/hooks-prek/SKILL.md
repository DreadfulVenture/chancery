---
name: hooks-prek
description:
  The prek lens for hooks — load it alongside hooks whenever the repository's gates run on prek. Carries the entry
  shapes, the dev-shell wiring that puts prek and the hook binaries on PATH, prek's native config surface beyond the
  pre-commit-compatible subset, and the concrete commands for the verification pass and the bypass ban.
license: MIT
metadata:
  audience: agents
  workflow: hook-gates
---

# The prek lens

This lens modifies `hooks` for repositories whose gates run on prek (<https://prek.j178.dev>). Where it speaks, it wins
on its own subject matter — the entry shapes, the dev-shell wiring, and the concrete commands. The custom checks live in
the base skill's "The custom checks" section and are runner-agnostic; this lens carries nothing for them beyond the
flake note below.

## The config and its entries

- `.pre-commit-config.yaml` sits at the repo root. Where YAML linting applies, `.yamllint.yaml` sits beside it; the
  config's yamllint hook reads that file automatically.
- prek runs the hooks. prek itself also takes remote hook repositories — `repo:` set to a URL and pinned with `rev` —
  but the fleet's discipline runs zero managed hook repos, so two shapes cover every entry in these gates:
  - `repo: builtin` — prek implements the hook in Rust (trailing-whitespace, end-of-file-fixer, check-yaml, and
    friends). No managed hook repo, no clone, no network.
  - `repo: local` — the hook names a binary; `language: system` entries resolve it through PATH or, for a repo script,
    the repo-relative path the entry names.

## The flake integration shape

A repo adopting the pattern needs two things from its flake, mirroring the shape of this repo's devShell. The devShell's
`packages` list carries prek and every hook binary the config's system entries name from nixpkgs (the custom checks'
scripts need nothing on PATH — their entries name the repo-relative path, as the base skill's "The custom checks"
shows). The devShell's `shellHook` runs `prek install -f --hook-type pre-commit --hook-type pre-push`, which mints the
pre-commit and pre-push shims in `.git/hooks`. Linked worktrees share that hooks directory through the common gitdir, so
one mint covers every worktree on the host; a brand-new clone needs one `nix develop` (or direnv) entry before its first
commit.

Because system entries resolve through PATH, and only the dev shell provides that PATH, commits go through
`nix develop -c git commit ...`. A bare-shell commit fails at the first hook resolved off PATH with `enoent` — that
failure means the shell never entered the dev shell, not that the hook is broken. The repo-script entries before it
carry their own interpreter and run in any shell.

## Native prek config

The YAML file and the hook keys it carries above are the pre-commit-compatible subset — upstream pre-commit reads them
too, with one exception: `repo: builtin` is prek-only, and upstream pre-commit cannot read a config whose entries use
it. A config that must work with both keeps the YAML shape, avoids prek-only features, and skips `repo: builtin`. This
section is the prek-only surface, grounded in prek's Configuration page (<https://prek.j178.dev/configuration/>) and its
differences page (<https://prek.j178.dev/diff/>); re-verify there when a key behaves oddly.

The site describes a newer prek than the one these gates run: the dev shell and CI run prek 0.3.11, and this section is
checked against that binary, not the site. The pinned prek honors native `prek.toml`, plain integer hook priorities,
workspace discovery, and the automatic fast path; the manifest embedding, hook `groups` and their runtime flags,
priority aliases, `stage_fixed`, and the pattern builtins are site-only until the pin rolls. Each item carries its side.

- **Native TOML config — on the pin.** prek reads `prek.toml` in place of YAML, and `prek util yaml-to-toml` migrates an
  existing YAML config without preserving its comments; both are in the pin. Manifest embedding — `[tool.prek]` in
  `pyproject.toml`, and `[package.metadata.prek]` or `[workspace.metadata.prek]` in `Cargo.toml` (the package table wins
  when a manifest defines both) — is site-only: the pinned prek does not discover `[tool.prek]`. The pyproject shape,
  for the pin that grows it:

  ```toml
  [[tool.prek.repos]]
  repo = "builtin"
  hooks = [{ id = "check-json" }]
  ```

- **Hook `groups` — lands with the pin.** Tag hooks with arbitrary labels (`groups: [ci, format]`) and select at
  runtime: `--group` matches any listed group, `--require-group` requires every one it names, and `--no-group` excludes
  one. One config can then define CI, lint, and format workflows without a config per workflow. The pinned prek does not
  honor the hook key, and none of the three flags exist on it.
- **Hook `priority` — plain integers on the pin; aliases land with it.** An integer `priority` orders execution — lower
  values run earlier, and hooks sharing a value run concurrently. A top-level `priorities` mapping naming aliases is
  site-only: the pinned prek rejects an alias as the value. Give hooks that mutate the same files different priorities;
  concurrent writes to shared files have undefined results.
- **`stage_fixed: true` on a formatter — lands with the pin.** The hook stages its own fixes, so the commit carries them
  without a second `git add`, while your unstaged edits stay out of the commit. Only the installed pre-commit shim
  stages; a manual `prek run` leaves the fixes for review as usual. The pinned prek ignores the key.
- **Workspace mode for monorepos — on the pin.** Each subproject keeps its own config file, one `prek run` at the root
  runs every project's hooks, and independent projects at the same directory depth run concurrently, with child projects
  still running before their parents.
- **`repo: builtin` extras — the fast path is on the pin; the pattern hooks land with it.** prek runs an automatic fast
  path: hooks from the pre-commit-hooks repository execute their Rust implementations with no config change (opt out per
  hook by pinning the hook's declared `language`, or globally with `PREK_NO_FAST_PATH=1`). The pattern builtins —
  `deny-pattern` and `require-pattern`, regex gates over file contents, the job pre-commit configs do with
  pygrep-language hooks — are site-only: the pinned prek's builtin set carries neither, and it rejects the ids as
  unknown.

## The verification pass, in commands

```bash
nix develop -c prek run --all-files
nix flake check
```

`--all-files` is what makes it a tree-wide pass: a file's staged state hides what the whole tree looks like after the
fixers run. The base skill's "The verification pass" states why the tree-wide pass beats the per-commit pass; this lens
carries the commands to run, after any change to the config and before pushing a rebased branch.

## Never bypass a hook

The base skill's never-bypass discipline holds here in full — a rejection is information, and disabling a hook by
environment variable, by command-line flag, or by uninstalling it is banned in every lane. What a rejection meets in
prek: with the config checked in, every clone carries it, so the failure a bare shell actually hits is the `enoent` at
the first hook resolved off PATH (see "The flake integration shape") — the shell never entered the dev shell, and the
fix is entering it, `nix develop -c ...` for the commit that was rejected.
