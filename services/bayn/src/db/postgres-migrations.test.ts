import { expect, test } from 'bun:test'
import { Deferred, Effect, Fiber, Logger, References, Result } from 'effect'
import { MigrationError } from 'effect/sql/Migrator'
import {
  AuthenticationError,
  AuthorizationError,
  ConnectionError,
  ConstraintError,
  DeadlockError,
  LockTimeoutError,
  SerializationError,
  SqlError,
  SqlSyntaxError,
  StatementTimeoutError,
  UniqueViolation,
  UnknownError,
} from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import { databaseError } from './database-error'
import {
  classifyMigrationFailure,
  defaultMigrationRetryPolicy,
  migrationTimeoutMs,
  withMigrationDeadline,
  withMigrationRetry,
} from './migration-deadline'

const wrappedMigrationError = (
  reason: SqlError['reason'],
  migration = 'Migration "274_v60_order_flow_cutover" failed',
) =>
  databaseError({
    failure: 'migration',
    operation: 'migrate',
    message: 'PostgreSQL migration failed',
    cause: new MigrationError({ kind: 'Failed', message: migration, cause: new SqlError({ reason }) }),
  })

const staleReconciliationError = () =>
  wrappedMigrationError(
    new UnknownError({
      cause: { code: '55000', detail: 'BAYN_STALE_CUTOVER_RECONCILIATION' },
      message: 'stale cutover reconciliation',
    }),
  )

const deadlockError = (wrapped = true) => {
  const reason = new DeadlockError({ cause: { code: '40P01' }, message: 'deadlock detected' })
  return wrapped
    ? wrappedMigrationError(reason)
    : databaseError({
        failure: 'unavailable',
        operation: 'migrate',
        message: 'deadlock',
        cause: new SqlError({ reason }),
      })
}

const lockTimeoutError = (wrapped = true) => {
  const reason = new LockTimeoutError({ cause: { code: '55P03' }, message: 'lock timeout' })
  return wrapped
    ? wrappedMigrationError(reason)
    : databaseError({
        failure: 'unavailable',
        operation: 'migrate',
        message: 'lock timeout',
        cause: new SqlError({ reason }),
      })
}

const serializationError = (wrapped = true) => {
  const reason = new SerializationError({ cause: { code: '40001' }, message: 'serialization failure' })
  return wrapped
    ? wrappedMigrationError(reason)
    : databaseError({
        failure: 'unavailable',
        operation: 'migrate',
        message: 'serialization failure',
        cause: new SqlError({ reason }),
      })
}

test('a six-minute retained-history migration completes within the dedicated startup budget', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const migration = yield* withMigrationDeadline(Deferred.await(release), migrationTimeoutMs).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust('6 minutes')
      yield* Deferred.succeed(release, undefined)
      return yield* Fiber.join(migration)
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(result).toEqual(Result.succeed(undefined))
})

test('a stuck migration still fails with the database migration error at its deadline', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const migration = yield* withMigrationDeadline(Effect.never, migrationTimeoutMs).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(migrationTimeoutMs)
      return yield* Fiber.join(migration)
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(result).toMatchObject({ _tag: 'Failure', failure: { failure: 'migration', operation: 'migrate' } })
})

test('classifyMigrationFailure distinguishes reconciliation waits, transaction conflicts, and non-retryable errors', () => {
  expect(classifyMigrationFailure(staleReconciliationError())).toEqual({ kind: 'reconciliation-wait' })

  expect(classifyMigrationFailure(deadlockError(true))).toEqual({
    kind: 'transaction-conflict',
    reason: 'DeadlockError',
    sqlState: '40P01',
    migration: 'Migration "274_v60_order_flow_cutover" failed',
  })
  expect(classifyMigrationFailure(deadlockError(false))).toEqual({
    kind: 'transaction-conflict',
    reason: 'DeadlockError',
    sqlState: '40P01',
    migration: undefined,
  })
  expect(classifyMigrationFailure(lockTimeoutError(true))).toEqual({
    kind: 'transaction-conflict',
    reason: 'LockTimeoutError',
    sqlState: '55P03',
    migration: 'Migration "274_v60_order_flow_cutover" failed',
  })
  expect(classifyMigrationFailure(lockTimeoutError(false))).toEqual({
    kind: 'transaction-conflict',
    reason: 'LockTimeoutError',
    sqlState: '55P03',
    migration: undefined,
  })
  expect(classifyMigrationFailure(serializationError(true))).toEqual({
    kind: 'transaction-conflict',
    reason: 'SerializationError',
    sqlState: '40001',
    migration: 'Migration "274_v60_order_flow_cutover" failed',
  })
  expect(classifyMigrationFailure(serializationError(false))).toEqual({
    kind: 'transaction-conflict',
    reason: 'SerializationError',
    sqlState: '40001',
    migration: undefined,
  })

  const nonRetryable = [
    databaseError({
      failure: 'migration',
      operation: 'migrate',
      message: 'unwrapped stale detail is not retryable',
      cause: new SqlError({
        reason: new UnknownError({
          cause: { code: '55000', detail: 'BAYN_STALE_CUTOVER_RECONCILIATION' },
          message: 'unwrapped',
        }),
      }),
    }),
    wrappedMigrationError(new UnknownError({ cause: { code: '55000' }, message: 'unsettled precondition' })),
    wrappedMigrationError(new StatementTimeoutError({ cause: { code: '57014' }, message: 'statement timeout' })),
    wrappedMigrationError(new ConstraintError({ cause: { code: '23514' }, message: 'check violation' })),
    wrappedMigrationError(
      new UniqueViolation({ cause: { code: '23505' }, constraint: 'pk', message: 'duplicate key' }),
    ),
    wrappedMigrationError(new SqlSyntaxError({ cause: { code: '42601' }, message: 'syntax error' })),
    wrappedMigrationError(new AuthenticationError({ cause: { code: '28P01' }, message: 'auth failed' })),
    wrappedMigrationError(new AuthorizationError({ cause: { code: '42501' }, message: 'permission denied' })),
    wrappedMigrationError(new ConnectionError({ cause: { code: '08006' }, message: 'connection failure' })),
    wrappedMigrationError(new UnknownError({ cause: new Error('boom'), message: 'unknown' })),
    databaseError({
      failure: 'migration',
      operation: 'migrate',
      message: 'duplicate migrations',
      cause: new MigrationError({ kind: 'Duplicates', message: "Found duplicate migration id's" }),
    }),
    databaseError({
      failure: 'migration',
      operation: 'migrate',
      message: 'legacy migration history is unsupported after the hard cut',
    }),
  ]
  for (const error of nonRetryable) {
    expect(classifyMigrationFailure(error)).toEqual({ kind: 'non-retryable' })
  }
})

test('transient transaction conflicts retry with capped exponential backoff and emit distinct WARN logs', async () => {
  const logs: Array<{
    readonly level: string
    readonly message: unknown
    readonly annotations: Record<string, unknown>
  }> = []
  const captureLogger = Logger.make(({ fiber, logLevel, message }) => {
    logs.push({
      level: logLevel,
      message,
      annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
    })
  })
  let attempts = 0
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const migration = Effect.suspend(() => {
        attempts += 1
        if (attempts === 1) return Effect.fail(deadlockError())
        if (attempts === 2) return Effect.fail(staleReconciliationError())
        if (attempts === 3) return Effect.fail(lockTimeoutError())
        if (attempts === 4) return Effect.fail(serializationError())
        return Effect.void
      })
      const fiber = yield* withMigrationDeadline(withMigrationRetry(migration), migrationTimeoutMs).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust('250 millis')
      expect(attempts).toBe(2)
      yield* TestClock.adjust('20 seconds')
      expect(attempts).toBe(3)
      yield* TestClock.adjust('250 millis')
      expect(attempts).toBe(4)
      yield* TestClock.adjust('500 millis')
      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([captureLogger]))),
  )
  expect(result).toEqual(Result.succeed(undefined))
  expect(attempts).toBe(5)
  expect(logs.filter((entry) => entry.annotations['migrationRetryKind'] === 'transaction-conflict')).toMatchObject([
    {
      level: 'Warn',
      annotations: { reason: 'DeadlockError', sqlState: '40P01', delayMs: 250, consecutiveConflictAttempt: 1 },
    },
    {
      level: 'Warn',
      annotations: { reason: 'LockTimeoutError', sqlState: '55P03', delayMs: 250, consecutiveConflictAttempt: 1 },
    },
    {
      level: 'Warn',
      annotations: { reason: 'SerializationError', sqlState: '40001', delayMs: 500, consecutiveConflictAttempt: 2 },
    },
  ])
  expect(logs.filter((entry) => entry.annotations['migrationRetryKind'] === 'reconciliation-wait')).toMatchObject([
    {
      level: 'Info',
      annotations: { delayMs: 20_000, waitAttempt: 1 },
    },
  ])
})

test('persistent transaction conflicts fail fast after the consecutive conflict budget', async () => {
  let attempts = 0
  const maxConsecutive = defaultMigrationRetryPolicy.maxConsecutiveTransactionConflicts
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const migration = Effect.suspend(() => {
        attempts += 1
        return Effect.fail(deadlockError())
      })
      const fiber = yield* withMigrationDeadline(withMigrationRetry(migration), migrationTimeoutMs).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
      for (let retry = 1; retry <= maxConsecutive; retry += 1) {
        const delayMs = Math.min(
          defaultMigrationRetryPolicy.transactionConflictMaxDelayMs,
          defaultMigrationRetryPolicy.transactionConflictBaseDelayMs * 2 ** (retry - 1),
        )
        yield* TestClock.adjust(`${delayMs} millis`)
      }
      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(attempts).toBe(maxConsecutive + 1)
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(classifyMigrationFailure(result.failure)).toMatchObject({
      kind: 'transaction-conflict',
      reason: 'DeadlockError',
      sqlState: '40P01',
    })
  }
})

test('readiness waits reset consecutive conflict streak without lifting the total conflict cap', async () => {
  let attempts = 0
  const maxTotal = defaultMigrationRetryPolicy.maxTotalTransactionConflicts
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const migration = Effect.suspend(() => {
        attempts += 1
        // Alternate reconciliation-wait and deadlock so consecutiveConflicts never exceeds 1.
        return attempts % 2 === 0 ? Effect.fail(staleReconciliationError()) : Effect.fail(deadlockError())
      })
      const fiber = yield* withMigrationDeadline(withMigrationRetry(migration), migrationTimeoutMs).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
      for (let i = 0; i < maxTotal * 2; i += 1) {
        yield* TestClock.adjust('20 seconds')
      }
      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer())),
  )
  // 12 retried conflicts + 12 intervening reconciliation waits + 1 final conflict exceeding cap = 25 attempts.
  expect(attempts).toBe(maxTotal * 2 + 1)
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(classifyMigrationFailure(result.failure)).toMatchObject({
      kind: 'transaction-conflict',
      reason: 'DeadlockError',
    })
  }
})

test('non-transient migration errors fail immediately on the first attempt', async () => {
  let attempts = 0
  const fatal = wrappedMigrationError(new UnknownError({ cause: { code: '55000' }, message: 'unsettled account' }))
  const result = await Effect.runPromise(
    withMigrationDeadline(
      withMigrationRetry(
        Effect.suspend(() => {
          attempts += 1
          return Effect.fail(fatal)
        }),
      ),
      migrationTimeoutMs,
    ).pipe(Effect.result, Effect.provide(TestClock.layer())),
  )
  expect(attempts).toBe(1)
  expect(result).toEqual(Result.fail(fatal))
})

test('persistent stale reconciliation retries every 20s and still times out at the bounded deadline', async () => {
  let attempts = 0
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* withMigrationDeadline(
        withMigrationRetry(
          Effect.suspend(() => {
            attempts += 1
            return Effect.fail(staleReconciliationError())
          }),
        ),
        65_000,
      ).pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust('20 seconds')
      yield* TestClock.adjust('20 seconds')
      yield* TestClock.adjust('20 seconds')
      yield* TestClock.adjust('5 seconds')
      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(attempts).toBe(4)
  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: {
      failure: 'migration',
      operation: 'migrate',
      message: 'PostgreSQL migration timed out after 65000ms',
    },
  })
})
