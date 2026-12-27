import { Result } from 'effect'

import {
  DiscrepancyKind,
  IntentState,
  OrderStatus,
  TerminalOutcome,
  type Fill,
  type Order,
} from '../execution/contracts'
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
  if (intent.unknownSince !== undefined) {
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

export const compareOrders = (
  snapshot: ReconciliationSnapshot,
): ReconciliationDecision<readonly DiscrepancyInput[]> => {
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
  return Result.succeed(discrepancies)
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

export const compareFills = (snapshot: ReconciliationSnapshot): ReconciliationDecision<readonly DiscrepancyInput[]> => {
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
  return Result.succeed(discrepancies)
}
