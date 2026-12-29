# Rook-Ceph on Talos (galactic) Runbook

This runbook documents the current Rook-Ceph configuration for the Talos-based `galactic` cluster.

## Version rollout

The GitOps pins select Rook 1.21.4 and Ceph 21.2.0 Umbrella. The Ceph image is pinned to the
multi-architecture digest in `argocd/applications/rook-ceph/cluster-values.yaml`, shared by the daemons and toolbox.
Argo applies the operator and CSI resources before the CephCluster at wave 3. Rook then performs its native
daemon-by-daemon upgrade with the existing health checks. Keep `osd_max_scrubs=2` and the existing CephX generations.
After reconciliation, verify all daemon versions, 14 OSDs up/in, available clean PGs, and actual reads and writes
through the existing RBD, CephFS and RGW clients. A completed version rollout does not prove lower client latency.

Current Kubernetes and Talos access endpoints are tracked in
`docs/runbooks/galactic-kubernetes-access.md`. The Kubernetes node names below
still contain old `192.168.1.*` addresses, but the current LAN reachability path
uses the provider-managed `100.100.244.*` segment.

For a shared outage where Turin loses NVMe enumeration and Ceph, RBD filesystems,
host-local IPAM, and applications must be recovered in dependency order, use
[`galactic-storage-and-workload-recovery.md`](galactic-storage-and-workload-recovery.md) first. Return here only if the
incident requires Ceph-specific OSD or performance work.

For read-only diagnosis of Argo `Degraded`, PG recovery, or AgentRun artifact storage, start with
[Rook-Ceph degraded triage](rook-ceph-degraded-triage.md).

## Safety

Ceph will **wipe** any disks listed under `cephClusterSpec.storage.nodes[].devices`.

Do not include Talos install disks in the device list.

## Cluster nodes (Talos)

Control plane nodes:

1. `talos-192-168-1-85` (altra)
1. `talos-192-168-1-194` (ryzen)
1. `turin`

Storage OSD nodes in this configuration:

1. `talos-192-168-1-85`
1. `turin`

Monitor placement:

1. `talos-192-168-1-194` is included in MON placement and intentionally not assigned OSDs.

## Disks used for OSDs

`talos-192-168-1-85`:

1. `/dev/disk/by-id/ata-ST24000NM000C-3WD103_ZXA12R7C` (HDD)
1. `/dev/disk/by-id/ata-ST24000NM000C-3WD103_ZXA0LKW9` (HDD)
1. `/dev/disk/by-id/ata-ST24000NM000C-3WD103_ZXA0HS7E` (HDD)

The 4TB NVMe (`nvme-CT4000P3PSSD8_2402E88D0863`) is the BlueStore DB/WAL metadata device for the three HDD OSDs on this host.

Talos install disk on `talos-192-168-1-85`:

1. Exclude the Talos system disk. Identify it by the live system disk resource and stable device ID.

`turin`:

1. `/dev/disk/by-id/ata-ST24000NM000C-3WD103_ZXA0NL5D` (HDD)
1. `/dev/disk/by-id/ata-ST24000NM000C-3WD103_ZXA0MZ1M` (HDD)
1. `/dev/disk/by-id/ata-ST24000NM000C-3WD103_ZXA0LVM9` (HDD)

The 1TB Kingston NVMe (`nvme-KINGSTON_SNV3S1000G_50026B76878F0B27`) is the BlueStore DB/WAL metadata device for Turin's three HDD OSDs.

### SAS SSD inventory and commissioning

Each storage host has three 24 TB HDDs and four 3.84 TB HPE `VO003840JWZJK` SAS SSDs. The SSDs keep
BlueStore data, DB and WAL together on each device. Only the HDD entries specify `metadataDevice`.
The drive allowlist lives in `argocd/applications/rook-ceph/cluster-values.yaml`. Use stable
`/dev/disk/by-id/wwn-*` links because Linux names can change between boots. Never select the U.2
Microns, install disks, local scratch devices or shared HDD DB devices as new OSDs. Turin's two 256 GB
scratch NVMes are for rebuildable local data only. Keep durable databases, Kafka, registry storage and
other replicated data off those devices.

1. Verify the HDD-only rules and healthy clients first. Match each WWN and host to Talos disk inventory,
   then check size, model, rotational flag, health, holders, partitions and signatures with read-only
   `lsblk`, `smartctl`, `wipefs -n` and `blkid -p`. Stop on a mismatch or unexpected content.
1. Only merge the approved allowlist after confirming the intended disks can be initialized. Let Argo CD
   sync the CephCluster. Rook prepares the devices. Never wipe by `/dev/sdX`.
1. Before exposing SSD storage, verify all 14 OSDs are up/in, four SSDs per host, each original pool
   still takes `default~hdd`, and every HDD block and DB mapping matches the preflight inventory.

```bash
toolbox() { kubectl --context galactic-lan -n rook-ceph exec deploy/rook-ceph-tools -- ceph "$@"; }
toolbox osd tree
toolbox osd crush tree --show-shadow
toolbox osd metadata -f json | jq '.[] | [.id,.hostname,.device_ids,.devices,.bluefs_db_dev_node]'
toolbox osd crush rule dump -f json | jq '.[] | [.rule_name, (.steps[] | select(.op=="take").item_name)]'
toolbox osd dump -f json | jq '.pools[] | [.pool_name,.crush_rule,.size]'
toolbox health detail
```

If an OSD is missing, inspect the prepare job and device links. Removing a WWN from Git does not undo
initialization. Do not purge a live OSD. Once a pool is in use, migrate its data and verify `safe-to-destroy`
before planning an approved removal.

## RBD storage tiers

| PVC storage class | RBD pool      | Placement              |
| ----------------- | ------------- | ---------------------- |
| `hdd` (default)   | `replicapool` | Three HDDs per host    |
| `ssd` (opt-in)    | `ssd`         | Four SAS SSDs per host |

Omit `storageClassName` to use HDD. Set `spec.storageClassName: ssd` on a **new** claim for SSD.
Both classes use KRBD and place one replica on each host. Two copies give the SSDs a nominal
15.36 TB before overhead, reserved space and fullness limits. Use `ceph df detail` for current availability.

Existing `rook-ceph-block` claims still use `replicapool`. Keep their class for explicit references and
expansion. CephFS and RGW stay on HDD. To move a workload later, use an application-consistent copy
to a separate claim, verify the data and retain the source through cutover. Renaming a bound PVC's
class does not move its blocks.

Verify new claims after provisioning. Check the PV's `spec.csi.volumeAttributes.pool` and the active
and intended replicas. Every SSD placement group must have two OSDs from different hosts. Existing
pool rules should still take `default~hdd`. Verify a disposable RWO claim by writing a checksummed file
on one host, removing the writer, mounting it on the other host and comparing the checksum. Remove
the test claim and verify its PV is deleted. Do not remove the pool or any existing claims.

```bash
kubectl --context galactic-lan -n rook-ceph get storageclass
kubectl --context galactic-lan -n rook-ceph get cephblockpool replicapool ssd
toolbox() { kubectl --context galactic-lan -n rook-ceph exec deploy/rook-ceph-tools -- ceph "$@"; }
toolbox osd crush rule dump ssd
toolbox osd pool get ssd size
toolbox osd pool get ssd min_size
toolbox df detail
check_replicas() {
  local pool=$1 class=$2 hosts
  hosts=$(toolbox osd crush tree --show-shadow -f json | jq -ce --arg suffix "~$class" '
    [.nodes[] | select(.type == "host" and (.name | endswith($suffix))) | .children]
    | select(length == 2 and all(.[]; length > 0))') || return 1
  toolbox pg ls-by-pool "$pool" -f json | jq -e --argjson hosts "$hosts" '
    def paired:
      . as $replicas | length == 2 and
      all($hosts[]; . as $ids | ([$replicas[] | select(. as $o | $ids | index($o))] | length) == 1);
    .pg_ready and (.pg_stats | length > 0) and
    all(.pg_stats[]; (.state | startswith("active+")) and (.up | paired) and (.acting | paired))'
}
check_replicas replicapool hdd
check_replicas ssd ssd
```

### One-time isolation of the original six HDDs

Before admitting another device class, merge the HDD pool declarations and verify `hdd` is the sole default.
Rook's [device class setting](https://rook.io/docs/rook/v1.21/CRDs/Block-Storage/ceph-block-pool-crd/)
alone does not rewrite existing rules with `enableCrushUpdates` off. Use Ceph's
[CRUSH reclassification](https://docs.ceph.com/en/latest/rados/operations/crush-map-edits/) once on the
original six-OSD map. This keeps bucket IDs for HDD placement, including EC, manager and gateway pools.
A conventional replacement with new rule or bucket IDs could move existing data.

```bash
kubectl --context galactic-lan -n rook-ceph get storageclass
backup=$(mktemp -d "$HOME/galactic-crush.XXXXXXXX")
devices/galactic/scripts/ceph-isolate-hdd.sh "$backup/check"
# Only after the check reports identical placement for every PG:
devices/galactic/scripts/ceph-isolate-hdd.sh "$backup/commit" --commit
kubectl --context galactic-lan -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd crush rule dump
kubectl --context galactic-lan -n rook-ceph exec deploy/rook-ceph-tools -- ceph -s
```

The script verifies a private off-cluster backup, compares every raw, up and acting set offline and checks
the map version on write. Stop if any original rule takes a root other than `default~hdd`, a PG loses
availability or any original OSD goes down. Never replay this conversion on a mixed cluster. To roll
back before adding disks, verify `shasum -a 256 -c SHA256SUMS` in the commit backup directory, confirm the
only CRUSH change was this conversion and all six original OSDs are still up/in, then feed `before.bin`
to `ceph osd setcrushmap <current-crush-version> -i -` in the toolbox. After any topology change, a stale
map can remove live OSDs. Repair the current map instead.

For `cephfs-data-ec` also check `ceph osd erasure-code-profile get cephfs-data-ec_ecprofile`. Rook 1.21.4
can report `failed to set ec-profile` when the original profile lacks the new class. The profile records
placement separately from the active rule. On Galactic, after verifying rule 3 took `default~hdd`, we
backed up the profile and compared the monitor-normalized proposal without overwrite permission.
The only change was `crush-device-class` from empty to `hdd`. We then committed that placement label and
verified the complete profile against the proposal. Preserve the original `jerasure` plugin, `reed_sol_van`,
`k=4`, `m=1`, `w=8`, `osd` failure domain, alignment and stripe width. Changing the codec on a populated pool
can corrupt data. Require `CephFilesystem`, `CephBlockPool` and `CephObjectStore` to return to `Ready`
before adding devices.

## Replication settings (2 storage hosts)

Because OSDs are only on 2 hosts, any pools with `failureDomain: host` must use replicated size `2` (not `3`).

Current values live in:

1. `argocd/applications/rook-ceph/cluster-values.yaml`

## GitOps locations

Rook-Ceph app:

1. `argocd/applications/rook-ceph`

ApplicationSet placement:

1. `argocd/applicationsets/bootstrap.yaml` (contains the `rook-ceph` app entry)

Rook operator and cluster chart versions:

1. `argocd/applications/rook-ceph/kustomization.yaml`

RWX performance workflow:

1. `docs/runbooks/rook-ceph-rwx-performance.md`

For host and client-volume counters and timestamped RBD mappings, use
[`ceph-performance-telemetry.md`](ceph-performance-telemetry.md).

## Scrub Catch-Up Posture

Deep scrubs use `osd_scrub_chunk_min=5` and `osd_scrub_chunk_max=5`, while retaining three concurrent
scrubs per OSD. Keep both bounds explicit when restoring this baseline: removing a key alone does not establish that
Ceph's persistent config store has reset. [Ceph's Tentacle reference](https://docs.ceph.com/en/tentacle/rados/configuration/osd-config-ref/#confval-osd_scrub_chunk_max)
documents the chunk-size tradeoff between scrub throughput and client latency. These bounds update at runtime.

Deep scrubs use `osd_deep_scrub_stride=4194304` (4 MiB), matching the common object size in the large pools.
Ceph 20.2.4 [reads one stride and reschedules when more data remains](https://github.com/ceph/ceph/blob/v20.2.4/src/osd/ReplicatedBackend.cc#L774-L806).
The default 512 KiB stride splits a 4 MiB object across eight data reads; the larger stride reduces that overhead
without increasing the number of objects held in a scrub batch. A larger individual read can delay clients, so
compare native `scrub_replicated_read_bytes` and `scrub_replicated_read_cnt` deltas, per-PG progress and equal-duration
client-latency windows. Reservation waits alone do not prove a stalled scan. Reject a throughput gain accompanied
by worse WAL fsync, synchronous replication waits or application deadlines; restore an explicit
`osd_deep_scrub_stride: "524288"` through reviewed GitOps if the change regresses. Removing the key does not prove
Ceph's persistent store has reset. The stride updates at runtime; keep the OSD rollout annotation unchanged.

For a reviewed latency trial, compare equal-duration windows of WAL fsync, synchronous replication waits, commit and
inference-admission latency, deadline failures and scrub progress. Retain the three-reservation cap and durability
settings. If the candidate does not demonstrate a useful improvement, restore both bounds to an explicit `5` through
reviewed GitOps. A healthy rollout or an isolated lower mean does not establish recovery of application deadlines.

The shared HDD cluster uses Ceph's built-in `high_client_ops` profile to protect application latency while
continuing scrub catch-up. Scrubs can start at any hour: `osd_scrub_begin_hour=0` and `osd_scrub_end_hour=0`.
Each OSD allows three local and three replica scrub reservations to catch up with overdue deep scrubs.
The seven-day deep-scrub interval and overdue health alerts remain enabled.

Scrubbing and deep scrubbing belong to mClock's background best-effort class, alongside backfill, snaptrim and PG
deletion. Ceph Tentacle defines the built-in profile as follows:

| mClock class                            | Reservation | Weight | Limit     |
| --------------------------------------- | ----------- | ------ | --------- |
| Client                                  | 60%         | 2      | Unlimited |
| Background recovery                     | 40%         | 1      | Unlimited |
| Background best-effort, including scrub | 5%          | 4      | 70%       |

These are the built-in scheduler parameters, not independent physical bandwidth partitions. Background work can
consume idle capacity up to its profile limit; 5% is not a fixed scrub bandwidth cap. Verify the effective parameters
on every OSD rather than inferring them from the profile name. Client latency and advancing per-PG scrub timestamps
are both acceptance requirements. A stalled backlog fails acceptance even when application latency improves.

Rook applies the profile through `cephClusterSpec.cephConfig`. Keep the completed
`ops.proompteng.ai/osd-config-revision: scrub-catchup-v1` annotation unchanged. This profile change is runtime-updatable
and does not require restarting OSDs.

### Migrate from the custom profile

Merge and reconcile the reviewed GitOps change first. Confirm the live CephCluster requests `high_client_ops`.
Removing custom keys from Git alone does not prove that Ceph's monitor config store has dropped them. For an
explicitly authorized profile migration, remove only the nine prior scheduler overrides from their verified `osd`
scope through the existing Galactic toolbox:

```bash
for service in client background_recovery background_best_effort; do
  for setting in res wgt lim; do
    kubectl --context galactic-lan -n rook-ceph exec deployment/rook-ceph-tools -- \
      ceph config rm osd "osd_mclock_scheduler_${service}_${setting}"
  done
done
```

Read the monitor config store and every running OSD's effective configuration afterward. A remaining per-OSD override
is drift to investigate, not permission to remove unrelated configuration. Preserve the calibrated HDD IOPS values,
all-day eligibility, concurrency, intervals and alerts. Do not disable WAL sync or application durability.

Compare equal-duration before/after windows of Restate WAL sync and append latency, OSD operation latency, host disk
queues and application errors. Record PG IDs with their last scrub/deep-scrub timestamps, active scrub states, overdue
counts and oldest overdue age. Require advancing scrub counters or completed scrub timestamps before accepting the change; retain overdue age
for the longer backlog trend.
For regression, revert the reviewed profile change and restore the exact prior nine custom values from its parent
commit; verify all OSDs again without changing the rollout annotation.

Current GitOps target in `argocd/applications/rook-ceph/cluster-values.yaml`:

1. `bluestore_cache_autotune: "true"`
1. `osd_mclock_profile: "high_client_ops"` without custom scheduler overrides
1. `osd_scrub_begin_hour: "0"` and `osd_scrub_end_hour: "0"`
1. `osd_max_scrubs: "2"` (paired with 14-day `deep_scrub_interval` on cold `cephfs-data0`)
1. `osd_scrub_chunk_min: "5"` and `osd_scrub_chunk_max: "5"`
1. `osd_deep_scrub_stride: "4194304"` (4 MiB)
1. `osd_mclock_max_sequential_bandwidth_hdd: "285212672"` (272MiB/s)
1. `osd/class:hdd` targets 48 GiB. `osd/class:ssd` targets 8 GiB. Keep `osd_memory_target` out of
   the unmasked `osd` section. Rook 1.21.4 can fail to assimilate a conflicting unmasked value on Ceph 21.2.
   Verify both masks with `ceph config dump` and check the effective value on every daemon.
1. `osd_scrub_auto_repair: "true"` with `osd_scrub_auto_repair_num_errors: "5"`
1. Each OSD requests one CPU. HDD pods request `48Gi` with a `60Gi` limit. SSD pods request `8Gi` with a `10Gi` limit.
1. Manager pod resources: request `500m` CPU and `1Gi` memory, limit `8Gi` (pinned to 100GbE hosts)
1. `rbd_default_map_options: "ms_mode=prefer-crc,read_from_replica=balance"` with `csi.readAffinity.enabled: false`
1. `rgw_enable_usage_log: "false"` with RGW and MDS pinned to 100GbE hosts (`network.proompteng.ai/100g: "true"`)
1. `replicapool` inline BlueStore compression (`compression_mode: aggressive`, `compression_algorithm: lz4`)
1. `hdd`, `ssd` and `rook-ceph-block` `imageFeatures: layering,exclusive-lock,object-map,fast-diff` with weekly staggered CSI-Addons space reclamation (`reclaimspace.csiaddons.openshift.io/schedule: "0 3 * * 0"`)

Do not leave recovery-only overrides in the Ceph config store after backfill is
done. In particular, remove these if they were set for a maintenance window:

1. `osd_mclock_override_recovery_settings`
1. `osd_max_backfills`
1. `osd_recovery_max_active`
1. `osd_recovery_max_active_hdd`
1. `osd_recovery_max_single_start`
1. `osd_recovery_op_priority`
1. `osd_recovery_sleep_hdd`
1. boosted scrub settings such as `osd_scrub_priority`, `osd_requested_scrub_priority`,
   `osd_scrub_chunk_min`, `osd_scrub_chunk_max`,
   or `osd_scrub_load_threshold`; retain the committed chunk bounds and deep-scrub stride above
1. boosted recovery scan/chunk settings such as `osd_backfill_scan_min`,
   `osd_backfill_scan_max`, and `osd_recovery_max_chunk`

The committed `osd_max_scrubs=2` target admits concurrent scans on disks serving synchronous database WAL. Compare application latency with scrub progress.
The built-in profile owns all nine
`osd_mclock_scheduler_*` settings; do not retain custom overrides in the monitor config store.
Recovery/backfill concurrency overrides are separate from this profile. Do not restore the old scrub time window.
The HDD bandwidth value is pinned to the Seagate Exos X24 24TB sustained
transfer spec, 285 MB/s / 272 MiB/s, so the mClock cost model does not fall
back to Ceph's conservative HDD default.

References:

1. Ceph mClock classes, custom profiles, and profile transitions: https://docs.ceph.com/en/tentacle/rados/configuration/mclock-config-ref/
1. Ceph BlueStore cache autotune and `osd_memory_target`: https://docs.ceph.com/en/latest/rados/configuration/bluestore-config-ref/
1. Seagate Exos X24 24TB sustained transfer rate: https://www.seagate.com/content/dam/seagate/en/content-fragments/products/datasheets/exos-x24/exos-x24-DS2080-2307US-en_US.pdf
1. Rook CephCluster `cephConfig`, OSD resources, and metadata-device configuration: https://rook.io/docs/rook/latest-release/CRDs/Cluster/ceph-cluster-crd/

Verify live state:

```bash
kubectl --context galactic-tailscale -n rook-ceph exec deploy/rook-ceph-tools -c rook-ceph-tools -- ceph -s
for osd_id in $(kubectl --context galactic-tailscale -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd ls); do
  printf 'osd.%s\n' "${osd_id}"
  kubectl --context galactic-tailscale -n rook-ceph exec deploy/rook-ceph-tools -c rook-ceph-tools -- \
    ceph config show "osd.${osd_id}" \
    | rg 'osd_memory_target|osd_mclock_profile|osd_mclock_scheduler_|osd_scrub_(begin|end)_hour|osd_max_scrubs'
done
kubectl --context galactic-tailscale -n rook-ceph get deploy -l app=rook-ceph-osd -o json \
  | jq -r '.items[] | .metadata.name as $n | .spec.template.spec.containers[] | select(.name=="osd") | [$n,.resources.requests.memory,.resources.limits.memory] | @tsv' \
  | sort
```

Expected readback:

1. `14 osds: 14 up, 14 in`.
1. No degraded, remapped, recovering, backfilling, undersized, or misplaced PGs.
1. Every OSD uses `high_client_ops`, its built-in shares above, and all-day scrub eligibility.
1. `osd_mclock_max_sequential_bandwidth_hdd` is `285212672`.
1. `osd_memory_target` is `51539607552` for HDDs and `8589934592` for SSDs.
1. `osd_scrub_auto_repair` is `true`.
1. `osd_scrub_auto_repair_num_errors` is `5`.
1. Any remaining recovery override drift is tracked separately from scrub progress.
1. Verify each OSD deployment against the memory settings for its device class.

## Deep-Scrub Progress Monitoring

`ceph -s` only reports how many PGs are currently deep-scrubbing and how many
are overdue. It does not expose a useful percent-complete progress bar for deep
scrub. When `PG_NOT_DEEP_SCRUBBED` is the only remaining health warning, use
the per-PG `objects_scrubbed` counter to verify that work is advancing.

Current health and active scrub count:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph -s
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail
```

Active deep-scrub PGs:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- bash -lc \
'ceph pg dump pgs_brief 2>/dev/null | awk "/scrubbing\\+deep/{print}"'
```

Per-PG progress counters:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- bash -lc \
'ceph pg dump pgs --format json 2>/dev/null |
 jq -r ".pg_stats[] | select(.state | contains(\"scrubbing+deep\")) |
 [.pgid, .stat_sum.num_objects, .objects_scrubbed, .scrub_schedule] | @tsv" |
 sort'
```

Sample the command twice a minute apart. Progress is visible when
`objects_scrubbed` increases for active PGs, even if the same PG IDs remain in
`active+clean+scrubbing+deep` and the top-level overdue count has not changed
yet. The overdue count usually drops only after full PG deep-scrubs complete.

Completion requires `PG_NOT_DEEP_SCRUBBED` to disappear and the previously overdue
PGs to have newer `last_deep_scrub_stamp` values in `ceph pg dump pgs --format json`.
An active scrub counter or Argo sync alone does not prove the backlog has cleared.
Keep the committed `osd_max_scrubs=3` target during catch-up. A PG marked
`scrubbing` may still be waiting for a replica reservation; check `scrub_schedule`
and each OSD's `dump_scrub_reservations` before counting it as an active scan.
Use the executable [runtime acceptance checks](galactic-storage-and-workload-recovery.md#scrub-progress-during-recovery)
to verify both reservation limits on all OSDs. The operator explicitly retained the three-reservation cap during
the October 26 alert investigation; latency regression does not authorize lowering it or disabling recovery-time
scrubs. Diagnose the storage path and compare client latency with scrub progress. A configured chunk size alone does
not prove application recovery.

Reference:

1. Ceph OSD scrub configuration, including `osd_max_scrubs` and scrub impact:
   https://docs.ceph.com/en/latest/rados/configuration/osd-config-ref/

## Install / rollout steps

1. Ensure you have verified the disk inventory on each node (example):

```bash
talosctl -n 192.168.1.85 get disks -o yaml
talosctl -n 192.168.1.203 get disks -o yaml
```

1. Enable `rook-ceph` in `argocd/applicationsets/bootstrap.yaml`.

1. Sync:

```bash
argocd app sync root
argocd app sync rook-ceph
```

1. Verify:

```bash
kubectl -n rook-ceph get pods
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph -s
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd tree
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph mgr module ls
```

The cluster enables the Ceph mgr `stats` module declaratively so `ceph fs perf stats` is available during RWX investigations.

## Turin BlueStore DB/WAL migration

Use this procedure when Turin OSDs are healthy but still run as single-device HDD BlueStore OSDs with no active `block.db`.

The preferred current procedure is the faster raw BlueStore DB attach/migrate runbook:
`docs/runbooks/rook-ceph-turin-bluestore-db-fast-migration.md`.

Rook applies `metadataDevice` when an OSD is prepared. It does not automatically retrofit an existing OSD onto a new DB/WAL device. For current raw-device Turin OSDs, prefer the BlueStore `block.db` attach/migrate path in the dedicated runbook. The remove, purge, targeted zap, and reprepare cycle below is a fallback only when the fast path cannot attach or migrate the DB device, or when the OSD must be rebuilt for another reason.

Do not migrate all three Turin OSDs at once. Do not wipe the whole Kingston NVMe. Do not run the historical three-OSD recreate flow unless the cluster is already degraded and the old OSD IDs are intentionally abandoned.

Target mapping for the current Turin migration:

| OSD     | HDD by-id                           | active block device | stale/suspect DB LV observed on `/dev/nvme2n1` |
| ------- | ----------------------------------- | ------------------- | ---------------------------------------------- |
| `osd.0` | `ata-ST24000NM000C-3WD103_ZXA0LVM9` | `/dev/sdd`          | `osd-db-bee41e04-e080-423b-a493-894495af0579`  |
| `osd.1` | `ata-ST24000NM000C-3WD103_ZXA0MZ1M` | `/dev/sdb`          | `osd-db-c515cd50-a905-42bf-bfd2-c4a2125af075`  |
| `osd.2` | `ata-ST24000NM000C-3WD103_ZXA0NL5D` | `/dev/sdc`          | `osd-db-98938ffa-1017-4e8d-9ad6-c2f7fe4ce2d5`  |

Preflight before each OSD:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph -s
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph pg stat
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd tree
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd perf
```

Required shape before continuing:

1. `HEALTH_OK`.
1. All PGs are `active+clean`.
1. No `recovery`, `backfill`, `remapped`, `misplaced`, `degraded`, or `undersized` PGs.
1. Argo CD has applied the Rook values containing Turin `metadataDevice`, OSD memory target, and CSI read affinity.
1. The previous OSD migration, if any, already proves `block.db` is active.

Pause GitOps and Rook reconciliation before manual OSD work. `rook-ceph` is
ApplicationSet-managed, and Argo CD is self-managed, so a child Application edit
or a raw `kubectl scale` can be reverted while maintenance is still running.
This follows Argo CD's documented skip-reconcile annotation, Rook's OSD removal
guidance to stop the operator when it may recreate an OSD, and Ceph's
`safe-to-destroy` gate for OSD removal.

```bash
kubectl -n argocd annotate application root argocd.argoproj.io/skip-reconcile=true --overwrite
kubectl -n argocd annotate application argocd argocd.argoproj.io/skip-reconcile=true --overwrite
kubectl -n argocd annotate application rook-ceph argocd.argoproj.io/skip-reconcile=true --overwrite
kubectl -n argocd scale deploy argocd-applicationset-controller --replicas=0
kubectl -n argocd scale statefulset argocd-application-controller --replicas=0
```

Set `scaleDownOperator: true` in
`argocd/applications/rook-ceph/operator-values.yaml` and render/apply only the
Rook operator Deployment, or patch the live Deployment replica count after Argo
is paused:

```bash
kubectl -n rook-ceph patch deploy rook-ceph-operator --type=merge -p '{"spec":{"replicas":0}}'
kubectl -n rook-ceph wait --for=delete pod -l app=rook-ceph-operator --timeout=180s
```

Verify the pause is actually held before touching any OSD:

```bash
kubectl -n argocd get sts argocd-application-controller -o custom-columns=NAME:.metadata.name,SPEC:.spec.replicas,READY:.status.readyReplicas
kubectl -n argocd get deploy argocd-applicationset-controller -o custom-columns=NAME:.metadata.name,SPEC:.spec.replicas,READY:.status.readyReplicas
kubectl -n rook-ceph get deploy rook-ceph-operator -o custom-columns=NAME:.metadata.name,SPEC:.spec.replicas,READY:.status.readyReplicas
```

All three must show `SPEC` `0`. If any controller returns to `1`, stop and fix
the pause first. Do not wait on Ceph while controllers are still able to re-add
or reweight the OSD.

While the operator is intentionally paused, operator-dependent helper commands
such as `kubectl rook-ceph ceph ...` may wait forever for an
`app=rook-ceph-operator` pod. Run Ceph commands through the toolbox instead:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail
```

Cycle exactly one OSD:

1. Mark the OSD out and wait for `active+clean`:

   ```bash
   OSD_ID=0
   kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd out "osd.${OSD_ID}"
   kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd crush reweight "osd.${OSD_ID}" 0
   kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd reweight "${OSD_ID}" 0
   ```

1. Confirm Ceph says it is safe to destroy:

   ```bash
   kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph pg dump pgs_brief --format json \
     | jq --argjson osd "${OSD_ID}" '[.pg_stats[] | select((.up|index($osd)) or (.acting|index($osd)))] | length'
   kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd safe-to-destroy "osd.${OSD_ID}"
   ```

   The PG mapping check should return `0`, but it does not replace
   `safe-to-destroy`. If `safe-to-destroy` reports that the cluster is not
   `active+clean`, continue only after accepting temporary reduced-redundancy
   risk. The default production path is to wait.

1. Stop the OSD deployment and purge the Ceph identity:

   ```bash
   kubectl -n rook-ceph scale deploy "rook-ceph-osd-${OSD_ID}" --replicas=0
   kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd purge "${OSD_ID}" --yes-i-really-mean-it
   ```

1. Use a temporary privileged Ceph pod pinned to Turin to zap only the matching HDD OSD block LV and the matching stale DB LV, if still present. Confirm with `ceph-volume lvm list --format json` before every zap.

1. Delete the temporary zap pod, restart or rerun the Turin OSD prepare job, and let Rook reprepare the same HDD with `metadataDevice: /dev/disk/by-id/nvme-KINGSTON_SNV3S1000G_50026B76878F0B27`.

1. Verify the replacement OSD before moving to the next ID:

   ```bash
   NEW_OSD_ID=<new-or-reused-id>
   kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd metadata "${NEW_OSD_ID}" --format json-pretty
   OSD_POD="$(
     kubectl -n rook-ceph get pod \
       -l "app=rook-ceph-osd,ceph-osd-id=${NEW_OSD_ID}" \
       -o jsonpath='{.items[0].metadata.name}'
   )"
   kubectl -n rook-ceph exec "$OSD_POD" -- sh -lc 'ls -l /var/lib/ceph/osd/ceph-*/block*'
   kubectl -n rook-ceph exec "$OSD_POD" -- ceph daemon "osd.${NEW_OSD_ID}" config get bluefs_dedicated_db
   kubectl -n rook-ceph exec "$OSD_POD" -- ceph daemon "osd.${NEW_OSD_ID}" config get bluefs_single_shared_device
   ```

Acceptance for each replacement:

1. The OSD is `up` and `in` under host `turin`.
1. `block.db` exists in the OSD data directory.
1. `bluefs_dedicated_db=1`.
1. `bluefs_single_shared_device=0`.
1. The cluster returns to `HEALTH_OK` and all PGs are `active+clean`.

## Recovery: Talos node host jump (same disks, new hostname/IP)

Use this when the same hardware returns with a different Talos node name (example: `talos-192-168-1-202` -> `talos-192-168-1-203`) and Ceph shows the old host down.

Typical symptoms:

1. `ceph health detail` shows `1 host (N osds) down`, inactive/undersized PGs, or degraded data availability.
1. `ceph osd tree` still contains the old host name with down OSDs.
1. `kubectl get nodes` shows the replacement host (`...-203`) instead of the previous name (`...-202`).

Recovery flow:

1. Commit GitOps host updates first:

```bash
# Update the following file in Git:
# argocd/applications/rook-ceph/cluster-values.yaml
# - cephClusterSpec.placement.mon.nodeAffinity values
# - cephClusterSpec.storage.nodes[].name
argocd app sync rook-ceph
```

1. If OSD deployments for the new host do not appear, trigger an OSD prepare job for the new hostname with both env vars set correctly:

```bash
# Example from this incident
kubectl -n rook-ceph create job --from=job/rook-ceph-osd-prepare-talos-192-168-1-85 rook-ceph-osd-prepare-talos-192-168-1-203
kubectl -n rook-ceph set env job/rook-ceph-osd-prepare-talos-192-168-1-203 ROOK_NODE_NAME=talos-192-168-1-203 ROOK_CRUSHMAP_HOSTNAME=talos-192-168-1-203
kubectl -n rook-ceph delete pod -l job-name=rook-ceph-osd-prepare-talos-192-168-1-203
kubectl -n rook-ceph logs -f job/rook-ceph-osd-prepare-talos-192-168-1-203
```

1. Remove stale CRUSH host entry after new OSDs are up:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd crush rm talos-192-168-1-202
```

1. Validate end state:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd stat
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd tree
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph -s
```

## Recovery: HEALTH_ERR due to stale CephFS (`ceph-filesystem`) and `size=3` pools

This incident happened when a stale `CephFilesystem` (`ceph-filesystem`) existed in-cluster but was no longer managed in Git.
It left a CephFS filesystem with a failed MDS, which keeps Ceph in `HEALTH_ERR`.

Typical symptoms:

1. `kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail` reports `FS_DEGRADED`, `FS_WITH_FAILED_MDS`, and/or `MDS_ALL_DOWN` for `ceph-filesystem`.
1. `kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph fs ls` shows both `cephfs` and `ceph-filesystem`.
1. `ceph health detail` shows `active+undersized+degraded` PGs because some pools are still `size 3` (common: `.mgr` and `default.rgw.*`) while this cluster only has 2 OSD hosts.

Recovery flow:

1. Prune any stale Rook resources that are no longer in Git:

```bash
argocd app sync rook-ceph --prune
```

1. If `ceph fs ls` still shows `ceph-filesystem`, confirm there are no clients and the filesystem is unhealthy:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph fs status ceph-filesystem
```

1. Remove the stale filesystem from Ceph (destructive):

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph fs rm ceph-filesystem --yes-i-really-mean-it
```

1. If the Kubernetes CRs get stuck terminating, clear finalizers (emergency only):

```bash
kubectl -n rook-ceph patch cephfilesystemsubvolumegroup ceph-filesystem-csi --type=merge -p '{"metadata":{"finalizers":[]}}'
kubectl -n rook-ceph patch cephfilesystem ceph-filesystem --type=merge -p '{"metadata":{"finalizers":[]}}'
```

1. If `ceph health detail` still shows `PG_DEGRADED`, check for pools that are still `size 3`:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool ls detail | rg "size 3"
```

1. For a 2-host OSD cluster, shrink the affected pools to size 2 (emergency fix):

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set .mgr size 2
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set .mgr min_size 1

kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set default.rgw.log size 2
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set default.rgw.log min_size 1

kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set default.rgw.control size 2
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set default.rgw.control min_size 1

kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set default.rgw.meta size 2
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd pool set default.rgw.meta min_size 1
```

1. Make the fix reproducible (prevention): in `argocd/applications/rook-ceph/cluster-values.yaml`, set `cephClusterSpec.cephConfig.global.osd_pool_default_size: "2"` and `cephClusterSpec.cephConfig.global.osd_pool_default_min_size: "1"` for this 2-host OSD cluster.
1. Validate end state:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph -s
```

## Recovery: `MON_DISK_LOW` on a monitor node

This is the recovery runbook for monitor available-space warnings such as:

```text
HEALTH_WARN mon x is low on available space
```

1. Confirm the warning and current monitor warning thresholds:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail | rg "MON_DISK_LOW|mon .*low on available space"
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph config get mon mon_data_avail_warn
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph config get mon mon_data_avail_crit
```

1. Identify which monitor is low and check host usage for monitor paths:

```bash
MON_ID=f  # e.g. a, e, or f
MON_POD="$(kubectl -n rook-ceph get pods -l app=rook-ceph-mon -o jsonpath='{range .items[*]}{.metadata.name} {.metadata.labels.ceph_daemon} {.metadata.labels.ceph_daemon_id}{\"\\n\"}{end}' | awk -v mon=\"${MON_ID}\" '$2==\"mon\" && $3==mon {print $1}' | head -n1)"
kubectl -n rook-ceph exec "$MON_POD" -- sh -lc 'df -h / /run/ceph /var/lib/ceph /var/log/ceph'
kubectl -n rook-ceph exec "$MON_POD" -- sh -lc "du -h /var/lib/ceph/mon/ceph-${MON_ID} | sort -rh | head -n 50"
```

1. Run low-impact monitor cleanup steps:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph crash stat
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph crash archive all
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph tell mon.${MON_ID} compact
```

1. Recheck health and disk status:

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph health detail | rg "MON_DISK_LOW|HEALTH_"
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph -s
kubectl -n rook-ceph exec "$MON_POD" -- df -h /run/ceph
```

If usage remains near-warning after compaction, inspect node-level pressure and clean obvious node/system log buildup outside Ceph before moving monitor storage.
