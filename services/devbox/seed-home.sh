#!/usr/bin/env bash
set -euo pipefail
source_home="${1:?}"
persistent_home="${2:?}"
# Never merge the image bundle into a separate personal pstack installation.
exclude=()
if [[ -e "$persistent_home/.codex/skills/pstack" ]]; then
  exclude+=(--exclude=/.codex/skills/pstack/ --exclude=/.local/share/pstack/p0/pin.json)
fi
rsync -a --ignore-existing "${exclude[@]}" "$source_home/" "$persistent_home/"
rsync -a --checksum --include='*.py' --exclude='*' "$source_home/.local/share/pstack/p0/" "$persistent_home/.local/share/pstack/p0/"
rsync -a "$source_home/.codex/packages/standalone/" "$persistent_home/.codex/packages/standalone/"
rsync -a "$source_home/.local/bin/" "$persistent_home/.local/bin/"
