#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
command="entry-timing-export"
help="$(node "$repo_root/services/bayn/dist/research/$command.js" --help)"
if [[ "$help" != "Usage: node dist/research/$command.js "* || "$help" == *$'\n'* ]]; then
  printf 'Expected only %s help, received:\n%s\n' "$command" "$help" >&2
  exit 1
fi
