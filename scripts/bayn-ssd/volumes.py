"""Bayn maintenance only. Stage, copy and rebind retained volumes between writer shutdown and restart."""

import argparse
import json
import os
import subprocess
from pathlib import Path

CONTEXT = "galactic-tailscale"
EVIDENCE = "bayn-session-evidence-20261112-b35c37e1"
CLAIMS = {
    EVIDENCE: "4Gi",
    **{f"bayn-db-{i}": "500Gi" for i in (1, 2)},
    **{f"bayn-db-{i}-wal": "32Gi" for i in (1, 2)},
    **{f"data-ledger-{i}": "100Gi" for i in range(3)},
    **{f"valkey-data-rfr-bayn-valkey-{i}": "10Gi" for i in range(2)},
}


def require(condition, detail):
    if not condition:
        raise RuntimeError(detail)


def kube(*args, body=None):
    return subprocess.run(
        ["kubectl", "--context", CONTEXT, "-n", "bayn", *args],
        input=json.dumps(body) if body is not None else None,
        capture_output=False,
        stdout=subprocess.PIPE,
        text=True,
        check=True,
    ).stdout


def get(kind, name):
    return json.loads(kube("get", kind, name, "-o", "json"))


def check_bound(pvc, storage, size):
    spec = pvc["spec"]
    require(
        pvc["status"]["phase"] == "Bound" and not pvc["metadata"].get("deletionTimestamp"),
        "PVC not stable",
    )
    require(
        spec["storageClassName"] == storage and spec["resources"]["requests"]["storage"] == size,
        "unexpected storage or capacity",
    )
    pv = get("pv", spec["volumeName"])
    volume = pv["spec"]
    require(
        volume["claimRef"]["uid"] == pvc["metadata"]["uid"]
        and volume["storageClassName"] == storage
        and pv["status"]["phase"] == "Bound"
        and volume["capacity"]["storage"] == size,
        "PV binding mismatch",
    )
    if storage == "ssd":
        csi = volume["csi"]
        require(
            csi["driver"] == "rook-ceph.rbd.csi.ceph.com" and csi["volumeAttributes"]["pool"] == "ssd",
            "incorrect RBD pool",
        )
    return pv


def patch_pv(pv, field, value):
    name = pv["metadata"]["name"]
    patch = [
        {"op": "test", "path": "/metadata/resourceVersion", "value": pv["metadata"]["resourceVersion"]},
        {"op": "replace", "path": "/spec/" + field, "value": value},
    ]
    kube("patch", "pv", name, "--type=json", "-p", json.dumps(patch))


def stage(name, size):
    target = "bayn-ssd-" + name
    if not kube("get", "pvc", target, "--ignore-not-found", "-o", "name").strip():
        kube(
            "create",
            "-f",
            "-",
            body={
                "apiVersion": "v1",
                "kind": "PersistentVolumeClaim",
                "metadata": {"name": target, "labels": {"bayn.proompteng.ai/copy-source": name}},
                "spec": {
                    "accessModes": ["ReadWriteOnce"],
                    "storageClassName": "ssd",
                    "resources": {"requests": {"storage": size}},
                },
            },
        )
    kube("wait", "pvc/" + target, "--for=jsonpath={.status.phase}=Bound", "--timeout=180s")


def job(name):
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {"name": "copy-" + name},
        "spec": {
            "backoffLimit": 0,
            "activeDeadlineSeconds": 14400,
            "ttlSecondsAfterFinished": 86400,
            "template": {
                "spec": {
                    "automountServiceAccountToken": False,
                    "restartPolicy": "Never",
                    "nodeSelector": {"network.proompteng.ai/100g": "true"},
                    "securityContext": {"seccompProfile": {"type": "RuntimeDefault"}},
                    "containers": [
                        {
                            "name": "copy",
                            "image": "mirror.gcr.io/python:3.14-bookworm@sha256:ecac9e212daacda8a702eae372fceebc0ee36f5805abe087880367e8d061fa5b",
                            "command": [
                                "python3",
                                "-B",
                                "-c",
                                Path(__file__).with_name("copy_tree.py").read_text(),
                                name,
                            ],
                            "securityContext": {
                                "readOnlyRootFilesystem": True,
                                "allowPrivilegeEscalation": False,
                                "capabilities": {
                                    "drop": ["ALL"],
                                    "add": ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"],
                                },
                            },
                            "resources": {
                                "requests": {"cpu": "250m", "memory": "128Mi"},
                                "limits": {"cpu": "2", "memory": "1Gi"},
                            },
                            "volumeMounts": [
                                {"name": "source", "mountPath": "/source", "readOnly": True},
                                {"name": "target", "mountPath": "/target"},
                            ],
                        }
                    ],
                    "volumes": [
                        {
                            "name": "source",
                            "persistentVolumeClaim": {"claimName": name, "readOnly": True},
                        },
                        {"name": "target", "persistentVolumeClaim": {"claimName": "bayn-ssd-" + name}},
                    ],
                }
            },
        },
    }


def offline(name):
    for pod in json.loads(kube("get", "pods", "-o", "json"))["items"]:
        if pod["status"].get("phase") in ("Succeeded", "Failed"):
            continue
        for volume in pod["spec"].get("volumes", []):
            claim = volume.get("persistentVolumeClaim", {}).get("claimName")
            require(
                claim not in (name, "bayn-ssd-" + name), "still mounted by " + pod["metadata"]["name"]
            )


def release(pvc):
    name = pvc["metadata"]["name"]
    uid = pvc["metadata"]["uid"]
    pv = get("pv", pvc["spec"]["volumeName"])
    require(
        pv["spec"]["persistentVolumeReclaimPolicy"] == "Retain" and pv["spec"]["claimRef"]["uid"] == uid,
        "refusing to release an unprotected volume",
    )
    kube(
        "delete",
        "--raw=/api/v1/namespaces/bayn/persistentvolumeclaims/" + name,
        "-f",
        "-",
        body={"apiVersion": "v1", "kind": "DeleteOptions", "preconditions": {"uid": uid}},
    )
    kube(
        "wait",
        "pv/" + pv["metadata"]["name"],
        "--for=jsonpath={.status.phase}=Released",
        "--timeout=120s",
    )


def rebind(source, target):
    meta = source["metadata"]
    name = meta["name"]
    new_pv = target["spec"]["volumeName"]
    annotations = {
        k: v
        for k, v in meta.get("annotations", {}).items()
        if k.startswith("cnpg.io/") or k == "description"
    }
    claim = {
        "apiVersion": "v1",
        "kind": "PersistentVolumeClaim",
        "metadata": {
            "name": name,
            "labels": meta.get("labels", {}),
            "annotations": annotations,
            "ownerReferences": meta.get("ownerReferences", []),
        },
        "spec": {
            "accessModes": source["spec"]["accessModes"],
            "storageClassName": "ssd",
            "resources": source["spec"]["resources"],
            "volumeName": new_pv,
        },
    }
    release(target)
    release(source)
    pv = get("pv", new_pv)
    require(
        pv["spec"]["claimRef"]["uid"] == target["metadata"]["uid"]
        and pv["spec"]["persistentVolumeReclaimPolicy"] == "Retain"
        and pv["status"]["phase"] == "Released",
        "unexpected staging PV after release",
    )
    patch_pv(
        pv,
        "claimRef",
        {"apiVersion": "v1", "kind": "PersistentVolumeClaim", "namespace": "bayn", "name": name},
    )
    kube("create", "-f", "-", body=claim)
    kube("wait", "pvc/" + name, "--for=jsonpath={.status.phase}=Bound", "--timeout=120s")
    rebound = get("pvc", name)
    require(rebound["spec"]["volumeName"] == new_pv, "unexpected destination")
    check_bound(rebound, "ssd", CLAIMS[name])


def run(action, name, directory):
    size = CLAIMS[name]
    source = get("pvc", name)
    src = check_bound(source, "rook-ceph-block" if name == EVIDENCE else "local-path", size)
    if action == "stage":
        stage(name, size)
    target = get("pvc", "bayn-ssd-" + name)
    require(
        target["metadata"]["labels"]["bayn.proompteng.ai/copy-source"] == name, "unowned staging claim"
    )
    dst = check_bound(target, "ssd", size)
    if action == "stage":
        for pv in [src, dst]:
            if pv["spec"]["persistentVolumeReclaimPolicy"] != "Retain":
                patch_pv(pv, "persistentVolumeReclaimPolicy", "Retain")
        return
    require(
        all(pv["spec"]["persistentVolumeReclaimPolicy"] == "Retain" for pv in [src, dst]),
        "unprotected PV",
    )
    offline(name)
    path = directory / (name + ".json")
    if action == "copy":
        require(not path.exists(), "receipt already exists")
        kube("create", "-f", "-", body=job(name))
        kube(
            "wait",
            "job/copy-" + name,
            "--for=jsonpath={.status.conditions[0].status}=True",
            "--timeout=14400s",
        )
        conditions = get("job", "copy-" + name)["status"]["conditions"]
        require(
            any(
                c["type"] in ("SuccessCriteriaMet", "Complete") and c["status"] == "True"
                for c in conditions
            ),
            f"copy failed for {name}",
        )
        kube("wait", "job/copy-" + name, "--for=condition=Complete", "--timeout=180s")
        proof = json.loads(kube("logs", "job/copy-" + name))
        require(proof["bytes"] > 0 and len(proof["sha256"]) == 64, "invalid proof")
        with path.open("x") as f:
            json.dump({"source": source, "target": target, "proof": proof}, f)
        print(name, proof["files"], proof["bytes"], proof["sha256"])
    else:
        receipt = json.loads(path.read_text())
        require(json.loads(kube("logs", "job/copy-" + name)) == receipt["proof"], "job receipt mismatch")
        for key, claim in [("source", source), ("target", target)]:
            prior = receipt[key]
            require(
                prior["metadata"]["uid"] == claim["metadata"]["uid"]
                and prior["spec"]["volumeName"] == claim["spec"]["volumeName"],
                "storage changed",
            )
        rebind(source, target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["stage", "copy", "rebind"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("claim", choices=CLAIMS)
    args = parser.parse_args()
    os.umask(0o077)
    require(
        args.directory.is_dir()
        and not args.directory.resolve().is_relative_to(Path(__file__).resolve().parents[2]),
        "provide an external private receipt directory",
    )
    require(
        subprocess.check_output(["kubectl", "config", "current-context"], text=True).strip() == CONTEXT,
        "wrong Kubernetes context",
    )
    run(args.action, args.claim, args.directory)
