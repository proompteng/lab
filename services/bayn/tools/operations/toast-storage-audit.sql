-- psql -X -f tools/operations/toast-storage-audit.sql
-- Read-only PostgreSQL TOAST bloat, compression, and retired-table occupancy audit.
-- Never trusts pg_stat_user_tables estimates alone for retired append-only tables.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL timezone = 'UTC';

WITH largest AS (
  SELECT
    c.relname AS table_name,
    pg_total_relation_size(c.oid) AS total_bytes,
    pg_relation_size(c.oid) AS heap_bytes,
    coalesce(pg_total_relation_size(c.reltoastrelid), 0) AS toast_bytes,
    pg_indexes_size(c.oid) AS index_bytes,
    pg_size_pretty(pg_total_relation_size(c.oid)) AS total_pretty,
    pg_size_pretty(coalesce(pg_total_relation_size(c.reltoastrelid), 0)) AS toast_pretty,
    s.n_live_tup AS live_estimate,
    s.n_dead_tup AS dead_estimate,
    s.last_autovacuum,
    c.reloptions
  FROM pg_class c
  JOIN pg_stat_user_tables s ON s.relid = c.oid
  WHERE pg_total_relation_size(c.oid) > 50 * 1024 * 1024
  ORDER BY pg_total_relation_size(c.oid) DESC
  LIMIT 25
),
toast_columns AS (
  SELECT
    c.relname AS table_name,
    a.attname AS column_name,
    format_type(a.atttypid, a.atttypmod) AS data_type,
    a.attstorage::text AS storage,
    coalesce(nullif(a.attcompression::text, ''), 'default') AS compression
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND c.relname IN (
      'native_arrival_chunks',
      'execution_controller_observations',
      'autonomous_cycle_shadow_decisions',
      'intraday_candidate_observations',
      'streaming_snapshot_references',
      'jev_evaluation_requests',
      'jev_batch_plans'
    )
    AND format_type(a.atttypid, a.atttypmod) IN ('jsonb', 'bytea', 'text')
  ORDER BY c.relname, a.attnum
),
retired_candidates AS (
  SELECT 'v48_shadow_history' AS table_name, count(*)::bigint AS exact_rows FROM v48_shadow_history
  UNION ALL SELECT 'v48_shadow_cuts', count(*)::bigint FROM v48_shadow_cuts
  UNION ALL SELECT 'v48_shadow_inferences', count(*)::bigint FROM v48_shadow_inferences
  UNION ALL SELECT 'v48_shadow_decisions', count(*)::bigint FROM v48_shadow_decisions
  UNION ALL SELECT 'v48_shadow_be30', count(*)::bigint FROM v48_shadow_be30
  UNION ALL SELECT 'execution_unit_cutover_archive', count(*)::bigint FROM execution_unit_cutover_archive
  UNION ALL SELECT 'autonomous_cycle_paper_close_replans', count(*)::bigint FROM autonomous_cycle_paper_close_replans
)
SELECT jsonb_pretty(jsonb_build_object(
  'schemaVersion', 'bayn.toast-storage-audit.v1',
  'queriedAt', transaction_timestamp(),
  'serverVersion', current_setting('server_version'),
  'defaultToastCompression', current_setting('default_toast_compression'),
  'databaseSizePretty', pg_size_pretty(pg_database_size(current_database())),
  'largestTables', coalesce((SELECT jsonb_agg(to_jsonb(largest)) FROM largest), '[]'::jsonb),
  'toastColumns', coalesce((SELECT jsonb_agg(to_jsonb(toast_columns)) FROM toast_columns), '[]'::jsonb),
  'retiredCandidates', coalesce((SELECT jsonb_agg(to_jsonb(retired_candidates)) FROM retired_candidates), '[]'::jsonb)
));
COMMIT;
