{
  description = "Local-first cross-session memory for coding agents";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    flake-parts = {
      url = "github:hercules-ci/flake-parts";
      inputs.nixpkgs-lib.follows = "nixpkgs";
    };
    # The zenigata runtime's opencode serve source, tracking nixpkgs-
    # unstable — where the runtime's opencode line lives. Chancery's own
    # nixpkgs input tracks a nixos release that does not carry this
    # opencode line, and the deployment's serve has always come from
    # unstable. The locked rev lives in flake.lock, so lock maintenance
    # refreshes it like every other input, and the flake's
    # zenigata-runtime-compat check gates every refresh: the runtime
    # tracks the branch's opencode, and a semantic break against the
    # driver lands red on the lock PR.
    opencode-nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    inputs@{ self, flake-parts, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      flake = {
        # The config contribution other repos overlay onto their own OpenCode
        # configuration: plan-mode permissions, the watched instruction files
        # (the contract and the rules the deployment places at these paths,
        # the floor rendered by the daemon), the director tooling's deny floor
        # with the director agent's allows and the ticket resolver's
        # read-only allows, and the plugin entries naming the
        # director, linear-adapter, and mail-watcher-plugin packages' store
        # paths. Keyed by system,
        # because the plugin entries are per-system store paths: a deployment
        # overlays its own system's fragment. Eval fails here if a rule is
        # malformed — at the source, not a consumer's host build.
        opencodeConfig =
          let
            directorTools = [
              "director_dispatch"
              "director_steer"
              "manifest_write"
              "manifest_drop"
              "worktree_add"
              "worktree_remove"
            ];
            planPermissions = [
              {
                action = "edit";
                effect = "allow";
                resource = "docs/adr/*";
              }
              {
                action = "edit";
                effect = "allow";
                resource = "docs/prd/*";
              }
              {
                # Plan files live per worktree in .opencode/plan/ (gitignored
                # unless stated otherwise).
                action = "edit";
                effect = "allow";
                resource = ".opencode/plan/*";
              }
              {
                action = "subagent";
                effect = "deny";
                resource = "implementer";
              }
            ];
            malformed = builtins.filter (
              rule:
              !(rule ? action && rule ? effect && rule ? resource)
              || !builtins.elem rule.effect [
                "allow"
                "deny"
              ]
            ) planPermissions;
            fragment = system: {
              agents.plan.permissions = planPermissions;
              agents.director.permissions = map (action: {
                inherit action;
                effect = "allow";
                resource = "*";
              }) directorTools;
              instructions = [
                "~/.local/services/memory/contract.md"
                "~/.local/services/chancery/rules/writing.md"
                "~/.local/services/chancery/rules/delivery.md"
                "~/.local/services/chancery/rules/code.md"
                "~/.local/services/chancery/rules/comments.md"
                "~/.local/services/chancery/rules/communication.md"
                "~/.local/services/chancery/rules/review.md"
                "~/.local/services/memory/data/memory-floor.md"
              ];
              # The deny-by-default floor for the director tooling: every
              # agent is denied the director's mutating tools and the
              # question tool, and agents.director.permissions grants the
              # director agent those tools back. Both halves come from
              # directorTools, so no tool is denied without the director's
              # allow; this fragment is the only place the director gets
              # them. At opencode v2.4.4 an allow the director plugin
              # registers itself can lose to this deny after a config reload,
              # so the allow lives here. If the director plugin doesn't load,
              # the agents.director entry still creates a bare director
              # agent; its allows are inert, because the six tools are the
              # director plugin's own.
              permission =
                builtins.listToAttrs (
                  map (tool: {
                    name = tool;
                    value."*" = "deny";
                  }) directorTools
                )
                // {
                  question."*" = "deny";
                  # The Linear ticket resolver (coordinate/linear-adapter)
                  # rides the director's dispatch and worktree gates, and those
                  # calls evaluate permissions in the calling session: the
                  # resolver tool, and the host's Linear issue lookup and team
                  # list it wraps, are unlisted actions otherwise, and an
                  # unlisted action asks — a headless session has nobody to
                  # answer. The Linear tools carry two spellings: a gateway's
                  # product-prefixed `<key>_Linear-<tool>`, and a direct
                  # server keyed `linear`. A server keyed otherwise (the
                  # adapter's `server` option) needs its own two allows. All
                  # are read-only lookups, so the allows are safe to carry for
                  # every agent; they are inert on a host that links none of
                  # the tools.
                  ticket_resolve."*" = "allow";
                  "*_Linear-get_issue"."*" = "allow";
                  "*_Linear-list_teams"."*" = "allow";
                  linear_get_issue."*" = "allow";
                  linear_list_teams."*" = "allow";
                };
              # The director plugin, its Linear ticket resolver, and the
              # mail-watcher's session-side tools, loaded from the packages'
              # store paths as configured plugins. A configured entry must
              # name a directory — the runtime drops a file target with a
              # warning — and all three packages are folder artifacts the
              # runtime resolves through their package.json. An entry's
              # path changes with every rebuild; how a deployment keeps it
              # stable is the deployment's own call. The entries ship no
              # options. The adapter reads the workspace's team keys from
              # Linear itself, so a consumer that wants to narrow the keys
              # (teamKeys) or name another Linear server key (server)
              # replaces that entry with the object form. The watcher's
              # tool family stays the registration surface and proxies to
              # the watcher daemon over its local route: the route defaults
              # to the daemon's loopback address, a daemon-down route is a
              # named per-call error (the plugin does not throw at init),
              # and no forge credential rides the session environment. A
              # deployment that wants a non-default route overlays the
              # entry with the object form itself.
              plugins = [
                "${self.packages.${system}.director}"
                "${self.packages.${system}.linear-adapter}"
                "${self.packages.${system}.mail-watcher-plugin}"
              ];
            };
          in
          if malformed != [ ] then
            throw "opencodeConfig: malformed plan permission rules: ${builtins.toJSON malformed}"
          else
            {
              aarch64-darwin = fragment "aarch64-darwin";
              aarch64-linux = fragment "aarch64-linux";
              x86_64-linux = fragment "x86_64-linux";
            };
      };

      systems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];

      perSystem =
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          rev = if self ? rev then "rev:${self.rev}" else "dirty:${self.dirtyShortRev or "unknown"}";

          # The chancery rule file names the fragment's instructions
          # array loads, taken from its entries under the deployment
          # rules path the README documents. The guard check below
          # holds this list against the assets package's shipped
          # rules directory.
          fragmentChanceryRules = map (lib.removePrefix "~/.local/services/chancery/rules/") (
            lib.filter (lib.hasPrefix "~/.local/services/chancery/rules/")
              self.opencodeConfig.${pkgs.system}.instructions
          );
          fragmentChanceryRulesList = pkgs.writeText "fragment-chancery-rules" (
            lib.concatStringsSep "\n" fragmentChanceryRules + "\n"
          );
          # The comparison the guard check runs: a file of rule file
          # names, one per line, against a directory of shipped rule
          # files, each broken direction with its own failure named.
          rulesAgreeScript = pkgs.writeText "chancery-rules-agree.sh" ''
            set -eu
            loaded="$1"
            shipped_dir="$2"
            while IFS= read -r rule; do
              [ -n "$rule" ] || continue
              if [ ! -f "$shipped_dir/$rule" ]; then
                echo "the fragment loads chancery rule '$rule' but the assets package does not ship it" >&2
                exit 1
              fi
            done < "$loaded"
            for shipped in "$shipped_dir"/*.md; do
              [ -e "$shipped" ] || continue
              rule=$(basename "$shipped")
              if ! grep -qxF "$rule" "$loaded"; then
                echo "the assets package ships chancery rule '$rule' but the fragment does not load it" >&2
                exit 1
              fi
            done
          '';
        in
        {
          packages = {
            default = pkgs.callPackage ./memory/store/package.nix { inherit rev; };
            memory-store = pkgs.callPackage ./memory/store/package.nix { inherit rev; };
            memory-hub = pkgs.callPackage ./memory/store/hub.nix { inherit rev; };
            memory-store-plugin = pkgs.callPackage ./memory/opencode-client/package.nix { };
            memory-store-opencode = pkgs.callPackage ./nix/opencode-assets.nix { };
            zenigata = pkgs.callPackage ./review/zenigata/package.nix { };
            zenigata-ui = pkgs.callPackage ./review/zenigata-ui/package.nix { };
            zenigata-runtime = pkgs.callPackage ./review/zenigata/runtime.nix {
              # callPackage'd again rather than read from config.packages:
              # referencing an attribute of the set being defined loops
              # the evaluation.
              zenigata = pkgs.callPackage ./review/zenigata/package.nix { };
              opencodeServe = inputs.opencode-nixpkgs.legacyPackages.${pkgs.system}.opencode;
              opencodeAssets = pkgs.callPackage ./nix/opencode-assets.nix { };
              memoryStorePlugin = pkgs.callPackage ./memory/opencode-client/package.nix { };
            };
            forgejo-adapter = pkgs.callPackage ./review/forgejo-adapter/package.nix { };
            mail-watcher = pkgs.callPackage ./watch/mail-watcher/package.nix { };
            mail-watcher-plugin = pkgs.callPackage ./watch/mail-watcher/plugin-package.nix { };
            director = pkgs.callPackage ./coordinate/director/package.nix { };
            linear-adapter = pkgs.callPackage ./coordinate/linear-adapter/package.nix { };
            plan-reminder = pkgs.callPackage ./writs/plan-reminder/package.nix { };
            discovery-reminder = pkgs.callPackage ./writs/discovery-reminder/package.nix { };
            oc-wake = pkgs.callPackage ./wake/oc-wake/package.nix { };
            agenix-secrets-helper = pkgs.callPackage ./tool/agenix-secrets/package.nix { };
          };

          # The status UI runs as its own app, separate from the bot: it
          # consumes the intake's HTTP surface and deploys independently.
          # The stack app (PRJ-548): `nix run .#zenigata` stands the whole
          # runtime up from the package's own launcher — the serve in the
          # config directory the launcher points it at (the package's own
          # layout, or the deployment's composed two-file directory) and
          # the bot beside it, fed by the sourced environment. One command
          # and an env file are the whole story between nothing and a
          # reviewable stack.
          apps = {
            zenigata-ui = {
              type = "app";
              program = "${config.packages.zenigata-ui}/bin/zenigata-ui";
            };
            zenigata = {
              type = "app";
              program = "${config.packages.zenigata-runtime}/bin/zenigata-stack";
            };
          };

          checks = {
            # The compatibility contract (PRJ-479): the driver's integration
            # tests run against THIS package's serve, and the harness lives
            # in review/zenigata/test/runtime-compat-run.ts — the same
            # runner the Makefile's test-runtime-compat target invokes, so
            # the check runs with or without nix. An upgrade that breaks the
            # driver lands red naming the break, and one that works lands
            # green: this is the gate on the runtime's branch-tracking serve
            # input, so a lock refresh carrying a semantic break fails here.
            zenigata-runtime-compat =
              pkgs.runCommand "zenigata-runtime-compat-check"
                {
                  nativeBuildInputs = [
                    pkgs.nodejs_24
                    pkgs.git
                  ];
                  runtimePackage = config.packages.zenigata-runtime;
                  runner = ./review/zenigata/test/runtime-compat-run.ts;
                  testDir = ./review/zenigata/test;
                }
                ''
                  node "$runner" --runtime "$runtimePackage" --test-dir "$testDir"
                  touch "$out"
                '';

            # The runtime package's serve must report the version its
            # derivation declares: this runs the packaged binary, so a
            # serve that lies about its version fails here instead of on a
            # deployed host. The version itself is the branch-tracking
            # input's opencode — the compat check above gates its
            # semantics on every lock refresh.
            zenigata-runtime-version = pkgs.runCommand "zenigata-runtime-version-check" { } ''
              # opencode writes its state dirs under HOME; the build sandbox
              # has none, so the check points it at the build's own temp dir.
              actual="$(HOME="$TMPDIR" ${config.packages.zenigata-runtime}/bin/opencode --version)"
              case "$actual" in
                *"v${config.packages.zenigata-runtime.opencodeServe.version}") touch "$out" ;;
                *)
                  echo "the runtime package's serve reports '$actual', not v${config.packages.zenigata-runtime.opencodeServe.version}" >&2
                  exit 1
                  ;;
              esac
            '';

            # The config gate (PRJ-505): `zenigata --check-config` composes a
            # fixture deployment's plain environment with its secrets file,
            # parsing that file's plain KEY=VALUE form only — a subset of
            # what systemd's EnvironmentFile reader accepts, and the form
            # the fixture carries — and runs the composition through
            # loadConfig, the same schema every boot pays. The check pins
            # the memory plugin's wiring (DV-626: the daemon base URL, the
            # agent lineage declaration, the zenigata client identity, and
            # the capture queue the daemon drains) and the humans list,
            # with neutral names. A real deployment's values are its own
            # tree's business; it can run the same bin over its own files.
            zenigata-check-config =
              let
                # One source for both sides of the check: the fixture's
                # environment and the expectation file the bin compares
                # the parsed list against.
                identity = {
                  humans = [ "example-user" ];
                };
                environment = pkgs.writeText "zenigata-check-config-environment.json" (
                  builtins.toJSON {
                    ZENIGATA_LISTEN_PORT = "8471";
                    ZENIGATA_STATE_DIR = "/var/lib/zenigata";
                    OPENCODE_SERVE_PORT = "8473";
                    ZENIGATA_ALLOWED_LOGINS = "example-user";
                    ZENIGATA_HUMANS = lib.concatStringsSep "," identity.humans;
                    ZENIGATA_ADAPTER_URL = "http://adapter.invalid";
                    ZENIGATA_FORGE_URL = "https://forge.example.com";
                    MEMORY_DAEMON_URL = "http://127.0.0.1:28132";
                    MEMORY_INITIATOR = "agent";
                    MEMORY_APP = "zenigata";
                    MEMORY_QUEUE_DIR = "/var/lib/zenigata/memory-queue";
                    ZENIGATA_REVIEW_TIMEOUT_SECONDS = "1800";
                    ZENIGATA_AGENT = "zenigata-reviewer";
                    HOME = "/var/lib/zenigata";
                  }
                );
                secrets = pkgs.writeText "zenigata-check-config-secrets" ''
                  ZENIGATA_EVENT_TOKEN=event-secret
                  ZENIGATA_ADAPTER_TOKEN=adapter-secret
                '';
                identityWant = pkgs.writeText "zenigata-check-config-want.json" (builtins.toJSON identity);
              in
              pkgs.runCommand "zenigata-check-config-check" { } ''
                ${config.packages.zenigata}/bin/zenigata --check-config \
                  ${environment} ${secrets} ${identityWant}
                touch "$out"
              '';

            # The status UI's notification consumption (PRJ-502), evaluated
            # from the BUILT package: the vitest suite runs the notifier
            # through the dev transform, but the browser bundle is built
            # from tsc's output — and no dev-side check executes those
            # bytes. This check runs the built dist module through the
            # same phases and pins the failure-then-retry behavior on it.
            # (The bundle wraps these same modules; the build phase's
            # esbuild step is what makes the bundle exist at all.)
            zenigata-ui-notifier =
              pkgs.runCommand "zenigata-ui-notifier-check"
                {
                  nativeBuildInputs = [ pkgs.nodejs_24 ];
                }
                ''
                  node --input-type=module -e "
                    const { FinishNotifier, SEEN_KEY } = await import('${config.packages.zenigata-ui}/dist/notifier.js');
                    const constructed = [];
                    let permission = 'granted';
                    const sink = {
                      supported: () => true,
                      permission: () => permission,
                      request: async () => 'granted',
                      deliver: (notice) => {
                        constructed.push(notice);
                        return true;
                      },
                    };
                    const store = new Map();
                    const seenStore = {
                      read: () => JSON.parse(store.get(SEEN_KEY) ?? '[]'),
                      write: (ids) => store.set(SEEN_KEY, JSON.stringify(ids)),
                    };
                    // The storage holds a last check for the boot poll
                    // to diff against: an empty storage would make the
                    // boot poll a cold open that speaks the window
                    // whole, and the phases below would say more than
                    // their assertions count.
                    store.set(
                      SEEN_KEY,
                      JSON.stringify(['acme/widget#9@2026-11-01T00:00:00.000Z@posted']),
                    );
                    const notifier = new FinishNotifier(seenStore, sink);
                    const run = {
                      ts: '2026-11-25T12:00:00.000Z',
                      repo: 'acme/widget',
                      pr: 2,
                      outcome: 'failed',
                      verdict: null,
                      failure: { stage: 'blind', message: 'the draft never parsed' },
                    };
                    notifier.consume([run]);
                    if (constructed.length !== 1) {
                      throw new Error('the built notifier did not raise the failed run exactly once');
                    }
                    if (constructed[0].id !== 'acme/widget#2@2026-11-25T12:00:00.000Z@failed') {
                      throw new Error('the built notifier carried the wrong notification id');
                    }
                    notifier.consume([run]);
                    if (constructed.length !== 1) {
                      throw new Error('the built notifier re-notified the same state');
                    }
                    notifier.consume([{ ...run, outcome: 'posted', verdict: 'APPROVE' }]);
                    if (constructed.length !== 2 || constructed[1].id !== 'acme/widget#2@2026-11-25T12:00:00.000Z@posted') {
                      throw new Error('the built notifier missed the re-settled outcome');
                    }
                    console.log('the built notifier raised the failure, stayed quiet, and spoke the retry');
                  " && touch "$out"
                '';

            # The hub's bundled interpreter must import the bundled
            # memory_store.store — that is the runtime contract the package
            # exists to satisfy (see hub.nix). Checking it keeps a forgotten
            # python dependency a build failure instead of a restart loop on a
            # deployed hub.
            memory-hub-closure = pkgs.runCommand "memory-hub-closure-check" { } ''
              ${self.packages.${pkgs.system}.memory-hub.passthru.python}/bin/python \
                -c "import sys; sys.path.insert(0, '${
                  self.packages.${pkgs.system}.memory-hub
                }/lib/memory-store'); import memory_store.store" \
                && touch "$out"
            '';

            # The watcher's entries import the director package's module
            # across the deployed layout (the mail-envelope boundary, see
            # the mail-watcher packages); loading the packaged entries
            # keeps a layout slip a build failure instead of a plugin
            # OpenCode silently skips. The plugin half resolves its entry
            # by package name through the output root's package.json
            # exports — node's self-reference, the same name+exports gate
            # the runtime's Host.resolve keys on — so a package.json slip
            # at the output root fails here, not as an entry the runtime
            # drops.
            mail-watcher-plugin-loads = pkgs.runCommand "mail-watcher-plugin-loads-check" { } ''
              ${pkgs.nodejs_24}/bin/node --input-type=module -e "
                const { createRequire } = await import('node:module');
                const { readFileSync } = await import('node:fs');
                const { pathToFileURL } = await import('node:url');
                const pkg = '${config.packages.mail-watcher-plugin}';
                const manifest = JSON.parse(readFileSync(pkg + '/package.json', 'utf8'));
                if (typeof manifest.name !== 'string' || manifest.exports === undefined) {
                  console.error('the plugin package root carries no name+exports package.json — the runtime would find no entrypoint and drop the entry');
                  process.exit(1);
                }
                const entry = createRequire(pkg + '/lib/mail-watcher/index.ts').resolve(manifest.name);
                const plugin = (await import(pathToFileURL(entry).href)).default;
                if (plugin?.id !== 'forgejo-watcher' || typeof plugin.setup !== 'function') {
                  console.error('the packaged mail-watcher plugin entry loaded, but exports no plugin with id forgejo-watcher and a setup function');
                  process.exit(1);
                }
              " && touch "$out"
            '';

            mail-watcher-loads = pkgs.runCommand "mail-watcher-loads-check" { } ''
              ${pkgs.nodejs_24}/bin/node --input-type=module -e "
                const { existsSync } = await import('node:fs');
                const pkg = '${config.packages.mail-watcher}';
                // The daemon side holds the kernel, the credentials, and
                // every forge read: its composition must load beside the
                // route server's module, the webhook receiver's module
                // with them (PRJ-542), and the bin the systemd unit runs
                // on the PATH it needs.
                await import(pkg + '/lib/mail-watcher/daemon/composition.ts');
                await import(pkg + '/lib/mail-watcher/daemon/route.ts');
                await import(pkg + '/lib/mail-watcher/daemon/webhook-receiver.ts');
                if (!existsSync(pkg + '/bin/watcher-daemon')) {
                  console.error('the daemon package ships no bin/watcher-daemon launcher');
                  process.exit(1);
                }
              " && touch "$out"
            '';

            # The director's own surface load: the packaged entry must be a
            # plugin OpenCode can activate (id, setup), and the packaged
            # agent definition and skills must parse with the module's own
            # strict parser — a layout slip or a malformed file is a build
            # failure instead of a plugin the host silently skips.
            director-loads = pkgs.runCommand "director-loads-check" { } ''
              ${pkgs.nodejs_24}/bin/node --input-type=module -e "
                import { readFileSync } from 'node:fs';
                const root = '${config.packages.director}';
                const plugin = (await import(root + '/index.ts')).default;
                if (plugin?.id !== 'director' || typeof plugin.setup !== 'function') {
                  console.error('the packaged director entry loaded, but exports no plugin with id director and a setup function');
                  process.exit(1);
                }
                const { loadAgentDefinition, loadSkillDefinition, loadCommandDefinition } = await import(root + '/index.ts');
                const agent = loadAgentDefinition(readFileSync(root + '/agent/director.md', 'utf8'));
                if (agent.mode !== 'primary' || agent.permissions.length === 0 || agent.system.length === 0) {
                  console.error('the packaged agent definition parsed, but carries no mode, permissions, or system prompt');
                  process.exit(1);
                }
                for (const id of ['orchestrate', 'dispatch-worker', 'steer-worker']) {
                  const skill = loadSkillDefinition(readFileSync(root + '/skills/' + id + '/SKILL.md', 'utf8'));
                  if (skill.name !== id || skill.body.length === 0) {
                    console.error('the packaged ' + id + ' skill parsed, but carries no body or a mismatched name');
                    process.exit(1);
                  }
                }
                for (const file of ['drive-project.md', 'status-report.md']) {
                  const command = loadCommandDefinition(file, readFileSync(root + '/commands/' + file, 'utf8'));
                  if (command.name !== file.slice(0, -3) || command.template.length === 0) {
                    console.error('the packaged ' + file + ' parsed, but carries no template or a mismatched name');
                    process.exit(1);
                  }
                }
              " && touch "$out"
            '';

            # The director tooling's floor and the director agent's allows
            # ship as a pair in this system's opencodeConfig fragment: every
            # tool the floor denies to all agents, question aside, must be
            # allowed to the director, every director allow must have its
            # deny, and the director's mutating tools must all be on the
            # floor. A half-pair either strips a tool from the director or
            # leaves it open to every agent.
            opencode-config-director-allow =
              let
                fragment = self.opencodeConfig.${pkgs.system};
                denied = lib.filter (
                  tool: tool != "question" && (fragment.permission.${tool}."*" or null) == "deny"
                ) (lib.attrNames fragment.permission);
                allowed = map (rule: rule.action) (
                  lib.filter (rule: rule.effect == "allow" && rule.resource == "*") (
                    fragment.agents.director.permissions or [ ]
                  )
                );
                mutating = [
                  "director_dispatch"
                  "director_steer"
                  "manifest_write"
                  "manifest_drop"
                  "worktree_add"
                  "worktree_remove"
                ];
                problems =
                  map (tool: "${tool} is denied to every agent but not allowed to the director") (
                    lib.subtractLists allowed denied
                  )
                  ++ map (tool: "${tool} is allowed to the director but missing from the deny floor") (
                    lib.subtractLists denied allowed
                  )
                  ++ map (tool: "${tool} is missing from the deny floor") (lib.subtractLists denied mutating);
              in
              pkgs.runCommand "opencode-config-director-allow-check" { } (
                if problems == [ ] then
                  ''touch "$out"''
                else
                  ''
                    echo ${lib.escapeShellArg (lib.concatStringsSep "\n" problems)} >&2
                    exit 1
                  ''
              );

            # The fragment's chancery rule references and the assets
            # package's shipped rule names must agree: a rule the
            # fragment loads that the package does not ship breaks every
            # client at load, and a rule the package ships that the
            # fragment omits loads in no client at all (DV-750). One
            # script compares both directions; the pin check below runs
            # it against each broken half so it cannot pass vacuously.
            opencode-config-rules-shipped = pkgs.runCommand "opencode-config-rules-shipped-check" { } ''
              ${pkgs.bash}/bin/bash ${rulesAgreeScript} ${fragmentChanceryRulesList} \
                ${config.packages.memory-store-opencode}/share/opencode/rules
              touch "$out"
            '';

            opencode-config-rules-shipped-pin =
              let
                missingOne = pkgs.writeText "fragment-chancery-rules-missing-one" (
                  lib.concatStringsSep "\n" (lib.dropEnd 1 fragmentChanceryRules) + "\n"
                );
                extraRule = pkgs.writeText "fragment-chancery-rules-extra" (
                  lib.concatStringsSep "\n" (fragmentChanceryRules ++ [ "does-not-ship" ]) + "\n"
                );
                shippedDir = "${config.packages.memory-store-opencode}/share/opencode/rules";
              in
              pkgs.runCommand "opencode-config-rules-shipped-pin-check" { } ''
                if ${pkgs.bash}/bin/bash ${rulesAgreeScript} ${missingOne} ${shippedDir}; then
                  echo "the guard did not fail on a rule file that ships but is not loaded" >&2
                  exit 1
                fi
                if ${pkgs.bash}/bin/bash ${rulesAgreeScript} ${extraRule} ${shippedDir}; then
                  echo "the guard did not fail on a fragment entry the package does not ship" >&2
                  exit 1
                fi
                touch "$out"
              '';

            # The adapter's own load: the packaged plugin must be a plugin
            # OpenCode can activate (id, setup) — the same layout-slip guard
            # the director-loads check runs, for a package the host loads
            # silently.
            linear-adapter-loads = pkgs.runCommand "linear-adapter-loads-check" { } ''
              ${pkgs.nodejs_24}/bin/node --input-type=module -e "
                const plugin = (await import('${config.packages.linear-adapter}/index.ts')).default;
                if (plugin?.id !== 'linear-adapter' || typeof plugin.setup !== 'function') {
                  console.error('the packaged linear-adapter entry loaded, but exports no plugin with id linear-adapter and a setup function');
                  process.exit(1);
                }
              " && touch "$out"
            '';

            # The watcher loads from its configured plugins entry; a copy in the
            # scanned plugins dir would load it a second time: two pollers over
            # the same stamped watches. director.ts names the watcher
            # in prose, so this matches file names and the plugin's id only.
            memory-store-plugin-omits-watcher = pkgs.runCommand "memory-store-plugin-omits-watcher-check" { } ''
              plugins=${config.packages.memory-store-plugin}
              if find "$plugins" -iname '*forgejo-watcher*' | grep -q .; then
                echo "memory-store-plugin ships a forgejo-watcher file" >&2
                exit 1
              fi
              if grep -rqE "id:[[:space:]]*['\"]forgejo-watcher['\"]" "$plugins"; then
                echo "memory-store-plugin ships the forgejo-watcher plugin" >&2
                exit 1
              fi
              touch "$out"
            '';

            # Same ownership line for the wake CLI (PRJ-383 review 189): the
            # bin ships as its own oc-wake package, and the memory plugin's
            # package carries no copy of it.
            memory-store-plugin-omits-oc-wake = pkgs.runCommand "memory-store-plugin-omits-oc-wake-check" { } ''
              plugins=${config.packages.memory-store-plugin}
              if find "$plugins" -iname '*oc-wake*' | grep -q .; then
                echo "memory-store-plugin ships an oc-wake file" >&2
                exit 1
              fi
              touch "$out"
            '';

            # The agenix-secrets helper's suite, defined with the package it
            # tests (see tool/agenix-secrets/package.nix): real
            # encrypt/decrypt cycles in the nix sandbox, never in the dev
            # shell or a published runtime.
            agenix-secrets = config.packages.agenix-secrets-helper.suite;

            # Every package meant for a scanned plugins dir has to load the way
            # OpenCode loads it: each top-level entry under
            # share/opencode/plugins is a plugin of its own, a .ts or .js file
            # or a directory resolving through its package.json exports. A
            # helper module shipped beside its entry fails here instead of
            # failing to load on every start.
            scanned-plugins-load =
              let
                scanned = pkgs.writeText "scanned-plugin-packages.json" (
                  builtins.toJSON {
                    memory-store-plugin = "${config.packages.memory-store-plugin}";
                    plan-reminder = "${config.packages.plan-reminder}";
                    discovery-reminder = "${config.packages.discovery-reminder}";
                  }
                );
              in
              pkgs.runCommand "scanned-plugins-load-check" { } ''
                ${pkgs.nodejs_24}/bin/node --input-type=module -e "
                  import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
                  const fail = (message) => {
                    console.error(message);
                    process.exit(1);
                  };
                  const packages = JSON.parse(readFileSync('${scanned}', 'utf8'));
                  for (const [pkg, root] of Object.entries(packages)) {
                    const dir = root + '/share/opencode/plugins';
                    if (!existsSync(dir)) fail(pkg + ' has no share/opencode/plugins directory');
                    const names = readdirSync(dir);
                    if (names.length === 0) fail(pkg + ' ships nothing in share/opencode/plugins');
                    for (const name of names) {
                      const source = dir + '/' + name;
                      let entry = source;
                      if (statSync(source).isDirectory()) {
                        if (!existsSync(source + '/package.json')) {
                          fail(pkg + ': plugins dir folder ' + name + ' has no package.json');
                        }
                        const manifest = JSON.parse(readFileSync(source + '/package.json', 'utf8'));
                        const target = manifest.exports?.['.'];
                        if (!manifest.name || typeof target !== 'string') {
                          fail(pkg + ': plugins dir folder ' + name + ' has no package.json name and exports entry');
                        }
                        entry = source + '/' + target;
                      } else if (!/\.(ts|js)$/.test(name)) {
                        fail(pkg + ': plugins dir entry ' + name + ' is neither a plugin file nor a plugin folder');
                      }
                      const plugin = (await import(entry)).default;
                      const hasHook = typeof plugin?.setup === 'function' || typeof plugin?.effect === 'function';
                      if (typeof plugin?.id !== 'string' || !hasHook) {
                        fail(pkg + ': plugins dir entry ' + name + ' loads, but exports no plugin with an id and a setup or effect function');
                      }
                    }
                  }
                " && touch "$out"
              '';

            # The daemon launcher and the Cursor registrar run from the
            # package's own layout: each bin has to point at files the
            # package ships, so a layout slip fails here instead of on a
            # deployed host's first start.
            memory-store-bins = pkgs.runCommand "memory-store-bins-check" { } ''
              pkg=${config.packages.memory-store}
              for bin in memory-store-daemon memory-store-cursor-register; do
                if [ ! -x "$pkg/bin/$bin" ]; then
                  echo "memory-store ships no executable bin/$bin" >&2
                  exit 1
                fi
              done
              for file in memory_store/server/daemon.py clients/cursor/hook uv.lock; do
                if [ ! -e "$pkg/lib/memory-store/$file" ]; then
                  echo "memory-store's launcher points at lib/memory-store/$file, which the package does not ship" >&2
                  exit 1
                fi
              done
              if ! grep -q "src=$pkg/lib/memory-store" "$pkg/bin/memory-store-daemon"; then
                echo "bin/memory-store-daemon does not run the package's own lib/memory-store" >&2
                exit 1
              fi
              HOME="$TMPDIR" "$pkg/bin/memory-store-cursor-register" >/dev/null
              ${pkgs.jq}/bin/jq -e --arg hook "$pkg/lib/memory-store/clients/cursor/hook" \
                '.hooks.beforeSubmitPrompt == [{command: $hook}] and (.hooks | has("preToolUse") | not)' \
                "$TMPDIR/.cursor/hooks.json" >/dev/null || {
                echo "bin/memory-store-cursor-register did not register the package's own hook for the conversation events alone" >&2
                exit 1
              }
              ${pkgs.jq}/bin/jq -e '.mcpServers.memory.url == "http://127.0.0.1:17173/mcp?app=cursor&initiator=human"' \
                "$TMPDIR/.cursor/mcp.json" >/dev/null || {
                echo "bin/memory-store-cursor-register did not register the memory MCP server" >&2
                exit 1
              }
              touch "$out"
            '';

            # The memory client ships as exactly one plugin folder, so nothing
            # beside it lands in a scanned plugins dir.
            memory-store-plugin-layout = pkgs.runCommand "memory-store-plugin-layout-check" { } ''
              plugins=${config.packages.memory-store-plugin}/share/opencode/plugins
              entries="$(ls -A "$plugins")"
              if [ "$entries" != memory ] || [ ! -d "$plugins/memory" ]; then
                echo "memory-store-plugin places more than the memory folder in its plugins dir: $entries" >&2
                exit 1
              fi
              if [ ! -f "$plugins/memory/index.ts" ] || [ ! -f "$plugins/memory/package.json" ]; then
                echo "memory-store-plugin's folder has no index.ts entry or package.json" >&2
                exit 1
              fi
              touch "$out"
            '';
          };

          devShells.default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_24
              pkgs.python312
              pkgs.uv
              pkgs.jq
              # The prek runner and every binary the checked-in
              # .pre-commit-config.yaml's system entries name: the entries
              # resolve through PATH, so this shell is what makes the
              # gates runnable on a host and in CI. The custom checks'
              # scripts name their own repo-relative paths and need
              # nothing here.
              pkgs.prek
              pkgs.nixfmt
              pkgs.prettier
              pkgs.ruff
              pkgs.nil
              pkgs.statix
              pkgs.shellcheck
              pkgs.yamllint
              pkgs.oxlint
            ];
            # The uv-managed interpreter is an upstream standalone build, not
            # nix-patched, and wheels like numpy/onnxruntime need libz and
            # libstdc++ from the loader path, which NixOS does not provide.
            LD_LIBRARY_PATH = lib.makeLibraryPath [
              pkgs.zlib
              pkgs.stdenv.cc.cc.lib
            ];
            shellHook = ''
              # The devshell may be entered from a subdirectory (nix develop
              # -c keeps the invocation CWD), so the project path resolves
              # off the checkout's own root, not $PWD.
              uvRoot="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
              uv sync --frozen --project "$uvRoot/memory/store"
              # Mint/refresh the prek git shims (pre-commit and pre-push)
              # in the hooks dir that linked worktrees share, so the first
              # commit in this tree already fires the gates.
              prek install -f --hook-type pre-commit --hook-type pre-push
            '';
          };
        };
    };
}
