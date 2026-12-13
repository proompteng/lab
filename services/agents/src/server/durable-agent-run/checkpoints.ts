import { type Selectable, sql } from 'kysely'

import {
  agentRunIdentitySchema,
  assertDistinctOperationIdAndInputDigest,
  AttemptNotActiveError,
  attemptNumberSchema,
  boundedActorSchema,
  boundedErrorCodeSchema,
  boundedErrorSummarySchema,
  boundedReasonSchema,
  CheckpointNotFoundError,
  CheckpointValidationError,
  CheckpointVersionConflictError,
  COMMIT_SHA_RE,
  CursorRegressionError,
  DURABLE_CHECKPOINT_CONTRACT_VERSION,
  durableCheckpointStateSchema,
  durableOperationRecordSchema,
  durableRunCheckpointSchema,
  evaluateOperationReplayPolicy,
  fencedWriterScopeSchema,
  IdentityMismatchError,
  initialSteeringCursor,
  initialTurnCursor,
  InvalidStateTransitionError,
  isTerminalRunStatus,
  kubeUidSchema,
  MAX_ARTIFACT_REFS_PER_CHECKPOINT,
  opaqueHandleSchema,
  opaqueResultRefSchema,
  operationEffectClassSchema,
  operationIdSchema,
  operationKindSchema,
  OperationKeyConflictError,
  OperationNotFoundError,
  OperationUnknownOutcomeError,
  providerCapabilitiesSchema,
  RunCancellingError,
  sha256HexSchema,
  StaleAttemptError,
  steeringCursorSchema,
  TerminalStateConflictError,
  terminalRunStatusSchema,
  turnCursorSchema,
  versionNumberSchema,
  type AgentRunIdentity,
  type DurableCheckpointState,
  type DurableOperationRecord,
  type DurableRunCheckpoint,
  type FencedWriterScope,
  type OpaqueResultRef,
  type OpaqueResultRefInput,
  type OperationEffectClass,
  type OperationKind,
  type OperationReplayAction,
  type OperationStatus,
  type ProviderCapabilities,
  type SteeringCursor,
  type TerminalRunStatus,
  type TurnCursor,
} from '../../durable-execution/contract'
import type { AgentRunDurableCheckpoints, AgentRunDurableOperations, Db } from '../db'
import { ensureMigrations } from '../kysely-migrations'

type CheckpointRow = Selectable<AgentRunDurableCheckpoints>
type OperationRow = Selectable<AgentRunDurableOperations>

export type DurableCheckpointStoreOptions = {
  /**
   * Run registered Kysely migrations before store queries.
   * Defaults to true in production; isolated schema tests can set false when applying the migration explicitly.
   */
  runMigrations?: boolean
  now?: () => Date
}

export type OpenOrResumeAttemptInput = {
  identity: AgentRunIdentity
  attempt: number
  attemptOwnerId?: string | null
  invocationId?: string | null
  capabilities: ProviderCapabilities
  expectedAttempt?: number
  workspaceCommitSha?: string | null
}

export type OpenOrResumeAttemptResult = {
  created: boolean
  fencedPreviousAttempt: boolean
  replayed: boolean
  fencedUnknownOperations: number
  checkpoint: DurableRunCheckpoint
}

export type SaveCheckpointInput = {
  scope: FencedWriterScope
  expectedVersion: number
  attemptOwnerId?: string | null
  status?: 'running' | 'paused'
  turn?: Partial<TurnCursor>
  steering?: Partial<SteeringCursor>
  artifactRefs?: OpaqueResultRefInput[]
  workspaceCommitSha?: string | null
}

export type RequestCancellationInput = {
  identity: AgentRunIdentity
  expectedVersion?: number
  operationId?: string | null
  requestedBy?: string | null
  reason?: string | null
}

export type RequestCancellationResult = {
  checkpoint: DurableRunCheckpoint
  applied: boolean
  alreadyTerminal: boolean
  alreadyCancelling: boolean
}

export type CommitTerminalInput = {
  identity: AgentRunIdentity
  attempt: number
  controllerFinalize?: boolean
  attemptOwnerId?: string | null
  expectedVersion?: number
  status: TerminalRunStatus
  operationId?: string | null
  reason?: string | null
  errorCode?: string | null
  resultRef?: OpaqueResultRefInput | null
  cleanupVerified?: boolean
  processesStopped?: boolean
  turn?: Partial<TurnCursor>
  steering?: Partial<SteeringCursor>
  artifactRefs?: OpaqueResultRefInput[]
  workspaceCommitSha?: string | null
}

export type CommitTerminalResult = {
  checkpoint: DurableRunCheckpoint
  replayed: boolean
}

export type ReserveOperationInput = {
  scope: FencedWriterScope
  attemptOwnerId?: string | null
  operationId: string
  inputDigest: string
  kind: OperationKind
  effectClass: OperationEffectClass
  resumable?: boolean
}

export type ReserveOperationResult = {
  created: boolean
  operation: DurableOperationRecord
  action: OperationReplayAction
}

export type StartOperationInput = {
  scope: FencedWriterScope
  attemptOwnerId?: string | null
  operationId: string
  inputDigest: string
  expectedVersion: number
}

export type CompleteOperationInput = {
  scope: FencedWriterScope
  attemptOwnerId?: string | null
  operationId: string
  inputDigest: string
  expectedVersion: number
  resultRef?: OpaqueResultRefInput | null
}

export type CompleteOperationResult = {
  operation: DurableOperationRecord
  replayed: boolean
}

export type MarkOperationUnknownInput = {
  scope: FencedWriterScope
  attemptOwnerId?: string | null
  operationId: string
  expectedVersion: number
  errorCode: string
  errorSummary?: string | null
}

export type MarkOperationUnknownResult = {
  operation: DurableOperationRecord
  replayed: boolean
}

export type FailOperationInput = {
  scope: FencedWriterScope
  attemptOwnerId?: string | null
  operationId: string
  expectedVersion: number
  outcomeCertainty: 'confirmed_not_applied' | 'unknown'
  retryable: boolean
  errorCode: string
  errorSummary?: string | null
}

export type OperationReconciliationResolution =
  | { outcome: 'confirmed_succeeded'; resultRef?: OpaqueResultRefInput | null }
  | {
      outcome: 'confirmed_not_applied'
      retryable: boolean
      errorCode?: string | null
      errorSummary?: string | null
    }
  | { outcome: 'confirmed_cancelled'; reason?: string | null }

export type ReconcileOperationInput = {
  scope: FencedWriterScope
  attemptOwnerId?: string | null
  operationId: string
  inputDigest: string
  expectedVersion: number
  resolution: OperationReconciliationResolution
}

export type ReconcileOperationResult = {
  operation: DurableOperationRecord
  replayed: boolean
}

export type CancelOperationInput = {
  scope: FencedWriterScope
  attemptOwnerId?: string | null
  operationId: string
  expectedVersion: number
  reason?: string | null
}

export type CancelOperationResult = {
  operation: DurableOperationRecord
  replayed: boolean
}

export type ListOperationsOptions = {
  status?: OperationStatus
  limit?: number
}

export type DurableCheckpointStore = {
  openOrResumeAttempt: (input: OpenOrResumeAttemptInput) => Promise<OpenOrResumeAttemptResult>
  getCheckpoint: (agentRunUid: string) => Promise<DurableRunCheckpoint | null>
  getVerifiedCheckpoint: (identity: AgentRunIdentity) => Promise<DurableRunCheckpoint | null>
  saveCheckpoint: (input: SaveCheckpointInput) => Promise<DurableRunCheckpoint>
  requestCancellation: (input: RequestCancellationInput) => Promise<RequestCancellationResult>
  commitTerminal: (input: CommitTerminalInput) => Promise<CommitTerminalResult>
  reserveOperation: (input: ReserveOperationInput) => Promise<ReserveOperationResult>
  startOperation: (input: StartOperationInput) => Promise<DurableOperationRecord>
  completeOperation: (input: CompleteOperationInput) => Promise<CompleteOperationResult>
  markOperationUnknown: (input: MarkOperationUnknownInput) => Promise<MarkOperationUnknownResult>
  failOperation: (input: FailOperationInput) => Promise<DurableOperationRecord>
  reconcileOperation: (input: ReconcileOperationInput) => Promise<ReconcileOperationResult>
  cancelOperation: (input: CancelOperationInput) => Promise<CancelOperationResult>
  getOperation: (identity: AgentRunIdentity, operationId: string) => Promise<DurableOperationRecord | null>
  listOperations: (identity: AgentRunIdentity, options?: ListOperationsOptions) => Promise<DurableOperationRecord[]>
}

const DEFAULT_LIST_LIMIT = 100
const MAX_LIST_LIMIT = 500
const ATTEMPT_FENCED_ERROR_CODE = 'ATTEMPT_FENCED_IN_FLIGHT'
const ATTEMPT_FENCED_ERROR_SUMMARY = 'Previous attempt was fenced while write operation remained in flight'

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString()

const toSafeNonNegativeInt = (value: string | number, label: string): number => {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new CheckpointValidationError(`Invalid non-negative integer for ${label}`)
  }
  return numeric
}

const jsonbParam = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

const parseOrThrowValidation = <T>(
  schema: {
    safeParse: (
      value: unknown,
    ) =>
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ message?: string; path?: ReadonlyArray<PropertyKey> }> } }
  },
  value: unknown,
  label: string,
): T => {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path?.length ? `${issue.path.map(String).join('.')}: ` : ''
    throw new CheckpointValidationError(`${label}: ${path}${issue?.message ?? 'invalid value'}`)
  }
  return parsed.data
}

const parseOptionalNullable = <T>(
  schema: {
    safeParse: (
      value: unknown,
    ) =>
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ message?: string; path?: ReadonlyArray<PropertyKey> }> } }
  },
  value: unknown,
  label: string,
): T | null => {
  if (value === undefined || value === null) return null
  return parseOrThrowValidation(schema, value, label)
}

const parseWorkspaceCommitSha = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null) return null
  if (!COMMIT_SHA_RE.test(value)) {
    throw new CheckpointValidationError('workspaceCommitSha must be a 40-64 character lowercase hex SHA')
  }
  return value
}

const parseResultRef = (value: OpaqueResultRefInput | null | undefined): OpaqueResultRef | null => {
  if (value === undefined || value === null) return null
  return parseOrThrowValidation(opaqueResultRefSchema, value, 'resultRef')
}

const parseArtifactRefs = (refs: OpaqueResultRefInput[] | undefined): OpaqueResultRef[] | undefined => {
  if (refs === undefined) return undefined
  if (refs.length > MAX_ARTIFACT_REFS_PER_CHECKPOINT) {
    throw new CheckpointValidationError(`artifactRefs exceeds max of ${MAX_ARTIFACT_REFS_PER_CHECKPOINT} entries`)
  }
  return refs.map((entry, index) => parseOrThrowValidation(opaqueResultRefSchema, entry, `artifactRefs[${index}]`))
}

const toCheckpoint = (row: CheckpointRow): DurableRunCheckpoint => {
  const state = durableCheckpointStateSchema.parse(row.state)
  const steeringObserved = toSafeNonNegativeInt(row.steering_last_observed_seq, 'steering_last_observed_seq')
  const steeringAcked = toSafeNonNegativeInt(row.steering_last_acked_seq, 'steering_last_acked_seq')
  const steeringGate = toSafeNonNegativeInt(row.steering_gate_seq, 'steering_gate_seq')

  return durableRunCheckpointSchema.parse({
    contractVersion: state.contractVersion,
    identity: {
      agentRunUid: row.agent_run_uid,
      namespace: row.agent_run_namespace,
      name: row.agent_run_name,
      specHash: row.spec_hash,
      workspaceUid: row.workspace_uid,
    },
    invocationId: row.invocation_id,
    currentAttempt: row.current_attempt,
    attemptOwnerId: row.attempt_owner_id,
    version: row.version,
    status: row.status,
    turn: {
      ...state.turn,
      turnIndex: row.turn_index,
      completedTurns: row.completed_turns,
    },
    steering: {
      ...state.steering,
      lastObservedSeq: steeringObserved,
      lastAckedSeq: steeringAcked,
      gateSeq: steeringGate,
      paused: row.steering_paused,
    },
    capabilities: state.capabilities,
    artifactRefs: state.artifactRefs,
    workspaceCommitSha: state.workspaceCommitSha,
    cancellation: state.cancellation,
    terminal: state.terminal,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  })
}

const toOperation = (row: OperationRow): DurableOperationRecord =>
  durableOperationRecordSchema.parse({
    agentRunUid: row.agent_run_uid,
    operationId: row.operation_id,
    inputDigest: row.input_digest,
    kind: row.kind,
    effectClass: row.effect_class,
    resumable: row.resumable,
    status: row.status,
    outcomeCertainty: row.outcome_certainty,
    version: row.version,
    createdAttempt: row.created_attempt,
    fencedAttempt: row.fenced_attempt,
    dispatchCount: row.dispatch_count,
    resultRef: row.result_ref ? opaqueResultRefSchema.parse(row.result_ref) : null,
    errorCode: row.error_code,
    errorSummary: row.error_summary,
    retryable: row.retryable,
    createdAt: toIso(row.created_at),
    startedAt: row.started_at ? toIso(row.started_at) : null,
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    updatedAt: toIso(row.updated_at),
  })

const assertRowIdentity = (
  row: CheckpointRow,
  identity: AgentRunIdentity,
  extras?: {
    invocationId?: string | null
    capabilities?: ProviderCapabilities
  },
): void => {
  const mismatched: string[] = []
  if (row.agent_run_uid !== identity.agentRunUid) mismatched.push('agentRunUid')
  if (row.agent_run_namespace !== identity.namespace) mismatched.push('namespace')
  if (row.agent_run_name !== identity.name) mismatched.push('name')
  if (row.spec_hash !== identity.specHash) mismatched.push('specHash')
  if (row.workspace_uid !== identity.workspaceUid) mismatched.push('workspaceUid')
  if (extras?.invocationId && row.invocation_id !== null && row.invocation_id !== extras.invocationId) {
    mismatched.push('invocationId')
  }
  if (extras?.capabilities) {
    if (row.provider !== extras.capabilities.provider) mismatched.push('provider')
    if (row.adapter !== extras.capabilities.adapter) mismatched.push('adapter')
  }
  if (mismatched.length > 0) {
    throw new IdentityMismatchError(mismatched)
  }
}

const assertActiveAttempt = (row: CheckpointRow, attempt: number, attemptOwnerId?: string | null): void => {
  if (attempt < row.current_attempt) {
    throw new StaleAttemptError(attempt, row.current_attempt)
  }
  if (attempt > row.current_attempt) {
    throw new AttemptNotActiveError(attempt, row.current_attempt)
  }
  if (attemptOwnerId !== undefined && (row.attempt_owner_id ?? null) !== (attemptOwnerId ?? null)) {
    throw new StaleAttemptError(
      attempt,
      row.current_attempt,
      `Attempt ${attempt} owner mismatch against active fenced writer`,
    )
  }
}

const mergeTurnCursor = (previous: TurnCursor, patch: Partial<TurnCursor> | undefined): TurnCursor => {
  if (!patch) return previous
  const merged = parseOrThrowValidation(turnCursorSchema, { ...previous, ...patch }, 'turn')
  if (merged.turnIndex < previous.turnIndex) {
    throw new CursorRegressionError('turn.turnIndex', previous.turnIndex, merged.turnIndex)
  }
  if (merged.completedTurns < previous.completedTurns) {
    throw new CursorRegressionError('turn.completedTurns', previous.completedTurns, merged.completedTurns)
  }
  return merged
}

const mergeSteeringCursor = (previous: SteeringCursor, patch: Partial<SteeringCursor> | undefined): SteeringCursor => {
  if (!patch) return previous
  const merged = parseOrThrowValidation(steeringCursorSchema, { ...previous, ...patch }, 'steering')
  if (merged.lastObservedSeq < previous.lastObservedSeq) {
    throw new CursorRegressionError('steering.lastObservedSeq', previous.lastObservedSeq, merged.lastObservedSeq)
  }
  if (merged.lastAckedSeq < previous.lastAckedSeq) {
    throw new CursorRegressionError('steering.lastAckedSeq', previous.lastAckedSeq, merged.lastAckedSeq)
  }
  if (merged.gateSeq < previous.gateSeq) {
    throw new CursorRegressionError('steering.gateSeq', previous.gateSeq, merged.gateSeq)
  }
  return merged
}

const resultRefsMatch = (left: OpaqueResultRef | null, right: OpaqueResultRef | null): boolean => {
  if (left === null && right === null) return true
  if (left === null || right === null) return false
  return (
    left.kind === right.kind &&
    left.ref === right.ref &&
    left.sha256 === right.sha256 &&
    left.bytes === right.bytes &&
    (left.contentType ?? null) === (right.contentType ?? null) &&
    left.accessControl === right.accessControl
  )
}

export const createDurableCheckpointStore = (
  db: Db,
  options: DurableCheckpointStoreOptions = {},
): DurableCheckpointStore => {
  const shouldMigrate = options.runMigrations ?? true
  const now = options.now ?? (() => new Date())

  const prepare = async () => {
    if (shouldMigrate) {
      await ensureMigrations(db)
    }
  }

  const lockVerifiedCheckpoint = async (
    executor: Db,
    identity: AgentRunIdentity,
  ): Promise<{ row: CheckpointRow; checkpoint: DurableRunCheckpoint }> => {
    const row = await executor
      .selectFrom('agent_run_durable_checkpoints')
      .selectAll()
      .where('agent_run_uid', '=', identity.agentRunUid)
      .forUpdate()
      .executeTakeFirst()
    if (!row) throw new CheckpointNotFoundError(identity.agentRunUid)
    assertRowIdentity(row, identity)
    return { row, checkpoint: toCheckpoint(row) }
  }

  const lockVerifiedScope = async (
    executor: Db,
    rawScope: FencedWriterScope,
    rawOwnerId?: string | null,
  ): Promise<{ scope: FencedWriterScope; row: CheckpointRow; checkpoint: DurableRunCheckpoint }> => {
    const scope = parseOrThrowValidation(fencedWriterScopeSchema, rawScope, 'scope')
    const ownerId =
      rawOwnerId === undefined ? undefined : parseOptionalNullable(opaqueHandleSchema, rawOwnerId, 'attemptOwnerId')
    const { row, checkpoint } = await lockVerifiedCheckpoint(executor, {
      agentRunUid: scope.agentRunUid,
      namespace: scope.namespace,
      name: scope.name,
      specHash: scope.specHash,
      workspaceUid: scope.workspaceUid,
    })
    assertActiveAttempt(row, scope.attempt, ownerId)
    return { scope, row, checkpoint }
  }

  return {
    openOrResumeAttempt: async (input) => {
      const identity = parseOrThrowValidation(agentRunIdentitySchema, input.identity, 'identity')
      const attempt = parseOrThrowValidation(attemptNumberSchema, input.attempt, 'attempt')
      const attemptOwnerId = parseOptionalNullable(opaqueHandleSchema, input.attemptOwnerId, 'attemptOwnerId')
      const invocationId = parseOptionalNullable(opaqueHandleSchema, input.invocationId, 'invocationId')
      const capabilities = parseOrThrowValidation(providerCapabilitiesSchema, input.capabilities, 'capabilities')
      const workspaceCommitSha = parseWorkspaceCommitSha(input.workspaceCommitSha)
      if (
        input.expectedAttempt !== undefined &&
        (!Number.isSafeInteger(input.expectedAttempt) || input.expectedAttempt < 0)
      ) {
        throw new CheckpointValidationError('expectedAttempt must be a non-negative safe integer')
      }

      await prepare()

      return db.transaction().execute(async (trx) => {
        const timestamp = now()
        if (attempt === 1 && (input.expectedAttempt === undefined || input.expectedAttempt === 0)) {
          const initialState: DurableCheckpointState = durableCheckpointStateSchema.parse({
            contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
            turn: initialTurnCursor(),
            steering: initialSteeringCursor(),
            capabilities,
            artifactRefs: [],
            workspaceCommitSha,
            cancellation: null,
            terminal: null,
          })

          const inserted = await trx
            .insertInto('agent_run_durable_checkpoints')
            .values({
              agent_run_uid: identity.agentRunUid,
              agent_run_namespace: identity.namespace,
              agent_run_name: identity.name,
              spec_hash: identity.specHash,
              workspace_uid: identity.workspaceUid,
              invocation_id: invocationId,
              provider: capabilities.provider,
              adapter: capabilities.adapter,
              current_attempt: 1,
              attempt_owner_id: attemptOwnerId,
              version: 1,
              status: 'running',
              turn_index: 0,
              completed_turns: 0,
              steering_last_observed_seq: 0,
              steering_last_acked_seq: 0,
              steering_gate_seq: 0,
              steering_paused: false,
              cancellation_requested_at: null,
              terminal_status: null,
              terminal_operation_id: null,
              terminal_at: null,
              state: jsonbParam(initialState) as unknown as Record<string, unknown>,
              created_at: timestamp,
              updated_at: timestamp,
            })
            .onConflict((oc) => oc.column('agent_run_uid').doNothing())
            .returningAll()
            .executeTakeFirst()

          if (inserted) {
            return {
              created: true,
              fencedPreviousAttempt: false,
              replayed: false,
              fencedUnknownOperations: 0,
              checkpoint: toCheckpoint(inserted),
            }
          }
        }

        const existing = await trx
          .selectFrom('agent_run_durable_checkpoints')
          .selectAll()
          .where('agent_run_uid', '=', identity.agentRunUid)
          .forUpdate()
          .executeTakeFirst()

        if (!existing) {
          throw new CheckpointNotFoundError(identity.agentRunUid)
        }

        assertRowIdentity(existing, identity, { invocationId, capabilities })
        const checkpoint = toCheckpoint(existing)

        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, `attempt ${attempt}`)
        }

        if (attempt < existing.current_attempt) {
          throw new StaleAttemptError(attempt, existing.current_attempt)
        }

        if (attempt === existing.current_attempt) {
          if (input.expectedAttempt !== undefined && input.expectedAttempt !== existing.current_attempt) {
            throw new StaleAttemptError(input.expectedAttempt, existing.current_attempt)
          }
          if ((existing.attempt_owner_id ?? null) !== attemptOwnerId) {
            throw new StaleAttemptError(
              attempt,
              existing.current_attempt,
              `Attempt ${attempt} is already owned by a different writer`,
            )
          }
          if (invocationId && existing.invocation_id === null) {
            const bound = await trx
              .updateTable('agent_run_durable_checkpoints')
              .set({
                invocation_id: invocationId,
                updated_at: timestamp,
              })
              .where('agent_run_uid', '=', identity.agentRunUid)
              .where('version', '=', existing.version)
              .returningAll()
              .executeTakeFirstOrThrow()
            return {
              created: false,
              fencedPreviousAttempt: false,
              replayed: true,
              fencedUnknownOperations: 0,
              checkpoint: toCheckpoint(bound),
            }
          }
          return {
            created: false,
            fencedPreviousAttempt: false,
            replayed: true,
            fencedUnknownOperations: 0,
            checkpoint,
          }
        }

        // Advancing attempt > existing.current_attempt
        if (input.expectedAttempt !== undefined && input.expectedAttempt !== existing.current_attempt) {
          throw new StaleAttemptError(input.expectedAttempt, existing.current_attempt)
        }

        // Atomically fence any in-flight write operations from earlier attempts to unknown_outcome.
        const fencedOps = await trx
          .updateTable('agent_run_durable_operations')
          .set((eb) => ({
            status: 'unknown_outcome',
            outcome_certainty: 'unknown',
            retryable: false,
            error_code: ATTEMPT_FENCED_ERROR_CODE,
            error_summary: ATTEMPT_FENCED_ERROR_SUMMARY,
            version: eb('version', '+', 1),
            updated_at: timestamp,
          }))
          .where('agent_run_uid', '=', identity.agentRunUid)
          .where('status', '=', 'in_flight')
          .where('effect_class', '!=', 'read_only')
          .where('fenced_attempt', '<', attempt)
          .returning('operation_id')
          .execute()

        const nextTurn: TurnCursor =
          checkpoint.turn.status === 'running' ? { ...checkpoint.turn, status: 'interrupted' } : checkpoint.turn
        const nextStatus =
          checkpoint.status === 'cancelling' ? 'cancelling' : checkpoint.steering.paused ? 'paused' : 'running'

        const nextState = durableCheckpointStateSchema.parse({
          contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
          turn: nextTurn,
          steering: checkpoint.steering,
          capabilities,
          artifactRefs: checkpoint.artifactRefs,
          workspaceCommitSha: workspaceCommitSha ?? checkpoint.workspaceCommitSha,
          cancellation: checkpoint.cancellation,
          terminal: null,
        })

        const updated = await trx
          .updateTable('agent_run_durable_checkpoints')
          .set({
            invocation_id: existing.invocation_id ?? invocationId,
            current_attempt: attempt,
            attempt_owner_id: attemptOwnerId,
            version: existing.version + 1,
            status: nextStatus,
            state: jsonbParam(nextState) as unknown as Record<string, unknown>,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', identity.agentRunUid)
          .where('version', '=', existing.version)
          .where('current_attempt', '=', existing.current_attempt)
          .returningAll()
          .executeTakeFirstOrThrow()

        return {
          created: false,
          fencedPreviousAttempt: true,
          replayed: false,
          fencedUnknownOperations: fencedOps.length,
          checkpoint: toCheckpoint(updated),
        }
      })
    },

    getCheckpoint: async (rawAgentRunUid) => {
      const agentRunUid = parseOrThrowValidation(kubeUidSchema, rawAgentRunUid, 'agentRunUid')
      await prepare()
      const row = await db
        .selectFrom('agent_run_durable_checkpoints')
        .selectAll()
        .where('agent_run_uid', '=', agentRunUid)
        .executeTakeFirst()
      return row ? toCheckpoint(row) : null
    },

    getVerifiedCheckpoint: async (rawIdentity) => {
      const identity = parseOrThrowValidation(agentRunIdentitySchema, rawIdentity, 'identity')
      await prepare()
      const row = await db
        .selectFrom('agent_run_durable_checkpoints')
        .selectAll()
        .where('agent_run_uid', '=', identity.agentRunUid)
        .executeTakeFirst()
      if (!row) return null
      assertRowIdentity(row, identity)
      return toCheckpoint(row)
    },

    saveCheckpoint: async (input) => {
      const expectedVersion = parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')
      const artifactRefs = parseArtifactRefs(input.artifactRefs)
      const workspaceCommitSha =
        input.workspaceCommitSha === undefined ? undefined : parseWorkspaceCommitSha(input.workspaceCommitSha)
      if (input.status !== undefined && input.status !== 'running' && input.status !== 'paused') {
        throw new CheckpointValidationError('saveCheckpoint status must be "running" or "paused"')
      }

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, row, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)
        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, input.status ?? 'running')
        }
        if (checkpoint.status === 'cancelling') {
          throw new RunCancellingError(scope.agentRunUid)
        }
        if (row.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, row.version, 'checkpoint')
        }

        const nextTurn = mergeTurnCursor(checkpoint.turn, input.turn)
        const nextSteering = mergeSteeringCursor(checkpoint.steering, input.steering)

        if (nextSteering.paused && input.status === 'running') {
          throw new CheckpointValidationError('Cannot set checkpoint status to "running" while steering.paused is true')
        }
        if (!nextSteering.paused && input.status === 'paused') {
          throw new CheckpointValidationError('Cannot set checkpoint status to "paused" while steering.paused is false')
        }
        const nextStatus = nextSteering.paused ? 'paused' : (input.status ?? 'running')

        const nextState = parseOrThrowValidation(
          durableCheckpointStateSchema,
          {
            contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
            turn: nextTurn,
            steering: nextSteering,
            capabilities: checkpoint.capabilities,
            artifactRefs: artifactRefs ?? checkpoint.artifactRefs,
            workspaceCommitSha: workspaceCommitSha === undefined ? checkpoint.workspaceCommitSha : workspaceCommitSha,
            cancellation: checkpoint.cancellation,
            terminal: null,
          },
          'state',
        )

        const timestamp = now()
        const updated = await trx
          .updateTable('agent_run_durable_checkpoints')
          .set({
            version: row.version + 1,
            status: nextStatus,
            turn_index: nextTurn.turnIndex,
            completed_turns: nextTurn.completedTurns,
            steering_last_observed_seq: nextSteering.lastObservedSeq,
            steering_last_acked_seq: nextSteering.lastAckedSeq,
            steering_gate_seq: nextSteering.gateSeq,
            steering_paused: nextSteering.paused,
            state: jsonbParam(nextState) as unknown as Record<string, unknown>,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('version', '=', expectedVersion)
          .where('current_attempt', '=', scope.attempt)
          .returningAll()
          .executeTakeFirstOrThrow()

        return toCheckpoint(updated)
      })
    },

    requestCancellation: async (input) => {
      const identity = parseOrThrowValidation(agentRunIdentitySchema, input.identity, 'identity')
      const expectedVersion =
        input.expectedVersion === undefined
          ? undefined
          : parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')
      const operationId = parseOptionalNullable(operationIdSchema, input.operationId, 'operationId')
      const requestedBy = parseOptionalNullable(boundedActorSchema, input.requestedBy, 'requestedBy')
      const reason = parseOptionalNullable(boundedReasonSchema, input.reason, 'reason')

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { row, checkpoint } = await lockVerifiedCheckpoint(trx, identity)

        if (isTerminalRunStatus(checkpoint.status)) {
          return {
            checkpoint,
            applied: false,
            alreadyTerminal: true,
            alreadyCancelling: false,
          }
        }

        if (checkpoint.status === 'cancelling') {
          return {
            checkpoint,
            applied: false,
            alreadyTerminal: false,
            alreadyCancelling: true,
          }
        }

        if (expectedVersion !== undefined && row.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, row.version, 'checkpoint')
        }

        const timestamp = now()
        const nextState = parseOrThrowValidation(
          durableCheckpointStateSchema,
          {
            contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
            turn: checkpoint.turn,
            steering: checkpoint.steering,
            capabilities: checkpoint.capabilities,
            artifactRefs: checkpoint.artifactRefs,
            workspaceCommitSha: checkpoint.workspaceCommitSha,
            cancellation: {
              requestedAt: timestamp.toISOString(),
              requestedBy,
              reason,
              operationId,
              cleanupVerified: false,
              processesStopped: false,
              finalizedAt: null,
            },
            terminal: null,
          },
          'state',
        )

        const updated = await trx
          .updateTable('agent_run_durable_checkpoints')
          .set({
            version: row.version + 1,
            status: 'cancelling',
            cancellation_requested_at: timestamp,
            state: jsonbParam(nextState) as unknown as Record<string, unknown>,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', identity.agentRunUid)
          .where('version', '=', row.version)
          .returningAll()
          .executeTakeFirstOrThrow()

        return {
          checkpoint: toCheckpoint(updated),
          applied: true,
          alreadyTerminal: false,
          alreadyCancelling: false,
        }
      })
    },

    commitTerminal: async (input) => {
      const identity = parseOrThrowValidation(agentRunIdentitySchema, input.identity, 'identity')
      const attempt = parseOrThrowValidation(attemptNumberSchema, input.attempt, 'attempt')
      const terminalStatus = parseOrThrowValidation(terminalRunStatusSchema, input.status, 'status')
      const expectedVersion =
        input.expectedVersion === undefined
          ? undefined
          : parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')
      const attemptOwnerId =
        input.attemptOwnerId === undefined
          ? undefined
          : parseOptionalNullable(opaqueHandleSchema, input.attemptOwnerId, 'attemptOwnerId')
      const operationId = parseOptionalNullable(operationIdSchema, input.operationId, 'operationId')
      const reason = parseOptionalNullable(boundedReasonSchema, input.reason, 'reason')
      const errorCode = parseOptionalNullable(boundedErrorCodeSchema, input.errorCode, 'errorCode')
      const resultRef = parseResultRef(input.resultRef)
      const artifactRefs = parseArtifactRefs(input.artifactRefs)
      const workspaceCommitSha =
        input.workspaceCommitSha === undefined ? undefined : parseWorkspaceCommitSha(input.workspaceCommitSha)
      const controllerFinalize = input.controllerFinalize === true

      if (controllerFinalize && terminalStatus !== 'cancelled') {
        throw new CheckpointValidationError('controllerFinalize is only permitted when finalizing status "cancelled"')
      }

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { row, checkpoint } = await lockVerifiedCheckpoint(trx, identity)

        if (isTerminalRunStatus(checkpoint.status) && checkpoint.terminal) {
          const sameAttempt = attempt === checkpoint.terminal.committedAttempt
          const sameStatus = checkpoint.terminal.status === terminalStatus
          const sameOperation = (checkpoint.terminal.operationId ?? null) === operationId
          const sameErrorCode = (checkpoint.terminal.errorCode ?? null) === errorCode
          const sameResult = resultRefsMatch(checkpoint.terminal.resultRef, resultRef)

          if (
            sameStatus &&
            sameOperation &&
            sameErrorCode &&
            sameResult &&
            (sameAttempt || (controllerFinalize && terminalStatus === 'cancelled' && attempt === row.current_attempt))
          ) {
            return { checkpoint, replayed: true }
          }

          if (attempt < row.current_attempt) {
            throw new StaleAttemptError(attempt, row.current_attempt)
          }
          throw new TerminalStateConflictError(checkpoint.status, terminalStatus)
        }

        if (checkpoint.status === 'cancelling' && terminalStatus !== 'cancelled') {
          throw new RunCancellingError(identity.agentRunUid)
        }

        if (controllerFinalize) {
          assertActiveAttempt(row, attempt)
        } else {
          assertActiveAttempt(row, attempt, attemptOwnerId)
        }

        if (expectedVersion !== undefined && row.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, row.version, 'checkpoint')
        }

        const timestamp = now()
        const timestampIso = timestamp.toISOString()

        let nextCancellation = checkpoint.cancellation
        if (terminalStatus === 'cancelled') {
          const requireVerifiedCleanup = checkpoint.capabilities.verifiableCancellationCleanup
          const cleanupVerified = input.cleanupVerified ?? !requireVerifiedCleanup
          const processesStopped = input.processesStopped ?? !requireVerifiedCleanup
          if (!cleanupVerified || !processesStopped) {
            throw new InvalidStateTransitionError(
              checkpoint.status,
              'cancelled',
              'Cancellation cannot be finalized until cleanupVerified and processesStopped are attested true',
            )
          }
          nextCancellation = {
            requestedAt: checkpoint.cancellation?.requestedAt ?? timestampIso,
            requestedBy: checkpoint.cancellation?.requestedBy ?? null,
            reason: checkpoint.cancellation?.reason ?? reason,
            operationId: checkpoint.cancellation?.operationId ?? operationId,
            cleanupVerified: true,
            processesStopped: true,
            finalizedAt: timestampIso,
          }

          // Cancel pending and read-only in-flight operations atomically; fence any in-flight write operations to unknown_outcome.
          await trx
            .updateTable('agent_run_durable_operations')
            .set((eb) => ({
              status: 'cancelled',
              outcome_certainty: 'confirmed_not_applied',
              retryable: false,
              completed_at: timestamp,
              version: eb('version', '+', 1),
              updated_at: timestamp,
            }))
            .where('agent_run_uid', '=', identity.agentRunUid)
            .where((eb) =>
              eb.or([
                eb('status', '=', 'pending'),
                eb.and([eb('status', '=', 'in_flight'), eb('effect_class', '=', 'read_only')]),
              ]),
            )
            .execute()

          await trx
            .updateTable('agent_run_durable_operations')
            .set((eb) => ({
              status: 'unknown_outcome',
              outcome_certainty: 'unknown',
              retryable: false,
              error_code: 'CANCELLED_WHILE_IN_FLIGHT',
              error_summary: 'Run was cancelled while write operation remained in flight',
              version: eb('version', '+', 1),
              updated_at: timestamp,
            }))
            .where('agent_run_uid', '=', identity.agentRunUid)
            .where('status', '=', 'in_flight')
            .where('effect_class', '!=', 'read_only')
            .execute()
        }

        const nextTurn = mergeTurnCursor(checkpoint.turn, input.turn)
        const nextSteering = mergeSteeringCursor(checkpoint.steering, input.steering)

        const nextState = parseOrThrowValidation(
          durableCheckpointStateSchema,
          {
            contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
            turn: nextTurn,
            steering: nextSteering,
            capabilities: checkpoint.capabilities,
            artifactRefs: artifactRefs ?? checkpoint.artifactRefs,
            workspaceCommitSha: workspaceCommitSha === undefined ? checkpoint.workspaceCommitSha : workspaceCommitSha,
            cancellation: nextCancellation,
            terminal: {
              status: terminalStatus,
              operationId,
              reason,
              errorCode,
              resultRef,
              committedAt: timestampIso,
              committedAttempt: attempt,
            },
          },
          'state',
        )

        const updated = await trx
          .updateTable('agent_run_durable_checkpoints')
          .set({
            version: row.version + 1,
            status: terminalStatus,
            turn_index: nextTurn.turnIndex,
            completed_turns: nextTurn.completedTurns,
            steering_last_observed_seq: nextSteering.lastObservedSeq,
            steering_last_acked_seq: nextSteering.lastAckedSeq,
            steering_gate_seq: nextSteering.gateSeq,
            steering_paused: nextSteering.paused,
            cancellation_requested_at:
              terminalStatus === 'cancelled'
                ? (row.cancellation_requested_at ?? timestamp)
                : row.cancellation_requested_at,
            terminal_status: terminalStatus,
            terminal_operation_id: operationId,
            terminal_at: timestamp,
            state: jsonbParam(nextState) as unknown as Record<string, unknown>,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', identity.agentRunUid)
          .where('version', '=', row.version)
          .where('current_attempt', '=', row.current_attempt)
          .returningAll()
          .executeTakeFirstOrThrow()

        return { checkpoint: toCheckpoint(updated), replayed: false }
      })
    },

    reserveOperation: async (input) => {
      const operationId = parseOrThrowValidation(operationIdSchema, input.operationId, 'operationId')
      const inputDigest = parseOrThrowValidation(sha256HexSchema, input.inputDigest, 'inputDigest')
      assertDistinctOperationIdAndInputDigest(operationId, inputDigest)
      const kind = parseOrThrowValidation(operationKindSchema, input.kind, 'kind')
      const effectClass = parseOrThrowValidation(operationEffectClassSchema, input.effectClass, 'effectClass')
      const resumable = input.resumable ?? false

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)
        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, `reserveOperation:${operationId}`)
        }
        if (checkpoint.status === 'cancelling') {
          throw new RunCancellingError(scope.agentRunUid)
        }

        const timestamp = now()
        const inserted = await trx
          .insertInto('agent_run_durable_operations')
          .values({
            agent_run_uid: scope.agentRunUid,
            operation_id: operationId,
            input_digest: inputDigest,
            kind,
            effect_class: effectClass,
            resumable,
            status: 'pending',
            outcome_certainty: 'confirmed_not_applied',
            version: 1,
            created_attempt: scope.attempt,
            fenced_attempt: scope.attempt,
            dispatch_count: 0,
            result_ref: null,
            error_code: null,
            error_summary: null,
            retryable: false,
            created_at: timestamp,
            started_at: null,
            completed_at: null,
            updated_at: timestamp,
          })
          .onConflict((oc) => oc.columns(['agent_run_uid', 'operation_id']).doNothing())
          .returningAll()
          .executeTakeFirst()

        if (inserted) {
          const operation = toOperation(inserted)
          return {
            created: true,
            operation,
            action: evaluateOperationReplayPolicy(operation, scope.attempt),
          }
        }

        const existing = await trx
          .selectFrom('agent_run_durable_operations')
          .selectAll()
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirstOrThrow()

        if (existing.input_digest !== inputDigest) {
          throw new OperationKeyConflictError(
            operationId,
            'canonical inputDigest does not match originally reserved operation',
            existing.input_digest,
            inputDigest,
          )
        }
        if (existing.kind !== kind || existing.effect_class !== effectClass || existing.resumable !== resumable) {
          throw new OperationKeyConflictError(
            operationId,
            'operation metadata (kind, effectClass, or resumable) conflicts with originally reserved operation',
          )
        }

        let currentRow = existing
        if (
          existing.status === 'in_flight' &&
          existing.fenced_attempt < scope.attempt &&
          existing.effect_class !== 'read_only'
        ) {
          currentRow = await trx
            .updateTable('agent_run_durable_operations')
            .set({
              status: 'unknown_outcome',
              outcome_certainty: 'unknown',
              retryable: false,
              error_code: ATTEMPT_FENCED_ERROR_CODE,
              error_summary: ATTEMPT_FENCED_ERROR_SUMMARY,
              version: existing.version + 1,
              updated_at: timestamp,
            })
            .where('agent_run_uid', '=', scope.agentRunUid)
            .where('operation_id', '=', operationId)
            .where('version', '=', existing.version)
            .returningAll()
            .executeTakeFirstOrThrow()
        }

        const operation = toOperation(currentRow)
        return {
          created: false,
          operation,
          action: evaluateOperationReplayPolicy(operation, scope.attempt),
        }
      })
    },

    startOperation: async (input) => {
      const operationId = parseOrThrowValidation(operationIdSchema, input.operationId, 'operationId')
      const inputDigest = parseOrThrowValidation(sha256HexSchema, input.inputDigest, 'inputDigest')
      assertDistinctOperationIdAndInputDigest(operationId, inputDigest)
      const expectedVersion = parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)
        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, `startOperation:${operationId}`)
        }
        if (checkpoint.status === 'cancelling') {
          throw new RunCancellingError(scope.agentRunUid)
        }

        const existing = await trx
          .selectFrom('agent_run_durable_operations')
          .selectAll()
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) throw new OperationNotFoundError(operationId)

        if (existing.input_digest !== inputDigest) {
          throw new OperationKeyConflictError(
            operationId,
            'canonical inputDigest does not match originally reserved operation',
            existing.input_digest,
            inputDigest,
          )
        }

        if (existing.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, existing.version, `operation "${operationId}"`)
        }

        if (existing.status === 'unknown_outcome') {
          throw new OperationUnknownOutcomeError(operationId, existing.fenced_attempt)
        }

        if (existing.status === 'in_flight') {
          if (existing.fenced_attempt < scope.attempt && existing.effect_class !== 'read_only') {
            throw new OperationUnknownOutcomeError(operationId, existing.fenced_attempt)
          }
          if (existing.fenced_attempt === scope.attempt) {
            throw new InvalidStateTransitionError(
              'in_flight',
              'in_flight',
              `Operation "${operationId}" is already in flight`,
            )
          }
        } else if (existing.status === 'failed') {
          if (existing.outcome_certainty === 'unknown') {
            throw new OperationUnknownOutcomeError(operationId, existing.fenced_attempt)
          }
          if (!existing.retryable) {
            throw new InvalidStateTransitionError(
              'failed',
              'in_flight',
              `Failed operation "${operationId}" is non-retryable`,
            )
          }
        } else if (existing.status !== 'pending') {
          throw new InvalidStateTransitionError(existing.status, 'in_flight')
        }

        const timestamp = now()
        const updated = await trx
          .updateTable('agent_run_durable_operations')
          .set({
            status: 'in_flight',
            outcome_certainty: 'unknown',
            fenced_attempt: scope.attempt,
            dispatch_count: existing.dispatch_count + 1,
            started_at: timestamp,
            completed_at: null,
            error_code: null,
            error_summary: null,
            retryable: false,
            version: existing.version + 1,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .where('version', '=', expectedVersion)
          .returningAll()
          .executeTakeFirstOrThrow()

        return toOperation(updated)
      })
    },

    completeOperation: async (input) => {
      const operationId = parseOrThrowValidation(operationIdSchema, input.operationId, 'operationId')
      const inputDigest = parseOrThrowValidation(sha256HexSchema, input.inputDigest, 'inputDigest')
      assertDistinctOperationIdAndInputDigest(operationId, inputDigest)
      const expectedVersion = parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')
      const resultRef = parseResultRef(input.resultRef)

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)

        const existing = await trx
          .selectFrom('agent_run_durable_operations')
          .selectAll()
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) throw new OperationNotFoundError(operationId)

        if (existing.input_digest !== inputDigest) {
          throw new OperationKeyConflictError(
            operationId,
            'canonical inputDigest does not match originally reserved operation',
            existing.input_digest,
            inputDigest,
          )
        }

        if (existing.resumable && resultRef === null) {
          throw new CheckpointValidationError(
            `Resumable operation "${operationId}" requires an opaque resultRef and SHA-256 digest`,
          )
        }

        const existingOp = toOperation(existing)
        if (existingOp.status === 'succeeded') {
          if (existingOp.fencedAttempt === scope.attempt && resultRefsMatch(existingOp.resultRef, resultRef)) {
            return { operation: existingOp, replayed: true }
          }
          throw new OperationKeyConflictError(
            operationId,
            'operation already succeeded with a different result reference or attempt',
          )
        }

        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, `completeOperation:${operationId}`)
        }

        if (existing.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, existing.version, `operation "${operationId}"`)
        }
        if (existing.status !== 'in_flight') {
          throw new InvalidStateTransitionError(existing.status, 'succeeded')
        }
        if (existing.fenced_attempt !== scope.attempt) {
          throw new StaleAttemptError(existing.fenced_attempt, scope.attempt)
        }

        const timestamp = now()
        const updated = await trx
          .updateTable('agent_run_durable_operations')
          .set({
            status: 'succeeded',
            outcome_certainty: 'confirmed_applied',
            result_ref: resultRef ? (jsonbParam(resultRef) as unknown as Record<string, unknown>) : null,
            error_code: null,
            error_summary: null,
            retryable: false,
            completed_at: timestamp,
            version: existing.version + 1,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .where('version', '=', expectedVersion)
          .returningAll()
          .executeTakeFirstOrThrow()

        return { operation: toOperation(updated), replayed: false }
      })
    },

    markOperationUnknown: async (input) => {
      const operationId = parseOrThrowValidation(operationIdSchema, input.operationId, 'operationId')
      const expectedVersion = parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')
      const errorCode = parseOrThrowValidation(boundedErrorCodeSchema, input.errorCode, 'errorCode')
      const errorSummary = parseOptionalNullable(boundedErrorSummarySchema, input.errorSummary, 'errorSummary')

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)

        const existing = await trx
          .selectFrom('agent_run_durable_operations')
          .selectAll()
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) throw new OperationNotFoundError(operationId)

        if (existing.status === 'unknown_outcome' && existing.error_code === errorCode) {
          return { operation: toOperation(existing), replayed: true }
        }

        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, `markOperationUnknown:${operationId}`)
        }

        if (existing.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, existing.version, `operation "${operationId}"`)
        }
        if (existing.status !== 'in_flight') {
          throw new InvalidStateTransitionError(existing.status, 'unknown_outcome')
        }

        const timestamp = now()
        const updated = await trx
          .updateTable('agent_run_durable_operations')
          .set({
            status: 'unknown_outcome',
            outcome_certainty: 'unknown',
            retryable: false,
            error_code: errorCode,
            error_summary: errorSummary,
            completed_at: null,
            version: existing.version + 1,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .where('version', '=', expectedVersion)
          .returningAll()
          .executeTakeFirstOrThrow()

        return { operation: toOperation(updated), replayed: false }
      })
    },

    failOperation: async (input) => {
      const operationId = parseOrThrowValidation(operationIdSchema, input.operationId, 'operationId')
      const expectedVersion = parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')
      const errorCode = parseOrThrowValidation(boundedErrorCodeSchema, input.errorCode, 'errorCode')
      const errorSummary = parseOptionalNullable(boundedErrorSummarySchema, input.errorSummary, 'errorSummary')
      if (input.outcomeCertainty === 'unknown' && input.retryable) {
        throw new CheckpointValidationError('Cannot mark a failed operation with unknown outcome as retryable')
      }

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)
        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, `failOperation:${operationId}`)
        }

        const existing = await trx
          .selectFrom('agent_run_durable_operations')
          .selectAll()
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) throw new OperationNotFoundError(operationId)

        if (existing.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, existing.version, `operation "${operationId}"`)
        }
        if (existing.status !== 'pending' && existing.status !== 'in_flight') {
          throw new InvalidStateTransitionError(existing.status, 'failed')
        }
        if (existing.status === 'in_flight' && existing.fenced_attempt !== scope.attempt) {
          throw new StaleAttemptError(existing.fenced_attempt, scope.attempt)
        }

        const timestamp = now()
        const updated = await trx
          .updateTable('agent_run_durable_operations')
          .set({
            status: 'failed',
            outcome_certainty: input.outcomeCertainty,
            retryable: input.retryable,
            error_code: errorCode,
            error_summary: errorSummary,
            completed_at: timestamp,
            version: existing.version + 1,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .where('version', '=', expectedVersion)
          .returningAll()
          .executeTakeFirstOrThrow()

        return toOperation(updated)
      })
    },

    reconcileOperation: async (input) => {
      const operationId = parseOrThrowValidation(operationIdSchema, input.operationId, 'operationId')
      const inputDigest = parseOrThrowValidation(sha256HexSchema, input.inputDigest, 'inputDigest')
      assertDistinctOperationIdAndInputDigest(operationId, inputDigest)
      const expectedVersion = parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')

      let parsedResultRef: OpaqueResultRef | null = null
      let parsedErrorCode: string | null = null
      let parsedErrorSummary: string | null = null
      if (input.resolution.outcome === 'confirmed_succeeded') {
        parsedResultRef = parseResultRef(input.resolution.resultRef)
      } else if (input.resolution.outcome === 'confirmed_not_applied') {
        parsedErrorCode = parseOptionalNullable(boundedErrorCodeSchema, input.resolution.errorCode, 'errorCode')
        parsedErrorSummary = parseOptionalNullable(
          boundedErrorSummarySchema,
          input.resolution.errorSummary,
          'errorSummary',
        )
      } else {
        parsedErrorSummary = parseOptionalNullable(boundedReasonSchema, input.resolution.reason, 'reason')
      }

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)

        const existing = await trx
          .selectFrom('agent_run_durable_operations')
          .selectAll()
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) throw new OperationNotFoundError(operationId)

        if (existing.input_digest !== inputDigest) {
          throw new OperationKeyConflictError(
            operationId,
            'canonical inputDigest does not match originally reserved operation',
            existing.input_digest,
            inputDigest,
          )
        }

        const existingOp = toOperation(existing)
        if (input.resolution.outcome === 'confirmed_succeeded') {
          if (existing.resumable && parsedResultRef === null) {
            throw new CheckpointValidationError(
              `Resumable operation "${operationId}" reconciliation requires an opaque resultRef and SHA-256 digest`,
            )
          }
          if (existingOp.status === 'succeeded') {
            if (resultRefsMatch(existingOp.resultRef, parsedResultRef)) {
              return { operation: existingOp, replayed: true }
            }
            throw new OperationKeyConflictError(
              operationId,
              'operation already reconciled to succeeded with a different resultRef',
            )
          }
        } else if (input.resolution.outcome === 'confirmed_not_applied') {
          const expectedErrorCode = parsedErrorCode ?? 'RECONCILED_NOT_APPLIED'
          if (
            existingOp.status === 'failed' &&
            existingOp.outcomeCertainty === 'confirmed_not_applied' &&
            existingOp.retryable === input.resolution.retryable &&
            (existingOp.errorCode ?? null) === expectedErrorCode
          ) {
            return { operation: existingOp, replayed: true }
          }
        } else if (existingOp.status === 'cancelled') {
          return { operation: existingOp, replayed: true }
        }

        if (checkpoint.status === 'succeeded') {
          throw new TerminalStateConflictError(checkpoint.status, `reconcileOperation:${operationId}`)
        }

        if (existing.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, existing.version, `operation "${operationId}"`)
        }
        if (existing.status !== 'unknown_outcome' && existing.status !== 'in_flight') {
          throw new InvalidStateTransitionError(existing.status, input.resolution.outcome)
        }

        const timestamp = now()
        if (input.resolution.outcome === 'confirmed_succeeded') {
          const updated = await trx
            .updateTable('agent_run_durable_operations')
            .set({
              status: 'succeeded',
              outcome_certainty: 'confirmed_applied',
              fenced_attempt: scope.attempt,
              result_ref: parsedResultRef ? (jsonbParam(parsedResultRef) as unknown as Record<string, unknown>) : null,
              error_code: null,
              error_summary: null,
              retryable: false,
              completed_at: timestamp,
              version: existing.version + 1,
              updated_at: timestamp,
            })
            .where('agent_run_uid', '=', scope.agentRunUid)
            .where('operation_id', '=', operationId)
            .where('version', '=', expectedVersion)
            .returningAll()
            .executeTakeFirstOrThrow()
          return { operation: toOperation(updated), replayed: false }
        }

        if (input.resolution.outcome === 'confirmed_not_applied') {
          const updated = await trx
            .updateTable('agent_run_durable_operations')
            .set({
              status: 'failed',
              outcome_certainty: 'confirmed_not_applied',
              fenced_attempt: scope.attempt,
              retryable: input.resolution.retryable,
              error_code: parsedErrorCode ?? 'RECONCILED_NOT_APPLIED',
              error_summary: parsedErrorSummary,
              completed_at: timestamp,
              version: existing.version + 1,
              updated_at: timestamp,
            })
            .where('agent_run_uid', '=', scope.agentRunUid)
            .where('operation_id', '=', operationId)
            .where('version', '=', expectedVersion)
            .returningAll()
            .executeTakeFirstOrThrow()
          return { operation: toOperation(updated), replayed: false }
        }

        const updated = await trx
          .updateTable('agent_run_durable_operations')
          .set({
            status: 'cancelled',
            outcome_certainty: 'confirmed_not_applied',
            fenced_attempt: scope.attempt,
            retryable: false,
            error_code: 'RECONCILED_CANCELLED',
            error_summary: parsedErrorSummary,
            completed_at: timestamp,
            version: existing.version + 1,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .where('version', '=', expectedVersion)
          .returningAll()
          .executeTakeFirstOrThrow()
        return { operation: toOperation(updated), replayed: false }
      })
    },

    cancelOperation: async (input) => {
      const operationId = parseOrThrowValidation(operationIdSchema, input.operationId, 'operationId')
      const expectedVersion = parseOrThrowValidation(versionNumberSchema, input.expectedVersion, 'expectedVersion')
      const reason = parseOptionalNullable(boundedReasonSchema, input.reason, 'reason')

      await prepare()

      return db.transaction().execute(async (trx) => {
        const { scope, checkpoint } = await lockVerifiedScope(trx, input.scope, input.attemptOwnerId)

        const existing = await trx
          .selectFrom('agent_run_durable_operations')
          .selectAll()
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .forUpdate()
          .executeTakeFirst()
        if (!existing) throw new OperationNotFoundError(operationId)

        if (existing.status === 'cancelled') {
          return { operation: toOperation(existing), replayed: true }
        }

        if (isTerminalRunStatus(checkpoint.status)) {
          throw new TerminalStateConflictError(checkpoint.status, `cancelOperation:${operationId}`)
        }

        if (existing.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(expectedVersion, existing.version, `operation "${operationId}"`)
        }
        if (existing.status !== 'pending' && existing.status !== 'in_flight' && existing.status !== 'unknown_outcome') {
          throw new InvalidStateTransitionError(existing.status, 'cancelled')
        }

        const timestamp = now()
        const outcomeCertainty = existing.status === 'pending' ? 'confirmed_not_applied' : existing.outcome_certainty
        const updated = await trx
          .updateTable('agent_run_durable_operations')
          .set({
            status: 'cancelled',
            outcome_certainty: outcomeCertainty,
            retryable: false,
            error_code: 'CANCELLED',
            error_summary: reason,
            completed_at: timestamp,
            version: existing.version + 1,
            updated_at: timestamp,
          })
          .where('agent_run_uid', '=', scope.agentRunUid)
          .where('operation_id', '=', operationId)
          .where('version', '=', expectedVersion)
          .returningAll()
          .executeTakeFirstOrThrow()

        return { operation: toOperation(updated), replayed: false }
      })
    },

    getOperation: async (rawIdentity, rawOperationId) => {
      const identity = parseOrThrowValidation(agentRunIdentitySchema, rawIdentity, 'identity')
      const operationId = parseOrThrowValidation(operationIdSchema, rawOperationId, 'operationId')
      await prepare()

      const parent = await db
        .selectFrom('agent_run_durable_checkpoints')
        .selectAll()
        .where('agent_run_uid', '=', identity.agentRunUid)
        .executeTakeFirst()
      if (!parent) return null
      assertRowIdentity(parent, identity)

      const row = await db
        .selectFrom('agent_run_durable_operations')
        .selectAll()
        .where('agent_run_uid', '=', identity.agentRunUid)
        .where('operation_id', '=', operationId)
        .executeTakeFirst()
      return row ? toOperation(row) : null
    },

    listOperations: async (rawIdentity, options = {}) => {
      const identity = parseOrThrowValidation(agentRunIdentitySchema, rawIdentity, 'identity')
      const limit = options.limit ?? DEFAULT_LIST_LIMIT
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        throw new CheckpointValidationError(`listOperations limit must be an integer between 1 and ${MAX_LIST_LIMIT}`)
      }
      await prepare()

      const parent = await db
        .selectFrom('agent_run_durable_checkpoints')
        .selectAll()
        .where('agent_run_uid', '=', identity.agentRunUid)
        .executeTakeFirst()
      if (!parent) return []
      assertRowIdentity(parent, identity)

      let query = db
        .selectFrom('agent_run_durable_operations')
        .selectAll()
        .where('agent_run_uid', '=', identity.agentRunUid)

      if (options.status !== undefined) {
        query = query.where('status', '=', options.status)
      }

      const rows = await query.orderBy('created_at', 'asc').orderBy('operation_id', 'asc').limit(limit).execute()
      return rows.map(toOperation)
    },
  }
}
