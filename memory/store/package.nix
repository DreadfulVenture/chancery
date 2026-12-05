{
  pkgs,
  lib ? pkgs.lib,
  rev ? "dirty:unknown",
}:

let
  # Taken as a set rather than named one by one: a module nobody remembered to
  # add used to be missing from the package with no build error, surfacing as
  # an ImportError on a deployed machine. The OpenCode client assets (plugin,
  # skills, agents, commands) ship in their own packages; this is the daemon
  # only.
  everything = lib.fileset.unions [
    (lib.fileset.fileFilter (file: file.hasExt "py") ./memory_store)
    ./pyproject.toml
    ./uv.lock
    ./instructions
  ];

  # Tests and docs are not shipped, and the nix files describe the build
  # rather than taking part in it.
  source = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.difference everything ./memory_store/tests;
  };

  # The Cursor hook ships beside the python app under the deployed layout it
  # has always had (lib/memory-store/clients/cursor): the daemon matches the
  # hook command by the "/clients/cursor/hook" suffix to prune its own stale
  # registrations, so the shipped path is a runtime contract. The hook's
  # source home is the memory product's cursor-client/ (one level up from
  # this package), so the derivation takes it from there.
  cursorClient = lib.fileset.toSource {
    root = ../cursor-client;
    fileset = ../cursor-client;
  };

  uv = "${pkgs.uv}/bin/uv";

  # The store loads sqlite-vec through python's loadable-extension hook, and
  # an interpreter that cannot load extensions degrades recall from an index
  # lookup to a scan of every vector with nothing reporting it. On darwin
  # uv's own managed CPython runs and loads it; NixOS refuses to execute that
  # dynamically linked binary (the daemon crash-loops with exit 2), so Linux
  # takes the nixpkgs python the daemon is verified against. A UV_PYTHON in
  # the environment wins either way.
  pythonExports =
    if pkgs.stdenv.hostPlatform.isDarwin then
      "export UV_PYTHON_PREFERENCE=only-managed"
    else
      ''
        export UV_PYTHON=${pkgs.python312}/bin/python3.12
        export UV_PYTHON_PREFERENCE=only-system'';

  # The packaged source lives in the read-only store, so the venv goes to a
  # writable state dir. The daemon creates its own data and queue dirs.
  daemonLauncher = pkgs.writeText "memory-store-daemon" ''
    #!${pkgs.runtimeShell}
    set -eu
    src=@out@/lib/memory-store
    # uv creates the venv itself; pre-creating the venv directory makes it an
    # existing non-venv and uv refuses it, so only its parent is made here.
    export UV_PROJECT_ENVIRONMENT="''${UV_PROJECT_ENVIRONMENT:-''${XDG_STATE_HOME:-$HOME/.local/state}/memory-store/venv}"
    export FASTEMBED_CACHE_PATH="''${FASTEMBED_CACHE_PATH:-$HOME/.cache/fastembed}"
    export MEMORY_CURSOR_HOOK_COMMAND="''${MEMORY_CURSOR_HOOK_COMMAND:-$src/clients/cursor/hook}"
    export PYTHONUNBUFFERED=1
    if [ -z "''${UV_PYTHON:-}" ]; then
      ${pythonExports}
    fi
    mkdir -p "$(dirname "$UV_PROJECT_ENVIRONMENT")" "$FASTEMBED_CACHE_PATH"
    # The app runs as a Python package: its parent directory is the import
    # root, and a PYTHONPATH from the environment rides after it.
    export PYTHONPATH="$src''${PYTHONPATH:+:$PYTHONPATH}"
    ${uv} sync --frozen --project "$src"
    exec ${uv} run --frozen --no-sync --project "$src" python3 "$src/memory_store/server/daemon.py"
  '';

  # The Cursor client's conversation events and its MCP entry, merged into
  # Cursor's shared mcp.json and hooks.json. Every flag can be passed again to
  # override it: a later flag replaces an earlier one. The tool-time events
  # are the daemon's to register, because their matchers follow the store.
  # The client name and the lineage initiator ride on the URL because Cursor
  # cannot put them in a tool call (PRD 20261114-lineage-gated-writes); a
  # daemon on another port takes its own --server-url. The deployment appends
  # the write credential the same way (a &token= parameter, DV-268) — Cursor's
  # MCP entry is a plain URL and cannot carry a header. The registrar suffix
  # is owned so an entry left by the retired plugin registrar is pruned.
  cursorRegister = pkgs.writeText "memory-store-cursor-register" ''
    #!${pkgs.runtimeShell}
    exec ${pkgs.python3}/bin/python3 ${../../nix/cursor-config.py} \
      --cursor-dir "$HOME/.cursor" \
      --server-name memory \
      --server-url "http://127.0.0.1:17173/mcp?app=cursor&initiator=human" \
      --hook-command @out@/lib/memory-store/clients/cursor/hook \
      --owned-suffix /bin/memory-store-register-plugin /clients/cursor/hook \
      --events beforeSubmitPrompt afterAgentResponse preCompact \
      --daemon-event beforeShellExecution preToolUse postToolUse \
      "$@"
  '';
in
pkgs.runCommand "memory-store" { } ''
  mkdir -p "$out/lib/memory-store/clients/cursor" "$out/bin"
  cp -R ${source}/. "$out/lib/memory-store/"
  cp ${cursorClient}/hook ${cursorClient}/hook.py "$out/lib/memory-store/clients/cursor/"
  chmod -R u+w "$out/lib/memory-store"
  printf '%s\n' ${lib.escapeShellArg rev} > "$out/lib/memory-store/VERSION"
  substitute ${daemonLauncher} "$out/bin/memory-store-daemon" --subst-var out
  substitute ${cursorRegister} "$out/bin/memory-store-cursor-register" --subst-var out
  chmod +x "$out/bin/memory-store-daemon" "$out/bin/memory-store-cursor-register"
''
