import type { SimulatedSnapshotReference } from '../../market-data/streaming/simulation-service'
import type { StreamingVerifiedSnapshotReference } from '../../market-data/streaming/reference'
import { Cause, Context, Data, Effect, Option, Result, Schema } from 'effect'
import { isSqlError, type SqlError } from 'effect/sql/SqlError'

import type { CycleDecisionDocument } from '../../shadow-decision-contract'
import type { IsoDate } from '../../types'
import type { AutonomousCycle, CycleCompletionState, CycleDraft, CycleTerminalReason } from '../model'
import type { CycleStoreDecisionFailure } from './decision-contract'

export {
  attachCycleDecisionStoreEvidence,
  cycleDecisionStoreEvidence,
  type CycleDecisionStoreEvidence,
} from './decision-contract'

export interface CycleAcquireReceipt {
  readonly cycle: AutonomousCycle
  readonly created: boolean
}

export interface CycleMutationReceipt {
  readonly cycle: AutonomousCycle
  readonly changed: boolean
}

export interface CycleDecisionBindingEvidence {
  readonly simulatedSnapshotReferences?: readonly SimulatedSnapshotReference[]
  readonly streamingSnapshotReferences?: readonly StreamingVerifiedSnapshotReference[]
}

export enum DecisionEvidenceMismatch {
  Reconciliation = 'RECONCILIATION',
  DecisionMarketData = 'DECISION_MARKET_DATA',
  ExecutionMarketData = 'EXECUTION_MARKET_DATA',
  Jev = 'JEV',
  RiskContext = 'RISK_CONTEXT',
}

interface CycleAuthoritySlotScope {
  readonly qualificationRunId: string
  readonly accountId: string
}

export type CycleAuthoritySlot = CycleAuthoritySlotScope & { readonly executionSessionDate: IsoDate }

export interface CycleRecoveryScope {
  readonly qualificationRunId: string
  readonly accountId: string
}

export class CycleStoreError extends Data.TaggedError('CycleStoreError')<{
  readonly operation:
    | 'acquire'
    | 'activate'
    | 'bind-decision'
    | 'block'
    | 'finish'
    | 'read'
    | 'read-authority-slot'
    | 'read-decision-document'
    | 'read-oldest-unfinished'
    | 'read-unfinished'
  readonly failure: 'conflict' | 'decode' | 'entry-expired' | 'risk-expired' | 'invariant' | 'not-found' | 'query'
  readonly persistenceFailure?: 'connectivity' | 'constraint' | 'decode' | 'invariant' | 'query' | 'transaction'
  readonly message: string
  readonly cause?: unknown
}> {}

export interface ReadDecisionDocumentOptions {
  readonly includeStoreEvidence?: boolean | 'completion-only'
}

export interface CycleStoreShape {
  readonly acquire: (draft: CycleDraft, observedAt: string) => Effect.Effect<CycleAcquireReceipt, CycleStoreError>
  readonly read: (cycleId: string) => Effect.Effect<Option.Option<AutonomousCycle>, CycleStoreError>
  readonly readAuthoritySlot: (
    slot: CycleAuthoritySlot,
  ) => Effect.Effect<Option.Option<AutonomousCycle>, CycleStoreError>
  readonly readDecisionDocument: (
    cycleId: string,
    options?: ReadDecisionDocumentOptions,
  ) => Effect.Effect<Option.Option<CycleDecisionDocument>, CycleStoreError>
  readonly readOldestUnfinished: (
    scope: CycleRecoveryScope,
  ) => Effect.Effect<Option.Option<AutonomousCycle>, CycleStoreError>
  readonly readUnfinished?: (scope: CycleRecoveryScope) => Effect.Effect<readonly AutonomousCycle[], CycleStoreError>
  readonly activate: (cycleId: string, observedAt: string) => Effect.Effect<CycleMutationReceipt, CycleStoreError>
  readonly bindDecision: (
    cycleId: string,
    document: CycleDecisionDocument,
    observedAt: string,
    evidence?: CycleDecisionBindingEvidence,
  ) => Effect.Effect<CycleMutationReceipt, CycleStoreError>
  readonly finish: (
    cycleId: string,
    state: CycleCompletionState,
    observedAt: string,
  ) => Effect.Effect<CycleMutationReceipt, CycleStoreError>
  readonly block: (
    cycleId: string,
    reason: CycleTerminalReason,
    observedAt: string,
  ) => Effect.Effect<CycleMutationReceipt, CycleStoreError>
}

export class CycleStore extends Context.Service<CycleStore, CycleStoreShape>()(
  '@proompteng/bayn/cycle/store/CycleStore',
) {}

export type CycleStoreInternalError = CycleStoreError | Schema.SchemaError | SqlError

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const defaultPersistenceFailure = (
  failure: CycleStoreError['failure'],
): NonNullable<CycleStoreError['persistenceFailure']> => {
  switch (failure) {
    case 'conflict':
    case 'entry-expired':
    case 'risk-expired':
      return 'constraint'
    case 'decode':
      return 'decode'
    case 'query':
      return 'query'
    case 'invariant':
    case 'not-found':
      return 'invariant'
  }
}

export interface CycleStoreErrorInput {
  readonly operation: CycleStoreError['operation']
  readonly failure: CycleStoreError['failure']
  readonly message: string
  readonly cause?: unknown
  readonly persistenceFailure?: NonNullable<CycleStoreError['persistenceFailure']>
}

export const cycleStoreError = (input: CycleStoreErrorInput): CycleStoreError => {
  const { operation, failure, message, cause, persistenceFailure = defaultPersistenceFailure(failure) } = input
  return new CycleStoreError({
    operation,
    failure,
    persistenceFailure,
    message: cause === undefined ? message : `${message}: ${messageOf(cause)}`,
    cause,
  })
}

const EntryAdmissionViolation = Schema.Struct({
  code: Schema.Literal('23514'),
  constraint: Schema.Literal('autonomous_cycles_entry_admission_deadline'),
})

export const isEntryAdmissionViolation = (cause: unknown): boolean =>
  isSqlError(cause) && cause.reason._tag === 'ConstraintError' && Schema.is(EntryAdmissionViolation)(cause.reason.cause)

export const runCycleStore = <A, E, R>(
  operation: CycleStoreError['operation'],
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, CycleStoreError, R> =>
  effect.pipe(
    Effect.catchCause((failure) =>
      Effect.failCause(
        Cause.map(failure, (cause) => {
          if (cause instanceof CycleStoreError) return cause
          if (Schema.isSchemaError(cause)) {
            return cycleStoreError({
              operation,
              failure: 'decode',
              message: 'autonomous cycle contract decoding failed',
              cause,
            })
          }
          if (isSqlError(cause)) {
            if (operation === 'bind-decision' && isEntryAdmissionViolation(cause)) {
              return cycleStoreError({
                operation,
                failure: 'entry-expired',
                message: 'entry admission expired before its decision binding committed',
                cause,
              })
            }
            const failure =
              cause.reason._tag === 'ConstraintError' || cause.reason._tag === 'UniqueViolation' ? 'conflict' : 'query'
            const persistenceFailure = (() => {
              switch (cause.reason._tag) {
                case 'AuthenticationError':
                case 'AuthorizationError':
                case 'ConnectionError':
                case 'UnknownError':
                  return 'connectivity'
                case 'ConstraintError':
                case 'UniqueViolation':
                  return 'constraint'
                case 'DeadlockError':
                case 'LockTimeoutError':
                case 'SerializationError':
                case 'StatementTimeoutError':
                  return 'transaction'
                case 'SqlSyntaxError':
                  return 'query'
              }
            })()
            return cycleStoreError({
              operation,
              failure,
              message: 'autonomous cycle PostgreSQL operation failed',
              cause,
              persistenceFailure,
            })
          }
          return cycleStoreError({
            operation,
            failure: 'invariant',
            message: 'autonomous cycle operation failed unexpectedly',
            cause,
          })
        }),
      ),
    ),
  )

export const failCycleStore = (
  operation: CycleStoreError['operation'],
  failure: CycleStoreError['failure'],
  message: string,
): Effect.Effect<never, CycleStoreError> => Effect.fail(cycleStoreError({ operation, failure, message }))

export const liftCycleDecision = <A>(
  operation: CycleStoreError['operation'],
  decision: Result.Result<A, CycleStoreDecisionFailure>,
): Effect.Effect<A, CycleStoreError> =>
  Effect.fromResult(decision).pipe(
    Effect.mapError(({ failure, message }) => cycleStoreError({ operation, failure, message })),
  )

export const exactlyOneCycle = (
  operation: CycleStoreError['operation'],
  rows: readonly AutonomousCycle[],
): Effect.Effect<AutonomousCycle, CycleStoreError> => {
  const cycle = rows[0]
  if (rows.length !== 1 || cycle === undefined) {
    return failCycleStore(
      operation,
      rows.length === 0 ? 'not-found' : 'invariant',
      'autonomous cycle was not found exactly once',
    )
  }
  return Effect.succeed(cycle)
}
