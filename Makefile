SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
MAKEFLAGS += --warn-undefined-variables --no-builtin-rules

.PHONY: test
test: test-memory test-plugin test-watcher check-director test-linear-adapter test-reminders test-commands test-oc-wake test-zenigata test-zenigata-ui ## Run all tests

.PHONY: test-memory
test-memory: ## Run hermetic memory-store tests
	@cd memory/store && MEMORY_DISABLE_EMBEDDINGS=1 PYTHONPATH=. UV_PYTHON=3.12 uv run --frozen --extra dev -- python -m pytest -n auto memory_store/tests

.PHONY: test-plugin
test-plugin: ## Run the OpenCode memory client tests
	# The client imports the director module across packages, whose zod import
	# resolves from coordinate/director/node_modules — install it before the run.
	# The client's own reply schemas import zod, whose types and runtime resolve
	# from the client's own node_modules.
	@npm ci --prefix coordinate/director --no-audit --prefer-offline
	@npm ci --prefix memory/opencode-client --no-audit --prefer-offline
	@node --test memory/opencode-client/tests/*.test.ts

.PHONY: test-watcher
test-watcher: ## Run the mail-watcher tests
	@npm ci --prefix watch/mail-watcher --no-audit --prefer-offline
	# The watcher's webhook tests reach the director entry across
	# packages: forgejo/mail.ts imports mailEnvelope from
	# coordinate/director/director.ts, whose module family pulls zod —
	# install the director package's dependencies so the cross-package
	# import resolves.
	@npm ci --prefix coordinate/director --no-audit --prefer-offline
	@node --test watch/mail-watcher/tests/*.test.ts

.PHONY: test-director
test-director: ## Run the director package tests
	@npm ci --prefix coordinate/director --no-audit --prefer-offline
	@node --test coordinate/director/tests/*.test.ts

.PHONY: check-director
check-director: ## Run the director package's checks: the test suite, the strict tsc gate, and the zod pin agreement
	@npm ci --prefix coordinate/director --no-audit --prefer-offline
	@node --test coordinate/director/tests/*.test.ts
	@npm run typecheck --prefix coordinate/director
	@node -e "const a=require('./coordinate/director/package-lock.json').packages['node_modules/zod'].version,b=require('./watch/mail-watcher/package-lock.json').packages['node_modules/zod'].version;if(a===undefined||b===undefined||a!==b){console.error('zod pin drift: coordinate/director pins '+a+', watch/mail-watcher pins '+b);process.exit(1)}console.log('zod pins agree: '+a)"

.PHONY: test-linear-adapter
test-linear-adapter: ## Run the Linear ticket-resolver adapter tests
	@npm ci --prefix coordinate/linear-adapter --no-audit --prefer-offline
	@node --test coordinate/linear-adapter/tests/*.test.ts

.PHONY: test-reminders
test-reminders: ## Run the writs reminder plugin tests
	@node --test writs/plan-reminder/tests/*.test.ts writs/discovery-reminder/tests/*.test.ts

.PHONY: test-commands
test-commands: ## Run the worktree command script tests
	@node --test writs/commands/tests/*.test.ts

.PHONY: test-oc-wake
test-oc-wake: ## Run the oc-wake CLI tests
	@node --test wake/oc-wake/tests/*.test.ts

.PHONY: test-zenigata
test-zenigata: ## Run the zenigata bot's vitest suite
	@npm ci --prefix review/zenigata --no-audit --prefer-offline
	@npm test --prefix review/zenigata

.PHONY: test-zenigata-ui
test-zenigata-ui: ## Run the status UI's vitest suite
	@npm ci --prefix review/zenigata-ui --no-audit --prefer-offline
	@npm test --prefix review/zenigata-ui

.PHONY: test-runtime-compat
test-runtime-compat: ## Run the zenigata runtime compat check against the packaged serve (builds the runtime package with nix)
	@out=$$(nix build .#zenigata-runtime --no-link --print-out-paths | tail -1) && \
	node review/zenigata/test/runtime-compat-run.ts --runtime "$$out"

.PHONY: test-agenix
test-agenix: ## Run the agenix-secrets helper tests in the nix sandbox (no dev-shell dependencies)
	@system=$$(nix eval --raw --impure --expr 'builtins.currentSystem') && \
	nix build .#checks.$$system.agenix-secrets --no-link --print-out-paths > /dev/null

.PHONY: memory-dev
memory-dev: ## Boot the local development stack
	@./memory/store/memory_store/scripts/memory-dev

.PHONY: rehearse
rehearse: ## Full rehearsal: scratch stack + real opencode client leg
	@./memory/store/memory_store/scripts/rehearse
