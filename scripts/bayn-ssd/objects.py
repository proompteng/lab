"""Read-only Bayn RGW inventory. No credentials, object names or payloads leave the cluster."""

import argparse
import json
import subprocess

CONTEXT = "galactic-tailscale"
CLAIMS = (("bayn", "cnpg-bayn-db"), ("rook-ceph", "bayn-research-captures"))
PLACEMENT = "default-placement"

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


def verify_target(zone, group, pools, rules):
    if group["default_placement"] != PLACEMENT:
        raise ValueError("shared placement default changed")
    if PLACEMENT not in {item["name"] for item in group["placement_targets"]}:
        raise ValueError("Bayn placement missing from the zonegroup")
    target = {item["key"]: item["val"] for item in zone}[PLACEMENT]
    by_name = {pool["pool_name"]: pool["crush_rule"] for pool in pools}
    roots = {
        rule["rule_id"]: [s["item_name"] for s in rule["steps"] if s["op"] == "take"]
        for rule in rules
    }
    for role, pool in (
        ("index", target["index_pool"]),
        ("non-ec", target["data_extra_pool"]),
        ("data", target["storage_classes"]["STANDARD"]["data_pool"]),
    ):
        if pool != f"objectstore.rgw.buckets.{role}" or roots.get(
            by_name.get(pool)
        ) != ["default~hdd"]:
            raise ValueError(f"unverified HDD archive pool: {pool}")
    if roots.get(by_name.get("ssd")) != ["default~ssd"]:
        raise ValueError("unverified SSD volume pool")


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


def check_storage():
    verify_target(
        json.loads(tools(RGW + " zone get | jq .placement_pools")),
        json.loads(
            tools(RGW + " zonegroup get | jq '{default_placement,placement_targets}'")
        ),
        json.loads(tools("ceph osd pool ls detail -f json")),
        json.loads(tools("ceph osd crush rule dump -f json")),
    )
    members = json.loads(tools("ceph osd crush class ls-osd ssd -f json"))
    metadata = json.loads(tools("ceph osd metadata -f json"))
    verify_devices(members, metadata)


def bucket_stats(namespace, claim):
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
    if stats["placement_rule"] != PLACEMENT:
        raise ValueError(f"unexpected placement for {bucket}")
    usage = stats["usage"]
    main = usage["rgw.main"]
    if (
        stats["versioning"] != "off"
        or stats["bucket"] != bucket
        or main["num_objects"] <= 0
    ):
        raise ValueError("unexpected bucket identity, versioning or empty listing")
    return stats


def inventory(stats):
    usage = stats["usage"]
    main = usage["rgw.main"]
    return {
        "bucket": stats["bucket"],
        "id": stats["id"],
        "placement": stats["placement_rule"],
        "objects": main["num_objects"],
        "bytes": main["size"],
        "multipart": usage.get("rgw.multimeta", {}).get("num_objects", 0),
        "index_sha256": tools(
            RGW + " " + LIST.strip(),
            stats["bucket"],
            str(1 + sum(u["num_objects"] for u in usage.values())),
            str(main["num_objects"]),
            str(main["size"]),
        ),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command", choices=("placement", "inventory"), nargs="?", default="inventory"
    )
    args = parser.parse_args()
    if (
        subprocess.check_output(
            ["kubectl", "config", "current-context"], text=True
        ).strip()
        != CONTEXT
    ):
        raise SystemExit("wrong Kubernetes context")
    check_storage()
    buckets = [bucket_stats(*item) for item in CLAIMS]
    if args.command == "placement":
        print(
            "Verified SSD volume pool and devices, both Bayn buckets on HDD data, index and multipart pools"
        )
    else:
        print(json.dumps([inventory(stats) for stats in buckets], sort_keys=True))


if __name__ == "__main__":
    main()
