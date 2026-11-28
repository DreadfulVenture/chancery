# shellcheck shell=bash
# Pins the dialect for the tree-level shellcheck pass; the installed
# copy gets writeShellApplication's bash shebang.
status=0
for file in "$@"; do
  echo "Binary file detected: $file" >&2
  status=1
done
exit "$status"
