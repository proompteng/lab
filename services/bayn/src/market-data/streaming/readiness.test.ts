import { expect, test } from 'bun:test'
import { Deferred, Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { MarketChangeReason, type MarketChangedWakeup } from '../../execution/events'
import { KafkaMarketFailure } from './kafka'
import { makeMarketHints, marketHintSupersededControlMaxRetries } from './readiness'

const revision = 'a'.repeat(40)
const producerId = '96d77600-414a-4211-9342-f3a986254fbc'

test('1000 immediate changes retain one immutable in-flight hint and the latest change only', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hints = yield* makeMarketHints(revision, producerId)
        const began = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const finished = yield* Deferred.make<void>()
        const delivered: MarketChangedWakeup[] = []
        yield* hints
          .serve((event) =>
            Effect.gen(function* () {
              delivered.push(event)
              if (delivered.length === 1) {
                yield* Deferred.succeed(began, undefined)
                yield* Deferred.await(release)
              } else yield* Deferred.succeed(finished, undefined)
            }),
          )
          .pipe(Effect.forkScoped)
        yield* hints.changed(MarketChangeReason.Startup)
        yield* Deferred.await(began)
        for (let sequence = 2; sequence <= 1000; sequence++) yield* hints.changed(MarketChangeReason.Data)
        expect(delivered.map((event) => event.sequence)).toEqual([1])
        expect(Object.isFrozen(delivered[0])).toBe(true)
        yield* Deferred.succeed(release, undefined)
        yield* Deferred.await(finished)
        expect(delivered.map((event) => event.sequence)).toEqual([1, 1000])
        expect(delivered[0]?.reason).toBe(MarketChangeReason.Startup)
        yield* TestClock.adjust('1 hour')
        expect(delivered).toHaveLength(2)
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
})

test('a lost ingress ACK retries the exact retained bytes before a newer quiet recovery hint', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hints = yield* makeMarketHints(revision, producerId)
        const began = yield* Deferred.make<void>()
        const finished = yield* Deferred.make<void>()
        const accepted = new Set<string>()
        const attempts: string[] = []
        let ingressAvailable = false
        yield* hints
          .serve((event) =>
            Effect.gen(function* () {
              attempts.push(JSON.stringify(event))
              yield* Deferred.succeed(began, undefined)
              if (!ingressAvailable) {
                // The ingress accepted this exact identity, but the response was lost.
                accepted.add(event.eventId)
                return yield* new KafkaMarketFailure({ operation: 'read', message: 'lost ingress acknowledgement' })
              }
              accepted.add(event.eventId)
              if (event.reason === MarketChangeReason.Ready) yield* Deferred.succeed(finished, undefined)
            }),
          )
          .pipe(Effect.forkScoped)
        yield* hints.changed(MarketChangeReason.Startup)
        yield* Deferred.await(began)
        yield* hints.changed(MarketChangeReason.Recovery)
        yield* hints.changed(MarketChangeReason.Ready)
        yield* TestClock.adjust('2 minutes')
        expect(attempts.length).toBeLessThan(12)
        expect(new Set(attempts).size).toBe(1)
        expect(accepted.size).toBe(1)
        ingressAvailable = true
        yield* TestClock.adjust('30 seconds')
        yield* Deferred.await(finished)
        expect(attempts.at(-1)).not.toBe(attempts[0])
        expect(accepted.size).toBe(2)
        expect(JSON.parse(attempts.at(-1) ?? '{}')).toMatchObject({ sequence: 3, reason: MarketChangeReason.Ready })
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
})

test('interruption cancels an unacknowledged hint without fabricating acceptance', async () => {
  let finalized = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hints = yield* makeMarketHints(revision, producerId)
        const began = yield* Deferred.make<void>()
        const publisher = yield* hints
          .serve(() =>
            Deferred.succeed(began, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  finalized += 1
                }),
              ),
            ),
          )
          .pipe(Effect.forkScoped)
        yield* hints.changed(MarketChangeReason.Startup)
        yield* Deferred.await(began)
        yield* Fiber.interrupt(publisher)
        expect(Exit.isFailure(yield* Fiber.await(publisher))).toBe(true)
      }),
    ),
  )
  expect(finalized).toBe(1)
})

test.each([MarketChangeReason.Startup, MarketChangeReason.Recovery, MarketChangeReason.Ready] as const)(
  'Data bursts never downgrade a queued %s control hint',
  async (controlReason) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hints = yield* makeMarketHints(revision, producerId)
          const began = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const secondDelivered = yield* Deferred.make<void>()
          const delivered: MarketChangedWakeup[] = []
          yield* hints
            .serve((event) =>
              Effect.gen(function* () {
                delivered.push(event)
                if (delivered.length === 1) {
                  yield* Deferred.succeed(began, undefined)
                  yield* Deferred.await(release)
                } else {
                  yield* Deferred.succeed(secondDelivered, undefined)
                }
              }),
            )
            .pipe(Effect.forkScoped)

          yield* hints.changed(MarketChangeReason.Data)
          yield* Deferred.await(began)
          yield* hints.changed(controlReason)
          for (let i = 0; i < 10; i += 1) yield* hints.changed(MarketChangeReason.Data)
          yield* Deferred.succeed(release, undefined)
          yield* Deferred.await(secondDelivered)
          expect(delivered.map((event) => event.reason)).toEqual([MarketChangeReason.Data, controlReason])
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )
  },
)

test('a stale popped Data retry is interrupted immediately when a newer hint arrives', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hints = yield* makeMarketHints(revision, producerId)
        const firstFailed = yield* Deferred.make<void>()
        const recovered = yield* Deferred.make<void>()
        const attempted: Array<{ sequence: number; reason: MarketChangeReason }> = []
        yield* hints
          .serve((event) =>
            Effect.gen(function* () {
              attempted.push({ sequence: event.sequence, reason: event.reason })
              if (event.reason === MarketChangeReason.Data) {
                yield* Deferred.succeed(firstFailed, undefined)
                return yield* new KafkaMarketFailure({ operation: 'read', message: 'temporary failure' })
              }
              yield* Deferred.succeed(recovered, undefined)
            }),
          )
          .pipe(Effect.forkScoped)

        yield* hints.changed(MarketChangeReason.Data)
        yield* Deferred.await(firstFailed)
        // Yield once so serve() enters its retry wait, then enqueue Recovery without advancing TestClock.
        yield* Effect.yieldNow
        yield* hints.changed(MarketChangeReason.Recovery)
        yield* Deferred.await(recovered)
        expect(attempted).toEqual([
          { sequence: 1, reason: MarketChangeReason.Data },
          { sequence: 2, reason: MarketChangeReason.Recovery },
        ])
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
})

test('a superseded Control hint stops retrying after its bounded retry cap and advances to the newer hint', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hints = yield* makeMarketHints(revision, producerId)
        const firstAttempted = yield* Deferred.make<void>()
        const deliveredRecovery = yield* Deferred.make<void>()
        const attempts: MarketChangeReason[] = []
        yield* hints
          .serve((event) =>
            Effect.gen(function* () {
              attempts.push(event.reason)
              if (event.reason === MarketChangeReason.Startup) {
                yield* Deferred.succeed(firstAttempted, undefined)
                return yield* new KafkaMarketFailure({ operation: 'read', message: 'startup stuck failing' })
              }
              yield* Deferred.succeed(deliveredRecovery, undefined)
            }),
          )
          .pipe(Effect.forkScoped)

        yield* hints.changed(MarketChangeReason.Startup)
        yield* Deferred.await(firstAttempted)
        yield* hints.changed(MarketChangeReason.Recovery)
        yield* TestClock.adjust('10 minutes')
        yield* Deferred.await(deliveredRecovery)
        expect(attempts.filter((reason) => reason === MarketChangeReason.Startup)).toHaveLength(
          marketHintSupersededControlMaxRetries + 1,
        )
        expect(attempts.at(-1)).toBe(MarketChangeReason.Recovery)
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
})
