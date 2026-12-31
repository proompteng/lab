#!/usr/bin/env bash
# Sent over SSH by installer.py. Only the NUC runs Crane copy.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }

cd "$HOME/image-factory"
registry=$(docker compose --env-file .env ps --status running -q registry)
[[ "$registry" =~ ^[0-9a-f]{64}$ ]] || fail "Expected one running registry"
registry_ip=$(docker inspect --format '{{json .NetworkSettings}}' "$registry" |
  jq -er 'select(.Ports["5000/tcp"] == null and (.Networks | length) == 1) | .Networks[].IPAddress')
[[ -n "$registry_ip" ]] || fail "Expected a private NUC registry"
if [[ "$1" == registry ]]; then
  echo "$registry_ip $registry"
  exit 0
fi

action=$1
[[ "$2" == "$registry" ]] || fail "NUC registry changed during publication"
shift 2
schematic=$1
digest=$2
[[ "$schematic" =~ ^[0-9a-f]{64}$ && "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Invalid installer reference"
dst="$registry_ip:5000/image-factory/installers/metal-installer/$schematic"

copy() {
  docker run --rm --network=host --read-only --cap-drop=ALL --security-opt=no-new-privileges \
    gcr.io/go-containerregistry/crane:v0.22.1@sha256:1f968817b95790bed063f71175aa6b8ff879fa17064020415f3e18bb6e6a36e1 \
    copy --insecure --no-clobber --jobs=4 "$@"
}

if [[ "$action" == promote ]]; then
  [[ "$3" == "$(jq -er .talos release.json)" ]] || fail "NUC release version changed"
  copy "$dst@$digest" "$dst:$3"
  exit 0
fi

[[ "$action" == stage ]] || fail "Expected stage or promote"
pod=$3
uid=$4
node=$5
key_digest=$6
case "$node" in
  turin) api=100.100.244.190 ;;
  talos-192-168-1-85) api=100.100.244.142 ;;
  *) fail "Unexpected worker node $node" ;;
esac
ip -j route get "$api" | jq -e '.[0] | .dev == "eno1" and .prefsrc == "100.100.244.148" and .gateway == null' \
  >/dev/null || fail "Expected a direct Ethernet route to $node"
export NO_PROXY='*' no_proxy='*'
kube=(kubectl --context galactic -n talos-image-factory --server="https://$api:6443" --tls-server-name=kubernetes.default.svc)
"${kube[@]}" config view --minify -o json |
  jq -e '.clusters[0].cluster | .["proxy-url"] == null and .["insecure-skip-tls-verify"] != true' \
  >/dev/null || fail "Expected direct Kubernetes access with TLS verification"
"${kube[@]}" --request-timeout=10s get "pod/$pod" -o json |
  jq -e --arg uid "$uid" --arg node "$node" --arg ip "$api" '
    .metadata.uid == $uid and .metadata.labels.app == "talos-image-factory" and .metadata.deletionTimestamp == null
    and .spec.nodeName == $node and .status.hostIP == $ip
    and any(.status.conditions[]; .type == "Ready" and .status == "True")
  ' >/dev/null || fail "NUC and operator must see the same ready worker"

log=$(mktemp)
"${kube[@]}" port-forward --address=127.0.0.1 "pod/$pod" :8080 </dev/null >"$log" 2>&1 &
pid=$!
cleanup() {
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  rm -f "$log"
}
trap cleanup EXIT
for ((i=0; i<150; i++)); do
  port=$(sed -nE 's/^Forwarding from 127\.0\.0\.1:([0-9]+) -> 8080$/\1/p' "$log")
  [[ -z "$port" ]] || break
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.1
done
[[ "$port" =~ ^[0-9]+$ ]] || { cat "$log" >&2; fail "Worker port forward failed"; }
key=$(curl -fsS --max-time 10 "http://127.0.0.1:$port/oci/cosign/signing-key.pub" | sha256sum)
[[ "sha256:${key%% *}" == "$key_digest" ]] || fail "Worker signing key changed"

src="127.0.0.1:$port/metal-installer/$schematic"
signature="${digest/:/-}.sig"
echo "Pulling installer from $node ($api:6443) on NUC eno1" >&2
copy "$src@$digest" "$dst@$digest"
copy "$src:$signature" "$dst:$signature"
