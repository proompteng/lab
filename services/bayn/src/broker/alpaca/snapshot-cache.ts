import { isDeepStrictEqual } from 'node:util'
import { Cause, Config, DateTime, Effect, Exit, Option, Result, Schema, Semaphore } from 'effect'

import { freezeMaterialization } from '../../immutable-evidence'
import {
  buildImmutableFeeTail,
  buildImmutableOrderTail,
  isImmutableFeeTailFresh,
  isImmutableOrderTailFresh,
  makeFeePageReader,
  orderMatchesAccount,
  orderTouchesTail,
  readBrokerSnapshotOnce,
  type ImmutableFeeTail,
  type ImmutableOrderTail,
} from '../../reconciliation/broker-history'
import {
  ReconciliationError,
  normalizeTimestamp,
  ordersPageSize,
  snapshotFailure,
  type SnapshotFailureReason,
} from '../../reconciliation/broker-reconciler-model'
import { intradayInstantNanos } from '../../market-data/intraday/time'
import { UtcSourceTimestampSchema } from '../../schemas'
import { currentUtcInstant } from '../../time'
import { pendingCashFees } from './activity-fees'
import { makeSessionMarketCalendarRead } from './calendar-cache'
import { BrokerPollFailureReason, BrokerReadError, BrokerReadErrorKind, configurationError } from './failures'
import { invalidateEntryEligibilityCacheFor } from './http'
import {
  OrderClass,
  OrderCollection,
  OrderSide,
  OrderStatus,
  OrderType,
  SortDirection,
  U128_MAX,
  type BrokerHistory,
  type BrokerReadShape,
  type FeeActivity,
  type FillActivity,
  type Observed,
  type Order,
  type ReadResult,
} from './model'
import {
  BrokerObservations,
  maximumBrokerObservationAgeMs,
  observationTimes,
  observationUnavailable,
  type ObservedBrokerSnapshot,
  type BrokerObservationTicket,
} from './observed-snapshot'

export interface BrokerSnapshotCacheConfig {
  readonly maxAgeMs: number
}
const interval = Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: maximumBrokerObservationAgeMs }))
export const brokerSnapshotCacheConfig: Effect.Effect<BrokerSnapshotCacheConfig, BrokerReadError> = Config.all({
  maxAgeMs: Config.schema(interval, 'BAYN_BROKER_CACHE_MAX_AGE_MS').pipe(
    Config.withDefault(maximumBrokerObservationAgeMs),
  ),
}).pipe(
  Effect.mapError((cause) =>
    configurationError({ operation: 'configuration', message: 'Invalid broker cache configuration', cause }),
  ),
)

const openOrder = (order: Order): boolean =>
  order.status !== OrderStatus.Filled &&
  order.status !== OrderStatus.Canceled &&
  order.status !== OrderStatus.Expired &&
  order.status !== OrderStatus.Rejected &&
  order.status !== OrderStatus.Replaced
const parsePositiveOrderMicros = (value: string | undefined): bigint | undefined => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed > 0n && parsed <= U128_MAX ? parsed : undefined
}
const orderContent = ({ observedAt: _readClock, legs: _nested, ...order }: Order) => order
const heldLegReadbackConcurrency = 4
const isValidUtcSourceTimestamp = Schema.is(UtcSourceTimestampSchema)
const nanosPerMicrosecond = 1_000n
const halfMicrosecondNanos = 500n

const fractionalDigits = (timestamp: string): number => {
  const separator = timestamp.lastIndexOf('.')
  return separator === -1 ? 0 : timestamp.length - separator - 2
}

const roundHalfUpToMicrosecondNanos = (nanos: bigint): bigint =>
  ((nanos + halfMicrosecondNanos) / nanosPerMicrosecond) * nanosPerMicrosecond

/** Alpaca rounds nested legs to microseconds. Flat open orders and individual lookups can retain nanoseconds. */
const sameProtectionLegTimestamp = (history: string | undefined, direct: string | undefined): boolean => {
  if (history === undefined || direct === undefined) return history === direct
  if (!isValidUtcSourceTimestamp(history) || !isValidUtcSourceTimestamp(direct)) return false
  const historyNanos = intradayInstantNanos(history)
  const directNanos = intradayInstantNanos(direct)
  if (historyNanos === directNanos) return true
  return (
    historyNanos >= 0n &&
    directNanos >= 0n &&
    fractionalDigits(history) <= 6 &&
    fractionalDigits(direct) > 6 &&
    roundHalfUpToMicrosecondNanos(directNanos) === historyNanos
  )
}

/** Bind a nested broker read to the exact fill-free cancellation observed on the stream. */
export const matchesUnfilledBracketCancel = (leg: Order, canceledAt: string): boolean =>
  leg.status === OrderStatus.Canceled &&
  leg.filledQuantityAtoms === '0' &&
  leg.filledAt === undefined &&
  leg.filledAveragePriceMicros === undefined &&
  leg.expiredAt === undefined &&
  leg.failedAt === undefined &&
  leg.replacedAt === undefined &&
  leg.replaces === undefined &&
  leg.replacedBy === undefined &&
  sameProtectionLegTimestamp(leg.canceledAt, canceledAt)

const protectionLegMaterial = ({
  observedAt: _readClock,
  legs: _nested,
  createdAt: _createdAt,
  updatedAt: _updatedAt,
  submittedAt: _submittedAt,
  filledAt: _filledAt,
  expiredAt: _expiredAt,
  canceledAt: _canceledAt,
  failedAt: _failedAt,
  replacedAt: _replacedAt,
  ...material
}: Order) => material

const sameProtectionLeg = (history: Order, direct: Order): boolean =>
  isDeepStrictEqual(protectionLegMaterial(history), protectionLegMaterial(direct)) &&
  sameProtectionLegTimestamp(history.createdAt, direct.createdAt) &&
  sameProtectionLegTimestamp(history.updatedAt, direct.updatedAt) &&
  sameProtectionLegTimestamp(history.submittedAt, direct.submittedAt) &&
  sameProtectionLegTimestamp(history.filledAt, direct.filledAt) &&
  sameProtectionLegTimestamp(history.expiredAt, direct.expiredAt) &&
  sameProtectionLegTimestamp(history.canceledAt, direct.canceledAt) &&
  sameProtectionLegTimestamp(history.failedAt, direct.failedAt) &&
  sameProtectionLegTimestamp(history.replacedAt, direct.replacedAt)

const unavailableOpenOrders = (message: string, reason: SnapshotFailureReason = 'OpenOrderHistoryRejected') =>
  Result.fail(
    observationUnavailable(message, snapshotFailure(reason, message), BrokerPollFailureReason.SnapshotRejected),
  )

const feeAuthorityUnavailable = (
  reason: 'ActivityVersionChanged' | 'FeeWitnessVersionChanged' | 'FeeAuthorityMismatch',
) => {
  const message = 'Alpaca Activity SSE and fee authority have not converged'
  return observationUnavailable(message, snapshotFailure(reason, message), BrokerPollFailureReason.SnapshotRejected)
}

interface ResolvedReplacedStopLineage {
  readonly chainParents: ReadonlyMap<string, string>
  readonly chainTips: ReadonlyMap<string, string>
}

/**
 * Validates every replaced -> replaced_by / replaces stop-limit chain in complete broker history.
 * Fails closed on broken links, cycles, non-stop replacements, loosened stops, crossed take-profits,
 * or missing replacement orders while resolving bracket/OCO parent lineage to the active chain tip.
 */
const resolveReplacedStopLineage = (
  historyOrders: ReadonlyMap<string, Order>,
  historyAll: ReadonlyMap<string, Order>,
): Result.Result<ResolvedReplacedStopLineage, BrokerReadError> => {
  let hasReplacement = false
  for (const order of historyAll.values()) {
    if (order.status === OrderStatus.Replaced || order.replacedBy !== undefined || order.replaces !== undefined) {
      hasReplacement = true
      break
    }
  }
  if (!hasReplacement) return Result.succeed({ chainParents: new Map(), chainTips: new Map() })

  const predecessors = new Map<string, string>()
  const replacedIds = new Set<string>()
  for (const order of historyAll.values()) {
    if (order.status !== OrderStatus.Replaced && order.replacedBy !== undefined) {
      return unavailableOpenOrders('Broker order carries replacedBy without replaced status')
    }
    if (order.replaces !== undefined) {
      if (order.replaces === order.brokerOrderId) {
        return unavailableOpenOrders('Replacement broker stop leg references itself')
      }
      const prior = historyAll.get(order.replaces)
      if (prior === undefined || prior.status !== OrderStatus.Replaced || prior.replacedBy !== order.brokerOrderId) {
        return unavailableOpenOrders(
          'Replacement broker stop leg is missing or disagrees with its replaced prior order',
        )
      }
    }
    if (order.status !== OrderStatus.Replaced) continue

    replacedIds.add(order.brokerOrderId)
    if (order.replacedBy === undefined || order.replacedBy === order.brokerOrderId) {
      return unavailableOpenOrders('Replaced broker order has invalid replacedBy lineage')
    }
    const next = historyAll.get(order.replacedBy)
    if (next === undefined) {
      return unavailableOpenOrders('Replaced broker stop leg is missing its replacement order in broker history')
    }
    if (next.replaces !== order.brokerOrderId) {
      return unavailableOpenOrders('Replaced broker stop lineage has mismatched replaces reference')
    }
    if (predecessors.has(next.brokerOrderId)) {
      return unavailableOpenOrders('Broker history contains conflicting stop replacement lineage')
    }
    predecessors.set(next.brokerOrderId, order.brokerOrderId)

    const priorQty = parsePositiveOrderMicros(order.quantityAtoms)
    const nextQty = parsePositiveOrderMicros(next.quantityAtoms)
    const priorStopMicros = parsePositiveOrderMicros(order.stopPriceMicros)
    const nextStopMicros = parsePositiveOrderMicros(next.stopPriceMicros)
    const nextLimitMicros = parsePositiveOrderMicros(next.limitPriceMicros)
    if (
      order.orderType !== OrderType.StopLimit ||
      next.orderType !== OrderType.StopLimit ||
      next.accountId !== order.accountId ||
      next.assetId !== order.assetId ||
      next.assetClass !== order.assetClass ||
      next.symbol !== order.symbol ||
      next.side !== order.side ||
      next.timeInForce !== order.timeInForce ||
      next.extendedHours !== order.extendedHours ||
      order.notionalMicros !== undefined ||
      next.notionalMicros !== undefined ||
      order.filledQuantityAtoms !== '0' ||
      priorQty === undefined ||
      nextQty === undefined ||
      nextQty > priorQty ||
      priorStopMicros === undefined ||
      nextStopMicros === undefined ||
      nextLimitMicros === undefined ||
      (order.parentBrokerOrderId !== undefined &&
        next.parentBrokerOrderId !== undefined &&
        order.parentBrokerOrderId !== next.parentBrokerOrderId)
    ) {
      return unavailableOpenOrders('Replaced broker stop leg has tampered replacement terms')
    }

    const longStop = order.side === OrderSide.Sell
    if (
      longStop
        ? nextStopMicros < priorStopMicros || nextLimitMicros > nextStopMicros
        : nextStopMicros > priorStopMicros || nextLimitMicros < nextStopMicros
    ) {
      return unavailableOpenOrders('Replaced broker stop leg loosened protection or inverted stop-limit collar')
    }
  }

  const visitedReplaced = new Set<string>()
  const chainParents = new Map<string, string>()
  const chainTips = new Map<string, string>()

  for (const order of historyAll.values()) {
    if (order.status !== OrderStatus.Replaced || order.replaces !== undefined) continue
    const chain: Order[] = []
    const seenInChain = new Set<string>()
    let current: Order = order
    for (;;) {
      if (seenInChain.has(current.brokerOrderId)) {
        return unavailableOpenOrders('Broker history contains cyclic stop replacement lineage')
      }
      seenInChain.add(current.brokerOrderId)
      chain.push(current)
      if (current.status !== OrderStatus.Replaced) break
      visitedReplaced.add(current.brokerOrderId)
      const nextId = current.replacedBy
      const next = nextId === undefined ? undefined : historyAll.get(nextId)
      if (next === undefined) {
        return unavailableOpenOrders('Replaced broker stop leg is missing its replacement order in broker history')
      }
      current = next
    }

    const tip = chain[chain.length - 1]
    const anchor = chain[0]
    if (tip === undefined || anchor === undefined) {
      return unavailableOpenOrders('Replaced broker stop chain is empty')
    }

    const parentIds = new Set<string>()
    for (const node of chain) {
      if (node.parentBrokerOrderId !== undefined) parentIds.add(node.parentBrokerOrderId)
    }
    if (parentIds.size > 1) {
      return unavailableOpenOrders('Replaced broker stop chain spans multiple protection parents')
    }

    const [parentId] = parentIds
    if (parentId !== undefined) {
      const parent = historyOrders.get(parentId)
      if (
        parent === undefined ||
        (parent.orderClass !== OrderClass.Bracket && parent.orderClass !== OrderClass.OneCancelsOther)
      ) {
        return unavailableOpenOrders('Replaced broker stop chain references an invalid protection parent')
      }
      const chainIds = new Set(chain.map((node) => node.brokerOrderId))
      const legsInChain = (parent.legs ?? []).filter((leg) => chainIds.has(leg.brokerOrderId))
      if (
        legsInChain.length !== 1 ||
        (legsInChain[0]?.brokerOrderId !== anchor.brokerOrderId && legsInChain[0]?.brokerOrderId !== tip.brokerOrderId)
      ) {
        return unavailableOpenOrders('Replaced broker stop chain does not match its protection parent legs')
      }
      const tpLeg =
        parent.orderClass === OrderClass.Bracket
          ? parent.legs?.length === 2
            ? parent.legs.find((leg) => leg.orderType === OrderType.Limit)
            : undefined
          : parent.orderType === OrderType.Limit && parent.legs?.length === 1
            ? parent
            : undefined
      const tpLimitMicros = parsePositiveOrderMicros(tpLeg?.limitPriceMicros)
      if (
        tpLeg === undefined ||
        tpLimitMicros === undefined ||
        tpLeg.status === OrderStatus.Replaced ||
        tpLeg.replacedBy !== undefined ||
        tpLeg.replaces !== undefined
      ) {
        return unavailableOpenOrders('Replaced broker stop parent is missing an untouched take-profit leg')
      }
      const longStop = anchor.side === OrderSide.Sell
      for (let index = 1; index < chain.length; index += 1) {
        const node = chain[index]
        const stopMicros = parsePositiveOrderMicros(node?.stopPriceMicros)
        if (stopMicros === undefined || (longStop ? stopMicros >= tpLimitMicros : stopMicros <= tpLimitMicros)) {
          return unavailableOpenOrders('Replaced broker stop leg crosses or touches take-profit limit price')
        }
      }
      chainParents.set(tip.brokerOrderId, parentId)
      for (const node of chain) chainTips.set(node.brokerOrderId, tip.brokerOrderId)
    }
  }

  if (visitedReplaced.size !== replacedIds.size) {
    return unavailableOpenOrders('Broker history contains cyclic stop replacement lineage')
  }

  return Result.succeed({ chainParents, chainTips })
}

const hasTerminalTime = (order: Order) =>
  order.filledAt !== undefined ||
  order.canceledAt !== undefined ||
  order.expiredAt !== undefined ||
  order.failedAt !== undefined ||
  order.replacedAt !== undefined

type DormantPartialBracketCheck =
  | { readonly _tag: 'Dormant' }
  | { readonly _tag: 'Rejected'; readonly reason: string; readonly message: string }

const isPartialBracketParentCandidate = (parent: Order): boolean =>
  parent.orderClass === OrderClass.Bracket &&
  (parent.status === OrderStatus.PartiallyFilled || parent.status === OrderStatus.PendingCancel)

const rejectDormantPartialBracket = (reason: string, message: string): DormantPartialBracketCheck => ({
  _tag: 'Rejected',
  reason,
  message,
})

const inspectDormantPartialBracketLeg = (
  parent: Order,
  id: string,
  observed: ReadonlyMap<string, Order>,
): DormantPartialBracketCheck => {
  if (!observed.has(parent.brokerOrderId))
    return rejectDormantPartialBracket('parent_not_open', 'Partial bracket parent is missing from open broker orders')
  if (hasTerminalTime(parent))
    return rejectDormantPartialBracket(
      'parent_terminal_timestamp',
      'Partial bracket parent carries terminal timestamps',
    )
  if (parent.parentBrokerOrderId !== undefined || parent.notionalMicros !== undefined || parent.updatedAt === undefined)
    return rejectDormantPartialBracket(
      'parent_invalid_terms',
      'Partial bracket parent lacks versioned share-quantity terms',
    )
  const quantity = parsePositiveOrderMicros(parent.quantityAtoms)
  const filled = parsePositiveOrderMicros(parent.filledQuantityAtoms)
  if (quantity === undefined || filled === undefined || filled >= quantity)
    return rejectDormantPartialBracket(
      'parent_fill_out_of_bounds',
      'Partial bracket parent fill quantity is not strictly between zero and order quantity',
    )
  if (parent.legs?.length !== 2 || !parent.legs.some((leg) => leg.brokerOrderId === id))
    return rejectDormantPartialBracket(
      'missing_dormant_sibling',
      'Partial bracket is missing one of its two dormant protection children',
    )
  const profit = parent.legs.find((leg) => leg.orderType === OrderType.Limit)
  const stop = parent.legs.find((leg) => leg.orderType === OrderType.StopLimit)
  const target = parsePositiveOrderMicros(profit?.limitPriceMicros)
  const trigger = parsePositiveOrderMicros(stop?.stopPriceMicros)
  const limit = parsePositiveOrderMicros(stop?.limitPriceMicros)
  if (
    target === undefined ||
    trigger === undefined ||
    limit === undefined ||
    profit?.stopPriceMicros !== undefined ||
    (parent.side === OrderSide.Buy ? limit > trigger || trigger >= target : limit < trigger || trigger <= target)
  )
    return rejectDormantPartialBracket(
      'invalid_protection_prices',
      'Partial bracket dormant protection prices are invalid or crossed',
    )
  for (const leg of parent.legs) {
    if (leg.status !== OrderStatus.Held)
      return rejectDormantPartialBracket('leg_not_held', 'Partial bracket protection child is not held')
    if (leg.updatedAt === undefined)
      return rejectDormantPartialBracket('leg_unversioned', 'Partial bracket protection child is missing updatedAt')
    if (hasTerminalTime(leg))
      return rejectDormantPartialBracket(
        'leg_terminal_timestamp',
        'Partial bracket protection child carries terminal timestamps',
      )
    if (leg.filledQuantityAtoms !== '0' || leg.filledAveragePriceMicros !== undefined)
      return rejectDormantPartialBracket(
        'leg_has_fills',
        'Partial bracket protection child has unexpected fill evidence',
      )
    if (
      leg.replaces !== undefined ||
      leg.replacedBy !== undefined ||
      leg.notionalMicros !== undefined ||
      leg.accountId !== parent.accountId ||
      leg.assetId !== parent.assetId ||
      leg.assetClass !== parent.assetClass ||
      leg.symbol !== parent.symbol ||
      leg.side === parent.side ||
      leg.timeInForce !== parent.timeInForce ||
      leg.extendedHours !== parent.extendedHours ||
      leg.quantityAtoms !== parent.quantityAtoms
    )
      return rejectDormantPartialBracket(
        'leg_terms_mismatch',
        'Partial bracket protection child terms do not match parent',
      )
  }
  return { _tag: 'Dormant' }
}

/** The full history supplies lineage. Each held leg omitted by the open filter requires an individual readback. */
export const completeOpenOrders = (
  read: ReadResult<readonly Order[]>,
  history: BrokerHistory['orders'],
  orderById: BrokerReadShape['orderById'],
) =>
  Effect.gen(function* () {
    // Alpaca counts parent and child rows toward its page limit. A saturated page cannot prove completeness.
    if (read.value.reduce((count, order) => count + 1 + (order.legs?.length ?? 0), 0) >= ordersPageSize)
      return yield* Effect.fromResult(unavailableOpenOrders('Open broker order page does not prove complete coverage'))
    const historyOrders = new Map<string, Order>()
    const historyChildren = new Map<string, Order>()
    for (const { value: parent } of history.rows) {
      historyOrders.set(parent.brokerOrderId, parent)
      for (const child of parent.legs ?? []) {
        if (child.parentBrokerOrderId !== parent.brokerOrderId || historyChildren.has(child.brokerOrderId))
          return yield* Effect.fromResult(
            unavailableOpenOrders('Broker history contains conflicting protection child identities'),
          )
        historyChildren.set(child.brokerOrderId, child)
      }
    }
    const index = (
      rows: Iterable<Order>,
      options: { readonly source: 'history' | 'open'; readonly chainParents?: ReadonlyMap<string, string> },
    ) =>
      Result.gen(function* () {
        const indexed = new Map<string, { readonly order: Order; readonly nested: boolean }>()
        const openIndexed = new Map<string, Order>()
        const topIds = new Set<string>()
        const clients = new Map<string, string>()
        const visit = (parent: Order, candidate: Order, nested: boolean) => {
          if (nested && (candidate.parentBrokerOrderId !== parent.brokerOrderId || candidate.legs !== undefined))
            return unavailableOpenOrders('Broker order response contains invalid nested protection lineage')
          if (options.source === 'open' && !nested && candidate.status === OrderStatus.Replaced)
            return unavailableOpenOrders('Open broker orders differ from the complete broker history')
          const known = historyChildren.get(candidate.brokerOrderId)
          let leaf = candidate
          if (candidate.legs !== undefined) {
            const { legs: _children, ...stripped } = candidate
            leaf = stripped
          }
          const resolvedParentId = known?.parentBrokerOrderId ?? options.chainParents?.get(leaf.brokerOrderId)
          const order =
            resolvedParentId !== undefined && leaf.parentBrokerOrderId === undefined
              ? { ...leaf, parentBrokerOrderId: resolvedParentId }
              : leaf
          if (known !== undefined) {
            const flatOpenLeg = options.source === 'open' && !nested && candidate.legs === undefined && openOrder(order)
            const matches = flatOpenLeg
              ? sameProtectionLeg(known, order)
              : isDeepStrictEqual(orderContent(known), orderContent(order))
            if (!matches)
              return unavailableOpenOrders(
                'Open protection child differs from the complete broker history',
                isDeepStrictEqual(protectionLegMaterial(known), protectionLegMaterial(order))
                  ? 'OpenProtectionChildTimeMismatch'
                  : 'OpenProtectionChildConflict',
              )
          }
          const previous = indexed.get(order.brokerOrderId)
          if (
            previous !== undefined &&
            (previous.nested === nested || !isDeepStrictEqual(orderContent(previous.order), orderContent(order)))
          )
            return unavailableOpenOrders('Broker order response contains duplicate or conflicting identities')
          const clientOwner = clients.get(order.clientOrderId)
          if (clientOwner !== undefined && clientOwner !== order.brokerOrderId)
            return unavailableOpenOrders('Broker order response repeats a client identity')
          clients.set(order.clientOrderId, order.brokerOrderId)
          indexed.set(order.brokerOrderId, { order, nested })
          if (openOrder(order)) openIndexed.set(order.brokerOrderId, order)
          return Result.succeed(undefined)
        }
        for (const parent of rows) {
          if (topIds.has(parent.brokerOrderId))
            return yield* unavailableOpenOrders('Broker order response repeats a top-level identity')
          topIds.add(parent.brokerOrderId)
          yield* visit(parent, parent, false)
          if (parent.legs !== undefined) {
            for (const leg of parent.legs) yield* visit(parent, leg, true)
          }
        }
        const allIndexed = new Map<string, Order>()
        for (const [id, entry] of indexed) allIndexed.set(id, entry.order)
        return { allIndexed, openIndexed }
      })
    function* historyOrderValues() {
      for (const { value } of history.rows) yield value
    }
    const indexedHistory = yield* Effect.fromResult(index(historyOrderValues(), { source: 'history' }))
    const { chainParents, chainTips } = yield* Effect.fromResult(
      resolveReplacedStopLineage(historyOrders, indexedHistory.allIndexed),
    )
    const expected = new Map<string, Order>()
    for (const [id, order] of indexedHistory.openIndexed) {
      const resolvedParentId = order.parentBrokerOrderId ?? chainParents.get(id)
      expected.set(
        id,
        resolvedParentId !== undefined && order.parentBrokerOrderId === undefined
          ? { ...order, parentBrokerOrderId: resolvedParentId }
          : order,
      )
    }
    const { openIndexed: observed } = yield* Effect.fromResult(index(read.value, { source: 'open', chainParents }))
    for (const [id, order] of observed) {
      const known = expected.get(id)
      // visit already compared every protection child to its unique nested history record.
      if (
        known === undefined ||
        (!historyChildren.has(id) && !isDeepStrictEqual(orderContent(known), orderContent(order)))
      )
        return yield* Effect.fromResult(
          unavailableOpenOrders('Open broker orders differ from the complete broker history'),
        )
    }
    const missingHeldLegs: { readonly id: string; readonly order: Order; readonly parentId: string }[] = []
    for (const [id, order] of expected) {
      if (observed.has(id)) continue
      const parent = order.parentBrokerOrderId === undefined ? undefined : historyOrders.get(order.parentBrokerOrderId)
      const matchesLegOrTip = (leg: Order): boolean =>
        leg.brokerOrderId === id || chainTips.get(leg.brokerOrderId) === id
      const bracketHeldStop =
        parent?.status === OrderStatus.Filled &&
        parent.orderClass === OrderClass.Bracket &&
        parent.legs?.length === 2 &&
        parent.legs.some((leg) => leg.orderType === OrderType.Limit && observed.has(leg.brokerOrderId)) &&
        parent.legs.some((leg) => leg.orderType === OrderType.StopLimit && matchesLegOrTip(leg))
      const ocoHeldStop =
        parent?.orderClass === OrderClass.OneCancelsOther &&
        parent.orderType === OrderType.Limit &&
        parent.legs?.length === 1 &&
        parent.legs[0] !== undefined &&
        matchesLegOrTip(parent.legs[0]) &&
        observed.has(parent.brokerOrderId)
      const heldStop = order.orderType === OrderType.StopLimit && (bracketHeldStop || ocoHeldStop)
      const partialBracketCheck =
        parent !== undefined && isPartialBracketParentCandidate(parent)
          ? inspectDormantPartialBracketLeg(parent, id, observed)
          : parent === undefined && isPartialBracketParentCandidate(order)
            ? rejectDormantPartialBracket(
                'parent_not_open',
                'Partial bracket parent is missing from open broker orders',
              )
            : undefined
      const dormantLeg = partialBracketCheck?._tag === 'Dormant'
      if (
        order.status !== OrderStatus.Held ||
        order.updatedAt === undefined ||
        parent === undefined ||
        (!heldStop && !dormantLeg)
      ) {
        yield* Effect.annotateCurrentSpan({
          'broker.open_orders.missing_type': order.orderType,
          'broker.open_orders.missing_status': order.status,
          'broker.open_orders.missing_parent_status': parent?.status ?? 'none',
          ...(partialBracketCheck?._tag === 'Rejected'
            ? { 'broker.open_orders.partial_bracket_rejection_reason': partialBracketCheck.reason }
            : {}),
        })
        return yield* Effect.fromResult(
          unavailableOpenOrders(
            partialBracketCheck?._tag === 'Rejected'
              ? partialBracketCheck.message
              : 'Open broker orders differ from the complete broker history',
          ),
        )
      }
      if (dormantLeg)
        yield* Effect.annotateCurrentSpan(
          order.orderType === OrderType.Limit
            ? 'broker.open_orders.omitted_partial_profit'
            : 'broker.open_orders.omitted_partial_stop',
          true,
        )
      missingHeldLegs.push({ id, order, parentId: parent.brokerOrderId })
    }
    const confirmedHeldLegs = yield* Effect.forEach(
      missingHeldLegs,
      ({ id, order, parentId }) =>
        Effect.gen(function* () {
          const legRole = order.orderType === OrderType.Limit ? 'take-profit' : 'stop'
          const confirmed = yield* orderById(id).pipe(
            Effect.catchIf(
              (error) => error.kind === BrokerReadErrorKind.NotFound,
              (cause) =>
                Effect.annotateCurrentSpan({
                  'broker.open_orders.held_leg_not_found': true,
                  'broker.open_orders.missing_type': order.orderType,
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      observationUnavailable(
                        `Held broker ${legRole} disappeared before individual readback`,
                        cause,
                        BrokerPollFailureReason.SnapshotRejected,
                      ),
                    ),
                  ),
                ),
            ),
          )
          const value = { ...confirmed.value, parentBrokerOrderId: parentId }
          if (
            confirmed.value.legs !== undefined ||
            (confirmed.value.parentBrokerOrderId !== undefined && confirmed.value.parentBrokerOrderId !== parentId) ||
            !sameProtectionLeg(order, value)
          ) {
            yield* Effect.annotateCurrentSpan({
              'broker.open_orders.held_leg_mismatch': true,
              'broker.open_orders.missing_type': order.orderType,
              'broker.open_orders.direct_status': confirmed.value.status,
            })
            return yield* Effect.fromResult(
              unavailableOpenOrders(`Held broker ${legRole} differs from the complete broker history`),
            )
          }
          return { id, value } as const
        }),
      { concurrency: heldLegReadbackConcurrency },
    )
    for (const { id, value } of confirmedHeldLegs) observed.set(id, value)
    return { ...read, value: [...observed.values()] }
  })

// These cursors only schedule requests. Every page must still follow its freshly validated predecessor.
export const makeBrokerPageHints = () => ({
  orders: [] as readonly string[],
  readFeePages: makeFeePageReader(),
})

interface RetainedOrderTail {
  readonly orders: ImmutableOrderTail
  readonly fills: ReadonlyMap<string, FillActivity>
}

const retainOrderTail = (
  snapshot: ObservedBrokerSnapshot,
  pageBoundaries: readonly string[],
): RetainedOrderTail | undefined => {
  const { history, account } = snapshot.snapshot
  const orders = buildImmutableOrderTail({
    accountId: account.value.id,
    history: history.orders,
    pageBoundaries,
    openOrders: snapshot.openOrders.value,
    verifiedAtIso: snapshot.completedAt,
  })
  if (orders === undefined || !freezeMaterialization(orders.rows)) return undefined
  const fills = new Map<string, FillActivity>()
  for (const { value } of history.fills) {
    if (!orders.rowIds.has(value.brokerOrderId)) continue
    if (fills.has(value.activityId)) return undefined
    fills.set(value.activityId, { ...value })
  }
  return { orders, fills }
}

const tailFillsMatch = (tail: RetainedOrderTail, fills: BrokerHistory['fills']): boolean => {
  const remaining = new Map(tail.fills)
  for (const { value } of fills) {
    if (!tail.orders.rowIds.has(value.brokerOrderId)) continue
    if (!isDeepStrictEqual(remaining.get(value.activityId), value)) return false
    remaining.delete(value.activityId)
  }
  return remaining.size === 0
}

const retainFeeTail = (snapshot: ObservedBrokerSnapshot): ImmutableFeeTail | undefined => {
  const { history, account } = snapshot.snapshot
  const tail = buildImmutableFeeTail({
    accountId: account.value.id,
    fees: history.fees,
    verifiedAtIso: snapshot.completedAt,
  })
  if (tail === undefined || !freezeMaterialization(tail.rows)) return undefined
  return tail
}

const transientSnapshotTailPreservingReasons = new Set<SnapshotFailureReason>([
  'HistoryChanged',
  'FillActivitiesPending',
  'ActivityVersionChanged',
  'FeeWitnessVersionChanged',
  'OpenProtectionChildTimeMismatch',
])

const isTransientSnapshotInvalidation = (exit: Exit.Exit<ObservedBrokerSnapshot, unknown>): boolean => {
  if (!Exit.isFailure(exit) || Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause)) return false
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  const reconciliation =
    failure instanceof ReconciliationError
      ? failure
      : failure instanceof BrokerReadError && failure.cause instanceof ReconciliationError
        ? failure.cause
        : undefined
  return (
    reconciliation?.failure?._tag === 'Snapshot' &&
    transientSnapshotTailPreservingReasons.has(reconciliation.failure.reason)
  )
}

export const makeBrokerObservationCapture = Effect.fnUntraced(function* (
  pages: ReturnType<typeof makeBrokerPageHints> = makeBrokerPageHints(),
) {
  const permit = yield* Semaphore.make(1)
  const { readFeePages } = pages
  let previous:
    | {
        readonly history: BrokerHistory
        readonly historyHash: string
        readonly completedAt: string
        readonly generation: number
        readonly latestFillId: string | null
        readonly retainedFeeVersion?: string
      }
    | undefined
  let verifiedFees: { readonly feeVersion: string; readonly rows: readonly Observed<FeeActivity>[] } | undefined
  let retainedTail: RetainedOrderTail | undefined
  let retainedFeeTail: ImmutableFeeTail | undefined
  const clearPreviousCut = () => {
    previous = undefined
    verifiedFees = undefined
  }
  const openOrdersOverlapTail = (
    tail: ImmutableOrderTail,
    accountId: string,
    openOrders: readonly Order[],
  ): boolean => {
    if (accountId !== tail.accountId) return true
    for (const order of openOrders) {
      if (
        !orderMatchesAccount(order, accountId) ||
        orderTouchesTail(order, tail.rowIds) ||
        order.submittedAt === undefined
      )
        return true
      const normalized = normalizeTimestamp('order-timestamp', order.brokerOrderId, order.submittedAt)
      if (Result.isFailure(normalized) || normalized.success < tail.normalizedAnchor) return true
    }
    return false
  }
  return (
    fresh: BrokerReadShape,
    ticket: BrokerObservationTicket,
    timeoutMs: number,
    options?: {
      readonly canSlideHistory?: (estimatedAdditionalReads: number) => Effect.Effect<boolean, BrokerReadError>
    },
  ): Effect.Effect<ObservedBrokerSnapshot, BrokerReadError> => {
    let capturedRetainedFeeVersion: string | undefined
    let capturedHistoryHash: string | undefined
    let capturedTailUsed = false
    let capturedFeeTailUsed = false
    let capturedFullFeeAudit = false
    return permit
      .withPermit(
        Effect.gen(function* () {
          capturedRetainedFeeVersion = undefined
          capturedHistoryHash = undefined
          capturedTailUsed = false
          capturedFeeTailUsed = false
          capturedFullFeeAudit = false
          const { startedAt } = ticket
          const now = yield* currentUtcInstant
          const generationContinuous =
            previous !== undefined &&
            previous.completedAt <= startedAt &&
            previous.completedAt <= now &&
            ticket.generation === previous.generation + 1
          if (!generationContinuous) clearPreviousCut()
          const nowMs = Date.parse(now)
          if (retainedTail !== undefined && !isImmutableOrderTailFresh(retainedTail.orders, nowMs)) {
            retainedTail = undefined
          }
          if (retainedFeeTail !== undefined && !isImmutableFeeTailFresh(retainedFeeTail, nowMs)) {
            retainedFeeTail = undefined
          }
          const activeTail = retainedTail
          const activeFeeTail = retainedFeeTail
          const feeReadOptions = {
            ...(activeFeeTail === undefined ? {} : { immutableTail: activeFeeTail }),
            onTailUsed: () => {
              capturedFeeTailUsed = true
            },
            onFullAudit: () => {
              capturedFullFeeAudit = true
            },
          }
          const accountActivity = fresh.accountActivity
          const retainedFeeWitnesses = accountActivity === undefined ? fresh.retainedFeeWitnesses : undefined
          let sampledFees:
            | {
                readonly feeVersion: string
                readonly fees: readonly Observed<FeeActivity>[]
                readonly pendingCashFeeCount: number
              }
            | undefined
          const paperActivities =
            accountActivity !== undefined
              ? ({
                  _tag: 'Complete',
                  read: Effect.gen(function* () {
                    const cut = yield* accountActivity
                    if (verifiedFees?.feeVersion === cut.feeVersion)
                      return { cut, fees: verifiedFees.rows, pendingCashFeeCount: 0 }
                    if (sampledFees?.feeVersion === cut.feeVersion) return { cut, ...sampledFees }
                    const fees = yield* readFeePages(fresh, feeReadOptions)
                    const confirmed = yield* accountActivity
                    const pendingCashFeeCount = pendingCashFees(cut.feeCounts, fees, startedAt)
                    if (confirmed.version !== cut.version)
                      return yield* feeAuthorityUnavailable('ActivityVersionChanged')
                    if (pendingCashFeeCount === undefined) return yield* feeAuthorityUnavailable('FeeAuthorityMismatch')
                    if (pendingCashFeeCount === 0) {
                      verifiedFees = { feeVersion: cut.feeVersion, rows: fees }
                    }
                    sampledFees = { feeVersion: cut.feeVersion, fees, pendingCashFeeCount }
                    return { cut: confirmed, ...sampledFees }
                  }),
                } as const)
              : retainedFeeWitnesses !== undefined
                ? ({
                    _tag: 'RetainedFees',
                    read: Effect.gen(function* () {
                      const witnesses = yield* retainedFeeWitnesses
                      const fees = yield* readFeePages(fresh, feeReadOptions)
                      const confirmed = yield* retainedFeeWitnesses
                      const pendingCashFeeCount = pendingCashFees(witnesses.feeCounts, fees, startedAt, {
                        allowUnwitnessedRows: true,
                      })
                      if (
                        confirmed.feeVersion !== witnesses.feeVersion ||
                        (capturedRetainedFeeVersion !== undefined &&
                          capturedRetainedFeeVersion !== witnesses.feeVersion)
                      )
                        return yield* feeAuthorityUnavailable('FeeWitnessVersionChanged')
                      if (pendingCashFeeCount === undefined)
                        return yield* feeAuthorityUnavailable('FeeAuthorityMismatch')
                      capturedRetainedFeeVersion = witnesses.feeVersion
                      return { fees, pendingCashFeeCount }
                    }),
                  } as const)
                : undefined
          if (generationContinuous && previous !== undefined) {
            if (accountActivity === undefined) {
              const latest = yield* fresh.fillActivities({ pageSize: 1, direction: SortDirection.Descending })
              if (previous.latestFillId !== (latest.value.items[0]?.activityId ?? null)) {
                previous = undefined
              } else if (retainedFeeWitnesses !== undefined) {
                const witnesses = yield* retainedFeeWitnesses
                if (previous.retainedFeeVersion !== witnesses.feeVersion) {
                  previous = undefined
                }
              }
            } else {
              const cut = yield* accountActivity
              const feeVersionChanged = verifiedFees?.feeVersion !== cut.feeVersion
              if (feeVersionChanged || previous.latestFillId !== (cut.fills.at(-1)?.value.activityId ?? null)) {
                previous = undefined
                if (feeVersionChanged) verifiedFees = undefined
              }
            }
          }
          yield* Effect.annotateCurrentSpan('broker.history.reused', previous !== undefined)
          const value = yield* Effect.all(
            {
              // Restart unstable cuts through the owner, with a new durable ticket and the existing quota wait.
              // Retrying under a ticket invalidated by that mutation only adds unusable history reads and debt.
              capture: readBrokerSnapshotOnce(
                fresh,
                currentUtcInstant,
                previous?.history,
                paperActivities,
                pages,
                previous?.historyHash,
                readFeePages(fresh, feeReadOptions),
                Effect.suspend(() => fresh.orders({ status: OrderCollection.Open, limit: ordersPageSize })),
                options?.canSlideHistory,
                activeTail?.orders,
              ),
              configuration: fresh.accountConfiguration,
            },
            { concurrency: 2 },
          )
          const { historyHash, openOrders: rawOpenOrders, tailUsed, ...capture } = value.capture
          capturedHistoryHash = historyHash
          capturedTailUsed = tailUsed
          if (tailUsed && activeTail !== undefined) {
            if (openOrdersOverlapTail(activeTail.orders, capture.snapshot.account.value.id, rawOpenOrders.value)) {
              return yield* observationUnavailable(
                'Immutable order tail invalidated by open order overlap',
                undefined,
                BrokerPollFailureReason.SnapshotRejected,
              )
            }
            if (previous === undefined && !tailFillsMatch(activeTail, capture.snapshot.history.fills)) {
              return yield* observationUnavailable(
                'A settled order fill changed since the last broker history audit',
                undefined,
                BrokerPollFailureReason.SnapshotRejected,
              )
            }
          }
          if (capturedFeeTailUsed && activeFeeTail !== undefined) {
            if (capture.snapshot.account.value.id !== activeFeeTail.accountId) {
              return yield* observationUnavailable(
                'Immutable fee tail invalidated by account mismatch',
                undefined,
                BrokerPollFailureReason.SnapshotRejected,
              )
            }
          }
          yield* Effect.annotateCurrentSpan('broker.history.immutable_tail_used', tailUsed)
          yield* Effect.annotateCurrentSpan('broker.history.immutable_fee_tail_used', capturedFeeTailUsed)
          const openOrders = yield* completeOpenOrders(rawOpenOrders, capture.snapshot.history.orders, fresh.orderById)
          const completedAt = yield* currentUtcInstant
          const candidate = {
            ...capture,
            configuration: value.configuration,
            openOrders,
            startedAt,
            completedAt,
            observedAt: startedAt,
          }
          let oldestObservedAt = Date.parse(candidate.snapshot.history.orders.observedAt)
          for (const time of observationTimes(candidate)) {
            oldestObservedAt = Math.min(oldestObservedAt, Date.parse(time))
          }
          const observedAt = DateTime.formatIso(DateTime.makeUnsafe(oldestObservedAt))
          return { ...candidate, observedAt }
        }).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              // A completed full after-read brackets the next account read. Never retain a partial or failed cut.
              if (Exit.isSuccess(exit) && exit.value.pendingCashFeeCount === 0 && capturedHistoryHash !== undefined) {
                previous = {
                  history: exit.value.snapshot.history,
                  historyHash: capturedHistoryHash,
                  completedAt: exit.value.completedAt,
                  generation: ticket.generation,
                  latestFillId: exit.value.recentFills.value.items[0]?.activityId ?? null,
                  ...(capturedRetainedFeeVersion === undefined
                    ? {}
                    : { retainedFeeVersion: capturedRetainedFeeVersion }),
                }
                if (!capturedTailUsed) retainedTail = retainOrderTail(exit.value, pages.orders)
                if (capturedFullFeeAudit && !capturedFeeTailUsed) retainedFeeTail = retainFeeTail(exit.value)
              } else {
                clearPreviousCut()
                if (!isTransientSnapshotInvalidation(exit)) {
                  retainedTail = undefined
                  retainedFeeTail = undefined
                }
              }
            }),
          ),
        ),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause instanceof BrokerReadError
            ? cause
            : observationUnavailable(
                'Broker polling could not establish a stable history',
                cause,
                BrokerPollFailureReason.SnapshotRejected,
              ),
        ),
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () =>
            Effect.fail(
              observationUnavailable(
                'Broker observation polling exceeded its deadline',
                undefined,
                BrokerPollFailureReason.PollDeadline,
              ),
            ),
        }),
        Effect.withSpan('broker.observation.poll'),
      )
  }
})

export const makeProjectedBrokerRead = (
  fresh: BrokerReadShape,
): Effect.Effect<BrokerReadShape, never, BrokerObservations> =>
  Effect.gen(function* () {
    const observations = yield* BrokerObservations
    const calendarCache = yield* makeSessionMarketCalendarRead(fresh.marketCalendar)
    const cached = observations.readState
    const invalidate = calendarCache.invalidate.pipe(
      Effect.andThen(invalidateEntryEligibilityCacheFor(fresh)),
      Effect.andThen(observations.invalidate.pipe(Effect.orDie)),
    )
    return {
      ...fresh,
      marketCalendar: calendarCache.read,
      projection: {
        healthSnapshot: cached,
        fresh,
        invalidate,
        reconciliationSnapshot: observations.readForReconciliation.pipe(
          Effect.map(({ observation, ...cut }) => ({ snapshot: observation.snapshot, ...cut })),
        ),
        isReconciliationCurrent: (cut, version) =>
          typeof cut === 'symbol'
            ? Effect.succeed(false)
            : (observations.isReconciliationCurrent?.(cut, version) ?? Effect.succeed(false)),
        submissionSnapshot: (intentId) =>
          observations.readForSubmit(intentId).pipe(
            Effect.map((value) => ({
              account: value.snapshot.account,
              positions: value.snapshot.positions,
              openOrders: value.openOrders,
            })),
          ),
        withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          invalidate.pipe(Effect.andThen(effect), Effect.ensuring(invalidate)),
      },
      account: cached.pipe(Effect.map((value) => value.snapshot.account)),
      positions: cached.pipe(Effect.map((value) => value.snapshot.positions)),
      accountConfiguration: cached.pipe(Effect.map((value) => value.configuration)),
      orders: (query) => {
        const { status, limit, direction, ...filters } = query ?? {}
        if (Object.keys(filters).length === 0 && limit !== undefined) {
          if (status === OrderCollection.Open && direction === undefined)
            return cached.pipe(
              Effect.map((value) => ({ ...value.openOrders, value: value.openOrders.value.slice(0, limit) })),
            )
          if (status === OrderCollection.All && limit === 1 && direction === SortDirection.Descending)
            return cached.pipe(Effect.map((value) => value.recentOrders))
        }
        return fresh.orders(query)
      },
      fillActivities: (query) => {
        const { pageSize, direction, ...filters } = query ?? {}
        return Object.keys(filters).length === 0 && pageSize === 1 && direction === SortDirection.Descending
          ? cached.pipe(Effect.map((value) => value.recentFills))
          : fresh.fillActivities(query)
      },
    }
  })
