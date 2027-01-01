import { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

import type { OpeningCashRow } from '../../reconciliation/algebra'
import { isSignedMicros, isUtcInstant, type ReconciliationTableFingerprints } from '../../reconciliation/cache'

export const readReconciliationFingerprints = (sql: PgClient.PgClient, accountId: string) =>
  sql<{
    readonly tx_fp: string
    readonly fills_fp: string
    readonly fill_events_fp: string
    readonly receipts_fp: string
    readonly intents_fp: string
    readonly mutations_fp: string
    readonly children_fp: string
    readonly settlements_fp: string
    readonly fees_fp: string
    readonly accruals_fp: string
    readonly matches_fp: string
    readonly corrections_fp: string
    readonly acks_fp: string
    readonly opening_cash_micros: string | null
    readonly opening_cash_observed_at: string | null
  }>`
    WITH sources AS (
      -- A repair can disable and then restore user triggers around edits.
      -- Their catalog tuple identities change even when the revision did not.
      SELECT c.relname AS table_name,
        string_agg(t.oid::text || ':' || t.xmin::text || ':' || t.ctid::text, ',' ORDER BY t.oid) AS stamp
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = 'public'::regnamespace
        AND t.tgname IN ('reconciliation_rev_insert', 'reconciliation_rev_delete',
                         'reconciliation_rev_update', 'reconciliation_rev_truncate')
        AND t.tgenabled IN ('O','A')
      GROUP BY c.relname
      HAVING count(*) = 4
    ), rev AS MATERIALIZED (
      SELECT s.table_name, s.stamp || ':' || COALESCE(a.revision, 0)::text || ':' ||
        COALESCE(g.revision, 0)::text AS fp
      FROM sources s
      LEFT JOIN public.reconciliation_account_revisions a ON a.table_name = s.table_name AND a.account_id = ${accountId}
      LEFT JOIN public.reconciliation_account_revisions g ON g.table_name = s.table_name AND g.account_id = ''
    ), opening_cash AS (
      SELECT snapshot.cash_micros::text AS cash_micros,
        to_char(event.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
      FROM account_snapshots AS snapshot
      JOIN broker_events AS event ON event.event_id = snapshot.event_id
      WHERE snapshot.account_id = ${accountId} AND event.account_id = ${accountId} AND event.event_kind = 'ACCOUNT'
      ORDER BY event.source_sequence
      LIMIT 1
    )
    -- Never cache an untracked source or a mutable session-local inventory override.
    SELECT
      COALESCE((SELECT fp FROM rev WHERE table_name = 'accounting_transactions'), gen_random_uuid()::text) AS tx_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'fills'), gen_random_uuid()::text) AS fills_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'broker_events'), gen_random_uuid()::text) AS fill_events_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'accounting_receipts'), gen_random_uuid()::text) AS receipts_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'intents'), gen_random_uuid()::text) AS intents_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'mutation_events'), gen_random_uuid()::text) AS mutations_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'orders'), gen_random_uuid()::text) AS children_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'broker_cash_settlements'), gen_random_uuid()::text) AS settlements_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'broker_fee_accounting'
        AND to_regclass('pg_temp.broker_inventory_debits') IS NULL), gen_random_uuid()::text) AS fees_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'broker_fee_accruals'), gen_random_uuid()::text) AS accruals_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'broker_fee_accrual_matches'), gen_random_uuid()::text) AS matches_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'broker_fee_match_corrections'), gen_random_uuid()::text) AS corrections_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'broker_fee_posting_acknowledgements'), gen_random_uuid()::text) AS acks_fp,
      (SELECT cash_micros FROM opening_cash) AS opening_cash_micros,
      (SELECT observed_at FROM opening_cash) AS opening_cash_observed_at
  `.pipe(
    Effect.map(([row]): ReconciliationTableFingerprints => {
      if (row === undefined) throw new Error('Reconciliation fingerprint query returned no rows')
      return {
        txFp: row.tx_fp,
        fillsFp: row.fills_fp,
        fillEventsFp: row.fill_events_fp,
        receiptsFp: row.receipts_fp,
        intentsFp: row.intents_fp,
        mutationsFp: row.mutations_fp,
        childrenFp: row.children_fp,
        settlementsFp: row.settlements_fp,
        feesFp: row.fees_fp,
        accrualsFp: row.accruals_fp,
        matchesFp: row.matches_fp,
        correctionsFp: row.corrections_fp,
        acksFp: row.acks_fp,
        openingCashMicros: row.opening_cash_micros,
        openingCashObservedAt: row.opening_cash_observed_at,
      }
    }),
  )

export const readIntentsFingerprint = (sql: PgClient.PgClient, accountId: string) =>
  sql<{ readonly fp: string }>`
    WITH sources AS (
      SELECT c.relname AS table_name,
        string_agg(t.oid::text || ':' || t.xmin::text || ':' || t.ctid::text, ',' ORDER BY t.oid) AS stamp
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relname IN ('intents', 'jev_be30_commands')
        AND t.tgname IN ('reconciliation_rev_insert', 'reconciliation_rev_delete',
                         'reconciliation_rev_update', 'reconciliation_rev_truncate')
        AND t.tgenabled IN ('O','A')
      GROUP BY c.relname
      HAVING count(*) = 4
    ), rev AS MATERIALIZED (
      SELECT s.table_name, s.stamp || ':' || COALESCE(a.revision, 0)::text || ':' ||
        COALESCE(g.revision, 0)::text AS fp
      FROM sources s
      LEFT JOIN public.reconciliation_account_revisions a ON a.table_name = s.table_name AND a.account_id = ${accountId}
      LEFT JOIN public.reconciliation_account_revisions g ON g.table_name = s.table_name AND g.account_id = ''
    )
    SELECT CASE
      WHEN to_regclass('pg_temp.intents') IS NULL
        AND to_regclass('pg_temp.jev_be30_commands') IS NULL
        AND EXISTS (SELECT 1 FROM rev WHERE table_name = 'intents')
        AND EXISTS (SELECT 1 FROM rev WHERE table_name = 'jev_be30_commands')
      THEN (SELECT fp FROM rev WHERE table_name = 'intents') || '|' || (SELECT fp FROM rev WHERE table_name = 'jev_be30_commands')
      ELSE gen_random_uuid()::text
    END AS fp
  `.pipe(
    Effect.map(([row]) => {
      if (row === undefined) throw new Error('Intents fingerprint query returned no rows')
      return row.fp
    }),
  )

export const openingCashFromFingerprints = (
  fingerprints: ReconciliationTableFingerprints | undefined,
): OpeningCashRow | undefined => {
  if (
    fingerprints === undefined ||
    fingerprints.openingCashMicros === null ||
    fingerprints.openingCashObservedAt === null
  )
    return undefined
  if (!isSignedMicros(fingerprints.openingCashMicros) || !isUtcInstant(fingerprints.openingCashObservedAt))
    return undefined
  return {
    cash_micros: fingerprints.openingCashMicros,
    observed_at: fingerprints.openingCashObservedAt,
  }
}
