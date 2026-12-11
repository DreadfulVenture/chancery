# director

The coordination plugin for OpenCode: one folder that gives a director session its whole surface. Loaded, it registers

- the **director agent** (parsed from `agent/director.md` at load time),
- the **orchestration skills** — `orchestrate`, `dispatch-worker`, `steer-worker` — from `skills/`,
- the **commands** — `drive-project`, `status-report` — from `commands/`,
- the **tools**: `director_dispatch`, `director_steer`, `director_worker_status`, `director_sessions`, `report_read`,
  `manifest_write`, `manifest_read`, `manifest_drop`, `worktree_add`, `worktree_remove`, `worktree_list`.

The module (`director.ts`) is the server part. Its one runtime dependency is `zod` (the ticket contract's validation),
shipped beside the entry; it is also the mail leg the mail-watcher imports — one envelope definition for the family,
never a fork. The files it reads at load time resolve beside itself, so the packaged layout mirrors the source layout:
`agent/`, `skills/`, `commands/` at the artifact root.

`director_dispatch` also registers the mail-watcher's branch watch for the dispatched worktree's branch (PRJ-581), when
the watcher family is reachable in the host's tool registry: every CI run of that branch's head then mails the
coordinator unasked. The reply's `watch` field carries the registration — the watch id to forget with `watcher_forget`
when the slice closes (a branch watch the watcher's own dissolve already took — the branch gone from the forge — answers
no such watch; dispose either way); a watch another session already owns carries `claimed: true, claimedBy` (its verdict
rides mail to that session, not here), a self-owned one `existing: true` — or a named `{registered: false, reason}`
degrade; the watcher family is not enrolled on every host's daemon, and the degrade is that gap's record. The dispatch
never fails on the watch. An origin on GitHub gets the watcher's `github-branch` watch. Which other origins get the
Forgejo branch watch depends on the `forgejoHosts` option (see Configure).

The entry's setup also registers the per-turn delegation reminder (PRJ-519), inline in the entry so the folder ships no
second module file. The mechanism is the built-in plan plugin's: the reminder is stored as a host synthetic with
`resume: false` the moment a session is created as the director or switched onto it, so the transcript carries it into
every model window with no wake and no empty turn, and the model-request assembly hook re-checks each window and splices
(and re-stores) what compaction stripped — or a leave line, when the session's agent moved off the director. Two
activations that both see a lane change each persist their own copy; the reconcile's exact-text scan of the window
treats any copy as carried, the same unguarded shape the plan reminder ships with.

## Install

`nix build .#director` from the chancery flake produces the plugin folder. Add the built folder's path to your opencode
config's `plugins` list — the plain path when you need no options, the object form when you do:

```json
{
  "plugins": ["/nix/store/<hash>-director"]
}
```

OpenCode resolves the entry through the folder's package.json exports, loads the module at the root, and the plugin
registers its agent, skills, and commands in setup, so nothing else rides the install — no scanned-directory link, no
per-file wiring. A running session keeps the version it loaded; a rebuilt deploy names the new build's store path in the
same entry, and new sessions pick up the new build. The entry's path changes with every rebuild, and how a deployment
keeps it stable is the deployment's own call.

The linear-adapter goes into the same list the same way when you want the ticket gate live (its README carries the
shape). The read-only permission allows for the resolver and the deny-by-default floor for the director tooling ride the
flake's `opencodeConfig` export for the deployment to overlay. Don't also link the folder into the scanned plugins
directory: the scan and the entry then load the same folder twice, the second instance is discarded as a duplicate, and
the only trace is a `failed` row in `opencode plugin list` (upstream issue anomalyco/opencode#48706, still open).

## Configure

No settings by default. The entry that loads the plugin is also where settings attach: replace the plain path with the
object form naming the same path, spelled exactly as it sits on disk — absolute store path, no `~`, no trailing slash:

```json
{
  "plugins": [
    {
      "package": "/nix/store/<hash>-director",
      "options": { "logLevel": "debug" }
    }
  ]
}
```

The spelling is load-bearing: a differently spelled path to the same directory registers a second instance under the
same plugin id, the entry is discarded as a duplicate, and its options vanish silently (the only trace is a `failed` row
in `opencode plugin list`).

Three options exist today:

- `logLevel`: set it to `debug` to make the module emit point observations on stderr (dispatches, steering,
  registrations, wake notices).
- `forgejoHosts`: a list of host names, such as `["git.example.com"]`, that the mail-watcher's Forgejo source serves.
  Hosts match case-insensitively. When it is set, a dispatched worktree whose origin is on a listed host gets the
  Forgejo branch watch, and an origin on any other host that is not GitHub registers nothing and gets a named degrade.
  When it is unset, the director cannot tell a Forgejo host from any other: origins on gitlab.com and bitbucket.org
  degrade, and every other host that is not GitHub gets the Forgejo branch watch, keyed against whichever Forgejo the
  watcher is configured for.
- `watcherPollSeconds`: the watcher daemon's poll cadence, in seconds per poll the way the daemon's own `pollSeconds`
  names it. The dispatch's staleness bound on the PR board's rows is three cadences wide; the director reads this option
  for it and defaults to the watcher's own 30s. It is a second knob by design: the watcher daemon's cadence rides the
  daemon's config block, which the director's options entry cannot reach, so a deployment that widens the daemon's
  `pollSeconds` sets this to the same number. A deployment that widens only the daemon's side keeps the 30s default
  bound, and rows on that slower board read stale at every dispatch. The parse is the daemon's own: a positive number,
  quoted or bare, and a dispatch whose option would not parse degrades named instead of silently riding the default.

The environment is not read — a client runs with whatever its editor was launched from, so settings ride the config
entry or nothing.

## Ticket resolver

`director_dispatch` and `worktree_add` gate a branch name through the deployment's ticket resolver — a tool named
`ticket_resolve` in the host's tool registry, answering the contract declared in `ticket-gate.ts` (`TicketResolveInput`,
`TicketResolveReply`). The gate hands the whole branch name over; the resolver owns the deployment's ticket convention —
which names bind a ticket, and which id they bind — and replies `no-ticket` when the name binds none under its
convention, `not-found` with the id when it binds one that does not exist, and `found` with the id and title when it
does. The runtime ships no id pattern of its own: which branch names carry ticket ids is the deployment's convention,
not the product's.

Without a resolver wired the gate does not fire, and every consult that cannot be ruled — a missing registry read, an
off-contract reply, a thrown lookup — degrades to a named log naming the consulted surface. A definitive no-ticket reply
is the ordinary ungated branch and stays silent.

The deployment wires the resolver either by putting the linear-adapter into the plugins list beside the director in its
own opencode config (its README carries the shape and the options), or by implementing the same contract in its own MCP
server — both answers are first-class, and the contract is the only thing the gate depends on. The resolver's read-only
permission allow rides the flake's `opencodeConfig` export; a config without it gets the named degrade. Residual: a
branch name minted outside these two surfaces never passes this gate, and the tracker links whatever that name carries —
the gate covers the plugin's two binding surfaces by design.

## The agent definition

`agent/director.md` is the source of truth for the agent, in the frontmatter-plus-body form. The plugin parses it
strictly: the fields it accepts are exactly `description`, `mode`, `temperature`, and the legacy `permission` map (whose
action names it migrates the way the host migrates agent files — `task` to `subagent`, `bash` to `shell`). An unknown
field, an unknown mode, or an unknown effect is an error at load time, never a silent ignore. The parsed definition is
registered through an upsert: the host's `update` creates the agent when the id is missing (upstream #45841), then
applies the callback. A consumer's own `agents.director` entry or `agent/director.md` overrides it per field: the host
applies configured plugins before config-file agents, and the config layer sets only the fields its entry defines, so
the consumer's values win. Permission rules evaluate last-match-wins (the host's `Permission.evaluate` takes the last
matching rule), and the consumer's rules land after the shipped ones.

The flake's `opencodeConfig` fragment is what grants the director agent its mutating tools: `director_dispatch`,
`director_steer`, `manifest_write`, `manifest_drop`, `worktree_add`, and `worktree_remove`. The fragment denies them to
every agent and allows them to the director through `agents.director.permissions`, both generated from one list in the
flake. This file carries no allow for them: at opencode v2.4.4 an allow the plugin registers itself can lose to the
config-level deny. A deployment that loads the plugin without the fragment has no floor for those tools. The
`opencode-config-director-allow` flake check fails when a denied tool lacks the director's allow or an allow lacks its
deny.

## Checks

- `make test-director` runs the tests (it installs the package's dependencies first), including the shipped-file parse
  and the registration assertions; `make check-director` adds the package's own strict tsc gate (`npm run typecheck` in
  `coordinate/director`) and the zod pin agreement the mail-watcher's lockfile must carry.
- The package build refuses skills that still carry a client-split marker.
- The root flake's `director-loads` check imports the packaged entry and parses the packaged agent definition, so a
  layout slip or a malformed file is a build failure instead of a plugin OpenCode silently skips.
