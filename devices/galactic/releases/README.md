# Galactic Talos release procedure

The current target is Talos `v1.14.5` with Kubernetes `v1.37.0`. Schedule downtime before a rollout.
Keep the three existing machine identities, boot disks, data volumes, provider networking, PodCIDRs,
and `maxPods: 500`. Maintain etcd quorum
by upgrading only one control-plane node at a time. Subsequent Omni upgrades use `maxParallelism: 1`. Individual
control-plane nodes cannot be locked; the cluster-wide maintenance lock is supported.

## Talos 1.14.5 patch upgrade

The current patch target is Talos `v1.14.5` with Linux `6.18.58`. Kubernetes remains `v1.37.0`.
Use the signed catalog in `devices/nuc/image-factory/release.json` and the installer identities in
[`talos-v1.14.5.json`](talos-v1.14.5.json). The target images use the pinned Kata r6, each machine's GPU extensions and Tailscale.
The Turin target includes `pcie_ports=compat`. Before syncing it, follow the
[Micron maintenance procedure](../../turin/docs/micron-hotplug.md#before-rebooting-turin).
Keep disk selectors and network configuration unchanged.

Run `installer.py verify <profile> <evidence-directory>` for all three profiles before maintenance.
The steps below record the November 1 manual rollout. They are not a safe recipe for another manual version
handoff on Omni 1.11.0: unlocking after changing the Cluster target raced stale derived install targets and staged
1.14.0 on Turin, despite its running 1.14.5 kernel. See the
[incident and acceptance record](talos-v1.14.5-acceptance.md#omni-handoff-race).
Future version changes use Omni's rolling lifecycle from the currently running version, with standalone workspaces
fenced for retained-home recovery. Do not pre-upgrade them under an older locked desired version.

The current drain inventory contains PDB-blocked singleton services and standalone Turin Pods. In particular,
Tengri's guest snapshots live in Pod-local disk-backed volumes. Both eviction and graceful node shutdown terminate
these Pods and discard their local state. Sleeping a guest and extending `NoExecute` tolerations do not preserve its
snapshot through `talosctl reboot`. The November 1 rollout used locked custom installers and required explicit
retained-home recovery; the unsafe version-handoff assumption is withdrawn above.

1. Require no active Omni lifecycle operation, then lock `galactic` while its live desired Talos version remains
   `1.14.0`. Keep Kubernetes at `1.37.0` throughout. Do not sync the new target while installations are incomplete.
2. Complete active work, use the signed-in workspace Sleep action and require `GuestStopped`. Plan a
   [fenced retained-home cold boot](../../../docs/tengri/operations.md#replacing-a-claimed-guest-while-retaining-its-home)
   for Turin. Preserve the MicroVM, Lease, home PVC, owner grant and guest image. The replacement Pod gets a new UID;
   files and conversations remain on the home PVC, while memory snapshots and unsaved process state cannot survive.
   A pending active-run record requires explicit recovery, not deletion of the activity pin or a fabricated completion.
3. Upgrade Ryzen, Turin and Altra one at a time. Before each target, verify three healthy etcd members, its system-disk
   serial, Kubernetes readiness, KVM and current storage state. Cordon and gracefully drain controller-managed Pods
   with the authorized PDB bypass. Exclude `app=rook-ceph-osd` from the client drain so local OSDs remain available
   while clients flush and unmount. The subsequent node shutdown stops the OSDs. Inventory every standalone Pod's
   local data before maintenance; excluding it from drain does not preserve that data through shutdown.
   Never use `--force`, delete a PVC or force-detach a volume. Require storage redundancy before the next host.
4. Use the exact target installer index from `talos-v1.14.5.json` with
   `talosctl upgrade --drain=false --no-reboot --wait --progress=plain`. Require a completed installation before
   `talosctl reboot --drain=false --wait --progress=plain`. Apply the recorded hardware recovery procedure only for
   an observed matching failure. Verify the new kernel, disk identity, etcd, storage, GPU and all four Kata runtimes
   before uncordoning the target and continuing.
5. The attempted atomic target/unlock sync caused the handoff race above. Recovery restored the lock with the
   desired version already at 1.14.5, corrected Turin's staged boot image without rebooting and waited for all
   derived targets to agree. Before releasing that lock, require the Cluster target, each
   `MachineConfigGenOptions.installimage.talosversion`, applied `ClusterMachineConfigStatus.talosversion` and live
   node version to be 1.14.5. Require valid matching schematics, no config errors or pending reboot markers, correct
   persistent boot payloads, and restored storage redundancy. The next dry run must remove only the lock. Do not
   edit controller-owned status to manufacture adoption. Resume the retained workspace through authenticated control.

The operator explicitly requested no manual backups for this patch rollout. Preserve data, placement,
workload concurrency, durability and `osd_max_scrubs=3`. Keep replica counts, permissions and the saved power
preference unchanged. Restore any temporary maintenance settings after recovery.

### Observed Turin shutdown behavior

On 2026-11-01, the six standalone slot Pods retained their UIDs through the client drain, but kubelet marked them
`Failed`, reason `Terminated`, during Talos's `stopAllPods` shutdown task. Their message was
`Pod was terminated in response to imminent node shutdown.` The retained workspace's local journal was absent after
reboot, despite its extended tolerations. Its original home PVC remained bound with the same UID. Recovery fenced
the old writer, verified volume detachment and retained the original MicroVM, Lease, home, image and active-run pin
before allowing the controller to create a new Pod. This was a cold boot, not a successful snapshot restore.

Turin also returned with two active Ceph LVs missing their `/dev` nodes. OSD 0's `expand-bluefs` init container failed
with `Operation not permitted`. After confirming the original disks and active LV identities, `vgmknodes` for only
the affected VGs recreated the device nodes. Restoring their existing Ceph ownership and normally replacing the
failed OSD Pod let all six OSDs start. No disk was formatted, replaced or force-detached. Verify clean PGs before
continuing maintenance; six OSDs reporting up does not establish recovered redundancy.

The original 1.14.0 transition below is historical; it is not the patch-upgrade execution path.

## Original Talos 1.14.0 transition

The Talos-only phase uses the
[template at `83ad18f4c768f37d79276eee49d7788a6e349688`](https://github.com/proompteng/lab/blob/83ad18f4c768f37d79276eee49d7788a6e349688/devices/galactic/omni/cluster-template.yaml),
which retains Kubernetes 1.36.4. Render that revision for the atomic Talos target and lock update below. The current
template adds Kubernetes 1.37.0 and is synced only after Talos node acceptance and Omni configuration convergence.
During the authorized outage, complete the remaining Kubernetes maintenance before final application recovery so
stateful jobs do not repeatedly recover between drains. Preserve etcd quorum and verify Ceph redundancy before
moving maintenance to another storage node. All workload acceptance remains required after both version rollouts.

For the Talos-only handoff, set `GALACTIC_SECRETS_FILE` to the private secret input already validated during
preparation (execution step 3). Extract both files from the pinned commit and pass `--template` explicitly:

```bash
umask 077
: "${GALACTIC_SECRETS_FILE:?Set the path to the validated private secret input}"
talos_phase_dir="$(mktemp -d)"
git show 83ad18f4c768f37d79276eee49d7788a6e349688:devices/galactic/omni/cluster-template.yaml \
  > "$talos_phase_dir/cluster-template.yaml"
git show 83ad18f4c768f37d79276eee49d7788a6e349688:devices/galactic/omni/image-factory-registry.yaml \
  > "$talos_phase_dir/image-factory-registry.yaml"
bun devices/galactic/omni/render-template.ts \
  --template "$talos_phase_dir/cluster-template.yaml" \
  --secrets-from "$GALACTIC_SECRETS_FILE" \
  --output "$talos_phase_dir/rendered.yaml"
omnictl cluster template validate --file "$talos_phase_dir/rendered.yaml"
omnictl cluster template sync --file "$talos_phase_dir/rendered.yaml" --dry-run --verbose
```

After all three node acceptance checks pass, require the dry run to change only the Cluster Talos target and remove
the maintenance lock while keeping Kubernetes at 1.36.4. Apply that reviewed file with
`omnictl cluster template sync --file "$talos_phase_dir/rendered.yaml" --verbose`. Retain the private directory until
convergence is verified, then remove its secret-bearing rendered file during cleanup.

## Transition from the existing custom installers

The current r4/r5 installers contain the required extensions but no Image Factory schematic metadata. All three
machines report `schematic.invalid: true`. Omni 1.11 deliberately generates an empty schematic for these machines
and falls back to the stock Talos installer, even when the template requests extensions. A normal version sync in
that state would lose the GPU and Kata extensions.

For this migration, lock the whole cluster with `omnictl cluster lock galactic` and keep its existing desired version
until the direct installations finish. Omni 1.11 rejects cluster specification changes while the lock remains set;
its template validator also rejects the reserved lock annotation. Do not sync the template or unlock the cluster
during the direct installations. With no active Omni lifecycle operation, use `talosctl` to install each verified factory image in Ryzen,
Turin, Altra order. Drain only the current target, retain its data and identity, stage with `--drain=false --no-reboot`,
then reboot after successful installation. The accepted Altra EFI and Turin BMC recovery procedures still apply.

This single transition installs both Talos 1.14 and the missing factory metadata. Complete each node's acceptance
before proceeding. Once all three report the expected version, valid schematic, and matching installer receipt,
review the template sync dry run: the Cluster update must set Talos to 1.14.0 and remove the maintenance lock together,
while retaining Kubernetes 1.36.4. Sync that committed template so the desired version and lock change in the same
Cluster resource update. Do not unlock separately while Omni still targets 1.13.9. Verify the generated configuration
preserves the extensions and disk identities, then confirm configuration convergence and storage redundancy before starting Kubernetes.
Keep the cluster locked if migration or artifact acceptance is incomplete. Future upgrades return to Omni's normal
rolling lifecycle; this exception does not authorize stock installers or changes to controller-owned status resources.

The fallback is explicit in Omni 1.11's
[schematic controller](https://github.com/siderolabs/omni/blob/v1.11.0/internal/backend/runtime/omni/controllers/omni/schematic/configuration.go).

## Artifacts

Use `node-cidr-mask-size-ipv4: "23"` for the IPv4 PodCIDR allocator. Talos 1.14 supplies an IPv4-specific mask by
default; retaining the legacy `node-cidr-mask-size: "23"` produces both flags and prevents the controller manager
from starting. This also stops certificate signing and can leave a rebooted kubelet waiting for its bootstrap CSR.
Persist the IPv4 flag in the shared Omni patch while the cluster is locked. Include that flag replacement in each
node's staged configuration for its Talos 1.14 boot, leaving the running Talos 1.13 configuration unchanged until
restart. If a node has already booted 1.14 with both flags, apply the corrected configuration without another reboot.
Do not change any existing Node PodCIDR. Verify the controller-manager commands contain only the IPv4 flag with
value 23, all controller managers remain running, and pending verified node certificates are issued before proceeding.

The CRI customization entry at `/etc/cri/conf.d/20-customization.part` must use `op: create` on every node. Talos 1.14
does not initially provide that file. `op: overwrite` fails the boot sequence before etcd and trustd start. Talos'
CRI customization controller handles this path specially, so `create` is supported even though ordinary created
files must live under `/var`. Preserve the file's blockfile, image retention, and sandbox settings. The existing
`/etc/cri/containerd.toml` entry continues to use `overwrite`.

For a node still running Talos 1.13.9 during the locked transition, stage the corrected full configuration with
`talosctl apply-config --mode=staged`. Its dry run must show only the CRI operation change and the allocator flag
replacement above, except for changes already present. Immediate `no-reboot` mode rejects the CRI change on 1.13.9.
After the installer finishes, verify that the persistent configuration still contains `op: create` and the IPv4
allocator flag before rebooting; the active configuration retains the old settings until that restart.

[`devices/nuc/image-factory/release.json`](../../nuc/image-factory/release.json) pins the official extension catalog,
the combined catalog digest, and the signed Kata `4.1.0-r6` multi-architecture image. The catalog builder
and the deployed factory verification consume this same release lock.
Its extension manifest supports Talos `>= v1.13.0-alpha.2`. The catalog promotes those exact bytes to GHCR and signs
them through the existing trusted Kata workflow. The r6 device manager resolves block-device paths before its
reuse lookup, so a container restart reuses the existing Dragonball device instead of attaching its disk twice.
Publication does not change installed node extensions. Their runtime acceptance remains required.

The catalog workflow verifies the source signature and both architectures, builds a catalog with deterministic contents,
and requires its computed image digest to match the release lock. It
then signs the published extension and catalog before making the Talos version tag discoverable. It refuses to replace
an existing version tag with different contents unless `previousCatalogDigest` names its exact current digest.
The reviewed r5-to-r6 replacement pins that previous digest. Repeating publication after the replacement is a no-op.
Preserve the accepted installer before the targeted cache rebuild, then record and verify the completed replacement
installer before any node upgrade. The `v1.13.9` catalog and accepted installers remain available for
recovery. `catalog.sh build <directory>` runs the publication-boundary tests and artifact validation with Python 3,
Crane, Cosign, jq, and GNU tar. Catalog-only updates reuse the pinned, signed Kata binary; changes to Kata source
still run both native builds.

The native Kata regression tests use `nix develop --file devices/galactic/extensions/kata/shell.nix` on Linux, with
Rust 1.96 installed by the workflow. This
provides the compiler, libclang, libmount, libseccomp, protobuf, and packaging tools from the repository's pinned
nixpkgs input. The runner's host package database is not part of the build dependency contract.

Image Factory builds the actual node installers from the new Talos version and each machine's existing extension
selection. Record each schematic, installer index and architecture digest, resolved extension digest, and matching
factory build logs before allowing that node to upgrade. A catalog build alone does not prove its installer.

To reproduce the signed catalog locally, run `catalog.sh build` with GNU tar, GNU sort, a fresh output
directory under a private parent, umask `022` and the official Crane `v0.22.1` release binary.
BSD sort can change the archived file modes. A local rebuild of Crane with a different Go compressor
can change the layer digest. Keep the lock intact and check the archived modes and toolchain on mismatch.

## Building and publishing an installer

Run the [stock worker](../../../argocd/applications/talos-image-factory/README.md) before changing
Omni. It prefers Turin and can land on Altra. The NUC remains Omni's endpoint, including when the
cluster is offline. A raw version request on a cache miss can start a build there, even with
`HEAD`. Use `installer.py` for release builds and checks.

Use Python 3.10+, Mike Farah yq v4, Crane, Cosign 3.1.7, kubectl with the `galactic-lan`
context and the trusted [NUC SSH alias](../../nuc/README.md#operator-ssh-access). Start with an
exact, reviewed schematic already registered on the NUC. Registering a schematic with
`POST /schematics` does not install it. Keep the evidence outside the checkout.

```bash
(
  set -euo pipefail
  : "${SCHEMATIC_ID:?Use the 64-character ID from the NUC}"
  : "${EVIDENCE_DIR:?Set a private directory outside the checkout}"
  installer=devices/galactic/releases/installer.py
  out="$EVIDENCE_DIR/$SCHEMATIC_ID"
  "$installer" build "$SCHEMATIC_ID" "$out"
  cat "$out/build.json"
  "$installer" publish "$SCHEMATIC_ID" "$out"
)
```

`build` checks the release lock and public signatures, hashes the schematic, and sends it to
the worker through a loopback port forward. It checks the signed index, both platform configs
and the worker's actual extension inputs. A cache hit needs the original build record in that
pod's logs. If the worker or proof is gone, build again on a fresh worker before publishing.

`publish` sends [the copy helper](copy-installer.sh) to the NUC over SSH. The NUC pulls both
architectures and the completion signature directly from the worker through its Kubernetes
API on the provider LAN. SSH carries commands and verification metadata. The installer layers
stay on the LAN even if the workstation reaches the NUC through a Tailscale relay.

The NUC needs its existing `galactic` kubectl identity, Docker Compose, jq, curl and the
[established API reply rules](../../nuc/pihole/README.md). The helper selects the API for the
pod's node, Turin (`100.100.244.190`) or Altra (`100.100.244.142`). It requires a direct
`eno1` route from `100.100.244.148` and verifies TLS as `kubernetes.default.svc`. These settings
apply to the command only. The helper confirms the same ready pod UID and signing key, forwards
on NUC loopback, and runs digest-pinned Crane against the private Compose registry.

If staging fails, check `ip route get <worker-ip>` and `sudo iptables -nvxL galactic-dns-in`
on the NUC. Look for the matching TCP 6443 reply counter to increase during a transfer. A
proxy, indirect route or changed worker stops publication. Restore the direct path before retrying.

The operator verifies the staged index and signature before the NUC makes the version
tag visible. A retry checks the existing digest. A conflicting tag stops publication. Keep the
original image for rollback and follow the [replacement procedure](../../nuc/image-factory/README.md#rebuild-exactly-one-cached-installer).
An interruption before the final tag write leaves the version unpublished. Retry with the same
directory while the worker still holds the result.

Both factories use the same local key. The receipt pins the SHA-256 of the public PEM from
`/oci/cosign/signing-key.pub`. Image Factory signs its private cache without publishing to Rekor.
Only those signatures use Cosign's local public-key verification with `--rekor-threshold=0`.
The GHCR catalog and Kata checks require the release workflow identity and transparency proof.
For a key rotation, verify the new fingerprint from the NUC over trusted SSH before updating the pin.

Review `build.json` and the installer contents. Record the schematic, index, selected architecture
digest, request ID and extension digests in the target profile in a release PR. Run the gate below.
Publication and verification leave the live Omni template and boot state unchanged.

## Artifact identity gate

[`talos-v1.14.5.json`](talos-v1.14.5.json) records the target factory indexes, architecture manifests, and extension
inputs for Ryzen, Turin, and Altra. Its request IDs come from the completed Image Factory builds retained with the
rollout evidence. Turin and Altra use the same extensions. The Turin kernel argument gives it a separate
schematic and index.

Run this read-only gate from the repository root before each node phase. It needs the operator tools
above and NUC SSH access. It works without the cluster builder.

```bash
: "${EVIDENCE_DIR:?Set a private rollout evidence directory}"
devices/galactic/releases/installer.py verify ryzen "$EVIDENCE_DIR/ryzen-artifact"
devices/galactic/releases/installer.py verify turin "$EVIDENCE_DIR/turin-artifact"
devices/galactic/releases/installer.py verify altra "$EVIDENCE_DIR/altra-artifact"
```

The gate checks the backing registry version tag, then reads the public installer by immutable digest.
It verifies the pinned signing key, exact repository and index, the catalog and Kata signatures,
the resolved extensions, the selected platform digest and both Linux platform configs. It saves the
schematic, catalog, signature output, index, configurations and selected receipt. Retain the matching
build evidence privately.

An unchanged schematic or Talos version does not identify an extension's bytes. If a cache rebuild changes an index,
this gate must fail until a reviewed receipt records the new index, platform digest, request ID, and exact extension
inputs from the completed build. Use the [targeted cache procedure](../../nuc/image-factory/README.md#rebuild-exactly-one-cached-installer)
to rebuild only that schematic and version; do not substitute the archived Talos 1.13.9 receipts.

## Same-schematic artifact replacement

Use this procedure only for a reviewed replacement whose schematic and Talos version already match the node. Omni
will not schedule that replacement from a digest change alone. First update and pass the current artifact gate above
against the completed replacement build. Preserve both the previous receipt and installer for recovery.

1. Verify no Omni machine or cluster operation is active, then lock the cluster for the direct replacement. Keep its
   desired Talos and Kubernetes versions unchanged. Finish an already-started operation before entering this path.
2. Record the target identity, disks, PodCIDR, Kubernetes and etcd health, storage state, and an etcd snapshot from a
   peer. Transfer etcd leadership to a healthy peer if the target is leader. Cordon and drain only the target.
   Confirm any PDB bypass is authorized for this window and verify affected workload recovery afterward.
3. Select the exact target from the verified receipt and install without a second drain or an automatic reboot:

   ```bash
   : "${PROFILE:?Set ryzen, turin, or altra after its artifact gate passes}"
   receipt=devices/galactic/releases/talos-v1.14.0.json
   target="$(jq -er --arg p "$PROFILE" '.profiles[$p].talosAddress' "$receipt")"
   installer="$(jq -er --arg p "$PROFILE" \
     '(.factory | sub("^http://"; "")) + "/metal-installer/" + .profiles[$p].schematic + "@" + .profiles[$p].indexDigest' \
     "$receipt")"
   talosctl --nodes "$target" --endpoints "$target" upgrade \
     --image "$installer" --drain=false --no-reboot --wait --timeout=30m --progress=plain
   ```

4. Require the installer digest in the pull evidence and successful installation. Apply the hardware recovery
   procedure below only for its documented failure condition. Verify the full boot configuration retains the CRI
   `create` operation and IPv4 allocator flag, then perform one controlled reboot.
5. Keep the node cordoned until disk, etcd, storage, GPU, and all four Kata runtime checks pass. Verify Omni still
   targets the installed Talos and Kubernetes versions before releasing the lock. Confirm configuration convergence,
   uncordon the target, and prove workload recovery before another node phase.

## Execution order

If private registry resolution fails during maintenance, apply and verify the committed
[NUC split DNS repair](../../nuc/pihole/README.md) before syncing the template's `ResolverConfig`.
The provider-LAN DNS address avoids a dependency on Tailscale during node startup.

1. Record the current nodes, etcd members, Ceph, Argo applications, workload failures, Flink jobs, GPUs, and runtime
   versions. Save a fresh cluster etcd snapshot and an offline Omni archive; verify their checksums and retain an
   off-host copy. Back up the Image Factory configuration and signing key without replacing its persistent storage.
2. Deploy the committed Image Factory `v1.6.1` and Omni `v1.11.0` pins. Verify the factory's new catalog and Omni's
   machine connectivity. Omni's database migration requires full-state restoration for rollback, not an image downgrade.
3. Lock the cluster and verify the lock. Move the imported `machine.install.disk` selections into each template
   Machine's `install.diskSelector` field using its verified, unique disk serial. Omni's static `install.disk` field
   matches an enumerated device path, so use the serial selector to retain disk identity across enumeration changes.
   Preserve the other legacy install options. Omni 1.11 only automatically migrates its
   old generated disk patches; imported multi-purpose patches require this explicit migration. Validate a secret-filled
   temporary template with the existing renderer. If export fails because of the legacy disk fields, retrieve the
   current ConfigPatch resources privately and use their decoded `spec.data` as the renderer's `--secrets-from` input.
   Render the validated template to resources. Apply only the three MachineInstallDiskConfigs, three changed
   imported ConfigPatches, and the shared `20-galactic-podcidr-23` allocator patch while locked, preserving their
   existing metadata. The shared patch replaces the generic mask flag with its IPv4-specific equivalent.
   Omit an empty `metadata.owner` when
   converting exports to YAML: a YAML `null` value becomes the literal owner string `null` in COSI and blocks later
   normal updates. Retain meaningful owners and all labels, annotations, and finalizers. Review the resource apply dry run and
   verify that each imported patch only removes its legacy disk field and changes the CRI customization operation from
   `overwrite` to `create`. If either change was already applied, require that state to be retained. Confirm a fresh
   template export now passes. Leave the
   Cluster resource unchanged until all direct installations pass. Keep Kubernetes at `v1.36.4`.
4. Follow the locked custom-installer transition above to install Talos `v1.14.0` on each node. Preserve the existing
   CRI configuration needed for Kata blockfile snapshots. Do not
   enable the new workload-isolation security profile during this upgrade. Preserve Argo-owned Flannel and its MTU.
5. For each node, save an etcd snapshot from a peer, verify the installer receipt, drain, then perform the controlled
   factory transition. If a PodDisruptionBudget prevents the authorized downtime, inspect the affected controllers and use the
   documented PDB bypass. Confirm the node's new Talos version, boot disk, network, PodCIDR, etcd membership, storage,
   GPU, and QEMU/Cloud Hypervisor/Firecracker/Dragonball canaries as it returns. Complete all node acceptance
   and verify Omni convergence after unlocking before starting Kubernetes. Retain the existing
   Altra EFI and Turin BMC recovery procedures in `docs/runbooks/talos-latest-upgrade-plan.md` for their exact documented
   failure conditions.
6. After all nodes pass, commit and sync the separate Kubernetes `v1.37.0` change through Omni. Verify all three
   apiservers and kubelets, then complete the [selective add-on rollout](#kubernetes-add-ons) before final acceptance.
   Verify node readiness, DNS and cross-node traffic, Ceph and PVCs, Argo and workload recovery, Flink
   jobs and checkpoint progress, GPU inference, Kata guests, and a real CI runner job. Report pre-existing failures
   separately. Remove temporary maintenance flags and delete secret-filled local exports.

## Kubernetes add-ons

After the Kubernetes upgrade completes, update only Talos-generated `10-kube-proxy`, `11-core-dns`, and
`11-core-dns-svc` manifests. For this release they contain nine resources and roll kube-proxy to `v1.37.0` and CoreDNS
to `v1.14.7`. Save the existing resources and their managed fields, preserve their inventory annotations, and inspect
a server-side dry run before applying. If kube-proxy's image conflicts only with the existing `talos` field manager,
transfer that field to the same manager with a separately reviewed apply of the DaemonSet; do not force conflicts
across the entire resource set. Require both workloads to complete their rollout.

Do not apply the bulk `omnictl cluster kubernetes manifest-sync` output during this migration. Its generated Flannel
changes remove the existing MTU `1400` and switch its packet-filter backend. The live Flannel DaemonSet remains
Talos-owned while Argo owns `kube-flannel-cfg`; the staged manifest in `devices/galactic/manifests/` is not an active
ownership handoff. Preserve Flannel `v0.28.5` and the ConfigMap data, then verify DNS and traffic across all three
nodes. Migrate Flannel ownership and its backend only as a separate, explicitly scoped change.

## Recovery

Stop progression on a failed node while the two other etcd members continue serving. Keep the node's current logs,
boot identity and installer receipt. Use the accepted prior installer for that exact machine only through the recorded
recovery procedure; never reset the machine or change its disk selector to an enumerated disk guessed from another boot.

Altra's 2 GiB EFI partition can fill with inactive, timestamped UKI backups. A `no space left on device` error during
the UKI copy is not the accepted EFI-variable exception: retain the running OS and do not reboot. Inspect only the
EFI partition of system-disk serial `2441E98EAAFB` through its stable by-id path. Trim whitespace when comparing the
sysfs serial, which is padded on this device. Mount read-only first and record the active UKI, inactive backups,
partial new image, their sizes, and SHA-256 hashes. Archive only the identified inactive backups off the node and
verify each archived file against its on-node hash before removing those copies. Verify the active UKI remains
unchanged. Remove the incomplete new image only after confirming it is smaller than, and does not match, the
installer receipt. Unmount the EFI partition and rerun the same verified installer. Apply the documented EFI-variable
recovery only if the new UKI is complete and matches the receipt; retain the current active image as its rollback.

Turin's Kingston Ceph metadata NVMe can fail to enumerate after a firmware reboot. Keep Turin drained until serial
`50026B76878F0B27` and its existing OSDs return. If a PCI rescan does not restore it, a verified local `/dev/ipmi0`
interface provides an in-band path for the authorized chassis power cycle. Use a temporary privileged Pod pinned to
`turin`, confirm the host product UUID is `8bf7ec00-171c-11f1-8000-7cc255f16774`, and check
`ipmitool -I open mc info` and `ipmitool -I open chassis power status` before issuing
`ipmitool -I open chassis power cycle`. This uses the existing host access without a network BMC credential. Require
both peer etcd voters healthy, flush filesystem writes, record the response and changed boot ID, and remove the
temporary Pod afterward. Complete the disk, Ceph, GPU, and Kata acceptance again before proceeding to Altra.

Talos rollback and Kubernetes downgrade have different compatibility constraints: restore from a verified etcd snapshot
only as a deliberate disaster-recovery action after evaluating the live quorum. An Omni rollback restores its entire
pre-upgrade archive together with the previous pinned image.

Primary references: [Talos 1.14 release](https://github.com/siderolabs/talos/releases/tag/v1.14.0),
[Talos support matrix](https://docs.siderolabs.com/talos/v1.14/getting-started/support-matrix),
[Omni 1.11 release](https://github.com/siderolabs/omni/releases/tag/v1.11.0), and
[Image Factory 1.6.1 release](https://github.com/siderolabs/image-factory/releases/tag/v1.6.1).
