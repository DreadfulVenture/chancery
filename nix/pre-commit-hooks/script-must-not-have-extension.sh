# shellcheck shell=bash
# Pins the dialect for the tree-level shellcheck pass; the installed
# copy gets writeShellApplication's bash shebang.
status=0
for file in "$@"; do
  if [[ "$file" == *.sh ]]; then
    echo "Executable shell script should not have .sh extension: $file" >&2
    status=1
  fi
done
exit "$status"
