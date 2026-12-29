import { z } from 'zod'

import { extractJobFailureDetail } from '../agents-controller/job-status'
import {
  extractProviderCapacityFailureFromJobLogs,
  isNonRetryableProviderFailure,
  resolveProviderAuthFailureFromText,
  resolveProviderCapacityFailureFromText,
} from '../agents-controller/provider-capacity'
import {
  observeJobRunner,
  runnerStatusToTerminalOutcome,
  type RunnerTerminalStatus,
} from '../agents-controller/runner-status'
import type { KubernetesClient } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'
import { ATTEMPT_GENERATION_LABEL, isValidOpaqueIdentifier, isValidOpaqueResultRef, isValidSha256Hex } from './launch'
import { DURABLE_NEEDS_RECONCILIATION_REASONS, type DurableNeedsReconciliationReason } from './workflow'
import { parseAttemptGeneration, type DurableWorkspaceFence } from './workspace'

export const DURABLE_NEEDS_RECONCILIATION_PHASE = 'NeedsReconciliation'

export type DurableExecutionKubeClient = Pick<KubernetesClient, 'get' | 'patch'> &
  Partial<Pick<KubernetesClient, 'list' | 'logs' | 'applyStatus' | 'createManifest' | 'delete'>>

export type DurableReplayIdentity = {
  agentRunUid: string
  operationId: string
}

export type DurableResultReference = {
  /** Opaque, access-controlled artifact/blob reference (never inline model text or credentials). */
  ref: string
  /** Canonical lowercase hex SHA-256 digest of the stored result body. */
  digest: string
  /** Whether the referenced body is confirmed present/readable. A receipt alone cannot restore a missing body. */
  bodyAvailable: boolean
}

export type DurableCommittedCheckpoint = {
  /** Monotonic committed checkpoint identifier within the AgentRun. */
  checkpointId: string
  /** Replay identity (AgentRun UID + logical step/operation ID). */
  replayIdentity: DurableReplayIdentity
  /** Canonical SHA-256 input digest bound to the checkpoint for conflict detection. */
  inputDigest: string
  /** Live writer fence that committed this checkpoint. */
  fence: DurableWorkspaceFence
  /** Opaque, access-controlled result reference and digest for resumable state/output. */
  result: DurableResultReference
  /** ISO-8601 timestamp when committed. */
  committedAt: string
}

export type DurableRecoveryInspection =
  | {
      kind: 'resumable'
      checkpoint: DurableCommittedCheckpoint
      /** Logical operation ID for the replacement attempt (preserved across retries of the same operation). */
      nextOperationId: string
      /** Canonical input digest bound to nextOperationId for conflict detection. */
      nextInputDigest: string
    }
  | {
      kind: 'none'
    }
  | {
      kind: 'interrupted_turn'
      operationId: string
      checkpointId?: string
      reason: string
    }
  | {
      kind: 'unknown_write_outcome'
      operationId: string
      checkpointId?: string
      reason: string
    }
  | {
      kind: 'provider_terminal_failure'
      reason: string
      message?: string
      operationId?: string
    }
  | {
      kind: 'conflict'
      reason: string
      message?: string
    }

export type DurableAttemptFenceRequest = {
  namespace: string
  name: string
  agentRunUid: string
  workspaceUid: string
  previousAttemptGeneration: number
  nextAttemptGeneration: number
  operationId: string
  inputDigest: string
  checkpointId: string
}

export type DurableAttemptFenceResult =
  | { ok: true; fence: DurableWorkspaceFence }
  | { ok: false; reason: 'stale_generation' | 'workspace_mismatch' | 'conflict'; message: string }

export interface DurableCheckpointStore {
  /**
   * Inspect committed checkpoints and any in-flight/unknown-outcome state for an AgentRun
   * at or up to `attemptGeneration`. Must never return auth material or model text.
   */
  inspectRecovery(input: {
    namespace: string
    name: string
    agentRunUid: string
    workspaceUid: string
    attemptGeneration: number
    inputDigest: string
  }): Promise<DurableRecoveryInspection>

  /**
   * Advance the live-writer fence for `(agentRunUid, workspaceUid)` to `nextAttemptGeneration`
   * before creating or releasing a replacement attempt. Must be idempotent for identical retry inputs.
   */
  fenceAttempt(input: DurableAttemptFenceRequest): Promise<DurableAttemptFenceResult>

  /**
   * Optional out-of-band verification that the opaque result body is present and matches `digest`.
   * A receipt alone cannot restore a missing body.
   */
  verifyResultBody?(input: { agentRunUid: string; workspaceUid: string; ref: string; digest: string }): Promise<boolean>
}

export const durablePendingRecoverySchema = z.strictObject({
  fromAttemptGeneration: z.number().int().min(1),
  targetAttemptGeneration: z.number().int().min(2),
  operationId: z.string().refine(isValidOpaqueIdentifier, 'Invalid logical operation ID'),
  inputDigest: z.string().refine(isValidSha256Hex, 'Invalid canonical input digest'),
  checkpointId: z.string().refine(isValidOpaqueIdentifier, 'Invalid checkpoint ID'),
  resultRef: z.string().refine(isValidOpaqueResultRef, 'Invalid opaque result reference'),
  resultDigest: z.string().refine(isValidSha256Hex, 'Invalid result digest'),
  workspaceUid: z.string().min(1).max(63),
  restateInvocationId: z.string().min(1).max(256),
  reason: z.string().min(1).max(128),
  authorizedAt: z.string().min(1).max(64),
})

export type DurablePendingRecovery = z.infer<typeof durablePendingRecoverySchema>

export const parseDurablePendingRecovery = (raw: unknown): DurablePendingRecovery | null => {
  const parsed = durablePendingRecoverySchema.safeParse(raw)
  if (!parsed.success) return null
  if (parsed.data.targetAttemptGeneration !== parsed.data.fromAttemptGeneration + 1) return null
  return parsed.data
}

const NEEDS_RECONCILIATION_REASON_SET = new Set<string>(DURABLE_NEEDS_RECONCILIATION_REASONS)

export const isDurableNeedsReconciliationReason = (value: unknown): value is DurableNeedsReconciliationReason =>
  typeof value === 'string' && NEEDS_RECONCILIATION_REASON_SET.has(value)

export const extractNeedsReconciliationReason = (run: Record<string, unknown>): DurableNeedsReconciliationReason => {
  const statusReason = asString(readNested(run, ['status', 'reason']))
  if (isDurableNeedsReconciliationReason(statusReason)) return statusReason
  const conditions = readNested(run, ['status', 'conditions'])
  if (Array.isArray(conditions)) {
    for (const raw of conditions) {
      const condition = asRecord(raw)
      if (condition?.type !== DURABLE_NEEDS_RECONCILIATION_PHASE || condition.status !== 'True') continue
      const reason = asString(condition.reason)
      if (isDurableNeedsReconciliationReason(reason)) return reason
    }
  }
  return 'NoCommittedCheckpoint'
}

export const hasJobCondition = (job: Record<string, unknown>, conditionType: string): boolean => {
  const conditions = readNested(job, ['status', 'conditions'])
  if (!Array.isArray(conditions)) return false
  return conditions.some((entry) => {
    const record = asRecord(entry)
    return asString(record?.type) === conditionType && asString(record?.status) === 'True'
  })
}

export const isDurableJobComplete = (job: Record<string, unknown>): boolean =>
  Number(readNested(job, ['status', 'succeeded']) ?? 0) > 0 || hasJobCondition(job, 'Complete')

export const isDurableJobFailed = (job: Record<string, unknown>): boolean => hasJobCondition(job, 'Failed')

const INFRA_LOSS_POD_REASONS = new Set(['Evicted', 'NodeLost', 'Shutdown', 'Preempting', 'UnexpectedAdmissionError'])
const INFRA_LOSS_TERMINATED_REASONS = new Set(['Evicted', 'NodeLost', 'ContainerStatusUnknown'])

const podContainerStatuses = (pod: Record<string, unknown>): Record<string, unknown>[] => {
  const containers = readNested(pod, ['status', 'containerStatuses'])
  const initContainers = readNested(pod, ['status', 'initContainerStatuses'])
  return [...(Array.isArray(containers) ? containers : []), ...(Array.isArray(initContainers) ? initContainers : [])]
    .map(asRecord)
    .filter((entry): entry is Record<string, unknown> => entry !== null)
}

const podNameOf = (pod: Record<string, unknown>): string => asString(readNested(pod, ['metadata', 'name'])) ?? 'unknown'

const podBelongsToJob = (pod: Record<string, unknown>, jobName: string, jobUid: string | null): boolean => {
  const owners = readNested(pod, ['metadata', 'ownerReferences'])
  if (Array.isArray(owners)) {
    const jobOwners = owners.map(asRecord).filter((owner) => owner?.kind === 'Job')
    if (jobOwners.length > 0 && jobUid) {
      return jobOwners.some((owner) => owner?.uid === jobUid)
    }
  }
  const labels = asRecord(readNested(pod, ['metadata', 'labels']))
  return labels?.['job-name'] === jobName || labels?.['batch.kubernetes.io/job-name'] === jobName
}

const listPodsForJob = async (
  kube: Pick<KubernetesClient, 'list'>,
  namespace: string,
  jobName: string,
  jobUid: string | null,
): Promise<Record<string, unknown>[]> => {
  const byKey = new Map<string, Record<string, unknown>>()
  for (const selector of [`job-name=${jobName}`, `batch.kubernetes.io/job-name=${jobName}`]) {
    const listed = await kube.list('pods', namespace, selector)
    const items = Array.isArray(listed.items) ? listed.items : []
    for (const raw of items) {
      const pod = asRecord(raw)
      if (!pod || !podBelongsToJob(pod, jobName, jobUid)) continue
      const key = asString(readNested(pod, ['metadata', 'uid'])) ?? podNameOf(pod)
      byKey.set(key, pod)
    }
    if (byKey.size > 0) break
  }
  return Array.from(byKey.values())
}

const detectPodOomFailure = (pods: readonly Record<string, unknown>[]) => {
  for (const pod of pods) {
    for (const container of podContainerStatuses(pod)) {
      if (
        asString(readNested(container, ['state', 'terminated', 'reason'])) === 'OOMKilled' ||
        asString(readNested(container, ['lastState', 'terminated', 'reason'])) === 'OOMKilled'
      ) {
        return {
          reason: 'OOMKilled',
          message: 'AgentRun runner exceeded its memory budget',
        }
      }
    }
  }
  return null
}

const detectInfrastructureLossSignal = (
  job: Record<string, unknown>,
  jobFailure: { reason: string; message: string },
  pods: readonly Record<string, unknown>[],
): { reason: string; message: string } | null => {
  for (const pod of pods) {
    const conditions = readNested(pod, ['status', 'conditions'])
    if (Array.isArray(conditions)) {
      for (const raw of conditions) {
        const condition = asRecord(raw)
        if (asString(condition?.type) === 'DisruptionTarget' && asString(condition?.status) === 'True') {
          const detail = asString(condition?.message) ?? asString(condition?.reason) ?? 'AgentRun pod was disrupted'
          return { reason: 'DisruptionTarget', message: detail }
        }
      }
    }
    const podReason = asString(readNested(pod, ['status', 'reason']))
    if (podReason && INFRA_LOSS_POD_REASONS.has(podReason)) {
      const detail = asString(readNested(pod, ['status', 'message'])) ?? `AgentRun pod terminated (${podReason})`
      return { reason: podReason, message: detail }
    }
    if (asString(readNested(pod, ['status', 'phase'])) === 'Unknown') {
      return {
        reason: 'PodPhaseUnknown',
        message: asString(readNested(pod, ['status', 'message'])) ?? `AgentRun pod ${podNameOf(pod)} phase is Unknown`,
      }
    }
    for (const container of podContainerStatuses(pod)) {
      const termReason =
        asString(readNested(container, ['state', 'terminated', 'reason'])) ??
        asString(readNested(container, ['lastState', 'terminated', 'reason']))
      if (termReason && INFRA_LOSS_TERMINATED_REASONS.has(termReason)) {
        return {
          reason: termReason,
          message:
            asString(readNested(container, ['state', 'terminated', 'message'])) ??
            `AgentRun container terminated due to ${termReason}`,
        }
      }
    }
  }

  if (jobFailure.reason === 'PodFailurePolicy' && /DisruptionTarget/i.test(jobFailure.message)) {
    return { reason: 'DisruptionTarget', message: jobFailure.message }
  }
  return null
}

export const mapRunnerReconciliationReason = (code: string): DurableNeedsReconciliationReason => {
  switch (code) {
    case 'stale_writer_fence':
    case 'fence_agent_run_mismatch':
    case 'fence_workspace_mismatch':
    case 'checkpoint_conflict':
      return 'AttemptFenceConflict'
    case 'missing_state_body':
    case 'state_digest_mismatch':
    case 'missing_result_body':
    case 'result_digest_mismatch':
    case 'missing_native_session':
    case 'native_state_corrupted':
    case 'native_state_unavailable':
      return 'CheckpointBodyMissing'
    case 'input_digest_conflict':
    case 'provider_mismatch':
    case 'unsafe_checkpoint_payload':
      return 'CheckpointInputConflict'
    default:
      return 'InterruptedTurnNeedsReconciliation'
  }
}

export type DurableAttemptFailureClassification =
  | {
      kind: 'infrastructure_loss'
      reason: string
      message: string
      podNames: string[]
    }
  | {
      kind: 'needs_reconciliation'
      reason: DurableNeedsReconciliationReason
      message: string
      runnerStatus: RunnerTerminalStatus
    }
  | {
      kind: 'terminal_failure'
      phase: 'Succeeded' | 'Failed' | 'Cancelled'
      conditionType: 'Succeeded' | 'Failed' | 'Cancelled'
      reason: string
      message: string
      runnerStatus: RunnerTerminalStatus | null
    }

export const classifyDurableAttemptFailure = async (
  kube: Partial<Pick<KubernetesClient, 'list' | 'logs'>>,
  namespace: string,
  jobName: string,
  job: Record<string, unknown> | null,
  storedRunnerStatus: RunnerTerminalStatus | null = null,
): Promise<DurableAttemptFailureClassification> => {
  if (!job) {
    if (storedRunnerStatus) {
      const outcome = runnerStatusToTerminalOutcome(storedRunnerStatus)
      return {
        kind: 'terminal_failure',
        phase: outcome.phase,
        conditionType: outcome.conditionType,
        reason: outcome.reason,
        message: outcome.message ?? `job ${jobName || 'unknown'} not found`,
        runnerStatus: storedRunnerStatus,
      }
    }
    return {
      kind: 'infrastructure_loss',
      reason: 'JobMissing',
      message: `job ${jobName || 'unknown'} not found`,
      podNames: [],
    }
  }

  const jobFailure = extractJobFailureDetail(job, {
    reason: 'JobFailed',
    message: `job ${jobName || 'unknown'} failed`,
  })
  if (jobFailure.reason === 'DeadlineExceeded') {
    return {
      kind: 'terminal_failure',
      phase: 'Failed',
      conditionType: 'Failed',
      reason: 'DeadlineExceeded',
      message: jobFailure.message,
      runnerStatus: null,
    }
  }

  const jobUid = asString(readNested(job, ['metadata', 'uid']))
  const pods = kube.list && jobName ? await listPodsForJob({ list: kube.list }, namespace, jobName, jobUid) : []
  const podNames = pods.map(podNameOf)

  if (readNested(job, ['metadata', 'deletionTimestamp']) && !isDurableJobFailed(job)) {
    return {
      kind: 'infrastructure_loss',
      reason: 'JobDeleted',
      message: `job ${jobName || 'unknown'} is being deleted while AgentRun is active`,
      podNames,
    }
  }

  const observed =
    jobName && kube.list && kube.logs
      ? await observeJobRunner({ list: kube.list, logs: kube.logs }, namespace, jobName, 'Failed')
      : { status: null, podFailure: null }
  const runnerStatus = observed.status
  const oomFailure = observed.podFailure?.reason === 'OOMKilled' ? observed.podFailure : detectPodOomFailure(pods)
  if (oomFailure) {
    return {
      kind: 'terminal_failure',
      phase: 'Failed',
      conditionType: 'Failed',
      reason: oomFailure.reason,
      message: oomFailure.message,
      runnerStatus,
    }
  }

  const providerLogFailure =
    jobName && kube.list && kube.logs
      ? await extractProviderCapacityFailureFromJobLogs({ list: kube.list, logs: kube.logs }, namespace, jobName)
      : null
  if (providerLogFailure && isNonRetryableProviderFailure(providerLogFailure.reason)) {
    return {
      kind: 'terminal_failure',
      phase: 'Failed',
      conditionType: 'Failed',
      reason: providerLogFailure.reason,
      message: providerLogFailure.message,
      runnerStatus,
    }
  }

  if (runnerStatus?.status === 'cancelled') {
    const outcome = runnerStatusToTerminalOutcome(runnerStatus)
    return {
      kind: 'terminal_failure',
      phase: 'Cancelled',
      conditionType: 'Cancelled',
      reason: outcome.reason,
      message: outcome.message ?? 'agent runner cancelled',
      runnerStatus,
    }
  }

  if (runnerStatus?.status === 'failed' && runnerStatus.reconciliationReason) {
    return {
      kind: 'needs_reconciliation',
      reason: mapRunnerReconciliationReason(runnerStatus.reconciliationReason),
      message:
        runnerStatus.error ?? `AgentRun runner refused automatic continuation (${runnerStatus.reconciliationReason})`,
      runnerStatus,
    }
  }

  if (runnerStatus?.status === 'failed' && runnerStatus.error) {
    const providerError =
      resolveProviderAuthFailureFromText(runnerStatus.error) ??
      resolveProviderCapacityFailureFromText(runnerStatus.error)
    if (providerError) {
      return {
        kind: 'terminal_failure',
        phase: 'Failed',
        conditionType: 'Failed',
        reason: providerError.reason,
        message: providerError.message,
        runnerStatus,
      }
    }
  }

  const infraLoss = detectInfrastructureLossSignal(job, jobFailure, pods)
  if (infraLoss) {
    return {
      kind: 'infrastructure_loss',
      reason: infraLoss.reason,
      message: infraLoss.message,
      podNames,
    }
  }

  if (runnerStatus && runnerStatus.status !== 'succeeded') {
    const outcome = runnerStatusToTerminalOutcome(runnerStatus)
    return {
      kind: 'terminal_failure',
      phase: outcome.phase === 'Succeeded' ? 'Failed' : outcome.phase,
      conditionType: outcome.conditionType === 'Succeeded' ? 'Failed' : outcome.conditionType,
      reason: outcome.reason,
      message: outcome.message ?? jobFailure.message,
      runnerStatus,
    }
  }

  return {
    kind: 'terminal_failure',
    phase: 'Failed',
    conditionType: 'Failed',
    reason: jobFailure.reason,
    message: jobFailure.message,
    runnerStatus,
  }
}

export type DurableStopProof =
  | { status: 'proven'; podNames: string[] }
  | { status: 'pending'; reason: string; activePods: string[] }
  | { status: 'unproven'; reason: 'StopProofUnavailable'; message: string }

const podAppliesToStopProof = (
  pod: Record<string, unknown>,
  runUid: string,
  jobName: string,
  jobUid: string | null,
  attemptGeneration: number,
): boolean => {
  const labels = asRecord(readNested(pod, ['metadata', 'labels']))
  const podRunUid = asString(labels?.['agents.proompteng.ai/run-uid'])
  if (podRunUid && podRunUid !== runUid) return false

  const rawPodGen = labels?.[ATTEMPT_GENERATION_LABEL]
  if (rawPodGen !== undefined) {
    const podGen = parseAttemptGeneration(rawPodGen)
    if (podGen !== null && podGen > attemptGeneration) return false
  }

  const owners = readNested(pod, ['metadata', 'ownerReferences'])
  const jobOwners = Array.isArray(owners) ? owners.map(asRecord).filter((owner) => owner?.kind === 'Job') : []
  if (jobUid && jobOwners.some((owner) => owner?.uid === jobUid)) return true
  if (podRunUid === runUid) return true
  return (
    jobOwners.length === 0 && (labels?.['job-name'] === jobName || labels?.['batch.kubernetes.io/job-name'] === jobName)
  )
}

export const verifyAttemptStopProof = async (
  kube: Partial<Pick<KubernetesClient, 'list'>>,
  namespace: string,
  runUid: string,
  jobName: string,
  jobUid: string | null,
  job: Record<string, unknown> | null,
  attemptGeneration: number,
): Promise<DurableStopProof> => {
  if (!kube.list) {
    return {
      status: 'unproven',
      reason: 'StopProofUnavailable',
      message: 'Kubernetes pod listing is unavailable to prove previous attempt stopped',
    }
  }

  const podsByKey = new Map<string, Record<string, unknown>>()
  const selectors = [`job-name=${jobName}`, `agents.proompteng.ai/run-uid=${runUid}`]
  for (const selector of selectors) {
    const listed = await kube.list('pods', namespace, selector)
    const items = Array.isArray(listed.items) ? listed.items : []
    for (const raw of items) {
      const pod = asRecord(raw)
      if (!pod || !podAppliesToStopProof(pod, runUid, jobName, jobUid, attemptGeneration)) continue
      const key = asString(readNested(pod, ['metadata', 'uid'])) ?? podNameOf(pod)
      podsByKey.set(key, pod)
    }
  }

  const podNames: string[] = []
  const activePods: string[] = []
  for (const pod of podsByKey.values()) {
    const name = podNameOf(pod)
    podNames.push(name)
    const phase = asString(readNested(pod, ['status', 'phase']))
    const podReason = asString(readNested(pod, ['status', 'reason']))
    const deleting = Boolean(readNested(pod, ['metadata', 'deletionTimestamp']))
    const statuses = podContainerStatuses(pod)
    const hasRunningContainer = statuses.some((entry) => Boolean(asRecord(readNested(entry, ['state', 'running']))))
    const hasUnknownContainer = statuses.some(
      (entry) => asString(readNested(entry, ['state', 'terminated', 'reason'])) === 'ContainerStatusUnknown',
    )
    const podConditions = readNested(pod, ['status', 'conditions'])
    const sandboxStillReady =
      Array.isArray(podConditions) &&
      podConditions.some((raw) => {
        const condition = asRecord(raw)
        return asString(condition?.type) === 'PodReadyToStartContainers' && asString(condition?.status) === 'True'
      })
    const isTerminalPhase = phase === 'Failed' || phase === 'Succeeded'

    if (phase === 'Unknown' || hasUnknownContainer || (podReason === 'NodeLost' && !isTerminalPhase)) {
      return {
        status: 'unproven',
        reason: 'StopProofUnavailable',
        message: `Previous attempt pod ${name} is in an unknown termination state (${podReason ?? phase ?? 'Unknown'})`,
      }
    }

    if (hasRunningContainer || !isTerminalPhase || (deleting && sandboxStillReady)) {
      activePods.push(name)
    }
  }

  if (activePods.length > 0) {
    return {
      status: 'pending',
      reason: 'PreviousAttemptStillStopping',
      activePods,
    }
  }

  if (job) {
    const active = Number(readNested(job, ['status', 'active']) ?? 0)
    const terminating = Number(readNested(job, ['status', 'terminating']) ?? 0)
    if (active > 0 || terminating > 0) {
      return { status: 'pending', reason: 'JobStillActive', activePods: [] }
    }
    const jobDeleting = Boolean(readNested(job, ['metadata', 'deletionTimestamp']))
    if (jobDeleting) {
      return { status: 'pending', reason: 'JobStillDeleting', activePods: [] }
    }
    if (!isDurableJobFailed(job) && !isDurableJobComplete(job)) {
      return { status: 'pending', reason: 'JobNotTerminal', activePods: [] }
    }
  }

  return { status: 'proven', podNames }
}

export type CheckpointValidationResult =
  | {
      ok: true
      checkpointId: string
      operationId: string
      inputDigest: string
      resultRef: string
      resultDigest: string
    }
  | {
      ok: false
      reason: DurableNeedsReconciliationReason
      message: string
    }

export const validateResumableCheckpoint = (input: {
  inspection: Extract<DurableRecoveryInspection, { kind: 'resumable' }>
  agentRunUid: string
  workspaceUid: string
  attemptGeneration: number
  canonicalInputDigest: string
  currentOperationId: string
  currentResumeCheckpointId: string | null
}): CheckpointValidationResult => {
  const {
    inspection,
    agentRunUid,
    workspaceUid,
    attemptGeneration,
    canonicalInputDigest,
    currentOperationId,
    currentResumeCheckpointId,
  } = input
  const { checkpoint, nextOperationId, nextInputDigest } = inspection

  if (!isValidOpaqueIdentifier(checkpoint.checkpointId)) {
    return {
      ok: false,
      reason: 'CheckpointInputConflict',
      message: 'Committed checkpoint is missing a valid checkpointId',
    }
  }
  if (
    checkpoint.replayIdentity.agentRunUid !== agentRunUid ||
    !isValidOpaqueIdentifier(checkpoint.replayIdentity.operationId)
  ) {
    return {
      ok: false,
      reason: 'CheckpointInputConflict',
      message: 'Committed checkpoint replay identity does not match AgentRun UID',
    }
  }
  const checkpointGen = parseAttemptGeneration(checkpoint.fence.attemptGeneration)
  if (
    checkpoint.fence.agentRunUid !== agentRunUid ||
    checkpoint.fence.workspaceUid !== workspaceUid ||
    checkpointGen === null ||
    checkpointGen > attemptGeneration
  ) {
    return {
      ok: false,
      reason: 'CheckpointInputConflict',
      message: 'Committed checkpoint writer fence does not match current run, workspace, or attempt generation',
    }
  }
  if (
    !isValidSha256Hex(checkpoint.inputDigest) ||
    checkpoint.inputDigest !== canonicalInputDigest ||
    !isValidSha256Hex(nextInputDigest) ||
    nextInputDigest !== canonicalInputDigest
  ) {
    return {
      ok: false,
      reason: 'CheckpointInputConflict',
      message: 'Committed checkpoint canonical input digest conflicts with AgentRun immutable specHash',
    }
  }
  if (!isValidOpaqueIdentifier(nextOperationId)) {
    return {
      ok: false,
      reason: 'OperationIdentityMismatch',
      message: 'Recovery checkpoint did not provide a valid logical operation ID',
    }
  }
  if (currentResumeCheckpointId !== null && checkpoint.checkpointId === currentResumeCheckpointId) {
    if (nextOperationId !== currentOperationId) {
      return {
        ok: false,
        reason: 'OperationIdentityMismatch',
        message: `Retry without checkpoint advancement must preserve logical operation ID ${currentOperationId}`,
      }
    }
  }
  if (
    !checkpoint.result ||
    checkpoint.result.bodyAvailable !== true ||
    !isValidOpaqueResultRef(checkpoint.result.ref) ||
    !isValidSha256Hex(checkpoint.result.digest)
  ) {
    return {
      ok: false,
      reason: 'CheckpointBodyMissing',
      message: 'Committed checkpoint receipt cannot resume without a verified, opaque, access-controlled result body',
    }
  }
  if (!checkpoint.committedAt || Number.isNaN(Date.parse(checkpoint.committedAt))) {
    return {
      ok: false,
      reason: 'CheckpointInputConflict',
      message: 'Committed checkpoint is missing a valid committedAt timestamp',
    }
  }

  return {
    ok: true,
    checkpointId: checkpoint.checkpointId,
    operationId: nextOperationId,
    inputDigest: canonicalInputDigest,
    resultRef: checkpoint.result.ref,
    resultDigest: checkpoint.result.digest,
  }
}
