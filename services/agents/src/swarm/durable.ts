import { createHash } from 'node:crypto'
import { posix as posixPath } from 'node:path'

import { z } from 'zod'

import {
  isRunScopedArtifactKey,
  MAX_RUNNER_ARTIFACT_BYTES,
  verifiedRunnerArtifactReceiptSchema,
} from '../runner-artifacts'
import { hashAgentRunImmutableSpec } from '../server/agents-controller/immutable-spec'
import { isJobTerminallyFailed } from '../server/agents-controller/job-status'
import { parseRunnerTerminalStatus, runnerStatusOutputArtifacts } from '../server/agents-controller/runner-status'
import { sha256Hex, stableJsonStringifyForHash } from '../server/agents-controller/template-hash'
import {
  assertWriterFence,
  formatReplayIdentityKey,
  logicalOperationIdSchema,
  sha256DigestSchema,
  workspaceUidSchema,
  writerFenceSchema,
  type OpaqueResultReadOutcome,
  type WriterFence,
} from '../server/agents-controller/workflow-checkpoint'
import { DISPATCHED_BY, durableJobReference, DURABLE_CHECKOUT_VOLUME } from '../server/durable-agent-run/launch'
import {
  DURABLE_NEEDS_RECONCILIATION_PHASE,
  extractNeedsReconciliationReason,
  isDurableJobComplete,
} from '../server/durable-agent-run/reconcile-recovery'
import type { DurableNeedsReconciliationReason } from '../server/durable-agent-run/workflow'
import { RESOURCE_MAP, type KubernetesClient } from '../server/kube-types'
import { asRecord, asString, readNested } from '../server/primitives'
import {
  memberName,
  sequence,
  SWARM_API_VERSION,
  SWARM_ATTEMPT_GENERATION,
  SWARM_EXECUTION_MODE_RESTATE,
  SWARM_INPUT_DIGEST,
  SWARM_LABEL,
  SWARM_LOGICAL_OP_ID,
  SWARM_MEMBER,
  SWARM_NAME,
  SWARM_NAMESPACE,
  SWARM_RUN_CONFIG,
  SWARM_WORKSPACE_BINDING,
  SWARM_WORKSPACE_PATH,
  SWARM_WORKSPACE_UID,
  SWARM_WORKSPACE_VOLUME,
  SwarmError,
  swarmMemberLabel,
  workspace,
  type Coordination,
  type SwarmKey,
} from './schema'

const RUN_API_VERSION = 'agents.proompteng.ai/v1alpha1'

export const swarmWriteOutcomeSchema = z.enum(['reserved', 'dispatched', 'unknown_outcome', 'bound'])
export type SwarmWriteOutcome = z.infer<typeof swarmWriteOutcomeSchema>

export const swarmMemberIdentitySchema = z.strictObject({
  kind: z.literal('swarm-member'),
  namespace: SWARM_NAMESPACE,
  swarmName: SWARM_NAME,
  swarmUid: workspaceUidSchema,
  member: memberName,
  agentRunName: SWARM_NAME,
  agentRunUid: workspaceUidSchema.optional(),
  runNonce: z.uuid(),
  logicalOperationId: logicalOperationIdSchema,
  parentOperationId: logicalOperationIdSchema.optional(),
})
export type SwarmMemberIdentity = z.infer<typeof swarmMemberIdentitySchema>

export const boundSwarmMemberIdentitySchema = swarmMemberIdentitySchema.extend({
  agentRunUid: workspaceUidSchema,
})
export type BoundSwarmMemberIdentity = z.infer<typeof boundSwarmMemberIdentitySchema>

export const swarmWorkspaceBindingSchema = z.strictObject({
  source: z.literal('swarm-retained-pvc'),
  claimName: SWARM_NAME,
  workspaceUid: workspaceUidSchema,
  workspaceBinding: z.uuid(),
  workspaceMode: workspace,
  mountPath: z.literal(SWARM_WORKSPACE_PATH),
  checkoutSubPath: z.literal('checkout'),
  allocateSecondCheckout: z.literal(false),
  branch: z.string().optional(),
  baseBranch: z.string().optional(),
})
export type SwarmDurableWorkspaceBinding = z.infer<typeof swarmWorkspaceBindingSchema>

export const swarmOpaqueResultScopeSchema = z.strictObject({
  namespace: SWARM_NAMESPACE,
  agentRunName: SWARM_NAME,
  agentRunUid: workspaceUidSchema,
  logicalOperationId: logicalOperationIdSchema,
  swarmUid: workspaceUidSchema,
  member: memberName,
})
export type SwarmOpaqueResultScope = z.infer<typeof swarmOpaqueResultScopeSchema>

// Journal- and board-safe: opaque run-scoped storage key + SHA-256 digest only (no URLs, tokens, or model text).
export const swarmOpaqueResultRefSchema = z.strictObject({
  artifactKey: z.string().min(1).max(512),
  sha256: sha256DigestSchema,
  bytes: z.number().int().min(0).max(MAX_RUNNER_ARTIFACT_BYTES),
  verifiedReadback: z.literal(true),
  contentType: z.string().trim().min(1).max(128).optional(),
  scope: swarmOpaqueResultScopeSchema,
})
export type SwarmOpaqueResultRef = z.infer<typeof swarmOpaqueResultRefSchema>

export const swarmMemberCheckpointSchema = z.strictObject({
  operationId: logicalOperationIdSchema,
  inputDigest: sha256DigestSchema,
  workspaceUid: workspaceUidSchema,
  attempt: z.number().int().min(1),
  boardSeq: sequence,
  branch: z.string().optional(),
  baseBranch: z.string().optional(),
  session: z.strictObject({ provider: z.string(), id: z.string() }).optional(),
  resultRef: swarmOpaqueResultRefSchema.optional(),
  recordedAt: z.iso.datetime(),
})
export type SwarmMemberCheckpoint = z.infer<typeof swarmMemberCheckpointSchema>

export type SwarmDurableExecutionHooks = {
  /**
   * Authoritatively read back the state of an in-flight or unknown-outcome member dispatch
   * BEFORE issuing or repeating any write.
   */
  reconcileMemberExecution: (input: {
    identity: SwarmMemberIdentity
    inputDigest: string
    fence: WriterFence
    workspace: SwarmDurableWorkspaceBinding
  }) => Promise<
    | {
        status: 'active'
        agentRunUid: string
        inputDigest: string
        fence: WriterFence
        restateInvocationId?: string
      }
    | {
        status: 'terminal'
        agentRunUid: string
        phase: 'Succeeded' | 'Failed' | 'Cancelled' | 'NeedsReconciliation'
        resultRef?: SwarmOpaqueResultRef
      }
    | { status: 'not_found' }
    | { status: 'unknown'; reason: string }
  >
  /**
   * Dispatch durable execution for a bound Swarm member AgentRun.
   * Must reuse the existing Swarm workspace PVC and must never receive auth material or model text.
   */
  dispatchMemberExecution: (input: {
    identity: BoundSwarmMemberIdentity
    inputDigest: string
    fence: WriterFence
    workspace: SwarmDurableWorkspaceBinding
    priorCheckpoint?: SwarmMemberCheckpoint
  }) => Promise<
    | { status: 'accepted'; restateInvocationId: string }
    | { status: 'unknown_outcome'; reason: string }
    | { status: 'rejected'; message: string; retryable: boolean }
  >
  /** Cancel durable execution when a member is killed, replaced, or superseded. */
  cancelMemberExecution: (input: {
    identity: SwarmMemberIdentity
    fence: WriterFence
    restateInvocationId?: string
    reason: 'killed' | 'replaced' | 'superseded'
  }) => Promise<void>
  /**
   * Verify and read back an opaque result reference body from access-controlled storage.
   * A receipt alone cannot restore a missing body.
   */
  readResultBody?: (ref: SwarmOpaqueResultRef) => Promise<OpaqueResultReadOutcome>
}

export type ReconcileSwarmOptions = {
  durableExecution?: SwarmDurableExecutionHooks
}

/**
 * Deterministic, strictly URL-safe and K8s-label-safe logical operation ID for a Swarm member assignment.
 * Retries of the same logical assignment preserve this ID while incrementing attempt generation.
 */
export const deriveSwarmOperationId = (scopeKey: string, member: string, assignmentSeq: string): string => {
  const parsedMember = memberName.parse(member)
  const parsedSeq = sequence.parse(assignmentSeq)
  const prefix = sha256Hex(scopeKey).slice(0, 8)
  return logicalOperationIdSchema.parse(`sm-${prefix}-${parsedMember}-s${parsedSeq}`)
}

export const formatSwarmReplayKey = (agentRunUid: string, logicalOperationId: string): string =>
  formatReplayIdentityKey(agentRunUid, logicalOperationId)

export const buildSwarmMemberIdentity = (input: {
  key: SwarmKey
  member: string
  agentRunName: string
  agentRunUid?: string
  runNonce: string
  logicalOperationId: string
  parentOperationId?: string
}): SwarmMemberIdentity =>
  swarmMemberIdentitySchema.parse({
    kind: 'swarm-member',
    namespace: input.key.namespace,
    swarmName: input.key.name,
    swarmUid: input.key.uid,
    member: input.member,
    agentRunName: input.agentRunName,
    ...(input.agentRunUid ? { agentRunUid: input.agentRunUid } : {}),
    runNonce: input.runNonce,
    logicalOperationId: input.logicalOperationId,
    ...(input.parentOperationId ? { parentOperationId: input.parentOperationId } : {}),
  })

export const computeSwarmMemberInputDigest = (input: {
  key: SwarmKey
  member: {
    name: string
    provider: string
    model?: string
    agentRef: string
    workspaceMode: 'inherit' | 'share' | 'branch'
    workspaceClaim: string
    workspaceBinding: string
    workspaceUid: string
    baseBranch?: string
    branch?: string
    briefSeq: string
  }
  logicalOperationId: string
  activatedThrough: string
  executionMode: 'standard' | 'restate'
  vcs?: Coordination['vcs']
  prompt: string
  resumedCheckpoint?: SwarmMemberCheckpoint
}): string =>
  sha256Hex(
    stableJsonStringifyForHash({
      schemaVersion: 'swarm-member-input:v1',
      namespace: input.key.namespace,
      swarmName: input.key.name,
      swarmUid: input.key.uid,
      member: input.member.name,
      logicalOperationId: input.logicalOperationId,
      provider: input.member.provider,
      model: input.member.model ?? null,
      agentRef: input.member.agentRef,
      workspaceMode: input.member.workspaceMode,
      workspaceClaim: input.member.workspaceClaim,
      workspaceBinding: input.member.workspaceBinding,
      workspaceUid: input.member.workspaceUid,
      baseBranch: input.member.baseBranch ?? null,
      branch: input.member.branch ?? null,
      briefSeq: input.member.briefSeq,
      activatedThrough: input.activatedThrough,
      executionMode: input.executionMode,
      vcs: input.vcs
        ? {
            providerRef: input.vcs.providerRef,
            repository: input.vcs.repository,
            baseBranch: input.vcs.baseBranch,
          }
        : null,
      // Hash prompt text so conflict detection binds exact instructions without placing text in journals.
      promptDigest: sha256Hex(input.prompt),
      resumedCheckpoint: input.resumedCheckpoint
        ? {
            operationId: input.resumedCheckpoint.operationId,
            inputDigest: input.resumedCheckpoint.inputDigest,
            resultRef: input.resumedCheckpoint.resultRef
              ? {
                  artifactKey: input.resumedCheckpoint.resultRef.artifactKey,
                  sha256: input.resumedCheckpoint.resultRef.sha256,
                  bytes: input.resumedCheckpoint.resultRef.bytes,
                }
              : null,
          }
        : null,
    }),
  )

export const assertSwarmInputDigestMatches = (
  logicalOperationId: string,
  expectedDigest: string,
  actualDigest: string,
): void => {
  if (expectedDigest !== actualDigest) {
    throw new SwarmError(
      409,
      `Swarm canonical input digest conflict for ${logicalOperationId}: expected ${expectedDigest}, got ${actualDigest}`,
    )
  }
}

export const buildSwarmWorkspaceBinding = (member: {
  workspaceClaim: string
  workspaceUid?: string
  workspaceBinding: string
  workspaceMode: 'inherit' | 'share' | 'branch'
  branch?: string
  baseBranch?: string
}): SwarmDurableWorkspaceBinding => {
  if (!member.workspaceUid) {
    throw new SwarmError(409, 'Swarm workspace PVC UID must be bound before durable execution')
  }
  if (member.workspaceClaim.startsWith('agentrun-ws-')) {
    throw new SwarmError(409, 'Swarm members must reuse their existing Swarm workspace PVC, not a standalone checkout')
  }
  return swarmWorkspaceBindingSchema.parse({
    source: 'swarm-retained-pvc',
    claimName: member.workspaceClaim,
    workspaceUid: member.workspaceUid,
    workspaceBinding: member.workspaceBinding,
    workspaceMode: member.workspaceMode,
    mountPath: SWARM_WORKSPACE_PATH,
    checkoutSubPath: 'checkout',
    allocateSecondCheckout: false,
    ...(member.branch ? { branch: member.branch } : {}),
    ...(member.baseBranch ? { baseBranch: member.baseBranch } : {}),
  })
}

export const validateSwarmWorkspaceClaim = (
  claim: unknown,
  key: SwarmKey,
  member: {
    name: string
    workspaceClaim: string
    workspaceBinding: string
    workspaceUid?: string
  },
  expectedUid?: string | null,
): { claimName: string; workspaceUid: string } => {
  const record = asRecord(claim)
  const meta = asRecord(record?.metadata)
  const spec = asRecord(record?.spec)
  const claimName = asString(meta?.name)
  const uid = asString(meta?.uid)
  if (!record || !meta || !spec) {
    throw new SwarmError(409, 'Workspace PVC is missing required metadata or spec')
  }
  if (
    (record.apiVersion !== undefined && record.apiVersion !== 'v1') ||
    (record.kind !== undefined && record.kind !== 'PersistentVolumeClaim')
  ) {
    throw new SwarmError(409, 'Workspace resource is not a PersistentVolumeClaim')
  }
  if (claimName !== member.workspaceClaim || meta.namespace !== key.namespace) {
    throw new SwarmError(409, 'Workspace PVC identity does not match the member workspace claim')
  }
  if (claimName.startsWith('agentrun-ws-')) {
    throw new SwarmError(409, 'Swarm member cannot bind a standalone durable checkout PVC')
  }
  if (
    readNested(meta, ['labels', SWARM_LABEL]) !== key.uid ||
    readNested(meta, ['labels', SWARM_MEMBER]) !== swarmMemberLabel(member.name) ||
    readNested(meta, ['annotations', SWARM_WORKSPACE_BINDING]) !== member.workspaceBinding
  ) {
    throw new SwarmError(409, 'Workspace PVC has a different swarm or member owner')
  }
  if (meta.deletionTimestamp != null) {
    throw new SwarmError(409, 'Workspace PVC is being deleted')
  }
  if (!uid || !workspaceUidSchema.safeParse(uid).success) {
    throw new SwarmError(502, 'Workspace PVC has no valid UID')
  }
  if (member.workspaceUid && uid !== member.workspaceUid) {
    throw new SwarmError(409, 'Workspace PVC UID does not match pinned member workspace')
  }
  if (expectedUid && uid !== expectedUid) {
    throw new SwarmError(409, 'Workspace PVC UID does not match expected durable fence')
  }
  if (spec.readOnly === true) {
    throw new SwarmError(409, 'Workspace PVC cannot be marked readOnly')
  }
  return { claimName, workspaceUid: uid }
}

/**
 * Ensures a Swarm member Job mounts ONLY the existing retained Swarm workspace PVC at /workspace/lab
 * and never allocates or mounts a second standalone durable checkout PVC.
 */
export const assertSingleSwarmWorkspaceMount = (
  job: Record<string, unknown>,
  binding: SwarmDurableWorkspaceBinding,
): void => {
  const podSpec = asRecord(readNested(job, ['spec', 'template', 'spec']))
  const volumes = Array.isArray(podSpec?.volumes) ? podSpec.volumes.map(asRecord) : []
  const swarmVolume = volumes.find((volume) => volume?.name === SWARM_WORKSPACE_VOLUME)
  const duplicateCheckoutVolume = volumes.find(
    (volume) =>
      volume?.name === DURABLE_CHECKOUT_VOLUME ||
      asString(readNested(volume, ['persistentVolumeClaim', 'claimName']))?.startsWith('agentrun-ws-'),
  )
  if (duplicateCheckoutVolume) {
    throw new SwarmError(409, 'Swarm durable Job must reuse the existing Swarm workspace without a second checkout')
  }
  const boundClaimName = asString(readNested(swarmVolume, ['persistentVolumeClaim', 'claimName']))
  const boundReadOnly = readNested(swarmVolume, ['persistentVolumeClaim', 'readOnly']) === true
  if (!boundClaimName || boundClaimName !== binding.claimName || boundReadOnly) {
    throw new SwarmError(409, 'Swarm durable Job is not bound to the member workspace PVC')
  }
  const containers = [
    ...(Array.isArray(podSpec?.containers) ? podSpec.containers : []),
    ...(Array.isArray(podSpec?.initContainers) ? podSpec.initContainers : []),
  ]
  if (containers.length === 0) {
    throw new SwarmError(409, 'Swarm durable Job has no containers')
  }
  let checkoutMounted = false
  for (const container of containers) {
    const mounts = readNested(container, ['volumeMounts'])
    if (!Array.isArray(mounts)) continue
    for (const rawMount of mounts) {
      const mount = asRecord(rawMount)
      if (!mount) continue
      if (mount.name === DURABLE_CHECKOUT_VOLUME) {
        throw new SwarmError(409, 'Swarm durable Job cannot mount a second durable-checkout volume')
      }
      if (mount.name !== SWARM_WORKSPACE_VOLUME) continue
      const mountPath = asString(mount.mountPath)
      const normalized = mountPath ? posixPath.normalize(mountPath).replace(/\/+$/, '') || '/' : null
      if (normalized === SWARM_WORKSPACE_PATH) {
        if (mount.subPath !== 'checkout' || mount.readOnly === true) {
          throw new SwarmError(409, 'Swarm durable Job checkout mount must use writable subPath=checkout')
        }
        checkoutMounted = true
      }
    }
  }
  if (!checkoutMounted) {
    throw new SwarmError(409, 'Swarm durable Job is missing the existing Swarm checkout mount')
  }
}

export const swarmMemberWriterFence = (member: { workspaceUid?: string; attempt: number }): WriterFence => {
  if (!member.workspaceUid) {
    throw new SwarmError(409, 'Swarm member has no bound workspace UID for writer fencing')
  }
  return writerFenceSchema.parse({
    workspaceUid: member.workspaceUid,
    attemptGeneration: member.attempt,
  })
}

export const assertSwarmRunnerFence = (
  member: { workspaceUid?: string; attempt: number; run?: { operationId?: string } },
  candidate: {
    workspaceUid?: string | null
    attemptGeneration?: number | null
    logicalOperationId?: string | null
  },
): void => {
  if (candidate.workspaceUid != null) {
    if (!member.workspaceUid || candidate.workspaceUid !== member.workspaceUid) {
      throw new SwarmError(403, 'Runner workspace UID does not match the active member workspace fence')
    }
  }
  if (candidate.attemptGeneration != null) {
    if (!Number.isInteger(candidate.attemptGeneration) || candidate.attemptGeneration !== member.attempt) {
      throw new SwarmError(403, 'Runner attempt generation is stale or does not match the active member')
    }
  }
  if (candidate.logicalOperationId != null) {
    if (!member.run?.operationId || candidate.logicalOperationId !== member.run.operationId) {
      throw new SwarmError(403, 'Runner logical operation ID does not match the active member assignment')
    }
  }
}

export const validateSwarmOpaqueResultRef = (
  ref: unknown,
  expectedScope: SwarmOpaqueResultScope,
): SwarmOpaqueResultRef => {
  const parsed = swarmOpaqueResultRefSchema.safeParse(ref)
  if (!parsed.success) {
    throw new SwarmError(400, 'Swarm checkpoint result reference failed strict validation')
  }
  const value = parsed.data
  if (
    value.scope.namespace !== expectedScope.namespace ||
    value.scope.agentRunName !== expectedScope.agentRunName ||
    value.scope.agentRunUid !== expectedScope.agentRunUid ||
    value.scope.logicalOperationId !== expectedScope.logicalOperationId ||
    value.scope.swarmUid !== expectedScope.swarmUid ||
    value.scope.member !== expectedScope.member
  ) {
    throw new SwarmError(403, 'Swarm checkpoint result reference does not match the owning member or AgentRun')
  }
  if (
    !isRunScopedArtifactKey(value.artifactKey, {
      namespace: expectedScope.namespace,
      name: expectedScope.agentRunName,
      uid: expectedScope.agentRunUid,
    })
  ) {
    throw new SwarmError(403, 'Swarm checkpoint result key is outside the owning AgentRun artifact scope')
  }
  return value
}

export const verifySwarmResultBody = async (
  ref: unknown,
  expectedScope: SwarmOpaqueResultScope,
  reader: { readResultBody: (ref: SwarmOpaqueResultRef) => Promise<OpaqueResultReadOutcome> },
): Promise<
  | { ok: true; ref: SwarmOpaqueResultRef; body: Uint8Array }
  | {
      ok: false
      reason: 'invalid_ref' | 'scope_mismatch' | 'missing_body' | 'access_denied' | 'digest_mismatch'
      message: string
    }
> => {
  let validated: SwarmOpaqueResultRef
  try {
    validated = validateSwarmOpaqueResultRef(ref, expectedScope)
  } catch (error) {
    const status = error instanceof SwarmError ? error.status : 400
    return {
      ok: false,
      reason: status === 403 ? 'scope_mismatch' : 'invalid_ref',
      message: error instanceof Error ? error.message : 'Invalid swarm result reference',
    }
  }
  const read = await reader.readResultBody(validated)
  if (read.status === 'missing') {
    return {
      ok: false,
      reason: 'missing_body',
      message: `Swarm checkpoint body missing for ${validated.artifactKey}; a receipt alone cannot restore a missing body`,
    }
  }
  if (read.status === 'access_denied') {
    return {
      ok: false,
      reason: 'access_denied',
      message: read.message ?? `Access denied reading Swarm checkpoint body ${validated.artifactKey}`,
    }
  }
  if (read.body.byteLength !== validated.bytes) {
    return {
      ok: false,
      reason: 'digest_mismatch',
      message: `Swarm checkpoint body size mismatch for ${validated.artifactKey}: expected ${validated.bytes}, got ${read.body.byteLength}`,
    }
  }
  const actualSha256 = createHash('sha256').update(read.body).digest('hex')
  if (actualSha256 !== validated.sha256) {
    return {
      ok: false,
      reason: 'digest_mismatch',
      message: `Swarm checkpoint body SHA-256 mismatch for ${validated.artifactKey}`,
    }
  }
  return { ok: true, ref: validated, body: read.body }
}

export const extractSwarmResultRefFromRun = (
  run: Record<string, unknown> | null | undefined,
  scope: SwarmOpaqueResultScope,
): SwarmOpaqueResultRef | undefined => {
  const runner = parseRunnerTerminalStatus(readNested(run, ['status', 'runner']))
  if (!runner) return undefined
  for (const raw of runnerStatusOutputArtifacts(runner)) {
    const receipt = verifiedRunnerArtifactReceiptSchema.safeParse(raw)
    if (!receipt.success) continue
    try {
      return validateSwarmOpaqueResultRef(
        {
          artifactKey: receipt.data.key,
          sha256: receipt.data.sha256,
          bytes: receipt.data.bytes,
          verifiedReadback: true,
          scope,
        },
        scope,
      )
    } catch {
      // Ignore artifacts outside this AgentRun's access-controlled scope.
    }
  }
  return undefined
}

export const validateSwarmExecutionConfig = (input: {
  execution: unknown
  runtimeType?: string
  backoffLimit?: unknown
  durableExecution?: SwarmDurableExecutionHooks
}): { mode: 'standard' } | { mode: 'restate'; hooks: SwarmDurableExecutionHooks } => {
  if (input.execution === undefined || input.execution === null) {
    return { mode: 'standard' }
  }
  if (typeof input.execution !== 'string' || input.execution !== SWARM_EXECUTION_MODE_RESTATE) {
    throw new SwarmError(400, `Unsupported Swarm execution value; only "${SWARM_EXECUTION_MODE_RESTATE}" is supported`)
  }
  if (input.runtimeType && input.runtimeType !== 'job') {
    throw new SwarmError(400, 'Restate Swarm execution requires the Job runtime')
  }
  if (input.backoffLimit != null) {
    throw new SwarmError(400, 'Restate Swarm execution does not allow custom backoffLimit')
  }
  if (!input.durableExecution) {
    throw new SwarmError(400, 'Restate Swarm execution requires wired durable execution hooks')
  }
  return { mode: 'restate', hooks: input.durableExecution }
}

const AGENT_RUN_SPEC_HASH_ANNOTATION = 'agents.proompteng.ai/spec-hash'

const deterministicJobName = (base: string, suffix: string) => {
  const normalized = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  const combined = `${normalized}-${suffix}`.replace(/^-+|-+$/g, '')
  if (combined.length <= 63) return combined
  const hash = createHash('sha1').update(combined).digest('hex').slice(0, 8)
  const trimmed = combined.slice(0, 63 - hash.length - 1)
  return `${trimmed}-${hash}`
}

const hasExactAgentRunJobOwnership = (
  job: Record<string, unknown>,
  { name, uid }: { name: string; uid: string },
): boolean => {
  const labels = asRecord(readNested(job, ['metadata', 'labels']))
  if (labels?.['agents.proompteng.ai/agent-run'] !== name || labels['agents.proompteng.ai/run-uid'] !== uid) {
    return false
  }
  const owners = readNested(job, ['metadata', 'ownerReferences'])
  if (!Array.isArray(owners) || owners.length !== 1) return false
  const owner = asRecord(owners[0])
  return owner?.apiVersion === RUN_API_VERSION && owner.kind === 'AgentRun' && owner.name === name && owner.uid === uid
}

/**
 * Typed integration hook for durable-agent-run/reconcile.ts when activating a Swarm-owned durable Job.
 * Verifies Swarm ownership, single-writer workspace fence (reusing the retained Swarm PVC without
 * allocating a second checkout), logical operation ID, canonical input digest, and CAS dispatch marker.
 */
export const reconcileSwarmDurableActivation = async (input: {
  kube: Pick<KubernetesClient, 'get' | 'patch'> & Partial<Pick<KubernetesClient, 'list'>>
  namespaces: readonly string[]
  identity: { namespace: string; name: string; uid: string }
  invocationId: string
  loadActiveAssignment: (run: Record<string, unknown>) => Promise<{
    key: SwarmKey
    member: {
      name: string
      state: 'waiting' | 'working' | 'stopped' | 'killed'
      replace?: boolean
      workspaceMode: 'inherit' | 'share' | 'branch'
      workspaceClaim: string
      workspaceBinding: string
      workspaceUid?: string
      branch?: string
      baseBranch?: string
      attempt: number
      run?: {
        name: string
        uid?: string
        nonce: string
        operationId?: string
        inputDigest?: string
        restateInvocationId?: string
      }
    }
  } | null>
}): Promise<
  | 'Succeeded'
  | 'Failed'
  | 'Cancelled'
  | 'Superseded'
  | { kind: 'NeedsReconciliation'; reason: DurableNeedsReconciliationReason }
  | number
> => {
  const { kube, namespaces, identity, invocationId, loadActiveAssignment } = input
  const { namespace, name, uid } = identity
  if (!invocationId || !namespaces.includes(namespace)) return 'Superseded'

  const run = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  const metadata = asRecord(run?.metadata)
  if (!run || metadata?.uid !== uid || metadata.namespace !== namespace || metadata.name !== name) return 'Superseded'
  if (metadata.deletionTimestamp) return 'Cancelled'
  if (
    readNested(run, ['spec', 'runtime', 'type']) !== 'job' ||
    readNested(run, ['spec', 'runtime', 'config', 'execution']) !== SWARM_EXECUTION_MODE_RESTATE
  ) {
    return 'Superseded'
  }

  const status = asRecord(run.status)
  const phase = status?.phase
  if (phase === 'Failed' || phase === 'Succeeded' || phase === 'Cancelled') return phase
  if (phase === DURABLE_NEEDS_RECONCILIATION_PHASE) {
    return { kind: 'NeedsReconciliation', reason: extractNeedsReconciliationReason(run) }
  }

  const assignment = await loadActiveAssignment(run)
  if (!assignment) return 'Superseded'
  const { key, member } = assignment
  if (
    member.state === 'killed' ||
    member.replace ||
    !member.run ||
    member.run.name !== name ||
    (member.run.uid && member.run.uid !== uid) ||
    !member.workspaceUid
  ) {
    return 'Superseded'
  }

  const runOwners = readNested(run, ['metadata', 'ownerReferences'])
  const swarmOwner = Array.isArray(runOwners)
    ? runOwners.map(asRecord).find((entry) => entry?.apiVersion === SWARM_API_VERSION && entry.kind === 'Swarm')
    : undefined
  if (
    swarmOwner?.name !== key.name ||
    swarmOwner.uid !== key.uid ||
    readNested(run, ['metadata', 'labels', SWARM_LABEL]) !== key.uid ||
    readNested(run, ['metadata', 'labels', SWARM_MEMBER]) !== swarmMemberLabel(member.name) ||
    readNested(run, ['metadata', 'annotations', SWARM_RUN_CONFIG]) !== member.run.nonce
  ) {
    return 'Superseded'
  }
  const runOperationId = asString(readNested(run, ['metadata', 'annotations', SWARM_LOGICAL_OP_ID]))
  const runInputDigest = asString(readNested(run, ['metadata', 'annotations', SWARM_INPUT_DIGEST]))
  const runAttempt = asString(readNested(run, ['metadata', 'annotations', SWARM_ATTEMPT_GENERATION]))
  const runWorkspaceUid = asString(readNested(run, ['metadata', 'annotations', SWARM_WORKSPACE_UID]))
  if (
    (member.run.operationId && runOperationId !== member.run.operationId) ||
    (member.run.inputDigest && runInputDigest !== member.run.inputDigest) ||
    (runAttempt !== null && runAttempt !== String(member.attempt)) ||
    (runWorkspaceUid !== null && runWorkspaceUid !== member.workspaceUid)
  ) {
    return 'Superseded'
  }

  const ref = asRecord(status?.runtimeRef)
  if (!status || phase !== 'Running' || !ref) return 1000
  const jobName = deterministicJobName(name, 'job')
  if (
    ref.type !== 'job' ||
    ref.namespace !== namespace ||
    ref.name !== jobName ||
    !asString(ref.uid) ||
    status.specHash !== hashAgentRunImmutableSpec(run)
  ) {
    return 'Superseded'
  }

  const job = await kube.get('job', jobName, namespace)
  const jobMeta = asRecord(job?.metadata)
  if (
    !job ||
    !jobMeta ||
    jobMeta.name !== jobName ||
    jobMeta.namespace !== namespace ||
    jobMeta.deletionTimestamp ||
    jobMeta.uid !== ref.uid ||
    !hasExactAgentRunJobOwnership(job, identity) ||
    asString(readNested(jobMeta, ['annotations', AGENT_RUN_SPEC_HASH_ANNOTATION])) !== status.specHash
  ) {
    return 'Superseded'
  }

  const { restateInvocationId, workspaceUid } = durableJobReference(job)
  if (
    !restateInvocationId ||
    restateInvocationId !== invocationId ||
    restateInvocationId !== ref.restateInvocationId ||
    (member.run.restateInvocationId && member.run.restateInvocationId !== invocationId) ||
    !workspaceUid ||
    workspaceUid !== ref.workspaceUid
  ) {
    return 'Superseded'
  }

  try {
    const activeFence = swarmMemberWriterFence(member)
    assertWriterFence(activeFence, { workspaceUid, attemptGeneration: member.attempt })
    const workspaceBinding = buildSwarmWorkspaceBinding(member)
    assertSingleSwarmWorkspaceMount(job, workspaceBinding)
    const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, workspaceBinding.claimName, namespace)
    validateSwarmWorkspaceClaim(claim, key, member, workspaceUid)
  } catch {
    return 'Superseded'
  }

  const dispatched = readNested(jobMeta, ['annotations', DISPATCHED_BY])
  if (dispatched === invocationId) {
    if (jobMeta.deletionTimestamp || (await isJobTerminallyFailed(kube, namespace, job)) || isDurableJobComplete(job)) {
      return 5000
    }
    return 30000
  }
  if (dispatched || readNested(job, ['spec', 'suspend']) !== true || !asString(jobMeta.resourceVersion)) {
    return 'Superseded'
  }

  const current = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  if (!current || readNested(current, ['metadata', 'uid']) !== uid) return 'Superseded'
  if (readNested(current, ['metadata', 'deletionTimestamp'])) return 'Cancelled'
  if (readNested(current, ['metadata', 'resourceVersion']) !== metadata.resourceVersion) return 1000

  await kube.patch('job', jobName, namespace, {
    metadata: {
      uid: ref.uid,
      resourceVersion: jobMeta.resourceVersion,
      annotations: { [DISPATCHED_BY]: invocationId },
    },
    spec: { suspend: false },
  })
  return 5000
}
