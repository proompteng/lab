# Galactic Omni cluster template

`cluster-template.yaml` is the authoritative, secret-redacted Omni template for the existing three-control-plane
`galactic` cluster. It preserves every imported machine patch, removes the stale imported `machine.install.image`
overrides so Omni can derive installers from schematics, and references the Elauwit Image Factory registry patch.

The template targets Talos 1.14.5 and Kubernetes 1.37.0 through Omni 1.11. The
[acceptance record](../releases/talos-v1.14.5-acceptance.md) covers the current rollout and its remaining workload gates.
All three machines report valid Image Factory schematic metadata. Future version changes use Omni's rolling
lifecycle with `maxParallelism: 1`, after fencing standalone workspaces for retained-home recovery.
Individual control-plane locks are unsupported.

Do not pre-upgrade hosts while a locked Omni cluster still desires an older version, then assume an atomic target
and unlock update safely adopts them. On Omni 1.11.0, the status controller can briefly see the old derived install
target after unlock and stage a downgrade. This happened to Turin during the 1.14.5 handoff. A manual same-version
artifact repair remains separate from a version rollout; require the Cluster target, derived install targets,
applied configuration versions and live host versions to agree before releasing its maintenance lock.

Each Machine's `install.diskSelector` selects its verified system-disk serial and preserves the existing install
options. The original 1.14.0 transition and its atomic version/lock handoff are historical procedures in the
[release runbook](../releases/README.md).

Do not sync the checked-in file directly. Its six placeholders must be rendered into a temporary mode-`0600` file.
Either provide `GALACTIC_TAILSCALE_AUTH_KEY` and `GALACTIC_OMNI_JOIN_TOKEN`, or extract the existing values from a fresh
mode-`0600` live export:

```bash
umask 077
omnictl cluster template export -c galactic \
  --include-kernel-args \
  --output /tmp/galactic-cluster-template.raw.yaml \
  --force

bun devices/galactic/omni/render-template.ts \
  --secrets-from /tmp/galactic-cluster-template.raw.yaml \
  --output /tmp/galactic-cluster-template.rendered.yaml

omnictl cluster template validate \
  --file /tmp/galactic-cluster-template.rendered.yaml
```

The renderer also copies referenced non-secret patch sidecars next to the rendered template so Omni can resolve
their relative paths, including `image-factory-registry.yaml` and the native Tengri runner seccomp patches.

Review the sync before applying it:

```bash
omnictl cluster template sync \
  --file /tmp/galactic-cluster-template.rendered.yaml \
  --dry-run \
  --verbose
```

If the dry run adds `pcie_ports=compat` to Turin, **stop before live sync**. Follow the
[Turin installer and reboot prerequisites](../../turin/docs/micron-hotplug.md#before-rebooting-turin).
Omni can drain and reboot Turin for a schematic change even when the Talos version stays the same.

During the original Image Factory handoff, the first sync applied only `image-factory-registry.yaml` and removed the
three stale installer-image overrides. For a future staged extension change, wait
for those configuration updates to finish before adding any `systemExtensions` list. Then add the custom extension to
one `kind: Machine` document at a time. A new rollout uses Ryzen, Turin, Altra order; a resumed rollout finishes the
already-started machine before changing another. Rerender, validate, dry-run, and sync each phase. The control-plane
`upgradeStrategy` remains rolling with `maxParallelism: 1`.

`systemExtensions` is a customization request, not immutable artifact proof. Image Factory hashes the ordered request
into a schematic ID, while the catalog can later resolve an extension name to a new digest. The same schematic ID and
Talos version may therefore still address a cached installer built from an older catalog. Before each sync, use the
current [artifact identity gate](../releases/README.md#artifact-identity-gate) to tie the exact generated installer to the
signed Kata digest. `MachineUpgradeStatus: machine is up to date`, a matching schematic ID, and extension version
`4.1.0` prove convergence to that installer; they do not prove which extension digest built it.

When a reviewed cache rebuild changes the installer manifest digest but leaves both the schematic ID and Talos version
unchanged, Omni has no desired-state difference and correctly creates no new machine task. Do not mutate the template
or fake a version change to force one. After proving there is no active Omni operation, use only the target-specific,
already-drained [same-schematic replacement procedure](../releases/README.md#same-schematic-artifact-replacement), then return to
Omni ownership and the normal runtime-acceptance sequence.

Omni's normal lifecycle cordons and drains before the installer reboot, then `FinalizeReboot` uncordons the Kubernetes
node after it returns. That automatic uncordon means the installer transport finished; it is not Kata acceptance. The
operator must immediately apply a separate runtime-validation cordon and keep the node
`Ready,SchedulingDisabled` until QEMU, Cloud Hypervisor, Firecracker, and Dragonball have all passed the runbook's
guest and host-side checks. Do not manually uncordon a node with incomplete artifact identity or runtime proof, and do
not add the next machine's extension while the current phase is incomplete.

The Image Factory endpoint is intentionally plain HTTP on the isolated Elauwit provider LAN. This works only because
the cluster template first installs an explicit `RegistryMirrorConfig` whose `name` exactly matches the installer
reference host, including port. Talos honors that mirror for its own installer pull as well as containerd pulls. A
direct pull of the same host without the mirror defaults to HTTPS and is not an equivalent test.

Never commit the raw or rendered templates. Delete both temporary files after the operation.
Do not print full machine configurations or Omni's `redactedcurrentmachineconfig` field. Extension environment
values can still contain credentials. Select only the network or status fields needed for the check.

Follow the current
[Talos 1.14 and Kubernetes 1.37 release procedure](../releases/README.md) for preflight, runtime proof, and recovery.
`docs/runbooks/talos-latest-upgrade-plan.md` retains historical evidence and the referenced hardware-recovery procedures.

## Tengri runner seccomp

`tengri-runner-amd64.json` and `tengri-runner-arm64.json` are generated Talos machine patches for containerd 2.3.4.
Regenerate them with `bash services/tengri/seccomp/generate.sh` from the repository root. Talos 1.14 manages
`machine.seccompProfiles` at `/var/lib/kubelet/seccomp/profiles`; the slot runner selects
`profiles/tengri-runner.json`. Other containers retain RuntimeDefault. No Kubernetes installer writes host files.

This is a permission change and requires approval before syncing. Render and validate the full current template,
require the exact profile addition to pass a server-side Talos `--mode no-reboot --dry-run` on each target, and
review the Omni dry-run for unrelated changes before syncing. Read back each profile resource and file, then run
native KVM confinement, disk-error, lifecycle and responsiveness acceptance before releasing the new slot image.
See the [profile contract and upstream references](../../../services/tengri/seccomp/README.md).

## Ceph HDD write scheduling, block read-ahead, and 100G storage tuning

Turin and Altra apply `ceph-hdd-write-deadline.yaml` to their six verified Ceph HDD WWIDs and to kernel RBD (`rbd[0-9]*`)
devices. For the six OSD HDDs, the rules set `mq-deadline` `write_expire=500`, `read_ahead_kb=256` (eliminating 8 MiB
read-ahead amplification on Turin's SATA OSDs), and `nr_requests=256` (matching Altra's SAS HBA queue depth). For KRBD
devices, the rule sets `read_ahead_kb=256` instead of Linux's 8 MiB default. The kernel checks soft deadlines between
request batches; this does not guarantee a 500 ms database commit. See the
[Linux scheduler contract](https://docs.kernel.org/block/deadline-iosched.html).

Both 100GbE storage hosts also carry `EthernetConfig` (`enp1s0f1np1` on Altra, `ens1f1np1` on Turin) raising RX/TX rings
from `1024` to `8192` and capping combined RSS channels from `63` to `16` (preventing 126 µs RX ring overflows on 4 MiB
replicated writes and moving Altra `mlx5` completion IRQs off the CPU 22 `mpt3sas`/1GbE IRQ collision), paired with
`38-*-storage-sysctls` (`64 MiB` TCP/socket buffers, `netdev_max_backlog=65536`, `netdev_budget=600`, `fq` + `bbr`,
`vm.dirty_background_bytes=64 MiB`, `vm.dirty_bytes=512 MiB`, and `vm.swappiness=1`).

Use the secret-safe Omni workflow above and require both targets to accept the patches with a Talos
`--mode no-reboot --dry-run` before syncing. Read back all six HDD scheduler/read-ahead values, `talosctl get ethernetstatus`,
`/proc/sys/net/*` and `/proc/sys/vm/*`, and monitor NIC `rx_out_of_buffer` / `rx_discards_phy` and TCP retransmit deltas
under live Ceph traffic. Talos reloads udev rules and retriggers devices when they change; restore explicit prior values
through Omni if rolling back (removing a udev rule does not reset a previously assigned kernel value).

## CI scratch reclamation

The Turin `turin-nvme-transcend` user volume enables filesystem TRIM every 24 hours.
Talos schedules each volume at a stable time within that interval. This configuration does not
trigger an immediate trim. After initial enablement, run one filesystem trim against the mounted
scratch volume and verify completed discards, runner startup, and CI behavior.

## PodCIDR maintenance checks

The cluster-wide `30-galactic-neighbor-cache` patch sets the IPv4 neighbor garbage-collection thresholds to
4,096 / 8,192 / 16,384 entries. The 1,024-entry kernel maximum was exhausted on Turin after the pod-density increase,
causing `arp_cache: neighbor table overflow!`, DNS send errors, and intermittent application connections. The higher
thresholds retain headroom for the host and pod network namespaces. They do not change routes or MTUs.

Apply this patch through the secret-safe render, validate, dry-run, and Omni sync procedure above. It is a live sysctl
change: validate the full resulting machine configurations and require a Talos `--mode no-reboot --dry-run` to accept
only these three settings before syncing. Verify `/proc/sys/net/ipv4/neigh/default/gc_thresh{1,2,3}` on all three hosts,
then sample `/proc/net/stat/arp_cache` before and after DNS and application checks. Its `entries` value is repeated on
each CPU row; take one value rather than summing it. Sum per-CPU `table_fulls` counters and require no new events.
Exercise A and AAAA queries through both CoreDNS endpoints and the DNS Service from existing pods, then verify the
affected application path. Pod readiness and one successful lookup do not establish recovery. A rollback restores
the previous thresholds through the same Omni workflow and can reproduce the outage while neighbor demand is high.

The [100G pod routes](../network/pod-100g-routing.md) depend on the exact current PodCIDRs. Before any Node
re-registration, update those routes and their source rules with the replacement allocation. Run
`python3 devices/galactic/network/verify-pod-routing.py --preflight` before a network sync.

Turin and Altra have re-registered with distinct `/23` PodCIDRs. The template sets both to `maxPods: 500` and requests
`/23` allocations for newly registered Nodes. Apply each target's 500-pod cap through the render, validate, dry-run,
and Omni sync procedure above after its network and storage acceptance. Changing the allocation mask does not resize
existing Nodes' immutable PodCIDRs.

Use the migrated gate after applying both caps:

```bash
python3 devices/galactic/omni/podcidr_preflight.py --node turin --migrated
python3 devices/galactic/omni/podcidr_preflight.py --node talos-192-168-1-85 --migrated
```

The command uses only the `galactic-lan` Kubernetes context. It checks the reviewed three-node membership, readiness,
distinct allocator blocks, current pod addresses, Ceph monitor/OSD/PG recovery, and active/standby CephFS MDS
placement on separate hosts. Pass `--allocator-prefix` to match the verified controller-manager IPv4 mask (default
`23`). With `--migrated`, the target must have that prefix and its final cap: 500 pods for `/23` or 1000 for `/22`.
Without `--migrated`, the preparation gate requires a 250-pod cap throughout Node re-registration, until network
and storage acceptance. Exit code 1 means a failed gate; exit code 2 means live evidence could not be established.
A peer's existing address-capacity mismatch is reported separately as a warning.

For another `/23` Node re-registration, first merge a template change lowering only the selected target from 500 to 250.
Export fresh live credentials, render the changed template, validate it, inspect the Omni sync dry run, and sync it
using the commands above. Verify the target's `.status.capacity.pods` is `250` before running the preparation gate or
draining. After its replacement `/23` network and storage pass acceptance, merge the target's return to 500 and repeat
the render, validate, dry-run, and sync sequence before running the migrated gate and capacity test.

Passing these checks does not prove workload continuity, data backups, disk identity, GPU or Kata operation, or
authorize a drain. Verify those conditions in the reviewed maintenance procedure. In particular, a Kubernetes etcd
snapshot does not back up application volumes, and node membership changes must preserve the existing OSD identities.

The [Turin and Altra maintenance procedure](../../../docs/runbooks/galactic-turin-podcidr-23-migration-plan.md)
records the rehearsed Node re-registration, workload availability decision, restoration, and recovery sequence.
The [Turin /22 upgrade plan](../../../docs/runbooks/turin-slash22-podcidr-upgrade.md) covers a future allocator
change; switching masks before removing the old Turin Node would make it share an allocator block with Ryzen.
`podcidr_patch.py` renders temporary Omni patches from a drained target's snapshots; `podcidr_cleanup.py` performs
the guarded CNI cleanup for old `/22`, `/23` or `/24` allocations inside the maintenance static pod. Neither tool
assigns PodCIDRs or authorizes a production drain or a Talos reset.
The cleanup waits for asynchronous bridge detachment and fails if ports remain owned; it never removes attached ports.

Check the gate's failure cases with:

```bash
python3 -m unittest discover -s devices/galactic/omni -p 'test_podcidr_*.py' -v
ruff check devices/galactic/omni/podcidr_*.py devices/galactic/omni/test_podcidr_*.py
ruff format --check devices/galactic/omni/podcidr_*.py devices/galactic/omni/test_podcidr_*.py
```
