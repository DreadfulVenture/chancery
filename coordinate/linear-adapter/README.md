# Linear adapter

The Linear implementation of the director plugin's `ticket_resolve` contract (declared zod-typed in
`coordinate/director`). The director's dispatch and worktree gates hand a branch name to whatever tool the deployment
wires under that contract, and this plugin is the Linear answer: a branch name that binds a Linear issue under the
deployment's convention resolves before anything links the PR to an invented or wrong ticket — because the branch name
is what links the PR to the ticket.

## The convention

The id shape is the deployment's, not the product's (DV-607). This adapter applies Linear's own issue-identifier shape —
`<TeamKey>-<number>` — to the branch name: the key runs from a boundary character (`/`, `_`, `-`) or the name's start,
case-insensitively; the number ends at the next boundary or the name's end; and the leftmost candidate under a counted
key wins, looked up in Linear's uppercase identifier form.

The counted keys are the workspace's real teams, read from Linear's `list_teams` tool (every page) on first use and
cached for the process. When a branch candidate's key is not in the cache, the adapter reads the team list again, at
most once a minute, so a team added in Linear counts on its first branch without a config edit, and a branch like
`fix-utf-8` stays no-ticket without costing a team-list call on every resolve.

Two plugin-entry options are optional:

```json
{
  "plugins": [
    {
      "package": "/nix/store/<hash>-linear-adapter",
      "options": { "teamKeys": ["ENG"], "server": "work-linear" }
    }
  ]
}
```

- `teamKeys` narrows the counted keys: only keys both in Linear and in the list count. Without it, every Linear team
  counts.
- `server` names the host's Linear MCP server key when it is neither of the default spellings below.

## The contract

- Input: `{ branch: "<branch name>" }` — the gate hands the whole branch name over; the adapter owns its interpretation.
- Reply: `{ status: "no-ticket" }` when the name binds no ticket under the counted keys, `{ status: "not-found", id }`
  when the bound id does not exist, `{ status: "found", id, title? }` when it does. The reply is constructed here, never
  parsed; the convention schema above is the one validation this package carries.

## How it resolves

The adapter registers one OpenCode tool, `ticket_resolve`, through the plugin tool domain — a folder plugin like the
director's. Its execute looks the host's Linear `get_issue` and `list_teams` tools up in the tool registry per call (MCP
tools register lazily as their servers connect) and calls them there, so Linear access rides whatever the host's Linear
MCP surface already provides — however the deployment wired it, gateway or direct MCP. The adapter names no endpoint and
mints no credential; a host without a Linear surface keeps the tool, and the lookups throw.

The host gives an MCP tool the registry id `<server key>_<tool name>`, and the adapter matches on that id
(case-insensitively; on the name only when a listing carries no id). Two spellings match by default:

- `linear_get_issue` and `linear_list_teams`: Linear's own MCP server, keyed `linear` in the host config.
- `*_Linear-get_issue` and `*_Linear-list_teams`: a gateway that prefixes each tool with its product, under any server
  key.

With the `server` option set, only `<server>_get_issue` and `<server>_list_teams` match, with the key normalized the way
the host normalizes it (characters outside letters, digits, `_`, and `-` become `_`). A bare `get_issue` never matches:
other trackers' MCP servers expose a tool by that name too. The issue lookup asks for the `title` field only, so every
resolution is a small reply.

## The degrade discipline

The gate's own rule: an outage invents nothing. A definitive not-found is the only not-found — Linear's own "Could not
find referenced Issue." wording, or an explicit 404. A missing Linear surface, an auth or transport failure, or a reply
the resolver cannot read throws, which the gate reads as unavailable and proceeds with a named log. Inventing not-found
on an outage would refuse real tickets. The team list follows the same rule: a failed or unreadable `list_teams` read
throws, and never reads as a branch that binds no ticket.

## Install

`nix build .#linear-adapter` from the chancery flake produces the plugin folder. Add its path to your opencode config's
`plugins` list beside the director's entry when you want the ticket gate live: the plain path, or the object form above
when you set options.

The host needs a Linear MCP surface in its OpenCode config for the lookups to answer; a host without one keeps the tool,
and the lookups throw.

Permission entries in the flake's `opencodeConfig` export, for the deployment to overlay: `ticket_resolve`,
`*_Linear-get_issue`, `*_Linear-list_teams`, `linear_get_issue`, and `linear_list_teams` are allowed to every session,
because the gate's calls evaluate permissions in the calling session and an unlisted action asks — a headless session
has nobody to answer. A deployment that sets `server` adds the same two allows under its own key.

## Checks

- `make test-linear-adapter` runs the tests: the registration shape, the convention schema over real branch-name shapes,
  the found, not-found, and no-ticket paths with fixture replies replayed from fake registry tools (never the live
  service), the registry spellings and a decoy `get_issue` from another server, the team-list cache with its refresh and
  rate limit, the `teamKeys` restriction, the degrade cases, and the contract-shape assertions.
- `npm run typecheck` is the package's strict tsc gate.
- The flake's `linear-adapter-loads` check imports the packaged entry and asserts the plugin shape, so a layout slip is
  a build failure instead of a plugin the host silently skips.
