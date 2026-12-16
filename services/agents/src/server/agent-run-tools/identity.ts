import { createKubernetesTokenReviewer, type TokenReviewer } from '../../linear-mcp/identity'
import { SWARM_LABEL } from '../../swarm/schema'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../agents-controller/job-runtime'
import {
  ATTEMPT_GENERATION_LABEL,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  durableJobReference,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from '../durable-agent-run/launch'
import { runWorkspaceClaimName, validateRunWorkspaceClaim } from '../durable-agent-run/workspace'
import { createKubernetesClient, RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import {
  createMcpRunLineageVerifier,
  McpRunIdentityError,
  type McpRunLineage,
  type RunnerBindings,
} from '../mcp-run-identity'
import { asRecord, asString, readNested } from '../primitives'
import {
  AGENT_RUN_TOOLS_AUDIENCE,
  AGENT_RUN_TOOLS_MOUNT_PATH,
  ATTEMPT_GENERATION_ANNOTATION,
  AgentRunOperationError,
  DEFAULT_DENIED_OPERATOR_SERVICE_ACCOUNTS,
  RELAY_ALLOWED_ACTIONS_ANNOTATION,
  WORKSPACE_ACCESS_ANNOTATION,
  attemptGenerationSchema,
  computeAuthorityDigest,
  workspaceUidSchema,
  type AgentRunAuthority,
  type ExecutionFence,
  type VerifiedAgentRunExecution,
  type WorkspaceAccessMode,
} from './contracts'

export type AuthorityEvaluationInput = {
  fence: ExecutionFence
  authority: Omit<AgentRunAuthority, 'authorityDigest'>
  run: Record<string, unknown>
  job: Record<string, unknown>
  agent: Record<string, unknown>
  provider: Record<string, unknown> | null
}

export type AuthorityEvaluationDecision = {
  allowed: boolean
  reason?: string
  workspaceMode?: WorkspaceAccessMode
  allowedRelayActions?: readonly string[]
}

export type AuthorityEvaluator = (input: AuthorityEvaluationInput) => Promise<AuthorityEvaluationDecision>

export type AgentRunOperationIdentityConfig = {
  namespaces: readonly string[]
  audience?: string
  projectedTokenMountPath?: string
  runnerBindings?: RunnerBindings
  deniedServiceAccounts?: readonly string[]
  requireTokenProjection?: boolean
  verifyProviderWorkload?: boolean
  requireWorkspaceUid?: boolean
  validateWorkspaceClaim?: boolean
  requireAttemptGeneration?: boolean
  verifySpecHash?: boolean
  evaluateAuthority?: AuthorityEvaluator
}

export type VerifyExecutionOptions = {
  expectedWorkspaceUid?: string
  expectedAttemptGeneration?: number
}

export type AgentRunOperationIdentityVerifier = {
  verify: (token: string, options?: VerifyExecutionOptions) => Promise<VerifiedAgentRunExecution>
}

const parsePositiveInteger = (value: unknown): number | null => {
  if (typeof value === 'number') {
    const parsed = attemptGenerationSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  }
  if (typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value.trim())) {
    const parsed = attemptGenerationSchema.safeParse(Number(value.trim()))
    return parsed.success ? parsed.data : null
  }
  return null
}

const parseAllowedRelayActions = (raw: unknown): string[] | null => {
  const value = asString(raw)
  if (!value) return null
  if (value.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      throw new AgentRunOperationError(403, 'authority_denied', 'Invalid relay-allowed-actions annotation')
    }
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string' || !entry.trim())) {
      throw new AgentRunOperationError(403, 'authority_denied', 'Invalid relay-allowed-actions annotation')
    }
    return [...new Set(parsed.map((entry) => entry.trim()))].sort()
  }
  const items = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return [...new Set(items)].sort()
}

const resolveAllowedRelayActions = (run: Record<string, unknown>, job: Record<string, unknown>): string[] => {
  const runActions = parseAllowedRelayActions(
    readNested(run, ['metadata', 'annotations', RELAY_ALLOWED_ACTIONS_ANNOTATION]),
  )
  const jobActions = parseAllowedRelayActions(
    readNested(job, ['metadata', 'annotations', RELAY_ALLOWED_ACTIONS_ANNOTATION]),
  )
  if (runActions && jobActions) {
    const allowed = new Set(runActions)
    return jobActions.filter((action) => allowed.has(action))
  }
  return runActions ?? jobActions ?? []
}

const resolveWorkspaceMode = (run: Record<string, unknown>, job: Record<string, unknown>): WorkspaceAccessMode => {
  const jobAccess = asString(readNested(job, ['metadata', 'annotations', WORKSPACE_ACCESS_ANNOTATION]))
  const runAccess = asString(readNested(run, ['metadata', 'annotations', WORKSPACE_ACCESS_ANNOTATION]))
  const vcsMode = asString(readNested(run, ['spec', 'vcsPolicy', 'mode']))
  if (jobAccess === 'read-only' || runAccess === 'read-only' || vcsMode === 'read-only') {
    return 'read-only'
  }
  return 'read-write'
}

const assertAllowedAgentServiceAccount = (agent: Record<string, unknown>, serviceAccount: string) => {
  const allowed = readNested(agent, ['spec', 'security', 'allowedServiceAccounts'])
  if (!Array.isArray(allowed) || allowed.length === 0) return
  const normalized = allowed.map((entry) => asString(entry)).filter((entry): entry is string => Boolean(entry))
  if (!normalized.includes(serviceAccount)) {
    throw new AgentRunOperationError(
      403,
      'identity_denied',
      'Runner service account is not allowed by Agent security policy',
    )
  }
}

const mapLineageError = (error: unknown): never => {
  if (error instanceof AgentRunOperationError) throw error
  if (error instanceof McpRunIdentityError) {
    if (error.code === 'invalid_token') {
      throw new AgentRunOperationError(
        401,
        'invalid_token',
        'Invalid or unauthenticated runner bearer token',
        undefined,
        {
          cause: error,
        },
      )
    }
    if (error.code === 'agent_run_cancelled') {
      throw new AgentRunOperationError(403, 'agent_run_cancelled', 'AgentRun has been cancelled', undefined, {
        cause: error,
      })
    }
    if (error.code === 'agent_run_inactive') {
      throw new AgentRunOperationError(403, 'agent_run_inactive', 'AgentRun is no longer active', undefined, {
        cause: error,
      })
    }
    if (error.code === 'stale_attempt') {
      throw new AgentRunOperationError(
        409,
        'stale_attempt',
        'Caller Job is no longer the current AgentRun attempt',
        undefined,
        { cause: error },
      )
    }
    throw new AgentRunOperationError(403, 'identity_denied', 'Caller runner identity was denied', undefined, {
      cause: error,
    })
  }
  throw new AgentRunOperationError(503, 'identity_denied', 'Runner identity verification unavailable', undefined, {
    cause: error,
  })
}

const readPodContainerEnv = (pod: unknown, envName: string): string | null => {
  const containers = readNested(pod, ['spec', 'containers'])
  if (!Array.isArray(containers)) return null
  const runner = containers.map(asRecord).find((entry) => entry?.name === 'agent-runner') ?? asRecord(containers[0])
  const env = runner?.env
  if (!Array.isArray(env)) return null
  for (const raw of env) {
    const entry = asRecord(raw)
    if (entry?.name === envName) return asString(entry.value)
  }
  return null
}

const hasJobOwnerReference = (pod: unknown, jobName: string, jobUid: string): boolean => {
  const owners = readNested(pod, ['metadata', 'ownerReferences'])
  return (
    Array.isArray(owners) &&
    owners.some((entry: unknown) => {
      const owner = asRecord(entry)
      return owner?.apiVersion === 'batch/v1' && owner.kind === 'Job' && owner.name === jobName && owner.uid === jobUid
    })
  )
}

const resolveSwarmWorkspaceClaimName = (job: Record<string, unknown>): string | null => {
  const volumes = readNested(job, ['spec', 'template', 'spec', 'volumes'])
  if (!Array.isArray(volumes)) return null
  for (const raw of volumes) {
    const volume = asRecord(raw)
    if (volume?.name !== 'agents-swarm-workspace') continue
    return asString(readNested(volume, ['persistentVolumeClaim', 'claimName']))
  }
  return null
}

const verifyExecutionLineage = async (
  lineage: McpRunLineage,
  kube: Pick<KubernetesClient, 'get'> & Partial<Pick<KubernetesClient, 'list'>>,
  config: Required<
    Pick<
      AgentRunOperationIdentityConfig,
      'requireWorkspaceUid' | 'validateWorkspaceClaim' | 'requireAttemptGeneration' | 'verifySpecHash'
    >
  > & { evaluateAuthority?: AuthorityEvaluator },
  options: VerifyExecutionOptions = {},
): Promise<{ fence: ExecutionFence; authority: AgentRunAuthority }> => {
  const { run, job, pod, agent, provider, namespace, agentRun, agentRunUid, jobName, jobUid, podName, podUid } = lineage
  const status = asRecord(run.status) ?? {}
  const runtimeRef = asRecord(status.runtimeRef) ?? {}

  assertAllowedAgentServiceAccount(agent, lineage.serviceAccount)

  const jobRunUidLabel = asString(readNested(job, ['metadata', 'labels', 'agents.proompteng.ai/run-uid']))
  if (jobRunUidLabel && jobRunUidLabel !== agentRunUid) {
    throw new AgentRunOperationError(403, 'identity_denied', 'Job run-uid label does not match owning AgentRun')
  }

  // Fence replaced Pods within the same Job if the runtime records an active Pod UID.
  const activePodUid = asString(runtimeRef.podUid) ?? asString(readNested(status, ['runner', 'podUid']))
  if (activePodUid && activePodUid !== podUid) {
    throw new AgentRunOperationError(409, 'stale_attempt', 'Caller Pod UID is superseded by a newer Pod')
  }

  // Verify immutable spec hash when published by the AgentRun controller.
  const specHash = asString(status.specHash)
  if (config.verifySpecHash && specHash) {
    const computedSpecHash = hashAgentRunImmutableSpec(run)
    const jobSpecHash = asString(readNested(job, ['metadata', 'annotations', AGENT_RUN_SPEC_HASH_ANNOTATION]))
    if (specHash !== computedSpecHash || (jobSpecHash && jobSpecHash !== specHash)) {
      throw new AgentRunOperationError(409, 'stale_attempt', 'AgentRun immutable spec hash no longer matches')
    }
  }

  // Verify Restate invocation binding when present on runtimeRef or Job.
  const runInvocation = asString(runtimeRef.restateInvocationId)
  const jobDurableRef = durableJobReference(job)
  const jobInvocation =
    jobDurableRef.restateInvocationId ?? asString(readNested(job, ['metadata', 'annotations', RESTATE_INVOCATION]))
  if (runInvocation && jobInvocation && runInvocation !== jobInvocation) {
    throw new AgentRunOperationError(409, 'stale_attempt', 'Job Restate invocation does not match active AgentRun')
  }
  if (runInvocation && !jobInvocation) {
    throw new AgentRunOperationError(409, 'stale_attempt', 'Job is missing active Restate invocation marker')
  }

  // Verify pinned Workspace UID across AgentRun status, Job annotation, caller expectation, and live PVC.
  const runWorkspaceUid = asString(runtimeRef.workspaceUid)
  const jobWorkspaceUid =
    jobDurableRef.workspaceUid ?? asString(readNested(job, ['metadata', 'annotations', WORKSPACE_UID]))
  if (runWorkspaceUid && jobWorkspaceUid && runWorkspaceUid !== jobWorkspaceUid) {
    throw new AgentRunOperationError(
      409,
      'workspace_fenced',
      'Job workspace UID does not match active AgentRun workspace',
    )
  }
  const rawWorkspaceUid = runWorkspaceUid ?? jobWorkspaceUid
  if (config.requireWorkspaceUid && (!runWorkspaceUid || !jobWorkspaceUid)) {
    throw new AgentRunOperationError(
      409,
      'workspace_fenced',
      'Active AgentRun and Job must both pin the current workspace UID',
    )
  }
  const parsedWorkspaceUid = rawWorkspaceUid ? workspaceUidSchema.safeParse(rawWorkspaceUid) : null
  if (!parsedWorkspaceUid?.success) {
    throw new AgentRunOperationError(409, 'workspace_fenced', 'Invalid or missing AgentRun workspace UID')
  }
  const workspaceUid = parsedWorkspaceUid.data
  const podWorkspaceUid = readPodContainerEnv(pod, DURABLE_WORKSPACE_UID_ENV)
  if (podWorkspaceUid !== null && podWorkspaceUid !== workspaceUid) {
    throw new AgentRunOperationError(
      409,
      'workspace_fenced',
      'Runner Pod workspace UID does not match live AgentRun workspace',
    )
  }
  if (options.expectedWorkspaceUid && options.expectedWorkspaceUid !== workspaceUid) {
    throw new AgentRunOperationError(
      409,
      'workspace_fenced',
      'Request workspace UID does not match live AgentRun workspace',
    )
  }

  if (config.validateWorkspaceClaim) {
    const isSwarmRun = Boolean(asString(readNested(run, ['metadata', 'labels', SWARM_LABEL])))
    if (isSwarmRun) {
      const swarmClaimName = resolveSwarmWorkspaceClaimName(job)
      if (!swarmClaimName) {
        throw new AgentRunOperationError(409, 'workspace_fenced', 'Swarm durable Job is missing workspace PVC mount')
      }
      const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, swarmClaimName, namespace)
      if (
        !claim ||
        readNested(claim, ['metadata', 'deletionTimestamp']) ||
        asString(readNested(claim, ['metadata', 'uid'])) !== workspaceUid ||
        asString(readNested(claim, ['status', 'phase'])) !== 'Bound'
      ) {
        throw new AgentRunOperationError(
          409,
          'workspace_fenced',
          `Active Swarm workspace PVC ${namespace}/${swarmClaimName} failed validation`,
        )
      }
    } else {
      const claimName = runWorkspaceClaimName(agentRunUid)
      const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, claimName, namespace)
      try {
        validateRunWorkspaceClaim(claim, run, workspaceUid)
      } catch (error) {
        throw new AgentRunOperationError(
          409,
          'workspace_fenced',
          `Active workspace PVC ${namespace}/${claimName} failed validation`,
          undefined,
          { cause: error },
        )
      }
    }
  }

  // Verify attempt generation across AgentRun status, Job annotation, Pod annotation/label/env, and caller expectation.
  const runAttemptGeneration =
    parsePositiveInteger(runtimeRef.attemptGeneration) ??
    parsePositiveInteger(runtimeRef.attempt) ??
    parsePositiveInteger(status.attemptGeneration)
  const jobAttemptGeneration =
    parsePositiveInteger(readNested(job, ['metadata', 'annotations', ATTEMPT_GENERATION_ANNOTATION])) ??
    parsePositiveInteger(readNested(job, ['metadata', 'annotations', 'agents.proompteng.ai/attempt']))
  const podAttemptGeneration =
    parsePositiveInteger(readNested(pod, ['metadata', 'annotations', ATTEMPT_GENERATION_ANNOTATION])) ??
    parsePositiveInteger(readNested(pod, ['metadata', 'labels', ATTEMPT_GENERATION_LABEL])) ??
    parsePositiveInteger(readPodContainerEnv(pod, DURABLE_ATTEMPT_GENERATION_ENV))

  if (config.requireAttemptGeneration && runAttemptGeneration === null) {
    throw new AgentRunOperationError(409, 'stale_attempt', 'Active AgentRun is missing current attempt generation')
  }
  const attemptGeneration = runAttemptGeneration ?? jobAttemptGeneration ?? 1
  if (jobAttemptGeneration !== null && jobAttemptGeneration !== attemptGeneration) {
    throw new AgentRunOperationError(
      409,
      'stale_attempt',
      `Job attempt generation ${jobAttemptGeneration} does not match active attempt ${attemptGeneration}`,
    )
  }
  if (podAttemptGeneration !== null && podAttemptGeneration !== attemptGeneration) {
    throw new AgentRunOperationError(
      409,
      'stale_attempt',
      `Pod attempt generation ${podAttemptGeneration} does not match active attempt ${attemptGeneration}`,
    )
  }
  if (options.expectedAttemptGeneration !== undefined && options.expectedAttemptGeneration !== attemptGeneration) {
    throw new AgentRunOperationError(
      409,
      'stale_attempt',
      `Request attempt generation ${options.expectedAttemptGeneration} does not match active attempt ${attemptGeneration}`,
    )
  }

  if (kube.list) {
    const listed = await kube.list('pods', namespace, `job-name=${jobName}`)
    const items = Array.isArray(listed.items) ? listed.items : []
    const activeWriterUids = new Set<string>()
    for (const rawPod of items) {
      const candidate = asRecord(rawPod)
      if (!candidate) continue
      const candidateUid = asString(readNested(candidate, ['metadata', 'uid']))
      if (!candidateUid) continue
      if (readNested(candidate, ['metadata', 'deletionTimestamp'])) continue
      if (readNested(candidate, ['status', 'phase']) !== 'Running') continue
      if (!hasJobOwnerReference(candidate, jobName, jobUid)) continue
      activeWriterUids.add(candidateUid)
    }
    if (activeWriterUids.size > 1) {
      throw new AgentRunOperationError(
        409,
        'stale_attempt',
        'Multiple concurrent writer Pods detected for fenced durable AgentRun',
      )
    }
  }

  const fence: ExecutionFence = {
    agentRun,
    agentRunUid,
    namespace,
    podName,
    podUid,
    jobName,
    jobUid,
    workspaceUid,
    attemptGeneration,
    restateInvocationId: runInvocation ?? null,
  }

  let workspaceMode = resolveWorkspaceMode(run, job)
  let allowedRelayActions = resolveAllowedRelayActions(run, job)
  const baseAuthority: Omit<AgentRunAuthority, 'authorityDigest'> = {
    serviceAccount: lineage.serviceAccount,
    agentName: lineage.agentName,
    providerName: lineage.providerName,
    repository: lineage.repository,
    specHash,
    workspaceMode,
    allowedRelayActions,
  }

  if (config.evaluateAuthority) {
    const decision = await config.evaluateAuthority({
      fence,
      authority: baseAuthority,
      run,
      job,
      agent,
      provider,
    })
    if (!decision.allowed) {
      throw new AgentRunOperationError(
        403,
        'authority_denied',
        decision.reason ?? 'Current authority denied this AgentRun execution',
      )
    }
    if (decision.workspaceMode === 'read-only') {
      workspaceMode = 'read-only'
    }
    if (decision.allowedRelayActions !== undefined) {
      const narrowed = new Set(decision.allowedRelayActions)
      allowedRelayActions =
        allowedRelayActions.length > 0
          ? allowedRelayActions.filter((action) => narrowed.has(action))
          : [...narrowed].sort()
    }
  }

  const finalAuthorityBase: Omit<AgentRunAuthority, 'authorityDigest'> = {
    ...baseAuthority,
    workspaceMode,
    allowedRelayActions,
  }
  const authority: AgentRunAuthority = {
    ...finalAuthorityBase,
    authorityDigest: computeAuthorityDigest(finalAuthorityBase),
  }

  return { fence, authority }
}

const assertSameExecutionFence = (initial: ExecutionFence, current: ExecutionFence) => {
  if (
    current.agentRunUid !== initial.agentRunUid ||
    current.namespace !== initial.namespace ||
    current.workspaceUid !== initial.workspaceUid
  ) {
    throw new AgentRunOperationError(409, 'workspace_fenced', 'AgentRun workspace identity changed during execution')
  }
  if (
    current.attemptGeneration !== initial.attemptGeneration ||
    current.jobUid !== initial.jobUid ||
    current.podUid !== initial.podUid ||
    current.restateInvocationId !== initial.restateInvocationId
  ) {
    throw new AgentRunOperationError(409, 'stale_attempt', 'AgentRun attempt was superseded during execution')
  }
}

export const createAgentRunOperationIdentityVerifier = (
  config: AgentRunOperationIdentityConfig,
  kube: Pick<KubernetesClient, 'get'> & Partial<Pick<KubernetesClient, 'list'>> = createKubernetesClient(),
  reviewToken: TokenReviewer = createKubernetesTokenReviewer(),
): AgentRunOperationIdentityVerifier => {
  if (config.namespaces.length === 0 || config.namespaces.includes('*')) {
    throw new Error('AgentRun operation gateway requires an explicit namespace allowlist')
  }
  const audience = config.audience ?? AGENT_RUN_TOOLS_AUDIENCE
  const deniedOperatorAccounts = new Set([
    ...DEFAULT_DENIED_OPERATOR_SERVICE_ACCOUNTS,
    ...(config.deniedServiceAccounts ?? []),
  ])

  // Reject operator and control-plane service accounts immediately after TokenReview,
  // before any Kubernetes lineage lookup or tool dispatch.
  const guardedReviewToken: TokenReviewer = async (token, targetAudience) => {
    const review = await reviewToken(token, targetAudience)
    if (review.authenticated && !review.error && review.audiences.includes(targetAudience)) {
      const subject = /^system:serviceaccount:([^:]+):([^:]+)$/.exec(review.username ?? '')
      const serviceAccount = subject?.[2]
      if (serviceAccount && deniedOperatorAccounts.has(serviceAccount)) {
        throw new AgentRunOperationError(
          403,
          'operator_proxy_denied',
          'Operator or control-plane service accounts cannot authenticate as AgentRun providers',
        )
      }
    }
    return review
  }

  const verifyLineage = createMcpRunLineageVerifier(
    {
      audience,
      namespaces: config.namespaces,
      runnerBindings: config.runnerBindings,
      deniedServiceAccounts: [...deniedOperatorAccounts],
      requireCurrentJob: true,
      requireRunningPod: true,
      projectedTokenMountPath:
        config.requireTokenProjection === false
          ? undefined
          : (config.projectedTokenMountPath ?? AGENT_RUN_TOOLS_MOUNT_PATH),
      verifyProviderWorkload: config.verifyProviderWorkload ?? true,
      distinguishRunCancellation: true,
      distinguishStaleJob: true,
    },
    kube,
    guardedReviewToken,
  )

  const checkConfig = {
    requireWorkspaceUid: config.requireWorkspaceUid ?? true,
    validateWorkspaceClaim: config.validateWorkspaceClaim ?? true,
    requireAttemptGeneration: config.requireAttemptGeneration ?? true,
    verifySpecHash: config.verifySpecHash ?? true,
    evaluateAuthority: config.evaluateAuthority,
  }

  const verifyOnce = async (
    token: string,
    options: VerifyExecutionOptions = {},
  ): Promise<VerifiedAgentRunExecution> => {
    let lineage: McpRunLineage
    try {
      lineage = await verifyLineage(token)
    } catch (error) {
      return mapLineageError(error)
    }
    const { fence, authority } = await verifyExecutionLineage(lineage, kube, checkConfig, options)
    return {
      fence,
      authority,
      reverify: async () => {
        const refreshed = await verifyOnce(token, {
          expectedWorkspaceUid: fence.workspaceUid,
          expectedAttemptGeneration: fence.attemptGeneration,
        })
        assertSameExecutionFence(fence, refreshed.fence)
        return refreshed
      },
    }
  }

  return { verify: verifyOnce }
}
