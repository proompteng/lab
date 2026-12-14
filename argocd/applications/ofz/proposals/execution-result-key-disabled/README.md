# Proposal (DISABLED): Ofz Protected Execution Result Key (`OFZ_EXECUTION_RESULT_KEY_FILE`)

> **Status: DISABLED — DO NOT ENABLE WITHOUT EXPLICIT OWNER APPROVAL.**
>
> This directory is **not** referenced by `argocd/applications/ofz/kustomization.yaml` or
> `argocd/applications/ofz/control-plane/kustomization.yaml`. Active `Deployment/ofz-api` runs with
> `protected_result_storage=false` and fails closed (`FailedPrecondition`) before upstream dispatch if any caller sets
> `recovery.retain_result: true`.

## Exact Requirement

Enabling encrypted protected-result retention in Ofz (`services/ofz/src/platform/result_store.rs`, migration
`0010_execution_result_recovery.sql`) requires provisioning one new cluster-local symmetric encryption secret in
namespace `ofz` and mounting it read-only onto `Deployment/ofz-api`:

| Item | Exact Value / Constraint |
| --- | --- |
| Secret name & namespace | `Secret/ofz-execution-result-key` in namespace `ofz` (via strict-scoped `SealedSecret`) |
| Argo CD sync wave | `argocd.argoproj.io/sync-wave: "-9"` (enforced by `services/ofz/tests/ha_manifests.py`) |
| Secret key | `result_key` containing **exact 32 raw random bytes** (no trailing newline, no hex/base64 text encoding, not all zeros) |
| Mount path on `Deployment/ofz-api` | `/var/run/ofz/result-key` (`readOnly: true`, `defaultMode: 0440`, `items: [{ key: result_key, path: result_key }]`) |
| Env var on `Deployment/ofz-api` | `OFZ_EXECUTION_RESULT_KEY_FILE=/var/run/ofz/result-key/result_key` |

## Preserved Authority Boundary

- **No changes** to ServiceAccounts (`ofz-api`), SPIFFE workload identities, RBAC (`Role`/`ClusterRole`), CNPG roles
  (`ofz_api`, `ofz_migrator`, `ofz_archiver`), SpiceDB policy/grants, ExternalSecrets, NetworkPolicies, or Relay
  connector credentials/destinations.
- Protected result bodies remain double opt-in: callers must still explicitly request `recovery.retain_result: true` on
  an operation with a `result_recovery` policy in `argocd/applications/relay/config.json`.

## Replica Parity & Rotation Semantics

- Both replicas of `Deployment/ofz-api` mount the exact same Secret (`ofz-execution-result-key`) so any replica can
  decrypt results retained by another replica.
- `ResultStore` holds a single active AES-256-GCM key (`OFZ_EXECUTION_RESULT_KEY_FILE`). Rotating `result_key` makes
  previously retained encrypted rows in `ofz.platform_execution_results` undecryptable (`Code::DataLoss`) until their
  TTL expires (bounded by `MAX_RESULT_RETENTION_SECS = 86400` and per-operation connector retention policy, e.g. `600s`
  for `agents/lab:start_run`), without re-executing upstream mutations.

## Owner Approval & Enablement Procedure

Only after explicit owner approval:

1. Generate **exact 32 raw bytes** outside the checkout and seal them with strict scope against the cluster's active
   Sealed Secrets controller (`sealed-secrets/sealed-secrets`):

   ```bash
   umask 077
   tmp_key="$(mktemp)"
   trap 'rm -f "$tmp_key"' EXIT
   openssl rand 32 > "$tmp_key"
   test "$(wc -c < "$tmp_key")" -eq 32

   kubectl create secret generic ofz-execution-result-key \
     --namespace ofz \
     --from-file=result_key="$tmp_key" \
     --dry-run=client -o yaml \
     | kubeseal \
         --controller-name=sealed-secrets \
         --controller-namespace=sealed-secrets \
         --scope=strict \
         --format=yaml \
     > argocd/applications/ofz/control-plane/execution-result-key-sealedsecret.yaml
   ```

   Add `argocd.argoproj.io/sync-wave: "-9"` to both `metadata.annotations` and `spec.template.metadata.annotations`
   (matching `execution-result-key-sealedsecret.template.yaml` and existing `control-plane/*-sealedsecret.yaml`).

2. Add `execution-result-key-sealedsecret.yaml` to `argocd/applications/ofz/control-plane/kustomization.yaml` and apply
   the env var + read-only volume/volumeMount from `api-result-key.patch.yaml` to
   `argocd/applications/ofz/control-plane/api.yaml`.

3. Validate rendered manifests locally before opening the enablement PR:

   ```bash
   bash services/ofz/test-ha-manifests.sh
   ```

4. Roll out exclusively via reviewed PR -> `main` merge -> Kargo `ofz-release` promotion -> Argo CD reconciliation,
   then verify `protected_result_storage=true` in `Deployment/ofz-api` startup logs.
