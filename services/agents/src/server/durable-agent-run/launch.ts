import { posix as posixPath } from 'node:path'

import {
  assertDistinctOperationIdAndInputDigest,
  computeCanonicalInputDigest,
  kubeUidSchema,
  operationIdSchema,
} from '../../durable-execution/contract'
import { SWARM_LABEL } from '../../swarm/schema'
import type { KubernetesClient } from '../kube-types'
import { asString, readNested } from '../primitives'
import {
  buildDurableWorkspaceFence,
  DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
  ensureRunWorkspace,
  parseAttemptGeneration,
  type DurableWorkspaceFence,
} from './workspace'

export const RESTATE_EXECUTION_MODE = 'restate'
export const WORKSPACE_UID = 'agents.proompteng.ai/workspace-uid'
export const RESTATE_INVOCATION = 'agents.proompteng.ai/restate-invocation'
export const DISPATCHED_BY = 'agents.proompteng.ai/restate-dispatch'
export const ATTEMPT_GENERATION = 'agents.proompteng.ai/attempt-generation'
export const ATTEMPT_GENERATION_LABEL = 'agents.proompteng.ai/attempt-generation'
export const OPERATION_ID = 'agents.proompteng.ai/operation-id'
export const CHECKPOINT_ID = 'agents.proompteng.ai/checkpoint-id'
export const RESULT_REF = 'agents.proompteng.ai/result-ref'
export const RESULT_DIGEST = 'agents.proompteng.ai/result-digest'
export const DURABLE_CHECKOUT_MOUNT_PATH = '/workspace/lab'
export const DURABLE_CHECKOUT_VOLUME = 'durable-checkout'
export const DURABLE_WORKSPACE_ENV = 'AGENTS_DURABLE_WORKSPACE'
export const DURABLE_WORKSPACE_UID_ENV = 'AGENTS_DURABLE_WORKSPACE_UID'
export const DURABLE_ATTEMPT_GENERATION_ENV = 'AGENTS_DURABLE_ATTEMPT_GENERATION'
export const DURABLE_OPERATION_ID_ENV = 'AGENTS_DURABLE_OPERATION_ID'
export const DURABLE_INPUT_DIGEST_ENV = 'AGENTS_DURABLE_INPUT_DIGEST'
export const DURABLE_CHECKPOINT_ID_ENV = 'AGENTS_DURABLE_CHECKPOINT_ID'
export const DURABLE_RESULT_REF_ENV = 'AGENTS_DURABLE_RESULT_REF'
export const DURABLE_RESULT_DIGEST_ENV = 'AGENTS_DURABLE_RESULT_DIGEST'

export const DEFAULT_DURABLE_MAX_RECOVERY_ATTEMPTS = 2
export const MAX_ALLOWED_DURABLE_RECOVERY_ATTEMPTS = 10

const RESERVED_DURABLE_ENV_NAMES = new Set<string>([
  DURABLE_WORKSPACE_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_OPERATION_ID_ENV,
  DURABLE_INPUT_DIGEST_ENV,
  DURABLE_CHECKPOINT_ID_ENV,
  DURABLE_RESULT_REF_ENV,
  DURABLE_RESULT_DIGEST_ENV,
])

const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const OPAQUE_ID_RE = /^\S{1,256}$/
const OPAQUE_REF_RE = /^\S{1,512}$/
const FORBIDDEN_AUTH_REF_RE =
  /(?:[?&](?:token|sig|signature|auth|password|secret|key|x-amz-signature|x-amz-security-token)=|bearer\s+|basic\s+|https?:\/\/[^/\s]+@)/i

const hasAsciiControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export const isValidSha256Hex = (value: unknown): value is string =>
  typeof value === 'string' && SHA256_HEX_RE.test(value)

export const isValidOpaqueIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && OPAQUE_ID_RE.test(value) && !hasAsciiControlChar(value)

export const isValidOpaqueResultRef = (value: unknown): value is string =>
  typeof value === 'string' &&
  OPAQUE_REF_RE.test(value) &&
  !hasAsciiControlChar(value) &&
  !FORBIDDEN_AUTH_REF_RE.test(value)

export const resolveDurableMaxRecoveryAttempts = (runtimeConfig?: Record<string, unknown> | null): number => {
  const raw = runtimeConfig?.maxRecoveryAttempts
  if (raw === undefined || raw === null) return DEFAULT_DURABLE_MAX_RECOVERY_ATTEMPTS
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_ALLOWED_DURABLE_RECOVERY_ATTEMPTS) {
    throw new Error(
      `runtime.config.maxRecoveryAttempts must be an integer between 0 and ${MAX_ALLOWED_DURABLE_RECOVERY_ATTEMPTS}`,
    )
  }
  return raw
}

export const isStandaloneRestateRun = (run: Record<string, unknown>): boolean =>
  readNested(run, ['spec', 'runtime', 'type']) === 'job' &&
  readNested(run, ['spec', 'runtime', 'config', 'execution']) === RESTATE_EXECUTION_MODE &&
  readNested(run, ['spec', 'runtime', 'config', 'managed']) !== true &&
  !asString(readNested(run, ['metadata', 'labels', SWARM_LABEL]))

export const durableAttemptJobSuffix = (attemptGeneration: number): string => {
  const parsed = parseAttemptGeneration(attemptGeneration)
  if (parsed === null || parsed !== attemptGeneration) {
    throw new Error('Durable attempt generation must be a positive integer')
  }
  return parsed === 1 ? 'job' : `job-a${parsed}`
}

export const defaultDurableOperationId = (agentRunUid: string): string => {
  if (!isValidOpaqueIdentifier(agentRunUid)) {
    throw new Error('Durable execution requires a valid AgentRun UID for logical operation identity')
  }
  return `run:${agentRunUid}:execute`
}

export type OperationReplayIdentity = {
  agentRunUid: string
  logicalOperationId: string
  canonicalInputDigest: string
  replayKey: string
}

export const buildOperationReplayIdentity = (input: {
  agentRunUid: string
  logicalOperationId: string
  payload: unknown
}): OperationReplayIdentity => {
  const agentRunUid = kubeUidSchema.parse(input.agentRunUid)
  const logicalOperationId = operationIdSchema.parse(input.logicalOperationId)
  const canonicalInputDigest = computeCanonicalInputDigest(input.payload)
  assertDistinctOperationIdAndInputDigest(logicalOperationId, canonicalInputDigest)
  return {
    agentRunUid,
    logicalOperationId,
    canonicalInputDigest,
    replayKey: `${agentRunUid}:${logicalOperationId}`,
  }
}

export type DurableResumeCheckpointBinding = {
  checkpointId: string
  resultRef: string
  resultDigest: string
}

export type DurableAttemptLaunchSpec = {
  attemptGeneration: number
  operationId: string
  inputDigest?: string
  restateInvocationId?: string
  resumeCheckpoint?: DurableResumeCheckpointBinding | null
  allowRetryWithoutCheckpoint?: boolean
}

export type PreparedDurableWorkspace = {
  claimName: string
  uid: string
  fence: DurableWorkspaceFence
  operationId: string
  inputDigest?: string
  resumeCheckpoint?: DurableResumeCheckpointBinding
}

export class RestateDispatchError extends Error {
  readonly retryable: boolean

  constructor(message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RestateDispatchError'
    this.retryable = retryable
  }
}

export const isRetryableRestateDispatchError = (error: unknown) =>
  error instanceof RestateDispatchError && error.retryable

export const validateExecutionConfig = (input: {
  runtimeType: string
  runtimeConfig?: Record<string, unknown> | null
  hasWorkflow?: boolean
  isSwarm?: boolean
  nameSuffix?: string
  allowWorkflow?: boolean
  allowSwarm?: boolean
  allowManaged?: boolean
}): boolean => {
  const raw = input.runtimeConfig?.execution
  const managedRaw = input.runtimeConfig?.managed
  if (managedRaw !== undefined && managedRaw !== null && typeof managedRaw !== 'boolean') {
    throw new Error('runtime.config.managed must be a boolean')
  }
  const managed = managedRaw === true
  if (raw === undefined || raw === null) {
    if (managed) {
      throw new Error(`runtime.config.managed requires runtime.config.execution="${RESTATE_EXECUTION_MODE}"`)
    }
    return false
  }
  if (typeof raw !== 'string' || raw !== RESTATE_EXECUTION_MODE) {
    throw new Error(`Unsupported runtime.config.execution value; only "${RESTATE_EXECUTION_MODE}" is supported`)
  }
  if (input.runtimeConfig?.backoffLimit != null) {
    throw new Error('Restate execution does not allow custom runtime.config.backoffLimit')
  }
  if (managed) {
    if (!input.allowManaged || input.runtimeType !== 'job' || input.hasWorkflow || input.isSwarm || input.nameSuffix) {
      throw new Error(
        'Managed Restate execution requires managed execution enabled on a standalone Job runtime without workflow, swarm, or custom nameSuffix',
      )
    }
    return true
  }
  if (input.runtimeType === 'workflow' && input.hasWorkflow) {
    if (!input.allowWorkflow || input.isSwarm) {
      throw new Error('Restate execution requires wired durable workflow hooks and cannot combine workflow with swarm')
    }
    resolveDurableMaxRecoveryAttempts(input.runtimeConfig)
    return true
  }
  if (input.runtimeType === 'job' && input.isSwarm) {
    if (!input.allowSwarm || input.hasWorkflow || input.nameSuffix) {
      throw new Error(
        'Restate Swarm execution requires wired durable Swarm hooks without workflow or custom nameSuffix',
      )
    }
    resolveDurableMaxRecoveryAttempts(input.runtimeConfig)
    return true
  }
  if (input.runtimeType !== 'job' || input.hasWorkflow || input.isSwarm || input.nameSuffix) {
    throw new Error(
      'Restate execution requires a standalone Job runtime without workflow, swarm, or custom backoffLimit',
    )
  }
  resolveDurableMaxRecoveryAttempts(input.runtimeConfig)
  return true
}

const normalizeMountPath = (raw: unknown): string | null => {
  const value = asString(raw)
  if (!value) return null
  if (!value.startsWith('/')) return null
  const normalized = posixPath.normalize(value).replace(/\/+$/, '')
  return normalized || '/'
}

const collidesWithDurableCheckout = (entry: Record<string, unknown>): boolean => {
  const normalized = normalizeMountPath(entry.mountPath)
  if (!normalized) return false
  if (normalized === DURABLE_CHECKOUT_MOUNT_PATH || normalized.startsWith(`${DURABLE_CHECKOUT_MOUNT_PATH}/`)) {
    return true
  }
  // A read-only parent mount covering /workspace/lab would block mounting the writable checkout volume underneath it.
  if (entry.readOnly === true && (normalized === '/' || DURABLE_CHECKOUT_MOUNT_PATH.startsWith(`${normalized}/`))) {
    return true
  }
  return false
}

export const prepareDurableJob = async (
  kube: Pick<KubernetesClient, 'get' | 'createManifest'>,
  run: Record<string, unknown>,
  pod: {
    mounts: Record<string, unknown>[]
    volumes: { name: string; spec: Record<string, unknown> }[]
    env: { name: string; value?: string }[]
  },
  attempt?: DurableAttemptLaunchSpec,
): Promise<PreparedDurableWorkspace> => {
  if (
    pod.volumes.some((entry) => entry.name === DURABLE_CHECKOUT_VOLUME) ||
    pod.mounts.some(collidesWithDurableCheckout) ||
    pod.env.some((entry) => RESERVED_DURABLE_ENV_NAMES.has(entry.name))
  ) {
    throw new Error('The durable checkout mount and environment are reserved')
  }

  const runUid = asString(readNested(run, ['metadata', 'uid']))
  if (!runUid) {
    throw new Error('Durable execution requires an assigned AgentRun UID')
  }
  const attemptGeneration = attempt?.attemptGeneration ?? 1
  const parsedGeneration = parseAttemptGeneration(attemptGeneration)
  if (parsedGeneration === null || parsedGeneration !== attemptGeneration) {
    throw new Error('Durable attempt generation must be a positive integer')
  }
  const operationId = attempt?.operationId ?? defaultDurableOperationId(runUid)
  if (!isValidOpaqueIdentifier(operationId)) {
    throw new Error('Durable execution requires a valid logical operation ID')
  }
  const inputDigest = attempt?.inputDigest
  if (inputDigest !== undefined && !isValidSha256Hex(inputDigest)) {
    throw new Error('Durable execution input digest must be a canonical SHA-256 hex digest')
  }
  const resumeCheckpoint = attempt?.resumeCheckpoint ?? undefined
  if (parsedGeneration > 1) {
    if (!resumeCheckpoint && !attempt?.allowRetryWithoutCheckpoint) {
      throw new Error('Durable recovery attempt requires a committed checkpoint binding')
    }
    if (!inputDigest) {
      throw new Error('Durable recovery attempt requires a canonical input digest')
    }
  }
  if (resumeCheckpoint) {
    if (
      !isValidOpaqueIdentifier(resumeCheckpoint.checkpointId) ||
      !isValidOpaqueResultRef(resumeCheckpoint.resultRef) ||
      !isValidSha256Hex(resumeCheckpoint.resultDigest)
    ) {
      throw new Error('Durable recovery checkpoint binding has an invalid checkpoint ID, result reference, or digest')
    }
  }

  const workspace = await ensureRunWorkspace(kube, run)
  const fence = buildDurableWorkspaceFence(run, workspace.uid, parsedGeneration)
  pod.volumes.push({
    name: DURABLE_CHECKOUT_VOLUME,
    spec: { persistentVolumeClaim: { claimName: workspace.claimName } },
  })
  pod.mounts.push({
    name: DURABLE_CHECKOUT_VOLUME,
    mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
    subPath: DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
  })
  pod.env.push(
    { name: DURABLE_WORKSPACE_ENV, value: DURABLE_CHECKOUT_MOUNT_PATH },
    { name: DURABLE_WORKSPACE_UID_ENV, value: fence.workspaceUid },
    { name: DURABLE_ATTEMPT_GENERATION_ENV, value: String(fence.attemptGeneration) },
    { name: DURABLE_OPERATION_ID_ENV, value: operationId },
    ...(inputDigest ? [{ name: DURABLE_INPUT_DIGEST_ENV, value: inputDigest }] : []),
    ...(resumeCheckpoint
      ? [
          { name: DURABLE_CHECKPOINT_ID_ENV, value: resumeCheckpoint.checkpointId },
          { name: DURABLE_RESULT_REF_ENV, value: resumeCheckpoint.resultRef },
          { name: DURABLE_RESULT_DIGEST_ENV, value: resumeCheckpoint.resultDigest },
        ]
      : []),
  )
  return {
    claimName: workspace.claimName,
    uid: workspace.uid,
    fence,
    operationId,
    ...(inputDigest ? { inputDigest } : {}),
    ...(resumeCheckpoint ? { resumeCheckpoint } : {}),
  }
}

// Each Kubernetes Job represents exactly one fenced attempt generation.
// Kubernetes never silently replaces a Pod inside the same Job; recovery orchestration
// verifies stop proof, committed checkpoints, and retry budget before creating attempt N+1.
export const durableJobPolicy = {
  suspend: true,
  backoffLimit: 0,
  podReplacementPolicy: 'Failed',
  podFailurePolicy: {
    rules: [
      { action: 'FailJob', onPodConditions: [{ type: 'DisruptionTarget', status: 'True' }] },
      { action: 'FailJob', onExitCodes: { operator: 'NotIn', values: [0] } },
    ],
  },
}

export const executionIdentity = (run: Record<string, unknown>) => {
  const name = asString(readNested(run, ['metadata', 'name']))
  const namespace = asString(readNested(run, ['metadata', 'namespace']))
  const uid = asString(readNested(run, ['metadata', 'uid']))
  if (!name || !namespace || !uid) throw new Error('Durable execution requires an assigned AgentRun identity')
  return { name, namespace, uid }
}

export const sendExecution = async (run: Record<string, unknown>): Promise<string> => {
  const ingress = process.env.AGENTS_RESTATE_INGRESS_URL?.trim()
  if (!ingress) throw new RestateDispatchError('Restate execution is unavailable on this controller', false)
  const id = executionIdentity(run)
  let url: URL
  try {
    // Workflow identity keyed by immutable AgentRun UID makes retry after a lost receipt idempotent.
    url = new URL('/AgentRunExecution/' + encodeURIComponent(id.uid) + '/run/send', ingress)
  } catch (error) {
    throw new RestateDispatchError('Configured AGENTS_RESTATE_INGRESS_URL is invalid', false, { cause: error })
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(id),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
  } catch (error) {
    throw new RestateDispatchError(
      `Restate execution dispatch failed before receipt: ${error instanceof Error ? error.message : String(error)}`,
      true,
      { cause: error },
    )
  }

  if (response.status !== 202) {
    await response.body?.cancel()
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500
    throw new RestateDispatchError('Restate execution dispatch returned HTTP ' + response.status, retryable)
  }

  let receipt: unknown
  try {
    receipt = await response.json()
  } catch (error) {
    throw new RestateDispatchError('Restate execution receipt was lost before decoding', true, { cause: error })
  }

  const invocationId = asString(readNested(receipt, ['invocationId']))
  const status = readNested(receipt, ['status'])
  if (!invocationId || (status !== 'Accepted' && status !== 'PreviouslyAccepted')) {
    throw new RestateDispatchError('Restate did not accept the execution', false)
  }
  return invocationId
}

export type DurableJobReference = {
  restateInvocationId?: string
  workspaceUid?: string
  attemptGeneration?: number
  operationId?: string
  resumeCheckpointId?: string
  resumeResultRef?: string
  resumeResultDigest?: string
}

export const durableJobReference = (job: Record<string, unknown>): DurableJobReference => {
  const invocation = asString(readNested(job, ['metadata', 'annotations', RESTATE_INVOCATION]))
  const workspaceUid = asString(readNested(job, ['metadata', 'annotations', WORKSPACE_UID]))
  if (!invocation || !workspaceUid) return {}
  const attemptGeneration = parseAttemptGeneration(readNested(job, ['metadata', 'annotations', ATTEMPT_GENERATION]))
  const operationId = asString(readNested(job, ['metadata', 'annotations', OPERATION_ID]))
  const checkpointId = asString(readNested(job, ['metadata', 'annotations', CHECKPOINT_ID]))
  const resultRef = asString(readNested(job, ['metadata', 'annotations', RESULT_REF]))
  const resultDigest = asString(readNested(job, ['metadata', 'annotations', RESULT_DIGEST]))
  return {
    restateInvocationId: invocation,
    workspaceUid,
    ...(attemptGeneration !== null ? { attemptGeneration } : {}),
    ...(operationId ? { operationId } : {}),
    ...(checkpointId ? { resumeCheckpointId: checkpointId } : {}),
    ...(resultRef ? { resumeResultRef: resultRef } : {}),
    ...(resultDigest ? { resumeResultDigest: resultDigest } : {}),
  }
}
