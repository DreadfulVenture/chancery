# The mail-watcher daemon (PRJ-540): the watcher product's standalone
# daemon half. The session-side plugin half ships from the sibling
# plugin-package.nix — the artifact a deployment names in its OpenCode
# `plugins` — so the two halves rebuild independently; the watcher
# product owns both. bin/watcher-daemon wraps the daemon entry
# (lib/mail-watcher/bin/watcher-daemon.ts) with the pinned nodejs, so
# ExecStart needs no PATH; the deployment's secrets file feeds the
# daemon unit's environment (the source tokens), never the plugin's.
#
# The package dir is the standard shape: the modules at the package root
# beside this file (the daemon's under daemon/), the manifests at the
# package root, the tests in tests/. Nothing here but the runtime
# modules is an input to the derivation, so the lock stays untouched and
# there is no standalone-build wrapper — the root flake's mail-watcher
# attribute calls this file directly. The runtime set is every .ts/.js
# module, taken as a set: the next source module needs no edit here (an
# explicit per-file copy list was the failure mode: kernel.ts shipped as
# a missing import, and the loads check caught it).
#
# The mail-envelope boundary: the source adapters import mailEnvelope
# from the director package (coordinate/director's module family) across
# the deployed layout. One mail-leg definition for the family, never a fork —
# the derivation materializes that package's modules verbatim at the
# relative spot the import resolves to ($out/coordinate/director/),
# rebuilt from the director package's source on every build, so there is
# exactly one source of truth and no hand-maintained copy (see NOTICE.md).
#
# The entry's projection imports drizzle-orm and zod, resolved from
# lib/node_modules: the same two pins the package.json carries
# (package-lock.json), built with the importNpmLock precedent the zenigata
# package follows.
{
  lib,
  importNpmLock,
  nodejs_24,
  runCommand,
}:

let
  watcherSrc = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package.json
      ./package-lock.json
    ];
  };
  # The two manifests are read explicitly from the unfiltered input tree:
  # buildNodeModules' overridable defaults read them through the fileset
  # watcherSrc, whose content-addressed path materializes nothing under a
  # read-only --no-build evaluation. npmRoot stays watcherSrc for the
  # build-time hook.
  nodeModules = importNpmLock.buildNodeModules {
    npmRoot = watcherSrc;
    package = lib.importJSON ./package.json;
    packageLock = lib.importJSON ./package-lock.json;
    nodejs = nodejs_24;
  };
  # The runtime modules: every .ts/.js file of the package, never the
  # tests (they carry their own fixture fakes) or the packaging files,
  # plus the projection's migration chain the opens run (projection.ts
  # and watch-store.ts resolve migrations/ from their own module urls —
  # one chain, the projection's). The drizzle config is dev-time only:
  # it generates the chain, the runtime never reads it.
  watcherRuntime = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      (lib.fileset.difference (lib.fileset.difference (lib.fileset.fileFilter (
        file: file.hasExt "ts" || file.hasExt "js"
      ) ./.) ./tests) (lib.fileset.maybeMissing ./drizzle.config.ts))
      ./forgejo/projection/migrations
    ];
  };
  # The director module family (PRJ-582): the entry imports its sibling
  # modules beside it, so the whole set rides where the single module
  # used to — one source of truth, no hand-maintained copy (see
  # NOTICE.md).
  directorModules = lib.fileset.toSource {
    root = ../../coordinate/director;
    fileset = lib.fileset.difference (lib.fileset.fileFilter (
      file: file.hasExt "ts"
    ) ../../coordinate/director) (../../coordinate/director + "/tests");
  };
in

runCommand "mail-watcher"
  {
    meta = {
      description = "mail-watcher: the standalone watcher daemon (the watcher product's daemon half)";
      platforms = lib.platforms.all;
    };
  }
  ''
    mkdir -p "$out/lib/mail-watcher" "$out/coordinate/director" "$out/bin"
    cp -r ${watcherRuntime}/. "$out/lib/mail-watcher/"
    cp -r ${directorModules}/. "$out/coordinate/director/"
    # buildNodeModules lands the tree at <out>/node_modules.
    cp -r ${nodeModules}/node_modules "$out/lib/node_modules"
    # The materialized director module imports zod too, and node resolves
    # its imports upward from coordinate/director/ — so the same
    # dependency tree (the watcher's lockfile pins the same zod) also
    # lands at <out>/node_modules, where that upward walk finds it.
    cp -r ${nodeModules}/node_modules "$out/node_modules"
    # The daemon's bin, wrapped with the pinned nodejs: ExecStart needs
    # no PATH, the forgejo-adapter's rule.
    cat > "$out/bin/watcher-daemon" <<EOF
    #!/bin/sh
    exec ${nodejs_24}/bin/node "$out/lib/mail-watcher/bin/watcher-daemon.ts" "\$@"
    EOF
    chmod +x "$out/bin/watcher-daemon"
  ''
