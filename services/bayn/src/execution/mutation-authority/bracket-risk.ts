import { Result } from 'effect'
import type { Order, Position } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  isAlpacaActiveRawOrderStatus,
  isAlpacaHeldOrderStatus,
} from '../../broker/alpaca/wire-adapters'
import { quantityScale } from '../../quantity'
import { absolute, divideUp } from '../../risk/account-protection'
import { OrderSide, OrderType, type NativeProtection, type Intent } from '../contracts'
import { ocoOrderGroupKey } from './order-pricing'
import type { ExecutionCapitalLimitFailure, ExecutionCapitalSnapshot } from './types'

const remaining = (order: Order) =>
  order.quantityAtoms === undefined ? 0n : BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms)
const working = (order: Order) => isAlpacaActiveRawOrderStatus(order.status)

// Only exit legs belonging to an existing position can be removed from the
// outstanding order book. A held stop needs its active profit sibling.
const consumeProtection = (stop: Order, outstanding: Map<string, Order>) => {
  const parent = stop.parentBrokerOrderId
  let sibling: Order | undefined
  if (parent !== undefined) {
    for (const other of outstanding.values()) {
      if (
        other.symbol === stop.symbol &&
        other.side === stop.side &&
        alpacaOrderTypeToContract(other.orderType) === OrderType.Limit &&
        ocoOrderGroupKey(other) === parent &&
        working(other) &&
        remaining(other) === remaining(stop)
      ) {
        sibling = other
        break
      }
    }
  }
  if (!working(stop) && !(isAlpacaHeldOrderStatus(stop.status) && sibling !== undefined)) return false
  if (sibling !== undefined) outstanding.delete(sibling.brokerOrderId)
  return outstanding.delete(stop.brokerOrderId)
}

// Account equity already reflects mark-to-market P&L. The remaining price loss
// starts at that mark, not the historical cost. A limit is a scenario, not a
// guaranteed fill. Missing protection or a gap through the limit admits no new risk.
const heldLoss = (
  position: Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>,
  outstanding: Map<string, Order>,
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
  for (const stop of outstanding.values()) {
    if (
      stop.symbol !== position.symbol ||
      alpacaOrderSideToContract(stop.side) !== side ||
      alpacaOrderTypeToContract(stop.orderType) !== OrderType.StopLimit
    )
      continue
    const group = ocoOrderGroupKey(stop) ?? stop.brokerOrderId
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
  }
  return covered === absolute(quantity) ? divideUp(loss, quantityScale) : null
}

export const bracketEntryRisk = (
  intent: Pick<Intent, 'quantityAtoms' | 'limitPriceMicros' | 'symbol'>,
  protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>,
): Result.Result<bigint, Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'EntryProtectionUnverified' }>> => {
  const sign = protection._tag === 'Bracket' ? 1n : -1n
  const quantity = BigInt(intent.quantityAtoms)
  const entryLimit = BigInt(intent.limitPriceMicros)
  const trigger = BigInt(protection.stopPriceMicros)
  const limit = BigInt(protection.stopLimitPriceMicros)
  const distance = sign * (entryLimit - limit)
  if (
    quantity <= 0n ||
    entryLimit <= 0n ||
    trigger <= 0n ||
    limit <= 0n ||
    sign * (trigger - limit) < 0n ||
    distance <= 0n
  )
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
  return Result.succeed(divideUp(quantity * distance, quantityScale))
}

export const heldBracketRisk = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly Order[],
): Result.Result<bigint, Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'EntryProtectionUnverified' }>> => {
  const outstanding = new Map<string, Order>()
  for (const order of openOrders) {
    if (outstanding.has(order.brokerOrderId))
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: order.symbol })
    outstanding.set(order.brokerOrderId, order)
  }
  let total = 0n
  for (const position of positions) {
    const loss = heldLoss(position, outstanding)
    if (loss === null) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: position.symbol })
    total += loss
  }
  // An opening root can fill without a current position. Its loss is unknown
  // until its protection is reconciled, even when buying power is sufficient.
  const unverified = outstanding.values().next().value
  if (unverified !== undefined) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: unverified.symbol })
  return Result.succeed(total)
}

export const jevBracketRiskBudgets = (input: {
  readonly equityMicros: bigint
  readonly maxAggregateOpenRiskBps: number
  readonly maxDailyLossMicros: bigint
  readonly dailyAnchorEquityMicros: bigint
  readonly maxDrawdownMicros: bigint
  readonly peakEquityMicros: bigint
}): Record<'open' | 'daily' | 'drawdown', bigint> => {
  const observedDrawdown =
    input.peakEquityMicros > input.equityMicros ? input.peakEquityMicros - input.equityMicros : 0n
  return {
    open: (input.equityMicros * BigInt(input.maxAggregateOpenRiskBps)) / 10_000n,
    daily: input.maxDailyLossMicros + (input.equityMicros - input.dailyAnchorEquityMicros),
    drawdown: input.maxDrawdownMicros - observedDrawdown,
  }
}

export const validateBracketRisk = (
  snapshot: ExecutionCapitalSnapshot,
  intent: Pick<Intent, 'quantityAtoms' | 'limitPriceMicros' | 'symbol'>,
  protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>,
  budgets: Record<'open' | 'daily' | 'drawdown', bigint>,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const entry = bracketEntryRisk(intent, protection)
  if (Result.isFailure(entry)) return Result.fail(entry.failure)
  const held = heldBracketRisk(snapshot.positions, snapshot.openOrders)
  if (Result.isFailure(held)) return Result.fail(held.failure)
  const projected = entry.success + held.success
  const budget = (['daily', 'drawdown'] as const).reduce<keyof typeof budgets>(
    (smallest, key) => (budgets[key] < budgets[smallest] ? key : smallest),
    'open',
  )
  if (projected > budgets[budget])
    return Result.fail({
      _tag: 'ProjectedEntryRiskExceeded',
      budget,
      remainingMicros: budgets[budget].toString(),
      projectedMicros: projected.toString(),
    })
  return Result.succeed(undefined)
}
