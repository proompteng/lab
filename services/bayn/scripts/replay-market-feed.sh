#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
: "${BAYN_REPLAY_DIR:?}"
if [[ ${1:-} == build ]]; then
  cd services/dorvud
  cat > "$BAYN_REPLAY_DIR/replay.gradle" <<'EOF'
allprojects {
    plugins.withId("java") {
        tasks.register("replayClasspath") {
            dependsOn sourceSets.main.runtimeClasspath
            doLast {
                new File(System.getenv("BAYN_REPLAY_DIR"), project.name + ".cp").text = sourceSets.main.runtimeClasspath.asPath
            }
        }
    }
}
EOF
  exec ./gradlew --no-daemon --build-cache -I "$BAYN_REPLAY_DIR/replay.gradle" :websockets:replayClasspath :technical-analysis-flink:replayClasspath
fi
exec bun services/bayn/src/testing/replay-market-feed.mjs
