import { createHash } from 'node:crypto'

import { stableJsonStringifyForHash } from '@proompteng/agent-contracts'
import { z } from 'zod'

import { RUNNER_ARTIFACT_SHA256_RE } from '../../runner-artifacts'
import {
  steeringAckSchema,
  steeringDirectiveIdSchema,
  steeringNamespaceSchema,
  steeringRunNameSchema,
} from '../../steering/schema'

export const AGENT_RUN_TOOLS_AUDIENCE = 'agents.proompteng.ai/agent-run-tools'
export const AGENT_RUN_TOOLS_MOUNT_PATH = '/var/run/secrets/agents-run-tools'
export const AGENT_RUN_TOOLS_GATEWAY_NAME = 'agents-run-tools-gateway'
export const ATTEMPT_GENERATION_ANNOTATION = 'agents.proompteng.ai/attempt-generation'
export const RELAY_ALLOWED_ACTIONS_ANNOTATION = 'agents.proompteng.ai/relay-allowed-actions'
export const WORKSPACE_ACCESS_ANNOTATION = 'agents.proompteng.ai/workspace-access'

export const DEFAULT_DENIED_OPERATOR_SERVICE_ACCOUNTS = [
  'agents-sa',
  'agents-shell',
  'agents-controller',
  'default',
] as const

export const DISALLOWED_OPERATOR_OPERATIONS = new Set([
  'kubectl',
  'kubectl_admin',
  'bmc',
  'infrastructure',
  'paperless',
  'steer_agent_run',
  'create_agent_run',
  'cancel_agent_run',
  'rerun_agent_run',
  'repo_session_open',
  'repo_session_close',
  'repo_session_status',
  'operator_proxy',
])

export const MAX_OPERATION_REQUEST_BYTES = 256 * 1024
export const MAX_OPERATION_RESULT_BYTES = 2 * 1024 * 1024
export const MAX_RELAY_RESPONSE_BYTES = 262_144

const RELAY_OPERATION_UUID_NAMESPACE = '7c3e45f0-6c4d-4f6f-9c83-9d7b1e3927a1'
const BASE64_SHA256_RE = /^[A-Za-z0-9+/]{43}=$/
const LOGICAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const WORKSPACE_UID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/
const OPAQUE_REF_ID_RE = /^opres_[a-f0-9]{32,64}$/

export type AgentRunOperationErrorCode =
  | 'invalid_token'
  | 'identity_denied'
  | 'operator_proxy_denied'
  | 'agent_run_inactive'
  | 'agent_run_cancelled'
  | 'stale_attempt'
  | 'workspace_fenced'
  | 'authority_denied'
  | 'invalid_arguments'
  | 'operation_not_registered'
  | 'effect_policy_mismatch'
  | 'idempotency_conflict'
  | 'operation_in_progress'
  | 'operation_cancelled'
  | 'indeterminate_outcome'
  | 'result_body_unavailable'
  | 'result_body_corrupted'
  | 'relay_action_not_registered'
  | 'relay_denied'
  | 'relay_unavailable'
  | 'workspace_error'
  | 'storage_unavailable'
  | 'receipt_not_found'

export type AgentRunOperationErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 502 | 503

export class AgentRunOperationError extends Error {
  constructor(
    readonly status: AgentRunOperationErrorStatus,
    readonly code: AgentRunOperationErrorCode,
    message: string,
    readonly details?: {
      receipt?: JournalSafeOperationReceipt
      indeterminateReason?: string | null
    },
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'AgentRunOperationError'
  }
}

export const logicalOperationIdSchema = z.string().min(1).max(128).regex(LOGICAL_ID_RE)
export const logicalStepIdSchema = z.string().min(1).max(128).regex(LOGICAL_ID_RE)
export const workspaceUidSchema = z.string().min(1).max(63).regex(WORKSPACE_UID_RE)
export const attemptGenerationSchema = z.number().int().min(1).max(1_000_000_000)

export const effectModeSchema = z.enum(['read_only', 'idempotent_write', 'non_idempotent_write'])
export type EffectMode = z.infer<typeof effectModeSchema>

export const retryPolicySchema = z.enum(['safe_retry', 'reconcile_only', 'never_repeat'])
export type RetryPolicy = z.infer<typeof retryPolicySchema>

export const operationEffectPolicySchema = z.strictObject({
  mode: effectModeSchema,
  retryPolicy: retryPolicySchema,
  requiresWorkspaceFence: z.boolean(),
  requiresBodyForResume: z.boolean(),
})
export type OperationEffectPolicy = z.infer<typeof operationEffectPolicySchema>

export const opaqueResultRefSchema = z.strictObject({
  refId: z.string().regex(OPAQUE_REF_ID_RE),
  sha256: z.string().regex(RUNNER_ARTIFACT_SHA256_RE),
  bytes: z.number().int().min(0).max(MAX_OPERATION_RESULT_BYTES),
  contentType: z.string().min(1).max(128),
  verifiedReadback: z.literal(true),
})
export type OpaqueResultRef = z.infer<typeof opaqueResultRefSchema>

export const relayRecordedOutcomeSchema = z.enum(['started', 'succeeded', 'failed', 'withheld', 'unknown'])
export type RelayRecordedOutcome = z.infer<typeof relayRecordedOutcomeSchema>

export const relayReceiptRefSchema = z.strictObject({
  relayOperationId: z.uuid(),
  connectorId: z.string().min(1).max(128),
  connectorOperation: z.string().min(1).max(128),
  action: z.string().min(1).max(128),
  authorizationReceiptId: z.uuid().nullable(),
  executionReceiptId: z.uuid().nullable(),
  lookupReceiptId: z.uuid().nullable(),
  upstreamStatus: z.number().int().min(0).max(599).nullable(),
  resultHashBase64: z.string().regex(BASE64_SHA256_RE).nullable(),
  recordedOutcome: relayRecordedOutcomeSchema,
})
export type RelayReceiptRef = z.infer<typeof relayReceiptRefSchema>

export const shellExecutionStateSchema = z.enum(['running', 'exited', 'cancelled', 'timed_out', 'indeterminate'])
export type ShellExecutionState = z.infer<typeof shellExecutionStateSchema>

export const shellExecutionReceiptRefSchema = z.strictObject({
  executionId: z.string().min(1).max(128),
  commandHash: z.string().regex(RUNNER_ARTIFACT_SHA256_RE),
  cwdRelative: z.string().min(1).max(512),
  state: shellExecutionStateSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().min(1).max(32).nullable(),
  processesStopped: z.boolean(),
  captureIncomplete: z.boolean(),
  indeterminateReason: z.string().min(1).max(128).nullable(),
})
export type ShellExecutionReceiptRef = z.infer<typeof shellExecutionReceiptRefSchema>

export const receiptFenceSchema = z.strictObject({
  workspaceUid: workspaceUidSchema,
  attemptGeneration: attemptGenerationSchema,
  jobUid: z.string().min(1).max(128),
  podUid: z.string().min(1).max(128),
  restateInvocationId: z.string().min(1).max(256).nullable(),
})
export type ReceiptFence = z.infer<typeof receiptFenceSchema>

export type ExecutionFence = ReceiptFence & {
  agentRun: string
  agentRunUid: string
  namespace: string
  podName: string
  jobName: string
}

export type WorkspaceAccessMode = 'read-only' | 'read-write'

export type AgentRunAuthority = {
  serviceAccount: string
  agentName: string
  providerName: string
  repository: string | null
  specHash: string | null
  workspaceMode: WorkspaceAccessMode
  allowedRelayActions: readonly string[]
  authorityDigest: string
}

export type VerifiedAgentRunExecution = {
  fence: ExecutionFence
  authority: AgentRunAuthority
  reverify: () => Promise<VerifiedAgentRunExecution>
}

export const operationStateSchema = z.enum([
  'reserved',
  'in_flight',
  'succeeded',
  'failed',
  'cancelled',
  'indeterminate',
])
export type OperationState = z.infer<typeof operationStateSchema>

export const registeredOperationNameSchema = z.enum([
  'workspace.read_file',
  'workspace.search',
  'workspace.git_read',
  'workspace.apply_patch',
  'workspace.git_write',
  'workspace.exec',
  'steering.poll',
  'steering.ack',
  'relay.execute',
])
export type RegisteredOperationName = z.infer<typeof registeredOperationNameSchema>

// Journal-safe receipt: contains only opaque references, digests, policy, fence, and outcome state.
// Auth tokens, provider credentials, and raw model or shell body text never enter this schema.
export const journalSafeOperationReceiptSchema = z.strictObject({
  receiptId: z.uuid(),
  agentRunUid: z.string().min(1).max(128),
  agentRun: steeringRunNameSchema,
  namespace: steeringNamespaceSchema,
  logicalStepId: logicalStepIdSchema,
  operationId: logicalOperationIdSchema,
  operation: registeredOperationNameSchema,
  inputDigest: z.string().regex(RUNNER_ARTIFACT_SHA256_RE),
  effectPolicy: operationEffectPolicySchema,
  authorityDigest: z.string().regex(RUNNER_ARTIFACT_SHA256_RE),
  fence: receiptFenceSchema,
  state: operationStateSchema,
  attempts: z.number().int().min(0),
  resultRef: opaqueResultRefSchema.nullable(),
  relayReceipt: relayReceiptRefSchema.nullable(),
  shellReceipt: shellExecutionReceiptRefSchema.nullable(),
  errorCode: z.string().min(1).max(128).nullable(),
  indeterminateReason: z.string().min(1).max(128).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
})
export type JournalSafeOperationReceipt = z.infer<typeof journalSafeOperationReceiptSchema>
export type OperationReceipt = JournalSafeOperationReceipt

export const workspaceReadFileInputSchema = z
  .strictObject({
    path: z.string().min(1).max(1024),
    maxBytes: z.number().int().min(1).max(1_048_576).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    byteOffset: z.number().int().min(0).optional(),
  })
  .refine(
    (value) => !((value.startLine !== undefined || value.endLine !== undefined) && value.byteOffset !== undefined),
    {
      message: 'byteOffset cannot be combined with startLine or endLine',
    },
  )
  .refine((value) => value.endLine === undefined || value.endLine >= (value.startLine ?? 1), {
    message: 'endLine must be greater than or equal to startLine',
  })
export type WorkspaceReadFileInput = z.infer<typeof workspaceReadFileInputSchema>

export const workspaceSearchInputSchema = z.strictObject({
  query: z.string().min(1).max(4096),
  path: z.string().min(1).max(1024).optional(),
  fixedStrings: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  globs: z.array(z.string().min(1).max(200)).max(20).optional(),
  maxOutputBytes: z.number().int().min(1024).max(1_048_576).optional(),
})
export type WorkspaceSearchInput = z.infer<typeof workspaceSearchInputSchema>

export const workspaceGitArgsInputSchema = z.strictObject({
  args: z.array(z.string().max(4096)).min(1).max(64),
  cwd: z.string().min(1).max(1024).optional(),
  timeoutSeconds: z.number().int().min(1).max(1800).optional(),
  maxOutputBytes: z.number().int().min(1024).max(1_048_576).optional(),
})
export type WorkspaceGitArgsInput = z.infer<typeof workspaceGitArgsInputSchema>

export const workspaceApplyPatchInputSchema = z.strictObject({
  patch: z.string().min(1).max(200_000),
  cwd: z.string().min(1).max(1024).optional(),
  timeoutSeconds: z.number().int().min(1).max(1800).optional(),
  maxOutputBytes: z.number().int().min(1024).max(1_048_576).optional(),
})
export type WorkspaceApplyPatchInput = z.infer<typeof workspaceApplyPatchInputSchema>

export const workspaceExecInputSchema = z.strictObject({
  command: z.string().min(1).max(32_768),
  cwd: z.string().min(1).max(1024).optional(),
  timeoutSeconds: z.number().int().min(1).max(1800).optional(),
  maxOutputBytes: z.number().int().min(1024).max(1_048_576).optional(),
})
export type WorkspaceExecInput = z.infer<typeof workspaceExecInputSchema>

export const steeringPollInputSchema = z.strictObject({
  after: z.number().int().min(0).default(0),
})
export type SteeringPollInput = z.infer<typeof steeringPollInputSchema>

export const steeringAckOperationInputSchema = z.strictObject({
  directiveId: steeringDirectiveIdSchema,
  status: steeringAckSchema.shape.status,
  note: steeringAckSchema.shape.note,
})
export type SteeringAckOperationInput = z.infer<typeof steeringAckOperationInputSchema>

export const relayExecuteInputSchema = z.strictObject({
  actionId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  arguments: z.record(z.string(), z.unknown()),
})
export type RelayExecuteInput = z.infer<typeof relayExecuteInputSchema>

export const BUILTIN_OPERATION_EFFECT_POLICIES: Record<
  Exclude<RegisteredOperationName, 'relay.execute'>,
  OperationEffectPolicy
> = {
  'workspace.read_file': {
    mode: 'read_only',
    retryPolicy: 'safe_retry',
    requiresWorkspaceFence: true,
    requiresBodyForResume: true,
  },
  'workspace.search': {
    mode: 'read_only',
    retryPolicy: 'safe_retry',
    requiresWorkspaceFence: true,
    requiresBodyForResume: true,
  },
  'workspace.git_read': {
    mode: 'read_only',
    retryPolicy: 'safe_retry',
    requiresWorkspaceFence: true,
    requiresBodyForResume: true,
  },
  'workspace.apply_patch': {
    mode: 'non_idempotent_write',
    retryPolicy: 'never_repeat',
    requiresWorkspaceFence: true,
    requiresBodyForResume: true,
  },
  'workspace.git_write': {
    mode: 'non_idempotent_write',
    retryPolicy: 'never_repeat',
    requiresWorkspaceFence: true,
    requiresBodyForResume: true,
  },
  'workspace.exec': {
    mode: 'non_idempotent_write',
    retryPolicy: 'never_repeat',
    requiresWorkspaceFence: true,
    requiresBodyForResume: true,
  },
  'steering.poll': {
    mode: 'read_only',
    retryPolicy: 'safe_retry',
    requiresWorkspaceFence: false,
    requiresBodyForResume: true,
  },
  'steering.ack': {
    mode: 'idempotent_write',
    retryPolicy: 'reconcile_only',
    requiresWorkspaceFence: false,
    requiresBodyForResume: true,
  },
}

export const relayEffectPolicy = (readOnly: boolean): OperationEffectPolicy =>
  readOnly
    ? {
        mode: 'read_only',
        retryPolicy: 'safe_retry',
        requiresWorkspaceFence: false,
        requiresBodyForResume: true,
      }
    : {
        mode: 'non_idempotent_write',
        retryPolicy: 'reconcile_only',
        requiresWorkspaceFence: false,
        requiresBodyForResume: true,
      }

export const executeOperationRequestSchema = z.strictObject({
  operationId: logicalOperationIdSchema,
  logicalStepId: logicalStepIdSchema,
  operation: z.string().min(1).max(128),
  input: z.record(z.string(), z.unknown()),
  expectedEffectPolicy: operationEffectPolicySchema.optional(),
  workspaceUid: workspaceUidSchema.optional(),
  attemptGeneration: attemptGenerationSchema.optional(),
})
export type ExecuteOperationRequest = z.infer<typeof executeOperationRequestSchema>

export const cancelOperationRequestSchema = z.strictObject({
  operationId: logicalOperationIdSchema,
  reason: z.string().trim().min(1).max(256).optional(),
  workspaceUid: workspaceUidSchema.optional(),
  attemptGeneration: attemptGenerationSchema.optional(),
})
export type CancelOperationRequest = z.infer<typeof cancelOperationRequestSchema>

export const getReceiptRequestSchema = z.strictObject({
  operationId: logicalOperationIdSchema,
  workspaceUid: workspaceUidSchema.optional(),
  attemptGeneration: attemptGenerationSchema.optional(),
})
export type GetReceiptRequest = z.infer<typeof getReceiptRequestSchema>

export const getResultRequestSchema = z.strictObject({
  refId: z.string().regex(OPAQUE_REF_ID_RE),
  operationId: logicalOperationIdSchema.optional(),
  workspaceUid: workspaceUidSchema.optional(),
  attemptGeneration: attemptGenerationSchema.optional(),
})
export type GetResultRequest = z.infer<typeof getResultRequestSchema>

export type OperationExecutionOutcome =
  | {
      outcome: 'succeeded'
      replayed: boolean
      receipt: JournalSafeOperationReceipt
      resultRef: OpaqueResultRef
      result: unknown
    }
  | {
      outcome: 'in_flight'
      replayed: true
      receipt: JournalSafeOperationReceipt
      error: { code: 'operation_in_progress'; message: string }
    }
  | {
      outcome: 'cancelled'
      replayed: boolean
      receipt: JournalSafeOperationReceipt
      error: { code: 'operation_cancelled'; message: string }
    }
  | {
      outcome: 'indeterminate'
      replayed: boolean
      receipt: JournalSafeOperationReceipt
      error: { code: 'indeterminate_outcome'; message: string; reason: string }
    }
  | {
      outcome: 'failed'
      replayed: boolean
      receipt: JournalSafeOperationReceipt
      error: { code: string; message: string }
    }

export type OperationDescriptor = {
  operation: RegisteredOperationName
  description: string
  effectPolicy: OperationEffectPolicy
  relayActions?: ReadonlyArray<{
    actionId: string
    connectorId: string
    operation: string
    ofzAction: string
    readOnly: boolean
    effectPolicy: OperationEffectPolicy
  }>
}

export const sha256Hex = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

export const computeCanonicalInputDigest = (operation: string, logicalStepId: string, input: Record<string, unknown>) =>
  sha256Hex(stableJsonStringifyForHash({ operation, logicalStepId, input }))

export const computeAuthorityDigest = (authority: Omit<AgentRunAuthority, 'authorityDigest'>) =>
  sha256Hex(
    stableJsonStringifyForHash({
      serviceAccount: authority.serviceAccount,
      agentName: authority.agentName,
      providerName: authority.providerName,
      repository: authority.repository,
      specHash: authority.specHash,
      workspaceMode: authority.workspaceMode,
      allowedRelayActions: [...authority.allowedRelayActions].sort(),
    }),
  )

export const deriveOpaqueResultRefId = (agentRunUid: string, operationId: string) =>
  `opres_${sha256Hex(`agent-run-tool-result:v1:${agentRunUid}\0${operationId}`).slice(0, 40)}`

const parseUuidBytes = (uuid: string): Uint8Array => {
  const hex = uuid.replace(/-/g, '')
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('Invalid UUID namespace')
  return Buffer.from(hex, 'hex')
}

// Deterministic RFC 4122 UUIDv5 bound to (agentRunUid, operationId) so retries always preserve the Relay UUID.
export const deriveRelayOperationUuid = (agentRunUid: string, operationId: string): string => {
  const namespaceBytes = parseUuidBytes(RELAY_OPERATION_UUID_NAMESPACE)
  const nameBytes = Buffer.from(`agent-run-relay:v1:${agentRunUid}\0${operationId}`, 'utf8')
  const digest = createHash('sha1').update(namespaceBytes).update(nameBytes).digest()
  const bytes = Uint8Array.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export const effectPoliciesEqual = (left: OperationEffectPolicy, right: OperationEffectPolicy) =>
  left.mode === right.mode &&
  left.retryPolicy === right.retryPolicy &&
  left.requiresWorkspaceFence === right.requiresWorkspaceFence &&
  left.requiresBodyForResume === right.requiresBodyForResume

export const toJournalSafeReceipt = (receipt: OperationReceipt): JournalSafeOperationReceipt =>
  journalSafeOperationReceiptSchema.parse({
    receiptId: receipt.receiptId,
    agentRunUid: receipt.agentRunUid,
    agentRun: receipt.agentRun,
    namespace: receipt.namespace,
    logicalStepId: receipt.logicalStepId,
    operationId: receipt.operationId,
    operation: receipt.operation,
    inputDigest: receipt.inputDigest,
    effectPolicy: receipt.effectPolicy,
    authorityDigest: receipt.authorityDigest,
    fence: receipt.fence,
    state: receipt.state,
    attempts: receipt.attempts,
    resultRef: receipt.resultRef,
    relayReceipt: receipt.relayReceipt,
    shellReceipt: receipt.shellReceipt,
    errorCode: receipt.errorCode,
    indeterminateReason: receipt.indeterminateReason,
    createdAt: receipt.createdAt,
    startedAt: receipt.startedAt,
    completedAt: receipt.completedAt,
    updatedAt: receipt.updatedAt,
  })
