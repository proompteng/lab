import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import {
  parseSessionEntries,
  type FileEntry,
  type SessionEntry,
  type SessionHeader,
} from '@earendil-works/pi-coding-agent'

export const SESSION_CHECKPOINT_SCHEMA_VERSION = 'agents.proompteng.ai/session-checkpoint/v1' as const
export const ANYPI_OPERATION_MARKER_TYPE = 'agents.proompteng.ai/operation-marker' as const
const MAX_PI_SESSION_BYTES = 16 * 1024 * 1024

export type SessionProviderKind = 'agy-cli' | 'codex-app-server' | 'anypi'

export type SessionCheckpointStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'waiting_for_approval'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'needs_reconciliation'

export type ProviderRecoveryCapabilities = {
  readonly provider: SessionProviderKind
  readonly conversationResume: boolean
  readonly nativeStateInspection: boolean
  readonly toolAndTurnIdentity: boolean
  readonly referenceCheckpoint: boolean
  readonly approvalStateInspection: boolean
  readonly startCorrelationId: boolean
  readonly inTurnSteering: boolean
  readonly liveTurnReattach: boolean
}

export const ANYPI_RECOVERY_CAPABILITIES: ProviderRecoveryCapabilities = Object.freeze({
  provider: 'anypi',
  conversationResume: true,
  nativeStateInspection: true,
  toolAndTurnIdentity: true,
  referenceCheckpoint: true,
  approvalStateInspection: false,
  startCorrelationId: true,
  inTurnSteering: true,
  liveTurnReattach: false,
})

export type DurableWriterFence = {
  readonly agentRunUid: string
  readonly workspaceUid: string
  readonly attemptGeneration: number
}

export type LogicalOperationIdentity = {
  readonly agentRunUid: string
  readonly operationId: string
  readonly inputDigest: string
}

export type OpaqueArtifactReference = {
  readonly ref: string
  readonly sha256: string
  readonly bytes: number
  readonly contentType?: string
  readonly accessScope?: string
}

export type ToolCallIdentity = {
  readonly toolCallId: string
  readonly toolName: string
  readonly kind: 'commandExecution' | 'mcpToolCall' | 'fileChange' | 'webSearch' | 'dynamicToolCall'
  readonly status: 'in_progress' | 'completed' | 'failed' | 'declined' | 'unknown'
  readonly exitCode?: number | null
}

export type TurnIdentity = {
  readonly operationId: string
  readonly inputDigest: string
  readonly turnId?: string
  readonly turnSequence: number
  readonly status: 'starting' | 'in_progress' | 'completed' | 'interrupted' | 'failed' | 'unknown'
  readonly clientCorrelationId?: string
  readonly resultRef?: OpaqueArtifactReference
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly toolCalls: readonly ToolCallIdentity[]
}

export type PendingApprovalKind =
  | 'command'
  | 'file_change'
  | 'permissions'
  | 'user_input'
  | 'mcp_elicitation'
  | 'unknown'

export type PendingApprovalRecord = {
  readonly approvalId: string
  readonly kind: PendingApprovalKind
  readonly turnId?: string
  readonly itemId?: string
  readonly operationId?: string
  readonly processGeneration: number
  readonly status: 'pending' | 'approved' | 'declined' | 'expired' | 'superseded'
  readonly recordedAt: string
}

export type SteeringRecoveryState = {
  readonly checkpointAfterSeq: number
  readonly gateSeq: number
  readonly paused: boolean
  readonly unconfirmedDeliveredIds: readonly string[]
  readonly appliedDirectiveIds: readonly string[]
}

export const EMPTY_STEERING_RECOVERY_STATE: SteeringRecoveryState = Object.freeze({
  checkpointAfterSeq: 0,
  gateSeq: 0,
  paused: false,
  unconfirmedDeliveredIds: Object.freeze([]),
  appliedDirectiveIds: Object.freeze([]),
})

export type SessionRecoveryRefusalCode =
  | 'capability_unavailable'
  | 'fence_agent_run_mismatch'
  | 'fence_workspace_mismatch'
  | 'stale_writer_fence'
  | 'provider_mismatch'
  | 'input_digest_conflict'
  | 'pending_approval_requires_reconciliation'
  | 'unconfirmed_steering_delivery'
  | 'ambiguous_turn_start'
  | 'unresolved_tool_calls'
  | 'active_turn_in_progress'
  | 'native_state_unavailable'
  | 'native_state_corrupted'
  | 'missing_native_session'
  | 'missing_state_body'
  | 'state_digest_mismatch'
  | 'missing_result_body'
  | 'result_digest_mismatch'
  | 'needs_reconciliation'
  | 'unsafe_checkpoint_payload'
  | 'checkpoint_conflict'

export type SessionCheckpoint = {
  readonly schemaVersion: typeof SESSION_CHECKPOINT_SCHEMA_VERSION
  readonly provider: SessionProviderKind
  readonly fence: DurableWriterFence
  readonly conversationId?: string
  readonly status: SessionCheckpointStatus
  readonly stateRef?: OpaqueArtifactReference
  readonly resultRef?: OpaqueArtifactReference
  readonly currentOperation?: LogicalOperationIdentity
  readonly turns: readonly TurnIdentity[]
  readonly steering: SteeringRecoveryState
  readonly pendingApprovals: readonly PendingApprovalRecord[]
  readonly capabilities: ProviderRecoveryCapabilities
  readonly updatedAt: string
  readonly refusalReason?: SessionRecoveryRefusalCode
}

export type NativeSessionInspection = {
  readonly provider: SessionProviderKind
  readonly available: boolean
  readonly unavailableReason?: string
  readonly conversationId?: string
  readonly sessionExists: boolean
  readonly corrupted?: boolean
  readonly corruptionReason?: string
  readonly threadStatus?: 'idle' | 'active' | 'not_loaded' | 'system_error' | 'unknown'
  readonly waitingOnApproval: boolean
  readonly waitingOnUserInput: boolean
  readonly activeTurnId?: string
  readonly lastTurn?: {
    readonly turnId?: string
    readonly clientCorrelationId?: string
    readonly status: 'completed' | 'interrupted' | 'failed' | 'in_progress' | 'unknown'
    readonly hasAssistantResponse?: boolean
    readonly toolCalls: readonly ToolCallIdentity[]
  }
  readonly unresolvedToolCallIds: readonly string[]
  readonly observedOperationCorrelationIds: readonly string[]
}

export type CheckpointLoadResult = {
  readonly checkpoint: SessionCheckpoint
  readonly revision: string
} | null

export type CheckpointWriteResult = {
  readonly checkpoint: SessionCheckpoint
  readonly revision: string
}

export interface SessionCheckpointStore {
  load(fence: DurableWriterFence, signal?: AbortSignal): Promise<CheckpointLoadResult>
  save(
    checkpoint: SessionCheckpoint,
    options?: {
      readonly expectedRevision?: string | null
      readonly signal?: AbortSignal
    },
  ): Promise<CheckpointWriteResult>
  putStateBlob?(
    input: {
      readonly fence: DurableWriterFence
      readonly provider: SessionProviderKind
      readonly conversationId: string
      readonly operationId: string
      readonly body: Uint8Array
      readonly contentType: string
    },
    signal?: AbortSignal,
  ): Promise<OpaqueArtifactReference>
  getStateBlob?(
    input: {
      readonly fence: DurableWriterFence
      readonly ref: OpaqueArtifactReference
    },
    signal?: AbortSignal,
  ): Promise<Uint8Array | null>
  putResultBlob?(
    input: {
      readonly fence: DurableWriterFence
      readonly operationId: string
      readonly body: Uint8Array
      readonly contentType: string
    },
    signal?: AbortSignal,
  ): Promise<OpaqueArtifactReference>
  getResultBlob?(
    input: {
      readonly fence: DurableWriterFence
      readonly ref: OpaqueArtifactReference
    },
    signal?: AbortSignal,
  ): Promise<Uint8Array | null>
}

export type AnypiSessionRecoveryOptions = {
  readonly checkpointStore: SessionCheckpointStore
  readonly fence?: DurableWriterFence
  readonly operationId?: string
  readonly resumeSessionFile?: string
  readonly capabilitiesOverride?: Partial<ProviderRecoveryCapabilities>
  readonly inspectNativeSession?: (input: {
    readonly sessionFile: string
    readonly expectedSessionId?: string
    readonly signal?: AbortSignal
  }) => Promise<NativeSessionInspection>
}

export class DurableSessionRecoveryError extends Error {
  readonly code: SessionRecoveryRefusalCode
  readonly retryable: boolean
  readonly details?: Readonly<Record<string, unknown>>

  constructor(
    code: SessionRecoveryRefusalCode,
    message: string,
    options?: {
      readonly retryable?: boolean
      readonly details?: Readonly<Record<string, unknown>>
      readonly cause?: unknown
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'DurableSessionRecoveryError'
    this.code = code
    this.retryable = options?.retryable ?? false
    this.details = options?.details
  }
}

export const isDurableSessionRecoveryError = (error: unknown): error is DurableSessionRecoveryError =>
  error instanceof DurableSessionRecoveryError

const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
const SAFE_SESSION_FILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const FORBIDDEN_CHECKPOINT_KEYS = new Set([
  'accesstoken',
  'apikey',
  'arguments',
  'authorization',
  'baseinstructions',
  'content',
  'credentials',
  'developerinstructions',
  'message',
  'messages',
  'modeltext',
  'oauth',
  'output',
  'password',
  'prompt',
  'refreshtoken',
  'response',
  'responsetext',
  'secret',
  'stderr',
  'stdout',
  'systemprompt',
  'text',
  'thinking',
  'token',
])

const FORBIDDEN_CREDENTIAL_PATH_RE =
  /(?:antigravity-oauth-token|\/var\/run\/agy-ultra-session|\/var\/run\/secrets|google_application_credentials|\.codex\/auth\.json|(?:^|\/)auth\.json$|(?:^|\/)models\.json$|credentials\.json)/i

const FORBIDDEN_SECRET_VALUE_RE =
  /(?:\bbearer\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bhf_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|-----BEGIN [A-Z ]+PRIVATE KEY-----)/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const canonicalizeValue = (value: unknown): unknown => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Canonical input digest cannot encode non-finite numbers')
    return value
  }
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : canonicalizeValue(entry)))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const nested = (value as Record<string, unknown>)[key]
      if (nested !== undefined) out[key] = canonicalizeValue(nested)
    }
    return out
  }
  throw new Error(`Canonical input digest cannot encode value of type ${typeof value}`)
}

export const computeCanonicalInputDigest = (input: unknown): string =>
  createHash('sha256')
    .update(JSON.stringify(canonicalizeValue(input)))
    .digest('hex')

export const computeSha256Hex = (body: Uint8Array | string): string => createHash('sha256').update(body).digest('hex')

export const buildAnypiOperationCorrelationId = (agentRunUid: string, operationId: string): string =>
  `agentrun:${agentRunUid}:op:${operationId}`

export const validateWriterFence = (fence: DurableWriterFence): DurableWriterFence => {
  const agentRunUid = fence.agentRunUid.trim()
  const workspaceUid = fence.workspaceUid.trim()
  if (!agentRunUid || !SAFE_ID_RE.test(agentRunUid)) {
    throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', 'Writer fence requires a valid agentRunUid')
  }
  if (!workspaceUid || !SAFE_ID_RE.test(workspaceUid)) {
    throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', 'Writer fence requires a valid workspaceUid')
  }
  if (!Number.isSafeInteger(fence.attemptGeneration) || fence.attemptGeneration < 1) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      'Writer fence requires a positive integer attemptGeneration',
    )
  }
  return { agentRunUid, workspaceUid, attemptGeneration: fence.attemptGeneration }
}

export const resolveDurableWriterFenceFromEnv = (
  env: Record<string, string | undefined> = process.env,
  override?: DurableWriterFence,
): DurableWriterFence => {
  if (override) return validateWriterFence(override)
  const agentRunUid = env.AGENT_RUN_UID?.trim() ?? ''
  const workspaceUid =
    env.AGENT_RUN_WORKSPACE_UID?.trim() ||
    env.AGENTS_DURABLE_WORKSPACE_UID?.trim() ||
    env.AGENTS_WORKSPACE_UID?.trim() ||
    ''
  const rawGen =
    env.AGENTS_DURABLE_ATTEMPT_GENERATION?.trim() ||
    env.AGENT_RUN_ATTEMPT_GENERATION?.trim() ||
    env.AGENTS_ATTEMPT_GENERATION?.trim() ||
    '1'
  const attemptGeneration = /^\d+$/.test(rawGen) ? Number(rawGen) : Number.NaN
  return validateWriterFence({ agentRunUid, workspaceUid, attemptGeneration })
}

export const assertSafeArtifactReference = (ref: OpaqueArtifactReference, label = 'artifact reference'): void => {
  if (!ref.ref || !ref.ref.trim() || ref.ref !== ref.ref.trim() || ref.ref.length > 1024) {
    throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', `${label} must have a bounded opaque ref`)
  }
  if (FORBIDDEN_CREDENTIAL_PATH_RE.test(ref.ref) || FORBIDDEN_SECRET_VALUE_RE.test(ref.ref)) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `${label} cannot reference credential paths or contain secret material`,
    )
  }
  if (!SHA256_HEX_RE.test(ref.sha256)) {
    throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', `${label} requires a lowercase 64-hex sha256`)
  }
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 0) {
    throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', `${label} requires a non-negative byte length`)
  }
}

export const verifyArtifactBodyIntegrity = (
  body: Uint8Array | null,
  ref: OpaqueArtifactReference,
  kind: 'state' | 'result',
): Uint8Array => {
  assertSafeArtifactReference(ref, `${kind} reference`)
  if (body === null) {
    throw new DurableSessionRecoveryError(
      kind === 'result' ? 'missing_result_body' : 'missing_state_body',
      `Durable ${kind} receipt cannot restore a missing body for ref ${ref.ref}`,
    )
  }
  const actualSha = computeSha256Hex(body)
  if (body.byteLength !== ref.bytes || actualSha !== ref.sha256) {
    throw new DurableSessionRecoveryError(
      kind === 'result' ? 'result_digest_mismatch' : 'state_digest_mismatch',
      `Durable ${kind} body digest mismatch for ref ${ref.ref}`,
    )
  }
  return body
}

const scanForForbiddenPayload = (value: unknown, path: string, seen = new Set<unknown>()): void => {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return
  if (typeof value === 'string') {
    if (FORBIDDEN_CREDENTIAL_PATH_RE.test(value) || FORBIDDEN_SECRET_VALUE_RE.test(value)) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        `Checkpoint field ${path} contains forbidden credential path or secret material`,
      )
    }
    return
  }
  if (typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanForForbiddenPayload(value[i], `${path}[${i}]`, seen)
    }
    return
  }
  for (const [key, nested] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase().replaceAll('_', '')
    if (FORBIDDEN_CHECKPOINT_KEYS.has(normalizedKey)) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        `Checkpoint field ${path}.${key} is forbidden in journal-safe checkpoints`,
      )
    }
    scanForForbiddenPayload(nested, `${path}.${key}`, seen)
  }
}

export const assertJournalSafeCheckpoint = (checkpoint: SessionCheckpoint): void => {
  if (checkpoint.schemaVersion !== SESSION_CHECKPOINT_SCHEMA_VERSION) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `Unsupported session checkpoint schemaVersion: ${String(checkpoint.schemaVersion)}`,
    )
  }
  validateWriterFence(checkpoint.fence)
  if (checkpoint.stateRef) assertSafeArtifactReference(checkpoint.stateRef, 'stateRef')
  if (checkpoint.resultRef) assertSafeArtifactReference(checkpoint.resultRef, 'resultRef')
  if (checkpoint.currentOperation) {
    if (!checkpoint.currentOperation.operationId.trim()) {
      throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', 'currentOperation requires operationId')
    }
    if (!SHA256_HEX_RE.test(checkpoint.currentOperation.inputDigest)) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        'currentOperation requires a lowercase 64-hex inputDigest',
      )
    }
  }
  for (const turn of checkpoint.turns) {
    if (!turn.operationId.trim() || !SHA256_HEX_RE.test(turn.inputDigest)) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        'Every checkpoint turn requires operationId and lowercase 64-hex inputDigest',
      )
    }
    if (turn.resultRef) assertSafeArtifactReference(turn.resultRef, 'turn.resultRef')
  }
  scanForForbiddenPayload(checkpoint, 'checkpoint')
}

export type SessionRecoveryDecision =
  | { readonly action: 'start_fresh' }
  | { readonly action: 'resume_turn'; readonly conversationId: string }
  | {
      readonly action: 'reuse_completed_result'
      readonly conversationId?: string
      readonly resultRef: OpaqueArtifactReference
    }
  | {
      readonly action: 'reconcile_completed_turn'
      readonly conversationId: string
      readonly turnId?: string
    }
  | {
      readonly action: 'refuse'
      readonly code: SessionRecoveryRefusalCode
      readonly message: string
      readonly preservePendingApprovals: boolean
      readonly canPersistNeedsReconciliation: boolean
    }

const refuse = (
  code: SessionRecoveryRefusalCode,
  message: string,
  options?: { preservePendingApprovals?: boolean; canPersistNeedsReconciliation?: boolean },
): SessionRecoveryDecision => ({
  action: 'refuse',
  code,
  message,
  preservePendingApprovals: options?.preservePendingApprovals ?? false,
  canPersistNeedsReconciliation: options?.canPersistNeedsReconciliation ?? true,
})

const hasNativeBlockingState = (nativeState: NativeSessionInspection): SessionRecoveryDecision | null => {
  if (!nativeState.available) {
    return refuse(
      'native_state_unavailable',
      `Native session inspection unavailable for ${nativeState.provider}: ${nativeState.unavailableReason ?? 'unavailable'}`,
    )
  }
  if (nativeState.corrupted) {
    return refuse(
      'native_state_corrupted',
      `Native session state is corrupted for ${nativeState.provider}: ${nativeState.corruptionReason ?? 'corrupted'}`,
    )
  }
  if (!nativeState.sessionExists) {
    return refuse(
      'missing_native_session',
      `Native session state is missing for ${nativeState.provider}${nativeState.conversationId ? ` (${nativeState.conversationId})` : ''}`,
    )
  }
  if (nativeState.waitingOnApproval || nativeState.waitingOnUserInput) {
    return refuse(
      'pending_approval_requires_reconciliation',
      `Native ${nativeState.provider} session is waiting on pending approval or user input; refusing to start another turn`,
      { preservePendingApprovals: true },
    )
  }
  if (nativeState.threadStatus === 'system_error') {
    return refuse(
      'native_state_corrupted',
      `Native ${nativeState.provider} session reported system_error status; refusing to start another turn`,
    )
  }
  if (nativeState.unresolvedToolCallIds.length > 0) {
    return refuse(
      'unresolved_tool_calls',
      `Native ${nativeState.provider} session has ${nativeState.unresolvedToolCallIds.length} unresolved tool call(s); refusing to repeat unknown writes`,
    )
  }
  if (nativeState.threadStatus === 'active' || nativeState.lastTurn?.status === 'in_progress') {
    return refuse(
      'active_turn_in_progress',
      `Native ${nativeState.provider} session still has an active or in-progress turn; refusing to start a concurrent turn`,
    )
  }
  return null
}

export const evaluateSessionRecovery = ({
  capabilities,
  fence,
  operation,
  checkpoint,
  explicitResumeConversationId,
  nativeState,
  resultBodyVerified = false,
  canReadAuthoritativeTurnResult = false,
  inProcessPendingDirectiveIds = [],
}: {
  readonly capabilities: ProviderRecoveryCapabilities
  readonly fence: DurableWriterFence
  readonly operation: LogicalOperationIdentity
  readonly checkpoint: SessionCheckpoint | null
  readonly explicitResumeConversationId?: string
  readonly nativeState: NativeSessionInspection | null
  readonly resultBodyVerified?: boolean
  readonly canReadAuthoritativeTurnResult?: boolean
  readonly inProcessPendingDirectiveIds?: readonly string[]
}): SessionRecoveryDecision => {
  validateWriterFence(fence)
  if (!operation.operationId.trim() || !SHA256_HEX_RE.test(operation.inputDigest)) {
    return refuse(
      'unsafe_checkpoint_payload',
      'Logical operation requires operationId and lowercase 64-hex inputDigest',
      {
        canPersistNeedsReconciliation: false,
      },
    )
  }
  if (operation.agentRunUid !== fence.agentRunUid) {
    return refuse('fence_agent_run_mismatch', 'Logical operation agentRunUid does not match writer fence', {
      canPersistNeedsReconciliation: false,
    })
  }

  if (checkpoint === null) {
    if (!explicitResumeConversationId) return { action: 'start_fresh' }
    if (!capabilities.conversationResume || !capabilities.nativeStateInspection) {
      return refuse(
        'capability_unavailable',
        `Provider ${capabilities.provider} does not support safe session resume with native state inspection`,
      )
    }
    if (!nativeState) {
      return refuse(
        'native_state_unavailable',
        `Provider ${capabilities.provider} requires native state inspection before resuming ${explicitResumeConversationId}`,
      )
    }
    const nativeBlock = hasNativeBlockingState(nativeState)
    if (nativeBlock) return nativeBlock
    return {
      action: 'resume_turn',
      conversationId: nativeState.conversationId ?? explicitResumeConversationId,
    }
  }

  if (checkpoint.fence.agentRunUid !== fence.agentRunUid) {
    return refuse('fence_agent_run_mismatch', 'Checkpoint belongs to a different AgentRun UID', {
      canPersistNeedsReconciliation: false,
    })
  }
  if (checkpoint.fence.workspaceUid !== fence.workspaceUid) {
    return refuse('fence_workspace_mismatch', 'Checkpoint belongs to a different workspace UID', {
      canPersistNeedsReconciliation: false,
    })
  }
  if (fence.attemptGeneration < checkpoint.fence.attemptGeneration) {
    return refuse(
      'stale_writer_fence',
      `Stale writer attemptGeneration ${fence.attemptGeneration} < ${checkpoint.fence.attemptGeneration}`,
      { canPersistNeedsReconciliation: false },
    )
  }
  if (checkpoint.provider !== capabilities.provider) {
    return refuse(
      'provider_mismatch',
      `Checkpoint provider ${checkpoint.provider} does not match active provider ${capabilities.provider}`,
      { canPersistNeedsReconciliation: false },
    )
  }

  const unresolvedApprovals = checkpoint.pendingApprovals.filter((entry) => entry.status === 'pending')
  if (unresolvedApprovals.length > 0) {
    return refuse(
      'pending_approval_requires_reconciliation',
      `Checkpoint retains ${unresolvedApprovals.length} pending approval(s) requiring explicit reconciliation before continuing`,
      { preservePendingApprovals: true },
    )
  }

  const inProcessPendingIds = new Set(inProcessPendingDirectiveIds)
  const unresolvedUnconfirmedDeliveries =
    checkpoint.fence.attemptGeneration === fence.attemptGeneration
      ? checkpoint.steering.unconfirmedDeliveredIds.filter((id) => !inProcessPendingIds.has(id))
      : checkpoint.steering.unconfirmedDeliveredIds
  if (unresolvedUnconfirmedDeliveries.length > 0) {
    return refuse(
      'unconfirmed_steering_delivery',
      `Checkpoint retains ${unresolvedUnconfirmedDeliveries.length} unconfirmed steering delivery(ies) from a previous attempt`,
    )
  }

  const matchedTurn = checkpoint.turns.findLast((turn) => turn.operationId === operation.operationId)
  const matchedCurrent =
    checkpoint.currentOperation?.operationId === operation.operationId ? checkpoint.currentOperation : undefined

  if (matchedCurrent && matchedCurrent.inputDigest !== operation.inputDigest) {
    return refuse(
      'input_digest_conflict',
      `Canonical input digest conflict for logical operation ${operation.operationId}`,
    )
  }
  if (matchedTurn && matchedTurn.inputDigest !== operation.inputDigest) {
    return refuse(
      'input_digest_conflict',
      `Canonical input digest conflict for recorded turn operation ${operation.operationId}`,
    )
  }

  const isCompletedReplay =
    (matchedTurn?.status === 'completed' || (matchedCurrent !== undefined && checkpoint.status === 'completed')) &&
    checkpoint.status !== 'needs_reconciliation'
  if (isCompletedReplay) {
    const matchingResultRef =
      matchedCurrent !== undefined ? (matchedTurn?.resultRef ?? checkpoint.resultRef) : matchedTurn?.resultRef
    if (!matchingResultRef) {
      return refuse(
        'missing_result_body',
        `Completed operation ${operation.operationId} has no verifiable result reference; refusing to replay`,
      )
    }
    if (!resultBodyVerified) {
      return refuse(
        'missing_result_body',
        `Completed operation ${operation.operationId} receipt cannot restore a missing or unverified result body`,
      )
    }
    return {
      action: 'reuse_completed_result',
      conversationId: checkpoint.conversationId,
      resultRef: matchingResultRef,
    }
  }

  const isAmbiguousReplay =
    matchedTurn !== undefined &&
    (matchedTurn.status === 'starting' ||
      matchedTurn.status === 'in_progress' ||
      matchedTurn.status === 'unknown' ||
      matchedTurn.toolCalls.some((tool) => tool.status === 'in_progress' || tool.status === 'unknown'))

  if (
    isAmbiguousReplay ||
    (matchedCurrent !== undefined &&
      (checkpoint.status === 'starting' ||
        checkpoint.status === 'running' ||
        checkpoint.status === 'waiting_for_approval'))
  ) {
    if (!capabilities.nativeStateInspection || !nativeState) {
      return refuse(
        'ambiguous_turn_start',
        `Operation ${operation.operationId} had an ambiguous start or unknown outcome and native state could not be inspected; refusing to replay prompt`,
      )
    }
    const nativeBlock = hasNativeBlockingState(nativeState)
    if (nativeBlock) return nativeBlock

    const matchedByTurnId = Boolean(
      matchedTurn?.turnId && nativeState.lastTurn?.turnId && matchedTurn.turnId === nativeState.lastTurn.turnId,
    )
    const matchedByCorrelation = Boolean(
      capabilities.startCorrelationId &&
      matchedTurn?.clientCorrelationId &&
      (nativeState.lastTurn?.clientCorrelationId === matchedTurn.clientCorrelationId ||
        nativeState.observedOperationCorrelationIds.includes(matchedTurn.clientCorrelationId)),
    )
    if (
      nativeState.lastTurn?.status === 'completed' &&
      (matchedByTurnId || matchedByCorrelation) &&
      canReadAuthoritativeTurnResult
    ) {
      return {
        action: 'reconcile_completed_turn',
        conversationId: nativeState.conversationId ?? checkpoint.conversationId!,
        turnId: nativeState.lastTurn.turnId ?? matchedTurn?.turnId,
      }
    }

    return refuse(
      'ambiguous_turn_start',
      `Operation ${operation.operationId} was interrupted with an ambiguous start or unverified outcome; refusing to replay prompt`,
    )
  }

  if (checkpoint.status === 'needs_reconciliation') {
    return refuse(
      'needs_reconciliation',
      `Session checkpoint is in needs_reconciliation (${checkpoint.refusalReason ?? 'unknown'}); refusing automatic continuation`,
    )
  }

  const dirtyPriorTurn = checkpoint.turns.find(
    (turn) =>
      turn.status === 'starting' ||
      turn.status === 'in_progress' ||
      turn.status === 'unknown' ||
      turn.toolCalls.some((tool) => tool.status === 'in_progress' || tool.status === 'unknown'),
  )
  if (dirtyPriorTurn) {
    return refuse(
      'unresolved_tool_calls',
      `Prior operation ${dirtyPriorTurn.operationId} left unfinished turn or tool state; refusing to start a new turn`,
    )
  }

  const targetConversationId = checkpoint.conversationId ?? explicitResumeConversationId
  if (!targetConversationId) {
    if (checkpoint.turns.length > 0) {
      return refuse(
        'missing_native_session',
        `Checkpoint recorded ${checkpoint.turns.length} prior turn(s) without a recoverable conversationId; refusing to start fresh`,
      )
    }
    return { action: 'start_fresh' }
  }

  if (!capabilities.conversationResume || !capabilities.nativeStateInspection) {
    return refuse(
      'capability_unavailable',
      `Provider ${capabilities.provider} cannot safely resume conversation ${targetConversationId}`,
    )
  }
  if (!nativeState) {
    return refuse(
      'native_state_unavailable',
      `Provider ${capabilities.provider} must inspect native state before starting operation ${operation.operationId}`,
    )
  }
  const nativeBlock = hasNativeBlockingState(nativeState)
  if (nativeBlock) return nativeBlock

  return {
    action: 'resume_turn',
    conversationId: nativeState.conversationId ?? targetConversationId,
  }
}

const mapPiToolKind = (toolName: string): ToolCallIdentity['kind'] => {
  if (toolName === 'bash' || toolName === 'run_command') return 'commandExecution'
  if (toolName === 'edit' || toolName === 'write') return 'fileChange'
  if (toolName === 'web_search' || toolName === 'search_web') return 'webSearch'
  if (toolName === 'call_mcp_tool' || toolName.startsWith('mcp_')) return 'mcpToolCall'
  return 'dynamicToolCall'
}

const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
      return null
    throw error
  }
}

export const assertSafePiSessionPath = (sessionFile: string): void => {
  const normalized = resolve(sessionFile)
  if (FORBIDDEN_CREDENTIAL_PATH_RE.test(normalized) || !normalized.endsWith('.jsonl')) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `Pi session path must be a credential-free .jsonl file: ${basename(normalized)}`,
    )
  }
}

const parseStrictPiSessionLines = (raw: string): { ok: true; entries: FileEntry[] } | { ok: false; reason: string } => {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return { ok: false, reason: 'empty_pi_session_file' }
  for (const line of lines) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return { ok: false, reason: 'malformed_pi_session_jsonl' }
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      return { ok: false, reason: 'invalid_pi_session_entry' }
    }
  }
  const entries = parseSessionEntries(raw)
  const header = entries.find((entry): entry is SessionHeader => entry.type === 'session')
  if (!header || typeof header.id !== 'string' || !header.id.trim()) {
    return { ok: false, reason: 'missing_pi_session_header' }
  }
  return { ok: true, entries }
}

export const inspectPiNativeSession = async ({
  sessionFile,
  expectedSessionId,
  signal,
}: {
  readonly sessionFile: string
  readonly expectedSessionId?: string
  readonly signal?: AbortSignal
}): Promise<NativeSessionInspection> => {
  signal?.throwIfAborted()
  assertSafePiSessionPath(sessionFile)
  const stats = await lstatOrNull(sessionFile)
  if (!stats) {
    return {
      provider: 'anypi',
      available: true,
      ...(expectedSessionId ? { conversationId: expectedSessionId } : {}),
      sessionExists: false,
      threadStatus: 'not_loaded',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return {
      provider: 'anypi',
      available: true,
      ...(expectedSessionId ? { conversationId: expectedSessionId } : {}),
      sessionExists: true,
      corrupted: true,
      corruptionReason: 'symlink_or_non_regular_session_file',
      threadStatus: 'unknown',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }

  const raw = await readFile(sessionFile, { encoding: 'utf8', signal })
  const parsed = parseStrictPiSessionLines(raw)
  if (!parsed.ok) {
    return {
      provider: 'anypi',
      available: true,
      ...(expectedSessionId ? { conversationId: expectedSessionId } : {}),
      sessionExists: true,
      corrupted: true,
      corruptionReason: parsed.reason,
      threadStatus: 'unknown',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }

  const header = parsed.entries.find((entry): entry is SessionHeader => entry.type === 'session')!
  if (expectedSessionId && header.id !== expectedSessionId) {
    return {
      provider: 'anypi',
      available: true,
      conversationId: header.id,
      sessionExists: true,
      corrupted: true,
      corruptionReason: 'session_id_mismatch',
      threadStatus: 'unknown',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }

  const sessionEntries = parsed.entries.filter((entry): entry is SessionEntry => entry.type !== 'session')
  let latestMarkerTurnId: string | undefined
  let latestMarkerCorrelationId: string | undefined
  let sawMessageSinceMarker = false
  const toolCalls = new Map<string, ToolCallIdentity>()
  let lastMessageRole: string | null = null
  let lastAssistantStopReason: string | null = null
  let lastAssistantHasText = false

  for (const entry of sessionEntries) {
    if (entry.type === 'custom' && entry.customType === ANYPI_OPERATION_MARKER_TYPE && isRecord(entry.data)) {
      const correlationId = typeof entry.data.correlationId === 'string' ? entry.data.correlationId : undefined
      const turnId = typeof entry.data.turnId === 'string' ? entry.data.turnId : undefined
      if (correlationId) latestMarkerCorrelationId = correlationId
      if (turnId) latestMarkerTurnId = turnId
      sawMessageSinceMarker = false
      lastMessageRole = null
      lastAssistantStopReason = null
      lastAssistantHasText = false
      continue
    }
    if (entry.type !== 'message' || typeof entry.message !== 'object' || entry.message === null) continue
    sawMessageSinceMarker = true
    const msg = entry.message as unknown as Record<string, unknown>
    const role = typeof msg.role === 'string' ? msg.role : null
    lastMessageRole = role

    if (role === 'assistant') {
      lastAssistantStopReason = typeof msg.stopReason === 'string' ? msg.stopReason : null
      lastAssistantHasText = false
      if (Array.isArray(msg.content)) {
        for (const rawBlock of msg.content) {
          if (typeof rawBlock !== 'object' || rawBlock === null) continue
          const block = rawBlock as Record<string, unknown>
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            lastAssistantHasText = true
          }
          if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
            toolCalls.set(block.id, {
              toolCallId: block.id,
              toolName: block.name,
              kind: mapPiToolKind(block.name),
              status: 'in_progress',
            })
          }
        }
      }
    } else if (role === 'toolResult') {
      const toolCallId = typeof msg.toolCallId === 'string' ? msg.toolCallId : null
      const toolName = typeof msg.toolName === 'string' ? msg.toolName : 'tool'
      if (toolCallId) {
        const isError = msg.isError === true
        const details =
          typeof msg.details === 'object' && msg.details !== null ? (msg.details as Record<string, unknown>) : undefined
        const exitCode = typeof details?.exitCode === 'number' ? details.exitCode : undefined
        toolCalls.set(toolCallId, {
          toolCallId,
          toolName,
          kind: mapPiToolKind(toolName),
          status: isError ? 'failed' : 'completed',
          ...(exitCode !== undefined ? { exitCode } : {}),
        })
      }
    }
  }

  const unresolvedToolCallIds = [...toolCalls.values()]
    .filter((tool) => tool.status === 'in_progress' || tool.status === 'unknown')
    .map((tool) => tool.toolCallId)

  let lastTurnStatus: NonNullable<NativeSessionInspection['lastTurn']>['status'] = 'unknown'
  if (unresolvedToolCallIds.length > 0 || lastMessageRole === 'user' || lastMessageRole === 'toolResult') {
    lastTurnStatus = 'in_progress'
  } else if (lastMessageRole === 'assistant') {
    if (lastAssistantStopReason === 'stop') lastTurnStatus = 'completed'
    else if (lastAssistantStopReason === 'aborted') lastTurnStatus = 'interrupted'
    else if (lastAssistantStopReason === 'error') lastTurnStatus = 'failed'
    else lastTurnStatus = 'in_progress'
  } else if (lastMessageRole === null) {
    lastTurnStatus = 'unknown'
  }

  const observedOperationCorrelationIds =
    latestMarkerCorrelationId && sawMessageSinceMarker ? [latestMarkerCorrelationId] : []

  return {
    provider: 'anypi',
    available: true,
    conversationId: header.id,
    sessionExists: true,
    threadStatus: lastTurnStatus === 'in_progress' ? 'active' : 'idle',
    waitingOnApproval: false,
    waitingOnUserInput: false,
    ...(lastTurnStatus === 'in_progress' && latestMarkerTurnId ? { activeTurnId: latestMarkerTurnId } : {}),
    lastTurn: {
      ...(latestMarkerTurnId ? { turnId: latestMarkerTurnId } : {}),
      ...(latestMarkerCorrelationId ? { clientCorrelationId: latestMarkerCorrelationId } : {}),
      status: lastTurnStatus,
      hasAssistantResponse: lastMessageRole === 'assistant' && lastAssistantHasText,
      toolCalls: [...toolCalls.values()],
    },
    unresolvedToolCallIds,
    observedOperationCorrelationIds,
  }
}

export const readPiCompletedTurnResult = async (
  sessionFile: string,
  signal?: AbortSignal,
): Promise<{ readonly sessionId: string; readonly text: string; readonly toolCalls: readonly ToolCallIdentity[] }> => {
  assertSafePiSessionPath(sessionFile)
  const raw = await readFile(sessionFile, { encoding: 'utf8', signal })
  const parsed = parseStrictPiSessionLines(raw)
  if (!parsed.ok) {
    throw new DurableSessionRecoveryError('native_state_corrupted', `Cannot read Pi session result: ${parsed.reason}`)
  }
  const header = parsed.entries.find((entry): entry is SessionHeader => entry.type === 'session')!
  const sessionEntries = parsed.entries.filter((entry): entry is SessionEntry => entry.type !== 'session')
  const toolCalls = new Map<string, ToolCallIdentity>()
  let lastAssistantText = ''

  for (const entry of sessionEntries) {
    if (entry.type === 'custom' && entry.customType === ANYPI_OPERATION_MARKER_TYPE) {
      lastAssistantText = ''
      toolCalls.clear()
      continue
    }
    if (entry.type !== 'message' || typeof entry.message !== 'object' || entry.message === null) continue
    const msg = entry.message as unknown as Record<string, unknown>
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const textParts: string[] = []
      for (const rawBlock of msg.content) {
        if (typeof rawBlock !== 'object' || rawBlock === null) continue
        const block = rawBlock as Record<string, unknown>
        if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text)
        if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
          toolCalls.set(block.id, {
            toolCallId: block.id,
            toolName: block.name,
            kind: mapPiToolKind(block.name),
            status: 'in_progress',
          })
        }
      }
      if (textParts.length > 0) lastAssistantText = textParts.join('')
    } else if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
      const toolName = typeof msg.toolName === 'string' ? msg.toolName : 'tool'
      toolCalls.set(msg.toolCallId, {
        toolCallId: msg.toolCallId,
        toolName,
        kind: mapPiToolKind(toolName),
        status: msg.isError === true ? 'failed' : 'completed',
      })
    }
  }

  return {
    sessionId: header.id,
    text: lastAssistantText,
    toolCalls: [...toolCalls.values()],
  }
}

export const exportPiSessionState = async ({
  sessionFile,
  conversationId,
  fence,
  operationId,
  checkpointStore,
  signal,
}: {
  readonly sessionFile: string
  readonly conversationId: string
  readonly fence: DurableWriterFence
  readonly operationId: string
  readonly checkpointStore: SessionCheckpointStore
  readonly signal?: AbortSignal
}): Promise<OpaqueArtifactReference | undefined> => {
  if (!checkpointStore.putStateBlob) return undefined
  signal?.throwIfAborted()
  assertSafePiSessionPath(sessionFile)
  const info = await lstatOrNull(sessionFile)
  if (!info || info.isSymbolicLink() || !info.isFile()) return undefined
  if (info.size > MAX_PI_SESSION_BYTES) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `Pi session file exceeds maximum checkpoint size of ${MAX_PI_SESSION_BYTES} bytes`,
    )
  }
  const bytes = await readFile(sessionFile, { signal })
  if (bytes.byteLength > MAX_PI_SESSION_BYTES) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `Pi session file exceeds maximum checkpoint size of ${MAX_PI_SESSION_BYTES} bytes`,
    )
  }
  return checkpointStore.putStateBlob(
    {
      fence,
      provider: 'anypi',
      conversationId,
      operationId,
      body: new Uint8Array(bytes),
      contentType: 'application/x-ndjson',
    },
    signal,
  )
}

export const restorePiSessionState = async ({
  sessionDir,
  conversationId,
  fence,
  stateRef,
  checkpointStore,
  signal,
}: {
  readonly sessionDir: string
  readonly conversationId: string
  readonly fence: DurableWriterFence
  readonly stateRef: OpaqueArtifactReference
  readonly checkpointStore: SessionCheckpointStore
  readonly signal?: AbortSignal
}): Promise<string> => {
  signal?.throwIfAborted()
  if (!checkpointStore.getStateBlob) {
    throw new DurableSessionRecoveryError(
      'capability_unavailable',
      'Checkpoint store does not implement getStateBlob to materialize Pi session state',
    )
  }
  if (!SAFE_SESSION_FILE_ID_RE.test(conversationId) || conversationId.includes('..')) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `Invalid Pi session ID for state restoration: ${conversationId}`,
    )
  }
  const rawBody = await checkpointStore.getStateBlob({ fence, ref: stateRef }, signal)
  const verifiedBody = verifyArtifactBodyIntegrity(rawBody, stateRef, 'state')
  const parsed = parseStrictPiSessionLines(new TextDecoder().decode(verifiedBody))
  if (!parsed.ok) {
    throw new DurableSessionRecoveryError(
      'native_state_corrupted',
      `Restored Pi session state is invalid: ${parsed.reason}`,
    )
  }
  const header = parsed.entries.find((entry): entry is SessionHeader => entry.type === 'session')!
  if (header.id !== conversationId) {
    throw new DurableSessionRecoveryError(
      'native_state_corrupted',
      `Restored Pi session ID ${header.id} does not match expected ${conversationId}`,
    )
  }

  const targetDir = resolve(sessionDir, 'recovered')
  const targetPath = join(targetDir, `${conversationId}.jsonl`)
  assertSafePiSessionPath(targetPath)
  await mkdir(dirname(targetPath), { recursive: true })
  const existing = await lstatOrNull(targetPath)
  if (existing?.isSymbolicLink()) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      'Refusing to overwrite symlinked Pi session file',
    )
  }
  const tmpPath = `${targetPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await writeFile(tmpPath, verifiedBody, { flag: 'wx', mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, targetPath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
  return targetPath
}

export const resolveAnypiRecoveryCapabilities = (options?: AnypiSessionRecoveryOptions) => ({
  ...ANYPI_RECOVERY_CAPABILITIES,
  ...options?.capabilitiesOverride,
  provider: 'anypi' as const,
})

export type InMemorySessionCheckpointStore = SessionCheckpointStore & {
  readonly snapshots: ReadonlyMap<string, { checkpoint: SessionCheckpoint; revision: string }>
  readonly blobs: Map<string, { agentRunUid: string; body: Uint8Array; sha256: string }>
  deleteBlobForTest(ref: string): void
  corruptBlobForTest(ref: string, replacement: Uint8Array): void
}

export const createInMemorySessionCheckpointStore = (): InMemorySessionCheckpointStore => {
  const records = new Map<string, { checkpoint: SessionCheckpoint; revision: string; seq: number }>()
  const blobs = new Map<string, { agentRunUid: string; body: Uint8Array; sha256: string }>()
  let blobCounter = 0

  const assertFenceAllowsAccess = (existing: SessionCheckpoint, fence: DurableWriterFence) => {
    if (existing.fence.agentRunUid !== fence.agentRunUid) {
      throw new DurableSessionRecoveryError('fence_agent_run_mismatch', 'AgentRun UID mismatch')
    }
    if (existing.fence.workspaceUid !== fence.workspaceUid) {
      throw new DurableSessionRecoveryError('fence_workspace_mismatch', 'Workspace UID mismatch')
    }
    if (fence.attemptGeneration < existing.fence.attemptGeneration) {
      throw new DurableSessionRecoveryError(
        'stale_writer_fence',
        `Stale writer generation ${fence.attemptGeneration} < ${existing.fence.attemptGeneration}`,
      )
    }
  }

  const putScopedBlob = (
    kind: 'state' | 'result',
    fence: DurableWriterFence,
    operationId: string,
    body: Uint8Array,
    contentType: string,
  ): OpaqueArtifactReference => {
    const validFence = validateWriterFence(fence)
    const existing = records.get(validFence.agentRunUid)
    if (existing) assertFenceAllowsAccess(existing.checkpoint, validFence)
    const sha256 = computeSha256Hex(body)
    const ref = `opaque://agentrun/${validFence.agentRunUid}/${kind}/${++blobCounter}/${sha256.slice(0, 16)}`
    blobs.set(ref, { agentRunUid: validFence.agentRunUid, body: new Uint8Array(body), sha256 })
    return {
      ref,
      sha256,
      bytes: body.byteLength,
      contentType,
      accessScope: `agentrun:${validFence.agentRunUid}:op:${operationId}`,
    }
  }

  const getScopedBlob = (fence: DurableWriterFence, ref: OpaqueArtifactReference): Uint8Array | null => {
    const validFence = validateWriterFence(fence)
    assertSafeArtifactReference(ref)
    const entry = blobs.get(ref.ref)
    if (!entry) return null
    if (entry.agentRunUid !== validFence.agentRunUid) {
      throw new DurableSessionRecoveryError(
        'fence_agent_run_mismatch',
        `Artifact reference ${ref.ref} is outside AgentRun ${validFence.agentRunUid} access scope`,
      )
    }
    return new Uint8Array(entry.body)
  }

  return {
    get snapshots() {
      return new Map(
        [...records.entries()].map(([key, value]) => [
          key,
          { checkpoint: structuredClone(value.checkpoint), revision: value.revision },
        ]),
      )
    },
    blobs,
    deleteBlobForTest(ref: string) {
      blobs.delete(ref)
    },
    corruptBlobForTest(ref: string, replacement: Uint8Array) {
      const existing = blobs.get(ref)
      if (!existing) throw new Error(`Blob not found: ${ref}`)
      blobs.set(ref, { ...existing, body: new Uint8Array(replacement) })
    },
    async load(fence, signal) {
      signal?.throwIfAborted()
      const validFence = validateWriterFence(fence)
      const entry = records.get(validFence.agentRunUid)
      if (!entry) return null
      assertFenceAllowsAccess(entry.checkpoint, validFence)
      return { checkpoint: structuredClone(entry.checkpoint), revision: entry.revision }
    },
    async save(checkpoint, options) {
      options?.signal?.throwIfAborted()
      assertJournalSafeCheckpoint(checkpoint)
      const validFence = validateWriterFence(checkpoint.fence)
      const existing = records.get(validFence.agentRunUid)
      if (existing) {
        assertFenceAllowsAccess(existing.checkpoint, validFence)
        if (options?.expectedRevision !== undefined && options.expectedRevision !== existing.revision) {
          throw new DurableSessionRecoveryError(
            'checkpoint_conflict',
            `Expected checkpoint revision ${String(options.expectedRevision)} but found ${existing.revision}`,
            { retryable: true },
          )
        }
      } else if (options?.expectedRevision !== undefined && options.expectedRevision !== null) {
        throw new DurableSessionRecoveryError(
          'checkpoint_conflict',
          `Expected existing checkpoint revision ${options.expectedRevision} but none exists`,
          { retryable: true },
        )
      }
      const nextSeq = (existing?.seq ?? 0) + 1
      const revision = `rev-${nextSeq}`
      const cloned = structuredClone(checkpoint)
      records.set(validFence.agentRunUid, { checkpoint: cloned, revision, seq: nextSeq })
      return { checkpoint: structuredClone(cloned), revision }
    },
    async putStateBlob(input, signal) {
      signal?.throwIfAborted()
      return putScopedBlob('state', input.fence, input.operationId, input.body, input.contentType)
    },
    async getStateBlob(input, signal) {
      signal?.throwIfAborted()
      return getScopedBlob(input.fence, input.ref)
    },
    async putResultBlob(input, signal) {
      signal?.throwIfAborted()
      return putScopedBlob('result', input.fence, input.operationId, input.body, input.contentType)
    },
    async getResultBlob(input, signal) {
      signal?.throwIfAborted()
      return getScopedBlob(input.fence, input.ref)
    },
  }
}

const KNOWN_ANYPI_REFUSAL_CODES = new Set<SessionRecoveryRefusalCode>([
  'capability_unavailable',
  'fence_agent_run_mismatch',
  'fence_workspace_mismatch',
  'stale_writer_fence',
  'provider_mismatch',
  'input_digest_conflict',
  'pending_approval_requires_reconciliation',
  'unconfirmed_steering_delivery',
  'ambiguous_turn_start',
  'unresolved_tool_calls',
  'active_turn_in_progress',
  'native_state_unavailable',
  'native_state_corrupted',
  'missing_native_session',
  'missing_state_body',
  'state_digest_mismatch',
  'missing_result_body',
  'result_digest_mismatch',
  'needs_reconciliation',
  'unsafe_checkpoint_payload',
  'checkpoint_conflict',
])

const isKnownAnypiRefusalCode = (value: unknown): value is SessionRecoveryRefusalCode =>
  typeof value === 'string' && KNOWN_ANYPI_REFUSAL_CODES.has(value as SessionRecoveryRefusalCode)

const toAnypiFetchBody = (body: Uint8Array): BodyInit => {
  if (body.buffer instanceof ArrayBuffer) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  }
  return new Uint8Array(body)
}

export const createAnypiHttpSessionCheckpointStore = (
  env: Record<string, string | undefined> = process.env,
  options: {
    readonly fetch?: typeof fetch
    readonly checkpointTimeoutMs?: number
    readonly blobTimeoutMs?: number
  } = {},
): SessionCheckpointStore | undefined => {
  const baseUrl = env.AGENTS_STEERING_RUNNER_URL?.trim()
  const tokenPath = env.AGENTS_STEERING_TOKEN_PATH?.trim()
  const runName = env.AGENT_RUN_NAME?.trim()
  const namespace = env.AGENT_RUN_NAMESPACE?.trim()
  const runUid = env.AGENT_RUN_UID?.trim()
  const workspaceUid = env.AGENTS_DURABLE_WORKSPACE_UID?.trim() || env.AGENT_RUN_WORKSPACE_UID?.trim()
  if (!baseUrl || !tokenPath || !runName || !namespace || !runUid || !workspaceUid) {
    return undefined
  }

  const fetchImpl = options.fetch ?? fetch
  const checkpointTimeoutMs = options.checkpointTimeoutMs ?? 15_000
  const blobTimeoutMs = options.blobTimeoutMs ?? 30_000

  const buildPath = (suffix: string, extraQuery?: Record<string, string>) => {
    const params = new URLSearchParams({ namespace, ...extraQuery })
    return `/v1/agent-runs/${encodeURIComponent(runName)}/durable/${suffix}?${params.toString()}`
  }

  const mapError = async (response: Response, label: string): Promise<Error> => {
    let code: string | undefined
    let message: string | undefined
    try {
      const parsed = (await response.json()) as Record<string, unknown>
      if (typeof parsed.error === 'string') code = parsed.error
      if (typeof parsed.message === 'string') message = parsed.message
    } catch {
      // Non-JSON response body.
    }
    const detail =
      message ?? (code && !isKnownAnypiRefusalCode(code) ? code : `${label} failed with HTTP ${response.status}`)
    if (isKnownAnypiRefusalCode(code)) {
      return new DurableSessionRecoveryError(code, detail)
    }
    if (response.status === 409) {
      return new DurableSessionRecoveryError(
        /attempt|stale|writer|fence/i.test(detail) ? 'stale_writer_fence' : 'checkpoint_conflict',
        detail,
      )
    }
    if (response.status === 403) {
      if (/runner identity does not match/i.test(detail)) {
        return new DurableSessionRecoveryError('stale_writer_fence', detail)
      }
      if (/workspace|fence/i.test(detail)) {
        return new DurableSessionRecoveryError('fence_workspace_mismatch', detail)
      }
    }
    return new Error(detail)
  }

  const send = async ({
    path,
    method,
    fence,
    headers,
    body,
    timeoutMs,
    signal,
  }: {
    path: string
    method: 'GET' | 'PUT'
    fence: DurableWriterFence
    headers?: Record<string, string>
    body?: BodyInit
    timeoutMs: number
    signal?: AbortSignal
  }) => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const token = (await readFile(tokenPath, { encoding: 'utf8', signal: combined })).trim()
    return fetchImpl(new URL(path, baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'x-agent-run-uid': fence.agentRunUid,
        'x-agent-run-workspace-uid': fence.workspaceUid,
        'x-agent-run-attempt-generation': String(fence.attemptGeneration),
        ...headers,
      },
      ...(body !== undefined ? { body } : {}),
      signal: combined,
      redirect: 'error',
    })
  }

  const putBlob = async (
    kind: 'state' | 'result',
    fence: DurableWriterFence,
    body: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<OpaqueArtifactReference> => {
    const sha256 = computeSha256Hex(body)
    const response = await send({
      path: buildPath(`blobs/${kind}`),
      method: 'PUT',
      fence,
      headers: {
        'content-type': contentType || 'application/octet-stream',
        'x-artifact-sha256': sha256,
      },
      body: toAnypiFetchBody(body),
      timeoutMs: blobTimeoutMs,
      signal,
    })
    if (!response.ok) throw await mapError(response, `Durable ${kind} blob upload`)
    const parsed = (await response.json()) as { ref?: OpaqueArtifactReference }
    if (!parsed.ref) {
      throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', `Durable ${kind} blob response missing ref`)
    }
    assertSafeArtifactReference(parsed.ref, `${kind} blob ref`)
    if (parsed.ref.sha256 !== sha256 || parsed.ref.bytes !== body.byteLength) {
      throw new DurableSessionRecoveryError(
        kind === 'result' ? 'result_digest_mismatch' : 'state_digest_mismatch',
        `Durable ${kind} blob receipt digest or size mismatch`,
      )
    }
    return parsed.ref
  }

  const getBlob = async (
    kind: 'state' | 'result',
    fence: DurableWriterFence,
    ref: OpaqueArtifactReference,
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> => {
    assertSafeArtifactReference(ref, `${kind} blob ref`)
    const response = await send({
      path: buildPath('blob', { ref: ref.ref }),
      method: 'GET',
      fence,
      timeoutMs: blobTimeoutMs,
      signal,
    })
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    if (!response.ok) throw await mapError(response, `Durable ${kind} blob read`)
    return new Uint8Array(await response.arrayBuffer())
  }

  return {
    load: async (fence, signal): Promise<CheckpointLoadResult> => {
      const response = await send({
        path: buildPath('checkpoint'),
        method: 'GET',
        fence,
        timeoutMs: checkpointTimeoutMs,
        signal,
      })
      if (!response.ok) throw await mapError(response, 'Durable checkpoint load')
      const parsed = (await response.json()) as { revision?: string | null; checkpoint?: SessionCheckpoint | null }
      if (!parsed.checkpoint || !parsed.revision) return null
      assertJournalSafeCheckpoint(parsed.checkpoint)
      return { revision: parsed.revision, checkpoint: parsed.checkpoint }
    },
    save: async (checkpoint, saveOptions): Promise<CheckpointWriteResult> => {
      assertJournalSafeCheckpoint(checkpoint)
      const response = await send({
        path: buildPath('checkpoint'),
        method: 'PUT',
        fence: checkpoint.fence,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: saveOptions?.expectedRevision ?? null,
          checkpoint,
        }),
        timeoutMs: checkpointTimeoutMs,
        signal: saveOptions?.signal,
      })
      if (!response.ok) throw await mapError(response, 'Durable checkpoint save')
      const parsed = (await response.json()) as { revision?: string; checkpoint?: SessionCheckpoint }
      if (!parsed.revision || !parsed.checkpoint) {
        throw new DurableSessionRecoveryError(
          'unsafe_checkpoint_payload',
          'Durable checkpoint save response incomplete',
        )
      }
      assertJournalSafeCheckpoint(parsed.checkpoint)
      return { revision: parsed.revision, checkpoint: parsed.checkpoint }
    },
    putStateBlob: (input, signal) => putBlob('state', input.fence, input.body, input.contentType, signal),
    getStateBlob: (input, signal) => getBlob('state', input.fence, input.ref, signal),
    putResultBlob: (input, signal) => putBlob('result', input.fence, input.body, input.contentType, signal),
    getResultBlob: (input, signal) => getBlob('result', input.fence, input.ref, signal),
  }
}

export const resolveAnypiRecoveryOptions = (
  env: Record<string, string | undefined> = process.env,
): AnypiSessionRecoveryOptions | undefined => {
  const checkpointStore = createAnypiHttpSessionCheckpointStore(env)
  if (!checkpointStore) return undefined
  const fence = resolveDurableWriterFenceFromEnv(env)
  const operationId = env.AGENTS_DURABLE_OPERATION_ID?.trim() || undefined
  return {
    checkpointStore,
    fence,
    ...(operationId ? { operationId } : {}),
  }
}
