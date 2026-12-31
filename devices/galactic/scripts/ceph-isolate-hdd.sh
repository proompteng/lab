#!/usr/bin/env bash
# One-time conversion of Galactic's six-HDD CRUSH map, before admitting any SSD.
set -euo pipefail
umask 077

if [[ $# -lt 1 || $# -gt 2 || ${1:-} != /* || ( ${2:---check} != --check && ${2:---check} != --commit ) ]]; then
  echo "Usage: $0 /absolute/new-backup-directory [--check|--commit]" >&2
  exit 2
fi
mkdir "$1"
cd "$1"
toolbox() {
  kubectl --context galactic-lan -n rook-ceph exec -i deploy/rook-ceph-tools -- "$@"
}

# Keep a verified, off-cluster copy. Refuse the write if the source changes.
toolbox ceph osd getcrushmap -o - > before.bin
shasum -a 256 before.bin > SHA256SUMS
shasum -a 256 -c SHA256SUMS
toolbox bash -se -- "$(cut -d' ' -f1 SHA256SUMS)" "${2:---check}" <<'TOOLBOX'
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
ceph osd dump -f json > state.json
jq -e '
  .fsid == "5ade350d-92fe-49df-829e-37c1fbaf6c50" and
  ([.osds[].osd] == [0,1,2,3,4,5]) and all(.osds[]; .up == 1 and .in == 1)
' state.json >/dev/null
version=$(jq -er '.crush_version' state.json)
pgs=$(jq -er '[.pools[].pg_num] | add' state.json)
ceph pg stat -f json | jq -e --argjson pgs "$pgs" '
  .pg_ready and .pg_summary.num_pgs == $pgs and
  all(.pg_summary.num_pg_by_state[]; (.name | startswith("active+")) and
    (.name | test("degraded|undersized|inconsistent|incomplete") | not))
' >/dev/null
ceph osd crush dump -f json > crush.json
jq -e '
  (.devices | length) == 6 and all(.devices[]; .class == "hdd") and
  all(.rules[]; [.steps[] | select(.op == "take").item_name] == ["default"])
' crush.json >/dev/null
rules=$(jq -er '.rules | length' crush.json)
ceph osd getmap -o current.osd
osdmaptool current.osd --export-crush before.bin
echo "$1  before.bin" | sha256sum -c -
crushtool -i before.bin --reclassify --reclassify-root default hdd -o hdd.bin
crushtool -d hdd.bin -o hdd.txt
[[ $(grep -c 'step take default class hdd$' hdd.txt) == "$rules" ]]
cp current.osd hdd.osd
osdmaptool hdd.osd --import-crush hdd.bin
for map in current hdd; do
  osdmaptool "$map.osd" --test-map-pgs-dump-all > "$map.pgs"
done
[[ $(grep -c ' raw (' current.pgs) == "$pgs" ]]
cmp current.pgs hdd.pgs
echo "CRUSH version $version, $rules HDD rules, $pgs identical PG mappings"
if [[ $2 == --commit ]]; then
  ceph osd dump -f json | jq -e --slurpfile original state.json '.epoch == $original[0].epoch' >/dev/null
  ceph osd setcrushmap "$version" -i hdd.bin
  ceph osd crush rule dump -f json | jq -e --argjson count "$rules" '
    length == $count and all(.[]; [.steps[] | select(.op == "take").item_name] == ["default~hdd"])
  '
fi
TOOLBOX
