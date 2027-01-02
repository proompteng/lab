import { entryProviderFixture } from './entry-inference.test-support'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { describe, expect, spyOn, test } from 'bun:test'
import { Clock, Effect, Fiber, Logger, Metric, Option, References, Result, Schema, Tracer } from 'effect'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'

import { canonicalHashV1Result } from '../hash'
import { CycleState, type AutonomousCycle } from '../cycle/model'
import { retryableOperationalError, type OperationalError } from '../errors'
import {
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
} from '../market-data/intraday/model'
import * as intradayVerification from '../market-data/intraday/verification'
import { constructStreamingSnapshot, inspectStreamingPricingQuote } from '../market-data/streaming/snapshot'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { JevBatchExpired, JevBatchStore } from './batch-evaluation'
import type { JevBatchEvidence } from './batch-evaluation'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { makeJevTradingSignalBatch } from './trading-signals'
import { JevFailure } from './contract'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { JevClient } from './client'
import { JevEvaluationStore } from './evaluation'
import { decideJevEntry } from './decision'
import { decideJevExit, JevExitReason, JevExitTargetSchema } from './exit'
import { decideJevPositionHold, JevPositionHoldSchema } from './hold'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { JevPositionStore, decodeJevPortfolio, JevPurpose } from './portfolio'
import {
  compileJevEntry,
  evaluateJevObservation,
  evaluateJevObservationFromSnapshot,
  evaluateJevPositionManagement,
  jevPricingQuery,
  loadNativeEntryObservation,
  materializeCompiledJevEntryBindings,
} from './runtime'
import { xenonEntryFixture } from './xenon-entry.test-support'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'
import {
  ActiveExecutionStages,
  ExecutionStageTimings,
  type ActiveExecutionStage,
  type ExecutionStageTiming,
} from '../telemetry'
import { utcInstantFromEpochMillis } from '../time'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { candidateJevProtocolV59Document, defaultJevProtocolDocument, retainedJevProtocolV46Document } from './protocol'

const scenario = (
  options: {
    readonly premium?: number
    readonly observedAt?: string
    readonly firstFillAt?: string
    readonly laterFillAt?: string
    readonly symbol?: string
    readonly brokerEvidenceAgeMs?: number
    readonly pricingUnavailable?: boolean
    readonly pricingFailure?: OperationalError
    readonly streamingQuotesAt?: readonly number[]
    readonly inspectFailure?: boolean
    readonly stalledPricing?: boolean
    readonly pricingCleanupDelayMs?: number
    readonly advanceMs?: number
  } = {},
) => {
  const fixture = nativeJevFixture(
    JevPurpose.Manage,
    options.observedAt ?? '2026-09-04T14:30:32.000Z',
    undefined,
    options.symbol === undefined ? defaultJevProtocolDocument : retainedJevProtocolV46Document,
  )
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected held-position fixture')
  const at = utcInstantFromEpochMillis(
    Date.parse(fixture.observation.payload.observedAt) - (options.brokerEvidenceAgeMs ?? 0),
  )
  const material = {
    ...original.brokerState,
    account: { ...original.brokerState.account, observedAt: at },
    positions: original.brokerState.positions.map((position) => ({
      ...position,
      observedAt: at,
      symbol: options.symbol ?? position.symbol,
    })),
    orders: original.brokerState.orders.map((order) => ({
      ...order,
      observedAt: at,
      symbol: options.symbol ?? order.symbol,
    })),
    positionsObservedAt: at,
    ordersObservedAt: at,
  }
  const hash = Result.getOrThrow(reconciledStateHash(material))
  const symbol = options.symbol ?? 'AAPL'
  const planned = original.exitPolicy.plans['AAPL']
  if (planned === undefined || planned.schemaVersion !== 'bayn.jev-funded-exit-plan.v4')
    throw new Error('Expected an immutable chart entry plan')
  const firstFillAt = options.firstFillAt ?? original.entryFills[0]?.occurredAt
  if (firstFillAt === undefined) throw new Error('Expected first entry fill')
  const sourceEnd = Math.floor(Date.parse(firstFillAt) / 60_000) * 60_000
  const portfolio = {
    ...original,
    exitPolicy: {
      ...original.exitPolicy,
      plans: {
        [symbol]: {
          ...planned,
          levels: {
            ...planned.levels,
            symbol,
            sourceEndAt: utcInstantFromEpochMillis(sourceEnd),
            sourceStartAt: utcInstantFromEpochMillis(sourceEnd - planned.levels.maximumHoldingMinutes * 60_000),
          },
        },
      },
    },
    brokerState: {
      ...material,
      reconciliation: {
        ...original.brokerState.reconciliation,
        reconciledAt: at,
        expectedHash: hash,
        observedHash: hash,
      },
    },
    entryFills: original.entryFills.map((fill, index) => ({
      ...fill,
      symbol: options.symbol ?? fill.symbol,
      occurredAt: (index === 0 ? options.firstFillAt : options.laterFillAt) ?? fill.occurredAt,
    })),
  }
  const cycle: AutonomousCycle = {
    ...fixture.draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: fixture.observation.payload.observedAt,
    updatedAt: fixture.observation.payload.observedAt,
  }
  let pricing = 0
  let interrupted = 0
  const buildStreamingCut = (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) => {
    const freshTemplate = makeIntradayMomentumTestSnapshot(
      fixture.protocol,
      { ...query, archiveWatermarks: [] },
      { AAPL: options.premium ?? 0.002 },
    )
    const built = streamingFixtureFromRaw(freshTemplate, query).cut
    if (options.streamingQuotesAt === undefined) return built
    const symbol = options.symbol ?? 'AAPL'
    const template = freshTemplate.quotes.find((entry) => entry.symbol === symbol) ?? freshTemplate.quotes[0]
    const quoteHistory = new Map(built.projection.quoteHistory)
    if (options.streamingQuotesAt.length === 0 || template === undefined) {
      quoteHistory.delete(symbol)
    } else {
      quoteHistory.set(
        symbol,
        options.streamingQuotesAt.map((eventMs, index) => {
          const at = new Date(eventMs).toISOString()
          const value = {
            ...template,
            sourceOffset: index === 0 ? template.sourceOffset : String(Number(template.sourceOffset) + index),
            eventAt: at,
            ingestedAt: at,
          }
          return {
            value,
            availableAtMs: eventMs,
            sequence: index + 1,
            recordHash: Result.getOrThrow(canonicalHashV1Result(value)),
          }
        }),
      )
    }
    return {
      ...built,
      projection: {
        ...built.projection,
        quoteHistory,
      },
    }
  }
  const marketData: IntradayMarketDataService = {
    check: Effect.void,
    verifyReference: () => Effect.die('Unexpected reference read'),
    ...(options.streamingQuotesAt === undefined && options.inspectFailure !== true
      ? {}
      : {
          inspectPricingQuote: (query, sustainedStaleAfterMs) =>
            options.inspectFailure
              ? Effect.succeed({ _tag: 'LoadSnapshot' as const })
              : Effect.sync(() => inspectStreamingPricingQuote(buildStreamingCut(query), query, sustainedStaleAfterMs)),
        }),
    loadSnapshot: (query) =>
      Effect.gen(function* () {
        if (query.purpose === undefined)
          return yield* Effect.die('Position management must not load signals or call Jev')
        pricing++
        if (options.pricingFailure !== undefined) return yield* options.pricingFailure
        if (options.pricingUnavailable)
          return yield* retryableOperationalError({
            component: 'market-data',
            operation: 'snapshot',
            message: 'execution quote unavailable',
          })
        if (options.stalledPricing)
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                interrupted++
                if (options.pricingCleanupDelayMs !== undefined) yield* TestClock.adjust(options.pricingCleanupDelayMs)
              }),
            ),
          )
        if (options.streamingQuotesAt !== undefined) {
          return yield* Effect.fromResult(constructStreamingSnapshot(buildStreamingCut(query), query)).pipe(
            Effect.mapError((cause) =>
              retryableOperationalError({
                component: 'market-data',
                operation: 'load',
                message: 'Streaming snapshot verification failed',
                cause,
              }),
            ),
          )
        }
        return streamingFixtureFromRaw(
          makeIntradayMomentumTestSnapshot(
            fixture.protocol,
            { ...query, archiveWatermarks: [] },
            { AAPL: options.premium ?? 0.002 },
          ),
          query,
        ).snapshot
      }),
  }
  const program = evaluateJevPositionManagement({
    cycle,
    entryDecisionHash: portfolio.entryDecisionHash,
    authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
    protocol: fixture.protocol,
    calendar: fixture.snapshot.manifest.calendar,
    brokerState: portfolio.brokerState,
    marketData,
  }).pipe(Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }))
  const run = () =>
    Effect.runPromise(
      TestClock.setTime(Date.parse(fixture.observation.payload.observedAt)).pipe(
        Effect.andThen(
          options.advanceMs === undefined
            ? program
            : Effect.gen(function* () {
                const fiber = yield* program.pipe(Effect.forkChild({ startImmediately: true }))
                yield* TestClock.adjust(options.advanceMs ?? 0)
                return yield* Fiber.join(fiber)
              }),
        ),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(NodeServices.layer),
      ),
    )
  const runObserved = async () => {
    const timings = new Map<string, ExecutionStageTiming>()
    const out = await Effect.runPromise(
      TestClock.setTime(Date.parse(fixture.observation.payload.observedAt)).pipe(
        Effect.andThen(program),
        Effect.andThen((result) => PrometheusMetrics.format().pipe(Effect.map((metrics) => ({ result, metrics })))),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(NodeServices.layer),
        Effect.provideService(ExecutionStageTimings, timings),
        Effect.provideService(Metric.MetricRegistry, new Map()),
        Effect.provide(Logger.layer([])),
      ),
    )
    return { ...out, timings }
  }
  return { run, runObserved, pricingCalls: () => pricing, interruptions: () => interrupted }
}

describe('entry-bound native position exits', () => {
  test.each([
    [-0.02, JevExitReason.ProtectiveStop],
    [0.051, JevExitReason.ProfitTarget],
  ] as const)('a premium of %f triggers %s without any model or inference store', async (premium, reason) => {
    const check = scenario({ premium })
    expect(await check.run()).toMatchObject({ _tag: 'Exit', target: { reason, targetWeights: { AAPL: 0 } } })
    expect(check.pricingCalls()).toBe(1)
  })
  test.each([-0.002, 0, 0.002, 0.009])(
    'a position between its stop and net target is held at premium %f',
    async (premium) => {
      const check = scenario({ premium })
      expect(await check.run()).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })
      expect(check.pricingCalls()).toBe(1)
    },
  )
  test('the first partial fill schedules a timed exit before the 45-minute completion deadline', async () => {
    const check = scenario({ firstFillAt: '2026-09-04T13:46:02.001Z', laterFillAt: '2026-09-04T14:27:32.000Z' })
    const result = await check.run()
    if (result._tag !== 'Wait' || result.details.positionHold === undefined) throw new Error('Expected a hold')
    expect(result.details).toMatchObject({
      maximumHoldDueAt: '2026-09-04T14:31:02.001Z',
      maximumHoldExitAt: '2026-09-04T14:30:32.001Z',
      maximumHoldEvaluatedAt: '2026-09-04T14:30:32.000Z',
      positionHold: { validUntil: '2026-09-04T14:30:32.001Z' },
    })
    const hold = result.details.positionHold
    expect(Schema.decodeUnknownSync(JevPositionHoldSchema)(hold)).toEqual(hold)
    const { authorityGenerationHash: _generation, source: _source, ...evidence } = hold.evidence
    expect(Result.isFailure(decideJevExit({ ...evidence, trigger: { reason: JevExitReason.MaximumHold } }))).toBe(true)
  })
  test('the timed exit reproduces at 44m30s without a quote and rejects altered or absent timing evidence', async () => {
    const check = scenario({ firstFillAt: '2026-09-04T13:46:02.000Z', pricingUnavailable: true })
    const result = await check.run()
    expect(result._tag).toBe('Exit')
    expect(check.pricingCalls()).toBe(0)
    if (result._tag !== 'Exit') throw new Error('Expected a timed exit')
    const { target } = result
    expect(target.reason).toBe(JevExitReason.MaximumHold)
    expect(Schema.decodeUnknownSync(JevExitTargetSchema)(target)).toEqual(target)
    const { maximumHoldExitAt, ...evidence } = target.evidence
    expect(maximumHoldExitAt).toBe('2026-09-04T14:30:32.000Z')
    expect(Result.isFailure(decideJevExit(evidence))).toBe(true)
    expect(Result.isFailure(decideJevExit({ ...evidence, maximumHoldExitAt: '2026-09-04T14:30:31.999Z' }))).toBe(true)
    expect(Result.isFailure(decideJevExit({ ...target.evidence, protocol: retainedJevProtocolV46Document }))).toBe(true)
  })
  test('retained holds without an execution window reproduce with their original validity', async () => {
    const result = await scenario({ firstFillAt: '2026-09-04T13:46:02.001Z' }).run()
    if (result._tag !== 'Wait' || result.details.positionHold === undefined) throw new Error('Expected a hold')
    const { maximumHoldExitAt: _window, ...evidence } = result.details.positionHold.evidence
    const original = Result.getOrThrow(decideJevPositionHold(evidence))
    expect(original.validUntil > '2026-09-04T14:30:32.001Z').toBe(true)
    expect(Schema.decodeUnknownSync(JevPositionHoldSchema)(original)).toEqual(original)
  })
  test('a missing price does not lose the entry-bound deadline', async () => {
    const check = scenario({ pricingUnavailable: true, firstFillAt: '2026-09-04T13:46:09.000Z' })
    expect(await check.run()).toMatchObject({
      _tag: 'Wait',
      details: {
        maximumHoldDueAt: '2026-09-04T14:31:09.000Z',
        maximumHoldExitAt: '2026-09-04T14:30:39.000Z',
        readiness: { reason: 'SNAPSHOT_UNAVAILABLE' },
      },
    })
  })
  test('transient sparse-tape quotes wait without failing while sustained, absent, and Kafka outages still fail', async () => {
    const observedAtMs = Date.parse('2026-09-04T14:30:32.000Z')
    const rangeEndMs = Math.floor(observedAtMs / 60_000) * 60_000
    const liquidationCounts = (metrics: string) =>
      metrics
        .split('\n')
        .filter(
          (line) =>
            line.startsWith('bayn_operation_duration_seconds_count{') &&
            line.includes('stage="bayn.market-data.snapshot"') &&
            line.includes('operation="LIQUIDATION"'),
        )

    // 1. Transient stale quotes (10s < age < 60s), both pre-range and post-range, avoid loadSnapshot errors.
    for (const eventMs of [rangeEndMs - 2_000, observedAtMs - 15_000]) {
      const transientScenario = scenario({ streamingQuotesAt: [eventMs] })
      const transient = await transientScenario.runObserved()
      expect(transientScenario.pricingCalls()).toBe(0)
      expect(transient.result).toMatchObject({
        _tag: 'Wait',
        details: {
          maximumHoldDueAt: '2026-09-04T15:12:32.000Z',
          maximumHoldExitAt: '2026-09-04T15:12:02.000Z',
          readiness: {
            reason: 'SNAPSHOT_STALE',
            symbol: 'AAPL',
            eventAt: new Date(eventMs).toISOString(),
          },
        },
      })
      if (transient.result._tag === 'Wait') {
        expect(transient.result.details.readiness?.availableAt).toBeUndefined()
      }
      expect(transient.timings.get('bayn.market-data.snapshot:LIQUIDATION')).toBeUndefined()
      expect(liquidationCounts(transient.metrics)).toHaveLength(0)
    }

    // 2. A fresh quote arriving next immediately invokes loadSnapshot with zero delay.
    const freshScenario = scenario({ streamingQuotesAt: [observedAtMs - 2_000] })
    const fresh = await freshScenario.runObserved()
    expect(freshScenario.pricingCalls()).toBe(1)
    expect(fresh.result).toMatchObject({
      _tag: 'Wait',
      details: { waitReason: 'JEV_POSITION_HELD' },
    })
    expect(fresh.timings.get('bayn.market-data.snapshot:LIQUIDATION')).toMatchObject({
      count: 1,
      failures: 0,
      interruptions: 0,
    })

    // 3. Sustained stale quote (>= 60s) falls through to loadSnapshot and fails loudly.
    const sustainedScenario = scenario({ streamingQuotesAt: [observedAtMs - 60_000] })
    const sustained = await sustainedScenario.runObserved()
    expect(sustainedScenario.pricingCalls()).toBe(1)
    expect(sustained.result).toMatchObject({
      _tag: 'Wait',
      details: { readiness: { reason: 'SNAPSHOT_UNAVAILABLE' } },
    })
    expect(sustained.timings.get('bayn.market-data.snapshot:LIQUIDATION')).toMatchObject({
      count: 1,
      failures: 1,
      interruptions: 0,
    })
    expect(liquidationCounts(sustained.metrics)[0]).toMatch(/outcome="failed".*} 1$/)

    // 4. Genuine absent quote falls through to loadSnapshot and fails on every pass.
    const absentScenario = scenario({ streamingQuotesAt: [] })
    const absentFirst = await absentScenario.runObserved()
    const absentSecond = await absentScenario.runObserved()
    expect(absentScenario.pricingCalls()).toBe(2)
    for (const check of [absentFirst, absentSecond]) {
      expect(check.result).toMatchObject({
        _tag: 'Wait',
        details: { readiness: { reason: 'SNAPSHOT_UNAVAILABLE' } },
      })
      expect(check.timings.get('bayn.market-data.snapshot:LIQUIDATION')).toMatchObject({
        count: 1,
        failures: 1,
        interruptions: 0,
      })
      expect(liquidationCounts(check.metrics)[0]).toMatch(/outcome="failed".*} 1$/)
    }

    // 5. Projection / Kafka outage falls through and fails loudly.
    const projectionNotReady = retryableOperationalError({
      component: 'market-data',
      operation: 'load',
      message: 'Streaming snapshot verification failed',
      cause: new IntradaySnapshotFailure({
        reason: 'not-ready',
        message: 'Streaming projection has no complete retained cut for this observation',
      }),
    })
    const kafkaUnavailable = retryableOperationalError({
      component: 'market-data',
      operation: 'load',
      message: 'Kafka market projection is not ready',
    })
    for (const failure of [projectionNotReady, kafkaUnavailable]) {
      const failedCheck = await scenario({ pricingFailure: failure, inspectFailure: true }).runObserved()
      expect(failedCheck.result).toMatchObject({
        _tag: 'Wait',
        details: { readiness: { reason: 'SNAPSHOT_UNAVAILABLE' } },
      })
      expect(failedCheck.timings.get('bayn.market-data.snapshot:LIQUIDATION')).toMatchObject({
        count: 1,
        failures: 1,
        interruptions: 0,
      })
      expect(liquidationCounts(failedCheck.metrics)[0]).toMatch(/outcome="failed".*} 1$/)
    }
  })
  test('the maximum hold exits without price history or any model dependency', async () => {
    const check = scenario({ firstFillAt: '2026-09-04T13:45:32.000Z', pricingUnavailable: true })
    expect(await check.run()).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.MaximumHold } })
    expect(check.pricingCalls()).toBe(0)
  })
  test('an overdue position with stale broker evidence awaits reconciliation', async () => {
    const check = scenario({ firstFillAt: '2026-09-04T13:45:32.000Z', brokerEvidenceAgeMs: 60_000 })
    expect(await check.run()).toMatchObject({
      _tag: 'Wait',
      details: { waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION' },
    })
    expect(check.pricingCalls()).toBe(0)
  })
  test('opening the execution window interrupts stalled pricing and still closes', async () => {
    const check = scenario({ stalledPricing: true, firstFillAt: '2026-09-04T13:46:09.000Z', advanceMs: 7_000 })
    expect(await check.run()).toMatchObject({
      _tag: 'Exit',
      target: { reason: JevExitReason.MaximumHold, observedAt: '2026-09-04T14:30:39.000Z' },
    })
    expect(check.interruptions()).toBe(1)
  })
  test('expired pricing waits for fresh evidence without using a model', async () => {
    const check = scenario({ stalledPricing: true, advanceMs: 10_000 })
    expect(await check.run()).toMatchObject({
      _tag: 'Wait',
      details: { readiness: { reason: 'SNAPSHOT_UNAVAILABLE' } },
    })
    expect(check.interruptions()).toBe(1)
  })
  test('slow pricing cleanup cannot authorize an overdue exit from stale reconciliation', async () => {
    const check = scenario({
      stalledPricing: true,
      pricingCleanupDelayMs: 60_000,
      firstFillAt: '2026-09-04T13:46:09.000Z',
      advanceMs: 7_000,
    })
    expect(await check.run()).toMatchObject({
      _tag: 'Wait',
      details: {
        waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION',
        maximumHoldDueAt: '2026-09-04T14:31:09.000Z',
        maximumHoldExitAt: '2026-09-04T14:30:39.000Z',
      },
    })
    expect(check.interruptions()).toBe(1)
  })
  test('the completed-minute boundary preserves the holding deadline', async () => {
    const check = scenario({ observedAt: '2026-09-04T14:30:00.000Z', firstFillAt: '2026-09-04T13:45:37.000Z' })
    expect(await check.run()).toMatchObject({
      _tag: 'Wait',
      details: {
        maximumHoldDueAt: '2026-09-04T14:30:37.000Z',
        maximumHoldExitAt: '2026-09-04T14:30:07.000Z',
        readiness: { reason: 'LOOKBACK_WARMUP' },
      },
    })
    expect(check.pricingCalls()).toBe(0)
  })
  for (const symbol of ['BTC/USD', 'ETH/USD', 'SOL/USD']) {
    test(`${symbol} recovers an overdue prior-day position without market data or Jev`, async () => {
      const check = scenario({ symbol, firstFillAt: '2026-09-03T23:50:00.000Z', pricingUnavailable: true })
      expect(await check.run()).toMatchObject({
        _tag: 'Exit',
        target: { reason: JevExitReason.MaximumHold, symbols: [symbol] },
      })
      expect(check.pricingCalls()).toBe(0)
    })
  }
})

describe('entry observation admission', () => {
  test.each([undefined, 5_000, 30_000])(
    'pending recovery waits for the earliest original inference or admission deadline (%s)',
    async (admissionOffset) => {
      const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
      const now = Date.parse(fixture.observation.payload.observedAt)
      const plans = [fixture, nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:31.000Z')].map((source) =>
        Result.getOrThrow(
          makeJevTradingSignalBatch({
            observation: source.observation.payload,
            expiresAt: utcInstantFromEpochMillis(
              Date.parse(source.observation.payload.observedAt) + source.protocol.inferenceValidityMs,
            ),
            planVersion: JevBatchPlanVersion.V8,
          }),
        ),
      )
      const result = await Effect.runPromise(
        TestClock.setTime(now).pipe(
          Effect.andThen(
            evaluateJevObservationFromSnapshot(
              {
                cycleId: fixture.observation.payload.cycleId,
                authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
                protocol: fixture.protocol,
                portfolio: fixture.portfolio,
              },
              fixture.snapshot.manifest.rangeEndAt,
              Effect.die('Pending inference must not load new market data'),
              JevBatchPlanVersion.V8,
              admissionOffset === undefined ? {} : { admissionDeadlineAt: now + admissionOffset },
            ),
          ),
          Effect.result,
          Effect.provideService(JevBatchStore, {
            pending: () => Effect.succeed(plans.map((plan) => plan.batchId)),
            finish: (id) => {
              const plan = plans.find((candidate) => candidate.batchId === id)
              return plan === undefined ? Effect.die('Unknown batch') : Effect.succeed({ plan, result: null })
            },
            read: () => Effect.die('No completed batch'),
            begin: () => Effect.die('No replacement batch'),
            complete: () => Effect.die('No new result'),
          }),
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('No replacement observation'),
            latestJevWindowEnd: () => Effect.die('No source discovery'),
          }),
          Effect.provideService(JevEvaluationStore, {
            read: () => Effect.die('No provider read'),
            recordAll: () => Effect.die('No paid inference'),
            abandon: () => Effect.die('No abandonment'),
          }),
          Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => Effect.die('No provider call') })),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
          Effect.provide(NodeServices.layer),
        ),
      )
      expect(result).toMatchObject({
        failure: {
          _tag: 'JevAwaitingEvidence',
          readiness: 'DECISION_PENDING',
          availableAt: utcInstantFromEpochMillis(now + Math.min(9_000, admissionOffset ?? 9_000)),
        },
      })
    },
  )
  test('an expired enclosing admission does not load a snapshot or begin provider work', async () => {
    const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
    let pendingCalls = 0
    const admissionDeadlineAt = Date.parse(fixture.observation.payload.observedAt)
    const result = await Effect.runPromise(
      TestClock.setTime(admissionDeadlineAt).pipe(
        Effect.andThen(
          evaluateJevObservationFromSnapshot(
            {
              cycleId: fixture.observation.payload.cycleId,
              authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
              protocol: fixture.protocol,
              portfolio: fixture.portfolio,
            },
            fixture.snapshot.manifest.rangeEndAt,
            Effect.die('An expired admission must not load market data'),
            JevBatchPlanVersion.V8,
            { admissionDeadlineAt },
          ),
        ),
        Effect.result,
        Effect.provideService(JevBatchStore, {
          pending: () =>
            Effect.sync(() => {
              pendingCalls++
              return []
            }),
          read: () => Effect.die('An expired admission must not read a batch'),
          begin: () => Effect.die('An expired admission must not begin a batch'),
          finish: () => Effect.die('An expired admission has no batch to finish'),
          complete: () => Effect.die('An expired admission must not complete a batch'),
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('An expired admission must not record an observation'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => Effect.die('No provider call') })),
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.die('An expired admission must not read an evaluation'),
          recordAll: () => Effect.die('An expired admission must not record an evaluation'),
          abandon: () => Effect.die('An expired admission must not abandon an evaluation'),
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
        Effect.provide(NodeServices.layer),
      ),
    )
    expect(pendingCalls).toBe(1)
    expect(result).toMatchObject({
      failure: {
        _tag: 'JevAwaitingEvidence',
        readiness: 'DECISION_PENDING',
        message: 'Entry admission expired before Jev observation dispatch',
      },
    })
  })

  test('observation construction runs inside its observed stage', async () => {
    const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
    const active = new Map<symbol, ActiveExecutionStage>()
    let reads = 0
    const portfolio = {
      ...fixture.portfolio,
      get brokerState() {
        reads++
        expect([...active.values()].some(({ stage }) => stage === 'bayn.jev.observation')).toBe(true)
        return fixture.portfolio.brokerState
      },
    }
    const result = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: fixture.observation.payload.cycleId,
          authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
          protocol: fixture.protocol,
          portfolio,
        },
        fixture.snapshot.manifest.rangeEndAt,
        Effect.succeed(fixture.snapshot),
      ).pipe(
        Effect.provideService(ActiveExecutionStages, active),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('Observation construction must not persist'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provide(Logger.layer([])),
      ),
    )
    expect(reads).toBeGreaterThan(0)
    expect(active.size).toBe(0)
    expect(result.observation.contentHash).toBe(fixture.observation.contentHash)
  })

  test.each([
    ['failed', 'INFERENCE_INCOMPLETE', 'INFERENCE_UNAVAILABLE'],
    ['expired', 'OUTSIDE_VALIDITY_WINDOW', 'INFERENCE_EXPIRED'],
    ['expired-late-result', 'OUTSIDE_VALIDITY_WINDOW', 'INFERENCE_EXPIRED'],
    ['expired-future-clock', 'OUTSIDE_VALIDITY_WINDOW', 'INFERENCE_UNAVAILABLE'],
    ['future-clock', 'OUTSIDE_VALIDITY_WINDOW', 'INFERENCE_UNAVAILABLE'],
    ['corrupt', 'INVALID_EVIDENCE', 'INFERENCE_UNAVAILABLE'],
    ['pending', 'NOT_COMMITTED', 'DECISION_PENDING'],
    ['expired-pending', 'NOT_COMMITTED', 'INFERENCE_EXPIRED'],
    ['future-pending', 'NOT_COMMITTED', 'INFERENCE_UNAVAILABLE'],
  ] as const)('committed batch %s refuses entry with the safe cause', async (mode, reason, readiness) => {
    const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
    let pending: JevBatchEvidence | null = null
    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(fixture.observation.payload.observedAt)).pipe(
        Effect.andThen(
          evaluateJevObservation({
            cycleId: fixture.observation.payload.cycleId,
            authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
            protocol: fixture.protocol,
            portfolio: fixture.portfolio,
            snapshot: fixture.snapshot,
          }),
        ),
        Effect.result,
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('Batch store owns admission'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(JevBatchStore, {
          pending: () => Effect.succeed([]),
          read: () => Effect.die('No recovery read'),
          complete: () => Effect.die('No new provider work'),
          finish: () => (pending === null ? Effect.die('No pending batch') : Effect.succeed(pending)),
          begin: ({ plan }) =>
            Effect.gen(function* () {
              pending = { plan, result: null }
              if (mode === 'pending' || mode === 'expired-pending' || mode === 'future-pending') {
                if (mode === 'expired-pending') yield* TestClock.adjust(fixture.protocol.inferenceValidityMs)
                if (mode === 'future-pending') yield* TestClock.adjust(-1)
                return { ...pending, dispatches: [] }
              }
              const candidates = plan.candidates.map((candidate) => {
                if (candidate.status === JevCandidatePlanStatus.Excluded)
                  return { symbol: candidate.symbol, status: JevCandidateResultStatus.Excluded } as const
                const request = candidate.request
                const receipt = Result.getOrThrow(
                  makeJevEvaluationReceipt(request, {
                    schemaVersion: 'bayn.jev-evaluation-receipt.v3',
                    requestId: request.requestId,
                    startedAt: plan.observedAt,
                    completedAt: plan.observedAt,
                    outcome: { status: JevOutcome.Failed, failure: JevFailure.Timeout },
                  }),
                )
                return {
                  symbol: candidate.symbol,
                  status: JevCandidateResultStatus.Resolved,
                  requestId: request.requestId,
                  receipt,
                  resolution: Result.getOrThrow(
                    makeJevResolution(request, receipt, {
                      schemaVersion: 'bayn.jev-evaluation-resolution.v1',
                      requestId: request.requestId,
                      status: JevResolutionStatus.Recorded,
                      receiptHash: receipt.receiptHash,
                    }),
                  ),
                } as const
              })
              expect(candidates.some(({ status }) => status === JevCandidateResultStatus.Resolved)).toBe(true)
              const saved = Result.getOrThrow(
                makeJevBatchResult(plan, {
                  schemaVersion: 'bayn.jev-batch-result.v1',
                  batchId: plan.batchId,
                  completedAt:
                    mode === 'expired-late-result' || mode === 'expired-future-clock'
                      ? utcInstantFromEpochMillis(Date.parse(plan.expiresAt) + 1_000)
                      : plan.observedAt,
                  candidates,
                }),
              )
              if (mode === 'expired') yield* TestClock.adjust(fixture.protocol.inferenceValidityMs)
              if (mode === 'expired-late-result') yield* TestClock.adjust(fixture.protocol.inferenceValidityMs + 1_000)
              if (mode === 'expired-future-clock') yield* TestClock.adjust(fixture.protocol.inferenceValidityMs + 500)
              if (mode === 'future-clock') yield* TestClock.adjust(-1)
              return {
                plan,
                result: mode === 'corrupt' ? { ...saved, resultHash: 'a'.repeat(64) } : saved,
                dispatches: [],
              }
            }),
        }),
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.die('No provider read'),
          recordAll: () => Effect.die('No paid inference'),
          abandon: () => Effect.die('No abandonment'),
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => Effect.die('No provider call') })),

        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
        Effect.provide(NodeServices.layer),
      ),
    )
    expect(result).toMatchObject({
      failure: {
        _tag: 'JevAwaitingEvidence',
        readiness,
        message: mode === 'pending' ? 'Jev batch is awaiting its durable result' : `Jev batch unavailable: ${reason}`,
        ...(mode === 'pending'
          ? {
              availableAt: utcInstantFromEpochMillis(
                Date.parse(fixture.observation.payload.observedAt) + fixture.protocol.inferenceValidityMs,
              ),
            }
          : {}),
      },
    })
  })
  test.each([
    [JevPurpose.Entry, 'current', defaultJevProtocolDocument],
    [JevPurpose.Entry, 'single-candidate', { ...defaultJevProtocolDocument, candidateSymbols: ['AAPL'] }],
  ] as const)(
    '%s %s retains typed expiry and structured admission diagnostics',
    async (purpose, _label, protocolDocument) => {
      const fixture = nativeJevFixture(purpose, '2026-09-04T14:30:32.000Z', undefined, protocolDocument)
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      const logs: { message: unknown; annotations: Readonly<Record<string, unknown>> }[] = []
      const logger = Logger.make(({ message, fiber }) => {
        logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) })
      })
      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(fixture.observation.payload.observedAt)).pipe(
          Effect.andThen(
            evaluateJevObservation({
              cycleId: fixture.observation.payload.cycleId,
              authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
              protocol: fixture.protocol,
              portfolio: fixture.portfolio,
              snapshot: fixture.snapshot,
            }),
          ),
          Effect.result,
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('Observation admission must be owned by the batch store'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Effect.provideService(JevBatchStore, {
            pending: () => Effect.succeed([]),
            read: () => Effect.die('No batch was recorded'),
            complete: () => Effect.die('An expired admission cannot finalize an unrecorded batch'),
            finish: () => Effect.die('An expired admission cannot finalize an unrecorded batch'),
            begin: ({ plan }) =>
              TestClock.adjust(fixture.protocol.inferenceValidityMs + 100).pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.flatMap((now) =>
                  Effect.fail(
                    new JevBatchExpired({
                      batchId: plan.batchId,
                      cycleId: plan.cycleId,
                      observedAt: plan.observedAt,
                      expiresAt: plan.expiresAt,
                      checkedAt: utcInstantFromEpochMillis(now),
                    }),
                  ),
                ),
              ),
          }),
          Effect.provideService(JevEvaluationStore, {
            read: () => Effect.die('No request can exist'),

            recordAll: () => Effect.die('No inference can be recorded'),
            abandon: () => Effect.die('No inference can be abandoned'),
          }),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provideService(
            JevClient,
            entryProviderFixture({ evaluate: () => Effect.die('No provider call is allowed') }),
          ),

          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([logger])),
          Effect.provide(NodeServices.layer),
          Effect.provideService(Tracer.Tracer, tracer),
        ),
      )
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result))
        expect(result.failure).toMatchObject({ _tag: 'JevAwaitingEvidence', readiness: 'INFERENCE_EXPIRED' })
      const warning = logs.find(
        ({ message }) => Array.isArray(message) && message[0] === 'Jev observation expired before batch admission',
      )
      expect(warning?.annotations).toMatchObject({
        batchId: expect.stringMatching(/^[0-9a-f]{64}$/),
        cycleId: fixture.observation.payload.cycleId,
        observedAt: fixture.observation.payload.observedAt,
        expiresAt: utcInstantFromEpochMillis(
          Date.parse(fixture.observation.payload.observedAt) + fixture.protocol.inferenceValidityMs,
        ),
        checkedAt: utcInstantFromEpochMillis(
          Date.parse(fixture.observation.payload.observedAt) + fixture.protocol.inferenceValidityMs + 100,
        ),
        admissionLagMs: fixture.protocol.inferenceValidityMs + 100,
      })
      const planning = spans.find((span) => span.name === 'bayn.jev.batch-plan')
      expect(planning?.attributes.get('bayn.entry_timing.input_available_at')).toBe(
        fixture.observation.payload.observedAt,
      )
      expect(planning?.attributes.get('bayn.entry_timing.snapshot_hash')).toBe(fixture.snapshot.manifest.contentHash)
      expect(planning?.attributes.get('bayn.entry_timing.batch_id')).toMatch(/^[0-9a-f]{64}$/)
      expect(planning?.attributes.get('bayn.entry_timing.observation_hash')).toBe(fixture.observation.contentHash)
      if (purpose === JevPurpose.Entry)
        expect(planning?.attributes.get('bayn.entry_timing.deterministic_selected_at')).toBe(
          fixture.observation.payload.observedAt,
        )
      else expect(planning?.attributes.has('bayn.entry_timing.deterministic_selected_at')).toBe(false)
    },
  )
})

describe('loadNativeEntryObservation short eligibility scoping', () => {
  test('skips eligibility REST reads for stale prior-session LONG stops and active SHORT stops while preserving active LONG-only reads', async () => {
    const f = xenonEntryFixture(true, 1)
    const protocol = candidateJevProtocolV59Document
    const basePortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: f.portfolio.brokerState,
        concurrentDisjointPositions: true,
      }),
    )
    const planned = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(
        {
          protocol,
          snapshot: f.snapshot,
          portfolio: basePortfolio,
          xenonHistory: f.observation.payload.xenonHistory!,
        },
        { graceMinutes: 2, eligibleF1Hedge: () => true },
      ),
    )
    const longLeg = planned.find((ctx) => ctx.order.side === 'LONG')?.order.symbol
    const shortLeg = planned.find((ctx) => ctx.order.side === 'SHORT')?.order.symbol
    if (longLeg === undefined || shortLeg === undefined) throw new Error('Expected both LONG and SHORT Xenon legs')
    const baseShorts = [
      ...new Set(planned.filter((ctx) => ctx.order.side === 'SHORT').map((ctx) => ctx.order.symbol)),
    ].sort()
    const expectedF1HedgePeers = ['AAPL', 'AMZN', 'GOOGL', 'MSFT', 'NFLX', 'TSLA']
    expect(baseShorts).toEqual(['AAPL'])
    const observedAt = f.snapshot.manifest.observedAt
    const staleAt = new Date(Date.parse(observedAt) - 24 * 60 * 60 * 1_000).toISOString()

    const runWithStopped = async (
      sessionStoppedSides: readonly {
        readonly symbol: string
        readonly side: 'LONG' | 'SHORT'
        readonly stoppedAt: string
      }[],
    ) => {
      const requested: string[][] = []
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          brokerState: f.portfolio.brokerState,
          concurrentDisjointPositions: true,
          ...(sessionStoppedSides.length > 0 ? { sessionStoppedSides } : {}),
        }),
      )
      await Effect.runPromise(
        loadNativeEntryObservation(
          {
            cycleId: f.draft.identity.cycleId,
            authorityGenerationHash: f.observation.payload.authorityGenerationHash,
            protocol,
            portfolio,
            xenonHistory: f.observation.payload.xenonHistory!,
          },
          f.snapshot.manifest.rangeEndAt,
          Effect.succeed(f.snapshot),
          (symbols) => {
            requested.push([...symbols])
            return Effect.succeed(f.observation.payload.equityShortEligibility!)
          },
        ).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
            readXenonWindow: () => Effect.succeed(null),
          }),
        ),
      )
      return requested.flat()
    }

    // Stale prior-session LONG stop must NOT trigger an extra eligibility REST fetch for longLeg,
    // while F1 SHORT hedge preloads all liquid MEGACAP_TECH hedge substitutes.
    expect(await runWithStopped([{ symbol: longLeg, side: 'LONG', stoppedAt: staleAt }])).toEqual(expectedF1HedgePeers)
    // Active same-session LONG-only stop MUST still fetch short eligibility for replay parity.
    expect(await runWithStopped([{ symbol: longLeg, side: 'LONG', stoppedAt: observedAt }])).toEqual(
      [...new Set([...expectedF1HedgePeers, longLeg])].sort(),
    )
    // Active same-session SHORT stop MUST skip eligibility fetch for that symbol.
    expect(await runWithStopped([{ symbol: shortLeg, side: 'SHORT', stoppedAt: observedAt }])).toEqual(
      expectedF1HedgePeers.filter((s) => s !== shortLeg),
    )
    // Both LONG and SHORT actively stopped MUST skip eligibility fetch for that symbol.
    expect(
      await runWithStopped([
        { symbol: longLeg, side: 'LONG', stoppedAt: observedAt },
        { symbol: longLeg, side: 'SHORT', stoppedAt: observedAt },
      ]),
    ).toEqual(expectedF1HedgePeers)
  })

  test('compileJevEntry skipMarketDataBindings omits market-data bindings and materializes byte-identical output', () => {
    const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
    const evidence = nativeJevDecisionEvidence(fixture)
    const decision = Result.getOrThrow(decideJevEntry(evidence))
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(
        fixture.draft,
        fixture.protocol,
        fixture.snapshot.manifest.calendar,
        fixture.snapshot.manifest.observedAt,
        decision.selectedSymbols,
        IntradaySnapshotPurpose.EntryPricing,
      ),
    )
    const pricingSnapshot = streamingFixtureFromRaw(
      {
        bars: [],
        quotes: decision.selectedSymbols.map((symbol) => fixture.snapshot.latestQuotes[symbol]!),
        trades: fixture.snapshot.trades.filter((trade) => decision.selectedSymbols.includes(trade.symbol)),
      },
      pricingQuery,
    ).snapshot

    const persistSpy = spyOn(intradayVerification, 'persistIntradayRecordRows')
    try {
      const unbound = Result.getOrThrow(
        compileJevEntry(decision, fixture.snapshot, pricingSnapshot, { skipMarketDataBindings: true }),
      )
      expect(persistSpy).toHaveBeenCalledTimes(0)
      expect('executionMarketData' in unbound).toBe(false)
      expect('decisionMarketData' in unbound).toBe(false)
      expect('executionMarketDataRows' in unbound).toBe(false)

      const materialized = Result.getOrThrow(
        materializeCompiledJevEntryBindings(unbound, fixture.snapshot, pricingSnapshot),
      )
      expect(persistSpy).toHaveBeenCalledTimes(1)

      const eager = Result.getOrThrow(compileJevEntry(decision, fixture.snapshot, pricingSnapshot))
      expect(materialized).toEqual(eager)
      expect(Result.getOrThrow(canonicalHashV1Result(materialized))).toBe(
        Result.getOrThrow(canonicalHashV1Result(eager)),
      )
    } finally {
      persistSpy.mockRestore()
    }
  })
})
