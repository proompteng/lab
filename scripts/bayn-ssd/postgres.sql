BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '180s';
SET LOCAL timezone = 'UTC';
SET LOCAL search_path = pg_catalog, public;

SELECT (pg_control_system()).system_identifier, current_database(), pg_is_in_recovery(),
       current_setting('data_checksums'), current_setting('fsync'),
       current_setting('full_page_writes'), current_setting('synchronous_commit');
SELECT (SELECT status FROM reconciliations ORDER BY reconciled_at DESC LIMIT 1),
       (SELECT position_count FROM position_snapshots ORDER BY ingestion_sequence DESC LIMIT 1),
       (SELECT count(*) FROM accounting_receipts WHERE debit_micros <> credit_micros);

SELECT format(
  $sql$
    SELECT %L, count(*), encode(sha256(coalesce(string_agg(digest, ''::bytea ORDER BY digest), ''::bytea)), 'hex')
    FROM (SELECT sha256(convert_to(to_jsonb(t)::text, 'UTF8')) AS digest FROM public.%I AS t) AS rows
  $sql$, name, name)
FROM unnest(ARRAY[
  'account_snapshots', 'accounting_receipts', 'accounting_transactions', 'broker_activity_events',
  'broker_cash_settlements', 'broker_events', 'broker_fee_accounting', 'broker_fee_accrual_matches',
  'broker_fee_accruals', 'broker_fee_match_corrections', 'broker_fee_posting_acknowledgements',
  'fills', 'intents', 'mutation_events', 'native_arrival_epochs', 'orders', 'position_snapshots',
  'positions', 'reconciliations'
]) AS name ORDER BY name COLLATE "C"
\gexec

SELECT 'native_arrival_chunks', capture_id, count(*),
       encode(sha256(string_agg(sha256(convert_to(jsonb_build_array(ordinal, content_hash)::text, 'UTF8')),
                                ''::bytea ORDER BY ordinal)), 'hex')
FROM native_arrival_chunks GROUP BY capture_id ORDER BY capture_id COLLATE "C";
ROLLBACK;
