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

### Failed build on 2026-12-29

At 10:58:52 UTC Image Factory returned HTTP 500 while building the Talos `v1.14.5` installer.
The ARM64 compression process for `nvidia-container-toolkit-lts` was killed. Turin uses AMD64,
but the factory publishes both architectures in one index. The registry returned 404 for that
index. We did not sync Omni, install the image or reboot Turin. The NUC reported zero available
space during the build and 1.3 GiB afterward. The cause of the kill is unconfirmed.

| Build evidence | Identifier |
| --- | --- |
| Turin schematic at the time | `cf3a3e88087d1ccb35a6aa3ebc4404bc7b66cd90f836bf66f42cea5b2854f0ca` |
| Build request | `68424b2e-4809-4b61-9415-e17cd9b16d27` |
| Failed manifest request | `d4502b30-82d2-475f-99a9-c9a70469d01a` |
| AMD64 cache manifest | `sha256:ee7e335efaed14524a06c66ae733e13e0ddc9c2478c272e37109ef4904be7275` |
| AMD64 cache archive | `sha256:e9486579c83bf04b893fdbe69fe2446e372e2081ba522a2ee930ecdd6ee87b43` |
| Cached `usr/install/amd64/vmlinuz.efi` | `sha256:e32eeb46d4ced7031ae7beb448f3bf51e110f0481dda02f0bb912710ca4272a0` |

Both EFI command-line sections contained `pcie_ports=compat`. The four AMD64 extension digests
matched the [previous Turin receipt](https://github.com/proompteng/lab/blob/d905710d83cd8f8622d5c06a8766d359e73d1b4f/devices/galactic/releases/talos-v1.14.5.json).
Never use these cache digests as the final installer index or platform digest.

### Rebuild and verify the installer

1. On the NUC, check `df -h /var/lib/image-factory` and the factory logs for the requests above.
   Resolve storage pressure before retrying. Check the [signed catalog and Kata extension](../../nuc/image-factory/README.md#catalog-and-installer-cache-semantics).
2. From the repo root, request the missing index for the **Turin candidate schematic** below.
   This GET can start a build. Keep the current installer for rollback. Skip cache deletion.
   If the desired version, extensions or kernel arguments changed, reassess the candidate first.

   ```bash
   (
     set -euo pipefail
     receipt=devices/galactic/releases/talos-v1.14.5.json
     factory=$(jq -er .factory "$receipt")
     version=$(jq -er .talosVersion "$receipt")
     candidate=61b1dc4d116228679bc0ad06c347d1234c1f2f51e49c3d4917830f582dde9346
     test "$version" = "$(jq -er .talos devices/nuc/image-factory/release.json)"
     hash=$(curl -fsS "$factory/schematics/$candidate" | shasum -a 256 | cut -d ' ' -f1)
     test "$hash" = "$candidate"
     repo="${factory#http://}/metal-installer/$candidate"
     accept='application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json'
     index=$(mktemp)
     trap 'rm -f "$index"' EXIT
     curl -fsS -H "Accept: $accept" "$factory/v2/metal-installer/$candidate/manifests/$version" -o "$index"
     digest="sha256:$(shasum -a 256 "$index" | cut -d ' ' -f1)"
     amd64=$(jq -er '[.manifests[] | select(.platform.os == "linux")] |
       select((map(.platform.architecture) | sort) == ["amd64","arm64"]) |
       .[] | select(.platform.architecture == "amd64") | .digest' "$index")
     test "$(crane digest --insecure "$repo:$version")" = "$digest"
     test "$(crane digest --insecure "$repo@$digest")" = "$digest"
     test "$(crane digest --insecure "$repo@$amd64")" = "$amd64"
     printf 'Installer index %s\nAMD64 manifest %s\n' "$digest" "$amd64"
   )
   ```

3. Stop on any error or missing digest. Verify `pcie_ports=compat` in the completed AMD64 image
   and check all four extension inputs in the factory build log. Record the candidate schematic,
   completed request ID, extension digests, index and platform digests in a reviewed update to
   [Turin's receipt](../../galactic/releases/talos-v1.14.5.json). Keep Altra and Ryzen unchanged.
   The December 29 receipt verifies the old installer. Stop until the
   [artifact identity gate](../../galactic/releases/README.md#artifact-identity-gate) passes for the new one.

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
