#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${SERVICE_DIR}"

configs=("pyrightconfig.json")
while IFS= read -r cfg; do
  if [[ "${cfg}" != "pyrightconfig.json" ]]; then
    configs+=("${cfg}")
  fi
done < <(find . -maxdepth 1 -name 'pyrightconfig*.json' -printf '%f\n' 2>/dev/null || ls -1 pyrightconfig*.json | sort)

for cfg in "${configs[@]}"; do
  echo "Running pyright --project ${cfg}"
  uv run --frozen pyright --project "${cfg}"
done
