<div align="center">

<img src="assets/chancery-logo.svg" alt="Chancery" width="140">

# Chancery

</div>

Chancery is a monorepo of agent tooling. Each product gets a short section below. The rest of this document describes
memory-store: its clients, development, configuration, and deployment. The flake ships every product as packages and
flake exports; each deployment links and runs them its own way.

## The products

### memory-store

Agents lose context between sessions. Last week's fix, a schema decision, a tool's quirk: all of it disappears when the
process exits. memory-store keeps it. It captures every conversation turn into a local SQLite database on your machine.
Recall finds prior decisions and fixes by intent, not by date. Consolidation summarizes quiet sessions into durable
knowledge. A write gate lets only sessions a human started write the memories that steer future behavior. The core path
needs no cloud service and no API keys; an optional hub relay syncs several hosts. An OpenCode plugin and a Cursor hook
are its clients, and the sections after this inventory describe them.

### zenigata

The pull-request review bot. An operator tags a pull request for review, the bot runs a reviewer session over it, and
the review lands on the pull request as comments — verdict, summary, and inline notes. Replies get answers in thread.
Its forge adapter (`review/forgejo-adapter`) receives the forge's webhooks; its own docs live under
`review/zenigata/docs/`. A pending sweep re-reads the forge for review requests still owed the bot's verdict and moves
what it finds through the same intake the webhooks take, so a webhook the forge lost heals instead of stranding the
request.

### the mail-watcher

An OpenCode plugin (`watch/mail-watcher`) and the standalone daemon behind it, watching event sources and delivering
what they see as session mail. A forge is the generic term for a git host plus its CI runners (Forgejo, GitHub, and so
on). Code that works only against Forgejo says Forgejo; forge is kept for the generic sense. The Forgejo source watches
Forgejo runs and wakes its session when a pull-request review arrives after the watch registers; a `pr` watch follows
one Forgejo pull request to its close and also follows its mergeability — one wake when the PR falls out of mergeable
(mergeable → conflicts) and again when it returns (conflicts → mergeable), one wake per flip deduped on the row's last
seen value; the state the register read answered is spent onto the row, and the forge computes the field lazily, so a
not-yet-computed null is never a flip — the first trusted word after it is spent silently as the baseline, the same rule
the register read follows, and the first mail only ever fires on a real flip; a `repo` watch follows one Forgejo
repository as a whole — one wake per newly opened pull request on the repo, and one per new head sha on any open pull
request of it, each mail naming the PR's number, the head shas the diff saw (a push names the sha the watch last carried
for that PR, when it knows one), and the PR's url. The pull requests the repo already carries at register are the spent
backlog; a PR closed and reopened with an unchanged head does not wake again; draft PRs wake like any other open PR; a
PR opened and closed inside one pass interval is never reported; pushes to branches that carry no open pull request are
not reported — the `branch` watch is the per-branch tool — and a repo carrying more open PRs than the read walk's budget
(ten pages of fifty) stays silent, the refusal journaled once on its own line. The register refuses named when the
repository answers 404 for the credential, and a second session's register on the same repository registers in parallel;
the PagerDuty source turns PagerDuty incidents into mail the same way; the Linear source turns ticket changes on watched
Linear projects into mail under the same temporal rule — a ticket's changes wake only from its registration cursor
onward, never the pre-registration backlog. The GitHub source follows pull requests (`github-pr`), issues
(`github-issue`), pushed branches (`github-branch`), the token user's own notifications feed (`github-notifications`),
and one pull request as the reviewer (`github-reviewer`) by polling the REST API. A `github-notifications` watch wakes
once per review request aimed at the token's user — a first request or a re-request — or per mention of that user, the
reason carried in the wake and its mail so a review request reads apart from a mention; any other reason never wakes,
the waking rows at register are the spent backlog, the read includes read threads (the api's `all=true`) so a request
the user reads in their own GitHub ui still wakes, and the watcher never marks a thread read — the user's unread state
stays theirs. A feed watch upgrades with one burst of late mention mails: rows the old reason filter dropped took no
spent marker, so the first pass after the upgrade wakes every unread mention still in the feed's read row window, once.
A `github-reviewer` watch follows one GitHub pull request as the reviewer: one wake per review request aimed at the
token user — directly, or through a team the user belonged to at register — and one wake per mention of that user, each
carrying who asked and who or what team was asked (or that the user was mentioned), whether the request is a first
request or a re-request where the pull request's reviews on record can settle it, and the pull request's number and url;
no wake is ever a review, and no comment text rides one. The register reads the token user's login and team memberships
once and freezes them on the watch — a team joined later takes a re-register — and a pull request that closes or merges
dissolves the watch silently: no terminal mail, no forget. A `github-pr` or `github-branch` watch wakes once when its
head commit's CI reaches a verdict, reading the GitHub Actions workflow runs, the check runs that other apps post (a
review bot, a security scanner), and the combined commit status, and holding while a workflow run or check run is still
unfinished or a workflow run is awaiting a maintainer's approval. A new head pushed arms a fresh verdict. A `branch` or
`github-branch` watch ends itself when the forge no longer serves the branch — two consecutive absences dissolve it
silently, no forget needed — and the register refuses named when the branch is absent already. The director registers a
`github-branch` watch at dispatch when a worktree's origin is on github.com, and the Forgejo `branch` watch for a
Forgejo origin. The batched reviewer's wait (`watcher_wait_reviews`, PRJ-403) reads each requested pull request's
reviews once and answers per request immediately: a review request Forgejo still owes a verdict on — an unanswered
REQUEST_REVIEW marker with no verdict after it — arms its own watch row that mails once when the requested reviewer's
verdict lands and dissolves, while a pull request whose latest interaction is already a verdict (or that carries no
reviews) answers nothing-pending in the tool result and creates no row, so the register-backlog spend never eats a
review that is pending right now. All of the reading and every source token live in the standalone daemon
(`bin/watcher-daemon`, PRJ-540): the plugin in the session carries no credential and proxies the watch tools to the
daemon's local route.

### the director

An OpenCode plugin (`coordinate/director`) that gives director sessions their coordination tools: dispatching and
steering worker sessions over the host's session API, reading their turn reports as they finish, and a shared manifest
store for run state. The package ships the director agent definition, the orchestration skills, and the commands beside
it, and registers the whole surface when it loads.

### oc-wake

A CLI that delivers one wake prompt to an opencode session when a watched process exits — composition for background
jobs: `long-check & oc-wake --on-exit $! --message "done, look"`. The agent's shell never blocks. Its own doc is
`docs/oc-wake.md`.

### the writs

The skills, agents, and commands the suite's agents work from, under `writs/`. They ship per client —
`share/skills.cursor` and `share/skills.opencode` — because review skills compose per client at build time. The two
reminder plugins (`writs/plan-reminder`, `writs/discovery-reminder`) are writs products too: they deliver the plan and
discovery modes' per-turn reminders into OpenCode sessions.

Memory data is runtime state and is never part of this repository. The daemon stores it beneath `MEMORY_DATA_DIR`
(default: `~/.local/services/memory/data`) and queues sync records beneath `MEMORY_QUEUE_DIR`.

## Clients

One daemon serves both clients, and they do the same two jobs on either side: append every conversation turn to the
capture queue, and deliver at the event-shaped moments — the session-start knowledge-base block, and tool moments when a
bound tool fires. Deciding what to send is the daemon's job throughout; a client renders it. Nothing is injected at
message arrival on either client, and content reaches the agent by pull (`memory_recall`) or the moments.

Clients are told where things are rather than guessing: `client.json` (written by the deployment, overridable per key by
the environment) carries the daemon URL and the queue directory. A missing one is an error at startup, not a fallback —
a client quietly talking to the wrong port looks identical to one with nothing to say.

- `memory/opencode-client/memory.ts` — OpenCode, holding session state in the process.
- `memory/cursor-client/` — Cursor, run as a hook. Cursor starts a fresh process per event, so the session state the
  plugin keeps in memory lives in a per-conversation file under the queue directory. The package's Cursor registrar
  (`bin/memory-store-cursor-register`) registers the conversation events (`beforeSubmitPrompt`, `afterAgentResponse`,
  `preCompact`); the daemon registers the tool-time events (`beforeShellExecution`, `preToolUse`, `postToolUse`) itself,
  with matchers it rewrites whenever a tool rule is enrolled. The session-start block carries the knowledge-base doc
  inline, but not the facts matched to the opening request: those wait in the daemon, and the block tells the agent to
  fetch them with `knowledge_read` before anything else. If the agent's first tool call is anything but one of the
  memory tools, the hook refuses it once with the same instruction. `preToolUse` matches every tool for that reason, and
  it is also the counterpart to the plugin's `tool.execute.before`: it adds the workspace directory and the conversation
  to the memory tools that take them. A held tool moment refuses the call; an informational one rides `postToolUse`
  beside the result.

OpenCode keeps the full block, doc and facts together, because Cursor's limit is the only reason to split it. Measured
on Cursor 3.29.9, `additional_context` from `beforeSubmitPrompt` is inlined up to 10,000 characters per turn, and the
limit applies to the text of every hook on the event combined. Above it nothing is dropped: Cursor writes the full text
to a file under `~/.cursor/projects/<project>/agent-tools/` and tells the agent to read it. Blocks of 4 and 8 KB arrived
inline; 12, 16, 24 and 32 KB went to the file, intact. The doc is capped at 6,000 characters, so it fits with room for
the framing and other hooks. Five matched facts can each run to 1,200 characters, and the doc plus five of them can
reach about 13,000. That is why the facts are fetched. This is a separate behavior from `sessionStart`, which drops its
payload outright above a small size and is not used. A refusal from `preToolUse` reaches the agent through
`user_message`, which Cursor hands back as the tool's result; `agent_message` is accepted and not delivered.

`memory/store/instructions/memory.md` is the behavioral contract for the agent, and the daemon renders the persona floor
beside it. Both reach Cursor as always-applied rules and OpenCode through `experimental.chat.system.transform`, which
runs before every request, so a re-rendered floor lands without restarting the client.

## Development

```sh
nix develop
make test
```

`make memory-dev` starts a loopback-only hub, LLM stub, and daemon against a temporary directory. `make rehearse` adds
the client leg: real `opencode run` sessions capture into the same scratch stack, and the registry facts are asserted by
read-only SQL before the run directory is kept for inspection. Both relocate HOME/XDG and point every write path into
the run directory; a lost isolation variable aborts before any process spawns (dev-env.sh).

## Configuration

`MEMORY_SPAN_LOG` (`debug`, `info`, `error`) sets one level for the daemon and both clients; a deployment sets it in the
daemon's environment and as `log_level` in `client.json`, which is how it reaches the clients. At `debug` each side
emits point observations beside its spans — the locations a client resolved and whether standing context reached the
model. Reach for it before asking an agent what it received: a small model will flatly deny text that is present in its
own prompt.

Daemon lines go to the daemon's stdout, which the deployment's service manager sends wherever it sends them. The
OpenCode plugin writes to the process stderr, so `opencode run` shows them inline. The Cursor hook writes to stderr too,
which Cursor owns; run the hook by hand with a recorded payload to read them directly.

The daemon listens on `MEMORY_MCP_PORT` (default `17173`). Set `MEMORY_HUB_URL` only when using the optional relay; with
it unset, nothing queues for push and no sync cycle runs. Every internal LLM call carries two pins — reasoning effort
and an output ceiling (DV-241) — and the daemon never omits a pin on its own initiative: the default rides when the knob
is unset, a set value rides as given, and an empty knob value is the deployment's explicit unset. A route whose 4xx body
marks a pinned field unsupported fails the call loudly rather than being sent again without it; a response cut at the
ceiling is a failed attempt and retries, never stored. Consolidation requires `MEMORY_LLM_BASE_URL` and
`MEMORY_LLM_MODEL`, and `MEMORY_LLM_EXTRA_BODY` for routes that take per-request settings (Ollama only accepts reasoning
controls that way); it merges after the pins, so a deployment re-values a pin whose accepted spelling differs instead of
removing it.

Tool rules hold calls by default: a bound tool's first execution in each conversation is refused with the rule as its
error. `MEMORY_TOOL_HOLDS=0` makes every tool rule informational. Cursor's first-tool refusal for unfetched
session-start facts is not a tool rule, and the flag does not turn it off.

Writes are gated on lineage (PRD 20261114-lineage-gated-writes): a conversation may write only if its parent chain
reaches a human-started session. The initiator is declared by the deployment, never by the model — it rides the MCP
connection's URL beside `app` (the plugin writes `initiator` there from `client.json`'s `initiator` key or
`MEMORY_INITIATOR`; a webhook bot declares `agent`), and each registration line and capture carries the same declaration
for the session it names. The daemon resolves the root through the registry's parent links — a link that arrives after
the row was created backfills — and refuses writes from any conversation that does not reach a human: everything that
steers future behavior (rules, persona, corrections, deletions, tool rules) plus a bare write with no conversation at
all. Allowed for such callers: `memory_remember` with an observation label (`fact`, `insight`, `decision`, `task`),
stamped `author_type "agent"` at default weight and project scope — reads stay open, but their provenance pointers
(session ids, `summary_of`) are redacted, so an injected caller learns no parent id to claim. Agent-attributed rows
never feed the knowledge base; a human session adopting a finding (writing its own row in its own voice) is what
promotes it. Attribution is decided by the daemon from the same resolution — a model never supplies
`author_id`/`author_type`, and a driven session's captured user turns are stamped the agent voice they are. A driven
`opencode run` inherits its parent through `MEMORY_PARENT_CONVERSATION_ID`, set by whichever trusted layer launched it.
What the gate does not close: a same-user process forging registrations or calling the daemon directly — that is daemon
authentication's boundary (PRJ-268; an id in our internal tracker, not a public link), not the write gate's.

## Deployment

The flake ships packages and flake exports and wires nothing on a host. Each deployment links the packages where its
clients look, writes the client config, and runs the daemon under its own service manager.

### What the flake ships

- `.#memory-store`: the daemon. `lib/memory-store` holds the app (`memory_store/`, `pyproject.toml`, `uv.lock`), the
  Cursor hook at `clients/cursor/hook`, the memory contract at `instructions/memory.md`, and a `VERSION` stamp.
  `bin/memory-store-daemon` starts the daemon (see the recipe below), and `bin/memory-store-cursor-register` registers
  the Cursor client.
- `.#memory-store-plugin`: the OpenCode capture plugin, one folder at `share/opencode/plugins/memory`.
- `.#plan-reminder` and `.#discovery-reminder`: one plugin file each under `share/opencode/plugins/`.
- `.#memory-store-opencode`: the guidance assets. `share/opencode/agents` and `share/opencode/commands` hold one
  markdown file per agent or command, and the commands directory also holds the two scripts the `/wt` and `/wt-done`
  commands run through the shell tool (`wt`, `wt-done`); those scripts need `git`, `opencode`, and `jq` on the client's
  PATH. `share/opencode/rules` holds the working rules as instruction files (`writing.md`, `delivery.md`, `code.md`,
  `comments.md`, `communication.md`, `review.md`). `share/cursor/rules` holds `memory.mdc` and `writing.mdc`, the
  contract and the writing rule as always-applied Cursor rules. `share/skills.cursor` and `share/skills.opencode` hold
  one directory per skill.
- `.#director` and `.#linear-adapter`: folder plugins for the OpenCode config's `plugins` list.
- `.#mail-watcher` (below), `.#oc-wake`, `.#memory-hub` (the sync relay, `bin/memory-hub`), and the zenigata and
  forgejo-adapter packages, whose own docs carry their deployment contracts.
- `opencodeConfig.<system>`: the fragment a deployment overlays onto its OpenCode config. It carries the plan agent's
  permissions, the `instructions` list, the deny-by-default floor for the director tooling with the director agent's
  allows for those tools and the ticket resolver's read-only allows, and `plugins` entries holding the director and
  linear-adapter store paths.

`writs/skills/` ships as one full tree per client because `review-pr` is composed per client at build: its
`@workspaceSetup@` marker gets the host's workspace block spliced over it, so each client loads a complete document;
every other skill is the same bytes in both trees.

### What a deployment provides

- **The daemon service.** Run `bin/memory-store-daemon` under the host's service manager (a launchd agent, a systemd
  unit), restart it when it exits, and send its stdout somewhere readable. Its settings come from the environment
  contract below; secrets such as `MEMORY_HUB_API_KEY` belong in a secret file the service manager reads, not in nix.
- **`client.json`.** The clients run with whatever environment their editor was launched from, so they read the daemon's
  address from a file at `~/.local/services/memory/client.json`, or wherever `MEMORY_CLIENT_CONFIG` points in every
  client. `daemon_url` and `queue_dir` are required; `log_level`, `initiator`, `session_open_backoff_ms`, and
  `mcp_heal_backoff_ms` are optional. The write credential never rides this file — each client reads it at its point of
  use from the environment, so a serialized settings file stays credential-free. The one exception is Cursor's MCP entry
  below: a plain URL cannot carry a header, so the credential is serialized into `~/.cursor/mcp.json` in cleartext — a
  resting place DV-268's stated limit did not enumerate, which named the plugin's process state and the capture queue
  file. For the default daemon settings:

  ```json
  {
    "daemon_url": "http://127.0.0.1:17173",
    "queue_dir": "<home>/.local/services/memory/queue",
    "log_level": "info"
  }
  ```

- **The OpenCode links.** Link `share/opencode/plugins/memory` and the reminder files into OpenCode's scanned plugins
  directory (`~/.config/opencode/plugins`), each at the top level. Link the `share/skills.opencode` directories into
  `~/.config/opencode/skills/`, and the agents and commands into `~/.config/opencode/agents` and
  `~/.config/opencode/commands`. Overlay `opencodeConfig.<system>`, and place the files its `instructions` list watches:
  the contract at `~/.local/services/memory/contract.md` and the rules under `~/.local/services/chancery/rules/`. The
  daemon renders the floor at `memory-floor.md` in `MEMORY_DATA_DIR` itself.
- **The restart contract.** Every memory deploy lands in two restarts, and the order matters. The daemon reads its code
  and its `MEMORY_DAEMON_TOKEN` once at process start, so a rebuilt package on disk stays inert until the daemon service
  restarts; a daemon that launched before the credential was materialized refuses every write and drops every capture
  line it drains, naming each dropped line in its own log, until it does. OpenCode loads its plugins and builds the
  memory MCP URL once per host process, so a running host serves the client it launched with and the credential its
  launch environment carried. The plugin's MCP heal re-registers the server after a daemon restart (the tool list
  returns inside the session's next prompt), but the heal cannot read a credential the process environment never had: a
  host minted before the token existed keeps serving the memory reads while every write refuses and the drain drops its
  queued lines, until OpenCode restarts. A director dispatch runs its worker inside the hosting process, so the worker's
  write surface is exactly the host's. After any memory deploy the restarts run first, and one deliberate write from a
  live session is the verification before calling it landed.
- **The Cursor wiring.** Run `bin/memory-store-cursor-register` after every deploy. It merges the MCP server into
  `~/.cursor/mcp.json` and the conversation hooks into `~/.cursor/hooks.json`, touching only its own keys, since both
  files are shared with everything else installed. It defaults to `--cursor-dir ~/.cursor` and the daemon's default
  port; pass `--cursor-dir` or `--server-url` again to override either, and keep the URL's `app=cursor&initiator=human`
  query — appending the write credential as `&token=…` there, URL-encoded, since Cursor's MCP entry is a plain URL and
  cannot carry a header (DV-268). The shipped registration is tokenless, so without this re-pass every Cursor write
  refuses, and the credential sits in `mcp.json` in cleartext — the one serialized resting place, named as such in the
  `client.json` paragraph above. The hook's own requests take their credential from the hook's environment, and Cursor
  starts hooks with a login environment that knows nothing about the daemon, so point `MEMORY_CURSOR_HOOK_COMMAND` at a
  wrapper that exports `MEMORY_DAEMON_TOKEN` and execs the real hook, keeping the `/clients/cursor/hook` path tail the
  daemon matches its entries by. Without that wrapper the hook sends no header: session-opens refuse and the drain drops
  every Cursor capture line, quietly. Link `share/cursor/rules/*.mdc` into `~/.cursor/rules/` and the
  `share/skills.cursor` directories into `~/.cursor/skills/`. Set `MEMORY_FLOOR_RULE_PATH` (for example
  `~/.cursor/rules/memory-floor.mdc`) and `MEMORY_CURSOR_HOOKS_PATH` (`~/.cursor/hooks.json`) in the daemon's
  environment: the daemon renders the floor rule and keeps its own tool-time hook entries current, because both change
  with the store rather than with a deploy.
- **`oc-wake` on PATH**, on hosts that want it.

A link into a package moves with each rebuild, so adding or editing a skill, plugin, or rule reaches a host with its
next deploy.

**Do not put this in a Cursor plugin.** One directory would be tidier and there is no durable way to deliver one.
`~/.cursor/plugins/local` is refused for a team account whose admin has `allowUserLocalPluginImports` off; the loader
checks it on every load and skips the directory entirely. The only other route is answering a `workspaceOpen` hook with
a path, and a plugin arriving that way survives exactly until the extension host restarts. The restart rebuilds the
plugin registry from its sources and does not re-fire `workspaceOpen`, so the plugin is dropped while its hook entry
stays in `hooks.json` looking healthy. Nothing reports it. The tools going missing is the visible half; the capture
hooks stopping is the half that costs you, because turns go unrecorded with no error anywhere. Measured on Cursor
3.21.18, with the servers already in `mcp.json` surviving the same restart untouched.

Registered this way the server shows up in Cursor's own MCP settings, which a hook-delivered plugin never did, so a
missing server is visible rather than something to infer from logs. For the rule half, ask an agent in a fresh chat to
report its always-applied rules.

For testing work that is not merged yet, point the consuming flake's `memory-store` input at the worktree
(`--override-input memory-store path:...` for one switch, or the input line flipped for the duration); modified tracked
files read dirty, and new files need `git add -N` to enter the flake's fileset. That covers quick tests with a real,
traceable generation; the scratch-home rehearsal covers running uncommitted code without touching the real store.

The plan agent's permissions in `opencodeConfig` are the whole array on purpose: JSON array elements carry no identity,
so a partial merge can neither update nor remove a rule, and a renderer overrides it wholesale. They keep the ADR and
PRD directories and the plan files writable from plan mode and deny plan mode from launching the implementer subagent,
which runs with its own permissions and could otherwise edit despite the plan agent's own restrictions.

`mail-watcher` is not a scanned plugin. Since the split (PRJ-540) it is two halves. The plugin — a directory plugin at
`lib/mail-watcher` — is the credential-free half: it registers the watch tools and proxies them to the daemon's local
route, and OpenCode gives options only to plugins its config names, so the deployment adds that path with the route
address, for example
`{ "package": "<store path>/lib/mail-watcher", "options": { "watcher": { "daemonUrl": "http://127.0.0.1:8473" } } }`. It
must not also be copied into a scanned `plugins/` directory, or it loads twice. The daemon, `bin/watcher-daemon` in the
same package, holds every source token and does all the Forgejo (and GitHub, Slack, PagerDuty, Linear) reading itself;
the operator's ruling of 2026-11-26 is the shape: Forgejo credentials never land in the opencode environment. Without
the daemon running, the tools error named on the call. The deployment runs the daemon under its own service manager and
provides:

- `WATCHER_CONFIG`: the path of a JSON file holding the watcher block's non-secret surface (`forgejoUrl`, `pollSeconds`,
  `dbPath`, the slack, github, pagerduty, and linear blocks, and optionally `webhookUrl`). Keep tokens and the webhook
  secret out of it: each source reads its token from the environment first and the file wins per key, so a token in the
  file overrides the secret one, and a file in the nix store is world-readable. The GitHub kinds (`github-pr`,
  `github-issue`, `github-branch`, `github-notifications`, `github-reviewer`, and with them the director's GitHub CI
  watch at dispatch) work only when the file carries the github block and a github token is set, in the block or
  `GITHUB_TOKEN` (the environment is the place for it, as above); without them a register of a GitHub kind throws.
- The GitHub token has to be able to read check runs on every watched repository, because the CI verdict reads them. A
  gh CLI OAuth token (for example the output of `gh auth token`), a classic personal access token with `repo` scope, or
  a GitHub App token can. A fine-grained personal access token cannot: GitHub's docs for the check-runs route
  ([List check runs for a Git reference](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference))
  accept only GitHub App tokens among the fine-grained token types, and say OAuth app tokens and classic tokens need the
  `repo` scope on a private repository. On a fine-grained token every CI read fails, the watcher's debug log records
  GitHub's refusal on a `head.ci.unread` line, and no verdict arrives. Beyond check runs, the watcher reads branches,
  pull requests and their reviews and comments, issues and their comments, the token user's notifications feed, read
  threads included (read only — it never marks a thread read), the token user's own record and team memberships (the
  reviewer watch's aim filter), pull request timelines, Actions workflow runs, and commit statuses, all read-only.

- The secrets in the environment, from a file the service manager reads: `FORGEJO_TOKEN` (the watcher is off without
  it), `SLACK_TOKEN`, `GITHUB_TOKEN`, `PAGERDUTY_TOKEN`, `LINEAR_TOKEN`, `WATCHER_WEBHOOK_SECRET` (empty or unset makes
  every webhook delivery answer 403), and `WATCHER_OPENCODE_PASSWORD`.
- `WATCHER_OPENCODE_URL`, the opencode server the daemon stamps sessions and delivers mail through. Without it the
  daemon reads the host's opencode service registration file, which a sandboxed service usually cannot see.
- `WATCHER_ROUTE_PORT` for the loopback route the plugin's `daemonUrl` points at, and `WATCHER_WEBHOOK_PORT` and
  `WATCHER_WEBHOOK_BIND` for the webhook receiver, which binds loopback unless told otherwise. A Forgejo webhook per
  watched repo is a hand step; the daemon reports a watched repo whose hook is missing.
- A private, writable state directory for `dbPath`, the pr-state database, and a restart when the secrets file changes.

The forgejo watcher's poll drops trace only at `MEMORY_SPAN_LOG=debug`: the source names them with ops like
`run.record.unparsed` on the daemon's stderr, and any other level prints none — a watch that stopped waking leaves no
trace without it.

The other non-memory plugins load the same two ways. The reminders ride the scanned plugins directory like the memory
plugin — `plan-reminder` and `discovery-reminder` ship as flat files a deployment links out of their packages. The
director and its Linear ticket resolver are folder packages a deployment wires itself: put the package's store path into
your opencode config's `plugins` list — the plain path, or the object form when options are needed — and the plugin
loads from there, registering its agent, skills, and commands at load, so nothing else rides the install. The ticket
gate goes live the same way, with the `linear-adapter` package's path beside the director's in the same list; the
read-only permission allows for the resolver and the deny-by-default floor for the director tooling are in the flake's
`opencodeConfig` export for the deployment to overlay. The directory's own READMEs carry the exact shape.

### Running the daemon

`bin/memory-store-daemon` in `.#memory-store` is the recipe for starting the daemon, so a deployment runs the bin
instead of carrying its own copy. It reads everything from the environment. It fills in `UV_PROJECT_ENVIRONMENT` (under
`XDG_STATE_HOME`, falling back to `~/.local/state`), `FASTEMBED_CACHE_PATH`, and `MEMORY_CURSOR_HOOK_COMMAND` (the
package's own hook) when they are unset. It picks the interpreter when `UV_PYTHON` is unset, puts the package's
`lib/memory-store` first on `PYTHONPATH`, builds the venv from `uv.lock`, and execs the daemon. On Linux it comes down
to this, with `<app-src>` standing for the package's `lib/memory-store`:

```sh
export UV_PYTHON=<nixpkgs python>/bin/python3.12
export UV_PYTHON_PREFERENCE=only-system
export UV_PROJECT_ENVIRONMENT=<writable state dir>/venv
export PYTHONPATH=<app-src>
uv sync --frozen --project <app-src>
exec uv run --frozen --no-sync --project <app-src> python3 <app-src>/memory_store/server/daemon.py
```

On darwin the bin sets `UV_PYTHON_PREFERENCE=only-managed` instead of pinning a python, because uv's own CPython loads
`sqlite-vec` there.

The environment contract, with the daemon's and the launcher's defaults:

| Variable                         | What it carries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Default                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `MEMORY_MCP_PORT`                | The daemon's HTTP listen port — the daemon binds 127.0.0.1 unconditionally, so the number is the only thing a host chooses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `17173`                               |
| `MEMORY_DATA_DIR`                | The SQLite store and the rendered floor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `~/.local/services/memory/data`       |
| `MEMORY_QUEUE_DIR`               | The capture queue the clients append to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `~/.local/services/memory/queue`      |
| `MEMORY_HUB_URL`                 | The hub relay to sync with; empty keeps a local-only store: nothing queues for push and no sync cycle runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | empty                                 |
| `MEMORY_EMBEDDING_MODEL`         | The fastembed model for recall vectors; its dimension is written into the store the first time the store is created, so changing it later is a migration, not a setting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `BAAI/bge-small-en-v1.5`              |
| `MEMORY_EMBEDDING_DIM`           | Vector width, needed only for models outside the known-dimension table                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | unset                                 |
| `MEMORY_LLM_BASE_URL`            | OpenAI-compatible endpoint for consolidation; empty disables summarizing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | empty                                 |
| `MEMORY_LLM_MODEL`               | The model name at that endpoint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | empty                                 |
| `MEMORY_LLM_MAX_TOKENS`          | Output ceiling in tokens on one internal LLM call; a response cut at it is a failed attempt and retries, never stored as content. Empty value: the operator's explicit unset — the daemon never omits a pin on its own initiative                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `8192`                                |
| `MEMORY_LLM_REASONING_EFFORT`    | The reasoning pin's value on every internal LLM call; summarization-class jobs need no visible reasoning, and a route that refuses the pin fails its call loudly. Empty value: the operator's explicit unset — the daemon never omits a pin on its own initiative                                                                                                                                                                                                                                                                                                                                                                                                                         | `none`                                |
| `MEMORY_LLM_TIMEOUT`             | Ceiling, in seconds, on one summarize call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `300`                                 |
| `MEMORY_LLM_EXTRA_BODY`          | A JSON object merged into every chat-completion request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | empty                                 |
| `MEMORY_CONSOLIDATION_IDLE_SECS` | How quiet a session must be before its turns are summarized                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `600`                                 |
| `MEMORY_SPAN_LOG`                | The daemon's span-log level: `debug`, `info`, or `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `info`                                |
| `MEMORY_TOOL_HOLDS`              | Whether a tool rule may refuse a bound tool's first call in a conversation; `0` makes every tool rule informational                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `1`                                   |
| `MEMORY_SESSION_OPEN_BACKOFF_MS` | How long the OpenCode plugin waits before retrying a failed session-start fetch (`session_open_backoff_ms` in `client.json`); `0` retries on the next prompt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `30000`                               |
| `MEMORY_MCP_HEAL_BACKOFF_MS`     | How long the OpenCode plugin waits before retrying an unconfirmed memory-server re-registration (`mcp_heal_backoff_ms` in `client.json`); `0` retries on the next prompt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `30000`                               |
| `MEMORY_MACHINE_ID`              | The origin stamp on records; the hostname when unset                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | unset                                 |
| `MEMORY_HUB_API_KEY`             | The hub's credential — secret-file territory (agenix/sops), not cleartext config                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | empty                                 |
| `MEMORY_DAEMON_TOKEN`            | The deployment's write credential (DV-268), which the daemon checks on every state-changing call. The clients read it at each point of use from their own environment: the plugin from the environment OpenCode was launched with; the Cursor hook from the environment its `MEMORY_CURSOR_HOOK_COMMAND` wrapper exports, since Cursor's login environment knows nothing about the daemon. The one URL that carries it is Cursor's MCP entry (`&token=`, URL-encoded — a plain URL cannot carry a header), serialized into `mcp.json` in cleartext. Unset, every write refuses named and reads stay open — fail-secure until the secret is wired. Secret-file territory, like the hub key | empty                                 |
| `MEMORY_FLOOR_RULE_PATH`         | Where the daemon renders the floor as an always-applied Cursor rule; empty renders none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | empty                                 |
| `MEMORY_CURSOR_HOOKS_PATH`       | Cursor's `hooks.json`, where the daemon keeps its tool-time entries current; empty leaves Cursor's hooks alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | empty                                 |
| `MEMORY_CURSOR_HOOK_COMMAND`     | The hook command those entries run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the package's own hook                |
| `FASTEMBED_CACHE_PATH`           | Where fastembed caches the embedding model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `~/.cache/fastembed`                  |
| `UV_CACHE_DIR`                   | uv's cache for the venv bootstrap; its stock location is `~/.cache/uv`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | unset                                 |
| `UV_PROJECT_ENVIRONMENT`         | Where uv builds the venv — the nix store path holding the app package is read-only, so it always points outside it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `~/.local/state/memory-store/venv`    |
| `UV_PYTHON`                      | The interpreter uv builds and runs the app with                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | unset (the launcher pins it on Linux) |

On a hardened host (`ProtectSystem=strict`, as systemd spells the idea), the paths that take writes must sit inside the
service's grants: the state directory (the venv), `MEMORY_DATA_DIR`, `MEMORY_QUEUE_DIR`, `FASTEMBED_CACHE_PATH`, and
`UV_CACHE_DIR`. The two directory defaults above live under a home directory, which a system service should not touch,
so a host recipe relocates them together and grants them in one place — `StateDirectory`/`ReadWritePaths` wiring on
systemd, the equivalents on other inits. The same grant set needs the cache paths, since both take writes during
startup. The daemon creates its data and queue directories itself, and the launcher creates the venv's parent and the
fastembed cache, but none of them can create a directory the grants forbid.

Two notes on the recipe:

- The store loads `sqlite-vec` through python's loadable-extension hook. NixOS refuses uv's own managed CPython (a
  dynamically linked binary; the service crash-loops with exit 2), which is why `UV_PYTHON` points at a nixpkgs python:
  `pkgs.python312` is the tested pick and loads `sqlite-vec` via `enable_load_extension`. A python that cannot load
  extensions degrades recall from an index lookup to a scan of every vector, and nothing reports the loss — keep that
  property if you point the recipe at a different interpreter.
- The first start needs network: `uv sync --frozen` resolves the dependency set from `uv.lock` and populates
  `UV_PROJECT_ENVIRONMENT` and `UV_CACHE_DIR` from the package index. Later starts run offline — uv re-syncs from the
  warm cache and then execs the daemon.
