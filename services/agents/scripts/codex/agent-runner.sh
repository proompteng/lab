#!/usr/bin/env bash
agent_runner_exec() {
  local pid="$1"
  shift
  if [ "$pid" -eq 1 ]; then
    exec @tini@ -- @bun@ @entrypoint@ "$@"
  fi
  exec @bun@ @entrypoint@ "$@"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  agent_runner_exec "$$" "$@"
fi
