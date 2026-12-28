#!/usr/bin/env bash
set -euo pipefail

run_id=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(8).toString("hex"))')
kafka_name="bayn-test-kafka-${run_id}"
postgres_name="bayn-test-postgres-${run_id}"
restate_name="bayn-test-restate-${run_id}"
retirement_name="bayn-test-retirement-restate-${run_id}"

directory=$(mktemp -d)
remove_owned() {
  local name=$1 status=${2:-0} identity id owner
  identity=$(docker inspect --format '{{.Id}} {{index .Config.Labels "bayn-test-fixture"}}' "$name" 2>/dev/null) || return 0
  read -r id owner <<< "$identity"
  if [[ "$owner" == "$run_id" && "$id" =~ ^[0-9a-f]{64}$ ]]; then
    if ((status != 0)); then docker logs --tail 100 "$id" >&2 || true; fi
    docker rm --force "$id" >/dev/null 2>&1
  fi
}
cleanup() {
  local status=$? name
  for name in "$kafka_name" "$postgres_name" "$restate_name" "$retirement_name"; do
    remove_owned "$name" "$status" || true
  done
  rm -r -- "$directory"
}
trap cleanup EXIT
trap 'exit 143' TERM INT

postgres_image=postgres:18-alpine
restate_image='docker.restate.dev/restatedev/restate:1.8.1@sha256:cd5ee1abb1b3f91e813e327a024779280938aaff991ccdc5b241a3a3a4bddce1'
pull_fixture_image() {
  local image=$1 attempt remaining status deadline=$((SECONDS + 180))
  # A stalled inspect (5s), two 54s pulls with 2s kill grace and 2s/4s backoff
  # still leave 57s. Give the last pull any time saved on earlier attempts.
  if timeout --kill-after=2s 3s docker image inspect "$image" >/dev/null 2>&1; then return; fi
  for attempt in 1 2 3; do
    remaining=$((deadline - SECONDS - 3)) # 2s kill grace and 1s for SECONDS rounding
    if ((remaining <= 0)); then break; fi
    if ((attempt < 3 && remaining > 54)); then remaining=54; fi
    if timeout --kill-after=2s "${remaining}s" docker pull "$image" >/dev/null; then
      return
    else
      status=$?
    fi
    printf 'Fixture pull %d/3 failed (exit %d, limit %ds): %s\n' "$attempt" "$status" "$remaining" "$image" >&2
    if ((attempt < 3 && SECONDS + attempt * 2 < deadline)); then sleep "$((attempt * 2))"; fi
  done
  printf 'Unable to pull pinned fixture image %s\n' "$image" >&2
  return 1
}
start_restate() {
  local name=$1
  pull_fixture_image "$restate_image"
  docker run --pull=never --detach --name "$name" --memory 2g --cpus 2 --pids-limit 512 \
    --label "bayn-test-fixture=$run_id" \
    --tmpfs /restate-data:rw,size=512m --env RESTATE_BASE_DIR=/restate-data --env DO_NOT_TRACK=1 \
    --publish 127.0.0.1::8080 --publish 127.0.0.1::9070 \
    --env NO_PROXY=host.docker.internal --env no_proxy=host.docker.internal \
    --add-host host.docker.internal:host-gateway "$restate_image" >/dev/null
  BAYN_TEST_RESTATE_ADMIN_URL="http://$(docker port "$name" 9070/tcp)"
  BAYN_TEST_RESTATE_INGRESS_URL="http://$(docker port "$name" 8080/tcp)"
  export BAYN_TEST_RESTATE_ADMIN_URL BAYN_TEST_RESTATE_INGRESS_URL
  for ((attempt = 1; attempt <= 60; attempt++)); do
    if curl --max-time 2 --fail --silent "$BAYN_TEST_RESTATE_ADMIN_URL/health" >/dev/null; then return; fi
    sleep 1
  done
  echo 'Streaming Restate fixture startup timed out' >&2
  return 1
}
start_postgres() {
  pull_fixture_image "$postgres_image"
  docker run --pull=never --detach --name "$postgres_name" --memory 512m --cpus 1 --pids-limit 128 \
    --label "bayn-test-fixture=$run_id" \
    --tmpfs /var/lib/postgresql:rw,size=512m \
    --env POSTGRES_USER=bayn --env POSTGRES_PASSWORD=bayn --env POSTGRES_DB=bayn_streaming_test \
    --publish 127.0.0.1::5432 "$postgres_image" >/dev/null
  postgres_ready=false
  for ((attempt = 1; attempt <= 60; attempt++)); do
    if docker exec "$postgres_name" pg_isready -U bayn -d bayn_streaming_test >/dev/null 2>&1; then postgres_ready=true; break; fi
    sleep 1
  done
  [[ "$postgres_ready" == true ]] || { echo 'Streaming PostgreSQL fixture startup timed out' >&2; exit 1; }
  export BAYN_TEST_POSTGRES_URL
  BAYN_TEST_POSTGRES_URL="postgresql://bayn:bayn@$(docker port "$postgres_name" 5432/tcp)/bayn_streaming_test"
}
