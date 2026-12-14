import { describe, expect, test } from 'bun:test'

import { PgClient } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Tracer } from 'effect'
import type { Connection } from 'effect/sql/SqlConnection'
import { TestClock } from 'effect/testing'

import { WriterFence, WriterFenceError, WriterFenceLive, type WriterFenceService } from '../execution/writer-fence'
import type { JournalService } from '../ledger'
import { postgresQueryFixture } from '../testing/postgres-fixture.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import { makeReconciliation, ReconciliationStoreError, type ReconciliationIngestion } from './reconciliation'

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
})
