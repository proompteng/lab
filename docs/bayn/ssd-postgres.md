# Move both Bayn PostgreSQL instances to Ceph SSD

Run from the reviewed checkout with `receipts` set to the private receipt directory used by
`scripts/bayn-ssd/volumes.py`. Keep the maintenance hold on Bayn writers through SQL verification.
Coordinate the object-store move so Barman can archive WAL before waking the cluster.

1. Run `python3 scripts/bayn-ssd/postgres.py check "$receipts"` for a read-only rehearsal.
   Stage `bayn-db-1`, `bayn-db-1-wal`, `bayn-db-2` and `bayn-db-2-wal` with `volumes.py`.
   Check the next daily backup and avoid overlap. Drain Bayn writers, verify zero unresolved mutations
   with the execution controller and keep the Argo hold in effect.
2. Run `python3 scripts/bayn-ssd/postgres.py hibernate "$receipts"`. This records the primary's repeatable-read
   baseline and uses [CNPG hibernation](https://cloudnative-pg.io/docs/1.31/declarative_hibernation/)
   to stop both instances. Run `python3 scripts/bayn-ssd/postgres.py offline "$receipts"` before copying.
   A failed annotation or timeout requires checking actual hibernation and Pod state before proceeding.
3. Use `volumes.py copy` for the four staged claims. Check all four source and destination tree proofs
   before rebinding any claim. Each copy must preserve its own instance's data and WAL as a pair.
   Follow the approved rebind procedure. Keep the original PVs under `Retain`.
4. Reconcile the reviewed SSD storage classes with both instances still hibernated. Verify the original
   cluster UID and all four replacement PVCs before running `python3 scripts/bayn-ssd/postgres.py resume "$receipts"`.
   It validates receipts, backing PVs and CNPG metadata, then removes the maintenance annotation.
   Wait for two Ready instances and both data and WAL volumes mounted on each.
5. Run `python3 scripts/bayn-ssd/postgres.py verify "$receipts"`. It checks physical RBD mounts, the system
   identifier, quorum replay, reconciliation, zero positions, balanced receipts and identical row digests.
   Arrival checks cover each capture's ordered chunk ordinals and content hashes. The offline tree proofs
   cover the stored bytes, including compressed arrivals. Keep the baseline and copy receipts private.

On a mismatch keep writers stopped, retain both sets of PVs and diagnose the failed check. Never mix
an original data volume with a replacement WAL volume. Once a writer resumes the originals are stale.
