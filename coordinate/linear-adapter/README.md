# Linear adapter

The Linear implementation of the director plugin's `ticket_resolve` contract (declared zod-typed in
`coordinate/director`). The director's dispatch and worktree gates check a `prj-###-…` branch name's ticket id against
whatever resolver the deployment injected under that contract — an invented or mistyped id refuses the dispatch, because
the branch name is what links the PR to the ticket. Without an injected resolver those gates degrade to a named log and
proceed, which is what every deployment without an adapter runs with.

This plugin is that adapter for Linear, the tracker this deployment uses.

## The contract

- Input: `{ id: "<ticket id>" }` — the gate hands `PRJ-<digits>` extracted from the branch name.
- Reply: `{ status: "found", title }` when the id names a real Linear issue, `{ status: "not-found" }` when it does not.
  The reply is constructed here, never parsed, so the adapter carries no schema dependency.

## How it resolves

The adapter registers one OpenCode tool, `ticket_resolve`, through the plugin tool domain — a folder plugin like the
director's. Its execute looks the host's Linear issue-lookup tool up in the tool registry per call (MCP tools register
lazily as their servers connect) and calls it there, so Linear access rides whatever the host's Linear MCP surface
already provides — the llm-proxy gateway in this deployment. The adapter names no endpoint and mints no credential; a
host without a Linear surface keeps the tool, and the lookups throw.

The registry spelling it looks for is a tool named `*_Linear-get_issue` (an MCP tool namespaced under its configured
server key). The lookup asks for the `title` field only, so every resolution is a small reply.

## The degrade discipline

The gate's own rule: an outage invents nothing. A definitive not-found is the only not-found — Linear's own "Could not
find referenced Issue." wording, or an explicit 404. A missing Linear surface, an auth or transport failure, or a reply
the resolver cannot read throws, which the gate reads as unavailable and proceeds with a named log. Inventing not-found
on an outage would refuse real tickets.

## Install

`nix build .#linear-adapter` from the chancery flake produces the plugin folder. Add its path to your opencode config's
`plugins` list, beside the director's entry when you want the ticket gate live:

```json
{
  "plugins": ["/nix/store/<hash>-director", "/nix/store/<hash>-linear-adapter"]
}
```

The host needs a Linear MCP surface in its OpenCode config (the llm-proxy gateway's here) for the lookups to answer; a
host without one keeps the tool, and the lookups throw.

Permission entries in the flake's `opencodeConfig` export, for the deployment to overlay: `ticket_resolve` and the
`*_Linear-get_issue` lookup are allowed to every session, because the gate's calls evaluate permissions in the calling
session and an unlisted action asks — a headless session has nobody to answer.

## Checks

- `make test-linear-adapter` runs the tests: the registration shape, the found and not-found paths over fixture replies
  replayed from a fake registry tool (never the live service), the degrade cases, and the contract-shape assertions.
- `npm run typecheck` is the package's strict tsc gate.
- The flake's `linear-adapter-loads` check imports the packaged entry and asserts the plugin shape, so a layout slip is
  a build failure instead of a plugin the host silently skips.
