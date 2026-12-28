#!/usr/bin/env bash
set -euo pipefail

session_group=${1-all}
case "$#:$session_group" in
  0:all|1:all|1:late|1:short) ;;
  *)
    echo 'Usage: test-session.sh [all|late|short]' >&2
    exit 2
    ;;
esac

cd "$(git rev-parse --show-toplevel)"
dir=${BAYN_REPLAY_DIR:?}
feed=services/bayn/scripts/replay-market-feed.sh
export BAYN_REPLAY_REVISION
BAYN_REPLAY_REVISION=$(git rev-parse HEAD)

bash "$feed" build
cc -O2 -shared -fPIC services/bayn/src/testing/replay-clock.c -o "$dir/clock.so"
bun build services/bayn/src/testing/session-replay.test-support.ts --target=node \
  --external @platformatic/kafka --external tigerbeetle-node --outfile "$dir/session.mjs"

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
      tail -80 "$dir/feed.log" >&2 || true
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
if [[ "$session_group" == all || "$session_group" == late ]]; then
  scenario late 300 210
fi
if [[ "$session_group" == all || "$session_group" == short ]]; then
  # A cold Flink source can take 30 seconds to acquire its Kafka partitions.
  # Start earlier without moving the final bar or the 2.2-second decision cut.
  warmup=45
  scenario first 0 "$warmup"
  scenario open 1 "$warmup"
  scenario veto 1 "$warmup"
  scenario missing 1 "$warmup"
fi
