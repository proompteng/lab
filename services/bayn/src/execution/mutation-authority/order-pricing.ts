import { Result } from 'effect'

import { OrderClass as BrokerOrderClass, type Order } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  isUnboundedAlpacaOrderType,
} from '../../broker/alpaca/wire-adapters'
import { orderPriceBoundaryMicros } from '../../broker/alpaca-mutations/decisions'
import { quantityScale } from '../../quantity'
import { OrderSide as IntentOrderSide, OrderType, type Intent } from '../contracts'
import type { ExecutionCapitalLimitFailure, ExecutionCapitalSnapshot } from './types'

const microsPerUnit = 1_000_000_000n

export const absolute = (value: bigint): bigint => (value < 0n ? -value : value)

export const signedIntentNotional = (intent: Intent, notional: bigint): bigint =>
  intent.side === IntentOrderSide.Buy ? notional : -notional

export const boundedBrokerOrderNotional = (intent: Intent): Result.Result<bigint, ExecutionCapitalLimitFailure> => {
  const price = orderPriceBoundaryMicros(intent)
  if (Result.isFailure(price)) {
    return Result.fail({
      _tag: 'BoundedBrokerOrderInvalid',
      symbol: intent.symbol,
    })
  }
  // The per-order grant must also cover a short OCO's higher buy-stop limit.
  const boundary =
    intent.protection?._tag === 'EquityShortOco' ? BigInt(intent.protection.stopLimitPriceMicros) : price.success
  return Result.succeed((BigInt(intent.quantityAtoms) * boundary + quantityScale - 1n) / quantityScale)
}

const orderHasUnboundedExecutionPrice = (order: Order): boolean =>
  order.notionalMicros === undefined &&
  order.quantityAtoms !== undefined &&
  order.limitPriceMicros === undefined &&
  isUnboundedAlpacaOrderType(order.orderType)

const unfilledOrderQuantity = (
  order: Order,
): Result.Result<
  bigint | undefined,
  Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'OpenOrderQuantityUnavailable' | 'OpenOrderQuantityInvalid' }>
> => {
  if (order.quantityAtoms === undefined) return Result.succeed(undefined)
  const quantity = BigInt(order.quantityAtoms)
  const filled = BigInt(order.filledQuantityAtoms)
  if (quantity <= 0n || filled < 0n || filled > quantity) {
    return Result.fail({
      _tag: 'OpenOrderQuantityInvalid',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
      quantityAtoms: order.quantityAtoms,
      filledQuantityAtoms: order.filledQuantityAtoms,
    })
  }
  return Result.succeed(quantity - filled)
}

const signedOrderNotional = (order: Order): Result.Result<bigint, ExecutionCapitalLimitFailure> => {
  const remainingQuantity = unfilledOrderQuantity(order)
  if (Result.isFailure(remainingQuantity)) return Result.fail(remainingQuantity.failure)
  const side = alpacaOrderSideToContract(order.side)
  if (orderHasUnboundedExecutionPrice(order)) {
    return Result.fail({
      _tag: 'OpenOrderNotionalUnavailable',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  if (remainingQuantity.success === undefined) {
    if (order.notionalMicros !== undefined) {
      const notional = absolute(BigInt(order.notionalMicros))
      return Result.succeed(side === IntentOrderSide.Buy ? notional : -notional)
    }
    return Result.fail({
      _tag: 'OpenOrderNotionalUnavailable',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  if (order.notionalMicros !== undefined && order.quantityAtoms !== undefined) {
    const originalNotional = absolute(BigInt(order.notionalMicros))
    const originalQuantity = BigInt(order.quantityAtoms)
    const notional = (originalNotional * remainingQuantity.success + originalQuantity - 1n) / originalQuantity
    return Result.succeed(side === IntentOrderSide.Buy ? notional : -notional)
  }
  const quantityMarketRemainder =
    alpacaOrderTypeToContract(order.orderType) === OrderType.Market &&
    order.notionalMicros === undefined &&
    order.limitPriceMicros === undefined &&
    order.stopPriceMicros === undefined
  if (quantityMarketRemainder) {
    // A quantity-based market sell cannot increase long-only exposure. Give it no exposure-reduction credit until
    // it fills; pending-sell quantity coverage is verified separately against the broker position snapshot.
    if (side === IntentOrderSide.Sell) return Result.succeed(0n)
    return Result.fail({
      _tag: 'OpenOrderMarketPriceUnbounded',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  const prices = [order.limitPriceMicros, order.stopPriceMicros, order.filledAveragePriceMicros]
    .filter((price): price is string => price !== undefined)
    .map((price) => absolute(BigInt(price)))
  if (prices.length === 0) {
    return Result.fail({
      _tag: 'OpenOrderNotionalUnavailable',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  const conservativePrice =
    side === IntentOrderSide.Buy
      ? prices.reduce((maximum, price) => (price > maximum ? price : maximum))
      : prices.reduce((minimum, price) => (price < minimum ? price : minimum))
  const numerator = remainingQuantity.success * conservativePrice
  const notional = (numerator + microsPerUnit - 1n) / microsPerUnit
  return Result.succeed(side === IntentOrderSide.Buy ? notional : -notional)
}

export const priceOpenOrders = (
  openOrders: readonly Order[],
): Result.Result<ReadonlyMap<string, bigint>, ExecutionCapitalLimitFailure> => {
  const notionals = new Map<string, bigint>()
  for (const order of openOrders) {
    const notional = signedOrderNotional(order)
    if (Result.isFailure(notional)) return Result.fail(notional.failure)
    notionals.set(order.brokerOrderId, notional.success)
  }
  return Result.succeed(notionals)
}

export const ocoOrderGroupKey = (
  order: Pick<Order, 'brokerOrderId' | 'orderClass' | 'parentBrokerOrderId'>,
): string | undefined =>
  order.parentBrokerOrderId !== undefined
    ? order.parentBrokerOrderId
    : order.orderClass === BrokerOrderClass.OneCancelsOther
      ? order.brokerOrderId
      : undefined

export const sumGroupedWorstCase = (
  entries: readonly { readonly group: string | undefined; readonly amount: bigint }[],
): bigint => {
  const byGroup = new Map<string, bigint>()
  let ungrouped = 0n
  for (const { group, amount } of entries) {
    if (group === undefined) {
      ungrouped += amount
    } else {
      const current = byGroup.get(group) ?? 0n
      if (amount > current) byGroup.set(group, amount)
    }
  }
  let total = ungrouped
  for (const value of byGroup.values()) total += value
  return total
}

export const symbolQuantityEnvelopeAfterPendingOrders = (
  intent: Intent,
  snapshot: ExecutionCapitalSnapshot,
): Result.Result<
  {
    readonly beforeIntentMinimumMicros: bigint
    readonly beforeIntentMaximumMicros: bigint
    readonly afterIntentMinimumMicros: bigint
    readonly afterIntentMaximumMicros: bigint
  },
  Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'OpenOrderQuantityUnavailable' | 'OpenOrderQuantityInvalid' }>
> => {
  const currentQuantityAtoms = snapshot.positions
    .filter((position) => position.symbol === intent.symbol)
    .reduce((total, position) => total + BigInt(position.quantityAtoms), 0n)
  const pendingBuys: { readonly group: string | undefined; readonly amount: bigint }[] = []
  const pendingSells: { readonly group: string | undefined; readonly amount: bigint }[] = []
  for (const order of snapshot.openOrders.filter((candidate) => candidate.symbol === intent.symbol)) {
    const remaining = unfilledOrderQuantity(order)
    if (Result.isFailure(remaining)) return Result.fail(remaining.failure)
    if (remaining.success === undefined) {
      return Result.fail({
        _tag: 'OpenOrderQuantityUnavailable',
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
      })
    }
    const entry = { group: ocoOrderGroupKey(order), amount: remaining.success }
    if (alpacaOrderSideToContract(order.side) === IntentOrderSide.Buy) pendingBuys.push(entry)
    else pendingSells.push(entry)
  }
  const beforeIntentMinimumMicros = currentQuantityAtoms - sumGroupedWorstCase(pendingSells)
  const beforeIntentMaximumMicros = currentQuantityAtoms + sumGroupedWorstCase(pendingBuys)
  const signedIntentQuantityAtoms =
    intent.side === IntentOrderSide.Buy ? BigInt(intent.quantityAtoms) : -BigInt(intent.quantityAtoms)
  return Result.succeed({
    beforeIntentMinimumMicros,
    beforeIntentMaximumMicros,
    afterIntentMinimumMicros: beforeIntentMinimumMicros + signedIntentQuantityAtoms,
    afterIntentMaximumMicros: beforeIntentMaximumMicros + signedIntentQuantityAtoms,
  })
}

export const validatePendingSellCoverage = (
  snapshot: ExecutionCapitalSnapshot,
): Result.Result<
  void,
  Extract<
    ExecutionCapitalLimitFailure,
    | { readonly _tag: 'OpenOrderQuantityUnavailable' }
    | { readonly _tag: 'OpenOrderQuantityInvalid' }
    | { readonly _tag: 'PendingSellUncovered' }
  >
> => {
  const currentBySymbol = new Map<string, bigint>()
  for (const position of snapshot.positions) {
    currentBySymbol.set(position.symbol, (currentBySymbol.get(position.symbol) ?? 0n) + BigInt(position.quantityAtoms))
  }
  const pendingSellsBySymbol = new Map<string, { readonly group: string | undefined; readonly amount: bigint }[]>()
  for (const order of snapshot.openOrders.filter(
    (candidate) => alpacaOrderSideToContract(candidate.side) === IntentOrderSide.Sell,
  )) {
    const remaining = unfilledOrderQuantity(order)
    if (Result.isFailure(remaining)) return Result.fail(remaining.failure)
    if (remaining.success === undefined) {
      return Result.fail({
        _tag: 'OpenOrderQuantityUnavailable',
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
      })
    }
    const entries = pendingSellsBySymbol.get(order.symbol) ?? []
    entries.push({ group: ocoOrderGroupKey(order), amount: remaining.success })
    pendingSellsBySymbol.set(order.symbol, entries)
  }
  for (const [symbol, entries] of pendingSellsBySymbol) {
    const pendingSellQuantity = sumGroupedWorstCase(entries)
    const currentQuantity = currentBySymbol.get(symbol) ?? 0n
    if (pendingSellQuantity > currentQuantity) {
      return Result.fail({
        _tag: 'PendingSellUncovered',
        symbol,
        currentQuantityAtoms: currentQuantity.toString(),
        pendingSellQuantityAtoms: pendingSellQuantity.toString(),
      })
    }
  }
  return Result.succeed(undefined)
}

export interface PendingSymbolExposure {
  readonly buyMicros: bigint
  readonly sellMicros: bigint
}

export const emptyPendingSymbolExposure: PendingSymbolExposure = { buyMicros: 0n, sellMicros: 0n }

export const maximumAbsoluteExposureAcrossPendingFills = (
  currentMicros: bigint,
  pending: PendingSymbolExposure,
  proposedMicros: bigint,
): bigint => {
  const lowerBound = currentMicros + proposedMicros - pending.sellMicros
  const upperBound = currentMicros + proposedMicros + pending.buyMicros
  return absolute(lowerBound) > absolute(upperBound) ? absolute(lowerBound) : absolute(upperBound)
}
