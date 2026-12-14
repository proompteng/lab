#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if [[ $# -ne 0 ]]; then
  echo 'Usage: bun run --filter @proompteng/bayn verify:formal' >&2
  exit 2
fi
if [[ "$(uname -s)" != Linux ]]; then
  echo 'Formal verification requires Linux with bubblewrap. Run this command in a Linux VM or container.' >&2
  exit 1
fi
for tool in lean bun bwrap findmnt git; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Formal verification requires $tool on PATH." >&2
    exit 1
  fi
done

cd "$project_dir"
expected_version="$(cat lean-toolchain)"
expected_version="${expected_version#leanprover/lean4:v}"
case "$(lean --version)" in
  "Lean (version $expected_version,"*) ;;
  *)
    echo "Formal verification requires Lean $expected_version from lean-toolchain." >&2
    exit 1
    ;;
esac
export BAYN_FORMAL_EXECUTABLE="$project_dir/.lake/build/bin/bayn-model"
bash check.sh -- bun test "$project_dir/conformance/lean.test.ts" "$project_dir/conformance/export.test.ts" "$project_dir/conformance/economics.test.ts" "$project_dir/conformance/reliability.test.ts" "$project_dir/conformance/safety.test.ts" "$project_dir/conformance/reconciliation.test.ts" "$project_dir/conformance/sequential-confidence.test.ts" "$project_dir/conformance/compounding.test.ts"
