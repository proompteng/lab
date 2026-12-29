import { Schema } from 'effect'

import { compareCodePoint } from '../compare'
import { type Fill, type Order, OrderSide, OrderType } from '../execution/contracts'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { SymbolSchema, UtcSourceTimestampSchema } from '../schemas'
import { newYorkDateFromEpochMillis, parseUtcMillis } from '../time'
import { evaluateTimedPostStopCooldownGate, timedCooldownIntradayAlphaFilterPolicy } from './intraday-alpha-filter'
import { usesTimedAlphaFilter } from './protocol-features'

export type CooldownPositionSide = 'LONG' | 'SHORT'

export interface PostStopCooldownWindow {
  readonly evaluatedAt: string
  readonly cooldownMs?: number
  readonly sessionDate?: string
}

const tradingDateForTimestamp = (timestamp: string): string | undefined => {
  const millis = parseUtcMillis(timestamp)
  return millis === undefined ? undefined : newYorkDateFromEpochMillis(millis)
}

export const SessionStoppedSideSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  stoppedAt: Schema.optionalKey(UtcSourceTimestampSchema),
})
export type SessionStoppedSide = typeof SessionStoppedSideSchema.Type

const isCanonicalStoppedSides = (entries: readonly SessionStoppedSide[]): boolean => {
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1]
    const current = entries[index]
    if (previous === undefined || current === undefined) return false
    const bySymbol = compareCodePoint(previous.symbol, current.symbol)
    if (bySymbol > 0 || (bySymbol === 0 && compareCodePoint(previous.side, current.side) >= 0)) return false
  }
  return true
}

export const SessionStoppedSidesSchema = Schema.Array(SessionStoppedSideSchema).check(
  Schema.makeFilter(isCanonicalStoppedSides, {
    expected: 'unique canonically sorted (symbol, side) post-stop cooldown entries',
  }),
)

/**
 * Derive `(symbol, side)` pairs that already experienced a protective stop fill
 * (native `STOP_LIMIT` or a Bayn-initiated `PROTECTIVE_STOP` / stop-release `LIMIT` intent)
 * during the current Eastern Time trading session (`sessionDate`), recording the latest
 * same-session stop fill timestamp (`stoppedAt`) per `(symbol, side)`.
 *
 * A `SELL` stop fill closes a `LONG` position and places `(symbol, 'LONG')` in cooldown;
 * a `BUY` stop fill closes a `SHORT` position and places `(symbol, 'SHORT')` in cooldown.
 * Non-stop profit-target, time-stop, and phase-close `LIMIT` exits never trigger cooldown.
 */
export const deriveSessionStoppedSides = (input: {
  readonly orders: readonly Order[]
  readonly fills: readonly Fill[]
  readonly sessionDate: string
  readonly protectiveStopIntentIds?: Iterable<string>
}): readonly SessionStoppedSide[] => {
  const stopIntentIds = input.protectiveStopIntentIds === undefined ? undefined : new Set(input.protectiveStopIntentIds)
  const stopOrdersById = new Map<string, Order>()
  for (const order of input.orders) {
    if (
      order.orderType === OrderType.StopLimit ||
      (stopIntentIds !== undefined && order.intentId !== undefined && stopIntentIds.has(order.intentId))
    ) {
      stopOrdersById.set(order.brokerOrderId, order)
    }
  }
  if (stopOrdersById.size === 0) return []

  const latestByKey = new Map<string, SessionStoppedSide>()
  for (const fill of input.fills) {
    if (BigInt(fill.quantityAtoms) <= 0n) continue
    const stopOrder = stopOrdersById.get(fill.brokerOrderId)
    if (stopOrder === undefined) continue
    if (fill.accountId !== stopOrder.accountId || fill.symbol !== stopOrder.symbol || fill.side !== stopOrder.side)
      continue
    if (tradingDateForTimestamp(fill.occurredAt) !== input.sessionDate) continue
    const side: CooldownPositionSide = stopOrder.side === OrderSide.Sell ? 'LONG' : 'SHORT'
    const key = `${stopOrder.symbol}|${side}`
    const existing = latestByKey.get(key)
    if (
      existing === undefined ||
      existing.stoppedAt === undefined ||
      compareIntradayInstants(fill.occurredAt, existing.stoppedAt) > 0
    ) {
      latestByKey.set(key, { symbol: stopOrder.symbol, side, stoppedAt: fill.occurredAt })
    }
  }
  const stopped = [...latestByKey.values()]
  stopped.sort((left, right) => {
    const bySymbol = compareCodePoint(left.symbol, right.symbol)
    return bySymbol !== 0 ? bySymbol : compareCodePoint(left.side, right.side)
  })
  return stopped
}

/**
 * Retain only post-stop cooldown entries that belong to `sessionDate` (or legacy entries
 * without `stoppedAt`, or unparseable timestamps which fail closed). Stale entries from
 * prior trading sessions are dropped so eligible opportunities are not blocked across rollover.
 */
export const filterSessionStoppedSidesForSession = (
  stoppedSides: readonly SessionStoppedSide[] | undefined,
  sessionDate: string,
): readonly SessionStoppedSide[] => {
  if (stoppedSides === undefined || stoppedSides.length === 0) return []
  return stoppedSides.filter((entry) => {
    if (entry.stoppedAt === undefined) return true
    const stoppedDate = tradingDateForTimestamp(entry.stoppedAt)
    return stoppedDate === undefined || stoppedDate === sessionDate
  })
}

export const postStopCooldownWindowForProtocol = (
  protocol: { readonly schemaVersion: string },
  evaluatedAt: string,
): PostStopCooldownWindow => {
  const sessionDate = tradingDateForTimestamp(evaluatedAt)
  return {
    evaluatedAt,
    ...(sessionDate === undefined ? {} : { sessionDate }),
    ...(usesTimedAlphaFilter(protocol)
      ? { cooldownMs: timedCooldownIntradayAlphaFilterPolicy.postStopCooldownMs }
      : {}),
  }
}

export const isSideInPostStopCooldown = (
  stoppedSides: readonly SessionStoppedSide[] | undefined,
  symbol: string,
  side: CooldownPositionSide,
  window?: PostStopCooldownWindow,
): boolean => {
  if (stoppedSides === undefined) return false
  const entry = stoppedSides.find((candidate) => candidate.symbol === symbol && candidate.side === side)
  if (entry === undefined) return false
  if (window === undefined) return true
  const effectiveSessionDate = window.sessionDate ?? tradingDateForTimestamp(window.evaluatedAt)
  if (entry.stoppedAt !== undefined && effectiveSessionDate !== undefined) {
    const stoppedDate = tradingDateForTimestamp(entry.stoppedAt)
    if (stoppedDate === undefined) return true
    if (stoppedDate !== effectiveSessionDate) return false
  }
  if (window.cooldownMs === undefined) return true
  if (entry.stoppedAt === undefined) return true
  return !evaluateTimedPostStopCooldownGate({
    evaluatedAt: window.evaluatedAt,
    lastSameSideStopAt: entry.stoppedAt,
    cooldownMs: window.cooldownMs,
  }).admitted
}

export const symbolPostStopCooldownSides = (
  stoppedSides: readonly SessionStoppedSide[] | undefined,
  symbol: string,
  window?: PostStopCooldownWindow,
): readonly CooldownPositionSide[] => {
  if (stoppedSides === undefined || stoppedSides.length === 0) return []
  const sides: CooldownPositionSide[] = []
  for (const entry of stoppedSides) {
    if (
      entry.symbol === symbol &&
      !sides.includes(entry.side) &&
      isSideInPostStopCooldown(stoppedSides, symbol, entry.side, window)
    ) {
      sides.push(entry.side)
    }
  }
  return sides.toSorted()
}
