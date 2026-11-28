# The Linear adapter package (PRJ-577): the Linear implementation of the
# director plugin's ticket_resolve contract, shipped as a flat scanned-file
# plugin the deployment's OpenCode loads from its scanned plugins directory
# (the reminder plugins' artifact shape). The director's home-manager module
# links this file beside the director folder when its ticketResolver option
# is on, so the injection rides the director's own install.
{
  lib,
  runCommand,
}:

runCommand "linear-adapter"
  {
    meta = {
      description = "Linear ticket resolver plugin for OpenCode (the director's ticket_resolve contract)";
      platforms = lib.platforms.all;
    };
  }
  ''
    mkdir -p "$out/share/opencode/plugins"
    install -m 0644 ${./linear-adapter.ts} "$out/share/opencode/plugins/linear-adapter.ts"
  ''
