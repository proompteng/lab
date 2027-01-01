"""Offline Bayn CNPG handoff. Only hibernate and resume change the cluster."""

import argparse
import json
import os
import re
import subprocess
from pathlib import Path

CONTEXT = "galactic-tailscale"
CLUSTER = "cluster.postgresql.cnpg.io/bayn-db"
HIBERNATION = "cnpg.io/hibernation"
INSTANCES = ["bayn-db-1", "bayn-db-2"]
CLAIMS = [pod + suffix for pod in INSTANCES for suffix in ("", "-wal")]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def kube(*args, stdin=None):
    return subprocess.check_output(
        ["kubectl", "--context", CONTEXT, "-n", "bayn", *args],
        input=stdin,
        text=True,
        timeout=600,
    ).strip()


def get(resource):
    return json.loads(kube("get", resource, "-o", "json"))


def sql(pod, query):
    return kube(
        "exec",
        "-i",
        pod,
        "-c",
        "postgres",
        "--",
        "psql",
        "-XqAt",
        "-d",
        "bayn",
        "-v",
        "ON_ERROR_STOP=1",
        stdin=query,
    )


def check_receipt(name, receipt, original, current):
    source, target, proof = receipt["source"], receipt["target"], receipt["proof"]
    require(source["metadata"]["name"] == name, f"{name} source")
    require(source["metadata"]["uid"] == original["uid"], f"{name} source UID")
    require(source["spec"]["volumeName"] == original["pv"], f"{name} source PV")
    require(target["metadata"]["name"] == f"bayn-ssd-{name}", f"{name} staging")
    require(current["pv"] == target["spec"]["volumeName"], f"{name} target PV")
    require(current["uid"] != original["uid"], f"{name} old binding")
    require(proof["bytes"] > 0 and proof["files"] > 0, f"{name} empty copy")
    require(re.fullmatch("[0-9a-f]{64}", proof["sha256"]), f"{name} checksum")


def check_claims(cluster, stage, directory, before):
    claims = {}
    storage = "ssd" if stage in {"resume", "verify"} else "local-path"
    for name in CLAIMS:
        pvc = get("pvc/" + name)
        meta = pvc["metadata"]
        pod = name.removesuffix("-wal")
        role = "PG_DATA" if name == pod else "PG_WAL"
        require(meta["labels"]["cnpg.io/instanceName"] == pod, f"{name} instance")
        require(meta["labels"]["cnpg.io/pvcRole"] == role, f"{name} role")
        require(meta["annotations"]["cnpg.io/pvcStatus"] == "ready", f"{name} not ready")
        require(meta["annotations"]["cnpg.io/nodeSerial"] == pod[-1], f"{name} serial")
        require(
            any(
                ref.get("controller") and ref["uid"] == cluster["metadata"]["uid"]
                for ref in meta["ownerReferences"]
            ),
            f"{name} CNPG owner",
        )
        pv = get("pv/" + pvc["spec"]["volumeName"])
        spec = pv["spec"]
        require(pvc["status"]["phase"] == pv["status"]["phase"] == "Bound", f"{name} unbound")
        require(spec["claimRef"]["uid"] == meta["uid"], f"{name} binding")
        require(spec["storageClassName"] == pvc["spec"]["storageClassName"] == storage, f"{name} class")
        if stage in {"hibernate", "offline"}:
            require(spec["persistentVolumeReclaimPolicy"] == "Retain", f"{name} source at risk")
        claims[name] = {"uid": meta["uid"], "pv": pv["metadata"]["name"]}
        if storage == "ssd":
            csi = spec["csi"]
            require(
                csi["driver"] == "rook-ceph.rbd.csi.ceph.com" and csi["volumeAttributes"]["pool"] == "ssd",
                f"{name} RBD pool",
            )
            receipt = json.loads((directory / f"{name}.json").read_text())
            check_receipt(name, receipt, before["claims"][name], claims[name])
            original = get("pv/" + before["claims"][name]["pv"])
            require(
                original["spec"]["persistentVolumeReclaimPolicy"] == "Retain"
                and original["spec"]["claimRef"]["uid"] == before["claims"][name]["uid"],
                f"{name} original unprotected",
            )
    return claims


def check_offline(cluster):
    require(cluster["metadata"]["annotations"].get(HIBERNATION) == "on", "not hibernating")
    require(
        any(c["type"] == HIBERNATION and c["status"] == "True" for c in cluster["status"]["conditions"]),
        "shutdown incomplete",
    )
    for pod in get("pods")["items"]:
        if pod["status"].get("phase") in ("Succeeded", "Failed"):
            continue
        for volume in pod["spec"].get("volumes", []):
            claim = volume.get("persistentVolumeClaim", {}).get("claimName", "")
            require(
                claim.removeprefix("bayn-ssd-") not in CLAIMS, f"{claim} mounted by {pod['metadata']['name']}"
            )


def check_quiet(primary):
    for backup in get("backups.postgresql.cnpg.io")["items"]:
        if backup["spec"]["cluster"]["name"] == "bayn-db":
            require(
                backup.get("status", {}).get("phase") in {"completed", "failed"},
                "backup still pending or running",
            )
    result = sql(
        primary,
        """
      BEGIN READ ONLY;
      SELECT count(*) FROM pg_stat_activity
       WHERE datname = 'bayn' AND backend_type = 'client backend'
         AND usename IN ('bayn_app','bayn_research_writer','greg');
      SELECT count(*) FROM pg_prepared_xacts;
      SELECT count(*) FROM pg_stat_progress_basebackup;
      SELECT count(*) FROM pg_tablespace WHERE spcname NOT IN ('pg_default','pg_global');
      ROLLBACK;
    """,
    )
    require(result.splitlines() == ["0"] * 4, f"clients, prepared xacts, backups, tablespaces: {result}")


def online(cluster, quiet):
    status = cluster["status"]
    primary = status["currentPrimary"]
    require(primary == status["targetPrimary"] and primary in INSTANCES, "primary changing")
    require(
        status["readyInstances"] == 2 and sorted(status["instanceNames"]) == INSTANCES, "missing instance"
    )
    for condition in ("Ready", "LastBackupSucceeded", "ContinuousArchiving", "ConsistentSystemID"):
        require(
            any(c["type"] == condition and c["status"] == "True" for c in status["conditions"]), condition
        )
    if quiet:
        check_quiet(primary)
    rows = sql(primary, Path(__file__).with_suffix(".sql").read_text()).splitlines()
    require(rows[0] == f"{status['systemID']}|bayn|f|on|on|on|on", "identity or durability")
    require(rows[1] == "EXACT|0|0", "reconciliation, positions or accounting")
    if quiet:
        check_quiet(primary)
    (standby,) = set(INSTANCES) - {primary}
    marker = sql(primary, "SELECT pg_current_wal_flush_lsn();")
    require(re.fullmatch("[0-9A-F]+/[0-9A-F]+", marker), "invalid WAL location")
    replayed = sql(
        primary,
        f"""
      SELECT application_name FROM pg_stat_replication WHERE state = 'streaming'
        AND sync_state = 'quorum' AND replay_lsn >= '{marker}'::pg_lsn;
    """,
    )
    require(replayed == standby, f"{standby} has not replayed {marker} in quorum")
    for pod in INSTANCES:
        require(
            kube("exec", pod, "-c", "postgres", "--", "readlink", "/var/lib/postgresql/data/pgdata/pg_wal")
            == "/var/lib/postgresql/wal/pg_wal",
            f"{pod} WAL link",
        )
        if cluster["spec"]["storage"]["storageClass"] == "ssd":
            mounts = kube(
                "exec",
                pod,
                "-c",
                "postgres",
                "--",
                "df",
                "-P",
                "/var/lib/postgresql/data",
                "/var/lib/postgresql/wal",
            )
            devices = {row.split()[0] for row in mounts.splitlines()[1:]}
            require(
                len(devices) == 2 and all(re.fullmatch(r"/dev/rbd[0-9]+", d) for d in devices),
                f"{pod} requires distinct RBD data and WAL devices",
            )
    return rows


def main(stage, directory):
    require(
        subprocess.check_output(["kubectl", "config", "current-context"], text=True).strip() == CONTEXT,
        "wrong context",
    )
    cluster = get(CLUSTER)
    spec = cluster["spec"]
    require(
        spec["instances"] == 2
        and spec["postgresql"]["synchronous"] == {"method": "any", "number": 1, "dataDurability": "required"},
        "incorrect quorum",
    )
    baseline = directory / "postgres-before.json"
    before = None
    if stage not in {"check", "hibernate"}:
        before = json.loads(baseline.read_text())
        require(cluster["metadata"]["uid"] == before["uid"], "CNPG cluster replaced")
    storage = "ssd" if stage in {"resume", "verify"} else "local-path"
    if stage != "offline":
        require(
            spec["storage"]["storageClass"] == spec["walStorage"]["storageClass"] == storage,
            "storage class has not reconciled",
        )
    claims = check_claims(cluster, stage, directory, before)
    if stage in {"offline", "resume"}:
        check_offline(cluster)
        if stage == "offline":
            require(before["claims"] == claims, "source claims changed")
        else:
            annotate(cluster, HIBERNATION + "-")
    else:
        rows = online(cluster, stage != "check")
        if stage == "hibernate":
            with baseline.open("x") as stream:
                json.dump({"uid": cluster["metadata"]["uid"], "claims": claims, "rows": rows}, stream)
            annotate(cluster, HIBERNATION + "=on")
            kube("wait", "--for=condition=cnpg.io/hibernation", CLUSTER, "--timeout=450s")
            check_offline(get(CLUSTER))
        elif stage == "verify":
            require(rows == before["rows"], "SQL fingerprints differ, keep writers stopped")
        print(f"{len(rows)} PostgreSQL identity, financial and arrival checks")
    print(f"PostgreSQL {stage} succeeded")


def annotate(cluster, change):
    current = get(CLUSTER)
    for key in ("uid", "generation"):
        require(cluster["metadata"][key] == current["metadata"][key], f"cluster {key} changed")
    require(
        cluster["status"].get("currentPrimary") == current["status"].get("currentPrimary"), "primary changed"
    )
    kube("annotate", CLUSTER, change, "--resource-version=" + current["metadata"]["resourceVersion"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=["check", "hibernate", "offline", "resume", "verify"])
    parser.add_argument("receipts", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    require(
        args.receipts.is_dir()
        and not args.receipts.resolve().is_relative_to(Path(__file__).resolve().parents[2]),
        "provide an external private receipt directory",
    )
    main(args.stage, args.receipts)
