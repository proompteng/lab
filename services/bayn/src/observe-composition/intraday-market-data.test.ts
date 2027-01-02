import { expect, test } from 'bun:test'
import { Effect, Deferred, Exit, Fiber, Logger, Metric, Result, Schema } from 'effect'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'

import { operationalError, retryableOperationalError } from '../errors'
import {
  IntradayIngestionDelayDirection,
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
} from '../market-data/intraday/model'
import { strictParseOptions } from '../schemas'
import { ExecutionMarketDataBindingSchema } from '../shadow-decision-contract'
import { isOwnedExecutionMarketDataBinding } from '../shadow-decision-contract/market-data-binding'
import {
  ActiveExecutionStages,
  ExecutionStageTimings,
  type ActiveExecutionStage,
  type ExecutionStageTiming,
} from '../telemetry'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { streamingFixture, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { adverseClosingQuotePrices, executionMarketDataBinding, loadIntradaySnapshot } from './intraday-market-data'

test.each([undefined, IntradaySnapshotPurpose.EntryPricing, IntradaySnapshotPurpose.Liquidation])(
  'loads the %s snapshot lazily with one measured source request',
  async (purpose) => {
    const fixture = streamingFixture()
    const query = { ...fixture.query, ...(purpose === undefined ? {} : { purpose }) }
    const timings = new Map<string, ExecutionStageTiming>()
    let calls = 0
    const marketData: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die('Unexpected reference read'),
      loadSnapshot: (actualQuery) => {
        calls += 1
        expect(actualQuery).toEqual(query)
        return TestClock.adjust(25).pipe(Effect.as(fixture.snapshot))
      },
    }
    const program = loadIntradaySnapshot(marketData, query)
    expect(calls).toBe(0)
    const actual = await Effect.runPromise(
      program.pipe(Effect.provideService(ExecutionStageTimings, timings), Effect.provide(TestClock.layer())),
    )
    expect(calls).toBe(1)
    expect(actual).toBe(fixture.snapshot)
    expect([...timings.values()]).toEqual([
      {
        stage: 'bayn.market-data.snapshot',
        dependency: 'market-data',
        operation: purpose ?? 'signal',
        count: 1,
        inclusiveElapsedMs: 25,
        maxElapsedMs: 25,
        failures: 0,
        interruptions: 0,
      },
    ])
  },
)

test('retains a snapshot source failure without reading a replacement', async () => {
  const { query } = streamingFixture()
  const failure = operationalError({ component: 'market-data', operation: 'snapshot', message: 'source unavailable' })
  let calls = 0
  const marketData: IntradayMarketDataService = {
    check: Effect.void,
    verifyReference: () => Effect.die('Unexpected reference read'),
    loadSnapshot: () => Effect.sync(() => (calls += 1)).pipe(Effect.andThen(Effect.fail(failure))),
  }
  const result = await Effect.runPromise(loadIntradaySnapshot(marketData, query).pipe(Effect.result))
  expect(result).toEqual(Result.fail(failure))
  expect(calls).toBe(1)
})

test('cancels the owned snapshot read once and clears its active diagnostic stage', async () => {
  const { query } = streamingFixture()
  const timings = new Map<string, ExecutionStageTiming>()
  const active = new Map<symbol, ActiveExecutionStage>()
  let finalized = 0
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const marketData: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: () => Effect.die('Unexpected reference read'),
        loadSnapshot: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Effect.sync(() => (finalized += 1))),
          ),
      }
      const fiber = yield* loadIntradaySnapshot(marketData, query).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      yield* TestClock.adjust(25)
      yield* Fiber.interrupt(fiber)
      return yield* Fiber.await(fiber)
    }).pipe(
      Effect.provideService(ExecutionStageTimings, timings),
      Effect.provideService(ActiveExecutionStages, active),
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  expect(finalized).toBe(1)
  expect(active.size).toBe(0)
  expect([...timings.values()]).toMatchObject([
    { stage: 'bayn.market-data.snapshot', count: 1, maxElapsedMs: 25, interruptions: 1, failures: 0 },
  ])
})

test('caches owned execution market data binding with exact schema parity and owned provenance', () => {
  const { snapshot } = streamingFixture()
  const first = Result.getOrThrow(executionMarketDataBinding(snapshot))
  const second = Result.getOrThrow(executionMarketDataBinding(snapshot))
  expect(second).toBe(first)
  expect(isOwnedExecutionMarketDataBinding(first)).toBe(true)
  expect(Object.isFrozen(first)).toBe(true)

  const { schemaVersion, ...material } = snapshot.manifest
  const decoded = Result.getOrThrow(
    Schema.decodeUnknownResult(
      ExecutionMarketDataBindingSchema,
      strictParseOptions,
    )({
      ...material,
      schemaVersion: 'bayn.execution-market-data-binding.v3',
      snapshotSchemaVersion: schemaVersion,
    }),
  )
  expect(first).toEqual(decoded)

  // Cloned (non-owned, unfrozen) snapshot bypasses the owned cache and provenance flag.
  const clonedSnapshot = structuredClone(snapshot)
  const fromClone = Result.getOrThrow(executionMarketDataBinding(clonedSnapshot))
  expect(fromClone).not.toBe(first)
  expect(isOwnedExecutionMarketDataBinding(fromClone)).toBe(false)
  expect(fromClone).toEqual(decoded)
})

const snapshotStageMetricCounts = (metrics: string) =>
  metrics
    .split('\n')
    .filter(
      (line) =>
        line.startsWith('bayn_operation_duration_seconds_count{') &&
        line.includes('stage="bayn.market-data.snapshot"') &&
        line.includes('operation="LIQUIDATION"'),
    )

test('always records snapshot failures as failed rather than pending', async () => {
  const fixture = streamingFixture()
  const query = { ...fixture.query, purpose: IntradaySnapshotPurpose.Liquidation }
  const symbolQuoteNotReady = retryableOperationalError({
    component: 'market-data',
    operation: 'load',
    message: 'Streaming snapshot verification failed',
    cause: new IntradaySnapshotFailure({
      reason: 'not-ready',
      message: 'intraday snapshot lacks a post-range quote for every symbol',
      facts: { symbol: 'MSFT' },
    }),
  })
  const projectionNotReady = retryableOperationalError({
    component: 'market-data',
    operation: 'load',
    message: 'Streaming snapshot verification failed',
    cause: new IntradaySnapshotFailure({
      reason: 'not-ready',
      message: 'Streaming projection has no complete retained cut for this observation',
    }),
  })
  const rowsFailure = retryableOperationalError({
    component: 'market-data',
    operation: 'load',
    message: 'Streaming snapshot verification failed',
    cause: new IntradaySnapshotFailure({
      reason: 'rows',
      message: 'Streaming partition contains rejected input',
      facts: { symbol: 'MSFT' },
    }),
  })
  const freshnessFailure = retryableOperationalError({
    component: 'market-data',
    operation: 'load',
    message: 'Streaming snapshot verification failed',
    cause: new IntradaySnapshotFailure({
      reason: 'freshness',
      message: 'intraday evidence does not match its declared feed delay',
      ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
      facts: { symbol: 'MSFT' },
    }),
  })
  const kafkaFailure = retryableOperationalError({
    component: 'market-data',
    operation: 'load',
    message: 'Kafka market projection is not ready',
  })

  const timings = new Map<string, ExecutionStageTiming>()
  const metrics = await Effect.runPromise(
    Effect.gen(function* () {
      for (const failure of [symbolQuoteNotReady, projectionNotReady, rowsFailure, freshnessFailure, kafkaFailure]) {
        const marketData: IntradayMarketDataService = {
          check: Effect.void,
          verifyReference: () => Effect.die('Unexpected reference read'),
          loadSnapshot: () => Effect.fail(failure),
        }
        const result = yield* loadIntradaySnapshot(marketData, query).pipe(Effect.result)
        expect(result).toEqual(Result.fail(failure))
      }
      return yield* PrometheusMetrics.format()
    }).pipe(
      Effect.provideService(ExecutionStageTimings, timings),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(timings.get('bayn.market-data.snapshot:LIQUIDATION')).toMatchObject({
    count: 5,
    failures: 5,
    interruptions: 0,
  })
  const counts = snapshotStageMetricCounts(metrics)
  expect(counts).toHaveLength(1)
  expect(counts[0]).toMatch(/outcome="failed".*} 5$/)
})

test('adverseClosingQuotePrices corroborates >20bp one-sided IEX spreads with fresh trade print or priorBarCloseMicros while still rejecting stub bids', () => {
  const base = streamingFixture()
  const symbol = base.query.universe[0]!
  const {
    candidateEvidencePolicy: _dropCandidatePolicy,
    candidateSymbols: _dropCandidateSymbols,
    ...baseQuery
  } = base.query
  const liquidationQuery = { ...baseQuery, symbols: [symbol], purpose: IntradaySnapshotPurpose.Liquidation }
  const observedAt = base.query.observedAt
  const freshTradeAt = new Date(Date.parse(observedAt) - 2_000).toISOString()
  const rawBase = makeJevMarketTestSnapshot(
    base.protocol,
    { ...liquidationQuery, archiveWatermarks: [] },
    { [symbol]: 0.02 },
    10,
  )

  const buildLiquidationSnapshot = (bidPrice: number, askPrice: number) =>
    streamingFixtureFromRaw(
      {
        ...rawBase,
        quotes: rawBase.quotes.map((quote) => (quote.symbol === symbol ? { ...quote, bidPrice, askPrice } : quote)),
      },
      liquidationQuery,
    ).snapshot

  // Wide 176bp one-sided IEX ask on LONG ($267.25 x $272.00) with no anchor fails closed.
  const wideLongSnapshot = buildLiquidationSnapshot(267.25, 272.0)
  expect(
    Result.isFailure(adverseClosingQuotePrices(wideLongSnapshot, [symbol], { positionSides: { [symbol]: 'LONG' } })),
  ).toBe(true)

  // With a fresh trade print at $267.30, LONG bid ($267.25, 1.9bp below anchor) is corroborated and executable!
  const withTrade = adverseClosingQuotePrices(wideLongSnapshot, [symbol], {
    positionSides: { [symbol]: 'LONG' },
    trades: {
      [symbol]: {
        priceMicros: 267_300_000n,
        eventAt: freshTradeAt,
        ingestedAt: freshTradeAt,
      },
    },
  })
  expect(Result.isSuccess(withTrade)).toBe(true)
  if (Result.isSuccess(withTrade)) {
    expect(withTrade.success.bidPriceMicros[symbol]).toBe('267250000')
    expect(withTrade.success.askPriceMicros[symbol]).toBe('272000000')
  }

  // With priorBarCloseMicros at $267.30 (urgent bar-anchored fallback when no recent trade print exists), LONG succeeds!
  const withBar = adverseClosingQuotePrices(wideLongSnapshot, [symbol], {
    positionSides: { [symbol]: 'LONG' },
    priorBarCloseMicros: { [symbol]: 267_300_000n },
  })
  expect(Result.isSuccess(withBar)).toBe(true)

  // Wide 423bp one-sided IEX bid on SHORT ($96.00 x $100.15) with fresh trade at $100.10 corroborates ask ($100.15, 5bp)!
  const wideShortSnapshot = buildLiquidationSnapshot(96.0, 100.15)
  const shortWithTrade = adverseClosingQuotePrices(wideShortSnapshot, [symbol], {
    positionSides: { [symbol]: 'SHORT' },
    trades: {
      [symbol]: {
        priceMicros: 100_100_000n,
        eventAt: freshTradeAt,
        ingestedAt: freshTradeAt,
      },
    },
  })
  expect(Result.isSuccess(shortWithTrade)).toBe(true)

  // Stub-bid blowup ($254.47 x $267.40 vs $267.30 fresh trade -> 480bp adverse) MUST remain rejected!
  const stubBidSnapshot = buildLiquidationSnapshot(254.47, 267.4)
  const stubRejected = adverseClosingQuotePrices(stubBidSnapshot, [symbol], {
    positionSides: { [symbol]: 'LONG' },
    trades: {
      [symbol]: {
        priceMicros: 267_300_000n,
        eventAt: freshTradeAt,
        ingestedAt: freshTradeAt,
      },
    },
  })
  expect(Result.isFailure(stubRejected)).toBe(true)
})
