#!/usr/bin/env bash
set -euo pipefail

: "${AGENTS_SHELL_CHECKOUT_PATH:?set the absolute checkout path}"
: "${AGENTS_SHELL_ORIGIN:?set the checkout origin}"
export HOME="${HOME:-${AGENTS_SHELL_WORKSPACE_ROOT:-/workspace}/.agents-shell/home}"
mkdir -p "${HOME}"

if [[ -n "${AGENTS_SHELL_GIT_USER_NAME:-}" && -z "${AGENTS_SHELL_GIT_USER_EMAIL:-}" ||
      -z "${AGENTS_SHELL_GIT_USER_NAME:-}" && -n "${AGENTS_SHELL_GIT_USER_EMAIL:-}" ]]; then
  echo "set both AGENTS_SHELL_GIT_USER_NAME and AGENTS_SHELL_GIT_USER_EMAIL or neither" >&2
  exit 1
fi
checkout="${AGENTS_SHELL_CHECKOUT_PATH}"
git config --global --replace-all safe.directory "${checkout}"
if [[ ! -d "${checkout}/.git" || -L "${checkout}/.git" || -L "${checkout}" ]] ||
   ! git -C "${checkout}" rev-parse --verify 'HEAD^{commit}' >/dev/null ||
   [[ "$(git -C "${checkout}" remote get-url --all origin)" != "${AGENTS_SHELL_ORIGIN}" ||
      "$(git -C "${checkout}" remote get-url --push --all origin)" != "${AGENTS_SHELL_ORIGIN}" ]]; then
  echo "expected a prepared checkout with the configured Git origin at ${checkout}" >&2
  exit 1
fi
git config --global user.useConfigOnly true
for scope in --global --local; do
  git -C "${checkout}" config "${scope}" --replace-all user.name "${AGENTS_SHELL_GIT_USER_NAME:-}"
  git -C "${checkout}" config "${scope}" --replace-all user.email "${AGENTS_SHELL_GIT_USER_EMAIL:-}"
done
git config --global init.defaultBranch "${AGENTS_SHELL_REPO_BASE_BRANCH:-main}"

if [[ -n "${GITHUB_TOKEN:-}" && -z "${GH_TOKEN:-}" ]]; then
  export GH_TOKEN="${GITHUB_TOKEN}"
fi
if [[ -n "${GH_TOKEN:-}" && -z "${GITHUB_TOKEN:-}" ]]; then
  export GITHUB_TOKEN="${GH_TOKEN}"
fi
if [[ -n "${GH_TOKEN:-}" ]]; then
  gh auth setup-git --hostname github.com
fi

if [[ "${AGENTS_SHELL_INTEGRATIONS:-}" =~ (^|[[:space:],])kubernetes([[:space:],]|$) &&
      -z "${KUBECONFIG:-}" && ! -f "${HOME}/.kube/config" && -n "${KUBERNETES_SERVICE_HOST:-}" ]]; then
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
