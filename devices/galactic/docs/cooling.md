# Check Galactic cooling

Use this checklist before and after a fan change, after a BMC reset and again under
representative load. Start with a read-only sample. If temperatures and speeds already meet
the target, leave the controller alone. Fixed duty disables automatic ramping.

## Read the controllers

| Machine | Read first | Set and restore |
| --- | --- | --- |
| Turin | [Load the IPMI helper](../../turin/docs/bmc-fan-bringup.md#credential-handling) and [read sensors](../../turin/docs/bmc-fan-bringup.md#check-before-changing-speed) | [Case fans near 1,300 RPM](../../turin/docs/bmc-fan-bringup.md#set-case-fans-near-1300-rpm) and [release bypass](../../turin/docs/bmc-fan-bringup.md#restore-automatic-cooling) |
| Altra | [Read native fan speeds](../../altra/docs/bmc-ipmi.md#bmc-shell-control) and [module temperatures](../../altra/docs/bmc-ipmi.md#read-cpu-and-ram-temperatures) | [Case fans near 1,300 RPM](../../altra/docs/bmc-ipmi.md#set-case-fans-near-1300-rpm) and [restart automatic cooling](../../altra/docs/bmc-ipmi.md#restore-automatic-cooling) |
| Ryzen | Read `k10temp` and `amdgpu` below | Talos exposed no fan PWM or tachometer on this host during the December check. |

Turin reports DIMMs in two groups. Altra's carrier shows front and rear air temperatures.
Use its module for CPU, RAM channels and regulators. Compare with the live limits. On
2026-12-29 Turin's DIMM limit was 85 °C and Altra's memory-hot threshold was 80 °C.
Altra channels 3 and 7 returned unavailable. Mark missing readings unknown.

## Read host temperatures

Run the following block in Bash on the management Mac with `kubectl` and `jq`. It uses
existing running pods on the [current nodes](../README.md) and needs no new workload.
Check the context and node identities first. If Kubernetes or a required pod is down,
report the missing readings and use the BMC checks above.

```bash
kubectl config current-context
kubectl --context galactic-lan -n default get nodes -o wide
```

```bash
(
  set -eo pipefail
  cooling_kube() { kubectl --context galactic-lan --request-timeout=30s -n "$@"; }
  cooling_pod() {
    cooling_kube "$1" get pods -l "app=$2" --field-selector "spec.nodeName=$3,status.phase=Running" -o json |
      jq -er '[.items[] | select(.metadata.deletionTimestamp == null)
        | select(any(.status.conditions[]?; .type == "Ready" and .status == "True"))
        | .metadata.name][0] // error("No ready sensor pod on the selected host")'
  }
  date -u
  for host in turin talos-192-168-1-85 talos-192-168-1-194; do
    echo "$host"
    sensor_pod=$(cooling_pod rook-ceph rook-ceph.rbd.csi.ceph.com-nodeplugin "$host")
    cooling_kube rook-ceph exec -i "$sensor_pod" -c csi-rbdplugin -- python3 - <<'PY'
from pathlib import Path

for hw in sorted(Path("/sys/class/hwmon").glob("hwmon*")):
    device = (hw / "device").resolve()
    model = device / "model"
    name = (hw / "name").read_text().strip()
    for sensor in sorted(hw.glob("temp*_input")):
        label = sensor.with_name(sensor.name.replace("_input", "_label"))
        print(name, device.name, model.read_text().strip() if model.exists() else "",
              label.read_text().strip() if label.exists() else sensor.name,
              f"{int(sensor.read_text()) / 1000:.1f} C")
PY
    case "$host" in
      turin) gpu_app=nvidia-dcgm-exporter; gpu_container=nvidia-dcgm-exporter ;;
      talos-192-168-1-85) gpu_app=altra-nvidia-device-plugin; gpu_container=nvidia-device-plugin ;;
      *) continue ;;
    esac
    gpu_pod=$(cooling_pod gpu-operator "$gpu_app" "$host")
    cooling_kube gpu-operator exec "$gpu_pod" -c "$gpu_container" -- nvidia-smi \
      --query-gpu=name,temperature.gpu,temperature.memory,fan.speed,utilization.gpu --format=csv
    osd_pod=$(cooling_pod rook-ceph rook-ceph-osd "$host")
    cooling_kube rook-ceph exec "$osd_pod" -c osd -- sh -c '
      for disk in /dev/sd[a-z]; do
        [ -b "$disk" ] || exit 1
        smartctl -n standby -a -j "$disk" || exit 1
      done' | jq -r '[.device.name, (.model_name // .product // .scsi_product // "unknown"),
        (.temperature.current // "unknown"), "C", "SMART pass", .smart_status.passed] | @tsv'
  done
)
```

## Interpret the sample

- Compare the inventory with the expected drives. In December, Turin had nine NVMe drives,
  including five Micron U.2 drives. Altra had two NVMe drives and Ryzen had one. Turin and Altra
  each had four SAS SSDs and three HDDs. Match by model and host because device numbers can change.
- Use NVMe `Composite` for the drive reading. Keep hotter internal sensors separate. A nonzero
  `smartctl` exit stops the check. Inspect that drive's status before continuing. Standby disks
  may have no current reading. GPU fan speed is a percentage. `N/A` means unknown.
- Check the [Mellanox NIC sensor and limit](../network/README.md#read-nic-temperature) on both
  storage hosts. The two `mlx5` functions can report the same card temperature. Turin's
  `bnxt_en` reading is the onboard NIC. Use the lower applicable BMC or device alarm limit.
- If a required sensor fails, a fan stalls or a temperature approaches its limit, restore
  automatic cooling using the board-specific procedure and recheck under supervision.
  Escalate if the temperature keeps climbing. A single idle sample cannot establish cooling under load.
