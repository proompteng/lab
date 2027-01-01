# Retire an approved set of unused arrival bodies

This operation handles a single closed cohort before any native archive transfers. The owner replaces the chunk
relation, copies only retained captures, and keeps each original epoch and seal. No object upload is involved.
The normal archive and its retention defaults remain unchanged. Startup runs none of these scripts.

## Freeze the decision

Deploy the reader that rejects absent sealed bodies. Fence capture, archive, assessment and research writers
outside trading hours. Confirm the independent recovery point. Keep the fence through final verification.
Identify registrations, replay plans, control studies, holds, open reports, source files and required ordinals
in all stores. Keep the whole capture if any dependency, missing evidence or ownership question remains.
A seal, an elapsed period or an incomplete stream alone cannot establish that a body is disposable.

Run as the journal owner using a dedicated connection with UTC timestamps and error-stop enabled. Run
`input.sql`, then load only independently cleared records into `pg_temp.approved_native_retirements`.
The columns in file order identify the capture, epoch content hash, seal status, last chunk hash, durable and
observed sequence, chunk count, compressed bytes, ordered header digest, experiment digest and external evidence
digest. The last digest identifies the approved private classification, including its exact scope and source checks.
Obtain these values from the independent review. The following expressions specify how to compare the two SQL
digests in a UTC session.

```sql
SELECT capture_id, encode(sha256(convert_to(string_agg(content_hash,'' ORDER BY ordinal),'UTF8')),'hex')
FROM public.native_arrival_chunks GROUP BY capture_id;

SELECT encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n'
  ORDER BY experiment_id COLLATE "C"),''),'UTF8')),'hex') FROM public.research_experiments x;
```

## Replace the relation

1. Run `prepare.sql` in the same connection. Check the approved IDs against the frozen decision. The plan
   is immutable. The checks require an unchanged experiment inventory, no matching qualification, no overlapping
   evidence, no open captures, no archive receipts and no unexpected dependencies on the original table.
2. For **each unlisted** capture, call `SELECT public.copy_retained_native_arrivals(:'id', 64)` in separate
   transactions until it returns zero. Resume by repeating that call after interruption. Check space before
   staging and monitor WAL and standby lag between batches. An empty retained set needs no copies.
3. Run `swap.sql` separately at read committed. It compares all retained bytes and checks the replacement
   constraints, storage, grants and triggers. It rechecks dependencies under locks before the atomic rename.
   The original remains read-only in `native_arrival_chunks_superseded`.
4. Verify all required exports and valuation frontiers, explicit rejection of retired prefixes, account and
   controller evidence and recovery. Reconfirm external holds and classification. On a discrepancy, stop with
   the original intact and keep writers fenced for recovery. No other script runs automatically.
5. Only after approval of the irreversible cut, run `retire.sql` separately at read committed. It repeats the
   comparison, drops the original with `RESTRICT` and removes the temporary functions. Check
   `native_arrival_retirements`, the remaining chunk count, replication, relation sizes and actual storage
   allocation separately. Repeating the cut fails closed on the missing original.
