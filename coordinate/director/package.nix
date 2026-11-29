# The director package: the coordination plugin as a standalone product.
# The module (director.ts) is both the plugin entry and the mail leg the
# mail-watcher imports; the agent definition, the three orchestration
# skills, and the two commands ship from this package too — the director
# product owns its whole surface, and the writs tree carries the rest of
# the suite's.
#
# The artifact is the opencode plugin folder itself: a package.json with a
# name and exports, so a local directory loads like a published package,
# with the module at the root as the server part. A deployment links this
# directory into its scanned plugins directory (the watched config root,
# so a rebuild is picked up the way the other scanned plugins are); the
# plugin registers its agent, skills, and commands in setup, so the
# deployment doesn't link anything per file. The module family's one
# runtime dependency (zod, the ticket contract's validation in
# ticket-gate.ts) ships beside the entry — the import resolves from the
# folder's own node_modules — and the bundled files resolve relative to
# the entry, so the artifact layout must mirror the source layout below.
{
  lib,
  importNpmLock,
  nodejs_24,
  runCommand,
  writeText,
}:

let
  packageJson = writeText "director-package.json" (
    builtins.toJSON {
      name = "opencode-director";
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
  # The module family: every .ts module beside the entry (PRJ-582), taken
  # as a set so the next module needs no edit here — an explicit per-file
  # copy list was the mail-watcher package's failure mode. The entry is
  # installed as index.ts below; the siblings it imports ride the set.
  directorModules = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.difference (lib.fileset.fileFilter (file: file.hasExt "ts") ./.) ./tests;
  };
  # The two manifests are read explicitly from the unfiltered input tree
  # (the mail-watcher package's comment carries the why): the content-
  # addressed source path materializes nothing under a read-only
  # --no-build evaluation.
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

runCommand "director"
  {
    meta = {
      description = "director coordination plugin for OpenCode";
      platforms = lib.platforms.all;
    };
  }

  ''
    mkdir -p "$out/agent" "$out/skills" "$out/commands"
    cp -r ${directorModules}/. "$out/"
    mv "$out/director.ts" "$out/index.ts"
    install -m 0644 ${./agent/director.md} "$out/agent/director.md"
    install -m 0644 ${./commands/drive-project.md} "$out/commands/drive-project.md"
    install -m 0644 ${./commands/status-report.md} "$out/commands/status-report.md"
    install -m 0644 ${./README.md} "$out/README.md"
    cp -r ${./skills}/. "$out/skills/"
    cat ${packageJson} > "$out/package.json"
    # The entry's import resolves from the folder it sits in, so the
    # dependency tree ships beside it.
    cp -r ${nodeModules}/node_modules "$out/node_modules"
    # The skills are single-client now (the director ships for opencode
    # only): a leftover client marker would load as literal skill prose.
    if grep -rq "@clientBlock@" "$out/skills"; then
      echo "director skills carry an unspliced @clientBlock@ marker" >&2
      exit 1
    fi
  ''
