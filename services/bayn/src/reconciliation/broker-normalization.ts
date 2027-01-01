import { isDeepStrictEqual } from 'node:util'
import { Effect, Result } from 'effect'

import { reconcileBe30 } from '../execution/be30-reconciliation'
import { type FillActivity, type Order as BrokerOrder } from '../broker/alpaca/model'
import { alpacaOrderStatusToContract } from '../broker/alpaca/wire-adapters'
import { OrderStatus } from '../execution/contracts'
import { freezeMaterialization } from '../immutable-evidence'
import { isVerifiedImmutableBrokerSnapshot } from '../broker/alpaca/observed-snapshot'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import {
  accountObservation,
  fillObservation,
  orderObservation,
  positionSnapshot,
  type FillEventInput,
  type PositionSnapshotInput,
} from '../broker/observations'
import type { ReconciliationPersistence } from '../db/execution-store/contract'
import type { IntentBinding } from '../db/intent-bindings'
import { canonicalJsonV1Result } from '../hash'
import { isUtcInstant } from '../schemas'
import { registerFrozenOrderCanonicalJson } from './broker-model'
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

const maxCachedUtcInstants = 1_024
const maxCachedNormalizedObservations = 32_768
const validUtcInstants = new Set<string>()

const isValidUtcInstant = (value: string): boolean => {
  if (validUtcInstants.has(value)) return true
  if (!isUtcInstant(value)) return false
  if (validUtcInstants.size >= maxCachedUtcInstants) validUtcInstants.clear()
  validUtcInstants.add(value)
  return true
}

const splitOrderCanonicalJson = (
  order: OrderEventInput['order'],
): { readonly prefix: string; readonly suffix: string } | undefined => {
  const encoded = canonicalJsonV1Result(order)
  if (Result.isFailure(encoded)) return undefined
  const token = `"observedAt":"${order.observedAt}"`
  const index = encoded.success.indexOf(token)
  if (index === -1 || encoded.success.indexOf(token, index + 1) !== -1) return undefined
  return {
    prefix: encoded.success.slice(0, index + 14),
    suffix: encoded.success.slice(index + token.length - 1),
  }
}

interface CachedOrderObservation {
  readonly accountId: BrokerOrder['accountId']
  readonly brokerOrderId: BrokerOrder['brokerOrderId']
  readonly clientOrderId: BrokerOrder['clientOrderId']
  readonly parentBrokerOrderId: BrokerOrder['parentBrokerOrderId']
  readonly intentId: string | undefined
  readonly symbol: BrokerOrder['symbol']
  readonly assetClass: BrokerOrder['assetClass']
  readonly side: BrokerOrder['side']
  readonly orderType: BrokerOrder['orderType']
  readonly timeInForce: BrokerOrder['timeInForce']
  readonly quantityAtoms: BrokerOrder['quantityAtoms']
  readonly notionalMicros: BrokerOrder['notionalMicros']
  readonly filledQuantityAtoms: BrokerOrder['filledQuantityAtoms']
  readonly limitPriceMicros: BrokerOrder['limitPriceMicros']
  readonly stopPriceMicros: BrokerOrder['stopPriceMicros']
  readonly status: BrokerOrder['status']
  readonly extendedHours: BrokerOrder['extendedHours']
  readonly updatedAt: BrokerOrder['updatedAt']
  readonly event: OrderEventInput
  readonly canonicalOrderParts: { readonly prefix: string; readonly suffix: string } | undefined
}

interface CachedFillObservation {
  readonly accountId: FillActivity['accountId']
  readonly activityId: FillActivity['activityId']
  readonly brokerOrderId: FillActivity['brokerOrderId']
  readonly symbol: FillActivity['symbol']
  readonly side: FillActivity['side']
  readonly quantityAtoms: FillActivity['quantityAtoms']
  readonly priceAtoms: FillActivity['priceAtoms']
  readonly transactionTime: FillActivity['transactionTime']
  readonly clientOrderId: BrokerOrder['clientOrderId']
  readonly intentId: string | undefined
  readonly event: FillEventInput
}

// Reconcile polls refresh observedAt on immutable historical orders and fills. Retain only
// strictly validated outputs and verify every semantic input field before reusing a hash/decode.
const normalizedOrderCache = new Map<string, CachedOrderObservation>()
const normalizedFillCache = new Map<string, CachedFillObservation>()

const cacheBounded = <V>(cache: Map<string, V>, key: string, value: V): void => {
  if (cache.size >= maxCachedNormalizedObservations && !cache.has(key)) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

const matchesCachedOrder = (
  cached: CachedOrderObservation,
  order: BrokerOrder,
  intentId: string | undefined,
): boolean =>
  cached.accountId === order.accountId &&
  cached.brokerOrderId === order.brokerOrderId &&
  cached.clientOrderId === order.clientOrderId &&
  cached.parentBrokerOrderId === order.parentBrokerOrderId &&
  cached.intentId === intentId &&
  cached.symbol === order.symbol &&
  cached.assetClass === order.assetClass &&
  cached.side === order.side &&
  cached.orderType === order.orderType &&
  cached.timeInForce === order.timeInForce &&
  cached.quantityAtoms === order.quantityAtoms &&
  cached.notionalMicros === order.notionalMicros &&
  cached.filledQuantityAtoms === order.filledQuantityAtoms &&
  cached.limitPriceMicros === order.limitPriceMicros &&
  cached.stopPriceMicros === order.stopPriceMicros &&
  cached.status === order.status &&
  cached.extendedHours === order.extendedHours &&
  cached.updatedAt === order.updatedAt

const matchesCachedFill = (
  cached: CachedFillObservation,
  activity: FillActivity,
  order: BrokerOrder,
  intentId: string | undefined,
): boolean =>
  activity.accountId === order.accountId &&
  activity.brokerOrderId === order.brokerOrderId &&
  activity.symbol === order.symbol &&
  activity.side === order.side &&
  cached.accountId === activity.accountId &&
  cached.activityId === activity.activityId &&
  cached.brokerOrderId === activity.brokerOrderId &&
  cached.symbol === activity.symbol &&
  cached.side === activity.side &&
  cached.quantityAtoms === activity.quantityAtoms &&
  cached.priceAtoms === activity.priceAtoms &&
  cached.transactionTime === activity.transactionTime &&
  cached.clientOrderId === order.clientOrderId &&
  cached.intentId === intentId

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
  replacements: ReadonlyMap<string, BrokerOrder>,
): Result.Result<OrderNormalizationState, ReconciliationError> => {
  const orderById = new Map<string, BrokerOrder>()
  const clientOrderIds = new Set<string>()
  const events: OrderEventInput[] = []
  for (const observed of rows) {
    const order = observed.value
    if (clientOrderIds.has(order.clientOrderId)) {
      return Result.fail(
        validationFailure('DuplicateBrokerClientOrderId', `duplicate broker client order ID ${order.clientOrderId}`),
      )
    }
    const intentId = intentByClient.get(order.clientOrderId)
    const cached = normalizedOrderCache.get(order.brokerOrderId)
    let event: OrderEventInput
    if (
      cached !== undefined &&
      alpacaOrderStatusToContract(order.status) !== OrderStatus.Replaced &&
      order.observedAt === observed.evidence.observedAt &&
      isValidUtcInstant(observed.evidence.observedAt) &&
      matchesCachedOrder(cached, order, intentId)
    ) {
      const observedAt = observed.evidence.observedAt
      const frozenOrder = Object.freeze({ ...cached.event.order, observedAt })
      if (cached.canonicalOrderParts !== undefined) {
        registerFrozenOrderCanonicalJson(
          frozenOrder,
          `${cached.canonicalOrderParts.prefix}${observedAt}${cached.canonicalOrderParts.suffix}`,
        )
      }
      event = {
        ...cached.event,
        observedAt,
        order: frozenOrder,
      }
    } else {
      const normalized = mapObservationFailure(
        'order',
        order.brokerOrderId,
        orderObservation(order, observed.evidence, intentId, replacements.get(order.brokerOrderId)?.replacedBy),
      )
      if (Result.isFailure(normalized)) return Result.fail(normalized.failure)
      if (normalized.success._tag !== 'Order') {
        return Result.fail(validationFailure('UnexpectedOrderEvent', 'normalized order event is not an order'))
      }
      const frozenOrder = Object.freeze({ ...normalized.success.order })
      const canonicalOrderParts = splitOrderCanonicalJson(frozenOrder)
      if (canonicalOrderParts !== undefined) {
        registerFrozenOrderCanonicalJson(
          frozenOrder,
          `${canonicalOrderParts.prefix}${frozenOrder.observedAt}${canonicalOrderParts.suffix}`,
        )
      }
      event = { ...normalized.success, order: frozenOrder }
      cacheBounded(normalizedOrderCache, order.brokerOrderId, {
        accountId: order.accountId,
        brokerOrderId: order.brokerOrderId,
        clientOrderId: order.clientOrderId,
        parentBrokerOrderId: order.parentBrokerOrderId,
        intentId,
        symbol: order.symbol,
        assetClass: order.assetClass,
        side: order.side,
        orderType: order.orderType,
        timeInForce: order.timeInForce,
        quantityAtoms: order.quantityAtoms,
        notionalMicros: order.notionalMicros,
        filledQuantityAtoms: order.filledQuantityAtoms,
        limitPriceMicros: order.limitPriceMicros,
        stopPriceMicros: order.stopPriceMicros,
        status: order.status,
        extendedHours: order.extendedHours,
        updatedAt: order.updatedAt,
        event: { ...event, order: frozenOrder },
        canonicalOrderParts,
      })
    }
    orderById.set(order.brokerOrderId, order)
    clientOrderIds.add(order.clientOrderId)
    events.push(event)
  }
  return Result.succeed({ orderById, events })
}

const normalizeFills = (
  fills: readonly Observed<FillActivity>[],
  orders: OrderNormalizationState,
  intentByClient: ReadonlyMap<string, string>,
) => {
  const timestamped: {
    readonly observed: Observed<FillActivity>
    readonly timestamp: string
    readonly cached: CachedFillObservation | undefined
  }[] = []
  for (const observed of fills) {
    const cached = normalizedFillCache.get(observed.value.activityId)
    if (cached !== undefined && cached.transactionTime === observed.value.transactionTime) {
      timestamped.push({ observed, timestamp: cached.event.sourceTimestamp, cached })
      continue
    }
    const timestamp = normalizeTimestamp('fill-ordering', observed.value.activityId, observed.value.transactionTime)
    if (Result.isFailure(timestamp)) return Result.fail(timestamp.failure)
    timestamped.push({ observed, timestamp: timestamp.success, cached })
  }
  timestamped.sort((left, right) => {
    const byTime = compareText(left.timestamp, right.timestamp)
    return byTime === 0 ? compareText(left.observed.value.activityId, right.observed.value.activityId) : byTime
  })
  const events: FillEventInput[] = []
  for (const { observed, cached } of timestamped) {
    const activity = observed.value
    const order = orders.orderById.get(activity.brokerOrderId)
    if (order === undefined) {
      return Result.fail(
        validationFailure('FillOrderMissing', `Alpaca fill ${activity.activityId} references a missing order`),
      )
    }
    const intentId = intentByClient.get(order.clientOrderId)
    if (
      cached !== undefined &&
      isValidUtcInstant(observed.evidence.observedAt) &&
      matchesCachedFill(cached, activity, order, intentId)
    ) {
      events.push({
        ...cached.event,
        observedAt: observed.evidence.observedAt,
        fill: { ...cached.event.fill },
      })
      continue
    }
    const normalized = mapObservationFailure(
      'fill',
      activity.activityId,
      fillObservation(activity, order, observed.evidence, intentId === undefined ? {} : { intentId }),
    )
    if (Result.isFailure(normalized)) return Result.fail(normalized.failure)
    const event = normalized.success
    cacheBounded(normalizedFillCache, activity.activityId, {
      accountId: activity.accountId,
      activityId: activity.activityId,
      brokerOrderId: activity.brokerOrderId,
      symbol: activity.symbol,
      side: activity.side,
      quantityAtoms: activity.quantityAtoms,
      priceAtoms: activity.priceAtoms,
      transactionTime: activity.transactionTime,
      clientOrderId: order.clientOrderId,
      intentId,
      event: { ...event, fill: { ...event.fill } },
    })
    events.push(event)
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

const optionalProtectionChildKeys = [
  'updatedAt',
  'submittedAt',
  'filledAt',
  'expiredAt',
  'canceledAt',
  'failedAt',
  'replacedAt',
  'replacedBy',
  'replaces',
  'quantityAtoms',
  'notionalMicros',
  'filledAveragePriceMicros',
  'limitPriceMicros',
  'stopPriceMicros',
  'trailPercentMicros',
  'trailPriceMicros',
  'highWaterMarkMicros',
] as const

const countKeysExcludingReadAndParent = (order: BrokerOrder): number => {
  let count = 0
  for (const key in order) {
    if (key !== 'observedAt' && key !== 'parentBrokerOrderId' && Object.hasOwn(order, key)) count++
  }
  return count
}

const sameProtectionChild = (nested: BrokerOrder, standalone: BrokerOrder): boolean => {
  if (standalone.parentBrokerOrderId !== undefined && standalone.parentBrokerOrderId !== nested.parentBrokerOrderId) {
    return false
  }
  if (
    nested.legs !== undefined ||
    standalone.legs !== undefined ||
    Object.getOwnPropertySymbols(nested).length !== 0 ||
    Object.getOwnPropertySymbols(standalone).length !== 0
  ) {
    const { observedAt: _nestedRead, parentBrokerOrderId: _parent, ...nestedContent } = nested
    const { observedAt: _standaloneRead, parentBrokerOrderId: _claimedParent, ...standaloneContent } = standalone
    return isDeepStrictEqual(nestedContent, standaloneContent)
  }
  if (
    nested.accountId !== standalone.accountId ||
    nested.brokerOrderId !== standalone.brokerOrderId ||
    nested.clientOrderId !== standalone.clientOrderId ||
    nested.createdAt !== standalone.createdAt ||
    nested.updatedAt !== standalone.updatedAt ||
    nested.submittedAt !== standalone.submittedAt ||
    nested.filledAt !== standalone.filledAt ||
    nested.expiredAt !== standalone.expiredAt ||
    nested.canceledAt !== standalone.canceledAt ||
    nested.failedAt !== standalone.failedAt ||
    nested.replacedAt !== standalone.replacedAt ||
    nested.replacedBy !== standalone.replacedBy ||
    nested.replaces !== standalone.replaces ||
    nested.assetId !== standalone.assetId ||
    nested.symbol !== standalone.symbol ||
    nested.assetClass !== standalone.assetClass ||
    nested.quantityAtoms !== standalone.quantityAtoms ||
    nested.notionalMicros !== standalone.notionalMicros ||
    nested.filledQuantityAtoms !== standalone.filledQuantityAtoms ||
    nested.filledAveragePriceMicros !== standalone.filledAveragePriceMicros ||
    nested.orderClass !== standalone.orderClass ||
    nested.orderType !== standalone.orderType ||
    nested.side !== standalone.side ||
    nested.timeInForce !== standalone.timeInForce ||
    nested.limitPriceMicros !== standalone.limitPriceMicros ||
    nested.stopPriceMicros !== standalone.stopPriceMicros ||
    nested.status !== standalone.status ||
    nested.extendedHours !== standalone.extendedHours ||
    nested.trailPercentMicros !== standalone.trailPercentMicros ||
    nested.trailPriceMicros !== standalone.trailPriceMicros ||
    nested.highWaterMarkMicros !== standalone.highWaterMarkMicros
  ) {
    return false
  }
  // Verify exact own-property presence (distinguishing absent optional keys from explicit undefined or extra keys).
  let expectedCount = 14
  for (let index = 0; index < optionalProtectionChildKeys.length; index++) {
    const key = optionalProtectionChildKeys[index]
    if (key === undefined) continue
    const inNested = Object.hasOwn(nested, key)
    if (inNested !== Object.hasOwn(standalone, key)) return false
    if (inNested) expectedCount++
  }
  if (
    countKeysExcludingReadAndParent(nested) === expectedCount &&
    countKeysExcludingReadAndParent(standalone) === expectedCount
  ) {
    return true
  }
  const { observedAt: _nestedRead, parentBrokerOrderId: _parent, ...nestedContent } = nested
  const { observedAt: _standaloneRead, parentBrokerOrderId: _claimedParent, ...standaloneContent } = standalone
  return isDeepStrictEqual(nestedContent, standaloneContent)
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
    const replacements = new Map<string, BrokerOrder>()
    const linkedStops = new Map<string, BrokerOrder>()
    for (const observed of snapshot.history.orders.rows) {
      rows.push(observed)
      const parent = observed.value
      if (parent.legs === undefined) continue
      const binding = bindingByClient.get(parent.clientOrderId)
      if (binding?.protection === undefined || binding.symbol === undefined || binding.quantityAtoms === undefined)
        return yield* Result.fail(
          validationFailure('UnexpectedOrderEvent', 'broker children have no immutable strategy protection intent'),
        )
      const expected = { symbol: binding.symbol, quantityAtoms: binding.quantityAtoms, protection: binding.protection }
      const command = binding.be30
      if (command !== undefined && command.intentId !== binding.intentId)
        return yield* Result.fail(validationFailure('UnexpectedOrderEvent', 'BE30 command belongs to another intent'))
      const ratchet =
        command === undefined
          ? undefined
          : yield* reconcileBe30(parent, expected, command, snapshot.history.orders.rows).pipe(
              Result.mapError((message) => validationFailure('UnexpectedOrderEvent', message)),
            )
      if (ratchet !== undefined) {
        const { priorStop, linkedStop } = ratchet
        replacements.set(priorStop.brokerOrderId, priorStop)
        linkedStops.set(linkedStop.brokerOrderId, linkedStop)
        expandedBindings.push({ intentId: binding.intentId, clientOrderId: linkedStop.clientOrderId })
      }
      const children = ratchet === undefined ? verifyProtectionGroup(parent, expected) : Result.succeed(parent.legs)
      if (Result.isFailure(children))
        return yield* Result.fail(validationFailure('UnexpectedOrderEvent', children.failure))
      protectionGroups.push({
        intentId: binding.intentId,
        symbol: binding.symbol,
        quantityAtoms: binding.quantityAtoms,
        protection: binding.protection,
        parent: ratchet === undefined ? observed : { value: ratchet.activeParent, evidence: observed.evidence },
        ...(ratchet?.activeStopEvidence === undefined
          ? {}
          : { childEvidence: { [ratchet.linkedStop.brokerOrderId]: ratchet.activeStopEvidence } }),
        ...(command === undefined
          ? {}
          : {
              be30:
                ratchet === undefined
                  ? { _tag: 'Reserved' as const }
                  : {
                      _tag: 'Verified' as const,
                      stopPriceMicros: command.stopPriceMicros,
                      stopLimitPriceMicros: command.stopLimitPriceMicros,
                    },
            }),
        ...(ratchet?.verifiedRatchet === undefined
          ? {}
          : { verifiedRatchet: ratchet.verifiedRatchet, ratchetedStopLineage: ratchet.lineage }),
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
      rows
        .filter((observed) => !aliases.has(observed))
        .map((observed) => {
          const linked = linkedStops.get(observed.value.brokerOrderId)
          return linked === undefined ? observed : { ...observed, value: linked }
        }),
      intentByClient,
      replacements,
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

const normalizedSnapshots = new WeakMap<
  StableBrokerSnapshot,
  { readonly bindings: readonly IntentBinding[]; readonly normalized: NormalizedBrokerSnapshot }
>()

export const prepareNormalizedSnapshot = (store: ReconciliationPersistence, snapshot: StableBrokerSnapshot) =>
  Effect.gen(function* () {
    const bindings = yield* store.reconciliation.bindings(snapshot.account.value.id)
    if (snapshot.history.fills.length > 0 || snapshot.history.fees.length > 0) {
      const hasAccountBaseline = yield* store.valuation.hasAccountBaseline(snapshot.account.value.id)
      yield* Effect.fromResult(decideAccountBaseline(hasAccountBaseline))
    }
    // Only reuse results for hash-verified materializations and the current PostgreSQL-fenced bindings.
    // This does not cache the account baseline, the trading date check or any durable reconciliation work.
    if (isVerifiedImmutableBrokerSnapshot(snapshot)) {
      const retained = normalizedSnapshots.get(snapshot)
      if (retained !== undefined && isDeepStrictEqual(retained.bindings, bindings)) return retained.normalized
      const copiedBindings = bindings.map((binding) => ({
        ...binding,
        ...(binding.protection === undefined ? {} : { protection: { ...binding.protection } }),
      }))
      const normalized = yield* Effect.fromResult(normalizeSnapshot(snapshot, copiedBindings))
      freezeMaterialization(normalized)
      normalizedSnapshots.set(snapshot, { bindings: copiedBindings, normalized })
      return normalized
    }
    return yield* Effect.fromResult(normalizeSnapshot(snapshot, bindings))
  })
