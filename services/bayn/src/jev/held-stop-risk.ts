import { Result } from 'effect'

import { OrderSide, OrderType, type Order, type Position } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { absolute, divideUp } from '../risk/account-protection'
import { jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { shortCoverCostMicros } from './short-entry'

export interface StopExitCosts {
  readonly protocol: JevProtocolMaterial
  readonly feeAt: string
}

type ProtectionOrder = Pick<
  Order,
  | 'brokerOrderId'
  | 'parentBrokerOrderId'
  | 'symbol'
  | 'side'
  | 'quantityAtoms'
  | 'filledQuantityAtoms'
  | 'stopPriceMicros'
  | 'limitPriceMicros'
> & {
  readonly orderType: OrderType | undefined
  readonly group: string | undefined
  readonly working: boolean
  readonly held: boolean
}

const remaining = (order: ProtectionOrder) => {
  if (order.quantityAtoms === undefined) return 0n
  const filled = BigInt(order.filledQuantityAtoms)
  return filled < 0n ? 0n : BigInt(order.quantityAtoms) - filled
}

const conservativeHeldStopExitFeesMicros = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly direction: 'LONG' | 'SHORT'
  readonly feeAt: string
  readonly quantityAtoms: bigint
  readonly stopLimitPriceMicros: bigint
}): bigint | null => {
  if (input.quantityAtoms <= 0n || input.stopLimitPriceMicros <= 0n) return null
  if (input.direction === 'LONG') {
    const exit = jevExitLimitValue({
      protocol: input.protocol,
      symbol: input.symbol,
      feeAt: input.feeAt,
      quantityAtoms: input.quantityAtoms,
      limitPriceMicros: input.stopLimitPriceMicros,
    })
    return Result.isSuccess(exit) ? exit.success.proceedsMicros - exit.success.conservativeNetMicros : null
  }
  const coverCost = shortCoverCostMicros({
    protocol: input.protocol,
    symbol: input.symbol,
    feeAt: input.feeAt,
    quantityAtoms: input.quantityAtoms,
    priceMicros: input.stopLimitPriceMicros,
  })
  if (Result.isFailure(coverCost)) return null
  const coverNotional = (input.quantityAtoms * input.stopLimitPriceMicros + quantityScale - 1n) / quantityScale
  return coverCost.success > coverNotional ? coverCost.success - coverNotional : 0n
}

// Only exit legs belonging to an existing position can be removed from the
// outstanding order book. A held stop needs its active profit sibling.
const consumeProtection = (stop: ProtectionOrder, outstanding: Map<string, ProtectionOrder>) => {
  const parent = stop.parentBrokerOrderId
  let sibling: ProtectionOrder | undefined
  if (parent !== undefined) {
    for (const other of outstanding.values()) {
      if (
        other.symbol === stop.symbol &&
        other.side === stop.side &&
        other.orderType === OrderType.Limit &&
        other.group === parent &&
        other.working &&
        remaining(other) === remaining(stop)
      ) {
        sibling = other
        break
      }
    }
  }
  if (!stop.working && !(stop.held && sibling !== undefined)) return false
  if (sibling !== undefined) outstanding.delete(sibling.brokerOrderId)
  return outstanding.delete(stop.brokerOrderId)
}

// Account equity already reflects mark-to-market P&L. The remaining price loss
// starts at that mark, not the historical cost. A limit is a scenario, not a
// guaranteed fill. Missing protection or a gap through the limit admits no new risk.
const heldLoss = (
  position: Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>,
  outstanding: Map<string, ProtectionOrder>,
  costs: StopExitCosts | undefined,
) => {
  const quantity = BigInt(position.quantityAtoms)
  if (quantity === 0n) return 0n
  const sign = quantity > 0n ? 1n : -1n
  const side = quantity > 0n ? OrderSide.Sell : OrderSide.Buy
  const mark = BigInt(position.marketPriceMicros)
  if (mark <= 0n) return null
  const groups = new Set<string>()
  let covered = 0n
  let loss = 0n
  let fees = 0n
  for (const stop of outstanding.values()) {
    if (stop.symbol !== position.symbol || stop.side !== side || stop.orderType !== OrderType.StopLimit) continue
    const group = stop.group ?? stop.brokerOrderId
    const size = remaining(stop)
    if (
      size <= 0n ||
      groups.has(group) ||
      !consumeProtection(stop, outstanding) ||
      stop.stopPriceMicros === undefined ||
      stop.limitPriceMicros === undefined
    )
      return null
    const limit = BigInt(stop.limitPriceMicros)
    const trigger = BigInt(stop.stopPriceMicros)
    const distance = sign * (mark - limit)
    if (limit <= 0n || trigger <= 0n || sign * (trigger - limit) < 0n || distance <= 0n) return null
    groups.add(group)
    covered += size
    loss += size * distance
    if (costs !== undefined) {
      const exitFees = conservativeHeldStopExitFeesMicros({
        ...costs,
        symbol: stop.symbol,
        direction: quantity > 0n ? 'LONG' : 'SHORT',
        quantityAtoms: size,
        stopLimitPriceMicros: limit,
      })
      if (exitFees === null) return null
      fees += exitFees
    }
  }
  return covered === absolute(quantity) ? divideUp(loss, quantityScale) + fees : null
}

export const heldStopRisk = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly ProtectionOrder[],
  costs: StopExitCosts | undefined,
): Result.Result<bigint, { readonly _tag: 'EntryProtectionUnverified'; readonly symbol: string }> => {
  const outstanding = new Map<string, ProtectionOrder>()
  for (const order of openOrders) {
    if (outstanding.has(order.brokerOrderId))
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: order.symbol })
    outstanding.set(order.brokerOrderId, order)
  }
  let total = 0n
  for (const position of positions) {
    const loss = heldLoss(position, outstanding, costs)
    if (loss === null) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: position.symbol })
    total += loss
  }
  // An opening root can fill without a current position. Its loss is unknown
  // until its protection is reconciled, even when buying power is sufficient.
  const unverified = outstanding.values().next().value
  if (unverified !== undefined) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: unverified.symbol })
  return Result.succeed(total)
}
