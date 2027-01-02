import { describe, expect, test } from 'bun:test'
import type { PgClient } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Result, Schema, type Tracer } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerReadErrorKind } from '../broker/alpaca/failures'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import {
  ObservedBrokerSnapshotSchema,
  ObservedBrokerStateSchema,
  isValidObservedBrokerSnapshot,
  isValidObservedBrokerState,
  observedBrokerState,
  type ObservedBrokerSnapshot,
} from '../broker/alpaca/observed-snapshot'
import { canonicalHashV1Effect, canonicalHashV1Result, canonicalJsonWithHashV1Result, sha256 } from '../hash'
import { isFrozenEvidence } from '../immutable-evidence'
import { strictParseOptions } from '../schemas'
import { valkeyFixture } from '../testing/valkey-fixture'
import { ValkeyCacheError } from '../valkey-cache'
import { makeBrokerObservationStore } from './broker-observations'
import {
  decodeHistoryCoreWire,
  encodeHistoryCoreWire,
  extractBrokerHistoryCore,
} from './broker-observations/snapshot-materialization'

const accountId = 'materialization-test'
const revision = 'a'.repeat(40)
const at = '2026-11-17T15:00:00.000Z'
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const snapshotWithHistory = () => {
  const snapshot = observedBrokerSnapshotFixture(accountId, at, at)
  const { orders, fills, fees } = snapshot.snapshot.history
  const [order] = orders.rows
  const [fill] = fills
  if (order === undefined || fill === undefined) throw new Error('Missing fixture history')
  return {
    ...snapshot,
    snapshot: {
      ...snapshot.snapshot,
      history: {
        orders: {
          ...orders,
          rows: Array.from({ length: 3_029 }, (_, i) => ({
            ...order,
            value: { ...order.value, brokerOrderId: `order-${i}`, clientOrderId: `client-order-${i}` },
          })),
        },
        fills: Array.from({ length: 3_000 }, (_, i) => ({
          ...fill,
          value: { ...fill.value, activityId: `fill-${i}`, brokerOrderId: `order-${i}` },
        })),
        fees,
      },
    },
  }
}

const fixture = (snapshot = observedBrokerSnapshotFixture(accountId, at, at)) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at))
    const valkey = valkeyFixture()
    let snapshotKey = ''
    let row = { generation: 1, snapshot_hash: '', state_hash: '', observedAt: at }
    let fence: 'admitted' | 'pending' | 'rejected' = 'admitted'
    let readBehavior: 'normal' | 'failed' | 'defect' | 'interrupted' | 'elapsed' = 'normal'
    let readBarrier = Effect.void
    let queries = 0
    let reads = 0
    const spans: Tracer.Span[] = []
    const sql = ((strings: TemplateStringsArray) =>
      Effect.sync(() => {
        queries++
        const query = strings.join('')
        if (query.includes('SET generation = generation + 1, available = false')) {
          fence = 'rejected'
          return []
        }
        if (query.includes('AS "newerMutation"'))
          return fence === 'pending'
            ? [{ ...row, status: 'available', newerMutation: true, newerBrokerEvent: false, newerNotification: false }]
            : []
        if (query.includes('SELECT generation, snapshot_hash, state_hash,'))
          return fence === 'admitted' ? [{ ...row, postedCashFeeCount: 0 }] : []
        throw new Error('Unexpected broker observation query in materialization fixture')
      })) as unknown as PgClient.PgClient
    const cache = {
      ...valkey.cache,
      getVersioned: (key: string, version?: symbol) =>
        Effect.gen(function* () {
          reads++
          spans.push(yield* Effect.currentSpan.pipe(Effect.orDie))
          yield* readBarrier
          if (readBehavior === 'failed')
            return yield* new ValkeyCacheError({ operation: 'get', message: 'fixture unavailable' })
          if (readBehavior === 'defect') return yield* Effect.die('fixture defect')
          if (readBehavior === 'interrupted') return yield* Effect.interrupt
          if (readBehavior === 'elapsed') yield* TestClock.adjust('60 seconds')
          return yield* valkey.cache.getVersioned(key, version)
        }),
    }
    const store = makeBrokerObservationStore(sql, accountId, revision, 60_000, cache)
    const write = (snapshot: ObservedBrokerSnapshot) =>
      Effect.gen(function* () {
        const snapshotHash = hash(snapshot)
        const state = { snapshotHash, state: observedBrokerState(snapshot) }
        const stateHash = hash(state)
        row = { generation: 1, snapshot_hash: snapshotHash, state_hash: stateHash, observedAt: snapshot.observedAt }
        snapshotKey = `bayn:broker:snapshot:${hash({ accountId, sourceRevision: revision, hash: snapshotHash })}`
        yield* cache.putAll([
          { key: snapshotKey, value: JSON.stringify(snapshot), ttlMs: 300_000 },
          {
            key: `bayn:broker:state:${hash({ accountId, sourceRevision: revision, hash: stateHash })}`,
            value: JSON.stringify(state),
            ttlMs: 300_000,
          },
        ])
      })
    yield* write(snapshot)
    return {
      snapshot,
      store,
      write,
      replaceBytes: (value: string) => cache.put({ key: snapshotKey, value, ttlMs: 300_000 }),
      replaceClaimedHash: (claimedHash: string) => {
        const original = valkey.values.get(snapshotKey)
        if (original === undefined) throw new Error('Missing fixture snapshot')
        row = { ...row, snapshot_hash: claimedHash }
        const key = `bayn:broker:snapshot:${hash({ accountId, sourceRevision: revision, hash: claimedHash })}`
        return cache.put({ key, value: original.value, ttlMs: 300_000 })
      },
      remove: () => cache.remove(snapshotKey),
      setFence: (value: typeof fence) => {
        fence = value
      },
      setReadBehavior: (value: typeof readBehavior) => {
        readBehavior = value
      },
      setReadBarrier: (value: typeof readBarrier) => {
        readBarrier = value
      },
      counts: () => ({ queries, reads }),
      reused: () => spans.map((span) => span.attributes.get('bayn.broker.payload_decode_reused')),
      transferred: () => spans.map((span) => span.attributes.get('bayn.broker.payload_transferred_bytes')),
    }
  })

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([])), Effect.runPromise)

describe('Broker snapshot materialization reuse', () => {
  test('reuses a frozen 3,029-order and 3,000-fill decode across reconciliation passes', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture(snapshotWithHistory())
        const first = (yield* f.store.readForReconciliation).observation
        expect(first).toEqual(f.snapshot)
        const history = first.snapshot.history
        expect(history.orders.rows).toHaveLength(3_029)
        expect(history.fills).toHaveLength(3_000)
        expect(Reflect.set(first.snapshot.account.value, 'cashMicros', '0')).toBe(false)
        expect(Reflect.set(history.orders.rows, 'length', 0)).toBe(false)
        expect(Reflect.set(history.orders.rows[0]!.value, 'symbol', 'CHANGED')).toBe(false)
        expect(Reflect.set(history.fills[0]!.value, 'priceAtoms', '0')).toBe(false)
        expect(isFrozenEvidence(first)).toBe(true)
        expect(isFrozenEvidence(history.orders.rows)).toBe(true)
        expect(yield* canonicalHashV1Effect(first)).toBe(Result.getOrThrow(canonicalHashV1Result(first)))
        expect((yield* f.store.readForReconciliation).observation).toBe(first)
        expect(yield* f.store.read).toBe(first)
        expect(f.counts()).toEqual({ queries: 3, reads: 3 })
        expect(f.reused()).toEqual([false, true, true])
        expect(f.transferred()).toEqual([Buffer.byteLength(JSON.stringify(first)), 0, 0])
      }),
    )
  })

  test.each([
    'missing',
    'invalid-json',
    'extra-property',
    'changed-content',
    'wrong-hash',
    'failed',
    'defect',
    'interrupted',
  ] as const)('a warmed decode never supplies missing or invalid fresh evidence: %s', async (mode) => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        yield* f.store.read
        if (mode === 'missing') yield* f.remove()
        if (mode === 'invalid-json') yield* f.replaceBytes(`[${JSON.stringify(f.snapshot).slice(1)}`)
        if (mode === 'extra-property') yield* f.replaceBytes(JSON.stringify({ ...f.snapshot, extra: true }))
        if (mode === 'wrong-hash') yield* f.replaceClaimedHash('b'.repeat(64))
        if (mode === 'changed-content') {
          yield* f.replaceBytes(
            JSON.stringify(f.snapshot).replace('"cashMicros":"100000000000"', '"cashMicros":"100000000001"'),
          )
        }
        if (mode === 'failed' || mode === 'defect' || mode === 'interrupted') f.setReadBehavior(mode)
        const exit = yield* f.store.read.pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterrupts(exit.cause)).toBe(mode === 'interrupted')
          expect(Cause.hasDies(exit.cause)).toBe(mode === 'defect')
          expect(Cause.hasFails(exit.cause)).toBe(mode !== 'defect' && mode !== 'interrupted')
        }
        expect(f.counts()).toEqual({ queries: 2, reads: 2 })
        if (mode !== 'failed' && mode !== 'defect' && mode !== 'interrupted') {
          yield* f.write(f.snapshot)
          expect(yield* f.store.read).toEqual(f.snapshot)
          expect(f.reused()).toEqual([false, undefined, false])
        }
      }),
    )
  })

  test('canonical-equivalent changed bytes require full verification again', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        yield* f.store.read
        yield* f.replaceBytes(` ${JSON.stringify(f.snapshot)}`)
        expect(yield* f.store.read).toEqual(f.snapshot)
        expect(yield* f.store.read).toEqual(f.snapshot)
        expect(f.reused()).toEqual([false, false, true])
      }),
    )
  })

  test.each(['pending', 'rejected'] as const)('fresh %s fences still reject a warmed snapshot', async (fence) => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        yield* f.store.read
        f.setFence(fence)
        const error = yield* f.store.read.pipe(Effect.flip)
        expect(error.kind).toBe(
          fence === 'pending' ? BrokerReadErrorKind.ObservationPending : BrokerReadErrorKind.Timeout,
        )
        expect(f.counts()).toEqual({ queries: 3, reads: fence === 'pending' ? 2 : 1 })
      }),
    )
  })

  test('age is checked again after a warm materialization crosses the original deadline', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        yield* f.store.read
        f.setReadBehavior('elapsed')
        const error = yield* f.store.read.pipe(Effect.flip)
        expect(error.message).toContain('stale-observation')
        expect(f.reused()).toEqual([false, true])
        expect(f.counts()).toEqual({ queries: 2, reads: 2 })
      }),
    )
  })

  test.each(['account', 'chronology', 'future'] as const)(
    'pure reuse cannot admit an invalid current %s binding',
    async (reason) => {
      await run(
        Effect.gen(function* () {
          const f = yield* fixture()
          const snapshot =
            reason === 'account'
              ? observedBrokerSnapshotFixture('foreign-account', at)
              : reason === 'chronology'
                ? { ...f.snapshot, startedAt: '2026-11-17T15:00:00.001Z' }
                : f.snapshot
          yield* f.write(snapshot)
          if (reason === 'future') yield* f.store.read
          yield* TestClock.setTime(Date.parse(at) + (reason === 'future' ? -1 : 2))
          const first = yield* f.store.read.pipe(Effect.flip)
          const second = yield* f.store.read.pipe(Effect.flip)
          expect(first.message).toContain(
            reason === 'account'
              ? 'account-mismatch'
              : reason === 'chronology'
                ? 'invalid-chronology'
                : 'future-observation',
          )
          expect(second.message).toBe(first.message)
          expect(f.reused()).toEqual(reason === 'future' ? [false, true, true] : [false, true])
          const reads = reason === 'future' ? 3 : 2
          expect(f.counts()).toEqual({ queries: reads, reads: reads })
        }),
      )
    },
  )

  test('retains one entry per reader and shares the compact decode between state and submit reads', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        yield* f.store.read
        const changed = structuredClone(f.snapshot)
        Object.assign(changed.snapshot.account.value, { cashMicros: '1' })
        yield* f.write(changed)
        expect(yield* f.store.read).toEqual(changed)
        yield* f.write(f.snapshot)
        const restored = yield* f.store.read
        expect(restored).toEqual(f.snapshot)
        const state = yield* f.store.readState
        expect(state).toEqual(observedBrokerState(f.snapshot))
        expect(Reflect.set(state.snapshot.account.value, 'cashMicros', '0')).toBe(false)
        expect(yield* f.store.read).toBe(restored)
        expect(yield* f.store.readForSubmit('b'.repeat(64))).toBe(state)
        expect(f.reused()).toEqual([false, false, false, false, true, true])
        expect(f.counts()).toEqual({ queries: 6, reads: 6 })
      }),
    )
  })

  test('invalidate rejects the fenced cut and evicts both decoded payloads before readmission', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        const snapshot = yield* f.store.read
        const state = yield* f.store.readState
        yield* f.store.invalidate
        expect((yield* Effect.flip(f.store.read)).observationFailure).toBe('NO_ADMISSIBLE_CUT')
        expect((yield* Effect.flip(f.store.readState)).observationFailure).toBe('NO_ADMISSIBLE_CUT')
        expect(f.counts().reads).toBe(2)
        // Re-admit the exact same bytes to distinguish local eviction from the durable fence.
        f.setFence('admitted')
        expect(yield* f.store.read).not.toBe(snapshot)
        expect(yield* f.store.readState).not.toBe(state)
        expect(f.reused()).toEqual([false, false, false, false])
        expect(f.counts().reads).toBe(4)
      }),
    )
  })

  test('a Valkey read in flight during invalidation cannot refill the decode cache', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        const reading = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        f.setReadBarrier(Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume))))
        const inFlight = yield* f.store.read.pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(reading)
        yield* f.store.invalidate
        yield* Deferred.succeed(resume, undefined)
        expect(yield* Fiber.join(inFlight)).toEqual(f.snapshot)
        f.setFence('admitted')
        expect(yield* f.store.read).toEqual(f.snapshot)
        expect(f.reused()).toEqual([false, false])
      }),
    )
  })

  test('invalidation during a warm presence check forces byte verification before returning', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        const warm = yield* f.store.read
        const checking = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        f.setReadBarrier(Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(resume))))
        const inFlight = yield* f.store.read.pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(checking)
        yield* f.store.invalidate
        yield* Deferred.succeed(resume, undefined)
        const verified = yield* Fiber.join(inFlight)
        expect(verified).toEqual(warm)
        expect(verified).not.toBe(warm)
        f.setFence('admitted')
        expect(yield* f.store.read).not.toBe(verified)
        expect(f.counts().reads).toBe(4)
      }),
    )
  })

  test('oversized valid payloads still validate and are never retained', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        const large = structuredClone(f.snapshot)
        Object.assign(large.snapshot.account.evidence, { requestId: 'x'.repeat(8 * 1024 * 1024) })
        yield* f.write(large)
        expect(hash(yield* f.store.read)).toBe(hash(large))
        expect(hash(yield* f.store.read)).toBe(hash(large))
        expect(f.reused()).toEqual([false, false])
        expect(f.counts()).toEqual({ queries: 2, reads: 2 })
      }),
    )
  })

  test('fast snapshot/state validators match Effect Schema across valid and adversarial inputs', () => {
    const validSnapshot = observedBrokerSnapshotFixture(accountId, at, at)
    const validState = observedBrokerState(validSnapshot)
    expect(isValidObservedBrokerSnapshot(validSnapshot)).toBe(true)
    expect(isValidObservedBrokerState(validState)).toBe(true)

    const schemaSnapshotOk = (value: unknown) =>
      Result.isSuccess(Schema.decodeUnknownResult(ObservedBrokerSnapshotSchema, strictParseOptions)(value))
    const schemaStateOk = (value: unknown) =>
      Result.isSuccess(Schema.decodeUnknownResult(ObservedBrokerStateSchema, strictParseOptions)(value))

    const schemaRejectedSnapshots: unknown[] = [
      { ...validSnapshot, unexpected: true },
      (() => {
        const clone = structuredClone(validSnapshot)
        Object.assign(clone.snapshot.account.value, { extra: 1 })
        return clone
      })(),
      (() => {
        const clone = structuredClone(validSnapshot)
        Object.assign(clone.snapshot.account.value, { cashMicros: 'not-micros' })
        return clone
      })(),
      (() => {
        const clone = structuredClone(validSnapshot)
        Object.assign(clone.snapshot.account.evidence, { observedAt: '2025-02-29T15:00:00.000Z' })
        return clone
      })(),
      (() => {
        const clone = structuredClone(validSnapshot)
        Object.assign(clone.snapshot.history, {
          fees: [
            {
              value: {
                accountId,
                activityId: 'bad-fee',
                date: '2026-11-17',
                netAmountMicros: '-10000',
                sourceCreatedAt: '2026-11-17T15:00:00.000000000Z',
              },
              evidence: validSnapshot.snapshot.account.evidence,
            },
          ],
        })
        return clone
      })(),
      (() => {
        const clone = structuredClone(validSnapshot)
        const firstOrder = clone.snapshot.history.orders.rows[0]
        if (firstOrder !== undefined) {
          Object.assign(firstOrder.value, {
            legs: [firstOrder.value, firstOrder.value, firstOrder.value],
          })
        }
        return clone
      })(),
    ]

    for (const candidate of schemaRejectedSnapshots) {
      expect(isValidObservedBrokerSnapshot(candidate)).toBe(false)
      expect(schemaSnapshotOk(candidate)).toBe(false)
    }

    // Fast validator conservatively falls back to Effect Schema for proxies and lone surrogates.
    expect(isValidObservedBrokerSnapshot(new Proxy(validSnapshot, {}))).toBe(false)
    const surrogateSnapshot = structuredClone(validSnapshot)
    Object.assign(surrogateSnapshot.snapshot.account.evidence, { requestId: '\ud800' })
    expect(isValidObservedBrokerSnapshot(surrogateSnapshot)).toBe(false)
    expect(schemaSnapshotOk(surrogateSnapshot)).toBe(true)

    expect(isValidObservedBrokerState({ ...validState, unexpected: 1 })).toBe(false)
    expect(schemaStateOk({ ...validState, unexpected: 1 })).toBe(false)
  })

  test('canonical-encoded Valkey bytes pass direct sha256 verification and reject tampering', async () => {
    await run(
      Effect.gen(function* () {
        const f = yield* fixture()
        const canonical = Result.getOrThrow(canonicalJsonWithHashV1Result(f.snapshot))
        expect(sha256(canonical.body)).toBe(canonical.hash)
        yield* f.replaceBytes(canonical.body)
        expect(yield* f.store.read).toEqual(f.snapshot)
        const tampered = canonical.body.replace('"cashMicros":"100000000000"', '"cashMicros":"100000000002"')
        yield* f.replaceBytes(tampered)
        const failed = yield* f.store.read.pipe(Effect.flip)
        expect(failed.message).toContain('content hash changed')
      }),
    )
  })

  test('retained history stays bound to the original bytes when a poll reuses mutable activities', async () => {
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const valkey = valkeyFixture()
        const sql = (() => Effect.succeed([{ account_id: accountId }])) as unknown as PgClient.PgClient
        const store = makeBrokerObservationStore(sql, accountId, revision, 60_000, valkey.cache)
        const base = observedBrokerSnapshotFixture(accountId, at, at)
        const fill = base.snapshot.history.fills[0]!
        const coinDebit = { symbol: 'ETH/USD', quantityAtoms: '1', priceAtoms: '100000000000' }
        const fee = { accountId, activityId: 'fee', date: '2026-11-17', netAmountMicros: '-1', coinDebit }
        const history = {
          ...base.snapshot.history,
          fills: Array.from({ length: 64 }, (_, index) => ({
            ...fill,
            value: { ...fill.value, activityId: `fill-${index}` },
          })),
          fees: [{ evidence: fill.evidence, value: fee }],
        }
        const poll = { ...base, snapshot: { ...base.snapshot, history } }
        const publish = store.publish({ generation: 1, startedAt: at }, poll, 0)
        const first = yield* publish
        history.fills[0]!.value.priceAtoms = '200000000011'
        const correctedFill = yield* publish
        expect(correctedFill).not.toBe(first)
        fee.netAmountMicros = '-2'
        const correctedFee = yield* publish
        expect(correctedFee).not.toBe(correctedFill)
        coinDebit.quantityAtoms = '2'
        expect(yield* publish).not.toBe(correctedFee)
      }),
    )
  })

  test('publishes and reads large broker history via split compressed core with tiny per-poll envelopes', async () => {
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const valkey = valkeyFixture()
        let row = { generation: 1, snapshot_hash: '', state_hash: '', observedAt: at }
        const spans: Tracer.Span[] = []
        const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
          Effect.sync(() => {
            const query = strings.join('')
            if (query.includes('UPDATE broker_observations SET available = true')) {
              row = {
                generation: 1,
                snapshot_hash: String(values[strings.findIndex((part) => part.endsWith('snapshot_hash = '))]),
                state_hash: String(values[strings.findIndex((part) => part.endsWith('state_hash = '))]),
                observedAt: String(values[strings.findIndex((part) => part.endsWith('observed_at = '))]),
              }
              return [{ account_id: accountId }]
            }
            if (query.includes('SELECT generation, snapshot_hash, state_hash,')) {
              return [{ ...row, postedCashFeeCount: 0 }]
            }
            throw new Error(`Unexpected SQL in split materialization test: ${query.slice(0, 80)}`)
          })) as unknown as PgClient.PgClient
        const historyReads: string[] = []
        const putAllSizes: number[] = []
        const cache = {
          ...valkey.cache,
          getVersioned: (key: string, version?: symbol) =>
            Effect.gen(function* () {
              if (key.startsWith('bayn:broker:snapshot:')) spans.push(yield* Effect.currentSpan.pipe(Effect.orDie))
              const result = yield* valkey.cache.getVersioned(key, version)
              if (key.startsWith('bayn:broker:history:')) historyReads.push(result._tag)
              return result
            }),
          putAll: (writes: readonly { readonly key: string; readonly value: string; readonly ttlMs: number }[]) =>
            Effect.sync(() => {
              putAllSizes.push(writes.length)
            }).pipe(Effect.andThen(valkey.cache.putAll(writes))),
        }

        const publisher = makeBrokerObservationStore(sql, accountId, revision, 60_000, cache)
        const reader = makeBrokerObservationStore(sql, accountId, revision, 60_000, cache)

        const base = snapshotWithHistory()
        const firstOrderRow = base.snapshot.history.orders.rows[0]!
        const secondOrderRow = base.snapshot.history.orders.rows[1]!
        // Exercise nested legs + custom observedAt override to guarantee lossless reconstruction.
        const customObservedAt = '2026-11-17T15:00:00.000Z'
        const poll1: ObservedBrokerSnapshot = {
          ...base,
          snapshot: {
            ...base.snapshot,
            history: {
              ...base.snapshot.history,
              orders: {
                ...base.snapshot.history.orders,
                rows: [
                  {
                    ...firstOrderRow,
                    value: {
                      ...firstOrderRow.value,
                      legs: [
                        {
                          ...secondOrderRow.value,
                          brokerOrderId: 'order-0-leg-0',
                          parentBrokerOrderId: firstOrderRow.value.brokerOrderId,
                        },
                      ],
                    },
                  },
                  ...base.snapshot.history.orders.rows.slice(1),
                ],
              },
            },
          },
        }

        const publishedHash1 = yield* publisher.publish({ generation: 1, startedAt: at }, poll1, 0)
        expect(publishedHash1).toBeDefined()
        // Cold split publish writes [history, envelope, state] in one putAll batch.
        expect(putAllSizes).toEqual([3])
        const historyEntry = [...valkey.values.entries()].find(([k]) => k.startsWith('bayn:broker:history:'))
        const envelopeEntry1 = [...valkey.values.entries()].find(([k]) => k.startsWith('bayn:broker:snapshot:'))
        expect(historyEntry).toBeDefined()
        expect(envelopeEntry1).toBeDefined()
        expect(historyEntry![1].value.startsWith('gz1:')).toBe(true)
        // Compressed history + envelope must be orders of magnitude smaller than the >3 MB raw JSON.
        const rawSize = Buffer.byteLength(JSON.stringify(poll1))
        expect(Buffer.byteLength(historyEntry![1].value)).toBeLessThan(rawSize / 8)
        expect(Buffer.byteLength(envelopeEntry1![1].value)).toBeLessThan(32_768)

        // First read materializes full snapshot from envelope + compressed history.
        const read1 = (yield* reader.readForReconciliation).observation
        expect(read1).toEqual(poll1)
        expect(isFrozenEvidence(read1)).toBe(true)
        expect(isFrozenEvidence(read1.snapshot.history.orders.rows)).toBe(true)
        expect(isFrozenEvidence(read1.snapshot.history.fills)).toBe(true)
        expect(yield* canonicalHashV1Effect(read1)).toBe(Result.getOrThrow(canonicalHashV1Result(poll1)))

        // Second poll 2 seconds later changes account/observedAt/order evidence, keeping order & fill cores unchanged.
        const at2 = '2026-11-17T15:00:02.000Z'
        yield* TestClock.setTime(Date.parse(at2))
        const poll2Evidence = { ...firstOrderRow.evidence, requestId: 'req-poll-2', observedAt: at2 }
        const poll2: ObservedBrokerSnapshot = {
          ...poll1,
          startedAt: at2,
          completedAt: at2,
          observedAt: at2,
          configuration: {
            ...poll1.configuration,
            value: { ...poll1.configuration.value, observedAt: at2 },
            evidence: poll2Evidence,
          },
          openOrders: {
            value: poll1.openOrders.value.map((o) => ({ ...o, observedAt: at2 })),
            evidence: poll2Evidence,
          },
          recentOrders: {
            value: poll1.recentOrders.value.map((o) => ({ ...o, observedAt: at2 })),
            evidence: poll2Evidence,
          },
          recentFills: { ...poll1.recentFills, evidence: poll2Evidence },
          snapshot: {
            account: {
              value: { ...poll1.snapshot.account.value, cashMicros: '100000000500', observedAt: at2 },
              evidence: poll2Evidence,
            },
            positions: {
              value: poll1.snapshot.positions.value.map((p) => ({ ...p, observedAt: at2 })),
              evidence: poll2Evidence,
            },
            history: {
              ...poll1.snapshot.history,
              orders: {
                observedAt: at2,
                rows: poll1.snapshot.history.orders.rows.map((r, index) => ({
                  value: {
                    ...r.value,
                    observedAt: index === 0 ? customObservedAt : at2,
                    ...(r.value.legs === undefined
                      ? {}
                      : { legs: r.value.legs.map((l) => ({ ...l, observedAt: at2 })) }),
                  },
                  evidence: poll2Evidence,
                })),
              },
            },
          },
        }
        const publishedHash2 = yield* publisher.publish({ generation: 2, startedAt: at2 }, poll2, 0)
        expect(publishedHash2).toBeDefined()
        // Warm publish skips rewriting the unchanged history core (only 2 tiny keys written!).
        expect(putAllSizes).toEqual([3, 2])

        spans.length = 0
        const read2 = (yield* reader.readForReconciliation).observation
        expect(read2).toEqual(poll2)
        expect(read2.snapshot.history.fills).toBe(read1.snapshot.history.fills)
        expect(read2.snapshot.history.fees).toBe(read1.snapshot.history.fees)
        const read2Span = spans.find((span) => span.attributes.get('bayn.broker.payload_kind') === 'snapshot')
        expect(read2Span?.attributes.get('bayn.broker.payload_format')).toBe('split-v2')
        expect(read2Span?.attributes.get('bayn.broker.payload_history_reused')).toBe(true)
        expect(Number(read2Span?.attributes.get('bayn.broker.payload_transferred_bytes'))).toBeLessThan(32_768)

        // Tampering with the Valkey history key must fail closed even on an otherwise unchanged snapshot key.
        const historyKey = historyEntry![0]
        yield* valkey.cache.put({ key: historyKey, value: 'gz1:corrupt-base64', ttlMs: 300_000 })
        const tamperedExit = yield* reader.read.pipe(Effect.exit)
        expect(Exit.isFailure(tamperedExit)).toBe(true)

        // A fresh publication repairs the broken dependency before the refresh interval.
        const republish = publisher.publish({ generation: 3, startedAt: at2 }, poll2, 0)
        yield* republish
        expect(putAllSizes.at(-1)).toBe(3)
        expect(yield* reader.read).toEqual(poll2)
        yield* republish
        yield* republish
        expect(historyReads.slice(-2)).toEqual(['Value', 'Unchanged'])
        expect(putAllSizes.slice(-2)).toEqual([2, 2])
        yield* cache.remove(historyKey)
        expect((yield* Effect.flip(reader.read)).message).toContain('history materialization is absent')
        yield* republish
        expect(putAllSizes.at(-1)).toBe(3)
        const restarted = makeBrokerObservationStore(sql, accountId, revision, 60_000, cache)
        expect(yield* restarted.read).toEqual(poll2)
      }),
    )
  })

  test('verifies unchanged split-v2 snapshots in 1 existsAll RTT, preserves retainedHistory across invalidate, and memoizes orderRows', async () => {
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const valkey = valkeyFixture()
        let row = { generation: 1, snapshot_hash: '', state_hash: '', observedAt: at }
        let fence: 'admitted' | 'rejected' = 'admitted'
        const spans: Tracer.Span[] = []
        const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
          Effect.sync(() => {
            const query = strings.join('')
            if (query.includes('SET generation = generation + 1, available = false')) {
              fence = 'rejected'
              return []
            }
            if (query.includes('UPDATE broker_observations SET available = true')) {
              fence = 'admitted'
              row = {
                generation: row.generation + 1,
                snapshot_hash: String(values[strings.findIndex((part) => part.endsWith('snapshot_hash = '))]),
                state_hash: String(values[strings.findIndex((part) => part.endsWith('state_hash = '))]),
                observedAt: String(values[strings.findIndex((part) => part.endsWith('observed_at = '))]),
              }
              return [{ account_id: accountId }]
            }
            if (query.includes('SELECT generation, snapshot_hash, state_hash,')) {
              return fence === 'admitted' ? [{ ...row, postedCashFeeCount: 0 }] : []
            }
            if (query.includes('AS "newerMutation"')) {
              return []
            }
            throw new Error(`Unexpected SQL in split-v2 perf test: ${query.slice(0, 80)}`)
          })) as unknown as PgClient.PgClient

        const versionedCalls: string[] = []
        const existsAllCalls: (readonly string[])[] = []
        const historyReads: string[] = []
        const putAllSizes: number[] = []
        const cache = {
          ...valkey.cache,
          getVersioned: (key: string, version?: symbol) =>
            Effect.gen(function* () {
              versionedCalls.push(key)
              if (key.startsWith('bayn:broker:snapshot:')) spans.push(yield* Effect.currentSpan.pipe(Effect.orDie))
              const result = yield* valkey.cache.getVersioned(key, version)
              if (key.startsWith('bayn:broker:history:')) historyReads.push(result._tag)
              return result
            }),
          existsAll: (keys: readonly string[], expectedVersions?: readonly (symbol | undefined)[]) =>
            Effect.gen(function* () {
              existsAllCalls.push(keys)
              if (keys[0]?.startsWith('bayn:broker:snapshot:')) spans.push(yield* Effect.currentSpan.pipe(Effect.orDie))
              return yield* valkey.cache.existsAll(keys, expectedVersions)
            }),
          putAll: (writes: readonly { readonly key: string; readonly value: string; readonly ttlMs: number }[]) =>
            Effect.sync(() => {
              putAllSizes.push(writes.length)
            }).pipe(Effect.andThen(valkey.cache.putAll(writes))),
        }

        const publisher = makeBrokerObservationStore(sql, accountId, revision, 60_000, cache)
        const reader = makeBrokerObservationStore(sql, accountId, revision, 60_000, cache)

        const base = snapshotWithHistory()
        const firstOrderRow = base.snapshot.history.orders.rows[0]!
        const secondOrderRow = base.snapshot.history.orders.rows[1]!
        const at1Completed = '2026-11-17T15:00:00.500Z'
        const customObservedAt = '2026-11-17T15:00:00.250Z'
        yield* TestClock.setTime(Date.parse(at1Completed))
        const poll1: ObservedBrokerSnapshot = {
          ...base,
          completedAt: at1Completed,
          snapshot: {
            ...base.snapshot,
            history: {
              ...base.snapshot.history,
              orders: {
                ...base.snapshot.history.orders,
                rows: [
                  {
                    ...firstOrderRow,
                    value: {
                      ...firstOrderRow.value,
                      observedAt: customObservedAt,
                      legs: [
                        {
                          ...secondOrderRow.value,
                          brokerOrderId: 'order-0-leg-0',
                          parentBrokerOrderId: firstOrderRow.value.brokerOrderId,
                        },
                      ],
                    },
                  },
                  ...base.snapshot.history.orders.rows.slice(1),
                ],
              },
            },
          },
        }

        yield* publisher.publish({ generation: 1, startedAt: at }, poll1, 0)
        const historyKey = [...valkey.values.entries()].find(([k]) => k.startsWith('bayn:broker:history:'))![0]
        const read1 = (yield* reader.readForReconciliation).observation
        expect(read1).toEqual(poll1)

        // 1. Unchanged split-v2 snapshot read uses 1 existsAll RTT instead of 2 sequential getVersioned RTTs.
        versionedCalls.length = 0
        existsAllCalls.length = 0
        spans.length = 0
        const read1Again = (yield* reader.readForReconciliation).observation
        expect(read1Again).toBe(read1)
        expect(existsAllCalls).toHaveLength(1)
        expect(existsAllCalls[0]).toHaveLength(2)
        expect(existsAllCalls[0]![0]!.startsWith('bayn:broker:snapshot:')).toBe(true)
        expect(existsAllCalls[0]![1]).toBe(historyKey)
        expect(versionedCalls).toEqual([])
        const warmSpan = spans.find((span) => span.attributes.get('bayn.broker.payload_kind') === 'snapshot')
        expect(warmSpan?.attributes.get('bayn.broker.payload_format')).toBe('split-v2')
        expect(warmSpan?.attributes.get('bayn.broker.payload_decode_reused')).toBe(true)
        expect(warmSpan?.attributes.get('bayn.broker.payload_history_reused')).toBe(true)
        expect(warmSpan?.attributes.get('bayn.broker.payload_transferred_bytes')).toBe(0)

        // 2. invalidate() clears snapshot/state slots while preserving content-addressed retainedHistory
        //    and reuses memoized orderRows when order evidences + overrides match.
        yield* reader.invalidate
        expect((yield* Effect.flip(reader.read)).observationFailure).toBe('NO_ADMISSIBLE_CUT')
        const at2 = '2026-11-17T15:00:02.000Z'
        yield* TestClock.setTime(Date.parse(at2))
        const poll2Evidence = { ...firstOrderRow.evidence, requestId: 'req-poll-2', observedAt: at2 }
        const poll2: ObservedBrokerSnapshot = {
          ...poll1,
          startedAt: at2,
          completedAt: at2,
          observedAt: at2,
          configuration: {
            ...poll1.configuration,
            value: { ...poll1.configuration.value, observedAt: at2 },
            evidence: poll2Evidence,
          },
          openOrders: {
            value: poll1.openOrders.value.map((o) => ({ ...o, observedAt: at2 })),
            evidence: poll2Evidence,
          },
          recentOrders: {
            value: poll1.recentOrders.value.map((o) => ({ ...o, observedAt: at2 })),
            evidence: poll2Evidence,
          },
          recentFills: { ...poll1.recentFills, evidence: poll2Evidence },
          snapshot: {
            ...poll1.snapshot,
            account: {
              value: { ...poll1.snapshot.account.value, cashMicros: '100000000999', observedAt: at2 },
              evidence: poll2Evidence,
            },
            positions: {
              value: poll1.snapshot.positions.value.map((p) => ({ ...p, observedAt: at2 })),
              evidence: poll2Evidence,
            },
            history: {
              ...poll1.snapshot.history,
              orders: {
                ...poll1.snapshot.history.orders,
                observedAt: at2,
              },
            },
          },
        }
        yield* publisher.invalidate
        yield* publisher.publish({ generation: 2, startedAt: at2 }, poll2, 0)
        // Publisher also preserves lastPublishedHistory across invalidate (verifying Valkey key via getVersioned).
        expect(putAllSizes.at(-1)).toBe(2)

        historyReads.length = 0
        spans.length = 0
        const read2 = (yield* reader.readForReconciliation).observation
        expect(read2).toEqual(poll2)
        expect(read2).not.toBe(read1)
        expect(isFrozenEvidence(read2)).toBe(true)
        // Exact match memoization reuses the frozen orders, fills, and fees arrays without reallocation.
        expect(read2.snapshot.history.orders.rows).toBe(read1.snapshot.history.orders.rows)
        expect(read2.snapshot.history.fills).toBe(read1.snapshot.history.fills)
        expect(read2.snapshot.history.fees).toBe(read1.snapshot.history.fees)
        expect(historyReads).toEqual(['Unchanged'])
        const postInvalidateSpan = spans.find((span) => span.attributes.get('bayn.broker.payload_kind') === 'snapshot')
        expect(postInvalidateSpan?.attributes.get('bayn.broker.payload_decode_reused')).toBe(false)
        expect(postInvalidateSpan?.attributes.get('bayn.broker.payload_history_reused')).toBe(true)
        expect(Number(postInvalidateSpan?.attributes.get('bayn.broker.payload_transferred_bytes'))).toBeLessThan(32_768)

        // 3. Partial settled-run orderRows reuse + override change detection:
        //    update first 5 orders (new evidence + leg observedAt override on order 0) while leaving 3,024 settled orders unchanged.
        const at3 = '2026-11-17T15:00:04.000Z'
        const at3Completed = '2026-11-17T15:00:04.500Z'
        const customLegObservedAt = '2026-11-17T15:00:04.250Z'
        yield* TestClock.setTime(Date.parse(at3Completed))
        const poll3Evidence = { ...firstOrderRow.evidence, requestId: 'req-poll-3', observedAt: at3 }
        const poll3: ObservedBrokerSnapshot = {
          ...poll2,
          startedAt: at3,
          completedAt: at3Completed,
          observedAt: at3,
          configuration: {
            ...poll2.configuration,
            value: { ...poll2.configuration.value, observedAt: at3 },
            evidence: poll3Evidence,
          },
          openOrders: {
            value: poll2.openOrders.value.map((o) => ({ ...o, observedAt: at3 })),
            evidence: poll3Evidence,
          },
          recentOrders: {
            value: poll2.recentOrders.value.map((o) => ({ ...o, observedAt: at3 })),
            evidence: poll3Evidence,
          },
          recentFills: { ...poll2.recentFills, evidence: poll3Evidence },
          snapshot: {
            account: {
              value: { ...poll2.snapshot.account.value, observedAt: at3 },
              evidence: poll3Evidence,
            },
            positions: {
              value: poll2.snapshot.positions.value.map((p) => ({ ...p, observedAt: at3 })),
              evidence: poll3Evidence,
            },
            history: {
              ...poll2.snapshot.history,
              orders: {
                observedAt: at3,
                rows: poll2.snapshot.history.orders.rows.map((orderRow, index) => {
                  if (index >= 5) return orderRow
                  return {
                    value: {
                      ...orderRow.value,
                      observedAt: at3,
                      ...(orderRow.value.legs === undefined
                        ? {}
                        : {
                            legs: orderRow.value.legs.map((leg) => ({ ...leg, observedAt: customLegObservedAt })),
                          }),
                    },
                    evidence: poll3Evidence,
                  }
                }),
              },
            },
          },
        }
        yield* publisher.publish({ generation: 3, startedAt: at3 }, poll3, 0)
        const read3 = (yield* reader.readForReconciliation).observation
        expect(read3).toEqual(poll3)
        expect(yield* canonicalHashV1Effect(read3)).toBe(Result.getOrThrow(canonicalHashV1Result(poll3)))
        expect(isFrozenEvidence(read3.snapshot.history.orders.rows)).toBe(true)
        expect(read3.snapshot.history.orders.rows).not.toBe(read2.snapshot.history.orders.rows)
        // Changed head rows were freshly materialized and frozen with new evidence + leg override.
        expect(read3.snapshot.history.orders.rows[0]!.value.legs![0]!.observedAt).toBe(customLegObservedAt)
        expect(read3.snapshot.history.orders.rows[0]!.evidence.requestId).toBe('req-poll-3')
        expect(isFrozenEvidence(read3.snapshot.history.orders.rows[0])).toBe(true)
        // All 3,024 settled orders strictly reuse the frozen Observed<Order> objects from read2.
        for (let index = 5; index < read3.snapshot.history.orders.rows.length; index++) {
          expect(read3.snapshot.history.orders.rows[index]).toBe(read2.snapshot.history.orders.rows[index])
        }

        // 4. Even with preserved retainedHistory after invalidate(), Valkey eviction or tampering fails closed.
        yield* reader.invalidate
        fence = 'admitted'
        yield* cache.remove(historyKey)
        expect((yield* Effect.flip(reader.read)).message).toContain('history materialization is absent')

        // Publisher repairs the missing history key on the next publish despite preserved lastPublishedHistory.
        yield* publisher.publish({ generation: 4, startedAt: at3 }, poll3, 0)
        expect(putAllSizes.at(-1)).toBe(3)
        expect(yield* reader.read).toEqual(poll3)

        yield* reader.invalidate
        fence = 'admitted'
        yield* valkey.cache.put({ key: historyKey, value: 'gz1:corrupt-after-invalidate', ttlMs: 300_000 })
        expect(Exit.isFailure(yield* reader.read.pipe(Effect.exit))).toBe(true)
      }),
    )
  })

  test('offloads history core gzip/gunzip asynchronously while preserving hash parity and fail-closed validation', async () => {
    const core = extractBrokerHistoryCore(snapshotWithHistory().snapshot.history)
    const encoded = await Effect.runPromise(encodeHistoryCoreWire(core))
    expect(encoded.wire.startsWith('gz1:')).toBe(true)
    expect(encoded.wireBytes).toBeLessThan(encoded.canonicalBytes / 8)
    const decoded = await Effect.runPromise(decodeHistoryCoreWire(encoded.wire, encoded.hash))
    expect(decoded).toEqual(core)
    expect(isFrozenEvidence(decoded)).toBe(true)
    expect(await Effect.runPromise(canonicalHashV1Effect(decoded))).toBe(encoded.hash)

    const badPrefix = await Effect.runPromise(decodeHistoryCoreWire('raw:abc', encoded.hash).pipe(Effect.flip))
    expect(badPrefix.message).toContain('invalid encoding prefix')
    const corrupt = await Effect.runPromise(decodeHistoryCoreWire('gz1:not-valid-gzip', encoded.hash).pipe(Effect.flip))
    expect(corrupt.message).toContain('failed decompression')
    const wrongHash = await Effect.runPromise(decodeHistoryCoreWire(encoded.wire, '0'.repeat(64)).pipe(Effect.flip))
    expect(wrongHash.message).toContain('content hash changed')
  })
})
