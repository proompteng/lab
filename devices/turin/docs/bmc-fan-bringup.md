# Turin BMC and fan bring-up

This runbook records the BMC identity, fan topology, and safe fan-control path
for the Turin H14SSL-NT tower. For routine operation, use the
[1,300 RPM profile](#set-case-fans-near-1300-rpm) and the
[temperature checks](../../galactic/docs/cooling.md).

## Identity

- BMC IP: `100.100.244.170`
- Current Talos API / Kubernetes node IP: `100.100.244.190`
- Historical bring-up / maintenance IP: `100.100.244.171`; do not assume it is the current Talos endpoint
- BMC MAC: `7c:c2:55:f1:69:a6`
- Board: Supermicro `H14SSL-NT`
- Cooler: SilverStone `XE360-SP5`

Resolve current Talos endpoints from
[`docs/runbooks/galactic-kubernetes-access.md`](../../../docs/runbooks/galactic-kubernetes-access.md) before operating
the node.

## Credential handling

For authorized BMC operations, use the existing operator-provisioned local file
`~/.config/lab-secrets/turin-bmc.json`. It contains `host`, `username`, and
`password`. Keep the file at mode `0600` and its directory at mode `0700`.
Load the stored username, including its casing. Keep passwords out of process
arguments, output, and Git. This procedure reads that existing source; it does
not create or copy credentials. Define this helper once for the commands below:

```bash
set +x
turin_ipmi() {
  python3 - "$@" <<'PY'
import json
import os
import subprocess
import sys
from pathlib import Path

credentials = json.loads((Path.home() / '.config/lab-secrets/turin-bmc.json').read_text())
if credentials['host'] != '100.100.244.170':
    raise SystemExit('Credential target does not match Turin BMC')
env = os.environ.copy()
env['IPMI_PASSWORD'] = credentials['password']
subprocess.run([
    'ipmitool', '-I', 'lanplus', '-H', credentials['host'],
    '-U', credentials['username'], '-E', '-N', '2', '-R', '1',
    *sys.argv[1:],
], env=env, check=True, timeout=20)
PY
}
```

Stop on authentication failure. Do not change the credential identity or target.

## Fan state

Verified on 2026-10-11 with Supermicro BMC firmware `1.01`:

- The October test ended in `Optimal`. Read the current settings before each change.
- `FAN2` reports a lower-critical threshold of `280 RPM`.
- `FAN4`, the recorded pump connection, stays at `3780 RPM` during both PWM tests.
- Redfish health and the SEL can retain an earlier alarm. Inspect live fan status
  before considering a separately authorized SEL clear or BMC reset.

## Cooling Topology

The operator identified four case fans, one CPU-cooler fan, and one pump
on 2026-10-12:

| Headers     | Connection     | PWM control group |
| ----------- | -------------- | ----------------- |
| `FAN1,FAN3` | Two case fans  | 0                 |
| `FAN2`      | CPU-cooler fan | 0                 |
| `FANA,FANB` | Two case fans  | 1                 |
| `FAN4`      | Pump           | Stable 12V        |

- Pump: SilverStone `XE360-SP5` pump tach on motherboard `FAN4`.
- Pump behavior: stable 12V/full speed. Do not slow it for noise control.
- The BMC exposes shared duty control for groups 0 and 1. Different fan
  models in the same group can run at different RPM at the same duty.
- Case-fan front/rear positions remain unverified.

## Source Notes

- H14SSL-N/NT fan headers `FAN1`-`FAN4`, `FANA`, and `FANB` are 4-pin headers
  controlled by BMC Thermal Management.
- SilverStone `XE360-SP5` pump spec: `3 pin`, `12V`, `0.38A`,
  `4000 +/- 10% RPM`.
- SilverStone `XE360-SP5` radiator fan spec: `4 pin PWM`, `600-2800 RPM`.
- SilverStone documentation calls for stable 12V pump power.
- The cooler does not include a SilverStone software fan controller or quiet-mode
  module. The CPU-cooler fan follows its motherboard/controller PWM input.

## Verified BMC controls

- Supported BMC/SMCIPMITool fan modes: `Standard`, `FullSpeed`, `Optimal`, and
  `HeavyIO`.
- `Liquid Cooling` and `Smart Speed` are general IPMICFG mode names, but this
  BMC rejects those mode IDs.
- A brief `Standard` test increased `FAN2` from `1540` to `2520 RPM`; it did not
  make the machine quieter. The test restored `Optimal`.
- Manual PWM control works after enabling the ATEN global bypass below. Older
  tests without that bypass do not establish that manual control is unavailable.
- This board rejected the OpenBMC per-zone flag read
  `raw 0x2e 0x04 0xcf 0xc2 0x00 0x00 0x01` with `0xc7`.

### Set case fans near 1,300 RPM

Use the [credential helper](#credential-handling) in Bash on the management Mac. Verify
`100.100.244.170` and MAC `7c:c2:55:f1:69:a6`. Confirm the wiring above and that no
other controller owns the fans. Keep a second terminal ready for recovery.

The [H14 ATEN bypass](https://github.com/petersulyok/smfc/blob/199db316d015e1717db256ba253067a9be454ab9/doc/X14H14_MANUAL_FANCONTROL.md#part-4--aten-boards)
disables automatic temperature response for **both groups**. The base mode can still
read `02` during bypass. Use fixed duty only under supervision or with a controller
that monitors temperatures, handles failed reads and restores automatic cooling on exit.
Keep System Lockdown enabled if the board rejects a command.

#### Check before changing speed

Record the original automatic mode (`00` Standard or `02` Optimal), duties, fan speeds
and temperatures. Stop for an unknown starting mode, an alarm or a missing required
reading. Check [storage, GPU and NIC temperatures](../../galactic/docs/cooling.md) too.

```bash
turin_ipmi lan print 1 | grep -E '^(IP Address |MAC Address )'
turin_ipmi raw 0x30 0x45 0x00
turin_ipmi raw 0x30 0x70 0x66 0x00 0x00
turin_ipmi raw 0x30 0x70 0x66 0x00 0x01
turin_ipmi sensor list | grep -Ei 'fan|temp'
```

The following readings were verified on 2026-12-29. The BMC rounds down the
requested percentages. Use the request bytes in the command and the returned bytes
for verification. If speeds and temperatures already meet the target, skip the write.

| Group | Request | Readback | Headers and expected RPM |
| --- | --- | --- | --- |
| 0 | `0x47` (71%) | `46` (70%) | `FAN1` and `FAN3` 1,260, CPU `FAN2` 1,680 |
| 1 | `0x49` (73%) | `48` (72%) | `FANA` and `FANB` 1,260 |

The pump stayed at 3,780 RPM on `FAN4`. Leave its 12 V supply alone.
The CPU fan shares group 0. Lowering it also slows two case fans.

#### Prepare automatic recovery

Define this function **before** enabling bypass. Pass the recorded automatic mode.
Release alone left the reduced duty in place during testing. Refresh the mode too.

```bash
turin_automatic() {
  local mode=$1 released=1 attempt
  case "$mode" in 00|02) ;; *) return 1 ;; esac
  for attempt in 1 2 3; do
    if turin_ipmi raw 0x30 0x70 0x66 0x02 0x00; then
      released=0
      break
    fi
    echo "Bypass release attempt $attempt failed" >&2
  done
  if turin_ipmi raw 0x30 0x45 0x01 "0x$mode" && test "$released" -eq 0; then
    sleep 9
    turin_ipmi sdr list
    return
  fi
  turin_ipmi raw 0x30 0x70 0x66 0x01 0x00 0x64 || true
  turin_ipmi raw 0x30 0x70 0x66 0x01 0x01 0x64 || true
  echo 'Recovery failed. Verify the BMC and both fan groups immediately.' >&2
  return 1
}
```

#### Apply and verify

Run this block alone in Bash. On success it leaves fixed duty active. A failed command,
unexpected duty or failed fan reading triggers recovery.

```bash
(
  set -eo pipefail
  declare -F turin_automatic >/dev/null
  original=$(turin_ipmi raw 0x30 0x45 0x00 | tr -d '[:space:]')
  case "$original" in 00|02) ;; *) exit 1 ;; esac
  trap 'turin_automatic "$original" || exit 1' EXIT
  trap 'exit 1' HUP INT TERM
  turin_ipmi raw 0x30 0x70 0x66 0x02 0x01
  turin_ipmi raw 0x30 0x70 0x66 0x01 0x00 0x47
  turin_ipmi raw 0x30 0x70 0x66 0x01 0x01 0x49
  sleep 9
  test "$(turin_ipmi raw 0x30 0x70 0x66 0x00 0x00 | tr -d '[:space:]')" = 46
  test "$(turin_ipmi raw 0x30 0x70 0x66 0x00 0x01 | tr -d '[:space:]')" = 48
  turin_ipmi sdr list | awk -F'|' '
    /^(FAN[1234AB] |CPU Temp |DIMMA~F Temp |DIMMG~L Temp |AOC_NIC1 Temp )/ {
      print
      if (!seen[$1]++) count++
      if ($3 !~ /^[ ]*ok[ ]*$/ || $2+0 <= 0) bad = 1
    }
    END { exit (bad || count != 10) }'
  trap - EXIT HUP INT TERM
)
```

Compare the RPM with the table, then repeat the temperature checks after settling
and under load. Check both DIMM groups and `AOC_NIC1` against their live limits even
when status is `ok`. Inspect `turin_ipmi sel elist last 10` for new events.

#### Restore automatic cooling

At the end of supervision, on unexpected speeds or rising temperatures near a
limit, run `turin_automatic 00` for the original Standard mode or `turin_automatic 02`
for the original Optimal mode. The December session started in Standard. Use the
mode recorded **before** any trials. Repeat the [preflight](#check-before-changing-speed)
and verify the duties and RPM respond to automatic control. Recheck after a reset.
If recovery fails, the function attempts full duty on both groups. Treat cooling as
unverified until you confirm it at the machine.

### Measured fan groups

These are separate brief tests on 2026-10-11, not steady-load thermal acceptance:

| Header | Automatic RPM | Group 0 requested 55% | Group 1 requested 85% |
| ------ | ------------: | --------------------: | --------------------: |
| `FAN1` |          1260 |                  1120 |                  1260 |
| `FAN2` |          1540 |                  1260 |                  1540 |
| `FAN3` |          1120 |                   980 |                  1120 |
| `FAN4` |          3780 |                  3780 |                  3780 |
| `FANA` |          1680 |                  1680 |                  1400 |
| `FANB` |          1680 |                  1680 |                  1400 |

`FAN1`, `FAN2`, and `FAN3` respond together. `FANA` and `FANB` form the second
group. The three-pin pump's unchanged RPM does not establish a separate PWM
group. The CPU-cooler and pump roles above come from the recorded wiring;
front/rear case-fan positions and Noctua-to-header assignments remain unverified.
The BMC reports header names and RPM, not cable routing or fan model numbers.

The 2026-10-11 readback at 16:49 PDT was `Optimal`, with automatic duties of `63%`
and `100%`, CPU `43 C`, NIC `93 C`, and all fan sensors OK. No fixed manual
setting or continuous fan controller was left running.

## Hardware Fan-Control Path

Keep the pump on stable 12V and control only the CPU-cooler fan.

For physical PWM adjustment, `Noctua NA-FC1` is an alternative to software control.

- It can manually generate/reduce PWM duty for up to three 4-pin PWM fans.
- It includes SATA power and a 3-way splitter.
- Its `no stop` mode keeps fans above roughly `300 RPM`, which helps avoid
  BIOS/BMC low-RPM fan alarms.
- Use the SATA-powered path so radiator fan current does not load the H14SSL-NT
  fan header.

Recommended wiring:

```text
PSU SATA power -> NA-FC1 SATA power adapter
H14SSL-NT FAN2 -> NA-FC1 input
NA-FC1 output -> CPU-cooler fan
```

Startup procedure:

1. Set the controller to 100%.
2. Boot and verify `FAN2`, `FAN4`, CPU, memory, and system temperature sensors.
3. Reduce the dial gradually.
4. Keep `FAN2` comfortably above the lower-critical threshold.
5. Validate with the case closed and the final airflow path installed.

Other controller options:

- `Aqua Computer QUADRO`: better for autonomous saved curves with a temperature
  probe, but it requires USB/Aquasuite setup.
- `Phanteks PH-PWHUB_02 Universal Fan Controller`: usable only when a physical
  three-step remote is preferred and the controller is available.

Avoid plain PWM hubs as the noise fix. `SilverStone CPF04`, `Noctua NA-FH1`, and
the case `Nexus+ 2` are powered splitters; they repeat the motherboard PWM
signal. If the H14SSL-NT/BMC sends 100%, those hubs still run the CPU-cooler fan
hard.

The Fractal Design Define 7 XL rear `Nexus+ 2` hub remains useful only as a
powered distribution hub. It is not an independent fan controller.

## Pump Noise

If the pump is the audible source, troubleshoot mechanical causes instead of BMC
fan curves:

- pump/radiator vibration against the case
- trapped air or gurgling
- cable contact with fan blades
- radiator mounting pressure

A pump that remains too loud at its specified speed is a cooler/noise issue, not
a BMC fan-curve issue.

## Read-Only IPMI Checks

```bash
turin_ipmi chassis power status
turin_ipmi sensor get FAN2
turin_ipmi sensor get FAN4
turin_ipmi sensor | rg -i 'fan|temp'
turin_ipmi sel elist | tail -n 50
```

## Power Recovery

Prefer a normal Talos reboot while the Talos API and storage stack are responsive. Use BMC power control only after the
specific action is authorized and the exact node, etcd, Ceph, and workload gates have been checked.

For the three-node `galactic` control plane:

1. Verify all etcd members and identify the leader.
2. Cordon `turin`.
3. If Turin is the etcd leader, run `talosctl --nodes 100.100.244.190 etcd forfeit-leadership` and verify the new leader.
4. Verify that the other Ceph storage host is available and no second control-plane/storage node is in maintenance.
5. Issue exactly the authorized action.

```bash
turin_ipmi chassis power cycle
```

After the node returns, verify the four expected NVMe devices by model, serial, and size; Kubernetes readiness and
pressure; etcd membership; all six Ceph OSDs; PG recovery; and workload scheduling before uncordoning. The complete
sequence is in
[`docs/runbooks/galactic-storage-and-workload-recovery.md`](../../../docs/runbooks/galactic-storage-and-workload-recovery.md).

## Redfish Fan Checks

Load the same protected credential file in Python so HTTP authentication stays
out of process arguments. These requests read settings; they do not change them:

```bash
python3 - <<'PY'
import base64
import json
import ssl
import urllib.request
from pathlib import Path

credentials = json.loads((Path.home() / '.config/lab-secrets/turin-bmc.json').read_text())
if credentials['host'] != '100.100.244.170':
    raise SystemExit('Credential target does not match Turin BMC')
auth = base64.b64encode((credentials['username'] + ':' + credentials['password']).encode()).decode()
for path in (
    '/redfish/v1/Managers/1/Oem/Supermicro/FanMode',
    '/redfish/v1/Chassis/1/ThermalSubsystem',
):
    request = urllib.request.Request('https://' + credentials['host'] + path,
                                     headers={'Authorization': 'Basic ' + auth})
    with urllib.request.urlopen(request, context=ssl._create_unverified_context(), timeout=8) as response:
        print(json.dumps(json.load(response), indent=2))
PY
```

The trusted management endpoint uses its existing self-signed certificate.
The observed `FanMode` values are `Standard`, `FullSpeed`, `Optimal`, and
`HeavyIO`. `FansFullSpeedOverrideEnable` was absent from `ThermalSubsystem`;
do not PATCH a property that this resource does not expose.

## SEL Cleanup

Clear SEL only after live sensor state is OK:

```bash
turin_ipmi sel clear
turin_ipmi sel elist
```
