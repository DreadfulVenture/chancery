# Deploying Zenigata

Zenigata runs as one process with a configuration it reads entirely from the environment. This document lists every
variable, what a deployment wires itself, the packaged assets, the metrics and journal formats, and the contracts the
deployment must honor: the memory URL composition, the model routing, and the adapter's expected-head duty.

## Endpoints the process serves

| Path                | Method | Auth                   | What it does                                                                       |
| ------------------- | ------ | ---------------------- | ---------------------------------------------------------------------------------- |
| `/status`           | GET    | none                   | The status surface as JSON; the pinned machine contract.                           |
| `/page`             | GET    | none                   | The status UI's data feed: the full page data model as JSON (see "The status UI"). |
| `/log/<session id>` | GET    | none                   | A live session's transcript view as JSON; keyed to the sessions this boot holds.   |
| `/v1/events`        | POST   | `ZENIGATA_EVENT_TOKEN` | Intake for adapter events; 202 accepted, processed in the background.              |
| `/metrics`          | GET    | none                   | Prometheus text exposition.                                                        |
| `/healthz`          | GET    | none                   | 200 `ok`.                                                                          |
| `/`                 | GET    | none                   | A placeholder naming the UI app and the machine surface; no run data.              |

This table is the endpoints' canonical contract: what is open and what each endpoint carries. The only write endpoint is
the token-bearing intake; the read-only probes and the status surface sit behind no authentication, and none of them
carries a secret — /metrics exposes durations and counters, and the status surface redacts at every projection (below).
Any other path answers 404; `/ui`, the status page's former address, stays retired.

The server binds `127.0.0.1` only; anything reaching it from elsewhere needs a reverse proxy in front.

## The status UI

The human status page is its own app, `zenigata-ui` (`nix run .#zenigata-ui`), deployed and served separately from the
bot: it runs its own small server that renders the built page and proxies the bot's read surface — `/page`, `/status` —
server-side, so the browser stays same-origin and the intake keeps its loopback bind. The poll swaps the page's whole
composed view from `/page`'s own response (one fetch, one render), so no per-session `/log` proxy exists; the bot's
`/log/<session id>` read above stays a machine surface. The bot renders nothing.

`GET /status` renders one JSON object whose shape is pinned: anything that scrapes it can rely on it byte for byte.
`GET /page` renders the full page data model for the UI: the same projection beside the page-only inputs — the live
rows' started stamps and reviewer-session ids, the runs' wall times, failed drafts, and transcript views, the forge URL,
the narration tail, and the adapter's reachability. The pinned `/status` shape carries none of them.

The UI renders the whole page from that feed, in the order an operator reads at 2am: the health line (uptime, the bound
port, and the adapter's reachability), the sessions running or parked right now, the recent runs with their verdicts and
wall times, the review starts a restart dropped, the bot's own narration as a log tail, and the configuration echo. The
server root names the app and the machine surface instead of rendering data.

While the page is open it polls `GET /page` every 30 seconds and each run that finished since the last check raises one
browser notification: `repo#pr` as the title, the posted run's verdict or the failed run's short reason as the body, and
the run's identity (repo, pull request, start stamp, and the outcome the row carries) as the id, so a repeat poll never
doubles — and a retry that settles the row with a different outcome carries a new identity and notifies: the failure's
follow-up speaks when the retry posts. The id is best-effort: WebKit parses it but does not coalesce by it (two WebKit
bug reports track the no-op), so the dedupe that holds is the seen-state, which open tabs of the same origin share
through localStorage on every poll. Skipped and aborted runs are not finishes — they posted nothing and did not fail —
and notify nobody. Permission is requested through the page's own quiet control in the footer, because browsers require
a user gesture for the prompt: default permission shows a small "enable notifications" button, granted shows a muted
"notifications on", and a declined grant takes the control off the page — the page keeps working, silently, and the
seen-state still advances, so a later grant starts with the next finish rather than replaying old ones. A cold start —
the browser holding no seen-state at all — has no last check to diff against, and the first poll speaks the window it
opens to anyway, at most the ten rows the runs window carries: an open or refresh of a granted tab says what finished
since the last seen state (the operator's ruling, 2026-11-25), so a browser whose localStorage does not persist —
private mode, cleared storage — is not silent forever while the control reads "notifications on". There is no branch to
flip and no latch to arm: a boot window with no finishes in it has nothing to say, and the first finish observed
afterwards speaks on its own poll. Consumption follows delivery: a successfully constructed notification marks the
finish seen, and a construction the browser refuses leaves the finish unseen for the next poll to retry — one try per
finish per poll, quiet and cheap — so a broken notification path eats nothing and still lands its finishes when the
browser recovers; permission that is not granted is the different, deliberate silence, because with no delivery path a
retry could use the window is consumed unread. The seen-state lives in the browser's localStorage under one key, pruned
to the current runs window, with a boot-scoped in-memory twin beside it — a storage that refuses writes still holds each
delivered finish to one notification per tab life, and the twin's delivered records are re-persisted on a later poll
once the storage accepts writes again. And on a non-secure context — plain HTTP from a non-localhost host, the shape a
reverse proxy in front of the loopback bind produces — Notification is undefined: the footer shows no control and no
hint, and the page works exactly as before. Delivery is tab-open only by ruling: the browser's own Notification API, no
service worker, no Web Push — closing the tab stops the notifications, which is the accepted shape, not a defect.

The live rows' session logs re-render with the page (PRJ-547's log UX, swapped wholesale on DV-632): a running row's
expanded log block renders full-width beneath its own row — dense preformatted text never wraps inside a column again —
and every poll swaps the whole composed view, each block's body re-rendered from the fresh `/page` response, whose live
rows carry each standing session's log read live through the session driver on the same 30-second cadence. The rows
render keyed by identity (lit's repeat: the sessions' event id, the runs' settled identity), so a block's open state and
its pin control's checked state ride the session they belong to, never the row's position. The block's pin control (a
checkbox, rendered checked) chooses the scroll mode: pinned, each swap rides the tail — the newest turn is the read;
unpinned, the reading line carries over so content appending below does not move it, and re-checking the pin jumps to
the tail at once. A transient `unavailable` log read holds the open block with a legible holding line — one failed read
never evicts the reader's place. A page-level epoch drops a stale overlapping poll answer, so two fetches can never land
out of order; the stale answer's finish windows still consume (the seen-state's own dedupe makes the overlap harmless).
A failed run's transcript is frozen between settle and sweep — its block carries neither the live log's key nor the pin
control, because its text never changes.

The surface has no write endpoints of its own and carries no secret — /metrics exposes durations and counters, and the
status surface redacts at every projection (below); the endpoint is open like `/metrics` and `/healthz`.

| Field            | What it holds                                                                                                                                                                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uptime`         | Process start (ISO), uptime in seconds, the port actually bound, and the configured adapter URL with its credentials stripped.                                                                                                                                                                                                      |
| `sessions`       | Review events this boot accepted and has not settled: `repo#pr`, event kind, requester, comment, the stage the pipeline last reported (`queued` while waiting for a review slot), and the accepted and last-activity moments.                                                                                                       |
| `droppedStarts`  | Accepted-start records a bot restart dropped: the boot walk's journaled starts with no terminal review behind them, minus anything this boot accepted; a redelivery re-runs the event free.                                                                                                                                         |
| `runs`           | The 10 most recent review runs, newest first, one SQL read over the status db: when the run started, `repo#pr`, outcome, verdict, per-stage durations, and the redacted failure on a failed run.                                                                                                                                    |
| `pendingReviews` | The pending sweep's latest pass (DV-620), or `null` before the first: the review requests the forge still owes the bot a verdict on, one row per pull request naming the bot's own login, with the request's row id and the pass's disposition (`fired`, `blocked`, `pending`, `unreadable`); `syncedAt` says how stale the set is. |
| `config`         | The redacted echo: configured listen port, the allowlist size, retry policy, timeout values, and the agent name.                                                                                                                                                                                                                    |

A session the surface shows as `queued` for a long time sits behind a full review limiter; one that stays in a stage for
a long time is the run an operator can correlate against journalctl for that moment. The narration tail on the human
page is the same correlation without leaving the browser: it reads what the bot itself said this boot, bounded and
memory-only, with journald still the durable record.

### Where the status surface reads

The surface reads a sqlite projection, not the journal: one `status.db` file per state dir, one `runs` table keyed on
the event's identity, so a replayed event cannot double-count. The pipeline writes through at the journal's lifecycle
points — every site that appends an accepted-start or run record also applies the projection row — and a failed write
logs and continues, on the journal's own append-and-log contract. The three-part read contract:

- **in-process truth while this boot runs:** the live session list and the intake's own maps;
- **durable truth across restarts:** `status.db`; at boot, when the projection starts empty, one walk of the journal
  backfills it, and after that the `runs` answer is one SQL read over it;
- **audit:** the journal stays the durability record (above) and is not a read API for the surface — no request reads
  `reviews.jsonl`.

The projection's schema evolves by rebuild, never by migration: a table change deletes `status.db` and the boot backfill
regenerates the projection from the journal, so the service ships no migration tooling (no drizzle-kit).

The per-request window read this surface once performed is gone with it: the runs answer is one SQL select, ordered by
the start moment and capped at 10 rows, so a request's cost is fixed by the window and never by the journal's size.

## Environment variables

The process validates its configuration at boot and names the offending variable in the error when one is missing or
malformed.

| Variable                            | Required | Meaning                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZENIGATA_LISTEN_PORT`              | no       | Intake port; default `8471`. `0` lets the OS pick.                                                                                                                                                                                                                                                                                                                                                      |
| `ZENIGATA_STATE_DIR`                | yes      | Directory holding `reviews.jsonl`, the status db (`status.db`), and the per-PR review worktrees (kept past each run and swept by the retention window).                                                                                                                                                                                                                                                 |
| `ZENIGATA_ALLOWED_LOGINS`           | yes      | Comma-separated logins whose review requests are honored; a requester outside the list is skipped.                                                                                                                                                                                                                                                                                                      |
| `ZENIGATA_HUMANS`                   | no       | Comma-separated forge accounts whose thread prose is a human's words to the bot's sessions (see the identity configuration, below). Unset or empty means no account is classified human. An entry that is not an account name refuses to boot.                                                                                                                                                          |
| `ZENIGATA_PERSONA_FILE`             | no       | Path to a persona file overriding the packaged default.                                                                                                                                                                                                                                                                                                                                                 |
| `ZENIGATA_ADAPTER_URL`              | yes      | Base URL of the forge adapter service (see `docs/forge-adapter.md`).                                                                                                                                                                                                                                                                                                                                    |
| `ZENIGATA_FORGE_URL`                | yes      | Base URL of the forge the adapter serves (e.g. `https://forge.example.com`): the status page renders every PR cell as a link into the forge. Not a secret — the config echo shows it plainly.                                                                                                                                                                                                           |
| `ZENIGATA_ADAPTER_TOKEN`            | yes      | Bearer token the bot sends on every adapter call.                                                                                                                                                                                                                                                                                                                                                       |
| `ZENIGATA_EVENT_TOKEN`              | yes      | Bearer token the intake demands on inbound events.                                                                                                                                                                                                                                                                                                                                                      |
| `ZENIGATA_OPENCODE_URL`             | no       | Base URL of the opencode background service the session driver talks to. The packaged stack composes it from the launcher's own serve port; a deployment that runs the bot against an external serve sets it. Unset means the packaged stack's serve.                                                                                                                                                   |
| `ZENIGATA_OPENCODE_KEY`             | no       | The opencode service's password. The packaged stack shares one: the launcher hands it to the serve (as its password) and to the bot (as the Basic-auth key, username `opencode`), and mints one when unset, so the packaged stack carries no state-file password dance. A deployment that runs the bot against an external serve sources that serve's password into the secrets file.                   |
| `ZENIGATA_REVIEW_TIMEOUT_SECONDS`   | no       | Whole-run deadline; default `1800`. A run that exceeds it reaches no verdict and posts nothing: the journal record is the failure surface, and only a completed review reaches the PR. A review the forge created from an abandoned in-flight post can still land afterwards; the run accepts that, and the adapter SHOULD dedupe posts on `(repo, pr, expectedHeadSha)` (see `docs/forge-adapter.md`). |
| `ZENIGATA_TURN_POLL_SECONDS`        | no       | Seconds between the session driver's turn-state polls; default `3`. Each poll is one short request; a long turn backs off mildly.                                                                                                                                                                                                                                                                       |
| `ZENIGATA_TURN_BUDGET_SECONDS`      | no       | Seconds one prompt's turn may run before the driver calls it stuck: it interrupts the turn and the prompt fails; default `900`. The whole-run deadline backstops it.                                                                                                                                                                                                                                    |
| `ZENIGATA_RETRY_POLICY`             | no       | The review-event retry posture; default `never`. `never` refuses to re-process an event the journal already ran, so a replayed (redelivered) event costs nothing — reviews come only from fresh forge deliveries (a re-request), never from a replay. `once` allows one automatic re-run of a failed event on redelivery; only a failure triggers it. An unlisted value refuses to boot.                |
| `ZENIGATA_AGENT`                    | no       | Agent name the session driver selects; default `zenigata-reviewer`.                                                                                                                                                                                                                                                                                                                                     |
| `ZENIGATA_WORKTREES_DIR`            | no       | Where the bot clones and reviews; default `<state dir>/worktrees`.                                                                                                                                                                                                                                                                                                                                      |
| `ZENIGATA_RETENTION_WINDOW_SECONDS` | no       | Seconds a finished run's work — its opencode session and the per-PR review worktree — stays on disk before the retention sweep disposes and removes it; default `86400` (24h). The settled run's journal record names the retained work and stamps the settle moment, so the hourly sweep covers pre-restart runs too. `0` disables retention: the run tears its work down the moment it settles.       |

## Memory lives in the session (the plugin's wiring)

Memory is the reviewer session's own use, not the pipeline's: the runtime's serve composes the operator's memory plugin
(DV-626), so its sessions get the memory tools every other client gets — recall before the review, a durable learning
stored with the reply's own turn — and the pipeline holds no memory gateway of its own. A deployment composes the
plugin's wiring as environment variables; the serve process inherits them and the plugin's registration reads them once,
at load:

| Variable            | Required | What it composes                                                                                                                                                                                    |
| ------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEMORY_DAEMON_URL` | yes      | The daemon's base URL (`http://<host>:<port>`); the plugin appends `/mcp?app=<client>&initiator=<agent>`.                                                                                           |
| `MEMORY_INITIATOR`  | yes      | `agent` — the lineage gate's declaration that this client's sessions are agent-started.                                                                                                             |
| `MEMORY_APP`        | yes      | `zenigata` — the client identity the daemon keys sessions by and stamps onto writes.                                                                                                                |
| `MEMORY_QUEUE_DIR`  | yes      | The capture queue the daemon drains; the plugin enqueues session captures there. It must name the same directory the daemon was composed to read, or nothing ever drains what the sessions capture. |

The plugin composes its MCP connection from these at load; a session's memory call is stamped with the session's own
directory (`cwd`) and session id (`conversation_id`) before the call reaches the wire — the model cannot forge either.
The review session sits in the review worktree, so its recall scopes to the repository under review. The reply's answer
session sits in the repository's canonical clone, so its store scopes to the repository; when the clone or its PR lookup
fails, the session falls back to the bot's state directory — the write then scopes to nothing and lands wherever the
deployment's daemon resolves that path — and the answer runs exactly the same way. The reply's allowed-author decision
rides the session's creation metadata (`chancery_memory_writes`): the plugin refuses a denied session's memory-write
calls at the client layer, a gate the model's own words cannot bypass, so a reply from a login outside the allowed list
teaches the store nothing regardless of what its session's prompt said. The store timing is the accepted shape: the
answer session writes its observation before it posts the answer, so a forge post that later fails leaves the
observation stored — the learning is what the session judged durable, and the run that carried it still settles on its
own legs.

### What an outage costs

A deployment that ships none of the wiring loses nothing else: the plugin's load fails, the serve logs the named line —
`failed to load plugin`, with the plugin at its `<runtime>/share/opencode/plugins/memory` path and the cause the
plugin's own config read dying loudly ( `[memory] no <variable>: set <MEMORY_*> env var, ...client.json`, the first
wiring variable it could not find) — the sessions run with no memory tools, and the review and the replies land exactly
as without memory. The review's own prompt tells the session a failed or empty recall changes nothing, and the daemon's
failure itself reads in the serve's log at its default verbosity (the `mcp http request failed` line naming the `memory`
server); degradation never fails a run. `zenigata --check-config` (below) checks the wiring's presence and shape —
including a `MEMORY_DAEMON_URL` trailing slash, which the plugin's string-concatenated MCP path cannot serve — so a
deployment that means to carry memory finds its miss before the bot starts.

### Where the daemon must run

The plugin stamps each recall and store with a filesystem path — the review worktree under `<stateDir>/worktrees/` or
the per-repo checkout under `<stateDir>/canonical-clones/` — and the daemon resolves the project from that path on the
host it runs on. The path only resolves if the daemon can see it: deploy the daemon on the same host as zenigata, or on
a host sharing the filesystem that holds the bot's state directory. On a split deployment where the daemon cannot see
the bot's paths, a write files with no project and recall cannot scope it; nothing fails loudly. Co-location or a shared
filesystem is part of this wiring's contract.

## What a deployment wires

The flake ships no service definition. A deployment runs `.#zenigata-runtime`'s `bin/zenigata-stack` under its own
service manager and provides the rest:

- **One service for the pair.** The launcher starts the opencode serve inside the package's own config layout, then
  execs the bot in the foreground, so one service carries the whole stack, a stop or a crash takes both, and a restart
  on failure loops the pair. `git`, `node`, and the serve ride the package's own PATH.
- **The environment above.** `ZENIGATA_ALLOWED_LOGINS`, `ZENIGATA_ADAPTER_URL`, `ZENIGATA_FORGE_URL`, and the memory
  plugin's wiring (`MEMORY_DAEMON_URL`, `MEMORY_INITIATOR`, `MEMORY_APP`, `MEMORY_QUEUE_DIR`) have no defaults. Lists
  are comma-joined; an empty `ZENIGATA_ALLOWED_LOGINS` fails at boot. `OPENCODE_SERVE_PORT` (default `8473`) sets the
  serve's loopback port.
- **The memory plugin's lineage.** `MEMORY_INITIATOR` must carry `agent` and `MEMORY_APP` must carry `zenigata`.
  `zenigata --check-config` (below) checks the wiring's presence and both declarations.
- **Secrets from a file the service manager reads**, never from the Nix store: `ZENIGATA_EVENT_TOKEN`,
  `ZENIGATA_ADAPTER_TOKEN`, and every credential the deployment's own config reads from the environment.
- **A private state directory** at `ZENIGATA_STATE_DIR`, mode `0700`: the journal holds review bodies and failure
  messages, and the review worktrees' `.git/config` carries the credentialed clone URL for the whole run. Set `HOME` to
  the same directory so the serve's own database and session records land inside it.
- **The deployment's config file**, when it has one: see the config layering below. The daemon-rendered memory floor's
  rule file rides the config's `instructions` route the same way the operator's own client carries it: the deployment
  composes the rendered file beside its `opencode.jsonc` and names it there.

### The persona override

The package ships its persona at `<package>/persona.md`, and the process resolves that file relative to the built
entrypoint when `ZENIGATA_PERSONA_FILE` is unset. Setting the variable replaces the packaged persona for every prompt
the bot sends. The override beats the packaged default; the packaged default is what ships when nobody overrides.

### The agent definition

The runtime package composes the review agent's definition into its own config layout under the id the session driver
selects (`agent/zenigata-reviewer.md`, the file-name-is-the-id rule the agent runtime decodes), so `ZENIGATA_AGENT`'s
default resolves with nothing published. The definition carries its own policy: the `permissions` block in its
frontmatter grants the reviewer's working tools — reading, globbing, grepping, running shell commands, and looking up
reference material on the network, plus the subagent delegation the flow uses. It grants the skill action over the
wildcard, so the session reaches every skill the package ships — `review-pr`, which the driving prompt names, and
`humanizer`, which the session's own flow runs, among them — while every non-skill action stays behind the deny-all
floor an agent ruleset carries. The forge MCP's review-posting tools are the deliberate carve-out that does NOT ship:
the deployment's own override config carries those rows, named for the MCP server that deployment runs
(`<server>_<tool>`, the action format the v2.3.0 source composes for MCP tools). A deployment that pins no rows gets a
reviewer that cannot post — the correct default, since the shipped definition must stay free of any one deployment's
server naming. A file-defined agent's rules land after the runtime's config floor and win, so the definition is the
operative grant map and every deployment carries it without re-allowing anything. The authoring actions (`edit`,
`write`, `patch`) stay denied as tool mounts, and one misuse rides behind them as a denial: a trailing `shell` row
refuses `git push*` commands. That denial matches the command text the shell tool checks as its permission resource —
the raw command string, per command segment (verified against the 2.3.0 source) — so it catches commands spelled
`git push …` and not a push that starts differently; the no-push invariant does not rest on the row alone.

The grants do not make the reviewer harmless. `shell` on `*` subsumes every authoring tool — redirection, `git apply`,
`rm` — so a build writing through the shell is the grant working. The forge surface changed shape with review 665: the
session holds the forge capability the deployment's MCP carries, scoped by the ruleset to the review-posting tools, and
every other MCP server's tools stay behind the deny-all. The integration channel stays denied at the policy level; the
runtime floor no longer refuses `mcp.use` (the deployment's MCP catalog is how the session reaches the forge), and —
since PRJ-535 — no longer carries a blanket `plugin.use` denial either: the earliest-loaded policy wins the serve's
union, so a floor deny would have made every deployment-layer plugin allow ungrantable. Plugins load where the
deployment grants them. The bot's forge adapter keeps its read side — the intake guards and the bookkeeping lookup —
while nothing in the pipeline posts any more.

## The runtime package

`packages.zenigata-runtime` (the flake) is the complete review runtime in one package: the pinned opencode serve binary,
the runtime's neutral serve config at `<package>/share/zenigata/opencode/config.json`, and the bot with its session
driver. The package's version is the serve version, and the compatibility contract is behavior, not version equality:
the flake's `zenigata-runtime-compat` check runs the driver's integration tests against the packaged serve, so an
upgrade that breaks the driver lands red naming the break, and `@opencode/client` upgrades flow freely through Renovate.

The serve tracks nixpkgs-unstable, the branch the deployment's opencode has always come from; the carried version is
whatever the lock has now, and the packaged binary reports it at any time. The driver is background-aware: it waits out
2.3.x's always-background subagent tool through the serve's job endpoint, whose absence fails named as the broken
pairing. The compatibility check is the gate: every lock refresh that moves the branch's opencode runs the
delegated-pass settle test against the new serve on the build.

The config the package ships is the neutral, product-owned floor: it keeps a global deny with the subagent delegation
carve-out after it (a headless serve has nobody to answer a permission ask, so the floor denies instead of asking) and
refuses the integration channel at the policy level — deliberately not `integration.use`, whose deny also covers
providers served from local config and would take out the deployment's own model route — and turns sharing and
self-update off. The `mcp.use` refusal is gone (review 665): the deployment passes the forge MCP into the serve, the
reviewer session posts its own review through it, and the deployment's override config carries the reviewer's forge-tool
rows, named for that server. The `plugin.use` refusal is gone too (PRJ-535): the earliest-loaded policy wins the serve's
union, so a floor deny would have made every deployment-layer plugin allow ungrantable; plugins load where the
deployment grants them, and a deployment that grants no plugin gets none. The reviewer agent's own definition carries
its working grants (reads, searches and globs, shell commands, web lookups, subagent delegation, and its skills): the
file-defined agent's rules land after the floor and win, so the grants travel in the package and no deployment re-allows
anything.

The package composes the serve's whole config layout itself, at `<package>/share/zenigata/opencode-home`: the neutral
floor as `opencode.json` — the layout's only config file — the reviewer agent's definition at
`agent/zenigata-reviewer.md`, and the skills tree — the opencode assets package's per-client composition, built by the
flake's assets packaging from the writs skills tree — linked at the `skills` directory the serve's skill discovery scans
(`<config entry>/skill` and `<config entry>/skills`, the v2.3.0 source's contract). The launcher points
`OPENCODE_CONFIG_DIR` at that layout by default, so the packaged serve loads the package's own composition with nothing
wired: PRJ-539's deployment-side wiring step is gone, and there is nothing left for a deployer to skip.

What remains deployment-owned rides one file, placed the native way. The v2.3.0 serve reads both `opencode.json` and
`opencode.jsonc` from every scanned config directory — `config/discovery.ts`'s `names` list, loaded in that order with
missing files skipped — and merges with the later document winning for settings (`config.ts`'s `latest` is `findLast`),
so a deployment's own `opencode.jsonc` sitting beside the floor's `opencode.json` layers over it through the serve's own
precedence, with no env var carrying a config path. Policy rows are the union with the earliest-loaded document's
authority winning (the PRJ-535 fact), so the floor's policy rows keep their authority. A deployment with its own file
composes that two-file directory itself: links to the `opencode.json`, `agent`, and `skills` entries under
`<package>/share/zenigata/opencode-home/`, its own file as `opencode.jsonc` beside them, and `OPENCODE_CONFIG_DIR` set
to the directory in the service's environment. A deployment that ships no file leaves the variable unset and gets the
launcher's package-layout default. The deployment's file carries the model route with the gateway's virtual-key
attribution, the forge MCP server the session posts through with the reviewer's forge-tool rows named for it, and the
plugin grants for the plugins that deployment wires — the credential-bearing surfaces PRJ-501 keeps deployment-injected.
The launcher composes the PATH the pair runs under: the runtime's own node and git, appended after whatever PATH the
caller sets (PRJ-539) — the reviewer's own runs are node and git work (behavior probes against a running piece, the
checkout work around the diff) that a minimal unit PATH leaves dead, while the repo's test suites and builds run in CI,
whose results the reviewer reads instead of running them itself. The spawn layer itself — which shell the session's
shell tool runs through at all — is the neutral config's `shell` key (`/bin/sh`): the serve inherits the service
account's login shell as `$SHELL`, and a deployment whose service account's shell is nologin dies at spawn, below PATH,
on every shell call; the config names the shell instead, and the deployment's own `shell` key beats it. The reviewer's
skill grant covers everything the layout ships — the prompt names `review-pr`, whose flow carries `humanizer` (which
carries the writing source beside its SKILL.md), and the session reaches the rest as its work demands.

The flake's `.#zenigata` app runs the package's launcher, and that invocation is the whole story between nothing and a
reviewable stack: source the env file (`set -a; . ./zenigata.env; set +a`) and run it. The launcher starts the serve on
`OPENCODE_SERVE_PORT` (default 8473), composes the bot's serve URL, and mints a shared serve password from
`ZENIGATA_OPENCODE_KEY` — unset, it generates one and hands it to both sides — then execs the bot. The acceptance
harness (`test/runtime-compat-run.ts`, the flake's `zenigata-runtime-compat` check) stands the stack up through exactly
that invocation with a fixture env file and the deployment's file placed beside the floor in the config directory, and
runs the review-shaped pass against it: one review event through the bot's intake, the reviewer session loading
`review-pr` from the package's own tree, and the review landing on a local forge fake through the deployment's forge
MCP.

The bin also carries a `--check-config` mode beside the server boot: given a deployment's plain environment (JSON), its
secrets file, and the identity list that deployment carries (JSON), it composes the two the way a deployed boot composes
them, validates the composition through the same boot-time schema, and checks the memory URL's `app=zenigata` and
`initiator=agent` parameters. The flake's `zenigata-check-config` check runs it over a fixture deployment, and a
deployment can run it over its own files before it ships them.

## Metrics

`/metrics` renders Prometheus text. The families, with these labels:

| Series                              | Labels           | Label values                                 |
| ----------------------------------- | ---------------- | -------------------------------------------- |
| `zenigata_reviews_total`            | `repo`, `status` | `status` is `posted`, `failed`, or `skipped` |
| `zenigata_degenerate_reviews_total` | `repo`           | —                                            |
| `zenigata_replies_total`            | `repo`           | —                                            |
| `zenigata_review_phase_seconds`     | `phase`          | `intake`, `git`, `review`, `bookkeeping`     |

`zenigata_review_phase_seconds` is a histogram with buckets 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800 (seconds).

## The journal

The state dir holds `reviews.jsonl`, one JSON record per line. A review record carries: `ts`, `type` (`"review"`),
`reviewId`, `repo`, `pr`, `headSha` (absent whenever the run settled before the pull request was fetched: a fork skip, a
repository skip, or a failed fetch all leave it absent), `requester`, `phases` (list of `{phase, durationMs}`),
`verdict` (absent without one), `inlineComments`, `outcome` (`posted`, `failed`, or `skipped`), `failure`
(`{stage, message}`, absent unless failed), and, on a posted run whose bookkeeping lookup found the landed review,
`body`, `comments`, and `posted` (`{reviewCommentId, commentRefs}` — the forge's ids, exactly as returned). Since review
665 the session posts the review itself, and the record's landed shape comes from the bookkeeping lookup; a lookup that
finds nothing leaves those fields absent while `outcome` stays `posted`. A failed run whose bookkeeping lookup found a
landed review — the degenerate guard's refusal (below), or a post the session itself reported failed — carries the
landed shape too, as evidence. Older rows carry `humanizer`, `reconciled`, `failedDrafts`, `droppedComments`, and
`verdictReconciled` from the pipeline-assembled era; nothing re-reads a stored row's field. A reply record carries:
`ts`, `type` (`"reply"`), `repo`, `pr`, `author`, `inReplyTo`, `outcome` (`posted`, `failed`, or `skipped`), `learning`
(the observation source, when the reply stored one) and, on a posted reply, `postedCommentId` (the posted answer's forge
id) and `body` (the answer exactly as posted). The process rebuilds its reply index from this file at boot: posted
reviews, and posted replies through their `postedCommentId`, so a reply to the bot's own answer still resolves after a
restart; a torn trailing line from an unclean shutdown is skipped. A reply record with `outcome` `skipped` marks a reply
that never ran — one that arrived past the reply queue's bound — with no session and no post behind it. The status db
(see "The status surface") holds this history as rows: the same records write projection rows at these lifecycle points,
and one boot-time walk syncs a projection that starts empty.

## Model routing

The review session runs the `zenigata-reviewer` agent, and that agent rides the deployment's review route. The route
carries the LLM gateway's virtual-key attribution, so every token the reviewer spends lands on the bot's key. The
subagent passes must not run on the flash tier — the humanize pass is the candidate, since the blind pass reads the
prompt-carried diff in the session itself — and the route configuration enforces it, while the agent definition states
the requirement so a session observed on the wrong route is visibly off-contract. A deployment that routes the agent
outside the review route breaks attribution and the tier contract at once.

## The identity configuration

The deployment configures the humans list (the config layer, #166), and the bot consumes it as instruction (PRJ-514, the
session-origin ADR's review-bot instance):

- **humans** — accounts on the list are operator speech: their prose is the operator's own words, weighted as ground
  truth for veracity and corrections. The list renders one operator-speech sentence into the review session's start
  prompt and the answer session's prompt; prose from any other account is a claim to trace against the code. An empty
  list renders nothing, and the reviewer treats all thread content as claims — the honest default.

The `agents` and `access` lists the earlier design carried are retired (PRJ-518), and each path a stale configuration
names them by fails its own way:

- A `ZENIGATA_AGENTS`/`ZENIGATA_ACCESS` variable carrying a value fails at boot naming itself, through the boot-time
  known-set check.
- An empty-valued one counts as unset — the unset-or-empty contract every list variable honors — and fails nothing: an
  empty list names nobody, so there is nothing to refuse.

Every humans entry is validated against the forge's account-name shape at boot (naming the variable and the offending
entry). The bot declares its own origin to the store: every session the runtime creates carries
`chancery_origin: { initiator: "program", parent: null }` — the runtime process is not a session, so the record is the
parentless-program declaration — and the memory client registers the conversation as an agent root with no parent link,
which the store's lineage walk resolves unanchored: observation-only writes. The deployed memory URL still carries
`initiator=agent` (above); the create-time declaration now carries the posture with it.

The store's side of the story needs no mirror in the bot: the daemon gates memory by session lineage, not accounts, and
the bot's sessions are just agent-lineage clients — which the deployed memory URL already declares with
`initiator=agent` (above), so every bot write resolves agent-lineage regardless of what these lists carry.

## What the deployment grants

- **Repositories.** None. The bot's config names no repositories: whatever the adapter serves is what a webhook delivery
  can arrive for, and the intake accepts it. The adapter's webhook registrations are the whole gate (one webhook per
  repository, Forgejo-side, per `docs/forge-adapter.md`).
- **Forks.** The bot skips a pull request whose head lives in a fork. The adapter reports that in `isFork`; the
  deployment does not need to do anything.
- **Requesters.** Only logins in `allowedLogins` may trigger a review, and the forge-native review re-request is the
  whole trigger surface: the summon command is gone, so zenigata reviews when a human asks.
- **The pending sweep's fires (DV-620).** The bot re-reads the forge hourly for review requests still owed its verdict
  (the adapters' `GET /pulls` walk over the audited repo set — every repository the journal carries a record for — and
  one `GET /review-request` read per open pull request). What it never heard a journal record for fires through the
  intake as the bot's own notice, and the event names the requester `zenigata pending-sweep` — a name no forge login can
  claim, because no real login carries a space. The grant does not gate the bot's own fire: a sweep fire needs no entry
  in `allowedLogins` (DV-784); the grant gates the requesters the forge delivers. The gate trusts no wall clock: a
  fire's acceptance carries the request's generation in its event id (`sweep-pinned-<the request's row id>`), so the
  sweep stands down on its own past fires whatever the skew between the forge's clock and the bot's is, and the
  submission stamp it also carries remains the best-effort check for generations the forge's webhooks already delivered
  — a provisional one: its block holds at most a few passes before the sweep acts and the identity leg owns the
  generation. The guard's fork check applies to a sweep fire exactly as to a webhook event.
- **The boot reconcile (DV-713).** The bot's boot pass reconciles against the forge's truth rather than its own journal
  hearing: every PR the bot is a requested-but-not-yet-submitted reviewer on (`GET /review-request` over the open pulls
  of the audited repo set, then one `GET /pr` read per pending pull request for the head the comparison needs) is
  measured against the journal, and what the journal has not already answered at the pull request's current head
  enqueues a run at boot, the submission stamp and the hourly fire cap standing aside. The fire's key is the HEAD, not
  the request row alone: the journal records the fire's head sha beside the generation (the acceptance's start record,
  the run's own review record, and the refusal a queue-bound skip or a dispatch failure journals — a record with no head
  is no evidence about the head), and the hold is match-any: one fire record naming the current head holds, whichever
  record is newest, so a revisited head stands on the fire its verdict owns. A head move is a fresh answer owed, and the
  boot fires again, the refire pinning the head in its event id (`sweep-pinned-<the request's row id>@<the head sha>`),
  a fresh identity the retry gate has never counted. The same head holds: the fire-once discipline for unchanged
  content, a run that failed at one head retrying per the retry policy (the rearm chain), not the reconcile. A fire
  whose records name no head holds too — the comparison cannot prove a move. The forge's stale flag on the old review is
  corroboration, never the trigger: the head sha is the pipeline's own fact, the stale flag the forge's display state. A
  failing boot run answers through the rearm chain exactly as any review run does: in-session retries, then the
  program's plain failure comment, with the pending request cleared once that comment posted (the pairing DV-703's
  post-exhaust leg carries, and a post that failed clears nothing, the request staying pending with the sweep behind it;
  never a structural verdict), a first boot fire carries the same `sweep-pinned-<the request's row id>` event id the
  hourly fires do — one run per request generation still holds across boots and hourly passes (the hourly pass reads the
  row-only identity, the boot pass the head beside it), and the acceptance the run journals stands the sweep's hourly
  walk down. A live re-arm chain the boot fire meets at accept time is cancelled by the intake's own fresh-request
  semantics (DV-703), and the run answers from scratch. The boot fire needs no grant either (DV-784): it is the bot's
  own fire, exempt from the grant gate the same way the hourly fire is. The repo scope needs no composition at all.
- **The sweep's blind spot.** A request the bot accepted and never settled — the review-start a restart dropped, or the
  start behind a run stuck past its budget — was never reached by the healing walk. The boot reconcile fires it at boot,
  and an hourly pass's stamp block lifts after STAMP_LEG_BOUND_PASSES passes so a walking sweep gets there on its own.
  What stays out of reach is a generation whose single fire was refused past the intake's queue bound: its skipped
  record is a hearing, the never-repeated refusal holds, and the PR stays a `/status` row. The `droppedStarts` section
  of `/status` still names the restart-dropped starts; a stuck run shows on the sessions board a human can act on.

The reply grant is deliberately asymmetric. A threaded answer goes to any commenter the adapter relays — the bot answers
the question in its own thread regardless of who asked, bounded by the reply queue's waiter cap and its dedupe on
replayed events — but a memory-learning write gates on `allowedLogins`: only an allowed login teaches the bot. The fixed
no-record reply (an `inReplyTo` the index has no record of) posts into the thread the event names, so an unknown
commenter still gets an answer; it just stores nothing.

## The summon's silence (deliberate)

The removed `@zenigata @review` comment command leaves a surface behind that says nothing back: a human who posts the
old summon now gets the adapter's `202 ignored` — the webhook arrived, the comment became no event, and nothing is
delivered to the bot's intake. That silence is accepted deliberately (PRJ-493 review decision 17954); there is no
dead-command reply surface, and the bot posts no instruction teaching the old command's fate. Reviews still fire on a
forge review re-request — the trigger surface the intake serves — and that is the answer humans eventually read.

## The rearm chain and the program's error post

A failed review run is not the end of its request (DV-703). When a run settles failed and the chain has resume budget
left, the bot schedules the next attempt in a rearm ledger — one chain per pull request, its state riding journal
records (`rearm-scheduled`, `rearm-cancelled`) so a restart restores it, and a review record whose event id is a
scheduled resume id closes the chain. Two holds distinguish the cases:

- **The head moved mid-flight.** The settle tail compares the run's recorded head with the PR's current head (one
  bounded adapter read); a genuinely moved head holds the resume for ten minutes before it fires, so rapid pushes
  collapse into one folded attempt. At fire time the resume re-reads the PR shape, rebuilds the per-PR worktree at the
  current head, and re-prompts the parked reviewer session to fold the new diff in — judge the pull request as it stands
  now. When the budget is spent on a still-moved head, the program's error comment carries the two heads and the
  failure.
- **The head did not move.** The schedule stands with no hold, and the next drain pass re-prompts the parked session
  with what went wrong.

The drain itself is a server-owned interval that hands due entries back into the pipeline; nothing inside a run sleeps,
and a review slot is never held for a hold. A fresh review request — the forge's re-request webhook or the pending
sweep's fire — cancels a live chain the moment the pipeline accepts it and re-arms instantly: the held de-bounce never
delays an explicit re-ask. A reviewer session that vanished between attempts seat-falls back to a fresh session carrying
the same failure note; the error comment is never the reply to a gone session, only the reply to a spent budget.

Budget: at most two automatic resume attempts per failed run, then exactly one program error post — `POST /failure`, a
plain comment with no verdict, never REQUEST_CHANGES, never APPROVED. The chain clears the pull request's pending review
request (`DELETE /review-request`) only once that comment posted: a cleared request is an answered one, the pending
sweep does not keep firing for it, and a fresh re-request generates a new request row the instant re-arm accepts without
a hold. A comment that failed to post clears nothing — the request stays pending on the forge, the sweep's stamp leg
holds the generation for its bound and then the sweep fires one fresh run for it (one fire per request generation; the
identity leg stands the generation down after), and the row stays visible on the status surface until a re-request or a
verdict answers it. The claims are reconciled against what the forge holds (below), and the pending sweep stays as the
durable backstop behind all of it. Reviews still fire on a forge review re-request, PR comments trigger nothing, and
each forge delivery runs at most once — the rearm chain is the bot's own budget on a failed run, not a redelivery
policy; `ZENIGATA_RETRY_POLICY` (below) still governs replays alone.

## The degenerate-review guard

A review whose body is empty and which carries no inline comment is a broken run, not a thin record: the author has
nothing to address, and a REQUEST_CHANGES one stands on the pull request as a merge-blocking verdict. When the
bookkeeping lookup finds such a review, the run settles failed — the journal record carries the landed shape as
evidence, the status row shows the failure (the status page reads it), and `zenigata_degenerate_reviews_total` counts
it. When the guard refuses the run itself — the session reported posted over the contentless review — the failure
message and the server log name the degenerate post; when the session reports failed over one the lookup found, those
carry the session's report, and the record's landed shape carries the degenerate fact. The guard itself neither retries
the run nor removes the bot's own degenerate post: a retry would post a second review and leave the first standing, and
the recovery is a re-request, whose review supersedes the empty one.

## The adapter's expected-head duty

The adapter MUST refuse `POST /review` when the pull request's head no longer matches the payload's `expectedHeadSha`.
Since review 665 the reviewer session posts its own review with the deployment's forge tools, so this duty names what
any post path the bot's identity carries must enforce — it is the one check closest to the forge, and it is not
optional. The pipeline's own post stage is gone: the adapter's `POST /review` stays part of the forge-adapter contract
(read `docs/forge-adapter.md`), and the bookkeeping lookup reads what landed for `(repo, pr, head)`.
