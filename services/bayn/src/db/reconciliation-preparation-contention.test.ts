import { describe, expect, test } from 'bun:test'

import { PgClient } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Tracer } from 'effect'
import type { Connection } from 'effect/sql/SqlConnection'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { WriterFence, WriterFenceError, WriterFenceLive, type WriterFenceService } from '../execution/writer-fence'
import type { JournalService } from '../ledger'
import { postgresQueryFixture } from '../testing/postgres-fixture.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import { makeReconciliation, ReconciliationStoreError, type ReconciliationIngestion } from './reconciliation'

const accountId = 'paper-account-contention-unit'

const unusedJournal: JournalService = {
  post: () => Effect.die(new Error('unexpected journal post')),
  verifyAccount: () => Effect.die(new Error('unexpected journal verify')),
  journalAndReconcile: () => Effect.die(new Error('unexpected journal reconcile')),
  check: Effect.void,
  checkRun: () => Effect.void,
}

const makeObservedTracer = () => {
  const spans: string[] = []
  const tracer = Tracer.make({
    span(options) {
      spans.push(options.name)
      return new Tracer.NativeSpan(options)
    },
  })
  return { spans, tracer }
}

const makeFenceFixture = (options: {
  readonly acquireResults: readonly boolean[]
  readonly failRollback?: boolean
  readonly onRollbackReleased?: Effect.Effect<void>
}) => {
  const commands: string[] = []
  let acquireAttempts = 0
  let checkedOutConnections = 0
  let maxCheckedOutConnections = 0
  let releases = 0
  const connection = {
    executeValues: (command: string) =>
      Effect.sync(() => {
        if (command.includes('pg_try_advisory_xact_lock')) {
          const result = options.acquireResults[acquireAttempts] ?? false
          acquireAttempts += 1
          return [[result]]
        }
        return [[true]]
      }),
    executeUnprepared: (command: string) =>
      Effect.gen(function* () {
        commands.push(command)
        if (command === 'ROLLBACK' && options.failRollback === true) {
          return yield* Effect.fail(new Error('injected rollback failure'))
        }
        return []
      }),
  } as unknown as Connection

  const baseSql = postgresQueryFixture((strings) => {
    const query = strings.join('')
    if (query.includes('pg_advisory_xact_lock')) return Effect.succeed([])
    if (query.includes('AS pending')) return Effect.succeed([{ pending: false }])
    return Effect.die(new Error(`unexpected query: ${query}`))
  })

  const client = Object.assign(baseSql, {
    reserve: Effect.acquireRelease(
      Effect.sync(() => {
        checkedOutConnections += 1
        maxCheckedOutConnections = Math.max(maxCheckedOutConnections, checkedOutConnections)
        return connection
      }),
      () =>
        Effect.sync(() => {
          checkedOutConnections -= 1
          releases += 1
        }).pipe(Effect.andThen(options.onRollbackReleased ?? Effect.void)),
    ),
  })

  const layer = WriterFenceLive.pipe(Layer.provide(Layer.succeed(PgClient.PgClient, client)))

  return {
    client,
    connection,
    layer,
    commands,
    acquireAttempts: () => acquireAttempts,
    checkedOutConnections: () => checkedOutConnections,
    maxCheckedOutConnections: () => maxCheckedOutConnections,
    releases: () => releases,
  }
}

describe('reconciliation preparation writer-fence contention recovery', () => {
  test('rejects an existing ambient transaction before acquiring the fence or backing off', async () => {
    let fenceAttempts = 0
    let ingestCalls = 0
    const { spans, tracer } = makeObservedTracer()
    const sql = postgresQueryFixture()
    const fence: WriterFenceService = {
      check: Effect.void,
      transaction: () =>
        Effect.sync(() => {
          fenceAttempts += 1
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new WriterFenceError({
                failure: 'busy',
                operation: 'transaction',
                message: 'another PostgreSQL transaction owns the execution writer fence',
              }),
            ),
          ),
        ),
    }
    const reconciliation = makeReconciliation(sql, unusedJournal, fixtureConfig, fence)
    const connection = {} as unknown as Connection
    const failure = await Effect.runPromise(
      reconciliation
        .reconcile(
          accountId,
          Effect.sync(() => {
            ingestCalls += 1
            return {} as ReconciliationIngestion
          }),
        )
        .pipe(
          Effect.provideService(sql.transactionService, [connection, 0]),
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provide(TestClock.layer()),
          Effect.flip,
        ),
    )

    expect(failure).toBeInstanceOf(ReconciliationStoreError)
    expect(failure).toMatchObject({
      operation: 'reconcile',
      failure: 'invariant',
      message: 'Broker fee plans must commit independently before ledger posting',
    })
    expect(fenceAttempts).toBe(0)
    expect(ingestCalls).toBe(0)
    expect(spans).not.toContain('bayn.reconciliation.preparation-contention-backoff')
  })

  test('rolls back, releases the connection and fence permit before the 50ms backoff, and retries once', async () => {
    const attempt1Released = await Effect.runPromise(Deferred.make<void>())
    const fixture = makeFenceFixture({
      acquireResults: [false, true],
      onRollbackReleased: Deferred.succeed(attempt1Released, undefined).pipe(Effect.asVoid),
    })
    const { spans, tracer } = makeObservedTracer()
    const sentinel = new BrokerReadError({
      operation: 'account',
      kind: BrokerReadErrorKind.Timeout,
      retryable: true,
      message: 'entered second attempt cleanly',
    })
    let ingestCalls = 0

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(fixture.client, unusedJournal, fixtureConfig, fence)
        const fiber = yield* reconciliation
          .reconcile(
            accountId,
            Effect.sync(() => {
              ingestCalls += 1
            }).pipe(Effect.andThen(Effect.fail(sentinel))),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(attempt1Released)
        // Before the backoff finishes: attempt 1 rolled back, connection is returned, permit is free, no preparation ran.
        expect(fixture.commands).toEqual(['BEGIN', 'ROLLBACK'])
        expect(fixture.checkedOutConnections()).toBe(0)
        expect(fixture.releases()).toBe(1)
        expect(fixture.acquireAttempts()).toBe(1)
        expect(ingestCalls).toBe(0)

        // Still inside backoff at 49ms: no second attempt yet, no connection held.
        yield* TestClock.adjust(49)
        expect(fixture.acquireAttempts()).toBe(1)
        expect(fixture.checkedOutConnections()).toBe(0)
        expect(fiber.pollUnsafe()).toBeUndefined()

        // At 50ms: second attempt acquires the fence, enters preparation once, and surfaces its own failure without retrying.
        yield* TestClock.adjust(1)
        return yield* Fiber.await(fiber)
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(sentinel)
    expect(fixture.acquireAttempts()).toBe(2)
    expect(ingestCalls).toBe(1)
    expect(fixture.checkedOutConnections()).toBe(0)
    expect(fixture.releases()).toBe(2)
    expect(fixture.commands).toEqual(['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK'])
    expect(spans.filter((name) => name === 'bayn.reconciliation.preparation-contention-backoff')).toHaveLength(1)
  })

  test('sustained contention retries at most once and preserves preparation-contention failure', async () => {
    const attempt1Released = await Effect.runPromise(Deferred.make<void>())
    const fixture = makeFenceFixture({
      acquireResults: [false, false, true],
      onRollbackReleased: Deferred.succeed(attempt1Released, undefined).pipe(Effect.asVoid),
    })
    const { spans, tracer } = makeObservedTracer()
    let ingestCalls = 0

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(fixture.client, unusedJournal, fixtureConfig, fence)
        const fiber = yield* reconciliation
          .reconcile(
            accountId,
            Effect.sync(() => {
              ingestCalls += 1
              return {} as ReconciliationIngestion
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(attempt1Released)
        expect(fixture.checkedOutConnections()).toBe(0)
        yield* TestClock.adjust(50)
        return yield* Fiber.await(fiber)
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause)
      expect(error).toBeInstanceOf(ReconciliationStoreError)
      expect(error).toMatchObject({
        operation: 'reconcile',
        failure: 'preparation-contention',
        message: 'Reconciliation preparation transaction failed',
        cause: {
          _tag: 'WriterFenceError',
          failure: 'busy',
          operation: 'transaction',
          message: 'another PostgreSQL transaction owns the execution writer fence',
        },
      })
    }
    expect(fixture.acquireAttempts()).toBe(2)
    expect(ingestCalls).toBe(0)
    expect(fixture.checkedOutConnections()).toBe(0)
    expect(fixture.releases()).toBe(2)
    expect(fixture.commands).toEqual(['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK'])
    expect(spans.filter((name) => name === 'bayn.reconciliation.preparation-contention-backoff')).toHaveLength(1)
  })

  test('never retries a competing synthetic busy error from inside preparation and fails closed as query', async () => {
    const fixture = makeFenceFixture({ acquireResults: [true, true] })
    const { spans, tracer } = makeObservedTracer()
    let effectsRun = 0
    const syntheticInnerBusy = new WriterFenceError({
      failure: 'busy',
      operation: 'transaction',
      message: 'competing synthetic inner writer busy',
    })

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(fixture.client, unusedJournal, fixtureConfig, fence)
        return yield* Effect.exit(
          reconciliation.reconcile(
            accountId,
            Effect.sync(() => {
              effectsRun += 1
            }).pipe(Effect.andThen(Effect.fail(syntheticInnerBusy))),
          ),
        )
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause)
      expect(error).toBeInstanceOf(ReconciliationStoreError)
      expect(error).toMatchObject({
        operation: 'reconcile',
        failure: 'query',
        message: 'Reconciliation preparation transaction failed',
        cause: syntheticInnerBusy,
      })
    }
    expect(effectsRun).toBe(1)
    expect(fixture.acquireAttempts()).toBe(1)
    expect(fixture.checkedOutConnections()).toBe(0)
    expect(fixture.commands).toEqual(['BEGIN', 'ROLLBACK'])
    expect(spans).not.toContain('bayn.reconciliation.preparation-contention-backoff')
  })

  test('never retries when rollback fails after busy and maps all reasons fail-closed to query', async () => {
    const fixture = makeFenceFixture({ acquireResults: [false, true], failRollback: true })
    const { spans, tracer } = makeObservedTracer()
    let ingestCalls = 0

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(fixture.client, unusedJournal, fixtureConfig, fence)
        return yield* Effect.exit(
          reconciliation.reconcile(
            accountId,
            Effect.sync(() => {
              ingestCalls += 1
              return {} as ReconciliationIngestion
            }),
          ),
        )
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provide(TestClock.layer()),
      ),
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
    expect(fixture.acquireAttempts()).toBe(1)
    expect(ingestCalls).toBe(0)
    expect(fixture.checkedOutConnections()).toBe(0)
    expect(spans).not.toContain('bayn.reconciliation.preparation-contention-backoff')
  })

  test('interruption during backoff stops immediately without starting a second attempt', async () => {
    const attempt1Released = await Effect.runPromise(Deferred.make<void>())
    const fixture = makeFenceFixture({
      acquireResults: [false, true],
      onRollbackReleased: Deferred.succeed(attempt1Released, undefined).pipe(Effect.asVoid),
    })
    let ingestCalls = 0

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(fixture.client, unusedJournal, fixtureConfig, fence)
        const fiber = yield* reconciliation
          .reconcile(
            accountId,
            Effect.sync(() => {
              ingestCalls += 1
              return {} as ReconciliationIngestion
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(attempt1Released)
        yield* TestClock.adjust(20)
        yield* Fiber.interrupt(fiber)
        return yield* Fiber.await(fiber)
      }).pipe(Effect.provide(fixture.layer), Effect.provide(TestClock.layer())),
    )

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(fixture.acquireAttempts()).toBe(1)
    expect(ingestCalls).toBe(0)
    expect(fixture.checkedOutConnections()).toBe(0)
    expect(fixture.releases()).toBe(1)
    expect(fixture.commands).toEqual(['BEGIN', 'ROLLBACK'])
  })

  test.each([
    {
      name: 'writer fence unavailable on acquire',
      error: new WriterFenceError({ failure: 'unavailable', operation: 'acquire', message: 'pool exhausted' }),
    },
    {
      name: 'writer fence unavailable on transaction',
      error: new WriterFenceError({ failure: 'unavailable', operation: 'transaction', message: 'BEGIN failed' }),
    },
    {
      name: 'writer fence decode failure',
      error: new WriterFenceError({ failure: 'decode', operation: 'transaction', message: 'invalid lock row' }),
    },
    {
      name: 'writer fence busy with non-transaction operation',
      error: new WriterFenceError({ failure: 'busy', operation: 'check', message: 'unexpected check busy' }),
    },
  ])('does not retry unrelated pre-effect failure ($name) and maps it to query', async ({ error }) => {
    let fenceAttempts = 0
    let ingestCalls = 0
    const { spans, tracer } = makeObservedTracer()
    const sql = postgresQueryFixture()
    const fence: WriterFenceService = {
      check: Effect.void,
      transaction: () =>
        Effect.sync(() => {
          fenceAttempts += 1
        }).pipe(Effect.andThen(Effect.fail(error))),
    }
    const reconciliation = makeReconciliation(sql, unusedJournal, fixtureConfig, fence)
    const failure = await Effect.runPromise(
      reconciliation
        .reconcile(
          accountId,
          Effect.sync(() => {
            ingestCalls += 1
            return {} as ReconciliationIngestion
          }),
        )
        .pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.provide(TestClock.layer()), Effect.flip),
    )

    expect(failure).toBeInstanceOf(ReconciliationStoreError)
    expect(failure).toMatchObject({
      operation: 'reconcile',
      failure: 'query',
      message: 'Reconciliation preparation transaction failed',
      cause: error,
    })
    expect(fenceAttempts).toBe(1)
    expect(ingestCalls).toBe(0)
    expect(spans).not.toContain('bayn.reconciliation.preparation-contention-backoff')
  })

  test('preserves defects without retrying', async () => {
    let fenceAttempts = 0
    const defect = new Error('injected fence defect')
    const { spans, tracer } = makeObservedTracer()
    const sql = postgresQueryFixture()
    const fence: WriterFenceService = {
      check: Effect.void,
      transaction: () =>
        Effect.sync(() => {
          fenceAttempts += 1
        }).pipe(Effect.andThen(Effect.die(defect))),
    }
    const reconciliation = makeReconciliation(sql, unusedJournal, fixtureConfig, fence)
    const exit = await Effect.runPromiseExit(
      reconciliation
        .reconcile(accountId, Effect.die(new Error('must not run')))
        .pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.provide(TestClock.layer())),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const [reason] = exit.cause.reasons
      expect(reason !== undefined && Cause.isDieReason(reason) && reason.defect === defect).toBe(true)
    }
    expect(fenceAttempts).toBe(1)
    expect(spans).not.toContain('bayn.reconciliation.preparation-contention-backoff')
  })

  test('releases the local writer-fence semaphore permit before backing off so sibling fence work is not blocked', async () => {
    const attempt1Released = await Effect.runPromise(Deferred.make<void>())
    const fixture = makeFenceFixture({
      acquireResults: [false, true, true],
      onRollbackReleased: Deferred.succeed(attempt1Released, undefined).pipe(Effect.asVoid),
    })

    const siblingCheckCompleted = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(fixture.client, unusedJournal, fixtureConfig, fence)
        const fiber = yield* reconciliation
          .reconcile(accountId, Effect.fail('stop-after-retry'))
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(attempt1Released)
        // A sibling fence.check acquires the same WriterFence's transactionPermit immediately during backoff.
        const check = yield* fence.check.pipe(Effect.timeoutOption(10))
        yield* TestClock.adjust(50)
        yield* Fiber.await(fiber)
        return check
      }).pipe(Effect.provide(fixture.layer), Effect.provide(TestClock.layer())),
    )

    expect(Option.isSome(siblingCheckCompleted)).toBe(true)
    expect(fixture.checkedOutConnections()).toBe(0)
  })

  test('never classifies a synthetic inner busy error on the retry attempt as preparation-contention', async () => {
    const attempt1Released = await Effect.runPromise(Deferred.make<void>())
    const fixture = makeFenceFixture({
      acquireResults: [false, true],
      onRollbackReleased: Deferred.succeed(attempt1Released, undefined).pipe(Effect.asVoid),
    })
    let effectsRun = 0
    const syntheticInnerBusy = new WriterFenceError({
      failure: 'busy',
      operation: 'transaction',
      message: 'synthetic inner busy on retry attempt',
    })

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(fixture.client, unusedJournal, fixtureConfig, fence)
        const fiber = yield* reconciliation
          .reconcile(
            accountId,
            Effect.sync(() => {
              effectsRun += 1
            }).pipe(Effect.andThen(Effect.fail(syntheticInnerBusy))),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(attempt1Released)
        yield* TestClock.adjust(50)
        return yield* Fiber.await(fiber)
      }).pipe(Effect.provide(fixture.layer), Effect.provide(TestClock.layer())),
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
    expect(effectsRun).toBe(1)
    expect(fixture.acquireAttempts()).toBe(2)
    expect(fixture.checkedOutConnections()).toBe(0)
  })
})
