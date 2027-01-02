# Local-path storage

General node-local claims use `local-path`; AMD64 CI scratch uses `local-path-ci-amd64`.
Neither class replicates data.

AMD64 CI scratch is restricted to Ryzen and Turin. Turin's CI allocations use the dedicated directory
`/var/lib/kubelet/ci-amd64` on its large system NVMe. Its general `local-path` allocations use
`/var/local-path-provisioner` on that same filesystem; the directory separates ownership, not I/O.
The small Intel and Transcend devices remain reserved for explicit retained workloads. Existing bound volumes
keep their original paths. Kafka's static volumes are owned by the [Kafka application](../kafka/README.md),
not this provisioner.

Before enabling Turin in ARC, sync this application's reviewed revision and verify that the provisioner loaded
the CI mapping. ARC's existing scratch initializer checks the XFS mount and requires 45 GiB free after seeding
each new claim. The claim size is not a quota: check node free space and actual build I/O before raising concurrency.

## Bayn admission policies

Bayn uses Ceph SSD claims for PostgreSQL data and WAL, ledger files and Valkey snapshots.
The `bayn-operator-scratch` policy keeps the operator-created CNPG runtime and plugin volumes
and Valkey helper files on bounded memory volumes. It runs only on new database pods in Bayn.

The `bayn-ledger-retention` policy sets `Retain` on SSD PVs bound to `bayn/data-ledger-0`,
`bayn/data-ledger-1` and `bayn/data-ledger-2`. Tigresse retains claims on cluster deletion,
whereas the PV policy protects files after claim deletion. Verify the policy on each bound PV
and preserve the ledger files for explicit recovery or retirement.
