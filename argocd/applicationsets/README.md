# Argo CD ApplicationSets

Status: Current source map for the `galactic` GitOps hierarchy.

The root Argo CD Application is `argocd/root.yaml`. It owns this directory and registers four ApplicationSets:

- `helm-apps.yaml`: OCI Helm releases such as Kargo.
- `bootstrap.yaml`: cluster prerequisites and GitOps controllers.
- `platform.yaml`: shared infrastructure and tooling.
- `product.yaml`: product workloads.

The same root also owns `home-root.yaml`, which delegates the separate home repository, and
`home-repo-credentials.yaml`, which generates its repository credential. A normal repository change must preserve all
of these root-owned resources.

`agents-workspace.yaml` tracks `main` and requires manual sync. It protects the `agents-shell-workspace-ssd` claim
and the `agents-shell-ssd-cutover` snapshot in the existing `agents` namespace. After copying and verifying the idle
workspace, prune only the `agents-shell-ssd-copy` Pod. Wait for the claim to detach before syncing the snapshot.
Once the snapshot is ready, sync `agents-shell-ssd-restore` and verify the read-only restore at `/workspace`.
Removing this temporary Pod releases its ephemeral SSD claim. The separate `agents` Application controls the
workload rollout through Kargo.

## Normal change path

1. Edit the owning ApplicationSet entry or application manifests under `argocd/applications/**`.
2. Run `bun run lint:argocd` and the focused renderer/tests for the changed application.
3. Commit the change and let CI, Kargo where applicable, and Argo CD reconcile it.
4. Verify the generated Application source/revision and sync/health state.

Do not manually create ApplicationSets, apply child applications, or sync around Kargo as a normal deployment path.
ApplicationSet entries own namespaces through `CreateNamespace=true` and managed namespace metadata; child application
renders must not contain `Namespace` resources.

Useful read-only checks:

```bash
GALACTIC_CONTEXT=galactic-lan # or galactic-tailscale
kubectl --context "$GALACTIC_CONTEXT" -n argocd get application root
kubectl --context "$GALACTIC_CONTEXT" -n argocd get applicationsets
kubectl --context "$GALACTIC_CONTEXT" -n argocd get applications.argoproj.io
```

## Initial bootstrap

A new cluster necessarily has a short bootstrap interval before Argo CD can own itself. Follow
`devices/galactic/docs/bootstrap-argocd.md` for that bounded procedure, including CRD ordering and the initial
`argocd/root.yaml` handoff. Once the root Application is healthy, return to the normal GitOps path above.

Only during that first bootstrap, install the large ApplicationSet CRD server-side before handing ownership to Argo
CD:

```bash
GALACTIC_CONTEXT=galactic-lan # or galactic-tailscale
kubectl --context "$GALACTIC_CONTEXT" apply --server-side --force-conflicts \
  -f https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.7/manifests/crds/applicationset-crd.yaml
```

If the server-side apply cannot create a missing CRD, the create-only fallback is:

```bash
curl -fsSL https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.7/manifests/crds/applicationset-crd.yaml \
  | kubectl --context "$GALACTIC_CONTEXT" create -f -
```

Do not use either command as routine reconciliation after `argocd/root.yaml` is healthy.

Before this one-time root handoff on a fresh or rebuilt cluster, complete both prerequisite gates in
`devices/galactic/docs/bootstrap-argocd.md`:

1. **Install Sealed Secrets and restore its controller key.** The gate creates the namespace, installs the
   repository-owned overlay, restores the controller-key Secret from approved secret storage without printing its
   contents, and verifies that the running controller serves the restored certificate.
1. **Bootstrap MetalLB before the root handoff.** The gate applies the repository-owned MetalLB overlay and proves the
   controller, speaker, `metallb-ip-pool`, and L2 advertisement are ready before auto-synced LoadBalancer consumers
   exist.

Do not apply the auto-syncing root Application if either gate fails. Existing repository `SealedSecret` manifests must
remain decryptable, and Traefik must not reconcile before MetalLB can assign its address.

After the Argo CD control plane is ready, perform the one-time handoff to the repository root Application:

```bash
kubectl --context "$GALACTIC_CONTEXT" -n argocd apply -f argocd/root.yaml
kubectl --context "$GALACTIC_CONTEXT" -n argocd get application root
kubectl --context "$GALACTIC_CONTEXT" -n argocd get applicationsets
kubectl --context "$GALACTIC_CONTEXT" -n argocd wait --for=create \
  application/metallb-system --timeout=120s
kubectl --context "$GALACTIC_CONTEXT" -n argocd wait \
  --for=jsonpath='{.status.sync.status}'=Synced application/metallb-system --timeout=300s
kubectl --context "$GALACTIC_CONTEXT" -n argocd wait \
  --for=jsonpath='{.status.health.status}'=Healthy application/metallb-system --timeout=300s
kubectl --context "$GALACTIC_CONTEXT" -n traefik wait \
  --for=jsonpath='{.status.loadBalancer.ingress[0].ip}'=100.100.244.181 service/traefik --timeout=300s
```

The repository is public, so this root handoff does not require a manually registered repository credential. Once the
`root` Application is healthy, it owns every resource listed above; do not apply the child ApplicationSets directly.
The MetalLB waits prove that the manual Application adopted the preflight resources, and the final Service wait proves
that the dependent Traefik Application received the repository-assigned address.

The former Harvester preparation command and manual child-ApplicationSet workflow were removed from this runbook. Their
retained files are tracked for evidence-gated retirement in `docs/repository-cleanup-todo.md`.

## Storage maintenance holds

Bootstrap, product, and platform ApplicationSets preserve the `argocd.argoproj.io/skip-reconcile` and
`storage.proompteng.ai/ceph-remount-owner` annotations. This permits an authorized storage-maintenance operator to
hold one Application while its owning controller stops and restarts a workload. The ApplicationSet must not remove
that hold during volume detachment. No Application is paused by this configuration.

Before taking a hold, verify the Application UID, settled revision, absence of active synchronization or promotion,
and absence of another owner's annotations. Set both annotations atomically with UID/resourceVersion preconditions.
While held, Argo status is stale; use native workload, quorum, PVC identity, and kernel mount checks. Remove only the
owned annotations after the workload has recovered, then verify fresh Argo reconciliation. If detachment or recovery
fails, retain the ownership receipt and recover the same operation before clearing its hold.

Argo documents [skip reconciliation](https://argo-cd.readthedocs.io/en/stable/user-guide/skip_reconcile/) and
[ApplicationSet annotation preservation](https://argo-cd.readthedocs.io/en/stable/operator-manual/applicationset/Controlling-Resource-Modification/).

## Pruning after Kargo maintenance

Hermes and Forgejo use automatic Argo reconciliation in steady state on their
Kargo-owned branches. The verified image and source still enter those branches
only through their authorized Stages. This lets Argo prune obsolete generated
ConfigMaps and completed maintenance resources: Kargo 1.11.4's `argocd-update`
operation does not enable pruning itself. `PruneLast=true` keeps cleanup after
workload health, and resource retention annotations protect recovery data.
Their staged maintenance runbooks require a reviewed manual-policy change
before quiescence and restore automatic reconciliation after acceptance.
