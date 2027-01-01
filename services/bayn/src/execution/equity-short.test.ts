import { expect, test } from 'bun:test'
import { Deferred, Effect, Fiber, Layer, Logger, Metric, Redacted, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'

import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../broker/connection'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { make as makeAlpacaBrokerRead } from '../broker/alpaca/http'
import { BrokerObservations } from '../broker/alpaca/observed-snapshot'
import { makeProjectedBrokerRead } from '../broker/alpaca/snapshot-cache'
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

test('readEquityShortEligibility returns empty map for empty symbol list without calling broker', async () => {
  const unused = Effect.die('unexpected broker read')
  const mockBroker: BrokerReadShape = {
    account: unused,
    accountConfiguration: unused,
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

test('readEquityShortEligibility deduplicates symbols and coalesces concurrent/burst 17-symbol calls within TTL', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  const calls: string[] = []
  const client = HttpClient.make((request, url) => {
    calls.push(url.pathname)
    return Effect.sleep(80).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (url.pathname === '/v2/account') return jsonResponse(request, accountBody)
          if (url.pathname === '/v2/account/configurations') return jsonResponse(request, configBody)
          const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
          return jsonResponse(request, assetBody(symbol))
        }),
      ),
    )
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(connection)
      const withDuplicates = [...testSymbols, 'AAPL', 'MSFT', 'NVDA']
      const f1 = yield* readEquityShortEligibility(withDuplicates).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      const f2 = yield* readEquityShortEligibility(testSymbols).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(80)
      const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)], { concurrency: 2 })
      expect(calls).toHaveLength(testSymbols.length + 2)
      expect(Object.keys(r1).sort()).toEqual([...testSymbols].sort())
      expect(Object.keys(r2).sort()).toEqual([...testSymbols].sort())

      // Repeat inside 2s TTL -> zero additional HTTP calls.
      yield* TestClock.setTime(startMs + 500)
      const r3 = yield* readEquityShortEligibility(testSymbols).pipe(Effect.provideService(BrokerRead, broker))
      expect(calls).toHaveLength(testSymbols.length + 2)
      expect(Object.keys(r3).sort()).toEqual([...testSymbols].sort())

      // Past 2s TTL -> refreshes all 19 calls.
      yield* TestClock.setTime(startMs + 2_080)
      const f4 = yield* readEquityShortEligibility(testSymbols).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(80)
      yield* Fiber.join(f4)
      expect(calls).toHaveLength((testSymbols.length + 2) * 2)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility fails closed per symbol on partial non-429 errors and fails whole call when all fail', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let failAll = false
  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') return Effect.succeed(jsonResponse(request, accountBody))
    if (url.pathname === '/v2/account/configurations') return Effect.succeed(jsonResponse(request, configBody))
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    if (failAll) return Effect.succeed(jsonResponse(request, { code: 50010000, message: 'server error' }, 500))
    if (symbol === 'SMCI') return Effect.succeed(jsonResponse(request, { code: 40410000, message: 'not found' }, 404))
    if (symbol === 'ARM') return Effect.succeed(jsonResponse(request, { code: 50010000, message: 'server error' }, 500))
    if (symbol === 'INTC') return Effect.never
    return Effect.succeed(jsonResponse(request, assetBody(symbol)))
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(connection)
      const fiber = yield* readEquityShortEligibility(testSymbols).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(4_000)
      const partial = yield* Fiber.join(fiber)
      expect(partial['SMCI']).toBeUndefined()
      expect(partial['ARM']).toBeUndefined()
      expect(partial['INTC']).toBeUndefined()
      const expectedSymbols = testSymbols.filter((symbol) => symbol !== 'SMCI' && symbol !== 'ARM' && symbol !== 'INTC')
      expect(Object.keys(partial).sort()).toEqual([...expectedSymbols].sort())

      failAll = true
      yield* TestClock.setTime(startMs + 10_000)
      const totalFailure = yield* Effect.result(
        readEquityShortEligibility(['SMCI', 'ARM']).pipe(Effect.provideService(BrokerRead, broker)),
      )
      expect(Result.isFailure(totalFailure)).toBe(true)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility fails fast on 429 or 401 without returning partial peers', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let mode: 'rate-limit' | 'auth' = 'rate-limit'
  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') return Effect.succeed(jsonResponse(request, accountBody))
    if (url.pathname === '/v2/account/configurations') return Effect.succeed(jsonResponse(request, configBody))
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    if (symbol === 'NVDA') {
      if (mode === 'rate-limit') {
        return Effect.succeed(
          jsonResponse(request, { code: 42910000, message: 'rate limited' }, 429, {
            'x-ratelimit-reset': String((startMs + 30_000) / 1_000),
          }),
        )
      }
      return Effect.succeed(jsonResponse(request, { code: 40110000, message: 'unauthorized' }, 401))
    }
    return Effect.sleep(50).pipe(Effect.as(jsonResponse(request, assetBody(symbol))))
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(connection)
      const rl = yield* Effect.result(
        readEquityShortEligibility(testSymbols).pipe(Effect.provideService(BrokerRead, broker)),
      )
      expect(Result.isFailure(rl)).toBe(true)
      if (Result.isFailure(rl)) {
        expect(rl.failure).toMatchObject({
          kind: BrokerReadErrorKind.RateLimited,
          retryNotBefore: new Date(startMs + 30_000).toISOString(),
        })
      }

      mode = 'auth'
      yield* TestClock.setTime(startMs + 30_000)
      const auth = yield* Effect.result(
        readEquityShortEligibility(testSymbols).pipe(Effect.provideService(BrokerRead, broker)),
      )
      expect(Result.isFailure(auth)).toBe(true)
      if (Result.isFailure(auth)) {
        expect(auth.failure).toMatchObject({ kind: BrokerReadErrorKind.Authentication })
      }
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility refreshes aged cached account and config after slow peer asset read', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let accountCalls = 0
  let configCalls = 0
  let slowPeer = false
  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') {
      accountCalls += 1
      const delayMs = slowPeer ? 50 : 0
      return delayMs > 0
        ? Effect.sleep(delayMs).pipe(Effect.as(jsonResponse(request, accountBody)))
        : Effect.succeed(jsonResponse(request, accountBody))
    }
    if (url.pathname === '/v2/account/configurations') {
      configCalls += 1
      const delayMs = slowPeer ? 50 : 0
      return delayMs > 0
        ? Effect.sleep(delayMs).pipe(Effect.as(jsonResponse(request, configBody)))
        : Effect.succeed(jsonResponse(request, configBody))
    }
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    if (slowPeer && symbol === 'TSLA') {
      return Effect.sleep(1_200).pipe(Effect.as(jsonResponse(request, assetBody(symbol))))
    }
    return Effect.succeed(jsonResponse(request, assetBody(symbol)))
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(connection)
      // Prime cache at t=0.
      yield* readEquityShortEligibility(['AAPL']).pipe(Effect.provideService(BrokerRead, broker))
      expect(accountCalls).toBe(1)
      expect(configCalls).toBe(1)

      // Advance 1.5s (still inside 2s TTL), then start two overlapping batches with slow TSLA (1.2s).
      // Both see account/config aged to 2.7s >= 2s and must coalesce onto one 50ms refresh.
      slowPeer = true
      yield* TestClock.setTime(startMs + 1_500)
      const f1 = yield* readEquityShortEligibility(['AAPL', 'TSLA']).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      const f2 = yield* readEquityShortEligibility(['MSFT', 'TSLA']).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(1_200)
      yield* TestClock.adjust(50)
      const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)], { concurrency: 2 })
      expect(accountCalls).toBe(2)
      expect(configCalls).toBe(2)
      const expectedRefreshedAt = new Date(startMs + 2_750).toISOString()
      expect(r1['TSLA']?.accountObservedAt).toBe(expectedRefreshedAt)
      expect(r1['TSLA']?.configurationObservedAt).toBe(expectedRefreshedAt)
      expect(r2['TSLA']?.accountObservedAt).toBe(expectedRefreshedAt)
      expect(r2['TSLA']?.configurationObservedAt).toBe(expectedRefreshedAt)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('makeProjectedBrokerRead withMutation invalidates entry-eligibility cache while ExecutionAuthorization stays live', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let assetCalls = 0
  let execCalls = 0
  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') return Effect.succeed(jsonResponse(request, accountBody))
    if (url.pathname === '/v2/account/configurations') return Effect.succeed(jsonResponse(request, configBody))
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    assetCalls += 1
    return Effect.succeed(jsonResponse(request, assetBody(symbol)))
  })
  const unused = Effect.die('unused observation read')
  const observationsLayer = Layer.succeed(BrokerObservations, {
    read: unused,
    readState: unused,
    readForReconciliation: unused,
    readForSubmit: () => unused,
    invalidate: Effect.void,
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const fresh = yield* makeAlpacaBrokerRead(connection)
      const projected = yield* makeProjectedBrokerRead(fresh)
      yield* readEquityShortEligibility(['AAPL']).pipe(Effect.provideService(BrokerRead, projected))
      expect(assetCalls).toBe(1)

      // ExecutionAuthorization must hit HTTP even inside the 2s eligibility cache TTL.
      yield* projected.assetBySymbol('AAPL', AssetReadPurpose.ExecutionAuthorization)
      execCalls += 1
      expect(assetCalls).toBe(1 + execCalls)

      // Broker mutation must invalidate the entry-eligibility cache.
      yield* projected.projection!.withMutation(Effect.void)
      yield* readEquityShortEligibility(['AAPL']).pipe(Effect.provideService(BrokerRead, projected))
      expect(assetCalls).toBe(2 + execCalls)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(observationsLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility refreshes aged cached peer assets after slow asset read and observes changed borrow_status', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let aaplCalls = 0
  let aaplBorrow: 'easy_to_borrow' | 'hard_to_borrow' = 'easy_to_borrow'
  let failAaplRefresh = false
  let msftCalls = 0
  let msftBorrow: 'easy_to_borrow' | 'hard_to_borrow' = 'hard_to_borrow'
  let slowPeer = false

  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') return Effect.succeed(jsonResponse(request, accountBody))
    if (url.pathname === '/v2/account/configurations') return Effect.succeed(jsonResponse(request, configBody))
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    if (symbol === 'AAPL') {
      aaplCalls += 1
      if (failAaplRefresh && aaplCalls > 1) {
        return Effect.succeed(jsonResponse(request, { code: 50010000, message: 'refresh failed' }, 500))
      }
      return Effect.succeed(jsonResponse(request, { ...assetBody('AAPL'), borrow_status: aaplBorrow }))
    }
    if (symbol === 'MSFT') {
      msftCalls += 1
      return Effect.succeed(jsonResponse(request, { ...assetBody('MSFT'), borrow_status: msftBorrow }))
    }
    if (slowPeer && symbol === 'TSLA') {
      return Effect.sleep(1_200).pipe(Effect.as(jsonResponse(request, assetBody(symbol))))
    }
    return Effect.succeed(jsonResponse(request, assetBody(symbol)))
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(connection)
      // Prime AAPL (ETB) and MSFT (HTB) at t=0.
      const primed = yield* readEquityShortEligibility(['AAPL', 'MSFT']).pipe(Effect.provideService(BrokerRead, broker))
      expect(primed['AAPL']?.easyToBorrow).toBe(true)
      expect(primed['MSFT']?.easyToBorrow).toBe(false)
      expect(aaplCalls).toBe(1)
      expect(msftCalls).toBe(1)

      // Flip borrow availability for both symbols while still inside initial 2s TTL.
      // Slow TSLA (1.2s) pushes AAPL and MSFT past TTL (2.7s >= 2s), forcing refresh.
      aaplBorrow = 'hard_to_borrow'
      msftBorrow = 'easy_to_borrow'
      slowPeer = true
      yield* TestClock.setTime(startMs + 1_500)
      const fiber = yield* readEquityShortEligibility(['AAPL', 'MSFT', 'TSLA']).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(1_200)
      const refreshed = yield* Fiber.join(fiber)
      expect(aaplCalls).toBe(2)
      expect(msftCalls).toBe(2)
      const expectedRefreshedAt = new Date(startMs + 2_700).toISOString()
      expect(refreshed['AAPL']?.easyToBorrow).toBe(false)
      expect(refreshed['AAPL']?.assetObservedAt).toBe(expectedRefreshedAt)
      expect(refreshed['MSFT']?.easyToBorrow).toBe(true)
      expect(refreshed['MSFT']?.assetObservedAt).toBe(expectedRefreshedAt)

      // Non-fatal failure during aged asset refresh must omit symbol fail-closed instead of keeping stale cache.
      slowPeer = false
      aaplCalls = 0
      aaplBorrow = 'easy_to_borrow'
      failAaplRefresh = false
      yield* TestClock.setTime(startMs + 10_000)
      const reprimed = yield* readEquityShortEligibility(['AAPL']).pipe(Effect.provideService(BrokerRead, broker))
      expect(reprimed['AAPL']?.easyToBorrow).toBe(true)
      expect(aaplCalls).toBe(1)

      failAaplRefresh = true
      slowPeer = true
      yield* TestClock.setTime(startMs + 11_500)
      const fiber2 = yield* readEquityShortEligibility(['AAPL', 'TSLA']).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(1_200)
      const partial = yield* Fiber.join(fiber2)
      expect(aaplCalls).toBe(2)
      expect(partial['AAPL']).toBeUndefined()
      expect(partial['TSLA']?.easyToBorrow).toBe(true)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility refreshes consistently when cache invalidates mid-batch', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let accountGeneration = 1
  let configGeneration = 1
  let assetGeneration = 1
  let slowPeerDone = false

  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') {
      return Effect.succeed(jsonResponse(request, { ...accountBody, shorting_enabled: accountGeneration === 1 }))
    }
    if (url.pathname === '/v2/account/configurations') {
      return Effect.succeed(jsonResponse(request, { ...configBody, no_shorting: configGeneration !== 1 }))
    }
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    if (symbol === 'TSLA' && !slowPeerDone) {
      return Effect.sleep(200).pipe(
        Effect.andThen(
          Effect.sync(() => {
            slowPeerDone = true
            return jsonResponse(request, { ...assetBody(symbol), borrow_status: 'easy_to_borrow' })
          }),
        ),
      )
    }
    return Effect.succeed(
      jsonResponse(request, {
        ...assetBody(symbol),
        borrow_status: assetGeneration === 1 ? 'easy_to_borrow' : 'hard_to_borrow',
      }),
    )
  })

  const unused = Effect.die('unused observation read')
  const observationsLayer = Layer.succeed(BrokerObservations, {
    read: unused,
    readState: unused,
    readForReconciliation: unused,
    readForSubmit: () => unused,
    invalidate: Effect.void,
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const fresh = yield* makeAlpacaBrokerRead(connection)
      const projected = yield* makeProjectedBrokerRead(fresh)
      const fiber = yield* readEquityShortEligibility(['AAPL', 'TSLA']).pipe(
        Effect.provideService(BrokerRead, projected),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(50)
      accountGeneration = 2
      configGeneration = 2
      assetGeneration = 2
      yield* projected.projection!.withMutation(Effect.void)
      yield* TestClock.adjust(200)
      const result = yield* Fiber.join(fiber)
      // Must reflect the consistent post-invalidation generation across account, config, and all assets.
      expect(result['AAPL']?.shortingEnabled).toBe(false)
      expect(result['AAPL']?.noShorting).toBe(true)
      expect(result['AAPL']?.easyToBorrow).toBe(false)
      expect(result['TSLA']?.shortingEnabled).toBe(false)
      expect(result['TSLA']?.noShorting).toBe(true)
      expect(result['TSLA']?.easyToBorrow).toBe(false)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(observationsLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility bypassCache always performs fresh broker reads inside cache TTL', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let borrowStatus: 'easy_to_borrow' | 'hard_to_borrow' = 'easy_to_borrow'
  let assetCalls = 0
  let accountCalls = 0
  let configCalls = 0

  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') {
      accountCalls += 1
      return Effect.succeed(jsonResponse(request, accountBody))
    }
    if (url.pathname === '/v2/account/configurations') {
      configCalls += 1
      return Effect.succeed(jsonResponse(request, configBody))
    }
    assetCalls += 1
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    return Effect.succeed(jsonResponse(request, { ...assetBody(symbol), borrow_status: borrowStatus }))
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(connection)
      const initial = yield* readEquityShortEligibility(['AAPL']).pipe(Effect.provideService(BrokerRead, broker))
      expect(initial['AAPL']?.easyToBorrow).toBe(true)
      expect(assetCalls).toBe(1)

      // Revoke borrow inside the 2s TTL. Cached read still sees primed value, bypassCache observes revocation immediately.
      borrowStatus = 'hard_to_borrow'
      yield* TestClock.setTime(startMs + 250)
      const cached = yield* readEquityShortEligibility(['AAPL']).pipe(Effect.provideService(BrokerRead, broker))
      expect(cached['AAPL']?.easyToBorrow).toBe(true)
      expect(assetCalls).toBe(1)

      const fresh = yield* readEquityShortEligibility(['AAPL'], { bypassCache: true }).pipe(
        Effect.provideService(BrokerRead, broker),
      )
      expect(fresh['AAPL']?.easyToBorrow).toBe(false)
      expect(fresh['AAPL']?.assetObservedAt).toBe(new Date(startMs + 250).toISOString())
      expect(assetCalls).toBe(2)
      expect(accountCalls).toBe(2)
      expect(configCalls).toBe(2)
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('readEquityShortEligibility single-symbol bypassCache overlaps asset, account, and configuration in one wave without cooldown', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let inFlight = 0
  let maxInFlight = 0
  const release = Effect.runSync(Deferred.make<void>())
  const track = <A>(effect: Effect.Effect<A>) =>
    Effect.gen(function* () {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      if (inFlight === 3) yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(release)
      const value = yield* effect
      inFlight -= 1
      return value
    })
  const observedAt = new Date(startMs).toISOString()
  const mockBroker = {
    account: track(
      Effect.succeed({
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
          buyingPowerMicros: '200000000000',
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          shortingEnabled: true,
          observedAt,
        },
        evidence: { requestId: 'acct', status: 200, contentHash: 'a'.repeat(64), observedAt },
      }),
    ),
    accountConfiguration: track(
      Effect.succeed({
        value: {
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          noShorting: false,
          observedAt,
          normalizedResponseHash: 'b'.repeat(64),
        },
        evidence: { requestId: 'cfg', status: 200, contentHash: 'b'.repeat(64), observedAt },
      }),
    ),
    assetBySymbol: () =>
      track(
        Effect.succeed({
          value: {
            schemaVersion: assetObservationSchemaVersion,
            source: assetObservationSource,
            symbol: 'AAPL',
            assetClass: AssetClass.UsEquity,
            status: AssetStatus.Active,
            tradable: true,
            fractionable: false,
            equityShort: { marginable: true, shortable: true, easyToBorrow: true },
            observedAt,
            normalizedResponseHash: 'c'.repeat(64),
          },
          evidence: { requestId: 'asset', status: 200, contentHash: 'c'.repeat(64), observedAt },
        }),
      ),
  } as unknown as BrokerRead['Service']

  const result = await Effect.runPromise(
    readEquityShortEligibility(['AAPL'], { bypassCache: true }).pipe(
      Effect.provideService(BrokerRead, mockBroker),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(maxInFlight).toBe(3)
  expect(result['AAPL']?.easyToBorrow).toBe(true)
})

test('readEquityShortEligibility multi-symbol bypassCache overlaps all assets, account, and configuration in one wave without cooldown', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  let inFlight = 0
  let maxInFlight = 0
  const release = Effect.runSync(Deferred.make<void>())
  const track = <A>(effect: Effect.Effect<A>) =>
    Effect.gen(function* () {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      if (inFlight === 4) yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(release)
      const value = yield* effect
      inFlight -= 1
      return value
    })
  const observedAt = new Date(startMs).toISOString()
  const mockBroker = {
    account: track(
      Effect.succeed({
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
          buyingPowerMicros: '200000000000',
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          shortingEnabled: true,
          observedAt,
        },
        evidence: { requestId: 'acct', status: 200, contentHash: 'a'.repeat(64), observedAt },
      }),
    ),
    accountConfiguration: track(
      Effect.succeed({
        value: {
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          noShorting: false,
          observedAt,
          normalizedResponseHash: 'b'.repeat(64),
        },
        evidence: { requestId: 'cfg', status: 200, contentHash: 'b'.repeat(64), observedAt },
      }),
    ),
    assetBySymbol: (symbol: string) =>
      track(
        Effect.succeed({
          value: {
            schemaVersion: assetObservationSchemaVersion,
            source: assetObservationSource,
            symbol,
            assetClass: AssetClass.UsEquity,
            status: AssetStatus.Active,
            tradable: true,
            fractionable: false,
            equityShort: { marginable: true, shortable: true, easyToBorrow: true },
            observedAt,
            normalizedResponseHash: 'c'.repeat(64),
          },
          evidence: { requestId: `asset-${symbol}`, status: 200, contentHash: 'c'.repeat(64), observedAt },
        }),
      ),
  } as unknown as BrokerRead['Service']

  const result = await Effect.runPromise(
    readEquityShortEligibility(['AAPL', 'MSFT'], { bypassCache: true }).pipe(
      Effect.provideService(BrokerRead, mockBroker),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(maxInFlight).toBe(4)
  expect(result['AAPL']?.easyToBorrow).toBe(true)
  expect(result['MSFT']?.easyToBorrow).toBe(true)
})

test('readEquityShortEligibility stall-splits account and configuration at 2s and caps stalled reads at 4s (cached and bypassCache)', async () => {
  const startMs = Date.parse('2026-12-29T15:00:05.000Z')
  const retryConnection = Result.getOrThrow(
    decodeBrokerConnection({
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: alpacaSandboxBaseUrl,
      expectedAccountId: accountId,
      key: Redacted.make('paper-key-short-test'),
      secret: Redacted.make('paper-secret-short-test'),
      proxyUrl: 'http://bayn-egress-proxy:3128',
      operationTimeoutMs: 30_000,
      retryAttempts: 1,
    }),
  )
  let accountCalls = 0
  let configCalls = 0
  let hangConfig = false
  const client = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') {
      accountCalls += 1
      return accountCalls % 2 === 1
        ? Effect.never
        : Effect.sleep(100).pipe(Effect.as(jsonResponse(request, accountBody)))
    }
    if (url.pathname === '/v2/account/configurations') {
      configCalls += 1
      if (hangConfig) return Effect.never
      return configCalls % 2 === 1 ? Effect.never : Effect.sleep(100).pipe(Effect.as(jsonResponse(request, configBody)))
    }
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    return Effect.succeed(jsonResponse(request, assetBody(symbol)))
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const broker = yield* makeAlpacaBrokerRead(retryConnection)

      // Cached path: primary account + config stall -> 2s split recovers both at 2.1s.
      const cachedFiber = yield* readEquityShortEligibility(['AAPL']).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(2_000)
      yield* TestClock.adjust(100)
      const cachedResult = yield* Fiber.join(cachedFiber)
      expect(cachedResult['AAPL']?.easyToBorrow).toBe(true)
      expect(accountCalls).toBe(2)
      expect(configCalls).toBe(2)

      // bypassCache path: also uses fast 2s stall-split readers.
      const bypassFiber = yield* readEquityShortEligibility(['MSFT'], { bypassCache: true }).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(2_000)
      yield* TestClock.adjust(100)
      const bypassResult = yield* Fiber.join(bypassFiber)
      expect(bypassResult['MSFT']?.easyToBorrow).toBe(true)
      expect(accountCalls).toBe(4)
      expect(configCalls).toBe(4)

      // Double-stalled config read caps at 4s instead of burning the 30s operationTimeoutMs.
      hangConfig = true
      const timeoutFiber = yield* Effect.result(
        readEquityShortEligibility(['NVDA'], { bypassCache: true }).pipe(Effect.provideService(BrokerRead, broker)),
      ).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(4_000)
      const timedOut = yield* Fiber.join(timeoutFiber)
      expect(timedOut).toMatchObject({
        failure: { kind: BrokerReadErrorKind.Timeout, operation: 'account-configuration' },
      })
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
})
