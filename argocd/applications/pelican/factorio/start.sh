#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root=$PWD
save_name=${SAVE_NAME:-gamesave}
server_port=${SERVER_PORT:-34197}
factorio_version=${FACTORIO_VERSION:-stable}
auto_update=${AUTO_UPDATE:-1}

[[ "$save_name" =~ ^[a-zA-Z0-9_-]+$ ]] || { printf 'Invalid SAVE_NAME: %s\n' "$save_name" >&2; exit 64; }
[[ "$server_port" =~ ^[0-9]+$ ]] || { printf 'Invalid SERVER_PORT: %s\n' "$server_port" >&2; exit 64; }
[[ "$factorio_version" =~ ^(stable|latest|experimental|[0-9]+(\.[0-9]+){1,3})$ ]] || {
  printf 'Invalid FACTORIO_VERSION: %s\n' "$factorio_version" >&2
  exit 64
}

resolve_factorio_version() {
  local requested=$1
  local releases_url=${FACTORIO_RELEASES_URL:-https://factorio.com/api/latest-releases}
  if [[ "$requested" =~ ^[0-9]+(\.[0-9]+){1,3}$ ]]; then
    printf '%s\n' "$requested"
    return 0
  fi
  local channel
  case "$requested" in
    stable|latest) channel=stable ;;
    experimental) channel=experimental ;;
    *) return 64 ;;
  esac
  local json version
  json=$(curl --fail --silent --show-error --location --max-time 20 "$releases_url") || return 1
  version=$(printf '%s' "$json" | tr -d '\r\n ' | sed -n "s/.*\"${channel}\":{[^}]*\"headless\":\"\\([0-9][0-9.]*\\)\".*/\\1/p")
  [[ "$version" =~ ^[0-9]+(\.[0-9]+){1,3}$ ]] || return 1
  printf '%s\n' "$version"
}

maybe_update() {
  [[ "$auto_update" == "1" ]] || return 0
  local target installed archive download_base
  if ! target=$(resolve_factorio_version "$factorio_version"); then
    printf 'Warning: could not check Factorio release version; starting installed build.\n' >&2
    return 0
  fi
  installed=""
  if [[ -x "$root/bin/x64/factorio" ]]; then
    installed=$("$root/bin/x64/factorio" --version 2>/dev/null | sed -n '1s/^Version: \([0-9][0-9.]*\).*/\1/p' || true)
  fi
  if [[ "$installed" == "$target" ]]; then
    printf 'Factorio %s is already up to date.\n' "$installed"
    return 0
  fi
  printf 'Updating Factorio (%s -> %s)...\n' "${installed:-none}" "$target"
  archive=$(mktemp /tmp/factorio-update.XXXXXX.tar.xz)
  download_base=${FACTORIO_DOWNLOAD_BASE:-https://factorio.com/get-download}
  if curl --fail --show-error --location --retry 3 "${download_base}/${target}/headless/linux64" --output "$archive"; then
    tar -xJf "$archive" --strip-components=1 -C "$root"
    rm -f -- "$archive"
    printf 'Updated Factorio to %s.\n' "$target"
  else
    rm -f -- "$archive"
    if [[ -x "$root/bin/x64/factorio" ]]; then
      printf 'Warning: download of Factorio %s failed; starting installed %s.\n' "$target" "${installed:-unknown}" >&2
    else
      printf 'Factorio binary missing and download failed.\n' >&2
      return 1
    fi
  fi
}

maybe_update

test -x "$root/bin/x64/factorio"
test -f "$root/data/server-settings.json"
mkdir -p "$root/saves" "$root/mods"

save_file="$root/saves/${save_name}.zip"
if [[ ! -f "$save_file" ]]; then
  "$root/bin/x64/factorio" \
    --mod-directory "$root/mods" \
    --create "$save_file" \
    --map-gen-settings "$root/data/map-gen-settings.json" \
    --map-settings "$root/data/map-settings.json"
fi

exec "$root/bin/x64/factorio" \
  --port "$server_port" \
  --bind 0.0.0.0 \
  --mod-directory "$root/mods" \
  --server-settings "$root/data/server-settings.json" \
  --start-server "$save_file"
