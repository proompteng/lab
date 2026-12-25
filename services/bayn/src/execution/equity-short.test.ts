import { expect, test } from 'bun:test'
import { Effect, Fiber, Logger, Metric, Redacted, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'

import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../broker/connection'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { make as makeAlpacaBrokerRead } from '../broker/alpaca/http'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  AssetReadPurpose,
  AssetStatus,
  BrokerRead,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  assetObservationSchemaVersion,
  assetObservationSource,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { equityShortAssetReadConcurrency, equityShortIsEligible, readEquityShortEligibility } from './equity-short'
import { shortEligibilityFixture } from './equity-short.test-support'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const testSymbols = [
  'AAPL',
  'AMD',
  'AMZN',
  'AVGO',
  'GOOGL',
  'INTC',
  'META',
  'MRVL',
  'MSFT',
  'MU',
  'NVDA',
  'PLTR',
  'QCOM',
  'SMCI',
  'TSLA',
  'TSM',
  'ARM',
] as const

const connection = Result.getOrThrow(
  decodeBrokerConnection({
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    baseUrl: alpacaSandboxBaseUrl,
    expectedAccountId: accountId,
    key: Redacted.make('paper-key-short-test'),
    secret: Redacted.make('paper-secret-short-test'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    operationTimeoutMs: 5_000,
    retryAttempts: 0,
  }),
)

const jsonResponse = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'req-short-test',
        'x-ratelimit-limit': '200',
        'x-ratelimit-remaining': '180',
        ...headers,
      },
    }),
  )

const accountBody = {
  id: accountId,
  account_number: '010203ABCD',
  status: 'ACTIVE',
  currency: 'USD',
  cash: '100000.00',
  equity: '100000.00',
  last_equity: '100000.00',
  buying_power: '400000.00',
  account_blocked: false,
  trading_blocked: false,
  trade_suspended_by_user: false,
  shorting_enabled: true,
}

const configBody = {
  fractional_trading: true,
  no_shorting: false,
}

const assetBody = (symbol: string) => ({
  id: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
  class: 'us_equity',
  exchange: 'NASDAQ',
  symbol,
  status: 'active',
  tradable: true,
  fractionable: true,
  marginable: true,
  shortable: true,
  borrow_status: 'easy_to_borrow',
})

const metricValue = (text: string, name: string, labels: Record<string, string>): number | undefined => {
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${name}{`)) continue
    const end = line.indexOf('}')
    if (end === -1) continue
    const rawLabels = line.slice(name.length + 1, end)
    if (Object.entries(labels).every(([k, v]) => rawLabels.includes(`${k}="${v}"`))) {
      const value = Number(
        line
          .slice(end + 2)
          .trim()
          .split(' ')[0],
      )
      return Number.isFinite(value) ? value : undefined
    }
  }
  return undefined
}

test('short eligibility requires every current account, configuration and borrow observation', () => {
  const at = '2026-11-13T15:00:05.000Z'
  const eligible = shortEligibilityFixture('paper', 'AAPL', at)
  expect(equityShortIsEligible(eligible, 'paper', 'AAPL', at)).toBe(true)
  for (const change of [
    { accountId: 'other' },
    { symbol: 'MSFT' },
    { accountActive: false },
    { shortingEnabled: false },
    { shortingEnabled: null },
    { noShorting: true },
    { noShorting: null },
    { assetActive: false },
    { tradable: false },
    { marginable: null },
    { shortable: false },
    { easyToBorrow: false },
    { assetObservedAt: '2026-11-13T14:59:50.000Z' },
    { configurationObservedAt: '2026-11-13T15:00:05.001Z' },
    { accountObservedAt: '2026-11-13T14:59:49.999Z' },
  ])
    expect(equityShortIsEligible({ ...eligible, ...change }, 'paper', 'AAPL', at)).toBe(false)
  expect(equityShortIsEligible(undefined, 'paper', 'AAPL', at)).toBe(false)
})

test('readEquityShortEligibility overlaps all 17 asset reads with account and configuration in one 120ms RTT', async () => {
  expect(equityShortAssetReadConcurrency).toBeGreaterThanOrEqual(testSymbols.length)
  let inFlight = 0
  let maxInFlight = 0
  const seen: string[] = []
  const client = HttpClient.make((request, url) => {
    seen.push(url.pathname)
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    return Effect.sleep(120).pipe(
      Effect.andThen(
        Effect.sync(() => {
          inFlight -= 1
          if (url.pathname === '/v2/account') return jsonResponse(request, accountBody)
          if (url.pathname === '/v2/account/configurations') return jsonResponse(request, configBody)
          const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
          return jsonResponse(request, assetBody(symbol))
        }),
      ),
    )
  })
  const startMs = Date.parse('2026-11-13T15:00:05.000Z')
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(connection)
      const fiber = yield* readEquityShortEligibility(testSymbols).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(120)
      const result = yield* Fiber.join(fiber)
      expect(maxInFlight).toBe(testSymbols.length + 2)
      expect(seen).toHaveLength(testSymbols.length + 2)
      expect(Object.keys(result)).toEqual([...testSymbols])
      const checkedAt = new Date(startMs + 120).toISOString()
      for (const symbol of testSymbols) {
        expect(equityShortIsEligible(result[symbol], accountId, symbol, checkedAt)).toBe(true)
      }
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility short-circuits on active asset cooldown without calling account or configuration', async () => {
  const resumeAtMs = 60_000
  const calls: string[] = []
  let throttle = true
  const client = HttpClient.make((request, url) => {
    calls.push(url.pathname)
    if (url.pathname.startsWith('/v2/assets/') && throttle) {
      return Effect.succeed(
        jsonResponse(request, { code: 42910000, message: 'rate limit exceeded' }, 429, {
          'x-ratelimit-reset': String(resumeAtMs / 1_000),
        }),
      )
    }
    if (url.pathname === '/v2/account') return Effect.succeed(jsonResponse(request, accountBody))
    if (url.pathname === '/v2/account/configurations') return Effect.succeed(jsonResponse(request, configBody))
    return Effect.succeed(jsonResponse(request, assetBody(decodeURIComponent(url.pathname.split('/').at(-1) ?? ''))))
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const broker = yield* makeAlpacaBrokerRead(connection)
      const trigger = yield* Effect.result(broker.assetBySymbol('AAPL', AssetReadPurpose.EntryEligibility))
      expect(Result.isFailure(trigger)).toBe(true)
      calls.length = 0

      const deferred = yield* Effect.result(
        readEquityShortEligibility(testSymbols).pipe(Effect.provideService(BrokerRead, broker)),
      )
      expect(Result.isFailure(deferred)).toBe(true)
      if (Result.isFailure(deferred)) {
        expect(deferred.failure).toMatchObject({
          kind: BrokerReadErrorKind.RateLimited,
          retryNotBefore: new Date(resumeAtMs).toISOString(),
        })
      }
      expect(calls).toEqual([])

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

      throttle = false
      yield* TestClock.setTime(resumeAtMs)
      const recovered = yield* readEquityShortEligibility(testSymbols).pipe(Effect.provideService(BrokerRead, broker))
      expect(Object.keys(recovered)).toEqual([...testSymbols])
      expect(calls).toHaveLength(testSymbols.length + 2)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility falls back safely when BrokerRead lacks checkEntryAssetCooldown', async () => {
  const at = '2026-11-13T15:00:05.000Z'
  let accountCalls = 0
  let configCalls = 0
  let failAssets = true
  let inFlightAssets = 0
  let maxInFlightAssets = 0
  const unused = Effect.die('unexpected broker read')
  const evidence = { requestId: 'mock', status: 200, contentHash: 'a'.repeat(64), observedAt: at }
  const mockBroker: BrokerReadShape = {
    account: Effect.sync(() => {
      accountCalls += 1
      return {
        value: {
          id: accountId,
          status: AccountStatus.Active,
          currency: 'USD' as const,
          cashMicros: '100000000000',
          cashReportingQuantumMicros: '1' as const,
          equityMicros: '100000000000',
          lastEquityMicros: '100000000000',
          cryptoStatus: null,
          cryptoFeeTier: null,
          nonMarginableBuyingPowerMicros: null,
          buyingPowerMicros: '400000000000',
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          shortingEnabled: true,
          observedAt: at,
        },
        evidence,
      }
    }),
    accountConfiguration: Effect.sync(() => {
      configCalls += 1
      return {
        value: {
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          requestHash: 'b'.repeat(64),
          fractionalTrading: true,
          noShorting: false,
          observedAt: at,
          normalizedResponseHash: 'c'.repeat(64),
        },
        evidence,
      }
    }),
    assetBySymbol: (symbol) =>
      failAssets
        ? Effect.fail(
            new BrokerReadError({
              operation: 'asset-by-symbol',
              kind: BrokerReadErrorKind.RateLimited,
              message: 'mock cooldown',
              retryable: true,
            }),
          )
        : Effect.suspend(() => {
            inFlightAssets += 1
            maxInFlightAssets = Math.max(maxInFlightAssets, inFlightAssets)
            return Effect.sleep(50).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  inFlightAssets -= 1
                  return {
                    value: {
                      schemaVersion: assetObservationSchemaVersion,
                      source: assetObservationSource,
                      requestedSymbol: symbol,
                      requestHash: 'e'.repeat(64),
                      assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
                      assetClass: AssetClass.UsEquity,
                      exchange: AssetExchange.Nasdaq as const,
                      symbol,
                      status: AssetStatus.Active,
                      tradable: true,
                      fractionable: true,
                      minimumQuantityAtoms: '1',
                      quantityIncrementAtoms: '1',
                      priceIncrementAtoms: '10000',
                      attributes: [],
                      equityShort: { marginable: true, shortable: true, easyToBorrow: true },
                      observedAt: at,
                      normalizedResponseHash: 'd'.repeat(64),
                    },
                    evidence,
                  }
                }),
              ),
            )
          }),
    positions: unused,
    orders: () => unused,
    orderById: () => unused,
    orderByClientId: () => unused,
    feeActivities: () => unused,
    fillActivities: () => unused,
    marketCalendar: () => unused,
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at))
      const failed = yield* Effect.result(readEquityShortEligibility(testSymbols))
      expect(Result.isFailure(failed)).toBe(true)
      expect(accountCalls).toBe(0)
      expect(configCalls).toBe(0)

      failAssets = false
      const fiber = yield* readEquityShortEligibility(testSymbols).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(50)
      const ok = yield* Fiber.join(fiber)
      expect(maxInFlightAssets).toBe(testSymbols.length)
      expect(accountCalls).toBe(1)
      expect(configCalls).toBe(1)
      expect(Object.keys(ok)).toEqual([...testSymbols])
    }).pipe(Effect.provideService(BrokerRead, mockBroker), Effect.provide(TestClock.layer())),
  )
})

test('readEquityShortEligibility returns empty map for empty symbol list', async () => {
  const unused = Effect.die('unexpected broker read')
  const at = '2026-11-13T15:00:05.000Z'
  const evidence = { requestId: 'empty', status: 200, contentHash: 'a'.repeat(64), observedAt: at }
  const mockBroker: BrokerReadShape = {
    account: Effect.succeed({
      value: {
        id: accountId,
        status: AccountStatus.Active,
        currency: 'USD' as const,
        cashMicros: '100000000000',
        cashReportingQuantumMicros: '1' as const,
        equityMicros: '100000000000',
        lastEquityMicros: '100000000000',
        cryptoStatus: null,
        cryptoFeeTier: null,
        nonMarginableBuyingPowerMicros: null,
        buyingPowerMicros: '400000000000',
        accountBlocked: false,
        tradingBlocked: false,
        tradeSuspendedByUser: false,
        shortingEnabled: true,
        observedAt: at,
      },
      evidence,
    }),
    accountConfiguration: Effect.succeed({
      value: {
        schemaVersion: accountConfigurationObservationSchemaVersion,
        source: accountConfigurationObservationSource,
        requestHash: 'b'.repeat(64),
        fractionalTrading: true,
        noShorting: false,
        observedAt: at,
        normalizedResponseHash: 'c'.repeat(64),
      },
      evidence,
    }),
    assetBySymbol: () => unused,
    positions: unused,
    orders: () => unused,
    orderById: () => unused,
    orderByClientId: () => unused,
    feeActivities: () => unused,
    fillActivities: () => unused,
    marketCalendar: () => unused,
  }
  const result = await Effect.runPromise(
    readEquityShortEligibility([]).pipe(Effect.provideService(BrokerRead, mockBroker)),
  )
  expect(result).toEqual({})
})
