import { describe, expect, test } from 'bun:test'
import { Effect, Logger, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'

import { CycleState, type AutonomousCycle } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { Authority, OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { executionControllerSuccessorSchedule, type ExecutionControllerState } from '../execution/controller'
import { decideSharedMarketDataWake } from '../execution/controller-wake'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { resolveBaynFeatureFlagsOverride, type BaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { executionAdvanceDeadline, ExecutionDeadlineReason } from '../observe-composition/recovery-driver'
import {
  cycle,
  decodeFixtureCycle,
  evaluatedAt,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
  makeExactReconciliationServices,
  provideJevTestServices,
  reconciliationProjectionFixture,
  withEmptyCandidateObservations,
  withExecutionStores,
} from '../observe-composition/observe-composition-harness.test-support'
import { CycleStore } from '../cycle/store/model'
import { BrokerRead } from '../broker/alpaca/model'
import { WriterFence } from '../execution/writer-fence'
import {
  cycleStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
  type JevBatchPlan,
  type JevBatchResult,
} from './batch'
import { JevBatchStore, type JevBatchEvidence } from './batch-evaluation'
import { JevClient } from './client'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { JevEvaluationStore } from './evaluation'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { entryInferenceFixtureLayer, entryProviderFixture } from './entry-inference.test-support'
import {
  nativeJevCycleDraft,
  nativeJevDecisionEvidence,
  nativeJevFixture,
  nativeJevMarketInputs,
  xenonOpeningPortfolioAt,
} from './native.test-support'
import { reproduceJevCandidateObservation, type JevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { evaluateJevObservationFromSnapshot } from './runtime'
import { reproduceJevTradingSignalBatch, type PreparedJevBatch } from './trading-signals'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import type { SessionClosedRoundTrip } from './session-reentry-policy'
import type { SessionStoppedSide } from './session-stop-cooldown'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { xenonTestSession, type RawFixtureQuote } from './xenon-observed.test-support'
import { CycleDecisionBuildError } from '../cycle/runner/model'

const OBSERVED_ON_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
const OBSERVED_OFF_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })

const MEGACAP_SYMBOLS = ['AAPL', 'AMZN', 'GOOGL', 'META', 'MSFT', 'NFLX', 'TSLA'] as const
const DIR_SYMBOLS = ['AMD', 'AVGO', 'COHR', 'INTC', 'IWM', 'MRVL', 'MU', 'NVDA', 'QQQ', 'SMH'] as const
const ALL_SEMI_SYMBOLS = ['AMD', 'AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA', 'SMH'] as const

interface OpeningScenarioOptions {
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly minute?: number
  readonly offsetMs?: number
  readonly retFor?: (symbol: string) => number
  readonly quoteFor?: (symbol: string, close: number, quote: RawFixtureQuote) => RawFixtureQuote
  readonly quoteEventAtFor?: (symbol: string, observedAt: string) => string
  readonly quoteIngestedAtFor?: (symbol: string, observedAt: string) => string
  readonly tradePriceFor?: (symbol: string, close: number) => number
  readonly missingOpeningHistorySymbols?: readonly string[]
  readonly zeroVolumeSymbols?: readonly string[]
  readonly shortAllowed?: boolean
  readonly mutateShortEligibility?: (
    base: NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>,
    observedAt: string,
  ) => NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>
  readonly sessionStoppedSides?: readonly SessionStoppedSide[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly heldPositions?: readonly { readonly symbol: string; readonly side: 'LONG' | 'SHORT' }[]
  readonly excludeSymbols?: Readonly<
    Record<string, { readonly reason: 'freshness' | 'not-ready'; readonly message: string }>
  >
  readonly dropBar0Symbols?: readonly string[]
}

const makeOpeningScenario = (options: OpeningScenarioOptions = {}) => {
  const protocolDocument = options.protocolDocument ?? candidateJevProtocolV60Document
  const minute = options.minute ?? 1
  const offsetMs = options.offsetMs ?? 1_000
  const observedAt = xenonTestSession.at(minute + 1, offsetMs)
  const retFor =
    options.retFor ??
    ((symbol: string) => {
      if (symbol === 'META') return 5
      if (portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH') return 20
      return 35
    })
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const held = options.heldPositions ?? []
  const positions = held.map((pos) => {
    const qty = (pos.side === 'LONG' ? 10n : -10n) * quantityScale
    const price = 100_000_000n
    const mv = (qty * price) / quantityScale
    return {
      schemaVersion: 'bayn.position.v2' as const,
      accountId,
      symbol: pos.symbol,
      quantityAtoms: qty.toString(),
      averageEntryPriceMicros: price.toString(),
      costBasisMicros: mv.toString(),
      marketPriceMicros: price.toString(),
      marketValueMicros: mv.toString(),
      unrealizedPnlMicros: '0',
      observedAt,
    }
  })
  const orders = held.map((pos, index) => {
    const qty = 10n * quantityScale
    return {
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId: `broker-prot-${index + 1}`,
      clientOrderId: `client-prot-${index + 1}`,
      intentId: (index + 1).toString(16).padStart(64, '0'),
      symbol: pos.symbol,
      side: pos.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.New,
      quantityAtoms: qty.toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: '98500000',
      stopPriceMicros: '98500000',
      observedAt,
    }
  })
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    positions,
    orders,
    positionsObservedAt: observedAt,
    ordersObservedAt: observedAt,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
      ...(options.sessionStoppedSides === undefined || options.sessionStoppedSides.length === 0
        ? {}
        : { sessionStoppedSides: [...options.sessionStoppedSides] }),
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocolDocument)
  const draft = nativeJevCycleDraft(protocol, xenonTestSession.calendar, accountId, 'a'.repeat(64))
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const startMs = Date.parse(query.rangeStartAt)
  const closeAt = (symbol: string, t: number): number => {
    const ret = retFor(symbol)
    if (t <= 0) return 100 * (1 + (ret * 0.5) / 10_000)
    return 100 * (1 + ret / 10_000)
  }
  const dropBar0Set = new Set(options.dropBar0Symbols ?? [])
  const zeroVolSet = new Set(options.zeroVolumeSymbols ?? [])
  const bars = raw.bars
    .filter((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      return !(t === 0 && dropBar0Set.has(bar.symbol))
    })
    .map((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      const close = closeAt(bar.symbol, t)
      const openPrice = t === 0 ? 100 : t === 1 ? closeAt(bar.symbol, 0) : close * 0.9999
      return {
        ...bar,
        open: openPrice,
        high: Math.max(openPrice, close) * 1.0005,
        low: Math.min(openPrice, close) * 0.9995,
        close,
        volume: zeroVolSet.has(bar.symbol) ? 0 : 2_000,
        vwap: close,
      }
    })
  const barCloseAtMinute = (symbol: string) => closeAt(symbol, minute)
  const quotes = raw.quotes
    .filter((quote) => {
      const excl = options.excludeSymbols?.[quote.symbol]
      return excl?.reason !== 'not-ready'
    })
    .map((quote) => {
      const close = barCloseAtMinute(quote.symbol)
      const base = { ...quote, bidPrice: close - 0.01, askPrice: close + 0.01, bidSize: 500, askSize: 700 }
      const built = options.quoteFor === undefined ? base : options.quoteFor(quote.symbol, close, base)
      const excl = options.excludeSymbols?.[quote.symbol]
      const defaultEventAt =
        excl?.reason === 'freshness' ? utcInstantFromEpochMillis(Date.parse(observedAt) - 10_001) : undefined
      return {
        ...built,
        ...(defaultEventAt !== undefined
          ? { eventAt: defaultEventAt }
          : options.quoteEventAtFor === undefined
            ? {}
            : { eventAt: options.quoteEventAtFor(quote.symbol, observedAt) }),
        ...(options.quoteIngestedAtFor === undefined
          ? {}
          : { ingestedAt: options.quoteIngestedAtFor(quote.symbol, observedAt) }),
      }
    })
  const trades = raw.trades
    .filter((trade) => {
      const excl = options.excludeSymbols?.[trade.symbol]
      return excl?.reason !== 'not-ready'
    })
    .map((trade) => {
      const close = barCloseAtMinute(trade.symbol)
      return {
        ...trade,
        price: options.tradePriceFor === undefined ? close : options.tradePriceFor(trade.symbol, close),
      }
    })
  const { cut: nextCut, query: builtQuery, snapshot } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
  const baseSession = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    xenonTestSession.openMs,
    options.shortAllowed ?? true,
    true,
  )
  const missingSet = new Set(options.missingOpeningHistorySymbols ?? [])
  const xenonHistory = baseSession.xenonHistory.map((day, idx) =>
    idx !== 9 || missingSet.size === 0
      ? day
      : {
          ...day,
          symbols: Object.fromEntries(
            Object.entries(day.symbols).map(([symbol, stats]) =>
              missingSet.has(symbol)
                ? [symbol, { close: stats.close, volume: stats.volume, rangeBps: stats.rangeBps }]
                : [symbol, stats],
            ),
          ),
        },
  )
  const equityShortEligibility =
    options.mutateShortEligibility === undefined
      ? baseSession.equityShortEligibility
      : options.mutateShortEligibility(baseSession.equityShortEligibility, observedAt)
  return {
    snapshot,
    protocol,
    query: builtQuery,
    portfolio,
    draft,
    accountId,
    observedAt,
    xenonHistory,
    equityShortEligibility,
    rawCut: nextCut,
  }
}

const makeDurableHarness = () => {
  const observations = new Map<string, JevObservation>()
  const batches = new Map<string, JevBatchEvidence>()
  let latestRangeEndAt: string | null = null
  let beginCalls = 0
  let eligibilityCalls: string[][] = []
  let providerCalls = 0
  let committedPlan: JevBatchPlan | undefined
  let committedObservation: JevObservation | undefined
  let committedResult: JevBatchResult | undefined

  const makeStoreServices = (options?: {
    readonly xenonWindowFills?: readonly {
      readonly cycleId: string
      readonly symbol: string
      readonly authorityGenerationHash: string
      readonly protectionIntentIds: readonly string[]
    }[]
  }) => ({
    candidateStore: {
      record: () => Effect.die('Batch store owns observation persistence'),
      latestJevWindowEnd: () => Effect.succeed(Option.fromNullishOr(latestRangeEndAt)),
      readXenonWindow: () => Effect.succeed(options?.xenonWindowFills ?? null),
    },
    batchStore: {
      read: (batchId: string) => Effect.succeed(batches.get(batchId) ?? null),
      pending: () => Effect.succeed([]),
      finish: (batchId: string) => {
        const found = batches.get(batchId)
        return found === undefined ? Effect.die(`missing batch ${batchId}`) : Effect.succeed(found)
      },
      begin: (batch: PreparedJevBatch) =>
        Effect.sync(() => {
          beginCalls += 1
          const { plan, source } = batch
          committedPlan = plan
          committedObservation = source.payload
          observations.set(plan.observationHash, source.payload)
          const obsRangeEndAt = source.verified.snapshot.manifest.rangeEndAt
          latestRangeEndAt =
            latestRangeEndAt === null || obsRangeEndAt > latestRangeEndAt ? obsRangeEndAt : latestRangeEndAt
          const requested = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
          if (requested.length === 0) {
            const result = Result.getOrThrow(
              makeJevBatchResult(plan, {
                schemaVersion: 'bayn.jev-batch-result.v1',
                batchId: plan.batchId,
                completedAt: plan.observedAt,
                candidates: plan.candidates.map((c) => ({
                  symbol: c.symbol,
                  status: JevCandidateResultStatus.Excluded,
                })),
              }),
            )
            committedResult = result
            const saved = { plan, result }
            batches.set(plan.batchId, saved)
            return { ...saved, dispatches: [] }
          }
          const result = Result.getOrThrow(
            makeJevBatchResult(plan, {
              schemaVersion: 'bayn.jev-batch-result.v1',
              batchId: plan.batchId,
              completedAt: plan.observedAt,
              candidates: plan.candidates.map((c) => {
                if (c.status === JevCandidatePlanStatus.Excluded) {
                  return { symbol: c.symbol, status: JevCandidateResultStatus.Excluded }
                }
                providerCalls += 1
                const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(c.request.request))
                const v59Req = built.jevRequest
                const response = makeV59Response(v59Req)
                const handoffMaterial = {
                  schemaVersion: 'bayn.entry-handoff.v6' as const,
                  requestId: c.request.requestId,
                  inputHash: c.request.requestHash,
                  visualRequestHash: built.chartHash,
                  recordedAt: plan.observedAt,
                  disposition: {
                    status: 'READY' as const,
                    jevRequest: v59Req,
                    jevRequestHash: built.jevRequestHash,
                  },
                }
                const handoff = {
                  ...handoffMaterial,
                  handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
                }
                const jev = {
                  status: 'RECEIVED' as const,
                  inference: {
                    requestHash: built.jevRequestHash,
                    responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                    startedAt: plan.observedAt,
                    completedAt: plan.observedAt,
                    response,
                  },
                }
                const receipt = Result.getOrThrow(
                  makeJevEvaluationReceipt(c.request, {
                    schemaVersion: 'bayn.jev-evaluation-receipt.v3',
                    requestId: c.request.requestId,
                    startedAt: plan.observedAt,
                    completedAt: plan.observedAt,
                    outcome: {
                      status: JevOutcome.Completed,
                      completion: { handoff, completedAt: plan.observedAt, jev },
                    },
                  }),
                )
                return {
                  symbol: c.symbol,
                  status: JevCandidateResultStatus.Resolved,
                  requestId: c.request.requestId,
                  receipt,
                  resolution: Result.getOrThrow(
                    makeJevResolution(c.request, receipt, {
                      schemaVersion: 'bayn.jev-evaluation-resolution.v1',
                      requestId: c.request.requestId,
                      status: JevResolutionStatus.Recorded,
                      receiptHash: receipt.receiptHash,
                    }),
                  ),
                }
              }),
            }),
          )
          committedResult = result
          const saved = { plan, result }
          batches.set(plan.batchId, saved)
          return { ...saved, dispatches: [] }
        }),
      complete: (plan: JevBatchPlan, _obs: unknown, result: JevBatchResult) =>
        Effect.sync(() => {
          const saved = { plan, result }
          batches.set(plan.batchId, saved)
          return saved
        }),
    },
  })

  const run = async (
    scenario: ReturnType<typeof makeOpeningScenario>,
    options: {
      readonly featureFlags?: BaynFeatureFlags
      readonly reloadedScenario?: ReturnType<typeof makeOpeningScenario>
      readonly eligibilityOverride?: (
        symbols: readonly string[],
      ) => ReturnType<typeof makeOpeningScenario>['equityShortEligibility']
      readonly admissionDeadlineAt?: number
      readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
      readonly sessionIncompleteSymbols?: readonly string[]
      readonly xenonFilledSymbols?: readonly string[]
      readonly xenonWindowFills?: readonly {
        readonly cycleId: string
        readonly symbol: string
        readonly authorityGenerationHash: string
        readonly protectionIntentIds: readonly string[]
      }[]
    } = {},
  ) => {
    let snapshotIndex = 0
    const { candidateStore, batchStore } = makeStoreServices(
      options.xenonWindowFills === undefined ? undefined : { xenonWindowFills: options.xenonWindowFills },
    )
    const flags = options.featureFlags ?? OBSERVED_ON_FLAGS
    const nowMs = Date.parse(scenario.observedAt)
    const exit = await Effect.runPromise(
      TestClock.setTime(nowMs).pipe(
        Effect.andThen(
          evaluateJevObservationFromSnapshot(
            {
              cycleId: scenario.draft.identity.cycleId,
              authorityGenerationHash: 'b'.repeat(64),
              protocol: scenario.protocol,
              portfolio: scenario.portfolio,
              xenonHistory: scenario.xenonHistory,
              ...(options.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
            },
            scenario.snapshot.manifest.rangeEndAt,
            Effect.gen(function* () {
              snapshotIndex += 1
              const chosen = snapshotIndex === 1 ? scenario : (options.reloadedScenario ?? scenario)
              yield* TestClock.setTime(Date.parse(chosen.observedAt))
              return chosen.snapshot
            }),
            JevBatchPlanVersion.V8,
            {
              sessionContext: {
                calendar: scenario.snapshot.manifest.calendar,
                sessionDate: scenario.snapshot.manifest.sessionDate,
              },
              featureFlags: flags,
              ...(options.sessionClosedRoundTrips === undefined
                ? {}
                : { sessionClosedRoundTrips: options.sessionClosedRoundTrips }),
              ...(options.sessionIncompleteSymbols === undefined
                ? {}
                : { sessionIncompleteSymbols: options.sessionIncompleteSymbols }),
              ...(options.admissionDeadlineAt === undefined
                ? {}
                : { admissionDeadlineAt: options.admissionDeadlineAt }),
            },
            (symbols) =>
              Effect.sync(() => {
                eligibilityCalls.push([...symbols])
                const source = options.reloadedScenario ?? scenario
                const facts =
                  options.eligibilityOverride !== undefined
                    ? options.eligibilityOverride(symbols)
                    : Object.fromEntries(
                        Object.entries(source.equityShortEligibility).filter(([sym]) => symbols.includes(sym)),
                      )
                return facts
              }),
          ),
        ),
        Effect.result,
        Effect.provideService(CandidateObservationStore, candidateStore),
        Effect.provideService(JevBatchStore, batchStore),
        Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => Effect.die('No raw provider call') })),
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.succeed(null),
          recordAll: () => Effect.die('unexpected JevEvaluationStore.recordAll'),
          abandon: () => Effect.die('unexpected JevEvaluationStore.abandon'),
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
        Effect.provide(NodeServices.layer),
      ),
    )
    return exit
  }

  return {
    run,
    observations,
    batches,
    get latestRangeEndAt() {
      return latestRangeEndAt
    },
    get beginCalls() {
      return beginCalls
    },
    get eligibilityCalls() {
      return eligibilityCalls
    },
    get providerCalls() {
      return providerCalls
    },
    get committedPlan() {
      return committedPlan
    },
    get committedObservation() {
      return committedObservation
    },
    get committedResult() {
      return committedResult
    },
  }
}

const wideQuote = (close: number, quote: RawFixtureQuote, halfSpreadBps: number, size = 500): RawFixtureQuote => {
  const half = (close * halfSpreadBps) / 10_000
  return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: size, askSize: size }
}

const makeF3RetFor = (symbol: string): number => {
  if (symbol === 'AAPL') return 80
  if (symbol === 'AMZN') return 70
  if (symbol === 'MSFT') return -80
  if (symbol === 'GOOGL') return -70
  return 0
}

describe('opening precommit snapshot selection', () => {
  test('F1 waits on wide and thin opening megacap quotes, commits once on qualifying META quote, replays identically, and guards window', async () => {
    const harness = makeDurableHarness()

    // 09:32:01: all 7 megacaps have half-spread > 1.5bp (2.2bp)
    const wide = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.2) : q,
    })
    const r1 = await harness.run(wide)
    expect(r1._tag).toBe('Failure')
    if (r1._tag === 'Failure') {
      expect(r1.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
      if (r1.failure._tag === 'JevAwaitingEvidence') {
        expect(r1.failure.availableAt).toBeUndefined()
      }
    }
    expect(harness.beginCalls).toBe(0)
    expect(harness.eligibilityCalls).toHaveLength(0)
    expect(harness.providerCalls).toBe(0)
    expect(harness.latestRangeEndAt).toBeNull()

    // 09:32:05: META tightens to 1.1bp half-spread but displayed TOB < $10,000 (50 shares @ ~$100 = $5,000)
    const thin = makeOpeningScenario({
      minute: 1,
      offsetMs: 5_000,
      quoteFor: (sym, close, q) => {
        if (sym === 'META') return wideQuote(close, q, 1.1, 50)
        return portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.2) : q
      },
    })
    const r2 = await harness.run(thin)
    expect(r2._tag).toBe('Failure')
    if (r2._tag === 'Failure') {
      expect(r2.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(harness.beginCalls).toBe(0)
    expect(harness.providerCalls).toBe(0)

    // 09:32:14: META arrives fresh with 1.1bp half-spread and $25,000 TOB (250 shares @ ~$100)
    const qualifying = makeOpeningScenario({
      minute: 1,
      offsetMs: 14_000,
      quoteFor: (sym, close, q) => {
        if (sym === 'META') return wideQuote(close, q, 1.1, 250)
        return portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.2) : q
      },
    })
    const r3 = await harness.run(qualifying)
    expect(r3._tag).toBe('Success')
    expect(harness.beginCalls).toBe(1)
    expect(harness.eligibilityCalls.flat()).toContain('META')
    expect(harness.providerCalls).toBeGreaterThan(0)
    const committedObs = harness.committedObservation!
    const committedPlan = harness.committedPlan!
    const committedResult = harness.committedResult!
    const requested = committedPlan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(requested).toContain('META')
    expect(Result.getOrThrow(reproduceJevCandidateObservation(structuredClone(committedObs))).contentHash).toBe(
      committedPlan.observationHash,
    )
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatch(structuredClone(committedObs), structuredClone(committedPlan), {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ).batchId,
    ).toBe(committedPlan.batchId)
    if (r3._tag === 'Success' && r3.success.preparation !== undefined) {
      const ev = Result.getOrThrow(
        prepareJevDecisionEvidence(r3.success.preparation, committedResult, r3.success.evidence.decidedAt),
      )
      const target = Result.getOrThrow(decideJevEntry(ev, { featureFlags: OBSERVED_ON_FLAGS }))
      expect(target.selectedSymbols.length).toBeGreaterThanOrEqual(0)
    }

    // 09:32:20: same window already committed -> JevAwaitingFreshWindow at 09:33:01
    const duplicate = makeOpeningScenario({ minute: 1, offsetMs: 20_000 })
    const r4 = await harness.run(duplicate)
    expect(r4._tag).toBe('Failure')
    if (r4._tag === 'Failure') {
      expect(r4.failure).toMatchObject({ _tag: 'JevAwaitingFreshWindow' })
    }
    expect(harness.beginCalls).toBe(1)
  })

  test('Stage 2 waits when fleeting megacap hedge vanishes during eligibility RTT and swaps live observed peer when META tightens', async () => {
    const harness = makeDurableHarness()

    const initialAapl = makeOpeningScenario({
      minute: 1,
      offsetMs: 8_000,
      quoteFor: (sym, close, q) => {
        if (sym === 'AAPL') return wideQuote(close, q, 1.0, 500)
        return portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q
      },
    })
    const reloadedAllWide = makeOpeningScenario({
      minute: 1,
      offsetMs: 8_150,
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
    })

    const vanish = await harness.run(initialAapl, { reloadedScenario: reloadedAllWide })
    expect(vanish._tag).toBe('Failure')
    if (vanish._tag === 'Failure') {
      expect(vanish.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(harness.beginCalls).toBe(0)
    expect(harness.providerCalls).toBe(0)

    // Peer swap: initial has AAPL tight; eligibility preloads all 7 MEGACAP_TECH incl. META; reloaded has AAPL wide & META tight
    const reloadedMetaSwap = makeOpeningScenario({
      minute: 1,
      offsetMs: 12_000,
      quoteFor: (sym, close, q) => {
        if (sym === 'META') return wideQuote(close, q, 1.0, 500)
        return portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q
      },
    })
    const swapped = await harness.run(initialAapl, { reloadedScenario: reloadedMetaSwap })
    expect(swapped._tag).toBe('Success')
    expect(harness.beginCalls).toBe(1)
    const lastEligibility = harness.eligibilityCalls.at(-1) ?? []
    for (const sym of MEGACAP_SYMBOLS) expect(lastEligibility).toContain(sym)
    const requested = harness
      .committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(requested).toContain('META')
  })

  test('waits on unpaired F1 orphan hedge and unpaired F3_W1A without burning paid Jev calls', async () => {
    const f1Harness = makeDurableHarness()
    const f1Orphan = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      quoteFor: (sym, close, q) =>
        // > 12.5bp half-spread (28bp total) exceeds both semi (1.25bp) and ETF (25bp total) observed liquidity caps
        DIR_SYMBOLS.includes(sym as (typeof DIR_SYMBOLS)[number]) ? wideQuote(close, q, 14.0) : q,
    })
    const f1Wait = await f1Harness.run(f1Orphan)
    expect(f1Wait._tag).toBe('Failure')
    if (f1Wait._tag === 'Failure') {
      expect(f1Wait.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(f1Harness.beginCalls).toBe(0)
    expect(f1Harness.providerCalls).toBe(0)

    const f1Recovered = makeOpeningScenario({ minute: 1, offsetMs: 10_000 })
    const f1Ok = await f1Harness.run(f1Recovered)
    expect(f1Ok._tag).toBe('Success')
    expect(f1Harness.beginCalls).toBe(1)

    // F3_W1A: flat macro (no F1 trigger), LONG leaders tight/deep on ask, all bids thin (< $10,000 TOB) so shortElig is empty
    const f3Harness = makeDurableHarness()
    const f3Unpaired = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      retFor: makeF3RetFor,
      quoteFor: (_sym, _close, q) => ({ ...q, bidSize: 50, askSize: 500 }),
    })
    const f3Wait = await f3Harness.run(f3Unpaired)
    expect(f3Wait._tag).toBe('Failure')
    if (f3Wait._tag === 'Failure') {
      expect(f3Wait.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(f3Harness.beginCalls).toBe(0)
    expect(f3Harness.providerCalls).toBe(0)

    const f3Recovered = makeOpeningScenario({ minute: 1, offsetMs: 11_000, retFor: makeF3RetFor })
    const f3Ok = await f3Harness.run(f3Recovered)
    expect(f3Ok._tag).toBe('Success')
    expect(f3Harness.beginCalls).toBe(1)
  })

  test('grace minute partial fill (dirHeld && !hedgeHeld) waits for qualifying megacap hedge without burning minute 2', async () => {
    const harness = makeDurableHarness()
    const windowFills = [
      {
        cycleId: 'other-cycle-id',
        symbol: 'NVDA',
        authorityGenerationHash: 'b'.repeat(64),
        protectionIntentIds: ['1'.padStart(64, '0')],
      },
    ]
    const wideGrace = makeOpeningScenario({
      minute: 2,
      offsetMs: 1_000,
      heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
      xenonFilledSymbols: ['NVDA'],
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
    })
    const rWait = await harness.run(wideGrace, { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills })
    expect(rWait._tag).toBe('Failure')
    if (rWait._tag === 'Failure') {
      expect(rWait.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(harness.beginCalls).toBe(0)
    expect(harness.providerCalls).toBe(0)

    const tightenedGrace = makeOpeningScenario({
      minute: 2,
      offsetMs: 18_000,
      heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
      xenonFilledSymbols: ['NVDA'],
      quoteFor: (sym, close, q) => {
        if (sym === 'MSFT') return wideQuote(close, q, 1.0, 500)
        return portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q
      },
    })
    const rOk = await harness.run(tightenedGrace, { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills })
    expect(rOk._tag).toBe('Success')
    expect(harness.beginCalls).toBe(1)
    expect(
      harness
        .committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
        .map((c) => c.symbol),
    ).toEqual(['MSFT'])

    // Adverse drift exceeding XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS (25bp) on minute 2 is never chased
    const chaseHarness = makeDurableHarness()
    const driftedGrace = makeOpeningScenario({
      minute: 2,
      offsetMs: 5_000,
      heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
      xenonFilledSymbols: ['NVDA'],
      quoteFor: (sym, close, q) => {
        if (sym === 'MSFT') return wideQuote(close * 0.996, q, 1.0, 500)
        return portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q
      },
      tradePriceFor: (sym, close) => (sym === 'MSFT' ? close * 0.996 : close),
    })
    const rChase = await chaseHarness.run(driftedGrace, {
      xenonFilledSymbols: ['NVDA'],
      xenonWindowFills: windowFills,
    })
    expect(rChase._tag).toBe('Success')
    if (rChase._tag === 'Success' && rChase.success.preparation !== undefined) {
      const ev = Result.getOrThrow(
        prepareJevDecisionEvidence(
          rChase.success.preparation,
          chaseHarness.committedResult!,
          rChase.success.evidence.decidedAt,
        ),
      )
      const target = Result.getOrThrow(decideJevEntry(ev, { featureFlags: OBSERVED_ON_FLAGS }))
      expect(target.selectedSymbols).toEqual([])
    } else {
      throw new Error('Expected drifted grace batch preparation for anti-chase verification')
    }
  })

  test('classifies freshness and not-ready exclusions on missing megacaps and rejects stale/future/1.51bp quotes', async () => {
    const hFresh = makeDurableHarness()
    const freshnessExcluded = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      excludeSymbols: Object.fromEntries(
        MEGACAP_SYMBOLS.map((sym) => [sym, { reason: 'freshness' as const, message: 'stale quote' }]),
      ),
    })
    const rFresh = await hFresh.run(freshnessExcluded)
    expect(rFresh._tag).toBe('Failure')
    if (rFresh._tag === 'Failure') {
      expect(rFresh.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.SnapshotStale,
      })
      if (rFresh.failure._tag === 'JevAwaitingEvidence') expect(rFresh.failure.availableAt).toBeUndefined()
    }
    expect(hFresh.beginCalls).toBe(0)

    const hNotReady = makeDurableHarness()
    const notReadyExcluded = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      excludeSymbols: Object.fromEntries(
        MEGACAP_SYMBOLS.map((sym) => [sym, { reason: 'not-ready' as const, message: 'missing quote' }]),
      ),
    })
    const rNotReady = await hNotReady.run(notReadyExcluded)
    expect(rNotReady._tag).toBe('Failure')
    if (rNotReady._tag === 'Failure') {
      expect(rNotReady.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.SnapshotUnavailable,
      })
      if (rNotReady.failure._tag === 'JevAwaitingEvidence') expect(rNotReady.failure.availableAt).toBeUndefined()
    }
    expect(hNotReady.beginCalls).toBe(0)

    // Adverse spread 1.51bp -> never admitted
    const hSpread = makeDurableHarness()
    const slightlyWide = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 1.51) : q,
    })
    expect((await hSpread.run(slightlyWide))._tag).toBe('Failure')
    expect(hSpread.beginCalls).toBe(0)

    // Stale quote (>10s) -> never admitted
    const hStaleQuote = makeDurableHarness()
    const staleMegacaps = makeOpeningScenario({
      minute: 1,
      offsetMs: 15_000,
      quoteEventAtFor: (sym, obsAt) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH'
          ? utcInstantFromEpochMillis(Date.parse(obsAt) - 10_001)
          : obsAt,
    })
    expect((await hStaleQuote.run(staleMegacaps))._tag).toBe('Failure')
    expect(hStaleQuote.beginCalls).toBe(0)

    // Future-dated quote -> never admitted
    const hFutureQuote = makeDurableHarness()
    const futureMegacaps = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      quoteEventAtFor: (sym, obsAt) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH'
          ? utcInstantFromEpochMillis(Date.parse(obsAt) + 500)
          : obsAt,
    })
    expect((await hFutureQuote.run(futureMegacaps))._tag).toBe('Failure')
    expect(hFutureQuote.beginCalls).toBe(0)
  })

  test('restart preserves uncommitted waiting window, commits once after recovery, and rejects duplicate window', async () => {
    // Shared durable store state across independent Worker A, Worker B, Worker C runs
    let durableLatestRangeEndAt: string | null = null
    let durableBatchCount = 0
    let durableProviderCalls = 0
    const runWorker = async (scenario: ReturnType<typeof makeOpeningScenario>) => {
      let snapshotIndex = 0
      const nowMs = Date.parse(scenario.observedAt)
      return Effect.runPromise(
        TestClock.setTime(nowMs).pipe(
          Effect.andThen(
            evaluateJevObservationFromSnapshot(
              {
                cycleId: scenario.draft.identity.cycleId,
                authorityGenerationHash: 'b'.repeat(64),
                protocol: scenario.protocol,
                portfolio: scenario.portfolio,
                xenonHistory: scenario.xenonHistory,
              },
              scenario.snapshot.manifest.rangeEndAt,
              Effect.sync(() => {
                snapshotIndex += 1
                return scenario.snapshot
              }),
              JevBatchPlanVersion.V8,
              {
                sessionContext: {
                  calendar: scenario.snapshot.manifest.calendar,
                  sessionDate: scenario.snapshot.manifest.sessionDate,
                },
                featureFlags: OBSERVED_ON_FLAGS,
              },
              (symbols) =>
                Effect.succeed(
                  Object.fromEntries(
                    Object.entries(scenario.equityShortEligibility).filter(([sym]) => symbols.includes(sym)),
                  ),
                ),
            ),
          ),
          Effect.result,
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('Batch store owns observation persistence'),
            latestJevWindowEnd: () => Effect.succeed(Option.fromNullishOr(durableLatestRangeEndAt)),
            readXenonWindow: () => Effect.succeed(null),
          }),
          Effect.provideService(JevBatchStore, {
            read: () => Effect.succeed(null),
            pending: () => Effect.succeed([]),
            finish: () => Effect.die('no pending'),
            complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
            begin: (batch: PreparedJevBatch) =>
              Effect.sync(() => {
                durableBatchCount += 1
                durableLatestRangeEndAt = batch.source.verified.snapshot.manifest.rangeEndAt
                const result = Result.getOrThrow(
                  makeJevBatchResult(batch.plan, {
                    schemaVersion: 'bayn.jev-batch-result.v1',
                    batchId: batch.plan.batchId,
                    completedAt: batch.plan.observedAt,
                    candidates: batch.plan.candidates.map((c) => {
                      if (c.status === JevCandidatePlanStatus.Excluded) {
                        return { symbol: c.symbol, status: JevCandidateResultStatus.Excluded }
                      }
                      durableProviderCalls += 1
                      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(c.request.request))
                      const v59Req = built.jevRequest
                      const response = makeV59Response(v59Req)
                      const handoffMaterial = {
                        schemaVersion: 'bayn.entry-handoff.v6' as const,
                        requestId: c.request.requestId,
                        inputHash: c.request.requestHash,
                        visualRequestHash: built.chartHash,
                        recordedAt: batch.plan.observedAt,
                        disposition: {
                          status: 'READY' as const,
                          jevRequest: v59Req,
                          jevRequestHash: built.jevRequestHash,
                        },
                      }
                      const handoff = {
                        ...handoffMaterial,
                        handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
                      }
                      const jev = {
                        status: 'RECEIVED' as const,
                        inference: {
                          requestHash: built.jevRequestHash,
                          responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                          startedAt: batch.plan.observedAt,
                          completedAt: batch.plan.observedAt,
                          response,
                        },
                      }
                      const receipt = Result.getOrThrow(
                        makeJevEvaluationReceipt(c.request, {
                          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
                          requestId: c.request.requestId,
                          startedAt: batch.plan.observedAt,
                          completedAt: batch.plan.observedAt,
                          outcome: {
                            status: JevOutcome.Completed,
                            completion: { handoff, completedAt: batch.plan.observedAt, jev },
                          },
                        }),
                      )
                      return {
                        symbol: c.symbol,
                        status: JevCandidateResultStatus.Resolved,
                        requestId: c.request.requestId,
                        receipt,
                        resolution: Result.getOrThrow(
                          makeJevResolution(c.request, receipt, {
                            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
                            requestId: c.request.requestId,
                            status: JevResolutionStatus.Recorded,
                            receiptHash: receipt.receiptHash,
                          }),
                        ),
                      }
                    }),
                  }),
                )
                return { plan: batch.plan, result, dispatches: [] }
              }),
          }),
          Effect.provideService(
            JevClient,
            entryProviderFixture({ evaluate: () => Effect.die('No raw provider call') }),
          ),
          Effect.provideService(JevEvaluationStore, {
            read: () => Effect.succeed(null),
            recordAll: () => Effect.die('unexpected JevEvaluationStore.recordAll'),
            abandon: () => Effect.die('unexpected JevEvaluationStore.abandon'),
          }),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
          Effect.provide(NodeServices.layer),
        ),
      )
    }

    // Worker A waits on wide 09:32:01 snapshot -> 0 durable rows
    const workerA = await runWorker(
      makeOpeningScenario({
        minute: 1,
        offsetMs: 1_000,
        quoteFor: (sym, close, q) =>
          portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
      }),
    )
    expect(workerA._tag).toBe('Failure')
    expect(durableBatchCount).toBe(0)
    expect(durableLatestRangeEndAt).toBeNull()
    expect(durableProviderCalls).toBe(0)

    // Worker B starts fresh after restart -> eligible 09:32:12 snapshot commits once
    const workerB = await runWorker(makeOpeningScenario({ minute: 1, offsetMs: 12_000 }))
    expect(workerB._tag).toBe('Success')
    expect(durableBatchCount).toBe(1)
    expect(durableLatestRangeEndAt as string | null).toBe(xenonTestSession.at(2, 0))
    const callsAfterB = durableProviderCalls
    expect(callsAfterB).toBeGreaterThan(0)

    // Worker C starts fresh after restart -> 09:32:20 sees committed 09:32:00 window and stops
    const workerC = await runWorker(makeOpeningScenario({ minute: 1, offsetMs: 20_000 }))
    expect(workerC._tag).toBe('Failure')
    if (workerC._tag === 'Failure') {
      expect(workerC.failure).toMatchObject({ _tag: 'JevAwaitingFreshWindow' })
    }
    expect(durableBatchCount).toBe(1)
    expect(durableProviderCalls).toBe(callsAfterB)
  })

  test('timely no-trade commits immediately on non-signal, minute 3 flat, and structurally blocked hedge; defers unpairable orphan', async () => {
    // Non-signal bars: drop bar 0 for 12 symbols so okCount (5) < 6 -> planner emits [] without F1 or F3_W1A
    const hNoSignal = makeDurableHarness()
    const noSignal = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      retFor: () => 0,
      dropBar0Symbols: [...ALL_SEMI_SYMBOLS, 'AAPL', 'AMZN', 'GOOGL', 'META'],
    })
    expect((await hNoSignal.run(noSignal))._tag).toBe('Success')
    expect(hNoSignal.beginCalls).toBe(1)
    expect(hNoSignal.providerCalls).toBe(0)

    // Minute 3 flat (lastTick)
    const hLastTick = makeDurableHarness()
    const lastTickWide = makeOpeningScenario({
      minute: 3,
      offsetMs: 1_000,
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
    })
    expect((await hLastTick.run(lastTickWide))._tag).toBe('Success')
    expect(hLastTick.beginCalls).toBe(1)
    expect(hLastTick.providerCalls).toBe(0)

    // All megacaps missing opening history
    const hNoHist = makeDurableHarness()
    const noMegaHist = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      missingOpeningHistorySymbols: MEGACAP_SYMBOLS,
    })
    expect((await hNoHist.run(noMegaHist))._tag).toBe('Success')
    expect(hNoHist.beginCalls).toBe(1)
    expect(hNoHist.providerCalls).toBe(0)

    // All megacaps in post-stop cooldown for SHORT
    const hCooldown = makeDurableHarness()
    const cooledMega = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      sessionStoppedSides: MEGACAP_SYMBOLS.map((symbol) => ({
        symbol,
        side: 'SHORT' as const,
        stoppedAt: xenonTestSession.at(1, 0),
      })),
    })
    expect((await hCooldown.run(cooledMega))._tag).toBe('Success')
    expect(hCooldown.beginCalls).toBe(1)
    expect(hCooldown.providerCalls).toBe(0)

    // Account shorting disabled after eligibility load
    const hNoShort = makeDurableHarness()
    const shortDisabled = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      mutateShortEligibility: (base) =>
        Object.fromEntries(Object.entries(base).map(([sym, entry]) => [sym, { ...entry, shortingEnabled: false }])),
    })
    expect((await hNoShort.run(shortDisabled))._tag).toBe('Success')
    expect(hNoShort.beginCalls).toBe(1)
    expect(hNoShort.providerCalls).toBe(0)

    // Unattributed held position with empty xenonFilledSymbols commits timely no-trade immediately
    const hUnattributed = makeDurableHarness()
    const unattributedHeld = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      heldPositions: [{ symbol: 'AAPL', side: 'LONG' }],
      xenonFilledSymbols: [],
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
    })
    expect((await hUnattributed.run(unattributedHeld))._tag).toBe('Success')
    expect(hUnattributed.beginCalls).toBe(1)
    expect(hUnattributed.providerCalls).toBe(0)

    // Hedge eligible, ALL directional legs permanently missing opening history -> no standalone hedge submitted or billed
    const hOrphanPerm = makeDurableHarness()
    const orphanPerm = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      missingOpeningHistorySymbols: [...ALL_SEMI_SYMBOLS, 'QQQ', 'IWM'],
    })
    const rOrphan = await hOrphanPerm.run(orphanPerm)
    expect(hOrphanPerm.providerCalls).toBe(0)
    if (rOrphan._tag === 'Success') {
      // With #17864 pair invariants in signals.ts, orphan hedge is suppressed at the planner and commits 0-candidate no-trade.
      expect(hOrphanPerm.beginCalls).toBe(1)
      expect(
        hOrphanPerm.committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested),
      ).toEqual([])
      const followUp = await hOrphanPerm.run(
        makeOpeningScenario({
          minute: 1,
          offsetMs: 20_000,
          missingOpeningHistorySymbols: [...ALL_SEMI_SYMBOLS, 'QQQ', 'IWM'],
        }),
      )
      expect(followUp._tag).toBe('Failure')
      if (followUp._tag === 'Failure') {
        expect(followUp.failure).toMatchObject({
          _tag: 'JevAwaitingFreshWindow',
          availableAt: xenonTestSession.at(3, 1_000),
        })
      }
      expect(hOrphanPerm.beginCalls).toBe(1)
      expect(hOrphanPerm.providerCalls).toBe(0)
    } else {
      // Pre-#17864 planner still emits the orphan hedge; precommit defers to the next window without billing or committing it.
      expect(rOrphan.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: xenonTestSession.at(3, 1_000),
      })
      expect(hOrphanPerm.beginCalls).toBe(0)
    }

    // All megacaps blocked by shared session reentry gate -> commits timely no-trade immediately even with wide quotes
    const hReentryBlocked = makeDurableHarness()
    const reentryBlocked = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
    })
    const blockedTrips: readonly SessionClosedRoundTrip[] = MEGACAP_SYMBOLS.map((symbol) => ({
      symbol,
      side: 'SHORT',
      netPnlMicros: '-1000000',
      closedAt: xenonTestSession.at(1, 0),
    }))
    const rReentryBlocked = await hReentryBlocked.run(reentryBlocked, { sessionClosedRoundTrips: blockedTrips })
    expect(rReentryBlocked._tag).toBe('Success')
    expect(hReentryBlocked.beginCalls).toBe(1)
    expect(hReentryBlocked.providerCalls).toBe(0)

    // F3_W1A permanently blocked SHORT side -> commits timely no-trade immediately
    const hF3ShortBlocked = makeDurableHarness()
    const f3ShortBlocked = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      retFor: makeF3RetFor,
      quoteFor: (_sym, _close, q) => ({ ...q, bidSize: 50, askSize: 500 }),
      sessionStoppedSides: [...MEGACAP_SYMBOLS, ...ALL_SEMI_SYMBOLS].toSorted().map((symbol) => ({
        symbol,
        side: 'SHORT' as const,
        stoppedAt: xenonTestSession.at(1, 0),
      })),
    })
    expect((await hF3ShortBlocked.run(f3ShortBlocked))._tag).toBe('Success')
    expect(hF3ShortBlocked.beginCalls).toBe(1)
    expect(hF3ShortBlocked.providerCalls).toBe(0)

    // Lease tail -> existing DecisionPending handoff
    const hLeaseTail = makeDurableHarness()
    const validScenario = makeOpeningScenario({ minute: 1, offsetMs: 1_000 })
    const rLease = await hLeaseTail.run(validScenario, {
      admissionDeadlineAt: Date.parse(validScenario.observedAt) + 5_000,
    })
    expect(rLease._tag).toBe('Failure')
    if (rLease._tag === 'Failure') {
      expect(rLease.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.DecisionPending,
      })
    }
    expect(hLeaseTail.beginCalls).toBe(0)
  })

  test('controller wakes immediately on precommit waits, V59 remains isolated, and observed-off peer preload respects static caps', async () => {
    const scenario = makeOpeningScenario({
      minute: 1,
      offsetMs: 1_000,
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
    })
    const completedAt = scenario.observedAt
    const expiresAt = utcInstantFromEpochMillis(Date.parse(completedAt) + 59_000)
    const schedule = Result.getOrThrow(
      executionControllerSuccessorSchedule(
        {},
        {
          completedAt,
          outcome: { _tag: ExecutionControllerOutcome.Waiting, nextWakeAt: expiresAt },
          observation: {
            result: 'SUCCESS',
            observedAt: completedAt,
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            readiness: {
              reason: DecisionReadinessReason.NoEligibleCandidate,
              message: 'Opening F1 waiting for eligible megacap hedge quote',
            },
          },
        },
      ),
    )
    expect(schedule.marketEligibleAt).toBeUndefined()
    const state: ExecutionControllerState = {
      schemaVersion: 1,
      active: true,
      epoch: 1,
      planHash: 'a'.repeat(64),
      sourceRevision: 'b'.repeat(40),
      initialSequence: 0,
      nextSequence: 1,
      ...schedule,
    }
    expect(decideSharedMarketDataWake(state, Date.parse(completedAt) + 1_000)).toEqual({ _tag: 'Forward' })

    const deadline = executionAdvanceDeadline(
      {
        observation: {
          result: 'SUCCESS',
          observedAt: completedAt,
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          readiness: {
            reason: DecisionReadinessReason.NoEligibleCandidate,
            message: 'Opening F1 waiting for eligible megacap hedge quote',
          },
        },
        result: {
          outcome: 'RECOVERED',
          action: 'WAITING',
          observedAt: completedAt,
          cycle: {
            ...scenario.draft,
            state: CycleState.Active,
            bindings: {},
            stateVersion: 1,
            createdAt: completedAt,
            updatedAt: completedAt,
          } as AutonomousCycle,
          readiness: {
            reason: DecisionReadinessReason.NoEligibleCandidate,
            message: 'Opening F1 waiting for eligible megacap hedge quote',
          },
        },
      },
      completedAt,
      { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 300_000 },
    )
    expect(deadline?.reason).toBe(ExecutionDeadlineReason.Expiry)

    // V59 isolation: V59 still commits immediately without waiting on V60 precommit gate
    const v59Harness = makeDurableHarness()
    const v59Wide = makeOpeningScenario({
      protocolDocument: candidateJevProtocolV59Document,
      minute: 1,
      offsetMs: 1_000,
      quoteFor: (sym, close, q) =>
        portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q,
    })
    const v59Res = await v59Harness.run(v59Wide, { featureFlags: OBSERVED_OFF_FLAGS })
    expect(v59Res._tag).toBe('Success')
    expect(v59Harness.beginCalls).toBe(1)

    // Recovery driver retains preflight on uncommitted NoEligibleCandidate (entryAbstention === undefined)
    const fixture = await executionLifecycleFixture()
    let stored = decodeFixtureCycle({
      ...cycle,
      createdAt: evaluatedAt,
      updatedAt: evaluatedAt,
      bindings: {},
    })
    let reconciliations = 0
    let isCurrentCalls = 0
    const services = makeExactReconciliationServices(Authority.Execution)
    const executionStore: typeof services.executionStore = {
      ...services.executionStore,
      reconcile: (input, snapshot) => {
        reconciliations += 1
        return services.executionStore.reconcile(input, snapshot)
      },
    }
    const brokerRead = reconciliationProjectionFixture(
      { ...services.brokerRead },
      Effect.sync(() => {
        isCurrentCalls += 1
        return true
      }),
    )
    const providePass = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        withFixtureIntentStore(noProtection),
        withExecutionStores(executionStore),
        Effect.provideService(
          CycleStore,
          cycleStoreFixture({
            readOldestUnfinished: () => Effect.succeed(Option.some(stored)),
            readAuthoritySlot: () => Effect.succeed(Option.some(stored)),
            readDecisionDocument: () => Effect.succeed(Option.none()),
            acquire: (draft, acquiredAt) =>
              Effect.sync(() => {
                stored = decodeFixtureCycle({
                  ...draft,
                  state: CycleState.Active,
                  bindings: {},
                  stateVersion: 1,
                  createdAt: acquiredAt,
                  updatedAt: acquiredAt,
                })
                return { cycle: stored, created: true }
              }),
            activate: (_cycleId, activatedAt) =>
              Effect.sync(() => {
                stored = decodeFixtureCycle({
                  ...stored,
                  state: CycleState.Active,
                  stateVersion: stored.stateVersion + 1,
                  updatedAt: activatedAt,
                })
                return { cycle: stored, changed: true }
              }),
            block: (_cycleId, reason, blockedAt) =>
              Effect.sync(() => {
                stored = decodeFixtureCycle({
                  ...stored,
                  state: CycleState.Blocked,
                  terminalReason: reason,
                  stateVersion: stored.stateVersion + 1,
                  updatedAt: blockedAt,
                  terminalAt: blockedAt,
                })
                return { cycle: stored, changed: true }
              }),
          }),
        ),
        Effect.provideService(BrokerRead, brokerRead),
        Effect.provideService(WriterFence, services.writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      )
    const driver = await Effect.runPromise(
      TestClock.setTime(Date.parse(evaluatedAt)).pipe(
        Effect.andThen(
          fixtureRecoveryDriver(fixture, (_cycle, reconcile) =>
            reconcile.pipe(
              Effect.orDie,
              Effect.andThen(
                Effect.fail(
                  new CycleDecisionBuildError({
                    failure: 'not-ready',
                    message: 'opening precommit wait',
                    readiness: {
                      reason: DecisionReadinessReason.NoEligibleCandidate,
                      message: 'opening precommit wait',
                    },
                  }),
                ),
              ),
            ),
          ),
        ),
        providePass,
      ),
    )
    await Effect.runPromise(
      TestClock.setTime(Date.parse(evaluatedAt)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* driver.advance
            yield* TestClock.adjust('1 second')
            yield* driver.advance
          }),
        ),
        providePass,
      ),
    )
    expect(reconciliations).toBe(1)
    expect(isCurrentCalls).toBe(1)

    // Post-commit NoEligibleCandidate (entryAbstention !== undefined) clears preflight cache
    const native = nativeJevFixture()
    const entryAbstention = Result.getOrThrow(decideJevEntry(nativeJevDecisionEvidence(native)))
    let abstentionReconciliations = 0
    let abstentionIsCurrentCalls = 0
    const abstentionServices = makeExactReconciliationServices(Authority.Execution)
    const abstentionExecutionStore: typeof abstentionServices.executionStore = {
      ...abstentionServices.executionStore,
      reconcile: (input, snapshot) => {
        abstentionReconciliations += 1
        return abstentionServices.executionStore.reconcile(input, snapshot)
      },
    }
    const abstentionBrokerRead = reconciliationProjectionFixture(
      { ...abstentionServices.brokerRead },
      Effect.sync(() => {
        abstentionIsCurrentCalls += 1
        return true
      }),
    )
    let abstentionStored = decodeFixtureCycle({
      ...cycle,
      createdAt: evaluatedAt,
      updatedAt: evaluatedAt,
      bindings: {},
    })
    const provideAbstentionPass = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        withFixtureIntentStore(noProtection),
        withExecutionStores(abstentionExecutionStore),
        Effect.provideService(
          CycleStore,
          cycleStoreFixture({
            readOldestUnfinished: () => Effect.succeed(Option.some(abstentionStored)),
            readAuthoritySlot: () => Effect.succeed(Option.some(abstentionStored)),
            readDecisionDocument: () => Effect.succeed(Option.none()),
            acquire: (draft, acquiredAt) =>
              Effect.sync(() => {
                abstentionStored = decodeFixtureCycle({
                  ...draft,
                  state: CycleState.Active,
                  bindings: {},
                  stateVersion: 1,
                  createdAt: acquiredAt,
                  updatedAt: acquiredAt,
                })
                return { cycle: abstentionStored, created: true }
              }),
            activate: (_cycleId, activatedAt) =>
              Effect.sync(() => {
                abstentionStored = decodeFixtureCycle({
                  ...abstentionStored,
                  state: CycleState.Active,
                  stateVersion: abstentionStored.stateVersion + 1,
                  updatedAt: activatedAt,
                })
                return { cycle: abstentionStored, changed: true }
              }),
            block: (_cycleId, reason, blockedAt) =>
              Effect.sync(() => {
                abstentionStored = decodeFixtureCycle({
                  ...abstentionStored,
                  state: CycleState.Blocked,
                  terminalReason: reason,
                  stateVersion: abstentionStored.stateVersion + 1,
                  updatedAt: blockedAt,
                  terminalAt: blockedAt,
                })
                return { cycle: abstentionStored, changed: true }
              }),
          }),
        ),
        Effect.provideService(BrokerRead, abstentionBrokerRead),
        Effect.provideService(WriterFence, abstentionServices.writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      )
    const abstentionDriver = await Effect.runPromise(
      TestClock.setTime(Date.parse(evaluatedAt)).pipe(
        Effect.andThen(
          fixtureRecoveryDriver(fixture, (_cycle, reconcile) =>
            reconcile.pipe(
              Effect.orDie,
              Effect.andThen(
                Effect.fail(
                  new CycleDecisionBuildError({
                    failure: 'not-ready',
                    message: 'post-commit abstention',
                    entryAbstention,
                    readiness: {
                      reason: DecisionReadinessReason.NoEligibleCandidate,
                      message: 'post-commit abstention',
                    },
                  }),
                ),
              ),
            ),
          ),
        ),
        provideAbstentionPass,
      ),
    )
    await Effect.runPromise(
      TestClock.setTime(Date.parse(evaluatedAt)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* abstentionDriver.advance
            yield* TestClock.adjust('1 second')
            yield* abstentionDriver.advance
          }),
        ),
        provideAbstentionPass,
      ),
    )
    expect(abstentionReconciliations).toBe(2)
    expect(abstentionIsCurrentCalls).toBe(0)
  })

  test('F3_W1A grace minute partial fill waits for eligible SHORT quote and commits completing leg', async () => {
    const harness = makeDurableHarness()
    const windowFills = [
      {
        cycleId: 'other-cycle-id',
        symbol: 'AAPL',
        authorityGenerationHash: 'b'.repeat(64),
        protectionIntentIds: ['1'.padStart(64, '0')],
      },
    ]
    const thinBids = makeOpeningScenario({
      minute: 2,
      offsetMs: 1_000,
      retFor: makeF3RetFor,
      heldPositions: [{ symbol: 'AAPL', side: 'LONG' }],
      xenonFilledSymbols: ['AAPL'],
      quoteFor: (_sym, _close, q) => ({ ...q, bidSize: 50, askSize: 500 }),
    })
    const rWait = await harness.run(thinBids, { xenonFilledSymbols: ['AAPL'], xenonWindowFills: windowFills })
    expect(rWait._tag).toBe('Failure')
    if (rWait._tag === 'Failure') {
      expect(rWait.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
      if (rWait.failure._tag === 'JevAwaitingEvidence') {
        expect(rWait.failure.availableAt).toBeUndefined()
      }
    }
    expect(harness.beginCalls).toBe(0)
    expect(harness.providerCalls).toBe(0)

    const deepened = makeOpeningScenario({
      minute: 2,
      offsetMs: 15_000,
      retFor: makeF3RetFor,
      heldPositions: [{ symbol: 'AAPL', side: 'LONG' }],
      xenonFilledSymbols: ['AAPL'],
    })
    const rOk = await harness.run(deepened, { xenonFilledSymbols: ['AAPL'], xenonWindowFills: windowFills })
    expect(rOk._tag).toBe('Success')
    expect(harness.beginCalls).toBe(1)
    const requested = harness
      .committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(requested.length).toBeGreaterThanOrEqual(1)
    expect(requested).not.toContain('AAPL')
  })

  test('opening precommit coordinates reentry history, partial short eligibility, and pinned F1 grace completion', async () => {
    const megacapQuoteFor = (tightenMega?: string) => (sym: string, close: number, q: RawFixtureQuote) => {
      if (sym === tightenMega) return wideQuote(close, q, 1.0)
      return portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH' ? wideQuote(close, q, 2.5) : q
    }

    const hIncomplete = makeDurableHarness()
    const rIncomplete = await hIncomplete.run(makeOpeningScenario({ minute: 1, quoteFor: megacapQuoteFor() }), {
      sessionIncompleteSymbols: [...MEGACAP_SYMBOLS].sort(),
    })
    expect(rIncomplete._tag).toBe('Success')
    expect(hIncomplete.beginCalls).toBe(1)
    expect(hIncomplete.providerCalls).toBe(0)
    expect(hIncomplete.committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual(
      [],
    )

    const hPartial = makeDurableHarness()
    const rPartial = await hPartial.run(
      makeOpeningScenario({
        minute: 1,
        mutateShortEligibility: (base) =>
          Object.fromEntries(
            Object.entries(base)
              .filter(([sym]) => sym !== 'MSFT')
              .map(([sym, rec]) =>
                portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH'
                  ? [sym, { ...rec, shortable: false, easyToBorrow: false }]
                  : [sym, rec],
              ),
          ),
      }),
    )
    expect(rPartial._tag).toBe('Failure')
    if (rPartial._tag === 'Failure') {
      expect(rPartial.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(hPartial.beginCalls).toBe(0)
    expect(hPartial.providerCalls).toBe(0)

    const hAllDenied = makeDurableHarness()
    const rAllDenied = await hAllDenied.run(
      makeOpeningScenario({
        minute: 1,
        mutateShortEligibility: (base) =>
          Object.fromEntries(
            Object.entries(base).map(([sym, rec]) =>
              portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH'
                ? [sym, { ...rec, shortable: false, easyToBorrow: false }]
                : [sym, rec],
            ),
          ),
      }),
    )
    expect(rAllDenied._tag).toBe('Success')
    expect(hAllDenied.beginCalls).toBe(1)
    expect(hAllDenied.providerCalls).toBe(0)
    expect(hAllDenied.committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual(
      [],
    )

    const windowFills = [
      {
        cycleId: 'other-cycle-id',
        symbol: 'NVDA',
        authorityGenerationHash: 'b'.repeat(64),
        protectionIntentIds: ['1'.padStart(64, '0')],
      },
    ]
    const hPinWide = makeDurableHarness()
    const rPinWide = await hPinWide.run(
      makeOpeningScenario({
        minute: 2,
        quoteFor: megacapQuoteFor(),
        heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
        xenonFilledSymbols: ['NVDA'],
      }),
      { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills },
    )
    expect(rPinWide._tag).toBe('Failure')
    if (rPinWide._tag === 'Failure') {
      expect(rPinWide.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(hPinWide.beginCalls).toBe(0)
    expect(hPinWide.providerCalls).toBe(0)

    const hPinMissingBorrow = makeDurableHarness()
    const rPinMissingBorrow = await hPinMissingBorrow.run(
      makeOpeningScenario({
        minute: 2,
        quoteFor: megacapQuoteFor('MSFT'),
        heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
        xenonFilledSymbols: ['NVDA'],
        mutateShortEligibility: (base) => {
          const copy = { ...base }
          delete copy['MSFT']
          return copy
        },
      }),
      { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills },
    )
    expect(rPinMissingBorrow._tag).toBe('Failure')
    if (rPinMissingBorrow._tag === 'Failure') {
      expect(rPinMissingBorrow.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(hPinMissingBorrow.beginCalls).toBe(0)
    expect(hPinMissingBorrow.providerCalls).toBe(0)

    const hPinOk = makeDurableHarness()
    const rPinOk = await hPinOk.run(
      makeOpeningScenario({
        minute: 2,
        quoteFor: megacapQuoteFor('MSFT'),
        heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
        xenonFilledSymbols: ['NVDA'],
      }),
      { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills },
    )
    expect(rPinOk._tag).toBe('Success')
    expect(hPinOk.beginCalls).toBe(1)
    expect(
      hPinOk
        .committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
        .map((c) => c.symbol),
    ).toEqual(['MSFT'])

    const hPinBlocked = makeDurableHarness()
    const rPinBlocked = await hPinBlocked.run(
      makeOpeningScenario({
        minute: 2,
        quoteFor: megacapQuoteFor('MSFT'),
        heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
        xenonFilledSymbols: ['NVDA'],
      }),
      {
        xenonFilledSymbols: ['NVDA'],
        xenonWindowFills: windowFills,
        sessionIncompleteSymbols: [...MEGACAP_SYMBOLS].sort(),
      },
    )
    expect(rPinBlocked._tag).toBe('Success')
    expect(hPinBlocked.beginCalls).toBe(1)
    expect(hPinBlocked.providerCalls).toBe(0)
    expect(hPinBlocked.committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual(
      [],
    )
  })
})
