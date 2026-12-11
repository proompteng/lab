import { Schema } from 'effect'

import { type Fill, type Order, OrderSide, OrderType } from '../execution/contracts'
import { SymbolSchema } from '../schemas'
import { accountTradingDate } from '../time'

export type CooldownPositionSide = 'LONG' | 'SHORT'

export const SessionStoppedSideSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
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
 * during the current Eastern Time trading session (`sessionDate`).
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

  const seen = new Set<string>()
  const stopped: SessionStoppedSide[] = []
  for (const fill of input.fills) {
    if (BigInt(fill.quantityAtoms) <= 0n) continue
    const stopOrder = stopOrdersById.get(fill.brokerOrderId)
    if (stopOrder === undefined) continue
    if (accountTradingDate(fill.occurredAt) !== input.sessionDate) continue
    const side: CooldownPositionSide = stopOrder.side === OrderSide.Sell ? 'LONG' : 'SHORT'
    const key = `${stopOrder.symbol}|${side}`
    if (seen.has(key)) continue
    seen.add(key)
    stopped.push({ symbol: stopOrder.symbol, side })
  }
  stopped.sort((left, right) => {
    const bySymbol = left.symbol.localeCompare(right.symbol)
    return bySymbol !== 0 ? bySymbol : left.side.localeCompare(right.side)
  })
  return stopped
}

export const isSideInPostStopCooldown = (
  stoppedSides: readonly SessionStoppedSide[] | undefined,
  symbol: string,
  side: CooldownPositionSide,
): boolean => stoppedSides !== undefined && stoppedSides.some((entry) => entry.symbol === symbol && entry.side === side)

export const symbolPostStopCooldownSides = (
  stoppedSides: readonly SessionStoppedSide[] | undefined,
  symbol: string,
): readonly CooldownPositionSide[] => {
  if (stoppedSides === undefined || stoppedSides.length === 0) return []
  const sides: CooldownPositionSide[] = []
  for (const entry of stoppedSides) {
    if (entry.symbol === symbol && !sides.includes(entry.side)) sides.push(entry.side)
  }
  return sides.toSorted()
}
