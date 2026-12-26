import { Chunk, Result } from 'effect'

import { OrderClass, type AssetClass, type AssetObservation } from '../../broker/alpaca/model'
import {
  alpacaHeldOrderStatus,
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  contractOrderSideToAlpaca,
  contractOrderStatusToAlpaca,
  contractOrderTypeToAlpaca,
  isAlpacaHeldOrderStatus,
  type AlpacaOrderSideWire,
} from '../../broker/alpaca/wire-adapters'
import type { prepareSubmit } from '../../broker/alpaca-mutations/decisions'
import {
  OrderSide,
  OrderStatus,
  OrderType,
  isBracketProtection,
  isEquityShortProtection,
  isOcoProtection,
  isStopProtection,
  type Intent,
} from '../../execution/contracts'
import {
  isTerminalCancellation,
  isWorkingOrder,
  simulatedReplayBrokerOrderId,
  type ReplayBrokerFill,
  type ReplayBrokerPassOrder,
  type ReplayBrokerState,
  type ReplayOrder,
} from './types'

/** Sequential quote model: this deliberately does not qualify venue cancellation races. */
export const reconcileProtectionGroups = (
  orders: readonly ReplayBrokerPassOrder[],
  at: string,
): readonly ReplayBrokerPassOrder[] => {
  const activeParents = new Set<string>()
  for (let i = 0; i < orders.length; i += 1) {
    const order = orders[i]!.order
    if (!isWorkingOrder(order)) continue
    if (order.parentBrokerOrderId !== undefined && alpacaOrderStatusToContract(order.status) !== OrderStatus.Replaced) {
      activeParents.add(order.parentBrokerOrderId)
    }
    if (order.nativeProtection !== undefined && isOcoProtection(order.nativeProtection)) {
      activeParents.add(order.brokerOrderId)
    }
  }
  if (activeParents.size === 0) return orders

  const parentIndices: number[] = []
  const childrenByParent = new Map<string, number[]>()
  for (let i = 0; i < orders.length; i += 1) {
    const order = orders[i]!.order
    if (
      order.nativeProtection !== undefined &&
      !isStopProtection(order.nativeProtection) &&
      activeParents.has(order.brokerOrderId)
    ) {
      parentIndices.push(i)
    }
    const parentId = order.parentBrokerOrderId
    if (
      parentId !== undefined &&
      alpacaOrderStatusToContract(order.status) !== OrderStatus.Replaced &&
      activeParents.has(parentId)
    ) {
      const children = childrenByParent.get(parentId)
      if (children === undefined) childrenByParent.set(parentId, [i])
      else children.push(i)
    }
  }
  if (parentIndices.length === 0) return orders

  let result: ReplayBrokerPassOrder[] | undefined
  for (let p = 0; p < parentIndices.length; p += 1) {
    const parentIndex = parentIndices[p]!
    const currentOrders = result ?? orders
    const parent = orders[parentIndex]!.order
    const terms = parent.nativeProtection!
    const childIndices = childrenByParent.get(parent.brokerOrderId)
    if (childIndices === undefined) continue
    let profitIndex: number | undefined = isOcoProtection(terms) ? parentIndex : undefined
    let stopIndex: number | undefined
    let canceled = isTerminalCancellation(parent.status)
    for (let c = 0; c < childIndices.length; c += 1) {
      const childIndex = childIndices[c]!
      const child = currentOrders[childIndex]!.order
      const childType = alpacaOrderTypeToContract(child.orderType)
      if (profitIndex === undefined && childType === OrderType.Limit) profitIndex = childIndex
      if (stopIndex === undefined && childType === OrderType.StopLimit) stopIndex = childIndex
      if (!canceled && isTerminalCancellation(child.status)) canceled = true
    }
    if (profitIndex === undefined || stopIndex === undefined) continue
    const profit = currentOrders[profitIndex]!.order
    const stop = currentOrders[stopIndex]!.order
    const original = BigInt(parent.quantityAtoms)
    const residual = original - BigInt(profit.filledQuantityAtoms) - BigInt(stop.filledQuantityAtoms)
    const active = isOcoProtection(terms)
      ? parent.firstArrivedAt !== undefined
      : alpacaOrderStatusToContract(parent.status) === OrderStatus.Filled
    const updateLeg = (targetIndex: number) => {
      const entry = (result ?? orders)[targetIndex]!
      const order = entry.order
      if (!isWorkingOrder(order)) return
      if (canceled || residual <= 0n) {
        result ??= orders.slice()
        result[targetIndex] = {
          ...entry,
          order: {
            ...order,
            status: contractOrderStatusToAlpaca(OrderStatus.Canceled),
            canceledAt: at,
            updatedAt: at,
            observedAt: at,
          },
        }
        return
      }
      const quantityAtoms =
        order.brokerOrderId === stop.brokerOrderId
          ? (original - BigInt(profit.filledQuantityAtoms)).toString()
          : order.quantityAtoms
      const activated = active && (isAlpacaHeldOrderStatus(order.status) || order.firstArrivedAt === undefined)
      if (!activated && quantityAtoms === order.quantityAtoms) return
      result ??= orders.slice()
      result[targetIndex] = {
        ...entry,
        order: {
          ...order,
          quantityAtoms,
          ...(activated ? { status: contractOrderStatusToAlpaca(OrderStatus.New), firstArrivedAt: at } : {}),
          updatedAt: at,
          observedAt: at,
        },
      }
    }
    updateLeg(profitIndex)
    if (stopIndex !== profitIndex) updateLeg(stopIndex)
  }
  return result ?? orders
}

export const consumedQuoteLiquidity = (
  fills: ReplayBrokerState['ledger']['fills'],
  symbol: string,
  side: AlpacaOrderSideWire,
  source: ReplayBrokerFill['quoteSource'],
) => {
  let consumed = 0n
  for (let i = 0; i < fills.length; i += 1) {
    const fill = fills[i]!
    if (
      fill.quoteSource.availableAtMs === source.availableAtMs &&
      fill.quoteSource.offset === source.offset &&
      fill.quoteSource.partition === source.partition &&
      fill.symbol === symbol &&
      fill.side === side &&
      fill.quoteSource.topic === source.topic
    ) {
      consumed += BigInt(fill.quantityAtoms)
    }
  }
  return consumed
}

type PreparedSubmit =
  ReturnType<typeof prepareSubmit> extends Result.Result<infer Success, infer _Failure> ? Success : never

export const buildPendingSubmitOrders = (input: {
  readonly runId: string
  readonly accountId: string
  readonly intent: Intent
  readonly prepared: PreparedSubmit
  readonly metadata: AssetObservation & { readonly assetClass: AssetClass.UsEquity | AssetClass.Crypto }
  readonly limit: string
  readonly brokerOrderId: string
  readonly observedAt: string
}) =>
  Result.gen(function* () {
    const { runId, accountId, intent, prepared, metadata, limit, brokerOrderId, observedAt } = input
    const request = prepared.request
    const pending: ReplayOrder = {
      accountId,
      brokerOrderId,
      clientOrderId: intent.clientOrderId,
      createdAt: observedAt,
      updatedAt: observedAt,
      submittedAt: observedAt,
      assetId: metadata.assetId,
      symbol: intent.symbol,
      assetClass: metadata.assetClass,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: '0',
      orderClass:
        request.order_class === 'bracket'
          ? OrderClass.Bracket
          : request.order_class === 'oco'
            ? OrderClass.OneCancelsOther
            : OrderClass.Simple,
      orderType: request.type,
      ...(intent.protection === undefined ? {} : { nativeProtection: intent.protection }),
      ...(isStopProtection(intent.protection) ? { stopPriceMicros: intent.protection.stopPriceMicros } : {}),
      side: request.side,
      timeInForce: request.time_in_force,
      limitPriceMicros: limit,
      status: contractOrderStatusToAlpaca(OrderStatus.New),
      extendedHours: request.extended_hours,
      observedAt,
    }
    const children: ReplayBrokerPassOrder[] = []
    if (intent.protection !== undefined && !isStopProtection(intent.protection)) {
      const terms = intent.protection
      for (const kind of isBracketProtection(terms) ? ['profit', 'stop'] : ['stop']) {
        const clientOrderId = `${intent.clientOrderId}-${kind}`
        const childId = yield* simulatedReplayBrokerOrderId(runId, clientOrderId)
        const { nativeProtection: _terms, ...base } = pending
        children.push({
          requestHash: prepared.requestHash,
          executions: Chunk.empty(),
          order: {
            ...base,
            clientOrderId,
            brokerOrderId: childId,
            parentBrokerOrderId: brokerOrderId,
            side: contractOrderSideToAlpaca(isEquityShortProtection(terms) ? OrderSide.Buy : OrderSide.Sell),
            orderClass: OrderClass.Simple,
            orderType: contractOrderTypeToAlpaca(kind === 'stop' ? OrderType.StopLimit : OrderType.Limit),
            limitPriceMicros: kind === 'stop' ? terms.stopLimitPriceMicros : terms.profitLimitPriceMicros,
            ...(kind === 'stop' ? { stopPriceMicros: terms.stopPriceMicros } : {}),
            status: isBracketProtection(terms) ? alpacaHeldOrderStatus : contractOrderStatusToAlpaca(OrderStatus.New),
          },
        })
      }
    }
    return { pending, children }
  })
