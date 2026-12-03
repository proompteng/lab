# CNPG Postgres Restore Runbook (`jangar-db`)

## Scope

This runbook restores the CloudNativePG cluster `jangar-db` in namespace `jangar` from object-store backups.

It covers:

1. Non-destructive restore to a temporary cluster for validation.
2. Production cutover/replace flow after validation.
3. Latest-backup and point-in-time restore options.

## Current Backup Configuration (Source of Truth)

Use the [Cluster manifest](../../argocd/applications/jangar/postgres-cluster.yaml) and
[ScheduledBackup manifest](../../argocd/applications/jangar/postgres-scheduled-backup.yaml). Compare the live
`jangar-db` image, storage, and `.spec.backup.barmanObjectStore` settings with GitOps before restoring. Check the
effective schedule in `status.nextScheduleTime` on `jangar-db-daily`.

## Preconditions

1. `kubectl` access to the cluster.
2. `kubectl cnpg` plugin installed (recommended).
3. Confirm backups exist and are healthy:

```bash
kubectl -n jangar get cluster.postgresql.cnpg.io jangar-db -o wide
kubectl -n jangar get scheduledbackup.postgresql.cnpg.io jangar-db-daily -o wide
kubectl -n jangar get backup.postgresql.cnpg.io -o wide
```

4. For an isolated drill, verify Ceph capacity for a new PVC of the source size and record the selected backup's
   `status.backupId`, `status.serverName`, and `status.stoppedAt`.
5. If the source cluster is still writable, plan a short write freeze before final cutover to avoid divergence.

## Step 1: Pick Recovery Mode

Choose one:

1. Latest state from archive + latest base backup:

- Use `bootstrap.recovery.source` only.

2. Specific backup object:

- Add `bootstrap.recovery.backup.name: <backup-cr-name>`.

3. Point-in-time recovery (PITR):

- Add `bootstrap.recovery.recoveryTarget.targetTime: "<RFC3339-or-Postgres-time>"`.
- Optionally include `backup.name` to force the base backup used for PITR.

## Step 2: (Optional) Take a Fresh Manual Backup

If `jangar-db` is healthy before maintenance, trigger a manual backup:

```bash
kubectl cnpg backup -n jangar jangar-db --method barmanObjectStore --backup-name jangar-db-manual-$(date -u +%Y%m%d%H%M%S)
```

Wait until it completes:

```bash
kubectl -n jangar get backup.postgresql.cnpg.io -w
```

## Step 3: Restore to a Temporary Cluster (Recommended)

Start from the live Cluster's image, storage, and archive settings. A physical backup requires a matching PostgreSQL
major version. Keep the original `serverName` for archive reads and use a unique name for the restore Cluster. The
command reads Kubernetes secret references from the Cluster resource.

```bash
set -o pipefail
restore_cluster="jangar-db-restore-$(date -u +%Y%m%d%H%M%S)"
kubectl --context galactic-tailscale -n jangar get cluster.postgresql.cnpg.io jangar-db -o json |
  jq -e --arg name "$restore_cluster" '
    select(.spec.imageName and .spec.storage.size and .spec.storage.storageClass and .spec.backup.barmanObjectStore.serverName)
    | {
      apiVersion, kind,
      metadata: {name: $name, namespace: .metadata.namespace},
      spec: {
        instances: 1,
        imageName: .spec.imageName,
        storage: (.spec.storage | {storageClass, size}),
        bootstrap: {recovery: {source: "jangar-db-backups"}},
        externalClusters: [{
          name: "jangar-db-backups",
          barmanObjectStore: (.spec.backup.barmanObjectStore | {destinationPath, endpointURL, serverName, s3Credentials})
        }]
      }
    }' > "/tmp/$restore_cluster.json"
kubectl --context galactic-tailscale -n jangar create --dry-run=server -f "/tmp/$restore_cluster.json"
```

Set the selected backup or recovery target when required. Review the manifest and use GitOps for a planned drill.
The archive belongs under `externalClusters` for this drill so the temporary database only reads from it. After
sync, wait for the temporary Cluster to become Ready and confirm it has a new Bound PVC.

```bash
kubectl --context galactic-tailscale -n jangar get cluster.postgresql.cnpg.io "$restore_cluster" -w
kubectl cnpg status --context galactic-tailscale -n jangar "$restore_cluster"
```

## Step 4: Validate the Restored Data

Basic checks:

```bash
kubectl cnpg psql --context galactic-tailscale -n jangar "$restore_cluster" -- -d jangar -c "select pg_is_in_recovery();"
kubectl cnpg psql --context galactic-tailscale -n jangar "$restore_cluster" -- -d jangar -c "select count(*) from information_schema.tables where table_schema='public';"
```

Application-specific checks (example):

```bash
kubectl cnpg psql --context galactic-tailscale -n jangar "$restore_cluster" -- -d jangar -c "select count(*), max(received_at) from atlas.github_events;"
```

Record the restore Cluster UID, observed PostgreSQL version, bound PVC and storage class, and the result of a
query for a known record expected at the recovery target. Capture restore duration and the effective recovery
point in the drill receipt.

## Step 5: Production Cutover Options

### Option A: Keep Restore Cluster as DR Validation Only

- Leave `jangar-db` untouched.
- Delete temporary restore cluster after validation.

### Option B: Replace Production Cluster (Downtime Required)

1. Freeze writers (scale app deployments down):

```bash
kubectl -n jangar scale deploy/jangar deploy/bumba --replicas=0
```

2. Confirm no active writes (optional SQL checks).

3. Delete old cluster (PVC cleanup if needed by your reclaim policy):

```bash
kubectl -n jangar delete cluster.postgresql.cnpg.io jangar-db
```

4. Apply a recovery manifest with `metadata.name: jangar-db` (same as production name), using:

- `bootstrap.recovery.source`
- `externalClusters[].barmanObjectStore` pointing to `s3://cnpg/jangar-db`
  - Use the source archive's exact `serverName` and image major version from the validated restore manifest.

5. Wait for `Ready=True` and validate SQL checks.

6. Scale applications back up:

```bash
kubectl -n jangar scale deploy/jangar deploy/bumba --replicas=1
kubectl -n jangar rollout status deploy/jangar
kubectl -n jangar rollout status deploy/bumba
```

7. Verify new backups continue to run:

```bash
kubectl -n jangar get backup.postgresql.cnpg.io -o wide
kubectl -n jangar get scheduledbackup.postgresql.cnpg.io jangar-db-daily -o yaml | rg -n "nextScheduleTime|lastScheduleTime"
```

## Step 6: Cleanup Temporary Restore Cluster

Remove the temporary Cluster through the same reviewed GitOps path. Verify that the drill's Cluster, PVC and
generated resources are gone. If a volume remains under a Retain policy, identify it by the drill's claim UID
before releasing the backing storage.

## Fast Troubleshooting

1. Restore cluster stuck before ready:

- `kubectl -n jangar describe cluster.postgresql.cnpg.io jangar-db-restore`
- `kubectl -n cnpg-system logs deploy/cnpg-controller-manager --since=30m`

2. Missing backup objects in Kubernetes but data exists in object store:

- Use `externalClusters` + `recoveryTarget` and restore from object store history.

3. Access denied to object store:

- Verify `cnpg-jangar-db` secret keys:

```bash
kubectl -n jangar get secret cnpg-jangar-db -o jsonpath='{.data.AWS_ACCESS_KEY_ID}' | wc -c
kubectl -n jangar get secret cnpg-jangar-db -o jsonpath='{.data.AWS_SECRET_ACCESS_KEY}' | wc -c
```

## Notes

- Prefer GitOps for planned recovery: commit restore manifests under `argocd/applications/jangar` and sync with Argo CD.
- For incident response, direct `kubectl apply` is acceptable, then backport the manifest change to Git.
