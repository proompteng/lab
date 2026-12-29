# NUC Image Factory

This directory runs the community Sidero Labs Image Factory `v1.6.1` on the NUC. Omni uses it as the primary factory
for per-machine Talos schematics. The factory is reachable only on the Elauwit provider LAN at
`http://100.100.244.148:8081`; port `8080` remains owned by Pi-hole, and the backing OCI registry is private to the
Compose network.

The factory serves the signed Talos `v1.14.5` catalog pinned in `release.json`. It contains every official Sidero Labs
extension plus the signed Kata `4.1.0-r6` image. The accepted r4 catalog at
`ghcr.io/proompteng/talos-extensions:v1.13.9` remains available for recovery. This is the supported community path: the separate
`enterprise.extraExtensions` feature is not required.

## Trust and persistent state

Input image verification stays enabled. The factory accepts only:

- Sidero Labs release identities issued by Google; and
- the `proompteng/lab` Kata workflow on `refs/heads/main`, issued by GitHub Actions OIDC.

The generated ECDSA key signs cached assets and custom installers. It lives at
`/var/lib/image-factory/secrets/cache-signing-key.key`, mode `0600`, and must be included in encrypted NUC backups.
The [Galactic worker](../../../argocd/applications/talos-image-factory/README.md) mounts the same
key from its dedicated, namespace-bound SealedSecret. Restore this key and the persistent registry
from backup together. Regenerating the key invalidates the existing installer signatures.
The local registry and temporary storage live under `/var/lib/image-factory`.

During [publication](../../galactic/releases/README.md#building-and-publishing-an-installer), the NUC uses
its existing `galactic` kubectl identity to pull installers over `eno1` from the worker's API on TCP 6443.
Install the [provider firewall rules](../pihole/README.md) before publishing. The copy helper runs on
demand over SSH. Keep the registry port private and the worker port forward bound to loopback.
Serving and verifying a cached installer work independently of the cluster.

## Bootstrap and deploy

The operator command expects the NUC's Compose project in `~/image-factory`. For recovery, restore
the existing key and registry before starting the factory. Run from that directory on the NUC.

```bash
cp .env.example .env
./bootstrap.sh
```

`bootstrap.sh` is idempotent: it creates the persistent directories and signing key once, validates that the NUC owns
`100.100.244.148/25`, pulls the digest-pinned images, starts both services, and verifies the Talos 1.14 catalog and
smoke installer. Include `release.json` when syncing this directory. Docker Buildx is required for the catalog digest check.

On an empty registry, verification stops with a smoke schematic ID. Run the
[builder and publisher](../../galactic/releases/README.md#building-and-publishing-an-installer)
with that ID on the operator workstation, then rerun `./verify.sh`. A new factory key requires a
reviewed public-key pin and an updated SealedSecret before the worker can publish. During a cluster outage
recover the NUC registry from backup so prebuilt images remain available.

Only after `verify.sh` passes, deploy the updated `devices/nuc/omni/omni.yaml` and restart the Omni container. Confirm
that Omni reports `http://100.100.244.148:8081/` as its primary Image Factory before changing any machine extensions.

Routine commands:

```bash
docker compose --env-file .env ps
docker compose --env-file .env logs --tail 100 image-factory
./validate.sh
./verify.sh
```

## Catalog and installer cache semantics

The catalog version tag is a discovery pointer. Rollout authority is the signed catalog digest and digest-pinned Kata
entry in `release.json`, together with the target installer receipt. Run the following from this directory on the NUC
to confirm the live factory resolution before every node phase:

```bash
export FACTORY='http://100.100.244.148:8081'
export TALOS_VERSION="$(jq -er .talos release.json)"
export EXPECTED_KATA_DIGEST="$(jq -er '.kataCatalogEntry | split("@") | .[1]' release.json)"

curl -fsS "$FACTORY/version/$TALOS_VERSION/extensions/official" \
  | jq -er '.[] | select(.name == "proompteng/talos-kata-runtimes") | .digest' \
  | grep -Fx "$EXPECTED_KATA_DIGEST"
```

`verify.sh` requires the published Talos 1.14 catalog digest and the factory's resolved Kata digest to match
`release.json`. It registers the Kata and Tailscale smoke schematic, checks the private registry tag,
verifies its local signature and reads the two-platform index by digest. It never requests a version build.
The NUC check also requires the retained
Talos 1.13.9 version to remain discoverable. It does not prove that every existing per-machine
installer cache entry was rebuilt. A schematic ID hashes the ordered customization request, not the resolved extension
image contents. Publishing a new digest under the catalog tag, restarting Image Factory, and receiving the same
schematic ID can therefore leave an older `metal-installer` manifest cached for that schematic and Talos version.

Before Omni reboots a target, capture its exact schematic customization with
`GET /schematics/<schematic-id>`, the current catalog digest readback, the generated installer manifest digest, and
factory or registry build evidence tying that installer to `EXPECTED_KATA_DIGEST`. Extension name/version, catalog
tag, schematic ID, or a successful pull is not sufficient. If that chain cannot be established, stop and rebuild or
invalidate only the target artifact through a reviewed procedure. The complete gate and rollout sequence are in
the current [artifact identity gate](../../galactic/releases/README.md#artifact-identity-gate).

### Rebuild exactly one cached installer

Build on the [cluster worker](../../galactic/releases/README.md#building-and-publishing-an-installer)
with the reviewed schematic. Keep the old version tag while staging. Compare both extension lists,
the completion proofs and both indexes. If the digest already matches, publication only verifies
the existing image.

A conflicting version is a separate replacement requiring approval. Preserve a verified recovery copy
by immutable digest, including the completion signature, before any tag change. Never delete the old
index to force a factory build. The normal publisher refuses to overwrite a different version tag.
After a reviewed replacement, follow the [same-schematic procedure](../../galactic/releases/README.md#same-schematic-artifact-replacement).
Omni cannot detect a digest change alone.

## Omni handoff

The installer registry is HTTP on a private LAN. Before changing a schematic, apply this Talos config document to all
three machines through the exported Omni cluster template and wait until every pending config update has completed:

```yaml
apiVersion: v1alpha1
kind: RegistryMirrorConfig
name: 100.100.244.148:8081
endpoints:
  - url: http://100.100.244.148:8081
skipFallback: true
```

The exact Talos `v1.13.9` lifecycle path validates installer images with the system-containerd registry resolver, and
that resolver consumes `RegistryMirrorConfig`. The explicit `http://` endpoint is therefore used for both Talos-owned
installer pulls and CRI pulls. Without this mirror, an image reference such as
`100.100.244.148:8081/metal-installer/...` defaults to HTTPS and fails against this factory.

Then add `proompteng/talos-kata-runtimes` to each machine's `systemExtensions`, preserving its existing extensions:

| Machine                                        | Required extension set                                                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ryzen / `ff115a00-c307-11f0-a28f-648eab3e4100` | `siderolabs/amdgpu`, `siderolabs/amd-ucode`, `siderolabs/glibc`, `siderolabs/tailscale`, `proompteng/talos-kata-runtimes`                            |
| Turin / `8bf7ec00-171c-11f1-8000-7cc255f16774` | `siderolabs/nvidia-open-gpu-kernel-modules-lts`, `siderolabs/nvidia-container-toolkit-lts`, `siderolabs/tailscale`, `proompteng/talos-kata-runtimes` |
| Altra / `12345678-9abc-deff-1234-56789abcdeff` | `siderolabs/nvidia-open-gpu-kernel-modules-lts`, `siderolabs/nvidia-container-toolkit-lts`, `siderolabs/tailscale`, `proompteng/talos-kata-runtimes` |

For future staged extension changes, the control-plane machine-set upgrade strategy remains rolling with
`maxParallelism: 1`. Change and sync only one
machine's extension list per phase. A new rollout uses Ryzen, Turin, Altra order; a resumed rollout finishes the
already-started machine first. Start the next phase only after the
current target passes installer identity, Kubernetes, etcd, Ceph, drain, and all four runtime gates in the Galactic
runbook.

All three machines now report valid factory schematic metadata. Complete the
[current artifact gate](../../galactic/releases/README.md#artifact-identity-gate), then follow the scoped
[1.14.5 maintenance procedure](../../galactic/releases/README.md#talos-1145-patch-upgrade).
