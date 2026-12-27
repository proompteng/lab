import { Result } from 'effect'

import { reproduceBe30Plan, type Be30Command } from './be30'
import { OrderSide, OrderStatus, OrderType, TimeInForce, type Order } from './contracts'

/** Match normalized ledger rows to the same command that authenticated the broker links at ingestion. */
export const recordedBe30Orders = (command: Be30Command, orders: readonly Order[]) => {
  const reproduced = reproduceBe30Plan(command)
  if (Result.isFailure(reproduced)) return undefined
  const { snapshot, plan } = reproduced.success
  const { protection, entry } = snapshot
  const closeSide = snapshot.side === 'SHORT' ? OrderSide.Buy : OrderSide.Sell
  const legs = orders.filter(
    (order) =>
      order.intentId === command.intentId &&
      order.accountId === command.accountId &&
      order.symbol === snapshot.symbol &&
      order.side === closeSide &&
      order.timeInForce === TimeInForce.Day &&
      (order.parentBrokerOrderId ?? order.brokerOrderId) === command.parentBrokerOrderId &&
      order.quantityAtoms !== undefined &&
      BigInt(order.quantityAtoms) <= entry.filledQuantityAtoms,
  )
  if (legs.length !== 3) return undefined
  const profit = legs.find(
    (order) =>
      order.orderType === OrderType.Limit &&
      order.brokerOrderId === command.profitBrokerOrderId &&
      order.clientOrderId === command.profitClientOrderId &&
      order.limitPriceMicros === protection.takeProfit?.priceMicros.toString(),
  )
  const prior = legs.find(
    (order) =>
      order.orderType === OrderType.StopLimit &&
      order.parentBrokerOrderId !== undefined &&
      order.brokerOrderId === plan.request.brokerOrderId &&
      order.clientOrderId === plan.replaceInput.currentClientOrderId &&
      order.status === OrderStatus.Replaced &&
      order.filledQuantityAtoms === '0' &&
      order.stopPriceMicros === protection.stopPriceMicros.toString() &&
      order.limitPriceMicros === protection.stopLimitPriceMicros.toString() &&
      order.quantityAtoms === protection.stopQuantityAtoms.toString() &&
      order.observedAt >= snapshot.asOf,
  )
  const successor = legs.find(
    (order) =>
      order.orderType === OrderType.StopLimit &&
      order.parentBrokerOrderId !== undefined &&
      order.clientOrderId === command.replacementClientOrderId &&
      order.brokerOrderId !== plan.request.brokerOrderId &&
      order.stopPriceMicros === command.stopPriceMicros &&
      order.limitPriceMicros === command.stopLimitPriceMicros &&
      order.status !== OrderStatus.Replaced &&
      order.observedAt >= snapshot.asOf,
  )
  return prior !== undefined && successor !== undefined && profit !== undefined
    ? { snapshot, prior, successor, profit }
    : undefined
}
