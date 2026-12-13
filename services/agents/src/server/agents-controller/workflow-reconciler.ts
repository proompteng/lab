import { isCelError, run as runCel, type CelInput } from '@bufbuild/cel'
import { Effect } from 'effect'
import { parseDeclaredOutputArtifactsParameter, RUNNER_ARTIFACT_PARAM_KEY } from '../../runner-artifacts'
import { asRecord, asString, readNested } from '../primitives'
import { parseProviderAuthorization } from '../provider-auth/contract'
import { extractAllowedImplementationSourceProviders, extractImplementationSourceProvider } from '../primitives-policy'
import { type createKubernetesClient, RESOURCE_MAP } from '../kube-types'

import { type Condition, upsertCondition } from './conditions'
import { referencedImplementation } from './implementation-contract'
import { parseStringList } from './env-config'
import { hashAgentRunImmutableSpec } from './immutable-spec'
import type { verifyJobConfigMaps } from './job-runtime'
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

type WorkflowReconcilerDependencies = {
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
    const completedJobs: Array<{ job: Record<string, unknown>; namespace: string }> = []

    for (let index = 0; index < workflowSteps.length; index += 1) {
      const stepSpec = workflowSteps[index]
      const stepStatus = workflowStatus.steps[index]
      const loopSpec = stepSpec.loop
      const loopStatus = loopSpec ? ensureWorkflowLoopStatus(stepStatus, loopSpec) : null
      if (stepStatus.phase === 'Succeeded') {
        continue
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
        })
        break
      }

      if (stepStatus.phase === 'Pending' || stepStatus.phase === 'Retrying') {
        const attempt = stepStatus.attempt + 1
        const iterationIndex = loopStatus
          ? Math.max(1, loopStatus.currentIteration || loopStatus.completedIterations + 1)
          : 0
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
        const stepLabels = {
          'agents.proompteng.ai/step': deps.normalizeLabelValue(stepSpec.name),
          'agents.proompteng.ai/step-index': String(index + 1),
          ...(loopStatus ? { 'agents.proompteng.ai/step-iteration': String(iterationIndex) } : {}),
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
        const iterationIndex = loopStatus
          ? Math.max(1, loopStatus.currentIteration || loopStatus.completedIterations + 1)
          : 0
        const jobName = asString(stepStatus.jobRef?.name) ?? ''
        const jobNamespace = asString(stepStatus.jobRef?.namespace) ?? namespace
        let prefetchedJobForTimeout: Record<string, unknown> | null = null
        const applyTimeoutOutcome = () => {
          if (stepStatus.attempt < maxAttempts) {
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
                const terminalFailure = prefetchedFailed > 0 && deps.isJobFailed(prefetchedJobForTimeout)
                terminalJobStateObserved = terminalSuccess || terminalFailure
              }
            }
            if (!terminalJobStateObserved) {
              applyTimeoutOutcome()
              break
            }
          }
        }
        if (!jobName) {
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
        const jobStatus = asRecord(job.status) ?? {}
        if (!stepStatus.jobObservedAt) {
          stepStatus.jobObservedAt = deps.nowIso()
        }
        const succeeded = Number(jobStatus.succeeded ?? 0)
        const failed = Number(jobStatus.failed ?? 0)
        if (succeeded > 0 || deps.isJobComplete(job)) {
          const startedAt = asString(jobStatus.startTime) ?? stepStatus.startedAt ?? undefined
          const finishedAt = asString(jobStatus.completionTime) ?? deps.nowIso()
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
              completedJobs.push({ job, namespace: jobNamespace })
              workflowFailure = {
                reason: conditionFailure.reason,
                message: conditionFailure.message,
              }
              break
            }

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
              completedJobs.push({ job, namespace: jobNamespace })
              workflowRunning = true
              break
            }

            setWorkflowStepPhase(stepStatus, 'Succeeded')
            stepStatus.startedAt = startedAt
            stepStatus.finishedAt = finishedAt
            stepStatus.nextRetryAt = undefined
            loopStatus.stopReason = stopReason || 'LoopConditionFalse'
            completedJobs.push({ job, namespace: jobNamespace })
            continue
          }

          setWorkflowStepPhase(stepStatus, 'Succeeded')
          stepStatus.startedAt = startedAt
          stepStatus.finishedAt = finishedAt
          stepStatus.nextRetryAt = undefined
          completedJobs.push({ job, namespace: jobNamespace })
          continue
        }
        if (failed > 0 && deps.isJobFailed(job)) {
          const failureDetail = await extractProviderAwareJobFailure(kube, jobNamespace, jobName, job, {
            reason: 'WorkflowStepFailed',
            message: `workflow step ${stepSpec.name} failed`,
          })
          if (!isNonRetryableProviderFailure(failureDetail.reason) && stepStatus.attempt < maxAttempts) {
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
      const { status: runner } = await observeJobRunner(kube, entry.namespace, jobName, 'Complete')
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
        ...(options.initialSubmit ? { specHash: hashAgentRunImmutableSpec(agentRun) } : {}),
      })
    }
  }

  return {
    loadWorkflowDependencies,
    resolveWorkflowStepImplementation,
    reconcileWorkflowRun,
  }
}
