#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
lean_prefix="$(lean --print-prefix)"
cd "$project_dir"
if [[ $# -gt 0 ]]; then
  if [[ "$1" != '--' || $# -lt 2 ]]; then
    echo 'Usage: bash check.sh [-- <command> [args...]]' >&2
    exit 2
  fi
  shift
fi
mkdir -p .lake
export_file="$(mktemp "$project_dir/.lake/bayn-export.XXXXXX")"
sources_file="$(mktemp "$project_dir/.lake/bayn-sources.XXXXXX")"
conformance_log="$(mktemp "$project_dir/.lake/bayn-conformance.XXXXXX")"
scope_file="$project_dir/.lake/bayn-proof-scope.json"
conformance_pid=''
# shellcheck disable=SC2329
cleanup() {
  if [[ -n "$conformance_pid" ]] && kill -0 "$conformance_pid" 2>/dev/null; then
    kill "$conformance_pid" 2>/dev/null || true
    wait "$conformance_pid" 2>/dev/null || true
  fi
  rm -f -- "$export_file" "$sources_file" "$conformance_log"
}
trap cleanup EXIT
rm -f -- "$scope_file"

# Every tracked model module is a root, including modules with namespaces outside Bayn.
# Export.lean is the exporter driver itself, not part of the model being checked.
git ls-files -z -- '*.lean' ':!:Export.lean' > "$sources_file"
modules=()
targets=()
while IFS= read -r -d '' source; do
  module="${source%.lean}"
  module="${module//\//.}"
  modules+=("$module")
  targets+=("+$module")
done < "$sources_file"
if [[ ${#modules[@]} -eq 0 ]]; then
  echo 'No tracked Lean model modules to verify.' >&2
  exit 1
fi

# Keep the export on disk: the pinned Lake stdout task can stall on a full pipe.
# Match its build/export isolation and retain all six sandboxed checker passes.
sandbox=(
  --ro-bind / /
  --tmpfs /home --tmpfs /root --tmpfs /run --tmpfs /var --tmpfs /tmp
  --dir /tmp/home --dev /dev --proc /proc --clearenv
  --ro-bind "$project_dir" "$project_dir"
  --ro-bind "$lean_prefix" "$lean_prefix"
  --bind "$project_dir/.lake" "$project_dir/.lake"
  --setenv PATH "$lean_prefix/bin:$PATH"
  --setenv HOME /tmp/home
  --setenv LEAN_ABORT_ON_PANIC 1
  --unshare-all --die-with-parent --new-session --chdir "$project_dir"
)
# Build the executable and every owned module inside the read-only source and toolchain sandbox.
# shellcheck disable=SC2016
bwrap "${sandbox[@]}" -- bash -euc '
  lean_prefix="$1"
  shift
  for path in "$PWD" "$lean_prefix"; do
    options="$(findmnt --noheadings --output VFS-OPTIONS --target "$path")"
    if [[ ",$options," != *,ro,* ]]; then
      echo "Formal build sandbox requires a read-only mount for $path." >&2
      exit 1
    fi
  done
  exec "$lean_prefix/bin/lake" -q build bayn-model "$@"
' bash "$lean_prefix" "${targets[@]}"
bwrap "${sandbox[@]}" -- "$lean_prefix/bin/lake" env lean --run Export.lean "$scope_file" "${modules[@]}" > "$export_file"

if [[ $# -eq 0 ]]; then
  "$lean_prefix/bin/lake" check --from-export "$export_file" --paranoid
  exit 0
fi

# Both bayn-model and bayn-proof-scope.json are read-only once Export.lean completes;
# run conformance tests alongside the six sequential kernel passes and fail if either fails.
"$@" >"$conformance_log" 2>&1 &
conformance_pid=$!

set +e
"$lean_prefix/bin/lake" check --from-export "$export_file" --paranoid
check_status=$?
wait "$conformance_pid"
conformance_status=$?
conformance_pid=''
set -e

cat "$conformance_log"
if [[ $check_status -ne 0 ]]; then
  exit "$check_status"
fi
exit "$conformance_status"
