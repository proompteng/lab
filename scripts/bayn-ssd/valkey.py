"""Offline handoff for the two Bayn Valkey claims. Stop Bayn publishers before pause."""

import argparse
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path

CONTEXT = "galactic-tailscale"
VALKEY = "valkeys.rds.valkey.buf.red/bayn-valkey"
FAILOVER = "failovers.valkey.buf.red/bayn-valkey"
STS = "statefulset/rfr-bayn-valkey"
PODS = ("rfr-bayn-valkey-0", "rfr-bayn-valkey-1")
PAUSE = "buf.red/pause-timestamp"
CLI = """
set -eu
export VALKEYCLI_AUTH="$(cat /account/password)"
v() {
  valkey-cli -e --tls --cacert /tls/ca.crt --cert /tls/tls.crt --key /tls/tls.key \
    --user "$(cat /account/username)" -h 127.0.0.1 "$@"
}
"""
INVENTORY = """
local cursor = '0'
local entries = {}
repeat
  local page = redis.call('SCAN',cursor)
  cursor = page[1]
  for _,key in ipairs(page[2]) do
    local value = redis.call('GET',key)
    if value then
      entries[#entries+1] = {redis.sha1hex(key), redis.sha1hex(value), redis.call('PEXPIRETIME',key)}
    end
  end
until cursor == '0'
return {redis.call('TIME'),entries}
"""
SAVE = """
field() { v --raw INFO persistence | tr -d '\\r' | awk -F: -v k="$1" '$1 == k {print $2}'; }
test "$(field rdb_bgsave_in_progress)" = 0
before=$(field rdb_saves)
v BGSAVE > /dev/null
for i in $(seq 1 60); do
  if test "$(field rdb_bgsave_in_progress)" = 0; then
    test "$(field rdb_last_bgsave_status)" = ok
    test "$(field rdb_saves)" -gt "$before"
    valkey-check-rdb /data/dump.rdb >/dev/null
    sha256sum /data/dump.rdb
    exit 0
  fi
  sleep 1
done
exit 1
"""


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def kube(*args, stdin=None):
    return subprocess.run(
        ["kubectl", "--context", CONTEXT, "-n", "bayn", *args],
        input=stdin, check=True, capture_output=False, stdout=subprocess.PIPE, text=True, timeout=200,
    ).stdout.strip()


def get(name):
    return json.loads(kube("get", name, "-o", "json"))


def valkey(pod, script):
    return kube("exec", "-i", pod, "-c", "valkey", "--", "sh", "-s", stdin=CLI + script)


def live(entries, now):
    return {key: pair for key, pair in entries.items() if pair[1] == -1 or pair[1] > now}


def compare(expected, actual, now):
    require(live(expected, now) == live(actual, now), "Valkey missing, new or changed value or absolute expiry")


def inventory():
    results = {}
    masters = []
    for pod in PODS:
        lines = valkey(pod, f"""
v --raw INFO replication keyspace
v --json CONFIG GET save appendonly repl-diskless-sync dbfilename dir
v --json EVAL_RO "{INVENTORY}" 0
""").splitlines()
        info = dict(line.split(":", 1) for line in lines[:-2] if ":" in line)
        require(all(k == "db0" or not k.startswith("db") for k in info), "Unexpected Valkey database")
        require(json.loads(lines[-2]) == {
            "appendonly": "no", "save": "", "repl-diskless-sync": "yes", "dbfilename": "dump.rdb", "dir": "/data"
        }, "Unexpected Valkey persistence settings")
        if info["role"] == "master":
            masters.append(pod)
            require(info["connected_slaves"] == "1" and "state=online" in info["slave0"], "Replica is offline")
        else:
            require(info["role"] == "slave" and info["master_link_status"] == "up" and
                    info["master_sync_in_progress"] == "0", "Replica has not caught up")
        (seconds, micros), rows = json.loads(lines[-1])
        now = int(seconds) * 1000 + int(micros) // 1000
        results[pod] = {key: [digest, expiry] for key, digest, expiry in rows}
    require(len(masters) == 1, "Expected exactly one primary")
    compare(*results.values(), now)
    slices = json.loads(kube("get", "endpointslices", "-l",
                             "kubernetes.io/service-name=rfr-bayn-valkey-readwrite", "-o", "json"))
    require({e["targetRef"]["name"] for s in slices["items"] for e in s["endpoints"]
             if e["conditions"]["ready"]} == set(masters),
            "Read/write service is not targeting the primary")
    return results[masters[0]], now


def pause_patch(resource, stamp):
    metadata = resource["metadata"]
    patch = {"metadata": {"uid": metadata["uid"], "resourceVersion": metadata["resourceVersion"]},
             "spec": {"podAnnotations": {PAUSE: stamp}}}
    kube("patch", VALKEY, "--type=merge", "-p", json.dumps(patch))


def wait_paused():
    kube("wait", FAILOVER, "--for=jsonpath={.status.phase}=Paused", "--timeout=150s")
    require(not json.loads(kube("get", "pod", "-l", "buf.red/name=bayn-valkey", "-o", "json"))["items"],
            "Valkey pods still present")


def claims(storage_class, expected_pvs=None):
    ids = {}
    for pod in PODS:
        pvc = get(f"pvc/valkey-data-{pod}")
        require(pvc["status"]["phase"] == "Bound" and pvc["spec"]["storageClassName"] == storage_class
                and not pvc["metadata"].get("ownerReferences"), "Unexpected Valkey claim")
        if expected_pvs is not None:
            require(pvc["spec"]["volumeName"] == expected_pvs[pod], "Unexpected Valkey destination")
        ids[pod] = pvc["metadata"]["uid"]
    return ids


def check_copies(directory, receipt):
    targets = {}
    for pod in PODS:
        proof = json.loads((directory / f"valkey-data-{pod}.json").read_text())
        require(proof["source"]["metadata"]["uid"] == receipt["source"][pod]
                and proof["proof"]["rdb"] == receipt["rdb"][pod], "Snapshot hash or original claim mismatch")
        targets[pod] = proof["target"]["spec"]["volumeName"]
    return targets


def main(action, path):
    context = subprocess.check_output(["kubectl", "config", "current-context"], text=True).strip()
    require(context == CONTEXT, "Wrong context")
    owner = get(VALKEY)
    stamp = owner["spec"].get("podAnnotations", {}).get(PAUSE)
    if action in ("check", "pause"):
        require(not stamp and owner["status"]["phase"] == "Ready", "Expected running Valkey")
        entries, now = inventory()
        print("Verified both members, live entries:", len(live(entries, now)))
        if action == "check":
            return
        source = claims("local-path")
        sts = get(STS)
        retention = sts["spec"]["persistentVolumeClaimRetentionPolicy"]
        require(retention == {"whenScaled": "Retain", "whenDeleted": "Retain"}, "Unsafe claim retention")
        digests = {pod: valkey(pod, SAVE).split()[0] for pod in PODS}
        after, now = inventory()
        compare(entries, after, now)
        stamp = datetime.now(timezone.utc).isoformat()
        receipt = {"owner": owner["metadata"]["uid"], "sts": sts["metadata"]["uid"],
                   "source": source, "rdb": digests, "entries": entries, "pause": stamp}
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
            json.dump(receipt, out)
            out.flush()
            os.fsync(out.fileno())
        pause_patch(owner, stamp)
        wait_paused()
        print("Paused. Check both RDB hashes against the receipt before rebinding.")
        return

    receipt = json.loads(path.read_text())
    require(receipt["owner"] == owner["metadata"]["uid"], "Valkey owner changed")
    targets = check_copies(path.parent, receipt)
    if action == "verify":
        require(not stamp and owner["status"]["phase"] == "Ready", "Valkey unavailable")
        claims("ssd", targets)
        entries, now = inventory()
        compare(receipt["entries"], entries, now)
        print("Verified both copies on SSD, surviving entries:", len(live(entries, now)))
        return

    require(stamp == receipt["pause"], "Unexpected Valkey pause owner")
    wait_paused()
    if action == "orphan":
        sts = get(STS)
        require(sts["metadata"]["uid"] == receipt["sts"] and sts["spec"]["replicas"] == 0,
                "Unexpected StatefulSet identity or replicas")
        kube("delete", STS, "--cascade=orphan", "--wait=true", "--timeout=60s")
        return

    require(owner["spec"]["storage"]["storageClassName"] == "ssd" and
            get(FAILOVER)["spec"]["storage"]["storageClassName"] == "ssd", "Wait for SSD storage reconciliation")
    require(all(uid != receipt["source"][pod] for pod, uid in claims("ssd", targets).items()), "Old claim remains")
    require(not kube("get", STS, "--ignore-not-found", "-o", "name"), "Old StatefulSet remains")
    pause_patch(owner, None)
    print("Resumed. Wait for both members and run verify before restarting publishers.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("check", "pause", "copies", "orphan", "resume", "verify"))
    parser.add_argument("receipt", type=Path, nargs="?")
    args = parser.parse_args()
    if args.action != "check" and (args.receipt is None or not args.receipt.is_absolute() or
                                  Path(__file__).resolve().parents[2] in args.receipt.resolve().parents):
        parser.error("supply a private absolute receipt path outside the repository")
    if args.action == "copies":
        check_copies(args.receipt.parent, json.loads(args.receipt.read_text()))
        print("Verified both copied RDB snapshots against their source claims.")
    else:
        main(args.action, args.receipt)
