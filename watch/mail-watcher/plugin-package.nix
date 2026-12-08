# The mail-watcher's session-side plugin (PRJ-540): the credential-free
# half that runs inside opencode sessions — the watcher tool family
# proxying to the watcher daemon over its local route. OpenCode hands
# options only to a plugin its config names, and a configured plugin
# path must be a directory, so the plugin ships here as a configured
# directory plugin rather than among the scanned files in
# memory-store-plugin.
#
# The artifact is the opencode plugin folder itself, shaped like the
# director and linear-adapter packages: a package.json with a name and
# exports at the output root, so a deployment adds the folder's store
# path to its opencode config's plugins list and the runtime resolves
# the entry through the exports. One deliberate deviation from those
# two: the entry module rides at its source depth (lib/mail-watcher/)
# instead of the output root, because the family's cross-package import
# (forgejo-mail.ts's ../../coordinate/director/director.ts, the
# mail-envelope boundary) is fixed-depth — the layout mirrors the
# source tree so the import resolves inside the output root.
#
# The mail-envelope boundary: the source adapters import mailEnvelope
# from the director package (coordinate/director's module family) across
# the deployed layout. One mail-leg definition for the family, never a
# fork — the derivation materializes that package's modules verbatim at
# the relative spot the import resolves to ($out/coordinate/director/),
# rebuilt from the director package's source on every build, so there is
# exactly one source of truth and no hand-maintained copy (see
# NOTICE.md).
#
# The fileset is the entry's import closure, listed explicitly: the
# plugin is the credential-free half, and carrying the daemon's source
# adapters (the forge, slack, pagerduty, and linear readers) would blur
# the boundary the split draws. A module the closure gains later is
# added here; the loads check turns a forgotten one into a build
# failure, the same enforcement that caught kernel.ts as a missing
# import.
#
# The dependency tree lands at <out>/lib/node_modules, where the watcher
# modules' upward walk finds it, and <out>/node_modules, where the
# materialized director module's walk finds it — the same two
# placements the daemon derivation uses.
{
  lib,
  importNpmLock,
  nodejs_24,
  runCommand,
  writeText,
}:

let
  packageJson = writeText "mail-watcher-plugin-package.json" (
    builtins.toJSON {
      name = "opencode-mail-watcher-plugin";
      private = true;
      type = "module";
      engines = {
        node = ">=24";
      };
      exports = {
        "." = "./lib/mail-watcher/index.ts";
      };
    }
  );
  # The two manifests are read explicitly from the unfiltered input
  # tree (the daemon package's comment carries the why): the content-
  # addressed source path materializes nothing under a read-only
  # --no-build evaluation.
  watcherSrc = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package.json
      ./package-lock.json
    ];
  };
  nodeModules = importNpmLock.buildNodeModules {
    npmRoot = watcherSrc;
    package = lib.importJSON ./package.json;
    packageLock = lib.importJSON ./package-lock.json;
    nodejs = nodejs_24;
  };
  # The entry's import closure (the traced set): the plugin entry, its
  # glue (composer, route client, tools), the kernel family (contract,
  # registration and wait arms, stamps) with the block contract the
  # composer reads, and the forgejo wait/parse/mail/webhook legs the
  # tools' WAIT_REVIEW_KIND rides. The daemon-side readers live outside
  # it by design.
  pluginModules = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./index.ts
      ./composer.ts
      ./route-client.ts
      ./tools.ts
      ./kernel/kernel.ts
      ./kernel/access.ts
      ./kernel/contract.ts
      ./kernel/wait.ts
      ./kernel/stamps.ts
      ./kernel/block.ts
      ./kernel/registry.ts
      ./kernel/lane.ts
      ./kernel/terminal.ts
      ./kernel/watch-store.ts
      ./forgejo/wait.ts
      ./forgejo/parse.ts
      ./forgejo/mail.ts
      ./forgejo/webhook.ts
      ./forgejo/projection/schema.ts
      ./forgejo/projection/migrations
    ];
  };
  # The director module family (PRJ-582): the same set the daemon
  # derivation materializes — one source of truth, no hand-maintained
  # copy (see NOTICE.md).
  directorModules = lib.fileset.toSource {
    root = ../../coordinate/director;
    fileset = lib.fileset.difference (lib.fileset.fileFilter (
      file: file.hasExt "ts"
    ) ../../coordinate/director) (../../coordinate/director + "/tests");
  };
in

runCommand "mail-watcher-plugin"
  {
    meta = {
      description = "mail-watcher's session-side OpenCode plugin (the watcher tool family, proxying to the watcher daemon)";
      platforms = lib.platforms.all;
    };
  }
  ''
    mkdir -p "$out/lib/mail-watcher" "$out/coordinate/director"
    cp -r ${pluginModules}/. "$out/lib/mail-watcher/"
    cp -r ${directorModules}/. "$out/coordinate/director/"
    # buildNodeModules lands the tree at <out>/node_modules.
    cp -r ${nodeModules}/node_modules "$out/lib/node_modules"
    # The materialized director module imports zod too, and node resolves
    # its imports upward from coordinate/director/ — so the same
    # dependency tree (the watcher's lockfile pins the same zod) also
    # lands at <out>/node_modules, where that upward walk finds it.
    cp -r ${nodeModules}/node_modules "$out/node_modules"
    # The manifest that makes the output root the resolving plugin
    # folder: the runtime reads the name and exports from it and loads
    # the entry through them.
    cat ${packageJson} > "$out/package.json"
  ''
