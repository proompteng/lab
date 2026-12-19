import { BigDecimal, Result, Schema } from 'effect'

import { OrderStatus } from '@/src/broker/alpaca/model'
import { canonicalHashV1Result } from '@/src/hash'
import { IsoDateSchema, StrictNonEmptyStringSchema, SymbolSchema, UtcSourceTimestampSchema } from '@/src/schemas'
import { accountTradingDate } from '@/src/time'
import {
  AccountId,
  Orders,
  Positions,
  Side,
  type OpenOrder,
  type OrderRequest,
} from '@/tools/macro-canary-runner/alpaca'
import { TimeInForce } from '@/tools/macro-canary-runner/contract'
import { nyTime, type Window } from '@/tools/macro-canary-runner/market'
import type { PaperOpeningWindow } from '@/tools/macro-canary-runner/paper-rebalance'
import type { Snapshot } from '@/tools/macro-canary-runner/planner'

const Decimal = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d{0,9})(?:\.\d{1,18})?$/))
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Request = Schema.Struct({
  symbol: SymbolSchema,
  qty: Decimal,
  side: Schema.Enum(Side),
  type: Schema.Literal('limit'),
  time_in_force: Schema.Enum(TimeInForce),
  limit_price: Decimal,
  extended_hours: Schema.Literal(false),
  client_order_id: StrictNonEmptyStringSchema,
})
const Binding = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.paper-execution-binding.v1'),
  accountId: AccountId,
  executionSession: IsoDateSchema,
  executionOpenAt: UtcSourceTimestampSchema,
  signalCloseAt: UtcSourceTimestampSchema,
  planSha256: Hash,
  observationTimes: Schema.Array(UtcSourceTimestampSchema),
  orders: Schema.Array(Request),
  initialPositions: Schema.Array(Schema.Struct({ symbol: SymbolSchema, qty: Decimal })),
})

export type PaperExecutionBinding = typeof Binding.Type

export enum PaperExecutionState {
  Pending = 'pending',
  Filled = 'filled',
  Incomplete = 'incomplete',
  Unresolved = 'unresolved',
}

export interface PaperOrderObservation {
  readonly clientOrderId: string
  readonly symbol: string
  readonly requestedQty: string
  readonly filledQty?: string
  readonly brokerStatus?: string
  readonly state: PaperExecutionState
  readonly reason?: string
}

export interface PaperExecutionObservation {
  readonly schemaVersion: 'bayn.paper-execution-observation.v1'
  readonly accountId: string
  readonly executionSession: string
  readonly planSha256: string
  readonly observedAt: string
  readonly state: PaperExecutionState
  readonly plannedOrders: number
  readonly filledOrders: number | null
  readonly outstandingOrders: number | null
  readonly orders: readonly PaperOrderObservation[]
  readonly reason?: string
}

const quantity = (value: string): bigint => {
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.')
  return BigInt(whole + fraction.padEnd(18, '0')) * (value.startsWith('-') ? -1n : 1n)
}

export const decodePaperExecutionBinding = (value: unknown): PaperExecutionBinding | null => {
  const parsed = Schema.decodeUnknownResult(Binding)(value)
  if (Result.isFailure(parsed)) return null
  const binding = parsed.success
  if (
    binding.orders.length === 0 ||
    binding.orders.some((order) => quantity(order.qty) <= 0n || quantity(order.limit_price) <= 0n) ||
    new Set(binding.orders.map((order) => order.client_order_id)).size !== binding.orders.length ||
    new Set(binding.initialPositions.map((position) => position.symbol)).size !== binding.initialPositions.length ||
    binding.observationTimes.length === 0 ||
    binding.observationTimes.length > 3 ||
    binding.observationTimes.some(
      (at, i) =>
        Date.parse(at) <= Date.parse(binding.executionOpenAt) ||
        (i > 0 && Date.parse(at) <= Date.parse(binding.observationTimes[i - 1])),
    ) ||
    Date.parse(binding.signalCloseAt) >= Date.parse(binding.executionOpenAt) ||
    accountTradingDate(binding.executionOpenAt) !== binding.executionSession
  )
    return null
  return binding
}

export const makePaperExecutionBinding = (input: {
  readonly planSha256: string
  readonly orders: readonly OrderRequest[]
  readonly snapshot: Snapshot
  readonly window: PaperOpeningWindow & { readonly sessions?: Window['sessions']; readonly executionCloseAt?: string }
}): PaperExecutionBinding | null => {
  const { window } = input
  const execution = window.sessions?.find(({ date }) => date === window.executionDate)
  const open = Date.parse(window.executionOpenAt)
  const close =
    window.executionCloseAt === undefined
      ? execution === undefined
        ? undefined
        : nyTime(execution.date, execution.close)
      : Date.parse(window.executionCloseAt)
  if (close !== undefined && (!Number.isFinite(close) || close <= open)) return null
  return decodePaperExecutionBinding({
    schemaVersion: 'bayn.paper-execution-binding.v1',
    accountId: input.snapshot.account.id,
    executionSession: window.executionDate,
    executionOpenAt: window.executionOpenAt,
    signalCloseAt: window.lastCloseAt,
    planSha256: input.planSha256,
    observationTimes: [
      open + 10 * 60_000,
      open + 30 * 60_000,
      ...(close === undefined ? [] : [close + 15 * 60_000]),
    ].map((time) => new Date(time).toISOString()),
    orders: input.orders,
    initialPositions: input.snapshot.positions.map(({ symbol, qty }) => ({ symbol, qty })),
  })
}

// Receipts written before execution observations existed remain inspectable without resubmitting orders.
// Verify their canonical plan hash before recovering the exact account, inventory and order binding.
export const recoverPaperExecutionBinding = (receipt: unknown): PaperExecutionBinding | null => {
  if (receipt === null || typeof receipt !== 'object') return null
  const { mode: _mode, timestamp: _timestamp, planSha256, ...material } = receipt as Record<string, unknown>
  const hash = canonicalHashV1Result(material)
  if (Result.isFailure(hash) || hash.success !== planSha256) return null
  const parsed = Schema.decodeUnknownResult(
    Schema.Struct({
      executionSession: IsoDateSchema,
      executionOpenAt: UtcSourceTimestampSchema,
      signalCloseAt: UtcSourceTimestampSchema,
      plan: Schema.Struct({ orders: Schema.Array(Schema.Struct({ request: Request })) }),
      reconciliation: Schema.Struct({
        account: Schema.Struct({ id: AccountId }),
        positions: Schema.Array(Schema.Struct({ symbol: Schema.String, qty: Decimal })),
      }),
    }),
  )(material)
  if (Result.isFailure(parsed)) return null
  const retained = parsed.success
  return decodePaperExecutionBinding({
    schemaVersion: 'bayn.paper-execution-binding.v1',
    accountId: retained.reconciliation.account.id,
    executionSession: retained.executionSession,
    executionOpenAt: retained.executionOpenAt,
    signalCloseAt: retained.signalCloseAt,
    planSha256,
    // Legacy receipts contain the open but no corroborated close calendar. Observe once after the open.
    observationTimes: [new Date(Date.parse(retained.executionOpenAt) + 10 * 60_000).toISOString()],
    orders: retained.plan.orders.map(({ request }) => request),
    initialPositions: retained.reconciliation.positions,
  })
}

export const unresolvedPaperExecution = (
  binding: PaperExecutionBinding,
  observedAt: string,
  reason: string,
): PaperExecutionObservation => ({
  schemaVersion: 'bayn.paper-execution-observation.v1',
  accountId: binding.accountId,
  executionSession: binding.executionSession,
  planSha256: binding.planSha256,
  observedAt,
  state: PaperExecutionState.Unresolved,
  plannedOrders: binding.orders.length,
  filledOrders: null,
  outstandingOrders: null,
  orders: [],
  reason,
})

const terminalUnfilled = new Set<string>([
  OrderStatus.Canceled,
  OrderStatus.Expired,
  OrderStatus.Rejected,
  OrderStatus.DoneForDay,
])
const pending = new Set<string>([
  OrderStatus.New,
  OrderStatus.PartiallyFilled,
  OrderStatus.PendingCancel,
  OrderStatus.PendingReplace,
  OrderStatus.PendingReview,
  OrderStatus.Accepted,
  OrderStatus.PendingNew,
  OrderStatus.AcceptedForBidding,
  OrderStatus.Held,
])

export const reconciledShortfalls = (
  binding: PaperExecutionBinding,
  orders: readonly PaperOrderObservation[],
  snapshot: Snapshot,
) => {
  if (
    snapshot.account.id !== binding.accountId ||
    snapshot.openOrders.length > 0 ||
    orders.length !== binding.orders.length
  )
    return null
  const expected = new Map(binding.initialPositions.map(({ symbol, qty }) => [symbol, quantity(qty)]))
  const unfilled = []
  for (const [index, request] of binding.orders.entries()) {
    const order = orders[index]
    if (
      order.clientOrderId !== request.client_order_id ||
      order.symbol !== request.symbol ||
      order.requestedQty !== request.qty ||
      !Schema.is(Decimal)(order.filledQty)
    )
      return null
    const filled = quantity(order.filledQty)
    const remainder = quantity(request.qty) - filled
    if (
      filled < 0n ||
      remainder < 0n ||
      order.state !== (remainder > 0n ? PaperExecutionState.Incomplete : PaperExecutionState.Filled)
    )
      return null
    expected.set(request.symbol, (expected.get(request.symbol) ?? 0n) + filled * (request.side === Side.Buy ? 1n : -1n))
    if (remainder > 0n)
      unfilled.push({
        symbol: request.symbol,
        side: request.side,
        requestedQty: request.qty,
        filledQty: order.filledQty,
        unfilledQty: BigDecimal.format(BigDecimal.make(remainder, 18)),
      })
  }
  const actual = new Map(snapshot.positions.map(({ symbol, qty }) => [symbol, quantity(qty)]))
  if (
    actual.size !== snapshot.positions.length ||
    [...new Set([...expected.keys(), ...actual.keys()])].some(
      (symbol) => (expected.get(symbol) ?? 0n) !== (actual.get(symbol) ?? 0n),
    )
  )
    return null
  return unfilled
}

export const observePaperExecution = (
  binding: PaperExecutionBinding,
  snapshot: Snapshot,
  history: readonly OpenOrder[],
  observedAt: string,
): PaperExecutionObservation => {
  const decodedHistory = Schema.decodeUnknownResult(Orders)(history)
  const decodedPositions = Schema.decodeUnknownResult(Positions)(snapshot.positions)
  if (
    Result.isFailure(decodedHistory) ||
    Result.isFailure(decodedPositions) ||
    !Number.isFinite(Date.parse(observedAt))
  )
    return unresolvedPaperExecution(binding, observedAt, 'Broker execution evidence contains malformed values')
  if (snapshot.account.id !== binding.accountId)
    return unresolvedPaperExecution(binding, observedAt, 'Paper account differs from the retained plan binding')
  if (
    decodedPositions.success.some(
      (position) =>
        (position.side === 'long' ? quantity(position.qty) <= 0n : quantity(position.qty) >= 0n) ||
        (position.qty_available !== undefined &&
          (quantity(position.qty_available) < 0n ||
            quantity(position.qty_available) >
              (quantity(position.qty) < 0n ? -quantity(position.qty) : quantity(position.qty)))),
    )
  )
    return unresolvedPaperExecution(
      binding,
      observedAt,
      'Position side or available quantity contradicts its signed quantity',
    )
  const matchedHistory = decodedHistory.success.filter((order) =>
    binding.orders.some((request) => request.client_order_id === order.client_order_id),
  )
  if (new Set(matchedHistory.map((order) => order.id)).size !== matchedHistory.length)
    return unresolvedPaperExecution(
      binding,
      observedAt,
      'Broker order IDs are duplicated in the matching execution evidence',
    )
  const orders = binding.orders.map((request): PaperOrderObservation => {
    const matches = decodedHistory.success.filter((order) => order.client_order_id === request.client_order_id)
    const base = { clientOrderId: request.client_order_id, symbol: request.symbol, requestedQty: request.qty }
    const actual = matches[0]
    if (matches.length !== 1 || actual === undefined)
      return { ...base, state: PaperExecutionState.Unresolved, reason: 'Expected exactly one matching broker order' }
    const observed = {
      ...base,
      brokerStatus: actual.status,
      ...(actual.filled_qty === undefined ? {} : { filledQty: actual.filled_qty }),
    }
    if (
      actual.symbol !== request.symbol ||
      actual.side !== request.side ||
      actual.type !== request.type ||
      actual.time_in_force !== request.time_in_force ||
      actual.extended_hours !== request.extended_hours ||
      actual.qty === undefined ||
      quantity(actual.qty) !== quantity(request.qty) ||
      actual.limit_price === undefined ||
      actual.limit_price === null ||
      quantity(actual.limit_price) !== quantity(request.limit_price) ||
      actual.filled_qty === undefined ||
      quantity(actual.filled_qty) < 0n ||
      quantity(actual.filled_qty) > quantity(request.qty)
    )
      return {
        ...observed,
        state: PaperExecutionState.Unresolved,
        reason: 'Broker order terms or fill quantity differ from the retained request',
      }
    const filled = quantity(actual.filled_qty)
    if (
      filled > 0n &&
      (actual.filled_avg_price === undefined ||
        actual.filled_avg_price === null ||
        quantity(actual.filled_avg_price) <= 0n ||
        (request.side === Side.Buy
          ? quantity(actual.filled_avg_price) > quantity(request.limit_price)
          : quantity(actual.filled_avg_price) < quantity(request.limit_price)) ||
        actual.filled_at === undefined ||
        actual.filled_at === null ||
        Date.parse(actual.filled_at) < Date.parse(binding.executionOpenAt) ||
        accountTradingDate(actual.filled_at) !== binding.executionSession ||
        Date.parse(actual.filled_at) > Date.parse(observedAt))
    )
      return {
        ...observed,
        state: PaperExecutionState.Unresolved,
        reason: 'Filled quantity lacks a price within the order limit and a timestamp in its execution session',
      }
    if (actual.status === OrderStatus.Filled)
      return filled === quantity(request.qty)
        ? { ...observed, state: PaperExecutionState.Filled }
        : { ...observed, state: PaperExecutionState.Unresolved, reason: 'Filled status disagrees with filled quantity' }
    if (terminalUnfilled.has(actual.status))
      return {
        ...observed,
        state: PaperExecutionState.Incomplete,
        reason: 'Order ended before the requested quantity filled',
      }
    if (pending.has(actual.status)) return { ...observed, state: PaperExecutionState.Pending }
    return {
      ...observed,
      state: PaperExecutionState.Unresolved,
      reason: 'Broker order status needs explicit reconciliation',
    }
  })
  let state = orders.some((order) => order.state === PaperExecutionState.Unresolved)
    ? PaperExecutionState.Unresolved
    : orders.some((order) => order.state === PaperExecutionState.Pending)
      ? PaperExecutionState.Pending
      : orders.some((order) => order.state === PaperExecutionState.Incomplete)
        ? PaperExecutionState.Incomplete
        : PaperExecutionState.Filled
  let reason: string | undefined
  if (
    (state === PaperExecutionState.Filled || state === PaperExecutionState.Incomplete) &&
    reconciledShortfalls(binding, orders, snapshot) === null
  ) {
    state = PaperExecutionState.Unresolved
    reason = 'Terminal orders lack matching fill or position quantities or the account still has open orders'
  }
  return {
    schemaVersion: 'bayn.paper-execution-observation.v1',
    accountId: binding.accountId,
    executionSession: binding.executionSession,
    planSha256: binding.planSha256,
    observedAt,
    state,
    plannedOrders: binding.orders.length,
    filledOrders: orders.some((order) => order.state === PaperExecutionState.Unresolved)
      ? null
      : orders.filter((order) => order.state === PaperExecutionState.Filled).length,
    outstandingOrders: snapshot.openOrders.length,
    orders,
    ...(reason === undefined ? {} : { reason }),
  }
}
