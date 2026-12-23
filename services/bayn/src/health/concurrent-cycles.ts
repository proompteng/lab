import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../broker/alpaca/model'
import type { ObservedBrokerState } from '../broker/alpaca/observed-snapshot'
import type { CycleOperationsProjection } from '../cycle/observability'
import type { CycleReadProjection } from '../cycle/store/observability'
import { isBracketProtection, isEquityShortProtection } from '../execution/contracts'

// The snapshot owner resolves parent identities and individually confirms omitted held stops.
// A stored bracket request alone cannot prove that either exit is still working.
export const verifyConcurrentCycles = (
  { concurrentHoldings, ...cycle }: CycleReadProjection,
  broker: ObservedBrokerState | undefined,
): CycleOperationsProjection => {
  const account = cycle.current?.accountId
  if (
    broker === undefined ||
    broker.snapshot.account.value.id !== account ||
    concurrentHoldings === undefined ||
    concurrentHoldings.length === 0
  )
    return cycle
  const positions = broker.snapshot.positions.value
  const orders = broker.openOrders.value
  if (positions.length !== concurrentHoldings.length || orders.length !== 2 * positions.length) return cycle
  for (const { symbol, parentOrderId, quantityAtoms, protection } of concurrentHoldings) {
    if (parentOrderId === null || !isBracketProtection(protection)) return cycle
    const short = isEquityShortProtection(protection)
    const position = positions.find((p) => p.accountId === account && p.symbol === symbol)
    if (position?.quantityAtoms !== (short ? `-${quantityAtoms}` : quantityAtoms)) return cycle
    const pair = orders.filter(
      (order) =>
        order.parentBrokerOrderId === parentOrderId &&
        order.accountId === account &&
        order.symbol === symbol &&
        order.side === (short ? OrderSide.Buy : OrderSide.Sell) &&
        order.quantityAtoms === quantityAtoms &&
        order.filledQuantityAtoms === '0' &&
        order.timeInForce === TimeInForce.Day &&
        !order.extendedHours,
    )
    const profit = pair.find((order) => order.orderType === OrderType.Limit)
    const stop = pair.find((order) => order.orderType === OrderType.StopLimit)
    if (
      profit?.status !== OrderStatus.New ||
      profit.limitPriceMicros !== protection.profitLimitPriceMicros ||
      stop === undefined ||
      (stop.status !== OrderStatus.New && stop.status !== OrderStatus.Held) ||
      stop.stopPriceMicros !== protection.stopPriceMicros ||
      stop.limitPriceMicros !== protection.stopLimitPriceMicros
    )
      return cycle
  }
  return { ...cycle, concurrentCyclesVerified: true }
}
