# Verify Bayn's session evidence and object storage

The session evidence PVC and the two S3 buckets have different owners. The PVC
`bayn-session-evidence-20261112-b35c37e1` holds private, immutable research evidence.
Copy it with the offline PVC worker. Keep its name, session labels, description, read-only
source and original retained PV. Check the receipt's file count, byte count and digest.

## Check both buckets

Run `python3 -B scripts/bayn-ssd/objects.py` before and after the maintenance window. It
resolves the bound backup and research claims, pins RGW's `objectstore` zone, and hashes
the complete sorted key, length, ETag and content-type inventory in the tools pod.
It checks the listed count and byte sum against RGW. The script also checks every
SSD OSD for separate DB or WAL devices. The shared HDD pool uses NVMe for its
BlueStore database, so the HDD CRUSH rule alone cannot establish NVMe independence.
Active backups, WAL archival,
retention and research uploads change this inventory. Compare frozen copies while
writers and retention are stopped. Keep receipts in private storage outside the checkout.

The [placement of an existing bucket is immutable](https://docs.ceph.com/en/latest/radosgw/placement/).
Both claims originally used the shared HDD `default-placement`. Creating an optional
[Rook placement](https://rook.io/docs/rook/latest/Storage-Configuration/Object-Storage-RGW/object-storage/#create-local-object-stores-with-pool-placements)
only affects buckets created with that placement. Preserve shared defaults and other
tenants. Never repoint a shared pool or edit bucket metadata to force a move. Each
bucket owner has a one-bucket quota. Replacement buckets require a separate authorized
destination and a plan for ongoing backup and WAL recovery.

## Validate a replacement before release

Resolve any multipart uploads with the backup or research owner before copying. Keep
the originals. An ETag can describe multipart assembly and cannot prove byte equality.
Run `scripts/bayn-ssd/objects_readback.py` inside the cluster with Python and boto3 for
each frozen source and destination. Supply the corresponding OBC's `BUCKET_NAME` as
`BAYN_OBJECT_BUCKET` and reference its existing `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` via the workload's Secret. Keep credentials in the cluster.

Compare the before and after object counts, bytes and `content_sha256`. The digest
covers every key, payload, user metadata, content headers, tags and ACL. Repeat the
index check to detect concurrent changes. Run `python3 -B scripts/bayn-ssd/objects.py
--require-ssd` after rebinding. It checks both current placements, the SSD data,
index and multipart pools, and the CRUSH rule. Prove a physical restore with archived
WAL and verify research reads before retiring any original.
