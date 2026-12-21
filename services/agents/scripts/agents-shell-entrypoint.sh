#!/usr/bin/env bash
set -euo pipefail

export HOME="${HOME:-/workspace/.agents-shell/home}"
mkdir -p "${HOME}" /workspace/.agents-shell

git config --global user.name "${AGENTS_SHELL_GIT_USER_NAME:-Greg Konush}"
git config --global user.email "${AGENTS_SHELL_GIT_USER_EMAIL:-12027037+gregkonush@users.noreply.github.com}"
git config --global --add safe.directory /workspace/lab
git config --global init.defaultBranch main

if [[ -n "${GITHUB_TOKEN:-}" && -z "${GH_TOKEN:-}" ]]; then
  export GH_TOKEN="${GITHUB_TOKEN}"
fi
if [[ -n "${GH_TOKEN:-}" && -z "${GITHUB_TOKEN:-}" ]]; then
  export GITHUB_TOKEN="${GH_TOKEN}"
fi
if [[ -n "${GH_TOKEN:-}" ]]; then
  gh auth setup-git --hostname github.com
fi

if [[ -z "${KUBECONFIG:-}" && ! -f "${HOME}/.kube/config" && -n "${KUBERNETES_SERVICE_HOST:-}" ]]; then
  # kubectl reads user.tokenFile. The server SDK must load the rotating mount
  # through its in-cluster provider, so keep this file out of its environment.
  export AGENTS_SHELL_CLI_KUBECONFIG=/tmp/agents-shell-kubeconfig
  KUBECONFIG="$AGENTS_SHELL_CLI_KUBECONFIG" bun ./scripts/configure-agents-shell-kubeconfig.ts
fi

./scripts/install-agents-shell-pstack.sh
if [[ ! -e "$HOME/.agents/skills/orx" && ! -L "$HOME/.agents/skills/orx" ]]; then
  mkdir -p "$HOME/.agents/skills"
  ln -s /share/openresearch/orx "$HOME/.agents/skills/orx"
fi

exec bun src/server/agents-shell-mcp.ts
