import { isDeepStrictEqual } from 'node:util'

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
