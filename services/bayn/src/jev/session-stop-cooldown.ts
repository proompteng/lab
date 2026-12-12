import { Schema } from 'effect'

import { usesTimedAlphaFilter } from './protocol-features'
import { type Fill, type Order, OrderSide, OrderType } from '../execution/contracts'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { SymbolSchema, UtcSourceTimestampSchema } from '../schemas'
import { accountTradingDate } from '../time'
import { evaluateTimedPostStopCooldownGate, timedCooldownIntradayAlphaFilterPolicy } from './intraday-alpha-filter'

export type CooldownPositionSide = 'LONG' | 'SHORT'

export interface PostStopCooldownWindow {
  readonly evaluatedAt: string
  readonly cooldownMs: number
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
    const bySymbol = previous.symbol.localeCompare(current.symbol)
    if (bySymbol > 0 || (bySymbol === 0 && previous.side.localeCompare(current.side) >= 0)) return false
  }
  return true
}

export const SessionStoppedSidesSchema = Schema.Array(SessionStoppedSideSchema).check(
  Schema.makeFilter(isCanonicalStoppedSides, {
    expected: 'unique canonically sorted (symbol, side) post-stop cooldown entries',
  }),
)

/**
 * Derive `(symbol, side)` pairs that already experienced a protective `STOP_LIMIT` fill
 * during the current Eastern Time trading session (`sessionDate`), recording the latest
 * same-session stop fill timestamp (`stoppedAt`) per `(symbol, side)`.
 *
 * A `SELL STOP_LIMIT` fill closes a `LONG` position and places `(symbol, 'LONG')` in cooldown;
 * a `BUY STOP_LIMIT` fill closes a `SHORT` position and places `(symbol, 'SHORT')` in cooldown.
 * Profit-target (`LIMIT`) and time-stop (`LIMIT`) exits never trigger post-stop cooldown.
 */
export const deriveSessionStoppedSides = (input: {
  readonly orders: readonly Order[]
  readonly fills: readonly Fill[]
  readonly sessionDate: string
}): readonly SessionStoppedSide[] => {
  const stopOrdersById = new Map<string, Order>()
  for (const order of input.orders) {
    if (order.orderType === OrderType.StopLimit) {
      stopOrdersById.set(order.brokerOrderId, order)
    }
  }
  if (stopOrdersById.size === 0) return []

  const latestByKey = new Map<string, SessionStoppedSide>()
  for (const fill of input.fills) {
    if (BigInt(fill.quantityAtoms) <= 0n) continue
    const stopOrder = stopOrdersById.get(fill.brokerOrderId)
    if (stopOrder === undefined) continue
    if (accountTradingDate(fill.occurredAt) !== input.sessionDate) continue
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
    const bySymbol = left.symbol.localeCompare(right.symbol)
    return bySymbol !== 0 ? bySymbol : left.side.localeCompare(right.side)
  })
  return stopped
}

export const postStopCooldownWindowForProtocol = (
  protocol: { readonly schemaVersion: string },
  evaluatedAt: string,
): PostStopCooldownWindow | undefined =>
  usesTimedAlphaFilter(protocol)
    ? { evaluatedAt, cooldownMs: timedCooldownIntradayAlphaFilterPolicy.postStopCooldownMs }
    : undefined

export const latestStoppedAtForSide = (
  stoppedSides: readonly SessionStoppedSide[] | undefined,
  symbol: string,
  side: CooldownPositionSide,
): string | undefined => stoppedSides?.find((entry) => entry.symbol === symbol && entry.side === side)?.stoppedAt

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
