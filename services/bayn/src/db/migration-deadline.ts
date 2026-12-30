import { Duration, Effect, Result, Schema } from 'effect'
import { MigrationError } from 'effect/sql/Migrator'
import { isSqlError, type SqlError } from 'effect/sql/SqlError'

import { databaseError, type DatabaseError } from './database-error'

export type MigrationTransactionConflictReason = 'DeadlockError' | 'LockTimeoutError' | 'SerializationError'

export type MigrationFailureClassification =
  | { readonly kind: 'reconciliation-wait' }
  | {
      readonly kind: 'transaction-conflict'
      readonly reason: MigrationTransactionConflictReason
      readonly sqlState: string | undefined
      readonly migration: string | undefined
    }
  | { readonly kind: 'non-retryable' }

export interface MigrationRetryPolicy {
  readonly reconciliationRetryDelayMs: number
  readonly transactionConflictBaseDelayMs: number
  readonly transactionConflictMaxDelayMs: number
  readonly maxConsecutiveTransactionConflicts: number
  readonly maxTotalTransactionConflicts: number
}

export const defaultMigrationRetryPolicy: MigrationRetryPolicy = {
  reconciliationRetryDelayMs: 20_000,
  transactionConflictBaseDelayMs: 250,
  transactionConflictMaxDelayMs: 4_000,
  maxConsecutiveTransactionConflicts: 5,
  maxTotalTransactionConflicts: 12,
}

const staleCutover = Schema.is(
  Schema.Struct({ code: Schema.Literal('55000'), detail: Schema.Literal('BAYN_STALE_CUTOVER_RECONCILIATION') }),
)
const SqlStateCause = Schema.Struct({ code: Schema.String })
const isSqlStateCause = Schema.is(SqlStateCause)

const extractSqlFailure = (
  error: DatabaseError,
):
  | { readonly sqlError: SqlError; readonly migration: string | undefined; readonly fromMigration: boolean }
  | undefined => {
  const { cause } = error
  if (cause instanceof MigrationError && cause.kind === 'Failed' && isSqlError(cause.cause)) {
    return { sqlError: cause.cause, migration: cause.message, fromMigration: true }
  }
  if (isSqlError(cause)) {
    return { sqlError: cause, migration: undefined, fromMigration: false }
  }
  return undefined
}

const isTransactionConflictReason = (tag: string): tag is MigrationTransactionConflictReason =>
  tag === 'DeadlockError' || tag === 'LockTimeoutError' || tag === 'SerializationError'

export const classifyMigrationFailure = (error: DatabaseError): MigrationFailureClassification => {
  const extracted = extractSqlFailure(error)
  if (extracted === undefined) return { kind: 'non-retryable' }
  const { sqlError, migration, fromMigration } = extracted
  if (fromMigration && staleCutover(sqlError.reason.cause)) {
    return { kind: 'reconciliation-wait' }
  }
  if (isTransactionConflictReason(sqlError.reason._tag)) {
    const sqlState = isSqlStateCause(sqlError.reason.cause) ? sqlError.reason.cause.code : undefined
    return { kind: 'transaction-conflict', reason: sqlError.reason._tag, sqlState, migration }
  }
  return { kind: 'non-retryable' }
}

const formatRetryDelay = (delayMs: number): string =>
  delayMs % 1_000 === 0 ? `${delayMs / 1_000} seconds` : `${delayMs}ms`

const resolveRetryPolicy = (overrides?: Partial<MigrationRetryPolicy>): MigrationRetryPolicy => ({
  ...defaultMigrationRetryPolicy,
  ...overrides,
})

const conflictBackoffDelayMs = (policy: MigrationRetryPolicy, consecutiveAttempt: number): number =>
  Math.min(policy.transactionConflictMaxDelayMs, policy.transactionConflictBaseDelayMs * 2 ** (consecutiveAttempt - 1))

export const withMigrationRetry = <R>(
  migration: Effect.Effect<void, DatabaseError, R>,
  policyOverrides?: Partial<MigrationRetryPolicy>,
): Effect.Effect<void, DatabaseError, R> =>
  Effect.gen(function* () {
    const policy = resolveRetryPolicy(policyOverrides)
    let waitAttempt = 0
    let consecutiveConflicts = 0
    let totalConflicts = 0
    while (true) {
      const outcome = yield* Effect.result(migration)
      if (Result.isSuccess(outcome)) return
      const error = outcome.failure
      const classification = classifyMigrationFailure(error)
      if (classification.kind === 'non-retryable') {
        return yield* error
      }
      if (classification.kind === 'reconciliation-wait') {
        consecutiveConflicts = 0
        waitAttempt += 1
        yield* Effect.logInfo(
          `Cutover rolled back pending fresh broker reconciliation. Retrying in ${formatRetryDelay(policy.reconciliationRetryDelayMs)}.`,
        ).pipe(
          Effect.annotateLogs({
            migrationRetryKind: 'reconciliation-wait',
            delayMs: policy.reconciliationRetryDelayMs,
            waitAttempt,
          }),
        )
        yield* Effect.sleep(Duration.millis(policy.reconciliationRetryDelayMs))
        continue
      }
      consecutiveConflicts += 1
      totalConflicts += 1
      if (
        consecutiveConflicts > policy.maxConsecutiveTransactionConflicts ||
        totalConflicts > policy.maxTotalTransactionConflicts
      ) {
        yield* Effect.logWarning('PostgreSQL migration transaction conflict retry budget exhausted').pipe(
          Effect.annotateLogs({
            migrationRetryKind: 'transaction-conflict',
            reason: classification.reason,
            sqlState: classification.sqlState ?? 'unknown',
            migration: classification.migration ?? 'migrator',
            consecutiveConflictAttempt: consecutiveConflicts,
            maxConsecutiveConflicts: policy.maxConsecutiveTransactionConflicts,
            totalConflictAttempt: totalConflicts,
            maxTotalConflicts: policy.maxTotalTransactionConflicts,
          }),
        )
        return yield* error
      }
      const delayMs = conflictBackoffDelayMs(policy, consecutiveConflicts)
      yield* Effect.logWarning(
        'PostgreSQL migration transaction rolled back due to concurrent lock or transaction conflict. Retrying after backoff.',
      ).pipe(
        Effect.annotateLogs({
          migrationRetryKind: 'transaction-conflict',
          reason: classification.reason,
          sqlState: classification.sqlState ?? 'unknown',
          migration: classification.migration ?? 'migrator',
          consecutiveConflictAttempt: consecutiveConflicts,
          maxConsecutiveConflicts: policy.maxConsecutiveTransactionConflicts,
          totalConflictAttempt: totalConflicts,
          maxTotalConflicts: policy.maxTotalTransactionConflicts,
          delayMs,
        }),
      )
      yield* Effect.sleep(Duration.millis(delayMs))
    }
  })

export const withMigrationDeadline = <R>(
  migration: Effect.Effect<void, DatabaseError, R>,
  operationTimeoutMs: number,
  policyOverrides?: Partial<MigrationRetryPolicy>,
): Effect.Effect<void, DatabaseError, R> =>
  withMigrationRetry(migration, policyOverrides).pipe(
    Effect.timeoutOrElse({
      duration: operationTimeoutMs,
      orElse: () =>
        Effect.fail(
          databaseError({
            failure: 'migration',
            operation: 'migrate',
            message: `PostgreSQL migration timed out after ${operationTimeoutMs}ms`,
          }),
        ),
    }),
  )

export const migrationTimeoutMs = 900_000
