import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Context, Deferred, Effect, Exit, Layer, Logger, Option, Redacted, Result, Schema, Scope } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  AccountStatus as BrokerAccountStatus,
  AssetClass,
  AssetExchange,
  AssetReadPurpose,
  BrokerRead,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  TradeActivityType,
  type Account as BrokerAccount,
  type BrokerReadShape,
  type BrokerReconciliationCut,
  type MarketCalendarObservation,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import {
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  BrokerEventStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
} from '../db/execution-store/contract'
import type { ReconciliationWriteResult } from '../db/reconciliation'
import type { ExecutionCycleClosure, ExecutionCycleClosureStoreShape } from '../db/execution-cycle-closure'
import { DecisionConstruction } from '../decision-construction'
import { OperationalError } from '../errors'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../execution/authority'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type AccountSnapshot,
  type AuthorityState,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { MutationEventType } from '../execution/mutations/model'
import type { StoredIntent } from '../execution/intents/domain'
import { ExecutionProtectionRelease, MarketChangeReason, type ProtectionReleaseReference } from '../execution/events'
import type { ExecutionProgram } from '../execution/runtime-program'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { entryInferenceFixtureLayer, entryProviderFixture } from '../jev/entry-inference.test-support'
import { JevEvaluationStore } from '../jev/evaluation'
import { decideJevExit, JevExitReason } from '../jev/exit'
import { nativeJevBatchResult, nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { jevPricingQuery } from '../jev/runtime'
import { InputReadinessReason } from '../market-data/intraday/input-readiness'
import { IntradayMarketData, IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { KafkaBootstrapTimestampPolicy, type KafkaPartitionPosition } from '../market-data/streaming/bootstrap'
import {
  KafkaMarketProjection,
  makeKafkaMarketProjection,
  type KafkaConsumedRecord,
  type KafkaMarketConfig,
  type KafkaProjectionStream,
  type KafkaProjectionTransport,
} from '../market-data/streaming/kafka'
import type { StreamingUniverse } from '../market-data/streaming/raw-events'
import { StreamingIntradayMarketDataLive } from '../market-data/streaming/service'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { strictParseOptions } from '../schemas'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { readReconciliationSnapshot } from '../reconciliation/broker-history'
import { ReconciliationError } from '../reconciliation/broker-reconciler-model'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import {
  cycleStoreFixture,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { historicalRawArrivals } from '../testing/historical-streaming-fixture'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { makePostgresFixture } from '../testing/postgres-fixture.test-support'
import { fixtureProtocol, fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { CandidateObservationStore } from './candidate-observation'
import { buildMutationShadowCycleDecision } from './decision-builder'
import { makeRecoveryFirstCycleDriver, mutationDecisionBuilder } from './recovery-driver'
import { prepareObserveStartup } from './startup'

const decodeCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)
const generationHash = 'a'.repeat(64)
const accountId = 'jev-v44-controlled-test'
const evaluatedAt = '2026-09-04T14:30:32.000Z'
const accountingHash = 'f'.repeat(64)

const v44Base = nativeJevFixture(JevPurpose.Entry, evaluatedAt, accountId, defaultJevProtocolDocument, generationHash)
const v44EquityProfile = fixtureProtocol.marketProfiles.find((profile) => profile.feed === 'iex')
if (v44EquityProfile === undefined) throw new Error('Expected exact v44 equity profile')

const v44EntryQuery: IntradaySnapshotQuery = {
  ...v44Base.query,
  symbols: [...v44EquityProfile.candidateSymbols].sort(),
  candidateSymbols: v44EquityProfile.candidateSymbols,
}
const v44Source: StreamingUniverse = {
  universeId: v44EquityProfile.universeId,
  universeSymbolHash: v44EquityProfile.universeSymbolHash,
  symbols: v44EquityProfile.universe,
  topics: { ...v44EquityProfile.sourceTopics, features: v44EquityProfile.streamingInput.featureTopic },
}
const v44Topics = Object.values(v44Source.topics)

const kafkaConfig: KafkaMarketConfig = {
  brokers: ['unused:9092'],
  username: 'test',
  password: Redacted.make('unused'),
  groupPrefix: 'v44-controlled-cycle',
  operationTimeoutMs: 1_000,
  bootstrapTimeoutMs: 5_000,
  timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
}

const buildV44Records = (
  query: IntradaySnapshotQuery = v44EntryQuery,
  options: {
    readonly includeFeatures?: boolean
    readonly featureSymbols?: readonly string[]
    readonly dropBars?: boolean
    readonly dropTrades?: boolean
    readonly withdrawQuotes?: boolean
    readonly quoteOffsetMs?: number
    readonly featureOffsetBase?: number
    readonly quoteOffsetBase?: number
  } = {},
) => {
  const raw = makeJevMarketTestSnapshot(fixtureProtocol, { ...query, archiveWatermarks: [] }, { AAPL: 0.02 }, 10)
  const observedMs = Date.parse(query.observedAt)
  const adjustedQuotes = raw.quotes.map((quote, index) => {
    const shiftedEventMs = Date.parse(quote.eventAt) + (options.quoteOffsetMs ?? 0)
    const shiftedIngestMs = Date.parse(quote.ingestedAt) + (options.quoteOffsetMs ?? 0)
    return {
      ...quote,
      eventAt: new Date(shiftedEventMs).toISOString(),
      ingestedAt: new Date(shiftedIngestMs).toISOString(),
      sourceOffset: String((options.quoteOffsetBase ?? 0) + index),
      ...(options.withdrawQuotes ? { bidPrice: 0, bidSize: 0 } : {}),
    }
  })
  const full = streamingFixtureFromRaw(raw, query)
  const rawArrivals = historicalRawArrivals(
    {
      ...full.snapshot,
      bars: options.dropBars ? [] : full.snapshot.bars,
      quotes: adjustedQuotes,
      trades: options.dropTrades ? [] : full.snapshot.trades,
    },
    observedMs,
  ).map(({ record }) => ({
    ...record,
    timestampMs: Date.parse(JSON.parse(record.value).ingestTs),
    leaderEpoch: 1,
    rawByteLength: Buffer.byteLength(record.value),
  }))
  const featureRecords: KafkaConsumedRecord[] = []
  let featureOffset = options.featureOffsetBase ?? 0
  if (options.includeFeatures !== false) {
    for (const [symbol, entries] of full.cut.projection.features) {
      if (options.featureSymbols !== undefined && !options.featureSymbols.includes(symbol)) continue
      for (const entry of entries) {
        const value = JSON.stringify(entry.value)
        featureRecords.push({
          topic: entry.topic,
          partition: entry.partition,
          offset: String(featureOffset++),
          timestampMs: entry.value.computedAtMs,
          value,
          leaderEpoch: 1,
          rawByteLength: Buffer.byteLength(value),
        })
      }
    }
  }
  return {
    rawArrivals,
    featureRecords,
    all: [...rawArrivals, ...featureRecords],
    snapshot: full.snapshot,
    cut: full.cut,
  }
}

class ControlledKafkaTransport implements KafkaProjectionTransport {
  closeCount = 0
  closed = false
  invalidated: ((cause: unknown) => void) | undefined
  private progressed: (() => void) | undefined
  private pending: ((result: IteratorResult<KafkaConsumedRecord>) => void) | undefined
  private queue: KafkaConsumedRecord[]
  private ends: Map<string, bigint>

  constructor(
    initial: readonly KafkaConsumedRecord[],
    readonly topics: readonly string[] = v44Topics,
  ) {
    this.queue = [...initial].toSorted(
      (left, right) => left.topic.localeCompare(right.topic) || Number(BigInt(left.offset) - BigInt(right.offset)),
    )
    this.ends = new Map(topics.map((topic) => [topic, 0n]))
    for (const record of this.queue) {
      const next = BigInt(record.offset) + 1n
      if (next > (this.ends.get(record.topic) ?? 0n)) this.ends.set(record.topic, next)
    }
  }

  private endPositions = (): readonly KafkaPartitionPosition[] =>
    this.topics.map((topic) => ({ topic, partition: 0, offset: String(this.ends.get(topic) ?? 0n) }))

  offsets: KafkaProjectionTransport['offsets'] = async (topics, timestamp) =>
    this.endPositions()
      .filter((position) => topics.includes(position.topic))
      .map((position) =>
        timestamp === -2n ? { ...position, offset: '0' } : timestamp === -1n ? position : { ...position, offset: '0' },
      )

  consume: KafkaProjectionTransport['consume'] = async (_positions, invalidated, progressed) => {
    this.invalidated = invalidated
    this.progressed = progressed
    let inFlight = false
    return {
      queuedRecords: () => this.queue.length,
      drainedPositions: () => (inFlight || this.queue.length !== 0 ? undefined : this.endPositions()),
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<KafkaConsumedRecord>>((resolve) => {
            inFlight = false
            const next = this.queue.shift()
            if (next !== undefined) {
              inFlight = true
              resolve({ done: false, value: next })
            } else if (this.closed) {
              resolve({ done: true, value: undefined })
            } else {
              this.progressed?.()
              this.pending = (result) => {
                if (result.done !== true) inFlight = true
                resolve(result)
              }
            }
          }),
        return: async () => {
          await this.close()
          return { done: true, value: undefined }
        },
      }),
    } satisfies KafkaProjectionStream
  }

  push(record: KafkaConsumedRecord) {
    const next = BigInt(record.offset) + 1n
    if (next > (this.ends.get(record.topic) ?? 0n)) this.ends.set(record.topic, next)
    const pending = this.pending
    this.pending = undefined
    if (pending === undefined) this.queue.push(record)
    else pending({ done: false, value: record })
  }

  close = async () => {
    if (this.closed) return { _tag: 'Closed' as const }
    this.closed = true
    this.closeCount += 1
    this.pending?.({ done: true, value: undefined })
    this.pending = undefined
    return { _tag: 'Closed' as const }
  }
}

const makeActiveV44Cycle = (createdAt: string): AutonomousCycle =>
  decodeCycle({
    ...v44Base.draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt,
    updatedAt: createdAt,
  })

const makeSandboxExecutionProgram = (
  submitted: { readonly intentId: string; readonly protectionClose: boolean }[],
): ExecutionProgram => {
  const brokerIdentity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(generationHash),
      strategy: fixtureRuntime.provenance.strategy,
      observedAt: evaluatedAt,
    }),
  ) as ExecutionProgram['authority']
  const acceptSubmit = (intentId: string, protectionClose: boolean) =>
    Effect.gen(function* () {
      const occurredAt = new Date(yield* Clock.currentTimeMillis).toISOString()
      submitted.push({ intentId, protectionClose })
      return {
        schemaVersion: 'bayn.paper-mutation-event.v1' as const,
        eventId: '1'.repeat(64),
        mutationId: '2'.repeat(64),
        intentId,
        sequence: 2,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitAccepted,
        requestHash: '3'.repeat(64),
        consistencyDelayMs: 1_000,
        brokerOrderId: `broker-${intentId.slice(0, 8)}`,
        occurredAt,
      }
    })
  const unused = Effect.die(new Error('Unexpected execution program call'))
  return {
    _tag: 'ExecutionProgram',
    schemaVersion: 'bayn.execution-program.v1',
    authority,
    recordReconciliation: () => Effect.void,
    invalidateBrokerState: Effect.void,
    dryRunSubmit: () => unused,
    submit: (intentId) => acceptSubmit(intentId, false),
    submitProtectionClose: (prepared) =>
      prepared.bind.pipe(Effect.andThen(acceptSubmit(prepared.intent.intentId, true))),
    cancel: () => unused,
    cancelProtectionOrder: () => unused,
    recover: () => unused,
  }
}

interface HarnessCounters {
  readonly calls: string[]
  readonly eligibilityAssetSymbols: string[]
  readonly authorizationAssetSymbols: string[]
  eligibilityAccountReads: number
  eligibilityConfigReads: number
  reconciliations: number
  reconciliationCurrentChecks: number
  marketCalendarReads: number
  featureProbes: number
  featureProbeResults: (boolean | 'ERROR')[]
  kafkaReads: number
  kafkaLiquidationReads: number
  authorityRestrictions: number
  decisionBuilds: number
}

const makeControlledV44Harness = (options: {
  readonly transports: readonly ControlledKafkaTransport[]
  readonly startTimeMs?: number
  readonly reconciliationIntervalMs?: number
  readonly positions?: readonly Position[]
  readonly orders?: readonly Order[]
  readonly initialCycle?: AutonomousCycle
  readonly initialDocument?: ExecutionDecisionDocument
  readonly initialIntents?: ReadonlyMap<string, StoredIntent>
  readonly readProtectionClose?: Parameters<typeof makeRecoveryFirstCycleDriver>[0]['readProtectionClose']
  readonly executionCycleClosureStore?: ExecutionCycleClosureStoreShape
  readonly brokerEnvironment?: BrokerEnvironment
  readonly reconciliationCut?: () => BrokerReconciliationCut
  readonly isReconciliationCurrent?: NonNullable<NonNullable<BrokerReadShape['projection']>['isReconciliationCurrent']>
  readonly beforeReconciliationSnapshot?: Effect.Effect<void, BrokerReadError>
  readonly jevBatchStore?: Partial<Context.Service.Shape<typeof JevBatchStore>>
}) =>
  Effect.gen(function* () {
    const startTimeMs = options.startTimeMs ?? Date.parse(evaluatedAt)
    yield* TestClock.setTime(startTimeMs)
    const counters: HarnessCounters = {
      calls: [],
      eligibilityAssetSymbols: [],
      authorizationAssetSymbols: [],
      eligibilityAccountReads: 0,
      eligibilityConfigReads: 0,
      reconciliations: 0,
      reconciliationCurrentChecks: 0,
      marketCalendarReads: 0,
      featureProbes: 0,
      featureProbeResults: [],
      kafkaReads: 0,
      kafkaLiquidationReads: 0,
      authorityRestrictions: 0,
      decisionBuilds: 0,
    }
    const projectionScope = yield* Scope.make()
    let transportIndex = 0
    let readyDeferred = yield* Deferred.make<void>()
    let dataDeferred = yield* Deferred.make<void>()
    const rawProjection = yield* makeKafkaMarketProjection(
      kafkaConfig,
      [v44Source],
      () => {
        const transport = options.transports[Math.min(transportIndex, options.transports.length - 1)]
        transportIndex += 1
        if (transport === undefined) throw new Error('Missing controlled Kafka transport')
        return transport
      },
      undefined,
      undefined,
      {
        changed: (reason) =>
          Effect.gen(function* () {
            if (reason === MarketChangeReason.Ready) yield* Deferred.succeed(readyDeferred, undefined)
            if (reason === MarketChangeReason.Data) yield* Deferred.succeed(dataDeferred, undefined)
          }),
      },
    ).pipe(Effect.provideService(Scope.Scope, projectionScope))
    yield* Deferred.await(readyDeferred)

    const waitForNextReady = Effect.gen(function* () {
      const next = yield* Deferred.make<void>()
      readyDeferred = next
      yield* TestClock.adjust('2 seconds')
      yield* Deferred.await(next)
    })

    const waitForData = Effect.gen(function* () {
      const next = yield* Deferred.make<void>()
      dataDeferred = next
      return next
    })

    const instrumentedKafka: KafkaMarketProjection['Service'] = {
      startWakeups: rawProjection.startWakeups,
      check: rawProjection.check,
      status: rawProjection.status,
      hasEntryFeature: (query) =>
        Effect.suspend(() => {
          counters.featureProbes += 1
          counters.calls.push('hasEntryFeature')
          return rawProjection.hasEntryFeature(query).pipe(
            Effect.tap((available) =>
              Effect.sync(() => {
                counters.featureProbeResults.push(available)
              }),
            ),
            Effect.tapError(() =>
              Effect.sync(() => {
                counters.featureProbeResults.push('ERROR')
              }),
            ),
          )
        }),
      read: (query) =>
        Effect.suspend(() => {
          if (query.purpose === IntradaySnapshotPurpose.Liquidation) {
            counters.kafkaLiquidationReads += 1
            counters.calls.push('kafka.readForLiquidation')
            return rawProjection.readForLiquidation
          }
          counters.kafkaReads += 1
          counters.calls.push(`kafka.read:${query.purpose ?? 'ENTRY'}`)
          return rawProjection.read
        }),
    }

    const pgSql = yield* makePostgresFixture({
      acquirer: Effect.die('Controlled v44 test must not query PostgreSQL'),
      compiler: PgClient.makeCompiler(undefined, false),
      spanAttributes: [],
    })
    const marketDataLayer = StreamingIntradayMarketDataLive.pipe(
      Layer.provide(Layer.succeed(PgClient.PgClient, pgSql)),
      Layer.provide(Layer.succeed(KafkaMarketProjection, instrumentedKafka)),
      Layer.provide(Reactivity.layer),
    )
    const marketData = yield* IntradayMarketData.pipe(Effect.provide(marketDataLayer))

    const calendar: MarketCalendarObservation = v44Base.snapshot.manifest.calendar
    const policy = yield* Effect.fromResult(strategyExecutionRiskPolicy(accountId, fixtureRuntime))
    const submitted: { readonly intentId: string; readonly protectionClose: boolean }[] = []
    const executionProgram = makeSandboxExecutionProgram(submitted)
    const driverInput = {
      accountId,
      authorityGenerationHash: generationHash,
      reconciliationIntervalMs: options.reconciliationIntervalMs ?? 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: fixtureRuntime,
      intradayMarketData: marketData,
      executionProgram,
      ...(options.brokerEnvironment === undefined ? {} : { brokerEnvironment: options.brokerEnvironment }),
      ...(options.readProtectionClose === undefined ? {} : { readProtectionClose: options.readProtectionClose }),
      ...(options.executionCycleClosureStore === undefined
        ? {}
        : { executionCycleClosureStore: options.executionCycleClosureStore }),
    }
    const preparation = Result.getOrThrow(prepareObserveStartup(driverInput))

    let storedCycle: AutonomousCycle =
      options.initialCycle ?? makeActiveV44Cycle(new Date(startTimeMs - 1_000).toISOString())
    let boundDocument: ExecutionDecisionDocument | undefined = options.initialDocument
    const storedIntents = new Map(options.initialIntents ?? [])

    const currentAuthority = (at: string): AuthorityState => ({
      schemaVersion: 'bayn.paper-authority.v1',
      generationHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: at,
    })

    const baseAccount: AccountSnapshot = {
      ...v44Base.portfolio.brokerState.account,
      accountId,
      observedAt: evaluatedAt,
    }
    const currentPositions = options.positions ?? []
    const currentOrders = options.orders ?? []

    const freshBrokerReads = (at: string) => shortEntryBrokerReads({ ...baseAccount, observedAt: at }, at)
    const makeReconciliationAccount = (at: string): BrokerAccount => ({
      id: accountId,
      status: BrokerAccountStatus.Active,
      currency: 'USD',
      cashMicros: baseAccount.cashMicros,
      cashReportingQuantumMicros: '1',
      equityMicros: baseAccount.equityMicros,
      lastEquityMicros: baseAccount.equityMicros,
      cryptoStatus: null,
      cryptoFeeTier: null,
      nonMarginableBuyingPowerMicros: null,
      buyingPowerMicros: baseAccount.buyingPowerMicros,
      accountBlocked: false,
      tradingBlocked: false,
      tradeSuspendedByUser: false,
      shortingEnabled: true,
      observedAt: at,
    })
    const makeEvidence = (identity: string, at: string): ReadEvidence => ({
      requestId: `v44-controlled-${identity}`,
      status: 200,
      contentHash: Result.getOrThrow(canonicalHashV1Result({ identity, at })),
      observedAt: at,
    })

    const freshEligibilityReads: Pick<BrokerReadShape, 'account' | 'accountConfiguration' | 'assetBySymbol'> = {
      account: Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => {
          const at = new Date(now).toISOString()
          counters.eligibilityAccountReads += 1
          counters.calls.push('broker.eligibility.account')
          return freshBrokerReads(at).account
        }),
      ),
      accountConfiguration: Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => {
          const at = new Date(now).toISOString()
          counters.eligibilityConfigReads += 1
          counters.calls.push('broker.eligibility.configuration')
          return freshBrokerReads(at).accountConfiguration
        }),
      ),
      assetBySymbol: (symbol, purpose) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => {
            const at = new Date(now).toISOString()
            if (purpose === AssetReadPurpose.EntryEligibility) {
              counters.eligibilityAssetSymbols.push(symbol)
              counters.calls.push(`broker.eligibility.asset:${symbol}`)
            } else {
              counters.authorizationAssetSymbols.push(symbol)
              counters.calls.push(`broker.authorization.asset:${symbol}`)
            }
            return freshBrokerReads(at).assetBySymbol(symbol, purpose)
          }),
        ),
    }

    const brokerReadBase: BrokerReadShape = {
      account: Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const at = new Date(now).toISOString()
          return { value: makeReconciliationAccount(at), evidence: makeEvidence('account', at) }
        }),
      ),
      accountConfiguration: freshEligibilityReads.accountConfiguration,
      assetBySymbol: freshEligibilityReads.assetBySymbol,
      positions: Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const at = new Date(now).toISOString()
          return {
            value: currentPositions.map((position) => ({
              accountId,
              assetId: `asset-${position.symbol}`,
              symbol: position.symbol,
              exchange: AssetExchange.Nasdaq,
              assetClass: AssetClass.UsEquity,
              side: BigInt(position.quantityAtoms) < 0n ? PositionSide.Short : PositionSide.Long,
              quantityAtoms: position.quantityAtoms,
              averageEntryPriceMicros: position.averageEntryPriceMicros,
              costBasisMicros: position.costBasisMicros,
              marketPriceMicros: position.marketPriceMicros,
              marketValueMicros: position.marketValueMicros,
              unrealizedPnlMicros: position.unrealizedPnlMicros,
              observedAt: at,
            })),
            evidence: makeEvidence('positions', at),
          }
        }),
      ),
      orders: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const at = new Date(now).toISOString()
            const mapOrderType = (orderType: OrderType): BrokerOrderType =>
              orderType === OrderType.Limit
                ? BrokerOrderType.Limit
                : orderType === OrderType.StopLimit
                  ? BrokerOrderType.StopLimit
                  : BrokerOrderType.Market
            const mapTimeInForce = (tif: TimeInForce): BrokerTimeInForce =>
              tif === TimeInForce.GoodUntilCanceled
                ? BrokerTimeInForce.GoodUntilCanceled
                : tif === TimeInForce.ImmediateOrCancel
                  ? BrokerTimeInForce.ImmediateOrCancel
                  : BrokerTimeInForce.Day
            const mapOrderStatus = (status: OrderStatus): BrokerOrderStatus => {
              switch (status) {
                case OrderStatus.Filled:
                  return BrokerOrderStatus.Filled
                case OrderStatus.Canceled:
                  return BrokerOrderStatus.Canceled
                case OrderStatus.Expired:
                  return BrokerOrderStatus.Expired
                case OrderStatus.Rejected:
                  return BrokerOrderStatus.Rejected
                case OrderStatus.PartiallyFilled:
                  return BrokerOrderStatus.PartiallyFilled
                case OrderStatus.Pending:
                  return BrokerOrderStatus.PendingNew
                default:
                  return BrokerOrderStatus.New
              }
            }
            return {
              value: currentOrders.map((order) => ({
                accountId,
                brokerOrderId: order.brokerOrderId ?? 'order-1',
                clientOrderId: order.clientOrderId,
                assetId: `asset-${order.symbol}`,
                symbol: order.symbol,
                assetClass: AssetClass.UsEquity,
                orderClass: OrderClass.Simple,
                side: order.side === OrderSide.Buy ? BrokerOrderSide.Buy : BrokerOrderSide.Sell,
                orderType: mapOrderType(order.orderType),
                timeInForce: mapTimeInForce(order.timeInForce),
                status: mapOrderStatus(order.status),
                ...(order.quantityAtoms === undefined ? {} : { quantityAtoms: order.quantityAtoms }),
                filledQuantityAtoms: order.filledQuantityAtoms,
                ...(order.limitPriceMicros === undefined ? {} : { limitPriceMicros: order.limitPriceMicros }),
                ...(order.stopPriceMicros === undefined ? {} : { stopPriceMicros: order.stopPriceMicros }),
                extendedHours: false,
                createdAt: order.observedAt,
                submittedAt: order.observedAt,
                updatedAt: at,
                ...(order.status === OrderStatus.Filled ? { filledAt: order.observedAt } : {}),
                observedAt: at,
              })),
              evidence: makeEvidence('orders', at),
            }
          }),
        ),
      orderById: () => Effect.die('Unexpected orderById'),
      orderByClientId: () => Effect.die('Unexpected orderByClientId'),
      feeActivities: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => ({ value: { items: [] }, evidence: makeEvidence('fees', new Date(now).toISOString()) })),
        ),
      fillActivities: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const at = new Date(now).toISOString()
            const items = currentOrders
              .filter((order) => BigInt(order.filledQuantityAtoms) > 0n)
              .map((order, index) => {
                const matchingPos = currentPositions.find((position) => position.symbol === order.symbol)
                const priceMicros = order.limitPriceMicros ?? matchingPos?.averageEntryPriceMicros ?? '100000000'
                return {
                  accountId,
                  activityId: `fill-activity-${index + 1}`,
                  cumulativeQuantityAtoms: order.filledQuantityAtoms,
                  leavesQuantityAtoms: '0',
                  priceAtoms: String(BigInt(priceMicros) * 1000n),
                  quantityAtoms: order.filledQuantityAtoms,
                  side: order.side === OrderSide.Buy ? BrokerOrderSide.Buy : BrokerOrderSide.Sell,
                  symbol: order.symbol,
                  transactionTime: order.observedAt,
                  brokerOrderId: order.brokerOrderId ?? 'order-1',
                  type: TradeActivityType.Fill,
                  orderStatus: BrokerOrderStatus.Filled,
                }
              })
            return { value: { items }, evidence: makeEvidence('fills', at) }
          }),
        ),
      marketCalendar: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const at = new Date(now).toISOString()
            counters.marketCalendarReads += 1
            counters.calls.push('broker.marketCalendar')
            return { value: calendar, evidence: makeEvidence('calendar', at) }
          }),
        ),
    }

    const brokerRead: BrokerReadShape = {
      ...brokerReadBase,
      projection: {
        reconciliationSnapshot: (options.beforeReconciliationSnapshot ?? Effect.void).pipe(
          Effect.andThen(
            readReconciliationSnapshot(
              brokerReadBase,
              Clock.currentTimeMillis.pipe(Effect.map((now) => new Date(now).toISOString())),
            ).pipe(
              Effect.catchIf(
                (cause): cause is ReconciliationError => cause instanceof ReconciliationError,
                (cause) => Effect.die(cause),
              ),
              Effect.map((result) => ({
                ...result,
                cut: options.reconciliationCut?.() ?? { generation: 1, snapshotHash: '1'.repeat(64) },
              })),
            ),
          ),
        ),
        isReconciliationCurrent: (cut, version) =>
          Effect.suspend(() => {
            counters.reconciliationCurrentChecks += 1
            counters.calls.push('broker.isReconciliationCurrent')
            return options.isReconciliationCurrent === undefined
              ? Effect.succeed(true)
              : options.isReconciliationCurrent(cut, version)
          }),
        submissionSnapshot: () => Effect.die('Unexpected submissionSnapshot'),
        fresh: {
          account: freshEligibilityReads.account,
          accountConfiguration: freshEligibilityReads.accountConfiguration,
          assetBySymbol: freshEligibilityReads.assetBySymbol,
          positions: Effect.die('Unexpected fresh positions'),
          orders: () => Effect.die('Unexpected fresh orders'),
          orderById: () => Effect.die('Unexpected fresh orderById'),
          orderByClientId: () => Effect.die('Unexpected fresh orderByClientId'),
          feeActivities: () => Effect.die('Unexpected fresh feeActivities'),
          fillActivities: () => Effect.die('Unexpected fresh fillActivities'),
          marketCalendar: () => Effect.die('Unexpected fresh marketCalendar'),
        },
        invalidate: Effect.void,
        withMutation: (effect) => effect,
      },
    }

    const makeReconciliationResult = (resolved: {
      readonly account: AccountSnapshot
      readonly positions: readonly Position[]
      readonly positionsObservedAt: string
      readonly orders: readonly Order[]
      readonly ordersObservedAt: string
      readonly reconciledAt: string
    }): ReconciliationWriteResult => {
      const at = resolved.reconciledAt
      const stateHash = Result.getOrThrow(
        reconciledStateHash({
          account: resolved.account,
          positions: resolved.positions,
          positionsObservedAt: resolved.positionsObservedAt,
          orders: resolved.orders,
          ordersObservedAt: resolved.ordersObservedAt,
          accountingHash,
        }),
      )
      const material = {
        schemaVersion: 'bayn.paper-reconciliation.v1' as const,
        accountId,
        expectedHash: stateHash,
        observedHash: stateHash,
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: at,
      }
      const reconciliationId = Result.getOrThrow(
        canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material }),
      )
      const reconciliation = {
        ...material,
        reconciliationId,
        contentHash: Result.getOrThrow(canonicalHashV1Result({ ...material, reconciliationId })),
      }
      return {
        reentryFills: [],
        equityFees: [],
        reconciliation,
        metrics: {
          brokerPollAgeMs: 0,
          oldestUnknownMutationAgeMs: 0,
          cashDifferenceMicros: '0',
          positionDifferenceMicros: '0',
          equityDifferenceMicros: '0',
          accountingExact: true,
          discrepancyCount: 0,
        },
        accountingHash,
        riskContext: {
          tradingDate: v44EntryQuery.sessionDate,
          authority: currentAuthority(at),
          authorityObservedAt: at,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: baseAccount.equityMicros,
          peakEquityMicros: baseAccount.equityMicros,
        },
      }
    }

    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () => Effect.succeed(Option.some(storedCycle)),
      readUnfinished: () => Effect.succeed([storedCycle]),
      readDecisionDocument: () => Effect.succeed(Option.fromUndefinedOr(boundDocument)),
      finish: (cycleId, state, observedAt) =>
        Effect.sync(() => {
          storedCycle = decodeCycle({
            ...storedCycle,
            identity: { ...storedCycle.identity, cycleId },
            state,
            stateVersion: storedCycle.stateVersion + 1,
            updatedAt: observedAt,
          })
          return { cycle: storedCycle, changed: true }
        }),
      bindDecision: (cycleId, document) =>
        Effect.sync(() => {
          if (document.mode !== Authority.Execution) throw new Error('Expected execution document')
          boundDocument = document
          storedCycle = decodeCycle({
            ...storedCycle,
            identity: { ...storedCycle.identity, cycleId },
            bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
            stateVersion: storedCycle.stateVersion + 1,
            updatedAt: document.createdAt,
          })
          return { cycle: storedCycle, changed: true }
        }),
    })

    const writerFence: WriterFenceService = {
      check: Effect.void,
      transaction: (effect) => effect,
    }

    const servicesLayer = Layer.mergeAll(
      entryInferenceFixtureLayer,
      Layer.succeed(BrokerRead, brokerRead),
      Layer.succeed(CycleStore, cycleStore),
      Layer.succeed(BrokerEventStore, {
        completeHistory: (inputs) => Effect.succeed(new Set(inputs.map((input) => input.sourceEventId))),
        ingest: () => Effect.succeed({ eventId: '1'.repeat(64), sourceSequence: '1', deduplicated: false }),
        ingestPositions: () => Effect.succeed({ snapshotId: '2'.repeat(64), eventIds: [], deduplicated: false }),
      }),
      Layer.succeed(FillAccountingStore, {
        accountMany: () => Effect.die('Unexpected fill accounting'),
      }),
      Layer.succeed(ValuationStore, {
        hasAccountBaseline: () => Effect.succeed(true),
        value: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => ({
              schemaVersion: 'bayn.paper-valuation.v1' as const,
              valuationId: '3'.repeat(64),
              accountId,
              sourceHash: '4'.repeat(64),
              cashMicros: baseAccount.cashMicros,
              longMarketValueMicros: '0',
              shortMarketValueMicros: '0',
              equityMicros: baseAccount.equityMicros,
              asOf: new Date(now).toISOString(),
            })),
          ),
      }),
      Layer.succeed(ReconciliationStore, {
        bindings: () =>
          Effect.succeed(
            [...storedIntents.values()].map(({ intent }) => ({
              clientOrderId: intent.clientOrderId,
              intentId: intent.intentId,
            })),
          ),
        retainCashReporting: () => Effect.void,
        reconcile: (_accountId, snapshot) =>
          snapshot.pipe(
            Effect.map((resolved) => {
              counters.reconciliations += 1
              counters.calls.push('reconcile')
              return { snapshot: resolved, persisted: makeReconciliationResult(resolved) }
            }),
          ),
      }),
      Layer.succeed(AuthorityGenerationStore, {
        ensureAuthorityGeneration: () =>
          Clock.currentTimeMillis.pipe(Effect.map((now) => currentAuthority(new Date(now).toISOString()))),
        readAuthorityState: Clock.currentTimeMillis.pipe(
          Effect.map((now) => currentAuthority(new Date(now).toISOString())),
        ),
        readOrInitializeObserveAuthority: () => Effect.die('Unexpected observe authority'),
        readResearchAuthorityGeneration: () => Effect.die('Unexpected research authority generation'),
        readAuthorityGenerationLineage: () => Effect.die('Unexpected authority generation lineage'),
      }),
      Layer.succeed(AuthorityRestrictionStore, {
        restrictAuthority: () =>
          Effect.sync(() => {
            counters.authorityRestrictions += 1
          }),
      }),
      Layer.succeed(WriterFence, writerFence),
      Layer.succeed(CandidateObservationStore, {
        record: () => Effect.void,
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }),
      Layer.succeed(JevBatchStore, {
        read: options.jevBatchStore?.read ?? (() => Effect.die('Unexpected batch read')),
        pending: options.jevBatchStore?.pending ?? (() => Effect.succeed([])),
        begin:
          options.jevBatchStore?.begin ??
          (({ plan }) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => ({
                plan,
                dispatches: [],
                result: nativeJevBatchResult(plan, new Date(now).toISOString(), (symbol) => symbol === 'AAPL'),
              })),
            )),
        complete: options.jevBatchStore?.complete ?? (() => Effect.die('Unexpected batch complete')),
        finish: options.jevBatchStore?.finish ?? (() => Effect.die('Unexpected batch finish')),
      }),
      Layer.succeed(JevEvaluationStore, {
        read: () => Effect.die('Unexpected evaluation read'),
        recordAll: () => Effect.die('Unexpected evaluation recordAll'),
        abandon: () => Effect.die('Unexpected evaluation abandon'),
      }),
      Layer.succeed(JevClient, entryProviderFixture({ evaluate: () => Effect.die('Unexpected JevClient evaluate') })),
      Layer.succeed(JevPositionStore, {
        read: ({ entryDecisionHash, brokerState }) => {
          const entryOrder = brokerState.orders[0]
          const entryPosition = brokerState.positions[0]
          const entryIntentId = entryOrder?.intentId ?? [...storedIntents.keys()][0] ?? 'a'.repeat(64)
          const entryQuantity = entryPosition?.quantityAtoms ?? entryOrder?.filledQuantityAtoms ?? '1000000000'
          const absEntryQuantity = entryQuantity.startsWith('-') ? entryQuantity.slice(1) : entryQuantity
          const priceMicros = entryOrder?.limitPriceMicros ?? entryPosition?.averageEntryPriceMicros ?? '100000000'
          return Effect.fromResult(
            decodeJevPortfolio({
              purpose: JevPurpose.Manage,
              entryDecisionHash,
              exitPolicy:
                boundDocument?.strategyDecision !== undefined && 'exitPolicy' in boundDocument.strategyDecision
                  ? boundDocument.strategyDecision.exitPolicy
                  : v44Base.portfolio.purpose === JevPurpose.Manage
                    ? v44Base.portfolio.exitPolicy
                    : (() => {
                        throw new Error('Expected bound v44 exitPolicy')
                      })(),
              brokerState,
              protectionIntentIds: [],
              entryIntentIds: [entryIntentId],
              entryFills: [
                {
                  schemaVersion: 'bayn.fill.v2',
                  accountId,
                  fillId: 'fill-1',
                  brokerOrderId: entryOrder?.brokerOrderId ?? 'entry-order-1',
                  clientOrderId: entryOrder?.clientOrderId ?? 'entry-client-1',
                  intentId: entryIntentId,
                  symbol: entryOrder?.symbol ?? 'AAPL',
                  side: entryOrder?.side ?? OrderSide.Buy,
                  quantityAtoms: absEntryQuantity,
                  priceAtoms: String(BigInt(priceMicros) * 1000n),
                  feeMicros: '0',
                  occurredAt: evaluatedAt,
                },
              ],
              entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
              protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
              exitRequestedAt: null,
              profitExitRequested: false,
            }),
          ).pipe(
            Effect.flatMap((portfolio) =>
              portfolio.purpose === JevPurpose.Manage
                ? Effect.succeed(portfolio)
                : Effect.die('Expected managed Jev portfolio'),
            ),
            Effect.mapError(
              (cause) =>
                new OperationalError({
                  component: 'strategy',
                  operation: 'jev-position',
                  retryable: false,
                  message: cause.message,
                  cause,
                }),
            ),
          )
        },
      }),
      Layer.succeed(DecisionConstruction, {
        observe: (decisionInput) =>
          Effect.sync(() => {
            counters.decisionBuilds += 1
          }).pipe(Effect.andThen(constructObserveShadowDecision(decisionInput))),
        execution: (decisionInput) =>
          Effect.sync(() => {
            counters.decisionBuilds += 1
          }).pipe(Effect.andThen(constructExecutionDecision(decisionInput))),
      }),
    )

    const intentLayer = withFixtureIntentStore({
      read: (id) => Effect.succeed(Option.fromUndefinedOr(storedIntents.get(id))),
      commit: (intent, decision) =>
        Effect.sync(() => {
          const approved: Intent = {
            ...intent,
            state: IntentState.Approved,
            riskDecisionId: decision.decisionId,
          }
          const record: StoredIntent = {
            intent: approved,
            decision,
            stateVersion: 1,
            updatedAt: decision.decidedAt,
          }
          storedIntents.set(intent.intentId, record)
          return { record, deduplicated: false }
        }),
      commitClosing: (intent, decision) =>
        Effect.sync(() => {
          const approved: Intent = {
            ...intent,
            state: IntentState.Approved,
            riskDecisionId: decision.decisionId,
          }
          const record: StoredIntent = {
            intent: approved,
            decision,
            stateVersion: 1,
            updatedAt: decision.decidedAt,
          }
          storedIntents.set(intent.intentId, record)
          return { record, deduplicated: false }
        }),
      protectionForCycle: () => Effect.succeed([]),
    })

    const mutationLayer = withFixtureMutationStore({
      latest: () => Effect.as(Effect.void, undefined),
    })

    const driver = yield* Effect.fromResult(
      makeRecoveryFirstCycleDriver(
        driverInput,
        { cycleBindingId: storedCycle.identity.qualificationRunId, recordPass: () => Effect.void },
        preparation,
        policy,
        { _tag: 'Mutation', executionProgram },
        mutationDecisionBuilder(driverInput, preparation, policy, buildMutationShadowCycleDecision),
        'mutation autonomous cycle loop',
      ),
    ).pipe(Effect.flatten, intentLayer, mutationLayer, Effect.provide(servicesLayer))

    const advance = (release?: ProtectionReleaseReference) =>
      driver.advance.pipe(
        Effect.provideService(ExecutionProtectionRelease, release),
        intentLayer,
        mutationLayer,
        Effect.provide(servicesLayer),
      )

    return {
      advance,
      counters,
      submitted,
      marketData,
      projection: rawProjection,
      projectionScope,
      policy,
      preparation,
      calendar,
      waitForNextReady,
      waitForData,
      get cycle() {
        return storedCycle
      },
      get document() {
        return boundDocument
      },
      intents: storedIntents,
    }
  })

const runTest = <A, E>(effect: Effect.Effect<A, E, TestClock.TestClock | Reactivity.Reactivity>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(Reactivity.layer), Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )

describe('PR #16955 exact v44 controlled cycle feature-readiness-before-broker', () => {
  test('ready: checks v44 feature readiness before broker eligibility and binds with one post-eligibility entry cut', async () => {
    const records = buildV44Records(v44EntryQuery, { includeFeatures: true })
    const transport = new ControlledKafkaTransport(records.all)

    const result = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({ transports: [transport] })
        const pass = yield* harness.advance()
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { pass, counters: harness.counters, document: harness.document }
      }),
    )

    expect(result.pass.observation).toMatchObject({ result: 'SUCCESS' })
    expect(result.pass.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'POST_MUTATION_RECONCILIATION',
    })
    expect(result.document?.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    if (result.document?.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(result.document.strategyDecision.evidence.observation.protocol.schemaVersion).toBe('bayn.jev.protocol.v50')
      expect(
        Object.keys(result.document.strategyDecision.evidence.observation.equityShortEligibility ?? {}).sort(),
      ).toEqual([...v44EquityProfile.candidateSymbols].sort())
    }
    expect(result.counters.featureProbes).toBe(1)
    expect(result.counters.featureProbeResults).toEqual([true])
    expect(result.counters.eligibilityAssetSymbols.sort()).toEqual([...v44EquityProfile.candidateSymbols].sort())
    expect(result.counters.eligibilityAccountReads).toBe(1)
    expect(result.counters.eligibilityConfigReads).toBe(1)
    expect(result.counters.kafkaReads).toBe(2)
    expect(result.counters.calls.indexOf('hasEntryFeature')).toBeGreaterThan(-1)
    const firstBrokerEligibilityIndex = result.counters.calls.findIndex((call) =>
      call.startsWith('broker.eligibility.'),
    )
    expect(result.counters.calls.indexOf('hasEntryFeature')).toBeLessThan(firstBrokerEligibilityIndex)
    expect(result.counters.authorityRestrictions).toBe(0)
  })

  test('unavailable (missing features): avoids 100% of broker eligibility reads across 5 repeated v44 wakes', async () => {
    const records = buildV44Records(v44EntryQuery, { includeFeatures: false })
    const transport = new ControlledKafkaTransport(records.all)

    const result = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({ transports: [transport] })
        const passes = []
        for (let wake = 0; wake < 5; wake += 1) {
          if (wake > 0) yield* TestClock.adjust('1 second')
          passes.push(yield* harness.advance())
        }
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { passes, counters: harness.counters }
      }),
    )

    for (const pass of result.passes) {
      expect(pass.observation.result).toBe('SUCCESS')
      expect(pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        readiness: {
          reason: DecisionReadinessReason.SnapshotUnavailable,
          inputReadiness: {
            reason: InputReadinessReason.AllCandidatesExcluded,
            candidateCount: 10,
            matchingFeatureCandidateCount: 0,
          },
        },
      })
    }
    expect(result.counters.featureProbes).toBe(5)
    expect(result.counters.featureProbeResults).toEqual([false, false, false, false, false])
    expect(result.counters.eligibilityAssetSymbols).toHaveLength(0)
    expect(result.counters.eligibilityAccountReads).toBe(0)
    expect(result.counters.eligibilityConfigReads).toBe(0)
    expect(result.counters.reconciliations).toBe(1)
    expect(result.counters.reconciliationCurrentChecks).toBe(4)
    expect(result.counters.authorityRestrictions).toBe(0)
  })

  test('source-wait reuse preserves current-observation revalidation and CASH_FEES_PENDING fail-closed gate before entry readiness', async () => {
    const rawOnly = buildV44Records(v44EntryQuery, { includeFeatures: false })
    const aaplFeatureOnly = buildV44Records(v44EntryQuery, { includeFeatures: true, featureSymbols: ['AAPL'] })
    const transport = new ControlledKafkaTransport(rawOnly.all)
    const pendingFeeCut = new BrokerReadError({
      operation: 'preflight',
      kind: BrokerReadErrorKind.ObservationPending,
      retryable: true,
      observationFailure: 'CASH_FEES_PENDING',
      message: 'New broker cut contains an unposted cash fee',
    })
    let cutGeneration = 1
    let cutCurrent = true
    let feesPending = false

    const result = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({
          transports: [transport],
          reconciliationIntervalMs: 5_000,
          reconciliationCut: () => ({ generation: cutGeneration, snapshotHash: String(cutGeneration).repeat(64) }),
          isReconciliationCurrent: () => Effect.sync(() => cutCurrent),
          beforeReconciliationSnapshot: Effect.suspend(() => (feesPending ? Effect.fail(pendingFeeCut) : Effect.void)),
        })

        // Wake 1: initial reconciliation, missing features -> WAITING with 0 broker eligibility reads.
        const wake1 = yield* harness.advance()
        // Wake 2: unchanged current broker cut -> revalidates and reuses flat reconciliation.
        yield* TestClock.adjust('1 second')
        const wake2 = yield* harness.advance()

        // Broker publishes a new cut with unsettled cash fees while an entry feature arrives.
        cutCurrent = false
        feesPending = true
        const arrived = yield* harness.waitForData
        for (const record of aaplFeatureOnly.featureRecords) transport.push(record)
        yield* Deferred.await(arrived)

        // Wake 3: fails closed on CASH_FEES_PENDING before entry feature probing or broker eligibility.
        yield* TestClock.adjust('1 second')
        const wake3Pending = yield* harness.advance()
        const pendingCounters = {
          reconciliations: harness.counters.reconciliations,
          reconciliationCurrentChecks: harness.counters.reconciliationCurrentChecks,
          featureProbes: harness.counters.featureProbes,
          eligibilityAssets: harness.counters.eligibilityAssetSymbols.length,
          eligibilityAccount: harness.counters.eligibilityAccountReads,
          eligibilityConfig: harness.counters.eligibilityConfigReads,
          authorityRestrictions: harness.counters.authorityRestrictions,
        }

        // Wake 4: inside backoff window, stays WAITING / BROKER_OBSERVATION_PENDING without probing or reading broker.
        yield* TestClock.adjust('1 second')
        const wake4Backoff = yield* harness.advance()

        // Wake 5: fees settle and backoff elapses -> fresh reconciliation succeeds, feature probe passes, entry binds.
        feesPending = false
        cutGeneration = 2
        cutCurrent = true
        yield* TestClock.adjust('4 seconds')
        const wake5Recovered = yield* harness.advance()
        yield* Scope.close(harness.projectionScope, Exit.void)

        return {
          wake1,
          wake2,
          wake3Pending,
          wake4Backoff,
          wake5Recovered,
          pendingCounters,
          counters: harness.counters,
          document: harness.document,
        }
      }),
    )

    for (const waiting of [result.wake1, result.wake2]) {
      expect(waiting.observation.result).toBe('SUCCESS')
      expect(waiting.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        readiness: { reason: DecisionReadinessReason.SnapshotUnavailable },
      })
    }
    expect(result.wake3Pending.observation).toMatchObject({
      result: 'SUCCESS',
      waitReason: 'BROKER_OBSERVATION_PENDING',
    })
    expect(result.wake3Pending.nextDelayMs).toBe(5_000)
    expect(result.pendingCounters).toEqual({
      reconciliations: 1,
      reconciliationCurrentChecks: 2,
      featureProbes: 2,
      eligibilityAssets: 0,
      eligibilityAccount: 0,
      eligibilityConfig: 0,
      authorityRestrictions: 0,
    })
    expect(result.wake4Backoff.observation).toMatchObject({
      result: 'SUCCESS',
      waitReason: 'BROKER_OBSERVATION_PENDING',
    })
    expect(result.wake5Recovered.observation.result).toBe('SUCCESS')
    expect(result.wake5Recovered.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'POST_MUTATION_RECONCILIATION',
    })
    expect(result.document?.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    expect(result.counters.reconciliations).toBe(2)
    expect(result.counters.featureProbes).toBe(3)
    expect(result.counters.featureProbeResults).toEqual([false, false, true])
    expect(result.counters.eligibilityAssetSymbols).toHaveLength(10)
    expect(result.counters.eligibilityAccountReads).toBe(1)
    expect(result.counters.eligibilityConfigReads).toBe(1)
    expect(result.counters.authorityRestrictions).toBe(0)
  })

  test('DecisionPending wait retains exact flat reconciliation across resume and falls back when cut changes', async () => {
    const records = buildV44Records(v44EntryQuery, { includeFeatures: true })
    const transport = new ControlledKafkaTransport(records.all)
    let cutCurrent = true
    let completed = false
    let storedPlan: Parameters<typeof nativeJevBatchResult>[0] | undefined

    const result = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({
          transports: [transport],
          reconciliationIntervalMs: 5_000,
          reconciliationCut: () => ({ generation: 1, snapshotHash: '1'.repeat(64) }),
          isReconciliationCurrent: () => Effect.sync(() => cutCurrent),
          jevBatchStore: {
            pending: () => Effect.succeed(storedPlan === undefined ? [] : [storedPlan.batchId]),
            read: (batchId) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) =>
                  storedPlan !== undefined && storedPlan.batchId === batchId
                    ? {
                        plan: storedPlan,
                        result: completed
                          ? nativeJevBatchResult(storedPlan, new Date(now).toISOString(), (symbol) => symbol === 'AAPL')
                          : null,
                      }
                    : null,
                ),
              ),
            begin: ({ plan }) => {
              storedPlan = plan
              return Effect.succeed({
                plan,
                dispatches: [],
                result: null,
              })
            },
            finish: (batchId) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  if (storedPlan === undefined || storedPlan.batchId !== batchId) {
                    throw new Error(`Unexpected batch id ${batchId}`)
                  }
                  return {
                    plan: storedPlan,
                    result: completed
                      ? nativeJevBatchResult(storedPlan, new Date(now).toISOString(), (symbol) => symbol === 'AAPL')
                      : null,
                  }
                }),
              ),
          },
        })

        // Wake 1: full reconciliation, Jev batch starts and waits with DECISION_PENDING.
        const wake1 = yield* harness.advance()
        // Wake 2: batch completes while broker cut is still current -> reuses flat reconciliation via isReconciliationCurrent.
        completed = true
        yield* TestClock.adjust('1 second')
        const wake2 = yield* harness.advance()
        const reusedCounters = {
          reconciliations: harness.counters.reconciliations,
          reconciliationCurrentChecks: harness.counters.reconciliationCurrentChecks,
        }
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { wake1, wake2, reusedCounters, document: harness.document }
      }),
    )

    expect(result.wake1.observation.result).toBe('SUCCESS')
    expect(result.wake1.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      readiness: { reason: DecisionReadinessReason.DecisionPending },
    })
    expect(result.reusedCounters).toEqual({
      reconciliations: 1,
      reconciliationCurrentChecks: 1,
    })
    expect(result.wake2.observation.result).toBe('SUCCESS')
    expect(result.wake2.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'POST_MUTATION_RECONCILIATION',
    })
    expect(result.document?.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')

    // Fallback when isReconciliationCurrent returns false: forces a fresh reconciliation.
    const transport2 = new ControlledKafkaTransport(records.all)
    let cutCurrent2 = true
    let completed2 = false
    let storedPlan2: Parameters<typeof nativeJevBatchResult>[0] | undefined

    const fallback = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({
          transports: [transport2],
          reconciliationIntervalMs: 5_000,
          reconciliationCut: () => ({
            generation: cutCurrent2 ? 1 : 2,
            snapshotHash: (cutCurrent2 ? '1' : '2').repeat(64),
          }),
          isReconciliationCurrent: () => Effect.sync(() => cutCurrent2),
          jevBatchStore: {
            pending: () => Effect.succeed(storedPlan2 === undefined ? [] : [storedPlan2.batchId]),
            read: (batchId) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) =>
                  storedPlan2 !== undefined && storedPlan2.batchId === batchId
                    ? {
                        plan: storedPlan2,
                        result: completed2
                          ? nativeJevBatchResult(
                              storedPlan2,
                              new Date(now).toISOString(),
                              (symbol) => symbol === 'AAPL',
                            )
                          : null,
                      }
                    : null,
                ),
              ),
            begin: ({ plan }) => {
              storedPlan2 = plan
              return Effect.succeed({
                plan,
                dispatches: [],
                result: null,
              })
            },
            finish: (batchId) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  if (storedPlan2 === undefined || storedPlan2.batchId !== batchId) {
                    throw new Error(`Unexpected batch id ${batchId}`)
                  }
                  return {
                    plan: storedPlan2,
                    result: completed2
                      ? nativeJevBatchResult(storedPlan2, new Date(now).toISOString(), (symbol) => symbol === 'AAPL')
                      : null,
                  }
                }),
              ),
          },
        })
        const wake1 = yield* harness.advance()
        cutCurrent2 = false
        completed2 = true
        yield* TestClock.adjust('1 second')
        const wake2 = yield* harness.advance()
        const counters = {
          reconciliations: harness.counters.reconciliations,
          reconciliationCurrentChecks: harness.counters.reconciliationCurrentChecks,
        }
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { wake1, wake2, counters }
      }),
    )

    expect(fallback.wake1.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      readiness: { reason: DecisionReadinessReason.DecisionPending },
    })
    expect(fallback.counters).toEqual({
      reconciliations: 2,
      reconciliationCurrentChecks: 1,
    })
    expect(fallback.wake2.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'POST_MUTATION_RECONCILIATION',
    })
  })

  test('unavailable (rebuilding projection): fails fast before snapshot transfer or broker reads without restricting authority', async () => {
    const records = buildV44Records(v44EntryQuery, { includeFeatures: true })
    const first = new ControlledKafkaTransport(records.all)
    const second = new ControlledKafkaTransport(records.all)

    const result = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({ transports: [first, second] })
        first.invalidated?.(new Error('broker disconnect'))
        const rebuildingPass = yield* harness.advance()
        const rebuildingCounters = {
          eligibilityAssets: harness.counters.eligibilityAssetSymbols.length,
          eligibilityAccount: harness.counters.eligibilityAccountReads,
          eligibilityConfig: harness.counters.eligibilityConfigReads,
          kafkaReads: harness.counters.kafkaReads,
          featureProbeResults: [...harness.counters.featureProbeResults],
        }
        // Regain readiness once replacement consumer finishes bootstrap.
        yield* harness.waitForNextReady
        const recoveredPass = yield* harness.advance()
        yield* Scope.close(harness.projectionScope, Exit.void)
        return {
          rebuildingPass,
          rebuildingCounters,
          recoveredPass,
          counters: harness.counters,
          document: harness.document,
        }
      }),
    )

    expect(result.rebuildingPass.observation).toMatchObject({
      result: 'FAILURE',
      operation: 'build-decision',
      failure: 'market-data',
    })
    expect(result.rebuildingCounters).toEqual({
      eligibilityAssets: 0,
      eligibilityAccount: 0,
      eligibilityConfig: 0,
      kafkaReads: 0,
      featureProbeResults: ['ERROR'],
    })
    expect(result.counters.authorityRestrictions).toBe(0)

    expect(result.recoveredPass.observation.result).toBe('SUCCESS')
    expect(result.recoveredPass.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'POST_MUTATION_RECONCILIATION',
    })
    expect(result.document?.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    expect(result.counters.eligibilityAssetSymbols).toHaveLength(10)
    expect(result.counters.eligibilityAccountReads).toBe(1)
    expect(result.counters.eligibilityConfigReads).toBe(1)
  })

  test('stale: rejects prior-minute features, stale quotes (>15s), missing bars, withdrawn quotes, and missing trades with zero false readiness', async () => {
    // 1) Stale quotes (> 15,000 ms old) while current 14:30:00Z features exist for all 10 candidates
    const staleQuoteObservedAt = new Date(Date.parse(evaluatedAt) + 20_000).toISOString()
    const freshRecords = buildV44Records(v44EntryQuery, { includeFeatures: true })
    const staleQuoteTransport = new ControlledKafkaTransport(freshRecords.all)
    const staleQuoteOutcome = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({
          transports: [staleQuoteTransport],
          startTimeMs: Date.parse(staleQuoteObservedAt),
        })
        const pass1 = yield* harness.advance()
        yield* TestClock.adjust('1 second')
        const pass2 = yield* harness.advance()
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { pass1, pass2, counters: harness.counters }
      }),
    )
    for (const pass of [staleQuoteOutcome.pass1, staleQuoteOutcome.pass2]) {
      expect(pass.observation.result).toBe('SUCCESS')
      expect(pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        readiness: {
          reason: DecisionReadinessReason.SnapshotUnavailable,
          inputReadiness: {
            reason: InputReadinessReason.AllCandidatesExcluded,
            candidateCount: 10,
            matchingFeatureCandidateCount: 10,
          },
        },
      })
    }
    expect(staleQuoteOutcome.counters.featureProbeResults).toEqual([false, false])
    expect(staleQuoteOutcome.counters.eligibilityAssetSymbols).toHaveLength(0)
    expect(staleQuoteOutcome.counters.eligibilityAccountReads).toBe(0)
    expect(staleQuoteOutcome.counters.eligibilityConfigReads).toBe(0)

    // 2) Stale feature window (only prior minute 14:29:00Z features present)
    const priorQuery: IntradaySnapshotQuery = {
      ...v44EntryQuery,
      rangeStartAt: new Date(Date.parse(v44EntryQuery.rangeStartAt) - 60_000).toISOString(),
      rangeEndAt: new Date(Date.parse(v44EntryQuery.rangeEndAt) - 60_000).toISOString(),
      observedAt: new Date(Date.parse(v44EntryQuery.observedAt) - 60_000).toISOString(),
    }
    const priorFeatures = buildV44Records(priorQuery, { includeFeatures: true })
    const currentRawOnly = buildV44Records(v44EntryQuery, { includeFeatures: false })
    const staleWindowTransport = new ControlledKafkaTransport([
      ...currentRawOnly.rawArrivals,
      ...priorFeatures.featureRecords,
    ])
    const staleWindowOutcome = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({ transports: [staleWindowTransport] })
        const pass = yield* harness.advance()
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { pass, counters: harness.counters }
      }),
    )
    expect(staleWindowOutcome.pass.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      readiness: { reason: DecisionReadinessReason.SnapshotUnavailable },
    })
    expect(staleWindowOutcome.counters.featureProbeResults).toEqual([false])
    expect(staleWindowOutcome.counters.eligibilityAssetSymbols).toHaveLength(0)

    // 3) Feature present with missing bars / withdrawn quotes / missing trades -> zero false readiness
    for (const defect of [{ dropBars: true }, { withdrawQuotes: true }, { dropTrades: true }] as const) {
      const broken = buildV44Records(v44EntryQuery, { includeFeatures: true, ...defect })
      const transport = new ControlledKafkaTransport(broken.all)
      const outcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({ transports: [transport] })
          const pass = yield* harness.advance()
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters }
        }),
      )
      expect(outcome.counters.featureProbeResults).toEqual([false])
      expect(outcome.counters.eligibilityAssetSymbols).toHaveLength(0)
      expect(outcome.counters.eligibilityAccountReads).toBe(0)
      expect(outcome.counters.eligibilityConfigReads).toBe(0)
      expect(outcome.pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        readiness: { reason: DecisionReadinessReason.SnapshotUnavailable },
      })
    }
  })

  test('shutdown: closed Kafka projection revokes readiness immediately with zero broker reads or snapshot transfers', async () => {
    const records = buildV44Records(v44EntryQuery, { includeFeatures: true })
    const transport = new ControlledKafkaTransport(records.all)

    const result = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({ transports: [transport] })
        expect(yield* harness.projection.hasEntryFeature(v44EntryQuery)).toBe(true)
        yield* Scope.close(harness.projectionScope, Exit.void)
        const statusAfterShutdown = yield* harness.projection.status
        const passAfterShutdown = yield* harness.advance()
        return { statusAfterShutdown, passAfterShutdown, counters: harness.counters }
      }),
    )

    expect(result.statusAfterShutdown.ready).toBe(false)
    expect(result.statusAfterShutdown.failure).toBe('Kafka projection is stopped')
    expect(result.passAfterShutdown.observation).toMatchObject({
      result: 'FAILURE',
      operation: 'build-decision',
      failure: 'market-data',
    })
    expect(result.counters.featureProbes).toBe(1)
    expect(result.counters.featureProbeResults).toEqual(['ERROR'])
    expect(result.counters.kafkaReads).toBe(0)
    expect(result.counters.eligibilityAssetSymbols).toHaveLength(0)
    expect(result.counters.eligibilityAccountReads).toBe(0)
    expect(result.counters.eligibilityConfigReads).toBe(0)
    expect(result.counters.authorityRestrictions).toBe(0)
  })

  test('regains readiness when a missing feature arrives or when a stale quote refreshes on an eligible v44 cycle', async () => {
    // Path A: Missing features -> 1 candidate feature arrives -> binds v44 decision
    const rawOnly = buildV44Records(v44EntryQuery, { includeFeatures: false })
    const aaplFeatureOnly = buildV44Records(v44EntryQuery, { includeFeatures: true, featureSymbols: ['AAPL'] })
    const transportA = new ControlledKafkaTransport(rawOnly.all)
    const outcomeA = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({ transports: [transportA] })
        const waiting = yield* harness.advance()
        const beforeCount = harness.counters.eligibilityAssetSymbols.length
        const arrived = yield* harness.waitForData
        for (const record of aaplFeatureOnly.featureRecords) transportA.push(record)
        yield* Deferred.await(arrived)
        yield* TestClock.adjust('1 second')
        const bound = yield* harness.advance()
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { waiting, beforeCount, bound, counters: harness.counters, document: harness.document }
      }),
    )
    expect(outcomeA.waiting.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      readiness: { reason: DecisionReadinessReason.SnapshotUnavailable },
    })
    expect(outcomeA.beforeCount).toBe(0)
    expect(outcomeA.bound.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'POST_MUTATION_RECONCILIATION',
    })
    expect(outcomeA.document?.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    expect(outcomeA.counters.featureProbeResults).toEqual([false, true])
    expect(outcomeA.counters.eligibilityAssetSymbols).toHaveLength(10)
    expect(outcomeA.counters.eligibilityAccountReads).toBe(1)
    expect(outcomeA.counters.eligibilityConfigReads).toBe(1)

    // Path B: Stale quotes (>15s) -> fresh quote arrives -> binds v44 decision
    const staleAtMs = Date.parse(evaluatedAt) + 20_000
    const staleAt = new Date(staleAtMs).toISOString()
    const freshRecords = buildV44Records(v44EntryQuery, { includeFeatures: true })
    const transportB = new ControlledKafkaTransport(freshRecords.all)
    const freshAaplQuote = buildV44Records(
      { ...v44EntryQuery, observedAt: new Date(staleAtMs + 1_000).toISOString() },
      { includeFeatures: false, quoteOffsetBase: 10_000 },
    ).rawArrivals.find((record) => record.topic === v44Source.topics.quotes && record.value.includes('"symbol":"AAPL"'))
    if (freshAaplQuote === undefined) throw new Error('Expected fresh AAPL quote fixture')
    const outcomeB = await runTest(
      Effect.gen(function* () {
        const harness = yield* makeControlledV44Harness({ transports: [transportB], startTimeMs: staleAtMs })
        const waiting = yield* harness.advance()
        const beforeCount = harness.counters.eligibilityAssetSymbols.length
        yield* TestClock.setTime(Date.parse(staleAt) + 1_000)
        const arrived = yield* harness.waitForData
        transportB.push(freshAaplQuote)
        yield* Deferred.await(arrived)
        const bound = yield* harness.advance()
        yield* Scope.close(harness.projectionScope, Exit.void)
        return { waiting, beforeCount, bound, counters: harness.counters, document: harness.document }
      }),
    )
    expect(outcomeB.waiting.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      readiness: { reason: DecisionReadinessReason.SnapshotUnavailable },
    })
    expect(outcomeB.beforeCount).toBe(0)
    expect(outcomeB.bound.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'POST_MUTATION_RECONCILIATION',
    })
    expect(outcomeB.document?.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    expect(outcomeB.counters.featureProbeResults).toEqual([false, true])
    expect(outcomeB.counters.eligibilityAssetSymbols).toHaveLength(10)
    expect(outcomeB.counters.eligibilityAccountReads).toBe(1)
    expect(outcomeB.counters.eligibilityConfigReads).toBe(1)
  })

  describe('no skipped protection or close (zero entry features)', () => {
    const prepareBoundV44Position = async () => {
      const readyRecords = buildV44Records(v44EntryQuery, { includeFeatures: true })
      const setup = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(readyRecords.all)],
          })
          yield* harness.advance()
          const document = harness.document
          const cycle = harness.cycle
          const committed = [...harness.intents.values()][0]
          yield* Scope.close(harness.projectionScope, Exit.void)
          if (document === undefined || committed === undefined)
            throw new Error('Expected bound v44 entry document and committed intent')
          return { document, cycle, committed }
        }),
      )

      const filledEntryIntent = setup.committed
      if (filledEntryIntent === undefined) throw new Error('Expected planned v44 entry intent')
      const entryQtyAtoms = filledEntryIntent.intent.quantityAtoms ?? '1000000000'
      const entryPriceMicros = filledEntryIntent.intent.limitPriceMicros ?? '100000000'
      const entryCostBasisMicros = String((BigInt(entryQtyAtoms) * BigInt(entryPriceMicros)) / 1_000_000_000n)
      const terminalEntryIntent: Intent = {
        ...filledEntryIntent.intent,
        state: IntentState.Terminal,
        terminalOutcome: TerminalOutcome.Filled,
      }
      const terminalEntryRecord: StoredIntent = {
        ...filledEntryIntent,
        intent: terminalEntryIntent,
        stateVersion: 2,
        updatedAt: evaluatedAt,
      }
      const filledEntryOrder: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'entry-order-1',
        clientOrderId: terminalEntryIntent.clientOrderId,
        intentId: terminalEntryIntent.intentId,
        symbol: terminalEntryIntent.symbol,
        side: terminalEntryIntent.side,
        orderType: terminalEntryIntent.orderType,
        timeInForce: terminalEntryIntent.timeInForce,
        quantityAtoms: entryQtyAtoms,
        filledQuantityAtoms: entryQtyAtoms,
        ...(terminalEntryIntent.limitPriceMicros === undefined
          ? {}
          : { limitPriceMicros: terminalEntryIntent.limitPriceMicros }),
        status: OrderStatus.Filled,
        observedAt: evaluatedAt,
      }
      const openPosition: Position = {
        schemaVersion: 'bayn.position.v2',
        accountId,
        symbol: terminalEntryIntent.symbol,
        quantityAtoms: terminalEntryIntent.side === OrderSide.Sell ? `-${entryQtyAtoms}` : entryQtyAtoms,
        averageEntryPriceMicros: entryPriceMicros,
        costBasisMicros:
          terminalEntryIntent.side === OrderSide.Sell ? `-${entryCostBasisMicros}` : entryCostBasisMicros,
        marketPriceMicros: entryPriceMicros,
        marketValueMicros:
          terminalEntryIntent.side === OrderSide.Sell ? `-${entryCostBasisMicros}` : entryCostBasisMicros,
        unrealizedPnlMicros: '0',
        observedAt: evaluatedAt,
      }
      const makeClosureStore = (): {
        readonly store: ExecutionCycleClosureStoreShape
        readonly bound: ExecutionCycleClosure[]
      } => {
        let current: ExecutionCycleClosure | undefined
        const bound: ExecutionCycleClosure[] = []
        return {
          bound,
          store: {
            read: () => Effect.succeed(Option.fromUndefinedOr(current)),
            bind: (closure) =>
              Effect.sync(() => {
                current = closure
                bound.push(closure)
                return closure
              }),
            bindReplan: (closure) =>
              Effect.sync(() => {
                current = closure
                bound.push(closure)
                return closure
              }),
            readLatestReplan: () => Effect.succeed(Option.none()),
            stageProtectionClose: (closure) =>
              Effect.sync(() => {
                current = closure
                bound.push(closure)
                return true
              }),
            containsIntent: (intentId) =>
              Effect.succeed(current?.document.orderedIntentIds.includes(intentId) ?? false),
          },
        }
      }
      return {
        ...setup,
        filledEntryIntent,
        terminalEntryIntent,
        terminalEntryRecord,
        filledEntryOrder,
        openPosition,
        makeClosureStore,
      }
    }

    test('close window executes liquidation close with zero entry feature probes and zero broker eligibility reads', async () => {
      const setup = await prepareBoundV44Position()
      const closeAt = '2026-09-04T19:56:02.000Z'
      const closeLiquidationQuery = Result.getOrThrow(
        jevPricingQuery(
          setup.cycle,
          fixtureProtocol,
          setup.document.executionSession!.calendar,
          closeAt,
          ['AAPL'],
          IntradaySnapshotPurpose.Liquidation,
        ),
      )
      const closeQuoteRecords = buildV44Records(closeLiquidationQuery, { includeFeatures: false })
      const closeStore = setup.makeClosureStore()
      const closeOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(closeQuoteRecords.rawArrivals)],
            startTimeMs: Date.parse(closeAt),
            positions: [setup.openPosition],
            orders: [setup.filledEntryOrder],
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: closeStore.store,
          })
          const pass = yield* harness.advance()
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters, submitted: harness.submitted }
        }),
      )
      expect(closeOutcome.counters.featureProbes).toBe(0)
      expect(closeOutcome.counters.eligibilityAssetSymbols).toHaveLength(0)
      expect(closeOutcome.pass.observation).toMatchObject({ result: 'SUCCESS' })
      expect(closeOutcome.pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'POST_MUTATION_RECONCILIATION',
      })
      expect(closeOutcome.submitted).toHaveLength(1)
      expect(closeStore.bound).toHaveLength(1)
    })

    test('close window falls back to reconciled position mark even when quotes are stale and entry features are absent', async () => {
      const setup = await prepareBoundV44Position()
      const closeAt = '2026-09-04T19:56:02.000Z'
      const closeLiquidationQuery = Result.getOrThrow(
        jevPricingQuery(
          setup.cycle,
          fixtureProtocol,
          setup.document.executionSession!.calendar,
          closeAt,
          ['AAPL'],
          IntradaySnapshotPurpose.Liquidation,
        ),
      )
      const staleCloseRecords = buildV44Records(closeLiquidationQuery, {
        includeFeatures: false,
        quoteOffsetMs: -30_000,
      })
      const closeStore = setup.makeClosureStore()
      const closeOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(staleCloseRecords.rawArrivals)],
            startTimeMs: Date.parse(closeAt),
            positions: [setup.openPosition],
            orders: [setup.filledEntryOrder],
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: closeStore.store,
          })
          const pass = yield* harness.advance()
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters, submitted: harness.submitted }
        }),
      )
      expect(closeOutcome.counters.featureProbes).toBe(0)
      expect(closeOutcome.counters.eligibilityAssetSymbols).toHaveLength(0)
      expect(closeOutcome.pass.observation).toMatchObject({ result: 'SUCCESS' })
      expect(closeOutcome.pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'POST_MUTATION_RECONCILIATION',
      })
      expect(closeOutcome.submitted).toHaveLength(1)
      expect(closeStore.bound).toHaveLength(1)
    })

    test('pre-close max-hold exit executes with zero entry feature probes and zero broker eligibility reads', async () => {
      const setup = await prepareBoundV44Position()
      const maxHoldAt = '2026-09-04T15:21:02.000Z'
      const maxHoldQuery = Result.getOrThrow(
        jevPricingQuery(
          setup.cycle,
          fixtureProtocol,
          setup.document.executionSession!.calendar,
          maxHoldAt,
          ['AAPL'],
          IntradaySnapshotPurpose.Liquidation,
        ),
      )
      const maxHoldRecords = buildV44Records(maxHoldQuery, { includeFeatures: false })
      const maxHoldStore = setup.makeClosureStore()
      const maxHoldOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(maxHoldRecords.rawArrivals)],
            startTimeMs: Date.parse(maxHoldAt),
            positions: [setup.openPosition],
            orders: [setup.filledEntryOrder],
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: maxHoldStore.store,
          })
          const pass = yield* harness.advance()
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters, submitted: harness.submitted }
        }),
      )
      expect(maxHoldOutcome.counters.featureProbes).toBe(0)
      expect(maxHoldOutcome.counters.eligibilityAssetSymbols).toHaveLength(0)
      expect(maxHoldOutcome.pass.observation).toMatchObject({ result: 'SUCCESS' })
      expect(maxHoldOutcome.pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'POST_MUTATION_RECONCILIATION',
      })
      expect(maxHoldOutcome.submitted).toHaveLength(1)
      expect(maxHoldStore.bound).toHaveLength(1)
      expect(maxHoldStore.bound[0]?.document.strategyDecision).toMatchObject({
        schemaVersion: 'bayn.jev-exit-target.v5',
        reason: JevExitReason.MaximumHold,
      })
    })

    test('accelerated protection-release close executes with zero entry feature probes and zero broker eligibility reads', async () => {
      const setup = await prepareBoundV44Position()
      const releaseAt = '2026-09-04T14:35:02.000Z'
      const releaseQuery = Result.getOrThrow(
        jevPricingQuery(
          setup.cycle,
          fixtureProtocol,
          setup.document.executionSession!.calendar,
          releaseAt,
          ['AAPL'],
          IntradaySnapshotPurpose.Liquidation,
        ),
      )
      const releaseRecords = buildV44Records(releaseQuery, { includeFeatures: false })
      const releaseStore = setup.makeClosureStore()
      const releaseProofId = '9'.repeat(64)
      const protectionIntentId = '8'.repeat(64)
      const releaseRef: ProtectionReleaseReference = {
        proofId: releaseProofId,
        cycleId: setup.cycle.identity.cycleId,
        checkedAt: releaseAt,
      }
      if (setup.document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
        throw new Error('Expected v44 exit policy')
      }
      const exitPolicy = setup.document.strategyDecision.exitPolicy
      const aaplPlan = exitPolicy.plans[setup.filledEntryOrder.symbol]
      if (aaplPlan === undefined) throw new Error('Expected AAPL exit plan')
      const releaseAccount: AccountSnapshot = {
        ...v44Base.portfolio.brokerState.account,
        accountId,
        observedAt: releaseAt,
      }
      const releasePositions = [{ ...setup.openPosition, observedAt: releaseAt }]
      const releaseEntryQtyAtoms = setup.filledEntryOrder.filledQuantityAtoms
      const releaseExitSide = setup.filledEntryOrder.side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy
      const releaseOrders: Order[] = [
        { ...setup.filledEntryOrder, observedAt: releaseAt },
        {
          schemaVersion: 'bayn.order.v3',
          accountId,
          brokerOrderId: 'prot-leg-1',
          clientOrderId: 'prot-client-1',
          intentId: protectionIntentId,
          symbol: setup.filledEntryOrder.symbol,
          side: releaseExitSide,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: releaseEntryQtyAtoms,
          filledQuantityAtoms: '0',
          limitPriceMicros: aaplPlan.levels.profitLimitPriceMicros,
          status: OrderStatus.New,
          observedAt: releaseAt,
        },
        {
          schemaVersion: 'bayn.order.v3',
          accountId,
          brokerOrderId: 'prot-leg-2',
          clientOrderId: 'prot-client-2',
          intentId: protectionIntentId,
          symbol: setup.filledEntryOrder.symbol,
          side: releaseExitSide,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: releaseEntryQtyAtoms,
          filledQuantityAtoms: '0',
          stopPriceMicros: aaplPlan.levels.stopPriceMicros,
          limitPriceMicros: aaplPlan.levels.stopLimitPriceMicros,
          status: OrderStatus.New,
          observedAt: releaseAt,
        },
      ]
      const releaseStateHash = Result.getOrThrow(
        reconciledStateHash({
          account: releaseAccount,
          positions: releasePositions,
          positionsObservedAt: releaseAt,
          orders: releaseOrders,
          ordersObservedAt: releaseAt,
          accountingHash,
        }),
      )
      const releaseRecMaterial = {
        schemaVersion: 'bayn.paper-reconciliation.v1' as const,
        accountId,
        expectedHash: releaseStateHash,
        observedHash: releaseStateHash,
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: releaseAt,
      }
      const releaseRecId = Result.getOrThrow(
        canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: releaseRecMaterial }),
      )
      const releaseReconciliation = {
        ...releaseRecMaterial,
        reconciliationId: releaseRecId,
        contentHash: Result.getOrThrow(
          canonicalHashV1Result({ ...releaseRecMaterial, reconciliationId: releaseRecId }),
        ),
      }
      const releaseBrokerState = {
        account: releaseAccount,
        positions: releasePositions,
        positionsObservedAt: releaseAt,
        orders: releaseOrders,
        ordersObservedAt: releaseAt,
        accountingHash,
        reconciliation: releaseReconciliation,
        unknownOrderCount: 0 as const,
      }
      const releaseEntryPriceMicros = setup.openPosition.averageEntryPriceMicros
      const releasePortfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          entryDecisionHash: setup.document.contentHash,
          exitPolicy,
          brokerState: releaseBrokerState,
          protectionIntentIds: [protectionIntentId],
          entryIntentIds: [setup.terminalEntryIntent.intentId],
          entryFills: [
            {
              schemaVersion: 'bayn.fill.v2',
              accountId,
              fillId: 'fill-1',
              brokerOrderId: setup.filledEntryOrder.brokerOrderId ?? 'entry-order-1',
              clientOrderId: setup.filledEntryOrder.clientOrderId,
              intentId: setup.terminalEntryIntent.intentId,
              symbol: setup.filledEntryOrder.symbol,
              side: setup.filledEntryOrder.side,
              quantityAtoms: releaseEntryQtyAtoms,
              priceAtoms: String(BigInt(releaseEntryPriceMicros) * 1000n),
              feeMicros: '0',
              occurredAt: evaluatedAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          exitRequestedAt: releaseAt,
          profitExitRequested: false,
        }),
      )
      const releaseTrigger = Result.getOrThrow(
        decideJevExit({
          cycleId: setup.cycle.identity.cycleId,
          sessionDate: setup.cycle.identity.executionSessionDate,
          protocol: fixtureProtocol,
          portfolio: releasePortfolio,
          observedAt: releaseAt,
          trigger: {
            reason: JevExitReason.ProtectionReleased,
          },
        }),
      )
      const releaseOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt),
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: releaseStore.store,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () =>
              Effect.succeed({
                _tag: 'ProtectionRelease' as const,
                trigger: {
                  ...releaseTrigger,
                  entryDecisionHash: setup.document.contentHash,
                  commitDeadlineAt: new Date(Date.parse(releaseAt) + 10_000).toISOString(),
                },
                reconciliation: {
                  brokerState: releaseBrokerState,
                  riskContext: {
                    tradingDate: v44EntryQuery.sessionDate,
                    authority: {
                      schemaVersion: 'bayn.paper-authority.v1' as const,
                      generationHash,
                      maximum: Authority.Execution,
                      effective: Authority.Execution,
                      kill: KillState.Clear,
                      version: 1,
                      updatedAt: releaseAt,
                    },
                    authorityObservedAt: releaseAt,
                    unknownMutationCount: 0,
                    dailyTradedNotionalMicros: '0',
                    dayStartEquityMicros: releaseAccount.equityMicros,
                    peakEquityMicros: releaseAccount.equityMicros,
                  },
                },
                protectionClose: {
                  proofId: releaseProofId,
                  accountId,
                  cycleId: setup.cycle.identity.cycleId,
                  reconciliationId: releaseRecId,
                  authorityGenerationHash: generationHash,
                  protectionIntentId,
                  symbol: setup.filledEntryOrder.symbol,
                  signedQuantityAtoms: setup.openPosition.quantityAtoms,
                  checkedAt: releaseAt,
                  releasedOrderIds: ['prot-leg-1', 'prot-leg-2'],
                },
              }),
          })
          const pass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters, submitted: harness.submitted }
        }),
      )
      expect(releaseOutcome.counters.featureProbes).toBe(0)
      expect(releaseOutcome.counters.eligibilityAssetSymbols).toHaveLength(0)
      expect(releaseOutcome.submitted).toEqual([{ intentId: expect.any(String), protectionClose: true }])
      expect(releaseOutcome.pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'POST_MUTATION_RECONCILIATION',
      })

      // A transient guarded-quote rejection (quotePending: true) retains CLOSE_QUOTE_PENDING so the controller keeps lastProtectionRelease.
      const wideQuoteRecords = {
        ...releaseRecords,
        rawArrivals: releaseRecords.rawArrivals.map((arrival) => {
          const parsed = JSON.parse(arrival.value) as Record<string, unknown>
          if (parsed['symbol'] !== 'AAPL' || parsed['channel'] !== 'quotes') return arrival
          const payload = parsed['payload'] as Record<string, unknown>
          const value = JSON.stringify({ ...parsed, payload: { ...payload, bp: 100, ap: 110 } })
          return { ...arrival, value, rawByteLength: Buffer.byteLength(value) }
        }),
      }
      const staleQuoteOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(wideQuoteRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt),
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: setup.makeClosureStore().store,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () =>
              Effect.succeed({
                _tag: 'ProtectionRelease' as const,
                trigger: {
                  ...releaseTrigger,
                  entryDecisionHash: setup.document.contentHash,
                  commitDeadlineAt: new Date(Date.parse(releaseAt) + 10_000).toISOString(),
                },
                reconciliation: {
                  brokerState: releaseBrokerState,
                  riskContext: {
                    tradingDate: v44EntryQuery.sessionDate,
                    authority: {
                      schemaVersion: 'bayn.paper-authority.v1' as const,
                      generationHash,
                      maximum: Authority.Execution,
                      effective: Authority.Execution,
                      kill: KillState.Clear,
                      version: 1,
                      updatedAt: releaseAt,
                    },
                    authorityObservedAt: releaseAt,
                    unknownMutationCount: 0,
                    dailyTradedNotionalMicros: '0',
                    dayStartEquityMicros: releaseAccount.equityMicros,
                    peakEquityMicros: releaseAccount.equityMicros,
                  },
                },
                protectionClose: {
                  proofId: releaseProofId,
                  accountId,
                  cycleId: setup.cycle.identity.cycleId,
                  reconciliationId: releaseRecId,
                  authorityGenerationHash: generationHash,
                  protectionIntentId,
                  symbol: setup.filledEntryOrder.symbol,
                  signedQuantityAtoms: setup.openPosition.quantityAtoms,
                  checkedAt: releaseAt,
                  releasedOrderIds: ['prot-leg-1', 'prot-leg-2'],
                },
              }),
          })
          // Wait until a pass runs against a stale quote (advance clock past quote freshness window using an old arrival).
          const pass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, submitted: harness.submitted }
        }),
      )
      expect(staleQuoteOutcome.submitted).toEqual([])
      expect(staleQuoteOutcome.pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'CLOSE_QUOTE_PENDING',
      })
      expect(staleQuoteOutcome.pass.observation).toMatchObject({
        result: 'SUCCESS',
        outcome: 'RECOVERED',
        recoveryAction: 'WAITING',
        waitReason: 'CLOSE_QUOTE_PENDING',
      })

      // Slow cancel: trigger.commitDeadlineAt elapsed 5s ago, but verified release readback checkedAt is fresh.
      const slowTriggerAt = '2026-09-04T14:34:47.000Z'
      const slowReleaseAccount = { ...releaseAccount, observedAt: slowTriggerAt }
      const slowReleasePositions = releasePositions.map((p) => ({ ...p, observedAt: slowTriggerAt }))
      const slowReleaseOrders = releaseOrders.map((o) => ({ ...o, observedAt: slowTriggerAt }))
      const slowReleaseStateHash = Result.getOrThrow(
        reconciledStateHash({
          account: slowReleaseAccount,
          positions: slowReleasePositions,
          positionsObservedAt: slowTriggerAt,
          orders: slowReleaseOrders,
          ordersObservedAt: slowTriggerAt,
          accountingHash,
        }),
      )
      const slowReleaseRecMaterial = {
        ...releaseRecMaterial,
        expectedHash: slowReleaseStateHash,
        observedHash: slowReleaseStateHash,
        reconciledAt: slowTriggerAt,
      }
      const slowReleaseRecId = Result.getOrThrow(
        canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: slowReleaseRecMaterial }),
      )
      const slowReleaseRec = {
        ...slowReleaseRecMaterial,
        reconciliationId: slowReleaseRecId,
        contentHash: Result.getOrThrow(
          canonicalHashV1Result({ ...slowReleaseRecMaterial, reconciliationId: slowReleaseRecId }),
        ),
      }
      const slowReleaseBrokerState = {
        ...releaseBrokerState,
        account: slowReleaseAccount,
        positions: slowReleasePositions,
        positionsObservedAt: slowTriggerAt,
        orders: slowReleaseOrders,
        ordersObservedAt: slowTriggerAt,
        reconciliation: slowReleaseRec,
      }
      const slowTrigger = Result.getOrThrow(
        decideJevExit({
          cycleId: setup.cycle.identity.cycleId,
          sessionDate: setup.cycle.identity.executionSessionDate,
          protocol: fixtureProtocol,
          portfolio: Result.getOrThrow(
            decodeJevPortfolio({
              ...releasePortfolio,
              brokerState: slowReleaseBrokerState,
              exitRequestedAt: slowTriggerAt,
            }),
          ),
          observedAt: slowTriggerAt,
          trigger: {
            reason: JevExitReason.ProtectionReleased,
          },
        }),
      )
      const slowReleaseEvidence = {
        _tag: 'ProtectionRelease' as const,
        trigger: slowTrigger,
        reconciliation: {
          brokerState: slowReleaseBrokerState,
          riskContext: {
            tradingDate: v44EntryQuery.sessionDate,
            authority: {
              schemaVersion: 'bayn.paper-authority.v1' as const,
              generationHash,
              maximum: Authority.Execution,
              effective: Authority.Execution,
              kill: KillState.Clear,
              version: 1,
              updatedAt: releaseAt,
            },
            authorityObservedAt: releaseAt,
            unknownMutationCount: 0,
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: releaseAccount.equityMicros,
            peakEquityMicros: releaseAccount.equityMicros,
          },
        },
        protectionClose: {
          proofId: releaseProofId,
          accountId,
          cycleId: setup.cycle.identity.cycleId,
          reconciliationId: slowReleaseRecId,
          authorityGenerationHash: generationHash,
          protectionIntentId,
          symbol: setup.filledEntryOrder.symbol,
          signedQuantityAtoms: setup.openPosition.quantityAtoms,
          checkedAt: releaseAt,
          releasedOrderIds: ['prot-leg-1', 'prot-leg-2'],
        },
      }
      const slowReleaseStore = setup.makeClosureStore()
      const slowCancelOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt),
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: slowReleaseStore.store,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () => Effect.succeed(slowReleaseEvidence),
          })
          const pass = yield* harness.advance(releaseRef)
          const repeatPass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, repeatPass, submitted: harness.submitted }
        }),
      )
      expect(slowCancelOutcome.submitted).toEqual([{ intentId: expect.any(String), protectionClose: true }])
      expect(slowCancelOutcome.pass.result).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'POST_MUTATION_RECONCILIATION',
      })
      expect(new Set(slowReleaseStore.bound.map((closure) => closure.contentHash)).size).toBe(1)
      expect(slowCancelOutcome.submitted).toHaveLength(1)

      // Stale release readback: once now >= checkedAt + maximumQuoteAgeMs, protection close must not submit.
      const staleReleaseStore = setup.makeClosureStore()
      const staleReleaseOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt) + 10_000,
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: staleReleaseStore.store,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () => Effect.succeed(slowReleaseEvidence),
          })
          const pass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, submitted: harness.submitted }
        }),
      )
      expect(staleReleaseOutcome.submitted).toEqual([])
      expect(staleReleaseStore.bound).toHaveLength(0)

      // Market cutoff takes precedence over an otherwise fresh checkedAt + maximumQuoteAgeMs window.
      const cutoffCycle = {
        ...setup.cycle,
        window: {
          ...setup.cycle.window,
          executionCloseAt: releaseAt,
          sessionCloseSubmitLeadMs: 0,
        },
      }
      const cutoffStore = setup.makeClosureStore()
      const cutoffOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt),
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: cutoffCycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: cutoffStore.store,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () => Effect.succeed(slowReleaseEvidence),
          })
          const pass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, submitted: harness.submitted }
        }),
      )
      expect(cutoffOutcome.submitted).toEqual([])
      expect(cutoffStore.bound).toHaveLength(0)
    })

    test('crash recovery after stageProtectionClose reuses the staged closure with zero decision-build and staging calls, and rejects expired or mismatched staged closures', async () => {
      const setup = await prepareBoundV44Position()
      const releaseAt = '2026-09-04T14:35:02.000Z'
      const releaseQuery = Result.getOrThrow(
        jevPricingQuery(
          setup.cycle,
          fixtureProtocol,
          setup.document.executionSession!.calendar,
          releaseAt,
          ['AAPL'],
          IntradaySnapshotPurpose.Liquidation,
        ),
      )
      const releaseRecords = buildV44Records(releaseQuery, { includeFeatures: false })
      const releaseProofId = '9'.repeat(64)
      const protectionIntentId = '8'.repeat(64)
      const releaseRef: ProtectionReleaseReference = {
        proofId: releaseProofId,
        cycleId: setup.cycle.identity.cycleId,
        checkedAt: releaseAt,
      }
      if (setup.document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
        throw new Error('Expected v44 exit policy')
      }
      const exitPolicy = setup.document.strategyDecision.exitPolicy
      const aaplPlan = exitPolicy.plans[setup.filledEntryOrder.symbol]
      if (aaplPlan === undefined) throw new Error('Expected AAPL exit plan')
      const releaseAccount: AccountSnapshot = {
        ...v44Base.portfolio.brokerState.account,
        accountId,
        observedAt: releaseAt,
      }
      const releasePositions = [{ ...setup.openPosition, observedAt: releaseAt }]
      const releaseEntryQtyAtoms = setup.filledEntryOrder.filledQuantityAtoms
      const releaseExitSide = setup.filledEntryOrder.side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy
      const releaseOrders: Order[] = [
        { ...setup.filledEntryOrder, observedAt: releaseAt },
        {
          schemaVersion: 'bayn.order.v3',
          accountId,
          brokerOrderId: 'prot-leg-1',
          clientOrderId: 'prot-client-1',
          intentId: protectionIntentId,
          symbol: setup.filledEntryOrder.symbol,
          side: releaseExitSide,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: releaseEntryQtyAtoms,
          filledQuantityAtoms: '0',
          limitPriceMicros: aaplPlan.levels.profitLimitPriceMicros,
          status: OrderStatus.New,
          observedAt: releaseAt,
        },
        {
          schemaVersion: 'bayn.order.v3',
          accountId,
          brokerOrderId: 'prot-leg-2',
          clientOrderId: 'prot-client-2',
          intentId: protectionIntentId,
          symbol: setup.filledEntryOrder.symbol,
          side: releaseExitSide,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: releaseEntryQtyAtoms,
          filledQuantityAtoms: '0',
          stopPriceMicros: aaplPlan.levels.stopPriceMicros,
          limitPriceMicros: aaplPlan.levels.stopLimitPriceMicros,
          status: OrderStatus.New,
          observedAt: releaseAt,
        },
      ]
      const releaseStateHash = Result.getOrThrow(
        reconciledStateHash({
          account: releaseAccount,
          positions: releasePositions,
          positionsObservedAt: releaseAt,
          orders: releaseOrders,
          ordersObservedAt: releaseAt,
          accountingHash,
        }),
      )
      const releaseRecMaterial = {
        schemaVersion: 'bayn.paper-reconciliation.v1' as const,
        accountId,
        expectedHash: releaseStateHash,
        observedHash: releaseStateHash,
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: releaseAt,
      }
      const releaseRecId = Result.getOrThrow(
        canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: releaseRecMaterial }),
      )
      const releaseRec = {
        ...releaseRecMaterial,
        reconciliationId: releaseRecId,
        contentHash: Result.getOrThrow(
          canonicalHashV1Result({ ...releaseRecMaterial, reconciliationId: releaseRecId }),
        ),
      }
      const releaseBrokerState = {
        account: releaseAccount,
        positions: releasePositions,
        positionsObservedAt: releaseAt,
        orders: releaseOrders,
        ordersObservedAt: releaseAt,
        accountingHash,
        reconciliation: releaseRec,
        unknownOrderCount: 0 as const,
      }
      const releaseEntryPriceMicros = setup.openPosition.averageEntryPriceMicros
      const releasePortfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          entryDecisionHash: setup.document.contentHash,
          exitPolicy,
          brokerState: releaseBrokerState,
          protectionIntentIds: [protectionIntentId],
          entryIntentIds: [setup.terminalEntryIntent.intentId],
          entryFills: [
            {
              schemaVersion: 'bayn.fill.v2',
              accountId,
              fillId: 'fill-1',
              brokerOrderId: setup.filledEntryOrder.brokerOrderId ?? 'entry-order-1',
              clientOrderId: setup.filledEntryOrder.clientOrderId,
              intentId: setup.terminalEntryIntent.intentId,
              symbol: setup.filledEntryOrder.symbol,
              side: setup.filledEntryOrder.side,
              quantityAtoms: releaseEntryQtyAtoms,
              priceAtoms: String(BigInt(releaseEntryPriceMicros) * 1000n),
              feeMicros: '0',
              occurredAt: evaluatedAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          exitRequestedAt: releaseAt,
          profitExitRequested: false,
        }),
      )
      const releaseTrigger = Result.getOrThrow(
        decideJevExit({
          cycleId: setup.cycle.identity.cycleId,
          sessionDate: setup.cycle.identity.executionSessionDate,
          protocol: fixtureProtocol,
          portfolio: releasePortfolio,
          observedAt: releaseAt,
          trigger: { reason: JevExitReason.ProtectionReleased },
        }),
      )
      const releaseEvidence = {
        _tag: 'ProtectionRelease' as const,
        trigger: {
          ...releaseTrigger,
          entryDecisionHash: setup.document.contentHash,
          commitDeadlineAt: new Date(Date.parse(releaseAt) + 10_000).toISOString(),
        },
        reconciliation: {
          brokerState: releaseBrokerState,
          riskContext: {
            tradingDate: v44EntryQuery.sessionDate,
            authority: {
              schemaVersion: 'bayn.paper-authority.v1' as const,
              generationHash,
              maximum: Authority.Execution,
              effective: Authority.Execution,
              kill: KillState.Clear,
              version: 1,
              updatedAt: releaseAt,
            },
            authorityObservedAt: releaseAt,
            unknownMutationCount: 0,
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: releaseAccount.equityMicros,
            peakEquityMicros: releaseAccount.equityMicros,
          },
        },
        protectionClose: {
          proofId: releaseProofId,
          accountId,
          cycleId: setup.cycle.identity.cycleId,
          reconciliationId: releaseRecId,
          authorityGenerationHash: generationHash,
          protectionIntentId,
          symbol: setup.filledEntryOrder.symbol,
          signedQuantityAtoms: setup.openPosition.quantityAtoms,
          checkedAt: releaseAt,
          releasedOrderIds: ['prot-leg-1', 'prot-leg-2'],
        },
      }

      // First run simulates a crash right after stageProtectionClose succeeded (before bind/submit).
      let stagedClosure: ExecutionCycleClosure | undefined
      const captureStageStore: ExecutionCycleClosureStoreShape = {
        read: () => Effect.succeed(Option.none()),
        readLatestReplan: () => Effect.succeed(Option.none()),
        stageProtectionClose: (closure) =>
          Effect.sync(() => {
            stagedClosure = closure
            return true
          }),
        bind: () => Effect.die('simulated crash before bind'),
        bindReplan: () => Effect.die('unexpected replan'),
        containsIntent: () => Effect.succeed(false),
      }
      await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt),
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: captureStageStore,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () => Effect.succeed(releaseEvidence),
          })
          yield* harness.advance(releaseRef).pipe(Effect.exit)
          yield* Scope.close(harness.projectionScope, Exit.void)
        }),
      )
      if (stagedClosure === undefined) throw new Error('Expected staged protection close closure')
      const originalIntentId = stagedClosure.document.orderedIntentIds[0]
      if (originalIntentId === undefined) throw new Error('Expected staged intentId')

      // Recovery run: readStagedProtectionClose returns the previously staged closure.
      let stageCalls = 0
      const recoveryBound: ExecutionCycleClosure[] = []
      let currentBound: ExecutionCycleClosure | undefined
      const recoveryStore: ExecutionCycleClosureStoreShape = {
        read: () => Effect.succeed(Option.fromUndefinedOr(currentBound)),
        readStagedProtectionClose: (proofId, cycleId) =>
          Effect.succeed(
            proofId === releaseProofId && cycleId === setup.cycle.identity.cycleId
              ? Option.fromUndefinedOr(stagedClosure)
              : Option.none(),
          ),
        readLatestReplan: () => Effect.succeed(Option.none()),
        stageProtectionClose: () =>
          Effect.sync(() => {
            stageCalls += 1
            return false
          }),
        bind: (closure) =>
          Effect.sync(() => {
            currentBound = closure
            recoveryBound.push(closure)
            return closure
          }),
        bindReplan: () => Effect.die('unexpected replan'),
        containsIntent: () => Effect.succeed(false),
      }
      const recovered = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt) + 500,
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: recoveryStore,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () => Effect.succeed(releaseEvidence),
          })
          const pass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters, submitted: harness.submitted }
        }),
      )
      expect(recovered.counters.decisionBuilds).toBe(0)
      expect(stageCalls).toBe(0)
      expect(recovered.submitted).toEqual([{ intentId: originalIntentId, protectionClose: true }])
      expect(recoveryBound).toHaveLength(1)
      expect(recoveryBound[0]?.contentHash).toBe(stagedClosure.contentHash)

      // Fail-closed: mismatched entryDecisionHash is ignored and falls back to rebuild.
      let mismatchStageCalls = 0
      const mismatchStaged: ExecutionCycleClosure = {
        ...stagedClosure,
        entryDecisionHash: '0'.repeat(64),
      }
      const mismatchStore: ExecutionCycleClosureStoreShape = {
        read: () => Effect.succeed(Option.none()),
        readStagedProtectionClose: () => Effect.succeed(Option.some(mismatchStaged)),
        readLatestReplan: () => Effect.succeed(Option.none()),
        stageProtectionClose: () =>
          Effect.sync(() => {
            mismatchStageCalls += 1
            return true
          }),
        bind: (closure) => Effect.succeed(closure),
        bindReplan: () => Effect.die('unexpected replan'),
        containsIntent: () => Effect.succeed(false),
      }
      const mismatchOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt) + 500,
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: mismatchStore,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () => Effect.succeed(releaseEvidence),
          })
          const pass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters, submitted: harness.submitted }
        }),
      )
      expect(mismatchOutcome.counters.decisionBuilds).toBe(1)
      expect(mismatchStageCalls).toBe(1)
      expect(mismatchOutcome.submitted).toHaveLength(1)

      // Fail-closed: expired staged closure (now >= approval.expiresAt) is ignored and falls back to rebuild.
      let expiredStageCalls = 0
      const expiredStaged: ExecutionCycleClosure = {
        ...stagedClosure,
        document: {
          ...stagedClosure.document,
          deltaRisk: stagedClosure.document.deltaRisk.map((entry, idx) =>
            idx === 0
              ? {
                  ...entry,
                  evaluation: {
                    ...entry.evaluation,
                    decision: {
                      ...entry.evaluation.decision,
                      expiresAt: releaseAt,
                    },
                  },
                }
              : entry,
          ),
        },
      }
      const expiredStore: ExecutionCycleClosureStoreShape = {
        read: () => Effect.succeed(Option.none()),
        readStagedProtectionClose: () => Effect.succeed(Option.some(expiredStaged)),
        readLatestReplan: () => Effect.succeed(Option.none()),
        stageProtectionClose: () =>
          Effect.sync(() => {
            expiredStageCalls += 1
            return true
          }),
        bind: (closure) => Effect.succeed(closure),
        bindReplan: () => Effect.die('unexpected replan'),
        containsIntent: () => Effect.succeed(false),
      }
      const expiredOutcome = await runTest(
        Effect.gen(function* () {
          const harness = yield* makeControlledV44Harness({
            transports: [new ControlledKafkaTransport(releaseRecords.rawArrivals)],
            startTimeMs: Date.parse(releaseAt) + 500,
            positions: releasePositions,
            orders: releaseOrders,
            initialCycle: setup.cycle,
            initialDocument: setup.document,
            initialIntents: new Map([[setup.terminalEntryIntent.intentId, setup.terminalEntryRecord]]),
            executionCycleClosureStore: expiredStore,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            readProtectionClose: () => Effect.succeed(releaseEvidence),
          })
          const pass = yield* harness.advance(releaseRef)
          yield* Scope.close(harness.projectionScope, Exit.void)
          return { pass, counters: harness.counters, submitted: harness.submitted }
        }),
      )
      expect(expiredOutcome.counters.decisionBuilds).toBe(1)
      expect(expiredStageCalls).toBe(1)
      expect(expiredOutcome.submitted).toHaveLength(1)
    })
  })
})
