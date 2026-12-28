#!/usr/bin/env bash
set -euo pipefail

session_group=''
if (( $# > 0 )); then
  if [[ $1 != --session ]] || (( $# > 2 )); then
    echo 'Usage: test-market-data-replay.sh [--session [all|late|short]]' >&2
    exit 2
  fi
  session_group=${2-all}
  case "$session_group" in
    all|late|short) ;;
    *)
      echo 'Usage: test-market-data-replay.sh [--session [all|late|short]]' >&2
      exit 2
      ;;
  esac
fi

root=$(git rev-parse --show-toplevel)
cd "$root"
source services/bayn/scripts/integration-fixtures.sh

export BAYN_TEST_KAFKA_USERNAME="bayn-fixture-${run_id}"
export BAYN_TEST_KAFKA_PASSWORD
BAYN_TEST_KAFKA_PASSWORD=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then printf '::add-mask::%s\n' "$BAYN_TEST_KAFKA_PASSWORD"; fi
kafka_image='apache/kafka:4.1.1@sha256:0bc1bb2478f45b6cea78864df86acdc11e8df2c5172477819a4d12942cbe5d40'
pull_fixture_image "$kafka_image"
kafka_id=$(docker run --pull=never --detach --name "$kafka_name" --memory 2g --cpus 2 --pids-limit 512 \
  --label "bayn-test-fixture=$run_id" \
  --tmpfs /tmp:rw,size=512m --env LOG_DIR=/tmp/kafka-logs \
  --publish 127.0.0.1:19092:9092 --env BAYN_TEST_KAFKA_USERNAME --env BAYN_TEST_KAFKA_PASSWORD \
  --entrypoint /bin/bash "$kafka_image" -euc '
cat > /tmp/bayn-server.properties <<EOF
process.roles=broker,controller
node.id=1
controller.quorum.voters=1@127.0.0.1:9093
controller.listener.names=CONTROLLER
listeners=INTERNAL://0.0.0.0:9094,CONTROLLER://0.0.0.0:9093,SASL_PLAINTEXT://0.0.0.0:9092
advertised.listeners=INTERNAL://127.0.0.1:9094,SASL_PLAINTEXT://127.0.0.1:19092
listener.security.protocol.map=INTERNAL:PLAINTEXT,CONTROLLER:PLAINTEXT,SASL_PLAINTEXT:SASL_PLAINTEXT
inter.broker.listener.name=INTERNAL
sasl.enabled.mechanisms=SCRAM-SHA-512
listener.name.sasl_plaintext.scram-sha-512.sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required;
offsets.topic.replication.factor=1
transaction.state.log.replication.factor=1
transaction.state.log.min.isr=1
auto.create.topics.enable=false
log.message.timestamp.after.max.ms=172800000
log.dirs=/tmp/bayn-kafka-data
EOF
cluster=$(/opt/kafka/bin/kafka-storage.sh random-uuid)
/opt/kafka/bin/kafka-storage.sh format --cluster-id "$cluster" --config /tmp/bayn-server.properties \
  --add-scram "SCRAM-SHA-512=[name=${BAYN_TEST_KAFKA_USERNAME},password=${BAYN_TEST_KAFKA_PASSWORD}]"
exec /opt/kafka/bin/kafka-server-start.sh /tmp/bayn-server.properties
')
start_restate "$restate_name"
for ((attempt = 1; attempt <= 60; attempt++)); do
  if docker logs --tail 100 "$kafka_id" 2>&1 | grep -q 'Kafka Server started'; then break; fi
  sleep 1
done
((attempt <= 60)) || { echo 'Kafka startup timed out' >&2; exit 1; }

ln -s "$root/services/bayn/node_modules" "$directory/node_modules"
if [[ -n "$session_group" ]]; then
  start_postgres
  export BAYN_REPLAY_DIR="$directory"
  bash "$root/services/bayn/scripts/test-session.sh" "$session_group"
  exit
fi

bun build "$root/services/bayn/src/testing/market-data-replay.integration.mjs" --target=node \
  --external @platformatic/kafka --outdir "$directory"
timeout 180s node "$directory/market-data-replay.integration.js"
timeout 150s bun test "$root/services/bayn/src/restate/restate-execution-controller.integration.test.ts"
timeout 120s bun test "$root/services/bayn/src/restate/restate-research-run.integration.test.ts"

timeout 120s bun test "$root/services/bayn/src/restate/restate-streaming-execution.integration.test.ts" \
  "$root/services/bayn/src/restate/restate-market-hints.integration.test.ts"
