#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: test-session.sh [--build-only | [--skip-build] [late|first|open|veto|missing ...]]' >&2
  exit 2
}

build_only=false
skip_build=false
if (( $# > 0 )); then
  case "$1" in
    --build-only)
      (( $# == 1 )) || usage
      build_only=true
      shift
      ;;
    --skip-build)
      skip_build=true
      shift
      ;;
  esac
fi

selected_scenarios=()
if (( $# == 0 )); then
  if [[ "$build_only" == false ]]; then
    selected_scenarios=(late first open veto missing)
  fi
else
  declare -A seen_scenarios=()
  for name in "$@"; do
    case "$name" in
      late|first|open|veto|missing) ;;
      *) usage ;;
    esac
    if [[ -n "${seen_scenarios[$name]+x}" ]]; then
      echo "Duplicate session replay scenario: $name" >&2
      usage
    fi
    seen_scenarios["$name"]=1
    selected_scenarios+=("$name")
  done
fi

cd "$(git rev-parse --show-toplevel)"
dir=${BAYN_REPLAY_DIR:?}
feed=services/bayn/scripts/replay-market-feed.sh
export BAYN_REPLAY_REVISION
BAYN_REPLAY_REVISION=$(git rev-parse HEAD)

build_session_artifacts() {
  bash "$feed" build
  cc -O2 -shared -fPIC services/bayn/src/testing/replay-clock.c -o "$dir/clock.so"
  bun build services/bayn/src/testing/session-replay.test-support.ts --target=node \
    --external @platformatic/kafka --external tigerbeetle-node --outfile "$dir/session.mjs"
}

if [[ "$build_only" == true ]]; then
  build_session_artifacts
  exit 0
fi

if [[ "$skip_build" == true ]]; then
  for artifact in "$dir/websockets.cp" "$dir/technical-analysis-flink.cp" "$dir/clock.so" "$dir/session.mjs"; do
    if [[ ! -s "$artifact" ]]; then
      echo "Missing built session replay artifact: $artifact" >&2
      exit 2
    fi
  done
else
  build_session_artifacts
fi

scenario() (
  export BAYN_REPLAY_CASE=$1 BAYN_REPLAY_MINUTE=$2
  echo "Replaying $1 at minute $2"
  node services/bayn/src/testing/replay-topics.mjs
  export BAYN_REPLAY_END_MS BAYN_REPLAY_OFFSET_SECONDS
  BAYN_REPLAY_END_MS=$(( ($(date -u -d '2026-12-22 14:30:00' +%s) + ($2 + 1)*60)*1000 ))
  BAYN_REPLAY_OFFSET_SECONDS=$(( BAYN_REPLAY_END_MS / 1000 - $(date +%s) - $3 ))
  export LD_PRELOAD="$dir/clock.so"
  # Flink and the WebSocket producer share the runner with the timed execution
  # path. Let the controller consume published events before more fixture work.
  nice -n 12 bash "$feed" >"$dir/feed.log" 2>&1 &
  producer=$!
  trap '
    if (( $? != 0 )); then
      ps -C java,node,bun -o comm,ni,pcpu,rss,etime || true
      tail -80 "$dir/feed.log" >&2
    fi
    kill "$producer" 2>/dev/null || true
    wait "$producer" || true
  ' EXIT
  trap 'exit 143' TERM INT
  timeout "$(($3 + 35))s" node "$dir/session.mjs"
  kill -0 "$producer"
)
# The late feed first replays 300 minutes of bars through both Flink jobs.
# Allow a full extra minute for the historical technical features to catch up before
# the last bars arrive on the clock. The final bar and decision cut stay fixed.
for name in "${selected_scenarios[@]}"; do
  case "$name" in
    late) scenario late 300 210 ;;
    first) scenario first 0 30 ;;
    open) scenario open 1 30 ;;
    veto) scenario veto 1 30 ;;
    missing) scenario missing 1 30 ;;
  esac
done
