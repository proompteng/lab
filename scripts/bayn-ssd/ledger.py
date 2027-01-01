"""Read-only checks for the Bayn ledger's offline SSD handoff."""

import argparse
import json
import re
import subprocess
from pathlib import Path

from volumes import CLAIMS, CONTEXT, check_bound, get, kube, require

RESOURCE = "tigerbeetleclusters.tigerbeetle.proompteng.ai"
CLUSTER = "122731676035874920802382025803517750735"
ORDINALS = range(3)
DIRECT = {"x86_64": 1 << 14, "aarch64": 1 << 16}


def check_receipt(i, receipt, claim, before):
    name = f"data-ledger-{i}"
    source, target = receipt["source"], receipt["target"]
    file = receipt["proof"]["ledger"]
    require(source["metadata"]["name"] == name, f"{name} source mismatch")
    require(source["metadata"]["uid"] == before["uid"], f"{name} source changed")
    require(source["spec"]["volumeName"] == before["pv"], f"{name} source PV changed")
    require(
        target["metadata"]["name"] == f"bayn-ssd-{name}", f"{name} staging mismatch"
    )
    require(
        target["spec"]["volumeName"] == claim["spec"]["volumeName"], f"{name} wrong SSD"
    )
    require(claim["metadata"]["uid"] != before["uid"], f"{name} still on source")
    require(file["name"] == f"{CLUSTER}_{i}.tigerbeetle", f"{name} wrong file")
    require(file["bytes"] >= before["bytes"] > 0, f"{name} truncated")
    require(re.fullmatch("[0-9a-f]{64}", file["sha256"]), f"{name} missing digest")


def check_online(storage):
    cluster, sts, pdb = (get(kind, "ledger") for kind in (RESOURCE, "sts", "pdb"))
    spec, status = cluster["spec"], cluster["status"]
    require(spec["clusterID"] == CLUSTER and spec["replicas"] == 3, "wrong identity")
    require(spec["deletionPolicy"] == "Retain", "unsafe deletion policy")
    require(spec["storage"]["className"] == storage, "wrong cluster storage")
    require(
        sts["metadata"]["ownerReferences"][0]["uid"] == cluster["metadata"]["uid"],
        "orphan",
    )
    retention = sts["spec"]["persistentVolumeClaimRetentionPolicy"]
    require(
        retention == {"whenScaled": "Retain", "whenDeleted": "Retain"}, "unsafe scale"
    )
    (template,) = sts["spec"]["volumeClaimTemplates"]
    require(template["spec"]["storageClassName"] == storage, "wrong claim template")
    require(
        pdb["spec"]["minAvailable"] == 2 and pdb["status"]["currentHealthy"] == 3, "PDB"
    )
    require(
        status["readyReplicas"] == sts["status"]["readyReplicas"] == 3,
        "replicas unavailable",
    )
    generation = cluster["metadata"]["generation"]
    require(status["observedGeneration"] == generation, "stale Tigresse status")
    conditions = {c["type"]: c for c in status["conditions"]}
    for key in ("Ready", "ClientProtocolHealthy", "DataFormatted"):
        require(
            conditions[key]["status"] == "True"
            and conditions[key]["observedGeneration"] == generation,
            key,
        )
    require(
        conditions["ClientProtocolHealthy"]["reason"] == "NopSucceeded",
        "native Nop failed",
    )
    pods = [get("pod", f"ledger-{i}") for i in ORDINALS]
    peers = [p["status"]["podIP"] + ":3000" for p in pods]
    require(status["clientAddresses"] == peers, "stale peer set")
    for i, pod in enumerate(pods):
        require(not pod["metadata"].get("deletionTimestamp"), f"terminating ledger-{i}")
        volumes = {v["name"]: v for v in pod["spec"]["volumes"]}
        require(
            volumes["data"]["persistentVolumeClaim"]["claimName"] == f"data-ledger-{i}",
            "wrong PVC",
        )
    return {
        "cluster": cluster["metadata"]["uid"],
        "sts": sts["metadata"]["uid"],
        "peers": peers,
    }


def check_process(i, peers, storage):
    pod = f"ledger-{i}"
    path = f"/var/lib/tigerbeetle/{CLUSTER}_{i}.tigerbeetle"
    raw = kube(
        "exec",
        pod,
        "-c",
        "tigerbeetle",
        "--",
        "sh",
        "-ec",
        r"""
        uname -m
        stat -c '%a %u:%g %s' "$1"
        awk '$5=="/var/lib/tigerbeetle" {print $(NF-2), $(NF-1)}' /proc/self/mountinfo
        for fd in /proc/[0-9]*/fd/*; do
            [ "$(readlink "$fd")" = "$1" ] || continue
            proc=${fd%/fd/*}
            tr '\000' ' ' < "$proc/cmdline"
            echo
            awk '/^flags:/ {print $2}' "$proc/fdinfo/${fd##*/}"
        done
    """,
        "sh",
        path,
    )
    arch, stat, mount, cmd, flags = raw.splitlines()
    mode, owner, size = stat.split()
    require(mode == "600" and owner == "0:0" and int(size) > 0, f"{pod} invalid file")
    require(int(flags, 8) & DIRECT[arch], f"{pod} missing O_DIRECT")
    require(
        cmd.split()
        == ["/tigerbeetle", "start", "--addresses=" + ",".join(peers), path],
        f"{pod} stale child",
    )
    if storage == "ssd":
        require(re.fullmatch(r"ext4 /dev/rbd[0-9]+", mount), f"{pod} on {mount}")
        log = kube("logs", pod, "-c", "format-data")
        require(
            f"data file already exists for {path}" in log.splitlines(),
            f"{pod} missing existing file",
        )
    return {"bytes": int(size), "mount": mount}


def check(stage, directory):
    require(
        subprocess.check_output(
            ["kubectl", "config", "current-context"], text=True
        ).strip()
        == CONTEXT,
        "context",
    )
    source = stage in {"before", "offline"}
    storage = "local-path" if source else "ssd"
    before = (
        {}
        if stage == "before"
        else json.loads((directory / "ledger-before.json").read_text())
    )
    report = {"stage": stage, "claims": {}}
    if stage in {"before", "after"}:
        report.update(check_online(storage))
    else:
        for kind in (RESOURCE, "sts"):
            require(
                not kube(
                    "get", kind, "ledger", "--ignore-not-found", "-o", "name"
                ).strip(),
                f"{kind} still exists",
            )
        for pod in json.loads(kube("get", "pods", "-o", "json"))["items"]:
            if pod["status"].get("phase") in ("Succeeded", "Failed"):
                continue
            for vol in pod["spec"].get("volumes", []):
                claim = vol.get("persistentVolumeClaim", {}).get("claimName", "")
                require(
                    not claim.startswith(("data-ledger-", "bayn-ssd-data-ledger-")),
                    f"{claim} in use",
                )
    for i in ORDINALS:
        name = f"data-ledger-{i}"
        claim = get("pvc", name)
        pv = check_bound(claim, storage, CLAIMS[name])
        record = {"uid": claim["metadata"]["uid"], "pv": pv["metadata"]["name"]}
        if source:
            require(not claim["metadata"].get("ownerReferences"), f"{name} has owner")
            require(
                pv["spec"]["persistentVolumeReclaimPolicy"] == "Retain",
                f"{name} not retained",
            )
            if stage == "offline":
                require(
                    all(before["claims"][name][k] == v for k, v in record.items()),
                    f"{name} changed",
                )
        else:
            receipt = json.loads((directory / f"{name}.json").read_text())
            check_receipt(i, receipt, claim, before["claims"][name])
        if "peers" in report:
            record.update(check_process(i, report["peers"], storage))
        report["claims"][name] = record
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=["before", "offline", "bound", "after"])
    parser.add_argument("receipts", type=Path)
    args = parser.parse_args()
    print(json.dumps(check(args.stage, args.receipts), indent=2))
