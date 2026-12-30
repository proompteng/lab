import { Result } from 'effect'

import { OrderClass as BrokerOrderClass, type Order, type Position } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  alpacaProtectionActivity,
  isUnboundedAlpacaOrderType,
} from '../../broker/alpaca/wire-adapters'
import { orderPriceBoundaryMicros } from '../../broker/alpaca-mutations/decisions'
import { MarketKind, instrumentMarket } from '../../instruments'
import { quantityScale } from '../../quantity'
import { OrderSide as IntentOrderSide, OrderType, type Intent } from '../contracts'
import { sumGroupedWorstCase, type PendingOrderAmount } from '../pending-exposure'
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

export const symbolQuantityEnvelopeAfterPendingOrders = (
  intent: Intent,
  snapshot: ExecutionCapitalSnapshot,
): Result.Result<
  {
    readonly currentQuantityAtoms: bigint
    readonly signedIntentQuantityAtoms: bigint
    readonly beforeIntentMinimumAtoms: bigint
    readonly beforeIntentMaximumAtoms: bigint
    readonly afterIntentMinimumAtoms: bigint
    readonly afterIntentMaximumAtoms: bigint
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
  const beforeIntentMinimumAtoms = currentQuantityAtoms - sumGroupedWorstCase(pendingSells)
  const beforeIntentMaximumAtoms = currentQuantityAtoms + sumGroupedWorstCase(pendingBuys)
  const signedIntentQuantityAtoms =
    intent.side === IntentOrderSide.Buy ? BigInt(intent.quantityAtoms) : -BigInt(intent.quantityAtoms)
  return Result.succeed({
    currentQuantityAtoms,
    signedIntentQuantityAtoms,
    beforeIntentMinimumAtoms,
    beforeIntentMaximumAtoms,
    afterIntentMinimumAtoms: beforeIntentMinimumAtoms + signedIntentQuantityAtoms,
    afterIntentMaximumAtoms: beforeIntentMaximumAtoms + signedIntentQuantityAtoms,
  })
}

export const flattenOpenOrders = (
  openOrders: readonly Order[],
): Result.Result<
  readonly Order[],
  Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'EntryProtectionUnverified' }>
> => {
  const flat: Order[] = []
  const seen = new Set<string>()
  const push = (
    order: Order,
  ): Result.Result<void, Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'EntryProtectionUnverified' }>> => {
    const { legs, ...leaf } = order
    if (seen.has(leaf.brokerOrderId)) {
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: leaf.symbol })
    }
    seen.add(leaf.brokerOrderId)
    flat.push(leaf)
    if (legs !== undefined) {
      for (const leg of legs) {
        const nested = push(leg)
        if (Result.isFailure(nested)) return nested
      }
    }
    return Result.succeed(undefined)
  }
  for (const order of openOrders) {
    const added = push(order)
    if (Result.isFailure(added)) return Result.fail(added.failure)
  }
  return Result.succeed(flat)
}

export interface WorkingOpeningBracketSets {
  readonly parentIds: ReadonlySet<string>
  readonly shortParentIds: ReadonlySet<string>
  readonly contingentChildIds: ReadonlySet<string>
}

const parsePositiveMicrosOrAtoms = (value: string | undefined): bigint | null => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return null
  return BigInt(value)
}

const parseNonNegativeAtoms = (value: string): bigint | null => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) return null
  return BigInt(value)
}

export const verifiedWorkingOpeningBracketSets = (flatOrders: readonly Order[]): WorkingOpeningBracketSets => {
  const parentIds = new Set<string>()
  const shortParentIds = new Set<string>()
  const contingentChildIds = new Set<string>()
  const byId = new Map<string, Order>()
  const childrenByParent = new Map<string, Order[]>()
  for (const order of flatOrders) {
    if (byId.has(order.brokerOrderId)) return { parentIds, shortParentIds, contingentChildIds }
    byId.set(order.brokerOrderId, order)
    if (order.parentBrokerOrderId === undefined) continue
    const list = childrenByParent.get(order.parentBrokerOrderId) ?? []
    list.push(order)
    childrenByParent.set(order.parentBrokerOrderId, list)
  }
  for (const [parentId, children] of childrenByParent) {
    const parent = byId.get(parentId)
    if (parent === undefined) continue
    const qty = parsePositiveMicrosOrAtoms(parent.quantityAtoms)
    const filled = parseNonNegativeAtoms(parent.filledQuantityAtoms)
    const entryLimit = parsePositiveMicrosOrAtoms(parent.limitPriceMicros)
    if (
      parent.parentBrokerOrderId !== undefined ||
      parent.orderClass !== BrokerOrderClass.Bracket ||
      alpacaOrderTypeToContract(parent.orderType) !== OrderType.Limit ||
      alpacaProtectionActivity(parent.status) !== 'WORKING' ||
      qty === null ||
      filled === null ||
      filled >= qty ||
      entryLimit === null ||
      children.length !== 2
    ) {
      continue
    }
    const parentSide = alpacaOrderSideToContract(parent.side)
    const oppositeSide = parentSide === IntentOrderSide.Buy ? IntentOrderSide.Sell : IntentOrderSide.Buy
    const stop = children.find((child) => alpacaOrderTypeToContract(child.orderType) === OrderType.StopLimit)
    const profit = children.find((child) => alpacaOrderTypeToContract(child.orderType) === OrderType.Limit)
    if (stop === undefined || profit === undefined || stop === profit) continue
    let childrenValid = true
    for (const child of [stop, profit]) {
      const childQty = parsePositiveMicrosOrAtoms(child.quantityAtoms)
      const childFilled = parseNonNegativeAtoms(child.filledQuantityAtoms)
      const activity = alpacaProtectionActivity(child.status)
      if (
        child.symbol !== parent.symbol ||
        alpacaOrderSideToContract(child.side) !== oppositeSide ||
        childQty !== qty ||
        childFilled !== 0n ||
        (activity !== 'WORKING' && activity !== 'HELD')
      ) {
        childrenValid = false
        break
      }
    }
    if (!childrenValid) continue
    const stopTrigger = parsePositiveMicrosOrAtoms(stop.stopPriceMicros)
    const stopLimit = parsePositiveMicrosOrAtoms(stop.limitPriceMicros)
    const profitLimit = parsePositiveMicrosOrAtoms(profit.limitPriceMicros)
    const sign = parentSide === IntentOrderSide.Buy ? 1n : -1n
    if (
      stopTrigger === null ||
      stopLimit === null ||
      profitLimit === null ||
      sign * (stopTrigger - stopLimit) < 0n ||
      sign * (entryLimit - stopTrigger) <= 0n ||
      sign * (entryLimit - stopLimit) <= 0n ||
      sign * (profitLimit - entryLimit) <= 0n
    ) {
      continue
    }
    parentIds.add(parent.brokerOrderId)
    if (parentSide === IntentOrderSide.Sell && instrumentMarket(parent.symbol) === MarketKind.Equity) {
      shortParentIds.add(parent.brokerOrderId)
    }
    contingentChildIds.add(stop.brokerOrderId)
    contingentChildIds.add(profit.brokerOrderId)
  }
  return { parentIds, shortParentIds, contingentChildIds }
}

const isCoveredExitOrders = (orders: readonly PendingOrderAmount[], coveringAtoms: bigint): boolean => {
  if (orders.length === 0 || coveringAtoms <= 0n) return false
  const quantities: { readonly group: string | undefined; readonly amount: bigint }[] = []
  for (const { group, remainingAtoms } of orders) {
    if (remainingAtoms === undefined || remainingAtoms <= 0n) return false
    quantities.push({ group, amount: remainingAtoms })
  }
  return sumGroupedWorstCase(quantities) <= coveringAtoms
}

export const existingOpeningOrderFundingMicros = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms'>[],
  orders: readonly PendingOrderAmount[],
): bigint => {
  const bySymbol = new Map<string, { buys: PendingOrderAmount[]; sells: PendingOrderAmount[] }>()
  for (const order of orders) {
    const bucket = bySymbol.get(order.symbol) ?? { buys: [], sells: [] }
    if (order.side === 'BUY') bucket.buys.push(order)
    else bucket.sells.push(order)
    bySymbol.set(order.symbol, bucket)
  }
  let funding = 0n
  for (const [symbol, bucket] of bySymbol) {
    const held = positions.filter((position) => position.symbol === symbol)
    const heldPosition = held.length === 1 ? held[0] : undefined
    const heldAtoms = heldPosition === undefined ? 0n : BigInt(heldPosition.quantityAtoms)
    if (bucket.buys.length > 0 && !isCoveredExitOrders(bucket.buys, -heldAtoms)) {
      funding += sumGroupedWorstCase(bucket.buys)
    }
    if (bucket.sells.length > 0 && !isCoveredExitOrders(bucket.sells, heldAtoms)) {
      const openingShortNotional = sumGroupedWorstCase(bucket.sells)
      funding += (openingShortNotional * 3n + 1n) / 2n
    }
  }
  return funding
}

export const validatePendingSellCoverage = (
  snapshot: ExecutionCapitalSnapshot,
  options?: { readonly allowOpeningShortBrackets?: boolean },
): Result.Result<
  void,
  Extract<
    ExecutionCapitalLimitFailure,
    | { readonly _tag: 'OpenOrderQuantityUnavailable' }
    | { readonly _tag: 'OpenOrderQuantityInvalid' }
    | { readonly _tag: 'PendingSellUncovered' }
  >
> => {
  const flattened = flattenOpenOrders(snapshot.openOrders)
  const ordersToInspect = Result.isSuccess(flattened) ? flattened.success : snapshot.openOrders
  const openingBrackets = Result.isSuccess(flattened)
    ? verifiedWorkingOpeningBracketSets(flattened.success)
    : { parentIds: new Set<string>(), shortParentIds: new Set<string>(), contingentChildIds: new Set<string>() }
  const currentBySymbol = new Map<string, bigint>()
  for (const position of snapshot.positions) {
    currentBySymbol.set(position.symbol, (currentBySymbol.get(position.symbol) ?? 0n) + BigInt(position.quantityAtoms))
  }
  const pendingSellsBySymbol = new Map<string, { readonly group: string | undefined; readonly amount: bigint }[]>()
  for (const order of ordersToInspect.filter(
    (candidate) => alpacaOrderSideToContract(candidate.side) === IntentOrderSide.Sell,
  )) {
    if (openingBrackets.contingentChildIds.has(order.brokerOrderId)) continue
    if (options?.allowOpeningShortBrackets === true && openingBrackets.shortParentIds.has(order.brokerOrderId)) continue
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
