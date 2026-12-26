import { makePostgresFixture } from '../../testing/postgres-fixture.test-support'
import { expect, spyOn, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Exit, Layer, Result } from 'effect'
import { Reactivity } from 'effect/reactivity'

import { streamingFixture } from '../../testing/streaming-market-fixture'
import { IntradayMarketData } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { KafkaMarketFailure, KafkaMarketProjection } from './kafka'
import * as replay from './replay'
import { StreamingIntradayMarketDataLive } from './service'

test('readiness validates the owner without transferring a retained cut and preserves its failure', async () => {
  const unavailable = new KafkaMarketFailure({ operation: 'bootstrap', message: 'Source history is incomplete' })
  let checks = 0
  let fail = false
  const live = StreamingIntradayMarketDataLive.pipe(
    Layer.provide(
      Layer.effect(
        PgClient.PgClient,
        makePostgresFixture({
          acquirer: Effect.die('Readiness must not query PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(KafkaMarketProjection, {
        startWakeups: () => Effect.void,
        check: Effect.suspend(() => {
          checks++
          return fail ? Effect.fail(unavailable) : Effect.void
        }),
        read: () => Effect.die('Readiness must not transfer the retained projection'),
        hasEntryFeature: () => Effect.die('Service readiness must not check entry features'),
        status: Effect.succeed({ epoch: 'source-epoch', ready: false, sequence: 0, bootstrapDeadlineAtMs: null }),
      }),
    ),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const market = yield* IntradayMarketData
        yield* market.check
        fail = true
        const result = yield* market.check.pipe(Effect.result)
        expect(checks).toBe(2)
        if (Result.isSuccess(result)) throw new Error('Incomplete source history must fail readiness')
        expect(result.failure).toMatchObject({ component: 'market-data', operation: 'check', cause: unavailable })
      }).pipe(Effect.provide(live), Effect.provide(Reactivity.layer)),
    ),
  )
})

test('reuses an exact captured cut without reconstructing it again and still rejects changed source rows', async () => {
  const fixture = streamingFixture()
  const reproduce = spyOn(replay, 'reproduceStreamingSnapshot')
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* makePostgresFixture({
            acquirer: Effect.die('Captured market evidence must not query PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const live = StreamingIntradayMarketDataLive.pipe(
            Layer.provide(Layer.succeed(PgClient.PgClient, sql)),
            Layer.provide(
              Layer.succeed(KafkaMarketProjection, {
                startWakeups: () => Effect.void,
                check: Effect.void,
                read: () => Effect.succeed(fixture.cut),
                hasEntryFeature: () => Effect.succeed(true),
                status: Effect.succeed({
                  epoch: 'fixture-epoch',
                  ready: true,
                  bootstrapDeadlineAtMs: null,
                  sequence: fixture.cut.projection.sequence,
                }),
              }),
            ),
          )
          yield* Effect.gen(function* () {
            const market = yield* IntradayMarketData
            const unobserved = yield* market.verifyReference(fixture.snapshot).pipe(Effect.exit)
            expect(Exit.isFailure(unobserved)).toBe(true)
            const captured = yield* market.loadSnapshot(fixture.query)
            if (captured.manifest.schemaVersion !== 'bayn.streaming-market-snapshot.v1')
              throw new Error('Expected a live streaming snapshot')
            const rows = Result.getOrThrow(persistIntradayRecordRows(captured))
            const restored = Result.getOrThrow(replay.reproduceStreamingSnapshot(captured.manifest, rows))
            reproduce.mockClear()
            const reference = yield* market.verifyReference(restored)
            expect(reference.manifest).toEqual(captured.manifest)
            expect(reproduce).not.toHaveBeenCalled()

            const returnedPosition = reference.manifest.streaming.positions[0]
            if (returnedPosition === undefined) throw new Error('Missing fixture source position')
            Object.assign(returnedPosition, { offset: '999999999' })
            const repeated = yield* market.verifyReference(restored)
            expect(repeated.manifest).toEqual(captured.manifest)
            expect(reproduce).not.toHaveBeenCalled()

            const first = restored.quotes[0]
            if (first === undefined) throw new Error('Missing fixture quote')
            const changed = {
              ...restored,
              quotes: [{ ...first, askPrice: first.askPrice + 1 }, ...restored.quotes.slice(1)],
            }
            const rejected = yield* market.verifyReference(changed).pipe(Effect.result)
            expect(Result.isFailure(rejected)).toBe(true)
            expect(reproduce).toHaveBeenCalledTimes(1)

            const latest = Object.entries(restored.latestQuotes)[0]
            if (latest === undefined) throw new Error('Missing fixture latest quote')
            const [symbol, quote] = latest
            const changedPricing = {
              ...restored,
              latestQuotes: { ...restored.latestQuotes, [symbol]: { ...quote, bidPrice: quote.bidPrice + 1 } },
            }
            const rejectedPricing = yield* market.verifyReference(changedPricing).pipe(Effect.result)
            expect(Result.isFailure(rejectedPricing)).toBe(true)
          }).pipe(Effect.provide(live))
        }),
      ).pipe(Effect.provide(Reactivity.layer)),
    )
  } finally {
    reproduce.mockRestore()
  }
})

test('loadSnapshot prefers single-pass kafka.readSnapshot without calling kafka.read', async () => {
  const fixture = streamingFixture()
  let readSnapshotCalls = 0
  let readCalls = 0
  const live = StreamingIntradayMarketDataLive.pipe(
    Layer.provide(
      Layer.effect(
        PgClient.PgClient,
        makePostgresFixture({
          acquirer: Effect.die('Single-pass loadSnapshot must not query PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(KafkaMarketProjection, {
        startWakeups: () => Effect.void,
        check: Effect.void,
        read: () => {
          readCalls += 1
          return Effect.die('loadSnapshot must not call read when readSnapshot is available')
        },
        readSnapshot: () => {
          readSnapshotCalls += 1
          return Effect.succeed(fixture.snapshot)
        },
        hasEntryFeature: () => Effect.succeed(true),
        status: Effect.succeed({
          epoch: 'fixture-epoch',
          ready: true,
          bootstrapDeadlineAtMs: null,
          sequence: fixture.cut.projection.sequence,
        }),
      }),
    ),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const market = yield* IntradayMarketData
        const loaded = yield* market.loadSnapshot(fixture.query)
        expect(readSnapshotCalls).toBe(1)
        expect(readCalls).toBe(0)
        expect(loaded.manifest.snapshotId).toBe(fixture.snapshot.manifest.snapshotId)
        expect(loaded.manifest.contentHash).toBe(fixture.snapshot.manifest.contentHash)
        const ref = yield* market.verifyReference(loaded)
        expect(ref.manifest).toEqual(fixture.snapshot.manifest)
      }).pipe(Effect.provide(live), Effect.provide(Reactivity.layer)),
    ),
  )
})
