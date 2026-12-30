# Galactic installer builder

This pod runs the same stock Sidero Image Factory and Distribution images as the
[NUC](../../../devices/nuc/image-factory/README.md). It prefers Turin and can run on Altra.
The NUC remains Omni's endpoint and the persistent store for installers and recovery images.
Use the [build and publication commands](../../../devices/galactic/releases/README.md#building-and-publishing-an-installer)
from an operator workstation. Building or publishing a candidate leaves machine state unchanged.

Kustomize imports the NUC factory config, including the signed catalog policy. The second config
limits concurrent builds and binds the worker to loopback. Both registry and factory are private
to the pod. The operator workstation uses the Kubernetes API for builds and verification. During
publication the NUC opens its own loopback port forward through the worker node's LAN API to
pull the image layers. There is no Service, Ingress, host mount or service account token.

The registry and scratch volumes use bounded RAM. Losing the pod discards unfinished builds.
Finish publication and verify the NUC copy before starting maintenance. A replacement pod starts
with an empty cache. If the cache fills, check for active builds before restarting this deployment.
Keep the NUC registry intact.

## Verification

From the repository root, run

```bash
kustomize build argocd/applications/talos-image-factory | kubeconform -strict -summary -skip SealedSecret
kubeseal --context galactic-lan --controller-name sealed-secrets --controller-namespace sealed-secrets \
  --validate <argocd/applications/talos-image-factory/installer-signer.yaml
kubectl --context galactic-lan -n talos-image-factory rollout status deployment/talos-image-factory
kubectl --context galactic-lan -n talos-image-factory get pods -o wide
```

The strict-scope SealedSecret binds the existing factory cache key to
`talos-image-factory/installer-signer`. Only the factory mounts it. For an approved key change,
use the cluster's current sealing certificate on the NUC and seal the key there with
`kubeseal --raw --scope strict --namespace talos-image-factory --name installer-signer`.
Use the ciphertext as `spec.encryptedData.cache-signing-key.key` and validate before merging.
Coordinate any rotation with the NUC and verify recovery images before retiring an old signer.
