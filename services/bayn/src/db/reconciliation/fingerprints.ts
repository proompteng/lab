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
    WITH rev AS MATERIALIZED (
      SELECT table_name,
        COALESCE(SUM(revision) FILTER (WHERE account_id = ${accountId}), 0)::text || ':' ||
        COALESCE(SUM(revision) FILTER (WHERE account_id = '__global__'), 0)::text AS fp
      FROM reconciliation_account_revisions
      WHERE account_id IN (${accountId}, '__global__')
      GROUP BY table_name
    ), opening_cash AS (
      SELECT snapshot.cash_micros::text AS cash_micros,
        to_char(event.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
      FROM account_snapshots AS snapshot
      JOIN broker_events AS event ON event.event_id = snapshot.event_id
      WHERE snapshot.account_id = ${accountId} AND event.account_id = ${accountId} AND event.event_kind = 'ACCOUNT'
      ORDER BY event.source_sequence
      LIMIT 1
    )
    SELECT
      COALESCE((SELECT fp FROM rev WHERE table_name = 'tx'), '0:0') AS tx_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'fills'), '0:0') AS fills_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'fill_events'), '0:0') AS fill_events_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'receipts'), '0:0') AS receipts_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'intents'), '0:0') AS intents_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'mutations'), '0:0') AS mutations_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'children'), '0:0') AS children_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'settlements'), '0:0') AS settlements_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'fees'), '0:0')
        || ':' || COALESCE(to_regclass('pg_temp.broker_inventory_debits')::oid::text, '') AS fees_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'accruals'), '0:0') AS accruals_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'matches'), '0:0') AS matches_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'corrections'), '0:0') AS corrections_fp,
      COALESCE((SELECT fp FROM rev WHERE table_name = 'acks'), '0:0') AS acks_fp,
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
    SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text || ':' || (SELECT count(*) FROM jev_be30_commands WHERE account_id = ${accountId})::text AS fp
    FROM intents
    WHERE account_id = ${accountId}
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
