import { createHash } from 'node:crypto'

import { quantityToScalar } from '@kubernetes/client-node/dist/util.js'

import { canonicalizeAgyModelIdentifier, resolveAgyProviderAdapterConfig } from '../../agy-model'
import {
  DEPLOYMENT_MCP_AUDIENCE,
  DEPLOYMENT_MCP_MOUNT_PATH,
  DEPLOYMENT_MCP_SERVER,
  DEPLOYMENT_MCP_TOKEN_PATH,
  deploymentMcpUrl,
} from '../../deployment-mcp/config'
import { deploymentMcpBridge, deploymentMcpDescriptor, withDeploymentProtocol } from '../../deployment-mcp/projection'
import { parseAgentRunDeploymentScope } from '../../deployment-mcp/scope'
import {
  MEMORY_MCP_AUDIENCE,
  MEMORY_ACCESS_ANNOTATION,
  MEMORY_MCP_MOUNT_PATH,
  MEMORY_MCP_SERVER,
  MEMORY_MCP_TOKEN_PATH,
  memoryMcpUrl,
} from '../../memory-mcp/config'
import { memoryMcpBridge, memoryMcpDescriptor, withMemoryProtocol } from '../../memory-mcp/projection'
import {
  mergeDeclaredOutputArtifacts,
  parseDeclaredOutputArtifactsParameter,
  RUNNER_ARTIFACT_PARAM_KEY,
  type DeclaredOutputArtifact,
  type RunArtifactScope,
} from '../../runner-artifacts'
import { STEERING_AUDIENCE, STEERING_TOKEN_PATH, steeringReasoningEffortSchema } from '../../steering/schema'
import { addSwarmRunnerFiles, projectSwarmAdapter, SWARM_BRIDGE_ENV } from '../../swarm/projection'
import { validateSwarmDurableLaunch, validateSwarmLaunch } from '../../swarm/resources'
import type { SwarmStore } from '../../swarm/store'
import {
  SWARM_AUDIENCE,
  SWARM_BRIDGE_PATH,
  SWARM_LABEL,
  SWARM_MEMBER,
  SWARM_RUN_CONFIG,
  SWARM_SESSION_PATH,
  SWARM_TOKEN_DIR,
  SWARM_WORKSPACE_PATH,
  swarmMemberLabel,
} from '../../swarm/schema'

import { asRecord, asString, readNested } from '../primitives'
import {
  parseProviderAuthorization,
  PROVIDER_AUTH_LEASE_ANNOTATION,
  PROVIDER_AUTH_MODEL_ANNOTATION,
  PROVIDER_AUTH_RECEIPT_ANNOTATION,
  ProviderAuthorizationError,
  resolveEffectiveProviderModel,
} from '../provider-auth/contract'
import { AgentProviderStage, getProviderAuthorizer, type AgentProviderAuthorizer } from '../provider-auth/ofz-client'
import {
  ATTEMPT_GENERATION,
  ATTEMPT_GENERATION_LABEL,
  CHECKPOINT_ID,
  defaultDurableOperationId,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_CHECKPOINT_ID_ENV,
  DURABLE_INPUT_DIGEST_ENV,
  DURABLE_OPERATION_ID_ENV,
  DURABLE_RESULT_DIGEST_ENV,
  DURABLE_RESULT_REF_ENV,
  DURABLE_WORKSPACE_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  durableAttemptJobSuffix,
  durableJobPolicy,
  durableJobReference,
  OPERATION_ID,
  prepareDurableJob,
  RESTATE_EXECUTION_MODE,
  RESTATE_INVOCATION,
  RESULT_DIGEST,
  RESULT_REF,
  sendExecution,
  validateExecutionConfig,
  WORKSPACE_UID,
  type DurableAttemptLaunchSpec,
  type DurableResumeCheckpointBinding,
} from '../durable-agent-run/launch'
import {
  WORKFLOW_ATTEMPT_GENERATION_ANNOTATION,
  WORKFLOW_INPUT_DIGEST_ANNOTATION,
  WORKFLOW_LOGICAL_OP_ID_ANNOTATION,
  WORKFLOW_WORKSPACE_UID_ANNOTATION,
  type OpaqueResultRef,
  type WorkflowStepIdentity,
  type WriterFence,
} from './workflow-checkpoint'
import { extractProviderServiceAccount, resolveEffectiveServiceAccount } from '../primitives-policy'
import type { createKubernetesClient } from '../kube-types'
import { isGitHubCloneBaseUrl, LAB_REPOSITORY, SHARED_WORKSPACE_CACHE_MOUNT_PATH } from '../../workspace-cache'
import { providerUsesControllerAuthSecret, resolveProviderSecretEnv } from './policy'

import { addAgyMcpServer } from './provider-mcp'
import { parseEnvArray, parseEnvRecord, parseOptionalNumber, parseStringList } from './env-config'
import { hashAgentRunImmutableSpec } from './immutable-spec'
import { createImplementationContractTools } from './implementation-contract'
import { resolveParam, resolveParameters, resolveRunGoal } from './run-utils'
import { buildRuntimeRef } from './runtime-resources'
import type { SystemPromptRef } from './system-prompt'
import { renderTemplate } from './template-hash'
import {
  buildAuthSecretPath,
  collectBlockedSecrets,
  type EnvVar,
  resolveAuthSecretConfig,
  type VcsResolution,
} from './vcs-context'
import { resolveAgentRunnerDefaultsConfig } from './runtime-config'

const MIN_RUNNER_JOB_TTL_SECONDS = 30
const MAX_RUNNER_JOB_TTL_SECONDS = 7 * 24 * 60 * 60
const DEFAULT_CODEX_HOME = '/root/.codex'
const GIB_BYTES = 1024 ** 3

const normalizeRunnerJobTtlSeconds = (value: number, source: string) => {
  if (!Number.isFinite(value)) return null
  if (value <= 0) return null
  const floored = Math.floor(value)
  if (floored < MIN_RUNNER_JOB_TTL_SECONDS) {
    console.warn(
      `[agents] runner job ttl ${floored}s from ${source} below minimum; clamping to ${MIN_RUNNER_JOB_TTL_SECONDS}s`,
    )
    return MIN_RUNNER_JOB_TTL_SECONDS
  }
  if (floored > MAX_RUNNER_JOB_TTL_SECONDS) {
    console.warn(
      `[agents] runner job ttl ${floored}s from ${source} above maximum; clamping to ${MAX_RUNNER_JOB_TTL_SECONDS}s`,
    )
    return MAX_RUNNER_JOB_TTL_SECONDS
  }
  return floored
}

const resolveRunnerJobTtlSeconds = (runtimeConfig: Record<string, unknown>) => {
  const override = parseOptionalNumber(runtimeConfig.ttlSecondsAfterFinished)
  if (override !== undefined) {
    return normalizeRunnerJobTtlSeconds(override, 'spec.runtime.config.ttlSecondsAfterFinished')
  }
  return normalizeRunnerJobTtlSeconds(
    resolveAgentRunnerDefaultsConfig(process.env).jobTtlSeconds,
    'AGENTS_AGENT_RUNNER_JOB_TTL_SECONDS',
  )
}

const resolveRunnerLogRetentionSeconds = (runtimeConfig: Record<string, unknown>) => {
  const override = parseOptionalNumber(runtimeConfig.logRetentionSeconds)
  if (override !== undefined) {
    return Math.max(0, Math.floor(override))
  }
  return Math.max(0, resolveAgentRunnerDefaultsConfig(process.env).logRetentionSeconds)
}
export const makeName = (base: string, suffix: string) => {
  const normalized = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  const combined = `${normalized}-${suffix}`.replace(/^-+|-+$/g, '')
  if (combined.length <= 63) return combined
  const hash = createHash('sha1').update(combined).digest('hex').slice(0, 8)
  const trimmed = combined.slice(0, 63 - hash.length - 1)
  return `${trimmed}-${hash}`
}

export const normalizeLabelValue = (value: string) => {
  const normalized = value.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-')
  const trimmed = normalized.replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9]+$/, '')
  if (!trimmed) return 'unknown'
  return trimmed.length <= 63 ? trimmed : trimmed.slice(0, 63)
}

export const buildRunSpecContext = (
  agentRun: Record<string, unknown>,
  agent: Record<string, unknown> | null,
  implementation: Record<string, unknown>,
  parameters: Record<string, string>,
  memory: Record<string, unknown> | null,
  vcs?: Record<string, unknown> | null,
) => {
  const metadata = asRecord(agentRun.metadata) ?? {}
  const agentSpec = asRecord(agent?.spec) ?? {}
  return {
    agentRun: {
      name: asString(metadata.name) ?? '',
      uid: asString(metadata.uid) ?? '',
      namespace: asString(metadata.namespace) ?? '',
    },
    agent: {
      name: asString(readNested(agent, ['metadata', 'name'])) ?? '',
      config: asRecord(agentSpec.config) ?? {},
      env: Array.isArray(agentSpec.env) ? agentSpec.env : [],
    },
    implementation,
    parameters,
    inputs: parameters,
    memory: memory ?? {},
    vcs: vcs ?? {},
  }
}

export const resolveRunnerServiceAccount = (
  runtimeConfig: Record<string, unknown>,
  provider: Record<string, unknown> | null = null,
) =>
  resolveEffectiveServiceAccount(
    { runtime: { config: runtimeConfig } },
    provider,
    resolveAgentRunnerDefaultsConfig(process.env).serviceAccount,
  )

const parseProviderServiceAccountToken = (value: unknown) => {
  const raw = asRecord(value)
  if (!raw) throw new Error('AgentProvider workload service account token must be an object')
  const audience = asString(raw.audience)?.trim()
  const expirationSeconds = parseOptionalNumber(raw.expirationSeconds)
  const mountPath = asString(raw.mountPath)?.trim().replace(/\/+$/, '')
  if (!audience || audience.length > 253)
    throw new Error('AgentProvider workload serviceAccountToken.audience is invalid')
  if (
    !expirationSeconds ||
    !Number.isInteger(expirationSeconds) ||
    expirationSeconds < 600 ||
    expirationSeconds > 3600
  ) {
    throw new Error('AgentProvider workload serviceAccountToken.expirationSeconds must be between 600 and 3600')
  }
  if (
    !mountPath ||
    !/^\/(?:[^/]+\/)*[^/]+$/.test(mountPath) ||
    mountPath.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error('AgentProvider workload serviceAccountToken.mountPath must be an absolute non-root path')
  }
  return {
    audience,
    expirationSeconds,
    mountPath,
  }
}

const normalizeResourceQuantityMap = (value: unknown) => {
  const resourceMap = asRecord(value)
  if (!resourceMap) return {}
  return Object.fromEntries(
    Object.entries(resourceMap)
      .map(([key, quantity]) => {
        const normalizedKey = key.trim()
        const normalizedQuantity = asString(quantity)?.trim()
        return normalizedKey && normalizedQuantity ? [normalizedKey, normalizedQuantity] : null
      })
      .filter((entry): entry is [string, string] => entry !== null),
  )
}

const resourceQuantityBytes = (quantity: string | undefined) => {
  if (!quantity) return 0
  // The client only accepts integer magnitudes with a suffix (e.g. 1Gi, not 1.5Gi).
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([a-zA-Z]+)$/.exec(quantity)
  return match ? Number(match[1]) * Number(quantityToScalar(`1${match[2]}`)) : Number(quantityToScalar(quantity))
}

const resourceQuantityCpuCores = (quantity: string | undefined): number => {
  if (!quantity) return 0
  const trimmed = quantity.trim()
  const milliMatch = /^(\d+(?:\.\d+)?)m$/.exec(trimmed)
  const raw = milliMatch ? Number(milliMatch[1]) / 1000 : Number(trimmed)
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.max(1, Math.ceil(raw))
}

const buildJobResources = (
  workload: Record<string, unknown>,
  provider: Record<string, unknown>,
  runtimeConfig: Record<string, unknown>,
) => {
  const defaultResources = resolveAgentRunnerDefaultsConfig(process.env).resources ?? {}
  const providerWorkload = asRecord(readNested(provider, ['spec', 'workload'])) ?? {}
  const providerResources = asRecord(providerWorkload.resources) ?? {}
  const runtimeResources = asRecord(runtimeConfig.resources) ?? {}
  const workloadResources = asRecord(workload.resources) ?? {}
  const requests = {
    ...normalizeResourceQuantityMap(readNested(defaultResources, ['requests'])),
    ...normalizeResourceQuantityMap(readNested(providerResources, ['requests'])),
    ...normalizeResourceQuantityMap(readNested(runtimeResources, ['requests'])),
    ...normalizeResourceQuantityMap(readNested(workloadResources, ['requests'])),
  }
  const limits = {
    ...normalizeResourceQuantityMap(readNested(defaultResources, ['limits'])),
    ...normalizeResourceQuantityMap(readNested(providerResources, ['limits'])),
    ...normalizeResourceQuantityMap(readNested(runtimeResources, ['limits'])),
    ...normalizeResourceQuantityMap(readNested(workloadResources, ['limits'])),
  }
  return {
    ...(Object.keys(requests).length > 0 ? { requests } : {}),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
  }
}

const isPositiveIntegerQuantity = (quantity: string | undefined) =>
  typeof quantity === 'string' && /^[1-9]\d*$/.test(quantity.trim())

const requestsNvidiaGpu = (resources: { requests?: Record<string, string>; limits?: Record<string, string> }) =>
  isPositiveIntegerQuantity(resources.limits?.['nvidia.com/gpu']) ||
  isPositiveIntegerQuantity(resources.requests?.['nvidia.com/gpu'])

const NVIDIA_HOST_LIBRARY_DIR = '/usr/local/lib'

const ensureNvidiaGpuLibraryPath = (entries: EnvVar[]): EnvVar[] => {
  let index = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.name === 'LD_LIBRARY_PATH') {
      index = i
      break
    }
  }
  if (index === -1) {
    return [...entries, { name: 'LD_LIBRARY_PATH', value: NVIDIA_HOST_LIBRARY_DIR }]
  }
  const existing = entries[index]!
  if (typeof existing.value !== 'string') return entries
  const segments = existing.value.split(':').filter((segment) => segment.length > 0)
  if (segments.includes(NVIDIA_HOST_LIBRARY_DIR)) return entries
  const next = [...entries]
  next[index] = { ...existing, value: [...segments, NVIDIA_HOST_LIBRARY_DIR].join(':') }
  return next
}

const ensureNvidiaGpuToleration = (tolerations: unknown[] | null) => {
  const existing = tolerations ? [...tolerations] : []
  const hasGpuToleration = existing.some((entry) => {
    const record = asRecord(entry)
    return record?.key === 'nvidia.com/gpu' && (record.effect === undefined || record.effect === 'NoSchedule')
  })
  if (!hasGpuToleration) {
    existing.push({ effect: 'NoSchedule', key: 'nvidia.com/gpu', operator: 'Exists' })
  }
  return existing
}

const buildProviderSecretEnv = (providerSpec: Record<string, unknown>): EnvVar[] => {
  const secretEnv = resolveProviderSecretEnv(providerSpec)
  return secretEnv
    .map((entry): EnvVar | null => {
      const record = asRecord(entry)
      if (!record) return null
      const name = asString(record.name)?.trim()
      const secretName = asString(record.secretName)?.trim()
      const key = asString(record.key)?.trim()
      if (!name || !secretName || !key) return null
      const envVar: EnvVar = {
        name,
        valueFrom: {
          secretKeyRef: {
            name: secretName,
            key,
            ...(record.optional === true ? { optional: true } : {}),
          },
        },
      }
      return envVar
    })
    .filter((entry): entry is EnvVar => entry !== null)
}

const { buildEventPayload } = createImplementationContractTools(resolveParam)

const isAgentRunnerBinary = (binary: string | null) =>
  !binary || binary === '/usr/local/bin/agent-runner' || binary.endsWith('/agent-runner')

const resolveProviderAdapterType = (providerSpec: Record<string, unknown>): 'codex-app-server' | 'agy-cli' | 'exec' => {
  const explicitType = asString(readNested(providerSpec, ['adapter', 'type']))
  if (explicitType === 'exec') return 'exec'
  if (explicitType === 'agy-cli') return 'agy-cli'
  if (explicitType === 'codex-app-server') return 'codex-app-server'
  return isAgentRunnerBinary(asString(providerSpec.binary)) ? 'codex-app-server' : 'exec'
}

const resolveEffectiveProviderOutputArtifacts = (providerSpec: Record<string, unknown>): unknown[] => {
  if (resolveProviderAdapterType(providerSpec) === 'exec') {
    const explicitExecArtifacts = readNested(providerSpec, ['adapter', 'exec', 'outputArtifacts'])
    if (Array.isArray(explicitExecArtifacts)) {
      return explicitExecArtifacts
    }
  }
  return Array.isArray(providerSpec.outputArtifacts) ? providerSpec.outputArtifacts : []
}

const normalizeProviderOutputArtifacts = (
  providerSpec: Record<string, unknown>,
  context?: Record<string, unknown>,
): DeclaredOutputArtifact[] => {
  const outputArtifacts = resolveEffectiveProviderOutputArtifacts(providerSpec)
  const render = (value: string) => (context ? renderTemplate(value, context) : value)
  return outputArtifacts
    .map((artifact): DeclaredOutputArtifact | null => {
      const record = asRecord(artifact)
      const name = asString(record?.name)?.trim()
      if (!name) return null
      const path = asString(record?.path)
      const key = asString(record?.key)
      const url = asString(record?.url)
      return {
        name,
        ...(path ? { path: render(path) } : {}),
        ...(key ? { key: render(key) } : {}),
        ...(url ? { url: render(url) } : {}),
      }
    })
    .filter((artifact): artifact is DeclaredOutputArtifact => artifact !== null)
}

export const renderProviderOutputArtifacts = (
  providerSpec: Record<string, unknown>,
  context: Record<string, unknown>,
): Array<Record<string, unknown>> => normalizeProviderOutputArtifacts(providerSpec, context)

const runScopeFromContext = (context: Record<string, unknown>): RunArtifactScope | null => {
  const agentRun = asRecord(context.agentRun)
  const namespace = asString(agentRun?.namespace)?.trim() ?? ''
  const name = asString(agentRun?.name)?.trim() ?? ''
  const uid = asString(agentRun?.uid)?.trim() ?? ''
  if (!namespace || !name || !uid) return null
  return { namespace, name, uid }
}

export const resolveRunOutputArtifacts = (
  providerSpec: Record<string, unknown>,
  context: Record<string, unknown>,
  parameters: Record<string, string>,
) => {
  const renderedProvider = normalizeProviderOutputArtifacts(providerSpec, context)
  const rawProvider = normalizeProviderOutputArtifacts(providerSpec)
  const parameterArtifacts = parseDeclaredOutputArtifactsParameter(
    parameters[RUNNER_ARTIFACT_PARAM_KEY],
    runScopeFromContext(context),
  )
  return {
    declaredArtifacts: mergeDeclaredOutputArtifacts(renderedProvider, parameterArtifacts) as Array<
      Record<string, unknown>
    >,
    runnerProviderOutputArtifacts: mergeDeclaredOutputArtifacts(rawProvider, parameterArtifacts),
  }
}

export const buildRunSpec = (
  agentRun: Record<string, unknown>,
  agent: Record<string, unknown> | null,
  implementation: Record<string, unknown>,
  parameters: Record<string, string>,
  memory: Record<string, unknown> | null,
  artifacts?: Array<Record<string, unknown>>,
  providerName?: string,
  vcs?: Record<string, unknown> | null,
  systemPrompt?: string | null,
) => {
  const context = buildRunSpecContext(agentRun, agent, implementation, parameters, memory, vcs ?? null)
  const eventPayload = buildEventPayload(implementation, parameters)
  const goal = resolveRunGoal(agentRun)
  return {
    provider: providerName ?? asString(readNested(agent, ['spec', 'providerRef', 'name'])) ?? '',
    agentRun: context.agentRun,
    implementation,
    parameters,
    memory:
      memory == null
        ? null
        : {
            type: asString(readNested(memory, ['spec', 'type'])) ?? 'custom',
            connectionRef: asString(readNested(memory, ['spec', 'connection', 'secretRef', 'name'])) ?? '',
          },
    artifacts: artifacts ?? [],
    ...(vcs ? { vcs } : {}),
    ...(goal ? { goal } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...eventPayload,
  }
}

const buildVolumeSpecs = (workload: Record<string, unknown>, provider: Record<string, unknown>) => {
  const providerVolumes = readNested(provider, ['spec', 'workload', 'volumes'])
  const volumes = [
    ...(Array.isArray(providerVolumes) ? providerVolumes : []),
    ...(Array.isArray(workload.volumes) ? workload.volumes : []),
  ]
  const volumeSpecs: Array<{ name: string; spec: Record<string, unknown> }> = []
  const volumeMounts: Array<Record<string, unknown>> = []

  for (const volume of volumes) {
    const type = asString(volume.type)
    const name = asString(volume.name)
    const mountPath = asString(volume.mountPath)
    if (!type || !name || !mountPath) continue
    const readOnly = Boolean(volume.readOnly)

    if (type === 'emptyDir') {
      const emptyDir: Record<string, unknown> = {}
      const medium = asString(volume.medium)
      if (medium) emptyDir.medium = medium
      const sizeLimit = asString(volume.sizeLimit)
      if (sizeLimit) emptyDir.sizeLimit = sizeLimit
      volumeSpecs.push({ name, spec: { emptyDir } })
    }

    if (type === 'pvc') {
      const claimName = asString(volume.claimName)
      if (claimName) {
        volumeSpecs.push({ name, spec: { persistentVolumeClaim: { claimName, readOnly } } })
      }
    }

    if (type === 'secret') {
      const secretName = asString(volume.secretName)
      if (secretName) {
        volumeSpecs.push({ name, spec: { secret: { secretName } } })
      }
    }

    volumeMounts.push({ name, mountPath, readOnly })
  }

  return { volumeSpecs, volumeMounts }
}

const hasVolumeMountAtPath = (mounts: readonly Record<string, unknown>[] | undefined, mountPath: string) =>
  (mounts ?? []).some((mount) => asString(mount.mountPath) === mountPath)

const createInputFilesConfigMap = async (
  kube: ReturnType<typeof createKubernetesClient>,
  namespace: string,
  agentRun: Record<string, unknown>,
  inputFiles: Array<{ path: string; content: string }>,
  labels: Record<string, string>,
  suffix?: string,
) => {
  if (inputFiles.length === 0) return null
  const metadata = asRecord(agentRun.metadata) ?? {}
  const uid = asString(metadata.uid)
  const runName = asString(metadata.name) ?? 'agentrun'
  const configName = makeName(runName, suffix ? `inputs-${suffix}` : 'inputs')
  const data: Record<string, string> = {}
  inputFiles.forEach((file, index) => {
    data[`input-${index}`] = file.content
  })
  const configMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: configName,
      namespace,
      labels: { ...labels },
      ...(uid
        ? {
            ownerReferences: [
              {
                apiVersion: 'agents.proompteng.ai/v1alpha1',
                kind: 'AgentRun',
                name: runName,
                uid,
              },
            ],
          }
        : {}),
    },
    data,
  }
  await kube.apply(configMap)
  return { name: configName, files: inputFiles }
}

const createRunSpecConfigMap = async (
  kube: ReturnType<typeof createKubernetesClient>,
  namespace: string,
  agentRun: Record<string, unknown>,
  runSpec: Record<string, unknown>,
  labels: Record<string, string>,
  suffix?: string,
  agentRunnerSpec?: Record<string, unknown>,
) => {
  const metadata = asRecord(agentRun.metadata) ?? {}
  const uid = asString(metadata.uid)
  const runName = asString(metadata.name) ?? 'agentrun'
  const configName = makeName(runName, suffix ? `spec-${suffix}` : 'spec')
  const data: Record<string, string> = {
    'run.json': JSON.stringify(runSpec, null, 2),
  }
  if (agentRunnerSpec) {
    data['agent-runner.json'] = JSON.stringify(agentRunnerSpec, null, 2)
  }
  const configMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: configName,
      namespace,
      labels: { ...labels },
      ...(uid
        ? {
            ownerReferences: [
              {
                apiVersion: 'agents.proompteng.ai/v1alpha1',
                kind: 'AgentRun',
                name: runName,
                uid,
              },
            ],
          }
        : {}),
    },
    data,
  }
  await kube.apply(configMap)
  return configName
}

const sanitizeProviderAdapterForRunner = (adapter: Record<string, unknown>) => {
  const { secretEnv: _secretEnv, codex, agy, ...rest } = adapter
  const codexRecord = asRecord(codex)
  const agyRecord = asRecord(agy)
  return {
    ...rest,
    ...(codexRecord ? { codex: (({ secretEnv: _codexSecretEnv, ...codexRest }) => codexRest)(codexRecord) } : {}),
    ...(agyRecord ? { agy: (({ secretEnv: _agySecretEnv, ...agyRest }) => agyRest)(agyRecord) } : {}),
  }
}

const DEFAULT_CODEX_APP_SERVER_MODEL = 'gpt-6.3-astra'
const DEFAULT_CODEX_APP_SERVER_EFFORT = 'high'
const DEFAULT_CODEX_APP_SERVER_SANDBOX = 'danger-full-access'
const DEFAULT_CODEX_APP_SERVER_APPROVAL = 'never'
const DEFAULT_CODEX_APP_SERVER_THREAD_CONFIG = { mcp_servers: {}, web_search: 'live' }
const DEFAULT_AGY_CLI_LOCATION = 'global'
const DEFAULT_GEMINI_HOME = '/root/.gemini'
// Keep AGY private OAuth/session state in per-Pod RAM (medium: Memory), sized
// above the 1 GiB Codex auth home so SQLite WAL, transcripts, and brain scratch
// files stay bounded without hitting ENOSPC on long AgentRuns.
const DEFAULT_GEMINI_HOME_TMPFS_GIB = 4

const compactRecord = (record: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined))

const buildRunnerTemplateContext = (runSpec: Record<string, unknown>, parameters: Record<string, string>) => ({
  ...runSpec,
  run: runSpec,
  parameters,
  inputs: parameters,
})

const renderOptionalString = (value: unknown, context: Record<string, unknown>) => {
  const text = asString(value)
  if (text == null) return undefined
  return renderTemplate(text, context)
}

const renderOptionalStringArray = (value: unknown, context: Record<string, unknown>) => {
  if (!Array.isArray(value)) return undefined
  return value.map((entry) => renderTemplate(String(entry), context))
}

const copyBoolean = (value: unknown) => (typeof value === 'boolean' ? value : undefined)

const resolveCodexThreadConfig = (value: unknown) => {
  if (value === null) return null
  return asRecord(value) ?? DEFAULT_CODEX_APP_SERVER_THREAD_CONFIG
}

const resolveCodexPrompt = (
  codex: Record<string, unknown>,
  runSpec: Record<string, unknown>,
  context: Record<string, unknown>,
) => {
  const renderedPrompt = renderOptionalString(codex.prompt, context)?.trim()
  if (renderedPrompt) return renderedPrompt

  const candidates = [
    runSpec.prompt,
    readNested(runSpec, ['implementation', 'text']),
    readNested(runSpec, ['implementation', 'summary']),
    runSpec.issueBody,
    readNested(runSpec, ['event', 'body']),
  ]
  for (const candidate of candidates) {
    const text = asString(candidate)?.trim()
    if (text) return text
  }
  return JSON.stringify(runSpec, null, 2)
}

const buildCodexAppServerAdapterForRunner = (
  runSpec: Record<string, unknown>,
  parameters: Record<string, string>,
  providerSpec: Record<string, unknown>,
  options: {
    systemPromptPath?: string
    systemPromptExpectedHash?: string | null
    memoryMcpUrl?: string
    memoryReadOnly?: boolean
    deploymentMcpUrl?: string
  } = {},
) => {
  const explicitAdapter = asRecord(providerSpec.adapter) ?? {}
  const codex = asRecord(explicitAdapter.codex) ?? {}
  const context = buildRunnerTemplateContext(runSpec, parameters)
  const effortKey = parameters.reasoningEffort === undefined ? 'effort' : 'reasoningEffort'
  const effort = steeringReasoningEffortSchema.optional().safeParse(parameters[effortKey])
  if (!effort.success) {
    throw new Error(`parameters.${effortKey} must be one of: ${steeringReasoningEffortSchema.options.join(', ')}`)
  }
  const renderedBaseInstructions = renderOptionalString(codex.baseInstructions, context)
  const bootstrapTimeoutMs = parseOptionalNumber(codex.bootstrapTimeoutMs)
  const threadConfig = resolveCodexThreadConfig(codex.threadConfig)
  const rawPrompt = resolveCodexPrompt(codex, runSpec, context)
  const memoryPrompt = options.memoryMcpUrl ? withMemoryProtocol(rawPrompt, options.memoryReadOnly) : rawPrompt
  const prompt = options.deploymentMcpUrl ? withDeploymentProtocol(memoryPrompt) : memoryPrompt
  const projectedMcpServers = {
    ...(options.memoryMcpUrl
      ? {
          [MEMORY_MCP_SERVER]: {
            ...memoryMcpBridge(options.memoryMcpUrl),
            required: false,
            startup_timeout_sec: 15,
            tool_timeout_sec: 155,
          },
        }
      : {}),
    ...(options.deploymentMcpUrl
      ? {
          [DEPLOYMENT_MCP_SERVER]: {
            ...deploymentMcpBridge(options.deploymentMcpUrl),
            required: false,
            startup_timeout_sec: 15,
            tool_timeout_sec: 135,
          },
        }
      : {}),
  }

  return {
    type: 'codex-app-server',
    codex: compactRecord({
      binaryPath: renderOptionalString(codex.binaryPath, context),
      cliConfigOverrides: renderOptionalStringArray(codex.cliConfigOverrides, context),
      cwd: renderOptionalString(codex.cwd, context),
      model: renderOptionalString(codex.model, context) ?? DEFAULT_CODEX_APP_SERVER_MODEL,
      effort: effort.data ?? renderOptionalString(codex.effort, context) ?? DEFAULT_CODEX_APP_SERVER_EFFORT,
      sandbox: renderOptionalString(codex.sandbox, context) ?? DEFAULT_CODEX_APP_SERVER_SANDBOX,
      approval: renderOptionalString(codex.approval, context) ?? DEFAULT_CODEX_APP_SERVER_APPROVAL,
      threadId: renderOptionalString(codex.threadId, context),
      threadConfig:
        Object.keys(projectedMcpServers).length > 0
          ? {
              ...threadConfig,
              mcp_servers: {
                ...asRecord(threadConfig?.mcp_servers),
                ...projectedMcpServers,
              },
            }
          : threadConfig,
      experimentalRawEvents: copyBoolean(codex.experimentalRawEvents),
      persistExtendedHistory: copyBoolean(codex.persistExtendedHistory),
      bootstrapTimeoutMs,
      baseInstructions: renderedBaseInstructions,
      developerInstructions: renderOptionalString(codex.developerInstructions, context),
      prompt,
      goal: asRecord(codex.goal) ?? undefined,
      systemPromptPath: options.systemPromptPath,
      systemPromptExpectedHash: options.systemPromptExpectedHash ?? undefined,
    }),
  }
}

const buildAgyCliAdapterForRunner = (
  runSpec: Record<string, unknown>,
  parameters: Record<string, string>,
  providerSpec: Record<string, unknown>,
  options: {
    systemPromptPath?: string
    systemPromptExpectedHash?: string | null
    memoryMcpUrl?: string
    memoryReadOnly?: boolean
    deploymentMcpUrl?: string
  } = {},
) => {
  const explicitAdapter = asRecord(providerSpec.adapter) ?? {}
  const agy = asRecord(explicitAdapter.agy) ?? {}
  const context = buildRunnerTemplateContext(runSpec, parameters)
  const rawSettings =
    typeof agy.settings === 'string'
      ? renderOptionalString(agy.settings, context)
      : (asRecord(agy.settings) ?? undefined)
  let parsedProviderSettings: Record<string, unknown> | undefined
  let passthroughSettingsString: string | undefined
  if (typeof rawSettings === 'string') {
    const trimmed = rawSettings.trim()
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (asRecord(parsed)) {
          parsedProviderSettings = asRecord(parsed) ?? undefined
        } else {
          passthroughSettingsString = rawSettings
        }
      } catch {
        passthroughSettingsString = rawSettings
      }
    }
  } else {
    parsedProviderSettings = rawSettings
  }
  const prompt = resolveCodexPrompt(agy, runSpec, context)
  if (agy.adcAuth !== undefined && typeof agy.adcAuth !== 'boolean') {
    throw new Error('agy-cli adapter adcAuth must be a boolean')
  }
  const adcAuth = agy.adcAuth === true
  const quotaProject = renderOptionalString(agy.quotaProject, context)
  const credentialsEnvVar = renderOptionalString(agy.credentialsEnvVar, context)
  if (agy.quotaProject !== undefined && !quotaProject?.trim()) {
    throw new Error('agy-cli adapter quotaProject must be a non-empty string when provided')
  }
  if (agy.credentialsEnvVar !== undefined && !credentialsEnvVar?.trim()) {
    throw new Error('agy-cli adapter credentialsEnvVar must be a non-empty string when provided')
  }
  if (!adcAuth && (quotaProject !== undefined || credentialsEnvVar !== undefined)) {
    throw new Error('agy-cli adapter quotaProject and credentialsEnvVar require explicit adcAuth: true')
  }

  const resolvedModel = resolveAgyProviderAdapterConfig({
    providerModel: renderOptionalString(agy.model, context),
    providerEffort: renderOptionalString(agy.effort, context),
    providerSettings: parsedProviderSettings,
    adcAuth,
    parameters,
  })
  if (passthroughSettingsString && resolvedModel.orchestrator) {
    throw new Error(
      'agy-cli adapter.settings must be a JSON object or JSON object string when configuring Orchestrator settings',
    )
  }
  const settings = resolvedModel.settings ?? passthroughSettingsString

  return {
    type: 'agy-cli',
    agy: compactRecord({
      binaryPath: renderOptionalString(agy.binaryPath, context),
      cwd: renderOptionalString(agy.cwd, context),
      model: resolvedModel.model,
      effort: resolvedModel.effort,
      agent: renderOptionalString(agy.agent, context),
      mode: renderOptionalString(agy.mode, context),
      printTimeout: renderOptionalString(agy.printTimeout, context),
      dangerouslySkipPermissions: copyBoolean(agy.dangerouslySkipPermissions) ?? true,
      disableSlashCommands: copyBoolean(agy.disableSlashCommands),
      settings,
      baseInstructions: renderOptionalString(agy.baseInstructions, context),
      prompt: (() => {
        const memoryPrompt = options.memoryMcpUrl ? withMemoryProtocol(prompt, options.memoryReadOnly) : prompt
        return options.deploymentMcpUrl ? withDeploymentProtocol(memoryPrompt) : memoryPrompt
      })(),
      systemPromptPath: options.systemPromptPath,
      systemPromptExpectedHash: options.systemPromptExpectedHash ?? undefined,
      adcAuth,
      quotaProject,
      location: adcAuth
        ? (renderOptionalString(agy.location, context) ?? DEFAULT_AGY_CLI_LOCATION)
        : renderOptionalString(agy.location, context),
      credentialsEnvVar,
      threadId: renderOptionalString(agy.threadId, context),
    }),
  }
}

const buildExecAdapterForRunner = (
  providerSpec: Record<string, unknown>,
  outputArtifacts: readonly DeclaredOutputArtifact[],
) => {
  const explicitAdapter = asRecord(providerSpec.adapter)
  if (!explicitAdapter) {
    const binary = asString(providerSpec.binary)
    return {
      type: 'exec',
      exec: {
        binary,
        ...(Array.isArray(providerSpec.argsTemplate) ? { argsTemplate: providerSpec.argsTemplate } : {}),
        ...(asRecord(providerSpec.envTemplate) ? { envTemplate: providerSpec.envTemplate } : {}),
        ...(Array.isArray(providerSpec.inputFiles) ? { inputFiles: providerSpec.inputFiles } : {}),
        ...(outputArtifacts.length > 0 ? { outputArtifacts } : {}),
      },
    }
  }
  const sanitized: Record<string, unknown> = sanitizeProviderAdapterForRunner(explicitAdapter)
  const explicitExec = asRecord(sanitized.exec)
  if (!explicitExec) return sanitized
  const { outputArtifacts: _ignoredExplicitArtifacts, ...execRest } = explicitExec
  return {
    ...sanitized,
    exec: {
      ...execRest,
      ...(outputArtifacts.length > 0 ? { outputArtifacts } : {}),
    },
  }
}

const buildAgentRunnerSpec = (
  runSpec: Record<string, unknown>,
  parameters: Record<string, string>,
  providerName: string,
  logRetentionSeconds: number,
  providerSpec: Record<string, unknown>,
  options: {
    systemPromptPath?: string
    systemPromptExpectedHash?: string | null
    memoryMcpUrl?: string
    memoryReadOnly?: boolean
    deploymentMcpUrl?: string
    outputArtifacts?: DeclaredOutputArtifact[]
  } = {},
) => {
  const outputArtifacts = options.outputArtifacts ?? normalizeProviderOutputArtifacts(providerSpec)
  const adapterType = resolveProviderAdapterType(providerSpec)
  const adapter =
    adapterType === 'codex-app-server'
      ? buildCodexAppServerAdapterForRunner(runSpec, parameters, providerSpec, options)
      : adapterType === 'agy-cli'
        ? buildAgyCliAdapterForRunner(runSpec, parameters, providerSpec, options)
        : buildExecAdapterForRunner(providerSpec, outputArtifacts)

  return {
    schemaVersion: 'agents.proompteng.ai/runner/v1',
    provider: providerName,
    inputs: parameters,
    ...(asRecord(runSpec.goal) ? { goal: runSpec.goal } : {}),
    payloads: {
      eventFilePath: '/workspace/run.json',
    },
    artifacts: {
      statusPath: '/workspace/.agent/status.json',
      resultPath: '/workspace/.agent/result.json',
      logPath: '/workspace/.agent/runner.log',
      logRetentionSeconds,
    },
    ...(outputArtifacts.length > 0 ? { providerSpec: { outputArtifacts } } : {}),
    adapter,
  }
}

export const applyJobTtlAfterStatus = async (
  kube: ReturnType<typeof createKubernetesClient>,
  job: Record<string, unknown>,
  namespace: string,
  runtimeConfig: Record<string, unknown>,
) => {
  const ttlSeconds = resolveRunnerJobTtlSeconds(runtimeConfig)
  if (ttlSeconds === null) return
  const name = asString(readNested(job, ['metadata', 'name'])) ?? ''
  if (!name) return
  const currentTtl = parseOptionalNumber(readNested(job, ['spec', 'ttlSecondsAfterFinished']))
  if (currentTtl === ttlSeconds) return
  await kube.patch('job', name, namespace, { spec: { ttlSecondsAfterFinished: ttlSeconds } })
}

export const AGENT_RUN_SPEC_HASH_ANNOTATION = 'agents.proompteng.ai/spec-hash'

export const getJobAcceptanceSpecHash = (job: Record<string, unknown>) =>
  asString(readNested(job, ['metadata', 'annotations', AGENT_RUN_SPEC_HASH_ANNOTATION]))

export type DurableWorkflowStepLaunchSpec = {
  workspace: { claimName: string; workspaceUid: string }
  identity: WorkflowStepIdentity
  inputDigest: string
  fence: WriterFence
  restateInvocationId?: string
  priorResultRef?: OpaqueResultRef
}

export type SubmitJobRunOptions = {
  nameSuffix?: string
  labels?: Record<string, string>
  workload?: Record<string, unknown>
  parameters?: Record<string, string>
  runtimeConfig?: Record<string, unknown>
  vcs?: VcsResolution
  systemPrompt?: string | null
  systemPromptHash?: string | null
  systemPromptRef?: SystemPromptRef | null
  specHash?: string | null
  providerAuthorizer?: AgentProviderAuthorizer
  durableAttempt?: DurableAttemptLaunchSpec
  durableWorkflowStep?: DurableWorkflowStepLaunchSpec
  allowSwarmDurable?: boolean
  swarmStore?: SwarmStore
}

export const isJobOwnedByAgentRun = (job: Record<string, unknown>, agentRun: Record<string, unknown>) => {
  const name = asString(readNested(agentRun, ['metadata', 'name']))
  const labels = asRecord(readNested(job, ['metadata', 'labels'])) ?? {}
  if (!name || asString(labels['agents.proompteng.ai/agent-run']) !== name) return false

  const uid = asString(readNested(agentRun, ['metadata', 'uid']))
  if (!uid) return true
  const labeledUid = asString(labels['agents.proompteng.ai/run-uid'])
  const owners = readNested(job, ['metadata', 'ownerReferences'])
  const owner = Array.isArray(owners) ? owners.map(asRecord).find((entry) => entry?.kind === 'AgentRun') : null
  if ((labeledUid && labeledUid !== uid) || (owner && (owner.name !== name || owner.uid !== uid))) return false
  return labeledUid === uid || owner?.uid === uid
}

type ExpectedExistingDurableAttempt = {
  attemptGeneration: number
  operationId: string
  inputDigest: string
  stepInputDigest?: string
  restateInvocationId?: string
  workspaceUid?: string
  resumeCheckpoint?: DurableResumeCheckpointBinding | null
  allowRetryWithoutCheckpoint?: boolean
}

const getExistingAgentRunJobRef = async (
  kube: ReturnType<typeof createKubernetesClient>,
  jobName: string,
  namespace: string,
  agentRun: Record<string, unknown>,
  runtimeType: 'job' | 'workflow',
  durable = false,
  expectedAttempt?: ExpectedExistingDurableAttempt,
) => {
  const existing = await kube.get('job', jobName, namespace)
  if (!existing) return null

  if (!isJobOwnedByAgentRun(existing, agentRun)) {
    throw new Error(`job ${namespace}/${jobName} already exists but is not owned by this AgentRun`)
  }

  const durableRef = durableJobReference(existing)
  if (durable && (!durableRef.restateInvocationId || !durableRef.workspaceUid)) {
    throw new Error(`job ${namespace}/${jobName} is missing Restate durable execution metadata`)
  }

  const existingSpecHash = getJobAcceptanceSpecHash(existing)
  if (durable && expectedAttempt) {
    if (expectedAttempt.restateInvocationId && durableRef.restateInvocationId !== expectedAttempt.restateInvocationId) {
      throw new Error(`job ${namespace}/${jobName} restateInvocationId does not match expected durable attempt`)
    }
    if (expectedAttempt.workspaceUid && durableRef.workspaceUid !== expectedAttempt.workspaceUid) {
      throw new Error(`job ${namespace}/${jobName} workspaceUid does not match pinned durable workspace`)
    }
    if (existingSpecHash && existingSpecHash !== expectedAttempt.inputDigest) {
      throw new Error(`job ${namespace}/${jobName} spec hash does not match expected durable input digest`)
    }
    if (expectedAttempt.stepInputDigest) {
      const existingStepDigest = asString(
        readNested(existing, ['metadata', 'annotations', WORKFLOW_INPUT_DIGEST_ANNOTATION]),
      )
      if (existingStepDigest !== expectedAttempt.stepInputDigest) {
        throw new Error(`job ${namespace}/${jobName} workflow step input digest does not match expected durable step`)
      }
    }
    if (expectedAttempt.attemptGeneration > 1) {
      const missingRequiredCheckpoint =
        !expectedAttempt.allowRetryWithoutCheckpoint &&
        (!expectedAttempt.resumeCheckpoint ||
          durableRef.resumeCheckpointId !== expectedAttempt.resumeCheckpoint.checkpointId ||
          durableRef.resumeResultRef !== expectedAttempt.resumeCheckpoint.resultRef ||
          durableRef.resumeResultDigest !== expectedAttempt.resumeCheckpoint.resultDigest)
      if (
        durableRef.attemptGeneration !== expectedAttempt.attemptGeneration ||
        durableRef.operationId !== expectedAttempt.operationId ||
        existingSpecHash !== expectedAttempt.inputDigest ||
        missingRequiredCheckpoint
      ) {
        throw new Error(`job ${namespace}/${jobName} durable recovery metadata does not match expected attempt`)
      }
    } else {
      if (durableRef.attemptGeneration !== undefined && durableRef.attemptGeneration !== 1) {
        throw new Error(`job ${namespace}/${jobName} attempt generation does not match initial attempt`)
      }
      if (durableRef.operationId !== undefined && durableRef.operationId !== expectedAttempt.operationId) {
        throw new Error(`job ${namespace}/${jobName} operationId does not match expected initial operation`)
      }
    }
  }

  return buildRuntimeRef(runtimeType, jobName, namespace, {
    uid: asString(readNested(existing, ['metadata', 'uid'])),
    ...durableRef,
    ...(durable && existingSpecHash ? { inputDigest: existingSpecHash } : {}),
  })
}

const isKubeNotFoundMessage = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  const normalized = message.toLowerCase()
  return normalized.includes('notfound') || normalized.includes(' not found')
}

export const getMountedConfigMapNames = (job: Record<string, unknown>) => {
  const volumes = readNested(job, ['spec', 'template', 'spec', 'volumes'])
  if (!Array.isArray(volumes)) return []

  const names = new Set<string>()
  for (const volume of volumes) {
    const record = asRecord(volume)
    const configMap = asRecord(record?.configMap)
    const name = asString(configMap?.name)?.trim()
    if (name) names.add(name)
  }

  return [...names].sort()
}

export const verifyJobConfigMaps = async (
  kube: Pick<ReturnType<typeof createKubernetesClient>, 'get'>,
  job: Record<string, unknown>,
  namespace: string,
): Promise<{ ok: true; names: string[] } | { ok: false; names: string[]; missing: string[] }> => {
  const names = getMountedConfigMapNames(job)
  if (names.length === 0) return { ok: true, names }

  const missing: string[] = []
  for (const name of names) {
    try {
      const configMap = await kube.get('configmap', name, namespace)
      if (!configMap) missing.push(name)
    } catch (error) {
      if (isKubeNotFoundMessage(error)) {
        missing.push(name)
        continue
      }
      throw error
    }
  }

  return missing.length === 0 ? { ok: true, names } : { ok: false, names, missing }
}

export const submitJobRun = async (
  kube: ReturnType<typeof createKubernetesClient>,
  agentRun: Record<string, unknown>,
  agent: Record<string, unknown>,
  provider: Record<string, unknown>,
  implementation: Record<string, unknown>,
  memory: Record<string, unknown> | null,
  namespace: string,
  workloadImage: string,
  runtimeType: 'job' | 'workflow',
  options: SubmitJobRunOptions = {},
) => {
  const workload = options.workload ?? asRecord(readNested(agentRun, ['spec', 'workload'])) ?? {}
  if (!workloadImage) {
    throw new Error(
      'spec.workload.image, AgentProvider.spec.workload.image, or AGENTS_AGENT_RUNNER_IMAGE is required for job runtime',
    )
  }

  const rawProviderSpec = asRecord(provider.spec) ?? {}
  const initialRuntimeConfig =
    options.runtimeConfig ?? asRecord(readNested(agentRun, ['spec', 'runtime', 'config'])) ?? {}
  const requestsRestateSwarm =
    initialRuntimeConfig.execution === RESTATE_EXECUTION_MODE &&
    Boolean(readNested(agentRun, ['metadata', 'labels', SWARM_LABEL]))
  const swarmDurable = requestsRestateSwarm
    ? await validateSwarmDurableLaunch(kube, agentRun, options.swarmStore ? { store: options.swarmStore } : undefined)
    : null
  const swarm = swarmDurable ?? (await validateSwarmLaunch(kube, agentRun))
  const adapterType = resolveProviderAdapterType(rawProviderSpec)
  const providerSpec = swarm ? projectSwarmAdapter(rawProviderSpec, adapterType, swarm.config) : rawProviderSpec
  const inputFiles = Array.isArray(providerSpec.inputFiles) ? providerSpec.inputFiles : []
  const binary = asString(providerSpec.binary) ?? '/usr/local/bin/agent-runner'
  const providerName = asString(readNested(provider, ['metadata', 'name'])) ?? ''
  const configuredMemoryUrl = process.env.AGENTS_MEMORY_MCP_URL?.trim()
  const memoryReadOnly =
    implementation.memoryReadOnly === true ||
    readNested(agentRun, ['metadata', 'annotations', MEMORY_ACCESS_ANNOTATION]) === 'read-only'
  const memoryAllowed = process.env.AGENTS_MEMORY_MCP_NAMESPACES?.split(',').some((name) => name.trim() === namespace)
  const memoryUrl =
    configuredMemoryUrl && memoryAllowed && asString(readNested(agentRun, ['metadata', 'uid']))
      ? memoryMcpUrl(configuredMemoryUrl).href
      : undefined
  const deploymentScope = parseAgentRunDeploymentScope(agentRun)
  const configuredDeploymentUrl = process.env.AGENTS_DEPLOYMENT_MCP_URL?.trim()
  const deploymentAllowed = process.env.AGENTS_DEPLOYMENT_MCP_NAMESPACES?.split(',').some(
    (name) => name.trim() === namespace,
  )
  let deploymentUrl: string | undefined
  if (deploymentScope) {
    if (!configuredDeploymentUrl || !deploymentAllowed || !asString(readNested(agentRun, ['metadata', 'uid']))) {
      throw new Error(
        'AgentRun carries a deployment scope annotation but Deployment MCP gateway is not enabled for this namespace or metadata.uid is missing',
      )
    }
    deploymentUrl = deploymentMcpUrl(configuredDeploymentUrl).href
  }
  if (
    swarm &&
    (runtimeType !== 'job' || !process.env.AGENTS_SWARM_RUNNER_URL || swarm.config.provider !== providerName)
  ) {
    throw new Error('Swarm AgentRun requires its configured provider, the Job runtime and a swarm gateway')
  }

  const parameters = options.parameters ?? resolveParameters(agentRun)
  const vcsContext = options.vcs?.context ?? null
  const vcsRuntime = options.vcs?.runtime ?? null
  const context = buildRunSpecContext(agentRun, agent, implementation, parameters, memory, vcsContext)
  const { declaredArtifacts: outputArtifacts, runnerProviderOutputArtifacts } = resolveRunOutputArtifacts(
    providerSpec,
    context,
    parameters,
  )

  const argsTemplate = Array.isArray(providerSpec.argsTemplate) ? providerSpec.argsTemplate : []
  const args = argsTemplate.map((arg) => renderTemplate(String(arg), context))

  const envTemplate = asRecord(providerSpec.envTemplate) ?? {}
  const env: EnvVar[] = Object.entries(envTemplate).map(([key, value]) => ({
    name: key,
    value: renderTemplate(String(value), context),
  }))
  env.push(...buildProviderSecretEnv(providerSpec))
  if (providerName) {
    env.push({ name: 'AGENT_PROVIDER', value: providerName })
  }
  if (vcsRuntime?.env?.length) {
    env.push(...vcsRuntime.env)
  }

  const baseRunSpec = buildRunSpec(
    agentRun,
    agent,
    implementation,
    parameters,
    memory,
    outputArtifacts,
    providerName,
    vcsContext,
    options.systemPrompt ?? null,
  )
  const runSpecMcpServers = {
    ...(memoryUrl ? { [MEMORY_MCP_SERVER]: memoryMcpDescriptor(memoryUrl) } : {}),
    ...(deploymentUrl ? { [DEPLOYMENT_MCP_SERVER]: deploymentMcpDescriptor(deploymentUrl) } : {}),
  }
  const execPrompt =
    adapterType === 'exec' && (memoryUrl || deploymentUrl)
      ? (() => {
          const basePrompt = resolveCodexPrompt({}, baseRunSpec, {})
          const withMem = memoryUrl ? withMemoryProtocol(basePrompt, memoryReadOnly) : basePrompt
          return deploymentUrl ? withDeploymentProtocol(withMem) : withMem
        })()
      : undefined
  const runSpec =
    Object.keys(runSpecMcpServers).length > 0
      ? {
          ...baseRunSpec,
          mcpServers: runSpecMcpServers,
          ...(execPrompt ? { prompt: execPrompt } : {}),
        }
      : baseRunSpec
  const runSecrets = parseStringList(readNested(agentRun, ['spec', 'secrets']))
  const envFrom = runSecrets.map((name) => ({ secretRef: { name } }))
  const usesControllerAuthSecret = providerUsesControllerAuthSecret(provider)
  const authSecret = usesControllerAuthSecret ? resolveAuthSecretConfig() : null
  const { volumeSpecs, volumeMounts } = buildVolumeSpecs(workload, provider)
  const blockedSecrets = collectBlockedSecrets(
    [
      ...runSecrets,
      ...env.map((entry) => asString(readNested(entry, ['valueFrom', 'secretKeyRef', 'name']))),
      ...[...volumeSpecs, ...(vcsRuntime?.volumes ?? [])].map((volume) =>
        asString(readNested(volume.spec, ['secret', 'secretName'])),
      ),
      authSecret?.name,
      options.systemPromptRef?.kind === 'Secret' ? options.systemPromptRef.name : null,
    ].filter((name): name is string => Boolean(name)),
  )
  if (blockedSecrets.length > 0) {
    throw new Error(`secrets blocked by controller policy: ${blockedSecrets.join(', ')}`)
  }

  const inputEntries = inputFiles
    .map((file: Record<string, unknown>) => ({
      path: asString(file.path) ?? '',
      content: asString(file.content) ?? '',
    }))
    .filter((file) => file.path && file.content)
  if (swarm) addSwarmRunnerFiles(inputEntries, adapterType)
  if (memoryUrl && adapterType === 'agy-cli') {
    addAgyMcpServer(inputEntries, MEMORY_MCP_SERVER, { ...memoryMcpBridge(memoryUrl), timeoutSeconds: 155 })
  }
  if (deploymentUrl && adapterType === 'agy-cli') {
    addAgyMcpServer(inputEntries, DEPLOYMENT_MCP_SERVER, { ...deploymentMcpBridge(deploymentUrl), timeoutSeconds: 135 })
  }

  const runtimeConfig = options.runtimeConfig ?? asRecord(readNested(agentRun, ['spec', 'runtime', 'config'])) ?? {}
  const activeDeadlineSeconds =
    runtimeConfig.activeDeadlineSeconds === undefined
      ? undefined
      : parseOptionalNumber(runtimeConfig.activeDeadlineSeconds)
  if (
    activeDeadlineSeconds !== undefined &&
    (activeDeadlineSeconds === null ||
      !Number.isInteger(activeDeadlineSeconds) ||
      activeDeadlineSeconds < 1 ||
      activeDeadlineSeconds > 86400)
  )
    throw new Error('runtime.config.activeDeadlineSeconds must be an integer between 1 and 86400')
  const logRetentionSeconds = resolveRunnerLogRetentionSeconds(runtimeConfig)
  const backoffLimit = (() => {
    const explicit = parseOptionalNumber(runtimeConfig.backoffLimit)
    if (explicit !== undefined) {
      return Math.max(0, Math.trunc(explicit))
    }
    const envValue = resolveAgentRunnerDefaultsConfig(process.env).backoffLimit
    if (envValue != null) {
      return Math.max(0, Math.trunc(envValue))
    }
    // Avoid retry loops for side-effecting agent runs (e.g. PR creation). Prefer workflow-level retries.
    return 0
  })()
  const agentRunnerSpec = providerName
    ? buildAgentRunnerSpec(runSpec, parameters, providerName, logRetentionSeconds, providerSpec, {
        ...(options.systemPromptRef ? { systemPromptPath: '/workspace/.codex/system-prompt.txt' } : {}),
        systemPromptExpectedHash: options.systemPromptHash,
        memoryMcpUrl: memoryUrl,
        memoryReadOnly,
        deploymentMcpUrl: deploymentUrl,
        outputArtifacts: runnerProviderOutputArtifacts,
      })
    : null
  const serviceAccount = resolveRunnerServiceAccount(runtimeConfig, provider)
  const primaryToken = readNested(provider, ['spec', 'workload', 'serviceAccountToken'])
  const additionalTokens = readNested(provider, ['spec', 'workload', 'additionalServiceAccountTokens']) ?? []
  if (!Array.isArray(additionalTokens) || additionalTokens.length > 8) {
    throw new Error('AgentProvider workload additionalServiceAccountTokens must be an array of up to 8 projections')
  }
  const serviceAccountTokens = [...(primaryToken == null ? [] : [primaryToken]), ...additionalTokens].map(
    parseProviderServiceAccountToken,
  )
  if (memoryUrl) {
    const memoryTokens = serviceAccountTokens.filter(
      ({ audience, mountPath }) => audience === MEMORY_MCP_AUDIENCE || mountPath === MEMORY_MCP_MOUNT_PATH,
    )
    if (
      memoryTokens.length > 1 ||
      memoryTokens.some(
        ({ audience, mountPath }) => audience !== MEMORY_MCP_AUDIENCE || mountPath !== MEMORY_MCP_MOUNT_PATH,
      )
    )
      throw new Error('AgentProvider conflicts with the reserved Memory MCP token projection')
    if (memoryTokens.length === 0) {
      serviceAccountTokens.push({
        audience: MEMORY_MCP_AUDIENCE,
        mountPath: MEMORY_MCP_MOUNT_PATH,
        expirationSeconds: 600,
      })
    }
    const binding = [
      { name: 'AGENTS_MEMORY_MCP_URL', value: memoryUrl },
      { name: 'AGENTS_MEMORY_MCP_TOKEN_PATH', value: MEMORY_MCP_TOKEN_PATH },
      {
        name: 'AGENTS_COMMAND_HISTORY',
        value: !memoryReadOnly && process.env.AGENTS_ATUIN_ENABLED === 'true' ? 'enabled' : 'disabled',
      },
    ]
    for (const entry of binding) {
      if (env.some(({ name }) => name === entry.name)) throw new Error(`${entry.name} is reserved by the controller`)
      env.push(entry)
    }
  }
  if (deploymentUrl) {
    const deploymentTokens = serviceAccountTokens.filter(
      ({ audience, mountPath }) => audience === DEPLOYMENT_MCP_AUDIENCE || mountPath === DEPLOYMENT_MCP_MOUNT_PATH,
    )
    if (
      deploymentTokens.length > 1 ||
      deploymentTokens.some(
        ({ audience, mountPath }) => audience !== DEPLOYMENT_MCP_AUDIENCE || mountPath !== DEPLOYMENT_MCP_MOUNT_PATH,
      )
    ) {
      throw new Error('AgentProvider conflicts with the reserved Deployment MCP token projection')
    }
    if (deploymentTokens.length === 0) {
      serviceAccountTokens.push({
        audience: DEPLOYMENT_MCP_AUDIENCE,
        mountPath: DEPLOYMENT_MCP_MOUNT_PATH,
        expirationSeconds: 600,
      })
    }
    const deploymentBinding = [
      { name: 'AGENTS_DEPLOYMENT_MCP_URL', value: deploymentUrl },
      { name: 'AGENTS_DEPLOYMENT_MCP_TOKEN_PATH', value: DEPLOYMENT_MCP_TOKEN_PATH },
    ]
    for (const entry of deploymentBinding) {
      if (env.some(({ name }) => name === entry.name)) throw new Error(`${entry.name} is reserved by the controller`)
      env.push(entry)
    }
  }
  const providerAutomount = readNested(provider, ['spec', 'workload', 'automountServiceAccountToken'])
  const automountServiceAccountToken =
    typeof providerAutomount === 'boolean' && serviceAccount === extractProviderServiceAccount(provider)
      ? providerAutomount
      : serviceAccountTokens.length > 0
        ? false
        : swarm
          ? false
          : undefined
  const runnerDefaultsConfig = resolveAgentRunnerDefaultsConfig(process.env)
  const usesStandardRunner = workloadImage === runnerDefaultsConfig.defaultRunnerImage
  const runnerAdapterType = asString(readNested(agentRunnerSpec, ['adapter', 'type']))
  const usesManagedRunnerAdapter = runnerAdapterType === 'codex-app-server' || runnerAdapterType === 'agy-cli'
  const explicitVcsPolicyNone = asString(readNested(agentRun, ['spec', 'vcsPolicy', 'mode'])) === 'none'
  const effectiveVcsRepository =
    asString(vcsContext?.repository) ??
    (explicitVcsPolicyNone || asString(vcsContext?.mode) === 'none' ? null : asString(parameters.repository))
  const effectiveVcsCloneBaseUrl =
    asString(vcsContext?.cloneBaseUrl) ??
    env.find((entry) => entry.name === 'VCS_CLONE_BASE_URL')?.value ??
    'https://github.com'
  const usesStandardLabRunner =
    usesStandardRunner &&
    usesManagedRunnerAdapter &&
    swarm?.workspaceMode !== 'branch' &&
    effectiveVcsRepository === LAB_REPOSITORY &&
    isGitHubCloneBaseUrl(effectiveVcsCloneBaseUrl)
  const nodeSelector =
    asRecord(runtimeConfig.nodeSelector) ??
    runnerDefaultsConfig.nodeSelector ??
    parseEnvRecord('AGENTS_AGENT_RUNNER_NODE_SELECTOR')
  const tolerations =
    (Array.isArray(runtimeConfig.tolerations) ? runtimeConfig.tolerations : null) ??
    runnerDefaultsConfig.tolerations ??
    parseEnvArray('AGENTS_AGENT_RUNNER_TOLERATIONS')
  const topologySpreadConstraints =
    (Array.isArray(runtimeConfig.topologySpreadConstraints) ? runtimeConfig.topologySpreadConstraints : null) ??
    runnerDefaultsConfig.topologySpreadConstraints ??
    parseEnvArray('AGENTS_AGENT_RUNNER_TOPOLOGY_SPREAD_CONSTRAINTS')
  const affinity =
    asRecord(runtimeConfig.affinity) ?? runnerDefaultsConfig.affinity ?? parseEnvRecord('AGENTS_AGENT_RUNNER_AFFINITY')
  const podSecurityContext =
    asRecord(runtimeConfig.podSecurityContext) ??
    runnerDefaultsConfig.podSecurityContext ??
    parseEnvRecord('AGENTS_AGENT_RUNNER_POD_SECURITY_CONTEXT')
  const priorityClassName = asString(runtimeConfig.priorityClassName) ?? runnerDefaultsConfig.priorityClassName
  const schedulerName = asString(runtimeConfig.schedulerName) ?? runnerDefaultsConfig.schedulerName
  const imagePullSecrets = (() => {
    const candidates = Array.isArray(runtimeConfig.imagePullSecrets)
      ? runtimeConfig.imagePullSecrets
      : (runnerDefaultsConfig.imagePullSecrets ?? parseEnvArray('AGENTS_AGENT_RUNNER_IMAGE_PULL_SECRETS'))
    if (!candidates) return null
    const resolved = candidates
      .map((entry) => {
        if (typeof entry === 'string') {
          const trimmed = entry.trim()
          return trimmed ? { name: trimmed } : null
        }
        const record = asRecord(entry)
        const name = record ? asString(record.name) : null
        return name ? { name } : null
      })
      .filter((entry): entry is { name: string } => Boolean(entry))
    return resolved.length > 0 ? resolved : null
  })()
  const metadata = asRecord(agentRun.metadata) ?? {}
  const runName = asString(metadata.name) ?? 'agentrun'
  const runUid = asString(metadata.uid)
  const rawWorkflowSteps = readNested(agentRun, ['spec', 'workflow', 'steps'])
  const durableWorkflowStep = options.durableWorkflowStep
  const durable = validateExecutionConfig({
    runtimeType,
    runtimeConfig,
    hasWorkflow: Array.isArray(rawWorkflowSteps) && rawWorkflowSteps.length > 0,
    isSwarm: Boolean(swarm),
    nameSuffix: options.nameSuffix,
    allowWorkflow: Boolean(durableWorkflowStep),
    allowSwarm: Boolean(options.allowSwarmDurable && swarmDurable),
  })
  const acceptanceSpecHash = asString(options.specHash) ?? hashAgentRunImmutableSpec(agentRun)
  const durableAttemptGeneration = durable
    ? (durableWorkflowStep?.fence.attemptGeneration ??
      swarmDurable?.fence.attemptGeneration ??
      options.durableAttempt?.attemptGeneration ??
      1)
    : 1
  if (durable && !runUid) {
    throw new Error('Restate execution requires a configured ingress and an assigned AgentRun UID')
  }
  const reusableRestateInvocationId =
    durableWorkflowStep?.restateInvocationId ??
    swarmDurable?.restateInvocationId ??
    options.durableAttempt?.restateInvocationId
  if (durable && !reusableRestateInvocationId && !process.env.AGENTS_RESTATE_INGRESS_URL?.trim()) {
    throw new Error('Restate execution requires a configured ingress and an assigned AgentRun UID')
  }
  if (durable && !durableWorkflowStep && !swarmDurable && durableAttemptGeneration > 1) {
    if (!options.durableAttempt?.restateInvocationId) {
      throw new Error('Durable recovery attempt requires the existing Restate invocationId')
    }
    if (options.durableAttempt.inputDigest && options.durableAttempt.inputDigest !== acceptanceSpecHash) {
      throw new Error('Durable recovery attempt input digest conflicts with AgentRun immutable specHash')
    }
  }
  const workflowResumeCheckpoint: DurableResumeCheckpointBinding | undefined = durableWorkflowStep?.priorResultRef
    ? {
        checkpointId: durableWorkflowStep.priorResultRef.scope.logicalOperationId,
        resultRef: durableWorkflowStep.priorResultRef.artifactKey,
        resultDigest: durableWorkflowStep.priorResultRef.sha256,
      }
    : undefined
  const durableAttemptSpec: DurableAttemptLaunchSpec | undefined =
    durable && runUid && !swarmDurable
      ? durableWorkflowStep
        ? {
            attemptGeneration: durableWorkflowStep.fence.attemptGeneration,
            operationId: durableWorkflowStep.identity.logicalOperationId,
            inputDigest: durableWorkflowStep.inputDigest,
            ...(durableWorkflowStep.restateInvocationId
              ? { restateInvocationId: durableWorkflowStep.restateInvocationId }
              : {}),
            ...(workflowResumeCheckpoint ? { resumeCheckpoint: workflowResumeCheckpoint } : {}),
            allowRetryWithoutCheckpoint: true,
          }
        : {
            attemptGeneration: durableAttemptGeneration,
            operationId: options.durableAttempt?.operationId ?? defaultDurableOperationId(runUid),
            inputDigest: acceptanceSpecHash,
            ...(options.durableAttempt?.restateInvocationId
              ? { restateInvocationId: options.durableAttempt.restateInvocationId }
              : {}),
            ...(options.durableAttempt?.resumeCheckpoint
              ? { resumeCheckpoint: options.durableAttempt.resumeCheckpoint }
              : {}),
          }
      : undefined
  const expectedExistingAttempt: ExpectedExistingDurableAttempt | undefined =
    durable && runUid
      ? swarmDurable
        ? {
            attemptGeneration: swarmDurable.fence.attemptGeneration,
            operationId: swarmDurable.identity.logicalOperationId,
            inputDigest: acceptanceSpecHash,
            restateInvocationId: swarmDurable.restateInvocationId,
            workspaceUid: swarmDurable.workspace.workspaceUid,
            allowRetryWithoutCheckpoint: true,
          }
        : durableAttemptSpec
          ? {
              attemptGeneration: durableAttemptSpec.attemptGeneration,
              operationId: durableAttemptSpec.operationId,
              inputDigest: acceptanceSpecHash,
              ...(durableWorkflowStep ? { stepInputDigest: durableWorkflowStep.inputDigest } : {}),
              restateInvocationId: durableAttemptSpec.restateInvocationId,
              workspaceUid:
                durableWorkflowStep?.workspace.workspaceUid ??
                asString(readNested(agentRun, ['status', 'runtimeRef', 'workspaceUid'])) ??
                undefined,
              resumeCheckpoint: durableAttemptSpec.resumeCheckpoint,
              allowRetryWithoutCheckpoint: durableAttemptSpec.allowRetryWithoutCheckpoint,
            }
          : undefined
      : undefined
  const jobName =
    durable && !durableWorkflowStep && !swarmDurable
      ? makeName(runName, durableAttemptJobSuffix(durableAttemptGeneration))
      : makeName(runName, options.nameSuffix ?? 'job')
  const existingJobRef = await getExistingAgentRunJobRef(
    kube,
    jobName,
    namespace,
    agentRun,
    runtimeType,
    durable,
    expectedExistingAttempt,
  )

  const resources = buildJobResources(workload, provider, runtimeConfig)
  const cpuRequest = resources.requests?.cpu
  const cpuLimit = resources.limits?.cpu
  if (!existingJobRef && cpuRequest && cpuLimit && quantityToScalar(cpuRequest) > quantityToScalar(cpuLimit)) {
    throw new Error(
      `CPU request ${cpuRequest} exceeds limit ${cpuLimit}. Set resources.limits.cpu to cover the request.`,
    )
  }

  const agentName = asString(readNested(agent, ['metadata', 'name']))
  const providerAuth = parseProviderAuthorization(provider, namespace)
  let providerAuthReceiptId: string | null = null
  if (providerAuth && !existingJobRef) {
    if (providerAuth.requireJobRuntime && runtimeType !== 'job') {
      throw new ProviderAuthorizationError(
        403,
        `Provider "${providerAuth.providerName}" requires job runtime`,
        'ProviderRuntimeNotAllowed',
      )
    }
    if (!runUid) {
      throw new ProviderAuthorizationError(
        403,
        'Ofz-authorized AgentRun launch requires an immutable metadata.uid',
        'ProviderAuthorizationDenied',
      )
    }
    const annotatedModel = asString(readNested(agentRun, ['metadata', 'annotations', PROVIDER_AUTH_MODEL_ANNOTATION]))
    const paramModel = asString(parameters.model)?.trim() || undefined
    if (
      annotatedModel &&
      paramModel &&
      (canonicalizeAgyModelIdentifier(annotatedModel) ?? annotatedModel.trim()) !==
        (canonicalizeAgyModelIdentifier(paramModel) ?? paramModel)
    ) {
      throw new ProviderAuthorizationError(
        403,
        'AgentRun spec.parameters.model does not match provider-model authorization annotation',
        'ProviderAuthorizationDenied',
      )
    }
    const effectiveModel = resolveEffectiveProviderModel(provider, swarm?.config.model ?? annotatedModel ?? paramModel)
    const runLeaseId = asString(
      readNested(agentRun, ['metadata', 'annotations', PROVIDER_AUTH_LEASE_ANNOTATION]),
    )?.trim()
    const runNonce = asString(readNested(agentRun, ['metadata', 'annotations', SWARM_RUN_CONFIG]))?.trim()
    if (swarm) {
      if (!runLeaseId || !runNonce || (swarm.leaseId && swarm.leaseId !== runLeaseId) || swarm.runNonce !== runNonce) {
        throw new ProviderAuthorizationError(
          403,
          'Swarm AgentRun provider lease or run nonce does not match active member assignment',
          'ProviderAuthorizationDenied',
        )
      }
      const swarmCanonical = swarm.config.model
        ? (canonicalizeAgyModelIdentifier(swarm.config.model) ?? swarm.config.model.trim())
        : undefined
      if (
        annotatedModel &&
        swarmCanonical &&
        (canonicalizeAgyModelIdentifier(annotatedModel) ?? annotatedModel.trim()) !== swarmCanonical
      ) {
        throw new ProviderAuthorizationError(
          403,
          'Swarm AgentRun model annotation does not match active member assignment',
          'ProviderAuthorizationDenied',
        )
      }
      if (
        paramModel &&
        swarmCanonical &&
        (canonicalizeAgyModelIdentifier(paramModel) ?? paramModel) !== swarmCanonical
      ) {
        throw new ProviderAuthorizationError(
          403,
          'Swarm AgentRun spec.parameters.model does not match active member assignment',
          'ProviderAuthorizationDenied',
        )
      }
    }
    const authorizer = options.providerAuthorizer ?? getProviderAuthorizer()
    const launchDecision = await authorizer.authorize({
      stage: AgentProviderStage.LAUNCH_RECHECK,
      action: 'launch',
      namespace,
      runName,
      runUid,
      swarmName: swarm?.key.name,
      swarmUid: swarm?.key.uid,
      memberName: swarm?.config.member,
      runNonce: swarm ? runNonce : undefined,
      attempt:
        swarm?.attempt ??
        options.durableAttempt?.attemptGeneration ??
        options.durableWorkflowStep?.fence.attemptGeneration,
      agentRef: agentName ?? asString(readNested(agentRun, ['spec', 'agentRef', 'name'])) ?? '',
      providerResourceId: providerAuth.resourceId,
      providerAccount: providerAuth.account,
      model: effectiveModel,
      leaseId: swarm ? runLeaseId : undefined,
    })
    if (!launchDecision.allowed || !launchDecision.leaseId) {
      throw new ProviderAuthorizationError(
        403,
        launchDecision.reason || `Ofz denied launch for provider "${providerAuth.providerName}"`,
        'ProviderAuthorizationDenied',
        launchDecision.auditReceiptId || undefined,
      )
    }
    providerAuthReceiptId = launchDecision.leaseId
  }
  const implName = asString(readNested(agentRun, ['spec', 'implementationSpecRef', 'name']))
  const labels: Record<string, string> = {
    'agents.proompteng.ai/agent-run': runName,
    ...(runUid ? { 'agents.proompteng.ai/run-uid': runUid } : {}),
  }
  if (agentName) {
    labels['agents.proompteng.ai/agent'] = normalizeLabelValue(agentName)
  }
  if (providerName) {
    labels['agents.proompteng.ai/provider'] = normalizeLabelValue(providerName)
  }
  if (implName) {
    labels['agents.proompteng.ai/implementation'] = normalizeLabelValue(implName)
  }

  const mergedLabels = {
    ...labels,
    ...options.labels,
    ...(swarm ? { [SWARM_LABEL]: swarm.key.uid, [SWARM_MEMBER]: swarmMemberLabel(swarm.config.member) } : {}),
  }
  const inputsConfig = await createInputFilesConfigMap(
    kube,
    namespace,
    agentRun,
    inputEntries,
    mergedLabels,
    options.nameSuffix,
  )
  const specConfigName = await createRunSpecConfigMap(
    kube,
    namespace,
    agentRun,
    runSpec,
    mergedLabels,
    options.nameSuffix,
    agentRunnerSpec ?? undefined,
  )
  if (existingJobRef) return existingJobRef

  const usesNvidiaGpu = requestsNvidiaGpu(resources)
  const effectiveTolerations = usesNvidiaGpu ? ensureNvidiaGpuToleration(tolerations) : tolerations
  const memoryLimit = resources.limits?.memory
  const memoryLimitBytes = usesStandardRunner ? resourceQuantityBytes(memoryLimit) : 0
  const tmpfs = (sizeGiB: number) => ({
    medium: 'Memory',
    sizeLimit:
      memoryLimit && memoryLimitBytes > 0 && memoryLimitBytes < sizeGiB * GIB_BYTES ? memoryLimit : `${sizeGiB}Gi`,
  })
  // Only shift the large checkout and package data to disk when the Job has the
  // production Lab disk budget. An absent cache or a different node does not change it.
  const useDiskScratch =
    usesStandardLabRunner &&
    resourceQuantityBytes(resources.requests?.['ephemeral-storage']) >= 8 * GIB_BYTES &&
    resourceQuantityBytes(resources.limits?.['ephemeral-storage']) >= 16 * GIB_BYTES

  const configVolumeMounts = [] as Record<string, unknown>[]
  const volumes = [...volumeSpecs]
  const diskScratch: string[] = []

  if (usesStandardRunner) {
    const workspaceScratchGiB =
      usesNvidiaGpu &&
      useDiskScratch &&
      resourceQuantityBytes(resources.limits?.['ephemeral-storage']) >= 48 * GIB_BYTES
        ? 24
        : 16
    const declaredMounts = [...volumeMounts, ...(vcsRuntime?.volumeMounts ?? [])]
    for (const [suffix, mountPath, sizeGiB] of [
      ['scratch-workspace', '/workspace', workspaceScratchGiB],
      ['scratch-tmp', '/tmp', 6],
      ['scratch-bun-cache', '/opt/bun/install/cache', 8],
    ] as const) {
      const name = makeName(runName, suffix)
      if (
        declaredMounts.some((mount) => {
          const path = asString(mount.mountPath)?.replace(/\/+$/, '')
          return path !== undefined && (path === mountPath || mountPath.startsWith(`${path}/`))
        }) ||
        volumes.some((volume) => volume.name === name)
      ) {
        continue
      }
      const diskBacked = useDiskScratch && mountPath !== '/tmp'
      const emptyDir = diskBacked ? { sizeLimit: `${sizeGiB}Gi` } : tmpfs(sizeGiB)
      if (diskBacked) diskScratch.push(mountPath)
      volumes.push({ name, spec: { emptyDir } })
      volumeMounts.push({ name, mountPath })
    }
  }

  if (inputsConfig) {
    const volumeName = makeName(inputsConfig.name, 'vol')
    volumes.push({ name: volumeName, spec: { configMap: { name: inputsConfig.name } } })
    inputsConfig.files.forEach((file, index) => {
      configVolumeMounts.push({
        name: volumeName,
        mountPath: file.path,
        subPath: `input-${index}`,
      })
    })
  }

  const specVolumeName = makeName(specConfigName, 'vol')
  volumes.push({ name: specVolumeName, spec: { configMap: { name: specConfigName } } })
  configVolumeMounts.push({ name: specVolumeName, mountPath: '/workspace/run.json', subPath: 'run.json' })
  if (agentRunnerSpec) {
    configVolumeMounts.push({
      name: specVolumeName,
      mountPath: '/workspace/agent-runner.json',
      subPath: 'agent-runner.json',
    })
  }

  const systemPromptRef = options.systemPromptRef ?? null
  if (systemPromptRef) {
    const volumeName = makeName(runName, options.nameSuffix ? `system-prompt-${options.nameSuffix}` : 'system-prompt')
    const item = { key: systemPromptRef.key, path: 'system-prompt.txt' }
    volumes.push({
      name: volumeName,
      spec:
        systemPromptRef.kind === 'Secret'
          ? {
              secret: {
                secretName: systemPromptRef.name,
                items: [item],
              },
            }
          : {
              configMap: {
                name: systemPromptRef.name,
                items: [item],
              },
            },
    })
    configVolumeMounts.push({
      name: volumeName,
      mountPath: '/workspace/.codex',
      readOnly: true,
    })
  }

  const codexHomePath = authSecret?.mountPath ?? DEFAULT_CODEX_HOME
  const codexHomeAlreadyMounted =
    hasVolumeMountAtPath(volumeMounts, codexHomePath) || hasVolumeMountAtPath(vcsRuntime?.volumeMounts, codexHomePath)
  if (authSecret && !codexHomeAlreadyMounted) {
    const codexHomeVolumeName = makeName(
      runName,
      authSecret
        ? options.nameSuffix
          ? `auth-home-${options.nameSuffix}`
          : 'auth-home'
        : options.nameSuffix
          ? `codex-home-${options.nameSuffix}`
          : 'codex-home',
    )
    volumes.push({
      name: codexHomeVolumeName,
      spec: { emptyDir: usesStandardRunner ? tmpfs(1) : {} },
    })
    configVolumeMounts.push({
      name: codexHomeVolumeName,
      mountPath: codexHomePath,
    })
  }

  if (authSecret) {
    const authSecretVolumeName = makeName(
      runName,
      options.nameSuffix ? `auth-secret-${options.nameSuffix}` : 'auth-secret',
    )
    volumes.push({
      name: authSecretVolumeName,
      spec: {
        secret: {
          secretName: authSecret.name,
          items: [{ key: authSecret.key, path: authSecret.key }],
        },
      },
    })
    configVolumeMounts.push({
      name: authSecretVolumeName,
      mountPath: buildAuthSecretPath(authSecret),
      subPath: authSecret.key,
      readOnly: true,
    })
  }

  if (runnerAdapterType === 'agy-cli') {
    const geminiHomeAlreadyMounted =
      hasVolumeMountAtPath(volumeMounts, DEFAULT_GEMINI_HOME) ||
      hasVolumeMountAtPath(configVolumeMounts, DEFAULT_GEMINI_HOME) ||
      hasVolumeMountAtPath(vcsRuntime?.volumeMounts, DEFAULT_GEMINI_HOME)
    if (!geminiHomeAlreadyMounted) {
      const geminiHomeVolumeName = makeName(
        runName,
        options.nameSuffix ? `gemini-home-${options.nameSuffix}` : 'gemini-home',
      )
      volumes.push({
        name: geminiHomeVolumeName,
        spec: { emptyDir: usesStandardRunner ? tmpfs(DEFAULT_GEMINI_HOME_TMPFS_GIB) : {} },
      })
      configVolumeMounts.unshift({
        name: geminiHomeVolumeName,
        mountPath: DEFAULT_GEMINI_HOME,
      })
    }
  }

  if (vcsRuntime?.volumes?.length) {
    for (const volume of vcsRuntime.volumes) {
      volumes.push(volume)
    }
  }
  if (vcsRuntime?.volumeMounts?.length) {
    configVolumeMounts.push(...vcsRuntime.volumeMounts)
  }

  for (const [index, serviceAccountToken] of serviceAccountTokens.entries()) {
    if (
      hasVolumeMountAtPath(volumeMounts, serviceAccountToken.mountPath) ||
      hasVolumeMountAtPath(configVolumeMounts, serviceAccountToken.mountPath)
    ) {
      throw new Error(`projected service account token mountPath ${serviceAccountToken.mountPath} is already in use`)
    }
    const identityVolumeName = makeName(providerName || runName, index === 0 ? 'mcp-identity' : `mcp-identity-${index}`)
    if (volumes.some((volume) => volume.name === identityVolumeName)) {
      throw new Error(`projected service account token volume ${identityVolumeName} is already in use`)
    }
    volumes.push({
      name: identityVolumeName,
      spec: {
        projected: {
          defaultMode: 420,
          sources: [
            {
              serviceAccountToken: {
                audience: serviceAccountToken.audience,
                expirationSeconds: serviceAccountToken.expirationSeconds,
                path: 'token',
              },
            },
          ],
        },
      },
    })
    configVolumeMounts.push({
      name: identityVolumeName,
      mountPath: serviceAccountToken.mountPath,
      readOnly: true,
    })
    if (
      index === 0 &&
      primaryToken != null &&
      serviceAccountToken.audience !== MEMORY_MCP_AUDIENCE &&
      serviceAccountToken.audience !== DEPLOYMENT_MCP_AUDIENCE
    ) {
      env.push({
        name: 'AGENTS_MCP_IDENTITY_TOKEN_PATH',
        value: `${serviceAccountToken.mountPath}/token`,
      })
    }
  }

  const steeringUrl = runUid ? process.env.AGENTS_STEERING_RUNNER_URL?.trim() : undefined
  const steeringVolume = 'agents-steering-identity'
  const steeringMountPath = STEERING_TOKEN_PATH.slice(0, -'/token'.length)
  if (
    steeringUrl &&
    !volumes.some((volume) => volume.name === steeringVolume) &&
    !hasVolumeMountAtPath(volumeMounts, steeringMountPath) &&
    !hasVolumeMountAtPath(configVolumeMounts, steeringMountPath)
  ) {
    volumes.push({
      name: steeringVolume,
      spec: {
        projected: {
          sources: [{ serviceAccountToken: { audience: STEERING_AUDIENCE, expirationSeconds: 600, path: 'token' } }],
        },
      },
    })
    configVolumeMounts.push({
      name: steeringVolume,
      mountPath: steeringMountPath,
      readOnly: true,
    })
  }

  const swarmEnv: EnvVar[] = []
  if (swarm && runUid) {
    const identityVolume = 'agents-swarm-identity'
    const workspaceVolume = 'agents-swarm-workspace'
    const sessionMount =
      adapterType === 'codex-app-server'
        ? { mountPath: `${codexHomePath}/sessions`, subPath: 'codex-sessions' }
        : adapterType === 'agy-cli'
          ? { mountPath: `${DEFAULT_GEMINI_HOME}/antigravity-cli/conversations`, subPath: 'agy-conversations' }
          : { mountPath: SWARM_SESSION_PATH, subPath: 'exec-sessions' }
    const mounts = [
      { name: identityVolume, mountPath: SWARM_TOKEN_DIR, readOnly: true },
      { name: workspaceVolume, mountPath: SWARM_WORKSPACE_PATH, subPath: 'checkout' },
      { name: workspaceVolume, ...sessionMount },
    ]
    if (
      volumes.some((volume) => [identityVolume, workspaceVolume].includes(volume.name)) ||
      mounts.some(({ mountPath }) => hasVolumeMountAtPath([...volumeMounts, ...configVolumeMounts], mountPath))
    )
      throw new Error('Swarm identity and workspace mount paths are reserved')
    volumes.push(
      { name: workspaceVolume, spec: { persistentVolumeClaim: { claimName: swarm.config.claim } } },
      {
        name: identityVolume,
        spec: {
          projected: {
            sources: [{ serviceAccountToken: { audience: SWARM_AUDIENCE, expirationSeconds: 600, path: 'token' } }],
          },
        },
      },
    )
    configVolumeMounts.push(...mounts)
    swarmEnv.push(
      { name: 'AGENT_RUN_NAME', value: runName },
      { name: 'AGENT_RUN_UID', value: runUid },
      { name: 'AGENT_RUN_NAMESPACE', value: namespace },
      { name: 'AGENTS_SWARM_NAME', value: swarm.key.name },
      { name: 'AGENTS_SWARM_UID', value: swarm.key.uid },
      { name: 'AGENTS_SWARM_MEMBER', value: swarm.config.member },
      { name: 'AGENTS_SWARM_URL', value: process.env.AGENTS_SWARM_RUNNER_URL! },
      { name: 'AGENTS_SWARM_TOKEN_PATH', value: SWARM_TOKEN_DIR + '/token' },
      { name: 'AGENTS_SWARM_MCP_BRIDGE', value: SWARM_BRIDGE_PATH },
      { name: 'AGENTS_SWARM_WORKSPACE', value: SWARM_WORKSPACE_PATH },
      ...(adapterType === 'exec' ? [{ name: 'AGENTS_SWARM_SESSION_PATH', value: SWARM_SESSION_PATH }] : []),
      ...(swarm.config.model ? [{ name: 'AGENTS_SWARM_MODEL', value: swarm.config.model }] : []),
      ...(durable && swarmDurable
        ? [
            { name: DURABLE_WORKSPACE_ENV, value: SWARM_WORKSPACE_PATH },
            { name: DURABLE_WORKSPACE_UID_ENV, value: swarmDurable.fence.workspaceUid },
            { name: DURABLE_ATTEMPT_GENERATION_ENV, value: String(swarmDurable.fence.attemptGeneration) },
            { name: DURABLE_OPERATION_ID_ENV, value: swarmDurable.identity.logicalOperationId },
            { name: DURABLE_INPUT_DIGEST_ENV, value: swarmDurable.inputDigest },
            ...(swarmDurable.checkpoint?.resultRef
              ? [
                  { name: DURABLE_CHECKPOINT_ID_ENV, value: swarmDurable.checkpoint.operationId },
                  { name: DURABLE_RESULT_REF_ENV, value: swarmDurable.checkpoint.resultRef.artifactKey },
                  { name: DURABLE_RESULT_DIGEST_ENV, value: swarmDurable.checkpoint.resultRef.sha256 },
                ]
              : []),
          ]
        : []),
    )
    if (durable && swarmDurable && env.some((entry) => entry.name.startsWith('AGENTS_DURABLE_'))) {
      throw new Error('The durable checkout mount and environment are reserved')
    }
    const managedNames = new Set([...SWARM_BRIDGE_ENV, ...swarmEnv.map((entry) => entry.name)])
    for (let i = env.length - 1; i >= 0; i--) {
      if (managedNames.has(env[i]!.name) || env[i]!.name.startsWith('AGENTS_SWARM_')) env.splice(i, 1)
    }
  }

  const sharedCacheHostPath = runnerDefaultsConfig.sharedCacheHostPath
  const cacheEnv: EnvVar[] = []
  const packageCache = '/var/cache/agents-runner'
  if (
    usesStandardRunner &&
    resourceQuantityBytes(resources.requests?.['ephemeral-storage']) >= 8 * GIB_BYTES &&
    resourceQuantityBytes(resources.limits?.['ephemeral-storage']) >= 48 * GIB_BYTES &&
    !hasVolumeMountAtPath([...volumeMounts, ...configVolumeMounts], packageCache)
  ) {
    const name = makeName(runName, 'package-cache')
    // GPU wheel extraction can stall etcd on a shared system disk. Keep the cache bounded
    // and charge it to the runner only when the Pod has the large GPU memory budget.
    const memoryBacked =
      usesStandardLabRunner &&
      usesNvidiaGpu &&
      resourceQuantityBytes(resources.requests?.memory) >= 16 * GIB_BYTES &&
      memoryLimitBytes >= 64 * GIB_BYTES
    volumes.push({ name, spec: { emptyDir: memoryBacked ? tmpfs(8) : { sizeLimit: '8Gi' } } })
    volumeMounts.push({ name, mountPath: packageCache })
    cacheEnv.push(
      { name: 'UV_CACHE_DIR', value: `${packageCache}/uv` },
      { name: 'PIP_CACHE_DIR', value: `${packageCache}/pip` },
      { name: 'HF_HOME', value: `${packageCache}/hf` },
      { name: 'BAYN_RESEARCH_CACHE_DIR', value: `${packageCache}/bayn` },
    )
  }
  if (sharedCacheHostPath && usesStandardLabRunner) {
    const name = makeName(runName, 'shared-workspace-cache')
    if (
      !volumes.some((volume) => volume.name === name) &&
      !hasVolumeMountAtPath(volumeMounts, SHARED_WORKSPACE_CACHE_MOUNT_PATH) &&
      !hasVolumeMountAtPath(configVolumeMounts, SHARED_WORKSPACE_CACHE_MOUNT_PATH)
    ) {
      // On nodes without the refresher, kubelet can mount an empty cache instead of blocking the Job.
      volumes.push({ name, spec: { hostPath: { path: sharedCacheHostPath, type: 'DirectoryOrCreate' } } })
      volumeMounts.push({ name, mountPath: SHARED_WORKSPACE_CACHE_MOUNT_PATH, readOnly: true })
      cacheEnv.push({ name: 'BAYN_RESEARCH_SHARED_CACHE_DIR', value: `${SHARED_WORKSPACE_CACHE_MOUNT_PATH}/bayn` })
    }
  }

  const providerEnvNames = new Set([...env, ...swarmEnv].map((entry) => entry.name))
  const runIdentityEnv: EnvVar[] = runUid
    ? (
        [
          { name: 'AGENT_RUN_NAMESPACE', value: namespace },
          { name: 'AGENT_RUN_NAME', value: runName },
          { name: 'AGENT_RUN_UID', value: runUid },
          { name: 'AGENT_RUN_POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
        ] satisfies EnvVar[]
      ).filter((entry) => !providerEnvNames.has(entry.name))
    : []
  const steeringEnv: EnvVar[] = steeringUrl
    ? (
        [
          { name: 'AGENTS_STEERING_RUNNER_URL', value: steeringUrl },
          { name: 'AGENTS_STEERING_TOKEN_PATH', value: STEERING_TOKEN_PATH },
        ] satisfies EnvVar[]
      ).filter((entry) => !providerEnvNames.has(entry.name))
    : []
  const ephemeralLimit = resourceQuantityBytes(resources.limits?.['ephemeral-storage'])
  const cpuLimitCores = resourceQuantityCpuCores(cpuLimit)
  const cappedThreads = Math.min(cpuLimitCores, 16)
  const cpuThreadEnv: EnvVar[] =
    cpuLimitCores > 0
      ? (
          [
            { name: 'OMP_NUM_THREADS', value: String(cappedThreads) },
            { name: 'OPENBLAS_NUM_THREADS', value: String(cappedThreads) },
            { name: 'RAYON_NUM_THREADS', value: String(cappedThreads) },
            { name: 'GOMAXPROCS', value: String(cappedThreads) },
            { name: 'UV_THREADPOOL_SIZE', value: String(Math.max(4, cappedThreads)) },
          ] satisfies EnvVar[]
        ).filter((entry) => !providerEnvNames.has(entry.name))
      : []
  const otlpEndpoint = process.env.AGENTS_CODEX_RUNNER_OTLP_ENDPOINT?.trim()
  const tracePodEnv: EnvVar[] =
    runnerAdapterType === 'codex-app-server' && usesStandardRunner
      ? [
          { name: 'AGENTS_POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
          { name: 'AGENTS_POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
          { name: 'AGENTS_POD_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
          ...(!providerEnvNames.has('OTEL_RESOURCE_ATTRIBUTES')
            ? [
                {
                  name: 'OTEL_RESOURCE_ATTRIBUTES',
                  value:
                    'k8s.namespace.name=$(AGENTS_POD_NAMESPACE),k8s.pod.name=$(AGENTS_POD_NAME),k8s.pod.uid=$(AGENTS_POD_UID)',
                },
              ]
            : []),
        ]
      : []
  const tracePodEnvNames = new Set(tracePodEnv.map(({ name }) => name))
  const trajectoryEnv: EnvVar[] =
    runnerAdapterType === 'codex-app-server'
      ? (
          [
            ...(usesStandardRunner && otlpEndpoint
              ? [{ name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: otlpEndpoint }]
              : []),
            ...(diskScratch.length ? [{ name: 'AGENTS_RUNNER_DISK_SCRATCH', value: diskScratch.join(',') }] : []),
            ...(ephemeralLimit > 0 ? [{ name: 'AGENTS_RUNNER_DISK_LIMIT_BYTES', value: String(ephemeralLimit) }] : []),
          ] satisfies EnvVar[]
        ).filter((entry) => !providerEnvNames.has(entry.name))
      : []

  const containerEnv: EnvVar[] = [
    { name: 'AGENT_RUN_SPEC', value: '/workspace/run.json' },
    { name: 'AGENT_RUNNER_SPEC_PATH', value: '/workspace/agent-runner.json' },
    ...(usesControllerAuthSecret ? [{ name: 'CODEX_HOME', value: codexHomePath }] : []),
    ...runIdentityEnv,
    ...cpuThreadEnv,
    ...trajectoryEnv,
    ...(authSecret ? [{ name: 'CODEX_AUTH', value: buildAuthSecretPath(authSecret) }] : []),
    ...cacheEnv.filter((entry) => !providerEnvNames.has(entry.name)),
    ...env.filter(({ name }) => !tracePodEnvNames.has(name)),
    ...steeringEnv,
    ...swarmEnv.filter(({ name }) => !tracePodEnvNames.has(name)),
    ...tracePodEnv,
    ...(systemPromptRef ? [{ name: 'CODEX_SYSTEM_PROMPT_PATH', value: '/workspace/.codex/system-prompt.txt' }] : []),
    ...(options.systemPromptHash
      ? [
          { name: 'CODEX_SYSTEM_PROMPT_EXPECTED_HASH', value: options.systemPromptHash },
          { name: 'CODEX_SYSTEM_PROMPT_REQUIRED', value: 'true' },
        ]
      : []),
  ]

  const mounts = [...volumeMounts, ...configVolumeMounts]
  const workspace =
    durable && !swarmDurable
      ? await prepareDurableJob(kube, agentRun, { mounts, volumes, env: containerEnv }, durableAttemptSpec)
      : null
  if (durableWorkflowStep && workspace && workspace.uid !== durableWorkflowStep.workspace.workspaceUid) {
    throw new Error('Durable workflow workspace UID drifted from pinned workflow checkpoint workspace')
  }
  const durableWorkspaceMetadata = workspace
    ? {
        uid: workspace.uid,
        attemptGeneration: workspace.fence.attemptGeneration,
        operationId: workspace.operationId,
        resumeCheckpoint: workspace.resumeCheckpoint,
      }
    : durable && swarmDurable
      ? {
          uid: swarmDurable.workspace.workspaceUid,
          attemptGeneration: swarmDurable.fence.attemptGeneration,
          operationId: swarmDurable.identity.logicalOperationId,
          resumeCheckpoint: swarmDurable.checkpoint?.resultRef
            ? {
                checkpointId: swarmDurable.checkpoint.operationId,
                resultRef: swarmDurable.checkpoint.resultRef.artifactKey,
                resultDigest: swarmDurable.checkpoint.resultRef.sha256,
              }
            : undefined,
        }
      : null

  const jobPodSpec: Record<string, unknown> = {
    serviceAccountName: serviceAccount,
    ...(automountServiceAccountToken === undefined ? {} : { automountServiceAccountToken }),
    restartPolicy: 'Never',
    containers: [
      {
        name: 'agent-runner',
        image: workloadImage,
        command: [binary],
        args,
        env: usesNvidiaGpu ? ensureNvidiaGpuLibraryPath(containerEnv) : containerEnv,
        envFrom: envFrom.length > 0 ? envFrom : undefined,
        resources,
        volumeMounts: mounts,
        terminationMessagePath: '/workspace/.agent/status.json',
        terminationMessagePolicy: 'File',
      },
    ],
    volumes: volumes.map((volume) => ({ name: volume.name, ...volume.spec })),
  }

  if (usesNvidiaGpu) {
    jobPodSpec.runtimeClassName = 'nvidia'
  }
  if (nodeSelector && Object.keys(nodeSelector).length > 0) {
    jobPodSpec.nodeSelector = nodeSelector
  }
  if (effectiveTolerations && effectiveTolerations.length > 0) {
    jobPodSpec.tolerations = effectiveTolerations
  }
  if (topologySpreadConstraints && topologySpreadConstraints.length > 0) {
    jobPodSpec.topologySpreadConstraints = topologySpreadConstraints
  }
  if (affinity && Object.keys(affinity).length > 0) {
    jobPodSpec.affinity = affinity
  }
  if (podSecurityContext && Object.keys(podSecurityContext).length > 0) {
    jobPodSpec.securityContext = podSecurityContext
  }
  if (imagePullSecrets && imagePullSecrets.length > 0) {
    jobPodSpec.imagePullSecrets = imagePullSecrets
  }
  if (priorityClassName) {
    jobPodSpec.priorityClassName = priorityClassName
  }
  if (schedulerName) {
    jobPodSpec.schedulerName = schedulerName
  }

  const invocation = durableWorkspaceMetadata ? (reusableRestateInvocationId ?? (await sendExecution(agentRun))) : null
  const jobLabels = durableWorkspaceMetadata
    ? {
        ...mergedLabels,
        [ATTEMPT_GENERATION_LABEL]: String(durableWorkspaceMetadata.attemptGeneration),
      }
    : mergedLabels
  const jobResource = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: jobName,
      namespace,
      labels: jobLabels,
      annotations: {
        [AGENT_RUN_SPEC_HASH_ANNOTATION]: acceptanceSpecHash,
        ...(providerAuthReceiptId ? { [PROVIDER_AUTH_RECEIPT_ANNOTATION]: providerAuthReceiptId } : {}),
        ...(durableWorkspaceMetadata && invocation
          ? {
              [WORKSPACE_UID]: durableWorkspaceMetadata.uid,
              [RESTATE_INVOCATION]: invocation,
              [ATTEMPT_GENERATION]: String(durableWorkspaceMetadata.attemptGeneration),
              [OPERATION_ID]: durableWorkspaceMetadata.operationId,
              ...(durableWorkspaceMetadata.resumeCheckpoint
                ? {
                    [CHECKPOINT_ID]: durableWorkspaceMetadata.resumeCheckpoint.checkpointId,
                    [RESULT_REF]: durableWorkspaceMetadata.resumeCheckpoint.resultRef,
                    [RESULT_DIGEST]: durableWorkspaceMetadata.resumeCheckpoint.resultDigest,
                  }
                : {}),
              ...(durableWorkflowStep
                ? {
                    [WORKFLOW_LOGICAL_OP_ID_ANNOTATION]: durableWorkflowStep.identity.logicalOperationId,
                    [WORKFLOW_INPUT_DIGEST_ANNOTATION]: durableWorkflowStep.inputDigest,
                    [WORKFLOW_ATTEMPT_GENERATION_ANNOTATION]: String(durableWorkflowStep.fence.attemptGeneration),
                    [WORKFLOW_WORKSPACE_UID_ANNOTATION]: durableWorkflowStep.workspace.workspaceUid,
                  }
                : {}),
            }
          : {}),
        ...(memoryReadOnly ? { [MEMORY_ACCESS_ANNOTATION]: 'read-only' } : {}),
      },
      ...(runUid
        ? {
            ownerReferences: [
              {
                apiVersion: 'agents.proompteng.ai/v1alpha1',
                kind: 'AgentRun',
                name: runName,
                uid: runUid,
              },
            ],
          }
        : {}),
    },
    spec: {
      ...(durable ? durableJobPolicy : { backoffLimit }),
      ...(activeDeadlineSeconds === undefined ? {} : { activeDeadlineSeconds }),
      template: {
        metadata: {
          labels: jobLabels,
        },
        spec: jobPodSpec,
      },
    },
  }

  let applied: Record<string, unknown>
  try {
    // Never re-apply suspend=true to a Job already released by Restate.
    applied = durable
      ? await kube.createManifest(JSON.stringify(jobResource), namespace)
      : await kube.apply(jobResource)
  } catch (error) {
    // The API server may have created the Job even if the request failed locally.
    const recovered = await getExistingAgentRunJobRef(
      kube,
      jobName,
      namespace,
      agentRun,
      runtimeType,
      durable,
      expectedExistingAttempt,
    )
    if (recovered) return recovered
    throw error
  }
  return buildRuntimeRef(runtimeType, jobName, namespace, {
    uid: asString(readNested(applied, ['metadata', 'uid'])),
    ...durableJobReference(applied),
    ...(durable ? { inputDigest: acceptanceSpecHash } : {}),
  })
}
