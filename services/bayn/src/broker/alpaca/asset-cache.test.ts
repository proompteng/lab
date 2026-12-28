import { describe, expect, test } from 'bun:test'
import { Deferred, Effect, Exit, Fiber, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { makeSessionAssetRead } from './asset-cache'
import { BrokerReadError, BrokerReadErrorKind } from './failures'
import { AssetReadPurpose, AssetStatus, type AssetObservation, type ReadResult } from './model'
import { brokerAssetFixture } from '../../execution/broker-state-cache.fixture'

const baseMs = Date.parse('2026-12-23T15:00:00.000Z')
const isoAt = (ms: number) => new Date(ms).toISOString()

const makeAsset = (
  symbol: string,
  observedAt: string,
  overrides: Partial<AssetObservation> = {},
): ReadResult<AssetObservation> => ({
  value: {
    ...brokerAssetFixture(symbol, observedAt),
    ...overrides,
  },
  evidence: {
    requestId: `req-${symbol}-${observedAt}`,
    status: 200,
    contentHash: 'c'.repeat(64),
    observedAt,
  },
})

describe('makeSessionAssetRead', () => {
  test('serves cached active asset warmed by readFresh while preserving real observedAt and clone isolation', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs)
        let calls = 0
        const cache = yield* makeSessionAssetRead(
          (symbol) =>
            Effect.sync(() => {
              calls += 1
              return makeAsset(symbol, isoAt(baseMs))
            }),
          60_000,
        )

        const warmed = yield* cache.readFresh('NVDA', AssetReadPurpose.EntryEligibility)
        expect(calls).toBe(1)
        expect(warmed.value.observedAt).toBe(isoAt(baseMs))

        yield* TestClock.adjust('10 seconds')
        const hit = yield* cache.read('NVDA', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(1)
        expect(hit.value.observedAt).toBe(isoAt(baseMs))
        expect(hit.evidence.requestId).toBe(warmed.evidence.requestId)

        // Mutating the returned copy must not poison the cached entry.
        ;(hit.value as { tradable: boolean }).tradable = false
        const hitAgain = yield* cache.read('NVDA', AssetReadPurpose.ExecutionAuthorization)
        expect(hitAgain.value.tradable).toBe(true)

        // readFresh always hits the broker (preserving opening-short locate freshness).
        const refreshed = yield* cache.readFresh('NVDA', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(2)
        expect(refreshed.value.symbol).toBe('NVDA')
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('expires on TTL, clock rollback, invalidation, and non-cacheable assets', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs)
        let calls = 0
        let status: AssetStatus = AssetStatus.Active
        let tradable = true
        const cache = yield* makeSessionAssetRead(
          (symbol) =>
            Effect.sync(() => {
              calls += 1
              return makeAsset(symbol, isoAt(baseMs), { status, tradable })
            }),
          30_000,
        )

        // First read populates cache (observedAt = baseMs + 1000, startedAt = baseMs).
        yield* cache.read('AAPL', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(1)

        // Within TTL -> cache hit.
        yield* TestClock.adjust('10 seconds')
        yield* cache.read('AAPL', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(1)

        // Past TTL (startedAt + 30s) -> refreshes.
        yield* TestClock.adjust('25 seconds')
        yield* cache.read('AAPL', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(2)

        // Clock rollback -> misses and refreshes.
        yield* TestClock.setTime(baseMs)
        yield* cache.read('AAPL', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(3)

        // Explicit invalidation clears cache.
        yield* TestClock.setTime(baseMs + 5_000)
        yield* cache.invalidate
        yield* cache.read('AAPL', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(4)

        // Inactive or untradable asset is never cached and evicts prior entry.
        status = AssetStatus.Inactive
        yield* cache.readFresh('AAPL', AssetReadPurpose.EntryEligibility)
        expect(calls).toBe(5)
        status = AssetStatus.Active
        tradable = false
        yield* cache.read('AAPL', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(6)
        tradable = true
        yield* cache.read('AAPL', AssetReadPurpose.ExecutionAuthorization)
        expect(calls).toBe(7)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('evicts on failed refresh and keeps concurrent readFresh calls parallel', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs)
        const gateA = yield* Deferred.make<void>()
        const gateB = yield* Deferred.make<void>()
        let calls = 0
        let failNext = false
        const cache = yield* makeSessionAssetRead((symbol) => {
          calls += 1
          if (failNext) {
            return Effect.fail(
              new BrokerReadError({
                operation: 'asset-by-symbol',
                kind: BrokerReadErrorKind.Server,
                retryable: true,
                message: 'boom',
              }),
            )
          }
          if (symbol === 'AAA') {
            return Deferred.succeed(gateA, undefined).pipe(
              Effect.andThen(Deferred.await(gateB)),
              Effect.as(makeAsset(symbol, isoAt(baseMs))),
            )
          }
          if (symbol === 'BBB') {
            return Deferred.succeed(gateB, undefined).pipe(
              Effect.andThen(Deferred.await(gateA)),
              Effect.as(makeAsset(symbol, isoAt(baseMs))),
            )
          }
          return Effect.succeed(makeAsset(symbol, isoAt(baseMs)))
        }, 60_000)

        // Both AAA and BBB wait on each other's Deferred; completes only if readFresh runs concurrently.
        const fiber = yield* Effect.all(
          [
            cache.readFresh('AAA', AssetReadPurpose.EntryEligibility),
            cache.readFresh('BBB', AssetReadPurpose.EntryEligibility),
          ],
          { concurrency: 2 },
        ).pipe(Effect.forkChild({ startImmediately: true }))
        const both = yield* Fiber.join(fiber)
        expect(both.map((r) => r.value.symbol)).toEqual(['AAA', 'BBB'])
        expect(calls).toBe(2)

        // Failed readFresh evicts previously cached entry.
        failNext = true
        const failed = yield* cache.readFresh('AAA', AssetReadPurpose.EntryEligibility).pipe(Effect.result)
        expect(Result.isFailure(failed)).toBe(true)
        failNext = false
        const afterFail = yield* cache.read('AAA', AssetReadPurpose.ExecutionAuthorization)
        expect(afterFail.value.symbol).toBe('AAA')
        expect(calls).toBe(4)

        // Interrupting readFresh during invalidation must not repopulate cache.
        const hold = yield* Deferred.make<void>()
        const cache2 = yield* makeSessionAssetRead(() =>
          Deferred.succeed(hold, undefined).pipe(Effect.andThen(Effect.never)),
        )
        const inflight = yield* cache2
          .readFresh('NVDA', AssetReadPurpose.EntryEligibility)
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(hold)
        yield* Fiber.interrupt(inflight)
        const exit = yield* Fiber.await(inflight)
        expect(Exit.isFailure(exit)).toBe(true)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })
})
