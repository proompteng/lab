#!/usr/bin/env bash
set -euo pipefail

root=$(git rev-parse --show-toplevel)
cd "$root"
source services/bayn/scripts/integration-fixtures.sh
results="${RUNNER_TEMP:-$directory}/bayn-streaming-integration/$run_id"
mkdir -p "$results"
run_required() {
  local budget=$1 file=$2 report
  report="$results/$(basename "$file").xml"
  timeout "$budget" bun test --no-orphans --reporter=junit --reporter-outfile="$report" "$root/$file"
  python3 "$root/services/bayn/scripts/verify-integration-results.py" "$report" "$root/$file"
}

start_postgres
start_restate "$restate_name"
run_required 120s services/bayn/src/restate/restate-broker-observations.integration.test.ts
run_required 120s services/bayn/src/restate/restate-entry-inference.integration.test.ts
run_required 60s services/bayn/src/restate/restate-jev-rehearsal.integration.test.ts
run_required 60s services/bayn/tools/multi-account-daily-sleeves/intraday-shadow/runtime.integration.test.ts
remove_owned "$restate_name"
remove_owned "$postgres_name"
unset BAYN_TEST_POSTGRES_URL

# Retirement replaces service definitions and intentionally leaves protected work unfinished.
start_restate "$retirement_name"
export BAYN_TEST_BROKER_POLL_RESTATE_ADMIN_URL="$BAYN_TEST_RESTATE_ADMIN_URL"
export BAYN_TEST_BROKER_POLL_RESTATE_INGRESS_URL="$BAYN_TEST_RESTATE_INGRESS_URL"
run_required 60s services/bayn/tools/operations/retire-broker-polls.integration.test.ts
remove_owned "$retirement_name"
unset BAYN_TEST_RESTATE_ADMIN_URL BAYN_TEST_RESTATE_INGRESS_URL
unset BAYN_TEST_BROKER_POLL_RESTATE_ADMIN_URL BAYN_TEST_BROKER_POLL_RESTATE_INGRESS_URL
