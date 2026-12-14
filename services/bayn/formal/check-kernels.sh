#!/usr/bin/env bash
set -euo pipefail

# Lake 4.35.0's runKernels runs the five bundled --paranoid kernels serially,
# then the default kernel. Re-audit bundledKernels and runExternalKernel on upgrades.
if [[ "$(cat lean-toolchain)" != 'leanprover/lean4:v4.35.0' ]]; then
  echo 'Review the parallel checker commands against the new Lake.CLI.Check before upgrading.' >&2
  exit 1
fi
lean_prefix="$(lean --print-prefix)"
export_file="${1:?expected the complete Bayn proof export}"
config="$(mktemp)"
pids=()
names=()
status=0
trap '
  if (( ${#pids[@]} )); then
    kill "${pids[@]}" 2>/dev/null || true
    wait "${pids[@]}" 2>/dev/null || true
  fi
  rm -f -- "$config"
' EXIT
trap 'exit 1' INT TERM

cat > "$config" <<'JSON'
{
  "use_stdin": false,
  "export_file_path": "/tmp/bayn.ndjson",
  "permitted_axioms": ["propext", "Classical.choice", "Quot.sound"],
  "unpermitted_axiom_hard_error": false,
  "num_threads": 4,
  "nat_extension": true,
  "string_extension": true
}
JSON

launch() {
  names+=("$1")
  echo "Running $1"
  shift
  "$@" &
  pids+=("$!")
}
start() {
  local kernel="$1"
  shift
  launch "$kernel" bwrap --ro-bind / / --tmpfs /home --tmpfs /root --tmpfs /run --tmpfs /var --tmpfs /tmp \
    --dir /tmp/home --dev /dev --proc /proc --clearenv \
    --ro-bind "$lean_prefix" "$lean_prefix" \
    --ro-bind "$export_file" /tmp/bayn.ndjson --ro-bind "$config" /tmp/nanoda.json \
    --setenv LEAN_ABORT_ON_PANIC 1 --setenv HOME /tmp/home \
    --unshare-all --die-with-parent --new-session --chdir /tmp -- "$lean_prefix/bin/$kernel" "$@"
}
join() {
  local index
  for index in "${!pids[@]}"; do
    if ! wait "${pids[index]}"; then
      echo "${names[index]} failed" >&2
      status=1
    fi
  done
  echo "Finished ${names[*]} in ${SECONDS}s"
  SECONDS=0
  pids=()
  names=()
}

# Bound peak memory to three checkers alongside conformance. Lake itself still
# runs the default kernel and parses the entire export for its axiom allowlist.
launch 'Lean default + axiom check' "$lean_prefix/bin/lake" check --from-export "$export_file"
start leanchecker-paranoid --silent --from-export /tmp/bayn.ndjson
start lean4lean --import /tmp/bayn.ndjson
join

start nanoda_bin /tmp/nanoda.json
start con-leche /tmp/bayn.ndjson
start con-ron /tmp/bayn.ndjson
join
exit "$status"
