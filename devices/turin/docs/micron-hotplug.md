# Recover missing Micron U.2 drives on Turin

Use this only on the H14SSL-NT with the December 2026 cabling. Keep the five drives out of Rook and
other provisioning until a later maintenance boot proves stable enumeration without intervention.
**Do not hot-swap with hotplug notifications disabled.**

## Distinguish the two NVMe paths

On December 29 we updated BIOS 1.7 to 2.0 (board image `BIOS_H14SSL-1D9F_20260317_2.0_STDsp.bin`).
After an update, check the settings in Setup before saving. Use the [BMC cookbook](bmc-fan-bringup.md)
for identity, sensor readback and the console. Preserve the [ORICO UEFI boot entry](talos-boot-default.md).

- The passive RIITOP carrier in slot 3 needs four independent x4 links. In Advanced → CPU Configuration →
  CPU1 Information, check G2. It had reverted to Auto. We saved `x4x4x4x4` and exited Setup with F4.
  Require ORICO (Talos), Intel and Transcend (scratch) and Kingston (Ceph DB) before uncordoning Turin.
  Verify all twelve 96 GiB DIMMs, A1 through L1, and recheck sensors after POST.
- The five Micron 9200 PRO drives use separate MCIO to U.2 cables. P0/P1 remained Auto. JSATA1 was
  removed during installation. Neither the jumper nor the G2 change established a cause for the U.2 loss.
  Each drive negotiated PCIe 3.0 x4 (8 GT/s per lane).

| Linux slot | Root port | Endpoint | Serial suffix |
| --- | --- | --- | --- |
| `1-1` | `0000:c0:01.1` | `0000:c1:00.0` | `E01C` |
| `2-1` | `0000:c0:01.2` | `0000:c3:00.0` | `F02D` |
| `3` | `0000:c0:01.3` | `0000:c5:00.0` | `1902` |
| `4` | `0000:c0:01.4` | `0000:c7:00.0` | `DC78` |
| `5` | `0000:e0:01.2` | `0000:e1:00.0` | `E034` |

The helper checks SHA-256 of the board UUID and full serials with whitespace stripped.
Slot `6` (`e0:01.3` → `e3`) reported an adapter even though it was empty and had no link. Exclude it.
Slots `1` and `2` belong to the NIC and GPU. Never derive a slot from an NVMe number.

## Establish what disappeared

Run from the checkout on a trusted terminal. The [helper](../scripts/micron-hotplug.sh) runs a one-shot
Talos debug container. Its default operation reads sysfs and 1 MiB from each namespace, discarding the data.

```bash
micron=devices/turin/scripts/micron-hotplug.sh
turin() { talosctl --context ryzen -e 100.100.244.190 -n 100.100.244.190 "$@"; }
turin get disks
turin dmesg | grep -E '1344:5191|pciehp|Link Down|AER|nvme.*(timeout|reset)'
"$micron" status
```

The kernel enumerated all five `[1344:5191]` endpoints, then reported
`pciehp: Slot(…): Button press: will power off in 5 sec`. Slots `1-1` and `5` lost power.
Powering those two back on recovered all five. About 13 minutes later slots `3`, `4` and `5` were off.
This distinguishes a hotplug power event from a drive that never trained. The source of the button
signals is unresolved. If POST never saw a drive, the map differs, or link/AER errors dominate, stop.
Check cabling, power and firmware during a powered-down window.

## Before rebooting Turin

**A reboot alone loses the temporary holds.** [PR #17788](https://github.com/proompteng/lab/pull/17788)
added `pcie_ports=compat` to Turin's [Omni template](../../galactic/omni/cluster-template.yaml)
to prevent Linux's native hotplug driver from acting on phantom button presses.
The flag takes effect only after Turin boots an installer-generated image that contains it.
Building the installer leaves the running kernel unchanged. **A live Omni sync can drain and
reboot Turin**, even at the same Talos version.

### Installer recovered on 2026-12-29

The [current receipt](../../galactic/releases/talos-v1.14.5.json) pins the completed Turin installer.
Only Turin's kernel arguments changed. Both AMD64 EFI command-line sections in the published
installer contain `pcie_ports=compat`. The running system still used the
[previous receipt](https://github.com/proompteng/lab/blob/798a05d6587f6672e8a3d39e0682fbe3d8c096c9/devices/galactic/releases/talos-v1.14.5.json)
at verification. Keep its installer available for rollback.

The original NUC build finished AMD64, then the client disconnected at 900 seconds. Image Factory
[continues the build after a disconnect](https://github.com/siderolabs/image-factory/blob/v1.6.1/internal/frontend/http/registry.go#L397-L438).
At 10:58:52 UTC the ARM64 NVIDIA toolkit compressor was killed about 20 minutes into the asset
build. That timing matches the [per-asset deadline](https://github.com/siderolabs/image-factory/blob/v1.6.1/internal/asset/asset.go#L190-L208).
The NUC also ran out of disk space. The precise cause of the kill remains unconfirmed.
With no ARM64 image, the version tag returned 404.

After reclaiming unused Docker images, the NUC reused AMD64 and completed the signed index in
650 seconds. A separate cold build on Turin completed both architectures in 229 seconds.
The builds used the same four extension digests and produced different installer digests. The NUC
still serves the original completed index. Use the [cluster builder](../../galactic/releases/README.md#building-and-publishing-an-installer)
for future builds.

| Evidence | Identifier |
| --- | --- |
| Initial and failed requests | `68424b2e-4809-4b61-9415-e17cd9b16d27`, `d4502b30-82d2-475f-99a9-c9a70469d01a` |
| Completed NUC request | `99624aa2-b749-428d-99e9-f5095067df5d` |
| Published AMD64 `usr/install/amd64/vmlinuz.efi` | `sha256:e32eeb46d4ced7031ae7beb448f3bf51e110f0481dda02f0bb912710ca4272a0` |
| Turin cold build | `81474768-b4d4-43da-838d-e86a70d88f30` |

Recheck the [artifact identity gate](../../galactic/releases/README.md#artifact-identity-gate)
before the maintenance window. To inspect the selected EFI image from the repository root, run
the following with the release tools, jq, sha256sum, objdump and a private evidence directory.

```bash
(
  set -euo pipefail
  : "${EVIDENCE_DIR:?Set a private directory outside the checkout}"
  devices/galactic/releases/installer.py verify turin "$EVIDENCE_DIR/turin"
  image=$(jq -er '(.factory | sub("^http://"; "")) + "/metal-installer/" +
    .profiles.turin.schematic + "@" + .profiles.turin.platformDigest' devices/galactic/releases/talos-v1.14.5.json)
  efi="$EVIDENCE_DIR/turin/vmlinuz.efi"
  crane export --insecure "$image" - | tar -xOf - usr/install/amd64/vmlinuz.efi >"$efi"
  sha256sum "$efi"
  objdump -s -j .cmdline "$efi"
)
```

Compare the file hash with the table and check both command lines for the compatibility argument.
Stop on any mismatch.

### Schedule the Omni rollout

1. Follow the [Omni render, validation and dry run](../../galactic/omni/README.md). Expect only
   `KernelArgs` for Turin (`8bf7ec00-171c-11f1-8000-7cc255f16774`). Stop on unrelated changes.
2. In the maintenance window, check all three etcd members, Ceph health, drain constraints and
   the ORICO boot disk. Finish active work, stop the Tengri guests and prepare for
   [fenced recovery with the existing homes](../../../docs/tengri/operations.md#replacing-a-claimed-guest-while-retaining-its-home).
   Guest RAM can be lost. Record Turin's boot ID with `turin read /proc/sys/kernel/random/boot_id`.
3. Sync the reviewed rendered template through Omni and let it manage the reboot. Verify a changed
   boot ID and matching current and desired candidate schematics in `MachineUpgradeStatus`.
   Reapply the [validation cordon](../../galactic/omni/README.md) if Omni uncordons Turin.

## Check the running boot mode

Run `devices/turin/scripts/micron-hotplug.sh status` again. On a compatibility boot, require
`pciehp compat` on all five drives and `micron status verified`.
Only `status` is available in this mode. The flag disables [native port services](https://github.com/gregkh/linux/blob/v6.18.58/drivers/pci/pcie/portdrv.c#L768-L787)
across Turin, including power management events and bandwidth control. Before admitting workloads,
verify both NICs, GPU, all nine NVMe namespaces, SAS and SATA disks, and Ceph health. Recheck for
loss after cold boots and sustained reads. Firmware can still handle events.

To roll back, remove the argument from Turin's Machine, repeat the reviewed rollout and verify the
native bindings after reboot. The original button events may return.

## Temporary intervention for unused drives on native boots

Require a supervised maintenance window, unchanged physical wiring and no users, mounts, OSDs or local
volumes on the target. Compare the printed boot ID to `turin read /proc/sys/kernel/random/boot_id`.
Use the same ID throughout. A changed boot requires a fresh inventory. Run one operation on one verified
slot at a time. For example, for an absent `1-1` with the matching events and slot power zero, run

```bash
boot=$(turin read /proc/sys/kernel/random/boot_id)
"$micron" power-on 1-1 "$boot"
```

This writes only `1` to that slot's `power` after checking boot evidence, slot address, adapter, service and
absent endpoint. Confirm the serial and readback. If phantom presses recur, start with one recovered port.

```bash
"$micron" hold 1-1 "$boot"
"$micron" status
```

`hold` verifies the parent, PCI IDs, serial, model, driver, controller state and negotiated link before
unbinding just the port's `:pcie004` service from `pciehp`. The [Linux service removal path](https://github.com/torvalds/linux/blob/v6.18/drivers/pci/hotplug/pciehp_core.c#L228-L236)
tears down hotplug reporting. The slot power file can disappear. Leave the root port, AER and NVMe
drivers attached. We verified the first port, then held the remaining four individually.
A failed check after a write can leave that change in place. Inspect the last slot reported before continuing.

Record held services with the boot ID. Require `micron status verified`, all five reads, nine NVMe
namespaces total, and no new errors over a period longer than the observed recurrence. Recheck on every
boot. Each per-port hold lasts only for the current boot.

## Release a hold on a native boot

With all consumers fenced and the slot still live, run `"$micron" release 1-1 "$boot"` for that held
slot and verify `pciehp bound`. Repeat only for ports held in this boot. Rebooting into native mode
also restores driver binding. Either route can restore the unexpected power events. Check the inventory
again before admitting workloads. Avoid unattended retries and power-off writes.
