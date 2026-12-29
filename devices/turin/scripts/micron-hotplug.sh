#!/bin/sh
set -eu

usage() {
  echo "usage: $0 status | {power-on|hold|release} {1-1|2-1|3|4|5} BOOT_ID" >&2
  exit 2
}

case "${1:-status}" in
  status) [ "$#" -le 1 ] || usage ;;
  power-on|hold|release)
    [ "$#" -eq 3 ] || usage
    case "$2" in 1-1|2-1|3|4|5) ;; *) usage ;; esac
    case "$3" in ''|*[!0-9a-f-]*) usage ;; esac
    [ "${#3}" -eq 36 ] || usage
    ;;
  *) usage ;;
esac

turin() {
  talosctl --context ryzen -e 100.100.244.190 -n 100.100.244.190 "$@"
}

if [ "${1:-status}" = power-on ]; then
  case "$2" in 1-1) bus=c1 ;; 2-1) bus=c3 ;; 3) bus=c5 ;; 4) bus=c7 ;; 5) bus=e1 ;; esac
  log=$(turin dmesg)
  printf '%s\n' "$log" | grep -F "pci 0000:$bus:00.0: [1344:5191]" >/dev/null
  printf '%s\n' "$log" | grep -F "pciehp: Slot($2): Button press: will power off" >/dev/null
fi

# talosctl decodes each --args as CSV. Keep the whole remote program in a single field.
remote_program() {
  cat <<'SCRIPT'
set -eu
test "$(cat /sys/class/dmi/id/board_name)" = H14SSL-NT
fingerprint() { tr -d '[:space:]' < "$1" | sha256sum | cut -d ' ' -f 1; }
test "$(fingerprint /sys/class/dmi/id/product_uuid)" = 9d44ec374e02a6e7dd77b6d8edc5d452cd5f9bdac9a5510ad90f0db79804bf26
boot=$(cat /proc/sys/kernel/random/boot_id)
echo "Turin boot $boot"
op=$1
if [ "$op" != status ]; then test "$boot" = "$3"; fi
hp=/sys/bus/pci_express/drivers/pciehp
cmdline=$(cat /proc/cmdline)
case " $cmdline " in
  *" pcie_ports=compat "*)
    test "$op" = status || { echo "pcie_ports=compat permits status only" >&2; exit 1; }
    test ! -e "$hp"
    compat=1 ;;
  *)
    test -d "$hp"
    compat=0 ;;
esac

check_disk() {
  test "$(basename "$(dirname "$(readlink -f "$dev")")")" = "$port"
  test "$(cat "$dev/vendor")" = 0x1344
  test "$(cat "$dev/device")" = 0x5191
  test "$(basename "$(readlink -f "$dev/driver")")" = nvme
  set -- "$dev"/nvme/nvme*
  test "$#" = 1
  test "$(fingerprint "$1/serial")" = "$serial_hash"
  grep -q MTFDHAL3T8TCT "$1/model"
  test "$(cat "$1/state")" = live
  test "$(cat "$dev/current_link_width")" = 4
  test "$(cat "$dev/current_link_speed")" = '8.0 GT/s PCIe'
  ns=${1##*/}n1
  test -d "$1/$ns"
}

slot_check() {
  slot=$1
  port=0000:$2
  addr=0000:$3:00
  serial_hash=$4
  dev=/sys/bus/pci/devices/$addr.0
  svc=$port:pcie004
  path=/sys/bus/pci/slots/$slot
  echo "slot $slot  $svc  $addr.0"
  if [ "$compat" = 1 ]; then
    test ! -e "/sys/bus/pci_express/devices/$svc"
    test ! -e "/sys/bus/pci_express/devices/$port:pcie001"
  else
    test -d "/sys/bus/pci_express/devices/$svc"
    test -d "/sys/bus/pci_express/devices/$port:pcie001"
  fi
  if [ "$op" = power-on ]; then
    test -d "$hp/$svc"
    test "$(cat "$path/address")" = "$addr"
    test "$(cat "$path/adapter")" = 1
    test "$(cat "$path/power")" = 0
    test ! -e "$dev"
    echo 1 > "$path/power"
    sleep 3
    test "$(cat "$path/power")" = 1
  fi
  if [ ! -d "$dev" ]; then
    echo "  missing endpoint"
    missing=1
    return
  fi
  check_disk
  case "$op" in
    hold)
      test -d "$hp/$svc"
      echo "$svc" > "$hp/unbind"
      sleep 1
      test ! -e "$hp/$svc"
      check_disk ;;
    release)
      test ! -e "/sys/bus/pci_express/devices/$svc/driver"
      echo "$svc" > "$hp/bind"
      sleep 1
      test -d "$hp/$svc"
      check_disk ;;
  esac
  if [ "$compat" = 1 ]; then state=compat
  elif [ -d "$hp/$svc" ]; then state=bound
  else state=unbound
  fi
  disk=/dev/$ns
  if [ ! -b "$disk" ]; then disk=/proc/1/root/dev/$ns; fi
  test -b "$disk"
  test "$(dd if="$disk" bs=1048576 count=1 2>/dev/null | wc -c)" -eq 1048576
  echo "  $ns live, x4, 8 GT/s, 1 MiB readable, pciehp $state"
}

missing=0
while read -r slot_id root bus_id expected; do
  if [ "$op" = status ] || [ "$slot_id" = "$2" ]; then
    slot_check "$slot_id" "$root" "$bus_id" "$expected"
  fi
done <<'PORTS'
1-1 c0:01.1 c1 adfcdca6a1fb5f0fb16644afe06f5e19a5688b3ea669db256c34e8c5000b0ea3
2-1 c0:01.2 c3 d8669ba0919ba1c9f5bd728aea8f074cb160e9d19c12f515312cd748a49dd10c
3   c0:01.3 c5 9f6db61fff5388baef8f3c3a7b23f6ebf7d2187843425359d34e02e468780039
4   c0:01.4 c7 977f3cacca7beb41df927fd7662e0998dc55a33f7f42ce2c775acad31b6b6e59
5   e0:01.2 e1 7a1b692b812bf8a6acb27cd5b98255b41ce9f290f89b9aa221287f8eea2f7bb5
PORTS
test "$missing" = 0
echo "micron $op verified"
SCRIPT
}
field=$(remote_program | sed 's/"/""/g')
op=${1:-status}
image=docker.io/library/alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
result=$(turin debug "$image" --args=/bin/sh --args=-c \
  --args="\"$field\"" --args=micron --args="$op" --args="${2:-all}" --args="${3:-none}") || {
  printf '%s\n' "$result" >&2
  exit 1
}
printf '%s\n' "$result"
printf '%s\n' "$result" | tr -d '\r' | grep -Fx "micron $op verified" >/dev/null
