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
import { streamingFixture } from '../testing/streaming-market-fixture'
import { executionMarketDataBinding, isPendingSymbolQuoteFailure, loadIntradaySnapshot } from './intraday-market-data'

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

test('classifies only opted-in per-symbol not-ready quote waits as pending', async () => {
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

  const optedInTimings = new Map<string, ExecutionStageTiming>()
  const optedInMetrics = await Effect.runPromise(
    Effect.gen(function* () {
      for (const failure of [symbolQuoteNotReady, projectionNotReady, rowsFailure, freshnessFailure, kafkaFailure]) {
        const marketData: IntradayMarketDataService = {
          check: Effect.void,
          verifyReference: () => Effect.die('Unexpected reference read'),
          loadSnapshot: () => Effect.fail(failure),
        }
        const result = yield* loadIntradaySnapshot(marketData, query, {
          isPendingError: isPendingSymbolQuoteFailure,
        }).pipe(Effect.result)
        expect(result).toEqual(Result.fail(failure))
      }
      return yield* PrometheusMetrics.format()
    }).pipe(
      Effect.provideService(ExecutionStageTimings, optedInTimings),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(optedInTimings.get('bayn.market-data.snapshot:LIQUIDATION')).toMatchObject({
    count: 5,
    failures: 4,
    interruptions: 0,
  })
  const optedInCounts = snapshotStageMetricCounts(optedInMetrics)
  expect(optedInCounts).toHaveLength(2)
  expect(optedInCounts.find((line) => line.includes('outcome="pending"'))).toMatch(/} 1$/)
  expect(optedInCounts.find((line) => line.includes('outcome="failed"'))).toMatch(/} 4$/)

  const strictTimings = new Map<string, ExecutionStageTiming>()
  const strictMetrics = await Effect.runPromise(
    Effect.gen(function* () {
      const marketData: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: () => Effect.die('Unexpected reference read'),
        loadSnapshot: () => Effect.fail(symbolQuoteNotReady),
      }
      const result = yield* loadIntradaySnapshot(marketData, query).pipe(Effect.result)
      expect(result).toEqual(Result.fail(symbolQuoteNotReady))
      return yield* PrometheusMetrics.format()
    }).pipe(
      Effect.provideService(ExecutionStageTimings, strictTimings),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(strictTimings.get('bayn.market-data.snapshot:LIQUIDATION')).toMatchObject({
    count: 1,
    failures: 1,
    interruptions: 0,
  })
  const strictCounts = snapshotStageMetricCounts(strictMetrics)
  expect(strictCounts).toHaveLength(1)
  expect(strictCounts.find((line) => line.includes('outcome="failed"'))).toMatch(/} 1$/)
})
