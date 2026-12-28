import { Result } from 'effect'
import type { Order, Position } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  isAlpacaHeldOrderStatus,
} from '../../broker/alpaca/wire-adapters'
import { quantityScale } from '../../quantity'
import { absolute, divideUp } from '../../risk/account-protection'
import { OrderSide, OrderStatus, OrderType, type NativeProtection, type Intent } from '../contracts'
import { ocoOrderGroupKey } from './order-pricing'
import type { ExecutionCapitalLimitFailure, ExecutionCapitalSnapshot } from './types'

const remaining = (order: Order) =>
  order.quantityAtoms === undefined ? 0n : BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms)
const working = (order: Order) => {
  const status = alpacaOrderStatusToContract(order.status)
  return status === OrderStatus.New || status === OrderStatus.PartiallyFilled
}

// A native stop may be held behind the take-profit leg. A pending request on its own
// is not evidence of protection. The two legs reserve the same shares exactly once.
const protectedStop = (stop: Order, orders: readonly Order[]) => {
  if (working(stop)) return true
  const parent = stop.parentBrokerOrderId
  return (
    isAlpacaHeldOrderStatus(stop.status) &&
    parent !== undefined &&
    orders.some(
      (other) =>
        other.symbol === stop.symbol &&
        other.side === stop.side &&
        alpacaOrderTypeToContract(other.orderType) === OrderType.Limit &&
        ocoOrderGroupKey(other) === parent &&
        working(other) &&
        remaining(other) === remaining(stop),
    )
  )
}

// Account equity already reflects mark-to-market P&L. The remaining price loss
// starts at that mark, not the historical cost. A limit is a scenario, not a
// guaranteed fill. Missing protection or a gap through the limit admits no new risk.
const heldLoss = (position: Position, orders: readonly Order[]) => {
  const quantity = BigInt(position.quantityAtoms)
  if (quantity === 0n) return 0n
  const sign = quantity > 0n ? 1n : -1n
  const side = quantity > 0n ? OrderSide.Sell : OrderSide.Buy
  const mark = BigInt(position.marketPriceMicros)
  if (mark <= 0n) return null
  const groups = new Set<string>()
  let covered = 0n
  let loss = 0n
  for (const stop of orders) {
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
      !protectedStop(stop, orders) ||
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

export const validateBracketRisk = (
  snapshot: ExecutionCapitalSnapshot,
  intent: Pick<Intent, 'quantityAtoms' | 'limitPriceMicros' | 'symbol'>,
  protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>,
  budgets: Record<'open' | 'daily' | 'drawdown', bigint>,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const sign = protection._tag === 'Bracket' ? 1n : -1n
  const distance = sign * (BigInt(intent.limitPriceMicros) - BigInt(protection.stopLimitPriceMicros))
  if (distance <= 0n) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
  let projected = divideUp(BigInt(intent.quantityAtoms) * distance, quantityScale)
  for (const position of snapshot.positions) {
    const loss = heldLoss(position, snapshot.openOrders)
    if (loss === null) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: position.symbol })
    projected += loss
  }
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
