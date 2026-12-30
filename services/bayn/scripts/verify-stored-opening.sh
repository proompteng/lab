#!/usr/bin/env bash
set -euo pipefail

archive=${1:?Pass the downloaded opening-chart-study archive}
bayn=$(cd "$(dirname "$0")/.." && pwd)
read -r expected _ < "$bayn/tools/jev/opening-chart-study.sha256"
actual=$(shasum -a 256 < "$archive" | awk '{print $1}')
[[ "$actual" == "$expected" ]] || { echo 'BAYN opening archive checksum mismatch' >&2; exit 1; }
node -e 'if (process.version !== "v24.11.1" || process.versions.zlib !== "1.3.1") throw new Error("Use the Nix BAYN Node 24.11.1 with zlib 1.3.1 for production PNG hashes")'
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
tar -xzf "$archive" -C "$dir" sessions.jsonl receipts.jsonl report.jsonl
bun build "$bayn/tools/jev/opening-chart-study.ts" --target=node --outfile="$dir/study.mjs"
for run in first restart; do
  node "$dir/study.mjs" "$dir/sessions.jsonl" "$dir/receipts.jsonl" > "$dir/$run.jsonl"
  cmp "$dir/report.jsonl" "$dir/$run.jsonl"
done
jq -cs 'def summary: {
  legs:([.[].decisions[]] | group_by(.rejectionReason) |
    map({key: (.[0].rejectionReason // "ADMITTED"), value: length}) | from_entries),
  trades:([.[].outcome.trades] | add)};
  {strategyEvidence:"ARCHIVE_REPRODUCED", sessions:length,
   control:(map(.control) | summary), candidate:(map(.candidate) | summary)}' "$dir/restart.jsonl"
