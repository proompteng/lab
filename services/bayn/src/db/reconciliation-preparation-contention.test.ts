import { describe, expect, test } from 'bun:test'

import { PgClient } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Tracer } from 'effect'
import type { Connection } from 'effect/sql/SqlConnection'
import { TestClock } from 'effect/testing'

import { AccountStatus } from '../execution/contracts'
import { WriterFence, WriterFenceError, WriterFenceLive, type WriterFenceService } from '../execution/writer-fence'
import type { JournalService } from '../ledger'
import { decideReconciliation } from '../reconciliation/algebra'
import type { ReconciliationComparison } from '../reconciliation/broker-model'
import { postgresQueryFixture } from '../testing/postgres-fixture.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import {
  makeReconciliation,
  ReconciliationStoreError,
  type BrokerSnapshot,
  type ReconciliationIngestion,
} from './reconciliation'
import { writeReconciliationPhase } from './reconciliation/write-phase'

const accountId = 'paper-account-contention-unit'
const busyError = new WriterFenceError({
  failure: 'busy',
  operation: 'transaction',
  message: 'another PostgreSQL transaction owns the execution writer fence',
})

const unusedJournal: JournalService = {
  post: () => Effect.die(new Error('unexpected journal post')),
  verifyAccount: () => Effect.die(new Error('unexpected journal verify')),
  journalAndReconcile: () => Effect.die(new Error('unexpected journal reconcile')),
  check: Effect.void,
  checkRun: () => Effect.void,
}

const makeStubSql = () =>
  postgresQueryFixture((strings) => {
    const query = strings.join('')
    if (query.includes('pg_advisory_xact_lock')) return Effect.succeed([])
    if (query.includes('AS pending')) return Effect.succeed([{ pending: false }])
    return Effect.die(new Error(`unexpected query: ${query}`))
  })

const traceBackoff = () => {
  let backoffSpans = 0
  const tracer = Tracer.make({
    span(options) {
      if (options.name === 'bayn.reconciliation.preparation-contention-backoff') backoffSpans += 1
      return new Tracer.NativeSpan(options)
    },
  })
  return { tracer, backoffSpans: () => backoffSpans }
}

const runWithFence = <E>(
  transaction: WriterFenceService['transaction'],
  ingest: Effect.Effect<ReconciliationIngestion, E>,
) => {
  const trace = traceBackoff()
  const reconciliation = makeReconciliation(makeStubSql(), unusedJournal, fixtureConfig, {
    check: Effect.void,
    transaction,
  })
  return Effect.runPromiseExit(
    reconciliation
      .reconcile(accountId, ingest)
      .pipe(Effect.provideService(Tracer.Tracer, trace.tracer), Effect.provide(TestClock.layer())),
  ).then((exit) => ({ exit, backoffSpans: trace.backoffSpans() }))
}

describe('reconciliation preparation contention synthetic fault boundaries', () => {
  test.each([
    ['unavailable/acquire', new WriterFenceError({ failure: 'unavailable', operation: 'acquire', message: 'pool' })],
    ['unavailable/tx', new WriterFenceError({ failure: 'unavailable', operation: 'transaction', message: 'BEGIN' })],
    ['decode/tx', new WriterFenceError({ failure: 'decode', operation: 'transaction', message: 'bad lock row' })],
    ['busy/check', new WriterFenceError({ failure: 'busy', operation: 'check', message: 'unexpected check busy' })],
  ] as const)('does not retry unrelated pre-effect failure (%s) and maps it to query', async (_label, error) => {
    let fenceAttempts = 0
    let ingestCalls = 0
    const { exit, backoffSpans } = await runWithFence(
      () =>
        Effect.sync(() => {
          fenceAttempts += 1
        }).pipe(Effect.andThen(Effect.fail(error))),
      Effect.sync(() => {
        ingestCalls += 1
        return {} as ReconciliationIngestion
      }),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause)
      expect(failure).toBeInstanceOf(ReconciliationStoreError)
      expect(failure).toMatchObject({
        operation: 'reconcile',
        failure: 'query',
        message: 'Reconciliation preparation transaction failed',
        cause: error,
      })
    }
    expect(fenceAttempts).toBe(1)
    expect(ingestCalls).toBe(0)
    expect(backoffSpans).toBe(0)
  })

  test('never retries when rollback fails after busy and maps all reasons fail-closed to query', async () => {
    let fenceAttempts = 0
    let ingestCalls = 0
    const rollbackUnavailable = new WriterFenceError({
      failure: 'unavailable',
      operation: 'transaction',
      message: 'PostgreSQL writer fence transaction failed',
      cause: new Error('injected rollback failure'),
    })
    const { exit, backoffSpans } = await runWithFence(
      () =>
        Effect.sync(() => {
          fenceAttempts += 1
        }).pipe(
          Effect.andThen(Effect.failCause(Cause.combine(Cause.fail(busyError), Cause.fail(rollbackUnavailable)))),
        ),
      Effect.sync(() => {
        ingestCalls += 1
        return {} as ReconciliationIngestion
      }),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failures = exit.cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) ? [reason.error] : []))
      expect(failures).toHaveLength(2)
      for (const failure of failures) {
        expect(failure).toBeInstanceOf(ReconciliationStoreError)
        expect(failure).toMatchObject({ operation: 'reconcile', failure: 'query' })
      }
    }
    expect(fenceAttempts).toBe(1)
    expect(ingestCalls).toBe(0)
    expect(backoffSpans).toBe(0)
  })

  test('preserves a pre-effect defect without retrying', async () => {
    let fenceAttempts = 0
    const defect = new Error('injected fence defect')
    const { exit, backoffSpans } = await runWithFence(
      () =>
        Effect.sync(() => {
          fenceAttempts += 1
        }).pipe(Effect.andThen(Effect.die(defect))),
      Effect.die(new Error('must not run')),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const [reason] = exit.cause.reasons
      expect(reason !== undefined && Cause.isDieReason(reason) && reason.defect === defect).toBe(true)
    }
    expect(fenceAttempts).toBe(1)
    expect(backoffSpans).toBe(0)
  })

  test('waits the full 50ms backoff and fails closed as query on a synthetic inner busy during the retry attempt', async () => {
    let fenceAttempts = 0
    let effectsRun = 0
    const trace = traceBackoff()
    const syntheticInnerBusy = new WriterFenceError({
      failure: 'busy',
      operation: 'transaction',
      message: 'synthetic inner busy on retry attempt',
    })
    const fence: WriterFenceService = {
      check: Effect.void,
      transaction: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | WriterFenceError, R> =>
        Effect.suspend((): Effect.Effect<A, E | WriterFenceError, R> => {
          fenceAttempts += 1
          return fenceAttempts === 1 ? Effect.fail(busyError) : effect
        }),
    }
    const reconciliation = makeReconciliation(makeStubSql(), unusedJournal, fixtureConfig, fence)

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* reconciliation
          .reconcile(
            accountId,
            Effect.sync(() => {
              effectsRun += 1
            }).pipe(Effect.andThen(Effect.fail(syntheticInnerBusy))),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* TestClock.adjust(49)
        expect(fenceAttempts).toBe(1)
        expect(effectsRun).toBe(0)
        expect(fiber.pollUnsafe()).toBeUndefined()

        yield* TestClock.adjust(1)
        return yield* Fiber.await(fiber)
      }).pipe(Effect.provideService(Tracer.Tracer, trace.tracer), Effect.provide(TestClock.layer())),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'ReconciliationStoreError',
        operation: 'reconcile',
        failure: 'query',
        cause: syntheticInnerBusy,
      })
    }
    expect(fenceAttempts).toBe(2)
    expect(effectsRun).toBe(1)
    expect(trace.backoffSpans()).toBe(1)
  })

  test('releases the local writer-fence semaphore permit before backing off so sibling fence work proceeds immediately', async () => {
    const attempt1Released = await Effect.runPromise(Deferred.make<void>())
    const acquireResults = [false, true, true]
    let acquireAttempts = 0
    let checkedOut = 0
    const connection = {
      executeValues: (command: string) =>
        Effect.sync(() => [
          [command.includes('pg_try_advisory_xact_lock') ? (acquireResults[acquireAttempts++] ?? false) : true],
        ]),
      executeUnprepared: () => Effect.succeed([]),
    } as unknown as Connection
    const client = Object.assign(makeStubSql(), {
      reserve: Effect.acquireRelease(
        Effect.sync(() => {
          checkedOut += 1
          return connection
        }),
        () =>
          Effect.sync(() => {
            checkedOut -= 1
          }).pipe(Effect.andThen(Deferred.succeed(attempt1Released, undefined)), Effect.asVoid),
      ),
    })

    const siblingCheckCompleted = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(client, unusedJournal, fixtureConfig, fence)
        const fiber = yield* reconciliation
          .reconcile(accountId, Effect.fail('stop-after-retry'))
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(attempt1Released)
        expect(checkedOut).toBe(0)
        const check = yield* fence.check.pipe(Effect.timeoutOption(10))
        yield* TestClock.adjust(50)
        yield* Fiber.await(fiber)
        return check
      }).pipe(
        Effect.provide(WriterFenceLive.pipe(Layer.provide(Layer.succeed(PgClient.PgClient, client)))),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(Option.isSome(siblingCheckCompleted)).toBe(true)
    expect(checkedOut).toBe(0)
  })

  test('writeReconciliationPhase uses single-RTT INSERT RETURNING on fresh writes and falls back to SELECT only on conflict', async () => {
    const reconciledAt = '2026-12-28T20:00:00.000Z'
    const stateHash = 'a'.repeat(64)
    const snapshot: BrokerSnapshot = {
      account: {
        schemaVersion: 'bayn.paper-account-snapshot.v2',
        cryptoFeeTier: null,
        accountId,
        status: AccountStatus.Active,
        currency: 'USD',
        cashMicros: '1000000000',
        equityMicros: '1000000000',
        buyingPowerMicros: '1000000000',
        observedAt: reconciledAt,
      },
      cashReportingQuantumMicros: '1',
      positions: [],
      positionsObservedAt: reconciledAt,
      positionSnapshotId: 'b'.repeat(64),
      accountEventId: 'c'.repeat(64),
      orders: [],
      ordersObservedAt: reconciledAt,
      fills: [],
      fees: [],
      valuation: {
        schemaVersion: 'bayn.paper-valuation.v1',
        valuationId: 'd'.repeat(64),
        accountId,
        sourceHash: 'e'.repeat(64),
        cashMicros: '1000000000',
        longMarketValueMicros: '0',
        shortMarketValueMicros: '0',
        equityMicros: '1000000000',
        asOf: reconciledAt,
      },
      reconciledAt,
    }
    const comparison: ReconciliationComparison = {
      expectedHash: stateHash,
      observedHash: stateHash,
      discrepancies: [],
      metrics: {
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact: true,
        discrepancyCount: 0,
      },
    }
    const expected = decideReconciliation({ accountId, comparison, previous: [], reconciledAt })
    if (expected._tag !== 'Success') throw new Error('Expected reconciliation decision')
    const contentHash = expected.success.contentHash

    const withJsonStub = (client: ReturnType<typeof postgresQueryFixture>) =>
      Object.assign(client, { json: (value: unknown) => value })

    // 1. Fresh insert: RETURNING returns the row in 1 single SQL round-trip (no follow-up SELECT).
    const freshQueries: string[] = []
    const freshSql = withJsonStub(
      postgresQueryFixture((strings) => {
        const query = strings.join('')
        freshQueries.push(query)
        if (query.includes('INSERT INTO reconciliations') && query.includes('RETURNING content_hash')) {
          return Effect.succeed([{ content_hash: contentHash, same_source: true }])
        }
        return Effect.die(new Error(`unexpected query: ${query}`))
      }),
    )
    const written = await Effect.runPromise(writeReconciliationPhase(freshSql, snapshot, comparison, []))
    expect(written.contentHash).toBe(contentHash)
    expect(freshQueries).toHaveLength(1)

    // 2. Conflict replay (ON CONFLICT DO NOTHING returns 0 rows): falls back to SELECT and validates same_source.
    const conflictQueries: string[] = []
    const conflictSql = withJsonStub(
      postgresQueryFixture((strings) => {
        const query = strings.join('')
        conflictQueries.push(query)
        if (query.includes('INSERT INTO reconciliations') && query.includes('RETURNING content_hash')) {
          return Effect.succeed([])
        }
        if (query.includes('SELECT content_hash') && query.includes('FROM reconciliations')) {
          return Effect.succeed([{ content_hash: contentHash, same_source: true }])
        }
        return Effect.die(new Error(`unexpected query: ${query}`))
      }),
    )
    const replayed = await Effect.runPromise(writeReconciliationPhase(conflictSql, snapshot, comparison, []))
    expect(replayed.contentHash).toBe(contentHash)
    expect(conflictQueries).toHaveLength(2)

    // 3. Conflict with mismatched source snapshots fails closed.
    const mismatchSql = withJsonStub(
      postgresQueryFixture((strings) => {
        const query = strings.join('')
        if (query.includes('INSERT INTO reconciliations')) return Effect.succeed([])
        if (query.includes('SELECT content_hash')) {
          return Effect.succeed([{ content_hash: contentHash, same_source: false }])
        }
        return Effect.die(new Error(`unexpected query: ${query}`))
      }),
    )
    const mismatchExit = await Effect.runPromiseExit(writeReconciliationPhase(mismatchSql, snapshot, comparison, []))
    expect(Exit.isFailure(mismatchExit)).toBe(true)
    if (Exit.isFailure(mismatchExit)) {
      expect(Cause.squash(mismatchExit.cause)).toMatchObject({
        _tag: 'ReconciliationStoreError',
        failure: 'invariant',
        message: 'Stored reconciliation has different source snapshots',
      })
    }
  })
})
