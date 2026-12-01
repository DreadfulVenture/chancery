// PRJ-340: the unattended-review contract. The serve settles a tool
// request against the merged ruleset — the agent's rules first, the
// session's own last — with the last matching rule winning, and an
// unmatched request defaults to ask. An ask nobody answers parks the
// tool fiber forever: the turn never settles, the poll budget expires,
// and the review turn dies to the stuck-turn interrupt. Nobody can
// answer a review session's ask — the CLI's auto-replier answers only
// its own --auto runs, and this driver holds no event stream. Session
// rules merge last and match on action and resource alone, so the
// allow-all outranks every earlier row it matches, agent-level and
// config-level, whatever that row's effect — rules cannot select on a
// prior rule's effect. The rows a deliberate chain must keep ride after
// it as explicit restatements (the two rows below); whatever the chain
// denied and is not restated opens for the session. A deny the chain
// keeps settles loud — the call fails, the turn continues; only an
// unanswerable ask parks the tool fiber. The config floor's deny-all
// rides the permissions layer and the stamp overrides it there; the
// floor's integration.connect deny rides the separate policies key — a
// different evaluator over config documents alone — and the stamp leaves
// it standing.
//
// The restatement rows keep what the allow-all would otherwise retire,
// each stating the match that row is held by. The Code Mode execute row:
// the tool snapshot's Code Mode gate reads the last rule matching the
// execute action and turns Code Mode off only when that rule carries
// resource * with deny, so the row states resource * explicitly — a bare
// allow-all would flip sessions out of the direct-tool shape, MCP tools
// re-routed into the Code Mode catalog, which the review flow's tool
// calls are addressed by name in. The git push row restates the reviewer
// agent's own frontmatter deny, so a push attempt still fails loudly as
// policy instead of sailing through as a grant the allow-all made.
//
// Coverage: the stamp rides the sessions this driver creates, and the
// delegated pass with them. Delegated children inherit the parent's
// permissions at create — session.create fills permissions with
// parent?.permissions when the input omits the field, and the subagent
// tool's create call omits it — so a child's merged ruleset carries the
// stamp last: the restated rows hold for children too, git pushes denied
// and Code Mode off included.
//
// The rows are their own module because two consumers read them as
// values: createSession here, and the agent-definition suite's
// containment assertion (every deny the reviewer definition carries must
// appear in this restatement), which a future frontmatter deny would
// otherwise retire silently.
export const UNATTENDED_PERMISSIONS: ReadonlyArray<{
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}> = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "execute", resource: "*", effect: "deny" },
  { action: "shell", resource: "git push*", effect: "deny" },
];
