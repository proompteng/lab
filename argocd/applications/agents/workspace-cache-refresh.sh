#!/usr/bin/env bash
set -euo pipefail
umask 022

root="${1:?workspace cache directory is required}"
repository=https://github.com/proompteng/lab.git
mirror="$root/git/proompteng/lab.git"
bun_cache="$root/bun-cache"
ox_tools="$root/ox-tools"
uv_torch_cpu="$root/uv-torch-cpu"
worktree="$root/.bun-worktree"
ox_tmp="$root/.ox-tmp"
uv_tmp="$root/.uv-tmp"

github_auth="Authorization: Basic $(printf 'x-access-token:%s' "${GITHUB_TOKEN:?github-token is required}" | base64 | tr -d '\n')"
trap 'rm -rf -- "$worktree" "$ox_tmp" "$uv_tmp"' EXIT

# One writer per node. Alternate between two slots so interruptions cannot change the
# published snapshot and in-flight readers can finish on the previous one.
inactive_slot() {
  local live="$1"
  if [[ $(readlink "$live") == "${live##*/}.0" ]]; then
    printf '%s.1\n' "$live"
  else
    printf '%s.0\n' "$live"
  fi
}

publish() {
  local staged="$1" live="$2"
  ln -sfn "${staged##*/}" "$live.next"
  # Rename the link itself in place instead of following the live symlink into its directory.
  bun -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$live.next" "$live"
}

git_cache() {
  # Scope HTTP auth to the upstream without writing credentials to the mirror config.
  WORKSPACE_CACHE_GIT_AUTH="$github_auth" git \
    "--config-env=http.$repository.extraHeader=WORKSPACE_CACHE_GIT_AUTH" \
    -c pack.threads=1 -c pack.windowMemory=128m -c maintenance.autoDetach=false -c gc.autoDetach=false "$@"
}

mkdir -p "$(dirname "$mirror")"
staged_mirror=$(inactive_slot "$mirror")
rm -rf -- "$staged_mirror"
if [[ -f "$mirror/.refreshed" ]]; then
  # The local clone hardlinks immutable objects, but keeps its own refs and config.
  git_cache clone --mirror --local "$mirror" "$staged_mirror"
  git_cache -C "$staged_mirror" remote set-url origin "$repository"
  git_cache -C "$staged_mirror" fetch --atomic --prune origin
else
  git_cache clone --mirror "$repository" "$staged_mirror"
fi
revision=$(git_cache -C "$staged_mirror" rev-parse --verify 'refs/heads/main^{commit}')
touch "$staged_mirror/.refreshed"
publish "$staged_mirror" "$mirror"

# Prewarm only the first-turn context retrieval closure, not the entire monorepo.
lock=$(git_cache -C "$mirror" rev-parse --verify "$revision:bun.lock")
bun_version=$(bun --version)
key="$bun_version $lock"
rm -rf -- "$worktree"
if [[ ! -f "$bun_cache/.key" || $(cat "$bun_cache/.key") != "$key" ]]; then
  staged_bun=$(inactive_slot "$bun_cache")
  rm -rf -- "$staged_bun"
  mkdir -p "$staged_bun" "$worktree"
  git_cache -C "$mirror" ls-tree -r -z --name-only "$revision" > "$worktree/paths"
  inputs=()
  while IFS= read -r -d '' path; do
    case "$path" in
      bun.lock | package.json | */package.json | bunfig.toml | .npmrc | patches/*) inputs+=("$path") ;;
    esac
  done < "$worktree/paths"
  git_cache -C "$mirror" archive "$revision" -- "${inputs[@]}" | tar -x -C "$worktree"
  (
    cd "$worktree"
    env -u GITHUB_TOKEN BUN_INSTALL_CACHE_DIR="$staged_bun" \
      bun install --frozen-lockfile --prefer-offline --ignore-scripts --production --omit=peer --filter memories
  )
  printf '%s\n' "$key" > "$staged_bun/.key"
  publish "$staged_bun" "$bun_cache"
fi

if [[ "${WORKSPACE_CACHE_SKIP_EXTRAS:-0}" == "1" ]]; then
  exit 0
fi

# Best-effort extra caches run after git and bun-cache publish so registry/PyPI
# outages never block or corrupt core workspace startup. Use explicit set +e
# around subshells so errexit stays active inside each subshell.
set +e
(
  set -euo pipefail
  ox_versions=$(
    git_cache -C "$mirror" show "$revision:bun.lock" | bun -e '
      const text = await Bun.stdin.text()
      const oxfmt = /"oxfmt":\s*\[\s*"oxfmt@([^"]+)"/.exec(text)?.[1] ?? ""
      const oxlint = /"oxlint":\s*\[\s*"oxlint@([^"]+)"/.exec(text)?.[1] ?? ""
      if (oxfmt && oxlint) console.log(oxfmt, oxlint)
    '
  )
  if [[ -n "$ox_versions" ]]; then
    read -r oxfmt_ver oxlint_ver <<< "$ox_versions"
    ox_key="$oxfmt_ver $oxlint_ver"
    if [[ ! -f "$ox_tools/.key" || $(cat "$ox_tools/.key") != "$ox_key" ]]; then
      staged_ox=$(inactive_slot "$ox_tools")
      rm -rf -- "$staged_ox" "$ox_tmp"
      mkdir -p "$staged_ox" "$root/.ox-bun-cache" "$ox_tmp"
      printf '{"name":"agents-ox-tools","private":true,"dependencies":{"oxfmt":"%s","oxlint":"%s"}}\n' \
        "$oxfmt_ver" "$oxlint_ver" > "$staged_ox/package.json"
      (
        cd "$staged_ox"
        env -u GITHUB_TOKEN BUN_INSTALL_CACHE_DIR="$root/.ox-bun-cache" TMPDIR="$ox_tmp" \
          bun install --ignore-scripts --no-save --backend=copyfile
      )
      "$staged_ox/node_modules/.bin/oxfmt" --version >/dev/null
      "$staged_ox/node_modules/.bin/oxlint" --version >/dev/null
      printf '%s\n' "$ox_key" > "$staged_ox/.key"
      publish "$staged_ox" "$ox_tools"
    fi
  fi
)
ox_rc=$?
set -e
if ((ox_rc != 0)); then
  echo "[workspace-cache] warning: ox-tools refresh failed (exit $ox_rc)" >&2
fi

set +e
(
  set -euo pipefail
  if git_cache -C "$mirror" cat-file -e "$revision:services/bayn/research/uv.lock" 2>/dev/null &&
    command -v python3 >/dev/null 2>&1 &&
    command -v uv >/dev/null 2>&1; then
    torch_meta=$(
      git_cache -C "$mirror" show "$revision:services/bayn/research/uv.lock" | python3 -c '
import sys, tomllib
data = tomllib.loads(sys.stdin.read())
pkgs = [p["version"] for p in data.get("package", []) if p.get("name") == "torch" and isinstance(p.get("version"), str)]
if pkgs:
    print(f"{sys.version_info.major}.{sys.version_info.minor} {pkgs[0]}")
'
    )
    if [[ -n "$torch_meta" ]]; then
      read -r py_abi torch_ver <<< "$torch_meta"
      torch_key="$py_abi $torch_ver cpu"
      torch_slug="py${py_abi}-${torch_ver}-cpu"
      torch_store="$root/uv-torch-cpu-versions"
      torch_target="uv-torch-cpu-versions/$torch_slug"
      if [[ "$torch_slug" =~ ^[A-Za-z0-9._-]+$ ]]; then
        version_dir="$torch_store/$torch_slug"
        staging_dir="$torch_store/.${torch_slug}.staging"
        mkdir -p "$torch_store"
        if [[ ! -f "$version_dir/.key" || $(cat "$version_dir/.key") != "$torch_key" ]]; then
          rm -rf -- "$staging_dir" "$uv_tmp"
          mkdir -p "$staging_dir/site-packages" "$root/.uv-cache" "$uv_tmp"
          env -u GITHUB_TOKEN \
            UV_CACHE_DIR="$root/.uv-cache" \
            TMPDIR="$uv_tmp" \
            UV_CONCURRENT_DOWNLOADS=2 \
            UV_CONCURRENT_INSTALLS=2 \
            uv pip install \
              --target "$staging_dir/site-packages" \
              --python "$(command -v python3)" \
              --index-url https://download.pytorch.org/whl/cpu \
              --extra-index-url https://pypi.org/simple \
              --index-strategy unsafe-best-match \
              "torch==${torch_ver}+cpu"
          PYTHONPATH="$staging_dir/site-packages" python3 -c \
            "import torch; assert not torch.cuda.is_available(); assert torch.__version__.startswith('${torch_ver}')"
          printf '%s\n' "$torch_key" > "$staging_dir/.key"
          rm -rf -- "$version_dir"
          mv "$staging_dir" "$version_dir"
        fi
        previous_target=$(readlink "$uv_torch_cpu" 2>/dev/null || true)
        if [[ "$previous_target" != "$torch_target" ]]; then
          # Start the grace period at retirement, even if the version has been live for days.
          if [[ "$previous_target" =~ ^uv-torch-cpu-versions/py[A-Za-z0-9._-]+-cpu$ &&
            -d "$root/$previous_target" ]]; then
            touch -m -- "$root/$previous_target"
          fi
          ln -sfn "$torch_target" "$uv_torch_cpu.next"
          bun -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$uv_torch_cpu.next" "$uv_torch_cpu"
        fi
        # Retain non-live versioned directories for at least 24h so active Python processes never lose imports.
        find "$torch_store" -mindepth 1 -maxdepth 1 -type d ! -name "$torch_slug" -mmin +1440 -exec rm -rf -- {} +
      fi
    fi
  fi
)
torch_rc=$?
set -e
if ((torch_rc != 0)); then
  echo "[workspace-cache] warning: uv-torch-cpu refresh failed (exit $torch_rc)" >&2
fi
