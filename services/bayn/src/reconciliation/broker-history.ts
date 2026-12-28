import { Effect, Fiber, HashSet, Ref, Result, Schedule, pipe } from 'effect'

import {
  OrderCollection,
  OrderClass,
  SortDirection,
  type BrokerReadProjection,
  type BrokerReadShape,
  type FillActivity,
  type FeeActivity,
  type Order as BrokerOrder,
  type ReadResult,
  type FillActivityPage,
} from '../broker/alpaca/model'
import { alpacaOrderStatusToContract, alpacaOrderTypeToContract } from '../broker/alpaca/wire-adapters'
import { OrderStatus, OrderType } from '../execution/contracts'
import type { AccountActivityCut } from '../broker/activities'
import { type BrokerReadError } from '../broker/alpaca/failures'
import { canonicalHashV1Result } from '../hash'
import {
  compareText,
  fillsPageSize,
  historyHashFailure,
  normalizeTimestamp,
  ordersPageSize,
  paginationFailure,
  snapshotFailure,
  validationFailure,
  type BrokerHistory,
  type HistoryHashFailure,
  type Observed,
  type OrderRead,
  ReconciliationError,
  FillActivityRelation,
  FillMismatchOrderRole,
  type StableBrokerSnapshot,
} from './broker-reconciler-model'

interface OrderPaginationState {
  readonly rows: readonly Observed<BrokerOrder>[]
  readonly ids: HashSet.HashSet<string>
  readonly cursor: string | undefined
  readonly previousSubmittedAt: string | undefined
  readonly observedAt: string | undefined
}

interface FillPaginationState {
  readonly rows: readonly Observed<FillActivity>[]
  readonly ids: HashSet.HashSet<string>
  readonly cursor: string | undefined
}

type OrderPageDecision =
  | { readonly _tag: 'Continue'; readonly state: OrderPaginationState }
  | { readonly _tag: 'Complete'; readonly read: OrderRead }
type FillPageDecision =
  | { readonly _tag: 'Continue'; readonly state: FillPaginationState }
  | { readonly _tag: 'Complete'; readonly rows: readonly Observed<FillActivity>[] }

interface ValidatedOrderPage {
  readonly rows: readonly Observed<BrokerOrder>[]
  readonly retainedCount: number
  readonly complete: boolean
  readonly nextCursor: string | undefined
  readonly observedAt: string
}

const validateOrderPage = (
  hasId: (id: string) => boolean,
  cursor: string | undefined,
  previousSubmittedAt: string | undefined,
  stateObservedAt: string | undefined,
  limit: number,
  page: ReadResult<readonly BrokerOrder[]>,
): Result.Result<ValidatedOrderPage, ReconciliationError> => {
  const observedAt =
    stateObservedAt === undefined || page.evidence.observedAt > stateObservedAt
      ? page.evidence.observedAt
      : stateObservedAt
  if (page.value.length > limit) {
    return Result.fail(paginationFailure('OrderPageTooLarge', 'Alpaca returned more orders than requested'))
  }
  if (page.value.length === 0) {
    return Result.succeed({
      rows: [],
      retainedCount: 0,
      complete: true,
      nextCursor: undefined,
      observedAt: stateObservedAt ?? observedAt,
    })
  }
  const pageRows: Observed<BrokerOrder>[] = []
  const pageIds = new Set<string>()
  let normalizedPrevious: string | undefined
  let normalizedCursor: string | undefined
  let oldestGroupStart = 0
  let pageOrderCount = 0
  const predecessors = new Set<string>()
  for (let index = 0; index < page.value.length; index += 1) {
    const order = page.value[index]!
    const submittedAt = order.submittedAt
    if (submittedAt === undefined) {
      return Result.fail(
        paginationFailure('OrderSubmittedAtMissing', `Alpaca order ${order.brokerOrderId} is missing submitted_at`),
      )
    }
    const normalizedSubmittedAt = normalizeTimestamp('order-timestamp', order.brokerOrderId, submittedAt)
    if (Result.isFailure(normalizedSubmittedAt)) return Result.fail(normalizedSubmittedAt.failure)
    if (index === 0) {
      if (previousSubmittedAt !== undefined) {
        const parsedPrevious = normalizeTimestamp('order-timestamp', order.brokerOrderId, previousSubmittedAt)
        if (Result.isFailure(parsedPrevious)) return Result.fail(parsedPrevious.failure)
        normalizedPrevious = parsedPrevious.success
      }
      if (cursor !== undefined) {
        const parsedCursor = normalizeTimestamp('order-timestamp', order.brokerOrderId, cursor)
        if (Result.isFailure(parsedCursor)) return Result.fail(parsedCursor.failure)
        normalizedCursor = parsedCursor.success
      }
    }
    if (normalizedPrevious !== undefined && normalizedSubmittedAt.success > normalizedPrevious) {
      return Result.fail(paginationFailure('OrderHistoryNotDescending', 'Alpaca order history is not descending'))
    }
    if (normalizedCursor !== undefined && normalizedSubmittedAt.success >= normalizedCursor) {
      return Result.fail(
        paginationFailure('OrderTimestampCursorDidNotAdvance', 'Alpaca order timestamp cursor did not advance'),
      )
    }
    if (hasId(order.brokerOrderId) || pageIds.has(order.brokerOrderId)) {
      return Result.fail(paginationFailure('DuplicateOrder', `duplicate Alpaca order ${order.brokerOrderId}`))
    }
    if (normalizedPrevious === undefined || normalizedSubmittedAt.success !== normalizedPrevious) {
      oldestGroupStart = pageRows.length
    }
    pageIds.add(order.brokerOrderId)
    pageRows.push({ value: order, evidence: page.evidence })
    normalizedPrevious = normalizedSubmittedAt.success
    pageOrderCount += 1 + (order.legs?.length ?? 0)
    for (const leg of order.legs ?? []) {
      if (leg.replaces !== undefined) predecessors.add(leg.replaces)
    }
  }
  // The limit applies before nesting hides replaced stops. Count their slots here, but
  // only resolve missing orders after pagination, when all standalone IDs are known.
  for (const id of predecessors) {
    if (!pageIds.has(id)) pageOrderCount += 1
  }
  if (pageOrderCount < limit) {
    return Result.succeed({
      rows: pageRows,
      retainedCount: pageRows.length,
      complete: true,
      nextCursor: undefined,
      observedAt,
    })
  }
  // Alpaca orders pages descend by submission time; exclusive `until` excludes every sibling at its timestamp.
  // Defer the entire oldest group so the next page can enumerate hidden siblings before retaining that group.
  // Unique timestamps reread one boundary row per full page. A full one-timestamp page cannot prove completeness.
  const next = oldestGroupStart > 0 ? pageRows[oldestGroupStart - 1]?.value.submittedAt : undefined
  if (next === undefined || next === cursor) {
    return Result.fail(
      paginationFailure(
        'OrderCursorDidNotAdvance',
        'Alpaca order page has no complete submission-time group for a safe cursor',
      ),
    )
  }
  return Result.succeed({
    rows: pageRows,
    retainedCount: oldestGroupStart,
    complete: false,
    nextCursor: next,
    observedAt,
  })
}

export const decideOrderPage = (
  state: OrderPaginationState,
  limit: number,
  page: ReadResult<readonly BrokerOrder[]>,
): Result.Result<OrderPageDecision, ReconciliationError> => {
  const validated = validateOrderPage(
    (id) => HashSet.has(state.ids, id),
    state.cursor,
    state.previousSubmittedAt,
    state.observedAt,
    limit,
    page,
  )
  if (Result.isFailure(validated)) return Result.fail(validated.failure)
  const { rows: pageRows, retainedCount, complete, nextCursor, observedAt } = validated.success
  if (complete) {
    return Result.succeed({
      _tag: 'Complete',
      read: { rows: pageRows.length === 0 ? state.rows : [...state.rows, ...pageRows], observedAt },
    })
  }
  const retained = pageRows.slice(0, retainedCount)
  let ids = state.ids
  for (const row of retained) ids = HashSet.add(ids, row.value.brokerOrderId)
  return Result.succeed({
    _tag: 'Continue',
    state: {
      rows: [...state.rows, ...retained],
      ids,
      cursor: nextCursor,
      previousSubmittedAt: nextCursor,
      observedAt,
    },
  })
}

interface ValidatedFillPage {
  readonly rows: readonly Observed<FillActivity>[]
  readonly nextCursor: string | undefined
}

const validateFillPage = (
  hasId: (id: string) => boolean,
  cursor: string | undefined,
  pageSize: number,
  page: ReadResult<{ readonly items: readonly FillActivity[]; readonly nextPageToken?: string }>,
): Result.Result<ValidatedFillPage, ReconciliationError> => {
  if (page.value.items.length > pageSize) {
    return Result.fail(paginationFailure('FillPageTooLarge', 'Alpaca returned more fills than requested'))
  }
  const pageRows: Observed<FillActivity>[] = []
  const pageIds = new Set<string>()
  for (const fill of page.value.items) {
    if (hasId(fill.activityId) || pageIds.has(fill.activityId)) {
      return Result.fail(paginationFailure('DuplicateFill', `duplicate Alpaca fill ${fill.activityId}`))
    }
    pageIds.add(fill.activityId)
    pageRows.push({ value: fill, evidence: page.evidence })
  }
  const next = page.value.nextPageToken
  if (next === undefined) return Result.succeed({ rows: pageRows, nextCursor: undefined })
  const last = page.value.items[page.value.items.length - 1]?.activityId
  if (page.value.items.length === 0 || next === cursor || next !== last) {
    return Result.fail(paginationFailure('FillCursorDidNotAdvance', 'Alpaca fill cursor did not advance'))
  }
  return Result.succeed({ rows: pageRows, nextCursor: next })
}

export const decideFillPage = (
  state: FillPaginationState,
  pageSize: number,
  page: ReadResult<{ readonly items: readonly FillActivity[]; readonly nextPageToken?: string }>,
): Result.Result<FillPageDecision, ReconciliationError> => {
  const validated = validateFillPage((id) => HashSet.has(state.ids, id), state.cursor, pageSize, page)
  if (Result.isFailure(validated)) return Result.fail(validated.failure)
  const { rows: pageRows, nextCursor } = validated.success
  const rows = [...state.rows, ...pageRows]
  if (nextCursor === undefined) return Result.succeed({ _tag: 'Complete', rows })
  let ids = state.ids
  for (const row of pageRows) ids = HashSet.add(ids, row.value.activityId)
  return Result.succeed({
    _tag: 'Continue',
    state: { rows, ids, cursor: nextCursor },
  })
}

const orderPageConcurrency = 8
const feePageConcurrency = 5

// Hints schedule requests, never supply evidence. Only consume a page if the validated
// predecessor named its exact cursor. Stop speculative requests at the first divergence.
const readCursorPages = <A, E>(
  fetch: (cursor: string | undefined) => Effect.Effect<A, E>,
  advance: (page: A, cursor: string | undefined) => Effect.Effect<string | undefined, ReconciliationError>,
  hints: readonly string[],
  concurrency: number,
  prefetchHead: boolean,
) =>
  Effect.gen(function* () {
    const start = (cursor: string | undefined) => fetch(cursor).pipe(Effect.forkScoped({ startImmediately: true }))
    const consume = (hints: readonly string[], cursor: string | undefined, pages: readonly Fiber.Fiber<A, E>[]) =>
      Effect.gen(function* () {
        let next = cursor
        for (const [index, page] of pages.entries()) {
          if (next === undefined || next !== hints[index]) break
          next = yield* advance(yield* Fiber.join(page), next)
        }
        return next
      })
    const lookahead = prefetchHead ? hints.slice(0, concurrency - 1) : []
    const first = yield* lookahead.length === 0
      ? Effect.gen(function* () {
          const head = yield* fetch(undefined)
          return { head, next: yield* advance(head, undefined) }
        })
      : Effect.scoped(
          Effect.gen(function* () {
            const headFiber = yield* start(undefined)
            const pages = yield* Effect.forEach(lookahead, start)
            const head = yield* Fiber.join(headFiber)
            return { head, next: yield* consume(lookahead, yield* advance(head, undefined), pages) }
          }),
        )
    let cursor = first.next
    for (let offset = lookahead.length; cursor !== undefined && cursor === hints[offset]; offset += concurrency) {
      const batch = hints.slice(offset, offset + concurrency)
      cursor = yield* Effect.scoped(
        Effect.flatMap(Effect.forEach(batch, start), (pages) => consume(batch, cursor, pages)),
      )
    }
    while (cursor !== undefined) cursor = yield* advance(yield* fetch(cursor), cursor)
    return first.head
  })

const isVerifiedReplacedStopPredecessor = (
  id: string,
  successor: BrokerOrder,
  response: Observed<BrokerOrder>,
  notAfter?: string,
): boolean => {
  const prior = response.value
  return (
    prior.brokerOrderId === id &&
    prior.replacedBy === successor.brokerOrderId &&
    alpacaOrderStatusToContract(prior.status) === OrderStatus.Replaced &&
    alpacaOrderTypeToContract(prior.orderType) === OrderType.StopLimit &&
    prior.legs === undefined &&
    prior.filledQuantityAtoms === '0' &&
    prior.accountId === successor.accountId &&
    prior.assetId === successor.assetId &&
    prior.symbol === successor.symbol &&
    prior.side === successor.side &&
    (prior.parentBrokerOrderId === undefined || prior.parentBrokerOrderId === successor.parentBrokerOrderId) &&
    prior.observedAt === response.evidence.observedAt &&
    (notAfter === undefined || response.evidence.observedAt <= notAfter)
  )
}

// Nested order pages can expose only the successor. Complete each history cut before hashing
// it, keeping the replaced stop's own broker evidence separate from the parent page.
const readMissingStopPredecessors = (
  rows: readonly Observed<BrokerOrder>[],
  listed: ReadonlySet<string>,
  orderById: BrokerReadShape['orderById'],
  verifiedPredecessors?: ReadonlyMap<string, Observed<BrokerOrder>>,
  notAfter?: string,
) =>
  Effect.gen(function* () {
    const missing = new Map<string, BrokerOrder>()
    for (const { value: parent } of rows) {
      if (parent.orderClass !== OrderClass.Bracket && parent.orderClass !== OrderClass.OneCancelsOther) continue
      for (const leg of parent.legs ?? []) {
        if (
          alpacaOrderTypeToContract(leg.orderType) !== OrderType.StopLimit ||
          leg.replaces === undefined ||
          listed.has(leg.replaces)
        )
          continue
        if (
          leg.parentBrokerOrderId !== parent.brokerOrderId ||
          leg.replaces === leg.brokerOrderId ||
          missing.has(leg.replaces)
        )
          return yield* validationFailure('UnexpectedOrderEvent', 'Ambiguous replaced stop identity')
        missing.set(leg.replaces, leg)
      }
    }
    return yield* Effect.forEach(
      missing,
      ([id, successor]) =>
        Effect.gen(function* () {
          const cached = verifiedPredecessors?.get(id)
          if (cached !== undefined && isVerifiedReplacedStopPredecessor(id, successor, cached, notAfter)) {
            return cached
          }
          const response = yield* orderById(id)
          if (!isVerifiedReplacedStopPredecessor(id, successor, response))
            return yield* validationFailure('UnexpectedOrderEvent', 'Unverified replaced stop readback')
          return response
        }),
      { concurrency: 4 },
    )
  })

const readOrderPages = (
  read: BrokerReadShape,
  until: string,
  cursorHints: readonly string[],
  prefetchHead: boolean,
  verifiedReplacedStops?: ReadonlyMap<string, Observed<BrokerOrder>>,
  verifiedReplacedStopsNotAfter?: string,
): Effect.Effect<
  {
    readonly history: OrderRead
    readonly recentOrders: ReadResult<readonly BrokerOrder[]>
    readonly cursors: readonly string[]
    readonly replacedStopPredecessors: readonly Observed<BrokerOrder>[]
  },
  BrokerReadError | ReconciliationError
> =>
  Effect.gen(function* () {
    const limit = ordersPageSize
    const fetchPage = (cursor: string | undefined) =>
      read.orders({
        status: OrderCollection.All,
        direction: SortDirection.Descending,
        limit,
        until: cursor ?? until,
      })

    const rows: Observed<BrokerOrder>[] = []
    const ids = new Set<string>()
    let observedAt: string | undefined
    const cursors: string[] = []

    const applyPage = (page: ReadResult<readonly BrokerOrder[]>, cursor: string | undefined) =>
      Effect.fromResult(validateOrderPage((id) => ids.has(id), cursor, cursor, observedAt, limit, page)).pipe(
        Effect.map((validated) => {
          observedAt = validated.observedAt
          for (let index = 0; index < validated.retainedCount; index += 1) {
            const row = validated.rows[index]!
            rows.push(row)
            ids.add(row.value.brokerOrderId)
          }
          if (validated.nextCursor !== undefined) cursors.push(validated.nextCursor)
          return validated.nextCursor
        }),
      )

    const firstPage = yield* readCursorPages(fetchPage, applyPage, cursorHints, orderPageConcurrency, prefetchHead)
    const replacedStopPredecessors = yield* readMissingStopPredecessors(
      rows,
      ids,
      read.orderById,
      verifiedReplacedStops,
      verifiedReplacedStopsNotAfter,
    )
    for (const prior of replacedStopPredecessors) {
      rows.push(prior)
      if (observedAt === undefined || prior.evidence.observedAt > observedAt) observedAt = prior.evidence.observedAt
    }
    return {
      history: { rows, observedAt: observedAt ?? firstPage.evidence.observedAt },
      recentOrders: { value: firstPage.value.slice(0, 1), evidence: firstPage.evidence },
      cursors,
      replacedStopPredecessors,
    }
  })

const readFillPages = (
  read: BrokerReadShape,
  until: string,
): Effect.Effect<
  { readonly rows: readonly Observed<FillActivity>[]; readonly recentFills: ReadResult<FillActivityPage> },
  BrokerReadError | ReconciliationError
> =>
  Effect.gen(function* () {
    const pageSize = fillsPageSize
    const rows: Observed<FillActivity>[] = []
    const ids = new Set<string>()
    let cursor: string | undefined
    while (true) {
      const page = yield* read.fillActivities({
        direction: SortDirection.Ascending,
        pageSize,
        until,
        ...(cursor === undefined ? {} : { pageToken: cursor }),
      })
      const validated = yield* Effect.fromResult(validateFillPage((id) => ids.has(id), cursor, pageSize, page))
      for (const row of validated.rows) {
        rows.push(row)
        ids.add(row.value.activityId)
      }
      if (validated.nextCursor === undefined) {
        const latest = rows.at(-1)
        return {
          rows,
          recentFills: {
            value:
              latest === undefined ? { items: [] } : { items: [latest.value], nextPageToken: latest.value.activityId },
            evidence: latest?.evidence ?? page.evidence,
          },
        }
      }
      cursor = validated.nextCursor
    }
  })

export const makeFeePageReader = () => {
  const hints = Ref.makeUnsafe<readonly string[]>([])
  return (read: BrokerReadShape) =>
    Effect.gen(function* () {
      const currentHints = yield* Ref.get(hints)
      const rows: Observed<FeeActivity>[] = []
      const ids = new Set<string>()
      const cursors: string[] = []
      yield* readCursorPages(
        (cursor) =>
          read.feeActivities({
            direction: SortDirection.Ascending,
            pageSize: fillsPageSize,
            ...(cursor === undefined ? {} : { pageToken: cursor }),
          }),
        (page, cursor) =>
          Effect.gen(function* () {
            if (page.value.items.length > fillsPageSize)
              return yield* paginationFailure('InvalidFeeHistory', 'fee history page exceeded its requested size')
            for (const fee of page.value.items) {
              if (fee.date > page.evidence.observedAt.slice(0, 10))
                return yield* paginationFailure(
                  'InvalidFeeHistory',
                  'fee history contains a date after its UTC capture cut',
                )
              if (ids.has(fee.activityId))
                return yield* paginationFailure('InvalidFeeHistory', 'fee history repeated an activity identity')
              ids.add(fee.activityId)
              rows.push({ value: fee, evidence: page.evidence })
            }
            const next = page.value.nextPageToken
            if (next !== undefined) {
              if (next === cursor || next !== page.value.items.at(-1)?.activityId)
                return yield* paginationFailure('InvalidFeeHistory', 'fee history cursor did not advance')
              cursors.push(next)
            }
            return next
          }),
        currentHints,
        feePageConcurrency,
        true,
      )
      yield* Ref.set(hints, cursors)
      return rows
    })
}

type ReadPaperActivities =
  | {
      readonly _tag: 'Complete'
      readonly read: Effect.Effect<
        {
          readonly cut: AccountActivityCut
          readonly fees: readonly Observed<FeeActivity>[]
          readonly pendingCashFeeCount: number
        },
        BrokerReadError | ReconciliationError
      >
    }
  | {
      readonly _tag: 'RetainedFees'
      readonly read: Effect.Effect<
        {
          readonly fees: readonly Observed<FeeActivity>[]
          readonly pendingCashFeeCount: number
        },
        BrokerReadError | ReconciliationError
      >
    }

const readHistory = (
  read: BrokerReadShape,
  until: string,
  paperActivities: ReadPaperActivities | undefined,
  orderCursorHints: readonly string[],
  readFees: Effect.Effect<readonly Observed<FeeActivity>[], BrokerReadError | ReconciliationError>,
  prefetchOrderHead = false,
  verifiedReplacedStops?: ReadonlyMap<string, Observed<BrokerOrder>>,
  verifiedReplacedStopsNotAfter?: string,
) =>
  Effect.all(
    {
      orders: readOrderPages(
        read,
        until,
        orderCursorHints,
        prefetchOrderHead,
        verifiedReplacedStops,
        verifiedReplacedStopsNotAfter,
      ),
      activities:
        paperActivities === undefined
          ? Effect.all({ fills: readFillPages(read, until), fees: readFees }, { concurrency: 2 }).pipe(
              Effect.map((activities) => ({ ...activities, pendingCashFeeCount: 0 })),
            )
          : paperActivities._tag === 'RetainedFees'
            ? Effect.all({ fills: readFillPages(read, until), fees: paperActivities.read }, { concurrency: 2 }).pipe(
                Effect.map(({ fills, fees: { fees, pendingCashFeeCount } }) => ({
                  fills,
                  fees,
                  pendingCashFeeCount,
                })),
              )
            : paperActivities.read.pipe(
                Effect.map(({ cut, fees, pendingCashFeeCount }) => ({
                  fills: {
                    rows: cut.fills,
                    recentFills: {
                      value: { items: cut.fills.slice(-1).map(({ value }) => value) },
                      evidence: cut.evidence,
                    },
                  },
                  fees,
                  pendingCashFeeCount,
                })),
              ),
    },
    { concurrency: 2 },
  ).pipe(
    Effect.map(({ orders, activities: { fills, fees, pendingCashFeeCount } }) => ({
      history: { orders: orders.history, fills: fills.rows, fees },
      recentOrders: orders.recentOrders,
      recentFills: fills.recentFills,
      pendingCashFeeCount,
      orderPageCursors: orders.cursors,
      replacedStopPredecessors: orders.replacedStopPredecessors,
    })),
  )

const historyHashResult = (history: BrokerHistory): Result.Result<string, HistoryHashFailure> =>
  pipe(
    Result.try({
      try: () => ({
        schemaVersion: 'bayn.paper-broker-history.v2',
        fees: history.fees
          .map(({ value }) => value)
          .sort((left, right) => compareText(left.activityId, right.activityId)),
        orders: history.orders.rows
          .map(({ value }) => {
            const { observedAt: _observedAt, legs, ...material } = value
            return {
              ...material,
              ...(legs === undefined ? {} : { legs: legs.map(({ observedAt: _legObservedAt, ...leg }) => leg) }),
            }
          })
          .sort((left, right) => compareText(left.brokerOrderId, right.brokerOrderId)),
        fills: history.fills
          .map(({ value }) => value)
          .sort((left, right) => compareText(left.activityId, right.activityId)),
      }),
      catch: (cause): HistoryHashFailure => ({ _tag: 'HistoryMaterializationFailed', cause }),
    }),
    Result.flatMap((material) =>
      pipe(
        canonicalHashV1Result(material),
        Result.mapError((cause): HistoryHashFailure => ({ _tag: 'HistoryCanonicalizationFailed', cause })),
      ),
    ),
  )

const decideStableHistoryWithHash = (
  before: BrokerHistory,
  after: BrokerHistory,
  knownBeforeHash?: string,
): Result.Result<{ readonly history: BrokerHistory; readonly historyHash: string }, ReconciliationError> =>
  Result.gen(function* () {
    const beforeHash =
      knownBeforeHash ??
      (yield* pipe(
        historyHashResult(before),
        Result.mapError((error) => historyHashFailure('before', error)),
      ))
    const afterHash = yield* pipe(
      historyHashResult(after),
      Result.mapError((error) => historyHashFailure('after', error)),
    )
    if (beforeHash !== afterHash) {
      return yield* Result.fail(snapshotFailure('HistoryChanged', 'broker history changed during reconciliation'))
    }
    const filledByOrder = new Map<string, bigint>()
    for (const { value: fill } of after.fills) {
      filledByOrder.set(fill.brokerOrderId, (filledByOrder.get(fill.brokerOrderId) ?? 0n) + BigInt(fill.quantityAtoms))
    }
    const unmatched = new Set(filledByOrder.keys())
    for (const { value: order } of after.orders.rows) {
      const checkMember = (member: BrokerOrder, isLeg: boolean): Result.Result<void, ReconciliationError> => {
        const orderQuantity = BigInt(member.filledQuantityAtoms)
        const fillQuantity = filledByOrder.get(member.brokerOrderId) ?? 0n
        if (orderQuantity !== fillQuantity) {
          return Result.fail(
            new ReconciliationError({
              operation: 'snapshot',
              message: 'broker order quantities and fill activities have not converged',
              failure: {
                _tag: 'Snapshot',
                reason: 'FillActivitiesPending',
                fillMismatch: {
                  activityRelation: !filledByOrder.has(member.brokerOrderId)
                    ? FillActivityRelation.NoMatchingFills
                    : fillQuantity < orderQuantity
                      ? FillActivityRelation.BelowOrder
                      : FillActivityRelation.AboveOrder,
                  orderRole: isLeg ? FillMismatchOrderRole.Leg : FillMismatchOrderRole.Order,
                  orderStatus: alpacaOrderStatusToContract(member.status),
                },
              },
            }),
          )
        }
        unmatched.delete(member.brokerOrderId)
        return Result.succeed(undefined)
      }
      yield* checkMember(order, false)
      if (order.legs !== undefined) {
        for (const leg of order.legs) yield* checkMember(leg, true)
      }
    }
    if (unmatched.size > 0) {
      return yield* Result.fail(snapshotFailure('FillOrderMissing', 'Broker fill has no order in the complete history'))
    }
    return { history: after, historyHash: afterHash }
  })

export const decideStableHistory = (
  before: BrokerHistory,
  after: BrokerHistory,
): Result.Result<BrokerHistory, ReconciliationError> =>
  Result.map(decideStableHistoryWithHash(before, after), ({ history }) => history)

interface BrokerSnapshotCapture {
  readonly snapshot: StableBrokerSnapshot
  readonly recentOrders: ReadResult<readonly BrokerOrder[]>
  readonly recentFills: ReadResult<FillActivityPage>
  readonly pendingCashFeeCount: number
  readonly orderPageCursors: readonly string[]
  readonly historyHash: string
  readonly replacedStopPredecessors: readonly Observed<BrokerOrder>[]
}

export function readBrokerSnapshotOnce(
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  previous: BrokerHistory | undefined,
  paperActivities?: ReadPaperActivities,
  orderCursorHints?: readonly string[],
  previousHistoryHash?: string,
  readFees?: Effect.Effect<readonly Observed<FeeActivity>[], BrokerReadError | ReconciliationError>,
): Effect.Effect<BrokerSnapshotCapture, BrokerReadError | ReconciliationError>
export function readBrokerSnapshotOnce(
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  previous: BrokerHistory | undefined,
  paperActivities: ReadPaperActivities | undefined,
  orderCursorHints: readonly string[] | undefined,
  previousHistoryHash: string | undefined,
  readFees: Effect.Effect<readonly Observed<FeeActivity>[], BrokerReadError | ReconciliationError> | undefined,
  readOpenOrders: Effect.Effect<ReadResult<readonly BrokerOrder[]>, BrokerReadError>,
  verifiedReplacedStops?: ReadonlyMap<string, Observed<BrokerOrder>>,
  verifiedReplacedStopsNotAfter?: string,
): Effect.Effect<
  BrokerSnapshotCapture & { readonly openOrders: ReadResult<readonly BrokerOrder[]> },
  BrokerReadError | ReconciliationError
>
export function readBrokerSnapshotOnce(
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  previous: BrokerHistory | undefined,
  paperActivities?: ReadPaperActivities,
  orderCursorHints: readonly string[] = [],
  previousHistoryHash?: string,
  readFees: Effect.Effect<
    readonly Observed<FeeActivity>[],
    BrokerReadError | ReconciliationError
  > = makeFeePageReader()(read),
  readOpenOrders?: Effect.Effect<ReadResult<readonly BrokerOrder[]>, BrokerReadError>,
  verifiedReplacedStops?: ReadonlyMap<string, Observed<BrokerOrder>>,
  verifiedReplacedStopsNotAfter?: string,
) {
  return Effect.gen(function* () {
    const beforeUntil = yield* now
    let before: BrokerHistory
    let afterCursorHints: readonly string[]
    let beforeHash: string | undefined
    if (previous !== undefined) {
      before = previous
      afterCursorHints = orderCursorHints
      beforeHash = previousHistoryHash
    } else {
      const beforeRead = yield* readHistory(
        read,
        beforeUntil,
        paperActivities,
        orderCursorHints,
        readFees,
        false,
        verifiedReplacedStops,
        verifiedReplacedStopsNotAfter,
      )
      before = beforeRead.history
      afterCursorHints = beforeRead.orderPageCursors
    }
    const { account, positions, ...extra } =
      readOpenOrders === undefined
        ? yield* Effect.all({ account: read.account, positions: read.positions }, { concurrency: 2 })
        : yield* Effect.all(
            { account: read.account, positions: read.positions, openOrders: readOpenOrders },
            { concurrency: 3 },
          )
    const afterUntil = yield* now
    // The before evidence, freshly read or retained by the owner, established these boundaries.
    // Overlap the after head with the hinted pages, then verify the entire chain independently.
    const after = yield* readHistory(
      read,
      afterUntil,
      paperActivities,
      afterCursorHints,
      readFees,
      true,
      verifiedReplacedStops,
      verifiedReplacedStopsNotAfter,
    )
    const { history, historyHash } = yield* Effect.fromResult(
      decideStableHistoryWithHash(before, after.history, beforeHash),
    )
    // Project recent-history probes only from the complete, verified after-cut. Retain the actual page's
    // response evidence, including empty history, instead of issuing independent overlapping HTTP reads.
    return {
      snapshot: { account, positions, history },
      recentOrders: after.recentOrders,
      recentFills: after.recentFills,
      pendingCashFeeCount: after.pendingCashFeeCount,
      orderPageCursors: after.orderPageCursors,
      historyHash,
      replacedStopPredecessors: after.replacedStopPredecessors,
      ...extra,
    }
  })
}

export const readReconciliationSnapshot = (
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  waitForRetry: (milliseconds: number) => Effect.Effect<void, BrokerReadError | ReconciliationError> = Effect.sleep,
): Effect.Effect<
  Effect.Success<BrokerReadProjection['reconciliationSnapshot']>,
  BrokerReadError | ReconciliationError
> =>
  read.projection?.reconciliationSnapshot ??
  readBrokerSnapshotOnce(read, now, undefined).pipe(
    Effect.map((value) => ({ snapshot: value.snapshot, complete: Effect.void })),
    Effect.retry(
      Schedule.recurs(2).pipe(
        Schedule.while(({ input: cause }) =>
          Effect.succeed(
            cause instanceof ReconciliationError &&
              cause.failure?._tag === 'Snapshot' &&
              (cause.failure.reason === 'HistoryChanged' || cause.failure.reason === 'FillActivitiesPending'),
          ),
        ),
        Schedule.tap(() => waitForRetry(500)),
      ),
    ),
  )

export const readStableBrokerSnapshot = (
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  waitForRetry: (milliseconds: number) => Effect.Effect<void, BrokerReadError | ReconciliationError> = Effect.sleep,
): Effect.Effect<StableBrokerSnapshot, BrokerReadError | ReconciliationError> =>
  readReconciliationSnapshot(read, now, waitForRetry).pipe(Effect.map(({ snapshot }) => snapshot))
