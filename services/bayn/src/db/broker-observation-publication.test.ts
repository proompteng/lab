import { describe, expect, test } from 'bun:test'
import { NodeRedis } from '@effect/platform-node'
import type { PgClient } from '@effect/sql-pg'
import { Effect, Fiber, Layer, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { makeValkeyCache, ValkeyCache } from '../valkey-cache'
import { canonicalHashV1Result, sha256 } from '../hash'
import { makeBrokerObservationStore } from './broker-observations'

describe('Broker observation cache publication', () => {
  test('the immutable payload pair shares one replication barrier within the original deadline', async () => {
    const waiting = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const acknowledgements = [Promise.withResolvers<number>(), Promise.withResolvers<number>()]
    const writes = new Map<string, string>()
    let waits = 0
    let publications = 0
    let persistedSnapshotHash: unknown
    let open = true
    const client = {
      get isOpen() {
        return open
      },
      connect: async () => {
        open = true
      },
      destroy: () => {
        open = false
      },
      withAbortSignal: () => ({
        set: async (key: string, value: string) => {
          writes.set(key, value)
          return 'OK'
        },
        wait: () => {
          const index = waits++
          waiting[index]?.resolve()
          return acknowledgements[index]?.promise ?? new Promise<never>(() => {})
        },
      }),
    } as unknown as NodeRedis.NodeRedis['Service']['client']
    const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
      Effect.sync(() => {
        expect(strings.join('')).toContain('UPDATE broker_observations SET available = true')
        persistedSnapshotHash = values[strings.findIndex((part) => part.endsWith('snapshot_hash = '))]
        publications++
        return [{ account_id: 'publication-test' }]
      })) as unknown as PgClient.PgClient

    await Effect.gen(function* () {
      const cache = yield* ValkeyCache
      const startedAt = '2026-01-05T15:00:00.000Z'
      yield* TestClock.setTime(Date.parse(startedAt))
      const store = makeBrokerObservationStore(sql, 'publication-test', 'a'.repeat(40), 60_000, cache)
      const snapshot = observedBrokerSnapshotFixture('publication-test', startedAt)
      const hash = Result.getOrThrow(canonicalHashV1Result(snapshot))
      const published = yield* store
        .publish({ generation: 1, startedAt }, snapshot, 0)
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
      yield* Effect.promise(() => waiting[0]!.promise)
      expect(publications).toBe(0)
      yield* TestClock.adjust('300 millis')
      acknowledgements[0]!.resolve(0)
      yield* Effect.promise(() => waiting[1]!.promise)
      expect(publications).toBe(0)
      yield* TestClock.adjust('300 millis')
      acknowledgements[1]!.resolve(1)
      yield* TestClock.adjust('400 millis')
      const result = yield* Fiber.join(published)
      expect(result).toEqual(Result.succeed(hash))
      expect(persistedSnapshotHash).toBe(hash)
      expect(publications).toBe(1)
      expect(writes.size).toBe(2)
      const snapshotBody = [...writes].find(([key]) => key.startsWith('bayn:broker:snapshot:'))?.[1]
      expect(sha256(snapshotBody!)).toBe(hash)
      const stateBody = [...writes].find(([key]) => key.startsWith('bayn:broker:state:'))?.[1]
      expect(JSON.parse(stateBody!).snapshotHash).toBe(hash)
      expect(waits).toBe(2)
    }).pipe(
      Effect.provide(
        Layer.effect(ValkeyCache, makeValkeyCache).pipe(
          Layer.provide(Layer.succeed(NodeRedis.NodeRedis, { client, use: () => Effect.die('unused') })),
        ),
      ),
      Effect.provide(TestClock.layer()),
      Effect.runPromise,
    )
  })
})
