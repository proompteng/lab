# galactic cluster

This directory is the repository source for the existing three-node Talos/Kubernetes cluster managed by Omni:

- **Omni/Talos cluster name**: `galactic`
- **kubectl context**: `galactic-lan`
- **desired Talos**: `v1.14.5`
- **desired Kubernetes**: `v1.37.0`
- **Kubernetes API access**: use `galactic-lan` or `galactic-tailscale` through Ryzen; the
  [access runbook](../../docs/runbooks/galactic-kubernetes-access.md) owns the current endpoints.

The Elauwit provider LAN uses the following Talos API addresses. These are local-network endpoints even though they
are in `100.100.244.0/24`; do not replace them with Tailscale addresses:

| Machine | Kubernetes node       | Architecture | Talos API         | Omni machine UUID                      |
| ------- | --------------------- | ------------ | ----------------- | -------------------------------------- |
| Ryzen   | `talos-192-168-1-194` | `amd64`      | `100.100.244.141` | `ff115a00-c307-11f0-a28f-648eab3e4100` |
| Turin   | `turin`               | `amd64`      | `100.100.244.190` | `8bf7ec00-171c-11f1-8000-7cc255f16774` |
| Altra   | `talos-192-168-1-85`  | `arm64`      | `100.100.244.142` | `12345678-9abc-deff-1234-56789abcdeff` |

Omni owns Talos machine configuration and OS/Kubernetes upgrades. Argo CD owns Kubernetes applications. Do not apply
routine machine configuration directly with `talosctl` after the Omni handoff.

Legacy Harvester, Rancher, and K3s assets remain in the working tree only while their external dependencies are verified.
They are not current cluster instructions; follow `docs/repository-cleanup-todo.md` for their bounded retirement work.

Runbooks:

- [Fan controls and temperature checks](docs/cooling.md) for Turin, Altra and Ryzen
- [Ryzen compute/local-storage placement](scheduling/README.md) (Ceph service exception, client migration, and AMD64 CI scratch)
- [Hardware and network upgrade plan](docs/hardware-network-upgrade-plan.md) (received 100G parts, installation order, and Ceph migration gate)
- `devices/galactic/releases/README.md` (Talos 1.14 and Kubernetes 1.37 rollout)
- [Talos 1.14.5 acceptance](releases/talos-v1.14.5-acceptance.md)
- `devices/galactic/docs/add-control-plane-node.md`
- `devices/galactic/docs/bootstrap-argocd.md`
- `devices/galactic/docs/troubleshooting-networking.md`
- `devices/galactic/omni/README.md`
- [Turin /22 PodCIDR upgrade plan](../../docs/runbooks/turin-slash22-podcidr-upgrade.md)
- `devices/galactic/docs/tailscale.md` (Omni-owned Tailscale validation)
- `docs/runbooks/talos-latest-upgrade-plan.md` (historical Talos 1.13.9 / Kubernetes 1.36.4 release)
- `devices/galactic/extensions/kata/README.md`

Related:

- Ryzen bootstrap: `devices/ryzen/docs/cluster-bootstrap.md`
- Ampone join: `devices/ampone/docs/cluster-bootstrap.md`
- Altra join: `devices/altra/docs/cluster-bootstrap.md`
- Ingress controller (Traefik): `argocd/applications/traefik`

## Tailscale

Omni owns the Tailscale system extension and per-machine `ExtensionServiceConfig` in
`devices/galactic/omni/cluster-template.yaml`. Follow `devices/galactic/omni/README.md` for secret-safe rendering,
validation, dry-run, and sync. Use `devices/galactic/docs/tailscale.md` for read-only runtime validation; do not apply
the retained per-device patches directly.
