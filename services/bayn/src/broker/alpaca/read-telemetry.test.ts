import { describe, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { Cause, Clock, Effect, Exit, Fiber, Layer, Logger, Metric, Option, Redacted, Result, Tracer } from 'effect'
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'
import { NodeHttpClient } from '@effect/platform-node'
import { OtlpMetrics, OtlpSerialization, PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'

import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../connection'
import { BrokerEnvironment, BrokerProvider } from '../identity'
import { BrokerPollFailureReason, BrokerReadError, BrokerReadErrorKind } from './failures'
import { make } from './http'
import { AssetReadPurpose, OrderCollection, SortDirection } from './model'
import { orderResponse } from './order-response.fixture'
import { makeBrokerObservationBudget } from './poll-budget'
import {
  AlpacaReadFailureKind,
  BrokerObservationCaptureFailureReason,
  BrokerObservationCaptureOutcome,
  QuarterHourWindow,
  classifyAlpacaReadFailureKind,
  classifyBrokerCaptureFailure,
  classifyQuarterHourWindow,
  recordBrokerObservationCaptureOutcome,
} from './read-telemetry'

const baseConnection = Result.getOrThrow(
  decodeBrokerConnection({
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    baseUrl: alpacaSandboxBaseUrl,
    expectedAccountId: 'e6fe16f3-64a4-4921-8928-cadf02f92f98',
    key: Redacted.make('private-api-key-token'),
    secret: Redacted.make('private-api-secret-token'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    operationTimeoutMs: 30_000,
    retryAttempts: 2,
  }),
)

const first90sStart = Date.parse('2026-12-18T15:00:05.000Z')
const outsideStart = Date.parse('2026-12-18T15:05:00.000Z')
const calendarQuery = { start: '2026-12-18', end: '2026-12-18' } as const
const calendarBody = JSON.stringify([
  { date: '2026-12-18', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
])
const historyQuery = {
  status: OrderCollection.All,
  direction: SortDirection.Descending,
  limit: 500,
  until: '2026-12-18T15:00:03.631Z',
}
const ordersBody = JSON.stringify([orderResponse])
const accountConfigBody = JSON.stringify({ fractional_trading: true, no_shorting: false })
const err429 = JSON.stringify({ code: 42910000, message: 'rate limit exceeded' })
const err503 = JSON.stringify({ code: 50310000, message: 'service unavailable' })

const metricValue = (metrics: string, name: string, labels: Readonly<Record<string, string>>): number => {
  const escapedName = name.replaceAll('.', '\\.')
  const lookaheads = Object.entries(labels)
    .map(([key, value]) => `(?=[^\\n]*${key}="${value}")`)
    .join('')
  const pattern = new RegExp(`^${escapedName}\\{${lookaheads}[^\\n]*\\} ([0-9.eE+-]+)$`, 'gm')
  let total = 0
  for (const match of metrics.matchAll(pattern)) total += Number(match[1])
  return total
}

const runWithTelemetry = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  client: HttpClient.HttpClient,
  startTimeMs: number,
  registry: Metric.MetricRegistry = new Map(),
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startTimeMs)
      return yield* effect
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provideService(Metric.MetricRegistry, registry),
      Effect.provide(Logger.layer([])),
    ),
  )

type ScriptSpec =
  | { readonly kind: 'stall'; readonly finalizeMs?: number }
  | {
      readonly kind: 'response'
      readonly afterMs?: number
      readonly status?: number
      readonly headers?: Readonly<Record<string, string>>
      readonly body?: string
      readonly bodyDelayMs?: number
      readonly bodyStall?: boolean
    }

const makeScriptClient = (specs: readonly ScriptSpec[], defaultBody = ordersBody) => {
  const stats = { calls: 0, canceled: 0, bodyCanceled: 0, inFlight: 0, maxInFlight: 0 }
  const client = HttpClient.make((request) => {
    const attempt = ++stats.calls
    const spec = specs[Math.min(attempt - 1, specs.length - 1)]!
    stats.inFlight++
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
    if (spec.kind === 'stall') {
      const cleanup = (spec.finalizeMs === undefined ? Effect.void : Effect.sleep(spec.finalizeMs)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            stats.inFlight--
            stats.canceled++
          }),
        ),
      )
      return Effect.never.pipe(Effect.ensuring(cleanup))
    }
    const wait = spec.afterMs === undefined ? Effect.void : Effect.sleep(spec.afterMs)
    return wait.pipe(
      Effect.map(() => {
        stats.inFlight--
        const response = HttpClientResponse.fromWeb(
          request,
          new Response(spec.body ?? defaultBody, {
            status: spec.status ?? 200,
            headers: {
              'content-type': 'application/json',
              'x-request-id': `private-req-${attempt}`,
              ...spec.headers,
            },
          }),
        )
        if (spec.bodyStall) {
          return Object.defineProperty(response, 'json', {
            value: Effect.never.pipe(Effect.ensuring(Effect.sync(() => stats.bodyCanceled++))),
          })
        }
        if (spec.bodyDelayMs !== undefined) {
          return Object.defineProperty(response, 'json', {
            value: Effect.sleep(spec.bodyDelayMs).pipe(Effect.as(JSON.parse(spec.body ?? defaultBody))),
          })
        }
        return response
      }),
    )
  })
  return { client, stats }
}

const assertNoSecretsOrIds = (output: string) => {
  for (const forbidden of [
    'private-api-key-token',
    'private-api-secret-token',
    'private-req-',
    baseConnection.expectedAccountId,
    orderResponse.id,
    orderResponse.client_order_id,
    orderResponse.symbol,
    baseConnection.baseUrl,
    baseConnection.proxyUrl,
    'NVDA',
    'AAPL',
  ]) {
    expect(output).not.toContain(forbidden)
  }
}

describe('quarter-hour window classification and hostile-input safety', () => {
  test.each([
    ['2026-12-18T15:00:00.000Z', QuarterHourWindow.First90s],
    ['2026-12-18T15:01:29.999Z', QuarterHourWindow.First90s],
    ['2026-12-18T15:01:30.000Z', QuarterHourWindow.Outside],
    ['2026-12-18T15:14:59.999Z', QuarterHourWindow.Outside],
    ['2026-12-18T15:15:00.000Z', QuarterHourWindow.First90s],
    ['2026-12-18T15:30:00.000Z', QuarterHourWindow.First90s],
    ['2026-12-18T15:45:00.000Z', QuarterHourWindow.First90s],
    ['2026-12-18T15:46:30.000Z', QuarterHourWindow.Outside],
  ])('classifies %s as %s', (iso, expected) => {
    expect(classifyQuarterHourWindow(Date.parse(iso))).toBe(expected)
  })

  test('handles non-finite timestamps and negative offsets safely', () => {
    expect(classifyQuarterHourWindow(Number.NaN)).toBe(QuarterHourWindow.Outside)
    expect(classifyQuarterHourWindow(Number.POSITIVE_INFINITY)).toBe(QuarterHourWindow.Outside)
    expect(classifyQuarterHourWindow(Number.NEGATIVE_INFINITY)).toBe(QuarterHourWindow.Outside)
    expect(classifyQuarterHourWindow(-1)).toBe(QuarterHourWindow.Outside)
    expect(classifyQuarterHourWindow(-900_000)).toBe(QuarterHourWindow.First90s)
  })

  test('classifiers reject hostile getters, revoked proxies, and unknown values', () => {
    let getterCalls = 0
    const throwingGetter = () => {
      getterCalls++
      throw new Error('must not invoke getter')
    }
    const errorWithGetters = new Error('private-error-message')
    Object.defineProperties(errorWithGetters, {
      kind: { get: throwingGetter },
      operation: { get: throwingGetter },
      pollFailureReason: { get: throwingGetter },
    })
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    const unknownEnumError = Object.assign(new Error('private'), {
      kind: 'UNLISTED_KIND',
      operation: 'AAPL-orders',
      pollFailureReason: 'UNLISTED_REASON',
    })

    for (const candidate of [undefined, null, 'private', errorWithGetters, revoked.proxy, unknownEnumError]) {
      expect(classifyAlpacaReadFailureKind(candidate)).toBe(AlpacaReadFailureKind.Other)
      expect(classifyBrokerCaptureFailure(candidate)).toEqual({
        failureReason: BrokerObservationCaptureFailureReason.Other,
        operation: 'unknown',
      })
    }
    expect(getterCalls).toBe(0)

    const snapshotRejected = new BrokerReadError({
      operation: 'preflight',
      kind: BrokerReadErrorKind.Timeout,
      retryable: true,
      message: 'private',
      pollFailureReason: BrokerPollFailureReason.SnapshotRejected,
    })
    expect(classifyBrokerCaptureFailure(snapshotRejected)).toEqual({
      failureReason: BrokerObservationCaptureFailureReason.SnapshotRejected,
      operation: 'preflight',
    })
  })
})

describe('Alpaca read transport telemetry', () => {
  const traceReads = () => {
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        if (span.name === 'bayn.alpaca.read') spans.push(span)
        return span
      },
    })
    return { readSpans: spans, tracer }
  }

  test('mixed fast reads and fast 503 recovery isolate reused Effects and attribute start window', async () => {
    const { readSpans, tracer } = traceReads()
    const { client } = makeScriptClient(
      [
        { kind: 'response', afterMs: 200, bodyDelayMs: 40, body: accountConfigBody },
        { kind: 'response', afterMs: 120, status: 503, body: err503 },
        { kind: 'response', afterMs: 150, bodyDelayMs: 30, body: accountConfigBody },
        { kind: 'response', afterMs: 100, bodyDelayMs: 25, body: ordersBody },
        { kind: 'response', afterMs: 80, bodyDelayMs: 10, body: calendarBody },
      ],
      accountConfigBody,
    )
    const startAcrossBoundary = Date.parse('2026-12-18T15:01:28.000Z')
    await runWithTelemetry(
      Effect.gen(function* () {
        const broker = yield* make(baseConnection)
        const configRead = broker.accountConfiguration
        // 1. Healthy fast read inside first_90s.
        const firstPending = yield* configRead.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(240)
        yield* Fiber.join(firstPending)
        // 2. Reused Effect with transient 503 -> 200 recovery inside first_90s.
        const secondPending = yield* configRead.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(300)
        yield* Fiber.join(secondPending)
        // 3. Move past :01:30.000 to verify outside window classification.
        yield* TestClock.setTime(outsideStart)
        const historyPending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(125)
        yield* Fiber.join(historyPending)
        const calPending = yield* broker
          .marketCalendar(calendarQuery)
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(90)
        yield* Fiber.join(calPending)

        const metrics = yield* PrometheusMetrics.format()
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'account-configuration',
            retry_policy: 'ordinary',
            window: 'first_90s',
            outcome: 'succeeded',
            failure_kind: 'none',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'account-configuration',
            retry_policy: 'ordinary',
            window: 'first_90s',
            outcome: 'recovered',
            failure_kind: 'none',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'account-configuration',
            pool: 'primary',
            window: 'first_90s',
            outcome: 'transient_status',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'account-configuration',
            pool: 'primary',
            window: 'first_90s',
            outcome: 'succeeded',
          }),
        ).toBe(2)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'orders',
            retry_policy: 'order-history',
            window: 'outside',
            outcome: 'succeeded',
            failure_kind: 'none',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'market-calendar',
            retry_policy: 'market-calendar',
            window: 'outside',
            outcome: 'succeeded',
            failure_kind: 'none',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_phase_duration_seconds_sum', {
            operation: 'account-configuration',
            window: 'first_90s',
            phase: 'body',
            outcome: 'succeeded',
          }),
        ).toBeCloseTo(0.07, 6)
        assertNoSecretsOrIds(metrics)
        expect(readSpans).toHaveLength(4)
        expect(readSpans.map((span) => span.attributes.get('broker.operation'))).toEqual([
          'account-configuration',
          'account-configuration',
          'orders',
          'market-calendar',
        ])
        expect(readSpans[0]?.attributes.get('broker.read.window')).toBe('first_90s')
        expect(readSpans[0]?.attributes.get('broker.read.attempts')).toBe(1)
        expect(readSpans[0]?.attributes.get('broker.read.outcome')).toBe('succeeded')
        expect(readSpans[1]?.attributes.get('broker.read.attempts')).toBe(2)
        expect(readSpans[1]?.attributes.get('broker.read.outcome')).toBe('recovered')
        expect(readSpans[2]?.attributes.get('broker.read.window')).toBe('outside')
        expect(readSpans[2]?.attributes.get('broker.read.retry_policy')).toBe('order-history')
      }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
      client,
      startAcrossBoundary,
    )
  })

  test('6s header recovery attributes start window across :01:30 boundary and separates primary vs isolated attempts', async () => {
    const startAcrossBoundary = Date.parse('2026-12-18T15:01:28.000Z')
    const { client, stats } = makeScriptClient([
      { kind: 'stall' },
      { kind: 'response', afterMs: 6_000, bodyDelayMs: 50, body: ordersBody },
    ])
    await runWithTelemetry(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        yield* budget.beginCapture
        const startedAt = yield* Clock.currentTimeMillis
        const broker = yield* make(baseConnection).pipe(
          Effect.provideService(HttpClient.HttpClient, budget.decorate(client)),
        )
        const pending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(5_000)
        expect(stats).toMatchObject({ calls: 2, canceled: 1, maxInFlight: 1 })
        yield* TestClock.adjust(6_050)
        const result = yield* Fiber.join(pending)
        expect(result.value).toHaveLength(1)
        expect(yield* budget.nextPollNotBeforeMs).toBe(startedAt + 1_200)

        const metrics = yield* PrometheusMetrics.format()
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'orders',
            retry_policy: 'order-history',
            pool: 'primary',
            window: 'first_90s',
            outcome: 'header_timeout',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'orders',
            retry_policy: 'order-history',
            pool: 'isolated',
            window: 'outside',
            outcome: 'succeeded',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'orders',
            retry_policy: 'order-history',
            window: 'first_90s',
            outcome: 'recovered',
            failure_kind: 'none',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_phase_duration_seconds_sum', {
            operation: 'orders',
            window: 'first_90s',
            phase: 'headers',
            outcome: 'failed',
          }),
        ).toBeCloseTo(5, 6)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_phase_duration_seconds_sum', {
            operation: 'orders',
            window: 'outside',
            phase: 'headers',
            outcome: 'succeeded',
          }),
        ).toBeCloseTo(6, 6)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_phase_duration_seconds_sum', {
            operation: 'orders',
            window: 'first_90s',
            phase: 'body',
            outcome: 'succeeded',
          }),
        ).toBeCloseTo(0.05, 6)
        assertNoSecretsOrIds(metrics)
      }),
      client,
      startAcrossBoundary,
    )
  })

  test('ordinary 6s header fails after 3x5s attempts without sharing header budget', async () => {
    const { client, stats } = makeScriptClient([{ kind: 'stall' }])
    await runWithTelemetry(
      Effect.gen(function* () {
        const broker = yield* make(baseConnection)
        const pending = yield* broker
          .orders({ status: OrderCollection.Open, limit: 500 })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(15_000)
        expect(yield* Fiber.join(pending)).toMatchObject({ kind: BrokerReadErrorKind.Transport })
        expect(stats).toMatchObject({ calls: 3, canceled: 3 })
        const metrics = yield* PrometheusMetrics.format()
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'orders',
            retry_policy: 'ordinary',
            pool: 'primary',
            window: 'first_90s',
            outcome: 'header_timeout',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'orders',
            retry_policy: 'ordinary',
            pool: 'isolated',
            window: 'first_90s',
            outcome: 'header_timeout',
          }),
        ).toBe(2)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'orders',
            retry_policy: 'ordinary',
            window: 'first_90s',
            outcome: 'failed',
            failure_kind: 'transport',
          }),
        ).toBe(1)
      }),
      client,
      first90sStart,
    )
  })

  test.each([
    {
      label: 'fast header + body stall',
      specs: [{ kind: 'response', afterMs: 200, bodyStall: true }] as const,
      calls: 1,
      timeoutMs: 2_000,
      bodyElapsed: 1.8,
    },
    {
      label: 'recovered 6s header + body stall',
      specs: [{ kind: 'stall' }, { kind: 'response', afterMs: 6_000, bodyStall: true }] as const,
      calls: 2,
      timeoutMs: 12_000,
      bodyElapsed: 1,
    },
  ])(
    '$label fails with timeout and never reports recovered or retries body',
    async ({ specs, calls, timeoutMs, bodyElapsed }) => {
      const { client, stats } = makeScriptClient(specs)
      await runWithTelemetry(
        Effect.gen(function* () {
          const broker = yield* make({ ...baseConnection, operationTimeoutMs: timeoutMs })
          const pending = yield* broker
            .orders(historyQuery)
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(timeoutMs)
          expect(yield* Fiber.join(pending)).toMatchObject({ kind: BrokerReadErrorKind.Timeout })
          expect(stats.calls).toBe(calls)
          expect(stats.bodyCanceled).toBe(1)
          const metrics = yield* PrometheusMetrics.format()
          expect(
            metricValue(metrics, 'bayn_alpaca_reads_total', {
              operation: 'orders',
              retry_policy: 'order-history',
              outcome: 'recovered',
            }),
          ).toBe(0)
          expect(
            metricValue(metrics, 'bayn_alpaca_reads_total', {
              operation: 'orders',
              retry_policy: 'order-history',
              outcome: 'failed',
              failure_kind: 'timeout',
            }),
          ).toBe(1)
          expect(
            metricValue(metrics, 'bayn_alpaca_read_phase_duration_seconds_sum', {
              operation: 'orders',
              phase: 'body',
              outcome: 'failed',
            }),
          ).toBeCloseTo(bodyElapsed, 6)
          expect(
            metricValue(metrics, 'bayn_operation_duration_seconds_count', {
              stage: 'bayn.alpaca.read.body',
              operation: 'orders',
              outcome: 'interrupted',
            }),
          ).toBe(1)
        }),
        client,
        first90sStart,
      )
    },
  )

  test('order-history stops retrying immediately on 429 and quota-backoff 503', async () => {
    for (const scenario of [
      {
        name: '429',
        specs: [{ kind: 'response', status: 429, headers: { 'retry-after': '10' }, body: err429 }] as const,
        expectedCalls: 1,
        expectedFailureKind: 'rate_limited',
        expectedAttemptOutcome: 'rate_limited',
        expectedBackoffMs: 10_000,
      },
      {
        name: '503 with Retry-After',
        specs: [{ kind: 'response', status: 503, headers: { 'retry-after': '12' }, body: err503 }] as const,
        expectedCalls: 1,
        expectedFailureKind: 'server',
        expectedAttemptOutcome: 'transient_status',
        expectedBackoffMs: 12_000,
      },
      {
        name: '503 with zero remaining quota',
        specs: [
          {
            kind: 'response',
            status: 503,
            headers: { 'x-ratelimit-limit': '200', 'x-ratelimit-remaining': '0' },
            body: err503,
          },
        ] as const,
        expectedCalls: 1,
        expectedFailureKind: 'server',
        expectedAttemptOutcome: 'transient_status',
        expectedBackoffMs: 60_000,
      },
      {
        name: 'stall then isolated 429',
        specs: [
          { kind: 'stall' },
          { kind: 'response', status: 429, headers: { 'retry-after': '15' }, body: err429 },
        ] as const,
        expectedCalls: 2,
        expectedFailureKind: 'rate_limited',
        expectedAttemptOutcome: 'rate_limited',
        expectedBackoffMs: 20_000,
      },
    ]) {
      const { client, stats } = makeScriptClient(scenario.specs)
      await runWithTelemetry(
        Effect.gen(function* () {
          const budget = yield* makeBrokerObservationBudget
          yield* budget.beginCapture
          const startedAt = yield* Clock.currentTimeMillis
          const broker = yield* make(baseConnection).pipe(
            Effect.provideService(HttpClient.HttpClient, budget.decorate(client)),
          )
          const pending = yield* broker
            .orders(historyQuery)
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
          if (scenario.specs[0]?.kind === 'stall') yield* TestClock.adjust(5_000)
          const failure = yield* Fiber.join(pending)
          expect(failure.kind, scenario.name).toBe(
            scenario.expectedFailureKind === 'rate_limited'
              ? BrokerReadErrorKind.RateLimited
              : BrokerReadErrorKind.Server,
          )
          expect(stats.calls, scenario.name).toBe(scenario.expectedCalls)
          expect(yield* budget.nextPollNotBeforeMs, scenario.name).toBe(startedAt + scenario.expectedBackoffMs)
          const metrics = yield* PrometheusMetrics.format()
          expect(
            metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
              operation: 'orders',
              retry_policy: 'order-history',
              outcome: scenario.expectedAttemptOutcome,
            }),
            scenario.name,
          ).toBe(1)
          expect(
            metricValue(metrics, 'bayn_alpaca_reads_total', {
              operation: 'orders',
              retry_policy: 'order-history',
              outcome: 'failed',
              failure_kind: scenario.expectedFailureKind,
            }),
            scenario.name,
          ).toBe(1)
        }),
        client,
        first90sStart,
      )
    }
  })

  test('entry-asset local deferral records 0 attempts and 1 rate_limited read; market-calendar 429 stops in 1 call', async () => {
    const { client, stats } = makeScriptClient([
      { kind: 'response', status: 429, headers: { 'retry-after': '10' }, body: err429 },
    ])
    await runWithTelemetry(
      Effect.gen(function* () {
        const broker = yield* make(baseConnection)
        const first = yield* broker.assetBySymbol('AAPL', AssetReadPurpose.EntryEligibility).pipe(Effect.flip)
        expect(first.kind).toBe(BrokerReadErrorKind.RateLimited)
        const deferred = yield* broker.assetBySymbol('AAPL', AssetReadPurpose.EntryEligibility).pipe(Effect.flip)
        expect(deferred.kind).toBe(BrokerReadErrorKind.RateLimited)
        const cal = yield* broker.marketCalendar(calendarQuery).pipe(Effect.flip)
        expect(cal.kind).toBe(BrokerReadErrorKind.RateLimited)
        expect(stats.calls).toBe(2)

        const metrics = yield* PrometheusMetrics.format()
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'asset-by-symbol',
            retry_policy: 'entry-asset',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'asset-by-symbol',
            retry_policy: 'entry-asset',
            outcome: 'failed',
            failure_kind: 'rate_limited',
          }),
        ).toBe(2)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation: 'market-calendar',
            retry_policy: 'market-calendar',
            outcome: 'rate_limited',
          }),
        ).toBe(1)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation: 'market-calendar',
            retry_policy: 'market-calendar',
            outcome: 'failed',
            failure_kind: 'rate_limited',
          }),
        ).toBe(1)
      }),
      client,
      outsideStart,
    )
  })

  test.each([
    {
      name: 'order-history 30s',
      isCalendar: false,
      query: historyQuery,
      timeoutMs: 30_000,
      deadlineMs: 23_000,
      calls: 3,
      failureKind: 'transport',
    },
    {
      name: 'order-history 12s',
      isCalendar: false,
      query: historyQuery,
      timeoutMs: 12_000,
      deadlineMs: 12_000,
      calls: 2,
      failureKind: 'timeout',
    },
    {
      name: 'ordinary 30s',
      isCalendar: false,
      query: { status: OrderCollection.Open, limit: 500 },
      timeoutMs: 30_000,
      deadlineMs: 15_000,
      calls: 3,
      failureKind: 'transport',
    },
    {
      name: 'market-calendar 5s',
      isCalendar: true,
      query: historyQuery,
      timeoutMs: 30_000,
      deadlineMs: 5_000,
      calls: 2,
      failureKind: 'timeout',
    },
  ])('permanent stall $name records header_timeout attempts and never interrupted', async (row) => {
    const { client, stats } = makeScriptClient([{ kind: 'stall' }])
    const { readSpans, tracer } = traceReads()
    await runWithTelemetry(
      Effect.gen(function* () {
        const broker = yield* make({ ...baseConnection, operationTimeoutMs: row.timeoutMs })
        const op: Effect.Effect<unknown, BrokerReadError> = row.isCalendar
          ? broker.marketCalendar(calendarQuery)
          : broker.orders(row.query)
        const pending = yield* op.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(row.deadlineMs)
        yield* Fiber.join(pending)
        expect(stats).toMatchObject({ calls: row.calls, canceled: row.calls, inFlight: 0 })
        const metrics = yield* PrometheusMetrics.format()
        const operation = row.isCalendar ? 'market-calendar' : 'orders'
        expect(readSpans).toHaveLength(1)
        expect(readSpans[0]?.attributes.get('broker.operation')).toBe(operation)
        expect(readSpans[0]?.attributes.get('broker.read.outcome')).toBe('failed')
        expect(readSpans[0]?.attributes.get('broker.read.failure_kind')).toBe(row.failureKind)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation,
            outcome: 'header_timeout',
          }),
        ).toBe(row.calls)
        expect(
          metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
            operation,
            outcome: 'interrupted',
          }),
        ).toBe(0)
        expect(
          metricValue(metrics, 'bayn_alpaca_reads_total', {
            operation,
            outcome: 'failed',
            failure_kind: row.failureKind,
          }),
        ).toBe(1)
      }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
      client,
      first90sStart,
    )
  })

  test.each(['attempt1', 'isolated', 'body'] as const)(
    'caller cancellation during %s records interrupted without retrying',
    async (stage) => {
      const entered = Promise.withResolvers<void>()
      let calls = 0
      const client = HttpClient.make((request) => {
        calls++
        if (stage === 'attempt1') {
          entered.resolve()
          return Effect.never
        }
        if (stage === 'isolated') {
          if (calls === 1) return Effect.never
          entered.resolve()
          return Effect.never
        }
        return Effect.succeed(
          Object.defineProperty(
            HttpClientResponse.fromWeb(request, new Response(ordersBody, { headers: { 'x-request-id': 'req' } })),
            'json',
            {
              value: Effect.suspend(() => {
                entered.resolve()
                return Effect.never
              }),
            },
          ),
        )
      })
      const { readSpans, tracer } = traceReads()
      await runWithTelemetry(
        Effect.gen(function* () {
          const broker = yield* make(baseConnection)
          const pending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
          if (stage === 'isolated') yield* TestClock.adjust(5_000)
          yield* Effect.promise(() => entered.promise)
          yield* TestClock.adjust(100)
          yield* Fiber.interrupt(pending)
          const exit = yield* Fiber.await(pending)
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          yield* TestClock.adjust(30_000)
          expect(calls).toBe(stage === 'isolated' ? 2 : 1)
          expect(readSpans).toHaveLength(1)
          expect(readSpans[0]?.attributes.get('broker.operation')).toBe('orders')
          expect(readSpans[0]?.attributes.get('broker.read.outcome')).toBe('interrupted')
          expect(readSpans[0]?.attributes.get('broker.read.failure_kind')).toBe('none')
          const metrics = yield* PrometheusMetrics.format()
          expect(
            metricValue(metrics, 'bayn_alpaca_reads_total', {
              operation: 'orders',
              outcome: 'interrupted',
              failure_kind: 'none',
            }),
          ).toBe(1)
          if (stage === 'body') {
            expect(
              metricValue(metrics, 'bayn_alpaca_read_phase_duration_seconds_count', {
                operation: 'orders',
                phase: 'body',
                outcome: 'interrupted',
              }),
            ).toBe(1)
          } else {
            expect(
              metricValue(metrics, 'bayn_alpaca_read_attempts_total', {
                operation: 'orders',
                pool: stage === 'isolated' ? 'isolated' : 'primary',
                outcome: 'interrupted',
              }),
            ).toBe(1)
            expect(
              metricValue(metrics, 'bayn_alpaca_read_phase_duration_seconds_count', {
                operation: 'orders',
                phase: 'headers',
                outcome: 'interrupted',
              }),
            ).toBe(1)
          }
        }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
        client,
        first90sStart,
      )
    },
  )

  test.each(['success', 'failure', 'defect', 'interrupt'] as const)(
    'throwing MetricRegistry never alters %s read outcome',
    async (mode) => {
      const defect = new Error('private-defect')
      const throwingRegistry: typeof Metric.MetricRegistry.Service = new Map()
      const originalGet = throwingRegistry.get.bind(throwingRegistry)
      throwingRegistry.get = (key) => {
        if (key.startsWith('bayn_alpaca_')) throw new Error('metric registry unavailable')
        return originalGet(key)
      }
      const client = HttpClient.make((request) => {
        if (mode === 'defect') return Effect.die(defect)
        if (mode === 'interrupt') return Effect.interrupt
        if (mode === 'failure') {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: new Error('reset') }),
            }),
          )
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(accountConfigBody, { headers: { 'x-request-id': 'req' } })),
        )
      })
      const exit = await runWithTelemetry(
        Effect.exit(Effect.flatMap(make({ ...baseConnection, retryAttempts: 0 }), (b) => b.accountConfiguration)),
        client,
        first90sStart,
        throwingRegistry,
      )
      if (mode === 'success') expect(Exit.isSuccess(exit)).toBe(true)
      else if (mode === 'failure') {
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
            kind: BrokerReadErrorKind.Transport,
          })
        }
      } else if (mode === 'defect') {
        expect(Exit.isFailure(exit) && exit.cause.reasons.some((r) => r._tag === 'Die' && r.defect === defect)).toBe(
          true,
        )
      } else {
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      }
    },
  )

  test('exports read phase and capture duration histograms as valid OTLP protobuf', async () => {
    const exports: OtlpMetrics.MetricsData[] = []
    let requests = 0
    const server = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        requests++
        response.writeHead(200).end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('metrics test server failed to bind')
    const serialization = Layer.effect(
      OtlpSerialization.OtlpSerialization,
      Effect.map(OtlpSerialization.OtlpSerialization, (native) => ({
        ...native,
        metrics: (data: OtlpMetrics.MetricsData) => {
          exports.push(data)
          return native.metrics(data)
        },
      })),
    ).pipe(Layer.provide(OtlpSerialization.layerProtobuf))
    const metricsLayer = OtlpMetrics.layer({
      url: `http://127.0.0.1:${address.port}/otlp/v1/metrics`,
      resource: { serviceName: 'bayn-telemetry-test' },
      exportInterval: '1 hour',
      shutdownTimeout: '3 seconds',
    }).pipe(Layer.provide(Layer.mergeAll(NodeHttpClient.layerNodeHttp, serialization)))
    const { client } = makeScriptClient([{ kind: 'response', afterMs: 120, bodyDelayMs: 30, body: accountConfigBody }])
    try {
      await Effect.runPromise(
        TestClock.setTime(first90sStart).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const broker = yield* make(baseConnection)
              const pending = yield* broker.accountConfiguration.pipe(Effect.forkChild({ startImmediately: true }))
              yield* TestClock.adjust(150)
              yield* Fiber.join(pending)
              yield* recordBrokerObservationCaptureOutcome({
                window: QuarterHourWindow.First90s,
                outcome: BrokerObservationCaptureOutcome.Published,
                failureReason: BrokerObservationCaptureFailureReason.None,
                operation: 'none',
                durationSeconds: 1.25,
              })
            }).pipe(Effect.provide(metricsLayer)),
          ),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provide(TestClock.layer()),
          Effect.provideService(Metric.MetricRegistry, new Map()),
          Effect.provide(Logger.layer([])),
        ),
      )
      expect(requests).toBe(1)
      const findHistogram = (name: string) =>
        exports.flatMap((data) =>
          data.resourceMetrics.flatMap((resource) =>
            resource.scopeMetrics.flatMap((scope) =>
              scope.metrics.flatMap((metric) => (metric.name === name ? (metric.histogram?.dataPoints ?? []) : [])),
            ),
          ),
        )
      const phasePoints = findHistogram('bayn_alpaca_read_phase_duration_seconds')
      expect(phasePoints.length).toBeGreaterThanOrEqual(2)
      for (const point of phasePoints) {
        expect(point.bucketCounts).toHaveLength((point.explicitBounds?.length ?? 0) + 1)
      }
      const capturePoints = findHistogram('bayn_broker_observation_capture_duration_seconds')
      expect(capturePoints).toHaveLength(1)
      expect(capturePoints[0]?.bucketCounts).toHaveLength((capturePoints[0]?.explicitBounds?.length ?? 0) + 1)
      expect(capturePoints[0]?.sum).toBeCloseTo(1.25, 6)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((cause) => (cause === undefined ? resolve() : reject(cause))),
      )
    }
  })
})
