import { isDeepStrictEqual } from 'node:util'
import { Effect, Result } from 'effect'

import type { FillActivity, Order as BrokerOrder } from '../broker/alpaca/model'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import {
  accountObservation,
  fillObservation,
  orderObservation,
  positionSnapshot,
  type PositionSnapshotInput,
} from '../broker/observations'
import type { ReconciliationPersistence } from '../db/execution-store/contract'
import type { IntentBinding } from '../db/intent-bindings'
import {
  compareText,
  mapObservationFailure,
  normalizeTimestamp,
  snapshotFailure,
  validationFailure,
  type AccountEventInput,
  type NormalizedBrokerSnapshot,
  type Observed,
  type OrderEventInput,
  type ReconciliationError,
  type ReconciledProtectionGroup,
  type StableBrokerSnapshot,
} from './broker-reconciler-model'

const indexBindings = (
  bindings: readonly IntentBinding[],
): Result.Result<ReadonlyMap<string, string>, ReconciliationError> => {
  const intentByClient = new Map<string, string>()
  for (const binding of bindings) {
    if (intentByClient.has(binding.clientOrderId)) {
      return Result.fail(
        validationFailure('DuplicateIntentClientOrderId', `duplicate intent client order ID ${binding.clientOrderId}`),
      )
    }
    intentByClient.set(binding.clientOrderId, binding.intentId)
  }
  return Result.succeed(intentByClient)
}

interface OrderNormalizationState {
  readonly orderById: ReadonlyMap<string, BrokerOrder>
  readonly events: readonly OrderEventInput[]
}

const normalizeOrders = (
  rows: readonly Observed<BrokerOrder>[],
  intentByClient: ReadonlyMap<string, string>,
): Result.Result<OrderNormalizationState, ReconciliationError> => {
  const orderById = new Map<string, BrokerOrder>()
  const clientOrderIds = new Set<string>()
  const events: OrderEventInput[] = []
  for (const observed of rows) {
    if (clientOrderIds.has(observed.value.clientOrderId)) {
      return Result.fail(
        validationFailure(
          'DuplicateBrokerClientOrderId',
          `duplicate broker client order ID ${observed.value.clientOrderId}`,
        ),
      )
    }
    const normalized = mapObservationFailure(
      'order',
      observed.value.brokerOrderId,
      orderObservation(observed.value, observed.evidence, intentByClient.get(observed.value.clientOrderId)),
    )
    if (Result.isFailure(normalized)) return Result.fail(normalized.failure)
    if (normalized.success._tag !== 'Order') {
      return Result.fail(validationFailure('UnexpectedOrderEvent', 'normalized order event is not an order'))
    }
    orderById.set(observed.value.brokerOrderId, observed.value)
    clientOrderIds.add(observed.value.clientOrderId)
    events.push(normalized.success)
  }
  return Result.succeed({ orderById, events })
}

const normalizeFills = (
  fills: readonly Observed<FillActivity>[],
  orders: OrderNormalizationState,
  intentByClient: ReadonlyMap<string, string>,
) => {
  const timestamped: { readonly observed: Observed<FillActivity>; readonly timestamp: string }[] = []
  for (const observed of fills) {
    const timestamp = normalizeTimestamp('fill-ordering', observed.value.activityId, observed.value.transactionTime)
    if (Result.isFailure(timestamp)) return Result.fail(timestamp.failure)
    timestamped.push({ observed, timestamp: timestamp.success })
  }
  timestamped.sort((left, right) => {
    const byTime = compareText(left.timestamp, right.timestamp)
    return byTime === 0 ? compareText(left.observed.value.activityId, right.observed.value.activityId) : byTime
  })
  const events = []
  for (const { observed } of timestamped) {
    const order = orders.orderById.get(observed.value.brokerOrderId)
    if (order === undefined) {
      return Result.fail(
        validationFailure('FillOrderMissing', `Alpaca fill ${observed.value.activityId} references a missing order`),
      )
    }
    const intentId = intentByClient.get(order.clientOrderId)
    const normalized = mapObservationFailure(
      'fill',
      observed.value.activityId,
      fillObservation(observed.value, order, observed.evidence, intentId === undefined ? {} : { intentId }),
    )
    if (Result.isFailure(normalized)) return Result.fail(normalized.failure)
    events.push(normalized.success)
  }
  return Result.succeed(events)
}

const normalizeAccount = (
  account: StableBrokerSnapshot['account'],
): Result.Result<AccountEventInput, ReconciliationError> => {
  const normalized = mapObservationFailure('account', account.value.id, accountObservation(account))
  if (Result.isFailure(normalized)) return Result.fail(normalized.failure)
  return normalized.success._tag === 'Account'
    ? Result.succeed(normalized.success)
    : Result.fail(validationFailure('UnexpectedAccountEvent', 'normalized account event is not an account'))
}

const normalizePositions = (
  accountId: string,
  positions: StableBrokerSnapshot['positions'],
): Result.Result<PositionSnapshotInput, ReconciliationError> =>
  mapObservationFailure('positions', accountId, positionSnapshot(accountId, positions))

const sameProtectionChild = (nested: BrokerOrder, standalone: BrokerOrder): boolean => {
  const { observedAt: _nestedRead, parentBrokerOrderId: parent, ...nestedContent } = nested
  const { observedAt: _standaloneRead, parentBrokerOrderId: claimedParent, ...standaloneContent } = standalone
  return (
    (claimedParent === undefined || claimedParent === parent) && isDeepStrictEqual(nestedContent, standaloneContent)
  )
}

export const normalizeSnapshot = (
  snapshot: StableBrokerSnapshot,
  bindings: readonly IntentBinding[],
): Result.Result<NormalizedBrokerSnapshot, ReconciliationError> =>
  Result.gen(function* () {
    const expandedBindings = [...bindings]
    const bindingByClient = new Map<string, IntentBinding>()
    for (const binding of bindings) {
      // Preserve the first binding and defer duplicate validation until after protection verification.
      if (!bindingByClient.has(binding.clientOrderId)) bindingByClient.set(binding.clientOrderId, binding)
    }
    const rows: Observed<BrokerOrder>[] = []
    const protectionGroups: ReconciledProtectionGroup[] = []
    const verifiedChildren = new Map<string, BrokerOrder>()
    for (const observed of snapshot.history.orders.rows) {
      rows.push(observed)
      const parent = observed.value
      if (parent.legs === undefined) continue
      const binding = bindingByClient.get(parent.clientOrderId)
      if (binding?.protection === undefined || binding.symbol === undefined || binding.quantityAtoms === undefined)
        return yield* Result.fail(
          validationFailure('UnexpectedOrderEvent', 'broker children have no immutable strategy protection intent'),
        )
      const children = verifyProtectionGroup(parent, {
        symbol: binding.symbol,
        quantityAtoms: binding.quantityAtoms,
        protection: binding.protection,
      })
      if (Result.isFailure(children))
        return yield* Result.fail(validationFailure('UnexpectedOrderEvent', children.failure))
      protectionGroups.push({
        intentId: binding.intentId,
        symbol: binding.symbol,
        quantityAtoms: binding.quantityAtoms,
        protection: binding.protection,
        parent: observed,
      })
      for (const child of children.success) {
        if (verifiedChildren.has(child.brokerOrderId))
          return yield* Result.fail(
            validationFailure('UnexpectedOrderEvent', 'broker child belongs to multiple protection groups'),
          )
        verifiedChildren.set(child.brokerOrderId, child)
        expandedBindings.push({ intentId: binding.intentId, clientOrderId: child.clientOrderId })
        rows.push({ value: child, evidence: observed.evidence })
      }
    }
    const intentByClient = yield* indexBindings(expandedBindings)
    const standaloneIds = new Set<string>()
    const aliases = new Set<Observed<BrokerOrder>>()
    for (const observed of snapshot.history.orders.rows) {
      const order = observed.value
      if (standaloneIds.has(order.brokerOrderId))
        return yield* Result.fail(validationFailure('UnexpectedOrderEvent', 'duplicate top-level broker order ID'))
      standaloneIds.add(order.brokerOrderId)
      const child = verifiedChildren.get(order.brokerOrderId)
      if (child === undefined) continue
      if (!sameProtectionChild(child, order))
        return yield* Result.fail(validationFailure('UnexpectedOrderEvent', 'conflicting standalone protection child'))
      aliases.add(observed)
    }
    const orders = yield* normalizeOrders(
      rows.filter((observed) => !aliases.has(observed)),
      intentByClient,
    )
    const fillEvents = yield* normalizeFills(snapshot.history.fills, orders, intentByClient)
    const account = yield* normalizeAccount(snapshot.account)
    const positions = yield* normalizePositions(snapshot.account.value.id, snapshot.positions)
    return {
      account,
      cashReportingQuantumMicros: snapshot.account.value.cashReportingQuantumMicros,
      positions,
      orderEvents: orders.events,
      protectionGroups,
      fillEvents,
      fees: snapshot.history.fees,
    }
  })

export const decideAccountBaseline = (hasAccountBaseline: boolean): Result.Result<void, ReconciliationError> =>
  hasAccountBaseline
    ? Result.succeed(undefined)
    : Result.fail(
        snapshotFailure(
          'AccountBaselineMissing',
          'broker account has fill history before Bayn established an opening cash baseline',
        ),
      )

export const prepareNormalizedSnapshot = (store: ReconciliationPersistence, snapshot: StableBrokerSnapshot) =>
  Effect.gen(function* () {
    const bindings = yield* store.reconciliation.bindings(snapshot.account.value.id)
    if (snapshot.history.fills.length > 0 || snapshot.history.fees.length > 0) {
      const hasAccountBaseline = yield* store.valuation.hasAccountBaseline(snapshot.account.value.id)
      yield* Effect.fromResult(decideAccountBaseline(hasAccountBaseline))
    }
    return yield* Effect.fromResult(normalizeSnapshot(snapshot, bindings))
  })
