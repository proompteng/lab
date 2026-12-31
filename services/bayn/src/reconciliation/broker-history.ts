import { Effect, Exit, Fiber, HashSet, Ref, Result, Schedule, pipe } from 'effect'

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
import { yieldToEventLoop } from '../event-loop-yield'
import { canonicalHashV1Effect, canonicalHashV1Result } from '../hash'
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
const orderHeadAnchorHeadroom = 80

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

// Choose an exclusive timestamp boundary with headroom below the page tail so up to
// `orderHeadAnchorHeadroom - 1` newly submitted orders still overlap anchor[0] on page 1.
const findOrderHeadAnchor = (
  validated: ValidatedOrderPage,
  normalizedTimes: readonly string[],
  headroom = orderHeadAnchorHeadroom,
): { readonly retainedCount: number; readonly nextCursor: string } | undefined => {
  if (validated.complete || validated.nextCursor === undefined) return undefined
  const limit = Math.min(validated.retainedCount, Math.max(1, validated.rows.length - headroom))
  for (let index = limit; index > 0; index -= 1) {
    const current = normalizedTimes[index]
    const previous = normalizedTimes[index - 1]
    const boundary = validated.rows[index - 1]?.value.submittedAt
    if (current !== undefined && previous !== undefined && current !== previous && boundary !== undefined) {
      return { retainedCount: index, nextCursor: boundary }
    }
  }
  return undefined
}

const normalizeValidatedOrderTimes = (
  rows: readonly Observed<BrokerOrder>[],
): Result.Result<readonly string[], ReconciliationError> =>
  Result.gen(function* () {
    const times: string[] = []
    for (const row of rows) {
      const submittedAt = row.value.submittedAt
      if (submittedAt === undefined) {
        return yield* Result.fail(
          paginationFailure(
            'OrderSubmittedAtMissing',
            `Alpaca order ${row.value.brokerOrderId} is missing submitted_at`,
          ),
        )
      }
      times.push(yield* normalizeTimestamp('order-timestamp', row.value.brokerOrderId, submittedAt))
    }
    return times
  })

// Nested order pages can expose only the successor. Complete each history cut before hashing
// it, keeping the replaced stop's own broker evidence separate from the parent page.
const readMissingStopPredecessors = (
  rows: readonly Observed<BrokerOrder>[],
  listed: ReadonlySet<string>,
  orderById: BrokerReadShape['orderById'],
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
          const response = yield* orderById(id)
          const prior = response.value
          if (
            prior.brokerOrderId !== id ||
            prior.replacedBy !== successor.brokerOrderId ||
            alpacaOrderStatusToContract(prior.status) !== OrderStatus.Replaced ||
            alpacaOrderTypeToContract(prior.orderType) !== OrderType.StopLimit ||
            prior.legs !== undefined ||
            prior.filledQuantityAtoms !== '0' ||
            prior.accountId !== successor.accountId ||
            prior.assetId !== successor.assetId ||
            prior.symbol !== successor.symbol ||
            prior.side !== successor.side ||
            (prior.parentBrokerOrderId !== undefined && prior.parentBrokerOrderId !== successor.parentBrokerOrderId)
          )
            return yield* validationFailure('UnexpectedOrderEvent', 'Unverified replaced stop readback')
          return response
        }),
      { concurrency: 4 },
    )
  })

interface OrderPageHints {
  orders: readonly string[]
}

const readOrderPages = (
  read: BrokerReadShape,
  until: string,
  pages: OrderPageHints,
  prefetchHead: boolean,
  useHeadAnchor = false,
): Effect.Effect<
  {
    readonly history: OrderRead
    readonly recentOrders: ReadResult<readonly BrokerOrder[]>
    readonly missingPredecessorReads: number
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

    const retainValidated = (validated: ValidatedOrderPage, count: number, nextCursor: string | undefined) => {
      observedAt = validated.observedAt
      for (let index = 0; index < count; index += 1) {
        const row = validated.rows[index]!
        rows.push(row)
        ids.add(row.value.brokerOrderId)
      }
      if (nextCursor !== undefined) cursors.push(nextCursor)
      return nextCursor
    }

    const applyPage = (page: ReadResult<readonly BrokerOrder[]>, cursor: string | undefined) =>
      Effect.fromResult(validateOrderPage((id) => ids.has(id), cursor, cursor, observedAt, limit, page)).pipe(
        Effect.map((validated) => retainValidated(validated, validated.retainedCount, validated.nextCursor)),
      )

    const hints = pages.orders
    const applyHeadPage = (page: ReadResult<readonly BrokerOrder[]>) =>
      Effect.gen(function* () {
        const validated = yield* Effect.fromResult(
          validateOrderPage((id) => ids.has(id), undefined, undefined, observedAt, limit, page),
        )
        if (validated.complete) {
          return retainValidated(validated, validated.retainedCount, undefined)
        }
        const normalizedTimes = yield* Effect.fromResult(normalizeValidatedOrderTimes(validated.rows))
        const anchor0 = hints[0]
        if (anchor0 !== undefined) {
          const normalizedAnchor0 = yield* Effect.fromResult(normalizeTimestamp('order-timestamp', 'anchor-0', anchor0))
          if (validated.nextCursor === anchor0) {
            return retainValidated(validated, validated.retainedCount, anchor0)
          }
          // Proof of completeness: Alpaca `until` is strictly exclusive (`submittedAt < anchor0`),
          // so finding any row strictly older than `anchor0` on page 1 guarantees every order with
          // `submittedAt >= anchor0` (including all siblings at `anchor0`) was enumerated on page 1.
          const spliceIndex = normalizedTimes.findIndex((time) => time < normalizedAnchor0)
          if (spliceIndex > 0) {
            return retainValidated(validated, spliceIndex, anchor0)
          }
        }
        const headAnchor = useHeadAnchor ? findOrderHeadAnchor(validated, normalizedTimes) : undefined
        if (headAnchor !== undefined) {
          return retainValidated(validated, headAnchor.retainedCount, headAnchor.nextCursor)
        }
        return retainValidated(validated, validated.retainedCount, validated.nextCursor)
      })

    // An interrupted scan may have discovered a shifted head. Keep only the request boundaries
    // from validated pages, preserving a longer previous chain if its prefix still matches.
    const firstPage = yield* Effect.gen(function* () {
      const start = (cursor: string | undefined) =>
        fetchPage(cursor).pipe(Effect.forkScoped({ startImmediately: true }))
      const consume = (
        batchHints: readonly string[],
        cursor: string | undefined,
        prefetched: readonly Fiber.Fiber<ReadResult<readonly BrokerOrder[]>, BrokerReadError>[],
      ) =>
        Effect.gen(function* () {
          let next = cursor
          for (const [index, pageFiber] of prefetched.entries()) {
            if (next === undefined || next !== batchHints[index]) break
            next = yield* applyPage(yield* Fiber.join(pageFiber), next)
          }
          return next
        })
      const lookahead = prefetchHead ? hints.slice(0, orderPageConcurrency - 1) : []
      const first = yield* lookahead.length === 0
        ? Effect.gen(function* () {
            const head = yield* fetchPage(undefined)
            return { head, next: yield* applyHeadPage(head) }
          })
        : Effect.scoped(
            Effect.gen(function* () {
              const headFiber = yield* start(undefined)
              const prefetched = yield* Effect.forEach(lookahead, start)
              const head = yield* Fiber.join(headFiber)
              return { head, next: yield* consume(lookahead, yield* applyHeadPage(head), prefetched) }
            }),
          )
      let cursor = first.next
      for (
        let offset = lookahead.length;
        cursor !== undefined && cursor === hints[offset];
        offset += orderPageConcurrency
      ) {
        const batch = hints.slice(offset, offset + orderPageConcurrency)
        cursor = yield* Effect.scoped(
          Effect.flatMap(Effect.forEach(batch, start), (prefetched) => consume(batch, cursor, prefetched)),
        )
      }
      while (cursor !== undefined) cursor = yield* applyPage(yield* fetchPage(cursor), cursor)
      return first.head
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isSuccess(exit) || cursors.some((cursor, i) => cursor !== hints[i])) pages.orders = cursors
        }),
      ),
    )
    const missingPredecessors = yield* readMissingStopPredecessors(rows, ids, read.orderById)
    for (const prior of missingPredecessors) {
      rows.push(prior)
      if (observedAt === undefined || prior.evidence.observedAt > observedAt) observedAt = prior.evidence.observedAt
    }
    return {
      history: { rows, observedAt: observedAt ?? firstPage.evidence.observedAt },
      recentOrders: { value: firstPage.value.slice(0, 1), evidence: firstPage.evidence },
      missingPredecessorReads: missingPredecessors.length,
    }
  })

const readFillPages = (
  read: BrokerReadShape,
  until: string,
): Effect.Effect<
  {
    readonly rows: readonly Observed<FillActivity>[]
    readonly recentFills: ReadResult<FillActivityPage>
    readonly pageReads: number
  },
  BrokerReadError | ReconciliationError
> =>
  Effect.gen(function* () {
    const pageSize = fillsPageSize
    const rows: Observed<FillActivity>[] = []
    const ids = new Set<string>()
    let cursor: string | undefined
    let pageReads = 0
    while (true) {
      pageReads += 1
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
          pageReads,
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
  pages: OrderPageHints,
  readFees: Effect.Effect<readonly Observed<FeeActivity>[], BrokerReadError | ReconciliationError>,
  prefetchOrderHead = false,
  useOrderHeadAnchor = false,
) =>
  Effect.all(
    {
      orders: readOrderPages(read, until, pages, prefetchOrderHead, useOrderHeadAnchor),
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
                    pageReads: 0,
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
      missingPredecessorReads: orders.missingPredecessorReads,
      fillPageReads: fills.pageReads,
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

const historyAsyncChunkSize = 256

const historyMaterialEffect = (
  history: BrokerHistory,
): Effect.Effect<
  {
    readonly schemaVersion: 'bayn.paper-broker-history.v2'
    readonly fees: FeeActivity[]
    readonly orders: readonly Record<string, unknown>[]
    readonly fills: FillActivity[]
  },
  HistoryHashFailure
> =>
  Effect.gen(function* () {
    const orderRows = history.orders.rows
    const fillRows = history.fills
    const feeRows = history.fees
    const orders: Record<string, unknown>[] = []
    for (let start = 0; start < orderRows.length; start += historyAsyncChunkSize) {
      const end = Math.min(start + historyAsyncChunkSize, orderRows.length)
      yield* Effect.try({
        try: () => {
          for (let index = start; index < end; index++) {
            const value = orderRows[index]!.value
            const { observedAt: _observedAt, legs, ...material } = value
            orders.push({
              ...material,
              ...(legs === undefined ? {} : { legs: legs.map(({ observedAt: _legObservedAt, ...leg }) => leg) }),
            })
          }
        },
        catch: (cause): HistoryHashFailure => ({ _tag: 'HistoryMaterializationFailed', cause }),
      })
      if (end < orderRows.length) yield* yieldToEventLoop
    }
    const fills: FillActivity[] = []
    for (let start = 0; start < fillRows.length; start += historyAsyncChunkSize) {
      const end = Math.min(start + historyAsyncChunkSize, fillRows.length)
      yield* Effect.try({
        try: () => {
          for (let index = start; index < end; index++) fills.push(fillRows[index]!.value)
        },
        catch: (cause): HistoryHashFailure => ({ _tag: 'HistoryMaterializationFailed', cause }),
      })
      if (end < fillRows.length) yield* yieldToEventLoop
    }
    const { sortedOrders, sortedFills, sortedFees } = yield* Effect.try({
      try: () => {
        orders.sort((left, right) => compareText(String(left['brokerOrderId']), String(right['brokerOrderId'])))
        fills.sort((left, right) => compareText(left.activityId, right.activityId))
        const fees = feeRows
          .map(({ value }) => value)
          .sort((left, right) => compareText(left.activityId, right.activityId))
        return { sortedOrders: orders, sortedFills: fills, sortedFees: fees }
      },
      catch: (cause): HistoryHashFailure => ({ _tag: 'HistoryMaterializationFailed', cause }),
    })
    return {
      schemaVersion: 'bayn.paper-broker-history.v2' as const,
      fees: sortedFees,
      orders: sortedOrders,
      fills: sortedFills,
    }
  })

const historyHashEffect = (history: BrokerHistory): Effect.Effect<string, HistoryHashFailure> =>
  historyMaterialEffect(history).pipe(
    Effect.flatMap((material) =>
      canonicalHashV1Effect(material).pipe(
        Effect.mapError((cause): HistoryHashFailure => ({ _tag: 'HistoryCanonicalizationFailed', cause })),
      ),
    ),
  )

const decideStableHistoryWithHashEffect = (
  before: BrokerHistory,
  after: BrokerHistory,
  knownBeforeHash?: string,
): Effect.Effect<{ readonly history: BrokerHistory; readonly historyHash: string }, ReconciliationError> =>
  Effect.gen(function* () {
    const beforeHash =
      knownBeforeHash ??
      (yield* historyHashEffect(before).pipe(Effect.mapError((error) => historyHashFailure('before', error))))
    if (
      knownBeforeHash === undefined &&
      (before.orders.rows.length >= historyAsyncChunkSize || before.fills.length >= historyAsyncChunkSize)
    ) {
      yield* yieldToEventLoop
    }
    const afterHash = yield* historyHashEffect(after).pipe(
      Effect.mapError((error) => historyHashFailure('after', error)),
    )
    if (beforeHash !== afterHash) {
      return yield* snapshotFailure('HistoryChanged', 'broker history changed during reconciliation')
    }
    if (after.orders.rows.length >= historyAsyncChunkSize || after.fills.length >= historyAsyncChunkSize) {
      yield* yieldToEventLoop
    }
    const filledByOrder = new Map<string, bigint>()
    for (let start = 0; start < after.fills.length; start += historyAsyncChunkSize * 2) {
      const end = Math.min(start + historyAsyncChunkSize * 2, after.fills.length)
      for (let index = start; index < end; index++) {
        const fill = after.fills[index]!.value
        filledByOrder.set(
          fill.brokerOrderId,
          (filledByOrder.get(fill.brokerOrderId) ?? 0n) + BigInt(fill.quantityAtoms),
        )
      }
      if (end < after.fills.length) yield* yieldToEventLoop
    }
    const unmatched = new Set(filledByOrder.keys())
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
    for (let start = 0; start < after.orders.rows.length; start += historyAsyncChunkSize * 2) {
      const end = Math.min(start + historyAsyncChunkSize * 2, after.orders.rows.length)
      for (let index = start; index < end; index++) {
        const order = after.orders.rows[index]!.value
        yield* Effect.fromResult(checkMember(order, false))
        if (order.legs !== undefined) {
          for (const leg of order.legs) yield* Effect.fromResult(checkMember(leg, true))
        }
      }
      if (end < after.orders.rows.length) yield* yieldToEventLoop
    }
    if (unmatched.size > 0) {
      return yield* snapshotFailure('FillOrderMissing', 'Broker fill has no order in the complete history')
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
  readonly historyHash: string
}

export function readBrokerSnapshotOnce(
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  previous: BrokerHistory | undefined,
  paperActivities?: ReadPaperActivities,
  pageHints?: OrderPageHints,
  previousHistoryHash?: string,
  readFees?: Effect.Effect<readonly Observed<FeeActivity>[], BrokerReadError | ReconciliationError>,
): Effect.Effect<BrokerSnapshotCapture, BrokerReadError | ReconciliationError>
export function readBrokerSnapshotOnce(
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  previous: BrokerHistory | undefined,
  paperActivities: ReadPaperActivities | undefined,
  pageHints: OrderPageHints | undefined,
  previousHistoryHash: string | undefined,
  readFees: Effect.Effect<readonly Observed<FeeActivity>[], BrokerReadError | ReconciliationError> | undefined,
  readOpenOrders: Effect.Effect<ReadResult<readonly BrokerOrder[]>, BrokerReadError>,
  canSlideHistory?: (estimatedAdditionalReads: number) => Effect.Effect<boolean, BrokerReadError>,
): Effect.Effect<
  BrokerSnapshotCapture & { readonly openOrders: ReadResult<readonly BrokerOrder[]> },
  BrokerReadError | ReconciliationError
>
export function readBrokerSnapshotOnce(
  read: BrokerReadShape,
  now: Effect.Effect<string, ReconciliationError>,
  previous: BrokerHistory | undefined,
  paperActivities?: ReadPaperActivities,
  pageHints?: OrderPageHints,
  previousHistoryHash?: string,
  readFees: Effect.Effect<
    readonly Observed<FeeActivity>[],
    BrokerReadError | ReconciliationError
  > = makeFeePageReader()(read),
  readOpenOrders?: Effect.Effect<ReadResult<readonly BrokerOrder[]>, BrokerReadError>,
  canSlideHistory?: (estimatedAdditionalReads: number) => Effect.Effect<boolean, BrokerReadError>,
) {
  return Effect.gen(function* () {
    const readBracketSnapshot = () =>
      readOpenOrders === undefined
        ? Effect.all({ account: read.account, positions: read.positions }, { concurrency: 2 })
        : Effect.all(
            { account: read.account, positions: read.positions, openOrders: readOpenOrders },
            { concurrency: 3 },
          )
    const beforeUntil = yield* now
    let before: BrokerHistory
    const pages = pageHints ?? { orders: [] }
    let beforeHash: string | undefined
    if (previous !== undefined) {
      before = previous
      beforeHash = previousHistoryHash
    } else {
      before = (yield* readHistory(
        read,
        beforeUntil,
        paperActivities,
        pages,
        readFees,
        pages.orders.length > 0,
        pageHints !== undefined,
      )).history
    }
    const { account, positions, ...extra } = yield* readBracketSnapshot()
    const afterUntil = yield* now
    // The before evidence, freshly read or retained by the owner, established these boundaries.
    // Overlap the after head with the hinted pages, then verify the entire chain independently.
    const after = yield* readHistory(read, afterUntil, paperActivities, pages, readFees, true, pageHints !== undefined)
    const stable = yield* decideStableHistoryWithHashEffect(before, after.history, beforeHash).pipe(Effect.result)
    if (Result.isSuccess(stable)) {
      const { history, historyHash } = stable.success
      // Project recent-history probes only from the complete, verified after-cut. Retain the actual page's
      // response evidence, including empty history, instead of issuing independent overlapping HTTP reads.
      return {
        snapshot: { account, positions, history },
        recentOrders: after.recentOrders,
        recentFills: after.recentFills,
        pendingCashFeeCount: after.pendingCashFeeCount,
        historyHash,
        ...extra,
      }
    }
    const canSlide =
      previous === undefined &&
      canSlideHistory !== undefined &&
      stable.failure.failure?._tag === 'Snapshot' &&
      stable.failure.failure.reason === 'HistoryChanged'
    const estimatedSlideReads =
      (readOpenOrders === undefined ? 2 : 3) +
      pages.orders.length +
      1 +
      after.missingPredecessorReads +
      (paperActivities?._tag === 'Complete'
        ? 0
        : after.fillPageReads + Math.floor(after.history.fees.length / fillsPageSize) + 1)
    if (!canSlide || !(yield* canSlideHistory(estimatedSlideReads))) return yield* stable.failure
    // A fresh post-mutation cut can read pre-convergence history before the bracket and converged
    // history after it. Allow at most one slide while the caller confirms the ticket is unfenced.
    const afterHash = yield* historyHashEffect(after.history).pipe(
      Effect.mapError((error) => historyHashFailure('after', error)),
    )
    yield* Effect.annotateCurrentSpan('broker.history.bracket_slide_used', true).pipe(Effect.ignoreCause)
    const { account: slidAccount, positions: slidPositions, ...slidExtra } = yield* readBracketSnapshot()
    const slidAfterUntil = yield* now
    const slidAfter = yield* readHistory(
      read,
      slidAfterUntil,
      paperActivities,
      pages,
      readFees,
      true,
      pageHints !== undefined,
    )
    const { history, historyHash } = yield* decideStableHistoryWithHashEffect(
      after.history,
      slidAfter.history,
      afterHash,
    )
    return {
      snapshot: { account: slidAccount, positions: slidPositions, history },
      recentOrders: slidAfter.recentOrders,
      recentFills: slidAfter.recentFills,
      pendingCashFeeCount: slidAfter.pendingCashFeeCount,
      historyHash,
      ...slidExtra,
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
