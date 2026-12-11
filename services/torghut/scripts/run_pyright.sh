#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${SERVICE_DIR}"

configs=("pyrightconfig.json")
for cfg in pyrightconfig*.json; do
  if [[ -f "${cfg}" && "${cfg}" != "pyrightconfig.json" ]]; then
    configs+=("${cfg}")
  fi
done

for cfg in "${configs[@]}"; do
  echo "Running pyright --project ${cfg}"
  uv run --frozen pyright --project "${cfg}"
done
