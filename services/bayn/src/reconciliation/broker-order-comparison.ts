import { types } from 'node:util'
import { Result } from 'effect'

import {
  DiscrepancyKind,
  IntentState,
  OrderStatus,
  TerminalOutcome,
  type Fill,
  type Order,
} from '../execution/contracts'
import { createBoundedLruMap } from '../lru'
import { parseUtcMillis } from '../time'
import {
  absent,
  compareValue,
  expectedResolution,
  fail,
  indexUniqueMap,
  integer,
  openOrder,
  type DiscrepancyInput,
  type DurableFill,
  type IntentExpectation,
  type ReconciliationDecision,
  type ReconciliationSnapshot,
} from './broker-model'

const terminalOutcome = (status: OrderStatus): TerminalOutcome | undefined => {
  switch (status) {
    case OrderStatus.Filled:
      return TerminalOutcome.Filled
    case OrderStatus.Canceled:
      return TerminalOutcome.Canceled
    case OrderStatus.Expired:
      return TerminalOutcome.Expired
    case OrderStatus.Rejected:
      return TerminalOutcome.Rejected
    default:
      return undefined
  }
}

const validateIntent = (intent: IntentExpectation): ReconciliationDecision<void> => {
  if ((intent.state === IntentState.Terminal) !== (intent.terminalOutcome !== undefined)) {
    return fail({
      _tag: 'IntentTerminalStateMismatch',
      intentId: intent.intentId,
      state: intent.state,
      terminalOutcome: intent.terminalOutcome ?? null,
    })
  }
  return intent.expectsBrokerOrder === (intent.brokerOrderId !== undefined)
    ? Result.succeed(undefined)
    : fail({
        _tag: 'IntentBrokerOrderBindingMismatch',
        intentId: intent.intentId,
        expectsBrokerOrder: intent.expectsBrokerOrder,
        brokerOrderId: intent.brokerOrderId ?? null,
      })
}

const brokerOrderIdentity = (intent: IntentExpectation): ReconciliationDecision<string> =>
  intent.brokerOrderId === undefined
    ? fail({
        _tag: 'BrokerOrderIdentityMissing',
        intentId: intent.intentId,
        clientOrderId: intent.clientOrderId,
      })
    : Result.succeed(intent.brokerOrderId)

const pushCompared = (
  target: DiscrepancyInput[],
  compared: ReconciliationDecision<readonly DiscrepancyInput[]>,
): ReconciliationDecision<void> => {
  if (Result.isFailure(compared)) return Result.fail(compared.failure)
  for (const item of compared.success) target.push(item)
  return Result.succeed(undefined)
}

export const hasActiveSubmitLease = (
  intent: Pick<IntentExpectation, 'state' | 'submitLeaseExpiresAt'>,
  reconciledAt: string,
): boolean => {
  if (intent.state !== IntentState.IoStarted || intent.submitLeaseExpiresAt === undefined) return false
  const reconciledAtMs = parseUtcMillis(reconciledAt)
  const leaseExpiresAtMs = parseUtcMillis(intent.submitLeaseExpiresAt)
  return reconciledAtMs !== undefined && leaseExpiresAtMs !== undefined && reconciledAtMs < leaseExpiresAtMs
}

const inFlightOrderMatchesIntent = (order: Order, intent: IntentExpectation): boolean =>
  order.symbol === intent.symbol &&
  order.side === intent.side &&
  order.orderType === intent.submittedOrderType &&
  order.timeInForce === intent.timeInForce &&
  order.quantityAtoms === (intent.submittedQuantityAtoms ?? intent.quantityAtoms) &&
  order.notionalMicros === intent.submittedNotionalMicros &&
  (intent.submittedLimitPriceMicros === undefined || order.limitPriceMicros === intent.submittedLimitPriceMicros) &&
  (intent.submittedStopPriceMicros === undefined || order.stopPriceMicros === intent.submittedStopPriceMicros) &&
  order.parentBrokerOrderId === intent.parentBrokerOrderId

const orderMatchesIntent = (order: Order, intent: IntentExpectation, expectedBrokerOrderId: string): boolean =>
  order.brokerOrderId === expectedBrokerOrderId &&
  order.symbol === intent.symbol &&
  order.side === intent.side &&
  order.orderType === intent.submittedOrderType &&
  order.timeInForce === intent.timeInForce &&
  order.quantityAtoms === intent.submittedQuantityAtoms &&
  order.notionalMicros === intent.submittedNotionalMicros &&
  order.limitPriceMicros === intent.submittedLimitPriceMicros &&
  order.stopPriceMicros === intent.submittedStopPriceMicros &&
  order.parentBrokerOrderId === intent.parentBrokerOrderId

const compareObservedOrder = (
  snapshot: ReconciliationSnapshot,
  intents: ReadonlyMap<string, IntentExpectation>,
  order: Order,
  discrepancies: DiscrepancyInput[],
): ReconciliationDecision<void> => {
  const intent = intents.get(order.clientOrderId)
  if (intent === undefined || !intent.expectsBrokerOrder) {
    // While an IO_STARTED intent holds an unexpired submit lease, accept a positively matching
    // broker order immediately without firing a false order-presence kill switch.
    if (
      intent !== undefined &&
      hasActiveSubmitLease(intent, snapshot.reconciledAt) &&
      inFlightOrderMatchesIntent(order, intent)
    ) {
      return Result.succeed(undefined)
    }
    return pushCompared(
      discrepancies,
      compareValue(
        snapshot.accountId,
        DiscrepancyKind.Order,
        `${order.clientOrderId}:presence`,
        absent,
        order.brokerOrderId,
      ),
    )
  }
  const identity = brokerOrderIdentity(intent)
  if (Result.isFailure(identity)) return Result.fail(identity.failure)
  const expectedBrokerOrderId = identity.success
  if (!orderMatchesIntent(order, intent, expectedBrokerOrderId)) {
    const expectedOrder = [
      expectedBrokerOrderId,
      intent.symbol,
      intent.side,
      intent.submittedOrderType,
      intent.timeInForce,
      intent.submittedQuantityAtoms ?? absent,
      intent.submittedNotionalMicros ?? absent,
      intent.submittedLimitPriceMicros ?? absent,
      intent.submittedStopPriceMicros ?? absent,
      intent.parentBrokerOrderId ?? absent,
    ].join(':')
    const observedOrder = [
      order.brokerOrderId,
      order.symbol,
      order.side,
      order.orderType,
      order.timeInForce,
      order.quantityAtoms ?? absent,
      order.notionalMicros ?? absent,
      order.limitPriceMicros ?? absent,
      order.stopPriceMicros ?? absent,
      order.parentBrokerOrderId ?? absent,
    ].join(':')
    const content = pushCompared(
      discrepancies,
      compareValue(
        snapshot.accountId,
        DiscrepancyKind.Order,
        `${intent.clientOrderId}:content`,
        expectedOrder,
        observedOrder,
      ),
    )
    if (Result.isFailure(content)) return content
  }
  if (intent.state !== IntentState.Acknowledged) {
    const expectedLifecycle = intent.terminalOutcome ?? openOrder
    const observedLifecycle = terminalOutcome(order.status) ?? openOrder
    if (expectedLifecycle !== observedLifecycle) {
      return pushCompared(
        discrepancies,
        compareValue(
          snapshot.accountId,
          DiscrepancyKind.Order,
          `${intent.clientOrderId}:lifecycle`,
          expectedLifecycle,
          observedLifecycle,
        ),
      )
    }
  }
  return Result.succeed(undefined)
}

const compareExpectedIntent = (
  snapshot: ReconciliationSnapshot,
  ordersByClient: ReadonlyMap<string, Order>,
  intent: IntentExpectation,
  discrepancies: DiscrepancyInput[],
): ReconciliationDecision<void> => {
  if (intent.expectsBrokerOrder && !ordersByClient.has(intent.clientOrderId)) {
    const identity = brokerOrderIdentity(intent)
    if (Result.isFailure(identity)) return Result.fail(identity.failure)
    const presence = pushCompared(
      discrepancies,
      compareValue(
        snapshot.accountId,
        DiscrepancyKind.Order,
        `${intent.clientOrderId}:presence`,
        identity.success,
        absent,
      ),
    )
    if (Result.isFailure(presence)) return presence
  }
  if (intent.unknownSince !== undefined && !hasActiveSubmitLease(intent, snapshot.reconciledAt)) {
    return pushCompared(
      discrepancies,
      compareValue(
        snapshot.accountId,
        DiscrepancyKind.Mutation,
        intent.intentId,
        expectedResolution,
        `UNKNOWN:${intent.unknownSince}`,
      ),
    )
  }
  return Result.succeed(undefined)
}

const MAX_COMPARISON_CACHE_ENTRIES = 32

interface CachedIntentSnapshot {
  readonly intentId: string
  readonly clientOrderId: string
  readonly symbol: string
  readonly side: IntentExpectation['side']
  readonly submittedOrderType: IntentExpectation['submittedOrderType']
  readonly timeInForce: IntentExpectation['timeInForce']
  readonly submittedQuantityAtoms: string | undefined
  readonly submittedNotionalMicros: string | undefined
  readonly submittedLimitPriceMicros: string | undefined
  readonly submittedStopPriceMicros: string | undefined
  readonly parentBrokerOrderId: string | undefined
  readonly state: IntentState
  readonly terminalOutcome: TerminalOutcome | undefined
  readonly expectsBrokerOrder: boolean
  readonly brokerOrderId: string | undefined
  readonly unknownSince: string | undefined
  readonly submitLeaseExpiresAt: string | undefined
  readonly submitLeaseActive: boolean
}

interface CachedOrderCompareSnapshot {
  readonly frozenRef: Order | undefined
  readonly brokerOrderId: string
  readonly clientOrderId: string
  readonly symbol: string
  readonly side: Order['side']
  readonly orderType: Order['orderType']
  readonly timeInForce: Order['timeInForce']
  readonly quantityAtoms: string | undefined
  readonly notionalMicros: string | undefined
  readonly limitPriceMicros: string | undefined
  readonly stopPriceMicros: string | undefined
  readonly parentBrokerOrderId: string | undefined
  readonly status: OrderStatus
}

interface CachedOrderComparison {
  readonly hasSubmitLease: boolean
  readonly frozenIntents: readonly IntentExpectation[] | undefined
  readonly intents: readonly CachedIntentSnapshot[]
  readonly orders: readonly CachedOrderCompareSnapshot[]
  readonly discrepancies: readonly DiscrepancyInput[]
}

const orderComparisonCache = createBoundedLruMap<string, CachedOrderComparison>(MAX_COMPARISON_CACHE_ENTRIES)

const isPlainArray = (value: readonly unknown[]): boolean => Array.isArray(value) && !types.isProxy(value)

const isDeeplyFrozenFlatRecords = <A extends object>(items: readonly A[]): boolean => {
  if (!Object.isFrozen(items) || !isPlainArray(items)) return false
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined || !Object.isFrozen(item) || types.isProxy(item)) return false
  }
  return true
}

const intentMatchesSnapshot = (
  intent: IntentExpectation,
  cached: CachedIntentSnapshot,
  reconciledAt: string,
): boolean =>
  intent.intentId === cached.intentId &&
  intent.clientOrderId === cached.clientOrderId &&
  intent.symbol === cached.symbol &&
  intent.side === cached.side &&
  intent.submittedOrderType === cached.submittedOrderType &&
  intent.timeInForce === cached.timeInForce &&
  intent.submittedQuantityAtoms === cached.submittedQuantityAtoms &&
  intent.submittedNotionalMicros === cached.submittedNotionalMicros &&
  intent.submittedLimitPriceMicros === cached.submittedLimitPriceMicros &&
  intent.submittedStopPriceMicros === cached.submittedStopPriceMicros &&
  intent.parentBrokerOrderId === cached.parentBrokerOrderId &&
  intent.state === cached.state &&
  intent.terminalOutcome === cached.terminalOutcome &&
  intent.expectsBrokerOrder === cached.expectsBrokerOrder &&
  intent.brokerOrderId === cached.brokerOrderId &&
  intent.unknownSince === cached.unknownSince &&
  intent.submitLeaseExpiresAt === cached.submitLeaseExpiresAt &&
  hasActiveSubmitLease(intent, reconciledAt) === cached.submitLeaseActive

const orderMatchesCompareSnapshot = (order: Order, cached: CachedOrderCompareSnapshot): boolean =>
  (cached.frozenRef !== undefined && order === cached.frozenRef) ||
  (order.brokerOrderId === cached.brokerOrderId &&
    order.clientOrderId === cached.clientOrderId &&
    order.symbol === cached.symbol &&
    order.side === cached.side &&
    order.orderType === cached.orderType &&
    order.timeInForce === cached.timeInForce &&
    order.quantityAtoms === cached.quantityAtoms &&
    order.notionalMicros === cached.notionalMicros &&
    order.limitPriceMicros === cached.limitPriceMicros &&
    order.stopPriceMicros === cached.stopPriceMicros &&
    order.parentBrokerOrderId === cached.parentBrokerOrderId &&
    order.status === cached.status)

const orderComparisonCacheMatches = (snapshot: ReconciliationSnapshot, cached: CachedOrderComparison): boolean => {
  if (!isPlainArray(snapshot.intents) || !isPlainArray(snapshot.orders)) return false
  if (snapshot.orders.length !== cached.orders.length) return false
  if (cached.hasSubmitLease || cached.frozenIntents === undefined || snapshot.intents !== cached.frozenIntents) {
    if (snapshot.intents.length !== cached.intents.length) return false
    for (let index = 0; index < snapshot.intents.length; index += 1) {
      if (!intentMatchesSnapshot(snapshot.intents[index]!, cached.intents[index]!, snapshot.reconciledAt)) return false
    }
  }
  for (let index = 0; index < snapshot.orders.length; index += 1) {
    if (!orderMatchesCompareSnapshot(snapshot.orders[index]!, cached.orders[index]!)) return false
  }
  return true
}

const freezeDiscrepancies = (discrepancies: readonly DiscrepancyInput[]): readonly DiscrepancyInput[] =>
  Object.freeze(discrepancies.map((item) => Object.freeze({ ...item })))

export const compareOrders = (
  snapshot: ReconciliationSnapshot,
): ReconciliationDecision<readonly DiscrepancyInput[]> => {
  const cached = orderComparisonCache.get(snapshot.accountId)
  if (cached !== undefined && orderComparisonCacheMatches(snapshot, cached)) {
    return Result.succeed(cached.discrepancies)
  }

  const intents = indexUniqueMap(snapshot.intents, (intent) => intent.clientOrderId, 'intent-client-order')
  if (Result.isFailure(intents)) return Result.fail(intents.failure)
  const ordersByClient = indexUniqueMap(snapshot.orders, (order) => order.clientOrderId, 'broker-client-order')
  if (Result.isFailure(ordersByClient)) return Result.fail(ordersByClient.failure)
  const brokerOrders = indexUniqueMap(snapshot.orders, (order) => order.brokerOrderId, 'broker-order')
  if (Result.isFailure(brokerOrders)) return Result.fail(brokerOrders.failure)
  for (const intent of snapshot.intents) {
    const valid = validateIntent(intent)
    if (Result.isFailure(valid)) return Result.fail(valid.failure)
  }
  const discrepancies: DiscrepancyInput[] = []
  for (const order of snapshot.orders) {
    const compared = compareObservedOrder(snapshot, intents.success, order, discrepancies)
    if (Result.isFailure(compared)) return Result.fail(compared.failure)
  }
  for (const intent of snapshot.intents) {
    const compared = compareExpectedIntent(snapshot, ordersByClient.success, intent, discrepancies)
    if (Result.isFailure(compared)) return Result.fail(compared.failure)
  }
  const frozenDiscrepancies = freezeDiscrepancies(discrepancies)
  if (isPlainArray(snapshot.intents) && isPlainArray(snapshot.orders)) {
    const hasSubmitLease = snapshot.intents.some((intent) => intent.submitLeaseExpiresAt !== undefined)
    orderComparisonCache.set(snapshot.accountId, {
      hasSubmitLease,
      frozenIntents: !hasSubmitLease && isDeeplyFrozenFlatRecords(snapshot.intents) ? snapshot.intents : undefined,
      intents: snapshot.intents.map((intent) => ({
        intentId: intent.intentId,
        clientOrderId: intent.clientOrderId,
        symbol: intent.symbol,
        side: intent.side,
        submittedOrderType: intent.submittedOrderType,
        timeInForce: intent.timeInForce,
        submittedQuantityAtoms: intent.submittedQuantityAtoms,
        submittedNotionalMicros: intent.submittedNotionalMicros,
        submittedLimitPriceMicros: intent.submittedLimitPriceMicros,
        submittedStopPriceMicros: intent.submittedStopPriceMicros,
        parentBrokerOrderId: intent.parentBrokerOrderId,
        state: intent.state,
        terminalOutcome: intent.terminalOutcome,
        expectsBrokerOrder: intent.expectsBrokerOrder,
        brokerOrderId: intent.brokerOrderId,
        unknownSince: intent.unknownSince,
        submitLeaseExpiresAt: intent.submitLeaseExpiresAt,
        submitLeaseActive: hasActiveSubmitLease(intent, snapshot.reconciledAt),
      })),
      orders: snapshot.orders.map((order) => ({
        frozenRef: Object.isFrozen(order) && !types.isProxy(order) ? order : undefined,
        brokerOrderId: order.brokerOrderId,
        clientOrderId: order.clientOrderId,
        symbol: order.symbol,
        side: order.side,
        orderType: order.orderType,
        timeInForce: order.timeInForce,
        quantityAtoms: order.quantityAtoms,
        notionalMicros: order.notionalMicros,
        limitPriceMicros: order.limitPriceMicros,
        stopPriceMicros: order.stopPriceMicros,
        parentBrokerOrderId: order.parentBrokerOrderId,
        status: order.status,
      })),
      discrepancies: frozenDiscrepancies,
    })
  }
  return Result.succeed(frozenDiscrepancies)
}

const fillQuantities = (fills: readonly Fill[]): ReconciliationDecision<ReadonlyMap<string, bigint>> => {
  const totals = new Map<string, bigint>()
  for (const fill of fills) {
    const quantity = integer('fill-quantity', fill.fillId, fill.quantityAtoms)
    if (Result.isFailure(quantity)) return Result.fail(quantity.failure)
    totals.set(fill.brokerOrderId, (totals.get(fill.brokerOrderId) ?? 0n) + quantity.success)
  }
  return Result.succeed(totals)
}

const compareObservedFill = (
  snapshot: ReconciliationSnapshot,
  durable: ReadonlyMap<string, DurableFill>,
  fill: Fill,
  discrepancies: DiscrepancyInput[],
): ReconciliationDecision<void> => {
  const stored = durable.get(fill.fillId)
  if (stored === undefined) {
    return pushCompared(
      discrepancies,
      compareValue(snapshot.accountId, DiscrepancyKind.Fill, fill.fillId, 'durable', absent),
    )
  }
  if (stored.brokerOrderId !== fill.brokerOrderId) {
    const orderDiff = pushCompared(
      discrepancies,
      compareValue(snapshot.accountId, DiscrepancyKind.Fill, fill.fillId, stored.brokerOrderId, fill.brokerOrderId),
    )
    if (Result.isFailure(orderDiff)) return orderDiff
  }
  if (!stored.accounted) {
    return pushCompared(
      discrepancies,
      compareValue(snapshot.accountId, DiscrepancyKind.Accounting, fill.fillId, 'POSTED', 'MISSING'),
    )
  }
  return Result.succeed(undefined)
}

const compareOrderFillQuantity = (
  snapshot: ReconciliationSnapshot,
  filledByOrder: ReadonlyMap<string, bigint>,
  order: Order,
  discrepancies: DiscrepancyInput[],
): ReconciliationDecision<void> => {
  const expected = integer('order-filled-quantity', order.brokerOrderId, order.filledQuantityAtoms)
  if (Result.isFailure(expected)) return Result.fail(expected.failure)
  const observed = filledByOrder.get(order.brokerOrderId) ?? 0n
  if (expected.success === observed) return Result.succeed(undefined)
  return pushCompared(
    discrepancies,
    compareValue(
      snapshot.accountId,
      DiscrepancyKind.Fill,
      `${order.brokerOrderId}:quantity`,
      expected.success.toString(),
      observed.toString(),
    ),
  )
}

interface CachedFillSnapshot {
  readonly frozenRef: Fill | undefined
  readonly fillId: string
  readonly brokerOrderId: string
  readonly quantityAtoms: string
}

interface CachedDurableFillSnapshot {
  readonly fillId: string
  readonly brokerOrderId: string
  readonly accounted: boolean
}

interface CachedOrderFillQtySnapshot {
  readonly frozenRef: Order | undefined
  readonly brokerOrderId: string
  readonly filledQuantityAtoms: string
}

interface CachedFillComparison {
  readonly fills: readonly CachedFillSnapshot[]
  readonly frozenDurableFills: readonly DurableFill[] | undefined
  readonly durableFills: readonly CachedDurableFillSnapshot[]
  readonly orders: readonly CachedOrderFillQtySnapshot[]
  readonly discrepancies: readonly DiscrepancyInput[]
}

const fillComparisonCache = createBoundedLruMap<string, CachedFillComparison>(MAX_COMPARISON_CACHE_ENTRIES)

const fillComparisonCacheMatches = (snapshot: ReconciliationSnapshot, cached: CachedFillComparison): boolean => {
  if (!isPlainArray(snapshot.fills) || !isPlainArray(snapshot.durableFills) || !isPlainArray(snapshot.orders))
    return false
  if (snapshot.fills.length !== cached.fills.length || snapshot.orders.length !== cached.orders.length) return false
  if (cached.frozenDurableFills === undefined || snapshot.durableFills !== cached.frozenDurableFills) {
    if (snapshot.durableFills.length !== cached.durableFills.length) return false
    for (let index = 0; index < snapshot.durableFills.length; index += 1) {
      const current = snapshot.durableFills[index]!
      const prior = cached.durableFills[index]!
      if (
        current.fillId !== prior.fillId ||
        current.brokerOrderId !== prior.brokerOrderId ||
        current.accounted !== prior.accounted
      )
        return false
    }
  }
  for (let index = 0; index < snapshot.fills.length; index += 1) {
    const current = snapshot.fills[index]!
    const prior = cached.fills[index]!
    if (prior.frozenRef !== undefined && current === prior.frozenRef) continue
    if (
      current.fillId !== prior.fillId ||
      current.brokerOrderId !== prior.brokerOrderId ||
      current.quantityAtoms !== prior.quantityAtoms
    )
      return false
  }
  for (let index = 0; index < snapshot.orders.length; index += 1) {
    const current = snapshot.orders[index]!
    const prior = cached.orders[index]!
    if (prior.frozenRef !== undefined && current === prior.frozenRef) continue
    if (current.brokerOrderId !== prior.brokerOrderId || current.filledQuantityAtoms !== prior.filledQuantityAtoms)
      return false
  }
  return true
}

export const compareFills = (snapshot: ReconciliationSnapshot): ReconciliationDecision<readonly DiscrepancyInput[]> => {
  const cached = fillComparisonCache.get(snapshot.accountId)
  if (cached !== undefined && fillComparisonCacheMatches(snapshot, cached)) {
    return Result.succeed(cached.discrepancies)
  }

  const observed = indexUniqueMap(snapshot.fills, (fill) => fill.fillId, 'broker-fill')
  if (Result.isFailure(observed)) return Result.fail(observed.failure)
  const durable = indexUniqueMap(snapshot.durableFills, (fill) => fill.fillId, 'durable-fill')
  if (Result.isFailure(durable)) return Result.fail(durable.failure)
  const filledByOrder = fillQuantities(snapshot.fills)
  if (Result.isFailure(filledByOrder)) return Result.fail(filledByOrder.failure)
  const discrepancies: DiscrepancyInput[] = []
  for (const fill of snapshot.fills) {
    const compared = compareObservedFill(snapshot, durable.success, fill, discrepancies)
    if (Result.isFailure(compared)) return Result.fail(compared.failure)
  }
  for (const fill of snapshot.durableFills) {
    if (!observed.success.has(fill.fillId)) {
      const compared = pushCompared(
        discrepancies,
        compareValue(snapshot.accountId, DiscrepancyKind.Fill, fill.fillId, 'broker', absent),
      )
      if (Result.isFailure(compared)) return Result.fail(compared.failure)
    }
  }
  for (const order of snapshot.orders) {
    const compared = compareOrderFillQuantity(snapshot, filledByOrder.success, order, discrepancies)
    if (Result.isFailure(compared)) return Result.fail(compared.failure)
  }
  const frozenDiscrepancies = freezeDiscrepancies(discrepancies)
  if (isPlainArray(snapshot.fills) && isPlainArray(snapshot.durableFills) && isPlainArray(snapshot.orders)) {
    fillComparisonCache.set(snapshot.accountId, {
      fills: snapshot.fills.map((fill) => ({
        frozenRef: Object.isFrozen(fill) && !types.isProxy(fill) ? fill : undefined,
        fillId: fill.fillId,
        brokerOrderId: fill.brokerOrderId,
        quantityAtoms: fill.quantityAtoms,
      })),
      frozenDurableFills: isDeeplyFrozenFlatRecords(snapshot.durableFills) ? snapshot.durableFills : undefined,
      durableFills: snapshot.durableFills.map((fill) => ({
        fillId: fill.fillId,
        brokerOrderId: fill.brokerOrderId,
        accounted: fill.accounted,
      })),
      orders: snapshot.orders.map((order) => ({
        frozenRef: Object.isFrozen(order) && !types.isProxy(order) ? order : undefined,
        brokerOrderId: order.brokerOrderId,
        filledQuantityAtoms: order.filledQuantityAtoms,
      })),
      discrepancies: frozenDiscrepancies,
    })
  }
  return Result.succeed(frozenDiscrepancies)
}
