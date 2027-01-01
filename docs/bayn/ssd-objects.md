# Bayn storage and archive recovery

Bayn uses the Ceph `ssd` RBD pool for active volumes and the existing private HDD buckets
for cold data. The shared HDD OSDs use NVMe for BlueStore metadata. Keep those devices
separate from the Bayn volume inventory.

## Find a cutover archive

[The archive manifest](ssd-archives.sha256) pins each private object and its JSON receipt by
SHA-256. Each receipt records the original volume identity, file count, byte count and
source digest.

| Data | Location | Recovery boundary |
| --- | --- | --- |
| PostgreSQL | `cnpg-bayn/bayn-db-live/` | Use the [Barman base backup and WAL](cnpg-backup-restore.md) within the 14-day recovery window. |
| TigerBeetle | `cnpg-bayn/bayn-ledger-archive/cutover-20270101/` | Restore all three stopped ordinals together in an isolated environment. Keep them outside Barman's managed prefix. |
| Historical replica 1 | `cnpg-bayn/bayn-ledger-archive/ryzen-handoff-20261229/` | Pre-handoff evidence only. Never mix this older replica with the cutover set or production. |
| Private session study | `bayn-research-captures` bucket claim, under `captures/v1/legacy-pvc-archive/cutover-20270101/` | Keep the bound SSD study claim `bayn-session-evidence-20261112-b35c37e1`, its labels and description. Mount it read-only. |

Use the owning bucket's credentials only inside the cluster. Download the exact archive and
its receipt into private scratch space and verify both SHA-256 values before extracting.
Check the receipt's file count, byte count and ledger file digest where applicable. Never
attach a historical replica to the running ledger. Valkey's expired cache entries have no
archive.

## Check placement while writers run

Run `python3 -B scripts/bayn-ssd/objects.py placement` with context `galactic-tailscale`.
It verifies both bucket claims, their RGW placement and the CRUSH rules for the data, index,
multipart and SSD pools. It checks the SSD devices for separate DB or WAL devices.
Use `kubectl --context galactic-tailscale -n bayn get pvc` to check active claims separately.

## Compare frozen copies

Run `python3 -B scripts/bayn-ssd/objects.py inventory` on each frozen copy. The default
command performs the same check. It hashes the sorted key, length, ETag and content type
inside the tools pod and rejects a count or byte mismatch. Backups and WAL archival change
the index during normal operation.

For a full content comparison, resolve outstanding multipart uploads with their owner.
Run `scripts/bayn-ssd/objects_readback.py` inside the cluster with Python and boto3.
Supply the bucket claim's `BUCKET_NAME` as `BAYN_OBJECT_BUCKET` and reference the existing
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` through the workload Secret. Compare
object counts, bytes and `content_sha256` across both reads. The digest includes every
payload, key, user metadata, content headers, tags and ACL. Keep receipts private.
