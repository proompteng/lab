import { isCelError, run as runCel, type CelInput } from '@bufbuild/cel'
import { Effect } from 'effect'
import { parseDeclaredOutputArtifactsParameter, RUNNER_ARTIFACT_PARAM_KEY } from '../../runner-artifacts'
import { asRecord, asString, readNested } from '../primitives'
import { parseProviderAuthorization } from '../provider-auth/contract'
import { extractAllowedImplementationSourceProviders, extractImplementationSourceProvider } from '../primitives-policy'
import { isWorkspaceClaimBindingPendingError } from '../durable-agent-run/workspace'
import { type createKubernetesClient, RESOURCE_MAP } from '../kube-types'

import { type Condition, upsertCondition } from './conditions'
import { referencedImplementation } from './implementation-contract'
import { parseStringList } from './env-config'
import { hashAgentRunImmutableSpec } from './immutable-spec'
import { makeName, type verifyJobConfigMaps } from './job-runtime'
import { isJobTerminallyFailed } from './job-status'
import { resolveMemory } from './namespace-state'
import {
  extractProviderSecretEnvNames,
  type ImagePolicyCandidate,
  providerUsesControllerAuthSecret,
  validateAuthSecretPolicy,
  validateImagePolicy,
  validateProviderSecretEnvPolicy,
} from './policy'
import { extractProviderAwareJobFailure, isNonRetryableProviderFailure } from './provider-capacity'
import type { RateLimitDecision } from './rate-limits'
import { resolveImplementation, resolveParameters } from './run-utils'
import { buildRuntimeRef, parseRuntimeRef, type RuntimeRef } from './runtime-resources'
import { resolveSystemPrompt } from './system-prompt'
import { collectBlockedSecrets, resolveAuthSecretConfig, resolveVcsContext } from './vcs-context'
import {
  observeJobRunner,
  mergeAgentRunArtifacts,
  runnerStatusOutputArtifacts,
  type RunnerTerminalStatus,
} from './runner-status'
import {
  normalizeWorkflowStatus,
  parseWorkflowSteps,
  resolveWorkflowLoopStatusHistoryLimit,
  setWorkflowPhase,
  setWorkflowStepPhase,
  shouldRetryStep,
  validateWorkflowSteps,
  type WorkflowLoopSpec,
  type WorkflowLoopStatus,
  type WorkflowStepStatus,
  type WorkflowStepSpec,
} from './workflow'
import {
  assertMatchingInputDigest,
  assertWriterFence,
  buildWorkflowStepIdentity,
  buildWorkflowStepJobLabels,
  cancelWorkflowExecution,
  computeWorkflowStepInputDigest,
  deriveWorkflowStepOperationId,
  extractOpaqueResultRefFromRunner,
  validateOpaqueResultRef,
  validateWorkflowExecutionConfig,
  verifyOpaqueResultBody,
  WORKFLOW_ATTEMPT_LABEL,
  WORKFLOW_LOGICAL_OP_ID_LABEL,
  WorkflowExecutionConfigError,
  WorkflowInputDigestConflictError,
  workspaceUidSchema,
  WriterFenceError,
  type OpaqueResultRef,
  type WorkflowDurableExecutionHooks,
  type WorkflowStepCheckpoint,
  type WorkflowStepIdentity,
  type WriterFence,
} from './workflow-checkpoint'
import { logAgentsControllerInfo, logAgentsControllerWarn } from './operational-logging'

type KubeClient = ReturnType<typeof createKubernetesClient>

type WorkflowContractCheck =
  | { ok: true; requiredKeys: string[] }
  | { ok: false; reason: string; message: string; requiredKeys: string[]; missing?: string[] }

export type CompletedWorkflowRunner = {
  runner: RunnerTerminalStatus
  jobStartedAt: string | null
  jobFinishedAt: string | null
}

export type WorkflowReconcilerDependencies = {
  resolveRunnerServiceAccount: (
    runtimeConfig: Record<string, unknown>,
    provider?: Record<string, unknown> | null,
  ) => string | null | undefined
  resolveJobImage: (workload: Record<string, unknown>, provider?: Record<string, unknown> | null) => string | null
  validateImplementationContract: (
    implementation: Record<string, unknown>,
    parameters: Record<string, string>,
  ) => WorkflowContractCheck
  buildContractStatus: (result: WorkflowContractCheck) => Record<string, unknown> | undefined
  buildConditions: (resource: Record<string, unknown>) => Condition[]
  setStatus: (
    kube: KubeClient,
    resource: Record<string, unknown>,
    status: Record<string, unknown>,
    completedRunners?: CompletedWorkflowRunner[],
  ) => Promise<void>
  nowIso: () => string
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
  applyJobTtlAfterStatus: (
    kube: KubeClient,
    job: Record<string, unknown>,
    namespace: string,
    runtimeConfig: Record<string, unknown>,
  ) => Promise<void>
  normalizeLabelValue: (value: string) => string
  verifyJobConfigMaps: typeof verifyJobConfigMaps
  isJobComplete: (job: Record<string, unknown>) => boolean
  isJobFailed: (job: Record<string, unknown>) => boolean
  durableExecution?: WorkflowDurableExecutionHooks
  resolveDurableExecution?: (kube: KubeClient) => WorkflowDurableExecutionHooks | undefined
}

const LOOP_CONTROL_ANNOTATION = 'agents.proompteng.ai/loop-control'

type LoopConditionEvaluationContext = {
  index: number
  maxIterations: number
  phase: 'Succeeded' | 'Failed' | 'Cancelled'
  control: Record<string, unknown>
}

const toCelInput = (value: unknown): CelInput => {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint') {
    return value
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toCelInput(entry))
  }
  if (typeof value === 'object') {
    const output: Record<string, CelInput> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      output[key] = toCelInput(entry)
    }
    return output
  }
  return null
}

const buildLoopConditionBindings = (context: LoopConditionEvaluationContext) => ({
  iteration: {
    index: context.index,
    maxIterations: context.maxIterations,
    last: {
      phase: context.phase,
      control: toCelInput(context.control),
    },
  },
})

const evaluateLoopConditionExpression = (expression: string, context: LoopConditionEvaluationContext) => {
  return Effect.runSync(
    Effect.gen(function* () {
      const result = yield* Effect.try({
        try: () => runCel(expression, buildLoopConditionBindings(context)),
        catch: (error) =>
          new Error(
            `failed to evaluate loop condition expression: ${error instanceof Error ? error.message : String(error)}`,
          ),
      })
      if (isCelError(result)) {
        return yield* Effect.fail(new Error(result.message))
      }
      if (typeof result !== 'boolean') {
        return yield* Effect.fail(new Error(`loop condition expression must evaluate to bool, got ${typeof result}`))
      }
      return { ok: true as const, value: result }
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      ),
    ),
  )
}

const ensureWorkflowLoopStatus = (stepStatus: WorkflowStepStatus, loopSpec: WorkflowLoopSpec): WorkflowLoopStatus => {
  const existing = stepStatus.loop
  if (existing) {
    existing.maxIterations = loopSpec.maxIterations
    if (existing.currentIteration < 1) {
      existing.currentIteration = Math.max(1, existing.completedIterations + 1)
    }
    if (!Array.isArray(existing.iterations)) {
      existing.iterations = []
    }
    existing.retainedIterations = existing.iterations.length
    return existing
  }
  const created: WorkflowLoopStatus = {
    currentIteration: 1,
    completedIterations: 0,
    maxIterations: loopSpec.maxIterations,
    retainedIterations: 0,
    prunedIterations: 0,
    iterations: [],
  }
  stepStatus.loop = created
  return created
}

const compactWorkflowLoopIterations = (loopStatus: WorkflowLoopStatus) => {
  const limit = resolveWorkflowLoopStatusHistoryLimit()
  if (loopStatus.iterations.length <= limit) {
    loopStatus.retainedIterations = loopStatus.iterations.length
    return
  }
  const removed = loopStatus.iterations.length - limit
  const dropped = loopStatus.iterations.slice(0, removed)
  const kept = loopStatus.iterations.slice(removed)
  const latestTerminalDropped = [...dropped]
    .reverse()
    .find((entry) => entry.phase === 'Failed' || entry.phase === 'Cancelled')
  if (latestTerminalDropped && !kept.some((entry) => entry.index === latestTerminalDropped.index)) {
    kept[0] = latestTerminalDropped
    kept.sort((a, b) => a.index - b.index)
  }
  loopStatus.prunedIterations += removed
  loopStatus.iterations = kept
  loopStatus.retainedIterations = kept.length
}

const upsertWorkflowLoopIteration = (
  loopStatus: WorkflowLoopStatus,
  iterationIndex: number,
  update: Partial<WorkflowLoopStatus['iterations'][number]>,
) => {
  const existing = loopStatus.iterations.find((item) => item.index === iterationIndex)
  if (existing) {
    Object.assign(existing, update)
  } else {
    loopStatus.iterations.push({
      index: iterationIndex,
      phase: update.phase ?? 'Pending',
      attempts: update.attempts ?? 0,
      startedAt: update.startedAt,
      finishedAt: update.finishedAt,
      message: update.message,
      jobRef: update.jobRef,
    })
  }
  loopStatus.iterations.sort((a, b) => a.index - b.index)
  compactWorkflowLoopIterations(loopStatus)
}

const parseLoopControlPayload = (job: Record<string, unknown>, loopControlPath: string) => {
  const raw = asString(readNested(job, ['metadata', 'annotations', LOOP_CONTROL_ANNOTATION]))
  if (!raw) {
    return { kind: 'missing' as const }
  }
  return Effect.runSync(
    Effect.gen(function* () {
      const parsed = yield* Effect.try({
        try: () => JSON.parse(raw) as unknown,
        catch: (error) =>
          new Error(`invalid loop control annotation JSON: ${error instanceof Error ? error.message : String(error)}`),
      })
      const control = asRecord(parsed)
      if (!control) {
        return yield* Effect.fail(new Error('loop control annotation must be a JSON object'))
      }
      const hasPathControl = Object.prototype.hasOwnProperty.call(control, loopControlPath)
      if (hasPathControl) {
        const pathControl = asRecord(control[loopControlPath])
        if (!pathControl) {
          return yield* Effect.fail(new Error(`loop control payload at ${loopControlPath} must be a JSON object`))
        }
        return { kind: 'ok' as const, control: pathControl }
      }
      return { kind: 'ok' as const, control }
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          kind: 'invalid' as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      ),
    ),
  )
}

export const createWorkflowReconciler = (deps: WorkflowReconcilerDependencies) => {
  const loadWorkflowDependencies = async (
    kube: KubeClient,
    agentRun: Record<string, unknown>,
    namespace: string,
    memories: Record<string, unknown>[],
    runtimeConfig: Record<string, unknown>,
  ) => {
    const spec = asRecord(agentRun.spec) ?? {}
    const agentName = asString(readNested(spec, ['agentRef', 'name']))
    if (!agentName) {
      return {
        ok: false as const,
        reason: 'MissingAgent',
        message: 'spec.agentRef.name is required',
      }
    }
    const agent = await kube.get(RESOURCE_MAP.Agent, agentName, namespace)
    if (!agent) {
      return {
        ok: false as const,
        reason: 'MissingAgent',
        message: `agent ${agentName} not found`,
      }
    }

    const providerName = asString(readNested(agent, ['spec', 'providerRef', 'name']))
    const provider = providerName ? await kube.get(RESOURCE_MAP.AgentProvider, providerName, namespace) : null
    if (!provider) {
      return {
        ok: false as const,
        reason: 'MissingProvider',
        message: `agent provider ${providerName ?? 'unknown'} not found`,
      }
    }
    try {
      const providerAuth = parseProviderAuthorization(provider, namespace)
      if (providerAuth?.requireJobRuntime) {
        return {
          ok: false as const,
          reason: 'ProviderRuntimeNotAllowed',
          message: `provider ${providerAuth.providerName} requires job runtime and cannot run as workflow`,
        }
      }
    } catch (error) {
      return {
        ok: false as const,
        reason: 'InvalidAuthPolicy',
        message: error instanceof Error ? error.message : 'invalid provider authorization policy',
      }
    }

    let implResource = resolveImplementation(agentRun)
    if (!implResource) {
      const implRefName = asString(readNested(spec, ['implementationSpecRef', 'name']))
      if (implRefName) {
        const impl = await kube.get(RESOURCE_MAP.ImplementationSpec, implRefName, namespace)
        implResource = referencedImplementation(impl)
      }
    }
    if (!implResource) {
      return {
        ok: false as const,
        reason: 'MissingImplementation',
        message: 'implementationSpecRef or implementation.inline is required',
      }
    }

    const memory = resolveMemory(agentRun, agent, memories)
    const runMemoryRef = asString(readNested(spec, ['memoryRef', 'name']))
    const agentMemoryRef = asString(readNested(agent, ['spec', 'memoryRef', 'name']))
    if ((runMemoryRef || agentMemoryRef) && !memory) {
      const missingName = runMemoryRef || agentMemoryRef || 'unknown'
      return {
        ok: false as const,
        reason: 'MissingMemory',
        message: `memory ${missingName} not found`,
      }
    }

    const security = asRecord(readNested(agent, ['spec', 'security'])) ?? {}
    const allowedSecrets = parseStringList(security.allowedSecrets)
    const allowedServiceAccounts = parseStringList(security.allowedServiceAccounts)
    const allowedSourceProviders = extractAllowedImplementationSourceProviders(asRecord(agent.spec) ?? {})
    const runSecrets = parseStringList(spec.secrets)
    const authSecret = providerUsesControllerAuthSecret(provider) ? resolveAuthSecretConfig() : null
    if (allowedSecrets.length > 0) {
      const forbidden = runSecrets.filter((secret) => !allowedSecrets.includes(secret))
      if (forbidden.length > 0) {
        return {
          ok: false as const,
          reason: 'SecretNotAllowed',
          message: `spec.secrets contains disallowed entries: ${forbidden.join(', ')}`,
        }
      }
    }

    const memorySecretName = asString(readNested(memory, ['spec', 'connection', 'secretRef', 'name']))
    const providerSecretNames = extractProviderSecretEnvNames(provider)
    const blockedSecrets = collectBlockedSecrets([
      ...runSecrets,
      ...providerSecretNames,
      ...(memorySecretName ? [memorySecretName] : []),
      ...(authSecret ? [authSecret.name] : []),
    ])
    if (blockedSecrets.length > 0) {
      return {
        ok: false as const,
        reason: 'SecretBlocked',
        message: `secrets blocked by controller policy: ${blockedSecrets.join(', ')}`,
      }
    }

    const authSecretPolicy = validateAuthSecretPolicy(allowedSecrets, authSecret)
    if (!authSecretPolicy.ok) {
      return authSecretPolicy
    }
    const providerSecretEnvPolicy = validateProviderSecretEnvPolicy(allowedSecrets, providerSecretNames)
    if (!providerSecretEnvPolicy.ok) {
      return providerSecretEnvPolicy
    }
    if (memorySecretName) {
      if (allowedSecrets.length > 0 && !allowedSecrets.includes(memorySecretName)) {
        return {
          ok: false as const,
          reason: 'SecretNotAllowed',
          message: `memory secret ${memorySecretName} is not allowlisted by the Agent`,
        }
      }
      if (runSecrets.length > 0 && !runSecrets.includes(memorySecretName)) {
        return {
          ok: false as const,
          reason: 'SecretNotAllowed',
          message: `memory secret ${memorySecretName} is not included in spec.secrets`,
        }
      }
    }

    if (allowedServiceAccounts.length > 0) {
      const rawServiceAccount = deps.resolveRunnerServiceAccount(runtimeConfig, provider)
      const effectiveServiceAccount = rawServiceAccount || 'default'
      if (!allowedServiceAccounts.includes(effectiveServiceAccount)) {
        return {
          ok: false as const,
          reason: 'ServiceAccountNotAllowed',
          message: `serviceAccount ${effectiveServiceAccount} is not allowlisted`,
        }
      }
    }

    if (allowedSourceProviders.length > 0) {
      const sourceProvider = extractImplementationSourceProvider(implResource)
      if (!sourceProvider || !allowedSourceProviders.includes(sourceProvider)) {
        return {
          ok: false as const,
          reason: 'ImplementationSourceProviderNotAllowed',
          message: `implementation source provider ${sourceProvider ?? '<missing>'} is not allowlisted`,
        }
      }
    }

    return {
      ok: true as const,
      agent,
      provider,
      implementation: implResource,
      memory,
      allowedSecrets,
      allowedSourceProviders,
    }
  }

  const resolveWorkflowStepImplementation = async (
    kube: KubeClient,
    agentRun: Record<string, unknown>,
    namespace: string,
    step: WorkflowStepSpec,
    fallback: Record<string, unknown>,
  ) => {
    const implementation =
      step.implementationInline ??
      (step.implementationSpecRefName
        ? referencedImplementation(
            await kube.get(RESOURCE_MAP.ImplementationSpec, step.implementationSpecRefName, namespace),
          )
        : (resolveImplementation(agentRun) ?? fallback))
    return implementation && fallback.memoryReadOnly === true
      ? { ...implementation, memoryReadOnly: true }
      : implementation
  }

  const reconcileWorkflowRun = async (
    kube: KubeClient,
    agentRun: Record<string, unknown>,
    namespace: string,
    memories: Record<string, unknown>[],
    options: { initialSubmit?: boolean; reserveStart?: () => Promise<RateLimitDecision> } = {},
  ) => {
    const reconcileStartedAt = Date.now()
    const metadata = asRecord(agentRun.metadata) ?? {}
    const runName = asString(metadata.name) ?? 'agentrun'
    const status = asRecord(agentRun.status) ?? {}
    const observedGeneration = asRecord(agentRun.metadata)?.generation ?? 0
    const runtimeConfig = asRecord(readNested(agentRun, ['spec', 'runtime', 'config'])) ?? {}
    const workflowSteps = parseWorkflowSteps(agentRun)
    const baseWorkload = asRecord(readNested(agentRun, ['spec', 'workload'])) ?? {}
    const workflowValidation = validateWorkflowSteps(workflowSteps, { baseWorkload })
    const conditions = deps.buildConditions(agentRun)
    const runtimeType = asString(readNested(agentRun, ['spec', 'runtime', 'type'])) ?? 'workflow'
    const repository = asString(readNested(agentRun, ['spec', 'parameters', 'repository'])) ?? ''
    const logContext = {
      namespace,
      runName,
      generation: observedGeneration,
      runtimeType,
      repository,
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

    if (!workflowValidation.ok) {
      const updated = upsertCondition(conditions, {
        type: 'InvalidSpec',
        status: 'True',
        reason: workflowValidation.reason,
        message: workflowValidation.message,
      })
      logInvalidSpec(workflowValidation.reason, workflowValidation.message)
      await deps.setStatus(kube, agentRun, {
        observedGeneration,
        phase: 'Failed',
        finishedAt: deps.nowIso(),
        conditions: updated,
      })
      return
    }

    const resolvedDurableExecution = deps.durableExecution ?? deps.resolveDurableExecution?.(kube)
    let executionConfig: ReturnType<typeof validateWorkflowExecutionConfig>
    try {
      executionConfig = validateWorkflowExecutionConfig({
        agentRun,
        runtimeConfig,
        steps: workflowSteps,
        durableExecution: resolvedDurableExecution,
      })
    } catch (error) {
      const reason = error instanceof WorkflowExecutionConfigError ? error.reason : 'InvalidExecutionConfig'
      const message = error instanceof Error ? error.message : String(error)
      const updated = upsertCondition(conditions, {
        type: 'InvalidSpec',
        status: 'True',
        reason,
        message,
      })
      logInvalidSpec(reason, message)
      await deps.setStatus(kube, agentRun, {
        observedGeneration,
        phase: 'Failed',
        finishedAt: deps.nowIso(),
        conditions: updated,
      })
      return
    }

    const durableHooks = executionConfig.mode === 'restate' ? executionConfig.hooks : null
    const agentRunUid = asString(metadata.uid) ?? ''
    if (durableHooks && metadata.deletionTimestamp) {
      await cancelWorkflowExecution({
        agentRun,
        namespace,
        reason: 'AgentRunDeleting',
        durableExecution: durableHooks,
      })
      return
    }

    let durableWorkspace: { claimName: string; workspaceUid: string } | null = null
    if (durableHooks) {
      try {
        const bound = await durableHooks.ensureWorkspace({
          agentRun,
          namespace,
          agentRunUid,
        })
        durableWorkspace = {
          claimName: bound.claimName,
          workspaceUid: workspaceUidSchema.parse(bound.workspaceUid),
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (isWorkspaceClaimBindingPendingError(error)) {
          const updated = upsertCondition(conditions, {
            type: 'Blocked',
            status: 'True',
            reason: 'WorkspaceBindingPending',
            message,
          })
          await deps.setStatus(kube, agentRun, {
            observedGeneration,
            phase: 'Pending',
            conditions: updated,
          })
          return Date.now() + 5_000
        }
        const updated = upsertCondition(conditions, {
          type: 'Failed',
          status: 'True',
          reason: 'WorkflowWorkspaceUnavailable',
          message,
        })
        await deps.setStatus(kube, agentRun, {
          observedGeneration,
          phase: 'Failed',
          reason: 'WorkflowWorkspaceUnavailable',
          message,
          finishedAt: deps.nowIso(),
          conditions: updated,
        })
        return
      }
    }

    const dependencies = await loadWorkflowDependencies(kube, agentRun, namespace, memories, runtimeConfig)
    if (!dependencies.ok) {
      const updated = upsertCondition(conditions, {
        type: 'InvalidSpec',
        status: 'True',
        reason: dependencies.reason,
        message: dependencies.message,
      })
      logInvalidSpec(dependencies.reason, dependencies.message)
      await deps.setStatus(kube, agentRun, {
        observedGeneration,
        phase: 'Failed',
        finishedAt: deps.nowIso(),
        conditions: updated,
      })
      return
    }

    const imageCandidates = workflowSteps
      .map((step): ImagePolicyCandidate | null => {
        const workload = step.workload ?? baseWorkload
        const image = workload ? deps.resolveJobImage(workload, dependencies.provider) : null
        if (!image) return null
        return { image, context: `workflow step ${step.name}` }
      })
      .filter((candidate): candidate is ImagePolicyCandidate => candidate !== null)
    const imagePolicy = validateImagePolicy(imageCandidates)
    if (!imagePolicy.ok) {
      const updated = upsertCondition(conditions, {
        type: 'InvalidSpec',
        status: 'True',
        reason: imagePolicy.reason,
        message: imagePolicy.message,
      })
      logInvalidSpec(imagePolicy.reason, imagePolicy.message)
      await deps.setStatus(kube, agentRun, {
        observedGeneration,
        phase: 'Failed',
        finishedAt: deps.nowIso(),
        conditions: updated,
      })
      return
    }

    let baseConditions = conditions
    let vcsStatus: Record<string, unknown> | undefined
    let workflowContractStatus: Record<string, unknown> | undefined

    const baseParameters = resolveParameters(agentRun)
    const allowedSecrets = dependencies.allowedSecrets
    const runSecrets = parseStringList(readNested(agentRun, ['spec', 'secrets']))
    const systemPromptResolution = await resolveSystemPrompt({
      kube,
      namespace,
      agentRun,
      agent: dependencies.agent,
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
      await deps.setStatus(kube, agentRun, {
        observedGeneration,
        phase: 'Failed',
        finishedAt: deps.nowIso(),
        conditions: updated,
      })
      return
    }
    const systemPromptHashUpdate =
      asString(readNested(status, ['systemPromptHash'])) || !systemPromptResolution.systemPromptHash
        ? undefined
        : systemPromptResolution.systemPromptHash
    const workflowStatus = normalizeWorkflowStatus(asRecord(status.workflow) ?? null, workflowSteps)
    let runtimeRefUpdate: RuntimeRef | null = null
    let workflowFailure: { reason: string; message: string } | null = null
    let workflowRunning = false
    const now = Date.now()
    const completedJobs: Array<{
      job: Record<string, unknown>
      namespace: string
      observedRunner?: RunnerTerminalStatus | null
    }> = []
    let previousStepResultRef: OpaqueResultRef | undefined

    const agentName = asString(readNested(dependencies.agent, ['metadata', 'name'])) ?? ''
    const providerName = asString(readNested(dependencies.provider, ['metadata', 'name'])) ?? ''

    const saveDurableCheckpoint = async (
      identity: WorkflowStepIdentity,
      inputDigest: string,
      fence: WriterFence,
      phase: WorkflowStepCheckpoint['phase'],
      writeOutcome: WorkflowStepCheckpoint['writeOutcome'],
      extra: {
        jobRef?: { name: string; namespace: string; uid?: string }
        restateInvocationId?: string
        resultRef?: OpaqueResultRef
      } = {},
    ) => {
      if (!durableHooks) return
      await durableHooks.saveCheckpoint({
        identity,
        inputDigest,
        fence,
        phase,
        writeOutcome,
        ...(extra.jobRef ? { jobRef: extra.jobRef } : {}),
        ...(extra.restateInvocationId ? { restateInvocationId: extra.restateInvocationId } : {}),
        ...(extra.resultRef ? { resultRef: extra.resultRef } : {}),
        updatedAt: deps.nowIso(),
      })
    }

    const verifyDurableResultRef = async (
      identity: WorkflowStepIdentity,
      ref: OpaqueResultRef,
    ): Promise<{ ok: true; ref: OpaqueResultRef } | { ok: false; reason: string; message: string }> => {
      const scope = {
        namespace: identity.namespace,
        agentRunName: identity.agentRunName,
        agentRunUid: identity.agentRunUid,
        logicalOperationId: identity.logicalOperationId,
      }
      if (!durableHooks?.readResultBody) {
        try {
          return { ok: true, ref: validateOpaqueResultRef(ref, scope) }
        } catch (error) {
          return {
            ok: false,
            reason: 'WorkflowCheckpointAccessDenied',
            message: error instanceof Error ? error.message : String(error),
          }
        }
      }
      const verified = await verifyOpaqueResultBody(ref, scope, { readResultBody: durableHooks.readResultBody })
      if (verified.ok) return { ok: true, ref: verified.ref }
      const reason =
        verified.reason === 'missing_body'
          ? 'WorkflowCheckpointBodyMissing'
          : verified.reason === 'digest_mismatch'
            ? 'WorkflowCheckpointBodyCorrupted'
            : 'WorkflowCheckpointAccessDenied'
      return { ok: false, reason, message: verified.message }
    }

    let workflowRestateInvocationId = asString(parseRuntimeRef(status.runtimeRef)?.restateInvocationId) ?? undefined

    for (let index = 0; index < workflowSteps.length; index += 1) {
      const stepSpec = workflowSteps[index]
      const stepStatus = workflowStatus.steps[index]
      const loopSpec = stepSpec.loop
      const loopStatus = loopSpec ? ensureWorkflowLoopStatus(stepStatus, loopSpec) : null
      const iterationIndex = loopStatus
        ? Math.max(1, loopStatus.currentIteration || loopStatus.completedIterations + 1)
        : 0
      const logicalOperationId = deriveWorkflowStepOperationId({
        stepIndex: index + 1,
        stepName: stepSpec.name,
        iteration: iterationIndex,
      })
      const stepIdentity =
        durableHooks && durableWorkspace
          ? buildWorkflowStepIdentity({
              namespace,
              agentRunName: runName,
              agentRunUid,
              stepIndex: index + 1,
              stepName: stepSpec.name,
              iteration: iterationIndex,
              logicalOperationId,
            })
          : null
      const existingCheckpoint = durableHooks && stepIdentity ? await durableHooks.loadCheckpoint(stepIdentity) : null
      if (!workflowRestateInvocationId && existingCheckpoint?.restateInvocationId) {
        workflowRestateInvocationId = existingCheckpoint.restateInvocationId
      }

      if (existingCheckpoint && durableWorkspace) {
        if (existingCheckpoint.fence.workspaceUid !== durableWorkspace.workspaceUid) {
          const message = `workflow step ${stepSpec.name} checkpoint workspace UID ${existingCheckpoint.fence.workspaceUid} conflicts with bound workspace ${durableWorkspace.workspaceUid}`
          setWorkflowStepPhase(stepStatus, 'Failed', message)
          stepStatus.finishedAt = deps.nowIso()
          workflowFailure = { reason: 'WorkflowWorkspaceConflict', message }
          break
        }
      }

      if (stepStatus.phase === 'Succeeded' || existingCheckpoint?.phase === 'Succeeded') {
        const resultRef = existingCheckpoint?.resultRef ?? stepStatus.resultRef
        if (durableHooks && stepIdentity && resultRef) {
          const verified = await verifyDurableResultRef(stepIdentity, resultRef)
          if (!verified.ok) {
            setWorkflowStepPhase(stepStatus, 'Failed', verified.message)
            stepStatus.finishedAt = deps.nowIso()
            workflowFailure = {
              reason: verified.reason,
              message: `workflow step ${stepSpec.name}: ${verified.message}`,
            }
            break
          }
          previousStepResultRef = verified.ref
        } else {
          previousStepResultRef = resultRef
        }
        if (stepStatus.phase !== 'Succeeded' && existingCheckpoint?.phase === 'Succeeded') {
          setWorkflowStepPhase(stepStatus, 'Succeeded')
          stepStatus.attempt = Math.max(stepStatus.attempt, existingCheckpoint.fence.attemptGeneration)
          stepStatus.logicalOperationId = logicalOperationId
          stepStatus.inputDigest = existingCheckpoint.inputDigest
          stepStatus.workspaceUid = existingCheckpoint.fence.workspaceUid
          stepStatus.writeOutcome = 'committed'
          if (existingCheckpoint.jobRef) stepStatus.jobRef = existingCheckpoint.jobRef
          if (existingCheckpoint.resultRef) stepStatus.resultRef = existingCheckpoint.resultRef
        }
        continue
      }
      if (existingCheckpoint?.phase === 'Cancelled') {
        const message = `workflow step ${stepSpec.name} was cancelled`
        setWorkflowStepPhase(stepStatus, 'Failed', message)
        stepStatus.finishedAt = deps.nowIso()
        workflowFailure = { reason: 'WorkflowStepCancelled', message }
        break
      }
      const maxAttempts = stepSpec.retries + 1

      if (stepStatus.phase === 'Failed') {
        const persistedFailureMessage = asString(stepStatus.message) ?? 'workflow step failed'
        if (loopStatus && !loopStatus.stopReason) {
          loopStatus.stopReason = 'LoopIterationFailed'
        }
        workflowFailure = {
          reason: 'WorkflowStepFailed',
          message: persistedFailureMessage.startsWith('workflow step')
            ? persistedFailureMessage
            : `workflow step ${stepSpec.name}: ${persistedFailureMessage}`,
        }
        break
      }

      if (stepStatus.phase === 'Retrying' && !shouldRetryStep(stepStatus, now)) {
        workflowRunning = true
        runtimeRefUpdate = buildRuntimeRef('workflow', asString(stepStatus.jobRef?.name) ?? '', namespace, {
          runName,
          stepName: stepSpec.name,
          ...(durableWorkspace ? { workspaceUid: durableWorkspace.workspaceUid } : {}),
        })
        break
      }

      if (stepStatus.phase === 'Pending' || stepStatus.phase === 'Retrying') {
        const resumeInFlightAttempt =
          durableHooks &&
          existingCheckpoint &&
          (existingCheckpoint.writeOutcome === 'dispatched' || existingCheckpoint.writeOutcome === 'unknown_outcome')
        const attempt = resumeInFlightAttempt
          ? existingCheckpoint.fence.attemptGeneration
          : Math.max(stepStatus.attempt, existingCheckpoint?.fence.attemptGeneration ?? 0) + 1
        if (loopStatus) {
          loopStatus.currentIteration = iterationIndex
        }
        if (attempt > maxAttempts) {
          setWorkflowStepPhase(stepStatus, 'Failed', 'Retry limit exceeded')
          stepStatus.finishedAt = deps.nowIso()
          if (loopStatus) {
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Failed',
              attempts: stepStatus.attempt,
              finishedAt: stepStatus.finishedAt,
              message: 'Retry limit exceeded',
              jobRef: stepStatus.jobRef,
            })
            loopStatus.stopReason = 'LoopIterationFailed'
          }
          workflowFailure = {
            reason: 'WorkflowStepRetriesExhausted',
            message: `workflow step ${stepSpec.name} exceeded retry limit`,
          }
          break
        }

        const implementation = await resolveWorkflowStepImplementation(
          kube,
          agentRun,
          namespace,
          stepSpec,
          dependencies.implementation,
        )
        if (!implementation) {
          setWorkflowStepPhase(stepStatus, 'Failed', 'Implementation not found')
          stepStatus.finishedAt = deps.nowIso()
          workflowFailure = {
            reason: 'MissingImplementation',
            message: `workflow step ${stepSpec.name} implementation not found`,
          }
          break
        }

        if (dependencies.allowedSourceProviders.length > 0) {
          const sourceProvider = extractImplementationSourceProvider(implementation)
          if (!sourceProvider || !dependencies.allowedSourceProviders.includes(sourceProvider)) {
            const message = `implementation source provider ${sourceProvider ?? '<missing>'} is not allowlisted`
            setWorkflowStepPhase(stepStatus, 'Failed', message)
            stepStatus.finishedAt = deps.nowIso()
            workflowFailure = {
              reason: 'ImplementationSourceProviderNotAllowed',
              message: `workflow step ${stepSpec.name} ${message}`,
            }
            break
          }
        }

        const stepWorkload = stepSpec.workload ?? baseWorkload
        const workloadImage = deps.resolveJobImage(stepWorkload, dependencies.provider)
        if (!workloadImage) {
          setWorkflowStepPhase(stepStatus, 'Failed', 'Missing workload image')
          stepStatus.finishedAt = deps.nowIso()
          workflowFailure = {
            reason: 'MissingWorkloadImage',
            message:
              'spec.workload.image, AgentProvider.spec.workload.image, or AGENTS_AGENT_RUNNER_IMAGE is required for workflow runtime',
          }
          break
        }

        const stepParameters = { ...baseParameters, ...stepSpec.parameters }
        const contractCheck = deps.validateImplementationContract(implementation, stepParameters)
        const contractStatus = deps.buildContractStatus(contractCheck)
        if (contractStatus) {
          workflowContractStatus = contractStatus
        }
        if (!contractCheck.ok) {
          setWorkflowStepPhase(stepStatus, 'Failed', contractCheck.message)
          stepStatus.finishedAt = deps.nowIso()
          workflowFailure = {
            reason: contractCheck.reason,
            message: `workflow step ${stepSpec.name} ${contractCheck.message}`,
          }
          break
        }
        try {
          parseDeclaredOutputArtifactsParameter(stepParameters[RUNNER_ARTIFACT_PARAM_KEY], {
            namespace,
            name: runName,
            uid: asString(metadata.uid) ?? '',
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          setWorkflowStepPhase(stepStatus, 'Failed', message)
          stepStatus.finishedAt = deps.nowIso()
          workflowFailure = {
            reason: 'InvalidOutputArtifacts',
            message: `workflow step ${stepSpec.name} ${message}`,
          }
          break
        }

        const stepVcs = await resolveVcsContext({
          kube,
          namespace,
          agentRun,
          agent: dependencies.agent,
          implementation,
          parameters: stepParameters,
          allowedSecrets,
        })
        if (!stepVcs.ok) {
          setWorkflowStepPhase(stepStatus, 'Failed', stepVcs.message ?? 'vcs provider unavailable')
          stepStatus.finishedAt = deps.nowIso()
          workflowFailure = {
            reason: stepVcs.reason ?? 'VcsUnavailable',
            message: `workflow step ${stepSpec.name} ${stepVcs.message ?? 'vcs provider unavailable'}`,
          }
          break
        }
        if (stepVcs.skip && stepVcs.reason) {
          baseConditions = upsertCondition(baseConditions, {
            type: 'VcsSkipped',
            status: 'True',
            reason: stepVcs.reason,
            message: stepVcs.message ?? '',
          })
        }
        if (stepVcs.status) {
          vcsStatus = stepVcs.status
        }
        const jobSuffix = loopStatus
          ? `step-${index + 1}-iter-${iterationIndex}-attempt-${attempt}`
          : `step-${index + 1}-attempt-${attempt}`
        const stepLabels = durableHooks
          ? buildWorkflowStepJobLabels({
              stepNameLabel: deps.normalizeLabelValue(stepSpec.name),
              stepIndex: index + 1,
              iteration: iterationIndex,
              logicalOperationId,
              attempt,
            })
          : {
              'agents.proompteng.ai/step': deps.normalizeLabelValue(stepSpec.name),
              'agents.proompteng.ai/step-index': String(index + 1),
              ...(loopStatus ? { 'agents.proompteng.ai/step-iteration': String(iterationIndex) } : {}),
            }

        if (durableHooks && stepIdentity && durableWorkspace) {
          const inputDigest = computeWorkflowStepInputDigest({
            identity: stepIdentity,
            agentName,
            providerName,
            workloadImage,
            implementation,
            parameters: stepParameters,
            workload: stepWorkload,
            systemPromptHash: systemPromptResolution.systemPromptHash,
            vcs: stepVcs.context ?? null,
            loop: loopSpec,
            priorResultRef: previousStepResultRef ?? null,
          })
          try {
            if (existingCheckpoint) {
              assertMatchingInputDigest(logicalOperationId, existingCheckpoint.inputDigest, inputDigest)
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            setWorkflowStepPhase(stepStatus, 'Failed', message)
            stepStatus.finishedAt = deps.nowIso()
            workflowFailure = {
              reason:
                error instanceof WorkflowInputDigestConflictError
                  ? 'WorkflowStepInputConflict'
                  : 'WorkflowStepConflict',
              message,
            }
            break
          }

          const fence: WriterFence = {
            workspaceUid: durableWorkspace.workspaceUid,
            attemptGeneration: attempt,
          }
          const expectedJobName = makeName(runName, jobSuffix)
          const reconciled = await durableHooks.reconcileStepWrite({
            identity: stepIdentity,
            expectedJobName,
            expectedInputDigest: inputDigest,
            expectedFence: fence,
          })

          if (reconciled.status === 'found') {
            try {
              assertMatchingInputDigest(logicalOperationId, inputDigest, reconciled.inputDigest)
              assertWriterFence(fence, reconciled.fence)
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              setWorkflowStepPhase(stepStatus, 'Failed', message)
              stepStatus.finishedAt = deps.nowIso()
              workflowFailure = {
                reason:
                  error instanceof WriterFenceError ? 'WorkflowWriterFenceViolation' : 'WorkflowStepInputConflict',
                message,
              }
              break
            }

            if (reconciled.restateInvocationId) {
              workflowRestateInvocationId = reconciled.restateInvocationId
            }
            if (reconciled.phase === 'Succeeded') {
              if (reconciled.resultRef) {
                const verified = await verifyDurableResultRef(stepIdentity, reconciled.resultRef)
                if (!verified.ok) {
                  setWorkflowStepPhase(stepStatus, 'Failed', verified.message)
                  stepStatus.finishedAt = deps.nowIso()
                  workflowFailure = {
                    reason: verified.reason,
                    message: `workflow step ${stepSpec.name}: ${verified.message}`,
                  }
                  break
                }
                previousStepResultRef = verified.ref
              } else {
                previousStepResultRef = undefined
              }
              await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Succeeded', 'committed', {
                jobRef: reconciled.jobRef,
                restateInvocationId: reconciled.restateInvocationId,
                resultRef: reconciled.resultRef,
              })
              stepStatus.attempt = attempt
              stepStatus.logicalOperationId = logicalOperationId
              stepStatus.inputDigest = inputDigest
              stepStatus.workspaceUid = durableWorkspace.workspaceUid
              stepStatus.writeOutcome = 'committed'
              stepStatus.jobRef = reconciled.jobRef
              stepStatus.resultRef = reconciled.resultRef
              stepStatus.finishedAt = deps.nowIso()
              setWorkflowStepPhase(stepStatus, 'Succeeded')
              continue
            }

            if (reconciled.phase === 'Failed' || reconciled.phase === 'Cancelled') {
              const terminalPhase = reconciled.phase === 'Cancelled' ? 'Cancelled' : 'Failed'
              const message = `workflow step ${stepSpec.name} ${terminalPhase.toLowerCase()} before status commit`
              await saveDurableCheckpoint(stepIdentity, inputDigest, fence, terminalPhase, 'failed', {
                jobRef: reconciled.jobRef,
                restateInvocationId: reconciled.restateInvocationId,
              })
              stepStatus.attempt = attempt
              stepStatus.logicalOperationId = logicalOperationId
              stepStatus.inputDigest = inputDigest
              stepStatus.workspaceUid = durableWorkspace.workspaceUid
              stepStatus.writeOutcome = 'failed'
              stepStatus.jobRef = reconciled.jobRef
              if (terminalPhase === 'Failed' && attempt < maxAttempts) {
                setWorkflowStepPhase(stepStatus, 'Retrying', 'Adopted failed attempt; retrying')
                stepStatus.finishedAt = deps.nowIso()
                stepStatus.nextRetryAt =
                  stepSpec.retryBackoffSeconds > 0
                    ? new Date(now + stepSpec.retryBackoffSeconds * 1000).toISOString()
                    : deps.nowIso()
                workflowRunning = true
                break
              }
              setWorkflowStepPhase(stepStatus, 'Failed', message)
              stepStatus.finishedAt = deps.nowIso()
              workflowFailure = {
                reason: terminalPhase === 'Cancelled' ? 'WorkflowStepCancelled' : 'WorkflowStepFailed',
                message,
              }
              break
            }

            await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Running', 'committed', {
              jobRef: reconciled.jobRef,
              restateInvocationId: reconciled.restateInvocationId,
            })
            const startedAt = stepStatus.startedAt ?? deps.nowIso()
            stepStatus.attempt = attempt
            stepStatus.startedAt = startedAt
            stepStatus.finishedAt = undefined
            stepStatus.nextRetryAt = undefined
            stepStatus.jobObservedAt = undefined
            stepStatus.logicalOperationId = logicalOperationId
            stepStatus.inputDigest = inputDigest
            stepStatus.workspaceUid = durableWorkspace.workspaceUid
            stepStatus.writeOutcome = 'committed'
            stepStatus.jobRef = reconciled.jobRef
            setWorkflowStepPhase(stepStatus, 'Running')
            runtimeRefUpdate = buildRuntimeRef('workflow', reconciled.jobRef.name, reconciled.jobRef.namespace, {
              uid: reconciled.jobRef.uid,
              runName,
              stepName: stepSpec.name,
              workspaceUid: durableWorkspace.workspaceUid,
              attemptGeneration: attempt,
              operationId: logicalOperationId,
              inputDigest,
              ...(reconciled.restateInvocationId ? { restateInvocationId: reconciled.restateInvocationId } : {}),
            })
            workflowRunning = true
            break
          }

          if (reconciled.status === 'unknown') {
            await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Pending', 'unknown_outcome')
            stepStatus.logicalOperationId = logicalOperationId
            stepStatus.inputDigest = inputDigest
            stepStatus.workspaceUid = durableWorkspace.workspaceUid
            stepStatus.writeOutcome = 'unknown_outcome'
            baseConditions = upsertCondition(baseConditions, {
              type: 'Warning',
              status: 'True',
              reason: 'WorkflowStepWriteOutcomeUnknown',
              message: `workflow step ${stepSpec.name} write outcome is unknown (${reconciled.reason}); waiting for authoritative readback`,
            })
            runtimeRefUpdate = buildRuntimeRef('workflow', expectedJobName, namespace, {
              runName,
              stepName: stepSpec.name,
              workspaceUid: durableWorkspace.workspaceUid,
              attemptGeneration: attempt,
              operationId: logicalOperationId,
              inputDigest,
            })
            workflowRunning = true
            break
          }

          if (reconciled.activeWriterPresent) {
            baseConditions = upsertCondition(baseConditions, {
              type: 'Warning',
              status: 'True',
              reason: 'WorkflowWriterDrainPending',
              message: `workflow step ${stepSpec.name} is waiting for an active writer on workspace ${durableWorkspace.workspaceUid} to drain`,
            })
            runtimeRefUpdate = buildRuntimeRef(
              'workflow',
              asString(stepStatus.jobRef?.name) ?? expectedJobName,
              namespace,
              {
                runName,
                stepName: stepSpec.name,
                workspaceUid: durableWorkspace.workspaceUid,
                attemptGeneration: attempt,
                operationId: logicalOperationId,
                inputDigest,
              },
            )
            workflowRunning = true
            break
          }

          const reservation = await options.reserveStart?.()
          if (reservation && !reservation.ok) return reservation.retryAt
          await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Pending', 'dispatched')

          let dispatchedJobRef: { name: string; namespace: string; uid?: string }
          let restateInvocationId: string | undefined
          if (durableHooks.dispatchStep) {
            let outcome: Awaited<ReturnType<NonNullable<typeof durableHooks.dispatchStep>>>
            try {
              outcome = await durableHooks.dispatchStep({
                identity: stepIdentity,
                inputDigest,
                fence,
                expectedJobName,
                workspaceClaimName: durableWorkspace.claimName,
                ...(previousStepResultRef ? { priorResultRef: previousStepResultRef } : {}),
              })
            } catch (error) {
              reservation?.release()
              await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Pending', 'unknown_outcome')
              stepStatus.logicalOperationId = logicalOperationId
              stepStatus.inputDigest = inputDigest
              stepStatus.workspaceUid = durableWorkspace.workspaceUid
              stepStatus.writeOutcome = 'unknown_outcome'
              baseConditions = upsertCondition(baseConditions, {
                type: 'Warning',
                status: 'True',
                reason: 'WorkflowStepWriteOutcomeUnknown',
                message: `workflow step ${stepSpec.name} dispatch failed with unknown outcome (${error instanceof Error ? error.message : String(error)}); reconciliation required before retry`,
              })
              runtimeRefUpdate = buildRuntimeRef('workflow', expectedJobName, namespace, {
                runName,
                stepName: stepSpec.name,
                workspaceUid: durableWorkspace.workspaceUid,
                attemptGeneration: attempt,
                operationId: logicalOperationId,
                inputDigest,
              })
              workflowRunning = true
              break
            }
            if (outcome.status === 'unknown_outcome') {
              reservation?.release()
              await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Pending', 'unknown_outcome')
              stepStatus.logicalOperationId = logicalOperationId
              stepStatus.inputDigest = inputDigest
              stepStatus.workspaceUid = durableWorkspace.workspaceUid
              stepStatus.writeOutcome = 'unknown_outcome'
              baseConditions = upsertCondition(baseConditions, {
                type: 'Warning',
                status: 'True',
                reason: 'WorkflowStepWriteOutcomeUnknown',
                message: `workflow step ${stepSpec.name} dispatch outcome unknown (${outcome.reason}); reconciliation required before retry`,
              })
              runtimeRefUpdate = buildRuntimeRef('workflow', expectedJobName, namespace, {
                runName,
                stepName: stepSpec.name,
                workspaceUid: durableWorkspace.workspaceUid,
                attemptGeneration: attempt,
                operationId: logicalOperationId,
                inputDigest,
              })
              workflowRunning = true
              break
            }
            if (outcome.status === 'rejected') {
              reservation?.release()
              if (outcome.retryable) {
                await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Pending', 'not_started')
                baseConditions = upsertCondition(baseConditions, {
                  type: 'Blocked',
                  status: 'True',
                  reason: outcome.reason,
                  message: outcome.message,
                })
                workflowRunning = true
                break
              }
              await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Failed', 'failed')
              setWorkflowStepPhase(stepStatus, 'Failed', outcome.message)
              stepStatus.finishedAt = deps.nowIso()
              workflowFailure = { reason: outcome.reason, message: outcome.message }
              break
            }
            dispatchedJobRef = outcome.jobRef
            restateInvocationId = outcome.restateInvocationId
          } else {
            let stepRuntimeRef: RuntimeRef
            try {
              stepRuntimeRef = await deps.submitJobRun(
                kube,
                agentRun,
                dependencies.agent,
                dependencies.provider,
                implementation,
                dependencies.memory,
                namespace,
                workloadImage,
                'workflow',
                {
                  nameSuffix: jobSuffix,
                  labels: stepLabels,
                  workload: stepWorkload,
                  parameters: stepParameters,
                  runtimeConfig,
                  vcs: stepVcs,
                  systemPrompt: systemPromptResolution.systemPrompt,
                  systemPromptHash: systemPromptResolution.systemPromptHash,
                  systemPromptRef: systemPromptResolution.systemPromptRef,
                  specHash: asString(status.specHash) ?? hashAgentRunImmutableSpec(agentRun),
                  durableWorkflowStep: {
                    workspace: durableWorkspace,
                    identity: stepIdentity,
                    inputDigest,
                    fence,
                    ...(workflowRestateInvocationId ? { restateInvocationId: workflowRestateInvocationId } : {}),
                    ...(previousStepResultRef ? { priorResultRef: previousStepResultRef } : {}),
                  },
                },
              )
            } catch (error) {
              reservation?.release()
              await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Pending', 'unknown_outcome')
              stepStatus.logicalOperationId = logicalOperationId
              stepStatus.inputDigest = inputDigest
              stepStatus.workspaceUid = durableWorkspace.workspaceUid
              stepStatus.writeOutcome = 'unknown_outcome'
              baseConditions = upsertCondition(baseConditions, {
                type: 'Warning',
                status: 'True',
                reason: 'WorkflowStepWriteOutcomeUnknown',
                message: `workflow step ${stepSpec.name} submission outcome unknown (${error instanceof Error ? error.message : String(error)}); reconciliation required before retry`,
              })
              runtimeRefUpdate = buildRuntimeRef('workflow', expectedJobName, namespace, {
                runName,
                stepName: stepSpec.name,
                workspaceUid: durableWorkspace.workspaceUid,
                attemptGeneration: attempt,
                operationId: logicalOperationId,
                inputDigest,
              })
              workflowRunning = true
              break
            }
            dispatchedJobRef = {
              name: asString(stepRuntimeRef.name) ?? expectedJobName,
              namespace: asString(stepRuntimeRef.namespace) ?? namespace,
              uid: asString(stepRuntimeRef.uid) ?? undefined,
            }
            restateInvocationId = asString(stepRuntimeRef.restateInvocationId) ?? workflowRestateInvocationId
          }
          if (restateInvocationId) {
            workflowRestateInvocationId = restateInvocationId
          }

          await saveDurableCheckpoint(stepIdentity, inputDigest, fence, 'Running', 'committed', {
            jobRef: dispatchedJobRef,
            restateInvocationId,
          })
          const startedAt = deps.nowIso()
          stepStatus.attempt = attempt
          stepStatus.startedAt = startedAt
          stepStatus.finishedAt = undefined
          stepStatus.nextRetryAt = undefined
          stepStatus.jobObservedAt = undefined
          stepStatus.logicalOperationId = logicalOperationId
          stepStatus.inputDigest = inputDigest
          stepStatus.workspaceUid = durableWorkspace.workspaceUid
          stepStatus.writeOutcome = 'committed'
          stepStatus.jobRef = dispatchedJobRef
          if (loopStatus) {
            loopStatus.stopReason = undefined
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Running',
              attempts: attempt,
              startedAt,
              finishedAt: undefined,
              message: undefined,
              jobRef: stepStatus.jobRef,
            })
          }
          setWorkflowStepPhase(stepStatus, 'Running')
          runtimeRefUpdate = buildRuntimeRef('workflow', dispatchedJobRef.name, dispatchedJobRef.namespace, {
            uid: dispatchedJobRef.uid,
            runName,
            stepName: stepSpec.name,
            workspaceUid: durableWorkspace.workspaceUid,
            attemptGeneration: attempt,
            operationId: logicalOperationId,
            inputDigest,
            ...(restateInvocationId ? { restateInvocationId } : {}),
          })
          workflowRunning = true
          break
        }

        const reservation = await options.reserveStart?.()
        if (reservation && !reservation.ok) return reservation.retryAt
        let stepRuntimeRef: RuntimeRef
        try {
          stepRuntimeRef = await deps.submitJobRun(
            kube,
            agentRun,
            dependencies.agent,
            dependencies.provider,
            implementation,
            dependencies.memory,
            namespace,
            workloadImage,
            'workflow',
            {
              nameSuffix: jobSuffix,
              labels: stepLabels,
              workload: stepWorkload,
              parameters: stepParameters,
              runtimeConfig,
              vcs: stepVcs,
              systemPrompt: systemPromptResolution.systemPrompt,
              systemPromptHash: systemPromptResolution.systemPromptHash,
              systemPromptRef: systemPromptResolution.systemPromptRef,
            },
          )
        } catch (error) {
          reservation?.release()
          throw error
        }

        const startedAt = deps.nowIso()
        stepStatus.attempt = attempt
        stepStatus.startedAt = startedAt
        stepStatus.finishedAt = undefined
        stepStatus.nextRetryAt = undefined
        stepStatus.jobObservedAt = undefined
        stepStatus.jobRef = {
          name: asString(stepRuntimeRef.name) ?? '',
          namespace: asString(stepRuntimeRef.namespace) ?? namespace,
          uid: asString(stepRuntimeRef.uid) ?? undefined,
        }
        if (loopStatus) {
          loopStatus.stopReason = undefined
          upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
            phase: 'Running',
            attempts: attempt,
            startedAt,
            finishedAt: undefined,
            message: undefined,
            jobRef: stepStatus.jobRef,
          })
        }
        setWorkflowStepPhase(stepStatus, 'Running')
        runtimeRefUpdate = buildRuntimeRef('workflow', asString(stepRuntimeRef.name) ?? '', namespace, {
          uid: asString(stepRuntimeRef.uid) ?? undefined,
          runName,
          stepName: stepSpec.name,
        })
        workflowRunning = true
        break
      }

      if (stepStatus.phase === 'Running') {
        const jobName = asString(stepStatus.jobRef?.name) ?? ''
        const jobNamespace = asString(stepStatus.jobRef?.namespace) ?? namespace
        const activeDurableDigest = existingCheckpoint?.inputDigest ?? stepStatus.inputDigest
        const activeDurableFence: WriterFence | null = durableWorkspace
          ? {
              workspaceUid: durableWorkspace.workspaceUid,
              attemptGeneration: Math.max(1, stepStatus.attempt || existingCheckpoint?.fence.attemptGeneration || 1),
            }
          : null
        const activeDurableJobRef = jobName
          ? {
              name: jobName,
              namespace: jobNamespace,
              uid: asString(stepStatus.jobRef?.uid) ?? existingCheckpoint?.jobRef?.uid,
            }
          : existingCheckpoint?.jobRef
        const recordRunningTransitionCheckpoint = async (
          phase: WorkflowStepCheckpoint['phase'],
          writeOutcome: WorkflowStepCheckpoint['writeOutcome'],
          resultRef?: OpaqueResultRef,
        ) => {
          if (!durableHooks || !stepIdentity || !activeDurableFence || !activeDurableDigest) return
          await saveDurableCheckpoint(stepIdentity, activeDurableDigest, activeDurableFence, phase, writeOutcome, {
            jobRef: activeDurableJobRef,
            restateInvocationId: existingCheckpoint?.restateInvocationId,
            resultRef,
          })
        }

        if (durableWorkspace && stepStatus.workspaceUid && stepStatus.workspaceUid !== durableWorkspace.workspaceUid) {
          const message = `workflow step ${stepSpec.name} workspace UID ${stepStatus.workspaceUid} conflicts with bound workspace ${durableWorkspace.workspaceUid}`
          setWorkflowStepPhase(stepStatus, 'Failed', message)
          stepStatus.finishedAt = deps.nowIso()
          workflowFailure = { reason: 'WorkflowWorkspaceConflict', message }
          break
        }

        let prefetchedJobForTimeout: Record<string, unknown> | null = null
        const applyTimeoutOutcome = async () => {
          if (durableHooks && stepIdentity && activeDurableFence) {
            await cancelWorkflowExecution({
              agentRun,
              namespace,
              reason: 'WorkflowStepTimedOut',
              logicalOperationId: stepIdentity.logicalOperationId,
              fence: activeDurableFence,
              durableExecution: durableHooks,
            })
          }
          if (stepStatus.attempt < maxAttempts) {
            await recordRunningTransitionCheckpoint('Retrying', 'failed')
            setWorkflowStepPhase(stepStatus, 'Retrying', 'Step timed out; retrying')
            stepStatus.finishedAt = deps.nowIso()
            stepStatus.nextRetryAt =
              stepSpec.retryBackoffSeconds > 0
                ? new Date(now + stepSpec.retryBackoffSeconds * 1000).toISOString()
                : deps.nowIso()
            if (loopStatus) {
              upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
                phase: 'Running',
                attempts: stepStatus.attempt,
                startedAt: stepStatus.startedAt,
                finishedAt: stepStatus.finishedAt,
                message: 'Step timed out; retrying',
                jobRef: stepStatus.jobRef,
              })
            }
            workflowRunning = true
            return
          }
          await recordRunningTransitionCheckpoint('Failed', 'failed')
          setWorkflowStepPhase(stepStatus, 'Failed', 'Step timed out')
          stepStatus.finishedAt = deps.nowIso()
          if (loopStatus) {
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Failed',
              attempts: stepStatus.attempt,
              startedAt: stepStatus.startedAt,
              finishedAt: stepStatus.finishedAt,
              message: 'Step timed out',
              jobRef: stepStatus.jobRef,
            })
            loopStatus.stopReason = 'LoopIterationFailed'
          }
          workflowFailure = {
            reason: 'WorkflowStepTimedOut',
            message: `workflow step ${stepSpec.name} timed out`,
          }
        }
        if (stepSpec.timeoutSeconds > 0) {
          const startedAt = stepStatus.startedAt
          const startTime = startedAt ? Date.parse(startedAt) : Number.NaN
          if (Number.isFinite(startTime) && now >= startTime + stepSpec.timeoutSeconds * 1000) {
            let terminalJobStateObserved = false
            if (jobName) {
              prefetchedJobForTimeout = await kube.get('job', jobName, jobNamespace)
              if (prefetchedJobForTimeout) {
                const prefetchedStatus = asRecord(prefetchedJobForTimeout.status) ?? {}
                const prefetchedSucceeded = Number(prefetchedStatus.succeeded ?? 0)
                const prefetchedFailed = Number(prefetchedStatus.failed ?? 0)
                const terminalSuccess = prefetchedSucceeded > 0 || deps.isJobComplete(prefetchedJobForTimeout)
                const terminalFailure =
                  (prefetchedFailed > 0 && deps.isJobFailed(prefetchedJobForTimeout)) ||
                  (await isJobTerminallyFailed(kube, jobNamespace, prefetchedJobForTimeout))
                terminalJobStateObserved = terminalSuccess || terminalFailure
              }
            }
            if (!terminalJobStateObserved) {
              await applyTimeoutOutcome()
              break
            }
          }
        }
        if (!jobName) {
          await recordRunningTransitionCheckpoint('Failed', 'failed')
          setWorkflowStepPhase(stepStatus, 'Failed', 'Job reference missing')
          stepStatus.finishedAt = deps.nowIso()
          if (loopStatus) {
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Failed',
              attempts: stepStatus.attempt,
              startedAt: stepStatus.startedAt,
              finishedAt: stepStatus.finishedAt,
              message: 'Job reference missing',
              jobRef: stepStatus.jobRef,
            })
            loopStatus.stopReason = 'LoopIterationFailed'
          }
          workflowFailure = {
            reason: 'WorkflowJobMissing',
            message: `workflow step ${stepSpec.name} is missing a job reference`,
          }
          break
        }
        const job = prefetchedJobForTimeout ?? (await kube.get('job', jobName, jobNamespace))
        if (!job) {
          if (!stepStatus.jobObservedAt) {
            stepStatus.jobObservedAt = deps.nowIso()
            setWorkflowStepPhase(stepStatus, 'Running', 'Waiting for job to be created')
            runtimeRefUpdate = buildRuntimeRef('workflow', jobName, jobNamespace, {
              runName,
              stepName: stepSpec.name,
              ...(durableWorkspace ? { workspaceUid: durableWorkspace.workspaceUid } : {}),
            })
            workflowRunning = true
            break
          }
          baseConditions = upsertCondition(baseConditions, {
            type: 'Warning',
            status: 'True',
            reason: 'WorkflowJobMissing',
            message: `workflow step ${stepSpec.name} job ${jobName} not found`,
          })
          logAgentsControllerWarn('reconcile_runtime_orphaned', {
            ...logContext,
            decision: 'runtime_orphaned',
            reason: 'WorkflowJobMissing',
            message: `workflow step ${stepSpec.name} job ${jobName} not found`,
            durationMs: Date.now() - reconcileStartedAt,
          })
          if (stepStatus.attempt < maxAttempts) {
            await recordRunningTransitionCheckpoint('Retrying', 'failed')
            setWorkflowStepPhase(stepStatus, 'Retrying', 'Job missing; retrying')
            stepStatus.finishedAt = deps.nowIso()
            stepStatus.nextRetryAt =
              stepSpec.retryBackoffSeconds > 0
                ? new Date(now + stepSpec.retryBackoffSeconds * 1000).toISOString()
                : deps.nowIso()
            if (loopStatus) {
              upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
                phase: 'Running',
                attempts: stepStatus.attempt,
                startedAt: stepStatus.startedAt,
                finishedAt: stepStatus.finishedAt,
                message: 'Job missing; retrying',
                jobRef: stepStatus.jobRef,
              })
            }
            workflowRunning = true
            break
          }
          await recordRunningTransitionCheckpoint('Failed', 'failed')
          setWorkflowStepPhase(stepStatus, 'Failed', 'Job missing')
          stepStatus.finishedAt = deps.nowIso()
          if (loopStatus) {
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Failed',
              attempts: stepStatus.attempt,
              startedAt: stepStatus.startedAt,
              finishedAt: stepStatus.finishedAt,
              message: 'Job missing',
              jobRef: stepStatus.jobRef,
            })
            loopStatus.stopReason = 'LoopIterationFailed'
          }
          workflowFailure = {
            reason: 'WorkflowJobMissing',
            message: `workflow step ${stepSpec.name} job ${jobName} not found`,
          }
          break
        }

        if (durableHooks && stepIdentity && activeDurableFence) {
          const observedOp = asString(readNested(job, ['metadata', 'labels', WORKFLOW_LOGICAL_OP_ID_LABEL]))
          const observedAttemptRaw = asString(readNested(job, ['metadata', 'labels', WORKFLOW_ATTEMPT_LABEL]))
          const observedAttempt = observedAttemptRaw ? Number(observedAttemptRaw) : undefined
          if (observedOp && observedOp !== stepIdentity.logicalOperationId) {
            const message = `workflow step ${stepSpec.name} job ${jobName} logical operation ${observedOp} conflicts with ${stepIdentity.logicalOperationId}`
            setWorkflowStepPhase(stepStatus, 'Failed', message)
            stepStatus.finishedAt = deps.nowIso()
            workflowFailure = { reason: 'WorkflowStepInputConflict', message }
            break
          }
          if (observedAttempt !== undefined && observedAttempt !== activeDurableFence.attemptGeneration) {
            const message = `workflow step ${stepSpec.name} job ${jobName} attempt generation ${observedAttempt} does not match active fence ${activeDurableFence.attemptGeneration}`
            setWorkflowStepPhase(stepStatus, 'Failed', message)
            stepStatus.finishedAt = deps.nowIso()
            workflowFailure = { reason: 'WorkflowWriterFenceViolation', message }
            break
          }
        }

        const jobStatus = asRecord(job.status) ?? {}
        if (!stepStatus.jobObservedAt) {
          stepStatus.jobObservedAt = deps.nowIso()
        }
        const succeeded = Number(jobStatus.succeeded ?? 0)
        const failed = Number(jobStatus.failed ?? 0)
        if (succeeded > 0 || deps.isJobComplete(job)) {
          const startedAt = asString(jobStatus.startTime) ?? stepStatus.startedAt ?? undefined
          const finishedAt = asString(jobStatus.completionTime) ?? deps.nowIso()

          let observedRunner: RunnerTerminalStatus | null | undefined
          let stepResultRef: OpaqueResultRef | undefined
          if (durableHooks && stepIdentity) {
            observedRunner = (await observeJobRunner(kube, jobNamespace, jobName, 'Complete')).status
            const extractedRef = extractOpaqueResultRefFromRunner(observedRunner, {
              namespace: stepIdentity.namespace,
              agentRunName: stepIdentity.agentRunName,
              agentRunUid: stepIdentity.agentRunUid,
              logicalOperationId: stepIdentity.logicalOperationId,
            })
            if (extractedRef) {
              const verified = await verifyDurableResultRef(stepIdentity, extractedRef)
              if (!verified.ok) {
                await recordRunningTransitionCheckpoint('Failed', 'failed')
                setWorkflowStepPhase(stepStatus, 'Failed', verified.message)
                stepStatus.startedAt = startedAt
                stepStatus.finishedAt = finishedAt
                completedJobs.push({ job, namespace: jobNamespace, observedRunner })
                workflowFailure = {
                  reason: verified.reason,
                  message: `workflow step ${stepSpec.name}: ${verified.message}`,
                }
                break
              }
              stepResultRef = verified.ref
            }
          }

          if (loopStatus && loopSpec) {
            loopStatus.currentIteration = iterationIndex
            loopStatus.completedIterations = Math.max(loopStatus.completedIterations, iterationIndex)

            let shouldContinue = false
            let stopReason = 'LoopConditionFalse'
            let conditionFailure: { reason: string; message: string } | null = null
            if (loopStatus.completedIterations >= loopStatus.maxIterations) {
              shouldContinue = false
              stopReason = 'LoopMaxIterationsReached'
            } else if (!loopSpec.condition) {
              shouldContinue = true
              stopReason = ''
            } else {
              const controlResult = parseLoopControlPayload(job, loopSpec.condition.source.path)
              let control: Record<string, unknown> = {}
              if (controlResult.kind === 'missing') {
                if (loopSpec.condition.source.onMissing === 'fail') {
                  conditionFailure = {
                    reason: 'WorkflowLoopConditionError',
                    message: `workflow step ${stepSpec.name} loop control payload is missing`,
                  }
                } else {
                  shouldContinue = false
                  stopReason = 'LoopConditionFalse'
                  loopStatus.lastControl = undefined
                }
              } else if (controlResult.kind === 'invalid') {
                if (loopSpec.condition.source.onInvalid === 'fail') {
                  conditionFailure = {
                    reason: 'WorkflowLoopConditionError',
                    message: `workflow step ${stepSpec.name} ${controlResult.message}`,
                  }
                } else {
                  shouldContinue = false
                  stopReason = 'LoopConditionFalse'
                  loopStatus.lastControl = undefined
                }
              } else {
                control = controlResult.control
                loopStatus.lastControl = control
                const evaluated = evaluateLoopConditionExpression(loopSpec.condition.expression, {
                  index: loopStatus.completedIterations,
                  maxIterations: loopStatus.maxIterations,
                  phase: 'Succeeded',
                  control,
                })
                if (!evaluated.ok) {
                  conditionFailure = {
                    reason: 'WorkflowLoopConditionError',
                    message: `workflow step ${stepSpec.name}: ${evaluated.message}`,
                  }
                } else {
                  shouldContinue = evaluated.value
                  stopReason = shouldContinue ? '' : 'LoopConditionFalse'
                }
              }
            }

            if (conditionFailure) {
              await recordRunningTransitionCheckpoint('Failed', 'failed', stepResultRef)
              setWorkflowStepPhase(stepStatus, 'Failed', conditionFailure.message)
              stepStatus.startedAt = startedAt
              stepStatus.finishedAt = finishedAt
              loopStatus.stopReason = 'LoopConditionError'
              upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
                phase: 'Failed',
                attempts: stepStatus.attempt,
                startedAt,
                finishedAt,
                message: conditionFailure.message,
                jobRef: stepStatus.jobRef,
              })
              completedJobs.push({ job, namespace: jobNamespace, observedRunner })
              workflowFailure = {
                reason: conditionFailure.reason,
                message: conditionFailure.message,
              }
              break
            }

            await recordRunningTransitionCheckpoint('Succeeded', 'committed', stepResultRef)
            previousStepResultRef = stepResultRef
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Succeeded',
              attempts: stepStatus.attempt,
              startedAt,
              finishedAt,
              message: stopReason || undefined,
              jobRef: stepStatus.jobRef,
            })

            if (shouldContinue) {
              loopStatus.stopReason = undefined
              loopStatus.currentIteration = loopStatus.completedIterations + 1
              setWorkflowStepPhase(stepStatus, 'Pending', 'Loop continuing')
              stepStatus.attempt = 0
              stepStatus.startedAt = undefined
              stepStatus.finishedAt = undefined
              stepStatus.nextRetryAt = undefined
              stepStatus.jobObservedAt = undefined
              stepStatus.jobRef = undefined
              stepStatus.resultRef = stepResultRef
              completedJobs.push({ job, namespace: jobNamespace, observedRunner })
              workflowRunning = true
              break
            }

            setWorkflowStepPhase(stepStatus, 'Succeeded')
            stepStatus.startedAt = startedAt
            stepStatus.finishedAt = finishedAt
            stepStatus.nextRetryAt = undefined
            stepStatus.resultRef = stepResultRef
            loopStatus.stopReason = stopReason || 'LoopConditionFalse'
            completedJobs.push({ job, namespace: jobNamespace, observedRunner })
            continue
          }

          await recordRunningTransitionCheckpoint('Succeeded', 'committed', stepResultRef)
          previousStepResultRef = stepResultRef
          setWorkflowStepPhase(stepStatus, 'Succeeded')
          stepStatus.startedAt = startedAt
          stepStatus.finishedAt = finishedAt
          stepStatus.nextRetryAt = undefined
          if (stepResultRef) stepStatus.resultRef = stepResultRef
          completedJobs.push({ job, namespace: jobNamespace, observedRunner })
          continue
        }
        if ((failed > 0 && deps.isJobFailed(job)) || (await isJobTerminallyFailed(kube, jobNamespace, job))) {
          const failureDetail = await extractProviderAwareJobFailure(kube, jobNamespace, jobName, job, {
            reason: 'WorkflowStepFailed',
            message: `workflow step ${stepSpec.name} failed`,
          })
          if (!isNonRetryableProviderFailure(failureDetail.reason) && stepStatus.attempt < maxAttempts) {
            await recordRunningTransitionCheckpoint('Retrying', 'failed')
            const retryMessage =
              failureDetail.message === `workflow step ${stepSpec.name} failed`
                ? 'Step failed; retrying'
                : `${failureDetail.message}; retrying`
            setWorkflowStepPhase(stepStatus, 'Retrying', retryMessage)
            stepStatus.finishedAt = deps.nowIso()
            stepStatus.nextRetryAt =
              stepSpec.retryBackoffSeconds > 0
                ? new Date(now + stepSpec.retryBackoffSeconds * 1000).toISOString()
                : deps.nowIso()
            if (loopStatus) {
              upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
                phase: 'Running',
                attempts: stepStatus.attempt,
                startedAt: stepStatus.startedAt,
                finishedAt: stepStatus.finishedAt,
                message: retryMessage,
                jobRef: stepStatus.jobRef,
              })
            }
            completedJobs.push({ job, namespace: jobNamespace })
            workflowRunning = true
            break
          }
          await recordRunningTransitionCheckpoint('Failed', 'failed')
          setWorkflowStepPhase(stepStatus, 'Failed', failureDetail.message)
          stepStatus.finishedAt = deps.nowIso()
          if (loopStatus) {
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Failed',
              attempts: stepStatus.attempt,
              startedAt: stepStatus.startedAt,
              finishedAt: stepStatus.finishedAt,
              message: failureDetail.message,
              jobRef: stepStatus.jobRef,
            })
            loopStatus.stopReason = 'LoopIterationFailed'
          }
          completedJobs.push({ job, namespace: jobNamespace })
          workflowFailure = {
            reason: failureDetail.reason,
            message: `workflow step ${stepSpec.name}: ${failureDetail.message}`,
          }
          break
        }
        const configMapVerification = await deps.verifyJobConfigMaps(kube, job, jobNamespace)
        if (!configMapVerification.ok) {
          const message = `workflow step ${stepSpec.name} job ${jobName} is missing mounted ConfigMaps: ${configMapVerification.missing.join(', ')}`
          baseConditions = upsertCondition(baseConditions, {
            type: 'Warning',
            status: 'True',
            reason: 'WorkflowConfigMapMissing',
            message,
          })
          logAgentsControllerWarn('reconcile_workflow_config_missing', {
            ...logContext,
            decision: 'workflow_config_missing',
            reason: 'WorkflowConfigMapMissing',
            step: stepSpec.name,
            job: jobName,
            missingConfigMaps: configMapVerification.missing,
            message,
            durationMs: Date.now() - reconcileStartedAt,
          })
          if (stepStatus.attempt < maxAttempts) {
            await recordRunningTransitionCheckpoint('Retrying', 'failed')
            setWorkflowStepPhase(stepStatus, 'Retrying', 'Runtime ConfigMap missing; retrying')
            stepStatus.finishedAt = deps.nowIso()
            stepStatus.nextRetryAt =
              stepSpec.retryBackoffSeconds > 0
                ? new Date(now + stepSpec.retryBackoffSeconds * 1000).toISOString()
                : deps.nowIso()
            if (loopStatus) {
              upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
                phase: 'Running',
                attempts: stepStatus.attempt,
                startedAt: stepStatus.startedAt,
                finishedAt: stepStatus.finishedAt,
                message: 'Runtime ConfigMap missing; retrying',
                jobRef: stepStatus.jobRef,
              })
            }
            workflowRunning = true
            break
          }
          await recordRunningTransitionCheckpoint('Failed', 'failed')
          setWorkflowStepPhase(stepStatus, 'Failed', 'Runtime ConfigMap missing')
          stepStatus.finishedAt = deps.nowIso()
          if (loopStatus) {
            upsertWorkflowLoopIteration(loopStatus, iterationIndex, {
              phase: 'Failed',
              attempts: stepStatus.attempt,
              startedAt: stepStatus.startedAt,
              finishedAt: stepStatus.finishedAt,
              message: 'Runtime ConfigMap missing',
              jobRef: stepStatus.jobRef,
            })
            loopStatus.stopReason = 'LoopIterationFailed'
          }
          workflowFailure = {
            reason: 'WorkflowConfigMapMissing',
            message,
          }
          break
        }
        runtimeRefUpdate = buildRuntimeRef('workflow', jobName, jobNamespace, {
          uid: asString(readNested(job, ['metadata', 'uid'])) ?? undefined,
          runName,
          stepName: stepSpec.name,
          ...(durableWorkspace ? { workspaceUid: durableWorkspace.workspaceUid } : {}),
        })
        workflowRunning = true
        break
      }
    }

    let completedJobOutputArtifacts: Record<string, unknown>[] = []
    const completedRunners: CompletedWorkflowRunner[] = []
    for (const entry of completedJobs) {
      const jobName = asString(readNested(entry.job, ['metadata', 'name']))
      if (!jobName) continue
      const runner =
        entry.observedRunner !== undefined
          ? entry.observedRunner
          : (await observeJobRunner(kube, entry.namespace, jobName, 'Complete')).status
      if (!runner) continue
      completedRunners.push({
        runner,
        jobStartedAt: asString(readNested(entry.job, ['status', 'startTime'])),
        jobFinishedAt: asString(readNested(entry.job, ['status', 'completionTime'])),
      })
      const runnerArtifacts = runnerStatusOutputArtifacts(runner)
      if (runnerArtifacts.length > 0) {
        completedJobOutputArtifacts = mergeAgentRunArtifacts(completedJobOutputArtifacts, runnerArtifacts)
      }
    }
    const artifactStatusUpdate =
      completedJobOutputArtifacts.length > 0
        ? { artifacts: mergeAgentRunArtifacts(status.artifacts, completedJobOutputArtifacts) }
        : {}

    const commitProgress = async (nextStatus: Record<string, unknown>) => {
      await deps.setStatus(
        kube,
        agentRun,
        {
          ...nextStatus,
          ...artifactStatusUpdate,
          ...(systemPromptHashUpdate ? { systemPromptHash: systemPromptHashUpdate } : {}),
        },
        completedRunners,
      )
      for (const entry of completedJobs) {
        await deps.applyJobTtlAfterStatus(kube, entry.job, entry.namespace, runtimeConfig)
      }
    }

    if (workflowFailure) {
      setWorkflowPhase(workflowStatus, 'Failed')
      const failureType =
        workflowFailure.reason === 'MissingRequiredMetadata' || workflowFailure.reason === 'InvalidContract'
          ? 'InvalidSpec'
          : 'Failed'
      const updated = upsertCondition(baseConditions, {
        type: failureType,
        status: 'True',
        reason: workflowFailure.reason,
        message: workflowFailure.message,
      })
      logAgentsControllerInfo('reconcile_terminal', {
        ...logContext,
        decision: 'terminal',
        outcome: 'Failed',
        reason: workflowFailure.reason,
        message: workflowFailure.message,
        durationMs: Date.now() - reconcileStartedAt,
      })
      await commitProgress({
        observedGeneration,
        phase: 'Failed',
        reason: workflowFailure.reason,
        message: workflowFailure.message,
        finishedAt: deps.nowIso(),
        runtimeRef: runtimeRefUpdate ?? parseRuntimeRef(status.runtimeRef) ?? undefined,
        workflow: workflowStatus,
        conditions: updated,
        vcs: vcsStatus ?? undefined,
        contract: workflowContractStatus,
      })
      return
    }

    const allSucceeded = workflowStatus.steps.every((step) => step.phase === 'Succeeded')
    if (allSucceeded) {
      setWorkflowPhase(workflowStatus, 'Succeeded')
      const updated = upsertCondition(baseConditions, {
        type: 'Succeeded',
        status: 'True',
        reason: 'Completed',
      })
      logAgentsControllerInfo('reconcile_terminal', {
        ...logContext,
        decision: 'terminal',
        outcome: 'Succeeded',
        reason: 'Completed',
        message: 'workflow completed',
        durationMs: Date.now() - reconcileStartedAt,
      })
      await commitProgress({
        observedGeneration,
        phase: 'Succeeded',
        reason: undefined,
        message: undefined,
        finishedAt: deps.nowIso(),
        runtimeRef: runtimeRefUpdate ?? parseRuntimeRef(status.runtimeRef) ?? undefined,
        workflow: workflowStatus,
        conditions: updated,
        vcs: vcsStatus ?? undefined,
      })
      return
    }

    if (workflowRunning) {
      setWorkflowPhase(workflowStatus, 'Running')
      let updated = baseConditions
      if (options.initialSubmit) {
        updated = upsertCondition(updated, { type: 'Accepted', status: 'True', reason: 'Submitted' })
        logAgentsControllerInfo('reconcile_submitted', {
          ...logContext,
          decision: 'submitted',
          runtimeRefType: 'workflow',
          runtimeRefName: runtimeRefUpdate?.name ?? '',
          durationMs: Date.now() - reconcileStartedAt,
        })
      }
      updated = upsertCondition(updated, { type: 'InProgress', status: 'True', reason: 'Running' })
      await commitProgress({
        observedGeneration,
        phase: 'Running',
        reason: undefined,
        message: undefined,
        startedAt: asString(status.startedAt) ?? deps.nowIso(),
        runtimeRef: runtimeRefUpdate ?? parseRuntimeRef(status.runtimeRef) ?? undefined,
        workflow: workflowStatus,
        conditions: updated,
        vcs: vcsStatus ?? undefined,
        contract: workflowContractStatus,
        ...(options.initialSubmit || durableHooks
          ? { specHash: asString(status.specHash) ?? hashAgentRunImmutableSpec(agentRun) }
          : {}),
      })
    }
  }

  return {
    loadWorkflowDependencies,
    resolveWorkflowStepImplementation,
    reconcileWorkflowRun,
  }
}
