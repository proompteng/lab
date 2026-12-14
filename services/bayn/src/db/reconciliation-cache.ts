import { isDeepStrictEqual } from 'node:util'
import { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

import type { FeeActivity } from '../broker/alpaca/model'
import type { Fill } from '../execution/contracts'
import type { Observed } from '../simulation-reconciliation/broker-reconciler-model'

const U32_MAX = 4_294_967_295
const U128_MAX = 340_282_366_920_938_463_463_374_607_431_768_211_455n
const I128_MIN = -170_141_183_460_469_231_731_687_303_715_884_105_728n
const I128_MAX = 170_141_183_460_469_231_731_687_303_715_884_105_727n

const SHA256_RE = /^[a-f0-9]{64}$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UTC_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const UTC_ORDER_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{9})Z$/
const POSITIVE_INT_RE = /^[1-9][0-9]*$/
const UNSIGNED_INT_RE = /^(?:0|[1-9][0-9]*)$/
const SIGNED_INT_RE = /^(?:0|-?[1-9][0-9]*)$/
const SYMBOL_RE = /^(?!(?:BTCUSD|ETHUSD|SOLUSD)$)(?:[A-Z][A-Z0-9.-]{0,15}|(?:BTC|ETH|SOL)\/USD)$/

export const MAX_ACCOUNT_CACHE_ENTRIES = 32
export const MAX_ROW_CACHE_ENTRIES = 4096

export interface BoundedLruMap<K, V> {
  readonly get: (key: K) => V | undefined
  readonly set: (key: K, value: V) => void
  readonly delete: (key: K) => void
  readonly clear: () => void
  readonly size: () => number
}

export const createBoundedLruMap = <K, V>(maxEntries: number): BoundedLruMap<K, V> => {
  const store = new Map<K, V>()
  return {
    get: (key) => {
      const value = store.get(key)
      if (value === undefined) return undefined
      store.delete(key)
      store.set(key, value)
      return value
    },
    set: (key, value) => {
      if (store.has(key)) store.delete(key)
      store.set(key, value)
      if (store.size > maxEntries) {
        const oldest = store.keys().next()
        if (oldest.done !== true) store.delete(oldest.value)
      }
    },
    delete: (key) => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
    size: () => store.size,
  }
}

export const isSha256 = (value: unknown): value is string => typeof value === 'string' && SHA256_RE.test(value)

export const isStrictNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.trim() === value && value.isWellFormed()

export const isIsoDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export const isUtcInstant = (value: unknown): value is string => {
  if (typeof value !== 'string' || !UTC_INSTANT_RE.test(value)) return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

export const isUtcOrderTimestamp = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const match = UTC_ORDER_TS_RE.exec(value)
  if (match === null) return false
  const seconds = match[1]
  const fractional = match[2]
  if (seconds === undefined || fractional === undefined) return false
  const parsed = new Date(`${seconds}.${fractional.slice(0, 3)}Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 19) === seconds
}

export const isDecimalId = (value: unknown): value is string => {
  if (typeof value !== 'string' || !POSITIVE_INT_RE.test(value)) return false
  if (value.length < 39) return true
  if (value.length > 39) return false
  return BigInt(value) <= U128_MAX
}

export const isUnsignedMicros = (value: unknown): value is string => {
  if (typeof value !== 'string' || !UNSIGNED_INT_RE.test(value)) return false
  if (value.length < 39) return true
  if (value.length > 39) return false
  return BigInt(value) <= U128_MAX
}

export const isSignedMicros = (value: unknown): value is string => {
  if (typeof value !== 'string' || !SIGNED_INT_RE.test(value)) return false
  if (value.length < 39) return true
  if (value.length > 40) return false
  const parsed = BigInt(value)
  return parsed >= I128_MIN && parsed <= I128_MAX
}

export const isPositiveInt32 = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= U32_MAX

export const isSymbolName = (value: unknown): value is string => typeof value === 'string' && SYMBOL_RE.test(value)

export const isValidDateInstance = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime())

export const hasExactKeys = (value: Record<string, unknown>, expectedCount: number): boolean =>
  Object.keys(value).length === expectedCount

export interface ReconciliationTableFingerprints {
  readonly txFp: string
  readonly fillsFp: string
  readonly fillEventsFp: string
  readonly receiptsFp: string
  readonly intentsFp: string
  readonly mutationsFp: string
  readonly childrenFp: string
  readonly settlementsFp: string
  readonly feesFp: string
  readonly accrualsFp: string
  readonly matchesFp: string
  readonly correctionsFp: string
  readonly acksFp: string
  readonly openingCashMicros: string | null
  readonly openingCashObservedAt: string | null
}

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
    Effect.map(([row]) => {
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

export const fillsEqual = (left: Fill, right: Fill): boolean =>
  left.schemaVersion === right.schemaVersion &&
  left.accountId === right.accountId &&
  left.fillId === right.fillId &&
  left.brokerOrderId === right.brokerOrderId &&
  left.clientOrderId === right.clientOrderId &&
  left.intentId === right.intentId &&
  left.symbol === right.symbol &&
  left.side === right.side &&
  left.quantityAtoms === right.quantityAtoms &&
  left.priceAtoms === right.priceAtoms &&
  left.feeMicros === right.feeMicros &&
  left.occurredAt === right.occurredAt &&
  Object.keys(left).length === Object.keys(right).length

export const observedFeeMatchesStored = (
  observation: Observed<FeeActivity>,
  stored: FeeActivity,
  storedSourceCreatedAt: string | undefined,
  accountId: string,
): boolean => {
  const rawValue = observation.value as unknown as Record<string, unknown>
  if (rawValue === null || typeof rawValue !== 'object') return false
  const value = observation.value
  const evidence = observation.evidence
  if (
    value.accountId !== accountId ||
    value.accountId !== stored.accountId ||
    value.activityId !== stored.activityId ||
    value.date !== stored.date ||
    value.netAmountMicros !== stored.netAmountMicros ||
    value.cryptoCashFee !== stored.cryptoCashFee
  )
    return false

  // Validate exact keys so strictParseOptions excess properties always fall through.
  let expectedKeys = 4 // accountId, activityId, date, netAmountMicros
  if (stored.cryptoCashFee !== undefined) expectedKeys += 1
  if (stored.coinDebit !== undefined) expectedKeys += 1
  const hasSourceCreatedAt = Object.hasOwn(rawValue, 'sourceCreatedAt')
  if (hasSourceCreatedAt) expectedKeys += 1
  if (Object.keys(rawValue).length !== expectedKeys) return false

  if (stored.coinDebit !== undefined) {
    const coin = value.coinDebit
    if (
      coin === undefined ||
      coin.symbol !== stored.coinDebit.symbol ||
      coin.quantityAtoms !== stored.coinDebit.quantityAtoms ||
      coin.priceAtoms !== stored.coinDebit.priceAtoms ||
      Object.keys(coin).length !== 3
    )
      return false
  } else if (value.coinDebit !== undefined) {
    return false
  }

  const sourceCreatedAt = value.sourceCreatedAt
  if (sourceCreatedAt !== undefined) {
    if (!isUtcOrderTimestamp(sourceCreatedAt) || (value.cryptoCashFee !== true && value.coinDebit === undefined))
      return false
  } else if (hasSourceCreatedAt) {
    // Explicit `sourceCreatedAt: undefined` fails optionalKey strict parse or requires fallback.
    return false
  }
  if (storedSourceCreatedAt !== undefined && storedSourceCreatedAt !== sourceCreatedAt) return false

  if (
    !isStrictNonEmptyString(evidence.requestId) ||
    evidence.status !== 200 ||
    !isSha256(evidence.contentHash) ||
    !isUtcInstant(evidence.observedAt)
  )
    return false
  if (value.date > evidence.observedAt.slice(0, 10)) return false
  if (sourceCreatedAt !== undefined && sourceCreatedAt > `${evidence.observedAt.slice(0, -1)}000000Z`) return false

  return true
}

export const valuesDeepEqual = (left: unknown, right: unknown): boolean => isDeepStrictEqual(left, right)
