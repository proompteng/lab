import { PgClient } from '@effect/sql-pg'
import { Cause, Context, Data, Effect, Exit, Layer, Option, Schema, Semaphore } from 'effect'
import type { Connection } from 'effect/sql/SqlConnection'
import { getNextSnapshot, initialTransition, setup } from 'xstate'
import { withObservedStage } from '../telemetry'

type WriterFenceTransactionEvent =
  | { readonly type: 'PERMIT_ACQUIRED' }
  | { readonly type: 'CONNECTION_RESERVED' }
  | { readonly type: 'BEGAN' }
  | { readonly type: 'BEGIN_INTERRUPTED' }
  | { readonly type: 'BEGIN_FAILED' }
  | { readonly type: 'LOCK_ACQUIRED' }
  | { readonly type: 'FINALIZE' }
  | { readonly type: 'COMMIT' }
  | { readonly type: 'FAILED' }
  | { readonly type: 'DONE' }

export const writerFenceTransactionMachine = setup({
  types: { events: {} as WriterFenceTransactionEvent },
}).createMachine({
  id: 'writerFenceTransaction',
  initial: 'AcquiringPermit',
  states: {
    AcquiringPermit: {
      on: {
        PERMIT_ACQUIRED: 'ReservingConnection',
        FAILED: 'Closed',
      },
    },
    ReservingConnection: {
      on: {
        CONNECTION_RESERVED: 'Beginning',
        FAILED: 'Closed',
      },
    },
    Beginning: {
      on: {
        BEGAN: 'AcquiringAdvisoryLock',
        BEGIN_INTERRUPTED: 'RollingBack',
        BEGIN_FAILED: 'Closed',
      },
    },
    AcquiringAdvisoryLock: {
      on: {
        LOCK_ACQUIRED: 'Executing',
        FAILED: 'RollingBack',
      },
    },
    Executing: {
      on: {
        FINALIZE: 'SavepointFinalizing',
        COMMIT: 'Committing',
        FAILED: 'RollingBack',
      },
    },
    SavepointFinalizing: {
      on: {
        COMMIT: 'Committing',
        FAILED: 'RollingBack',
      },
    },
    Committing: {
      on: {
        DONE: 'Closed',
      },
    },
    RollingBack: {
      on: {
        DONE: 'Closed',
      },
    },
    Closed: { type: 'final' },
  },
})

const LOCK_NAMESPACE = 1_111_578_958 // ASCII "BAYN"
const WRITER_LEASE = 1

const AcquireRows = Schema.Tuple([Schema.Tuple([Schema.Boolean])])
const HeldRows = Schema.Tuple([Schema.Tuple([Schema.Boolean])])

export class WriterFenceError extends Data.TaggedError('WriterFenceError')<{
  readonly failure: 'busy' | 'decode' | 'unavailable'
  readonly operation: 'acquire' | 'check' | 'transaction'
  readonly message: string
  readonly cause?: unknown
}> {}

export interface WriterFenceService {
  readonly check: Effect.Effect<void, WriterFenceError>
  readonly transaction: WriterFenceTransaction
}

export type WriterFenceTransaction = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  /** An owned optional finalizer: failures roll back to its savepoint, commit preparation, then surface the cause. */
  finalize?: (prepared: A) => Effect.Effect<A, E, R> | undefined,
) => Effect.Effect<A, E | WriterFenceError, R>

export class WriterFence extends Context.Service<WriterFence, WriterFenceService>()(
  '@proompteng/bayn/execution/writer-fence/WriterFence',
) {}

export const acquireExecutionWriterFence = (sql: PgClient.PgClient) =>
  sql`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE},${WRITER_LEASE})`.pipe(Effect.asVoid)

/**
 * Explicitly crosses the WriterFence interpreter boundary for callers that do not already hold the service value.
 */
export const withWriterFence = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | WriterFenceError, R | WriterFence> =>
  Effect.flatMap(WriterFence, (fence) => fence.transaction(effect))

/** Retry only after complete rollback, before any work or finalization could have run. */
export const retryWriterAcquisition = <A, E, R, F>(
  fence: WriterFenceService,
  work: Effect.Effect<A, E, R>,
  options: {
    readonly stage: string
    readonly acquisitionDelaysMs?: readonly number[]
    readonly mapFenceError: (error: WriterFenceError, contended: boolean) => F
    readonly finalize?: (prepared: A) => Effect.Effect<A, E, R> | undefined
  },
) => {
  const delays = options.acquisitionDelaysMs ?? [50]
  const attempt = (index: number): Effect.Effect<A, E | F, R> =>
    Effect.suspend(() => {
      let entered = false
      const guarded = Effect.suspend(() => {
        entered = true
        return work
      })
      return fence.transaction(guarded, options.finalize).pipe(
        Effect.catchCause((cause) => {
          const [reason] = cause.reasons
          const contended =
            !entered &&
            cause.reasons.length === 1 &&
            reason !== undefined &&
            Cause.isFailReason(reason) &&
            reason.error instanceof WriterFenceError &&
            reason.error.failure === 'busy' &&
            reason.error.operation === 'transaction'
          const delay = delays[index]
          if (contended && delay !== undefined)
            return Effect.sleep(delay).pipe(
              withObservedStage(options.stage, { dependency: 'postgresql' }),
              Effect.andThen(attempt(index + 1)),
            )
          return Effect.failCause(
            Cause.map(cause, (error: E | WriterFenceError): E | F =>
              error instanceof WriterFenceError ? options.mapFenceError(error, contended) : error,
            ),
          )
        }),
      )
    })
  return attempt(0)
}

// Retry the database boundary only. A cancellation request and a broker read
// must never be repeated when persisting their receipts loses the lease.
export const protectionWrite = <A, E, R>(
  fence: WriterFenceService,
  work: Effect.Effect<A, E, R>,
  phase: 'Prepare' | 'PersistReceipt' = 'Prepare',
) =>
  retryWriterAcquisition(fence, work, {
    stage: 'bayn.execution.protection-contention-backoff',
    // A broker acknowledgement is already in hand. Allow up to two seconds of backoff for its durable write.
    ...(phase === 'PersistReceipt' ? { acquisitionDelaysMs: [50, 100, 200, 400, 800, 450] } : {}),
    mapFenceError: (error) => error,
  })

const unavailable = (operation: 'acquire' | 'check' | 'transaction', cause: unknown) =>
  new WriterFenceError({
    failure: 'unavailable',
    operation,
    message: `PostgreSQL writer fence ${operation} failed`,
    cause,
  })

const decodeFailure = (operation: 'acquire' | 'check' | 'transaction', cause: unknown) =>
  new WriterFenceError({
    failure: 'decode',
    operation,
    message: `PostgreSQL writer fence ${operation} returned an invalid result`,
    cause,
  })

const acquire = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const transactionPermit = yield* Semaphore.make(1)
  let ownedTransaction: readonly [Connection, number] | undefined
  const acquireTransactionLease = (connection: Connection, operation: 'check' | 'transaction') =>
    Effect.gen(function* () {
      const rows = yield* connection
        .executeValues('SELECT pg_try_advisory_xact_lock($1::integer, $2::integer)', [LOCK_NAMESPACE, WRITER_LEASE])
        .pipe(Effect.mapError((cause) => unavailable(operation, cause)))
      const [[acquired]] = yield* Schema.decodeUnknownEffect(AcquireRows)(rows).pipe(
        Effect.mapError((cause) => decodeFailure(operation, cause)),
      )
      if (!acquired) {
        return yield* new WriterFenceError({
          failure: 'busy',
          operation,
          message: 'another PostgreSQL transaction owns the execution writer fence',
        })
      }
    }).pipe(withObservedStage('bayn.postgres.writer-lease.acquire', { dependency: 'postgresql', operation }))

  const checkHeld = (connection: Connection, operation: 'check' | 'transaction') =>
    Effect.gen(function* () {
      const heldRows = yield* connection
        .executeValues(
          `SELECT EXISTS (
          SELECT 1
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND pid = pg_backend_pid()
            AND classid = $1::integer::oid
            AND objid = $2::integer::oid
            AND objsubid = 2
            AND mode = 'ExclusiveLock'
            AND granted
        )`,
          [LOCK_NAMESPACE, WRITER_LEASE],
        )
        .pipe(Effect.mapError((cause) => unavailable(operation, cause)))
      const [[held]] = yield* Schema.decodeUnknownEffect(HeldRows)(heldRows).pipe(
        Effect.mapError((cause) => decodeFailure(operation, cause)),
      )
      if (!held) {
        return yield* new WriterFenceError({
          failure: 'unavailable',
          operation,
          message: 'PostgreSQL execution writer fence is no longer held',
        })
      }
    }).pipe(withObservedStage('bayn.postgres.writer-lease.check', { dependency: 'postgresql', operation }))

  const runTransaction = <A, E, R>(
    operation: 'check' | 'transaction',
    effect: Effect.Effect<A, E, R>,
    finalize?: (prepared: A) => Effect.Effect<A, E, R> | undefined,
  ): Effect.Effect<A, E | WriterFenceError, R> =>
    Effect.suspend(() => {
      let state = initialTransition(writerFenceTransactionMachine)[0]
      const transition = (event: WriterFenceTransactionEvent) => {
        state = getNextSnapshot(writerFenceTransactionMachine, state, event)
      }
      return transactionPermit
        .withPermit(
          Effect.scoped(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                transition({ type: 'PERMIT_ACQUIRED' })
                const reserved = yield* Effect.exit(
                  restore(
                    sql.reserve.pipe(
                      Effect.mapError((cause) => unavailable('acquire', cause)),
                      withObservedStage('bayn.postgres.connection-acquire', { dependency: 'postgresql' }),
                    ),
                  ),
                )
                if (Exit.isFailure(reserved)) {
                  transition({ type: 'FAILED' })
                  return yield* Effect.failCause(reserved.cause)
                }
                const connection = reserved.value
                transition({ type: 'CONNECTION_RESERVED' })
                const transaction = [connection, 0] as const
                const transactionSemaphore = Semaphore.makeUnsafe(1)
                const inTransaction = <B, E3, R3>(work: Effect.Effect<B, E3, R3>) =>
                  work.pipe(
                    Effect.provideService(sql.transactionService, transaction),
                    Effect.provideService(sql.transactionSemaphoreService, transactionSemaphore),
                  )
                const beginExit = yield* Effect.exit(
                  restore(
                    connection.executeUnprepared('BEGIN', [], undefined).pipe(
                      Effect.mapError((cause) => unavailable('transaction', cause)),
                      withObservedStage('bayn.postgres.begin', { dependency: 'postgresql' }),
                    ),
                  ),
                )
                let exit: Exit.Exit<A, E | WriterFenceError>
                if (Exit.isFailure(beginExit)) {
                  exit = Exit.failCause(beginExit.cause)
                  // BEGIN can succeed on the server before an interrupted acknowledgment returns; roll back interrupted startup only.
                  transition({ type: Cause.hasInterrupts(beginExit.cause) ? 'BEGIN_INTERRUPTED' : 'BEGIN_FAILED' })
                } else {
                  transition({ type: 'BEGAN' })
                  const lockExit = yield* Effect.exit(
                    restore(
                      acquireTransactionLease(connection, operation).pipe(
                        Effect.andThen(checkHeld(connection, operation)),
                      ),
                    ),
                  )
                  if (Exit.isFailure(lockExit)) {
                    exit = Exit.failCause(lockExit.cause)
                    transition({ type: 'FAILED' })
                  } else {
                    transition({ type: 'LOCK_ACQUIRED' })
                    ownedTransaction = transaction
                    exit = yield* Effect.exit(restore(inTransaction(effect)))
                    if (Exit.isSuccess(exit) && finalize !== undefined) {
                      const prepared = exit.value
                      const selected = yield* Effect.exit(Effect.sync(() => finalize(prepared)))
                      if (Exit.isFailure(selected)) {
                        exit = Exit.failCause(selected.cause)
                        transition({ type: 'COMMIT' })
                      } else if (selected.value !== undefined) {
                        transition({ type: 'FINALIZE' })
                        const savepoint = yield* Effect.exit(
                          connection
                            .executeUnprepared('SAVEPOINT bayn_finalization', [], undefined)
                            .pipe(Effect.mapError((cause) => unavailable('transaction', cause))),
                        )
                        if (Exit.isFailure(savepoint)) {
                          exit = Exit.failCause(savepoint.cause)
                          transition({ type: 'FAILED' })
                        } else {
                          // The transaction owner captures cancellation before restoring interruptibility again.
                          // A failed finalizer rolls back only its writes; the prepared evidence still commits.
                          exit = yield* Effect.exit(restore(inTransaction(selected.value)))
                          const restored = yield* Effect.exit(
                            (Exit.isFailure(exit)
                              ? connection.executeUnprepared('ROLLBACK TO SAVEPOINT bayn_finalization', [], undefined)
                              : Effect.void
                            ).pipe(
                              Effect.andThen(
                                connection.executeUnprepared('RELEASE SAVEPOINT bayn_finalization', [], undefined),
                              ),
                              Effect.mapError((cause) => unavailable('transaction', cause)),
                            ),
                          )
                          if (Exit.isFailure(restored)) {
                            exit = Exit.failCause(
                              Exit.isFailure(exit) ? Cause.combine(exit.cause, restored.cause) : restored.cause,
                            )
                            transition({ type: 'FAILED' })
                          } else {
                            transition({ type: 'COMMIT' })
                          }
                        }
                      } else {
                        transition({ type: 'COMMIT' })
                      }
                    } else if (Exit.isSuccess(exit)) {
                      transition({ type: 'COMMIT' })
                    } else {
                      transition({ type: 'FAILED' })
                    }
                  }
                }
                ownedTransaction = undefined
                if (state.matches('Committing') || state.matches('RollingBack')) {
                  const commit = state.matches('Committing')
                  const finalized = yield* Effect.exit(
                    connection.executeUnprepared(commit ? 'COMMIT' : 'ROLLBACK', [], undefined).pipe(
                      Effect.mapError((cause) => unavailable('transaction', cause)),
                      withObservedStage(commit ? 'bayn.postgres.commit' : 'bayn.postgres.rollback', {
                        dependency: 'postgresql',
                      }),
                    ),
                  )
                  transition({ type: 'DONE' })
                  if (Exit.isFailure(finalized)) {
                    return yield* Effect.failCause(
                      Exit.isFailure(exit) ? Cause.combine(exit.cause, finalized.cause) : finalized.cause,
                    )
                  }
                }
                return yield* exit
              }),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  ownedTransaction = undefined
                }),
              ),
            ),
          ),
        )
        .pipe(
          withObservedStage('bayn.postgres.writer-fence', { dependency: 'postgresql' }),
          Effect.annotateLogs({ operation }),
        )
    })

  const check = runTransaction('check', Effect.void)
  const transaction: WriterFenceTransaction = (effect, finalize) =>
    Effect.serviceOption(sql.transactionService).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => runTransaction('transaction', effect, finalize),
          onSome: (current) => {
            if (finalize !== undefined)
              return Effect.fail(
                new WriterFenceError({
                  failure: 'unavailable',
                  operation: 'transaction',
                  message: 'Prepared finalization requires an independently owned writer transaction',
                }),
              )
            // A transaction lock survives all nested work. Only the exact scope installed after
            // checkHeld can reuse that proof; a foreign outer SQL transaction must fail closed to
            // prevent double-connection advisory lock deadlocks.
            if (current === ownedTransaction) return effect
            return current[0] === ownedTransaction?.[0]
              ? checkHeld(current[0], 'transaction').pipe(Effect.andThen(effect))
              : Effect.fail(
                  new WriterFenceError({
                    failure: 'unavailable',
                    operation: 'transaction',
                    message: 'Foreign ambient SQL transaction cannot nest an execution writer fence transaction',
                  }),
                )
          },
        }),
      ),
    )

  return { check, transaction } satisfies WriterFenceService
})

export const WriterFenceLive = Layer.effect(WriterFence, acquire)
