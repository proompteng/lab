# Cycle evidence conversion

Migration 0295 changes new writes immediately. It does no historical rewrite. Run the one-time conversion as the existing table owner in a maintenance window with writers fenced and a verified recovery point. Use the normal Bayn PostgreSQL TLS configuration and keep checkpoints outside the checkout.

1. Record each table's row count and maximum primary key under the fence.
2. Run `verify` for every table through its maximum key. Check counts and save the final digest. Resolve any hash or reference mismatch before proceeding.
3. Run `apply` in the table order below. Each page acquires a writer lock with `NOWAIT` only after checking canonical hashes. It derives changes from the original immutable rows, restores the original guard, and compares exact PostgreSQL JSON bytes before committing. Rows incompatible with a current `NOT VALID` check stay intact and count as `retained`. A missing insertion xid remains null.
4. As the audit reader, compare a sample of full documents before and after conversion by calling `public.audit_cycle_decision_document(cycle_id, decision_hash)` and `public.audit_candidate_observation_payload(cycle_id, content_hash)` against the corresponding source tables. Both require existing SELECT access on the parent table. Keep the Jev and market reference tables private.
5. Repeat `verify`. Compare each final digest and count with step 2, and require zero pending rows. Check the retained counts separately. Report payload byte changes separately from filesystem space.

| Table                             | Key          | Maximum rows per page |
| --------------------------------- | ------------ | --------------------: |
| intraday_candidate_observations   | content_hash |                     8 |
| jev_evaluation_requests           | request_id   |                   128 |
| jev_inference_handoffs            | request_id   |                   128 |
| jev_evaluation_receipts           | request_id   |                   128 |
| jev_batch_plans                   | batch_id     |                   128 |
| jev_batch_results                 | batch_id     |                   128 |
| autonomous_cycle_shadow_decisions | cycle_id     |                     8 |

From `services/bayn`, supply the recorded maximum and a bounded page count.

```sh
bun tools/operations/compact-cycle-evidence.ts verify "$table" - "$high_water" "$rows" "$pages" -
```

The tool emits one JSON line per completed page. To resume, substitute the last successful `next` and `digest` for the first and second dash. Retrying from the preceding checkpoint is safe. Stop at the recorded maximum. The digest chains every key, canonical identity and SHA-256 of the fully reconstructed PostgreSQL JSON, including retained rows. If interrupted or on lock conflict, recheck the fence before resuming.
