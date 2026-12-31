import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Fiber, Result, Schedule, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { UtcInstantSchema } from '../../schemas'
import { utcInstantFromEpochMillis } from '../../time'
import { brokerReadBackoffUntil, makeBrokerObservationBudget, protectionReleaseReadCount } from './poll-budget'

const url = 'https://paper-api.alpaca.markets/v2/account'
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))
const transport = (
  options: (attempt: number) => { readonly status?: number; readonly headers?: Record<string, string> } = () => ({}),
  latencyMs = 0,
) => {
  const starts: number[] = []
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      starts.push(yield* Clock.currentTimeMillis)
      const response = options(starts.length)
      yield* Effect.sleep(latencyMs)
      return HttpClientResponse.fromWeb(request, new Response('{}', { status: 200, ...response }))
    }),
  )
  return { client, starts }
}

describe('broker observation HTTP budget', () => {
  test('charges every retained root and held stop without admitting a fifth position', () => {
    expect([0, 1, 2, 3].map(protectionReleaseReadCount)).toEqual([4, 6, 8, 10])
    for (const count of [-1, 0.5, 4, Number.NaN]) expect(() => protectionReleaseReadCount(count)).toThrow(RangeError)
  })
  test.each([
    { remaining: 61, allowed: true },
    { remaining: 60, allowed: false },
    { remaining: 57, allowed: false },
    { remaining: 56, allowed: false },
  ])(
    'reserves up to ten protective reads while charging unattested responses ($remaining)',
    async ({ remaining, allowed }) =>
      run(
        Effect.gen(function* () {
          const budget = yield* makeBrokerObservationBudget
          const source = transport((attempt) =>
            attempt === 1
              ? {
                  headers: {
                    'x-ratelimit-limit': '200',
                    'x-ratelimit-remaining': String(remaining),
                    'x-ratelimit-reset': '60',
                  },
                }
              : {},
          )
          const client = budget.decorate(source.client)
          yield* budget.beginCapture
          expect(yield* budget.protectionReadAllowance).toBeUndefined()
          yield* client.get(url)
          yield* client.get(url)
          expect(yield* budget.protectionReadAllowance).toEqual(
            allowed ? { expiresAtMs: 60_000, requestCostMs: 600 } : undefined,
          )
          expect(yield* budget.nextPollNotBeforeMs).toBe(1_200)
          yield* TestClock.adjust(60_000)
          expect(yield* budget.protectionReadAllowance).toBeUndefined()
        }),
      ),
  )

  test.each(['101', '100'])(
    'retains measured request headroom when a successful PAPER response reports reset %s',
    async (reset) => {
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(100_754)
          const budget = yield* makeBrokerObservationBudget
          const source = transport(() => ({
            headers: {
              'x-ratelimit-limit': '200',
              'x-ratelimit-remaining': '198',
              'x-ratelimit-reset': reset,
            },
          }))
          yield* budget.beginCapture
          yield* budget.decorate(source.client).get(url)
          yield* TestClock.adjust(25_000)
          expect(yield* budget.protectionReadAllowance).toEqual({ expiresAtMs: 160_754, requestCostMs: 600 })
          yield* TestClock.adjust(35_000)
          expect(yield* budget.protectionReadAllowance).toBeUndefined()
        }),
      )
    },
  )

  test.each([14, 33, 34, 52, 60, 62])(
    'charges every attempt in a %s-call paginated capture to its next poll',
    async (count) => {
      await run(
        Effect.gen(function* () {
          const budget = yield* makeBrokerObservationBudget
          const source = transport()
          const client = budget.decorate(source.client)
          const pending = yield* Effect.all(
            Array.from({ length: count }, () => client.get(url)),
            { concurrency: 2 },
          ).pipe(Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(count * 600)
          yield* Fiber.join(pending)
          expect(source.starts).toEqual(Array.from({ length: count }, () => 0))
          expect(yield* budget.nextPollNotBeforeMs).toBe(count * 600)
        }),
      )
    },
  )
  test('preserves unpaid request cost across captures and starts a new budget after it elapses', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport()
        const client = budget.decorate(source.client)
        yield* budget.beginCapture
        yield* Effect.all(
          Array.from({ length: 34 }, () => client.get(url)),
          { concurrency: 2 },
        )
        expect(yield* budget.nextPollNotBeforeMs).toBe(20_400)
        const early = yield* budget.beginCapture.pipe(
          Effect.andThen(client.get(url)),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(20_399)
        expect(source.starts).toHaveLength(34)
        expect(yield* budget.nextPollNotBeforeMs).toBe(20_400)
        yield* TestClock.adjust(1)
        yield* Fiber.join(early)
        expect(source.starts[34]).toBe(20_400)
        expect(yield* budget.nextPollNotBeforeMs).toBe(21_000)
        yield* TestClock.adjust(9_600)
        yield* budget.beginCapture
        yield* client.get(url)
        expect(yield* budget.nextPollNotBeforeMs).toBe(30_600)
      }),
    )
  })
  test('interrupting an early capture preserves its outstanding request cost', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport()
        const client = budget.decorate(source.client)
        yield* budget.beginCapture
        yield* Effect.all(
          Array.from({ length: 34 }, () => client.get(url)),
          { concurrency: 2 },
        )
        const cancelled = yield* budget.beginCapture.pipe(
          Effect.andThen(client.get(url)),
          Effect.timeout(5_000),
          Effect.result,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(5_000)
        expect(Result.isFailure(yield* Fiber.join(cancelled))).toBe(true)
        expect(source.starts).toHaveLength(34)
        expect(yield* budget.nextPollNotBeforeMs).toBe(20_400)
        const resumed = yield* budget.beginCapture.pipe(
          Effect.andThen(client.get(url)),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(15_399)
        expect(source.starts).toHaveLength(34)
        yield* TestClock.adjust(1)
        yield* Fiber.join(resumed)
        expect(source.starts[34]).toBe(20_400)
        expect(yield* budget.nextPollNotBeforeMs).toBe(21_000)
      }),
    )
  })
  test('preserves capture concurrency instead of spacing network requests', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport(() => ({}), 5_000)
        const client = budget.decorate(source.client)
        const pending = yield* Effect.all([client.get(url), client.get(url)], { concurrency: 2 }).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(600)
        expect(source.starts).toEqual([0, 0])
        yield* TestClock.adjust(5_000)
        yield* Fiber.join(pending)
      }),
    )
  })
  test('charges actual transient retry attempts to the next poll', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport((attempt) => ({ status: attempt === 1 ? 503 : 200 }))
        const client = budget
          .decorate(source.client)
          .pipe(HttpClient.retryTransient({ times: 1, schedule: Schedule.spaced(1) }))
        const pending = yield* client.get(url).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(600)
        expect((yield* Fiber.join(pending)).status).toBe(200)
        expect(source.starts).toEqual([0, 1])
        expect(yield* budget.nextPollNotBeforeMs).toBe(1_200)
      }),
    )
  })
  test.each([
    {
      name: 'account reserve',
      status: 200,
      headers: { 'x-ratelimit-limit': '200', 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': '60' },
      resetMs: 60_000,
    },
    { name: '429 Retry-After seconds', status: 429, headers: { 'retry-after': '75' }, resetMs: 75_000 },
    { name: '503 Retry-After seconds', status: 503, headers: { 'retry-after': '75' }, resetMs: 75_000 },
    {
      name: '429 Retry-After HTTP date',
      status: 429,
      headers: { 'retry-after': new Date(75_000).toUTCString() },
      resetMs: 75_000,
    },
    {
      name: '429 without usable headers',
      status: 429,
      headers: { 'x-ratelimit-reset': 'garbage', 'retry-after': 'NaN' },
      resetMs: 60_000,
    },
    { name: 'exhausted quota without reset', status: 200, headers: { 'x-ratelimit-remaining': '0' }, resetMs: 60_000 },
  ])('defers background reads for $name', async ({ status, headers, resetMs }) => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport((attempt) => (attempt === 1 ? { status, headers } : {}))
        const client = budget.decorate(source.client)
        yield* client.get(url)
        expect(yield* budget.nextPollNotBeforeMs).toBe(resetMs)
        const pending = yield* client.get(url).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(resetMs - 1)
        expect(source.starts).toEqual([0])
        yield* TestClock.adjust(1)
        yield* Fiber.join(pending)
        expect(source.starts).toEqual([0, resetMs])
      }),
    )
  })
  test('retains a smaller reported limit across responses without quota headers', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport((attempt) => (attempt === 1 ? { headers: { 'x-ratelimit-limit': '100' } } : {}))
        const client = budget.decorate(source.client)
        const pending = yield* Effect.forEach([1, 2, 3], () => client.get(url)).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(2_400)
        yield* Fiber.join(pending)
        expect(source.starts).toEqual([0, 0, 0])
        expect(yield* budget.nextPollNotBeforeMs).toBe(3_600)
      }),
    )
  })
  test('charges every resumed history page after a quota reset to the next capture', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport((attempt) =>
          attempt === 1
            ? { headers: { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '25', 'x-ratelimit-reset': '60' } }
            : {},
        )
        const client = budget.decorate(source.client)
        yield* budget.beginCapture
        yield* client.get(url)
        const remainingPages = yield* Effect.all(
          Array.from({ length: 51 }, () => client.get(url)),
          { concurrency: 2 },
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(59_999)
        expect(source.starts).toEqual([0])
        yield* TestClock.adjust(1)
        yield* Fiber.join(remainingPages)
        expect(source.starts.slice(1)).toEqual(Array.from({ length: 51 }, () => 60_000))
        expect(yield* budget.nextPollNotBeforeMs).toBe(121_200)
        const next = yield* budget.beginCapture.pipe(
          Effect.andThen(client.get(url)),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(61_199)
        expect(source.starts).toHaveLength(52)
        yield* TestClock.adjust(1)
        yield* Fiber.join(next)
        expect(source.starts[52]).toBe(121_200)
        expect(yield* budget.nextPollNotBeforeMs).toBe(122_400)
      }),
    )
  })
  test('a short quota wait preserves request cost that has not elapsed', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const source = transport((attempt) =>
          attempt === 34 ? { headers: { 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': '1' } } : {},
        )
        const client = budget.decorate(source.client)
        yield* budget.beginCapture
        yield* Effect.all(
          Array.from({ length: 34 }, () => client.get(url)),
          { concurrency: 2 },
        )
        const resumed = yield* client.get(url).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(999)
        expect(source.starts).toHaveLength(34)
        yield* TestClock.adjust(1)
        yield* Fiber.join(resumed)
        expect(source.starts[34]).toBe(1_000)
        expect(yield* budget.nextPollNotBeforeMs).toBe(21_000)
      }),
    )
  })
  test('capture cancellation and client replacement preserve the quota reset', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const first = transport(() => ({ headers: { 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': '60' } }))
        const client = budget.decorate(first.client)
        yield* client.get(url)
        const cancelled = yield* client
          .get(url)
          .pipe(Effect.timeout(30_000), Effect.result, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(30_000)
        expect(Result.isFailure(yield* Fiber.join(cancelled))).toBe(true)
        expect(first.starts).toEqual([0])
        expect(yield* budget.nextPollNotBeforeMs).toBe(60_000)
        const replacement = transport()
        const pending = yield* budget
          .decorate(replacement.client)
          .get(url)
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(29_999)
        expect(replacement.starts).toEqual([])
        yield* TestClock.adjust(1)
        yield* Fiber.join(pending)
        expect(replacement.starts).toEqual([60_000])
      }),
    )
  })

  test.each([
    {
      name: '429 Retry-After seconds shorter than the default window without x-ratelimit-reset',
      status: 429,
      now: 10_000,
      headers: { 'retry-after': '4' },
      expected: 14_000,
    },
    {
      name: '429 Retry-After HTTP date shorter than the default window without x-ratelimit-reset',
      status: 429,
      now: 10_000,
      headers: { 'retry-after': new Date(14_000).toUTCString() },
      expected: 14_000,
    },
    {
      name: '429 future Retry-After when x-ratelimit-reset is already expired',
      status: 429,
      now: 10_000,
      headers: { 'retry-after': '4', 'x-ratelimit-reset': '10' },
      expected: 14_000,
    },
    {
      name: '429 expired x-ratelimit-reset without a future Retry-After falls back to the quota window',
      status: 429,
      now: 10_000,
      headers: { 'x-ratelimit-reset': '10', 'retry-after': '0' },
      expected: 70_000,
    },
    {
      name: '429 future x-ratelimit-reset when Retry-After is zero',
      status: 429,
      now: 10_000,
      headers: { 'x-ratelimit-reset': '15', 'retry-after': '0' },
      expected: 15_000,
    },
    {
      name: '429 millisecond epoch x-ratelimit-reset outside canonical UTC falls back to the quota window',
      status: 429,
      now: 10_000,
      headers: { 'x-ratelimit-reset': '1765140840000' },
      expected: 70_000,
    },
    {
      name: '429 out-of-range x-ratelimit-reset preserves a valid companion Retry-After',
      status: 429,
      now: 10_000,
      headers: { 'x-ratelimit-reset': '1765140840000', 'retry-after': '5' },
      expected: 15_000,
    },
    {
      name: '429 out-of-range Retry-After falls back to the quota window',
      status: 429,
      now: 10_000,
      headers: { 'retry-after': '999999999999' },
      expected: 70_000,
    },
    {
      name: '503 out-of-range Retry-After does not invent a non-canonical backoff',
      status: 503,
      now: 10_000,
      headers: { 'retry-after': '999999999999' },
      expected: 0,
    },
  ])('brokerReadBackoffUntil handles $name', ({ status, now, headers, expected }) => {
    const response = HttpClientResponse.fromWeb(HttpClientRequest.get(url), new Response('{}', { status, headers }))
    const backoffUntil = brokerReadBackoffUntil(response, now)
    expect(backoffUntil).toBe(expected)
    if (backoffUntil > 0) expect(Schema.is(UtcInstantSchema)(utcInstantFromEpochMillis(backoffUntil))).toBe(true)
  })

  test('replaces headroom on quota rollover instead of pinning stale low remaining from an older reset window', async () => {
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(55_000)
        const budget = yield* makeBrokerObservationBudget
        let call = 0
        const source = transport(() => {
          call += 1
          if (call === 1) {
            // Low remaining near end of window 60s -> denies protection reads (52 - 4 = 48 < 50).
            return {
              headers: {
                'x-ratelimit-limit': '200',
                'x-ratelimit-remaining': '52',
                'x-ratelimit-reset': '60',
              },
            }
          }
          if (call === 2) {
            // Rolled over into fresh window 120s with remaining=199 -> MUST replace headroom!
            return {
              headers: {
                'x-ratelimit-limit': '200',
                'x-ratelimit-remaining': '199',
                'x-ratelimit-reset': '120',
              },
            }
          }
          // Out-of-order late response from older window 60s MUST NOT clobber newer window 120s.
          return {
            headers: {
              'x-ratelimit-limit': '200',
              'x-ratelimit-remaining': '51',
              'x-ratelimit-reset': '60',
            },
          }
        })
        const client = budget.decorate(source.client)
        yield* budget.beginCapture
        yield* client.get(url)
        expect(yield* budget.protectionReadAllowance).toBeUndefined()
        yield* TestClock.setTime(61_000)
        yield* client.get(url)
        expect(yield* budget.protectionReadAllowance).toEqual({ expiresAtMs: 121_000, requestCostMs: 600 })
        yield* client.get(url)
        expect(yield* budget.protectionReadAllowance).toEqual({ expiresAtMs: 121_000, requestCostMs: 600 })
      }),
    )
  })

  test('ignores out-of-order in-flight responses from a prior windowId after a fresh window opens', async () => {
    await run(
      Effect.gen(function* () {
        const budget = yield* makeBrokerObservationBudget
        const releaseStale = Promise.withResolvers<void>()
        let attempt = 0
        const client = budget.decorate(
          HttpClient.make((request) =>
            Effect.gen(function* () {
              attempt += 1
              if (attempt === 1) {
                // Slow in-flight request from window 1 that returns late with 429 + remaining=0!
                yield* Effect.promise(() => releaseStale.promise)
                return HttpClientResponse.fromWeb(
                  request,
                  new Response('{}', {
                    status: 429,
                    headers: { 'x-ratelimit-limit': '200', 'x-ratelimit-remaining': '0', 'retry-after': '60' },
                  }),
                )
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response('{}', {
                  status: 200,
                  headers: {
                    'x-ratelimit-limit': '200',
                    'x-ratelimit-remaining': '195',
                    'x-ratelimit-reset': '120',
                  },
                }),
              )
            }),
          ),
        )
        yield* budget.beginCapture
        const staleInFlight = yield* client.get(url).pipe(Effect.forkChild({ startImmediately: true }))
        // Advance past request pacing cost and open a fresh capture window (advances windowId!).
        yield* TestClock.adjust(1_000)
        yield* budget.beginCapture
        yield* client.get(url)
        expect(yield* budget.protectionReadAllowance).toEqual({ expiresAtMs: 61_000, requestCostMs: 600 })
        // Now release the stale window-1 429 response; it must NOT pollute window 2!
        releaseStale.resolve()
        yield* Fiber.join(staleInFlight)
        expect(yield* budget.protectionReadAllowance).toEqual({ expiresAtMs: 61_000, requestCostMs: 600 })
        expect(yield* budget.nextPollNotBeforeMs).toBe(1_600)
      }),
    )
  })

  test('observeExternal propagates probeProtection HTTP 429 backoff into shared quota budget', async () => {
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(10_000)
        const budget = yield* makeBrokerObservationBudget
        const source = transport(() => ({
          headers: { 'x-ratelimit-limit': '200', 'x-ratelimit-remaining': '190', 'x-ratelimit-reset': '70' },
        }))
        yield* budget.beginCapture
        yield* budget.decorate(source.client).get(url)
        expect(yield* budget.protectionReadAllowance).toEqual({ expiresAtMs: 70_000, requestCostMs: 600 })
        const response429 = HttpClientResponse.fromWeb(
          HttpClientRequest.get(url),
          new Response('{}', { status: 429, headers: { 'retry-after': '45' } }),
        )
        yield* budget.observeExternal(response429)
        expect(yield* budget.protectionReadAllowance).toBeUndefined()
        expect(yield* budget.nextPollNotBeforeMs).toBe(55_000)
      }),
    )
  })

  test('canSpendAdditionalReads enforces 25% reserve floor, unattested in-flight reads, and quota resets', async () => {
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(10_000)
        const budget = yield* makeBrokerObservationBudget
        expect(yield* budget.canSpendAdditionalReads(-1)).toBe(false)
        expect(yield* budget.canSpendAdditionalReads(1.5)).toBe(false)
        // Before any quota headers are observed, additional reads are permitted.
        expect(yield* budget.canSpendAdditionalReads(10)).toBe(true)

        let remaining = '65'
        const source = transport(() => ({
          headers: {
            'x-ratelimit-limit': '200',
            'x-ratelimit-remaining': remaining,
            'x-ratelimit-reset': '70',
          },
        }))
        const client = budget.decorate(source.client)
        yield* budget.beginCapture
        yield* client.get(url)
        // Reserve floor is 50 (25% of 200). 65 - 14 = 51 > 50 (allowed), 65 - 15 = 50 <= 50 (denied).
        expect(yield* budget.canSpendAdditionalReads(14)).toBe(true)
        expect(yield* budget.canSpendAdditionalReads(15)).toBe(false)

        // An unattested response reduces available headroom further.
        const unattested = budget.decorate(transport(() => ({})).client)
        yield* unattested.get(url)
        expect(yield* budget.canSpendAdditionalReads(14)).toBe(false)
        expect(yield* budget.canSpendAdditionalReads(13)).toBe(true)

        // A 429 reset window blocks additional reads until reset passes.
        yield* budget.observeExternal(
          HttpClientResponse.fromWeb(
            HttpClientRequest.get(url),
            new Response('{}', { status: 429, headers: { 'retry-after': '20' } }),
          ),
        )
        expect(yield* budget.canSpendAdditionalReads(1)).toBe(false)
        yield* TestClock.adjust(20_000)
        expect(yield* budget.canSpendAdditionalReads(1)).toBe(true)
      }),
    )
  })
})
