#!/bin/sh
# Read-only verification. All temporary source, model and solver output stays here.
set -eu
here=$(CDPATH='' cd "$(dirname "$0")" && pwd)
service=${1:-"$here/.."}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/aranzal-proof.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/crate"
cp "$service/Cargo.lock" "$service/Cargo.toml" "$tmp/crate/"
cp -R "$service/src" "$tmp/crate/"
mkdir -p "$tmp/crate/src/bin"
cp "$here/fixtures.rs" "$tmp/crate/src/bin/proof_fixtures.rs"
cp "$here/Execution.lean" "$here/Bridge.lean" "$here/check.py" "$tmp/"
cd "$tmp"
export LEAN_PATH="$tmp" CARGO_TARGET_DIR="$tmp/target" PYTHONDONTWRITEBYTECODE=1
python3 check.py
lean -DwarningAsError=true -o Execution.olean Execution.lean
{
    echo "import Execution"
    awk '/^theorem / {print "#print axioms Aranzal." $2}' Execution.lean
} > Audit.lean
lean -DwarningAsError=true Audit.lean > audit.log || { cat audit.log; exit 1; }
cargo run --offline --locked -j 1 --quiet --manifest-path crate/Cargo.toml --bin proof_fixtures > fills.json
lean -DwarningAsError=true --run Bridge.lean > traces.log || { cat traces.log; exit 1; }
cat audit.log traces.log
if grep -Eq 'sorryAx|ofReduceBool|native_decide' audit.log traces.log; then exit 1; fi
