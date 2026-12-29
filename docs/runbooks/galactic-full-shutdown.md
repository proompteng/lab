# Supervised full shutdown and restart of Galactic

Use this for a planned outage of Ryzen, Altra and Turin together. The second shutdown costs etcd
quorum. Stopping one storage host can make pools unavailable. For a single failed node use
[storage and workload recovery](galactic-storage-and-workload-recovery.md) instead.
This sequence preserves the current cluster, all claims and OSD identities. Never bootstrap etcd,
recreate OSDs or enroll newly attached disks during restart.

## 1. Capture a recovery receipt

Confirm off-cluster backups, console and power access, original boot entries and a rollback path for
the wiring. Keep the router, switch and operator machine powered. Schedule around backup and trading
windows. Check for outstanding writes, accepted runs and open exposure before taking systems offline.
An etcd snapshot does not cover volume contents.

Use Bash on the LAN. Confirm the [access map](galactic-kubernetes-access.md) and check each endpoint
against its machine before changing anything. Store all output in private encrypted storage outside Git.

```bash
set -euo pipefail
umask 077
kubectl config current-context
galactic_kube() { kubectl --context galactic-lan -n "$@"; }
cephctl() { galactic_kube rook-ceph exec deploy/rook-ceph-tools -- ceph "$@"; }
galactic_talos() { local ip=$1; shift; talosctl --context ryzen -e "$ip" -n "$ip" "$@"; }
voters=100.100.244.141,100.100.244.142,100.100.244.190
check_etcd() { talosctl --context ryzen -e 100.100.244.141 -n "$voters" etcd status; }
galactic_kube default get nodes -o wide
check_etcd
cephctl -s
cephctl health detail
cephctl osd tree
receipt=$(mktemp -d "${HOME}/galactic-outage.XXXXXXXX")
printf 'Save this location privately %s\n' "$receipt"
inventory() {
  for ip in 100.100.244.141 100.100.244.142 100.100.244.190; do
    galactic_talos "$ip" get disks -o json | jq -r --arg ip "$ip" '
      select(.metadata.id | test("^(sd|nvme)")) |
      [$ip,.spec.model,.spec.serial,([.spec.symlinks[]? | select(contains("/by-id/"))] | sort | join(","))] | @tsv'
  done | LC_ALL=C sort
}
inventory > "$receipt/disks.before"
cephctl osd dump -f json | jq '.flags' > "$receipt/flags.before"
galactic_kube default get nodes -o json | jq '[.items[] | {name:.metadata.name,uid:.metadata.uid,
  cordoned:(.spec.unschedulable // false),boot:.status.nodeInfo.bootID}]' > "$receipt/nodes.before"
galactic_kube default get deploy,sts,rs,cronjobs,jobs,scheduledbackups.postgresql.cnpg.io,clusters.postgresql.cnpg.io,flinkdeployments,virtualmachines.kubevirt.io,microvms.runtime.proompteng.ai -A -o json |
  jq '[.items[] | {kind,ns:.metadata.namespace,name:.metadata.name,uid:.metadata.uid,
    owners:.metadata.ownerReferences,replicas:.spec.replicas,suspend:.spec.suspend,
    hibernation:.metadata.annotations["cnpg.io/hibernation"],jobState:.spec.job.state,
    runStrategy:.spec.runStrategy,desiredState:.spec.desiredState,slot:.spec.slot}]' > "$receipt/workloads.before"
galactic_kube default get pods,pvc -A -o json | jq '[.items[] | {kind,ns:.metadata.namespace,name:.metadata.name,
  uid:.metadata.uid,owners:.metadata.ownerReferences,node:.spec.nodeName,pv:.spec.volumeName,
  claims:[.spec.volumes[]?.persistentVolumeClaim.claimName // empty]}]' > "$receipt/storage.before"
snapshot_etcd() {
  galactic_talos 100.100.244.141 etcd snapshot "$receipt/$1.db"
  test -s "$receipt/$1.db"
  (cd "$receipt" && shasum -a 256 "$1.db" > "$1.sha256" && shasum -a 256 -c "$1.sha256")
}
snapshot_etcd before
(cd "$receipt" && shasum -a 256 ./*.before > inventory.sha256 && shasum -a 256 -c inventory.sha256)
```

Also save relevant application sync state, active Jobs, operator ownership, Lease and volume identities
before touching them. For each override record the namespace, kind, name, UID, old value (including
absence), requested value and verified outcome. Prepare the inverse before writing. Enter it in the
restore list only after readback. Protect the completed list with a checksum. Treat it as an inventory
in shutdown order. **Never replay it as a script.**

Require three Ready voters with one leader, stable actual monitor quorum, every expected OSD up/in
and PGs active+clean. Record and investigate warnings and separately authorize any exception.
In December a Ready mon-t Pod had dropped out of quorum. A Pod count alone missed it.

## 2. Quiesce writers, then storage

1. Finish syncs and pause promotions. Save counts, then scale down the two Kargo Deployments
   (`kargo-controller` and `kargo-management-controller`), `argocd-applicationset-controller`
   and the `argocd-application-controller` StatefulSet. Verify reconciliation is idle. Suspend only
   active CronJobs and CNPG ScheduledBackups and account for autoscalers and missed runs. Suspending
   a running Job can terminate its Pod and fail the Job. Prefer verified completion.
2. Stop producers before consumers and their backing stores. Stop automation and CI, complete active
   writes and check broker reconciliation without changing trading policy. Suspend each running
   FlinkDeployment via `spec.job.state=suspended`, verify savepoints, halt Pelican through its
   run strategy and require authenticated Tengri sleep. Capture the Tengri binding and the six claim
   UIDs. Losing a slot Pod loses its local RAM snapshot. Arrange retained-home recovery **before**
   any shutdown that requires terminating those Pods to detach storage.
3. Stop owning operators before their managed replicas when required. Preserve quorum until clients
   finish. Stop Temporal before draining Cassandra, verify drain **on each ordinal** before scaling,
   and retain the Kafka claims while stopping Strimzi and brokers. Hibernate CNPG clusters with
   `cnpg.io/hibernation=on` while the operator is running. Verify hibernation conditions. Leave
   networking, DNS, admission, storage and their dependencies available until clients have exited.
4. Stop remaining PVC consumers including the registry. Inspect Jobs, standalone Pods and managed
   ReplicaSets. Check all Ceph attachments, CephFS sessions, RBD watchers and S3 writers. Resolve
   every user of storage before stopping CSI. Never force detach a volume or break a lock.
5. Record whether `noout` was present. Only if absent, run `cephctl osd set noout` and record its
   removal. Stop `rook-ceph-operator`, then `ceph-csi-controller-manager` and the add-ons controller.
   Stop RGW, MDS, exporters, crash collectors and both CSI ctrlplugin Deployments. Leave node plugins
   intact. Stop OSDs, then managers, then monitors. Verify termination at each step and check for
   recreation. Capture the final etcd snapshot while the API can still commit writes.

Use one reviewed target per change. Guard scales with the captured UID and a freshly inspected
resourceVersion. For fields outside `scale` use JSON Patch tests for UID, resourceVersion and
the expected field. Re-read on conflict. Example preconditions and checks follow.

```bash
scale_checked() {
  local ns=$1 resource=$2 uid=$3 prior=$4 desired=$5 rv
  rv=$(galactic_kube "$ns" get "$resource" -o json | jq -er --arg uid "$uid" --argjson prior "$prior" '
    select(.metadata.uid==$uid and .metadata.deletionTimestamp==null and .spec.replicas==$prior)
    | .metadata.resourceVersion') || return 1
  galactic_kube "$ns" scale "$resource" --resource-version="$rv" --current-replicas="$prior" --replicas="$desired"
  galactic_kube "$ns" get "$resource" -o json | jq -e --arg uid "$uid" --argjson n "$desired" '
    .metadata.uid==$uid and .spec.replicas==$n'
}
galactic_kube default get volumeattachments -o json | jq -r '
  .items[] | select(.spec.attacher | startswith("rook-ceph.")) | [.metadata.name,.spec.nodeName,.status.attached] | @tsv'
```

Before stopping the toolbox and storage check `cephctl fs status`, `cephctl -s` and
`cephctl osd dump -f json | jq .flags`. After storage shutdown run `snapshot_etcd shutdown`.
Keep both snapshots. Verify them with matching `etcdutl` when available.

## 3. Power and inventory

Only after the above gates, cordon the maintenance nodes and confirm there is no remaining workload
requiring eviction. The final Talos `shutdown --force --wait=false` skips cordon and drain. Issue each
command separately and confirm power state out of band before moving on.

| Order | Direct command | Check before proceeding |
| --- | --- | --- |
| Turin | `galactic_talos 100.100.244.190 shutdown --force --wait=false` | Check power and two remaining voters with `talosctl --context ryzen -e 100.100.244.141 -n 100.100.244.141,100.100.244.142 etcd status` |
| Altra | `galactic_talos 100.100.244.142 shutdown --force --wait=false` | Confirm off. Kubernetes API writes cease here. |
| Ryzen | `galactic_talos 100.100.244.141 shutdown --force --wait=false` | Confirm off before removing power. |

Label both ends of existing cables. Preserve boot and Ceph DB devices. Use the
[Turin BMC](../../devices/turin/docs/bmc-fan-bringup.md) and
[Altra BMC](../../devices/altra/docs/bmc-ipmi.md) cookbooks for the correct board and sensor
readback. Verify case fans near the requested 1,300 RPM, pump speed and CPU/DIMM thermals after
a reset. Do not copy PWM values between boards. Check SOL and the event log before another reset.

Start Ryzen, Altra and Turin close together. For a normal restart keep the existing etcd data.
Verify the checksums, API, quorum, boot IDs and original disk inventory before uncordoning.
Expect the comparison to show only the intended additions or by-id changes you have verified.

```bash
(cd "$receipt" && shasum -a 256 -c inventory.sha256 && shasum -a 256 -c before.sha256 && shasum -a 256 -c shutdown.sha256)
check_etcd
galactic_kube default get nodes -o wide
inventory > "$receipt/disks.after"
diff -u "$receipt/disks.before" "$receipt/disks.after" || test "$?" -eq 1
```

On December 29, Ryzen retained its Kingston. Altra retained two Crucial NVMe drives and three 24 TB
HDDs. Turin retained four carrier drives and three 24 TB HDDs. Each storage node gained four
3.84 TB SAS SSDs. Turin also gained [five Micron U.2 drives](../../devices/turin/docs/micron-hotplug.md).
Compare serials and `galactic_talos IP get volumestatus`. The Altra Crucial and Turin Kingston holding Ceph DB
must match the original by-id paths. Keep `useAllDevices: false` and the existing device list.

## 4. Restore by dependency

Keep Argo and Kargo paused while restoring state. Use the recorded positive counts only on the
same owners. A replaced ReplicaSet must stay retired. Keep workloads that were already stopped
at zero. If a gate fails, stop expanding the recovery and diagnose that layer.

1. **API and placement.** Require three Ready nodes, one etcd leader, functioning CNI, DNS and
   admission. Undo only maintenance cordons after disk checks. The pinned Turin monitor and OSDs
   cannot schedule through a cordon.
2. **Storage.** Restore monitors together (i on Ryzen, p on Altra, t on Turin). Verify actual quorum
   before the two managers and OSDs 0–5. Require all six up/in on the original hosts. Restore CSI
   controllers, MDS, RGW and supporting Deployments, then the Rook operator. Verify RBD attach,
   CephFS and RGW, PG state, recovery and flags. When stable, run `cephctl osd unset noout` **only**
   if the receipt shows maintenance added it. Compare flags to the baseline.
3. **Registry and admission.** Wait for CSI leader election before diagnosing a delayed registry
   attach. Verify the registry API and a known manifest. If scheduling is blocked, compare requests
   with allocatable capacity and PDBs before evicting any replaceable Pod. Keep at least one
   serving replica. Follow [the storage recovery gates](galactic-storage-and-workload-recovery.md).
4. **Databases and identity.** Restore each CNPG hibernation annotation exactly, removing it where
   previously absent. Require a primary and all expected instances. Restore SPIRE and Ofz. Confirm
   authorization works through the normal client before starting dependent work.
5. **Stateful services.** Restore Strimzi and wait for the six Kafka Pods on their retained NVMe
   claims. Check the elected controller, replication and partition availability. Require three
   Cassandra nodes Up/Normal from each member before starting Temporal. Verify Temporal serving,
   Restate membership, Valkey and ledger reconciliation before workers.
6. **Applications.** Restore operators and current application owners. Resume suspended Flink jobs
   from the captured savepoints. Require running tasks and a new completed checkpoint after restore.
   Restore Pelican's saved run strategy. Follow [Tengri retained-home recovery](../tengri/operations.md#missing-slot-pod-after-a-full-shutdown)
   for a lost slot Pod. Verify the user-facing client.
7. **Schedules and GitOps.** Review missed deadlines and interrupted Jobs. Restore only changed
   CronJobs and ScheduledBackups. Restore the Argo application and ApplicationSet controllers, then
   Kargo management and controller replicas. Check hooks, releases, endpoint readiness and Argo
   health independently. Keep normal promotion ownership and trading controls intact.

```bash
cephctl quorum_status -f json | jq '.quorum_names'
cephctl osd tree
cephctl status -f json | jq '{health:.health.status,osdmap,pgs:.pgmap.pgs_by_state}'
cephctl health detail
cephctl fs status
curl -fsS --max-time 10 -o /dev/null -w '%{http_code}\n' https://registry.ide-newton.ts.net/v2/
galactic_kube default get clusters.postgresql.cnpg.io -A -o json | jq -r '
  .items[] | [.metadata.namespace,.metadata.name,.status.currentPrimary,.status.readyInstances,.spec.instances,.status.phase] | @tsv'
galactic_kube kafka exec kafka-pool-b-3 -- /opt/kafka/bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9093 describe --status
for filter in --under-replicated-partitions --unavailable-partitions; do
  galactic_kube kafka exec kafka-pool-b-3 -- /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9093 --describe "$filter"
done
for i in 0 1 2; do galactic_kube temporal exec "temporal-cassandra-$i" -- nodetool status; done
galactic_kube torghut get flinkdeployments
galactic_kube pelican get vmi
galactic_kube tengri get microvms,pods
galactic_kube argocd get applications.argoproj.io -o json | jq -r '
  .items[] | select(.status.sync.status!="Synced" or .status.health.status!="Healthy") |
  [.metadata.name,.status.sync.status,.status.health.status,.status.operationState.phase,
   ([.status.resources[]? | select(.health.status=="Progressing" or .health.status=="Degraded" or .status=="OutOfSync")
     | .kind+"/"+.name] | join(","))] | @tsv'
```

## 5. December 28–29 recovery notes

Use these observations to diagnose recurrence. The receipt for each future window determines counts.

- **Reconciliation.** We captured two etcd snapshots. Of 213 replica overrides, 212 matched the
  saved count at first comparison. One retired execution ReplicaSet stayed at zero because its
  replacement was serving. We restored 18 CNPG clusters (36 instances), 22 CronJobs, nine scheduled
  backups, both Flink jobs, Pelican and the assigned Tengri guest. One suspended Job failed under
  its PodFailurePolicy after exit 143. Check terminal owner state and side effects before any replay.
  Only Cassandra ordinal 2 completed an explicit drain before scale-down. Verify each member next time.
- **Storage.** Six OSDs served 633 active+clean PGs, including scrub suffixes. PG `12.67` was overdue
  for a deep scrub before shutdown. It remained queued after restart. Check
  `cephctl pg 12.67 query -f json | jq .scrubber` and `cephctl health detail`. Leave alert thresholds
  and periodic scrubs intact. A clean PG state and the absence of scrub debt are separate checks.
- **Capacity.** CSI election took over two minutes. Two Argo repo-server Pods each requested 12 GiB
  for the server and 12 GiB for Lovely. PDB-respecting evictions, one at a time with a Ready replacement
  between them, freed 48 GiB of requested capacity on Ryzen. The replacements landed on Turin and Altra.
  This placement is temporary. Review [scratch budgets](../../argocd/applications/argocd/README.md)
  and measure concurrent renders before changing requests. Steady working set omits transient tmpfs demand.
- **Admission.** The provider admission webhook depended on its own unavailable Pods. Preserve its
  configuration privately and confirm the owning controller, service account, image and exact ReplicaSet
  UID. During recovery a temporary exception covered only that controller's creation of the webhook's own
  Pods. The failure policy remained Fail. With zero available replicas the Deployment was requeued by
  scaling 2 → 1 → 2. Restore the captured webhook configuration immediately and compare the complete
  webhook array. Never leave a cluster-wide exception or an altered failure policy.
- **Clients.** Requeue stale CNPG and workspace-cache reconciliation with a temporary annotation and
  remove it afterwards. Once Agents Shell was serving, a UID-guarded eviction replaced its failed tunnel.
  Bayn's broker feed rejected the cursor with HTTP 409 during its native activation hook. The hook
  completed, the feed became Ready and Argo synced. Leave cursors, accepted invocations and policy intact.
- **Progressing applications.** Inspect the resource and its owner. A resumed CronJob may have a
  legitimate active Job. Compare its start time, deadline, logs and byte counters. For an init container
  compare `/proc/PID/io` across samples. Bumba advanced from fetching thousands of pack indexes to checkout
  after bounded read-only cache warming. Attic finished its database scan and cleanup. Compare completed
  model shards with the startup-probe budget before restarting Flamingo. A restart discards progress.
  Verify service access and the next successful backup separately from Argo sync.

Keep the rollback material private until recovery acceptance. Record unresolved alerts, any override
that remains and its precise rollback. A normal restart never consumes the etcd snapshots.
