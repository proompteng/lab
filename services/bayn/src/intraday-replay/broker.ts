import {
  AccountStatus,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  isBracketProtection,
  isOcoProtection,
  isStopProtection,
  isEquityShortProtection,
} from '../execution/contracts'
import { replayFeeActivity } from './broker-fees'
import { applyReplayReplacement, replayPatchFailure } from './be30-broker'
import type { Be30Command } from '../execution/be30'
import { instrumentMarket, MarketKind } from '../instruments'
import { readStableBrokerSnapshot } from '../simulation-reconciliation/broker-history'
import { Cause, Chunk, Clock, Data, Effect, Exit, Fiber, Option, Ref, Result, Schema, SynchronizedRef } from 'effect'

import {
  AssetClass,
  OrderClass,
  OrderCollection,
  PositionSide,
  TradeActivityType,
  MarketCalendarResponseSchema,
  MarketCalendarQueryBase,
  type Account,
  type AssetObservation,
  type BrokerReconciliationCut,
  type BrokerReadShape,
  type FeeActivity,
  type FillActivity,
  type Order,
  type Position,
  type ReadResult,
} from '../broker/alpaca/model'
import {
  alpacaHeldOrderStatus,
  alpacaOrderSideToContract,
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  alpacaTimeInForceToContract,
  contractAccountStatusToAlpaca,
  contractOrderSideToAlpaca,
  contractOrderStatusToAlpaca,
  contractOrderTypeToAlpaca,
  isAlpacaHeldOrderStatus,
  type AlpacaExecutionOrderTypeWire,
  type AlpacaExecutionTimeInForceWire,
  type AlpacaOrderSideWire,
  type AlpacaOrderStatusWire,
} from '../broker/alpaca/wire-adapters'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  decimalToMicrosResult,
  normalizeAccountConfigurationResult,
  normalizeMarketCalendarResult,
} from '../broker/alpaca/normalizers'
import {
  orderRequestRequiresFractionalTrading,
  prepareCancel,
  classifyCancelResponse,
  prepareSubmit,
} from '../broker/alpaca-mutations/decisions'
import {
  BrokerMutationError,
  MutationFailure,
  MutationOperation,
  type BrokerMutationShape,
  causeSummary,
} from '../broker/alpaca-mutations/model'
import { MutationOutcome, type Intent, type NativeProtection } from '../execution/contracts'
import { numberToMicros, notionalMicros } from '../strategy/execution-model/fixed-point'
import { canonicalHashV1Result } from '../hash'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import type { IntradayQuote } from '../market-data/intraday/model'
import type { ObservedMarketValue, ObservedQuoteSource } from '../market-data/streaming/projection'
import type { ExecutionModelV6Schema } from '../execution-model-contract'
import type { ReplayQuoteProtocol } from './broker-execution-evidence'
import { equityStopTradeQuote, type EquityExecutionTape } from './equity-execution-tape'
import { applyReplayFill, createReplayLedger, type EconomicReplayFill, type ReplayLedger } from './ledger'
import type { ReplayExecutionOutcome } from './execution-core'
import {
  makeReplayOrderExecution,
  replayQuoteRejection,
  ReplayQuoteRejection,
  type ReplayOrderExecution,
} from './broker-execution-evidence'
import { compareCodePoint } from '../compare'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { newYorkDateFromEpochMillis, utcInstantFromEpochMillis } from '../time'
import type { ReplayExecutionAssumptions } from './execution-core'
import {
  executeReplayQuote,
  makeReplayBrokerCheckpoint,
  quoteLiquidityKey,
  replayBrokerQuoteProtocol,
  replayQuantityAtFill,
  restoreReplayBrokerCheckpoint,
  type ReplayBrokerCheckpoint,
} from './broker-checkpoint'

export class ReplayBrokerFailure extends Data.TaggedError('ReplayBrokerFailure')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export interface ReplayBrokerConfig {
  readonly runId: string
  readonly sourceManifestHash: string
  /** expectedHash comes from the independent durable store, never from the supplied value. */
  readonly restoreCheckpoint?: { readonly value: unknown; readonly expectedHash: string }
  /** Commit terminal broker state before publishing it to readers or returning a response. */
  readonly retainSettlement?: (checkpoint: ReplayBrokerCheckpoint) => Effect.Effect<void, ReplayBrokerFailure>
  readonly openingCashMicros: string
  readonly protocol: ReplayQuoteProtocol & {
    readonly executionModel: typeof ExecutionModelV6Schema.Type
    readonly stopReplacement?: 'BE30'
  }
  readonly equityExecutionTape?: EquityExecutionTape
  readonly assumptions: ReplayExecutionAssumptions & { readonly latencyMs: number; readonly feeMultiplierPpm: number }
  readonly fractionalTrading: boolean
  readonly shortingEnabled?: boolean
  readonly assets: readonly AssetObservation[]
  readonly calendar: typeof MarketCalendarResponseSchema.Type
  /** Use the same measured clock as final authorization before fixing submission and arrival timestamps. */
  readonly submissionTime?: Effect.Effect<string, ReplayBrokerFailure>
  /** A historical runner advances retained arrivals and both clocks to this exact delivery instant. */
  readonly advanceToArrival?: (atMs: number) => Effect.Effect<void, ReplayBrokerFailure>
  readonly quoteAt: (
    symbol: string,
    nowMs: number,
    source: ObservedQuoteSource | null,
  ) => Effect.Effect<ObservedMarketValue<IntradayQuote> | undefined, ReplayBrokerFailure>
}

export interface ReplayBrokerFill extends EconomicReplayFill {
  readonly executionIndex: number
  readonly brokerOrderId: string
  readonly clientOrderId: string
  readonly quoteSource: ObservedQuoteSource
}

export type ReplayOrder = Order & {
  readonly orderType: AlpacaExecutionOrderTypeWire
  readonly timeInForce: AlpacaExecutionTimeInForceWire
  readonly limitPriceMicros: string
  readonly quantityAtoms: string
  readonly submittedAt: string
  readonly updatedAt: string
  readonly nativeProtection?: NativeProtection
  readonly firstArrivedAt?: string
  readonly stopTriggeredAt?: string
}

export interface ReplayBrokerOrder {
  readonly be30?: Be30Command
  readonly executions: readonly ReplayOrderExecution[]
  readonly deliveryFailure?: Readonly<Record<string, string>>
  readonly requestHash: string
  readonly order: ReplayOrder
}
export interface ReplayBrokerState {
  readonly schemaVersion: 'bayn.simulated-broker-state.v7'
  readonly createdAt: string
  readonly runId: string
  readonly accountId: string
  readonly ledger: ReplayLedger<ReplayBrokerFill>
  readonly orders: readonly ReplayBrokerOrder[]
  readonly fills: readonly FillActivity[]
  readonly fees: readonly FeeActivity[]
  readonly sessionCloses: readonly {
    readonly sessionDate: string
    readonly equityMicros: string
    readonly valuationQualified: boolean
  }[]
}

type ReplayBrokerPassOrder = Omit<ReplayBrokerOrder, 'executions'> & {
  readonly executions: Chunk.Chunk<ReplayOrderExecution>
}

export type ReplayBrokerPassState = Omit<ReplayBrokerState, 'orders'> & {
  readonly orders: readonly ReplayBrokerPassOrder[]
}

export const replayBrokerNotificationHash = (state: ReplayBrokerPassState) =>
  canonicalHashV1Result({
    // A missed quote advances the evidence timestamps without changing the broker order lifecycle.
    orders: state.orders.map(({ order: { observedAt: _observedAt, updatedAt: _updatedAt, ...order } }) => order),
    fills: state.fills,
    fees: state.fees,
    ledger: state.ledger,
  })

export const summarizeReplayBrokerState = (state: ReplayBrokerPassState) => ({
  ...state,
  schemaVersion: 'bayn.simulated-broker-summary.v1' as const,
  orders: state.orders.map(({ executions, ...entry }) => ({
    ...entry,
    executionCount: executions.length,
  })),
})

const toBrokerState = (state: ReplayBrokerPassState): ReplayBrokerState => ({
  ...state,
  orders: state.orders.map((entry) => ({ ...entry, executions: Chunk.toReadonlyArray(entry.executions) })),
})

export interface ReplayValuationEvidence {
  readonly model: 'last-observed-bid' | 'last-observed-executable-side'
  readonly observedAt: string
  readonly marks: readonly {
    readonly symbol: string
    readonly priceMicros: string
    readonly eventAt: string
    readonly availableAtMs: number
    readonly ageNanos: string
    readonly staleForExecution: boolean
    readonly bidLiquidityAvailable: boolean
    readonly coverLiquidityAvailable?: boolean
    readonly topic: string
    readonly partition: number
    readonly offset: string
    readonly recordHash: string
  }[]
}

const readFailure = (operation: BrokerReadError['operation'], message: string, cause?: unknown) =>
  new BrokerReadError({ operation, kind: BrokerReadErrorKind.InvalidResponse, message, retryable: false, cause })
const mutationFailure = (operation: MutationOperation, message: string) =>
  new BrokerMutationError({ operation, failure: MutationFailure.Rejected, outcome: MutationOutcome.Known, message })
const hash = (input: unknown) =>
  canonicalHashV1Result(input).pipe(
    Result.mapError((cause) => new ReplayBrokerFailure({ message: 'Replay broker evidence cannot be hashed', cause })),
  )
const simulatedUuid = (digest: string) =>
  `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
export const simulatedReplayBrokerOrderId = (runId: string, clientOrderId: string) =>
  hash({ runId, clientOrderId }).pipe(Result.map(simulatedUuid))
const isOpen = (order: Order) => {
  const status = alpacaOrderStatusToContract(order.status)
  return status === OrderStatus.New || status === OrderStatus.PartiallyFilled
}
const isWorking = (order: Order) => isOpen(order) || isAlpacaHeldOrderStatus(order.status)
const publicOrder = (order: ReplayOrder, observedAt: string): Order => {
  const { nativeProtection: _terms, stopTriggeredAt: _trigger, firstArrivedAt: _arrival, ...value } = order
  return { ...value, observedAt }
}
const groupOrder = (order: ReplayOrder, orders: readonly ReplayBrokerPassOrder[], observedAt: string): Order => {
  const legs = orders.filter(
    (entry) =>
      entry.order.parentBrokerOrderId === order.brokerOrderId &&
      alpacaOrderStatusToContract(entry.order.status) !== OrderStatus.Replaced,
  )
  return {
    ...publicOrder(order, observedAt),
    ...(legs.length === 0 ? {} : { legs: legs.map((entry) => publicOrder(entry.order, observedAt)) }),
  }
}
const isTerminalCancellation = (status: AlpacaOrderStatusWire) => {
  const normalized = alpacaOrderStatusToContract(status)
  return (
    normalized === OrderStatus.Canceled || normalized === OrderStatus.Expired || normalized === OrderStatus.Rejected
  )
}
const groupOrders = (
  selected: readonly ReplayOrder[],
  allOrders: readonly ReplayBrokerPassOrder[],
  observedAt: string,
): Order[] => {
  if (selected.length === 0) return []
  const selectedIds = new Set<string>()
  for (let i = 0; i < selected.length; i += 1) selectedIds.add(selected[i]!.brokerOrderId)
  const legsByParent = new Map<string, Order[]>()
  for (let i = 0; i < allOrders.length; i += 1) {
    const order = allOrders[i]!.order
    const parentId = order.parentBrokerOrderId
    if (
      parentId === undefined ||
      alpacaOrderStatusToContract(order.status) === OrderStatus.Replaced ||
      !selectedIds.has(parentId)
    )
      continue
    const leg = publicOrder(order, observedAt)
    const legs = legsByParent.get(parentId)
    if (legs === undefined) legsByParent.set(parentId, [leg])
    else legs.push(leg)
  }
  return selected.map((order) => {
    const legs = legsByParent.get(order.brokerOrderId)
    return legs === undefined ? publicOrder(order, observedAt) : { ...publicOrder(order, observedAt), legs }
  })
}
/** Sequential quote model: this deliberately does not qualify venue cancellation races. */
const reconcileProtectionGroups = (
  orders: readonly ReplayBrokerPassOrder[],
  at: string,
): readonly ReplayBrokerPassOrder[] => {
  const activeParents = new Set<string>()
  for (let i = 0; i < orders.length; i += 1) {
    const order = orders[i]!.order
    if (!isWorking(order)) continue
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
      if (!isWorking(order)) return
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
const consumedQuoteLiquidity = (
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

/** No HTTP client or credentials are acquired. Both ports operate on the same simulated broker state. */
export const makeReplayBroker = (config: ReplayBrokerConfig) =>
  Effect.gen(function* () {
    const acquiredAtMs = yield* Clock.currentTimeMillis
    const equityTape = config.equityExecutionTape
    const usesEquityTape = (symbol: string) =>
      equityTape !== undefined && instrumentMarket(symbol) === MarketKind.Equity
    const quoteProtocol = (symbol: string) => replayBrokerQuoteProtocol(config, symbol)
    const quoteAt: ReplayBrokerConfig['quoteAt'] = (symbol, atMs, source) =>
      usesEquityTape(symbol)
        ? Effect.sync(() => equityTape?.quoteAt(symbol, atMs, source))
        : config.quoteAt(symbol, atMs, source)
    yield* Effect.fromResult(Schema.decodeUnknownResult(Sha256Schema, strictParseOptions)(config.runId))
    if (!Number.isSafeInteger(config.assumptions.latencyMs) || config.assumptions.latencyMs < 0)
      return yield* new ReplayBrokerFailure({ message: 'Replay broker latency must be a nonnegative integer' })
    if (
      !Number.isSafeInteger(config.assumptions.slippageBps) ||
      config.assumptions.slippageBps < 0 ||
      config.assumptions.slippageBps > 10_000 ||
      !Number.isSafeInteger(config.assumptions.availableLiquidityPpm) ||
      config.assumptions.availableLiquidityPpm <= 0 ||
      config.assumptions.availableLiquidityPpm > 1_000_000 ||
      !Number.isSafeInteger(config.assumptions.feeMultiplierPpm) ||
      config.assumptions.feeMultiplierPpm < 1_000_000 ||
      config.assumptions.feeMultiplierPpm > 10_000_000
    )
      return yield* new ReplayBrokerFailure({ message: 'Invalid replay execution assumptions' })
    yield* Effect.fromResult(Schema.decodeUnknownResult(Sha256Schema, strictParseOptions)(config.sourceManifestHash))
    const restored =
      config.restoreCheckpoint === undefined
        ? undefined
        : yield* Effect.fromResult(restoreReplayBrokerCheckpoint(config.restoreCheckpoint.value, config))
    if (restored !== undefined && restored.checkpointHash !== config.restoreCheckpoint?.expectedHash)
      return yield* new ReplayBrokerFailure({
        message: 'Checkpoint differs from the independently retained broker commit',
      })
    if (restored !== undefined && Date.parse(restored.observedAt) !== (yield* Clock.currentTimeMillis))
      return yield* new ReplayBrokerFailure({ message: 'Broker restore clock must equal the checkpoint observation' })
    const accountCreatedAt = restored?.state.createdAt ?? utcInstantFromEpochMillis(acquiredAtMs)
    const startedAtMs = Date.parse(accountCreatedAt)
    const brokerScope = yield* Effect.scope
    const accountId = `replay-${config.runId}`
    const ledger = yield* Effect.fromResult(createReplayLedger<ReplayBrokerFill>(config.openingCashMicros))
    const state = yield* SynchronizedRef.make<ReplayBrokerPassState>(
      restored === undefined
        ? {
            schemaVersion: 'bayn.simulated-broker-state.v7',
            createdAt: accountCreatedAt,
            runId: config.runId,
            accountId,
            ledger,
            orders: [],
            fills: [],
            fees: [],
            sessionCloses: [],
          }
        : {
            ...restored.state,
            orders: restored.state.orders.map((entry) => ({
              ...entry,
              executions: Chunk.fromIterable(entry.executions),
            })),
          },
    )
    const retentionFailure = yield* Ref.make<ReplayBrokerFailure | undefined>(undefined)
    const readState = Effect.gen(function* () {
      const failure = yield* Ref.get(retentionFailure)
      if (failure !== undefined) return yield* failure
      yield* expireOrders(yield* Clock.currentTimeMillis)
      return yield* SynchronizedRef.get(state)
    })
    const retainState = (next: ReplayBrokerPassState, observedAt: string) =>
      Effect.gen(function* () {
        const previousFailure = yield* Ref.get(retentionFailure)
        if (previousFailure !== undefined) return yield* previousFailure
        if (config.retainSettlement === undefined) return
        const checkpoint = yield* Effect.fromResult(makeReplayBrokerCheckpoint(config, toBrokerState(next), observedAt))
        yield* config.retainSettlement(checkpoint)
      }).pipe(
        Effect.tapCause((cause) =>
          Ref.set(
            retentionFailure,
            new ReplayBrokerFailure({
              message: 'Broker settlement persistence failed; restore durable state before further reads or mutations',
              cause: Cause.squash(cause),
            }),
          ),
        ),
      )
    const updateCommittedState = (
      observedAt: string,
      update: (current: ReplayBrokerPassState) => ReplayBrokerPassState,
    ) =>
      SynchronizedRef.updateEffect(state, (current) =>
        Effect.succeed(update(current)).pipe(Effect.tap((next) => retainState(next, observedAt))),
      )
    const now = Clock.currentTimeMillis.pipe(Effect.map((value) => new Date(value).toISOString()))
    const evidence = <A>(value: A, observedAt: string): Effect.Effect<ReadResult<A>, ReplayBrokerFailure> =>
      Effect.fromResult(hash(value)).pipe(
        Effect.map((contentHash) => ({
          value,
          evidence: { requestId: `replay-${contentHash}`, status: 200, contentHash, observedAt },
        })),
      )
    const cryptoEnabled = config.assets.some((value) => value.assetClass === AssetClass.Crypto)
    const asset = (symbol: string) =>
      config.assets.find(
        (entry): entry is AssetObservation & { readonly assetClass: AssetClass.UsEquity | AssetClass.Crypto } =>
          entry.symbol === symbol &&
          entry.assetClass ===
            (instrumentMarket(symbol) === MarketKind.Crypto ? AssetClass.Crypto : AssetClass.UsEquity),
      )
    const quoteUsable = (
      quote: ObservedMarketValue<IntradayQuote> | undefined,
      symbol: string,
      nowMs: number,
    ): quote is ObservedMarketValue<IntradayQuote> =>
      replayQuoteRejection(quote, symbol, nowMs, quoteProtocol(symbol)) === null
    const normalizedCalendars = yield* Effect.fromResult(
      Result.all(
        config.calendar.map((entry) => normalizeMarketCalendarResult([entry], { start: entry.date, end: entry.date })),
      ),
    )
    const sessions = normalizedCalendars.map((calendar) => calendar.providerSessions[0])
    const referenceSessions = normalizedCalendars
      .flatMap((calendar) =>
        calendar.providerSessions.map((session) => ({
          date: session.date,
          openAt: session.regularOpenAt,
          closeAt: session.regularCloseAt,
        })),
      )
      .toSorted((a, b) => compareCodePoint(a.date, b.date))
    const sessionFor = (order: ReplayOrder) => {
      const date = newYorkDateFromEpochMillis(Date.parse(order.submittedAt))
      return sessions.find((session) => session?.date === date)
    }
    const expirationAt = (order: ReplayOrder) => {
      if (alpacaTimeInForceToContract(order.timeInForce) !== TimeInForce.Day || !isWorking(order)) return undefined
      const session = sessionFor(order)
      return session === undefined ? undefined : order.extendedHours ? session.sessionCloseAt : session.regularCloseAt
    }
    const expireOrders = (atMs: number) =>
      Effect.gen(function* () {
        const current = yield* SynchronizedRef.get(state)
        if (
          !current.orders.some(({ order }) => {
            const closeAt = expirationAt(order)
            return closeAt !== undefined && atMs >= Date.parse(closeAt)
          })
        )
          return
        yield* SynchronizedRef.updateEffect(state, (latest) => {
          const orders = latest.orders.map((record) => {
            const closeAt = expirationAt(record.order)
            return closeAt === undefined || atMs < Date.parse(closeAt)
              ? record
              : {
                  ...record,
                  order: {
                    ...record.order,
                    status: contractOrderStatusToAlpaca(OrderStatus.Expired),
                    updatedAt: closeAt,
                    observedAt: utcInstantFromEpochMillis(atMs),
                  },
                }
          })
          const next = { ...latest, orders: reconcileProtectionGroups(orders, utcInstantFromEpochMillis(atMs)) }
          return retainState(next, utcInstantFromEpochMillis(atMs)).pipe(Effect.as(next))
        })
      })
    const valuationQuoteUsable = (
      quote: ObservedMarketValue<IntradayQuote> | undefined,
      symbol: string,
      nowMs: number,
    ): quote is ObservedMarketValue<IntradayQuote> => {
      const rejection = replayQuoteRejection(quote, symbol, nowMs, quoteProtocol(symbol))
      return rejection === null || rejection === ReplayQuoteRejection.Stale
    }
    const executeQuote = (
      side: AlpacaOrderSideWire,
      quantity: string,
      limit: string,
      quote: IntradayQuote,
      consumedLiquidityMicros = 0n,
    ) =>
      executeReplayQuote(config, side, quantity, limit, quote, consumedLiquidityMicros).pipe(
        Result.mapError((cause) =>
          cause._tag === 'ReplayCheckpointFailure'
            ? new ReplayBrokerFailure({ message: cause.message, cause: cause.cause })
            : cause,
        ),
      )
    const settleOrder = (
      brokerOrderId: string,
      arrivedAt: string,
      quote: ObservedMarketValue<IntradayQuote> | undefined,
      unavailableReason: ReplayQuoteRejection | 'outside-regular-session' | null,
      initialArrival = false,
      stopTradeIndex?: number,
    ) =>
      SynchronizedRef.updateEffect(state, (current) =>
        Effect.fromResult(
          Result.gen(function* () {
            const record = current.orders.find((entry) => entry.order.brokerOrderId === brokerOrderId)
            if (
              record === undefined ||
              !isOpen(record.order) ||
              (!initialArrival && record.order.firstArrivedAt === undefined)
            )
              return current
            const latest = Option.getOrUndefined(Chunk.last(record.executions))
            if (
              quote !== undefined &&
              latest?.quote !== null &&
              latest?.quote !== undefined &&
              latest.quote.sourceTopic === quote.value.sourceTopic &&
              latest.quote.sourcePartition === quote.value.sourcePartition &&
              latest.quote.sourceOffset === quote.value.sourceOffset &&
              latest.quote.availableAtMs === quote.availableAtMs
            )
              return current
            let previous =
              initialArrival && record.order.firstArrivedAt === undefined
                ? { ...record.order, firstArrivedAt: arrivedAt, updatedAt: arrivedAt, observedAt: arrivedAt }
                : record.order
            const acceptedWithoutTrigger = () =>
              previous === record.order
                ? current
                : {
                    ...current,
                    orders: current.orders.map((entry) =>
                      entry.order.brokerOrderId === brokerOrderId ? { ...entry, order: previous } : entry,
                    ),
                  }
            if (
              alpacaOrderTypeToContract(previous.orderType) === OrderType.StopLimit &&
              previous.stopTriggeredAt === undefined
            ) {
              if (unavailableReason !== null || quote === undefined) return acceptedWithoutTrigger()
              const stop = previous.stopPriceMicros ?? '0'
              const previousSide = alpacaOrderSideToContract(previous.side)
              if (equityTape !== undefined && usesEquityTape(previous.symbol)) {
                if (
                  stopTradeIndex === undefined ||
                  equityStopTradeQuote({
                    tape: equityTape,
                    index: stopTradeIndex,
                    symbol: previous.symbol,
                    side: previousSide,
                    stopMicros: stop,
                    atMs: Date.parse(arrivedAt),
                    maximumQuoteAgeMs: config.protocol.maximumQuoteAgeMs,
                  }) !== quote
                )
                  return acceptedWithoutTrigger()
              } else {
                const buy = previousSide === OrderSide.Buy
                const price = yield* numberToMicros(
                  buy ? quote.value.askPrice : quote.value.bidPrice,
                  'stop trigger quote',
                )
                if (buy ? price < BigInt(stop) : price > BigInt(stop)) return acceptedWithoutTrigger()
              }
              previous = { ...previous, stopTriggeredAt: arrivedAt }
            }
            const remaining = BigInt(previous.quantityAtoms) - BigInt(previous.filledQuantityAtoms)
            const executionIndex = record.executions.length + 1
            const arrival = {
              submittedAt: previous.submittedAt,
              arrivedAt,
              maximumQuoteAgeMs: config.protocol.maximumQuoteAgeMs,
              quote,
            }
            let outcome:
              | ReplayExecutionOutcome
              | {
                  readonly status: 'unavailable'
                  readonly reason: ReplayQuoteRejection | 'outside-regular-session'
                }
            if (unavailableReason !== null) outcome = { status: 'unavailable', reason: unavailableReason }
            else {
              if (quote === undefined)
                return yield* Result.fail(new ReplayBrokerFailure({ message: 'Validated arrival quote is missing' }))
              const consumed = consumedQuoteLiquidity(current.ledger.fills, previous.symbol, previous.side, {
                topic: quote.value.sourceTopic,
                partition: quote.value.sourcePartition,
                offset: quote.value.sourceOffset,
                availableAtMs: quote.availableAtMs,
              })
              outcome = yield* executeQuote(
                previous.side,
                remaining.toString(),
                previous.limitPriceMicros,
                quote.value,
                consumed,
              )
            }
            let execution = makeReplayOrderExecution({
              ...arrival,
              outcome,
              ...(stopTradeIndex === undefined ? {} : { stopTradeIndex }),
            })
            const day = alpacaTimeInForceToContract(previous.timeInForce) !== TimeInForce.ImmediateOrCancel
            let order: ReplayOrder = day
              ? { ...previous, observedAt: arrivedAt, updatedAt: arrivedAt }
              : {
                  ...previous,
                  observedAt: arrivedAt,
                  updatedAt: arrivedAt,
                  canceledAt: arrivedAt,
                  status: contractOrderStatusToAlpaca(OrderStatus.Canceled),
                }
            let nextLedger = current.ledger
            let fees: readonly FeeActivity[] = current.fees
            let fills: readonly FillActivity[] = current.fills
            if (outcome.status === 'filled' && quote !== undefined) {
              const fill: ReplayBrokerFill = {
                ...(isEquityShortProtection(
                  (previous.parentBrokerOrderId === undefined
                    ? previous
                    : current.orders.find((value) => value.order.brokerOrderId === previous.parentBrokerOrderId)?.order
                  )?.nativeProtection,
                ) ||
                current.ledger.positions.some(
                  (position) => position.symbol === previous.symbol && BigInt(position.quantityAtoms) < 0n,
                )
                  ? { inventorySide: 'SHORT' as const }
                  : {}),
                executionIndex,
                symbol: previous.symbol,
                side: previous.side,
                observedAt: arrivedAt,
                quantityAtoms: outcome.filledQuantityAtoms.toString(),
                priceMicros: outcome.fillPriceMicros.toString(),
                notionalMicros: outcome.fillNotionalMicros.toString(),
                brokerOrderId,
                clientOrderId: previous.clientOrderId,
                quoteSource: {
                  topic: quote.value.sourceTopic,
                  partition: quote.value.sourcePartition,
                  offset: quote.value.sourceOffset,
                  availableAtMs: quote.availableAtMs,
                },
              }
              const applied = applyReplayFill(
                current.ledger,
                fill,
                remaining.toString(),
                config.protocol.executionModel,
                config.assumptions.feeMultiplierPpm,
              )
              if (Result.isFailure(applied)) {
                if (
                  applied.failure._tag !== 'IntradayReplayLedgerOversell' &&
                  applied.failure._tag !== 'IntradayReplayLedgerInsufficientCash'
                )
                  return yield* Result.fail(
                    new ReplayBrokerFailure({ message: 'Replay fill accounting failed', cause: applied.failure }),
                  )
                order = {
                  ...previous,
                  status: contractOrderStatusToAlpaca(OrderStatus.Rejected),
                  failedAt: arrivedAt,
                  updatedAt: arrivedAt,
                  observedAt: arrivedAt,
                }
                execution = {
                  ...execution,
                  outcome: {
                    status: 'rejected',
                    reason: applied.failure._tag === 'IntradayReplayLedgerOversell' ? 'oversell' : 'insufficient-cash',
                  },
                }
              } else {
                nextLedger = applied.success
                const fee = replayFeeActivity(
                  accountId,
                  fill,
                  current.ledger.executionFeesMicros,
                  nextLedger.executionFeesMicros,
                  config.assumptions.feeMultiplierPpm,
                )
                if (fee !== null) fees = [...current.fees, fee]
                const totalQuantity = BigInt(previous.filledQuantityAtoms) + outcome.filledQuantityAtoms
                const totalNotional = nextLedger.fills
                  .filter((value) => value.brokerOrderId === brokerOrderId)
                  .reduce((sum, value) => sum + BigInt(value.notionalMicros), 0n)
                const complete = totalQuantity === BigInt(previous.quantityAtoms)
                order = {
                  ...previous,
                  observedAt: arrivedAt,
                  updatedAt: arrivedAt,
                  filledAt: arrivedAt,
                  ...(complete || day ? {} : { canceledAt: arrivedAt }),
                  status: contractOrderStatusToAlpaca(
                    complete ? OrderStatus.Filled : day ? OrderStatus.PartiallyFilled : OrderStatus.Canceled,
                  ),
                  filledQuantityAtoms: totalQuantity.toString(),
                  filledAveragePriceMicros: (
                    (totalNotional * 1_000_000_000n + totalQuantity / 2n) /
                    totalQuantity
                  ).toString(),
                }
                fills = [
                  ...current.fills,
                  {
                    accountId,
                    activityId: `fill::${String(current.fills.length).padStart(16, '0')}::${brokerOrderId}::${executionIndex}`,
                    cumulativeQuantityAtoms: order.filledQuantityAtoms,
                    leavesQuantityAtoms: (BigInt(previous.quantityAtoms) - totalQuantity).toString(),
                    priceAtoms: (outcome.fillPriceMicros * 1000n).toString(),
                    quantityAtoms: outcome.filledQuantityAtoms.toString(),
                    side: previous.side,
                    symbol: previous.symbol,
                    transactionTime: arrivedAt,
                    brokerOrderId,
                    type: complete ? TradeActivityType.Fill : TradeActivityType.PartialFill,
                    orderStatus: order.status,
                  },
                ]
              }
            }
            // The bound SIP tape retains intervening quotes. Keep the first arrival and
            // one receipt for each run of limit-price misses in the append-only journal.
            const repeatedRestingMiss =
              usesEquityTape(previous.symbol) &&
              day &&
              record.executions.length > 1 &&
              latest !== undefined &&
              latest.stopTradeIndex === undefined &&
              latest.outcome.status === 'unfilled' &&
              latest.outcome.reason === 'adverse-price-exceeds-limit' &&
              execution.stopTradeIndex === undefined &&
              execution.outcome.status === 'unfilled' &&
              execution.outcome.reason === latest.outcome.reason
            const executions = repeatedRestingMiss ? record.executions : Chunk.append(record.executions, execution)
            return {
              ...current,
              ledger: nextLedger,
              fees,
              fills,
              orders: reconcileProtectionGroups(
                current.orders.map((entry) =>
                  entry.order.brokerOrderId === brokerOrderId ? { ...entry, order, executions } : entry,
                ),
                arrivedAt,
              ),
            }
          }),
        ).pipe(Effect.tap((next) => (next === current ? Effect.void : retainState(next, arrivedAt)))),
      )
    const settleOrderAndChildren = (
      brokerOrderId: string,
      arrivedAt: string,
      quote: ObservedMarketValue<IntradayQuote> | undefined,
      unavailableReason: ReplayQuoteRejection | 'outside-regular-session' | null,
      initialArrival = false,
    ) =>
      Effect.gen(function* () {
        yield* settleOrder(brokerOrderId, arrivedAt, quote, unavailableReason, initialArrival)
        const current = yield* SynchronizedRef.get(state)
        for (const { order } of current.orders) {
          if (order.parentBrokerOrderId === brokerOrderId && order.firstArrivedAt !== undefined && isOpen(order))
            yield* settleOrder(order.brokerOrderId, arrivedAt, quote, unavailableReason)
        }
      })
    const observeQuote = (atMs: number, quote: ObservedMarketValue<IntradayQuote> | null) =>
      Effect.gen(function* () {
        if (!Number.isSafeInteger(atMs) || (quote !== null && quote.availableAtMs !== atMs))
          return yield* new ReplayBrokerFailure({ message: 'Replay broker market availability is invalid' })
        yield* expireOrders(atMs)
        if (quote === null) return
        const current = yield* SynchronizedRef.get(state)
        for (const record of current.orders) {
          const order = record.order
          if (
            !isOpen(order) ||
            order.symbol !== quote.value.symbol ||
            alpacaTimeInForceToContract(order.timeInForce) === TimeInForce.ImmediateOrCancel ||
            order.firstArrivedAt === undefined ||
            Date.parse(order.firstArrivedAt) > atMs
          )
            continue
          const previous = Option.getOrUndefined(Chunk.last(record.executions))
          if (
            (previous !== undefined && Date.parse(previous.arrivedAt) > atMs) ||
            (usesEquityTape(order.symbol) && Date.parse(order.updatedAt) > atMs) ||
            (previous?.quote?.sourceTopic === quote.value.sourceTopic &&
              previous.quote.sourcePartition === quote.value.sourcePartition &&
              previous.quote.sourceOffset === quote.value.sourceOffset &&
              previous.quote.availableAtMs === quote.availableAtMs)
          )
            continue
          yield* settleOrderAndChildren(
            order.brokerOrderId,
            utcInstantFromEpochMillis(atMs),
            quote,
            replayQuoteRejection(quote, order.symbol, atMs, quoteProtocol(order.symbol)),
          )
        }
      })
    const observeMarket = (atMs: number, quote: ObservedMarketValue<IntradayQuote> | null) =>
      observeQuote(atMs, quote !== null && usesEquityTape(quote.value.symbol) ? null : quote)
    const observeEquityExecution = (index: number) =>
      Effect.gen(function* () {
        const event = equityTape?.entry(index)
        if (event === undefined)
          return yield* new ReplayBrokerFailure({ message: 'Equity execution event is outside the bound tape' })
        if (event.kind === 'quote') return yield* observeQuote(event.atMs, event.quote)
        yield* expireOrders(event.atMs)
        if (event.quote === undefined) return
        for (const { order } of (yield* SynchronizedRef.get(state)).orders) {
          if (
            order.symbol === event.symbol &&
            alpacaOrderTypeToContract(order.orderType) === OrderType.StopLimit &&
            order.stopTriggeredAt === undefined &&
            order.firstArrivedAt !== undefined &&
            Date.parse(order.firstArrivedAt) <= event.atMs &&
            isOpen(order)
          )
            yield* settleOrder(
              order.brokerOrderId,
              utcInstantFromEpochMillis(event.atMs),
              event.quote,
              null,
              false,
              index,
            )
        }
      })
    const closingEquity = (
      current: Pick<ReplayBrokerState, 'ledger'> & { readonly orders: readonly Pick<ReplayBrokerOrder, 'order'>[] },
      closeAt: string,
    ) =>
      Effect.gen(function* () {
        let closingLedger = yield* Effect.fromResult(createReplayLedger<ReplayBrokerFill>(config.openingCashMicros))
        const ordersById = new Map<string, ReplayOrder>()
        for (let i = 0; i < current.orders.length; i += 1) {
          const order = current.orders[i]!.order
          if (!ordersById.has(order.brokerOrderId)) ordersById.set(order.brokerOrderId, order)
        }
        for (const fill of current.ledger.fills) {
          if (fill.observedAt > closeAt) break
          const order = ordersById.get(fill.brokerOrderId)
          if (order === undefined || order.quantityAtoms === undefined)
            return yield* new ReplayBrokerFailure({ message: 'Session close has an unknown order' })
          closingLedger = yield* Effect.fromResult(
            applyReplayFill(
              closingLedger,
              fill,
              order.quantityAtoms,
              config.protocol.executionModel,
              config.assumptions.feeMultiplierPpm,
            ),
          )
        }
        let equity = BigInt(closingLedger.cashMicros)
        let valuationQualified = true
        for (const position of closingLedger.positions) {
          const atMs = Date.parse(closeAt)
          const quote = yield* quoteAt(position.symbol, atMs, null)
          if (!valuationQuoteUsable(quote, position.symbol, atMs))
            return yield* new ReplayBrokerFailure({ message: 'Session close has no retained valuation quote' })
          const short = BigInt(position.quantityAtoms) < 0n
          if (
            !quoteUsable(quote, position.symbol, atMs) ||
            !Number.isFinite(short ? quote.value.askSize : quote.value.bidSize) ||
            (short ? quote.value.askSize : quote.value.bidSize) <= 0
          )
            valuationQualified = false
          const price = yield* Effect.fromResult(
            numberToMicros(short ? quote.value.askPrice : quote.value.bidPrice, 'mark.price'),
          )
          const magnitude = short ? -BigInt(position.quantityAtoms) : BigInt(position.quantityAtoms)
          const value = yield* Effect.fromResult(notionalMicros(magnitude, price))
          equity += short ? -value : value
        }
        return { equityMicros: equity.toString(), valuationQualified }
      })
    if (restored !== undefined) {
      const restoredOrdersById = new Map<string, ReplayOrder>()
      for (let i = 0; i < restored.state.orders.length; i += 1) {
        const order = restored.state.orders[i]!.order
        if (!restoredOrdersById.has(order.brokerOrderId)) restoredOrdersById.set(order.brokerOrderId, order)
      }
      const consumedLiquidity = new Map<string, bigint>()
      const filledQuantities = new Map<string, bigint>()
      for (const [fillIndex, fill] of restored.state.ledger.fills.entries()) {
        const order = restoredOrdersById.get(fill.brokerOrderId)
        const arrivedAtMs = Date.parse(fill.observedAt)
        const quote = yield* quoteAt(fill.symbol, arrivedAtMs, fill.quoteSource)
        if (
          order === undefined ||
          !quoteUsable(quote, fill.symbol, arrivedAtMs) ||
          arrivedAtMs < Date.parse(order.submittedAt) + config.assumptions.latencyMs ||
          quote.value.sourceTopic !== fill.quoteSource.topic ||
          quote.value.sourcePartition !== fill.quoteSource.partition ||
          quote.value.sourceOffset !== fill.quoteSource.offset ||
          quote.availableAtMs !== fill.quoteSource.availableAtMs
        )
          return yield* new ReplayBrokerFailure({ message: 'Restored fill has no matching retained arrival quote' })
        const liquidityKey = quoteLiquidityKey(fill.symbol, order.side, fill.quoteSource)
        const priorConsumption = consumedLiquidity.get(liquidityKey) ?? 0n
        const outcome = yield* Effect.fromResult(
          executeQuote(
            order.side,
            (
              replayQuantityAtFill(restored.state, order, fillIndex) - (filledQuantities.get(order.brokerOrderId) ?? 0n)
            ).toString(),
            order.limitPriceMicros,
            quote.value,
            priorConsumption,
          ),
        )
        if (
          outcome.status !== 'filled' ||
          outcome.filledQuantityAtoms.toString() !== fill.quantityAtoms ||
          outcome.fillPriceMicros.toString() !== fill.priceMicros ||
          outcome.fillNotionalMicros.toString() !== fill.notionalMicros
        )
          return yield* new ReplayBrokerFailure({ message: 'Restored fill differs from retained quote execution' })
        consumedLiquidity.set(liquidityKey, priorConsumption + BigInt(fill.quantityAtoms))
        filledQuantities.set(
          order.brokerOrderId,
          (filledQuantities.get(order.brokerOrderId) ?? 0n) + BigInt(fill.quantityAtoms),
        )
      }
      for (const close of restored.state.sessionCloses) {
        const calendar = yield* Effect.fromResult(
          normalizeMarketCalendarResult(
            config.calendar.filter((session) => session.date === close.sessionDate),
            { start: close.sessionDate, end: close.sessionDate },
          ),
        )
        const session = calendar.providerSessions[0]
        if (session === undefined) return yield* new ReplayBrokerFailure({ message: 'Restored close has no session' })
        const equity = yield* closingEquity(restored.state, session.regularCloseAt)
        if (equity.equityMicros !== close.equityMicros || equity.valuationQualified !== close.valuationQualified)
          return yield* new ReplayBrokerFailure({
            message: 'Restored closing equity differs from retained quotes and fills',
          })
      }
    }
    const markedPositions = Effect.gen(function* () {
      const current = yield* readState
      const observedAt = yield* now
      const marked = yield* Effect.forEach(current.ledger.positions, (position) =>
        Effect.gen(function* () {
          const metadata = asset(position.symbol)
          const quote = yield* quoteAt(position.symbol, Date.parse(observedAt), null)
          if (metadata === undefined || !valuationQuoteUsable(quote, position.symbol, Date.parse(observedAt)))
            return yield* new ReplayBrokerFailure({
              message: `Replay position mark unavailable for ${position.symbol}`,
            })
          const short = BigInt(position.quantityAtoms) < 0n
          const magnitude = short ? -BigInt(position.quantityAtoms) : BigInt(position.quantityAtoms)
          const price = yield* Effect.fromResult(
            numberToMicros(short ? quote.value.askPrice : quote.value.bidPrice, 'mark.price'),
          )
          const unsignedValue = yield* Effect.fromResult(notionalMicros(magnitude, price))
          const value = short ? -unsignedValue : unsignedValue
          const positionValue = {
            accountId,
            assetId: metadata.assetId,
            symbol: position.symbol,
            exchange: metadata.exchange,
            assetClass: metadata.assetClass,
            side: short ? PositionSide.Short : PositionSide.Long,
            quantityAtoms: position.quantityAtoms,
            costBasisMicros: position.costBasisMicros,
            averageEntryPriceMicros: (
              (BigInt(position.costBasisMicros) * 1_000_000_000n) /
              BigInt(position.quantityAtoms)
            ).toString(),
            marketPriceMicros: price.toString(),
            marketValueMicros: value.toString(),
            unrealizedPnlMicros: (value - BigInt(position.costBasisMicros)).toString(),
            observedAt,
          } satisfies Position
          return {
            position: positionValue,
            mark: {
              symbol: position.symbol,
              priceMicros: price.toString(),
              eventAt: quote.value.eventAt,
              availableAtMs: quote.availableAtMs,
              ageNanos: (
                BigInt(Date.parse(observedAt)) * 1_000_000n -
                intradayInstantNanos(quote.value.eventAt)
              ).toString(),
              staleForExecution: !quoteUsable(quote, position.symbol, Date.parse(observedAt)),
              bidLiquidityAvailable: Number.isFinite(quote.value.bidSize) && quote.value.bidSize > 0,
              ...(short
                ? { coverLiquidityAvailable: Number.isFinite(quote.value.askSize) && quote.value.askSize > 0 }
                : {}),
              topic: quote.value.sourceTopic,
              partition: quote.value.sourcePartition,
              offset: quote.value.sourceOffset,
              recordHash: quote.recordHash,
            },
          }
        }),
      )
      return {
        positions: marked.map(({ position }) => position),
        observedAt,
        valuation: {
          model: marked.some(({ position }) => position.side === PositionSide.Short)
            ? 'last-observed-executable-side'
            : 'last-observed-bid',
          observedAt,
          marks: marked.map(({ mark }) => mark),
        } satisfies ReplayValuationEvidence,
      }
    })
    const readOrder = (find: (order: Order) => boolean, operation: 'order-by-id' | 'order-by-client-id') =>
      Effect.gen(function* () {
        const current = yield* readState
        const found = current.orders.find((entry) => find(entry.order))
        if (found === undefined)
          return yield* new BrokerReadError({
            operation,
            kind: BrokerReadErrorKind.NotFound,
            message: 'Simulated order not found',
            retryable: false,
            status: 404,
          })
        const observedAt = yield* now
        return yield* evidence(groupOrder(found.order, current.orders, observedAt), observedAt)
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof BrokerReadError ? cause : readFailure(operation, 'Replay order read failed', cause),
        ),
      )

    const read: BrokerReadShape = {
      account: Effect.gen(function* () {
        yield* synchronizeReferenceEquities
        const current = yield* readState
        const { positions, observedAt } = yield* markedPositions
        const date = newYorkDateFromEpochMillis(Date.parse(observedAt))
        const previousSession = referenceSessions
          .filter((session) => session.date < date && Date.parse(session.closeAt) >= startedAtMs)
          .toSorted((a, b) => compareCodePoint(a.date, b.date))
          .at(-1)
        const previousClose = current.sessionCloses.find((session) => session.sessionDate === previousSession?.date)
        if (previousSession !== undefined && previousClose === undefined)
          return yield* new ReplayBrokerFailure({ message: `Missing prior session equity for ${previousSession.date}` })
        const equity =
          BigInt(current.ledger.cashMicros) +
          positions.reduce((total, position) => total + BigInt(position.marketValueMicros), 0n)
        return yield* evidence(
          {
            cryptoStatus: cryptoEnabled ? 'ACTIVE' : null,
            cryptoFeeTier: null,
            cashReportingQuantumMicros: '1' as const,
            nonMarginableBuyingPowerMicros: cryptoEnabled ? current.ledger.cashMicros : null,

            id: accountId,
            status: contractAccountStatusToAlpaca(AccountStatus.Active),
            currency: 'USD',
            cashMicros: current.ledger.cashMicros,
            equityMicros: equity.toString(),
            lastEquityMicros: previousClose?.equityMicros ?? current.ledger.openingCashMicros,
            buyingPowerMicros: (() => {
              const reserved = positions
                .filter((position) => position.side === PositionSide.Short)
                .reduce(
                  (sum, position) =>
                    sum - BigInt(position.costBasisMicros) + (-BigInt(position.marketValueMicros) * 3n + 1n) / 2n,
                  0n,
                )
              const available = BigInt(current.ledger.cashMicros) - reserved
              return (available > 0n ? available : 0n).toString()
            })(),
            ...(config.shortingEnabled === undefined ? {} : { shortingEnabled: config.shortingEnabled }),
            accountBlocked: false,
            tradingBlocked: false,
            tradeSuspendedByUser: false,
            observedAt,
          } satisfies Account,
          observedAt,
        )
      }).pipe(Effect.mapError((cause) => readFailure('account', 'Replay account read failed', cause))),
      positions: Effect.gen(function* () {
        const { positions, observedAt } = yield* markedPositions
        return yield* evidence(positions, observedAt)
      }).pipe(Effect.mapError((cause) => readFailure('positions', 'Replay positions read failed', cause))),
      accountConfiguration: Effect.gen(function* () {
        const observedAt = yield* now
        return yield* evidence(
          yield* Effect.fromResult(
            normalizeAccountConfigurationResult(
              {
                fractional_trading: config.fractionalTrading,
                ...(config.shortingEnabled === undefined ? {} : { no_shorting: !config.shortingEnabled }),
              },
              observedAt,
            ),
          ),
          observedAt,
        )
      }).pipe(
        Effect.mapError((cause) => readFailure('account-configuration', 'Replay account configuration failed', cause)),
      ),
      assetBySymbol: (symbol) =>
        Effect.gen(function* () {
          const found = asset(symbol)
          if (found === undefined) return yield* readFailure('asset-by-symbol', `Missing captured asset ${symbol}`)
          const observedAt = yield* now
          return yield* evidence({ ...found, observedAt }, observedAt)
        }).pipe(Effect.mapError((cause) => readFailure('asset-by-symbol', 'Replay asset read failed', cause))),
      marketCalendar: (query) =>
        Effect.gen(function* () {
          const request = yield* Effect.fromResult(
            Schema.decodeUnknownResult(MarketCalendarQueryBase, strictParseOptions)(query),
          )
          const calendar = yield* Effect.fromResult(
            normalizeMarketCalendarResult(
              config.calendar.filter((entry) => entry.date >= request.start && entry.date <= request.end),
              request,
            ),
          )
          return yield* evidence(calendar, yield* now)
        }).pipe(Effect.mapError((cause) => readFailure('market-calendar', 'Replay calendar read failed', cause))),
      orderById: (id) => readOrder((order) => order.brokerOrderId === id, 'order-by-id'),
      orderByClientId: (id) => readOrder((order) => order.clientOrderId === id, 'order-by-client-id'),
      orders: (query) =>
        Effect.gen(function* () {
          const current = yield* readState
          const observedAt = yield* now
          const orders = current.orders
            .map((entry) => entry.order)
            .filter(
              (order) =>
                (query?.status === 'open'
                  ? isWorking(order)
                  : (order.parentBrokerOrderId === undefined ||
                      alpacaOrderStatusToContract(order.status) === OrderStatus.Replaced) &&
                    (query?.status !== 'closed' || !isWorking(order))) &&
                (query?.symbols === undefined || query.symbols.includes(order.symbol)) &&
                (query?.side === undefined || query.side === order.side) &&
                (query?.after === undefined || order.createdAt > query.after) &&
                (query?.until === undefined || order.createdAt < query.until),
            )
            .toSorted((a, b) => (query?.direction === 'asc' ? 1 : -1) * a.createdAt.localeCompare(b.createdAt))
          const selected = orders.slice(0, query?.limit ?? 500)
          return yield* evidence(
            query?.status === 'open'
              ? selected.map((order) => publicOrder(order, observedAt))
              : groupOrders(selected, current.orders, observedAt),
            observedAt,
          )
        }).pipe(Effect.mapError((cause) => readFailure('orders', 'Replay orders read failed', cause))),
      fillActivities: (query) =>
        Effect.gen(function* () {
          const current = yield* readState
          const values = current.fills
            .filter(
              (fill) =>
                (query?.date === undefined || fill.transactionTime.slice(0, 10) === query.date) &&
                (query?.after === undefined || fill.transactionTime > query.after) &&
                (query?.until === undefined || fill.transactionTime < query.until),
            )
            .toSorted(
              (a, b) =>
                (query?.direction === 'asc' ? 1 : -1) *
                (a.transactionTime.localeCompare(b.transactionTime) || a.activityId.localeCompare(b.activityId)),
            )
          const start =
            query?.pageToken === undefined ? 0 : values.findIndex((fill) => fill.activityId === query.pageToken) + 1
          if (query?.pageToken !== undefined && start === 0)
            return yield* readFailure('fill-activities', 'Unknown replay fill page token')
          const items = values.slice(start, start + (query?.pageSize ?? 100))
          const last = items.at(-1)
          return yield* evidence(
            {
              items,
              ...(last !== undefined && start + items.length < values.length ? { nextPageToken: last.activityId } : {}),
            },
            yield* now,
          )
        }).pipe(Effect.mapError((cause) => readFailure('fill-activities', 'Replay fill read failed', cause))),
      feeActivities: (query) =>
        Effect.gen(function* () {
          const current = yield* readState
          const values = current.fees
            .filter((fee) => query?.date === undefined || fee.date === query.date)
            .toSorted(
              (a, b) =>
                (query?.direction === 'asc' ? 1 : -1) *
                (a.date.localeCompare(b.date) || a.activityId.localeCompare(b.activityId)),
            )
          const start =
            query?.pageToken === undefined ? 0 : values.findIndex((fee) => fee.activityId === query.pageToken) + 1
          if (query?.pageToken !== undefined && start === 0)
            return yield* readFailure('fee-activities', 'Unknown replay fee page token')
          const items = values.slice(start, start + (query?.pageSize ?? 100))
          const last = items.at(-1)
          return yield* evidence(
            {
              items,
              ...(last !== undefined && start + items.length < values.length ? { nextPageToken: last.activityId } : {}),
            },
            yield* now,
          )
        }).pipe(Effect.mapError((cause) => readFailure('fee-activities', 'Replay fee read failed', cause))),
    }

    const recordRouting = <A extends { readonly evidence: { readonly observedAt: string } }>(
      operation: MutationOperation,
      request: (
        mark: (at: string) => Effect.Effect<void>,
      ) => Effect.Effect<A, BrokerMutationError | ReplayBrokerFailure>,
    ) =>
      Effect.gen(function* () {
        const startedAt = yield* now
        const dispatched = yield* Ref.make<string | null>(null)
        const mark = (at: string) => Ref.set(dispatched, at)
        const result = yield* request(mark).pipe(Effect.result)
        const completedAt = yield* now
        const routing = { startedAt, requestDispatchedAt: yield* Ref.get(dispatched), completedAt }
        if (Result.isFailure(result)) {
          const error = result.failure
          if (!(error instanceof BrokerMutationError)) return yield* error
          return yield* new BrokerMutationError({
            failure: error.failure,
            outcome: error.outcome,
            message: error.message,
            operation,
            ...(error.requestHash === undefined ? {} : { requestHash: error.requestHash }),
            ...(error.brokerOrderId === undefined ? {} : { brokerOrderId: error.brokerOrderId }),
            ...(error.brokerCode === undefined ? {} : { brokerCode: error.brokerCode }),
            ...(error.denialReason === undefined ? {} : { denialReason: error.denialReason }),
            ...(error.cause === undefined ? {} : { cause: error.cause }),
            evidence: { ...error.evidence, observedAt: completedAt, routing },
          })
        }
        return { ...result.success, evidence: { ...result.success.evidence, observedAt: completedAt, routing } }
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof BrokerMutationError
            ? cause
            : new BrokerMutationError({
                operation,
                failure: MutationFailure.Unknown,
                outcome: MutationOutcome.Unknown,
                message: 'Simulated mutation routing clock failed; reconcile before retrying',
                cause: causeSummary(cause),
              }),
        ),
      )

    const replaceStopOrder: NonNullable<BrokerMutationShape['replaceStopOrder']> = (input) =>
      Effect.gen(function* () {
        const submittedAt = yield* config.submissionTime ?? now
        if (input.be30 === undefined)
          return yield* replayPatchFailure('Replay stop replacement requires a BE30 command')
        const brokerOrderId = yield* Effect.fromResult(
          simulatedReplayBrokerOrderId(config.runId, input.be30.replacementClientOrderId),
        )
        const arrivalMs = Date.parse(submittedAt) + config.assumptions.latencyMs
        if (config.advanceToArrival === undefined) yield* Effect.sleep(config.assumptions.latencyMs)
        else yield* config.advanceToArrival(arrivalMs)
        const arrivedAt = yield* now
        if (Date.parse(arrivedAt) !== arrivalMs)
          return yield* replayPatchFailure('Replay stop arrived off its routing clock')
        yield* readState
        return yield* SynchronizedRef.modifyEffect(state, (current) =>
          Effect.gen(function* () {
            const { next, request, priorStop, replacementStop, takeProfitLeg, lineage } = yield* Effect.fromResult(
              applyReplayReplacement(current, input, brokerOrderId, submittedAt, arrivedAt),
            )
            const prior = publicOrder(priorStop, arrivedAt)
            const replacement = publicOrder(replacementStop, arrivedAt)
            const receipt = {
              request,
              lineage,
              priorStop: prior,
              replacementStop: replacement,
              takeProfitLeg: publicOrder(takeProfitLeg, arrivedAt),
              patchEvidence: (yield* evidence(replacement, arrivedAt)).evidence,
              priorReadbackEvidence: (yield* evidence(prior, arrivedAt)).evidence,
            }
            yield* retainState(next, arrivedAt)
            return [receipt, next] as const
          }),
        )
      }).pipe(
        Effect.mapError((cause) =>
          replayPatchFailure(
            typeof cause === 'string'
              ? cause
              : 'message' in cause
                ? cause.message
                : 'Replay stop replacement hash failed',
          ),
        ),
      )
    const mutation: BrokerMutationShape = {
      ...(config.protocol.stopReplacement === 'BE30' ? { replaceStopOrder } : {}),
      submit: (intent: Intent) =>
        recordRouting(MutationOperation.Submit, (mark) =>
          Effect.gen(function* () {
            yield* readState
            const prepared = yield* Effect.fromResult(prepareSubmit(intent, accountId))
            const request = prepared.request
            if (!config.fractionalTrading && orderRequestRequiresFractionalTrading(request))
              return yield* mutationFailure(
                MutationOperation.Submit,
                'Replay account configuration disables fractional trading',
              )
            const observedAt = yield* config.submissionTime ?? now
            yield* mark(observedAt)
            const metadata = asset(intent.symbol)
            if (metadata === undefined || !metadata.tradable)
              return yield* mutationFailure(MutationOperation.Submit, 'Captured asset is not tradable')
            if (
              intent.protection?._tag === 'EquityShortBracket' &&
              (config.shortingEnabled !== true ||
                metadata.equityShort?.marginable !== true ||
                metadata.equityShort?.shortable !== true ||
                metadata.equityShort?.easyToBorrow !== true)
            )
              return yield* mutationFailure(
                MutationOperation.Submit,
                'Replay native short requires explicit account and captured borrow assumptions',
              )
            const limit = yield* Effect.fromResult(decimalToMicrosResult(request.limit_price, false, 'limit price'))
            const brokerOrderId = yield* Effect.fromResult(
              simulatedReplayBrokerOrderId(config.runId, intent.clientOrderId),
            )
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
                const childId = yield* Effect.fromResult(simulatedReplayBrokerOrderId(config.runId, clientOrderId))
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
                    status: isBracketProtection(terms)
                      ? alpacaHeldOrderStatus
                      : contractOrderStatusToAlpaca(OrderStatus.New),
                  },
                })
              }
            }
            const existing = yield* SynchronizedRef.modify(state, (current) => {
              const previous = current.orders.find((entry) => entry.order.clientOrderId === intent.clientOrderId)
              return [
                previous,
                previous === undefined
                  ? {
                      ...current,
                      orders: [
                        ...current.orders,
                        { requestHash: prepared.requestHash, order: pending, executions: Chunk.empty() },
                        ...children,
                      ],
                    }
                  : current,
              ] as const
            })
            if (existing !== undefined && existing.requestHash !== prepared.requestHash)
              return yield* mutationFailure(
                MutationOperation.Submit,
                'Client order ID conflicts with a different replay request',
              )
            if (existing === undefined) {
              const delivery = yield* Effect.gen(function* () {
                const submittedAtMs = Date.parse(observedAt)
                const sessionDate = newYorkDateFromEpochMillis(submittedAtMs)
                const calendar = yield* read.marketCalendar({ start: sessionDate, end: sessionDate })
                const session = calendar.value.providerSessions.find((value) => value.date === sessionDate)
                const continuous = instrumentMarket(intent.symbol) === MarketKind.Crypto
                const closeMs = continuous
                  ? Number.POSITIVE_INFINITY
                  : session === undefined
                    ? submittedAtMs
                    : Date.parse(request.extended_hours ? session.sessionCloseAt : session.regularCloseAt)
                // A regular-session IOC still in transit expires at the close. It cannot fill after the session.
                const expectedArrivalMs = Math.max(
                  submittedAtMs,
                  Math.min(submittedAtMs + config.assumptions.latencyMs, closeMs),
                )
                if (config.advanceToArrival === undefined) yield* Effect.sleep(expectedArrivalMs - submittedAtMs)
                else {
                  yield* config.advanceToArrival(expectedArrivalMs)
                  if ((yield* Clock.currentTimeMillis) !== expectedArrivalMs)
                    return yield* new ReplayBrokerFailure({
                      message: 'Historical arrival scheduler did not reach the exact broker delivery time',
                    })
                }
                const arrivedAtMs = yield* Clock.currentTimeMillis
                const arrivedAt = yield* now
                const sessionOpen =
                  continuous ||
                  (session !== undefined &&
                    submittedAtMs >=
                      Date.parse(request.extended_hours ? session.sessionOpenAt : session.regularOpenAt) &&
                    arrivedAtMs < closeMs)
                const quote = sessionOpen ? yield* quoteAt(intent.symbol, arrivedAtMs, null) : undefined
                const unavailableReason = sessionOpen
                  ? replayQuoteRejection(quote, intent.symbol, arrivedAtMs, quoteProtocol(intent.symbol))
                  : 'outside-regular-session'
                yield* settleOrderAndChildren(brokerOrderId, arrivedAt, quote, unavailableReason, true)
              }).pipe(
                Effect.onExit((exit) =>
                  Exit.isSuccess(exit)
                    ? Effect.void
                    : Effect.gen(function* () {
                        const failedAt = yield* now
                        yield* updateCommittedState(failedAt, (current) => ({
                          ...current,
                          orders: reconcileProtectionGroups(
                            current.orders.map((entry) =>
                              entry.order.brokerOrderId === brokerOrderId && isOpen(entry.order)
                                ? {
                                    ...entry,
                                    deliveryFailure: causeSummary(Cause.squash(exit.cause)),
                                    order: {
                                      ...entry.order,
                                      status: contractOrderStatusToAlpaca(OrderStatus.Canceled),
                                      canceledAt: failedAt,
                                      updatedAt: failedAt,
                                      observedAt: failedAt,
                                    },
                                  }
                                : entry,
                            ),
                            failedAt,
                          ),
                        }))
                      }),
                ),
                Effect.forkIn(brokerScope, { startImmediately: true }),
              )
              yield* Fiber.join(delivery)
            }
            const receipt = yield* read.orderById(brokerOrderId)
            return { requestHash: prepared.requestHash, order: receipt.value, evidence: receipt.evidence }
          }).pipe(
            Effect.mapError((cause) =>
              cause instanceof BrokerMutationError
                ? cause
                : new BrokerMutationError({
                    operation: MutationOperation.Submit,
                    failure: MutationFailure.Unknown,
                    outcome: MutationOutcome.Unknown,
                    message: 'Simulated broker submit failed; recover through order lookup',
                    cause: causeSummary(cause),
                  }),
            ),
          ),
        ),
      cancel: (brokerOrderId) =>
        recordRouting(MutationOperation.Cancel, (mark) =>
          Effect.gen(function* () {
            const prepared = yield* Effect.fromResult(prepareCancel(brokerOrderId))
            const observedAt = yield* now
            yield* read.orderById(brokerOrderId)
            yield* mark(yield* now)
            const target = (yield* readState).orders.find((entry) => entry.order.brokerOrderId === brokerOrderId)?.order
            const groupId = target?.parentBrokerOrderId ?? brokerOrderId
            yield* updateCommittedState(observedAt, (current) => ({
              ...current,
              orders: current.orders.map((entry) =>
                (entry.order.brokerOrderId === groupId || entry.order.parentBrokerOrderId === groupId) &&
                isWorking(entry.order)
                  ? {
                      ...entry,
                      order: {
                        ...entry.order,
                        observedAt,
                        updatedAt: observedAt,
                        canceledAt: observedAt,
                        status: contractOrderStatusToAlpaca(OrderStatus.Canceled),
                      },
                    }
                  : entry,
              ),
            }))
            return yield* Effect.fromResult(
              classifyCancelResponse({
                ...prepared,
                status: 204,
                requestId: `replay-cancel-${prepared.requestHash}`,
                observedAt,
              }),
            )
          }).pipe(
            Effect.mapError((cause) =>
              cause instanceof BrokerMutationError
                ? cause
                : mutationFailure(MutationOperation.Cancel, 'Simulated cancel failed'),
            ),
          ),
        ),
      orderById: read.orderById,
      orderByClientId: read.orderByClientId,
    }
    const synchronizeReferenceEquities = Effect.gen(function* () {
      const observedAt = yield* now
      let current = yield* readState
      for (const session of referenceSessions) {
        if (
          Date.parse(session.closeAt) < startedAtMs ||
          session.closeAt > observedAt ||
          current.sessionCloses.some((close) => close.sessionDate === session.date)
        )
          continue
        const closing = yield* closingEquity(current, session.closeAt)
        const close = { sessionDate: session.date, ...closing }
        yield* updateCommittedState(observedAt, (value) =>
          value.sessionCloses.some((prior) => prior.sessionDate === session.date)
            ? value
            : { ...value, sessionCloses: [...value.sessionCloses, close] },
        )
        current = yield* readState
        const retained = current.sessionCloses.find((prior) => prior.sessionDate === session.date)
        if (retained?.equityMicros !== close.equityMicros || retained.valuationQualified !== close.valuationQualified)
          return yield* new ReplayBrokerFailure({ message: 'Broker reference equity changed after it was recorded' })
      }
    })
    const valuationAt = (input: string) =>
      Effect.gen(function* () {
        const at = yield* Effect.fromResult(Schema.decodeUnknownResult(UtcInstantSchema, strictParseOptions)(input))
        if (Date.parse(at) > (yield* Clock.currentTimeMillis))
          return yield* new ReplayBrokerFailure({
            message: 'Valuation cannot be captured before its requested boundary',
          })
        const current = yield* readState
        if (current.orders.some((record) => record.deliveryFailure !== undefined))
          return yield* new ReplayBrokerFailure({ message: 'Cannot value simulation after a broker delivery failure' })
        const closing = yield* closingEquity(current, at)
        yield* synchronizeReferenceEquities
        const openOrderCount = current.orders.filter(
          ({ order }) => order.submittedAt <= at && (isOpen(order) || order.updatedAt > at),
        ).length
        const referenceValuationQualified = (yield* readState).sessionCloses.every(
          (close) =>
            close.valuationQualified ||
            !referenceSessions.some((session) => session.date === close.sessionDate && session.closeAt <= at),
        )
        return {
          at,
          ...closing,
          valuationQualified: closing.valuationQualified && referenceValuationQualified,
          openOrderCount,
        }
      })
    const checkpoint = Effect.gen(function* () {
      const observedAt = yield* now
      return yield* Effect.fromResult(makeReplayBrokerCheckpoint(config, toBrokerState(yield* readState), observedAt))
    })
    const advanceToArrival = config.advanceToArrival
    const waitForSnapshotRetry = (milliseconds: number) =>
      advanceToArrival === undefined
        ? Effect.sleep(milliseconds)
        : Clock.currentTimeMillis.pipe(
            Effect.flatMap((at) => advanceToArrival(at + milliseconds)),
            Effect.mapError((cause) => readFailure('preflight', 'Replay snapshot retry could not advance', cause)),
          )
    let reconciliationCut: { readonly id: symbol; readonly brokerState: ReplayBrokerPassState } | undefined
    const reconciliationSnapshot = Effect.gen(function* () {
      const brokerState = yield* SynchronizedRef.get(state)
      const snapshot = yield* readStableBrokerSnapshot(read, now, waitForSnapshotRetry)
      if ((yield* SynchronizedRef.get(state)) !== brokerState) return { snapshot, complete: Effect.void }
      const id = Symbol()
      reconciliationCut = { id, brokerState }
      return { snapshot, cut: id, complete: Effect.void }
    }).pipe(Effect.mapError((cause) => readFailure('preflight', 'Replay broker snapshot failed', cause)))
    const isReconciliationCutCurrent = (cut: BrokerReconciliationCut) =>
      Effect.gen(function* () {
        const observed = reconciliationCut
        if (observed === undefined || cut !== observed.id) return false
        return (
          (yield* Ref.get(retentionFailure)) === undefined &&
          (yield* SynchronizedRef.get(state)) === observed.brokerState
        )
      })
    return {
      accountId,
      sourceManifestHash: config.sourceManifestHash,
      isReconciliationCutCurrent,
      read: {
        ...read,
        projection: {
          fresh: read,
          invalidate: Effect.void,
          withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
          reconciliationSnapshot,
          submissionSnapshot: () =>
            Effect.all({
              account: read.account,
              positions: read.positions,
              openOrders: read.orders({ status: OrderCollection.Open, limit: 500 }),
            }),
        },
      },
      mutation,
      observeMarket,
      observeEquityExecution,
      valuationAt,
      valuation: markedPositions.pipe(Effect.map(({ valuation }) => valuation)),
      passSnapshot: readState,
      snapshot: readState.pipe(Effect.map(toBrokerState)),
      checkpoint,
    }
  })
