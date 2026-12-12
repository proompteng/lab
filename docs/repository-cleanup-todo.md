# Repository Cleanup TODO

Status: Active, evidence-gated maintenance backlog.

This file tracks cleanup that has a concrete repository target but still needs live ownership, external-consumer, stored
data, or validation evidence before deletion. Completed repository invariants (root legacy commands, direct-cluster
deploy paths, false-green package scripts, duplicated CI synth checks, stale proto triggers, and top-level `archive/`
removal) are enforced in `packages/scripts/src/docs/__tests__/agent-instructions-hygiene.test.ts`. Normal production
changes remain CI/GitOps-managed; this backlog is not authorization for direct cluster mutation.

## Legacy Harvester, Rancher, and K3s assets

- [ ] Verify whether any live Harvester environment, remote OpenTofu state, operator workflow, registry consumer, or
      recovery procedure still depends on:
  - `tofu/harvester/**`
  - `tofu/rancher/**`
  - `kubernetes/install.sh`, `kubernetes/install-k3s.ts`, and `kubernetes/devices.json`
  - `ansible/inventory/hosts.ini`, `ansible/inventory/group_vars/k3s_cluster.yml`, and the K3s/Rancher playbooks
- [ ] After that verification, delete only the retired Harvester, Rancher, K3s, and legacy inventory assets and update
      their remaining callers in the same change.
- [ ] Preserve current Talos/Omni material under `devices/galactic/**`, Coder infrastructure, Rook/Ceph canaries and
      benchmarks, and general Kubernetes manifests.

Completion evidence: no live or external consumer, no required remote state, no current documentation reference, clean
repository searches, and focused validation for every retained infrastructure path.

## Unclassified OpenTofu ownership

- [ ] Verify the Cloudflare account owner, remote state, and intended management boundary for `tofu/cloudflare/**`.
- [ ] Add a scoped operator runbook if the stack remains active; otherwise retire it in a focused change.

Completion evidence: one documented owner and state backend for a retained stack, or verified absence of external and
state consumers before deletion.

## Disabled Ecran and Juge overlay

The [Wave 19K audit](cleanup/codebase-and-cluster-pruning-audit-2026-11-27.md#deleted-files) records removal of the
five broken Ecran, Juge, and Riposte builders: their sources are absent, CI does not call them, and no live Galactic
workload uses their images. No registry artifacts were removed.

- [ ] Obtain owner sign-off on the disabled Ecran/Juge overlay, its recovery dependencies, and any external image readers
      before a separate [retirement PR](cleanup/codebase-and-cluster-pruning-audit-2026-11-27.md#owner-sign-off-candidates).
