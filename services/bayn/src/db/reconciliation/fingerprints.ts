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
    WITH acct_tx AS MATERIALIZED (
      SELECT ctid, xmin, cmin, broker_event_id
      FROM accounting_transactions
      WHERE account_id = ${accountId}
    ), acct_intents AS MATERIALIZED (
      SELECT ctid, xmin, cmin, intent_id
      FROM intents
      WHERE account_id = ${accountId}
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
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM acct_tx) AS tx_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM fills WHERE account_id = ${accountId}) AS fills_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(e.ctid, e.xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(e.ctid, e.cmin::text::bigint + 1)), 0)::text
       FROM broker_events e
       WHERE e.event_id = ANY(ARRAY(SELECT broker_event_id FROM acct_tx))) AS fill_events_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(r.ctid, r.xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(r.ctid, r.cmin::text::bigint + 1)), 0)::text FROM accounting_receipts r JOIN acct_tx t ON t.broker_event_id = r.broker_event_id) AS receipts_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM acct_intents) AS intents_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(m.ctid, m.xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(m.ctid, m.cmin::text::bigint + 1)), 0)::text FROM mutation_events m JOIN acct_intents i ON i.intent_id = m.intent_id) AS mutations_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM orders WHERE account_id = ${accountId} AND parent_broker_order_id IS NOT NULL) AS children_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM broker_cash_settlements WHERE account_id = ${accountId}) AS settlements_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM broker_fee_accounting WHERE account_id = ${accountId})
        || ':' || COALESCE(to_regclass('pg_temp.broker_inventory_debits')::oid::text, '') AS fees_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM broker_fee_accruals WHERE account_id = ${accountId}) AS accruals_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM broker_fee_accrual_matches WHERE account_id = ${accountId}) AS matches_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM broker_fee_match_corrections WHERE account_id = ${accountId}) AS corrections_fp,
      (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' || COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text FROM broker_fee_posting_acknowledgements WHERE account_id = ${accountId}) AS acks_fp,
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
