import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  isRunScopedArtifactKey,
  MAX_RUNNER_ARTIFACT_BYTES,
  RUNNER_ARTIFACT_SHA256_RE,
  verifiedRunnerArtifactReceiptSchema,
} from '../../runner-artifacts'
import { steeringNamespaceSchema, steeringRunNameSchema } from '../../steering/schema'
import { SWARM_API_VERSION, SWARM_LABEL } from '../../swarm/schema'
import { asRecord, asString, readNested } from '../primitives'
import { runnerStatusOutputArtifacts, type RunnerTerminalStatus } from './runner-status'
import { sha256Hex, stableJsonStringifyForHash } from './template-hash'
import type { WorkflowLoopSpec, WorkflowStepSpec } from './workflow'

export const WORKFLOW_EXECUTION_MODE_RESTATE = 'restate'
export const WORKFLOW_LOGICAL_OP_ID_ANNOTATION = 'agents.proompteng.ai/logical-operation-id'
export const WORKFLOW_INPUT_DIGEST_ANNOTATION = 'agents.proompteng.ai/input-digest'
export const WORKFLOW_ATTEMPT_GENERATION_ANNOTATION = 'agents.proompteng.ai/attempt-generation'
export const WORKFLOW_WORKSPACE_UID_ANNOTATION = 'agents.proompteng.ai/workspace-uid'
export const WORKFLOW_LOGICAL_OP_ID_LABEL = 'agents.proompteng.ai/logical-op-id'
export const WORKFLOW_ATTEMPT_LABEL = 'agents.proompteng.ai/step-attempt'

// Strictly URL-safe (encodeURIComponent(v) === v) and valid as a Kubernetes label value.
const LOGICAL_OP_ID_RE = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/
const WORKSPACE_UID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/

export const logicalOperationIdSchema = z.string().regex(LOGICAL_OP_ID_RE)
export const sha256DigestSchema = z.string().regex(RUNNER_ARTIFACT_SHA256_RE)
export const workspaceUidSchema = z.string().regex(WORKSPACE_UID_RE)

export const writerFenceSchema = z.strictObject({
  workspaceUid: workspaceUidSchema,
  attemptGeneration: z.number().int().min(1),
})
export type WriterFence = z.infer<typeof writerFenceSchema>

export const workflowStepIdentitySchema = z.strictObject({
  kind: z.literal('workflow-step'),
  namespace: steeringNamespaceSchema,
  agentRunName: steeringRunNameSchema,
  agentRunUid: workspaceUidSchema,
  stepIndex: z.number().int().min(1),
  stepName: z.string().trim().min(1).max(253),
  iteration: z.number().int().min(0),
  logicalOperationId: logicalOperationIdSchema,
})
export type WorkflowStepIdentity = z.infer<typeof workflowStepIdentitySchema>

export const stepWriteOutcomeSchema = z.enum(['not_started', 'dispatched', 'unknown_outcome', 'committed', 'failed'])
export type StepWriteOutcome = z.infer<typeof stepWriteOutcomeSchema>

export const opaqueResultScopeSchema = z.strictObject({
  namespace: steeringNamespaceSchema,
  agentRunName: steeringRunNameSchema,
  agentRunUid: workspaceUidSchema,
  logicalOperationId: logicalOperationIdSchema,
})
export type OpaqueResultScope = z.infer<typeof opaqueResultScopeSchema>

// Journal-safe: opaque run-scoped storage key + SHA-256 digest only (no URLs, auth tokens, or model text).
export const opaqueResultRefSchema = z.strictObject({
  artifactKey: z.string().min(1).max(512),
  sha256: sha256DigestSchema,
  bytes: z.number().int().min(0).max(MAX_RUNNER_ARTIFACT_BYTES),
  verifiedReadback: z.literal(true),
  contentType: z.string().trim().min(1).max(128).optional(),
  scope: opaqueResultScopeSchema,
})
export type OpaqueResultRef = z.infer<typeof opaqueResultRefSchema>

export const workflowStepCheckpointSchema = z.strictObject({
  identity: workflowStepIdentitySchema,
  inputDigest: sha256DigestSchema,
  fence: writerFenceSchema,
  phase: z.enum(['Pending', 'Running', 'Retrying', 'Succeeded', 'Failed', 'Cancelled']),
  writeOutcome: stepWriteOutcomeSchema,
  jobRef: z
    .strictObject({
      name: z.string().min(1).max(253),
      namespace: steeringNamespaceSchema,
      uid: workspaceUidSchema.optional(),
    })
    .optional(),
  restateInvocationId: z.string().trim().min(1).max(256).optional(),
  resultRef: opaqueResultRefSchema.optional(),
  updatedAt: z.iso.datetime(),
})
export type WorkflowStepCheckpoint = z.infer<typeof workflowStepCheckpointSchema>

export type WorkflowStepDispatchRequest = {
  identity: WorkflowStepIdentity
  inputDigest: string
  fence: WriterFence
  expectedJobName: string
  workspaceClaimName: string
  priorResultRef?: OpaqueResultRef
}

export type WorkflowStepDispatchOutcome =
  | {
      status: 'dispatched'
      jobRef: { name: string; namespace: string; uid?: string }
      restateInvocationId?: string
    }
  | {
      status: 'unknown_outcome'
      reason: string
    }
  | {
      status: 'rejected'
      reason: string
      message: string
      retryable: boolean
    }

export type WorkflowStepReconcileOutcome =
  | {
      status: 'found'
      inputDigest: string
      fence: WriterFence
      jobRef: { name: string; namespace: string; uid?: string }
      restateInvocationId?: string
      phase?: 'Running' | 'Succeeded' | 'Failed' | 'Cancelled'
      resultRef?: OpaqueResultRef
    }
  | {
      status: 'not_found'
      activeWriterPresent: boolean
    }
  | {
      status: 'unknown'
      reason: string
    }

export type OpaqueResultReadOutcome =
  | { status: 'found'; body: Uint8Array }
  | { status: 'missing' }
  | { status: 'access_denied'; message?: string }

export type OpaqueResultBodyReader = {
  readResultBody: (ref: OpaqueResultRef) => Promise<OpaqueResultReadOutcome>
}

export type WorkflowDurableExecutionHooks = {
  /** Whether looped workflow steps are supported by this durable integration. Defaults to false. */
  supportsLoops?: boolean
  /** Bind and verify the single-writer workspace PVC for this workflow AgentRun. */
  ensureWorkspace: (input: {
    agentRun: Record<string, unknown>
    namespace: string
    agentRunUid: string
  }) => Promise<{ claimName: string; workspaceUid: string }>
  /** Load the durable checkpoint for (agentRunUid, logicalOperationId), if present. */
  loadCheckpoint: (identity: WorkflowStepIdentity) => Promise<WorkflowStepCheckpoint | null>
  /** Persist a Restate-journal-safe checkpoint (metadata, digests, fences, opaque refs only). */
  saveCheckpoint: (checkpoint: WorkflowStepCheckpoint) => Promise<void>
  /**
   * Authoritatively read back whether a previous write/dispatch for this step already took effect.
   * Always invoked before issuing or retrying a write so unknown-outcome writes are never blindly repeated.
   */
  reconcileStepWrite: (input: {
    identity: WorkflowStepIdentity
    expectedJobName: string
    expectedInputDigest: string
    expectedFence: WriterFence
  }) => Promise<WorkflowStepReconcileOutcome>
  /**
   * Optional custom durable step dispatch (for example, Restate workflow or controller handoff).
   * When omitted, the workflow reconciler submits via deps.submitJobRun with replay/fence labels.
   */
  dispatchStep?: (request: WorkflowStepDispatchRequest) => Promise<WorkflowStepDispatchOutcome>
  /**
   * Read back an opaque result reference from access-controlled artifact storage.
   * A receipt alone cannot restore a missing body.
   */
  readResultBody?: (ref: OpaqueResultRef) => Promise<OpaqueResultReadOutcome>
  /** Cancel in-flight durable execution for this workflow AgentRun or step. */
  cancelExecution?: (input: {
    namespace: string
    agentRunName: string
    agentRunUid: string
    logicalOperationId?: string
    fence?: WriterFence
    reason: string
  }) => Promise<void>
}

export class WorkflowExecutionConfigError extends Error {
  readonly reason: string

  constructor(reason: string, message: string) {
    super(message)
    this.name = 'WorkflowExecutionConfigError'
    this.reason = reason
  }
}

export class WorkflowInputDigestConflictError extends Error {
  readonly expectedDigest: string
  readonly actualDigest: string
  readonly logicalOperationId: string

  constructor(logicalOperationId: string, expectedDigest: string, actualDigest: string) {
    super(
      `Canonical input digest conflict for logical operation ${logicalOperationId}: expected ${expectedDigest}, got ${actualDigest}`,
    )
    this.name = 'WorkflowInputDigestConflictError'
    this.logicalOperationId = logicalOperationId
    this.expectedDigest = expectedDigest
    this.actualDigest = actualDigest
  }
}

export type WriterFenceViolationReason =
  | 'workspace_uid_mismatch'
  | 'stale_attempt_generation'
  | 'future_attempt_generation'

export class WriterFenceError extends Error {
  readonly reason: WriterFenceViolationReason

  constructor(reason: WriterFenceViolationReason, message: string) {
    super(message)
    this.name = 'WriterFenceError'
    this.reason = reason
  }
}

export class ResultBodyVerificationError extends Error {
  readonly reason: 'invalid_ref' | 'scope_mismatch' | 'missing_body' | 'access_denied' | 'digest_mismatch'

  constructor(
    reason: 'invalid_ref' | 'scope_mismatch' | 'missing_body' | 'access_denied' | 'digest_mismatch',
    message: string,
  ) {
    super(message)
    this.name = 'ResultBodyVerificationError'
    this.reason = reason
  }
}

export const deriveWorkflowStepOperationId = (input: {
  stepIndex: number
  stepName: string
  iteration?: number
}): string => {
  const stepIndex = Math.trunc(input.stepIndex)
  const iteration = Math.trunc(input.iteration ?? 0)
  const stepName = input.stepName.trim()
  if (stepIndex < 1 || !stepName || iteration < 0) {
    throw new Error('Invalid workflow step coordinates for logical operation ID')
  }
  const suffix = sha256Hex(
    stableJsonStringifyForHash({
      schemaVersion: 'workflow-step-op:v1',
      stepIndex,
      stepName,
      iteration,
    }),
  ).slice(0, 16)
  const id = iteration > 0 ? `wf-s${stepIndex}-i${iteration}-${suffix}` : `wf-s${stepIndex}-${suffix}`
  return logicalOperationIdSchema.parse(id)
}

export const buildWorkflowStepIdentity = (input: {
  namespace: string
  agentRunName: string
  agentRunUid: string
  stepIndex: number
  stepName: string
  iteration?: number
  logicalOperationId?: string
}): WorkflowStepIdentity => {
  const iteration = input.iteration ?? 0
  const logicalOperationId =
    input.logicalOperationId ??
    deriveWorkflowStepOperationId({ stepIndex: input.stepIndex, stepName: input.stepName, iteration })
  return workflowStepIdentitySchema.parse({
    kind: 'workflow-step',
    namespace: input.namespace,
    agentRunName: input.agentRunName,
    agentRunUid: input.agentRunUid,
    stepIndex: input.stepIndex,
    stepName: input.stepName,
    iteration,
    logicalOperationId,
  })
}

/**
 * Canonical URL-safe replay key combining immutable AgentRun UID and logical step/operation ID.
 * Never uses colons or slashes so Restate ingress idempotency/key routing requires no percent-encoding.
 */
export const formatReplayIdentityKey = (agentRunUid: string, logicalOperationId: string): string => {
  const uid = workspaceUidSchema.parse(agentRunUid)
  const op = logicalOperationIdSchema.parse(logicalOperationId)
  return `${uid}--${op}`
}

export const computeWorkflowStepInputDigest = (input: {
  identity: WorkflowStepIdentity
  agentName: string
  providerName: string
  workloadImage: string
  implementation: Record<string, unknown>
  parameters: Record<string, string>
  workload: Record<string, unknown> | null
  systemPromptHash?: string | null
  vcs?: Record<string, unknown> | null
  loop?: WorkflowLoopSpec | null
  priorControlDigest?: string | null
  priorResultRef?: OpaqueResultRef | null
}): string => {
  const vcsContext = asRecord(input.vcs)
  const canonicalVcs = vcsContext
    ? {
        provider: asString(vcsContext.provider) ?? null,
        repository: asString(vcsContext.repository) ?? null,
        baseBranch: asString(vcsContext.baseBranch) ?? null,
        headBranch: asString(vcsContext.headBranch) ?? null,
        mode: asString(vcsContext.mode) ?? null,
      }
    : null
  return sha256Hex(
    stableJsonStringifyForHash({
      schemaVersion: 'workflow-step-input:v1',
      namespace: input.identity.namespace,
      agentRunName: input.identity.agentRunName,
      agentRunUid: input.identity.agentRunUid,
      logicalOperationId: input.identity.logicalOperationId,
      stepIndex: input.identity.stepIndex,
      stepName: input.identity.stepName,
      iteration: input.identity.iteration,
      agentName: input.agentName,
      providerName: input.providerName,
      workloadImage: input.workloadImage,
      implementation: input.implementation,
      parameters: input.parameters,
      workload: input.workload ?? null,
      systemPromptHash: input.systemPromptHash ?? null,
      vcs: canonicalVcs,
      loop: input.loop ?? null,
      priorControlDigest: input.priorControlDigest ?? null,
      priorResultRef: input.priorResultRef
        ? {
            artifactKey: input.priorResultRef.artifactKey,
            sha256: input.priorResultRef.sha256,
            bytes: input.priorResultRef.bytes,
          }
        : null,
    }),
  )
}

export const assertMatchingInputDigest = (
  logicalOperationId: string,
  expectedDigest: string,
  actualDigest: string,
): void => {
  if (expectedDigest !== actualDigest) {
    throw new WorkflowInputDigestConflictError(logicalOperationId, expectedDigest, actualDigest)
  }
}

export const assertWriterFence = (expected: WriterFence, candidate: WriterFence): void => {
  const parsedExpected = writerFenceSchema.parse(expected)
  const parsedCandidate = writerFenceSchema.parse(candidate)
  if (parsedCandidate.workspaceUid !== parsedExpected.workspaceUid) {
    throw new WriterFenceError(
      'workspace_uid_mismatch',
      `Writer fence rejected mismatched workspace UID ${parsedCandidate.workspaceUid} (expected ${parsedExpected.workspaceUid})`,
    )
  }
  if (parsedCandidate.attemptGeneration < parsedExpected.attemptGeneration) {
    throw new WriterFenceError(
      'stale_attempt_generation',
      `Writer fence rejected stale attempt generation ${parsedCandidate.attemptGeneration} (active ${parsedExpected.attemptGeneration})`,
    )
  }
  if (parsedCandidate.attemptGeneration > parsedExpected.attemptGeneration) {
    throw new WriterFenceError(
      'future_attempt_generation',
      `Writer fence rejected unexpected future attempt generation ${parsedCandidate.attemptGeneration} (active ${parsedExpected.attemptGeneration})`,
    )
  }
}

export const isWriterFenceStale = (active: WriterFence, candidate: WriterFence): boolean =>
  candidate.workspaceUid !== active.workspaceUid || candidate.attemptGeneration < active.attemptGeneration

export const validateOpaqueResultRef = (ref: unknown, expectedScope: OpaqueResultScope): OpaqueResultRef => {
  const parsed = opaqueResultRefSchema.safeParse(ref)
  if (!parsed.success) {
    throw new ResultBodyVerificationError('invalid_ref', 'Result reference failed strict schema validation')
  }
  const value = parsed.data
  if (
    value.scope.namespace !== expectedScope.namespace ||
    value.scope.agentRunName !== expectedScope.agentRunName ||
    value.scope.agentRunUid !== expectedScope.agentRunUid ||
    value.scope.logicalOperationId !== expectedScope.logicalOperationId
  ) {
    throw new ResultBodyVerificationError('scope_mismatch', 'Result reference scope does not match owning operation')
  }
  if (
    !isRunScopedArtifactKey(value.artifactKey, {
      namespace: expectedScope.namespace,
      name: expectedScope.agentRunName,
      uid: expectedScope.agentRunUid,
    })
  ) {
    throw new ResultBodyVerificationError(
      'scope_mismatch',
      'Result reference artifact key is outside the owning AgentRun scope',
    )
  }
  return value
}

export const verifyOpaqueResultBody = async (
  ref: unknown,
  expectedScope: OpaqueResultScope,
  reader: OpaqueResultBodyReader,
): Promise<
  | { ok: true; ref: OpaqueResultRef; body: Uint8Array }
  | {
      ok: false
      reason: 'invalid_ref' | 'scope_mismatch' | 'missing_body' | 'access_denied' | 'digest_mismatch'
      message: string
    }
> => {
  let validated: OpaqueResultRef
  try {
    validated = validateOpaqueResultRef(ref, expectedScope)
  } catch (error) {
    if (error instanceof ResultBodyVerificationError) {
      return { ok: false, reason: error.reason, message: error.message }
    }
    throw error
  }
  const read = await reader.readResultBody(validated)
  if (read.status === 'missing') {
    return {
      ok: false,
      reason: 'missing_body',
      message: `Result body missing for ${validated.artifactKey}; a receipt alone cannot restore a missing body`,
    }
  }
  if (read.status === 'access_denied') {
    return {
      ok: false,
      reason: 'access_denied',
      message: read.message ?? `Access denied reading result body ${validated.artifactKey}`,
    }
  }
  if (read.body.byteLength !== validated.bytes) {
    return {
      ok: false,
      reason: 'digest_mismatch',
      message: `Result body size mismatch for ${validated.artifactKey}: expected ${validated.bytes} bytes, got ${read.body.byteLength}`,
    }
  }
  const actualSha256 = createHash('sha256').update(read.body).digest('hex')
  if (actualSha256 !== validated.sha256) {
    return {
      ok: false,
      reason: 'digest_mismatch',
      message: `Result body SHA-256 mismatch for ${validated.artifactKey}`,
    }
  }
  return { ok: true, ref: validated, body: read.body }
}

export const extractOpaqueResultRefFromRunner = (
  runner: RunnerTerminalStatus | null | undefined,
  scope: OpaqueResultScope,
): OpaqueResultRef | undefined => {
  if (!runner) return undefined
  const artifacts = runnerStatusOutputArtifacts(runner)
  for (const raw of artifacts) {
    const receipt = verifiedRunnerArtifactReceiptSchema.safeParse(raw)
    if (!receipt.success) continue
    const candidate: OpaqueResultRef = {
      artifactKey: receipt.data.key,
      sha256: receipt.data.sha256,
      bytes: receipt.data.bytes,
      verifiedReadback: true,
      scope,
    }
    try {
      return validateOpaqueResultRef(candidate, scope)
    } catch {
      // Ignore artifacts outside this AgentRun's access-controlled scope.
    }
  }
  return undefined
}

const isSwarmOwnedAgentRun = (agentRun: Record<string, unknown>): boolean => {
  if (readNested(agentRun, ['metadata', 'labels', SWARM_LABEL]) != null) return true
  const owners = readNested(agentRun, ['metadata', 'ownerReferences'])
  return (
    Array.isArray(owners) &&
    owners.some((entry) => {
      const ref = asRecord(entry)
      return ref?.apiVersion === SWARM_API_VERSION && ref.kind === 'Swarm'
    })
  )
}

export const validateWorkflowExecutionConfig = (input: {
  agentRun: Record<string, unknown>
  runtimeConfig: Record<string, unknown>
  steps: WorkflowStepSpec[]
  durableExecution?: WorkflowDurableExecutionHooks
}): { mode: 'standard' } | { mode: 'restate'; hooks: WorkflowDurableExecutionHooks } => {
  const raw = input.runtimeConfig.execution
  if (raw === undefined || raw === null) {
    return { mode: 'standard' }
  }
  if (typeof raw !== 'string' || raw !== WORKFLOW_EXECUTION_MODE_RESTATE) {
    throw new WorkflowExecutionConfigError(
      'InvalidExecutionConfig',
      `Unsupported runtime.config.execution value; only "${WORKFLOW_EXECUTION_MODE_RESTATE}" is supported`,
    )
  }
  if (isSwarmOwnedAgentRun(input.agentRun)) {
    throw new WorkflowExecutionConfigError(
      'InvalidExecutionConfig',
      'Swarm-owned AgentRuns cannot use workflow runtime execution',
    )
  }
  if (!input.durableExecution) {
    throw new WorkflowExecutionConfigError(
      'InvalidExecutionConfig',
      'Restate workflow execution is not enabled without wired durable workflow hooks',
    )
  }
  if (input.runtimeConfig.backoffLimit != null) {
    throw new WorkflowExecutionConfigError(
      'InvalidExecutionConfig',
      'Restate workflow execution does not allow custom runtime.config.backoffLimit',
    )
  }
  const uid = asString(readNested(input.agentRun, ['metadata', 'uid']))
  if (!uid || !workspaceUidSchema.safeParse(uid).success) {
    throw new WorkflowExecutionConfigError(
      'InvalidExecutionConfig',
      'Restate workflow execution requires an assigned AgentRun UID',
    )
  }
  const hasLoop = input.steps.some((step) => step.loop !== null)
  if (hasLoop && input.durableExecution.supportsLoops !== true) {
    throw new WorkflowExecutionConfigError(
      'InvalidExecutionConfig',
      'Restate workflow execution does not support workflow loops for this integration',
    )
  }
  return { mode: 'restate', hooks: input.durableExecution }
}

export const buildWorkflowStepJobLabels = (input: {
  stepNameLabel: string
  stepIndex: number
  iteration?: number
  logicalOperationId: string
  attempt: number
}): Record<string, string> => ({
  'agents.proompteng.ai/step': input.stepNameLabel,
  'agents.proompteng.ai/step-index': String(input.stepIndex),
  ...(input.iteration && input.iteration > 0 ? { 'agents.proompteng.ai/step-iteration': String(input.iteration) } : {}),
  [WORKFLOW_LOGICAL_OP_ID_LABEL]: logicalOperationIdSchema.parse(input.logicalOperationId),
  [WORKFLOW_ATTEMPT_LABEL]: String(Math.max(1, Math.trunc(input.attempt))),
})

export const cancelWorkflowExecution = async (input: {
  agentRun: Record<string, unknown>
  namespace: string
  reason: string
  logicalOperationId?: string
  fence?: WriterFence
  durableExecution?: WorkflowDurableExecutionHooks
}): Promise<boolean> => {
  if (!input.durableExecution?.cancelExecution) return false
  const agentRunName = asString(readNested(input.agentRun, ['metadata', 'name']))
  const agentRunUid = asString(readNested(input.agentRun, ['metadata', 'uid']))
  if (!agentRunName || !agentRunUid) return false
  await input.durableExecution.cancelExecution({
    namespace: input.namespace,
    agentRunName,
    agentRunUid,
    logicalOperationId: input.logicalOperationId,
    fence: input.fence,
    reason: input.reason,
  })
  return true
}
