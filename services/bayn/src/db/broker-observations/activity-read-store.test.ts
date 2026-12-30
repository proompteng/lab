import { expect, test } from 'bun:test'
import { Clock, Deferred, Effect, Fiber, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { brokerActivitySessionEvidence } from '../../broker/activities'
import { BrokerPollFailureReason } from '../../broker/alpaca/failures'
import { OrderSide, TradeActivityType } from '../../broker/alpaca/model'
import { postgresQueryFixture } from '../../testing/postgres-fixture.test-support'
import { makeActivityReadStore } from './activity-read-store'

const accountId = 'activity-read-store-test'
const sourceRevision = 'b'.repeat(40)
const cursorOne = '00000000000000000000000001'
const cursorTwo = '00000000000000000000000002'
const completionHash = '3'.repeat(64)
const feeKeyOne = '["FEE","2026-12-08","-20000","0"]'
const feeKeyTwo = '["FEE","2026-12-08","-50000","0"]'
const observedAt = '2026-12-09T03:28:50.000Z'

interface CursorFixture {
  readonly cursor: string
  readonly sessionId: string
  readonly requestId: string
  readonly fresh?: boolean
  readonly fillFeeComplete?: boolean
  readonly caughtUp?: boolean
}

const cursorRow = (input: CursorFixture) => ({
  cursor: input.cursor,
  sourceRevision,
  caughtUp: input.caughtUp ?? true,
  replayFromId: '00000000000000000000000000',
  replayUntilId: input.cursor,
  bootstrapEventCount: 1n,
  bootstrapPrefixHash: '1'.repeat(64),
  rangeRequestHash: '2'.repeat(64),
  completionHash,
  fillFeeComplete: input.fillFeeComplete ?? true,
  fresh: input.fresh ?? true,
  sessionId: input.sessionId,
  requestId: input.requestId,
})

const sessionEvidenceFor = (cursor: string, sessionId: string, requestId: string) =>
  brokerActivitySessionEvidence({
    sourceRevision,
    cursor,
    completionHash,
    sessionId,
    requestId,
  })

const fillRow = (sequence: number, priceAtoms: string) => ({
  fill: {
    accountId,
    activityId: `20261209032850000::exec-${sequence}`,
    cumulativeQuantityAtoms: '1000000',
    leavesQuantityAtoms: '0',
    priceAtoms,
    quantityAtoms: '1000000',
    side: OrderSide.Buy,
    symbol: 'NVDA',
    transactionTime: '2026-12-09T03:28:50.000000000Z',
    brokerOrderId: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    type: TradeActivityType.Fill,
  },
  requestId: `fill-req-${sequence}`,
  contentHash: String(sequence).repeat(64),
  observedAt,
})

const sessionA = (cursor = cursorOne): CursorFixture => ({
  cursor,
  sessionId: 'session-a',
  requestId: 'request-a',
})

const sessionB = (cursor = cursorOne): CursorFixture => ({
  cursor,
  sessionId: 'session-b',
  requestId: 'request-b',
})

const makeHarness = (options: {
  readonly cursors: readonly (CursorFixture | undefined)[]
  readonly fills?: readonly ReturnType<typeof fillRow>[]
  readonly fees?: readonly { readonly sourceEventId: string; readonly key: string }[]
  readonly onQuery?: (query: string, index: number) => Effect.Effect<void>
}) => {
  const queries: string[] = []
  let txDepth = 0
  let txCount = 0
  let cursorReadCount = 0
  let fillReadCount = 0
  let feeReadCount = 0
  const sql = postgresQueryFixture(
    Object.assign(
      (strings: TemplateStringsArray) =>
        Effect.gen(function* () {
          const query = strings.join('')
          const index = queries.length
          queries.push(query)
          if (options.onQuery !== undefined) yield* options.onQuery(query, index)
          if (query.includes('SET TRANSACTION ISOLATION LEVEL')) return []
          if (query.includes('FROM broker_activity_cursors')) {
            const next =
              cursorReadCount < options.cursors.length ? options.cursors[cursorReadCount] : options.cursors.at(-1)
            cursorReadCount += 1
            return next === undefined ? [] : [cursorRow(next)]
          }
          if (query.includes("projection.outcome = 'FILL'")) {
            fillReadCount += 1
            return options.fills ?? [fillRow(1, '101000000000')]
          }
          if (query.includes("projection.outcome = 'FEE'")) {
            feeReadCount += 1
            return options.fees ?? [{ sourceEventId: cursorOne, key: feeKeyOne }]
          }
          throw new Error(`Unexpected query: ${query}`)
        }),
      {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            txDepth += 1
            txCount += 1
            return yield* effect.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  txDepth -= 1
                }),
              ),
            )
          }),
      },
    ),
  )
  const store = makeActivityReadStore({ sql, accountId, sourceRevision, maximumAgeMs: 60_000 })
  return {
    store,
    queries,
    counts: () => ({ txCount, cursorReadCount, fillReadCount, feeReadCount, txDepth }),
  }
}

test('cold capture with stable session returns fills, fees, and sessionEvidence, then warm read uses 1 query', async () => {
  const h = makeHarness({ cursors: [sessionA(), sessionA(), sessionA(), sessionA()] })
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      const cold = yield* h.store.readAccountActivity
      const coldCounts = h.counts()
      const warm = yield* h.store.readAccountActivity
      return { cold, coldCounts, warm, warmCounts: h.counts() }
    }).pipe(Effect.provide(TestClock.layer())),
  )
  const expectedEvidence = sessionEvidenceFor(cursorOne, 'session-a', 'request-a')
  expect(h.queries[1]).toContain('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
  expect(outcome.cold.sessionEvidence).toBe(expectedEvidence)
  expect(outcome.cold.fills).toHaveLength(1)
  expect([...outcome.cold.feeCounts]).toEqual([[feeKeyOne, 1]])
  expect(outcome.coldCounts).toEqual({ txCount: 1, cursorReadCount: 3, fillReadCount: 1, feeReadCount: 1, txDepth: 0 })
  expect(outcome.warm.sessionEvidence).toBe(expectedEvidence)
  expect(outcome.warm.version).toBe(outcome.cold.version)
  expect(outcome.warmCounts).toEqual({ txCount: 1, cursorReadCount: 4, fillReadCount: 1, feeReadCount: 1, txDepth: 0 })
})

test.each([
  { name: 'outer A -> tx B -> post-tx B', cursors: [sessionA(), sessionB(), sessionB()] },
  { name: 'outer A -> tx A -> post-tx B', cursors: [sessionA(), sessionA(), sessionB()] },
  { name: 'outer A -> tx B -> post-tx A', cursors: [sessionA(), sessionB(), sessionA()] },
])('cold capture omits sessionEvidence when session changes ($name)', async ({ cursors }) => {
  const h = makeHarness({ cursors })
  const cut = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      return yield* h.store.readAccountActivity
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(cut.sessionEvidence).toBeUndefined()
  expect(cut.fills).toHaveLength(1)
  expect([...cut.feeCounts]).toEqual([[feeKeyOne, 1]])
})

test('cold capture crossing cursor C1 -> C2 -> C2 caches untorn C2 cut and omits sessionEvidence', async () => {
  const h = makeHarness({
    cursors: [sessionA(cursorOne), sessionA(cursorTwo), sessionA(cursorTwo), sessionA(cursorTwo)],
    fills: [fillRow(1, '101000000000'), fillRow(2, '102000000000')],
  })
  const { cold, warm, countsAfterCold, countsAfterWarm } = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      const cold = yield* h.store.readAccountActivity
      const countsAfterCold = h.counts()
      const warm = yield* h.store.readAccountActivity
      return { cold, warm, countsAfterCold, countsAfterWarm: h.counts() }
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(cold.sessionEvidence).toBeUndefined()
  expect(cold.fills).toHaveLength(2)
  expect(countsAfterCold).toEqual({ txCount: 1, cursorReadCount: 3, fillReadCount: 1, feeReadCount: 1, txDepth: 0 })
  expect(warm.version).toBe(cold.version)
  expect(warm.sessionEvidence).toBe(sessionEvidenceFor(cursorTwo, 'session-a', 'request-a'))
  expect(countsAfterWarm).toEqual({ txCount: 1, cursorReadCount: 4, fillReadCount: 1, feeReadCount: 1, txDepth: 0 })
})

test.each([
  { name: 'cursor advanced after tx', postTx: sessionA(cursorTwo) },
  { name: 'cursor became stale after tx', postTx: { ...sessionA(cursorOne), fresh: false } },
  { name: 'cursor became absent after tx', postTx: undefined },
])('cold capture fails with SnapshotRejected when $name without poisoning cache', async ({ postTx }) => {
  const h = makeHarness({
    cursors: [
      sessionA(cursorOne),
      sessionA(cursorOne),
      postTx,
      // Follow-up read after failure must still cold-load because the rejected read did not cache.
      sessionA(cursorOne),
      sessionA(cursorOne),
      sessionA(cursorOne),
    ],
  })
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      const failed = yield* h.store.readAccountActivity.pipe(Effect.result)
      const afterFailed = h.counts()
      const recovered = yield* h.store.readAccountActivity
      return { failed, afterFailed, recovered, afterRecovered: h.counts() }
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(Result.isFailure(outcome.failed)).toBe(true)
  if (Result.isFailure(outcome.failed)) {
    expect(outcome.failed.failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
  }
  expect(outcome.afterFailed.fillReadCount).toBe(1)
  expect(outcome.afterRecovered.fillReadCount).toBe(2)
  expect(outcome.recovered.sessionEvidence).toBe(sessionEvidenceFor(cursorOne, 'session-a', 'request-a'))
})

test('in-tx cache hit preserves captured view and omits sessionEvidence on mismatch without re-querying fills or fees', async () => {
  let cursorReads = 0
  let fillReads = 0
  let feeReads = 0
  let txCount = 0
  const fillV1 = [fillRow(1, '101000000000')]
  const fillV2 = [fillRow(1, '101000000000'), fillRow(2, '202000000000')]
  const feesV1 = [{ sourceEventId: cursorOne, key: feeKeyOne }]
  const feesV2 = [
    { sourceEventId: cursorOne, key: feeKeyOne },
    { sourceEventId: cursorTwo, key: feeKeyTwo },
  ]
  let currentFills = fillV1
  let currentFees = feesV1

  const releaseFiber2 = Effect.runSync(Deferred.make<void>())
  const enteredFiber2Tx = Effect.runSync(Deferred.make<void>())

  const sql = postgresQueryFixture(
    Object.assign(
      (strings: TemplateStringsArray) =>
        Effect.sync(() => {
          const query = strings.join('')
          if (query.includes('SET TRANSACTION ISOLATION LEVEL')) return []
          if (query.includes('FROM broker_activity_cursors')) {
            const idx = cursorReads++
            // idx 0..2: prime v1
            if (idx <= 2) return [cursorRow(sessionA(cursorOne))]
            // idx 3: fiber 2 outer cursor sees C2/session-a (cache miss against v1)
            if (idx === 3) return [cursorRow(sessionA(cursorTwo))]
            // idx 4: fiber 2 tx cursor sees C1/session-a (hits cached v1 in tx!)
            if (idx === 4) return [cursorRow(sessionA(cursorOne))]
            // idx 5..7: fiber 3 cold-loads C2/session-b and overwrites mutable activityView to v2
            if (idx <= 7) return [cursorRow(sessionB(cursorTwo))]
            // idx 8: fiber 2 post-tx cursor sees C1/session-b (same cursor as tx C1, different session B)
            return [cursorRow(sessionB(cursorOne))]
          }
          if (query.includes("projection.outcome = 'FILL'")) {
            fillReads += 1
            return currentFills
          }
          if (query.includes("projection.outcome = 'FEE'")) {
            feeReads += 1
            return currentFees
          }
          throw new Error(`Unexpected query: ${query}`)
        }),
      {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const id = ++txCount
            const result = yield* effect
            if (id === 2) {
              // Pause fiber 2 immediately after tx returns Cached(v1), before post-tx cursor read.
              yield* Deferred.succeed(enteredFiber2Tx, undefined)
              yield* Deferred.await(releaseFiber2)
            }
            return result
          }),
      },
    ),
  )

  const store = makeActivityReadStore({ sql, accountId, sourceRevision, maximumAgeMs: 60_000 })
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      const v1 = yield* store.readAccountActivity
      expect(fillReads).toBe(1)
      expect(feeReads).toBe(1)

      const fiber2 = yield* store.readAccountActivity.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(enteredFiber2Tx)

      // Fiber 3 overwrites activityView with v2 before fiber 2 reads its post-tx cursor.
      currentFills = fillV2
      currentFees = feesV2
      const v2 = yield* store.readAccountActivity
      yield* Deferred.succeed(releaseFiber2, undefined)
      const fiber2Cut = yield* Fiber.join(fiber2)
      return { v1, v2, fiber2Cut }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(outcome.v1.fills.map(({ value }) => value.priceAtoms)).toEqual(['101000000000'])
  expect(outcome.v2.fills.map(({ value }) => value.priceAtoms)).toEqual(['101000000000', '202000000000'])
  // Fiber 2 captured the immutable v1 view inside tx and must NOT return v2's fills.
  expect(outcome.fiber2Cut.version).toBe(outcome.v1.version)
  expect(outcome.fiber2Cut.fills.map(({ value }) => value.priceAtoms)).toEqual(['101000000000'])
  expect([...outcome.fiber2Cut.feeCounts]).toEqual([[feeKeyOne, 1]])
  expect(outcome.fiber2Cut.sessionEvidence).toBeUndefined()
  expect(fillReads).toBe(2)
  expect(feeReads).toBe(2)
})

test('in-tx cache hit omits sessionEvidence when outer cursor differed from tx and post-tx cursor', async () => {
  let cursorReads = 0
  let fillReads = 0
  let feeReads = 0
  const sql = postgresQueryFixture(
    Object.assign(
      (strings: TemplateStringsArray) =>
        Effect.sync(() => {
          const query = strings.join('')
          if (query.includes('SET TRANSACTION ISOLATION LEVEL')) return []
          if (query.includes('FROM broker_activity_cursors')) {
            const idx = cursorReads++
            // First call primes v1 at C1/A (indices 0,1,2).
            if (idx <= 2) return [cursorRow(sessionA(cursorOne))]
            // Second call outer sees C2/A (index 3) to enter tx, then tx (4) and post-tx (5) both see C1/A.
            if (idx === 3) return [cursorRow(sessionA(cursorTwo))]
            return [cursorRow(sessionA(cursorOne))]
          }
          if (query.includes("projection.outcome = 'FILL'")) {
            fillReads += 1
            return [fillRow(1, '101000000000')]
          }
          if (query.includes("projection.outcome = 'FEE'")) {
            feeReads += 1
            return [{ sourceEventId: cursorOne, key: feeKeyOne }]
          }
          throw new Error(`Unexpected query: ${query}`)
        }),
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const store = makeActivityReadStore({ sql, accountId, sourceRevision, maximumAgeMs: 60_000 })
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      const first = yield* store.readAccountActivity
      const second = yield* store.readAccountActivity
      return { first, second }
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(fillReads).toBe(1)
  expect(feeReads).toBe(1)
  expect(outcome.second.version).toBe(outcome.first.version)
  // outer was C2 while tx and post-tx were C1, so sessionEvidence MUST be omitted.
  expect(outcome.second.sessionEvidence).toBeUndefined()
})

test('warm fast-path captures cached view locally before yielding to clock', async () => {
  const pausedClock = Effect.runSync(Deferred.make<void>())
  const releaseClock = Effect.runSync(Deferred.make<void>())
  let clockCalls = 0
  const fillV1 = [fillRow(1, '101000000000')]
  const fillV2 = [fillRow(1, '101000000000'), fillRow(2, '202000000000')]
  let currentFills = fillV1
  const h = makeHarness({
    cursors: [
      sessionA(cursorOne),
      sessionA(cursorOne),
      sessionA(cursorOne),
      sessionA(cursorOne),
      sessionB(cursorTwo),
      sessionB(cursorTwo),
      sessionB(cursorTwo),
    ],
    get fills() {
      return currentFills
    },
  })
  const baseMs = Date.parse(observedAt)
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(baseMs)
      const v1 = yield* h.store.readAccountActivity
      // Pause fiber on the warm-path currentUtcInstant call after matching cached v1.
      const baseClock = yield* Clock.Clock
      const pausedOnceClock: typeof baseClock = {
        ...baseClock,
        currentTimeMillis: Effect.gen(function* () {
          if (++clockCalls === 1) {
            yield* Deferred.succeed(pausedClock, undefined)
            yield* Deferred.await(releaseClock)
          }
          return baseMs
        }),
      }
      const warmFiber = yield* h.store.readAccountActivity.pipe(
        Effect.provideService(Clock.Clock, pausedOnceClock),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(pausedClock)
      currentFills = fillV2
      const v2 = yield* h.store.readAccountActivity
      yield* Deferred.succeed(releaseClock, undefined)
      const warm = yield* Fiber.join(warmFiber)
      return { v1, warm, v2 }
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(outcome.warm.version).toBe(outcome.v1.version)
  expect(outcome.warm.fills.map(({ value }) => value.priceAtoms)).toEqual(['101000000000'])
  expect(outcome.warm.sessionEvidence).toBe(sessionEvidenceFor(cursorOne, 'session-a', 'request-a'))
  expect(outcome.v2.version).not.toBe(outcome.v1.version)
  expect(outcome.v2.fills.map(({ value }) => value.priceAtoms)).toEqual(['101000000000', '202000000000'])
  expect(outcome.v2.sessionEvidence).toBe(sessionEvidenceFor(cursorTwo, 'session-b', 'request-b'))
})

test('in-tx cache hit with matching outer, tx, and post-tx session skips fills and fees and returns sessionEvidence', async () => {
  const fiber1PausedBeforeTx = Effect.runSync(Deferred.make<void>())
  const releaseFiber1 = Effect.runSync(Deferred.make<void>())
  let cursorReads = 0
  let fillReads = 0
  let feeReads = 0
  let txCount = 0
  const sql = postgresQueryFixture(
    Object.assign(
      (strings: TemplateStringsArray) =>
        Effect.sync(() => {
          const query = strings.join('')
          if (query.includes('SET TRANSACTION ISOLATION LEVEL')) return []
          if (query.includes('FROM broker_activity_cursors')) {
            cursorReads += 1
            return [cursorRow(sessionA(cursorOne))]
          }
          if (query.includes("projection.outcome = 'FILL'")) {
            fillReads += 1
            return [fillRow(1, '101000000000')]
          }
          if (query.includes("projection.outcome = 'FEE'")) {
            feeReads += 1
            return [{ sourceEventId: cursorOne, key: feeKeyOne }]
          }
          throw new Error(`Unexpected query: ${query}`)
        }),
      {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const id = ++txCount
            if (id === 1) {
              // Pause fiber 1 right after cold cache miss and before entering its tx body.
              yield* Deferred.succeed(fiber1PausedBeforeTx, undefined)
              yield* Deferred.await(releaseFiber1)
            }
            return yield* effect
          }),
      },
    ),
  )
  const store = makeActivityReadStore({ sql, accountId, sourceRevision, maximumAgeMs: 60_000 })
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      const fiber1 = yield* store.readAccountActivity.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(fiber1PausedBeforeTx)
      // Fiber 2 populates activityView for C1/A while fiber 1 waits before entering tx.
      const fiber2Cut = yield* store.readAccountActivity
      expect(fillReads).toBe(1)
      expect(feeReads).toBe(1)
      yield* Deferred.succeed(releaseFiber1, undefined)
      const fiber1Cut = yield* Fiber.join(fiber1)
      return { fiber1Cut, fiber2Cut }
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(fillReads).toBe(1)
  expect(feeReads).toBe(1)
  expect(cursorReads).toBe(6)
  expect(outcome.fiber1Cut.version).toBe(outcome.fiber2Cut.version)
  expect(outcome.fiber1Cut.sessionEvidence).toBe(sessionEvidenceFor(cursorOne, 'session-a', 'request-a'))
})
