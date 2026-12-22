import { Chunk, Data, Result } from 'effect'
import type { Effect, Ref, Scope, SynchronizedRef } from 'effect'

import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import type {
  AssetClass,
  AssetObservation,
  FeeActivity,
  FillActivity,
  MarketCalendarResponseSchema,
  Order,
  ReadResult,
} from '../../broker/alpaca/model'
import {
  alpacaOrderStatusToContract,
  isAlpacaHeldOrderStatus,
  type AlpacaExecutionOrderTypeWire,
  type AlpacaExecutionTimeInForceWire,
  type AlpacaOrderSideWire,
  type AlpacaOrderStatusWire,
} from '../../broker/alpaca/wire-adapters'
import { BrokerMutationError, MutationFailure, type MutationOperation } from '../../broker/alpaca-mutations/model'
import type { Be30Command } from '../../execution/be30'
import { MutationOutcome, OrderStatus, type NativeProtection } from '../../execution/contracts'
import type { ExecutionModelV6Schema } from '../../execution-model-contract'
import { canonicalHashV1Result } from '../../hash'
import type { IntradayQuote } from '../../market-data/intraday/model'
import type { ObservedMarketValue, ObservedQuoteSource } from '../../market-data/streaming/projection'
import type {
  executeReplayQuote,
  makeReplayBrokerCheckpoint,
  ReplayBrokerCheckpoint,
  ReplayCheckpointFailure,
} from '../broker-checkpoint'
import type { ReplayOrderExecution, ReplayQuoteProtocol } from '../broker-execution-evidence'
import type { EquityExecutionTape } from '../equity-execution-tape'
import type { ReplayExecutionAssumptions, ReplayExecutionOutcome } from '../execution-core'
import type { EconomicReplayFill, ReplayLedger } from '../ledger'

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

export type ReplayBrokerPassOrder = Omit<ReplayBrokerOrder, 'executions'> & {
  readonly executions: Chunk.Chunk<ReplayOrderExecution>
}

export type ReplayBrokerPassState = Omit<ReplayBrokerState, 'orders'> & {
  readonly orders: readonly ReplayBrokerPassOrder[]
}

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

export interface ReplayReferenceSession {
  readonly date: string
  readonly openAt: string
  readonly closeAt: string
}

type ReplayQuoteError =
  ReturnType<typeof executeReplayQuote> extends Result.Result<infer _Success, infer Failure> ? Failure : never

export type ReplayRetainStateError =
  | ReplayBrokerFailure
  | (ReturnType<typeof makeReplayBrokerCheckpoint> extends Result.Result<infer _Success, infer Failure>
      ? Failure
      : never)

export type ExecuteBrokerQuote = (
  side: AlpacaOrderSideWire,
  quantity: string,
  limit: string,
  quote: IntradayQuote,
  consumedLiquidityMicros?: bigint,
) => Result.Result<ReplayExecutionOutcome, Exclude<ReplayQuoteError, ReplayCheckpointFailure> | ReplayBrokerFailure>

export interface ReplayBrokerEnv {
  readonly config: ReplayBrokerConfig
  readonly accountId: string
  readonly startedAtMs: number
  readonly cryptoEnabled: boolean
  readonly equityTape: EquityExecutionTape | undefined
  readonly usesEquityTape: (symbol: string) => boolean
  readonly quoteProtocol: (symbol: string) => ReplayQuoteProtocol
  readonly quoteAt: ReplayBrokerConfig['quoteAt']
  readonly asset: (
    symbol: string,
  ) => (AssetObservation & { readonly assetClass: AssetClass.UsEquity | AssetClass.Crypto }) | undefined
  readonly quoteUsable: (
    quote: ObservedMarketValue<IntradayQuote> | undefined,
    symbol: string,
    nowMs: number,
  ) => quote is ObservedMarketValue<IntradayQuote>
  readonly valuationQuoteUsable: (
    quote: ObservedMarketValue<IntradayQuote> | undefined,
    symbol: string,
    nowMs: number,
  ) => quote is ObservedMarketValue<IntradayQuote>
  readonly referenceSessions: readonly ReplayReferenceSession[]
  readonly brokerScope: Scope.Scope
  readonly state: SynchronizedRef.SynchronizedRef<ReplayBrokerPassState>
  readonly retentionFailure: Ref.Ref<ReplayBrokerFailure | undefined>
  readonly now: Effect.Effect<string>
  readonly evidence: <A>(value: A, observedAt: string) => Effect.Effect<ReadResult<A>, ReplayBrokerFailure>
  readonly expireOrders: (atMs: number) => Effect.Effect<void, ReplayRetainStateError>
  readonly readState: Effect.Effect<ReplayBrokerPassState, ReplayRetainStateError>
  readonly retainState: (next: ReplayBrokerPassState, observedAt: string) => Effect.Effect<void, ReplayRetainStateError>
  readonly updateCommittedState: (
    observedAt: string,
    update: (current: ReplayBrokerPassState) => ReplayBrokerPassState,
  ) => Effect.Effect<void, ReplayRetainStateError>
  readonly executeQuote: ExecuteBrokerQuote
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

export const toBrokerState = (state: ReplayBrokerPassState): ReplayBrokerState => ({
  ...state,
  orders: state.orders.map((entry) => ({ ...entry, executions: Chunk.toReadonlyArray(entry.executions) })),
})

export const readFailure = (operation: BrokerReadError['operation'], message: string, cause?: unknown) =>
  new BrokerReadError({ operation, kind: BrokerReadErrorKind.InvalidResponse, message, retryable: false, cause })

export const mutationFailure = (operation: MutationOperation, message: string) =>
  new BrokerMutationError({ operation, failure: MutationFailure.Rejected, outcome: MutationOutcome.Known, message })

export const brokerEvidenceHash = (input: unknown) =>
  canonicalHashV1Result(input).pipe(
    Result.mapError((cause) => new ReplayBrokerFailure({ message: 'Replay broker evidence cannot be hashed', cause })),
  )

const simulatedUuid = (digest: string) =>
  `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`

export const simulatedReplayBrokerOrderId = (runId: string, clientOrderId: string) =>
  brokerEvidenceHash({ runId, clientOrderId }).pipe(Result.map(simulatedUuid))

export const isOpenOrder = (order: Order) => {
  const status = alpacaOrderStatusToContract(order.status)
  return status === OrderStatus.New || status === OrderStatus.PartiallyFilled
}

export const isWorkingOrder = (order: Order) => isOpenOrder(order) || isAlpacaHeldOrderStatus(order.status)

export const isTerminalCancellation = (status: AlpacaOrderStatusWire) => {
  const normalized = alpacaOrderStatusToContract(status)
  return (
    normalized === OrderStatus.Canceled || normalized === OrderStatus.Expired || normalized === OrderStatus.Rejected
  )
}

export const publicOrder = (order: ReplayOrder, observedAt: string): Order => {
  const { nativeProtection: _terms, stopTriggeredAt: _trigger, firstArrivedAt: _arrival, ...value } = order
  return { ...value, observedAt }
}

export const groupOrder = (order: ReplayOrder, orders: readonly ReplayBrokerPassOrder[], observedAt: string): Order => {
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

export const groupOrders = (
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
