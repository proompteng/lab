#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

export HOME=/mnt/server
mkdir -p "$HOME/data" "$HOME/mods" "$HOME/saves"

if ! command -v xz >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update && apt-get install -y --no-install-recommends xz-utils
fi

resolve_factorio_version() {
  local requested=${1:-stable}
  local releases_url=${FACTORIO_RELEASES_URL:-https://factorio.com/api/latest-releases}
  if [[ "$requested" =~ ^[0-9]+(\.[0-9]+){1,3}$ ]]; then
    printf '%s\n' "$requested"
    return 0
  fi
  local channel
  case "$requested" in
    stable|latest) channel=stable ;;
    experimental) channel=experimental ;;
    *)
      printf 'Unsupported FACTORIO_VERSION: %s\n' "$requested" >&2
      return 64
      ;;
  esac
  local json version
  json=$(curl --fail --silent --show-error --location --retry 3 "$releases_url")
  version=$(printf '%s' "$json" | tr -d '\r\n ' | sed -n "s/.*\"${channel}\":{[^}]*\"headless\":\"\\([0-9][0-9.]*\\)\".*/\\1/p")
  if [[ ! "$version" =~ ^[0-9]+(\.[0-9]+){1,3}$ ]]; then
    printf 'Failed to resolve Factorio %s headless version from %s\n' "$channel" "$releases_url" >&2
    return 1
  fi
  printf '%s\n' "$version"
}

target_version=$(resolve_factorio_version "${FACTORIO_VERSION:-stable}")
archive=$(mktemp /tmp/factorio-headless.XXXXXX.tar.xz)
trap 'rm -f -- "$archive"' EXIT
download_base=${FACTORIO_DOWNLOAD_BASE:-https://factorio.com/get-download}
curl --fail --show-error --location --retry 3 \
  "${download_base}/${target_version}/headless/linux64" \
  --output "$archive"
tar -xJf "$archive" --strip-components=1 -C "$HOME"
rm -f -- "$archive"
test -x "$HOME/bin/x64/factorio"

# Provisioning embeds the reviewed launcher here; no mutable GitHub downloads.
__FACTORIO_LAUNCHER__
chmod 0755 "$HOME/start-factorio.sh"

write_new() {
  if [[ -s "$1" ]]; then cat > /dev/null; else cat > "$1"; fi
}

# Preserve configurations, credentials, mod list, and saves across reinstall/update.
if [[ ! -e "$HOME/data/map-gen-settings.json" && -f "$HOME/data/map-gen-settings.example.json" ]]; then
  cp "$HOME/data/map-gen-settings.example.json" "$HOME/data/map-gen-settings.json"
fi
if [[ ! -e "$HOME/data/map-settings.json" && -f "$HOME/data/map-settings.example.json" ]]; then
  cp "$HOME/data/map-settings.example.json" "$HOME/data/map-settings.json"
fi

password=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
write_new "$HOME/data/server-settings.json" <<EOF
{
  "name": "Galactic - Factorio Space Age",
  "description": "Private Factorio Space Age server on the Galactic tailnet",
  "tags": ["galactic", "space-age"],
  "max_players": 8,
  "visibility": {
    "public": false,
    "lan": true
  },
  "username": "",
  "password": "",
  "token": "",
  "game_password": "$password",
  "require_user_verification": true,
  "max_upload_in_kilobytes_per_second": 0,
  "max_upload_slots": 5,
  "minimum_latency_in_ticks": 0,
  "max_heartbeats_per_second": 60,
  "ignore_player_limit_for_returning_players": false,
  "allow_commands": "admins-only",
  "autosave_interval": 10,
  "autosave_slots": 10,
  "afk_autokick_interval": 0,
  "auto_pause": true,
  "auto_pause_when_players_connect": false,
  "only_admins_can_pause_the_game": true,
  "autosave_only_on_server": true,
  "non_blocking_saving": true,
  "minimum_segment_size": 25,
  "minimum_segment_size_peer_count": 20,
  "maximum_segment_size": 100,
  "maximum_segment_size_peer_count": 10
}
EOF
unset password

if [[ ! -e "$HOME/mods/mod-list.json" ]]; then
  mods=("base")
  for dlc in elevated-rails quality space-age; do
    if [[ -d "$HOME/data/$dlc" ]]; then
      mods+=("$dlc")
    fi
  done
  {
    printf '{\n  "mods": [\n'
    for i in "${!mods[@]}"; do
      comma=','
      if (( i + 1 == ${#mods[@]} )); then comma=''; fi
      printf '    {"name": "%s", "enabled": true}%s\n' "${mods[$i]}" "$comma"
    done
    printf '  ]\n}\n'
  } > "$HOME/mods/mod-list.json"
fi

save_name=${SAVE_NAME:-gamesave}
[[ "$save_name" =~ ^[a-zA-Z0-9_-]+$ ]] || exit 64
if [[ ! -f "$HOME/saves/${save_name}.zip" ]]; then
  "$HOME/bin/x64/factorio" \
    --mod-directory "$HOME/mods" \
    --create "$HOME/saves/${save_name}.zip" \
    --map-gen-settings "$HOME/data/map-gen-settings.json" \
    --map-settings "$HOME/data/map-settings.json"
fi

printf 'Factorio %s (Space Age) installed.\n' "$target_version"
