import { z } from 'zod'

import { MAX_RUNNER_ARTIFACT_BYTES, RUNNER_ARTIFACT_SHA256_RE } from '../../../runner-artifacts'
import { steeringNamespaceSchema, steeringRunNameSchema } from '../../../steering/schema'
import { sha256Hex, stableJsonStringifyForHash } from '../../agents-controller/template-hash'

export const MANAGED_WORKFLOW_NAME = 'ManagedAgentRunExecution'
export const RESTATE_MANAGED_EXECUTION_INVOKE_PATH = `/invoke/${MANAGED_WORKFLOW_NAME}/run`

export const MAX_JOURNAL_STRING_BYTES = 256
export const MAX_MANAGED_STEPS = 100
export const MAX_MANAGED_TOOL_CALLS = 500
export const DEFAULT_APPROVAL_TIMEOUT_MS = 15 * 60 * 1000
export const MAX_APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1000
export const DEFAULT_RECONCILIATION_WAIT_MS = 0
export const MAX_RECONCILIATION_WAIT_MS = 24 * 60 * 60 * 1000

const KUBE_UID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/
const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const LOGICAL_STEP_ID_RE = /^[a-z0-9][a-z0-9:_-]{0,95}$/
const OPERATION_ID_RE = /^op_[a-f0-9]{32}$/
const CHECKPOINT_REF_ID_RE = /^chk_[a-f0-9]{32}$/
const APPROVAL_ID_RE = /^apr_[a-f0-9]{32}$/
const ACTOR_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/

export const workspaceUidSchema = z.string().regex(KUBE_UID_RE)
export const providerNameSchema = z.string().regex(PROVIDER_NAME_RE)
export const toolNameSchema = z.string().regex(TOOL_NAME_RE)
export const logicalStepIdSchema = z.string().regex(LOGICAL_STEP_ID_RE)
export const operationIdSchema = z.string().regex(OPERATION_ID_RE)
export const checkpointRefIdSchema = z.string().regex(CHECKPOINT_REF_ID_RE)
export const approvalIdSchema = z.string().regex(APPROVAL_ID_RE)
export const sha256HexSchema = z.string().regex(RUNNER_ARTIFACT_SHA256_RE)
export const attemptGenerationSchema = z.number().int().min(1).max(1_000_000)
export const actorRefSchema = z.string().regex(ACTOR_REF_RE)
export const invocationIdSchema = z.string().trim().min(1).max(256)

export const effectClassSchema = z.enum(['read_only', 'idempotent_write', 'non_idempotent_write'])
export type EffectClass = z.infer<typeof effectClassSchema>

export const checkpointKindSchema = z.enum([
  'run_input',
  'model_request',
  'model_response',
  'tool_request',
  'tool_result',
  'approval_context',
])
export type CheckpointKind = z.infer<typeof checkpointKindSchema>

/**
 * Opaque, access-controlled checkpoint reference recorded in the Restate journal.
 * Carries no storage URL, bucket name, prompt text, model text, tool output, or auth material.
 */
export const checkpointRefSchema = z.strictObject({
  version: z.literal(1),
  refId: checkpointRefIdSchema,
  kind: checkpointKindSchema,
  sha256: sha256HexSchema,
  bytes: z.number().int().min(1).max(MAX_RUNNER_ARTIFACT_BYTES),
  contentType: z.literal('application/json'),
  verifiedReadback: z.literal(true),
})
export type CheckpointRef = z.infer<typeof checkpointRefSchema>

export const managedTokenUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative(),
})
export type ManagedTokenUsage = z.infer<typeof managedTokenUsageSchema>

export const managedWriterFenceSchema = z.strictObject({
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  uid: z.uuid(),
  workspaceUid: workspaceUidSchema,
  attemptGeneration: attemptGenerationSchema,
  invocationId: invocationIdSchema,
})
export type ManagedWriterFence = z.infer<typeof managedWriterFenceSchema>

export const managedExecutionLimitsSchema = z.strictObject({
  maxSteps: z.number().int().min(1).max(MAX_MANAGED_STEPS),
  maxToolCalls: z.number().int().min(0).max(MAX_MANAGED_TOOL_CALLS),
  approvalTimeoutMs: z.number().int().min(1_000).max(MAX_APPROVAL_TIMEOUT_MS).default(DEFAULT_APPROVAL_TIMEOUT_MS),
  reconciliationWaitMs: z.number().int().min(0).max(MAX_RECONCILIATION_WAIT_MS).default(DEFAULT_RECONCILIATION_WAIT_MS),
})
export type ManagedExecutionLimits = z.infer<typeof managedExecutionLimitsSchema>

export const managedRunInputSchema = z.strictObject({
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  uid: z.uuid(),
  workspaceUid: workspaceUidSchema,
  attemptGeneration: attemptGenerationSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  initialInputRef: checkpointRefSchema.refine((ref) => ref.kind === 'run_input', {
    message: 'initialInputRef must have kind "run_input"',
  }),
  limits: managedExecutionLimitsSchema,
})
export type ManagedRunInput = z.infer<typeof managedRunInputSchema>

export const fenceReasonCodeSchema = z.enum([
  'workspace_mismatch',
  'stale_attempt_generation',
  'run_superseded',
  'run_deleting',
])
export type FenceReasonCode = z.infer<typeof fenceReasonCodeSchema>

export const authorityReasonCodeSchema = z.enum(['authority_denied', 'spec_hash_mismatch', 'approval_authority_denied'])
export type AuthorityReasonCode = z.infer<typeof authorityReasonCodeSchema>

export const checkpointUnreadableReasonCodeSchema = z.enum(['checkpoint_body_missing', 'checkpoint_digest_mismatch'])
export type CheckpointUnreadableReasonCode = z.infer<typeof checkpointUnreadableReasonCodeSchema>

export const managedToolCallDescriptorSchema = z.strictObject({
  logicalStepId: logicalStepIdSchema,
  operationId: operationIdSchema,
  toolName: toolNameSchema,
  effectClass: effectClassSchema,
  requiresApproval: z.boolean(),
  inputDigest: sha256HexSchema,
  inputRef: checkpointRefSchema.refine((ref) => ref.kind === 'tool_request', {
    message: 'tool inputRef must have kind "tool_request"',
  }),
})
export type ManagedToolCallDescriptor = z.infer<typeof managedToolCallDescriptorSchema>

export const managedModelStepRequestSchema = z.strictObject({
  fence: managedWriterFenceSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  step: z.number().int().min(1).max(MAX_MANAGED_STEPS),
  logicalStepId: logicalStepIdSchema,
  operationId: operationIdSchema,
  inputDigest: sha256HexSchema,
  initialInputRef: checkpointRefSchema,
  transcriptRefs: z.array(checkpointRefSchema).max(MAX_MANAGED_STEPS + MAX_MANAGED_TOOL_CALLS),
})
export type ManagedModelStepRequest = z.infer<typeof managedModelStepRequestSchema>

export const managedModelStepReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('completed'),
    operationId: operationIdSchema,
    logicalStepId: logicalStepIdSchema,
    inputDigest: sha256HexSchema,
    responseRef: checkpointRefSchema.refine((ref) => ref.kind === 'model_response', {
      message: 'responseRef must have kind "model_response"',
    }),
    decision: z.enum(['final', 'tool_calls']),
    toolCalls: z.array(managedToolCallDescriptorSchema).max(64),
    usage: managedTokenUsageSchema.optional(),
  }),
  z.strictObject({
    status: z.literal('fenced'),
    reasonCode: fenceReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('authority_revoked'),
    reasonCode: authorityReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('checkpoint_unreadable'),
    reasonCode: checkpointUnreadableReasonCodeSchema,
    missingRefId: checkpointRefIdSchema,
  }),
])
export type ManagedModelStepReceipt = z.infer<typeof managedModelStepReceiptSchema>

export const managedApprovalEvidenceSchema = z.strictObject({
  approvalId: approvalIdSchema,
  authorizationReceiptId: z.uuid(),
  actorRef: actorRefSchema,
  decidedAt: z.iso.datetime({ offset: true }),
  attemptGeneration: attemptGenerationSchema,
})
export type ManagedApprovalEvidence = z.infer<typeof managedApprovalEvidenceSchema>

export const managedToolStepRequestSchema = z.strictObject({
  fence: managedWriterFenceSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  step: z.number().int().min(1).max(MAX_MANAGED_STEPS),
  call: managedToolCallDescriptorSchema,
  approvalEvidence: managedApprovalEvidenceSchema.optional(),
})
export type ManagedToolStepRequest = z.infer<typeof managedToolStepRequestSchema>

export const managedToolStepReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('completed'),
    operationId: operationIdSchema,
    logicalStepId: logicalStepIdSchema,
    toolName: toolNameSchema,
    effectClass: effectClassSchema,
    inputDigest: sha256HexSchema,
    resultRef: checkpointRefSchema.refine((ref) => ref.kind === 'tool_result', {
      message: 'resultRef must have kind "tool_result"',
    }),
    adoptedFromReconciliation: z.boolean().optional(),
  }),
  z.strictObject({
    status: z.literal('denied'),
    operationId: operationIdSchema,
    logicalStepId: logicalStepIdSchema,
    toolName: toolNameSchema,
    effectClass: effectClassSchema,
    inputDigest: sha256HexSchema,
    resultRef: checkpointRefSchema.refine((ref) => ref.kind === 'tool_result', {
      message: 'resultRef must have kind "tool_result"',
    }),
    reasonCode: z.enum(['approval_denied', 'approval_expired', 'policy_denied']),
  }),
  z.strictObject({
    status: z.literal('unknown_outcome'),
    operationId: operationIdSchema,
    logicalStepId: logicalStepIdSchema,
    toolName: toolNameSchema,
    effectClass: effectClassSchema,
    inputDigest: sha256HexSchema,
    reasonCode: z.enum(['dispatch_outcome_unknown', 'reconciliation_inconclusive']),
  }),
  z.strictObject({
    status: z.literal('fenced'),
    reasonCode: fenceReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('authority_revoked'),
    reasonCode: authorityReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('checkpoint_unreadable'),
    reasonCode: checkpointUnreadableReasonCodeSchema,
    missingRefId: checkpointRefIdSchema,
  }),
])
export type ManagedToolStepReceipt = z.infer<typeof managedToolStepReceiptSchema>

export const managedApprovalPublishRequestSchema = z.strictObject({
  fence: managedWriterFenceSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  approvalId: approvalIdSchema,
  call: managedToolCallDescriptorSchema,
  timeoutMs: z.number().int().min(1_000).max(MAX_APPROVAL_TIMEOUT_MS),
})
export type ManagedApprovalPublishRequest = z.infer<typeof managedApprovalPublishRequestSchema>

export const managedApprovalPublishReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('published'),
    approvalId: approvalIdSchema,
  }),
  z.strictObject({
    status: z.literal('fenced'),
    reasonCode: fenceReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('authority_revoked'),
    reasonCode: authorityReasonCodeSchema,
  }),
])
export type ManagedApprovalPublishReceipt = z.infer<typeof managedApprovalPublishReceiptSchema>

export const managedDeniedToolRecordRequestSchema = z.strictObject({
  fence: managedWriterFenceSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  call: managedToolCallDescriptorSchema,
  reasonCode: z.enum(['approval_denied', 'approval_expired', 'policy_denied']),
  approvalId: approvalIdSchema.optional(),
  authorizationReceiptId: z.uuid().optional(),
})
export type ManagedDeniedToolRecordRequest = z.infer<typeof managedDeniedToolRecordRequestSchema>

export const managedApprovalDecisionSchema = z.strictObject({
  approvalId: approvalIdSchema,
  operationId: operationIdSchema,
  inputDigest: sha256HexSchema,
  decision: z.enum(['approved', 'denied']),
  actorRef: actorRefSchema,
  authorizationReceiptId: z.uuid(),
  decidedAt: z.iso.datetime({ offset: true }),
  attemptGeneration: attemptGenerationSchema,
})
export type ManagedApprovalDecision = z.infer<typeof managedApprovalDecisionSchema>

export const managedInterruptReasonCodeSchema = z.enum([
  'operator_cancelled',
  'operator_paused',
  'policy_revoked',
  'budget_exceeded',
  'workspace_draining',
])
export type ManagedInterruptReasonCode = z.infer<typeof managedInterruptReasonCodeSchema>

export const managedInterruptCommandSchema = z.strictObject({
  commandId: z.uuid(),
  mode: z.enum(['cancel', 'pause']),
  actorRef: actorRefSchema,
  authorizationReceiptId: z.uuid(),
  reasonCode: managedInterruptReasonCodeSchema,
  requestedAt: z.iso.datetime({ offset: true }),
})
export type ManagedInterruptCommand = z.infer<typeof managedInterruptCommandSchema>

export const managedResumeCommandSchema = z.strictObject({
  commandId: z.uuid(),
  pauseEpoch: z.number().int().min(1),
  nextAttemptGeneration: attemptGenerationSchema,
  actorRef: actorRefSchema,
  authorizationReceiptId: z.uuid(),
  requestedAt: z.iso.datetime({ offset: true }),
})
export type ManagedResumeCommand = z.infer<typeof managedResumeCommandSchema>

export const managedStopRequestSchema = z.strictObject({
  fence: managedWriterFenceSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  command: managedInterruptCommandSchema,
  inFlightOperationId: operationIdSchema.optional(),
})
export type ManagedStopRequest = z.infer<typeof managedStopRequestSchema>

export const managedStopReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('stopped'),
    fencedGeneration: attemptGenerationSchema,
    inFlightOperationId: operationIdSchema.optional(),
    inFlightOutcome: z.enum(['none', 'not_started', 'stopped', 'completed']),
  }),
  z.strictObject({
    status: z.literal('stop_unverified'),
    fencedGeneration: attemptGenerationSchema,
    inFlightOperationId: operationIdSchema.optional(),
    inFlightOutcome: z.enum(['unknown', 'still_running']),
  }),
  z.strictObject({
    status: z.literal('fenced'),
    reasonCode: fenceReasonCodeSchema,
  }),
])
export type ManagedStopReceipt = z.infer<typeof managedStopReceiptSchema>

export const managedAdvanceFenceRequestSchema = z.strictObject({
  fence: managedWriterFenceSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  nextAttemptGeneration: attemptGenerationSchema,
  authorizationReceiptId: z.uuid(),
  actorRef: actorRefSchema,
  checkpointRefsToVerify: z.array(checkpointRefSchema).max(MAX_MANAGED_STEPS + MAX_MANAGED_TOOL_CALLS + 1),
})
export type ManagedAdvanceFenceRequest = z.infer<typeof managedAdvanceFenceRequestSchema>

export const managedAdvanceFenceReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('advanced'),
    attemptGeneration: attemptGenerationSchema,
  }),
  z.strictObject({
    status: z.literal('fenced'),
    reasonCode: fenceReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('authority_revoked'),
    reasonCode: authorityReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('checkpoint_unreadable'),
    reasonCode: checkpointUnreadableReasonCodeSchema,
    missingRefId: checkpointRefIdSchema,
  }),
])
export type ManagedAdvanceFenceReceipt = z.infer<typeof managedAdvanceFenceReceiptSchema>

export const managedReconcileResolutionSchema = z
  .strictObject({
    operationId: operationIdSchema,
    inputDigest: sha256HexSchema,
    attemptGeneration: attemptGenerationSchema,
    action: z.enum(['adopt_verified_result', 'confirm_not_started_retry', 'abort_run']),
    resultRef: checkpointRefSchema.optional(),
    nextAttemptGeneration: attemptGenerationSchema,
    actorRef: actorRefSchema,
    authorizationReceiptId: z.uuid(),
    decidedAt: z.iso.datetime({ offset: true }),
  })
  .refine((value) => value.nextAttemptGeneration > value.attemptGeneration, {
    path: ['nextAttemptGeneration'],
    message: 'nextAttemptGeneration must be strictly greater than attemptGeneration',
  })
  .refine((value) => (value.action === 'adopt_verified_result' ? value.resultRef?.kind === 'tool_result' : true), {
    path: ['resultRef'],
    message: 'adopt_verified_result requires a verified tool_result CheckpointRef',
  })
export type ManagedReconcileResolution = z.infer<typeof managedReconcileResolutionSchema>

export const managedApplyReconcileRequestSchema = z.strictObject({
  fence: managedWriterFenceSchema,
  provider: providerNameSchema,
  specHash: sha256HexSchema,
  call: managedToolCallDescriptorSchema,
  resolution: managedReconcileResolutionSchema,
})
export type ManagedApplyReconcileRequest = z.infer<typeof managedApplyReconcileRequestSchema>

export const managedApplyReconcileReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('adopted'),
    attemptGeneration: attemptGenerationSchema,
    resultRef: checkpointRefSchema.refine((ref) => ref.kind === 'tool_result', {
      message: 'resultRef must have kind "tool_result"',
    }),
  }),
  z.strictObject({
    status: z.literal('retry_allowed'),
    attemptGeneration: attemptGenerationSchema,
  }),
  z.strictObject({
    status: z.literal('aborted'),
    attemptGeneration: attemptGenerationSchema,
  }),
  z.strictObject({
    status: z.literal('fenced'),
    reasonCode: fenceReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('authority_revoked'),
    reasonCode: authorityReasonCodeSchema,
  }),
  z.strictObject({
    status: z.literal('checkpoint_unreadable'),
    reasonCode: checkpointUnreadableReasonCodeSchema,
    missingRefId: checkpointRefIdSchema,
  }),
])
export type ManagedApplyReconcileReceipt = z.infer<typeof managedApplyReconcileReceiptSchema>

export const pendingApprovalStateSchema = z.strictObject({
  approvalId: approvalIdSchema,
  operationId: operationIdSchema,
  logicalStepId: logicalStepIdSchema,
  toolName: toolNameSchema,
  effectClass: effectClassSchema,
  inputDigest: sha256HexSchema,
  inputRef: checkpointRefSchema,
  attemptGeneration: attemptGenerationSchema,
})
export type PendingApprovalState = z.infer<typeof pendingApprovalStateSchema>

export const unknownOutcomeStateSchema = z.strictObject({
  operationId: operationIdSchema,
  logicalStepId: logicalStepIdSchema,
  toolName: toolNameSchema,
  effectClass: effectClassSchema,
  inputDigest: sha256HexSchema,
  attemptGeneration: attemptGenerationSchema,
  reasonCode: z.enum(['dispatch_outcome_unknown', 'reconciliation_inconclusive']),
})
export type UnknownOutcomeState = z.infer<typeof unknownOutcomeStateSchema>

export const managedWorkflowPhaseSchema = z.enum([
  'Running',
  'WaitingApproval',
  'Paused',
  'NeedsReconciliation',
  'Succeeded',
  'Failed',
  'Cancelled',
  'Stopped',
])
export type ManagedWorkflowPhase = z.infer<typeof managedWorkflowPhaseSchema>

export const managedWorkflowStateSchema = z.strictObject({
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  uid: z.uuid(),
  provider: providerNameSchema,
  workspaceUid: workspaceUidSchema,
  attemptGeneration: attemptGenerationSchema,
  phase: managedWorkflowPhaseSchema,
  step: z.number().int().min(0).max(MAX_MANAGED_STEPS),
  pauseEpoch: z.number().int().min(0),
  toolCallsExecuted: z.number().int().min(0).max(MAX_MANAGED_TOOL_CALLS),
  transcriptRefs: z.array(checkpointRefSchema).max(MAX_MANAGED_STEPS + MAX_MANAGED_TOOL_CALLS),
  pendingApproval: pendingApprovalStateSchema.nullable(),
  unknownOutcome: unknownOutcomeStateSchema.nullable(),
  finalOutputRef: checkpointRefSchema.nullable(),
  terminalReasonCode: z
    .enum([
      'completed',
      'max_steps_exceeded',
      'tool_budget_exceeded',
      'operator_cancelled',
      'operator_paused',
      'policy_revoked',
      'budget_exceeded',
      'workspace_draining',
      'stop_unverified',
      'unknown_write_outcome',
      'checkpoint_body_missing',
      'checkpoint_digest_mismatch',
      'workspace_mismatch',
      'stale_attempt_generation',
      'run_superseded',
      'run_deleting',
      'authority_denied',
      'spec_hash_mismatch',
      'approval_authority_denied',
      'reconciliation_aborted',
    ])
    .nullable(),
})
export type ManagedWorkflowState = z.infer<typeof managedWorkflowStateSchema>

export const managedWorkflowOutcomeSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('completed'),
    phase: z.literal('Succeeded'),
    finalOutputRef: checkpointRefSchema,
    stepsCompleted: z.number().int().min(1).max(MAX_MANAGED_STEPS),
    toolCallsExecuted: z.number().int().min(0).max(MAX_MANAGED_TOOL_CALLS),
    attemptGeneration: attemptGenerationSchema,
  }),
  z.strictObject({
    outcome: z.literal('cancelled'),
    phase: z.literal('Cancelled'),
    reasonCode: managedInterruptReasonCodeSchema,
    fencedGeneration: attemptGenerationSchema,
    cleanupVerified: z.literal(true),
  }),
  z.strictObject({
    outcome: z.literal('needs_reconciliation'),
    phase: z.literal('NeedsReconciliation'),
    reasonCode: z.enum([
      'unknown_write_outcome',
      'stop_unverified',
      'checkpoint_body_missing',
      'checkpoint_digest_mismatch',
    ]),
    operationId: operationIdSchema.optional(),
    missingRefId: checkpointRefIdSchema.optional(),
    attemptGeneration: attemptGenerationSchema,
  }),
  z.strictObject({
    outcome: z.literal('stopped'),
    phase: z.literal('Stopped'),
    reasonCode: fenceReasonCodeSchema,
    attemptGeneration: attemptGenerationSchema,
  }),
  z.strictObject({
    outcome: z.literal('failed'),
    phase: z.literal('Failed'),
    reasonCode: z.enum([
      'max_steps_exceeded',
      'tool_budget_exceeded',
      'authority_denied',
      'spec_hash_mismatch',
      'approval_authority_denied',
      'reconciliation_aborted',
    ]),
    attemptGeneration: attemptGenerationSchema,
  }),
])
export type ManagedWorkflowOutcome = z.infer<typeof managedWorkflowOutcomeSchema>

export class OperationInputConflictError extends Error {
  readonly statusCode = 409

  constructor(
    readonly agentRunUid: string,
    readonly operationId: string,
    message = `Operation ${operationId} for AgentRun ${agentRunUid} conflicts with its previously recorded input digest`,
  ) {
    super(message)
    this.name = 'OperationInputConflictError'
  }
}

export class WorkspaceFenceError extends Error {
  readonly statusCode = 409

  constructor(
    readonly reasonCode: FenceReasonCode,
    message: string,
  ) {
    super(message)
    this.name = 'WorkspaceFenceError'
  }
}

export class CheckpointBodyMissingError extends Error {
  readonly statusCode = 404

  constructor(
    readonly refId: string,
    message = `Checkpoint body for opaque reference ${refId} is missing; a journal receipt cannot restore a missing body`,
  ) {
    super(message)
    this.name = 'CheckpointBodyMissingError'
  }
}

export class CheckpointDigestMismatchError extends Error {
  readonly statusCode = 409

  constructor(
    readonly refId: string,
    message = `Checkpoint body for opaque reference ${refId} failed byte-length or SHA-256 verification`,
  ) {
    super(message)
    this.name = 'CheckpointDigestMismatchError'
  }
}

export class CheckpointAccessDeniedError extends Error {
  readonly statusCode = 403

  constructor(message = 'Checkpoint reference is outside the authenticated AgentRun access scope') {
    super(message)
    this.name = 'CheckpointAccessDeniedError'
  }
}

export class JournalPrivacyViolationError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`Restate journal privacy violation at ${path}: ${reason}`)
    this.name = 'JournalPrivacyViolationError'
  }
}

export const modelLogicalStepId = (step: number): string => {
  if (!Number.isInteger(step) || step < 1 || step > MAX_MANAGED_STEPS) {
    throw new RangeError(`Invalid managed model step index: ${step}`)
  }
  return `step-${String(step).padStart(4, '0')}-model`
}

export const toolLogicalStepId = (step: number, callIndex: number): string => {
  if (!Number.isInteger(step) || step < 1 || step > MAX_MANAGED_STEPS) {
    throw new RangeError(`Invalid managed tool step index: ${step}`)
  }
  if (!Number.isInteger(callIndex) || callIndex < 0 || callIndex > 999) {
    throw new RangeError(`Invalid managed tool call index: ${callIndex}`)
  }
  return `step-${String(step).padStart(4, '0')}-tool-${String(callIndex).padStart(3, '0')}`
}

export const deriveManagedOperationId = (agentRunUid: string, logicalStepId: string): string => {
  const uid = z.uuid().parse(agentRunUid)
  const stepId = logicalStepIdSchema.parse(logicalStepId)
  return `op_${sha256Hex(`managed-agent-run-op:v1:${uid}\0${stepId}`).slice(0, 32)}`
}

export const deriveCheckpointRefId = (agentRunUid: string, operationId: string, kind: CheckpointKind): string => {
  const uid = z.uuid().parse(agentRunUid)
  const op = operationIdSchema.parse(operationId)
  const parsedKind = checkpointKindSchema.parse(kind)
  return `chk_${sha256Hex(`managed-agent-run-chk:v1:${uid}\0${op}\0${parsedKind}`).slice(0, 32)}`
}

export const deriveRunInputCheckpointRefId = (agentRunUid: string, specHash: string): string => {
  const uid = z.uuid().parse(agentRunUid)
  const hash = sha256HexSchema.parse(specHash)
  return `chk_${sha256Hex(`managed-agent-run-input:v1:${uid}\0${hash}`).slice(0, 32)}`
}

export const deriveApprovalId = (agentRunUid: string, operationId: string, inputDigest: string): string => {
  const uid = z.uuid().parse(agentRunUid)
  const op = operationIdSchema.parse(operationId)
  const digest = sha256HexSchema.parse(inputDigest)
  return `apr_${sha256Hex(`managed-agent-run-apr:v1:${uid}\0${op}\0${digest}`).slice(0, 32)}`
}

export const computeCanonicalInputDigest = (value: unknown): string => sha256Hex(stableJsonStringifyForHash(value))

const FORBIDDEN_JOURNAL_KEYS = new Set([
  'prompt',
  'systemprompt',
  'messages',
  'message',
  'content',
  'text',
  'reasoning',
  'output',
  'arguments',
  'args',
  'headers',
  'authorization',
  'token',
  'jwt',
  'secret',
  'password',
  'apikey',
  'accesskey',
  'secretkey',
  'cookie',
  'bearer',
  'refreshtoken',
  'privatekey',
  'body',
  'stdout',
  'stderr',
  'transcript',
  'credential',
  'credentials',
  'storageurl',
  's3url',
  'url',
  'key',
])

const FORBIDDEN_STRING_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i, reason: 'contains bearer token' },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/, reason: 'contains JWT' },
  { pattern: /AWS4-HMAC-SHA256/, reason: 'contains AWS SigV4 authorization' },
  { pattern: /-----BEGIN [A-Z0-9 ]+-----/, reason: 'contains PEM cryptographic material' },
  { pattern: /\b(?:sk-|ghp_|gho_|ghu_|ghs_|xoxb-|AKIA[0-9A-Z]{16})/, reason: 'contains credential prefix' },
  { pattern: /\b(?:s3|https?):\/\//i, reason: 'contains raw storage or HTTP URL instead of opaque refId' },
]

const normalizeKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '')

const inspectJournalValue = (value: unknown, path: string, seen: Set<object>): void => {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return
  }
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > MAX_JOURNAL_STRING_BYTES) {
      throw new JournalPrivacyViolationError(path, `string exceeds ${MAX_JOURNAL_STRING_BYTES} byte journal budget`)
    }
    for (const { pattern, reason } of FORBIDDEN_STRING_PATTERNS) {
      if (pattern.test(value)) {
        throw new JournalPrivacyViolationError(path, reason)
      }
    }
    return
  }
  if (typeof value !== 'object') {
    throw new JournalPrivacyViolationError(path, `unsupported journal value type ${typeof value}`)
  }
  if (seen.has(value)) {
    throw new JournalPrivacyViolationError(path, 'circular reference is not allowed in journal payloads')
  }
  seen.add(value)
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      inspectJournalValue(value[index], `${path}[${index}]`, seen)
    }
    return
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_JOURNAL_KEYS.has(normalizeKey(key))) {
      throw new JournalPrivacyViolationError(`${path}.${key}`, `forbidden journal key "${key}"`)
    }
    inspectJournalValue(entry, `${path}.${key}`, seen)
  }
}

/**
 * Defense-in-depth runtime guard ensuring no auth material, raw URLs, prompts,
 * model text, or tool bodies can cross into Restate's durable journal or K/V state.
 */
export const assertJournalSafePayload = <T>(value: T, label = 'journal'): T => {
  inspectJournalValue(value, label, new Set())
  return value
}
