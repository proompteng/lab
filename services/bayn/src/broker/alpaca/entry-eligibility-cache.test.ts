import { describe, expect, test } from 'bun:test'
import { Deferred, Effect, Exit, Fiber, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from './failures'
import {
  defaultEntryEligibilityAssetCacheMaxEntries,
  defaultEntryEligibilityCacheTtlMs,
  makeEntryEligibilityCache,
} from './entry-eligibility-cache'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  AssetStatus,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  assetObservationSchemaVersion,
  assetObservationSource,
  type Account,
  type AccountConfigurationObservation,
  type AssetObservation,
  type ReadResult,
} from './model'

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

const makeEvidence = (observedAt: string, requestId: string) => ({
  requestId,
  status: 200,
  contentHash: 'a'.repeat(64),
  observedAt,
})

const makeAccountRead = (observedAt: string, id = accountId, requestId = 'acc-1'): ReadResult<Account> => ({
  value: {
    id,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: '100000000000',
    cashReportingQuantumMicros: '1',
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
    observedAt,
  },
  evidence: makeEvidence(observedAt, requestId),
})

const makeConfigRead = (
  observedAt: string,
  noShorting = false,
  requestId = 'cfg-1',
): ReadResult<AccountConfigurationObservation> => ({
  value: {
    schemaVersion: accountConfigurationObservationSchemaVersion,
    source: accountConfigurationObservationSource,
    requestHash: 'b'.repeat(64),
    fractionalTrading: true,
    noShorting,
    observedAt,
    normalizedResponseHash: 'c'.repeat(64),
  },
  evidence: makeEvidence(observedAt, requestId),
})

const makeAssetRead = (
  symbol: string,
  observedAt: string,
  requestId = `asset-${symbol}`,
): ReadResult<AssetObservation> => ({
  value: {
    schemaVersion: assetObservationSchemaVersion,
    source: assetObservationSource,
    requestedSymbol: symbol,
    requestHash: 'e'.repeat(64),
    assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
    assetClass: AssetClass.UsEquity,
    exchange: AssetExchange.Nasdaq,
    symbol,
    status: AssetStatus.Active,
    tradable: true,
    fractionable: true,
    minimumQuantityAtoms: '1',
    quantityIncrementAtoms: '1',
    priceIncrementAtoms: '10000',
    attributes: [],
    equityShort: { marginable: true, shortable: true, easyToBorrow: true },
    observedAt,
    normalizedResponseHash: 'd'.repeat(64),
  },
  evidence: makeEvidence(observedAt, requestId),
})

describe('entry-eligibility cache', () => {
  test('reuses cached asset, account, and configuration within TTL with defensive clones and refreshes after expiry', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    let assetCalls = 0
    let accountCalls = 0
    let configCalls = 0
    const cache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) =>
        Effect.sync(() => {
          assetCalls += 1
          return makeAssetRead(symbol, new Date(startMs + (assetCalls - 1) * 2_000).toISOString(), `a-${assetCalls}`)
        }),
      account: Effect.sync(() => {
        accountCalls += 1
        return makeAccountRead(
          new Date(startMs + (accountCalls - 1) * 2_000).toISOString(),
          accountId,
          `acc-${accountCalls}`,
        )
      }),
      accountConfiguration: Effect.sync(() => {
        configCalls += 1
        return makeConfigRead(new Date(startMs + (configCalls - 1) * 2_000).toISOString(), false, `cfg-${configCalls}`)
      }),
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        const firstAsset = yield* cache.asset('AAPL')
        const firstAccount = yield* cache.account
        const firstConfig = yield* cache.accountConfiguration
        expect(assetCalls).toBe(1)
        expect(accountCalls).toBe(1)
        expect(configCalls).toBe(1)

        // Mutating returned copies must not corrupt cached entries.
        ;(firstAsset.value as { tradable: boolean }).tradable = false
        ;(firstAccount.value as { shortingEnabled?: boolean }).shortingEnabled = false
        ;(firstConfig.value as { noShorting?: boolean }).noShorting = true

        yield* TestClock.setTime(startMs + defaultEntryEligibilityCacheTtlMs - 1)
        const secondAsset = yield* cache.asset('AAPL')
        const secondAccount = yield* cache.account
        const secondConfig = yield* cache.accountConfiguration
        expect(assetCalls).toBe(1)
        expect(accountCalls).toBe(1)
        expect(configCalls).toBe(1)
        expect(secondAsset.value.tradable).toBe(true)
        expect(secondAccount.value.shortingEnabled).toBe(true)
        expect(secondConfig.value.noShorting).toBe(false)

        yield* TestClock.setTime(startMs + defaultEntryEligibilityCacheTtlMs)
        const thirdAsset = yield* cache.asset('AAPL')
        const thirdAccount = yield* cache.account
        const thirdConfig = yield* cache.accountConfiguration
        expect(assetCalls).toBe(2)
        expect(accountCalls).toBe(2)
        expect(configCalls).toBe(2)
        expect(thirdAsset.evidence.requestId).toBe('a-2')
        expect(thirdAccount.evidence.requestId).toBe('acc-2')
        expect(thirdConfig.evidence.requestId).toBe('cfg-2')
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('coalesces two overlapping 17-symbol fan-outs into 19 upstream reads', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    let upstreamCalls = 0
    const cache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) =>
        Effect.suspend(() => {
          upstreamCalls += 1
          return Effect.sleep(50).pipe(Effect.as(makeAssetRead(symbol, new Date(startMs).toISOString())))
        }),
      account: Effect.suspend(() => {
        upstreamCalls += 1
        return Effect.sleep(50).pipe(Effect.as(makeAccountRead(new Date(startMs).toISOString())))
      }),
      accountConfiguration: Effect.suspend(() => {
        upstreamCalls += 1
        return Effect.sleep(50).pipe(Effect.as(makeConfigRead(new Date(startMs).toISOString())))
      }),
    })

    const fanOut = Effect.all(
      {
        assets: Effect.forEach(testSymbols, (symbol) => cache.asset(symbol), { concurrency: 32 }),
        account: cache.account,
        configuration: cache.accountConfiguration,
      },
      { concurrency: 3 },
    )

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        const f1 = yield* fanOut.pipe(Effect.forkChild({ startImmediately: true }))
        const f2 = yield* fanOut.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(50)
        const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)], { concurrency: 2 })
        expect(upstreamCalls).toBe(testSymbols.length + 2)
        expect(r1.assets.map((a) => a.value.symbol)).toEqual([...testSymbols])
        expect(r2.assets.map((a) => a.value.symbol)).toEqual([...testSymbols])
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('cancelling one waiter preserves sibling waiter; cancelling all waiters interrupts upstream and clears inFlight', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    let calls = 0
    let interruptedCount = 0
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let startedDeferred: Deferred.Deferred<void, never> | undefined

    const cache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) =>
        Effect.gen(function* () {
          calls += 1
          const current = calls
          if (startedDeferred !== undefined) {
            yield* Deferred.succeed(startedDeferred, undefined)
          }
          if (current === 1) {
            yield* Effect.promise(() => firstGate).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interruptedCount += 1
                }),
              ),
            )
            return makeAssetRead(symbol, new Date(startMs).toISOString(), 'req-1')
          }
          if (current === 2) {
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interruptedCount += 1
                }),
              ),
            )
          }
          return makeAssetRead(symbol, new Date(startMs).toISOString(), 'req-3')
        }),
      account: Effect.succeed(makeAccountRead(new Date(startMs).toISOString())),
      accountConfiguration: Effect.succeed(makeConfigRead(new Date(startMs).toISOString())),
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        startedDeferred = yield* Deferred.make<void, never>()
        const waiter1 = yield* cache.asset('AAPL').pipe(Effect.forkChild({ startImmediately: true }))
        const waiter2 = yield* cache.asset('AAPL').pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(startedDeferred)

        // Cancel waiter 1; sibling waiter 2 must still receive the result without interrupting upstream.
        yield* Fiber.interrupt(waiter1)
        expect(interruptedCount).toBe(0)
        expect(calls).toBe(1)
        releaseFirst?.()
        const result2 = yield* Fiber.join(waiter2)
        expect(result2.evidence.requestId).toBe('req-1')
        expect(calls).toBe(1)

        // Expire cache, start a hanging upstream with two waiters, interrupt both -> upstream interrupted.
        yield* TestClock.setTime(startMs + defaultEntryEligibilityCacheTtlMs)
        startedDeferred = yield* Deferred.make<void, never>()
        const hanging1 = yield* cache.asset('AAPL').pipe(Effect.forkChild({ startImmediately: true }))
        const hanging2 = yield* cache.asset('AAPL').pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(startedDeferred)
        expect(calls).toBe(2)

        yield* Fiber.interrupt(hanging1)
        expect(interruptedCount).toBe(0)
        yield* Fiber.interrupt(hanging2)
        // Give the fork-interrupted producer a turn to settle.
        for (let i = 0; i < 10 && interruptedCount === 0; i += 1) {
          yield* Effect.yieldNow
        }
        expect(interruptedCount).toBe(1)

        // Next caller must start a fresh upstream call and succeed cleanly.
        startedDeferred = undefined
        const fresh = yield* cache.asset('AAPL')
        expect(fresh.evidence.requestId).toBe('req-3')
        expect(calls).toBe(3)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('never caches failed upstream reads', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    let calls = 0
    const cache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) =>
        Effect.suspend(() => {
          calls += 1
          return calls === 1
            ? Effect.fail(
                new BrokerReadError({
                  operation: 'asset-by-symbol',
                  kind: BrokerReadErrorKind.Server,
                  message: 'transient 500',
                  retryable: true,
                  status: 500,
                }),
              )
            : Effect.succeed(makeAssetRead(symbol, new Date(startMs).toISOString(), 'ok-2'))
        }),
      account: Effect.succeed(makeAccountRead(new Date(startMs).toISOString())),
      accountConfiguration: Effect.succeed(makeConfigRead(new Date(startMs).toISOString())),
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        const first = yield* Effect.result(cache.asset('AAPL'))
        expect(Result.isFailure(first)).toBe(true)
        const second = yield* cache.asset('AAPL')
        expect(second.evidence.requestId).toBe('ok-2')
        expect(calls).toBe(2)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('bypasses cache fail-closed on clock rollback', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    let calls = 0
    const cache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) =>
        Effect.sync(() => {
          calls += 1
          return makeAssetRead(symbol, new Date(startMs).toISOString(), `req-${calls}`)
        }),
      account: Effect.succeed(makeAccountRead(new Date(startMs).toISOString())),
      accountConfiguration: Effect.succeed(makeConfigRead(new Date(startMs).toISOString())),
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        expect((yield* cache.asset('AAPL')).evidence.requestId).toBe('req-1')
        yield* TestClock.setTime(startMs - 1)
        expect((yield* cache.asset('AAPL')).evidence.requestId).toBe('req-2')
        expect(calls).toBe(2)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('invalidate clears entries and fences pre-invalidation in-flight reads from repopulating cache', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    let calls = 0
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStarted: Deferred.Deferred<void, never> | undefined

    const cache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) =>
        Effect.gen(function* () {
          calls += 1
          const current = calls
          if (current === 1) {
            if (firstStarted !== undefined) yield* Deferred.succeed(firstStarted, undefined)
            yield* Effect.promise(() => firstGate)
            return makeAssetRead(symbol, new Date(startMs).toISOString(), 'stale-gen-1')
          }
          return makeAssetRead(symbol, new Date(startMs).toISOString(), `fresh-gen-2-${current}`)
        }),
      account: Effect.succeed(makeAccountRead(new Date(startMs).toISOString())),
      accountConfiguration: Effect.succeed(makeConfigRead(new Date(startMs).toISOString())),
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        firstStarted = yield* Deferred.make<void, never>()
        const preInvalidation = yield* cache.asset('AAPL').pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(firstStarted)

        yield* cache.invalidate

        // A post-invalidation caller must immediately start a new read instead of joining gen-1.
        const postInvalidation = yield* cache.asset('AAPL')
        expect(postInvalidation.evidence.requestId).toBe('fresh-gen-2-2')
        expect(calls).toBe(2)

        // Now complete gen-1; it must NOT overwrite gen-2 in cache.
        releaseFirst?.()
        const oldResult = yield* Fiber.await(preInvalidation)
        expect(Exit.isSuccess(oldResult)).toBe(true)

        const afterSettle = yield* cache.asset('AAPL')
        expect(afterSettle.evidence.requestId).toBe('fresh-gen-2-2')
        expect(calls).toBe(2)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('generation increments monotonically on each invalidate call', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    const cache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) => Effect.succeed(makeAssetRead(symbol, new Date(startMs).toISOString())),
      account: Effect.succeed(makeAccountRead(new Date(startMs).toISOString())),
      accountConfiguration: Effect.succeed(makeConfigRead(new Date(startMs).toISOString())),
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        const g0 = cache.generation()
        yield* cache.invalidate
        const g1 = cache.generation()
        yield* cache.invalidate
        const g2 = cache.generation()
        expect(g1).toBe(g0 + 1)
        expect(g2).toBe(g1 + 1)
      }),
    )
  })

  test('evicts least-recently-used assets once maxAssetEntries capacity is exceeded', async () => {
    const startMs = Date.parse('2026-12-29T15:00:00.000Z')
    expect(defaultEntryEligibilityAssetCacheMaxEntries).toBe(64)
    const callsBySymbol = new Map<string, number>()
    const cache = makeEntryEligibilityCache(
      {
        assetBySymbol: (symbol) =>
          Effect.sync(() => {
            callsBySymbol.set(symbol, (callsBySymbol.get(symbol) ?? 0) + 1)
            return makeAssetRead(symbol, new Date(startMs).toISOString())
          }),
        account: Effect.succeed(makeAccountRead(new Date(startMs).toISOString())),
        accountConfiguration: Effect.succeed(makeConfigRead(new Date(startMs).toISOString())),
      },
      { maxAssetEntries: 2 },
    )

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        yield* cache.asset('AAPL')
        yield* cache.asset('MSFT')
        // Touch AAPL so MSFT becomes LRU.
        yield* cache.asset('AAPL')
        yield* cache.asset('NVDA')

        yield* cache.asset('AAPL')
        expect(callsBySymbol.get('AAPL')).toBe(1)
        yield* cache.asset('MSFT')
        expect(callsBySymbol.get('MSFT')).toBe(2)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })
})
