import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { Authority, KillState } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { BaynFeatureFlagsLive } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { XenonHistorySource } from '../market-data/intraday/xenon-history'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from '../observe-composition/decision-builder/entry-observation'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeRegisteredJevExecutionDecisionDocument } from '../shadow-decision-contract'
import { strictParseOptions } from '../schemas'
import { makeJevStrategyRuntime } from '../strategy'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus } from './batch'
import { JevBatchStore, type JevBatchEvidence } from './batch-evaluation'
import { JevClientLive } from './client'
import { decideJevEntry, JevEntryTargetSchema, prepareJevDecisionEvidence } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore } from './evaluation'
import { JevInferenceWorkStore } from './inference-work'
import { ownJevObservation, restoreJevObservation } from './observation'
import { jevSignalWindowEndMs } from './observation-query'
import { candidateJevProtocolV60Document } from './protocol'
import {
  compileJevEntry,
  evaluateJevObservationFromSnapshot,
  JevAwaitingEvidence,
  jevObservedP2BasisQuery,
  jevPricingQuery,
} from './runtime'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_ON_FLAGS,
  TRIPLE_RISK_FLAGS,
  type ScaleFixtureOptions,
} from './xenon-risk.test-support'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

const FLIPT_BASE_URL = 'http://flipt.test:8013'

const makeFliptLayer = (flags: { readonly xenonTripleRisk?: boolean; readonly xenonObservedRanking?: boolean } = {}) =>
  BaynFeatureFlagsLive(
    {
      enabled: true,
      url: FLIPT_BASE_URL,
      timeoutMs: 250,
      namespaceKey: 'default',
      entityId: 'bayn',
      cacheTtlMs: 0,
    },
    async (_input, init) => {
      const body = JSON.parse(String(init.body)) as { readonly flagKey: string }
      const enabled =
        body.flagKey === 'bayn_xenon_triple_risk_enabled'
          ? Boolean(flags.xenonTripleRisk)
          : body.flagKey === 'bayn_xenon_observed_ranking_enabled'
            ? Boolean(flags.xenonObservedRanking)
            : false
      return new Response(
        JSON.stringify({
          enabled,
          flagKey: body.flagKey,
          reason: 'DEFAULT_EVALUATION_REASON',
          requestId: 'req-fixture',
          timestamp: '2026-12-29T14:32:01.000Z',
          segmentKeys: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
  )

const makeCustomSnapshot = (
  fixture: ReturnType<typeof makeScaleFixture>,
  input: {
    readonly symbols: readonly string[]
    readonly pricingAt: string
    readonly bidPrice: number
    readonly askPrice: number
    readonly tradePrice?: number
    readonly trades?: readonly (typeof fixture.snapshot.trades)[number][]
    readonly bidSize?: number
    readonly askSize?: number
  },
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(
      fixture.draft,
      fixture.protocol,
      fixture.calendar,
      input.pricingAt,
      input.symbols,
      IntradaySnapshotPurpose.EntryPricing,
    ),
  )
  const endMs = Date.parse(pricingQuery.rangeEndAt)
  const quotes = input.symbols.map((symbol) => {
    const quote = fixture.snapshot.latestQuotes[symbol]!
    const eventAt = new Date(endMs).toISOString()
    return {
      ...quote,
      eventAt,
      ingestedAt: eventAt,
      bidPrice: input.bidPrice,
      askPrice: input.askPrice,
      bidSize: input.bidSize ?? 5_000,
      askSize: input.askSize ?? 5_000,
    }
  })
  const trades =
    input.trades !== undefined
      ? [...input.trades]
      : input.symbols.flatMap((symbol) => {
          const trade = fixture.snapshot.trades.find((entry) => entry.symbol === symbol)!
          const px = input.tradePrice ?? (input.bidPrice + input.askPrice) / 2
          const print = (offset: number, relativeMs: number) => {
            const eventAt = new Date(endMs + relativeMs).toISOString()
            return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
          }
          return [print(1, -2_000), print(2, 100)]
        })
  return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
}

const makeCustomBasisSnapshot = (
  fixture: ReturnType<typeof makeScaleFixture>,
  input: {
    readonly targetSymbol: string
    readonly pricingAt: string
    readonly bidPrice: number
    readonly askPrice: number
    readonly tradePrice?: number
    readonly bidSize?: number
    readonly askSize?: number
  },
) => {
  const basisQuery = Result.getOrThrow(
    jevObservedP2BasisQuery(fixture.draft, fixture.protocol, fixture.calendar, input.pricingAt),
  )
  const endMs = Date.parse(basisQuery.rangeEndAt)
  const basisSymbols = basisQuery.symbols ?? basisQuery.universe
  const quotes = basisSymbols.map((symbol) => {
    const quote = fixture.snapshot.latestQuotes[symbol]!
    const eventAt = new Date(endMs).toISOString()
    if (symbol === input.targetSymbol) {
      return {
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: input.bidPrice,
        askPrice: input.askPrice,
        bidSize: input.bidSize ?? 5_000,
        askSize: input.askSize ?? 5_000,
      }
    }
    return {
      ...quote,
      eventAt,
      ingestedAt: eventAt,
    }
  })
  let tradeOffset = 1
  const trades = basisSymbols.flatMap((symbol) => {
    const trade = fixture.snapshot.trades.find((entry) => entry.symbol === symbol)!
    const quote = fixture.snapshot.latestQuotes[symbol]!
    const px =
      symbol === input.targetSymbol
        ? (input.tradePrice ?? (input.bidPrice + input.askPrice) / 2)
        : (trade.price ?? (quote.bidPrice + quote.askPrice) / 2)
    const print = (relativeMs: number) => {
      const eventAt = new Date(endMs + relativeMs).toISOString()
      return { ...trade, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
    }
    return [print(-2_000), print(100)]
  })
  return streamingFixtureFromRaw({ bars: [], quotes, trades }, basisQuery).snapshot
}

const makeRebuildFixture = async (
  baseOptions: ScaleFixtureOptions,
  options: {
    readonly featureFlags: BaynFeatureFlags
    readonly pickSymbol?: (order: {
      readonly symbol: string
      readonly tag: string
      readonly side: 'LONG' | 'SHORT'
    }) => boolean
    readonly patchRaw?: (
      raw: {
        readonly bars: ReturnType<typeof makeScaleFixture>['snapshot']['bars']
        readonly quotes: ReturnType<typeof makeScaleFixture>['snapshot']['quotes']
        readonly trades: ReturnType<typeof makeScaleFixture>['snapshot']['trades']
      },
      symbol: string,
      fixture: ReturnType<typeof makeScaleFixture>,
    ) => {
      readonly bars?: ReturnType<typeof makeScaleFixture>['snapshot']['bars']
      readonly quotes?: ReturnType<typeof makeScaleFixture>['snapshot']['quotes']
      readonly trades?: ReturnType<typeof makeScaleFixture>['snapshot']['trades']
    }
  },
) => {
  const base = makeScaleFixture(baseOptions)
  const plan = Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(base.owned.verified, { graceMinutes: 2, featureFlags: options.featureFlags }),
  )
  const enterOrders = plan.fullOriginatingOrders.filter((order) => order.action === 'ENTER')
  const picked = options.pickSymbol ? enterOrders.find(options.pickSymbol) : enterOrders[0]
  if (picked === undefined) throw new Error('Expected matching Xenon ENTER order')
  const targetSymbol = picked.symbol
  const patched = options.patchRaw
    ? options.patchRaw(
        { bars: base.snapshot.bars, quotes: base.snapshot.quotes, trades: base.snapshot.trades },
        targetSymbol,
        base,
      )
    : {}
  const { makeJevObservation } = await import('./observation')
  const { nativeJevMarketInputs } = await import('./native.test-support')
  const { JevPurpose } = await import('./portfolio')
  const { v59SessionFixture } = await import('./v59-xenon-cutover.test-support')
  const { query } = nativeJevMarketInputs(JevPurpose.Entry, base.observedAt, candidateJevProtocolV60Document)
  const { snapshot } = streamingFixtureFromRaw(
    {
      bars: patched.bars ?? base.snapshot.bars,
      quotes: patched.quotes ?? base.snapshot.quotes,
      trades: patched.trades ?? base.snapshot.trades,
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    base.portfolio.brokerState.account.accountId,
    base.observedAt,
    base.openMs,
    baseOptions.shortAllowed ?? true,
    baseOptions.trending ?? true,
  )
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: base.draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio: base.portfolio,
      protocol: base.protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(baseOptions.xenonFilledSymbols === undefined || baseOptions.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...baseOptions.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  const fixture = {
    ...base,
    snapshot,
    observation,
    owned,
  }
  const vetoOthers = new Set(enterOrders.map((order) => order.symbol).filter((sym) => sym !== targetSymbol))
  const batch = await buildBatchResultForFixture(fixture, options.featureFlags, { vetoSymbols: vetoOthers })
  const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
  const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: options.featureFlags }))
  if (target.selectedSymbols.join(',') !== targetSymbol) {
    throw new Error(
      `Expected selected [${targetSymbol}], got [${target.selectedSymbols.join(',')}] (rejections: ${JSON.stringify(target.entryPlanRejections)}, called: ${JSON.stringify(batch.calledSymbols)})`,
    )
  }
  return { fixture, targetSymbol, target, batch }
}

const makeLateScaleFixture = async (minute: number, offsetInsideMinuteMs: number, shortAllowed = false) => {
  const base = makeScaleFixture({ minute, shortAllowed })
  const lateObservedAt = utcInstantFromEpochMillis(base.openMs + (minute + 1) * 60_000 + offsetInsideMinuteMs)
  const { makeJevObservation } = await import('./observation')
  const { nativeJevMarketInputs } = await import('./native.test-support')
  const { JevPurpose } = await import('./portfolio')
  const { v59SessionFixture } = await import('./v59-xenon-cutover.test-support')
  const { query } = nativeJevMarketInputs(JevPurpose.Entry, lateObservedAt, candidateJevProtocolV60Document)
  const quoteEventAt = utcInstantFromEpochMillis(Date.parse(lateObservedAt) - 1_000)
  const quotes = base.snapshot.quotes.map((quote) => ({
    ...quote,
    eventAt: quoteEventAt,
    ingestedAt: quoteEventAt,
  }))
  const trades = base.snapshot.trades.map((trade) => ({
    ...trade,
    eventAt: quoteEventAt,
    ingestedAt: quoteEventAt,
  }))
  const { snapshot } = streamingFixtureFromRaw({ bars: base.snapshot.bars, quotes, trades }, query)
  const baseBroker = base.portfolio.brokerState
  const brokerBase = {
    ...baseBroker,
    account: { ...baseBroker.account, observedAt: lateObservedAt },
    positionsObservedAt: lateObservedAt,
    ordersObservedAt: lateObservedAt,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerBase))
  const brokerState = {
    ...brokerBase,
    reconciliation: {
      ...brokerBase.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: lateObservedAt,
    },
  }
  const { decodeJevPortfolio } = await import('./portfolio')
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState, concurrentDisjointPositions: true }),
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    brokerState.account.accountId,
    lateObservedAt,
    base.openMs,
    shortAllowed,
    true,
  )
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: base.draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol: base.protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { ...base, observedAt: lateObservedAt, portfolio, snapshot, observation, owned }
}

const makeReconciliationForFixture = (
  fixture: ReturnType<typeof makeScaleFixture>,
  at: string,
): ReconciliationPassResult => {
  const { brokerState } = fixture.portfolio
  const updatedBrokerStateBase = {
    ...brokerState,
    account: { ...brokerState.account, observedAt: at },
    positionsObservedAt: at,
    ordersObservedAt: at,
  }
  const updatedHash = Result.getOrThrow(reconciledStateHash(updatedBrokerStateBase))
  const updatedBrokerState = {
    ...updatedBrokerStateBase,
    reconciliation: {
      ...updatedBrokerStateBase.reconciliation,
      expectedHash: updatedHash,
      observedHash: updatedHash,
      reconciledAt: at,
    },
  }
  return {
    brokerState: updatedBrokerState,
    report: {
      reconciliation: updatedBrokerState.reconciliation,
      metrics: {
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact: true,
        discrepancyCount: 0,
      },
    },
    riskContext: {
      tradingDate: fixture.sessionDate,
      authority: {
        schemaVersion: legacyAuthorityStateSchemaVersion,
        generationHash: 'b'.repeat(64),
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: at,
      },
      authorityObservedAt: at,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: brokerState.account.equityMicros,
      peakEquityMicros: brokerState.account.equityMicros,
    },
  }
}

describe('V60 signal-clock execution handoff', () => {
  describe('Fix 1: cross-minute V60 resumed inference and pricing-clock rollover', () => {
    test('past-grace cross-minute resume skips stale m=62 batch and evaluates fresh m=63 window with zero provider calls', async () => {
      const m62 = await makeLateScaleFixture(62, 56_000, false)
      const m62Batch = await buildBatchResultForFixture(m62, OBSERVED_ON_FLAGS)
      const restored = Result.getOrThrow(restoreJevObservation(JSON.parse(JSON.stringify(m62.observation.payload))))
      const retained: JevBatchEvidence = {
        plan: JSON.parse(JSON.stringify(m62Batch.plan)),
        result: JSON.parse(JSON.stringify(m62Batch.batchResult)),
      }
      // Advance wall clock past open + 64m + 1s so currentRangeEndAt is open + 64m (minute 63, past grace +2)
      // while the m=62 batch is STILL unexpired (expiresAt = open + 64m + 6s).
      const m63NowMs = m62.openMs + 64 * 60_000 + 2_000
      const m63NowAt = utcInstantFromEpochMillis(m63NowMs)
      expect(m63NowMs).toBeLessThan(Date.parse(retained.plan.expiresAt))
      const m63 = makeScaleFixture({ minute: 63, shortAllowed: false })
      const m63RangeEndAt = m63.snapshot.manifest.rangeEndAt
      expect(m62.snapshot.manifest.rangeEndAt < m63RangeEndAt).toBe(true)

      let beginCalled = 0
      let httpCalls = 0
      let snapshotLoads = 0
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(m63NowMs)
          return yield* evaluateJevObservationFromSnapshot(
            {
              cycleId: m62.draft.identity.cycleId,
              authorityGenerationHash: 'b'.repeat(64),
              protocol: m62.protocol,
              portfolio: m63.portfolio,
              xenonHistory: m63.observation.payload.xenonHistory!,
              equityShortEligibility: m63.observation.payload.equityShortEligibility!,
            },
            m63RangeEndAt,
            Effect.sync(() => {
              snapshotLoads += 1
              return m63.snapshot
            }),
            JevBatchPlanVersion.V8,
            {
              admissionDeadlineAt: m63NowMs + 60_000,
              sessionContext: { calendar: m63.calendar, sessionDate: m63.sessionDate },
              featureFlags: OBSERVED_ON_FLAGS,
            },
          )
        }).pipe(
          Effect.result,
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([]),
              entryInferenceFixtureLayer,
              Layer.succeed(CandidateObservationStore, {
                record: () => Effect.void,
                latestJevWindowEnd: () => Effect.succeed(Option.none()),
              }),
              Layer.succeed(JevEvaluationStore, {
                read: () => Effect.succeed(null),
                abandon: () => Effect.die('unused'),
                recordAll: () => Effect.succeed(new Map()),
              }),
              Layer.succeed(JevBatchStore, {
                read: (batchId) => Effect.succeed(batchId === retained.plan.batchId ? retained : null),
                pending: () => Effect.succeed([]),
                begin: (batch) =>
                  Effect.sync(() => {
                    beginCalled += 1
                    const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
                    expect(requested).toHaveLength(0)
                    return {
                      plan: batch.plan,
                      result: {
                        schemaVersion: 'bayn.jev-batch-result.v1' as const,
                        batchId: batch.plan.batchId,
                        completedAt: m63NowAt,
                        candidates: batch.plan.candidates.map((c) => ({
                          status: JevCandidateResultStatus.Excluded,
                          symbol: c.symbol,
                        })),
                        resultHash: Result.getOrThrow(
                          canonicalHashV1Result({
                            schemaVersion: 'bayn.jev-batch-result.v1',
                            batchId: batch.plan.batchId,
                            completedAt: m63NowAt,
                            candidates: batch.plan.candidates.map((c) => ({
                              status: JevCandidateResultStatus.Excluded,
                              symbol: c.symbol,
                            })),
                          }),
                        ),
                      },
                      dispatches: [],
                    }
                  }),
                finish: () => Effect.die('unused'),
                complete: () => Effect.die('unused'),
              }),
              Layer.succeed(JevInferenceWorkStore, {
                pending: () => Effect.succeed([]),
                settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
                read: () => Effect.succeed(null),
                claim: () => Effect.die('unused'),
                resume: () => Effect.succeed({ batchId: retained.plan.batchId, loadSource: Effect.succeed(restored) }),
              }),
              JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => {
                      httpCalls += 1
                      return Effect.die('provider must not be called on m=63 past grace')
                    }),
                  ),
                ),
              ),
            ),
          ),
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(snapshotLoads).toBe(1)
      expect(beginCalled).toBe(1)
      expect(httpCalls).toBe(0)
      if (Result.isSuccess(result)) {
        expect(result.success.snapshot.manifest.rangeEndAt).toBe(m63RangeEndAt)
      }
    })

    test('originating-to-grace cross-minute resume skips stale m=60 batch so reversed m=61 bar is evaluated', async () => {
      const m60 = await makeLateScaleFixture(60, 56_000, false)
      const m60Batch = await buildBatchResultForFixture(m60, OBSERVED_ON_FLAGS)
      const restored = Result.getOrThrow(restoreJevObservation(JSON.parse(JSON.stringify(m60.observation.payload))))
      const retained: JevBatchEvidence = {
        plan: JSON.parse(JSON.stringify(m60Batch.plan)),
        result: JSON.parse(JSON.stringify(m60Batch.batchResult)),
      }
      // Clock crossed into grace minute 61 where every bar reversed down to 99.80 (-20bp vs origin-30=100.00)
      // while the m=60 batch is STILL unexpired (expiresAt = open + 62m + 6s).
      const m61NowMs = m60.openMs + 62 * 60_000 + 2_000
      const m61NowAt = utcInstantFromEpochMillis(m61NowMs)
      expect(m61NowMs).toBeLessThan(Date.parse(retained.plan.expiresAt))
      const m61Base = makeScaleFixture({ minute: 61, shortAllowed: false })
      const m61RangeEndAt = m61Base.snapshot.manifest.rangeEndAt
      const m61Bars = m61Base.snapshot.bars.map((bar) =>
        Date.parse(bar.eventAt) === m61Base.openMs + 61 * 60_000 ? { ...bar, close: 99.8, low: 99.75 } : bar,
      )
      const { manifest } = m61Base.snapshot
      const m61Snapshot = streamingFixtureFromRaw(
        { bars: m61Bars, quotes: m61Base.snapshot.quotes, trades: m61Base.snapshot.trades },
        {
          sessionDate: m61Base.sessionDate,
          calendar: m61Base.calendar,
          observedAt: m61Base.observedAt,
          rangeStartAt: manifest.rangeStartAt,
          rangeEndAt: m61RangeEndAt,
          universeId: manifest.universeId,
          universeSymbolHash: manifest.universeSymbolHash,
          universe: manifest.universe,
          symbols: manifest.symbols,
          ...(manifest.candidateSymbols === undefined ? {} : { candidateSymbols: manifest.candidateSymbols }),
          ...(manifest.candidateEvidencePolicy === undefined
            ? {}
            : { candidateEvidencePolicy: manifest.candidateEvidencePolicy }),
          ...(manifest.benchmarkSymbols === undefined ? {} : { benchmarkSymbols: manifest.benchmarkSymbols }),
          ...(manifest.benchmarkEvidencePolicy === undefined
            ? {}
            : { benchmarkEvidencePolicy: manifest.benchmarkEvidencePolicy }),
          feed: manifest.feed,
          delayClass: manifest.delayClass,
          sourceTopics: manifest.sourceTopics,
          maximumQuoteAgeMs: manifest.maximumQuoteAgeMs,
          minimumWatermarkLagMs: manifest.minimumWatermarkLagMs,
        },
      ).snapshot

      let snapshotLoads = 0
      let requestedOnFresh = -1
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(m61NowMs)
          return yield* evaluateJevObservationFromSnapshot(
            {
              cycleId: m60.draft.identity.cycleId,
              authorityGenerationHash: 'b'.repeat(64),
              protocol: m60.protocol,
              portfolio: m61Base.portfolio,
              xenonHistory: m61Base.observation.payload.xenonHistory!,
              equityShortEligibility: m61Base.observation.payload.equityShortEligibility!,
            },
            m61RangeEndAt,
            Effect.sync(() => {
              snapshotLoads += 1
              return m61Snapshot
            }),
            JevBatchPlanVersion.V8,
            {
              admissionDeadlineAt: m61NowMs + 60_000,
              sessionContext: { calendar: m61Base.calendar, sessionDate: m61Base.sessionDate },
              featureFlags: OBSERVED_ON_FLAGS,
            },
          )
        }).pipe(
          Effect.result,
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([]),
              entryInferenceFixtureLayer,
              Layer.succeed(CandidateObservationStore, {
                record: () => Effect.void,
                latestJevWindowEnd: () => Effect.succeed(Option.none()),
              }),
              Layer.succeed(JevEvaluationStore, {
                read: () => Effect.succeed(null),
                abandon: () => Effect.die('unused'),
                recordAll: () => Effect.succeed(new Map()),
              }),
              Layer.succeed(JevBatchStore, {
                read: (batchId) => Effect.succeed(batchId === retained.plan.batchId ? retained : null),
                pending: () => Effect.succeed([]),
                begin: (batch) =>
                  Effect.sync(() => {
                    requestedOnFresh = batch.plan.candidates.filter(
                      (c) => c.status === JevCandidatePlanStatus.Requested,
                    ).length
                    const candidates = batch.plan.candidates.map((c) => ({
                      status: JevCandidateResultStatus.Excluded as const,
                      symbol: c.symbol,
                    }))
                    const material = {
                      schemaVersion: 'bayn.jev-batch-result.v1' as const,
                      batchId: batch.plan.batchId,
                      completedAt: m61NowAt,
                      candidates,
                    }
                    return {
                      plan: batch.plan,
                      result: { ...material, resultHash: Result.getOrThrow(canonicalHashV1Result(material)) },
                      dispatches: [],
                    }
                  }),
                finish: () => Effect.die('unused'),
                complete: () => Effect.die('unused'),
              }),
              Layer.succeed(JevInferenceWorkStore, {
                pending: () => Effect.succeed([]),
                settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
                read: () => Effect.succeed(null),
                claim: () => Effect.die('unused'),
                resume: () => Effect.succeed({ batchId: retained.plan.batchId, loadSource: Effect.succeed(restored) }),
              }),
              JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die('unused')),
                  ),
                ),
              ),
            ),
          ),
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(snapshotLoads).toBe(1)
      expect(requestedOnFresh).toBe(0)
    })

    test('same-minute resume (including :00.500Z before 1s watermark), short deadline, and tampered protocolHash controls', async () => {
      const m62 = await makeLateScaleFixture(62, 56_000, false)
      const m62Batch = await buildBatchResultForFixture(m62, OBSERVED_ON_FLAGS)
      const restored = Result.getOrThrow(restoreJevObservation(JSON.parse(JSON.stringify(m62.observation.payload))))
      const retained: JevBatchEvidence = {
        plan: JSON.parse(JSON.stringify(m62Batch.plan)),
        result: JSON.parse(JSON.stringify(m62Batch.batchResult)),
      }
      // At open + 64m + 500ms, jevSignalWindowEndMs subtracts 1s -> still open + 63m (same minute as m62!)
      // and batch expiresAt = open + 64m + 6s is still unexpired.
      const watermarkPendingMs = m62.openMs + 64 * 60_000 + 500
      expect(watermarkPendingMs).toBeLessThan(Date.parse(retained.plan.expiresAt))
      expect(jevSignalWindowEndMs(watermarkPendingMs, m62.protocol)).toBe(Date.parse(m62.snapshot.manifest.rangeEndAt))

      const runResume = async (input: {
        readonly nowMs: number
        readonly rangeEndAt: string
        readonly admissionDeadlineAt: number
        readonly savedEvidence: JevBatchEvidence
      }) => {
        let snapshotLoads = 0
        const exit = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(input.nowMs)
            return yield* evaluateJevObservationFromSnapshot(
              {
                cycleId: m62.draft.identity.cycleId,
                authorityGenerationHash: 'b'.repeat(64),
                protocol: m62.protocol,
                portfolio: m62.portfolio,
                xenonHistory: m62.observation.payload.xenonHistory!,
                equityShortEligibility: m62.observation.payload.equityShortEligibility!,
              },
              input.rangeEndAt,
              Effect.sync(() => {
                snapshotLoads += 1
                return m62.snapshot
              }),
              JevBatchPlanVersion.V8,
              {
                admissionDeadlineAt: input.admissionDeadlineAt,
                sessionContext: { calendar: m62.calendar, sessionDate: m62.sessionDate },
                featureFlags: OBSERVED_ON_FLAGS,
              },
            )
          }).pipe(
            Effect.result,
            Effect.provide(
              Layer.mergeAll(
                Logger.layer([]),
                entryInferenceFixtureLayer,
                Layer.succeed(CandidateObservationStore, {
                  record: () => Effect.void,
                  latestJevWindowEnd: () => Effect.succeed(Option.none()),
                }),
                Layer.succeed(JevEvaluationStore, {
                  read: () => Effect.succeed(null),
                  abandon: () => Effect.die('unused'),
                  recordAll: () => Effect.succeed(new Map()),
                }),
                Layer.succeed(JevBatchStore, {
                  read: (batchId) =>
                    Effect.succeed(batchId === input.savedEvidence.plan.batchId ? input.savedEvidence : null),
                  pending: () => Effect.succeed([]),
                  begin: () => Effect.die('must not begin a new batch'),
                  finish: () => Effect.die('unused'),
                  complete: () => Effect.die('unused'),
                }),
                Layer.succeed(JevInferenceWorkStore, {
                  pending: () => Effect.succeed([]),
                  settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
                  read: () => Effect.succeed(null),
                  claim: () => Effect.die('unused'),
                  resume: () =>
                    Effect.succeed({ batchId: input.savedEvidence.plan.batchId, loadSource: Effect.succeed(restored) }),
                }),
                JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
                  Layer.provide(
                    Layer.succeed(
                      HttpClient.HttpClient,
                      HttpClient.make(() => Effect.die('unused')),
                    ),
                  ),
                ),
              ),
            ),
            Effect.provide(TestClock.layer()),
          ),
        )
        return { exit, snapshotLoads }
      }

      // Control A: :00.500Z before 1s watermark still resumes cleanly without reloading snapshot.
      const sameMinute = await runResume({
        nowMs: watermarkPendingMs,
        rangeEndAt: utcInstantFromEpochMillis(jevSignalWindowEndMs(watermarkPendingMs, m62.protocol)),
        admissionDeadlineAt: watermarkPendingMs + 60_000,
        savedEvidence: retained,
      })
      expect(sameMinute.snapshotLoads).toBe(0)
      expect(Result.isSuccess(sameMinute.exit)).toBe(true)

      // Control B: cross-minute resume with insufficient admission deadline returns DecisionPending at deadline.
      const crossMs = m62.openMs + 64 * 60_000 + 2_000
      const shortDeadline = crossMs + 5_000
      const shortLease = await runResume({
        nowMs: crossMs,
        rangeEndAt: utcInstantFromEpochMillis(m62.openMs + 64 * 60_000),
        admissionDeadlineAt: shortDeadline,
        savedEvidence: retained,
      })
      expect(shortLease.snapshotLoads).toBe(0)
      expect(Result.isFailure(shortLease.exit)).toBe(true)
      if (Result.isFailure(shortLease.exit)) {
        expect(shortLease.exit.failure).toBeInstanceOf(JevAwaitingEvidence)
        expect(shortLease.exit.failure).toMatchObject({
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: utcInstantFromEpochMillis(shortDeadline),
        })
      }

      // Control C: tampered protocolHash on cross-minute resume fails closed with InferenceExpired.
      const tampered: JevBatchEvidence = {
        plan: { ...retained.plan, protocolHash: '0'.repeat(64) },
        result: retained.result,
      }
      const badHash = await runResume({
        nowMs: crossMs,
        rangeEndAt: utcInstantFromEpochMillis(m62.openMs + 64 * 60_000),
        admissionDeadlineAt: crossMs + 60_000,
        savedEvidence: tampered,
      })
      expect(badHash.snapshotLoads).toBe(0)
      expect(Result.isFailure(badHash.exit)).toBe(true)
      if (Result.isFailure(badHash.exit)) {
        expect(badHash.exit.failure).toMatchObject({
          readiness: DecisionReadinessReason.InferenceExpired,
        })
      }
    })

    test.each(['pricingAt', 'evaluatedAt'] as const)(
      'compileObserveStrategyDecision rejects rollover past next completed minute at %s',
      async (rolloverPoint) => {
        const m62 = await makeLateScaleFixture(62, 56_000, false)
        const strategy = makeJevStrategyRuntime(m62.protocol, provenance)
        const accountId = m62.portfolio.brokerState.account.accountId
        const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
        const cycle = { ...makeInitialCycle(m62.draft, m62.observedAt), state: CycleState.Active }
        const startMs = Date.parse(m62.observedAt)
        const m62Batch = await buildBatchResultForFixture(m62, OBSERVED_ON_FLAGS)
        const target = Result.getOrThrow(
          decideJevEntry(
            Result.getOrThrow(prepareJevDecisionEvidence(m62Batch.prepared, m62Batch.batchResult, m62Batch.decidedAt)),
            { featureFlags: OBSERVED_ON_FLAGS },
          ),
        )
        // Cross the open + 64m + 1s signal-minute watermark while sourceExpiresAt (open + 64m + 6s) is still future!
        const rolloverMs = m62.openMs + 64 * 60_000 + 1_500
        expect(rolloverMs).toBeLessThan(Date.parse(m62Batch.plan.expiresAt))
        const startAt = m62.observedAt
        const input = {
          authorityGenerationHash: 'b'.repeat(64),
          cycle,
          executionModel: m62.protocol.executionModel,
          policy,
          strategy,
          reconcile: Effect.succeed(makeReconciliationForFixture(m62, startAt)),
          reconcileForPricing: () =>
            Effect.gen(function* () {
              if (rolloverPoint === 'pricingAt') {
                yield* TestClock.setTime(rolloverMs)
              }
              const nowMs = yield* Clock.currentTimeMillis
              return {
                reconciliation: makeReconciliationForFixture(m62, utcInstantFromEpochMillis(nowMs)),
                freshUntil: nowMs + 30_000,
              }
            }),
          intradayMarketData: {
            check: Effect.void,
            loadSnapshot: (query: IntradaySnapshotQuery) =>
              Effect.gen(function* () {
                if (query.purpose === IntradaySnapshotPurpose.EntryPricing && rolloverPoint === 'evaluatedAt') {
                  yield* TestClock.setTime(rolloverMs)
                }
                const nowMs = yield* Clock.currentTimeMillis
                if (query.purpose === IntradaySnapshotPurpose.EntryBasis) {
                  return m62.makeBasisSnapshot(query.observedAt, {
                    quoteFor: () => ({ eventAt: query.observedAt, ingestedAt: query.observedAt }),
                  })
                }
                return m62.makePricingSnapshot(query.symbols ?? query.universe, utcInstantFromEpochMillis(nowMs))
              }),
            verifyReference: () => Effect.die('unused'),
          },
        }
        const calendarObs = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(m62.calendar)
        const baseBrokerReads = shortEntryBrokerReads(
          makeReconciliationForFixture(m62, startAt).brokerState.account,
          startAt,
        )
        const brokerReadService = {
          ...baseBrokerReads,
          marketCalendar: (query: Parameters<BrokerRead['Service']['marketCalendar']>[0]) =>
            Effect.succeed({
              value: calendarObs,
              evidence: {
                requestId: 'cal-fixture',
                status: 200,
                contentHash: 'f'.repeat(64),
                observedAt: startAt,
                query,
              },
            }),
        } as unknown as BrokerRead['Service']

        const result = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(startMs)
            const prep = yield* Effect.fromResult(prepareObserveDecisionReads(input))
            const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
            const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
            return yield* compileObserveStrategyDecision(
              input,
              read.facts,
              sessionBinding,
              Authority.Execution,
              read.portfolio,
              () => Effect.succeed({ snapshot: m62.snapshot, decision: target }),
            )
          }).pipe(
            Effect.result,
            Effect.provide(
              Layer.mergeAll(
                Logger.layer([]),
                entryInferenceFixtureLayer,
                makeFliptLayer({ xenonObservedRanking: true }),
                Layer.succeed(BrokerRead, brokerReadService),
                Layer.succeed(XenonHistorySource, {
                  load: () => Effect.succeed(m62.observation.payload.xenonHistory!),
                }),
                Layer.succeed(CandidateObservationStore, {
                  record: () => Effect.void,
                  latestJevWindowEnd: () => Effect.succeed(Option.none()),
                }),
                Layer.succeed(JevEvaluationStore, {
                  read: () => Effect.succeed(null),
                  abandon: () => Effect.die('unused'),
                  recordAll: () => Effect.succeed(new Map()),
                }),
                Layer.succeed(JevBatchStore, {
                  read: () => Effect.succeed(null),
                  pending: () => Effect.succeed([]),
                  begin: () => Effect.die('unused'),
                  finish: () => Effect.die('unused'),
                  complete: () => Effect.die('unused'),
                }),
                Layer.succeed(JevInferenceWorkStore, {
                  pending: () => Effect.succeed([]),
                  settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
                  read: () => Effect.succeed(null),
                  claim: () => Effect.die('unused'),
                  resume: () => Effect.succeed(null),
                }),
                JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
                  Layer.provide(
                    Layer.succeed(
                      HttpClient.HttpClient,
                      HttpClient.make(() => Effect.die('unused')),
                    ),
                  ),
                ),
                Layer.succeed(DecisionConstruction, {
                  observe: constructObserveShadowDecision,
                  execution: constructExecutionDecision,
                }),
              ),
            ),
            Effect.provide(TestClock.layer()),
          ),
        )

        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure).toMatchObject({
            _tag: 'ObserveDecisionAwaitingSignal',
            readiness: { reason: DecisionReadinessReason.InferenceExpired },
          })
        }
      },
    )
  })

  describe('Fix 2: wide-IEX-to-tight-quote execution handoff recovery', () => {
    for (const [label, featureFlags] of [
      ['1x', defaultBaynFeatureFlags],
      ['3x', TRIPLE_RISK_FLAGS],
    ] as const) {
      test.each(['LONG', 'SHORT'] as const)(
        `admits wide-IEX stub tightening to true market on %s (${label}) and passes cold replay`,
        async (side) => {
          const short = side === 'SHORT'
          const truePx = short ? 100.0 : 100.2
          const { fixture, targetSymbol, target } = await makeRebuildFixture(
            { minute: 60, decliningP2: short, shortAllowed: short },
            {
              featureFlags,
              pickSymbol: (order) => order.side === side && order.tag.startsWith('P2_'),
              patchRaw: (raw, symbol) => ({
                quotes: raw.quotes.map((quote) =>
                  quote.symbol === symbol
                    ? {
                        ...quote,
                        bidPrice: short ? 100.2 : 99.2,
                        askPrice: short ? 101.0 : 100.0,
                      }
                    : quote,
                ),
                trades: raw.trades.map((trade) => (trade.symbol === symbol ? { ...trade, price: truePx } : trade)),
              }),
            },
          )

          // Tight pricing snapshot at true market (2bp spread, 0bp vs obs freshTrade).
          const tightPricing = makeCustomSnapshot(fixture, {
            symbols: [targetSymbol],
            pricingAt: target.decidedAt,
            bidPrice: Number((truePx - 0.01).toFixed(2)),
            askPrice: Number((truePx + 0.01).toFixed(2)),
            tradePrice: truePx,
          })
          const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, tightPricing, { featureFlags }))
          expect(compiled.decision.selectedSymbols).toEqual([targetSymbol])
          const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
          expect(doc.dispatchable).toBe(true)
          expect(
            Result.isSuccess(
              decodeRegisteredJevExecutionDecisionDocument(JSON.parse(JSON.stringify(doc)), fixture.protocol),
            ),
          ).toBe(true)
          expect(
            Result.isSuccess(
              Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
            ),
          ).toBe(true)

          // Adverse control 1: tight pricing genuinely chased +12bp vs obs freshTrade -> rejected.
          const chasedPx = short ? truePx - 0.12 : truePx + 0.12
          const chasedPricing = makeCustomSnapshot(fixture, {
            symbols: [targetSymbol],
            pricingAt: target.decidedAt,
            bidPrice: Number((chasedPx - 0.01).toFixed(2)),
            askPrice: Number((chasedPx + 0.01).toFixed(2)),
            tradePrice: chasedPx,
          })
          const chased = compileJevEntry(target, fixture.snapshot, chasedPricing, { featureFlags })
          expect(Result.isFailure(chased)).toBe(true)
          if (Result.isFailure(chased)) {
            expect(chased.failure).toBeInstanceOf(JevAwaitingEvidence)
            if (chased.failure instanceof JevAwaitingEvidence) {
              expect(chased.failure.message).toContain('Xenon entry quote drift')
            }
          }

          // Adverse control 2: P2_MID tight pricing reversed -12bp vs obs freshTrade -> rejected.
          const reversedPx = short ? truePx + 0.12 : truePx - 0.12
          const reversedPricing = makeCustomSnapshot(fixture, {
            symbols: [targetSymbol],
            pricingAt: target.decidedAt,
            bidPrice: Number((reversedPx - 0.01).toFixed(2)),
            askPrice: Number((reversedPx + 0.01).toFixed(2)),
            tradePrice: reversedPx,
          })
          const reversed = compileJevEntry(target, fixture.snapshot, reversedPricing, { featureFlags })
          expect(Result.isFailure(reversed)).toBe(true)
          if (Result.isFailure(reversed)) {
            expect(reversed.failure).toBeInstanceOf(JevAwaitingEvidence)
            if (reversed.failure instanceof JevAwaitingEvidence) {
              expect(reversed.failure.message).toContain('POST_OBSERVATION_REVERSAL')
            }
          }

          // Adverse control 3: wide observation quote with NO fresh observation trade -> still fails closed.
          const noObsTradeSnapshot = {
            ...fixture.snapshot,
            trades: fixture.snapshot.trades.filter((trade) => trade.symbol !== targetSymbol),
          }
          const noTrade = compileJevEntry(target, noObsTradeSnapshot, tightPricing, { featureFlags })
          expect(Result.isFailure(noTrade)).toBe(true)
          if (Result.isFailure(noTrade)) {
            expect(noTrade.failure).toBeInstanceOf(JevAwaitingEvidence)
            if (noTrade.failure instanceof JevAwaitingEvidence) {
              expect(noTrade.failure.message).toContain('Xenon entry quote drift')
            }
          }
        },
      )
    }

    test('tight-to-tight +11bp adverse chase still fails closed', async () => {
      const { fixture, targetSymbol, target } = await makeRebuildFixture(
        { minute: 60, decliningP2: false, shortAllowed: false },
        {
          featureFlags: OBSERVED_ON_FLAGS,
          pickSymbol: (order) => order.side === 'LONG' && order.tag.startsWith('P2_'),
        },
      )
      const chasedPricing = makeCustomSnapshot(fixture, {
        symbols: [targetSymbol],
        pricingAt: target.decidedAt,
        bidPrice: 100.3,
        askPrice: 100.32,
        tradePrice: 100.31,
      })
      const chasedBasis = makeCustomBasisSnapshot(fixture, {
        targetSymbol,
        pricingAt: target.decidedAt,
        bidPrice: 100.3,
        askPrice: 100.32,
        tradePrice: 100.31,
      })
      const chased = compileJevEntry(target, fixture.snapshot, chasedPricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: chasedBasis,
      })
      expect(Result.isFailure(chased)).toBe(true)
      if (Result.isFailure(chased)) {
        expect(chased.failure).toBeInstanceOf(JevAwaitingEvidence)
        if (chased.failure instanceof JevAwaitingEvidence) {
          expect(chased.failure.message).toContain('Xenon entry quote drift')
        }
      }
    })
  })

  describe('Fix 3: grace-minute cumulative anti-chase guard at execution pricing', () => {
    test.each([
      { label: 'P2_MID grace m=61 LONG tight', minute: 61, side: 'LONG' as const, wide: false },
      { label: 'P2_MID grace m=62 SHORT tight', minute: 62, side: 'SHORT' as const, wide: false },
      { label: 'P2_MID grace m=61 LONG wide', minute: 61, side: 'LONG' as const, wide: true },
      { label: 'P2_MID grace m=62 LONG tight', minute: 62, side: 'LONG' as const, wide: false },
    ])('$label rejects +20bp obs -> +28bp pricing cumulative drift', async ({ minute, side, wide }) => {
      const short = side === 'SHORT'
      const origPx = short ? 100.0 : 100.2
      // Observe at +20bp vs originating bar close (admitted by fundXenonEntry, <= 25bp).
      const obsPx = Number((short ? origPx - 0.2 : origPx + 0.2).toFixed(2))
      // Drift another +8bp at pricing (<= 10bp obs->pricing, so passes POST_OBSERVATION_CHASE, but +28bp > 25bp cumulative).
      const pricingPx = Number((short ? origPx - 0.28 : origPx + 0.28).toFixed(2))
      const { fixture, targetSymbol, target } = await makeRebuildFixture(
        {
          minute,
          decliningP2: short,
          shortAllowed: short,
          quotePriceUsd: obsPx,
          graceCloses: Object.fromEntries(
            [
              'AAPL',
              'AMD',
              'AMZN',
              'AVGO',
              'COHR',
              'GOOGL',
              'INTC',
              'IWM',
              'META',
              'MRVL',
              'MSFT',
              'MU',
              'NFLX',
              'NVDA',
              'QQQ',
              'SMH',
              'SPY',
              'TSLA',
            ].map((s) => [s, obsPx]),
          ),
        },
        {
          featureFlags: OBSERVED_ON_FLAGS,
          pickSymbol: (order) => order.side === side && order.tag.startsWith('P2_'),
        },
      )

      const pricing = makeCustomSnapshot(fixture, {
        symbols: [targetSymbol],
        pricingAt: target.decidedAt,
        bidPrice: wide ? Number((pricingPx - 0.4).toFixed(2)) : Number((pricingPx - 0.01).toFixed(2)),
        askPrice: wide ? Number((pricingPx + 0.4).toFixed(2)) : Number((pricingPx + 0.01).toFixed(2)),
        tradePrice: pricingPx,
      })
      const basisSnapshot = makeCustomBasisSnapshot(fixture, {
        targetSymbol,
        pricingAt: target.decidedAt,
        bidPrice: wide ? Number((pricingPx - 0.4).toFixed(2)) : Number((pricingPx - 0.01).toFixed(2)),
        askPrice: wide ? Number((pricingPx + 0.4).toFixed(2)) : Number((pricingPx + 0.01).toFixed(2)),
        tradePrice: pricingPx,
      })
      const result = compileJevEntry(target, fixture.snapshot, pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot,
      })
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(JevAwaitingEvidence)
        expect(result.failure).toMatchObject({ readiness: DecisionReadinessReason.NoEligibleCandidate })
        if (result.failure instanceof JevAwaitingEvidence) {
          expect(result.failure.message).toContain('GRACE_ANTI_CHASE_DRIFT_EXCEEDS_CAP')
        }
      }
    })

    test.each(['LONG', 'SHORT'] as const)(
      'boundary controls for %s grace anti-chase: exact +25bp admitted, +26bp rejected, missing origin bar rejected',
      async (side) => {
        const short = side === 'SHORT'
        const origPx = 100.0
        const obsPx = short ? 99.8 : 100.2
        const allSymbols = [
          'AAPL',
          'AMD',
          'AMZN',
          'AVGO',
          'COHR',
          'GOOGL',
          'INTC',
          'IWM',
          'META',
          'MRVL',
          'MSFT',
          'MU',
          'NFLX',
          'NVDA',
          'QQQ',
          'SMH',
          'SPY',
          'TSLA',
        ]
        const { fixture, targetSymbol, target } = await makeRebuildFixture(
          {
            minute: 61,
            decliningP2: short,
            shortAllowed: short,
            quotePriceUsd: obsPx,
            graceCloses: Object.fromEntries(allSymbols.map((s) => [s, obsPx])),
          },
          {
            featureFlags: OBSERVED_ON_FLAGS,
            pickSymbol: (order) => order.side === side && order.tag.startsWith('P2_'),
            patchRaw: (raw, _symbol, base) =>
              short
                ? {}
                : {
                    bars: raw.bars.map((bar) => {
                      const barMinute = Math.round((Date.parse(bar.eventAt) - base.openMs) / 60_000)
                      if (barMinute <= 30) {
                        return {
                          ...bar,
                          open: 99.8,
                          close: 99.8,
                          high: 99.85,
                          low: 99.75,
                          vwap: 99.8,
                        }
                      }
                      if (barMinute <= 60) {
                        return {
                          ...bar,
                          open: origPx,
                          close: origPx,
                          high: origPx + 0.05,
                          low: origPx - 0.05,
                          vwap: origPx,
                        }
                      }
                      return bar
                    }),
                  },
          },
        )

        // Exact +25.000bp vs 100.00 origin: LONG ask = 100.25 (100.23/100.25), SHORT bid = 99.75 (99.75/99.77).
        const exact25 = makeCustomSnapshot(fixture, {
          symbols: [targetSymbol],
          pricingAt: target.decidedAt,
          bidPrice: short ? 99.75 : 100.23,
          askPrice: short ? 99.77 : 100.25,
          tradePrice: short ? 99.76 : 100.24,
        })
        const exact25Basis = makeCustomBasisSnapshot(fixture, {
          targetSymbol,
          pricingAt: target.decidedAt,
          bidPrice: short ? 99.75 : 100.23,
          askPrice: short ? 99.77 : 100.25,
          tradePrice: short ? 99.76 : 100.24,
        })
        const ok = Result.getOrThrow(
          compileJevEntry(target, fixture.snapshot, exact25, {
            featureFlags: OBSERVED_ON_FLAGS,
            basisSnapshot: exact25Basis,
          }),
        )
        const doc = await buildAndDecodeExecutionDoc(fixture, ok)
        expect(doc.dispatchable).toBe(true)

        // +26bp vs 100.00 origin: rejected.
        const over25 = makeCustomSnapshot(fixture, {
          symbols: [targetSymbol],
          pricingAt: target.decidedAt,
          bidPrice: short ? 99.74 : 100.24,
          askPrice: short ? 99.76 : 100.26,
          tradePrice: short ? 99.75 : 100.25,
        })
        const over25Basis = makeCustomBasisSnapshot(fixture, {
          targetSymbol,
          pricingAt: target.decidedAt,
          bidPrice: short ? 99.74 : 100.24,
          askPrice: short ? 99.76 : 100.26,
          tradePrice: short ? 99.75 : 100.25,
        })
        const rejected = compileJevEntry(target, fixture.snapshot, over25, {
          featureFlags: OBSERVED_ON_FLAGS,
          basisSnapshot: over25Basis,
        })
        expect(Result.isFailure(rejected)).toBe(true)
        if (Result.isFailure(rejected)) {
          expect(rejected.failure).toBeInstanceOf(JevAwaitingEvidence)
          if (rejected.failure instanceof JevAwaitingEvidence) {
            expect(rejected.failure.message).toContain('GRACE_ANTI_CHASE_DRIFT_EXCEEDS_CAP')
          }
        }

        // Missing originating bar in decisionSnapshot on a grace minute fails closed.
        const missingOriginBarSnapshot = {
          ...fixture.snapshot,
          bars: fixture.snapshot.bars.filter(
            (bar) => !(bar.symbol === targetSymbol && Date.parse(bar.eventAt) === fixture.openMs + 60 * 60_000),
          ),
        }
        const missingBar = compileJevEntry(target, missingOriginBarSnapshot, exact25, {
          featureFlags: OBSERVED_ON_FLAGS,
          basisSnapshot: exact25Basis,
        })
        expect(Result.isFailure(missingBar)).toBe(true)
        if (Result.isFailure(missingBar)) {
          expect(missingBar.failure).toBeInstanceOf(JevAwaitingEvidence)
          if (missingBar.failure instanceof JevAwaitingEvidence) {
            expect(missingBar.failure.message).toContain('MISSING_ORIGINATING_BAR_CLOSE')
          }
        }
      },
    )

    test('favorable pullback on grace minute is admitted and originating minute is exempt from grace cap', async () => {
      // Favorable pullback on grace m=61 LONG (orig=100.20, obs=100.20, pricing pulls back to 100.12 = -8bp <= 10bp reversal, favorable vs orig).
      const grace = await makeRebuildFixture(
        {
          minute: 61,
          shortAllowed: false,
          quotePriceUsd: 100.2,
        },
        {
          featureFlags: OBSERVED_ON_FLAGS,
          pickSymbol: (order) => order.side === 'LONG' && order.tag.startsWith('P2_'),
        },
      )
      const pullbackPricing = makeCustomSnapshot(grace.fixture, {
        symbols: [grace.targetSymbol],
        pricingAt: grace.target.decidedAt,
        bidPrice: 100.11,
        askPrice: 100.13,
        tradePrice: 100.12,
      })
      const pullbackBasis = makeCustomBasisSnapshot(grace.fixture, {
        targetSymbol: grace.targetSymbol,
        pricingAt: grace.target.decidedAt,
        bidPrice: 100.11,
        askPrice: 100.13,
        tradePrice: 100.12,
      })
      expect(
        Result.isSuccess(
          compileJevEntry(grace.target, grace.fixture.snapshot, pullbackPricing, {
            featureFlags: OBSERVED_ON_FLAGS,
            basisSnapshot: pullbackBasis,
          }),
        ),
      ).toBe(true)

      // Originating minute m=60: +8bp pricing drift passes normal 10bp chase (no grace anti-chase cap).
      const origin = await makeRebuildFixture(
        { minute: 60, shortAllowed: false },
        {
          featureFlags: OBSERVED_ON_FLAGS,
          pickSymbol: (order) => order.side === 'LONG' && order.tag.startsWith('P2_'),
        },
      )
      const smallChasePricing = makeCustomSnapshot(origin.fixture, {
        symbols: [origin.targetSymbol],
        pricingAt: origin.target.decidedAt,
        bidPrice: 100.27,
        askPrice: 100.29,
        tradePrice: 100.28,
      })
      const smallChaseBasis = makeCustomBasisSnapshot(origin.fixture, {
        targetSymbol: origin.targetSymbol,
        pricingAt: origin.target.decidedAt,
        bidPrice: 100.27,
        askPrice: 100.29,
        tradePrice: 100.28,
      })
      expect(
        Result.isSuccess(
          compileJevEntry(origin.target, origin.fixture.snapshot, smallChasePricing, {
            featureFlags: OBSERVED_ON_FLAGS,
            basisSnapshot: smallChaseBasis,
          }),
        ),
      ).toBe(true)
    })
  })
})
