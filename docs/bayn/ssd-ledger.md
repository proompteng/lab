# Move Bayn's three existing TigerBeetle files to SSD

Tigresse v0.1.8 makes the storage class immutable on the cluster and the StatefulSet.
Its [controller](https://github.com/proompteng/tigresse/blob/v0.1.8/internal/controller/tigerbeetlecluster_controller.go)
adopts orphaned Services, the start script and the disruption budget. Preserve their identities.
Keep the cluster ID, replica count, ordinal filenames and pinned image unchanged.

This procedure takes the entire ledger offline. Require a Bayn maintenance window, zero unresolved
mutations, exact accounting, and stopped writers. Hold both manual and automatic Argo sync for Bayn
throughout the copy. Check the hold covers the remaining work before removing either controller.
Use a fresh private directory outside the checkout for `receipts`. Keep the original retained volumes.

## Stop ledger reconciliation and release the files

Run from the repository root in Bash. The commands restrict metadata removal to the recorded object
UIDs. Never delete the cluster CR with cascading dependent removal or disable the shared operator.

```bash
set -euo pipefail
umask 077
: "${receipts:?set the private copy receipt directory}"
test "$(kubectl config current-context)" = galactic-tailscale
ledger_kube() { kubectl --context galactic-tailscale -n bayn "$@"; }
before="$receipts/ledger-before.json"
test ! -e "$before"
python3 -B scripts/bayn-ssd/ledger.py before "$receipts" > "$before.tmp"
mv "$before.tmp" "$before"
ledger_resource=tigerbeetleclusters.tigerbeetle.proompteng.ai
ledger_kube get "$ledger_resource" ledger -o json > "$receipts/ledger-cluster.json"
ledger_kube get sts ledger -o json > "$receipts/ledger-sts.json"
jq -e '{apiVersion:"v1",kind:"DeleteOptions",propagationPolicy:"Orphan",preconditions:{uid:.cluster}}' "$before" |
  ledger_kube delete --raw /apis/tigerbeetle.proompteng.ai/v1alpha1/namespaces/bayn/tigerbeetleclusters/ledger -f -
ledger_kube wait --for=delete "$ledger_resource/ledger" --timeout=90s
version=$(ledger_kube get sts ledger -o json | jq -er --arg uid "$(jq -r .sts "$before")" '
  select(.metadata.uid == $uid and (.metadata.ownerReferences | length) == 0
    and .spec.persistentVolumeClaimRetentionPolicy == {whenDeleted:"Retain",whenScaled:"Retain"})
  | .metadata.resourceVersion')
ledger_kube scale sts ledger --current-replicas=3 --resource-version="$version" --replicas=0
ledger_kube wait --for=delete pod/ledger-0 pod/ledger-1 pod/ledger-2 --timeout=180s
jq -e '{apiVersion:"v1",kind:"DeleteOptions",propagationPolicy:"Foreground",preconditions:{uid:.sts}}' "$before" |
  ledger_kube delete --raw /apis/apps/v1/namespaces/bayn/statefulsets/ledger -f -
ledger_kube wait --for=delete sts/ledger --timeout=90s
python3 -B scripts/bayn-ssd/ledger.py offline "$receipts"
```

## Verify the handoff before startup

1. Use the common offline copy and prebinding procedure on `data-ledger-0`, `data-ledger-1`
   and `data-ledger-2`. Require the source and target ledger file digests to match per ordinal.
   Each copy must preserve root ownership and mode `0600`. Remove the copy pods before checking the bindings.
2. Run `python3 -B scripts/bayn-ssd/ledger.py bound "$receipts"`. Check the three SSD bindings
   against the copy receipts before releasing Argo. The format init container creates an empty ledger
   when its expected file is absent. Never start with an empty claim.
3. With the reviewed SSD revision promoted, release Bayn sync. Argo recreates the cluster resource.
   Tigresse recreates the StatefulSet and uses the existing bound claims.
4. Run `python3 -B scripts/bayn-ssd/ledger.py after "$receipts"`. Verify the native Nop, current peer
   addresses, direct I/O and existing-file acknowledgments. Compare Bayn accounting totals and
   exact reconciliation with the recorded baseline before resuming writers.

If a check fails, keep writers paused and preserve both copies. Before any SSD startup, a rollback
requires restoring all original bindings and the reviewed original manifest together. Once any SSD
replica has started, never restart its stale local copy. Preserve the newest files and repair forward.
