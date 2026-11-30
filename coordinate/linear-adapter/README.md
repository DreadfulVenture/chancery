# Linear adapter

The Linear implementation of the director plugin's `ticket_resolve` contract (declared zod-typed in
`coordinate/director`). The director's dispatch and worktree gates hand a branch name to whatever tool the deployment
wires under that contract, and this plugin is the Linear answer: a branch name that binds a Linear issue under the
deployment's convention resolves before anything links the PR to an invented or wrong ticket — because the branch name
is what links the PR to the ticket.

## The convention

The id shape is the deployment's, not the product's (DV-607). This adapter applies Linear's own issue-identifier shape —
`<TeamKey>-<number>`, any team key — to the branch name: the key runs from a boundary character (`/`, `_`, `-`) or the
name's start, case-insensitively; the number ends at the next boundary or the name's end; and the leftmost candidate
under a configured key wins, looked up in Linear's uppercase identifier form. Which keys count is the deployment's
configuration, on the plugin entry's options:

```json
{
  "plugins": [
    {
      "package": "/nix/store/<hash>-linear-adapter",
      "options": { "teamKeys": ["DV"] }
    }
  ]
}
```

An entry without `teamKeys` keeps the tool, and its consults throw named — an unconfigured deployment rules nothing
instead of guessing a key.

## The contract

- Input: `{ branch: "<branch name>" }` — the gate hands the whole branch name over; the adapter owns its interpretation.
- Reply: `{ status: "no-ticket" }` when the name binds no ticket under the configured keys,
  `{ status: "not-found", id }` when the bound id does not exist, `{ status: "found", id, title? }` when it does. The
  reply is constructed here, never parsed; the convention schema above is the one validation this package carries.

## How it resolves

The adapter registers one OpenCode tool, `ticket_resolve`, through the plugin tool domain — a folder plugin like the
director's. Its execute looks the host's Linear issue-lookup tool up in the tool registry per call (MCP tools register
lazily as their servers connect) and calls it there, so Linear access rides whatever the host's Linear MCP surface
already provides — however the deployment wired it, gateway or direct MCP. The adapter names no endpoint and mints no
credential; a host without a Linear surface keeps the tool, and the lookups throw.

The registry spelling it looks for is a tool named `*_Linear-get_issue` (an MCP tool namespaced under its configured
server key). The lookup asks for the `title` field only, so every resolution is a small reply.

## The degrade discipline

The gate's own rule: an outage invents nothing. A definitive not-found is the only not-found — Linear's own "Could not
find referenced Issue." wording, or an explicit 404. A missing Linear surface, an auth or transport failure, or a reply
the resolver cannot read throws, which the gate reads as unavailable and proceeds with a named log. Inventing not-found
on an outage would refuse real tickets.

## Install

`nix build .#linear-adapter` from the chancery flake produces the plugin folder. Add it to your opencode config's
`plugins` list in the object form above, since the team keys are entry options, beside the director's entry when you
want the ticket gate live.

The host needs a Linear MCP surface in its OpenCode config for the lookups to answer; a host without one keeps the tool,
and the lookups throw.

Permission entries in the flake's `opencodeConfig` export, for the deployment to overlay: `ticket_resolve` and the
`*_Linear-get_issue` lookup are allowed to every session, because the gate's calls evaluate permissions in the calling
session and an unlisted action asks — a headless session has nobody to answer.

## Checks

- `make test-linear-adapter` runs the tests: the registration shape, the convention schema over real branch-name shapes,
  the found, not-found, and no-ticket paths with fixture replies replayed from a fake registry tool (never the live
  service), the unconfigured-entry refusal, the degrade cases, and the contract-shape assertions.
- `npm run typecheck` is the package's strict tsc gate.
- The flake's `linear-adapter-loads` check imports the packaged entry and asserts the plugin shape, so a layout slip is
  a build failure instead of a plugin the host silently skips.
