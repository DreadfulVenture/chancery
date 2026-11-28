# The repo's custom pre-commit hook checks as exported flake packages
# (PRJ-583), mirroring the house shared-hooks module's definitions. The
# script logic lives in the .sh files beside this module — the extension
# the script-must-have-extension rule itself demands — and this module
# only installs them; the pre-commit hook entries reference these
# packages' bins, so a change to a script is one edit instead of a
# hand-copy.
{
  writeShellApplication,
}:

{
  forbid-binary = writeShellApplication {
    name = "forbid-binary";
    text = builtins.readFile ./pre-commit-hooks/forbid-binary.sh;
  };

  script-must-have-extension = writeShellApplication {
    name = "script-must-have-extension";
    text = builtins.readFile ./pre-commit-hooks/script-must-have-extension.sh;
  };

  script-must-not-have-extension = writeShellApplication {
    name = "script-must-not-have-extension";
    text = builtins.readFile ./pre-commit-hooks/script-must-not-have-extension.sh;
  };
}
