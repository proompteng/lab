import { z } from 'zod'

import { createKubernetesTokenReviewer, isActiveAgentRunPhase, type TokenReviewer } from '../linear-mcp/identity'
import { MEMORY_ACCESS_ANNOTATION, MEMORY_MCP_AUDIENCE, MEMORY_MCP_MOUNT_PATH } from '../memory-mcp/config'
import { createKubernetesClient, RESOURCE_MAP, type KubernetesClient } from './kube-types'
import { asRecord, asString, readNested } from './primitives'

export class McpRunIdentityError extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly code: 'invalid_token' | 'identity_denied' | 'agent_run_inactive',
  ) {
    super(code)
  }
}

const invalidToken = () => new McpRunIdentityError(401, 'invalid_token')
const denied = () => new McpRunIdentityError(403, 'identity_denied')

const owner = (resource: Record<string, unknown>, apiVersion: string, kind: string) => {
  const refs = readNested(resource, ['metadata', 'ownerReferences'])
  if (Array.isArray(refs)) {
    for (const value of refs) {
      const ref = asRecord(value)
      const name = asString(ref?.name)
      const uid = asString(ref?.uid)
      if (ref?.apiVersion === apiVersion && ref.kind === kind && name && uid) return { name, uid }
    }
  }
  throw denied()
}

type RunnerBindings = Record<string, Record<string, string>>
type ProviderBinding = { audience: string; runnerBindings: RunnerBindings }
type IdentityConfig = ProviderBinding | { namespaces: readonly string[]; audience: typeof MEMORY_MCP_AUDIENCE }

const kubernetesLabel = z
  .string()
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/)
const runnerBindingsSchema = z.record(kubernetesLabel, z.record(kubernetesLabel, kubernetesLabel))

export const resolveMcpRunnerBindings = (
  namespace: string,
  primary: Record<string, string>,
  additional = '{}',
): RunnerBindings => {
  const bindings = runnerBindingsSchema.parse(JSON.parse(additional))
  const extra = bindings[namespace] ?? {}
  if (Object.keys(extra).some((provider) => Object.hasOwn(primary, provider)))
    throw new Error('MCP additional runner bindings cannot replace a primary provider')
  return { ...bindings, [namespace]: { ...primary, ...extra } }
}

export type McpRunIdentity = {
  agentRun: string
  agentRunUid: string
  namespace: string
  serviceAccount: string
}

export type MemoryMcpRunIdentity = McpRunIdentity & {
  providerName: string
  repository: string | null
  memoryReadOnly: boolean
}

const isCurrentJob = (status: Record<string, unknown>, namespace: string, job: { name: string; uid: string }) => {
  const ref = asRecord(status.runtimeRef)
  return (
    status.phase === 'Running' &&
    ref?.namespace === namespace &&
    ref.name === job.name &&
    ref.uid === job.uid &&
    (ref.type === 'job' || ref.type === 'workflow')
  )
}

const hasMemoryProjection = (job: Record<string, unknown>, serviceAccount: string) => {
  const spec = asRecord(readNested(job, ['spec', 'template', 'spec']))
  if (
    !spec ||
    spec.serviceAccountName !== serviceAccount ||
    !Array.isArray(spec.volumes) ||
    !Array.isArray(spec.containers)
  ) {
    return false
  }
  const containers = spec.containers
  return spec.volumes.some((entry: unknown) => {
    const volume = asRecord(entry)
    const sources = readNested(volume, ['projected', 'sources'])
    return (
      Array.isArray(sources) &&
      sources.some(
        (source: unknown) =>
          readNested(source, ['serviceAccountToken', 'audience']) === MEMORY_MCP_AUDIENCE &&
          readNested(source, ['serviceAccountToken', 'path']) === 'token',
      ) &&
      containers.some((container: unknown) => {
        const mounts = readNested(container, ['volumeMounts'])
        return (
          Array.isArray(mounts) &&
          mounts.some((mount: unknown) => {
            const item = asRecord(mount)
            return item?.name === volume?.name && item?.mountPath === MEMORY_MCP_MOUNT_PATH && item?.readOnly === true
          })
        )
      })
    )
  })
}

const createIdentityVerifier = (
  config: IdentityConfig,
  kube: Pick<KubernetesClient, 'get'>,
  reviewToken: TokenReviewer,
) => {
  const { audience } = config
  const bindings =
    'runnerBindings' in config
      ? new Map(
          Object.entries(config.runnerBindings).map(([namespace, accounts]) => [
            namespace,
            new Map(Object.entries(accounts)),
          ]),
        )
      : null
  const namespaces = new Set('namespaces' in config ? config.namespaces : bindings?.keys())

  return async (token: string): Promise<MemoryMcpRunIdentity> => {
    if (!token || token.length > 16_384) throw invalidToken()
    const review = await reviewToken(token, audience)
    if (!review.authenticated || review.error || !review.audiences.includes(audience)) throw invalidToken()
    const subject = /^system:serviceaccount:([^:]+):([^:]+)$/.exec(review.username ?? '')
    const namespace = subject?.[1]
    const serviceAccount = subject?.[2]
    const accounts = namespace ? bindings?.get(namespace) : undefined
    if (
      !namespace ||
      !serviceAccount ||
      !namespaces.has(namespace) ||
      (accounts && !Array.from(accounts.values()).includes(serviceAccount)) ||
      !review.groups.includes(`system:serviceaccounts:${namespace}`)
    )
      throw denied()

    const lookup = async (resource: string, name: string, uid?: string) => {
      const value = await kube.get(resource, name, namespace)
      if (!value || readNested(value, ['metadata', 'deletionTimestamp'])) throw denied()
      if (uid && readNested(value, ['metadata', 'uid']) !== uid) throw denied()
      return value
    }

    const podName = asString(review.extra['authentication.kubernetes.io/pod-name']?.[0])
    const podUid = asString(review.extra['authentication.kubernetes.io/pod-uid']?.[0])
    if (!podName || !podUid) throw denied()
    const pod = await lookup('pod', podName, podUid)
    if (readNested(pod, ['spec', 'serviceAccountName']) !== serviceAccount) throw denied()

    const jobRef = owner(pod, 'batch/v1', 'Job')
    const job = await lookup('job', jobRef.name, jobRef.uid)
    const runRef = owner(job, 'agents.proompteng.ai/v1alpha1', 'AgentRun')
    const labels = asRecord(readNested(job, ['metadata', 'labels']))
    const providerName = asString(labels?.['agents.proompteng.ai/provider'])
    if (
      labels?.['agents.proompteng.ai/agent-run'] !== runRef.name ||
      !providerName ||
      (accounts && accounts.get(providerName) !== serviceAccount)
    )
      throw denied()

    const run = await lookup(RESOURCE_MAP.AgentRun, runRef.name, runRef.uid)
    const status = asRecord(run.status) ?? {}
    if (!isActiveAgentRunPhase(status.phase)) {
      throw new McpRunIdentityError(403, 'agent_run_inactive')
    }
    const agentName = asString(readNested(run, ['spec', 'agentRef', 'name']))
    if (!agentName) throw denied()
    const agent = await lookup(RESOURCE_MAP.Agent, agentName)
    if (readNested(agent, ['spec', 'providerRef', 'name']) !== providerName) throw denied()

    if (accounts) {
      const provider = await lookup(RESOURCE_MAP.AgentProvider, providerName)
      const workload = asRecord(readNested(provider, ['spec', 'workload']))
      const additionalTokens = workload?.additionalServiceAccountTokens
      const tokens = [workload?.serviceAccountToken, ...(Array.isArray(additionalTokens) ? additionalTokens : [])]
      if (
        workload?.serviceAccountName !== serviceAccount ||
        !tokens.some((entry) => asRecord(entry)?.audience === audience)
      ) {
        throw denied()
      }
    } else if (
      // Unlike an owner reference or a label, runtimeRef is published by the AgentRun controller.
      !isCurrentJob(status, namespace, jobRef) ||
      readNested(pod, ['status', 'phase']) !== 'Running' ||
      !hasMemoryProjection(job, serviceAccount)
    )
      throw denied()

    const repository = asString(readNested(status, ['vcs', 'repository']))
    return {
      agentRun: runRef.name,
      agentRunUid: runRef.uid,
      namespace,
      serviceAccount,
      providerName,
      memoryReadOnly: readNested(job, ['metadata', 'annotations', MEMORY_ACCESS_ANNOTATION]) === 'read-only',
      repository: repository && repository.length <= 200 && /^[\w.-]+\/[\w.-]+$/.test(repository) ? repository : null,
    }
  }
}

export const createMcpRunIdentityVerifier = (
  config: ProviderBinding,
  kube: Pick<KubernetesClient, 'get'> = createKubernetesClient(),
  reviewToken: TokenReviewer = createKubernetesTokenReviewer(),
) => {
  const verify = createIdentityVerifier(config, kube, reviewToken)
  return async (token: string): Promise<McpRunIdentity> => {
    const { agentRun, agentRunUid, namespace, serviceAccount } = await verify(token)
    return { agentRun, agentRunUid, namespace, serviceAccount }
  }
}

export const createMemoryMcpIdentityVerifier = (
  namespaces: readonly string[],
  kube: Pick<KubernetesClient, 'get'> = createKubernetesClient(),
  reviewToken: TokenReviewer = createKubernetesTokenReviewer(),
) => createIdentityVerifier({ namespaces, audience: MEMORY_MCP_AUDIENCE }, kube, reviewToken)
