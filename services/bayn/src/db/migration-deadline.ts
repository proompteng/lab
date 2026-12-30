import { Effect, Schedule, Schema } from 'effect'
import { MigrationError } from 'effect/sql/Migrator'
import { isSqlError } from 'effect/sql/SqlError'

import { databaseError, type DatabaseError } from './database-error'

const staleCutover = Schema.is(
  Schema.Struct({ code: Schema.Literal('55000'), detail: Schema.Literal('BAYN_STALE_CUTOVER_RECONCILIATION') }),
)

const waitingForReconciliation = ({ cause }: DatabaseError): boolean =>
  cause instanceof MigrationError &&
  cause.kind === 'Failed' &&
  isSqlError(cause.cause) &&
  staleCutover(cause.cause.reason.cause)

export const withMigrationDeadline = <R>(
  migration: Effect.Effect<void, DatabaseError, R>,
  operationTimeoutMs: number,
): Effect.Effect<void, DatabaseError, R> =>
  migration.pipe(
    Effect.retry({
      while: (error) =>
        waitingForReconciliation(error)
          ? Effect.logInfo('Cutover rolled back pending fresh broker reconciliation. Retrying in 20 seconds.').pipe(
              Effect.as(true),
            )
          : Effect.succeed(false),
      schedule: Schedule.spaced('20 seconds'),
    }),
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
