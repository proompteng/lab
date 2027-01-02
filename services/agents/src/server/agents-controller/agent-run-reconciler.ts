import {
  DeploymentScopeError,
  hasAgentRunDeploymentScope,
  parseAgentRunDeploymentScope,
} from '../../deployment-mcp/scope'
import { SWARM_LABEL } from '../../swarm/schema'
import { asRecord, asString, readNested } from '../primitives'
import {
  DISPATCHED_BY,
  durableAttemptJobSuffix,
  durableJobReference,
  isRetryableRestateDispatchError,
  isStandaloneRestateRun,
  RestateDispatchError,
  validateExecutionConfig,
} from '../durable-agent-run/launch'
import { isManagedRestateRun, type ManagedWorkflowState } from '../durable-agent-run/managed'
import type { DurableExecutionOutcome } from '../durable-agent-run/reconcile'
import {
  classifyDurableAttemptFailure,
  DURABLE_NEEDS_RECONCILIATION_PHASE,
  parseDurablePendingRecovery,
  type DurablePendingRecovery,
} from '../durable-agent-run/reconcile-recovery'
import { isWorkspaceClaimBindingPendingError, parseAttemptGeneration } from '../durable-agent-run/workspace'
import { extractAllowedImplementationSourceProviders, extractImplementationSourceProvider } from '../primitives-policy'
import { ProviderAuthorizationError } from '../provider-auth/contract'
import { type createKubernetesClient, isKubeConflict, RESOURCE_MAP } from '../kube-types'

import { type Condition, upsertCondition } from './conditions'
import { parseStringList } from './env-config'
import { hashAgentRunImmutableSpec } from './immutable-spec'
import { referencedImplementation } from './implementation-contract'
import {
  buildRunSpecContext,
  getJobAcceptanceSpecHash,
  isJobOwnedByAgentRun,
  makeName,
  resolveRunOutputArtifacts,
  verifyJobConfigMaps,
} from './job-runtime'
import { hasJobCondition, isJobTerminallyFailed } from './job-status'
import type { AgentsPrimitivesStoreRef } from './mutable-state'
import { resolveMemory } from './namespace-state'
import { isAgentRunTemplate, reconcileAgentRunDeletion, reconcileAgentRunTemplate } from './agent-run-template'
import {
  extractProviderSecretEnvNames,
  normalizeLabelMap,
  providerUsesControllerAuthSecret,
  validateAuthSecretPolicy,
  validateImagePolicy,
  validateLabelPolicy,
  validateProviderSecretEnvPolicy,
} from './policy'
import { extractProviderAwareJobFailure, isNonRetryableProviderFailure } from './provider-capacity'
import {
  type AgentRunIndex,
  type RepoConcurrencyConfig,
  isUncappedAgent,
  resolveRepoConcurrencyLimit,
} from './queue-state'
import {
  type ControllerRateState,
  type RateLimitBlock,
  type RateLimitDecision,
  type RateLimits,
  getControllerRateLimitBlock,
  reserveControllerRateLimit,
} from './rate-limits'
import {
  applyVcsMetadataToParameters,
  isAgentRunTerminalPhase,
  isQueuedRun,
  normalizeRepository,
  resolveImplementation,
  resolveParameters,
  resolveRunRepository,
} from './run-utils'
import {
  observeJobRunner,
  mergeAgentRunArtifacts,
  parseRunnerTerminalStatus,
  runnerStatusForAgentRunStatus,
  runnerStatusOutputArtifacts,
  runnerStatusToTerminalOutcome,
} from './runner-status'
import {
  buildRuntimeRef,
  cancelRuntime,
  deleteRuntimeResource,
  parseRuntimeRef,
  type RuntimeRef,
} from './runtime-resources'
import { resolveSystemPrompt } from './system-prompt'
import { collectBlockedSecrets, resolveAuthSecretConfig, resolveVcsContext } from './vcs-context'
import { validateParameters } from './workflow'
import { logAgentsControllerInfo, logAgentsControllerWarn } from './operational-logging'

type KubeClient = ReturnType<typeof createKubernetesClient>

type ConcurrencyConfig = {
  perNamespace: number
  perAgent: number
  cluster: number
  uncappedAgents: ReadonlySet<string>
  repoConcurrency: RepoConcurrencyConfig
}

type QueueLimits = {
  perNamespace: number
  perRepo: number
  cluster: number
}

type ContractCheck =
  | { ok: true; requiredKeys: string[] }
  | { ok: false; reason: string; message: string; requiredKeys: string[]; missing?: string[] }

type TemporalCancelClient = {
  workflow: {
    cancel: (handle: { workflowId: string; runId?: string; namespace?: string }) => Promise<void>
  }
}

type AgentRunReconcilerDependencies = {
  setStatus: (kube: KubeClient, resource: Record<string, unknown>, status: Record<string, unknown>) => Promise<void>
  nowIso: () => string
  isKubeNotFoundError: (error: unknown) => boolean
  resolveJobImage: (workload: Record<string, unknown>, provider?: Record<string, unknown> | null) => string | null
  getAgentRunRetentionDecision: (agentRun: Record<string, unknown>) => { eligible: boolean }
  getPrimitivesStore: () => Promise<AgentsPrimitivesStoreRef | null>
  getTemporalClient: () => Promise<unknown>
  reconcileWorkflowRun: (
    kube: KubeClient,
    agentRun: Record<string, unknown>,
    namespace: string,
    memories: Record<string, unknown>[],
    options?: { initialSubmit?: boolean; reserveStart?: () => Promise<RateLimitDecision> },
  ) => Promise<number | void>
  submitJobRun: (
    kube: KubeClient,
    agentRun: Record<string, unknown>,
    agent: Record<string, unknown>,
    provider: Record<string, unknown>,
    implementation: Record<string, unknown>,
    memory: Record<string, unknown> | null,
    namespace: string,
    workloadImage: string,
    runtimeType: 'job' | 'workflow',
    options?: Record<string, unknown>,
  ) => Promise<RuntimeRef>
  submitCustomRun: (
    agentRun: Record<string, unknown>,
    implementation: Record<string, unknown>,
    memory: Record<string, unknown> | null,
    systemPrompt?: string | null,
  ) => Promise<RuntimeRef>
  submitTemporalRun: (
    agentRun: Record<string, unknown>,
    agent: Record<string, unknown>,
    provider: Record<string, unknown>,
    implementation: Record<string, unknown>,
    memory: Record<string, unknown> | null,
    vcs?: Record<string, unknown> | null,
    parametersOverride?: Record<string, string>,
    systemPrompt?: string | null,
  ) => Promise<RuntimeRef>
  reconcileTemporalRun: (kube: KubeClient, agentRun: Record<string, unknown>, runtimeRef: RuntimeRef) => Promise<void>
  buildConditions: (resource: Record<string, unknown>) => Condition[]
  isAgentRunImmutabilityEnforced: () => boolean
  isAgentRunIdempotencyEnabled: () => boolean
  parseQueueLimits: () => QueueLimits
  parseRateLimits: () => RateLimits
  getControllerRateState: () => ControllerRateState
  validateImplementationContract: (
    implementation: Record<string, unknown>,
    parameters: Record<string, string>,
  ) => ContractCheck
  buildContractStatus: (result: ContractCheck) => Record<string, unknown> | undefined
  resolveRunnerServiceAccount: (
    runtimeConfig: Record<string, unknown>,
    provider?: Record<string, unknown> | null,
  ) => string | null | undefined
  applyJobTtlAfterStatus: (
    kube: KubeClient,
    job: Record<string, unknown>,
    namespace: string,
    runtimeConfig: Record<string, unknown>,
  ) => Promise<void>
  verifyJobConfigMaps: typeof verifyJobConfigMaps
  isJobComplete: (job: Record<string, unknown>) => boolean
  isJobFailed: (job: Record<string, unknown>) => boolean
  recordAgentQueueDepth?: (
    value: number,
    attributes:
      | { scope: 'namespace'; namespace: string }
      | { scope: 'cluster' }
      | { scope: 'repo'; repository: string; namespace: string },
  ) => void
  recordAgentRateLimitRejection?: (scope: 'cluster' | 'namespace' | 'repo', attributes: Record<string, string>) => void
  workflowDurableEnabled?: boolean | (() => boolean)
  swarmDurableEnabled?: boolean | (() => boolean)
  managedDurableEnabled?: boolean | (() => boolean)
  reconcileDurableExecution?: (
    kube: KubeClient,
    agentRun: Record<string, unknown>,
    runtimeRef: RuntimeRef,
  ) => Promise<DurableExecutionOutcome>
  durableDispatchFallbackMs?: number | (() => number)
  durableRecoveryFallbackMs?: number | (() => number)
  submitManagedRun?: (input: {
    kube: KubeClient
    agentRun: Record<string, unknown>
    agent: Record<string, unknown>
    provider: Record<string, unknown>
    implementation: Record<string, unknown>
    namespace: string
    parameters: Record<string, string>
    runtimeConfig: Record<string, unknown>
    systemPrompt?: string | null
    specHash: string
  }) => Promise<RuntimeRef>
  observeManagedRun?: (input: {
    agentRun: Record<string, unknown>
    runtimeRef: RuntimeRef
    namespace: string
  }) => Promise<ManagedWorkflowState | null>
  cancelManagedRun?: (input: {
    agentRun: Record<string, unknown>
    runtimeRef: RuntimeRef
    namespace: string
    reasonCode: string
  }) => Promise<void>
  checkDeliveryReceiptVerification?: (agentRunUid: string) => Promise<{
    verified: boolean
    receiptId?: string | null
    reason?: string
  }>
}

const MAX_SUBMIT_STATUS_CONFLICT_RETRIES = 5
const MAX_TRANSIENT_SUBMIT_RETRIES = 5
const MAX_TRANSIENT_SUBMIT_WINDOW_MS = 60_000
const DEFAULT_DURABLE_DISPATCH_FALLBACK_MS = 15_000
const DEFAULT_DURABLE_RECOVERY_FALLBACK_MS = 45_000

const parseTimestampMs = (value: unknown): number | null => {
  const timestamp = asString(value)
  if (!timestamp) return null
  const parsed = Date.parse(timestamp)
  return Number.isNaN(parsed) ? null : parsed
}

const TRANSIENT_SUBMIT_HTTP_STATUS_CODES = new Set([429, 500, 502, 503, 504])
const PERMANENT_KUBE_STATUS_REASONS = new Set([
  'BadRequest',
  'Unauthorized',
  'Forbidden',
  'NotFound',
  'AlreadyExists',
  'Conflict',
  'Invalid',
  'UnprocessableEntity',
  'MethodNotAllowed',
])
const TRANSIENT_KUBE_STATUS_REASONS = new Set([
  'ServiceUnavailable',
  'Timeout',
  'ServerTimeout',
  'TooManyRequests',
  'InternalError',
])
const TRANSIENT_NETWORK_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'])

const parseNumericHttpStatus = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value
  }
  return null
}

const parseKubeErrorBody = (rawBody: unknown): Record<string, unknown> | null => {
  if (typeof rawBody === 'string') {
    try {
      return asRecord(JSON.parse(rawBody))
    } catch {
      return null
    }
  }
  return asRecord(rawBody)
}

export const isRetryableKubernetesSubmitError = (error: unknown): boolean => {
  if (error instanceof ProviderAuthorizationError) {
    return error.status === 503
  }
  if (error instanceof RestateDispatchError) {
    return false
  }

  const record = asRecord(error)
  const parsedBody = parseKubeErrorBody(record?.body)
  const response = asRecord(record?.response)
  const message = error instanceof Error ? error.message : String(error)

  const messageStatusMatch = /\bHTTP(?:[- ]Code)?:?\s*(\d{3})\b/i.exec(message)
  const messageStatus = messageStatusMatch ? parseNumericHttpStatus(Number(messageStatusMatch[1])) : null
  const statusCode =
    parseNumericHttpStatus(record?.code) ??
    parseNumericHttpStatus(record?.statusCode) ??
    parseNumericHttpStatus(record?.status) ??
    parseNumericHttpStatus(response?.statusCode) ??
    parseNumericHttpStatus(response?.status) ??
    parseNumericHttpStatus(parsedBody?.code) ??
    messageStatus

  if (statusCode !== null) {
    return TRANSIENT_SUBMIT_HTTP_STATUS_CODES.has(statusCode)
  }

  const errorCode = asString(record?.code)
  const causeCode = asString(asRecord(record?.cause)?.code)
  if (
    (errorCode && TRANSIENT_NETWORK_ERROR_CODES.has(errorCode)) ||
    (causeCode && TRANSIENT_NETWORK_ERROR_CODES.has(causeCode))
  ) {
    return true
  }

  const bodyReason = asString(parsedBody?.reason)
  if (bodyReason) {
    if (PERMANENT_KUBE_STATUS_REASONS.has(bodyReason)) return false
    if (TRANSIENT_KUBE_STATUS_REASONS.has(bodyReason)) return true
  }

  if (
    /admission webhook\b.*denied the request/i.test(message) ||
    /\b(BadRequest|Unauthorized|Forbidden|NotFound|AlreadyExists|Conflict|InvalidSpec|UnprocessableEntity)\b/.test(
      message,
    )
  ) {
    return false
  }

  return (
    /failed calling webhook/i.test(message) ||
    /context deadline exceeded/i.test(message) ||
    /\b(ServiceUnavailable|ServerTimeout|TooManyRequests|InternalError|Timeout)\b/.test(message) ||
    /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/.test(message)
  )
}

const isSameRuntimeRef = (left: RuntimeRef, right: RuntimeRef) =>
  asString(left.type) === asString(right.type) &&
  asString(left.name) === asString(right.name) &&
  asString(left.namespace) === asString(right.namespace) &&
  (asString(left.workflowId) ?? null) === (asString(right.workflowId) ?? null) &&
  (asString(left.runId) ?? null) === (asString(right.runId) ?? null) &&
  (asString(left.uid) ?? null) === (asString(right.uid) ?? null)

export const resolveProviderReadinessBlock = (provider: Record<string, unknown>) => {
  const conditions = readNested(provider, ['status', 'conditions'])
  if (!Array.isArray(conditions)) return null
  const ready = conditions
    .map((condition) => asRecord(condition))
    .find((condition) => condition?.type === 'Ready' && condition.status === 'False')
  const reason = asString(ready?.reason)
  if (!reason || !isNonRetryableProviderFailure(reason)) return null
  const providerName = asString(readNested(provider, ['metadata', 'name'])) ?? 'unknown'
  const message = asString(ready?.message) ?? `agent provider ${providerName} is not ready`
  return { reason, message: `agent provider ${providerName} is not ready: ${message}` }
}

export const createAgentRunReconciler = (deps: AgentRunReconcilerDependencies) => {
  const {
    setStatus,
    nowIso,
    isKubeNotFoundError,
    resolveJobImage,
    getAgentRunRetentionDecision,
    getPrimitivesStore,
    getTemporalClient,
    reconcileWorkflowRun,
    submitJobRun,
    submitCustomRun,
    submitTemporalRun,
    reconcileTemporalRun,
    buildConditions,
    isAgentRunImmutabilityEnforced,
    isAgentRunIdempotencyEnabled,
    parseQueueLimits,
    parseRateLimits,
    getControllerRateState,
    validateImplementationContract,
    buildContractStatus,
    resolveRunnerServiceAccount,
    applyJobTtlAfterStatus,
    verifyJobConfigMaps,
    isJobComplete,
    isJobFailed,
    recordAgentQueueDepth = () => {},
    recordAgentRateLimitRejection = () => {},
    workflowDurableEnabled = false,
    swarmDurableEnabled = false,
    managedDurableEnabled = false,
    reconcileDurableExecution,
    durableDispatchFallbackMs = DEFAULT_DURABLE_DISPATCH_FALLBACK_MS,
    durableRecoveryFallbackMs = DEFAULT_DURABLE_RECOVERY_FALLBACK_MS,
    submitManagedRun,
    observeManagedRun,
    cancelManagedRun,
    checkDeliveryReceiptVerification,
  } = deps
  const transientSubmitFailures = new Map<string, { retries: number; firstFailureAt: number; nextRetryAt: number }>()
  const submitRetryKey = (namespace: string, agentRun: Record<string, unknown>) =>
    asString(readNested(agentRun, ['metadata', 'uid'])) ||
    `${namespace}/${asString(readNested(agentRun, ['metadata', 'name'])) ?? 'unknown'}`
  const attachDeliveryVerificationCondition = async (
    agentRun: Record<string, unknown>,
    baseConditions: Condition[],
    terminalPhase: 'Succeeded' | 'Failed' | 'Cancelled',
  ): Promise<Condition[]> => {
    if (!hasAgentRunDeploymentScope(agentRun)) return baseConditions
    if (terminalPhase !== 'Succeeded') {
      return upsertCondition(baseConditions, {
        type: 'DeliveryVerified',
        status: 'False',
        reason: 'RunNotSucceeded',
        message: `AgentRun terminated in phase ${terminalPhase}; production delivery is not verified.`,
      })
    }
    const runUid = asString(readNested(agentRun, ['metadata', 'uid']))
    if (!runUid || !checkDeliveryReceiptVerification) {
      return upsertCondition(baseConditions, {
        type: 'DeliveryVerified',
        status: 'False',
        reason: 'DeliveryNotVerified',
        message:
          'Job exited zero without a verified deployment MCP delivery receipt; Job exit alone does not count as production delivery.',
      })
    }
    try {
      const result = await checkDeliveryReceiptVerification(runUid)
      if (result.verified) {
        return upsertCondition(baseConditions, {
          type: 'DeliveryVerified',
          status: 'True',
          reason: 'DeliveryReceiptVerified',
          message: result.receiptId
            ? `Verified deployment MCP delivery receipt ${result.receiptId}`
            : 'Verified deployment MCP delivery receipt recorded',
        })
      }
      return upsertCondition(baseConditions, {
        type: 'DeliveryVerified',
        status: 'False',
        reason: result.reason ?? 'DeliveryNotVerified',
        message:
          'Job exited zero without a verified deployment MCP delivery receipt; Job exit alone does not count as production delivery.',
      })
    } catch {
      return upsertCondition(baseConditions, {
        type: 'DeliveryVerified',
        status: 'False',
        reason: 'ReceiptVerificationError',
        message: 'Could not verify durable deployment MCP delivery receipt; treating delivery as unverified.',
      })
    }
  }
  const isWorkflowDurableEnabled = () =>
    typeof workflowDurableEnabled === 'function' ? workflowDurableEnabled() : workflowDurableEnabled
  const isSwarmDurableEnabled = () =>
    typeof swarmDurableEnabled === 'function' ? swarmDurableEnabled() : swarmDurableEnabled
  const isManagedDurableEnabled = () =>
    typeof managedDurableEnabled === 'function' ? managedDurableEnabled() : managedDurableEnabled
  const resolveDurableDispatchFallbackMs = () =>
    typeof durableDispatchFallbackMs === 'function' ? durableDispatchFallbackMs() : durableDispatchFallbackMs
  const resolveDurableRecoveryFallbackMs = () =>
    typeof durableRecoveryFallbackMs === 'function' ? durableRecoveryFallbackMs() : durableRecoveryFallbackMs
  const recordTerminalIdempotency = async (namespace: string, run: Record<string, unknown>) => {
    const idempotencyKey = asString(readNested(run, ['spec', 'idempotencyKey']))
    const agentName = asString(readNested(run, ['spec', 'agentRef', 'name']))
    const phase = asString(readNested(run, ['status', 'phase']))
    if (!idempotencyKey || !agentName || !isAgentRunTerminalPhase(phase) || !isAgentRunIdempotencyEnabled()) return
    const metadata = asRecord(run.metadata) ?? {}
    const agentRunUid = asString(metadata.uid)
    if (!agentRunUid || metadata.deletionTimestamp || isAgentRunTemplate(metadata)) return
    const store = await getPrimitivesStore()
    if (!store) return
    try {
      await store.markAgentRunIdempotencyKeyTerminal({
        namespace,
        agentName,
        idempotencyKey,
        agentRunUid,
        terminalPhase: phase,
        terminalAt: asString(readNested(run, ['status', 'finishedAt'])),
      })
    } catch (error) {
      console.warn('[agents] failed to mark AgentRun idempotency terminal state', error)
    }
  }

  const reconcileAgentRun = async (
    kube: ReturnType<typeof createKubernetesClient>,
    agentRun: Record<string, unknown>,
    namespace: string,
    memories: Record<string, unknown>[],
    runs: AgentRunIndex,
    concurrency: ConcurrencyConfig,
  ) => {
    const reconcileStartedAt = Date.now()
    const metadata = asRecord(agentRun.metadata) ?? {}
    const name = asString(metadata.name) ?? ''
    const spec = asRecord(agentRun.spec) ?? {}
    const status = asRecord(agentRun.status) ?? {}
    const phase = asString(status.phase) ?? 'Pending'
    const agentName = asString(readNested(spec, ['agentRef', 'name']))
    const finalizer = 'agents.proompteng.ai/runtime-cleanup'
    const finalizers = Array.isArray(metadata.finalizers)
      ? metadata.finalizers.filter((item): item is string => typeof item === 'string')
      : []
    const hasFinalizer = finalizers.includes(finalizer)
    const deleting = Boolean(metadata.deletionTimestamp)
    const runtimeType = asString(readNested(spec, ['runtime', 'type']))
    let runtimeRef = parseRuntimeRef(status.runtimeRef)
    const isWorkflowRun = runtimeType === 'workflow' || runtimeRef?.type === 'workflow'
    const resourceVersion = asString(metadata.resourceVersion)

    let conditions = buildConditions(agentRun)
    const observedGeneration = asRecord(agentRun.metadata)?.generation ?? 0
    const storedSpecHash = asString(status.specHash)
    const acceptedCondition = conditions.find((condition) => condition.type === 'Accepted')
    const acceptedLocked = acceptedCondition?.status === 'True' || phase !== 'Pending'
    const templateMode = isAgentRunTemplate(metadata)

    if (!templateMode && acceptedLocked && phase !== 'Succeeded' && phase !== 'Failed' && phase !== 'Cancelled') {
      const currentHash = hashAgentRunImmutableSpec(agentRun)
      if (storedSpecHash && storedSpecHash !== currentHash) {
        const message = `immutable AgentRun spec fields changed after acceptance (expected ${storedSpecHash}, got ${currentHash})`
        if (isAgentRunImmutabilityEnforced()) {
          const runtimeRef = parseRuntimeRef(status.runtimeRef)
          if (runtimeRef) {
            try {
              if (runtimeRef.managed === true && cancelManagedRun) {
                await cancelManagedRun({
                  agentRun,
                  runtimeRef,
                  namespace,
                  reasonCode: 'spec_immutable_violation',
                })
              } else {
                await cancelRuntime({
                  runtimeRef,
                  namespace,
                  kube,
                  getTemporalClient: getTemporalClient as () => Promise<TemporalCancelClient>,
                })
              }
            } catch (error) {
              console.warn('[agents] failed to cancel runtime after spec immutability violation', error)
            }
          }

          const updated = upsertCondition(conditions, {
            type: 'Failed',
            status: 'True',
            reason: 'SpecImmutableViolation',
            message,
          })
          await setStatus(kube, agentRun, {
            ...status,
            observedGeneration,
            phase: 'Failed',
            finishedAt: nowIso(),
            conditions: updated,
          })
          return
        }

        console.warn('[agents] agent run spec immutability violation (warn-only)', { name, namespace, message })
        const existingWarning = conditions.find(
          (condition) => condition.type === 'Warning' && condition.reason === 'SpecImmutableViolation',
        )
        if (existingWarning?.status !== 'True' || existingWarning?.message !== message) {
          conditions = upsertCondition(conditions, {
            type: 'Warning',
            status: 'True',
            reason: 'SpecImmutableViolation',
            message,
          })
          await setStatus(kube, agentRun, {
            ...status,
            observedGeneration,
            phase,
            conditions,
          })
          return
        }
      }
    }

    const runtimeConfig = asRecord(readNested(spec, ['runtime', 'config'])) ?? {}
    const workload = asRecord(readNested(spec, ['workload'])) ?? {}
    let workloadImage: string | null = null
    const repository = resolveRunRepository(agentRun)
    const logContext = {
      namespace,
      runName: name,
      generation: observedGeneration,
      runtimeType: runtimeType ?? 'unknown',
      repository: repository || '',
    }
    const logBlocked = (reason: string, message: string) => {
      logAgentsControllerInfo('reconcile_blocked', {
        ...logContext,
        decision: 'blocked',
        reason,
        message,
        durationMs: Date.now() - reconcileStartedAt,
      })
    }
    const logInvalidSpec = (reason: string, message: string) => {
      logAgentsControllerInfo('reconcile_invalid_spec', {
        ...logContext,
        decision: 'invalid_spec',
        reason,
        message,
        durationMs: Date.now() - reconcileStartedAt,
      })
    }
    const logSubmitted = (runtimeRef: RuntimeRef | null) => {
      logAgentsControllerInfo('reconcile_submitted', {
        ...logContext,
        decision: 'submitted',
        runtimeRefType: runtimeRef?.type ?? 'unknown',
        runtimeRefName: runtimeRef?.name ?? '',
        durationMs: Date.now() - reconcileStartedAt,
      })
    }
    const logSubmitFailed = (reason: string, message: string) => {
      logAgentsControllerWarn('reconcile_submit_failed', {
        ...logContext,
        decision: 'submit_failed',
        reason,
        message,
        durationMs: Date.now() - reconcileStartedAt,
      })
    }
    const logTerminalOutcome = (outcome: 'Succeeded' | 'Failed' | 'Cancelled', reason: string, message: string) => {
      logAgentsControllerInfo('reconcile_terminal', {
        ...logContext,
        decision: 'terminal',
        outcome,
        reason,
        message,
        durationMs: Date.now() - reconcileStartedAt,
      })
    }

    const runtimeCleanupContext = {
      kube,
      namespace,
      name,
      status,
      finalizer,
      finalizers,
      resourceVersion,
      logContext,
      isKubeNotFoundError,
      getTemporalClient,
    }

    if (deleting) {
      transientSubmitFailures.delete(submitRetryKey(namespace, agentRun))
      if (runtimeRef?.managed === true && cancelManagedRun) {
        try {
          await cancelManagedRun({
            agentRun,
            runtimeRef,
            namespace,
            reasonCode: 'run_deleting',
          })
        } catch (error) {
          logAgentsControllerWarn('durable_managed_cleanup_failed', {
            ...logContext,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (
        runtimeType === 'workflow' &&
        readNested(agentRun, ['spec', 'runtime', 'config', 'execution']) === 'restate'
      ) {
        try {
          await reconcileWorkflowRun(kube, agentRun, namespace, memories)
        } catch (error) {
          logAgentsControllerWarn('durable_workflow_cleanup_failed', {
            ...logContext,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (isStandaloneRestateRun(agentRun) && runtimeRef?.recovery != null) {
        const pendingRecovery = parseDurablePendingRecovery(runtimeRef.recovery)
        if (pendingRecovery) {
          const targetJobName = makeName(name, durableAttemptJobSuffix(pendingRecovery.targetAttemptGeneration))
          const runtimeNamespace = asString(runtimeRef.namespace) ?? namespace
          try {
            await deleteRuntimeResource(kube, 'job', targetJobName, runtimeNamespace)
          } catch (error) {
            logAgentsControllerWarn('durable_recovery_cleanup_failed', {
              ...logContext,
              job: targetJobName,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
      await reconcileAgentRunDeletion({ ...runtimeCleanupContext, hasFinalizer })
      return
    }

    if (templateMode) {
      await reconcileAgentRunTemplate({
        ...runtimeCleanupContext,
        agentRun,
        hasFinalizer,
        observedGeneration,
        setStatus,
      })
      return
    }

    if (!hasFinalizer) {
      try {
        await kube.patch(RESOURCE_MAP.AgentRun, name, namespace, {
          metadata: { finalizers: [...finalizers, finalizer], ...(resourceVersion ? { resourceVersion } : {}) },
        })
      } catch (error) {
        if (isKubeNotFoundError(error)) return
        throw error
      }
      // Reconcile the watch observation with the new version before writing status.
      if (resourceVersion) return
    }

    if (isAgentRunTerminalPhase(phase)) {
      transientSubmitFailures.delete(submitRetryKey(namespace, agentRun))
      await recordTerminalIdempotency(namespace, agentRun)

      const retention = getAgentRunRetentionDecision(agentRun)
      if (retention.eligible) {
        // Use non-blocking delete to avoid stalling the namespace reconcile queue on finalizers.
        await kube.delete(RESOURCE_MAP.AgentRun, name, namespace, { wait: false })
        return
      }
      return
    }

    logAgentsControllerInfo('reconcile_started', {
      ...logContext,
      decision: 'start',
      phase,
    })

    const isManagedRun = isManagedRestateRun(agentRun)
    let recoveredJob: Record<string, unknown> | null = null
    if (!runtimeRef && runtimeType === 'job' && !isManagedRun && asString(metadata.uid)) {
      // A previous reconcile can create the deterministic Job without committing its reference.
      const jobName = makeName(name, 'job')
      const job = await kube.get('job', jobName, namespace)
      if (job && isJobOwnedByAgentRun(job, agentRun)) {
        recoveredJob = job
        const durableRef = durableJobReference(job)
        const existingSpecHash = getJobAcceptanceSpecHash(job)
        runtimeRef = buildRuntimeRef('job', jobName, namespace, {
          uid: asString(readNested(job, ['metadata', 'uid'])),
          ...durableRef,
          ...(durableRef.restateInvocationId && existingSpecHash ? { inputDigest: existingSpecHash } : {}),
        })
      }
    }

    const shouldSubmit = !runtimeRef && phase !== 'Running' && phase !== DURABLE_NEEDS_RECONCILIATION_PHASE

    if (shouldSubmit && isAgentRunIdempotencyEnabled()) {
      const idempotencyKey = asString(readNested(spec, ['idempotencyKey']))
      if (idempotencyKey && agentName) {
        const store = await getPrimitivesStore()
        if (store) {
          let duplicate: { reason: string; message: string } | null = null
          try {
            const reservation = await store.reserveAgentRunIdempotencyKey({
              namespace,
              agentName,
              idempotencyKey,
            })
            let canonicalRunName = reservation.record.agentRunName
            if (!canonicalRunName) {
              const assigned = await store.assignAgentRunIdempotencyKey({
                namespace,
                agentName,
                idempotencyKey,
                agentRunName: name,
                agentRunUid: asString(metadata.uid) ?? null,
              })
              canonicalRunName = assigned?.agentRunName ?? name
            }

            let canonicalRun: Record<string, unknown> | null = null
            if (canonicalRunName && canonicalRunName !== name) {
              canonicalRun = await kube.get(RESOURCE_MAP.AgentRun, canonicalRunName, namespace)
              if (!canonicalRun) {
                // Reclaim stale idempotency reservations when the canonical run was deleted.
                const reassigned = await store.assignAgentRunIdempotencyKey({
                  namespace,
                  agentName,
                  idempotencyKey,
                  agentRunName: name,
                  agentRunUid: asString(metadata.uid) ?? null,
                })
                canonicalRunName = reassigned?.agentRunName ?? name
                if (canonicalRunName && canonicalRunName !== name) {
                  canonicalRun = await kube.get(RESOURCE_MAP.AgentRun, canonicalRunName, namespace)
                }
              }
            }

            if (canonicalRunName && canonicalRunName !== name) {
              const existingPhase = asString(readNested(canonicalRun, ['status', 'phase'])) ?? 'Pending'
              duplicate = {
                reason: isAgentRunTerminalPhase(existingPhase) ? 'IdempotencyKeyCompleted' : 'IdempotencyKeyInUse',
                message: `AgentRun ${canonicalRunName} already claimed idempotencyKey ${idempotencyKey}`,
              }
            }
          } catch (error) {
            console.warn('[agents] failed to enforce AgentRun idempotency', error)
          }
          if (duplicate) {
            await setStatus(kube, agentRun, {
              observedGeneration,
              phase: 'Failed',
              finishedAt: nowIso(),
              conditions: upsertCondition(conditions, {
                type: 'Duplicate',
                status: 'True',
                ...duplicate,
              }),
            })
            return
          }
        }
      }
    }

    const normalizedRepo = normalizeRepository(repository)
    const admission = runs.admission(namespace, name, agentName, normalizedRepo)
    const checkConcurrency = shouldSubmit && !isUncappedAgent(concurrency.uncappedAgents, namespace, agentName)
    if (checkConcurrency && agentName && admission.runningAgent >= concurrency.perAgent) {
      const message = `Agent ${agentName} reached concurrency limit`
      const updated = upsertCondition(conditions, {
        type: 'Blocked',
        status: 'True',
        reason: 'ConcurrencyLimit',
        message,
      })
      logBlocked('ConcurrencyLimit', message)
      await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
      return
    }

    const repoLimit = resolveRepoConcurrencyLimit(repository, concurrency.repoConcurrency)
    if (checkConcurrency && repoLimit !== null) {
      if (admission.runningRepo >= repoLimit) {
        const message = `Repository ${repository} reached concurrency limit`
        const updated = upsertCondition(conditions, {
          type: 'Blocked',
          status: 'True',
          reason: 'ConcurrencyLimit',
          message,
        })
        logBlocked('ConcurrencyLimit', message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
        return
      }
    }

    if (checkConcurrency && admission.runningNamespace >= concurrency.perNamespace) {
      const message = `Namespace ${namespace} reached concurrency limit`
      const updated = upsertCondition(conditions, {
        type: 'Blocked',
        status: 'True',
        reason: 'ConcurrencyLimit',
        message,
      })
      logBlocked('ConcurrencyLimit', message)
      await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
      return
    }

    if (checkConcurrency && admission.runningCluster >= concurrency.cluster) {
      const message = 'Cluster concurrency limit reached'
      const updated = upsertCondition(conditions, {
        type: 'Blocked',
        status: 'True',
        reason: 'ConcurrencyLimit',
        message,
      })
      logBlocked('ConcurrencyLimit', message)
      await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
      return
    }

    if (shouldSubmit) {
      const queueLimits = parseQueueLimits()
      recordAgentQueueDepth(admission.queuedNamespace, { scope: 'namespace', namespace })
      recordAgentQueueDepth(admission.queuedCluster, { scope: 'cluster' })
      if (normalizedRepo) {
        recordAgentQueueDepth(admission.queuedRepo, { scope: 'repo', repository: normalizedRepo, namespace })
      }

      if (queueLimits.perNamespace > 0 && admission.queuedNamespace >= queueLimits.perNamespace) {
        const message = `Namespace ${namespace} reached queue limit`
        const updated = upsertCondition(conditions, {
          type: 'Blocked',
          status: 'True',
          reason: 'QueueLimit',
          message,
        })
        logBlocked('QueueLimit', message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
        return
      }

      if (queueLimits.cluster > 0 && admission.queuedCluster >= queueLimits.cluster) {
        const message = 'Cluster queue limit reached'
        const updated = upsertCondition(conditions, {
          type: 'Blocked',
          status: 'True',
          reason: 'QueueLimit',
          message,
        })
        logBlocked('QueueLimit', message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
        return
      }

      if (normalizedRepo && queueLimits.perRepo > 0 && admission.queuedRepo >= queueLimits.perRepo) {
        const message = `Repository ${repository} reached queue limit`
        const updated = upsertCondition(conditions, {
          type: 'Blocked',
          status: 'True',
          reason: 'QueueLimit',
          message,
        })
        logBlocked('QueueLimit', message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
        return
      }

      const rateInputs = {
        namespace,
        repository: repository || null,
        state: getControllerRateState(),
        limits: parseRateLimits(),
      }
      const blockForRateLimit = async ({ scope, message, retryAt }: RateLimitBlock) => {
        recordAgentRateLimitRejection(scope, { namespace, ...(normalizedRepo ? { repository: normalizedRepo } : {}) })
        const updated = upsertCondition(conditions, {
          type: 'Blocked',
          status: 'True',
          reason: 'RateLimit',
          message,
        })
        logBlocked('RateLimit', message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Pending' })
        return retryAt
      }
      // Avoid dependency lookups for already-throttled runs. Admission still reserves against current limits.
      const rateBlock = getControllerRateLimitBlock({ ...rateInputs, now: Date.now() })
      if (rateBlock) return blockForRateLimit(rateBlock)
      const reserveStart = async () => {
        const reservation = reserveControllerRateLimit({ ...rateInputs, now: Date.now() })
        if (!reservation.ok) await blockForRateLimit(reservation)
        return reservation
      }

      if (!runtimeType) {
        const message = 'spec.runtime.type is required'
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: 'MissingRuntime',
          message,
        })
        logInvalidSpec('MissingRuntime', message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
        return
      }

      const rawWorkflowSteps = readNested(spec, ['workflow', 'steps'])
      const hasWorkflow = Array.isArray(rawWorkflowSteps) && rawWorkflowSteps.length > 0
      const hasWorkflowLoop = hasWorkflow && rawWorkflowSteps.some((step) => asRecord(step)?.loop != null)
      const isSwarmRun = Boolean(asString(readNested(metadata, ['labels', SWARM_LABEL])))
      try {
        validateExecutionConfig({
          runtimeType,
          runtimeConfig,
          hasWorkflow,
          isSwarm: isSwarmRun,
          allowWorkflow: isWorkflowDurableEnabled() && !hasWorkflowLoop,
          allowSwarm: isSwarmDurableEnabled(),
          allowManaged: isManagedDurableEnabled(),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: 'InvalidExecutionConfig',
          message,
        })
        logInvalidSpec('InvalidExecutionConfig', message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: 'Failed',
          finishedAt: nowIso(),
          conditions: updated,
        })
        return
      }

      const parameterCheck = validateParameters(asRecord(spec.parameters) ?? {})
      if (!parameterCheck.ok) {
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: parameterCheck.reason,
          message: parameterCheck.message,
        })
        logInvalidSpec(parameterCheck.reason, parameterCheck.message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
        return
      }
      const labelPolicy = validateLabelPolicy(normalizeLabelMap(asRecord(metadata.labels) ?? {}))
      if (!labelPolicy.ok) {
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: labelPolicy.reason,
          message: labelPolicy.message,
        })
        logInvalidSpec(labelPolicy.reason, labelPolicy.message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
        return
      }
      const parameters = resolveParameters(agentRun)

      let agentProvider: {
        agent: Record<string, unknown>
        providerName: string | null
        provider: Record<string, unknown>
      } | null = null
      const loadAgentProvider = async () => {
        if (agentProvider) return agentProvider
        const loadedAgent = agentName ? await kube.get(RESOURCE_MAP.Agent, agentName, namespace) : null
        if (!loadedAgent) {
          const message = `agent ${agentName} not found`
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'MissingAgent',
            message,
          })
          logInvalidSpec('MissingAgent', message)
          await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
          return null
        }

        const loadedProviderName = asString(readNested(loadedAgent, ['spec', 'providerRef', 'name'])) ?? null
        const loadedProvider = loadedProviderName
          ? await kube.get(RESOURCE_MAP.AgentProvider, loadedProviderName, namespace)
          : null
        if (!loadedProvider) {
          const message = `agent provider ${loadedProviderName ?? 'unknown'} not found`
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'MissingProvider',
            message,
          })
          logInvalidSpec('MissingProvider', message)
          await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
          return null
        }
        agentProvider = {
          agent: loadedAgent,
          providerName: loadedProviderName,
          provider: loadedProvider,
        }
        return agentProvider
      }

      if (runtimeType === 'job') {
        const loaded = await loadAgentProvider()
        if (!loaded) return
        if (!isManagedRun) {
          workloadImage = resolveJobImage(workload, loaded.provider)
          if (!workloadImage) {
            const message =
              'spec.workload.image, AgentProvider.spec.workload.image, or AGENTS_AGENT_RUNNER_IMAGE is required for job runtime'
            const updated = upsertCondition(conditions, {
              type: 'InvalidSpec',
              status: 'True',
              reason: 'MissingWorkloadImage',
              message,
            })
            logInvalidSpec('MissingWorkloadImage', message)
            await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
            return
          }
          const imagePolicy = validateImagePolicy([{ image: workloadImage, context: 'job runtime' }])
          if (!imagePolicy.ok) {
            const updated = upsertCondition(conditions, {
              type: 'InvalidSpec',
              status: 'True',
              reason: imagePolicy.reason,
              message: imagePolicy.message,
            })
            logInvalidSpec(imagePolicy.reason, imagePolicy.message)
            await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
            return
          }
        }
      }

      if (runtimeType === 'custom') {
        const endpoint = asString(runtimeConfig.endpoint)
        if (!endpoint) {
          const message = 'spec.runtime.config.endpoint is required for custom runtime'
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'MissingEndpoint',
            message,
          })
          logInvalidSpec('MissingEndpoint', message)
          await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
          return
        }
      }

      if (runtimeType === 'temporal') {
        const workflowType = asString(runtimeConfig.workflowType)
        const taskQueue = asString(runtimeConfig.taskQueue)
        if (!workflowType || !taskQueue) {
          const message =
            'spec.runtime.config.workflowType and spec.runtime.config.taskQueue are required for temporal runtime'
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'MissingTemporalConfig',
            message,
          })
          logInvalidSpec('MissingTemporalConfig', message)
          await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
          return
        }
      }

      if (runtimeType === 'workflow') {
        return reconcileWorkflowRun(kube, agentRun, namespace, memories, { initialSubmit: true, reserveStart })
      }

      const loaded = agentProvider ?? (await loadAgentProvider())
      if (!loaded) return
      const resolvedAgent = loaded.agent
      const providerName = loaded.providerName
      const resolvedProvider = loaded.provider
      const providerBlock = resolveProviderReadinessBlock(resolvedProvider)
      if (providerBlock) {
        const updated = upsertCondition(
          upsertCondition(
            upsertCondition(conditions, {
              type: 'Blocked',
              status: 'True',
              reason: providerBlock.reason,
              message: providerBlock.message,
            }),
            {
              type: 'Ready',
              status: 'False',
              reason: 'ProviderNotReady',
              message: providerBlock.message,
            },
          ),
          {
            type: 'Progressing',
            status: 'False',
            reason: providerBlock.reason,
            message: providerBlock.message,
          },
        )
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Pending',
          reason: providerBlock.reason,
          message: providerBlock.message,
        })
        logAgentsControllerWarn('provider_not_ready', {
          namespace,
          agentRun: name,
          provider: providerName,
          reason: providerBlock.reason,
          message: providerBlock.message,
        })
        return
      }

      const security = asRecord(readNested(resolvedAgent, ['spec', 'security'])) ?? {}
      const allowedSecrets = parseStringList(security.allowedSecrets)
      const allowedServiceAccounts = parseStringList(security.allowedServiceAccounts)
      const runSecrets = parseStringList(spec.secrets)
      const authSecret = providerUsesControllerAuthSecret(resolvedProvider) ? resolveAuthSecretConfig() : null

      if (allowedSecrets.length > 0) {
        const forbidden = runSecrets.filter((secret) => !allowedSecrets.includes(secret))
        if (forbidden.length > 0) {
          const message = `spec.secrets contains disallowed entries: ${forbidden.join(', ')}`
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'SecretNotAllowed',
            message,
          })
          logInvalidSpec('SecretNotAllowed', message)
          await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
          return
        }
      }

      if (allowedServiceAccounts.length > 0 && (runtimeType === 'job' || runtimeType === 'workflow')) {
        const rawServiceAccount = resolveRunnerServiceAccount(runtimeConfig, resolvedProvider)
        const effectiveServiceAccount = rawServiceAccount || 'default'
        if (!allowedServiceAccounts.includes(effectiveServiceAccount)) {
          const message = `serviceAccount ${effectiveServiceAccount} is not allowlisted`
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'ServiceAccountNotAllowed',
            message,
          })
          logInvalidSpec('ServiceAccountNotAllowed', message)
          await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
          return
        }
      }

      const implementation = resolveImplementation(agentRun)
      let implResource = implementation
      if (!implementation) {
        const implRefName = asString(readNested(spec, ['implementationSpecRef', 'name']))
        if (implRefName) {
          const impl = await kube.get(RESOURCE_MAP.ImplementationSpec, implRefName, namespace)
          implResource = referencedImplementation(impl)
        }
      }

      if (!implResource) {
        const message = 'implementationSpecRef or implementation.inline is required'
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: 'MissingImplementation',
          message,
        })
        logInvalidSpec('MissingImplementation', message)
        await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
        return
      }

      const allowedSourceProviders = extractAllowedImplementationSourceProviders(asRecord(resolvedAgent.spec) ?? {})
      if (allowedSourceProviders.length > 0) {
        const sourceProvider = extractImplementationSourceProvider(implResource)
        if (!sourceProvider || !allowedSourceProviders.includes(sourceProvider)) {
          const message = `implementation source provider ${sourceProvider ?? '<missing>'} is not allowlisted`
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'ImplementationSourceProviderNotAllowed',
            message,
          })
          logInvalidSpec('ImplementationSourceProviderNotAllowed', message)
          await setStatus(kube, agentRun, { observedGeneration, conditions: updated, phase: 'Failed' })
          return
        }
      }

      const contractCheck = validateImplementationContract(implResource, parameters)
      const contractStatus = buildContractStatus(contractCheck)
      if (!contractCheck.ok) {
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: contractCheck.reason,
          message: contractCheck.message,
        })
        logInvalidSpec(contractCheck.reason, contractCheck.message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Failed',
          contract: contractStatus,
        })
        return
      }

      try {
        parseAgentRunDeploymentScope(agentRun)
      } catch (error) {
        const reason =
          error instanceof DeploymentScopeError && error.code === 'parameter_authority_escalation'
            ? 'DeploymentAuthorityEscalation'
            : 'InvalidDeploymentScope'
        const message = error instanceof Error ? error.message : 'invalid deployment scope'
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason,
          message,
        })
        logInvalidSpec(reason, message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Failed',
          contract: contractStatus,
        })
        return
      }

      const memory = resolveMemory(agentRun, resolvedAgent, memories)
      const runMemoryRef = asString(readNested(spec, ['memoryRef', 'name']))
      const agentMemoryRef = asString(readNested(resolvedAgent, ['spec', 'memoryRef', 'name']))
      if ((runMemoryRef || agentMemoryRef) && !memory) {
        const missingName = runMemoryRef || agentMemoryRef || 'unknown'
        const message = `memory ${missingName} not found`
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: 'MissingMemory',
          message,
        })
        logInvalidSpec('MissingMemory', message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Failed',
          contract: contractStatus,
        })
        return
      }
      const memorySecretName = asString(readNested(memory, ['spec', 'connection', 'secretRef', 'name']))
      const providerSecretNames = extractProviderSecretEnvNames(resolvedProvider)
      const blockedSecrets = collectBlockedSecrets([
        ...runSecrets,
        ...providerSecretNames,
        ...(memorySecretName ? [memorySecretName] : []),
        ...(authSecret ? [authSecret.name] : []),
      ])
      if (blockedSecrets.length > 0) {
        const message = `secrets blocked by controller policy: ${blockedSecrets.join(', ')}`
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: 'SecretBlocked',
          message,
        })
        logInvalidSpec('SecretBlocked', message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Failed',
          contract: contractStatus,
        })
        return
      }

      const authSecretPolicy = validateAuthSecretPolicy(allowedSecrets, authSecret)
      if (!authSecretPolicy.ok) {
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: authSecretPolicy.reason,
          message: authSecretPolicy.message,
        })
        logInvalidSpec(authSecretPolicy.reason, authSecretPolicy.message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Failed',
          contract: contractStatus,
        })
        return
      }
      const providerSecretEnvPolicy = validateProviderSecretEnvPolicy(allowedSecrets, providerSecretNames)
      if (!providerSecretEnvPolicy.ok) {
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: providerSecretEnvPolicy.reason,
          message: providerSecretEnvPolicy.message,
        })
        logInvalidSpec(providerSecretEnvPolicy.reason, providerSecretEnvPolicy.message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Failed',
          contract: contractStatus,
        })
        return
      }
      if (memorySecretName) {
        if (allowedSecrets.length > 0 && !allowedSecrets.includes(memorySecretName)) {
          const message = `memory secret ${memorySecretName} is not allowlisted by the Agent`
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'SecretNotAllowed',
            message,
          })
          logInvalidSpec('SecretNotAllowed', message)
          await setStatus(kube, agentRun, {
            observedGeneration,
            conditions: updated,
            phase: 'Failed',
            contract: contractStatus,
          })
          return
        }
        if (runSecrets.length > 0 && !runSecrets.includes(memorySecretName)) {
          const message = `memory secret ${memorySecretName} is not included in spec.secrets`
          const updated = upsertCondition(conditions, {
            type: 'InvalidSpec',
            status: 'True',
            reason: 'SecretNotAllowed',
            message,
          })
          logInvalidSpec('SecretNotAllowed', message)
          await setStatus(kube, agentRun, {
            observedGeneration,
            conditions: updated,
            phase: 'Failed',
            contract: contractStatus,
          })
          return
        }
      }

      const systemPromptResolution = await resolveSystemPrompt({
        kube,
        namespace,
        agentRun,
        agent: resolvedAgent,
        runSecrets,
        allowedSecrets,
      })
      if (!systemPromptResolution.ok) {
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: systemPromptResolution.reason,
          message: systemPromptResolution.message,
        })
        logInvalidSpec(systemPromptResolution.reason, systemPromptResolution.message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          conditions: updated,
          phase: 'Failed',
          contract: contractStatus,
        })
        return
      }

      const vcsResolution = await resolveVcsContext({
        kube,
        namespace,
        agentRun,
        agent: resolvedAgent,
        implementation: implResource,
        parameters,
        allowedSecrets,
        runs,
      })
      if (!vcsResolution.ok) {
        const reason = vcsResolution.reason ?? 'VcsUnavailable'
        const message = vcsResolution.message ?? 'vcs provider unavailable'
        const updated = upsertCondition(conditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason,
          message,
        })
        logInvalidSpec(reason, message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: 'Failed',
          finishedAt: nowIso(),
          conditions: updated,
          vcs: vcsResolution.status ?? undefined,
          contract: contractStatus,
        })
        return
      }
      const applyVcsConditions = (currentConditions: Condition[]) => {
        const warned =
          (vcsResolution.warnings ?? []).length > 0
            ? upsertCondition(currentConditions, {
                type: 'Warning',
                status: 'True',
                reason: vcsResolution.warnings?.[0]?.reason ?? 'Warning',
                message: (vcsResolution.warnings ?? []).map((warning) => warning.message).join('; '),
              })
            : upsertCondition(currentConditions, { type: 'Warning', status: 'False', reason: 'None', message: '' })
        return vcsResolution.skip && vcsResolution.reason
          ? upsertCondition(warned, {
              type: 'VcsSkipped',
              status: 'True',
              reason: vcsResolution.reason,
              message: vcsResolution.message ?? '',
            })
          : warned
      }
      const applySubmittedConditions = (currentConditions: Condition[]) => {
        const accepted = upsertCondition(applyVcsConditions(currentConditions), {
          type: 'Accepted',
          status: 'True',
          reason: 'Submitted',
        })
        return upsertCondition(accepted, { type: 'InProgress', status: 'True', reason: 'Running' })
      }
      const baseConditions = applyVcsConditions(conditions)
      const vcsContext = vcsResolution.context ?? null
      const vcsStatus = vcsResolution.status ?? undefined
      const resolvedParameters = applyVcsMetadataToParameters(parameters, vcsContext)
      let declaredArtifacts: Array<Record<string, unknown>>
      try {
        declaredArtifacts = resolveRunOutputArtifacts(
          asRecord(resolvedProvider.spec) ?? {},
          buildRunSpecContext(agentRun, resolvedAgent, implResource, resolvedParameters, memory, vcsContext),
          resolvedParameters,
        ).declaredArtifacts
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const updated = upsertCondition(baseConditions, {
          type: 'InvalidSpec',
          status: 'True',
          reason: 'InvalidOutputArtifacts',
          message,
        })
        logInvalidSpec('InvalidOutputArtifacts', message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: 'Failed',
          finishedAt: nowIso(),
          conditions: updated,
          vcs: vcsStatus ?? undefined,
          contract: contractStatus,
        })
        return
      }

      if (runtimeType === 'job' && !isManagedRun) {
        const pendingRetry = transientSubmitFailures.get(submitRetryKey(namespace, agentRun))
        if (pendingRetry && Date.now() < pendingRetry.nextRetryAt) {
          return pendingRetry.nextRetryAt
        }
      }

      const reservation = await reserveStart()
      if (!reservation.ok) return reservation.retryAt
      const acceptanceSpecHash = hashAgentRunImmutableSpec(agentRun)
      let newRuntimeRef: RuntimeRef
      try {
        if (runtimeType === 'job' && isManagedRun) {
          if (!submitManagedRun) {
            throw new Error('Managed durable execution is not wired on this controller')
          }
          newRuntimeRef = await submitManagedRun({
            kube,
            agentRun,
            agent: resolvedAgent,
            provider: resolvedProvider,
            implementation: implResource,
            namespace,
            parameters: resolvedParameters,
            runtimeConfig,
            systemPrompt: systemPromptResolution.resolvedSystemPrompt,
            specHash: acceptanceSpecHash,
          })
        } else if (runtimeType === 'job') {
          newRuntimeRef = await submitJobRun(
            kube,
            agentRun,
            resolvedAgent,
            resolvedProvider,
            implResource,
            memory,
            namespace,
            workloadImage ?? '',
            runtimeType,
            {
              vcs: vcsResolution,
              runtimeConfig,
              parameters: resolvedParameters,
              systemPrompt: systemPromptResolution.systemPrompt,
              systemPromptHash: systemPromptResolution.systemPromptHash,
              systemPromptRef: systemPromptResolution.systemPromptRef,
              specHash: acceptanceSpecHash,
              ...(isSwarmRun && isSwarmDurableEnabled() ? { allowSwarmDurable: true } : {}),
            },
          )
        } else if (runtimeType === 'custom') {
          newRuntimeRef = await submitCustomRun(
            agentRun,
            implResource,
            memory,
            systemPromptResolution.resolvedSystemPrompt,
          )
        } else if (runtimeType === 'temporal') {
          newRuntimeRef = await submitTemporalRun(
            agentRun,
            resolvedAgent,
            resolvedProvider,
            implResource,
            memory,
            vcsContext,
            resolvedParameters,
            systemPromptResolution.resolvedSystemPrompt,
          )
        } else {
          throw new Error(`unknown runtime type: ${runtimeType}`)
        }
      } catch (error) {
        reservation.release()
        const runKey = submitRetryKey(namespace, agentRun)
        const message = error instanceof Error ? error.message : String(error)
        if (isRetryableRestateDispatchError(error) || isWorkspaceClaimBindingPendingError(error)) {
          const reason = isWorkspaceClaimBindingPendingError(error)
            ? 'WorkspaceBindingPending'
            : 'RestateDispatchUnavailable'
          const updated = upsertCondition(baseConditions, {
            type: 'Blocked',
            status: 'True',
            reason,
            message,
          })
          logBlocked(reason, message)
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: 'Pending',
            conditions: updated,
            vcs: vcsStatus ?? undefined,
            contract: contractStatus,
          })
          return Date.now() + 5_000
        }
        if (runtimeType === 'job' && !isManagedRun && isRetryableKubernetesSubmitError(error)) {
          const wallNow = Date.now()
          const existing = transientSubmitFailures.get(runKey)
          const existingBlocked = conditions.find(
            (condition) =>
              condition.type === 'Blocked' &&
              condition.status === 'True' &&
              (condition.reason === 'SubmitTransientError' || condition.reason === 'ProviderAuthorizationUnavailable'),
          )
          const nowMs = Date.parse(nowIso())
          const blockedSinceMs = existingBlocked ? Date.parse(existingBlocked.lastTransitionTime) : Number.NaN
          const persistedWindowExhausted =
            Number.isFinite(nowMs) &&
            Number.isFinite(blockedSinceMs) &&
            nowMs - blockedSinceMs >= MAX_TRANSIENT_SUBMIT_WINDOW_MS
          const nextRetries = (existing?.retries ?? 0) + 1
          const firstFailureAt = existing?.firstFailureAt ?? wallNow
          const windowExhausted = wallNow - firstFailureAt >= MAX_TRANSIENT_SUBMIT_WINDOW_MS || persistedWindowExhausted
          if (!windowExhausted && nextRetries <= MAX_TRANSIENT_SUBMIT_RETRIES) {
            const nextRetryAt = wallNow + 5_000
            transientSubmitFailures.set(runKey, { retries: nextRetries, firstFailureAt, nextRetryAt })
            const reason =
              error instanceof ProviderAuthorizationError ? 'ProviderAuthorizationUnavailable' : 'SubmitTransientError'
            const updated = upsertCondition(baseConditions, {
              type: 'Blocked',
              status: 'True',
              reason,
              message,
            })
            logBlocked(reason, message)
            await setStatus(kube, agentRun, {
              observedGeneration,
              phase: 'Pending',
              conditions: updated,
              vcs: vcsStatus ?? undefined,
              contract: contractStatus,
            })
            return nextRetryAt
          }
          transientSubmitFailures.delete(runKey)
        }
        transientSubmitFailures.delete(runKey)
        const failedReason = error instanceof ProviderAuthorizationError ? error.reason : 'SubmitFailed'
        const withAuthCondition =
          error instanceof ProviderAuthorizationError
            ? upsertCondition(baseConditions, {
                type: 'ProviderAuthorization',
                status: 'False',
                reason: error.reason,
                message,
              })
            : baseConditions
        const updated = upsertCondition(withAuthCondition, {
          type: 'Failed',
          status: 'True',
          reason: failedReason,
          message,
        })
        logSubmitFailed(failedReason, message)
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: 'Failed',
          finishedAt: nowIso(),
          conditions: updated,
          vcs: vcsStatus ?? undefined,
          contract: contractStatus,
        })
        return
      }
      transientSubmitFailures.delete(submitRetryKey(namespace, agentRun))
      // A rejected status write does not undo the start. Reconcile the already-created runtime instead.
      logSubmitted(newRuntimeRef)
      const submittedStatus = {
        observedGeneration,
        runtimeRef: newRuntimeRef,
        phase: 'Running',
        startedAt: nowIso(),
        conditions: applySubmittedConditions(conditions),
        vcs: vcsStatus ?? undefined,
        ...(declaredArtifacts.length > 0 ? { artifacts: declaredArtifacts } : {}),
        contract: contractStatus,
        specHash: acceptanceSpecHash,
        ...(systemPromptResolution.systemPromptHash
          ? { systemPromptHash: systemPromptResolution.systemPromptHash }
          : {}),
      }
      if (runtimeType === 'job' && newRuntimeRef.managed !== true) {
        await setStatus(kube, agentRun, submittedStatus)
        return
      }

      // External and managed runtimes cannot be rediscovered from a Kubernetes Job if this status write conflicts.
      // Refresh the latest AgentRun resourceVersion and retry persisting the already-created runtimeRef in place.
      const cancelAbandonedSubmittedRuntime = async (reason: string) => {
        logAgentsControllerWarn('reconcile_submitted_runtime_abandoned', {
          ...logContext,
          decision: 'abandoned',
          reason,
          runtimeRefType: asString(newRuntimeRef.type) ?? 'unknown',
          runtimeRefName: asString(newRuntimeRef.name) ?? '',
          durationMs: Date.now() - reconcileStartedAt,
        })
        try {
          if (newRuntimeRef.managed === true && cancelManagedRun) {
            await cancelManagedRun({
              agentRun,
              runtimeRef: newRuntimeRef,
              namespace,
              reasonCode: 'runtime_abandoned',
            })
          } else {
            await cancelRuntime({
              runtimeRef: newRuntimeRef,
              namespace,
              kube,
              getTemporalClient: getTemporalClient as () => Promise<TemporalCancelClient>,
            })
          }
        } catch (cancelError) {
          console.warn('[agents] failed to cancel abandoned submitted runtime after status conflict', cancelError)
        }
      }

      const initialUid = asString(metadata.uid)
      let targetRun = agentRun
      let targetStatus = submittedStatus
      for (let attempt = 0; attempt <= MAX_SUBMIT_STATUS_CONFLICT_RETRIES; attempt += 1) {
        try {
          await setStatus(kube, targetRun, targetStatus)
          return
        } catch (error) {
          if (!isKubeConflict(error)) throw error
          if (attempt >= MAX_SUBMIT_STATUS_CONFLICT_RETRIES) {
            logAgentsControllerWarn('reconcile_submitted_status_conflict_exhausted', {
              ...logContext,
              decision: 'status_conflict_exhausted',
              attempts: attempt + 1,
              runtimeRefType: asString(newRuntimeRef.type) ?? 'unknown',
              runtimeRefName: asString(newRuntimeRef.name) ?? '',
              durationMs: Date.now() - reconcileStartedAt,
            })
            throw new Error(
              `failed to persist submitted ${runtimeType} runtime status for AgentRun ${namespace}/${name} after ${attempt + 1} conflict attempts`,
              { cause: error },
            )
          }
          const refreshed = await kube.get(RESOURCE_MAP.AgentRun, name, namespace)
          if (!refreshed) {
            await cancelAbandonedSubmittedRuntime('AgentRunDeleted')
            return
          }
          const refreshedMetadata = asRecord(refreshed.metadata) ?? {}
          const refreshedUid = asString(refreshedMetadata.uid)
          if (initialUid && refreshedUid && refreshedUid !== initialUid) {
            await cancelAbandonedSubmittedRuntime('AgentRunReplaced')
            return
          }
          const refreshedStatus = asRecord(refreshed.status) ?? {}
          const refreshedPhase = asString(refreshedStatus.phase) ?? 'Pending'
          if (
            Boolean(refreshedMetadata.deletionTimestamp) ||
            isAgentRunTemplate(refreshedMetadata) ||
            isAgentRunTerminalPhase(refreshedPhase)
          ) {
            await cancelAbandonedSubmittedRuntime(
              refreshedMetadata.deletionTimestamp
                ? 'AgentRunDeleting'
                : isAgentRunTemplate(refreshedMetadata)
                  ? 'AgentRunTemplate'
                  : `AgentRun${refreshedPhase}`,
            )
            return
          }
          const refreshedRuntimeRef = parseRuntimeRef(refreshedStatus.runtimeRef)
          if (refreshedRuntimeRef) {
            if (!isSameRuntimeRef(refreshedRuntimeRef, newRuntimeRef)) {
              await cancelAbandonedSubmittedRuntime('RuntimeRefConflict')
            }
            return
          }
          const refreshedGeneration = refreshedMetadata.generation ?? observedGeneration
          const immutableSpecDrifted = hashAgentRunImmutableSpec(refreshed) !== acceptanceSpecHash
          targetRun = refreshed
          targetStatus = {
            ...submittedStatus,
            observedGeneration: immutableSpecDrifted ? observedGeneration : refreshedGeneration,
            conditions: applySubmittedConditions(buildConditions(refreshed)),
          }
        }
      }
      return
    }

    const isManagedReconcilable = runtimeRef?.managed === true && phase === DURABLE_NEEDS_RECONCILIATION_PHASE
    if (phase !== 'Running' && !isQueuedRun(agentRun) && !isManagedReconcilable) return

    if (isWorkflowRun && (phase === 'Running' || runtimeRef?.type === 'workflow')) {
      await reconcileWorkflowRun(kube, agentRun, namespace, memories)
      return
    }

    if (!runtimeRef) return

    if (runtimeRef.type === 'job') {
      if (runtimeRef.managed === true) {
        if (!observeManagedRun) return
        let managedState: ManagedWorkflowState | null
        try {
          managedState = await observeManagedRun({ agentRun, runtimeRef, namespace })
        } catch (error) {
          logAgentsControllerWarn('durable_managed_observe_failed', {
            ...logContext,
            error: error instanceof Error ? error.message : String(error),
          })
          return
        }
        if (!managedState) return
        const nextRuntimeRef: RuntimeRef = {
          ...runtimeRef,
          attemptGeneration: managedState.attemptGeneration,
          ...(managedState.finalOutputRef ? { resumeResultRef: managedState.finalOutputRef.refId } : {}),
          ...(managedState.finalOutputRef ? { resumeResultDigest: managedState.finalOutputRef.sha256 } : {}),
        }
        if (managedState.phase === 'Succeeded') {
          const updated = upsertCondition(
            upsertCondition(conditions, {
              type: 'Succeeded',
              status: 'True',
              reason: 'Completed',
              message: 'Managed durable execution completed',
            }),
            { type: 'WaitingApproval', status: 'False', reason: 'Completed', message: '' },
          )
          logTerminalOutcome('Succeeded', 'Completed', 'Managed durable execution completed')
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: 'Succeeded',
            startedAt: asString(status.startedAt) ?? undefined,
            finishedAt: nowIso(),
            runtimeRef: nextRuntimeRef,
            conditions: updated,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(storedSpecHash ? { specHash: storedSpecHash } : {}),
          })
          return
        }
        if (managedState.phase === 'Stopped') {
          if (managedState.terminalReasonCode === 'run_superseded') {
            return
          }
          const terminalPhase = managedState.terminalReasonCode === 'run_deleting' ? 'Cancelled' : 'Failed'
          const reason = managedState.terminalReasonCode ?? 'Stopped'
          const message = `Managed durable execution stopped: ${reason}`
          const updated = upsertCondition(conditions, {
            type: terminalPhase,
            status: 'True',
            reason,
            message,
          })
          logTerminalOutcome(terminalPhase, reason, message)
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: terminalPhase,
            reason,
            message,
            startedAt: asString(status.startedAt) ?? undefined,
            finishedAt: nowIso(),
            runtimeRef: nextRuntimeRef,
            conditions: updated,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(storedSpecHash ? { specHash: storedSpecHash } : {}),
          })
          return
        }
        if (managedState.phase === 'Failed' || managedState.phase === 'Cancelled') {
          const terminalPhase = managedState.phase
          const reason =
            managedState.terminalReasonCode ?? (terminalPhase === 'Cancelled' ? 'Cancelled' : 'ManagedFailed')
          const message = `Managed durable execution ${terminalPhase.toLowerCase()}: ${reason}`
          const updated = upsertCondition(conditions, {
            type: terminalPhase,
            status: 'True',
            reason,
            message,
          })
          logTerminalOutcome(terminalPhase, reason, message)
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: terminalPhase,
            reason,
            message,
            startedAt: asString(status.startedAt) ?? undefined,
            finishedAt: nowIso(),
            runtimeRef: nextRuntimeRef,
            conditions: updated,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(storedSpecHash ? { specHash: storedSpecHash } : {}),
          })
          return
        }
        if (managedState.phase === 'NeedsReconciliation') {
          const reason = managedState.terminalReasonCode ?? 'UnknownWriteOutcome'
          const message = managedState.unknownOutcome
            ? `Managed durable operation ${managedState.unknownOutcome.operationId} (${managedState.unknownOutcome.toolName}) requires reconciliation: ${reason}`
            : `Managed durable execution requires reconciliation: ${reason}`
          let updated = upsertCondition(conditions, {
            type: DURABLE_NEEDS_RECONCILIATION_PHASE,
            status: 'True',
            reason,
            message,
          })
          updated = upsertCondition(updated, { type: 'InProgress', status: 'False', reason, message })
          updated = upsertCondition(updated, { type: 'Ready', status: 'False', reason, message })
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: DURABLE_NEEDS_RECONCILIATION_PHASE,
            reason,
            message,
            startedAt: asString(status.startedAt) ?? undefined,
            runtimeRef: nextRuntimeRef,
            conditions: updated,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(storedSpecHash ? { specHash: storedSpecHash } : {}),
          })
          return
        }
        let updated = conditions
        if (managedState.phase === 'WaitingApproval') {
          updated = upsertCondition(updated, {
            type: 'WaitingApproval',
            status: 'True',
            reason: managedState.pendingApproval?.toolName ?? 'ApprovalRequired',
            message: managedState.pendingApproval
              ? `Awaiting approval ${managedState.pendingApproval.approvalId} for tool ${managedState.pendingApproval.toolName}`
              : 'Awaiting operator approval',
          })
        } else {
          updated = upsertCondition(updated, { type: 'WaitingApproval', status: 'False', reason: 'None', message: '' })
        }
        if (managedState.phase === 'Paused') {
          updated = upsertCondition(updated, {
            type: 'Paused',
            status: 'True',
            reason: managedState.terminalReasonCode ?? 'Paused',
            message: 'Managed durable execution paused',
          })
        } else {
          updated = upsertCondition(updated, { type: 'Paused', status: 'False', reason: 'Running', message: '' })
        }
        if (phase === DURABLE_NEEDS_RECONCILIATION_PHASE) {
          updated = upsertCondition(updated, {
            type: DURABLE_NEEDS_RECONCILIATION_PHASE,
            status: 'False',
            reason: 'Resolved',
            message: '',
          })
          updated = upsertCondition(updated, { type: 'InProgress', status: 'True', reason: 'Running', message: '' })
        }
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: 'Running',
          reason: undefined,
          message: undefined,
          startedAt: asString(status.startedAt) ?? nowIso(),
          runtimeRef: nextRuntimeRef,
          conditions: updated,
          vcs: asRecord(status.vcs) ?? undefined,
          ...(storedSpecHash ? { specHash: storedSpecHash } : {}),
        })
        return
      }

      const isDurableRestate = isStandaloneRestateRun(agentRun)
      const commitDurableNeedsReconciliation = async (reason: string, message: string) => {
        let updated = upsertCondition(conditions, {
          type: DURABLE_NEEDS_RECONCILIATION_PHASE,
          status: 'True',
          reason,
          message,
        })
        updated = upsertCondition(updated, { type: 'Recovering', status: 'False', reason: 'Stopped', message: '' })
        updated = upsertCondition(updated, {
          type: 'RecoveryPending',
          status: 'False',
          reason: 'Stopped',
          message: '',
        })
        updated = upsertCondition(updated, { type: 'InProgress', status: 'False', reason, message })
        updated = upsertCondition(updated, { type: 'Ready', status: 'False', reason, message })
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: DURABLE_NEEDS_RECONCILIATION_PHASE,
          reason,
          message,
          startedAt: asString(status.startedAt) ?? undefined,
          runtimeRef: {
            ...runtimeRef,
            ...(runtimeRef.recovery != null ? { recovery: null } : {}),
          },
          conditions: updated,
          vcs: asRecord(status.vcs) ?? undefined,
          ...(storedSpecHash ? { specHash: storedSpecHash } : {}),
        })
      }

      if (isDurableRestate && runtimeRef.recovery != null) {
        const pendingRecovery: DurablePendingRecovery | null = parseDurablePendingRecovery(runtimeRef.recovery)
        const currentAttemptGeneration =
          runtimeRef.attemptGeneration === undefined ? 1 : parseAttemptGeneration(runtimeRef.attemptGeneration)
        const currentSpecHash = hashAgentRunImmutableSpec(agentRun)
        if (
          !pendingRecovery ||
          currentAttemptGeneration === null ||
          pendingRecovery.fromAttemptGeneration !== currentAttemptGeneration ||
          pendingRecovery.targetAttemptGeneration !== currentAttemptGeneration + 1 ||
          pendingRecovery.workspaceUid !== asString(runtimeRef.workspaceUid) ||
          pendingRecovery.restateInvocationId !== asString(runtimeRef.restateInvocationId) ||
          pendingRecovery.inputDigest !== currentSpecHash ||
          (storedSpecHash && storedSpecHash !== currentSpecHash)
        ) {
          await commitDurableNeedsReconciliation(
            'CheckpointInputConflict',
            'Authorized durable recovery handoff does not match current AgentRun identity, workspace, or specHash',
          )
          return
        }

        const targetJobName = makeName(name, durableAttemptJobSuffix(pendingRecovery.targetAttemptGeneration))
        const existingReplacement = await kube.get('job', targetJobName, namespace)
        let replacementRef: RuntimeRef | null = null
        if (existingReplacement) {
          const existingRef = durableJobReference(existingReplacement)
          const existingSpecHash = getJobAcceptanceSpecHash(existingReplacement)
          if (
            !isJobOwnedByAgentRun(existingReplacement, agentRun) ||
            existingRef.restateInvocationId !== pendingRecovery.restateInvocationId ||
            existingRef.workspaceUid !== pendingRecovery.workspaceUid ||
            existingRef.attemptGeneration !== pendingRecovery.targetAttemptGeneration ||
            existingRef.operationId !== pendingRecovery.operationId ||
            existingRef.resumeCheckpointId !== pendingRecovery.checkpointId ||
            existingRef.resumeResultRef !== pendingRecovery.resultRef ||
            existingRef.resumeResultDigest !== pendingRecovery.resultDigest ||
            existingSpecHash !== currentSpecHash
          ) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              `Existing replacement job ${targetJobName} does not match authorized durable recovery bindings`,
            )
            return
          }
          replacementRef = buildRuntimeRef('job', targetJobName, namespace, {
            uid: asString(readNested(existingReplacement, ['metadata', 'uid'])),
            ...existingRef,
            inputDigest: currentSpecHash,
          })
        } else {
          const loadedAgent = agentName ? await kube.get(RESOURCE_MAP.Agent, agentName, namespace) : null
          const loadedProviderName = asString(readNested(loadedAgent, ['spec', 'providerRef', 'name'])) ?? null
          const loadedProvider = loadedProviderName
            ? await kube.get(RESOURCE_MAP.AgentProvider, loadedProviderName, namespace)
            : null
          if (!loadedAgent || !loadedProvider) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              `agent ${agentName ?? 'unknown'} or provider ${loadedProviderName ?? 'unknown'} not found for durable recovery`,
            )
            return
          }
          const providerBlock = resolveProviderReadinessBlock(loadedProvider)
          if (providerBlock) {
            const terminalConditions = upsertCondition(
              upsertCondition(conditions, {
                type: 'Failed',
                status: 'True',
                reason: providerBlock.reason,
                message: providerBlock.message,
              }),
              { type: 'Recovering', status: 'False', reason: 'Stopped', message: '' },
            )
            logTerminalOutcome('Failed', providerBlock.reason, providerBlock.message)
            await setStatus(kube, agentRun, {
              observedGeneration,
              phase: 'Failed',
              reason: providerBlock.reason,
              message: providerBlock.message,
              finishedAt: nowIso(),
              runtimeRef: { ...runtimeRef, recovery: null },
              conditions: terminalConditions,
              vcs: asRecord(status.vcs) ?? undefined,
              specHash: currentSpecHash,
            })
            return
          }

          const recoveryWorkloadImage = resolveJobImage(workload, loadedProvider)
          if (!recoveryWorkloadImage) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              'workload image could not be resolved for durable recovery attempt',
            )
            return
          }
          const imagePolicy = validateImagePolicy([{ image: recoveryWorkloadImage, context: 'job runtime' }])
          if (!imagePolicy.ok) {
            await commitDurableNeedsReconciliation('CheckpointInputConflict', imagePolicy.message)
            return
          }

          const security = asRecord(readNested(loadedAgent, ['spec', 'security'])) ?? {}
          const allowedSecrets = parseStringList(security.allowedSecrets)
          const allowedServiceAccounts = parseStringList(security.allowedServiceAccounts)
          const runSecrets = parseStringList(spec.secrets)
          const authSecret = providerUsesControllerAuthSecret(loadedProvider) ? resolveAuthSecretConfig() : null
          if (allowedSecrets.length > 0 && runSecrets.some((secret) => !allowedSecrets.includes(secret))) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              'spec.secrets contains disallowed entries during durable recovery',
            )
            return
          }
          if (allowedServiceAccounts.length > 0) {
            const effectiveServiceAccount = resolveRunnerServiceAccount(runtimeConfig, loadedProvider) || 'default'
            if (!allowedServiceAccounts.includes(effectiveServiceAccount)) {
              await commitDurableNeedsReconciliation(
                'CheckpointInputConflict',
                `serviceAccount ${effectiveServiceAccount} is not allowlisted for durable recovery`,
              )
              return
            }
          }

          const inlineImpl = resolveImplementation(agentRun)
          let implResource = inlineImpl
          if (!implResource) {
            const implRefName = asString(readNested(spec, ['implementationSpecRef', 'name']))
            if (implRefName) {
              const impl = await kube.get(RESOURCE_MAP.ImplementationSpec, implRefName, namespace)
              implResource = referencedImplementation(impl)
            }
          }
          if (!implResource) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              'implementationSpecRef or implementation.inline is missing for durable recovery',
            )
            return
          }

          const allowedSourceProviders = extractAllowedImplementationSourceProviders(asRecord(loadedAgent.spec) ?? {})
          if (allowedSourceProviders.length > 0) {
            const sourceProvider = extractImplementationSourceProvider(implResource)
            if (!sourceProvider || !allowedSourceProviders.includes(sourceProvider)) {
              await commitDurableNeedsReconciliation(
                'CheckpointInputConflict',
                `implementation source provider ${sourceProvider ?? '<missing>'} is not allowlisted for durable recovery`,
              )
              return
            }
          }

          const parameters = resolveParameters(agentRun)
          const contractCheck = validateImplementationContract(implResource, parameters)
          if (!contractCheck.ok) {
            await commitDurableNeedsReconciliation('CheckpointInputConflict', contractCheck.message)
            return
          }

          const memory = resolveMemory(agentRun, loadedAgent, memories)
          const runMemoryRef = asString(readNested(spec, ['memoryRef', 'name']))
          const agentMemoryRef = asString(readNested(loadedAgent, ['spec', 'memoryRef', 'name']))
          if ((runMemoryRef || agentMemoryRef) && !memory) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              `memory ${runMemoryRef || agentMemoryRef || 'unknown'} not found for durable recovery`,
            )
            return
          }
          const memorySecretName = asString(readNested(memory, ['spec', 'connection', 'secretRef', 'name']))
          const providerSecretNames = extractProviderSecretEnvNames(loadedProvider)
          const blockedSecrets = collectBlockedSecrets([
            ...runSecrets,
            ...providerSecretNames,
            ...(memorySecretName ? [memorySecretName] : []),
            ...(authSecret ? [authSecret.name] : []),
          ])
          if (blockedSecrets.length > 0) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              `secrets blocked by controller policy during durable recovery: ${blockedSecrets.join(', ')}`,
            )
            return
          }
          const authSecretPolicy = validateAuthSecretPolicy(allowedSecrets, authSecret)
          if (!authSecretPolicy.ok) {
            await commitDurableNeedsReconciliation('CheckpointInputConflict', authSecretPolicy.message)
            return
          }
          const providerSecretEnvPolicy = validateProviderSecretEnvPolicy(allowedSecrets, providerSecretNames)
          if (!providerSecretEnvPolicy.ok) {
            await commitDurableNeedsReconciliation('CheckpointInputConflict', providerSecretEnvPolicy.message)
            return
          }
          if (memorySecretName) {
            if (
              (allowedSecrets.length > 0 && !allowedSecrets.includes(memorySecretName)) ||
              (runSecrets.length > 0 && !runSecrets.includes(memorySecretName))
            ) {
              await commitDurableNeedsReconciliation(
                'CheckpointInputConflict',
                `memory secret ${memorySecretName} is not allowlisted for durable recovery`,
              )
              return
            }
          }

          const systemPromptResolution = await resolveSystemPrompt({
            kube,
            namespace,
            agentRun,
            agent: loadedAgent,
            runSecrets,
            allowedSecrets,
          })
          if (!systemPromptResolution.ok) {
            await commitDurableNeedsReconciliation('CheckpointInputConflict', systemPromptResolution.message)
            return
          }
          const recordedPromptHash = asString(status.systemPromptHash)
          if (recordedPromptHash && systemPromptResolution.systemPromptHash !== recordedPromptHash) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              'System prompt hash drifted before durable recovery replacement could be created',
            )
            return
          }

          const vcsResolution = await resolveVcsContext({
            kube,
            namespace,
            agentRun,
            agent: loadedAgent,
            implementation: implResource,
            parameters,
            allowedSecrets,
            runs,
          })
          if (!vcsResolution.ok) {
            await commitDurableNeedsReconciliation(
              'CheckpointInputConflict',
              vcsResolution.message ?? 'vcs provider unavailable for durable recovery',
            )
            return
          }
          const resolvedParameters = applyVcsMetadataToParameters(parameters, vcsResolution.context ?? null)

          try {
            replacementRef = await submitJobRun(
              kube,
              agentRun,
              loadedAgent,
              loadedProvider,
              implResource,
              memory,
              namespace,
              recoveryWorkloadImage,
              'job',
              {
                vcs: vcsResolution,
                runtimeConfig,
                parameters: resolvedParameters,
                systemPrompt: systemPromptResolution.systemPrompt,
                systemPromptHash: systemPromptResolution.systemPromptHash,
                systemPromptRef: systemPromptResolution.systemPromptRef,
                specHash: currentSpecHash,
                durableAttempt: {
                  attemptGeneration: pendingRecovery.targetAttemptGeneration,
                  operationId: pendingRecovery.operationId,
                  inputDigest: pendingRecovery.inputDigest,
                  restateInvocationId: pendingRecovery.restateInvocationId,
                  resumeCheckpoint: {
                    checkpointId: pendingRecovery.checkpointId,
                    resultRef: pendingRecovery.resultRef,
                    resultDigest: pendingRecovery.resultDigest,
                  },
                },
              },
            )
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (
              isWorkspaceClaimBindingPendingError(error) ||
              (error instanceof ProviderAuthorizationError && error.status === 503)
            ) {
              return Date.now() + 5_000
            }
            if (error instanceof ProviderAuthorizationError) {
              let deniedConditions = upsertCondition(conditions, {
                type: 'ProviderAuthorization',
                status: 'False',
                reason: error.reason,
                message,
              })
              deniedConditions = upsertCondition(deniedConditions, {
                type: 'Recovering',
                status: 'False',
                reason: error.reason,
                message,
              })
              deniedConditions = upsertCondition(deniedConditions, {
                type: 'Failed',
                status: 'True',
                reason: error.reason,
                message,
              })
              await setStatus(kube, agentRun, {
                observedGeneration,
                runtimeRef: { ...runtimeRef, recovery: null },
                phase: 'Failed',
                startedAt: status.startedAt,
                finishedAt: nowIso(),
                conditions: deniedConditions,
                vcs: asRecord(status.vcs) ?? undefined,
                ...(storedSpecHash ? { specHash: storedSpecHash } : {}),
              })
              return
            }
            const reason = /workspace pvc/i.test(message) ? 'WorkspaceBindingBroken' : 'CheckpointInputConflict'
            await commitDurableNeedsReconciliation(reason, message)
            return
          }
        }

        const nextRuntimeRef: RuntimeRef = {
          ...replacementRef,
          attemptGeneration: pendingRecovery.targetAttemptGeneration,
          operationId: pendingRecovery.operationId,
          inputDigest: pendingRecovery.inputDigest,
          resumeCheckpointId: pendingRecovery.checkpointId,
          resumeResultRef: pendingRecovery.resultRef,
          resumeResultDigest: pendingRecovery.resultDigest,
          recoveryAttempts: pendingRecovery.targetAttemptGeneration - 1,
          recovery: null,
          ...(runtimeRef.jobObservedAt != null ? { jobObservedAt: null } : {}),
        }
        let updated = upsertCondition(conditions, {
          type: 'Recovering',
          status: 'False',
          reason: 'ReplacementCreated',
          message: `Created replacement attempt ${pendingRecovery.targetAttemptGeneration} job ${asString(replacementRef.name) ?? targetJobName}`,
        })
        updated = upsertCondition(updated, {
          type: 'RecoveryPending',
          status: 'False',
          reason: 'ReplacementCreated',
          message: '',
        })
        updated = upsertCondition(updated, { type: 'InProgress', status: 'True', reason: 'Running', message: '' })
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: 'Running',
          reason: undefined,
          message: undefined,
          startedAt: asString(status.startedAt) ?? nowIso(),
          runtimeRef: nextRuntimeRef,
          conditions: updated,
          vcs: asRecord(status.vcs) ?? undefined,
          specHash: currentSpecHash,
        })
        return
      }

      const jobName = asString(runtimeRef.name) ?? ''
      const jobNamespace = asString(runtimeRef.namespace) ?? namespace
      const existingJob = recoveredJob ?? (await kube.get('job', jobName, jobNamespace))
      const expectedJobUid = asString(runtimeRef.uid)
      const job = expectedJobUid && readNested(existingJob, ['metadata', 'uid']) !== expectedJobUid ? null : existingJob
      const jobObservedAt = asString(runtimeRef.jobObservedAt)
      const runDurableExecutionFallback = async (reason: string): Promise<number | void> => {
        if (!reconcileDurableExecution) return
        try {
          const outcome = await reconcileDurableExecution(kube, agentRun, runtimeRef)
          if (typeof outcome === 'number' && outcome <= 5_000) {
            return Date.now() + outcome
          }
        } catch (error) {
          if (isKubeConflict(error)) throw error
          logAgentsControllerWarn('durable_execution_fallback_failed', {
            ...logContext,
            reason,
            error: error instanceof Error ? error.message : String(error),
          })
          return Date.now() + 5_000
        }
      }
      const reconcileStandaloneDurableRecoveryPending = async (input: {
        baseConditions: Condition[]
        reason: string
        message: string
        startedAt: string | undefined
        nextRuntimeRef: RuntimeRef
        adoptedSpecHash: string | undefined
      }): Promise<number | void> => {
        const existingRecoveryPending = conditions.find(
          (condition) => condition.type === 'RecoveryPending' && condition.status === 'True',
        )
        const needStatusUpdate =
          !existingRecoveryPending ||
          existingRecoveryPending.reason !== input.reason ||
          !jobObservedAt ||
          (!storedSpecHash && Boolean(input.adoptedSpecHash))
        const nowMs = parseTimestampMs(nowIso()) ?? Date.now()
        const recoveryFallbackMs = resolveDurableRecoveryFallbackMs()
        if (needStatusUpdate) {
          const pendingConditions = upsertCondition(
            input.baseConditions,
            {
              type: 'RecoveryPending',
              status: 'True',
              reason: input.reason,
              message: `${input.message}; awaiting durable recovery orchestration`,
            },
            nowIso,
          )
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: 'Running',
            startedAt: input.startedAt,
            runtimeRef: input.nextRuntimeRef,
            conditions: pendingConditions,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(input.adoptedSpecHash ? { specHash: input.adoptedSpecHash } : {}),
          })
          if (!reconcileDurableExecution) return
          const pendingSinceMs = parseTimestampMs(existingRecoveryPending?.lastTransitionTime) ?? nowMs
          const remainingMs = Math.max(0, pendingSinceMs + recoveryFallbackMs - nowMs)
          return Date.now() + Math.max(1, remainingMs)
        }
        if (!reconcileDurableExecution) return
        const pendingSinceMs = parseTimestampMs(existingRecoveryPending.lastTransitionTime) ?? nowMs
        const remainingMs = pendingSinceMs + recoveryFallbackMs - nowMs
        if (remainingMs > 0) return Date.now() + remainingMs
        return runDurableExecutionFallback(input.reason)
      }
      if (!job) {
        if (jobObservedAt || phase !== 'Running') {
          const message = `job ${jobName || 'unknown'} not found`
          const warningConditions = upsertCondition(conditions, {
            type: 'Warning',
            status: 'True',
            reason: 'JobMissing',
            message,
          })
          const storedRunnerStatus = parseRunnerTerminalStatus(status.runner)
          if (storedRunnerStatus) {
            const runnerOutcome = runnerStatusToTerminalOutcome(storedRunnerStatus)
            const terminalMessage = runnerOutcome.message ?? message
            const terminalConditions = await attachDeliveryVerificationCondition(
              agentRun,
              upsertCondition(warningConditions, {
                type: runnerOutcome.conditionType,
                status: 'True',
                reason: runnerOutcome.reason,
                message: runnerOutcome.message,
              }),
              runnerOutcome.phase,
            )
            const runnerArtifacts = runnerStatusOutputArtifacts(storedRunnerStatus)
            logTerminalOutcome(runnerOutcome.phase, runnerOutcome.reason, terminalMessage)
            await setStatus(kube, agentRun, {
              observedGeneration,
              phase: runnerOutcome.phase,
              reason: runnerOutcome.phase === 'Succeeded' ? undefined : runnerOutcome.reason,
              message: runnerOutcome.phase === 'Succeeded' ? undefined : terminalMessage,
              startedAt: storedRunnerStatus.startedAt ?? asString(status.startedAt) ?? undefined,
              finishedAt: storedRunnerStatus.finishedAt ?? asString(status.finishedAt) ?? nowIso(),
              runtimeRef,
              conditions: terminalConditions,
              vcs: asRecord(status.vcs) ?? undefined,
              runner: runnerStatusForAgentRunStatus(storedRunnerStatus),
              ...(runnerArtifacts.length > 0
                ? { artifacts: mergeAgentRunArtifacts(status.artifacts, runnerArtifacts) }
                : {}),
            })
            return
          }
          if (isDurableRestate) {
            return reconcileStandaloneDurableRecoveryPending({
              baseConditions: warningConditions,
              reason: 'JobMissing',
              message,
              startedAt: asString(status.startedAt) ?? undefined,
              nextRuntimeRef: runtimeRef,
              adoptedSpecHash: storedSpecHash ?? undefined,
            })
          }
          logAgentsControllerWarn('reconcile_runtime_orphaned', {
            ...logContext,
            decision: 'runtime_orphaned',
            reason: 'JobMissing',
            message,
            durationMs: Date.now() - reconcileStartedAt,
          })
          const terminalMessage = `${message}; runner status not preserved in AgentRun status`
          const terminalConditions = upsertCondition(warningConditions, {
            type: 'Failed',
            status: 'True',
            reason: 'JobMissing',
            message: terminalMessage,
          })
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: 'Failed',
            reason: 'JobMissing',
            message: terminalMessage,
            finishedAt: nowIso(),
            runtimeRef,
            conditions: terminalConditions,
            vcs: asRecord(status.vcs) ?? undefined,
          })
          return
        }
        return
      }
      const adoptedSpecHash =
        storedSpecHash ??
        getJobAcceptanceSpecHash(job) ??
        (recoveredJob ? hashAgentRunImmutableSpec(agentRun) : undefined)
      const jobStatus = asRecord(job.status) ?? {}
      const succeeded = Number(jobStatus.succeeded ?? 0)
      if (succeeded > 0 || isJobComplete(job)) {
        const runnerStatus = jobName ? (await observeJobRunner(kube, jobNamespace, jobName, 'Complete')).status : null
        const runnerOutcome = runnerStatus ? runnerStatusToTerminalOutcome(runnerStatus) : null
        const terminalPhase = runnerOutcome?.phase ?? 'Succeeded'
        const terminalReason = runnerOutcome?.reason ?? 'Completed'
        const terminalMessage = runnerOutcome?.message
        const updated = await attachDeliveryVerificationCondition(
          agentRun,
          upsertCondition(conditions, {
            type: runnerOutcome?.conditionType ?? 'Succeeded',
            status: 'True',
            reason: terminalReason,
            message: terminalMessage,
          }),
          terminalPhase,
        )
        logTerminalOutcome(
          terminalPhase,
          terminalReason,
          terminalMessage ?? `job ${asString(runtimeRef.name) ?? 'unknown'} completed`,
        )
        const runnerArtifacts = runnerStatus ? runnerStatusOutputArtifacts(runnerStatus) : []
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: terminalPhase,
          reason: terminalPhase === 'Succeeded' ? undefined : terminalReason,
          message: terminalPhase === 'Succeeded' ? undefined : terminalMessage,
          startedAt: asString(jobStatus.startTime) ?? asString(status.startedAt) ?? undefined,
          finishedAt: asString(jobStatus.completionTime) ?? nowIso(),
          runtimeRef,
          conditions: updated,
          vcs: asRecord(status.vcs) ?? undefined,
          ...(adoptedSpecHash ? { specHash: adoptedSpecHash } : {}),
          ...(runnerStatus ? { runner: runnerStatusForAgentRunStatus(runnerStatus) } : {}),
          ...(runnerArtifacts.length > 0
            ? { artifacts: mergeAgentRunArtifacts(status.artifacts, runnerArtifacts) }
            : {}),
        })
        await applyJobTtlAfterStatus(kube, job, jobNamespace, runtimeConfig)
      } else if (isJobFailed(job) || (await isJobTerminallyFailed(kube, jobNamespace, job))) {
        if (isDurableRestate) {
          const classification = await classifyDurableAttemptFailure(
            kube,
            jobNamespace,
            jobName,
            job,
            parseRunnerTerminalStatus(status.runner),
          )
          if (classification.kind === 'infrastructure_loss') {
            return reconcileStandaloneDurableRecoveryPending({
              baseConditions: conditions,
              reason: classification.reason,
              message: classification.message,
              startedAt: asString(status.startedAt) ?? asString(jobStatus.startTime) ?? undefined,
              nextRuntimeRef: {
                ...runtimeRef,
                jobObservedAt: jobObservedAt ?? nowIso(),
              },
              adoptedSpecHash,
            })
          }
          if (classification.kind === 'needs_reconciliation') {
            const runnerStatus = classification.runnerStatus
            const runnerArtifacts = runnerStatusOutputArtifacts(runnerStatus)
            let updated = upsertCondition(conditions, {
              type: DURABLE_NEEDS_RECONCILIATION_PHASE,
              status: 'True',
              reason: classification.reason,
              message: classification.message,
            })
            updated = upsertCondition(updated, {
              type: 'InProgress',
              status: 'False',
              reason: classification.reason,
              message: classification.message,
            })
            updated = upsertCondition(updated, {
              type: 'Ready',
              status: 'False',
              reason: classification.reason,
              message: classification.message,
            })
            await setStatus(kube, agentRun, {
              observedGeneration,
              phase: DURABLE_NEEDS_RECONCILIATION_PHASE,
              reason: classification.reason,
              message: classification.message,
              runtimeRef,
              conditions: updated,
              vcs: asRecord(status.vcs) ?? undefined,
              ...(adoptedSpecHash ? { specHash: adoptedSpecHash } : {}),
              runner: runnerStatusForAgentRunStatus(runnerStatus),
              ...(runnerArtifacts.length > 0
                ? { artifacts: mergeAgentRunArtifacts(status.artifacts, runnerArtifacts) }
                : {}),
            })
            return
          }
          const runnerStatus = classification.runnerStatus
          const runnerArtifacts = runnerStatus ? runnerStatusOutputArtifacts(runnerStatus) : []
          const updated = upsertCondition(conditions, {
            type: classification.conditionType,
            status: 'True',
            reason: classification.reason,
            message: classification.message,
          })
          logTerminalOutcome(classification.phase, classification.reason, classification.message)
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: classification.phase,
            reason: classification.phase === 'Succeeded' ? undefined : classification.reason,
            message: classification.phase === 'Succeeded' ? undefined : classification.message,
            finishedAt: nowIso(),
            runtimeRef,
            conditions: updated,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(adoptedSpecHash ? { specHash: adoptedSpecHash } : {}),
            ...(runnerStatus ? { runner: runnerStatusForAgentRunStatus(runnerStatus) } : {}),
            ...(runnerArtifacts.length > 0
              ? { artifacts: mergeAgentRunArtifacts(status.artifacts, runnerArtifacts) }
              : {}),
          })
          await applyJobTtlAfterStatus(kube, job, jobNamespace, runtimeConfig)
          return
        }
        const { status: runnerStatus, podFailure } = jobName
          ? await observeJobRunner(kube, jobNamespace, jobName, 'Failed')
          : { status: null, podFailure: null }
        const runnerOutcome =
          runnerStatus && runnerStatus.status !== 'succeeded' ? runnerStatusToTerminalOutcome(runnerStatus) : null
        const failureDetail =
          podFailure ??
          runnerOutcome ??
          (await extractProviderAwareJobFailure(kube, jobNamespace, jobName, job, {
            reason: 'JobFailed',
            message: `job ${asString(runtimeRef.name) ?? 'unknown'} failed`,
          }))
        const terminalMessage = failureDetail.message ?? `job ${asString(runtimeRef.name) ?? 'unknown'} failed`
        const updated = upsertCondition(conditions, {
          type: podFailure ? 'Failed' : (runnerOutcome?.conditionType ?? 'Failed'),
          status: 'True',
          reason: failureDetail.reason,
          message: terminalMessage,
        })
        const terminalPhase = podFailure ? 'Failed' : (runnerOutcome?.phase ?? 'Failed')
        const runnerArtifacts = runnerStatus ? runnerStatusOutputArtifacts(runnerStatus) : []
        logTerminalOutcome(terminalPhase, failureDetail.reason, terminalMessage)
        await setStatus(kube, agentRun, {
          observedGeneration,
          phase: terminalPhase,
          reason: failureDetail.reason,
          message: terminalMessage,
          finishedAt: nowIso(),
          runtimeRef,
          conditions: updated,
          vcs: asRecord(status.vcs) ?? undefined,
          ...(adoptedSpecHash ? { specHash: adoptedSpecHash } : {}),
          ...(runnerStatus ? { runner: runnerStatusForAgentRunStatus(runnerStatus) } : {}),
          ...(runnerArtifacts.length > 0
            ? { artifacts: mergeAgentRunArtifacts(status.artifacts, runnerArtifacts) }
            : {}),
        })
        await applyJobTtlAfterStatus(kube, job, jobNamespace, runtimeConfig)
      } else if (isDurableRestate && Boolean(readNested(job, ['metadata', 'deletionTimestamp']))) {
        return reconcileStandaloneDurableRecoveryPending({
          baseConditions: conditions,
          reason: 'JobDeleted',
          message: `job ${jobName || 'unknown'} is being deleted while AgentRun is active`,
          startedAt: asString(status.startedAt) ?? asString(jobStatus.startTime) ?? undefined,
          nextRuntimeRef: {
            ...runtimeRef,
            jobObservedAt: jobObservedAt ?? nowIso(),
          },
          adoptedSpecHash,
        })
      } else {
        if (phase !== 'Running' && acceptedCondition?.status !== 'True') {
          conditions = upsertCondition(conditions, { type: 'Accepted', status: 'True', reason: 'JobAdopted' })
        }
        const startedAt = asString(status.startedAt) ?? asString(jobStatus.startTime) ?? nowIso()
        const configMapVerification = await verifyJobConfigMaps(kube, job, jobNamespace)
        if (!configMapVerification.ok) {
          const message = `job ${jobName || 'unknown'} is missing mounted ConfigMaps: ${configMapVerification.missing.join(', ')}`
          const updated = upsertCondition(conditions, {
            type: 'Warning',
            status: 'True',
            reason: 'RuntimeConfigMapMissing',
            message,
          })
          logAgentsControllerWarn('reconcile_runtime_config_missing', {
            ...logContext,
            decision: 'runtime_config_missing',
            reason: 'RuntimeConfigMapMissing',
            job: jobName,
            missingConfigMaps: configMapVerification.missing,
            message,
            durationMs: Date.now() - reconcileStartedAt,
          })
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: 'Running',
            startedAt,
            runtimeRef,
            conditions: updated,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(adoptedSpecHash ? { specHash: adoptedSpecHash } : {}),
          })
          return
        }
        let wroteStatus = false
        if (phase !== 'Running' || recoveredJob || !jobObservedAt || (!storedSpecHash && adoptedSpecHash)) {
          await setStatus(kube, agentRun, {
            observedGeneration,
            phase: 'Running',
            reason: undefined,
            message: undefined,
            startedAt,
            runtimeRef: {
              ...runtimeRef,
              jobObservedAt: jobObservedAt ?? nowIso(),
            },
            conditions,
            vcs: asRecord(status.vcs) ?? undefined,
            ...(adoptedSpecHash ? { specHash: adoptedSpecHash } : {}),
          })
          wroteStatus = true
        }
        if (hasJobCondition(job, 'FailureTarget')) {
          return Date.now() + 2_000
        }
        if (
          isDurableRestate &&
          reconcileDurableExecution &&
          readNested(job, ['spec', 'suspend']) === true &&
          !asString(readNested(job, ['metadata', 'annotations', DISPATCHED_BY]))
        ) {
          const nowMs = parseTimestampMs(nowIso()) ?? Date.now()
          const waitSinceMs =
            parseTimestampMs(readNested(job, ['metadata', 'creationTimestamp'])) ??
            parseTimestampMs(jobObservedAt) ??
            nowMs
          const remainingMs = waitSinceMs + resolveDurableDispatchFallbackMs() - nowMs
          if (wroteStatus) {
            return Date.now() + Math.max(1_000, remainingMs)
          }
          if (remainingMs > 0) {
            return Date.now() + remainingMs
          }
          return runDurableExecutionFallback('DurableDispatchFallback')
        }
      }
    }

    if (runtimeRef.type === 'temporal') {
      await reconcileTemporalRun(kube, agentRun, runtimeRef)
    }
  }

  return {
    reconcileAgentRun,
    recordTerminalIdempotency,
  }
}
