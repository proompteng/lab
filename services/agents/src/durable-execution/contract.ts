import { createHash } from 'node:crypto'

import { z } from 'zod'

import { steeringNamespaceSchema, steeringRunNameSchema } from '../steering/schema'

export const DURABLE_CHECKPOINT_CONTRACT_VERSION = 1 as const
export const MAX_CHECKPOINT_PAYLOAD_BYTES = 8_192
export const MAX_RESULT_REF_PAYLOAD_BYTES = 2_048
export const MAX_RESULT_BODY_BYTES = 16 * 1024 * 1024
export const MAX_ARTIFACT_REFS_PER_CHECKPOINT = 16
export const MAX_OPERATION_ID_LENGTH = 200
export const MAX_OPAQUE_REF_LENGTH = 512
export const MAX_OPAQUE_HANDLE_LENGTH = 256
export const MAX_ERROR_CODE_LENGTH = 100
export const MAX_ERROR_SUMMARY_LENGTH = 256
export const MAX_REASON_LENGTH = 256
export const MAX_ACTOR_LENGTH = 256
export const MAX_PROVIDER_NAME_LENGTH = 128

export const SHA256_HEX_RE = /^[a-f0-9]{64}$/
export const COMMIT_SHA_RE = /^[a-f0-9]{40,64}$/
export const KUBE_UID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/
export const OPERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,199}$/
export const ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/
export const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i

const URL_USERINFO_RE = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/
const AUTH_HEADER_RE = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i
const KNOWN_SECRET_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/

const hasControlCharacters = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

const hasLineBreakOrNull = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x00 || code === 0x0a || code === 0x0d) return true
  }
  return false
}

export const containsAuthOrSecretMaterial = (value: string): boolean =>
  PRIVATE_KEY_RE.test(value) ||
  JWT_TOKEN_RE.test(value) ||
  AUTH_HEADER_RE.test(value) ||
  KNOWN_SECRET_TOKEN_RE.test(value) ||
  URL_USERINFO_RE.test(value)

const noAuthMaterial = (label: string) =>
  z
    .string()
    .refine((value) => !containsAuthOrSecretMaterial(value), `${label} must not contain auth or secret material`)

export const sha256HexSchema = z.string().regex(SHA256_HEX_RE, 'Expected 64-character lowercase SHA-256 hex digest')

export const kubeUidSchema = z
  .string()
  .regex(KUBE_UID_RE, 'Expected a valid Kubernetes UID (1-63 safe ASCII characters)')

export const attemptNumberSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)

export const versionNumberSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)

export const isoTimestampSchema = z.iso.datetime({ offset: true })

export const operationIdSchema = z
  .string()
  .min(1)
  .max(MAX_OPERATION_ID_LENGTH)
  .regex(OPERATION_ID_RE, 'Invalid logical operationId format')
  .refine((value) => !value.includes('..') && !value.includes('//'), 'operationId must not contain traversal segments')
  .refine((value) => !containsAuthOrSecretMaterial(value), 'operationId must not contain auth or secret material')

export const opaqueHandleSchema = noAuthMaterial('opaque handle')
  .trim()
  .min(1)
  .max(MAX_OPAQUE_HANDLE_LENGTH)
  .refine((value) => !hasControlCharacters(value), 'opaque handle must not contain control characters')

export const opaqueRefStringSchema = noAuthMaterial('opaque result reference')
  .min(1)
  .max(MAX_OPAQUE_REF_LENGTH)
  .refine((value) => value === value.trim(), 'opaque result reference must not have leading or trailing whitespace')
  .refine(
    (value) => !hasControlCharacters(value) && !/\s/.test(value),
    'opaque result reference must not contain whitespace or control characters',
  )
  .refine(
    (value) => !value.includes('?') && !value.includes('#'),
    'opaque result reference must not contain query parameters, presigned signatures, or fragments',
  )
  .refine(
    (value) => !value.split('/').some((segment) => segment === '.' || segment === '..'),
    'opaque result reference must not contain path traversal segments',
  )

export const boundedErrorCodeSchema = noAuthMaterial('error code')
  .trim()
  .min(1)
  .max(MAX_ERROR_CODE_LENGTH)
  .regex(ERROR_CODE_RE, 'errorCode must be a bounded identifier')

export const boundedErrorSummarySchema = noAuthMaterial('error summary')
  .trim()
  .min(1)
  .max(MAX_ERROR_SUMMARY_LENGTH)
  .refine((value) => !hasLineBreakOrNull(value), 'errorSummary must be a single bounded line')

export const boundedReasonSchema = noAuthMaterial('reason')
  .trim()
  .min(1)
  .max(MAX_REASON_LENGTH)
  .refine((value) => !hasLineBreakOrNull(value), 'reason must be a single bounded line')

export const boundedActorSchema = noAuthMaterial('actor')
  .trim()
  .min(1)
  .max(MAX_ACTOR_LENGTH)
  .refine((value) => !hasControlCharacters(value), 'actor must not contain control characters')

export const agentRunIdentitySchema = z.strictObject({
  agentRunUid: kubeUidSchema,
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  specHash: sha256HexSchema,
  workspaceUid: kubeUidSchema,
})

export type AgentRunIdentity = z.infer<typeof agentRunIdentitySchema>

export const fencedWriterScopeSchema = agentRunIdentitySchema.extend({
  attempt: attemptNumberSchema,
})

export type FencedWriterScope = z.infer<typeof fencedWriterScopeSchema>

export const providerAdapterKindSchema = z.enum(['codex-app-server', 'agy-cli', 'exec', 'custom'])
export type ProviderAdapterKind = z.infer<typeof providerAdapterKindSchema>

export const steeringCapabilitySchema = z.enum(['none', 'boundary_only', 'interrupt_and_boundary', 'live_and_boundary'])
export type SteeringCapability = z.infer<typeof steeringCapabilitySchema>

export const sessionResumeScopeSchema = z.enum(['none', 'workspace_local', 'remote_stateful', 'checkpoint_ref'])
export type SessionResumeScope = z.infer<typeof sessionResumeScopeSchema>

export const externalEffectGuaranteeSchema = z.enum(['unknown_after_interrupt', 'idempotent_receipt'])
export type ExternalEffectGuarantee = z.infer<typeof externalEffectGuaranteeSchema>

export const providerCapabilitiesSchema = z
  .strictObject({
    provider: noAuthMaterial('provider')
      .trim()
      .min(1)
      .max(MAX_PROVIDER_NAME_LENGTH)
      .refine((value) => !hasControlCharacters(value), 'provider must not contain control characters'),
    adapter: providerAdapterKindSchema,
    durableWorkspaceResume: z.boolean(),
    sessionResume: sessionResumeScopeSchema,
    perTurnCheckpoints: z.boolean(),
    steering: steeringCapabilitySchema,
    supportsReasoningEffortUpdate: z.boolean(),
    supportsPauseResume: z.boolean(),
    supportsInterrupt: z.boolean(),
    verifiableCancellationCleanup: z.boolean(),
    supportsResumableStepArtifacts: z.boolean(),
    externalEffectGuarantee: externalEffectGuaranteeSchema,
  })
  .superRefine((caps, ctx) => {
    if (caps.steering === 'none') {
      if (caps.supportsPauseResume) {
        ctx.addIssue({
          code: 'custom',
          path: ['supportsPauseResume'],
          message: 'supportsPauseResume requires steering support',
        })
      }
      if (caps.supportsInterrupt) {
        ctx.addIssue({
          code: 'custom',
          path: ['supportsInterrupt'],
          message: 'supportsInterrupt requires steering support',
        })
      }
      if (caps.supportsReasoningEffortUpdate) {
        ctx.addIssue({
          code: 'custom',
          path: ['supportsReasoningEffortUpdate'],
          message: 'supportsReasoningEffortUpdate requires steering support',
        })
      }
    }
    if (caps.steering === 'boundary_only' && caps.supportsInterrupt) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsInterrupt'],
        message: 'boundary_only steering cannot declare supportsInterrupt',
      })
    }
    if (
      (caps.steering === 'interrupt_and_boundary' || caps.steering === 'live_and_boundary') &&
      !caps.supportsInterrupt
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsInterrupt'],
        message: `${caps.steering} steering requires supportsInterrupt: true`,
      })
    }
    if (caps.sessionResume === 'workspace_local' && !caps.durableWorkspaceResume) {
      ctx.addIssue({
        code: 'custom',
        path: ['durableWorkspaceResume'],
        message: 'workspace_local sessionResume requires durableWorkspaceResume: true',
      })
    }
    if (caps.sessionResume === 'checkpoint_ref' && !caps.supportsResumableStepArtifacts) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsResumableStepArtifacts'],
        message: 'checkpoint_ref sessionResume requires supportsResumableStepArtifacts: true',
      })
    }
  })

export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>

export const opaqueResultRefKindSchema = z.enum(['artifact_store', 'workspace_file', 'external_opaque'])
export type OpaqueResultRefKind = z.infer<typeof opaqueResultRefKindSchema>

export const resultAccessControlSchema = z.enum(['agent_run_private', 'controller_private', 'workspace_scoped'])
export type ResultAccessControl = z.infer<typeof resultAccessControlSchema>

export const opaqueResultRefSchema = z
  .strictObject({
    kind: opaqueResultRefKindSchema,
    ref: opaqueRefStringSchema,
    sha256: sha256HexSchema,
    bytes: z.number().int().min(0).max(MAX_RESULT_BODY_BYTES),
    contentType: z.string().trim().regex(MEDIA_TYPE_RE, 'Expected valid MIME type').optional(),
    accessControl: resultAccessControlSchema.default('agent_run_private'),
    verifiedReadback: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_RESULT_REF_PAYLOAD_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `opaqueResultRef exceeds ${MAX_RESULT_REF_PAYLOAD_BYTES} bytes`,
      })
    }
  })

export type OpaqueResultRef = z.output<typeof opaqueResultRefSchema>
export type OpaqueResultRefInput = z.input<typeof opaqueResultRefSchema>

export const runLifecycleStatusSchema = z.enum([
  'initializing',
  'running',
  'paused',
  'cancelling',
  'succeeded',
  'failed',
  'cancelled',
])
export type RunLifecycleStatus = z.infer<typeof runLifecycleStatusSchema>

export const terminalRunStatusSchema = z.enum(['succeeded', 'failed', 'cancelled'])
export type TerminalRunStatus = z.infer<typeof terminalRunStatusSchema>

export const isTerminalRunStatus = (status: RunLifecycleStatus): status is TerminalRunStatus =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled'

export const turnStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_steering',
  'paused',
  'interrupted',
  'completed',
  'failed',
])
export type TurnStatus = z.infer<typeof turnStatusSchema>

export const turnCursorSchema = z
  .strictObject({
    turnIndex: z.number().int().min(0).max(1_000_000),
    completedTurns: z.number().int().min(0).max(1_000_000),
    status: turnStatusSchema,
    providerSessionHandle: opaqueHandleSchema.nullable(),
    providerTurnHandle: opaqueHandleSchema.nullable(),
    activeOperationId: operationIdSchema.nullable(),
    stateRef: opaqueResultRefSchema.nullable(),
  })
  .superRefine((turn, ctx) => {
    if (turn.completedTurns > turn.turnIndex) {
      ctx.addIssue({
        code: 'custom',
        path: ['completedTurns'],
        message: 'completedTurns cannot exceed turnIndex',
      })
    }
  })

export type TurnCursor = z.infer<typeof turnCursorSchema>

export const steeringCursorSchema = z
  .strictObject({
    lastObservedSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    lastAckedSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    gateSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    paused: z.boolean(),
    lastDirectiveId: z.uuid().nullable(),
  })
  .superRefine((steering, ctx) => {
    if (steering.lastAckedSeq > steering.lastObservedSeq) {
      ctx.addIssue({
        code: 'custom',
        path: ['lastAckedSeq'],
        message: 'lastAckedSeq cannot exceed lastObservedSeq',
      })
    }
    if (steering.gateSeq > steering.lastObservedSeq) {
      ctx.addIssue({
        code: 'custom',
        path: ['gateSeq'],
        message: 'gateSeq cannot exceed lastObservedSeq',
      })
    }
  })

export type SteeringCursor = z.infer<typeof steeringCursorSchema>

export const cancellationStateSchema = z
  .strictObject({
    requestedAt: isoTimestampSchema,
    requestedBy: boundedActorSchema.nullable(),
    reason: boundedReasonSchema.nullable(),
    operationId: operationIdSchema.nullable(),
    cleanupVerified: z.boolean(),
    processesStopped: z.boolean(),
    finalizedAt: isoTimestampSchema.nullable(),
  })
  .superRefine((cancel, ctx) => {
    if (cancel.finalizedAt !== null && (!cancel.cleanupVerified || !cancel.processesStopped)) {
      ctx.addIssue({
        code: 'custom',
        path: ['finalizedAt'],
        message: 'finalized cancellation must attest cleanupVerified and processesStopped',
      })
    }
  })

export type CancellationState = z.infer<typeof cancellationStateSchema>

export const terminalStateSchema = z.strictObject({
  status: terminalRunStatusSchema,
  operationId: operationIdSchema.nullable(),
  reason: boundedReasonSchema.nullable(),
  errorCode: boundedErrorCodeSchema.nullable(),
  resultRef: opaqueResultRefSchema.nullable(),
  committedAt: isoTimestampSchema,
  committedAttempt: attemptNumberSchema,
})

export type TerminalState = z.infer<typeof terminalStateSchema>

export const durableCheckpointStateSchema = z
  .strictObject({
    contractVersion: z.literal(DURABLE_CHECKPOINT_CONTRACT_VERSION),
    turn: turnCursorSchema,
    steering: steeringCursorSchema,
    capabilities: providerCapabilitiesSchema,
    artifactRefs: z.array(opaqueResultRefSchema).max(MAX_ARTIFACT_REFS_PER_CHECKPOINT),
    workspaceCommitSha: z.string().regex(COMMIT_SHA_RE, 'Expected lowercase hex git commit SHA').nullable(),
    cancellation: cancellationStateSchema.nullable(),
    terminal: terminalStateSchema.nullable(),
  })
  .superRefine((state, ctx) => {
    const seenRefs = new Set<string>()
    for (let index = 0; index < state.artifactRefs.length; index += 1) {
      const ref = state.artifactRefs[index]!.ref
      if (seenRefs.has(ref)) {
        ctx.addIssue({
          code: 'custom',
          path: ['artifactRefs', index, 'ref'],
          message: `duplicate artifact reference "${ref}"`,
        })
      }
      seenRefs.add(ref)
    }
    const encodedBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (encodedBytes > MAX_CHECKPOINT_PAYLOAD_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `checkpoint payload exceeds ${MAX_CHECKPOINT_PAYLOAD_BYTES} byte budget (${encodedBytes} bytes)`,
      })
    }
  })

export type DurableCheckpointState = z.infer<typeof durableCheckpointStateSchema>

export const durableRunCheckpointSchema = z
  .strictObject({
    contractVersion: z.literal(DURABLE_CHECKPOINT_CONTRACT_VERSION),
    identity: agentRunIdentitySchema,
    invocationId: opaqueHandleSchema.nullable(),
    currentAttempt: attemptNumberSchema,
    attemptOwnerId: opaqueHandleSchema.nullable(),
    version: versionNumberSchema,
    status: runLifecycleStatusSchema,
    turn: turnCursorSchema,
    steering: steeringCursorSchema,
    capabilities: providerCapabilitiesSchema,
    artifactRefs: z.array(opaqueResultRefSchema).max(MAX_ARTIFACT_REFS_PER_CHECKPOINT),
    workspaceCommitSha: z.string().regex(COMMIT_SHA_RE).nullable(),
    cancellation: cancellationStateSchema.nullable(),
    terminal: terminalStateSchema.nullable(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .superRefine((checkpoint, ctx) => {
    const isTerminal = isTerminalRunStatus(checkpoint.status)
    if (isTerminal && (!checkpoint.terminal || checkpoint.terminal.status !== checkpoint.status)) {
      ctx.addIssue({
        code: 'custom',
        path: ['terminal'],
        message: 'terminal checkpoint must include matching terminal state',
      })
    }
    if (!isTerminal && checkpoint.terminal !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['terminal'],
        message: 'non-terminal checkpoint must not include terminal state',
      })
    }
    if (checkpoint.status === 'cancelling' && checkpoint.cancellation === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['cancellation'],
        message: 'cancelling checkpoint must include cancellation state',
      })
    }
  })

export type DurableRunCheckpoint = z.infer<typeof durableRunCheckpointSchema>

export const operationKindSchema = z.enum([
  'workspace_prepare',
  'provider_turn',
  'tool_call',
  'steering_apply',
  'artifact_publish',
  'external_write',
  'finalize',
  'custom',
])
export type OperationKind = z.infer<typeof operationKindSchema>

export const operationEffectClassSchema = z.enum(['read_only', 'idempotent_write', 'non_idempotent_write'])
export type OperationEffectClass = z.infer<typeof operationEffectClassSchema>

export const operationStatusSchema = z.enum([
  'pending',
  'in_flight',
  'unknown_outcome',
  'succeeded',
  'failed',
  'cancelled',
])
export type OperationStatus = z.infer<typeof operationStatusSchema>

export const operationOutcomeCertaintySchema = z.enum(['confirmed_not_applied', 'confirmed_applied', 'unknown'])
export type OperationOutcomeCertainty = z.infer<typeof operationOutcomeCertaintySchema>

export const durableOperationRecordSchema = z
  .strictObject({
    agentRunUid: kubeUidSchema,
    operationId: operationIdSchema,
    inputDigest: sha256HexSchema,
    kind: operationKindSchema,
    effectClass: operationEffectClassSchema,
    resumable: z.boolean(),
    status: operationStatusSchema,
    outcomeCertainty: operationOutcomeCertaintySchema,
    version: versionNumberSchema,
    createdAttempt: attemptNumberSchema,
    fencedAttempt: attemptNumberSchema,
    dispatchCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    resultRef: opaqueResultRefSchema.nullable(),
    errorCode: boundedErrorCodeSchema.nullable(),
    errorSummary: boundedErrorSummarySchema.nullable(),
    retryable: z.boolean(),
    createdAt: isoTimestampSchema,
    startedAt: isoTimestampSchema.nullable(),
    completedAt: isoTimestampSchema.nullable(),
    updatedAt: isoTimestampSchema,
  })
  .superRefine((op, ctx) => {
    if (isOperationIdEqualToDigest(op.operationId, op.inputDigest)) {
      ctx.addIssue({
        code: 'custom',
        path: ['operationId'],
        message: 'operationId must be a logical identifier distinct from inputDigest',
      })
    }
    if (op.fencedAttempt < op.createdAttempt) {
      ctx.addIssue({
        code: 'custom',
        path: ['fencedAttempt'],
        message: 'fencedAttempt cannot be less than createdAttempt',
      })
    }
    if (op.status === 'succeeded') {
      if (op.outcomeCertainty !== 'confirmed_applied') {
        ctx.addIssue({
          code: 'custom',
          path: ['outcomeCertainty'],
          message: 'succeeded operation must have outcomeCertainty confirmed_applied',
        })
      }
      if (op.completedAt === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['completedAt'],
          message: 'succeeded operation must record completedAt',
        })
      }
      if (op.resumable && op.resultRef === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['resultRef'],
          message: 'resumable succeeded operation requires an opaque resultRef with digest',
        })
      }
    }
    if (op.status === 'pending' && (op.outcomeCertainty !== 'confirmed_not_applied' || op.resultRef !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: 'pending operation must have outcomeCertainty confirmed_not_applied and null resultRef',
      })
    }
    if (
      op.status === 'unknown_outcome' &&
      (op.outcomeCertainty !== 'unknown' || op.retryable || op.dispatchCount < 1)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message:
          'unknown_outcome operation must have outcomeCertainty unknown, dispatchCount >= 1, and retryable false',
      })
    }
    if (op.status === 'failed') {
      if (op.completedAt === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['completedAt'],
          message: 'failed operation must record completedAt',
        })
      }
      if (op.outcomeCertainty === 'unknown' && op.retryable) {
        ctx.addIssue({
          code: 'custom',
          path: ['retryable'],
          message: 'failed operation with unknown outcome cannot be marked blindly retryable',
        })
      }
    }
    if (op.status === 'cancelled' && op.completedAt === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['completedAt'],
        message: 'cancelled operation must record completedAt',
      })
    }
    if (op.status === 'in_flight' && (op.dispatchCount < 1 || op.startedAt === null || op.completedAt !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: 'in_flight operation requires dispatchCount >= 1, startedAt, and null completedAt',
      })
    }
  })

export type DurableOperationRecord = z.infer<typeof durableOperationRecordSchema>

export const journalCheckpointSummarySchema = z.strictObject({
  contractVersion: z.literal(DURABLE_CHECKPOINT_CONTRACT_VERSION),
  agentRunUid: kubeUidSchema,
  specHash: sha256HexSchema,
  workspaceUid: kubeUidSchema,
  attempt: attemptNumberSchema,
  version: versionNumberSchema,
  status: runLifecycleStatusSchema,
  turnIndex: z.number().int().min(0),
  completedTurns: z.number().int().min(0),
  steeringObservedSeq: z.number().int().min(0),
  steeringAckedSeq: z.number().int().min(0),
  steeringPaused: z.boolean(),
  activeOperationId: operationIdSchema.nullable(),
  terminalStatus: terminalRunStatusSchema.nullable(),
  terminalResultSha256: sha256HexSchema.nullable(),
})

export type JournalCheckpointSummary = z.infer<typeof journalCheckpointSummarySchema>

export const toJournalCheckpointSummary = (checkpoint: DurableRunCheckpoint): JournalCheckpointSummary =>
  journalCheckpointSummarySchema.parse({
    contractVersion: checkpoint.contractVersion,
    agentRunUid: checkpoint.identity.agentRunUid,
    specHash: checkpoint.identity.specHash,
    workspaceUid: checkpoint.identity.workspaceUid,
    attempt: checkpoint.currentAttempt,
    version: checkpoint.version,
    status: checkpoint.status,
    turnIndex: checkpoint.turn.turnIndex,
    completedTurns: checkpoint.turn.completedTurns,
    steeringObservedSeq: checkpoint.steering.lastObservedSeq,
    steeringAckedSeq: checkpoint.steering.lastAckedSeq,
    steeringPaused: checkpoint.steering.paused,
    activeOperationId: checkpoint.turn.activeOperationId,
    terminalStatus: checkpoint.terminal?.status ?? null,
    terminalResultSha256: checkpoint.terminal?.resultRef?.sha256 ?? null,
  })

export const initialTurnCursor = (): TurnCursor => ({
  turnIndex: 0,
  completedTurns: 0,
  status: 'idle',
  providerSessionHandle: null,
  providerTurnHandle: null,
  activeOperationId: null,
  stateRef: null,
})

export const initialSteeringCursor = (): SteeringCursor => ({
  lastObservedSeq: 0,
  lastAckedSeq: 0,
  gateSeq: 0,
  paused: false,
  lastDirectiveId: null,
})

export const isOperationIdEqualToDigest = (operationId: string, inputDigest: string): boolean => {
  const normalizedOp = operationId.trim().toLowerCase()
  const normalizedDigest = inputDigest.trim().toLowerCase()
  return normalizedOp === normalizedDigest || normalizedOp === `sha256:${normalizedDigest}`
}

export const assertDistinctOperationIdAndInputDigest = (operationId: string, inputDigest: string): void => {
  const parsedOp = operationIdSchema.safeParse(operationId)
  if (!parsedOp.success) {
    throw new CheckpointValidationError(parsedOp.error.issues[0]?.message ?? 'Invalid operationId')
  }
  const parsedDigest = sha256HexSchema.safeParse(inputDigest)
  if (!parsedDigest.success) {
    throw new CheckpointValidationError(parsedDigest.error.issues[0]?.message ?? 'Invalid inputDigest')
  }
  if (isOperationIdEqualToDigest(parsedOp.data, parsedDigest.data)) {
    throw new CheckpointValidationError(
      'Logical operationId must be distinct from canonical inputDigest so retries preserve identity independently of payload hashes',
    )
  }
}

export const makeLogicalOperationId = (...segments: readonly string[]): string => {
  if (segments.length === 0) {
    throw new CheckpointValidationError('Logical operationId requires at least one segment')
  }
  const joined = segments
    .map((segment) => {
      const trimmed = segment.trim()
      if (!trimmed) throw new CheckpointValidationError('Logical operationId segments must be non-empty')
      return trimmed
    })
    .join(':')
  return operationIdSchema.parse(joined)
}

const canonicalizeValue = (value: unknown, ancestors: Set<object>): unknown => {
  if (value === null || value === undefined) return null
  const kind = typeof value
  if (kind === 'boolean' || kind === 'string') return value
  if (kind === 'number') {
    if (!Number.isFinite(value)) {
      throw new CheckpointValidationError('Canonical input digest does not allow NaN or non-finite numbers')
    }
    return Object.is(value, -0) ? 0 : value
  }
  if (kind !== 'object') {
    throw new CheckpointValidationError(`Canonical input digest does not support values of type "${kind}"`)
  }
  const obj = value as object
  if (ancestors.has(obj)) {
    throw new CheckpointValidationError('Canonical input digest does not support circular references')
  }
  ancestors.add(obj)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeValue(item, ancestors))
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new CheckpointValidationError('Canonical input digest requires plain JSON-compatible objects')
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    const normalized: Record<string, unknown> = {}
    for (const key of keys) {
      const entry = record[key]
      if (entry === undefined) continue
      normalized[key] = canonicalizeValue(entry, ancestors)
    }
    return normalized
  } finally {
    ancestors.delete(obj)
  }
}

export const canonicalizeJsonForDigest = (value: unknown): unknown => canonicalizeValue(value, new Set<object>())

export const computeCanonicalInputDigest = (input: unknown): string => {
  const canonical = JSON.stringify(canonicalizeJsonForDigest(input))
  return createHash('sha256').update(canonical).digest('hex')
}

export const computeBytesSha256 = (body: Uint8Array): string => createHash('sha256').update(body).digest('hex')

export const fromVerifiedArtifactReceipt = (
  receipt: {
    key: string
    sha256: string
    bytes: number
    verifiedReadback: true
  },
  options: {
    contentType?: string
    accessControl?: ResultAccessControl
  } = {},
): OpaqueResultRef =>
  opaqueResultRefSchema.parse({
    kind: 'artifact_store',
    ref: receipt.key,
    sha256: receipt.sha256,
    bytes: receipt.bytes,
    ...(options.contentType ? { contentType: options.contentType } : {}),
    accessControl: options.accessControl ?? 'agent_run_private',
    verifiedReadback: true,
  })

export type DurableCheckpointErrorCode =
  | 'NOT_FOUND'
  | 'IDENTITY_MISMATCH'
  | 'STALE_ATTEMPT'
  | 'ATTEMPT_NOT_ACTIVE'
  | 'VERSION_CONFLICT'
  | 'OPERATION_KEY_CONFLICT'
  | 'OPERATION_NOT_FOUND'
  | 'UNKNOWN_OUTCOME'
  | 'INVALID_STATE_TRANSITION'
  | 'TERMINAL_STATE_CONFLICT'
  | 'RUN_CANCELLING'
  | 'CURSOR_REGRESSION'
  | 'VALIDATION_ERROR'
  | 'MISSING_RESULT_BODY'
  | 'RESULT_BODY_DIGEST_MISMATCH'

export class DurableCheckpointError extends Error {
  constructor(
    readonly code: DurableCheckpointErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = new.target.name
  }
}

export class CheckpointValidationError extends DurableCheckpointError {
  constructor(message: string, options?: ErrorOptions) {
    super('VALIDATION_ERROR', message, options)
  }
}

export class CheckpointNotFoundError extends DurableCheckpointError {
  constructor(readonly agentRunUid: string) {
    super('NOT_FOUND', `Durable checkpoint not found for AgentRun UID ${agentRunUid}`)
  }
}

export class IdentityMismatchError extends DurableCheckpointError {
  constructor(
    readonly mismatchedFields: readonly string[],
    message = `AgentRun checkpoint identity mismatch on ${mismatchedFields.join(', ')}`,
  ) {
    super('IDENTITY_MISMATCH', message)
  }
}

export class StaleAttemptError extends DurableCheckpointError {
  constructor(
    readonly providedAttempt: number,
    readonly currentAttempt: number,
    message = `Stale AgentRun attempt ${providedAttempt} fenced by current attempt ${currentAttempt}`,
  ) {
    super('STALE_ATTEMPT', message)
  }
}

export class AttemptNotActiveError extends DurableCheckpointError {
  constructor(
    readonly providedAttempt: number,
    readonly currentAttempt: number,
  ) {
    super(
      'ATTEMPT_NOT_ACTIVE',
      `AgentRun attempt ${providedAttempt} is not active (current fenced attempt is ${currentAttempt})`,
    )
  }
}

export class CheckpointVersionConflictError extends DurableCheckpointError {
  constructor(
    readonly expectedVersion: number,
    readonly actualVersion: number,
    entity = 'checkpoint',
  ) {
    super(
      'VERSION_CONFLICT',
      `CAS conflict on durable ${entity}: expected version ${expectedVersion}, actual version ${actualVersion}`,
    )
  }
}

export class OperationKeyConflictError extends DurableCheckpointError {
  constructor(
    readonly operationId: string,
    readonly reason: string,
    readonly expectedInputDigest?: string,
    readonly actualInputDigest?: string,
  ) {
    super('OPERATION_KEY_CONFLICT', `Durable operation "${operationId}" conflict: ${reason}`)
  }
}

export class OperationNotFoundError extends DurableCheckpointError {
  constructor(readonly operationId: string) {
    super('OPERATION_NOT_FOUND', `Durable operation "${operationId}" not found`)
  }
}

export class OperationUnknownOutcomeError extends DurableCheckpointError {
  constructor(
    readonly operationId: string,
    readonly fencedAttempt: number,
    message = `Durable operation "${operationId}" from attempt ${fencedAttempt} has an unknown outcome and must be reconciled before retry`,
  ) {
    super('UNKNOWN_OUTCOME', message)
  }
}

export class InvalidStateTransitionError extends DurableCheckpointError {
  constructor(
    readonly from: string,
    readonly to: string,
    message = `Invalid durable execution transition from "${from}" to "${to}"`,
  ) {
    super('INVALID_STATE_TRANSITION', message)
  }
}

export class TerminalStateConflictError extends DurableCheckpointError {
  constructor(
    readonly currentStatus: TerminalRunStatus,
    readonly requestedStatus: string,
  ) {
    super(
      'TERMINAL_STATE_CONFLICT',
      `AgentRun checkpoint is already terminal (${currentStatus}) and cannot transition to ${requestedStatus}`,
    )
  }
}

export class RunCancellingError extends DurableCheckpointError {
  constructor(readonly agentRunUid: string) {
    super('RUN_CANCELLING', `AgentRun ${agentRunUid} is cancelling and cannot accept normal progress writes`)
  }
}

export class CursorRegressionError extends DurableCheckpointError {
  constructor(
    readonly cursor: string,
    readonly previous: number,
    readonly next: number,
  ) {
    super('CURSOR_REGRESSION', `Monotonic cursor "${cursor}" cannot regress from ${previous} to ${next}`)
  }
}

export class MissingResultBodyError extends DurableCheckpointError {
  constructor(
    readonly operationId: string,
    readonly ref: string | null,
    message = ref
      ? `Resumable step "${operationId}" body is missing at reference "${ref}"; a receipt alone cannot restore a missing body`
      : `Resumable step "${operationId}" has no result reference; a receipt alone cannot restore a missing body`,
  ) {
    super('MISSING_RESULT_BODY', message)
  }
}

export class ResultBodyDigestMismatchError extends DurableCheckpointError {
  constructor(
    readonly operationId: string,
    readonly expectedSha256: string,
    readonly actualSha256: string,
    readonly expectedBytes: number,
    readonly actualBytes: number,
  ) {
    super(
      'RESULT_BODY_DIGEST_MISMATCH',
      `Resumable step "${operationId}" body verification failed (expected sha256=${expectedSha256} bytes=${expectedBytes}, got sha256=${actualSha256} bytes=${actualBytes})`,
    )
  }
}

export type ResultBodyReader = (ref: OpaqueResultRef, identity: AgentRunIdentity) => Promise<Uint8Array | null>

/**
 * Restores and cryptographically verifies the externalized body of a completed resumable step.
 * A stored receipt alone proves prior completion and digest, never the availability of the body.
 */
export const restoreResumableStepBody = async (
  operation: DurableOperationRecord,
  identity: AgentRunIdentity,
  readBody: ResultBodyReader,
): Promise<Uint8Array> => {
  const parsedOp = durableOperationRecordSchema.parse(operation)
  const parsedIdentity = agentRunIdentitySchema.parse(identity)
  if (parsedOp.agentRunUid !== parsedIdentity.agentRunUid) {
    throw new IdentityMismatchError(['agentRunUid'])
  }
  if (parsedOp.status !== 'succeeded') {
    throw new InvalidStateTransitionError(
      parsedOp.status,
      'restore_body',
      `Step "${parsedOp.operationId}" is not succeeded`,
    )
  }
  if (!parsedOp.resultRef) {
    throw new MissingResultBodyError(parsedOp.operationId, null)
  }
  const body = await readBody(parsedOp.resultRef, parsedIdentity)
  if (body === null) {
    throw new MissingResultBodyError(parsedOp.operationId, parsedOp.resultRef.ref)
  }
  const actualSha256 = computeBytesSha256(body)
  if (body.byteLength !== parsedOp.resultRef.bytes || actualSha256 !== parsedOp.resultRef.sha256) {
    throw new ResultBodyDigestMismatchError(
      parsedOp.operationId,
      parsedOp.resultRef.sha256,
      actualSha256,
      parsedOp.resultRef.bytes,
      body.byteLength,
    )
  }
  return body
}

export type OperationReplayAction =
  | 'execute'
  | 'reuse_verified_result'
  | 'retry_with_same_operation_id'
  | 'reconcile_required'
  | 'wait_active_owner'
  | 'already_cancelled'
  | 'terminal_failure'

export const evaluateOperationReplayPolicy = (
  operation: Pick<
    DurableOperationRecord,
    'status' | 'effectClass' | 'fencedAttempt' | 'outcomeCertainty' | 'retryable'
  >,
  currentAttempt: number,
): OperationReplayAction => {
  switch (operation.status) {
    case 'pending':
      return 'execute'
    case 'succeeded':
      return 'reuse_verified_result'
    case 'cancelled':
      return 'already_cancelled'
    case 'unknown_outcome':
      return 'reconcile_required'
    case 'in_flight':
      if (operation.fencedAttempt === currentAttempt) {
        return 'wait_active_owner'
      }
      if (operation.fencedAttempt < currentAttempt) {
        return operation.effectClass === 'read_only' ? 'retry_with_same_operation_id' : 'reconcile_required'
      }
      return 'reconcile_required'
    case 'failed':
      if (operation.outcomeCertainty === 'unknown') {
        return 'reconcile_required'
      }
      return operation.outcomeCertainty === 'confirmed_not_applied' && operation.retryable
        ? 'retry_with_same_operation_id'
        : 'terminal_failure'
  }
}

export const defaultProviderCapabilities = (adapter: ProviderAdapterKind, provider?: string): ProviderCapabilities => {
  const providerName = provider?.trim() || adapter
  switch (adapter) {
    case 'codex-app-server':
      return providerCapabilitiesSchema.parse({
        provider: providerName,
        adapter: 'codex-app-server',
        durableWorkspaceResume: true,
        sessionResume: 'workspace_local',
        perTurnCheckpoints: true,
        steering: 'live_and_boundary',
        supportsReasoningEffortUpdate: true,
        supportsPauseResume: true,
        supportsInterrupt: true,
        verifiableCancellationCleanup: true,
        supportsResumableStepArtifacts: true,
        externalEffectGuarantee: 'unknown_after_interrupt',
      })
    case 'agy-cli':
      return providerCapabilitiesSchema.parse({
        provider: providerName,
        adapter: 'agy-cli',
        durableWorkspaceResume: true,
        sessionResume: 'workspace_local',
        perTurnCheckpoints: true,
        steering: 'interrupt_and_boundary',
        supportsReasoningEffortUpdate: false,
        supportsPauseResume: true,
        supportsInterrupt: true,
        verifiableCancellationCleanup: true,
        supportsResumableStepArtifacts: true,
        externalEffectGuarantee: 'unknown_after_interrupt',
      })
    case 'exec':
      return providerCapabilitiesSchema.parse({
        provider: providerName,
        adapter: 'exec',
        durableWorkspaceResume: true,
        sessionResume: 'none',
        perTurnCheckpoints: false,
        steering: 'none',
        supportsReasoningEffortUpdate: false,
        supportsPauseResume: false,
        supportsInterrupt: false,
        verifiableCancellationCleanup: false,
        supportsResumableStepArtifacts: true,
        externalEffectGuarantee: 'unknown_after_interrupt',
      })
    case 'custom':
      return providerCapabilitiesSchema.parse({
        provider: providerName,
        adapter: 'custom',
        durableWorkspaceResume: false,
        sessionResume: 'none',
        perTurnCheckpoints: false,
        steering: 'none',
        supportsReasoningEffortUpdate: false,
        supportsPauseResume: false,
        supportsInterrupt: false,
        verifiableCancellationCleanup: false,
        supportsResumableStepArtifacts: false,
        externalEffectGuarantee: 'unknown_after_interrupt',
      })
  }
}

export const resolveProviderCapabilities = (
  adapter: ProviderAdapterKind,
  provider: string,
  overrides: Partial<Omit<ProviderCapabilities, 'adapter' | 'provider'>> = {},
): ProviderCapabilities =>
  providerCapabilitiesSchema.parse({
    ...defaultProviderCapabilities(adapter, provider),
    ...overrides,
    provider,
    adapter,
  })

export type ProviderCapabilityRequirement = Partial<
  Pick<
    ProviderCapabilities,
    | 'durableWorkspaceResume'
    | 'sessionResume'
    | 'perTurnCheckpoints'
    | 'steering'
    | 'supportsReasoningEffortUpdate'
    | 'supportsPauseResume'
    | 'supportsInterrupt'
    | 'verifiableCancellationCleanup'
    | 'supportsResumableStepArtifacts'
    | 'externalEffectGuarantee'
  >
>

const STEERING_RANK: Record<SteeringCapability, number> = {
  none: 0,
  boundary_only: 1,
  interrupt_and_boundary: 2,
  live_and_boundary: 3,
}

export const evaluateProviderCapabilities = (
  capabilities: ProviderCapabilities,
  requirements: ProviderCapabilityRequirement,
): { satisfied: boolean; unsatisfied: string[] } => {
  const parsed = providerCapabilitiesSchema.parse(capabilities)
  const unsatisfied: string[] = []
  const booleanKeys = [
    'durableWorkspaceResume',
    'perTurnCheckpoints',
    'supportsReasoningEffortUpdate',
    'supportsPauseResume',
    'supportsInterrupt',
    'verifiableCancellationCleanup',
    'supportsResumableStepArtifacts',
  ] as const

  for (const key of booleanKeys) {
    if (requirements[key] === true && !parsed[key]) {
      unsatisfied.push(`${key} required`)
    }
  }
  if (requirements.steering !== undefined && STEERING_RANK[parsed.steering] < STEERING_RANK[requirements.steering]) {
    unsatisfied.push(`steering >= ${requirements.steering} required (actual: ${parsed.steering})`)
  }
  if (requirements.sessionResume !== undefined && parsed.sessionResume !== requirements.sessionResume) {
    unsatisfied.push(`sessionResume ${requirements.sessionResume} required (actual: ${parsed.sessionResume})`)
  }
  if (
    requirements.externalEffectGuarantee !== undefined &&
    parsed.externalEffectGuarantee !== requirements.externalEffectGuarantee
  ) {
    unsatisfied.push(
      `externalEffectGuarantee ${requirements.externalEffectGuarantee} required (actual: ${parsed.externalEffectGuarantee})`,
    )
  }

  return { satisfied: unsatisfied.length === 0, unsatisfied }
}

export type SteeringDeliverySupport =
  | { supported: true; delivery: 'live' | 'boundary' | 'gate' }
  | { supported: false; reason: string }

export const canApplySteeringMode = (
  capabilities: ProviderCapabilities,
  mode: 'steer' | 'interrupt' | 'pause' | 'resume',
  options: { hasEffort?: boolean } = {},
): SteeringDeliverySupport => {
  const parsed = providerCapabilitiesSchema.parse(capabilities)
  if (parsed.steering === 'none') {
    return { supported: false, reason: `Provider "${parsed.provider}" does not support steering` }
  }
  if (options.hasEffort && !parsed.supportsReasoningEffortUpdate) {
    return { supported: false, reason: `Provider "${parsed.provider}" does not support reasoning effort updates` }
  }
  if (mode === 'pause' || mode === 'resume') {
    return parsed.supportsPauseResume
      ? { supported: true, delivery: 'gate' }
      : { supported: false, reason: `Provider "${parsed.provider}" does not support pause/resume gates` }
  }
  if (mode === 'interrupt') {
    return parsed.supportsInterrupt
      ? { supported: true, delivery: 'live' }
      : { supported: false, reason: `Provider "${parsed.provider}" does not support live turn interruption` }
  }
  return {
    supported: true,
    delivery: parsed.steering === 'live_and_boundary' ? 'live' : 'boundary',
  }
}

export type SessionResumeAssessment =
  | {
      resumable: true
      mode: Exclude<SessionResumeScope, 'none'>
      handle: string | null
      stateRef: OpaqueResultRef | null
    }
  | { resumable: false; reason: string }

export const assessSessionResume = (
  capabilities: ProviderCapabilities,
  checkpoint: DurableRunCheckpoint,
  currentWorkspaceUid: string,
): SessionResumeAssessment => {
  const parsedCaps = providerCapabilitiesSchema.parse(capabilities)
  const parsedCheckpoint = durableRunCheckpointSchema.parse(checkpoint)
  if (isTerminalRunStatus(parsedCheckpoint.status)) {
    return { resumable: false, reason: `Run is already terminal (${parsedCheckpoint.status})` }
  }
  if (parsedCheckpoint.status === 'cancelling') {
    return { resumable: false, reason: 'Run is cancelling' }
  }
  if (parsedCheckpoint.identity.workspaceUid !== currentWorkspaceUid) {
    return { resumable: false, reason: 'Workspace UID mismatch prevents safe resume' }
  }
  if (parsedCaps.sessionResume === 'none') {
    return { resumable: false, reason: `Provider "${parsedCaps.provider}" does not support session resume` }
  }
  if (parsedCaps.sessionResume === 'checkpoint_ref') {
    if (!parsedCheckpoint.turn.stateRef) {
      return { resumable: false, reason: 'Checkpoint has no externalized turn stateRef to restore' }
    }
    return {
      resumable: true,
      mode: 'checkpoint_ref',
      handle: parsedCheckpoint.turn.providerSessionHandle,
      stateRef: parsedCheckpoint.turn.stateRef,
    }
  }
  if (!parsedCheckpoint.turn.providerSessionHandle) {
    return { resumable: false, reason: 'Checkpoint has no providerSessionHandle recorded yet' }
  }
  return {
    resumable: true,
    mode: parsedCaps.sessionResume,
    handle: parsedCheckpoint.turn.providerSessionHandle,
    stateRef: parsedCheckpoint.turn.stateRef,
  }
}
