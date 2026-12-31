# Agent Shell workspace and recovery

Agent Shell runs one replica with the `Recreate` strategy. It mounts two Ceph RBD volumes in the
`agents` namespace. Both use the `ssd` StorageClass. The container root is read-only.
The [100 Gbps selector](../../devices/galactic/scheduling/README.md) lets Kubernetes place the
shell on Turin (AMD64) or Altra (ARM64). Ryzen is excluded. A replacement pod can change CPU
architecture while keeping the same workspace.

| Path | Storage | Lifetime |
| --- | --- | --- |
| `/workspace` | `agents-shell-workspace-ssd`, 256 GiB, ReadWriteOnce | Survives pod replacement |
| `/workspace/lab` | Shared checkout on the workspace claim | Retains Git objects and local branches |
| `/workspace/worktrees/lab` | Linked worktrees on the workspace claim | Each repo session has its own directory |
| `/workspace/.agents-shell` | Home, session records and Bun install cache on the workspace claim | Survives pod replacement |
| `/tmp` | 64 GiB generic ephemeral SSD claim owned by the pod | Kubernetes deletes the claim with the pod |

The [storage application](../../argocd/applications/agents-workspace/kustomization.yaml) tracks
`main` and requires manual sync. It protects the workspace claim and the cutover snapshot against
pruning and application deletion. The [Agents application](../../argocd/applications/agents/kustomization.yaml)
mounts the existing claim and defines the scratch volume. It follows `kargo/agents`.
The old 20 GiB claim `agents-shell-workspace` is protected and unmounted. It contains no recovery
point for this migration.

The shell requires a prepared checkout with the configured fetch and push origin. Production
disables cloning at startup. Opening a session still fetches its base branch and creates a worktree.
Closing a clean session removes that worktree and its session record. The branch stays in Git.

## Verify a rollout

1. Check the current Kubernetes context and release revision. Verify the image, Freight, Stage and
   Argo revision using [release automation](../release-automation.md).
2. Check both claims and the filesystems in the live container.

   ```sh
   kubectl config current-context
   kubectl -n agents get pvc -o wide | grep agents-shell
   kubectl -n agents exec deploy/agents-shell -c agents-shell -- sh -ec '
     df -PT /workspace /workspace/lab "$HOME" "$BUN_INSTALL_CACHE_DIR" /tmp
     git -C /workspace/lab rev-parse --verify HEAD
     git -C /workspace/lab worktree list --porcelain | grep -c "^worktree "
   '
   ```

3. Resolve the two bound PVs. Verify the RBD driver and `spec.csi.volumeAttributes.pool: ssd` on both.
   The checkout, home and cache must share the workspace device. Scratch must use a separate device.
   Verify a successful command and output read in an owned session. Check cluster health and etcd
   WAL sync latency separately. Kubelet logs and image storage still use node storage.

## Protect data before a storage change

- Coordinate a maintenance hold. Drain new requests at the service, wait for every running command
  and native operation to finish, and verify there are no writers. Capture needed output and temporary
  results separately. Process restarts clear [job receipts, request keys and output buffers](agents-shell-activity.md).
- Record the pod and volume identities. Inventory Git refs, linked worktrees, untracked and dirty files,
  session ownership and absolute paths. Keep inventories private. Exclude token mounts and credential
  stores from any transfer.
- Use a separate, restricted helper and authenticated transport. Copy the complete workspace as
  UID and GID 1000. Preserve permissions, timestamps, hard links, symlinks, sparse files and applicable
  extended attributes. Start with one worker at 10 MiB/s and bound verification reads separately.
  Pause the transfer on new etcd WAL stalls above one second, sustained API degradation, lost quorum
  or critical Ceph latency. Keep the source intact.
- Verify the quiescent copy against the source using content hashes, file counts, metadata and link
  relationships. Check Git connectivity, session records, owner bindings and free space and inodes.
  Detach the writer before taking a recovery snapshot. Restore it to a separate claim and verify the
  same inventory before merging a change that can replace the source pod.
- Keep admissions on hold through promotion. Verify the replacement and its recorded sessions,
  restore the original service selector and check authenticated client access. Remove only the
  temporary helpers and their disposable test volumes.

## Recover a workspace

The protected `agents-shell-ssd-cutover` VolumeSnapshot is a point-in-time copy. It does not contain
changes made after this cutover. Use the newest verified recovery point available. The
`rook-ceph-block` **snapshot class** selects the RBD snapshot driver. The restored claim must still
specify `storageClassName: ssd`.

1. Stop admissions, preserve the current claim and establish which work would be missing from the
   recovery point. Protect newer changes before switching claims.
2. In the storage application, provision a new RWO `ssd` claim at least as large as the snapshot.
   Set its `dataSource` to the chosen `VolumeSnapshot` in `snapshot.storage.k8s.io`. Verify the
   restored filesystem read-only at `/workspace` with `GIT_OPTIONAL_LOCKS=0`.
3. After verifying the restore, detach the helper. Change `agentsShell.workspace.existingClaim`
   through the reviewed Agents delivery path. Keep bootstrap disabled and all paths unchanged.
   Repeat the rollout checks before resuming traffic. Retain the previous claim and the recovery
   snapshot until their owner approves removal.
