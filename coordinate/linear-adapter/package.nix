# The Linear adapter package (PRJ-577): the Linear implementation of the
# director plugin's ticket_resolve contract. The artifact is the plugin
# folder itself — the module at the root as the entry, resolved through the
# package.json exports the way the director package is — so a deployment
# adds the folder's store path to its opencode config's plugins list (the
# flake's opencodeConfig export carries the shape), and the host's Linear
# MCP surface the adapter wraps answers the lookups.
{
  lib,
  runCommand,
  writeText,
}:

let
  packageJson = writeText "linear-adapter-package.json" (
    builtins.toJSON {
      name = "opencode-linear-adapter";
      private = true;
      type = "module";
      engines = {
        node = ">=24";
      };
      exports = {
        "." = "./index.ts";
      };
    }
  );
in

runCommand "linear-adapter"
  {
    meta = {
      description = "Linear ticket resolver plugin for OpenCode (the director's ticket_resolve contract)";
      platforms = lib.platforms.all;
    };
  }

  ''
    mkdir -p "$out"
    install -m 0644 ${./linear-adapter.ts} "$out/index.ts"
    cat ${packageJson} > "$out/package.json"
  ''
