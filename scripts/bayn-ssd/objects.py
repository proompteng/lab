"""Read-only Bayn RGW inventory. No credentials, object names or payloads leave the cluster."""

import argparse
import json
import subprocess

CONTEXT = "galactic-tailscale"
CLAIMS = (("bayn", "cnpg-bayn-db"), ("rook-ceph", "bayn-research-captures"))
TARGET = "bayn-ssd"
POOL = "bayn-ssd-rgw"

# The tools pod has an unrelated default zone. Always pin the OBC's store.
RGW = "radosgw-admin --rgw-zone=objectstore --rgw-zonegroup=objectstore"
LIST = """
    bucket list --bucket="$1" --max-entries="$2" |
    jq -cer '
      [.[] | select(.meta.category == 1)] | sort_by(.name) |
      if length != ($expected|tonumber) or
         (map(.meta.accounted_size) | add) != ($bytes|tonumber) or
         any(.[]; .exists != true or .meta.storage_class != "STANDARD" or
            (.meta.etag|length) == 0 or .instance != "")
      then error("RGW index incomplete or changed")
      else .[] | [.name, .meta.accounted_size, .meta.etag, .meta.content_type]
      end' --arg expected "$3" --arg bytes "$4" |
    sha256sum | cut -d' ' -f1
"""


def kube(namespace, *args):
    return subprocess.check_output(
        ["kubectl", "--context", CONTEXT, "-n", namespace, *args],
        text=True,
        timeout=180,
    ).strip()


def tools(command, *args):
    return kube(
        "rook-ceph",
        "exec",
        "deploy/rook-ceph-tools",
        "--",
        "bash",
        "-euo",
        "pipefail",
        "-c",
        command,
        "objects",
        *args,
    )


def verify_target(zone, group, rules):
    if group["default_placement"] != "default-placement":
        raise ValueError("shared placement default changed")
    if TARGET not in {item["name"] for item in group["placement_targets"]}:
        raise ValueError("Bayn placement missing from the zonegroup")
    mapping = {item["key"]: item["val"] for item in zone}
    target = mapping[TARGET]
    prefix = f"{POOL}:objectstore.{TARGET}."
    if (
        target["index_pool"] != prefix + "index"
        or target["data_extra_pool"] != prefix + "data.non-ec"
        or target["storage_classes"]["STANDARD"]["data_pool"] != prefix + "data"
        or [s["item_name"] for s in rules["steps"] if s["op"] == "take"]
        != ["default~ssd"]
    ):
        raise ValueError("unverified SSD data, index or multipart placement")


def verify_devices(members, metadata):
    rows = {entry["id"]: entry for entry in metadata if entry["id"] in members}
    if not members or set(rows) != set(members):
        raise ValueError("missing SSD OSD metadata")
    for row in rows.values():
        if (
            not row.get("devices")
            or row["devices"] != row["bluestore_bdev_devices"]
            or "nvme" in row["devices"]
            or row["bluefs_dedicated_db"] != "0"
            or row["bluefs_dedicated_wal"] != "0"
        ):
            raise ValueError(f"OSD {row['id']} uses NVMe or separate DB/WAL devices")


def check_ssd_devices():
    members = json.loads(tools("ceph osd crush class ls-osd ssd -f json"))
    metadata = json.loads(tools("ceph osd metadata -f json"))
    verify_devices(members, metadata)


def inventory(namespace, claim):
    obc = json.loads(kube(namespace, "get", "obc", claim, "-o", "json"))
    bucket = obc["spec"]["bucketName"]
    if (
        obc["status"]["phase"] != "Bound"
        or obc["spec"]["storageClassName"] != "rook-ceph-bucket"
    ):
        raise ValueError("unbound or unexpected OBC")
    if (claim == "cnpg-bayn-db" and bucket != "cnpg-bayn") or (
        claim == "bayn-research-captures"
        and not bucket.startswith("bayn-research-captures-")
    ):
        raise ValueError("unexpected Bayn bucket")
    stats = json.loads(tools(RGW + ' bucket stats --bucket="$1"', bucket))
    usage = stats["usage"]
    main = usage["rgw.main"]
    if (
        stats["versioning"] != "off"
        or stats["bucket"] != bucket
        or main["num_objects"] <= 0
    ):
        raise ValueError("unexpected bucket identity, versioning or empty listing")
    limit = 1 + sum(u["num_objects"] for u in usage.values())
    digest = tools(
        RGW + " " + LIST.strip(),
        bucket,
        str(limit),
        str(main["num_objects"]),
        str(main["size"]),
    )
    return {
        "bucket": bucket,
        "id": stats["id"],
        "placement": stats["placement_rule"],
        "objects": main["num_objects"],
        "bytes": main["size"],
        "multipart": usage.get("rgw.multimeta", {}).get("num_objects", 0),
        "index_sha256": digest,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require-ssd", action="store_true")
    args = parser.parse_args()
    if (
        subprocess.check_output(
            ["kubectl", "config", "current-context"], text=True
        ).strip()
        != CONTEXT
    ):
        raise SystemExit("wrong Kubernetes context")
    rows = [inventory(*item) for item in CLAIMS]
    print(json.dumps(rows, sort_keys=True))
    check_ssd_devices()
    if args.require_ssd:
        if any(row["placement"] != TARGET or row["multipart"] for row in rows):
            raise SystemExit(
                "Bayn objects still on another placement or multipart uploads pending"
            )
        zone = json.loads(tools(RGW + " zone get | jq .placement_pools"))
        group = json.loads(
            tools(RGW + " zonegroup get | jq '{default_placement,placement_targets}'")
        )
        rule = json.loads(tools(f"ceph osd pool get {POOL} crush_rule -f json"))[
            "crush_rule"
        ]
        rules = json.loads(tools('ceph osd crush rule dump "$1" -f json', rule))
        verify_target(zone, group, rules)


if __name__ == "__main__":
    main()
