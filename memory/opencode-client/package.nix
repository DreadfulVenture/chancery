# The OpenCode capture plugin as a real package: one plugin folder under
# share/opencode/plugins, linked whole into the scanned plugins directory.
# OpenCode loads every top-level .ts or .js file there as a plugin of its
# own, so the helper modules the entry imports must sit inside the folder,
# never beside it. The folder carries a package.json with a name and
# exports, so it loads like a published package with memory.ts, installed
# as index.ts, as the server part. The modules are taken as a set so the
# next helper needs no edit here; tests and the packaging files stay out.
# The client imports only node built-ins and its own siblings, so no
# node_modules ships. The other plugins are products of their own: the
# director (coordinate/director), the reminders (writs/plan-reminder,
# writs/discovery-reminder), and the mail-watcher (watch/mail-watcher, a
# directory plugin named in OpenCode config instead of scanned).
{
  lib,
  runCommand,
  writeText,
}:

let
  packageJson = writeText "memory-store-plugin-package.json" (
    builtins.toJSON {
      name = "memory-store-opencode-client";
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
  clientModules = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.difference (lib.fileset.fileFilter (file: file.hasExt "ts") ./.) ./tests;
  };
in

runCommand "memory-store-plugin"
  {
    meta = {
      description = "memory-store capture plugin for OpenCode";
      platforms = lib.platforms.all;
    };
  }
  ''
    plugin="$out/share/opencode/plugins/memory"
    mkdir -p "$plugin"
    cp -r ${clientModules}/. "$plugin/"
    mv "$plugin/memory.ts" "$plugin/index.ts"
    cat ${packageJson} > "$plugin/package.json"
  ''
