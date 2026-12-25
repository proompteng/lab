import { posix as posixPath } from 'node:path'

import { reconcileSwarmDurableActivation } from '../../swarm/durable'
import { SWARM_LABEL } from '../../swarm/schema'
import { deriveStandardConditionUpdates, normalizeConditions, upsertCondition } from '../agents-controller/conditions'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import {
  applyJobTtlAfterStatus,
  getJobAcceptanceSpecHash,
  isJobOwnedByAgentRun,
  makeName,
} from '../agents-controller/job-runtime'
import { parseRunnerTerminalStatus, runnerStatusForAgentRunStatus } from '../agents-controller/runner-status'
import {
  WORKFLOW_INPUT_DIGEST_ANNOTATION,
  WORKFLOW_LOGICAL_OP_ID_ANNOTATION,
} from '../agents-controller/workflow-checkpoint'
import { isKubeConflict, RESOURCE_MAP } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'
import {
  ATTEMPT_GENERATION,
  CHECKPOINT_ID,
  defaultDurableOperationId,
  DISPATCHED_BY,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_CHECKPOINT_ID_ENV,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  DURABLE_INPUT_DIGEST_ENV,
  DURABLE_OPERATION_ID_ENV,
  DURABLE_RESULT_DIGEST_ENV,
  DURABLE_RESULT_REF_ENV,
  DURABLE_WORKSPACE_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  durableAttemptJobSuffix,
  durableJobReference,
  isValidOpaqueIdentifier,
  isValidOpaqueResultRef,
  isValidSha256Hex,
  OPERATION_ID,
  resolveDurableMaxRecoveryAttempts,
  RESULT_DIGEST,
  RESULT_REF,
  type executionIdentity,
} from './launch'
import {
  type DurableCheckpointStore as PostgresDurableCheckpointStore,
  type ReconcileOperationInput,
  type ReconcileOperationResult,
  type ReserveOperationInput,
  type ReserveOperationResult,
} from './checkpoints'
import { createCheckpointRecoveryBridge, createS3ResultBodyVerifier } from './checkpoint-recovery-bridge'
import {
  classifyDurableAttemptFailure,
  DURABLE_NEEDS_RECONCILIATION_PHASE,
  extractNeedsReconciliationReason,
  isDurableJobComplete,
  isDurableJobFailed,
  parseDurablePendingRecovery,
  validateResumableCheckpoint,
  verifyAttemptStopProof,
  type DurableCheckpointStore,
  type DurableExecutionKubeClient,
  type DurablePendingRecovery,
} from './reconcile-recovery'
import type { DurableNeedsReconciliationReason } from './workflow'
import {
  DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
  isWorkspaceClaimBindingPendingError,
  parseAttemptGeneration,
  runWorkspaceClaimName,
  validateRunWorkspaceClaim,
} from './workspace'

export * from './reconcile-recovery'
export { createCheckpointRecoveryBridge, createS3ResultBodyVerifier }

export const reserveWriteOperation = async (
  store: Pick<PostgresDurableCheckpointStore, 'reserveOperation'>,
  input: Omit<ReserveOperationInput, 'effectClass'> & {
    effectClass?: Exclude<ReserveOperationInput['effectClass'], 'read_only'>
  },
): Promise<ReserveOperationResult> =>
  store.reserveOperation({
    ...input,
    effectClass: input.effectClass ?? 'non_idempotent_write',
  })

export const reconcileIndeterminateWrite = async (
  store: Pick<PostgresDurableCheckpointStore, 'reconcileOperation'>,
  input: ReconcileOperationInput,
): Promise<ReconcileOperationResult> => store.reconcileOperation(input)

export const reconcileOperation = reconcileIndeterminateWrite

const RUN_API_VERSION = 'agents.proompteng.ai/v1alpha1'

type Identity = ReturnType<typeof executionIdentity>

export type DurableExecutionOutcome =
  | 'Succeeded'
  | 'Failed'
  | 'Cancelled'
  | 'Superseded'
  | { kind: 'NeedsReconciliation'; reason: DurableNeedsReconciliationReason }
  | number

export type SwarmDurableAssignmentLoader = Parameters<typeof reconcileSwarmDurableActivation>[0]['loadActiveAssignment']

export type ReconcileExecutionOptions = {
  checkpointStore?: DurableCheckpointStore
  loadSwarmAssignment?: SwarmDurableAssignmentLoader
  nowIso?: () => string
}

const defaultNowIso = () => new Date().toISOString()

const hasExactJobOwnership = (
  job: Record<string, unknown>,
  run: Record<string, unknown>,
  { name, uid }: Identity,
): boolean => {
  if (!isJobOwnedByAgentRun(job, run)) return false
  const labels = asRecord(readNested(job, ['metadata', 'labels']))
  if (labels?.['agents.proompteng.ai/run-uid'] !== uid) return false
  const owners = readNested(job, ['metadata', 'ownerReferences'])
  if (!Array.isArray(owners) || owners.length !== 1) return false
  const owner = asRecord(owners[0])
  return owner?.apiVersion === RUN_API_VERSION && owner.kind === 'AgentRun' && owner.name === name && owner.uid === uid
}

const hasCheckoutOnlyMount = (job: Record<string, unknown>): boolean => {
  const podSpec = asRecord(readNested(job, ['spec', 'template', 'spec']))
  const containers = [
    ...(Array.isArray(podSpec?.containers) ? podSpec.containers : []),
    ...(Array.isArray(podSpec?.initContainers) ? podSpec.initContainers : []),
  ]
  if (containers.length === 0) return false
  let mountedCheckout = false
  for (const entry of containers) {
    const mounts = readNested(entry, ['volumeMounts'])
    if (!Array.isArray(mounts)) continue
    for (const rawMount of mounts) {
      const mount = asRecord(rawMount)
      if (mount?.name !== DURABLE_CHECKOUT_VOLUME) continue
      const mountPath = asString(mount.mountPath)
      const normalized = mountPath ? posixPath.normalize(mountPath).replace(/\/+$/, '') || '/' : null
      if (
        mount.subPath !== DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH ||
        mount.readOnly === true ||
        normalized !== DURABLE_CHECKOUT_MOUNT_PATH
      ) {
        return false
      }
      mountedCheckout = true
    }
  }
  return mountedCheckout
}

const readContainerEnvMap = (container: Record<string, unknown>): Map<string, string> => {
  const map = new Map<string, string>()
  const env = container.env
  if (!Array.isArray(env)) return map
  for (const raw of env) {
    const entry = asRecord(raw)
    const key = asString(entry?.name)
    const value = asString(entry?.value)
    if (key && value !== null) map.set(key, value)
  }
  return map
}

const hasRecoveryFenceAndCheckpointEnv = (
  job: Record<string, unknown>,
  expected: {
    workspaceUid: string
    attemptGeneration: number
    operationId: string
    inputDigest: string
    checkpointId: string
    resultRef: string
    resultDigest: string
  },
): boolean => {
  const containers = readNested(job, ['spec', 'template', 'spec', 'containers'])
  if (!Array.isArray(containers) || containers.length === 0) return false
  const runnerContainer =
    containers.map(asRecord).find((entry) => entry?.name === 'agent-runner') ?? asRecord(containers[0])
  if (!runnerContainer) return false
  const env = readContainerEnvMap(runnerContainer)
  return (
    env.get(DURABLE_WORKSPACE_ENV) === DURABLE_CHECKOUT_MOUNT_PATH &&
    env.get(DURABLE_WORKSPACE_UID_ENV) === expected.workspaceUid &&
    env.get(DURABLE_ATTEMPT_GENERATION_ENV) === String(expected.attemptGeneration) &&
    env.get(DURABLE_OPERATION_ID_ENV) === expected.operationId &&
    env.get(DURABLE_INPUT_DIGEST_ENV) === expected.inputDigest &&
    env.get(DURABLE_CHECKPOINT_ID_ENV) === expected.checkpointId &&
    env.get(DURABLE_RESULT_REF_ENV) === expected.resultRef &&
    env.get(DURABLE_RESULT_DIGEST_ENV) === expected.resultDigest
  )
}

const hasMatchingAttemptAnnotations = (
  job: Record<string, unknown>,
  expected: {
    attemptGeneration: number
    operationId: string
    resumeCheckpointId: string | null
    resumeResultRef: string | null
    resumeResultDigest: string | null
  },
): boolean => {
  const annotations = asRecord(readNested(job, ['metadata', 'annotations'])) ?? {}
  const rawGen = annotations[ATTEMPT_GENERATION]
  if (rawGen !== undefined) {
    if (parseAttemptGeneration(rawGen) !== expected.attemptGeneration) return false
  } else if (expected.attemptGeneration > 1) {
    return false
  }

  const rawOpId = annotations[OPERATION_ID]
  if (rawOpId !== undefined) {
    if (rawOpId !== expected.operationId) return false
  } else if (expected.attemptGeneration > 1) {
    return false
  }

  const rawCheckpointId = asString(annotations[CHECKPOINT_ID])
  const rawResultRef = asString(annotations[RESULT_REF])
  const rawResultDigest = asString(annotations[RESULT_DIGEST])
  if (expected.attemptGeneration > 1) {
    if (
      !expected.resumeCheckpointId ||
      !expected.resumeResultRef ||
      !expected.resumeResultDigest ||
      rawCheckpointId !== expected.resumeCheckpointId ||
      rawResultRef !== expected.resumeResultRef ||
      rawResultDigest !== expected.resumeResultDigest ||
      readNested(job, ['spec', 'backoffLimit']) !== 0
    ) {
      return false
    }
  } else if (
    rawCheckpointId !== expected.resumeCheckpointId ||
    rawResultRef !== expected.resumeResultRef ||
    rawResultDigest !== expected.resumeResultDigest
  ) {
    return false
  }
  return true
}

const commitAgentRunStatus = async (
  kube: DurableExecutionKubeClient,
  run: Record<string, unknown>,
  nextStatusBase: Record<string, unknown>,
  nowIso: () => string,
): Promise<'committed' | 'conflict'> => {
  if (!kube.applyStatus) {
    throw new Error('Kubernetes applyStatus is required to commit durable recovery state')
  }
  const metadata = asRecord(run.metadata) ?? {}
  const name = asString(metadata.name)
  const namespace = asString(metadata.namespace)
  const resourceVersion = asString(metadata.resourceVersion)
  if (!name || !namespace || !resourceVersion) {
    throw new Error('AgentRun metadata name, namespace, and resourceVersion are required for durable status CAS')
  }

  const phase = asString(nextStatusBase.phase) ?? null
  let conditions = normalizeConditions(nextStatusBase.conditions, nowIso)
  for (const update of deriveStandardConditionUpdates(conditions, phase)) {
    conditions = upsertCondition(conditions, update, nowIso)
  }

  try {
    await kube.applyStatus({
      apiVersion: RUN_API_VERSION,
      kind: 'AgentRun',
      metadata: { name, namespace, resourceVersion },
      status: {
        ...nextStatusBase,
        conditions,
        updatedAt: nowIso(),
      },
    })
    return 'committed'
  } catch (error) {
    if (isKubeConflict(error)) return 'conflict'
    throw error
  }
}

const applyDurableFinishedJobTtl = async (
  kube: DurableExecutionKubeClient,
  run: Record<string, unknown>,
  ref: Record<string, unknown>,
  job: Record<string, unknown> | null | undefined,
) => {
  if (!job || (!isDurableJobFailed(job) && !isDurableJobComplete(job))) return
  const jobNamespace = asString(ref.namespace) ?? asString(readNested(run, ['metadata', 'namespace'])) ?? ''
  if (!jobNamespace) return
  const runtimeConfig = asRecord(readNested(run, ['spec', 'runtime', 'config'])) ?? {}
  try {
    await applyJobTtlAfterStatus(kube, job, jobNamespace, runtimeConfig)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/\b404\b|not\s*found/i.test(message)) {
      console.warn('[agents] durable finished job ttl patch failed', {
        job: asString(readNested(job, ['metadata', 'name'])) ?? 'unknown',
        namespace: jobNamespace,
        error: message,
      })
    }
  }
}

const commitNeedsReconciliation = async (
  kube: DurableExecutionKubeClient,
  run: Record<string, unknown>,
  status: Record<string, unknown>,
  ref: Record<string, unknown>,
  reason: DurableNeedsReconciliationReason,
  message: string,
  nowIso: () => string,
  runnerStatus?: ReturnType<typeof parseRunnerTerminalStatus>,
  job?: Record<string, unknown> | null,
): Promise<DurableExecutionOutcome> => {
  let conditions = normalizeConditions(status.conditions, nowIso)
  conditions = upsertCondition(
    conditions,
    { type: DURABLE_NEEDS_RECONCILIATION_PHASE, status: 'True', reason, message },
    nowIso,
  )
  conditions = upsertCondition(
    conditions,
    { type: 'Recovering', status: 'False', reason: 'Stopped', message: '' },
    nowIso,
  )
  conditions = upsertCondition(conditions, { type: 'InProgress', status: 'False', reason, message }, nowIso)
  conditions = upsertCondition(conditions, { type: 'Ready', status: 'False', reason, message }, nowIso)

  const committed = await commitAgentRunStatus(
    kube,
    run,
    {
      ...status,
      phase: DURABLE_NEEDS_RECONCILIATION_PHASE,
      reason,
      message,
      runtimeRef: {
        ...ref,
        ...(ref.recovery != null ? { recovery: null } : {}),
      },
      ...(runnerStatus ? { runner: runnerStatusForAgentRunStatus(runnerStatus) } : {}),
      conditions,
    },
    nowIso,
  )
  if (committed === 'conflict') return 1000
  await applyDurableFinishedJobTtl(kube, run, ref, job)
  return { kind: 'NeedsReconciliation', reason }
}

const commitTerminalOutcome = async (
  kube: DurableExecutionKubeClient,
  run: Record<string, unknown>,
  status: Record<string, unknown>,
  ref: Record<string, unknown>,
  input: {
    phase: 'Succeeded' | 'Failed' | 'Cancelled'
    conditionType: 'Succeeded' | 'Failed' | 'Cancelled'
    reason: string
    message: string
    runnerStatus?: ReturnType<typeof parseRunnerTerminalStatus>
  },
  nowIso: () => string,
  job?: Record<string, unknown> | null,
): Promise<DurableExecutionOutcome> => {
  let conditions = normalizeConditions(status.conditions, nowIso)
  conditions = upsertCondition(
    conditions,
    { type: input.conditionType, status: 'True', reason: input.reason, message: input.message },
    nowIso,
  )
  conditions = upsertCondition(
    conditions,
    { type: 'Recovering', status: 'False', reason: 'Stopped', message: '' },
    nowIso,
  )
  conditions = upsertCondition(
    conditions,
    { type: 'InProgress', status: 'False', reason: input.reason, message: input.message },
    nowIso,
  )

  const committed = await commitAgentRunStatus(
    kube,
    run,
    {
      ...status,
      phase: input.phase,
      reason: input.phase === 'Succeeded' ? undefined : input.reason,
      message: input.phase === 'Succeeded' ? undefined : input.message,
      finishedAt: asString(status.finishedAt) ?? nowIso(),
      runtimeRef: {
        ...ref,
        ...(ref.recovery != null ? { recovery: null } : {}),
      },
      ...(input.runnerStatus ? { runner: runnerStatusForAgentRunStatus(input.runnerStatus) } : {}),
      conditions,
    },
    nowIso,
  )
  if (committed === 'conflict') return 1000
  await applyDurableFinishedJobTtl(kube, run, ref, job)
  return input.phase
}

const reconcileRecovery = async ({
  kube,
  run,
  metadata,
  status,
  ref,
  identity,
  invocationId,
  workspaceUid,
  attemptGeneration,
  canonicalInputDigest,
  currentOperationId,
  currentResumeCheckpointId,
  jobName,
  job,
  checkpointStore,
  nowIso,
}: {
  kube: DurableExecutionKubeClient
  run: Record<string, unknown>
  metadata: Record<string, unknown>
  status: Record<string, unknown>
  ref: Record<string, unknown>
  identity: Identity
  invocationId: string
  workspaceUid: string
  attemptGeneration: number
  canonicalInputDigest: string
  currentOperationId: string
  currentResumeCheckpointId: string | null
  jobName: string
  job: Record<string, unknown> | null
  checkpointStore: DurableCheckpointStore | undefined
  nowIso: () => string
}): Promise<DurableExecutionOutcome> => {
  const { namespace, name, uid } = identity
  const classification = await classifyDurableAttemptFailure(
    kube,
    namespace,
    jobName,
    job,
    parseRunnerTerminalStatus(status.runner),
  )

  if (classification.kind === 'needs_reconciliation') {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      classification.reason,
      classification.message,
      nowIso,
      classification.runnerStatus,
      job,
    )
  }

  if (classification.kind === 'terminal_failure') {
    return commitTerminalOutcome(
      kube,
      run,
      status,
      ref,
      {
        phase: classification.phase,
        conditionType: classification.conditionType,
        reason: classification.reason,
        message: classification.message,
        runnerStatus: classification.runnerStatus,
      },
      nowIso,
      job,
    )
  }

  const stopProof = await verifyAttemptStopProof(
    kube,
    namespace,
    uid,
    jobName,
    asString(ref.uid),
    job,
    attemptGeneration,
  )
  if (stopProof.status === 'pending') return 2000
  if (stopProof.status === 'unproven') {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'StopProofUnavailable',
      stopProof.message,
      nowIso,
      undefined,
      job,
    )
  }

  let maxRecoveryAttempts: number
  try {
    maxRecoveryAttempts = resolveDurableMaxRecoveryAttempts(asRecord(readNested(run, ['spec', 'runtime', 'config'])))
  } catch (error) {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'CheckpointInputConflict',
      error instanceof Error ? error.message : String(error),
      nowIso,
      undefined,
      job,
    )
  }
  const usedRecoveries = attemptGeneration - 1
  if (usedRecoveries >= maxRecoveryAttempts) {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'RecoveryBudgetExhausted',
      `Durable recovery retry budget exhausted (${usedRecoveries}/${maxRecoveryAttempts}) after ${classification.reason}`,
      nowIso,
      undefined,
      job,
    )
  }

  const claimName = runWorkspaceClaimName(uid)
  const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, claimName, namespace)
  try {
    validateRunWorkspaceClaim(claim, run, workspaceUid)
  } catch (error) {
    if (isWorkspaceClaimBindingPendingError(error)) return 1000
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'WorkspaceBindingBroken',
      error instanceof Error ? error.message : String(error),
      nowIso,
      undefined,
      job,
    )
  }

  if (!checkpointStore) {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'NoCommittedCheckpoint',
      'No durable checkpoint store is wired; cannot resume without a committed checkpoint',
      nowIso,
      undefined,
      job,
    )
  }

  const inspection = await checkpointStore.inspectRecovery({
    namespace,
    name,
    agentRunUid: uid,
    workspaceUid,
    attemptGeneration,
    inputDigest: canonicalInputDigest,
  })

  if (inspection.kind === 'provider_terminal_failure') {
    return commitTerminalOutcome(
      kube,
      run,
      status,
      ref,
      {
        phase: 'Failed',
        conditionType: 'Failed',
        reason: inspection.reason,
        message: inspection.message ?? `Provider reported terminal failure: ${inspection.reason}`,
      },
      nowIso,
      job,
    )
  }
  if (inspection.kind === 'interrupted_turn') {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'InterruptedTurnNeedsReconciliation',
      inspection.reason,
      nowIso,
      undefined,
      job,
    )
  }
  if (inspection.kind === 'unknown_write_outcome') {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'UnknownWriteOutcome',
      inspection.reason,
      nowIso,
      undefined,
      job,
    )
  }
  if (inspection.kind === 'conflict') {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'CheckpointInputConflict',
      inspection.message ?? inspection.reason,
      nowIso,
      undefined,
      job,
    )
  }
  if (inspection.kind === 'none') {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'NoCommittedCheckpoint',
      'Infrastructure loss occurred with no committed checkpoint available to resume',
      nowIso,
      undefined,
      job,
    )
  }

  const validated = validateResumableCheckpoint({
    inspection,
    agentRunUid: uid,
    workspaceUid,
    attemptGeneration,
    canonicalInputDigest,
    currentOperationId,
    currentResumeCheckpointId,
  })
  if (!validated.ok) {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      validated.reason,
      validated.message,
      nowIso,
      undefined,
      job,
    )
  }

  if (checkpointStore.verifyResultBody) {
    const bodyPresent = await checkpointStore.verifyResultBody({
      agentRunUid: uid,
      workspaceUid,
      ref: validated.resultRef,
      digest: validated.resultDigest,
    })
    if (!bodyPresent) {
      return commitNeedsReconciliation(
        kube,
        run,
        status,
        ref,
        'CheckpointBodyMissing',
        'Committed checkpoint receipt cannot resume because its result body is missing or failed digest verification',
        nowIso,
        undefined,
        job,
      )
    }
  }

  // Re-read AgentRun before fencing the next attempt to avoid authorizing recovery after cancellation or replacement.
  const current = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  if (!current || readNested(current, ['metadata', 'uid']) !== uid) return 'Superseded'
  if (readNested(current, ['metadata', 'deletionTimestamp'])) return 'Cancelled'
  if (readNested(current, ['metadata', 'resourceVersion']) !== metadata.resourceVersion) return 1000

  const nextAttemptGeneration = attemptGeneration + 1
  const fenceResult = await checkpointStore.fenceAttempt({
    namespace,
    name,
    agentRunUid: uid,
    workspaceUid,
    previousAttemptGeneration: attemptGeneration,
    nextAttemptGeneration,
    operationId: validated.operationId,
    inputDigest: canonicalInputDigest,
    checkpointId: validated.checkpointId,
  })
  if (
    !fenceResult.ok ||
    fenceResult.fence.agentRunUid !== uid ||
    fenceResult.fence.workspaceUid !== workspaceUid ||
    fenceResult.fence.attemptGeneration !== nextAttemptGeneration
  ) {
    return commitNeedsReconciliation(
      kube,
      run,
      status,
      ref,
      'AttemptFenceConflict',
      fenceResult.ok ? 'Checkpoint store returned a mismatched attempt generation fence' : fenceResult.message,
      nowIso,
      undefined,
      job,
    )
  }

  const recovery: DurablePendingRecovery = {
    fromAttemptGeneration: attemptGeneration,
    targetAttemptGeneration: nextAttemptGeneration,
    operationId: validated.operationId,
    inputDigest: canonicalInputDigest,
    checkpointId: validated.checkpointId,
    resultRef: validated.resultRef,
    resultDigest: validated.resultDigest,
    workspaceUid,
    restateInvocationId: invocationId,
    reason: classification.reason,
    authorizedAt: nowIso(),
  }

  let conditions = normalizeConditions(status.conditions, nowIso)
  conditions = upsertCondition(
    conditions,
    {
      type: 'Recovering',
      status: 'True',
      reason: classification.reason,
      message: `Authorized replacement attempt ${nextAttemptGeneration} from checkpoint ${validated.checkpointId}`,
    },
    nowIso,
  )

  const committed = await commitAgentRunStatus(
    kube,
    run,
    {
      ...status,
      phase: 'Running',
      runtimeRef: {
        ...ref,
        recovery,
      },
      conditions,
    },
    nowIso,
  )
  if (committed === 'conflict') return 1000
  return 1000
}

const reconcileWorkflowDurableActivation = async (
  kube: DurableExecutionKubeClient,
  run: Record<string, unknown>,
  metadata: Record<string, unknown>,
  identity: Identity,
  invocationId: string,
): Promise<DurableExecutionOutcome> => {
  const { namespace, name, uid } = identity
  const status = asRecord(run.status)
  const phase = status?.phase
  if (phase === 'Failed' || phase === 'Succeeded' || phase === 'Cancelled') return phase
  if (phase === DURABLE_NEEDS_RECONCILIATION_PHASE) {
    return { kind: 'NeedsReconciliation', reason: extractNeedsReconciliationReason(run) }
  }
  const ref = asRecord(status?.runtimeRef)
  if (!status || phase !== 'Running' || !ref) return 1000

  const canonicalInputDigest = hashAgentRunImmutableSpec(run)
  if (status.specHash !== canonicalInputDigest) return 'Superseded'

  const jobName = asString(ref.name)
  const jobUid = asString(ref.uid)
  const workspaceUid = asString(ref.workspaceUid)
  const refInvocationId = asString(ref.restateInvocationId)
  if (
    ref.type !== 'workflow' ||
    ref.namespace !== namespace ||
    !workspaceUid ||
    (refInvocationId && refInvocationId !== invocationId)
  ) {
    return 'Superseded'
  }
  if (!jobName || !jobUid || !refInvocationId) {
    // Workflow reconciler may be waiting for writer drain or reconciling an unknown write before step commit.
    return 1000
  }

  const job = await kube.get('job', jobName, namespace)
  const jobMeta = asRecord(job?.metadata)
  if (
    !job ||
    !jobMeta ||
    jobMeta.name !== jobName ||
    jobMeta.namespace !== namespace ||
    jobMeta.deletionTimestamp ||
    jobMeta.uid !== jobUid ||
    !hasExactJobOwnership(job, run, identity) ||
    getJobAcceptanceSpecHash(job) !== status.specHash
  ) {
    // Workflow controller may be transitioning between completed step N and step N+1.
    return 1000
  }

  const jobRef = durableJobReference(job)
  const stepOpId = asString(readNested(jobMeta, ['annotations', WORKFLOW_LOGICAL_OP_ID_ANNOTATION]))
  const stepInputDigest = asString(readNested(jobMeta, ['annotations', WORKFLOW_INPUT_DIGEST_ANNOTATION]))
  const refAttemptGeneration = parseAttemptGeneration(ref.attemptGeneration)
  if (
    jobRef.restateInvocationId !== invocationId ||
    jobRef.workspaceUid !== workspaceUid ||
    (refAttemptGeneration !== null && jobRef.attemptGeneration !== refAttemptGeneration) ||
    !stepOpId ||
    !isValidOpaqueIdentifier(stepOpId) ||
    !stepInputDigest ||
    !isValidSha256Hex(stepInputDigest) ||
    !hasCheckoutOnlyMount(job)
  ) {
    return 'Superseded'
  }

  const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, runWorkspaceClaimName(uid), namespace)
  try {
    validateRunWorkspaceClaim(claim, run, workspaceUid)
  } catch (error) {
    if (isWorkspaceClaimBindingPendingError(error)) return 1000
    return 'Superseded'
  }

  const dispatched = readNested(jobMeta, ['annotations', DISPATCHED_BY])
  if (dispatched === invocationId) return 30000
  if (dispatched || readNested(job, ['spec', 'suspend']) !== true || !asString(jobMeta.resourceVersion)) {
    return 'Superseded'
  }

  const current = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  if (!current || readNested(current, ['metadata', 'uid']) !== uid) return 'Superseded'
  if (readNested(current, ['metadata', 'deletionTimestamp'])) return 'Cancelled'
  if (readNested(current, ['metadata', 'resourceVersion']) !== metadata.resourceVersion) return 1000

  await kube.patch('job', jobName, namespace, {
    metadata: {
      uid: jobUid,
      resourceVersion: jobMeta.resourceVersion,
      annotations: { [DISPATCHED_BY]: invocationId },
    },
    spec: { suspend: false },
  })
  return 5000
}

// No prompts, provider output or Pod credentials cross the workflow journal boundary.
export const reconcileExecution = async (
  kube: DurableExecutionKubeClient,
  namespaces: readonly string[],
  identity: Identity,
  invocationId: string,
  options: ReconcileExecutionOptions = {},
): Promise<DurableExecutionOutcome> => {
  const nowIso = options.nowIso ?? defaultNowIso
  const { namespace, name, uid } = identity
  if (!invocationId || !namespaces.includes(namespace)) return 'Superseded'
  const run = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  const metadata = asRecord(run?.metadata)
  if (!run || metadata?.uid !== uid || metadata.namespace !== namespace || metadata.name !== name) return 'Superseded'
  if (metadata.deletionTimestamp) return 'Cancelled'
  const runtimeType = asString(readNested(run, ['spec', 'runtime', 'type']))
  if (
    (runtimeType !== 'job' && runtimeType !== 'workflow') ||
    readNested(run, ['spec', 'runtime', 'config', 'execution']) !== 'restate'
  ) {
    return 'Superseded'
  }
  if (asString(readNested(metadata, ['labels', SWARM_LABEL]))) {
    if (runtimeType !== 'job' || !options.loadSwarmAssignment) return 'Superseded'
    return reconcileSwarmDurableActivation({
      kube,
      namespaces,
      identity,
      invocationId,
      loadActiveAssignment: options.loadSwarmAssignment,
    })
  }
  if (runtimeType === 'workflow') {
    return reconcileWorkflowDurableActivation(kube, run, metadata, identity, invocationId)
  }

  const status = asRecord(run.status)
  const phase = status?.phase
  if (phase === 'Failed' || phase === 'Succeeded' || phase === 'Cancelled') return phase
  if (phase === DURABLE_NEEDS_RECONCILIATION_PHASE) {
    return { kind: 'NeedsReconciliation', reason: extractNeedsReconciliationReason(run) }
  }
  // Dispatch may win the race with the controller's Job create and status commit.
  const ref = asRecord(status?.runtimeRef)
  if (!status || phase !== 'Running' || !ref) return 1000

  const canonicalInputDigest = hashAgentRunImmutableSpec(run)
  if (status.specHash !== canonicalInputDigest) return 'Superseded'

  const rawAttemptGen = ref.attemptGeneration
  const attemptGeneration = rawAttemptGen === undefined ? 1 : parseAttemptGeneration(rawAttemptGen)
  if (attemptGeneration === null) return 'Superseded'

  const jobName = makeName(name, durableAttemptJobSuffix(attemptGeneration))
  const workspaceUid = asString(ref.workspaceUid)
  if (
    ref.type !== 'job' ||
    ref.namespace !== namespace ||
    ref.name !== jobName ||
    !asString(ref.uid) ||
    ref.restateInvocationId !== invocationId ||
    !workspaceUid
  ) {
    return 'Superseded'
  }
  if (ref.inputDigest !== undefined && ref.inputDigest !== canonicalInputDigest) {
    return 'Superseded'
  }

  const rawOpId = ref.operationId
  const currentOperationId = rawOpId === undefined ? defaultDurableOperationId(uid) : asString(rawOpId)
  if (!currentOperationId || !isValidOpaqueIdentifier(currentOperationId)) return 'Superseded'

  const currentResumeCheckpointId = asString(ref.resumeCheckpointId)
  const currentResumeResultRef = asString(ref.resumeResultRef)
  const currentResumeResultDigest = asString(ref.resumeResultDigest)
  if (attemptGeneration > 1) {
    if (
      !currentResumeCheckpointId ||
      !isValidOpaqueIdentifier(currentResumeCheckpointId) ||
      !currentResumeResultRef ||
      !isValidOpaqueResultRef(currentResumeResultRef) ||
      !currentResumeResultDigest ||
      !isValidSha256Hex(currentResumeResultDigest)
    ) {
      return 'Superseded'
    }
  }

  if (ref.recovery != null) {
    const pending = parseDurablePendingRecovery(ref.recovery)
    if (
      !pending ||
      pending.fromAttemptGeneration !== attemptGeneration ||
      pending.targetAttemptGeneration !== attemptGeneration + 1 ||
      pending.workspaceUid !== workspaceUid ||
      pending.restateInvocationId !== invocationId ||
      pending.inputDigest !== canonicalInputDigest
    ) {
      return 'Superseded'
    }
    return 1000
  }

  const job = await kube.get('job', jobName, namespace)
  if (!job) {
    if (asString(ref.jobObservedAt)) {
      return reconcileRecovery({
        kube,
        run,
        metadata,
        status,
        ref,
        identity,
        invocationId,
        workspaceUid,
        attemptGeneration,
        canonicalInputDigest,
        currentOperationId,
        currentResumeCheckpointId,
        jobName,
        job: null,
        checkpointStore: options.checkpointStore,
        nowIso,
      })
    }
    return 'Superseded'
  }

  const meta = asRecord(job.metadata)
  if (
    !meta ||
    meta.name !== jobName ||
    meta.namespace !== namespace ||
    meta.uid !== ref.uid ||
    !hasExactJobOwnership(job, run, identity) ||
    getJobAcceptanceSpecHash(job) !== status.specHash
  ) {
    return 'Superseded'
  }

  const { restateInvocationId, workspaceUid: jobWorkspaceUid } = durableJobReference(job)
  if (
    !restateInvocationId ||
    restateInvocationId !== invocationId ||
    restateInvocationId !== ref.restateInvocationId ||
    !jobWorkspaceUid ||
    jobWorkspaceUid !== workspaceUid ||
    !hasMatchingAttemptAnnotations(job, {
      attemptGeneration,
      operationId: currentOperationId,
      resumeCheckpointId: currentResumeCheckpointId,
      resumeResultRef: currentResumeResultRef,
      resumeResultDigest: currentResumeResultDigest,
    })
  ) {
    return 'Superseded'
  }

  const dispatched = readNested(meta, ['annotations', DISPATCHED_BY])
  if (dispatched === invocationId) {
    if (meta.deletionTimestamp || isDurableJobFailed(job)) {
      return reconcileRecovery({
        kube,
        run,
        metadata,
        status,
        ref,
        identity,
        invocationId,
        workspaceUid,
        attemptGeneration,
        canonicalInputDigest,
        currentOperationId,
        currentResumeCheckpointId,
        jobName,
        job,
        checkpointStore: options.checkpointStore,
        nowIso,
      })
    }
    if (isDurableJobComplete(job)) return 5000
    return 30000
  }

  if (
    meta.deletionTimestamp ||
    dispatched ||
    readNested(job, ['spec', 'suspend']) !== true ||
    !asString(meta.resourceVersion)
  ) {
    return 'Superseded'
  }

  const volumes = readNested(job, ['spec', 'template', 'spec', 'volumes'])
  const checkout = Array.isArray(volumes)
    ? volumes.map(asRecord).find((volume) => volume?.name === DURABLE_CHECKOUT_VOLUME)
    : null
  const claimName = asString(readNested(checkout, ['persistentVolumeClaim', 'claimName']))
  const claimReadOnly = readNested(checkout, ['persistentVolumeClaim', 'readOnly']) === true
  if (!claimName || claimReadOnly || claimName !== runWorkspaceClaimName(uid) || !hasCheckoutOnlyMount(job)) {
    return 'Superseded'
  }
  if (
    attemptGeneration > 1 &&
    !hasRecoveryFenceAndCheckpointEnv(job, {
      workspaceUid,
      attemptGeneration,
      operationId: currentOperationId,
      inputDigest: canonicalInputDigest,
      checkpointId: currentResumeCheckpointId!,
      resultRef: currentResumeResultRef!,
      resultDigest: currentResumeResultDigest!,
    })
  ) {
    return 'Superseded'
  }
  const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, claimName, namespace)
  try {
    validateRunWorkspaceClaim(claim, run, workspaceUid)
  } catch (error) {
    if (isWorkspaceClaimBindingPendingError(error)) return 1000
    return 'Superseded'
  }

  // Deletion/replacement during the checks invalidates the dispatch. Re-read the run
  // immediately before the compare-and-swap. A retry observes our marker, even after a lost ACK.
  const current = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
  if (!current || readNested(current, ['metadata', 'uid']) !== uid) return 'Superseded'
  if (readNested(current, ['metadata', 'deletionTimestamp'])) return 'Cancelled'
  if (readNested(current, ['metadata', 'resourceVersion']) !== metadata.resourceVersion) return 1000
  await kube.patch('job', jobName, namespace, {
    metadata: { uid: ref.uid, resourceVersion: meta.resourceVersion, annotations: { [DISPATCHED_BY]: invocationId } },
    spec: { suspend: false },
  })
  return 5000
}
