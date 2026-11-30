# The Linear adapter package (DV-577): the Linear implementation of the
# director plugin's ticket_resolve contract. The artifact is the plugin
# folder itself — the module at the root as the entry, resolved through the
# package.json exports the way the director package is — so a deployment
# adds the folder's store path to its opencode config's plugins list (the
# flake's opencodeConfig export carries the shape), and the host's Linear
# MCP surface the adapter wraps answers the lookups. The deployment's
# ticket convention (its Linear team keys) rides the entry's options; the
# artifact ships the entry's one runtime dependency (zod, the branch
# convention's schema) the way the director package ships its contract's.
{
  lib,
  importNpmLock,
  nodejs_24,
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
  # The manifests are read explicitly from the unfiltered input tree (the
  # content-addressed source path materializes nothing under a read-only
  # --no-build evaluation — the director package's comment carries the why).
  manifests = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package.json
      ./package-lock.json
    ];
  };
  nodeModules = importNpmLock.buildNodeModules {
    npmRoot = manifests;
    package = lib.importJSON ./package.json;
    packageLock = lib.importJSON ./package-lock.json;
    nodejs = nodejs_24;
  };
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
    # The entry's import resolves from the folder it sits in, so the
    # dependency tree ships beside it.
    cp -r ${nodeModules}/node_modules "$out/node_modules"
  ''
