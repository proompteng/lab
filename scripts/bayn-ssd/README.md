# Bayn SSD handoff

Use the merged revision and a private directory outside the repository for this maintenance window.
Run each phase with `python3 -B scripts/bayn-ssd/volumes.py PHASE DIRECTORY CLAIM`. The allowlist
contains the ten Bayn claims. A new SSD PVC alone does not move a byte.

1. Confirm the `galactic-tailscale` context, healthy Ceph, a completed backup, ongoing WAL archive,
   exact accounting, no open orders or positions and zero unresolved mutations. Run `postgres.py check DIRECTORY`,
   `valkey.py check` and `objects.py`. The two object buckets have their own placement independent of RBD.
2. Run `stage` for each claim. This allocates SSD storage and sets both PVs to Retain. Save original
   identities and mounts. Hold manual and automated Argo sync for Bayn and Bayn Valkey during handoff.
   Wait for reviewed SSD manifests on the Kargo branch before stopping writers.
3. Pause Bayn invocations, stop publishers and workers, and verify SQL clients have drained.
   Run `valkey.py pause DIRECTORY/valkey.json`, then `postgres.py hibernate DIRECTORY` outside any backup.
   Follow the [ledger steps](../../docs/bayn/ssd-ledger.md). Keep all three owners stopped.
4. Run `copy` per claim. Jobs use read-only sources and verify both trees before emitting receipts.
   Check `valkey.py copies DIRECTORY/valkey.json`, then `valkey.py orphan DIRECTORY/valkey.json`.
   Run `postgres.py offline DIRECTORY`. Recheck the hold before proceeding.
5. Only after all receipts pass, use `rebind` for each claim. The original PV and files stay retained.
   Do not rerun a partial release. Inspect both retained PVs and their claim UIDs against the receipt
   before completing a missing prebinding. Never release a PV to arbitrary claim selection.
6. Check `ledger.py bound DIRECTORY`. Restore reviewed storage specifications through Argo, with the
   writer workloads still stopped. Run `valkey.py resume DIRECTORY/valkey.json` if still paused
   and `postgres.py resume DIRECTORY` once the new storage specifications are observed.
   Run the corresponding `verify` steps and `ledger.py after DIRECTORY` before resuming writers.
7. Restore normal reconciliation and only the invocations paused for maintenance. Verify the ledger,
   financial totals, both Valkey members, replication, backups and actual RBD mounts. An old local
   volume is stale after writes resume. Never start it alongside or in place of the new data.
