import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type * as restate from '@restatedev/restate-sdk'
import { SignJWT } from 'jose'

import type { TokenReviewIdentity } from '../../../linear-mcp/identity'
import { STEERING_AUDIENCE } from '../../../steering/schema'
import { createAgentRunReconciler } from '../../agents-controller/agent-run-reconciler'
import { normalizeConditions } from '../../agents-controller/conditions'
import { submitJobRun } from '../../agents-controller/job-runtime'
import { AgentRunIndex } from '../../agents-controller/queue-state'
import { isKubeConflict, RESOURCE_MAP, type KubernetesClient } from '../../kube-types'
import { asRecord, asString, readNested } from '../../primitives'
import { RELAY_AUDIENCE, RELAY_ID } from '../../relay/transport'
import {
  createRestateJwtVerifier,
  RESTATE_EXECUTION_INVOKE_PATH,
  RESTATE_JWT_V1_HEADER,
  RESTATE_SIGNATURE_SCHEME_HEADER,
} from '../auth'
import { createExecutionControllerHandler, DURABLE_EXECUTION_RECONCILE_PATH } from '../controller-http'
import { createRemoteExecutionReconciler } from '../server'
import { createAgentRunExecution, type AgentRunExecutionDecision, type AgentRunExecutionIdentity } from '../workflow'

export type AcceptanceCommandOptions = {
  cwd?: string
  env?: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number
}

export type AcceptanceCommandResult = {
  exitCode: number
  stdout: string
  stderr: string
}

export type AcceptanceCommandRunner = (
  command: string,
  args: string[],
  options?: AcceptanceCommandOptions,
) => Promise<AcceptanceCommandResult>

export const RUN_API_VERSION = 'agents.proompteng.ai/v1alpha1'
export const ACCEPTANCE_NAMESPACE = 'agents'
export const ACCEPTANCE_RESTATE_INGRESS = 'http://restate.restate.svc.cluster.local:8080'
export const ACCEPTANCE_CONTROLLER_URL = `http://agents-controllers-execution.agents.svc.cluster.local:8093${DURABLE_EXECUTION_RECONCILE_PATH}`
export const ACCEPTANCE_ARTIFACTS_ENDPOINT = 'http://rook-ceph-rgw-objectstore.rook-ceph.svc:80'
export const ACCEPTANCE_ARTIFACTS_BUCKET = 'agents-artifacts'

export const ISOLATED_RUNNER_ENV_KEYS = [
  'AGENT_RUN_NAME',
  'AGENT_RUN_NAMESPACE',
  'AGENT_RUN_UID',
  'AGENT_RUN_POD_NAME',
  'AGENTS_AGY_BINARY',
  'AGENTS_COMMAND_HISTORY',
  'AGENTS_DURABLE_WORKSPACE',
  'AGENTS_RESTATE_INGRESS_URL',
  'AGENTS_RUNNER_DISK_SCRATCH',
  'AGENTS_STEERING_RUNNER_URL',
  'AGENTS_STEERING_TOKEN_PATH',
  'AGENTS_SWARM_WORKSPACE',
  'AGY_ADC_AUTH',
  'AGY_BINARY',
  'CODEX_SYSTEM_PROMPT_EXPECTED_HASH',
  'CODEX_SYSTEM_PROMPT_PATH',
  'CODEX_SYSTEM_PROMPT_REQUIRED',
  'GIT_ASKPASS',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
] as const

export const snapshotAndClearRunnerEnv = (): (() => void) => {
  const snapshot = Object.fromEntries(ISOLATED_RUNNER_ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ISOLATED_RUNNER_ENV_KEYS) {
    delete process.env[key]
  }
  return () => {
    for (const key of ISOLATED_RUNNER_ENV_KEYS) {
      const value = snapshot[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

export const sha256Hex = (value: Buffer | Uint8Array | string) => createHash('sha256').update(value).digest('hex')

export const createKubeConflictError = (message: string) => Object.assign(new Error(message), { code: 409 })

const encodeBase58 = (bytes: Uint8Array): string => {
  let num = BigInt(`0x${Buffer.from(bytes).toString('hex')}`)
  let out = ''
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out
    num /= 58n
  }
  for (const byte of bytes) {
    if (byte === 0) out = `1${out}`
    else break
  }
  return out
}

export type RestateIdentityKeyPair = {
  publicKeyV1: string
  privateKey: KeyObject
}

export const generateRestateKeyPair = (): RestateIdentityKeyPair => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return {
    publicKeyV1: `publickeyv1_${encodeBase58(rawPublicKey)}`,
    privateKey,
  }
}

export const signRestateAttemptJwt = async (
  privateKey: KeyObject,
  claims: Record<string, unknown> = {},
): Promise<string> => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    aud: RESTATE_EXECUTION_INVOKE_PATH,
    nbf: now - 5,
    exp: now + 60,
    ...claims,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .sign(privateKey)
}

export const generateRelayKeyPair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' })

export const signRelayWorkloadJwt = async (
  privateKey: KeyObject,
  claims: Record<string, unknown> = {},
): Promise<string> => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    sub: RELAY_ID,
    aud: RELAY_AUDIENCE,
    exp: now + 120,
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
    .sign(privateKey)
}

const canonicalKind = (raw: string): string => {
  const normalized = raw.trim().toLowerCase()
  switch (normalized) {
    case 'agentrun':
    case 'agentruns':
    case RESOURCE_MAP.AgentRun:
      return 'agentrun'
    case 'agent':
    case 'agents':
    case RESOURCE_MAP.Agent:
      return 'agent'
    case 'agentprovider':
    case 'agentproviders':
    case RESOURCE_MAP.AgentProvider:
      return 'agentprovider'
    case 'job':
    case 'jobs':
    case 'jobs.batch':
      return 'job'
    case 'pod':
    case 'pods':
      return 'pod'
    case 'pvc':
    case 'persistentvolumeclaim':
    case 'persistentvolumeclaims':
      return 'pvc'
    case 'configmap':
    case 'configmaps':
      return 'configmap'
    case 'secret':
    case 'secrets':
      return 'secret'
    case 'namespace':
    case 'namespaces':
      return 'namespace'
    default:
      return normalized
  }
}

const parseLabelSelector = (selector: string | undefined): Array<[string, string]> => {
  if (!selector?.trim()) return []
  return selector
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf('=')
      return idx < 0
        ? ([entry, ''] as [string, string])
        : ([entry.slice(0, idx), entry.slice(idx + 1)] as [string, string])
    })
}

const deepMerge = (base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> => {
  const result: Record<string, unknown> = structuredClone(base)
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const existing = asRecord(result[key])
    const incoming = asRecord(value)
    if (existing && incoming) {
      result[key] = deepMerge(existing, incoming)
    } else {
      result[key] = structuredClone(value)
    }
  }
  return result
}

export type FaultInjection = {
  stage: 'before' | 'after'
  error: Error
}

export type KubeEffects = {
  pvcCreates: number
  jobCreates: number
  jobPatches: number
  jobUnsuspends: number
  configMapCreates: number
  configMapPatches: number
  statusWrites: number
  reads: Array<{ kind: string; name: string; namespace: string }>
}

export const createAcceptanceKubeFixture = (
  options: {
    defaultStorageClass?: string
    namespaceUid?: string
    artifactAccessKey?: string
    artifactSecretKey?: string
  } = {},
) => {
  const defaultStorageClass = options.defaultStorageClass ?? 'rook-ceph-block'
  const namespaceUid = options.namespaceUid ?? randomUUID()
  const artifactAccessKey = options.artifactAccessKey ?? 'acceptance-rgw-key'
  const artifactSecretKey = options.artifactSecretKey ?? 'acceptance-rgw-secret'
  const objects = new Map<string, Record<string, unknown>>()
  const podLogs = new Map<string, string>()
  const faults = new Map<string, FaultInjection[]>()
  let versionCounter = 100
  let uidCounter = 1

  const nextRv = () => String(versionCounter++)
  const nextUid = (prefix: string) => `${prefix}-uid-${uidCounter++}`
  const storageKey = (kind: string, namespace: string, name: string) => `${canonicalKind(kind)}/${namespace}/${name}`

  const effects: KubeEffects = {
    pvcCreates: 0,
    jobCreates: 0,
    jobPatches: 0,
    jobUnsuspends: 0,
    configMapCreates: 0,
    configMapPatches: 0,
    statusWrites: 0,
    reads: [],
  }

  const consumeFault = (key: string): FaultInjection | undefined => {
    const queue = faults.get(key)
    if (!queue?.length) return undefined
    const next = queue.shift()
    if (queue.length === 0) faults.delete(key)
    return next
  }

  const seed = (resource: Record<string, unknown>, namespaceOverride?: string) => {
    const kind = canonicalKind(asString(resource.kind) ?? '')
    const metadata = asRecord(resource.metadata) ?? {}
    const name = asString(metadata.name)
    if (!kind || !name) throw new Error('Seeded Kubernetes object requires kind and metadata.name')
    const namespace =
      kind === 'namespace' ? '' : (namespaceOverride ?? asString(metadata.namespace) ?? ACCEPTANCE_NAMESPACE)
    const cloned = structuredClone(resource)
    const clonedMeta = asRecord(cloned.metadata) ?? {}
    if (!asString(clonedMeta.uid)) clonedMeta.uid = nextUid(kind)
    if (!asString(clonedMeta.resourceVersion)) clonedMeta.resourceVersion = nextRv()
    if (kind !== 'namespace') clonedMeta.namespace = namespace
    cloned.metadata = clonedMeta
    objects.set(storageKey(kind, namespace, name), cloned)
    return structuredClone(cloned)
  }

  // Seed default namespace and private artifact credentials Secret.
  seed({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: { name: ACCEPTANCE_NAMESPACE, uid: namespaceUid },
  })
  seed({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: 'agents-artifacts', namespace: ACCEPTANCE_NAMESPACE },
    data: {
      AWS_ACCESS_KEY_ID: Buffer.from(artifactAccessKey, 'utf8').toString('base64'),
      AWS_SECRET_ACCESS_KEY: Buffer.from(artifactSecretKey, 'utf8').toString('base64'),
    },
  })

  const kube: KubernetesClient = {
    get: async (resource, name, namespace) => {
      const kind = canonicalKind(resource)
      const ns = kind === 'namespace' ? '' : namespace
      effects.reads.push({ kind, name, namespace: ns })
      const found = objects.get(storageKey(kind, ns, name))
      return found ? structuredClone(found) : null
    },
    list: async (resource, namespace, labelSelector) => {
      const kind = canonicalKind(resource)
      const expectedLabels = parseLabelSelector(labelSelector)
      const items: Record<string, unknown>[] = []
      for (const [key, value] of objects.entries()) {
        if (!key.startsWith(`${kind}/${namespace}/`)) continue
        const labels = asRecord(readNested(value, ['metadata', 'labels'])) ?? {}
        const matches = expectedLabels.every(([labelKey, labelValue]) => labels[labelKey] === labelValue)
        if (matches) items.push(structuredClone(value))
      }
      return { items }
    },
    listEvents: async () => ({ items: [] }),
    logs: async ({ pod, namespace }) => podLogs.get(`${namespace}/${pod}`) ?? '',
    createManifest: async (manifestText, namespace) => {
      const parsed = JSON.parse(manifestText) as Record<string, unknown>
      const kind = canonicalKind(asString(parsed.kind) ?? '')
      const fault = consumeFault(`createManifest:${kind}`)
      if (fault?.stage === 'before') throw fault.error

      const meta = asRecord(parsed.metadata) ?? {}
      const name = asString(meta.name)
      const ns = kind === 'namespace' ? '' : (namespace ?? asString(meta.namespace) ?? ACCEPTANCE_NAMESPACE)
      if (!name) throw new Error(`Manifest for ${kind} missing metadata.name`)
      const key = storageKey(kind, ns, name)
      if (objects.has(key)) throw createKubeConflictError(`${kind} ${ns}/${name} already exists`)

      const stored = structuredClone(parsed)
      const storedMeta = asRecord(stored.metadata) ?? {}
      storedMeta.namespace = ns
      storedMeta.uid = asString(storedMeta.uid) ?? nextUid(kind)
      storedMeta.resourceVersion = nextRv()
      stored.metadata = storedMeta

      if (kind === 'pvc') {
        const spec = asRecord(stored.spec) ?? {}
        if (!asString(spec.storageClassName)) spec.storageClassName = defaultStorageClass
        stored.spec = spec
        stored.status = asRecord(stored.status) ?? { phase: 'Pending' }
        effects.pvcCreates += 1
      } else if (kind === 'job') {
        stored.status = asRecord(stored.status) ?? {}
        effects.jobCreates += 1
      } else if (kind === 'configmap') {
        effects.configMapCreates += 1
      }

      objects.set(key, stored)
      if (fault?.stage === 'after') throw fault.error
      return structuredClone(stored)
    },
    apply: async (resource) => {
      const kind = canonicalKind(asString(resource.kind) ?? '')
      const meta = asRecord(resource.metadata) ?? {}
      const name = asString(meta.name)
      const ns = kind === 'namespace' ? '' : (asString(meta.namespace) ?? ACCEPTANCE_NAMESPACE)
      if (!name) throw new Error(`apply for ${kind} missing metadata.name`)
      const key = storageKey(kind, ns, name)
      const existing = objects.get(key)
      const merged = existing ? deepMerge(existing, resource) : structuredClone(resource)
      const mergedMeta = asRecord(merged.metadata) ?? {}
      mergedMeta.namespace = ns
      mergedMeta.uid = asString(mergedMeta.uid) ?? asString(readNested(existing, ['metadata', 'uid'])) ?? nextUid(kind)
      mergedMeta.resourceVersion = nextRv()
      merged.metadata = mergedMeta
      objects.set(key, merged)
      return structuredClone(merged)
    },
    applyManifest: async (manifestText, namespace) => {
      const parsed = JSON.parse(manifestText) as Record<string, unknown>
      const meta = asRecord(parsed.metadata) ?? {}
      if (namespace) meta.namespace = namespace
      parsed.metadata = meta
      return kube.apply(parsed)
    },
    applyStatus: async (resource) => {
      const kind = canonicalKind(asString(resource.kind) ?? '')
      const fault = consumeFault(`applyStatus:${kind}`)
      if (fault?.stage === 'before') throw fault.error

      const meta = asRecord(resource.metadata) ?? {}
      const name = asString(meta.name)
      const ns = asString(meta.namespace) ?? ACCEPTANCE_NAMESPACE
      if (!name) throw new Error(`applyStatus for ${kind} missing metadata.name`)
      const key = storageKey(kind, ns, name)
      const existing = objects.get(key)
      if (!existing) throw new Error(`${kind} ${ns}/${name} not found`)
      const expectedRv = asString(meta.resourceVersion)
      const currentRv = asString(readNested(existing, ['metadata', 'resourceVersion']))
      if (expectedRv && expectedRv !== currentRv) {
        throw createKubeConflictError(`${kind} ${ns}/${name} resourceVersion conflict`)
      }
      const next = structuredClone(existing)
      next.status = deepMerge(asRecord(next.status) ?? {}, asRecord(resource.status) ?? {})
      const nextMeta = asRecord(next.metadata) ?? {}
      nextMeta.resourceVersion = nextRv()
      next.metadata = nextMeta
      objects.set(key, next)
      effects.statusWrites += 1
      if (fault?.stage === 'after') throw fault.error
      return structuredClone(next)
    },
    patch: async (resource, name, namespace, patch) => {
      const kind = canonicalKind(resource)
      const fault = consumeFault(`patch:${kind}`)
      if (fault?.stage === 'before') throw fault.error

      const key = storageKey(kind, namespace, name)
      const existing = objects.get(key)
      if (!existing) throw new Error(`${kind} ${namespace}/${name} not found`)
      const patchMeta = asRecord(patch.metadata)
      const expectedRv = asString(patchMeta?.resourceVersion)
      const currentRv = asString(readNested(existing, ['metadata', 'resourceVersion']))
      if (expectedRv && expectedRv !== currentRv) {
        throw createKubeConflictError(
          `${kind} ${namespace}/${name} resourceVersion conflict (${expectedRv} != ${currentRv})`,
        )
      }
      const expectedUid = asString(patchMeta?.uid)
      const currentUid = asString(readNested(existing, ['metadata', 'uid']))
      if (expectedUid && expectedUid !== currentUid) {
        throw createKubeConflictError(`${kind} ${namespace}/${name} UID conflict (${expectedUid} != ${currentUid})`)
      }

      const wasSuspended = readNested(existing, ['spec', 'suspend']) === true
      const next = deepMerge(existing, patch)
      const nextMeta = asRecord(next.metadata) ?? {}
      nextMeta.resourceVersion = nextRv()
      next.metadata = nextMeta
      objects.set(key, next)

      if (kind === 'job') {
        effects.jobPatches += 1
        if (wasSuspended && readNested(next, ['spec', 'suspend']) === false) {
          effects.jobUnsuspends += 1
        }
      } else if (kind === 'configmap') {
        effects.configMapPatches += 1
      }

      if (fault?.stage === 'after') throw fault.error
      return structuredClone(next)
    },
    delete: async (resource, name, namespace) => {
      const kind = canonicalKind(resource)
      const key = storageKey(kind, namespace, name)
      const existing = objects.get(key) ?? null
      objects.delete(key)
      return existing ? structuredClone(existing) : null
    },
  }

  const getObject = (kind: string, name: string, namespace = ACCEPTANCE_NAMESPACE) => {
    const found = objects.get(storageKey(kind, kind === 'namespace' ? '' : namespace, name))
    return found ? structuredClone(found) : null
  }

  const updateObject = (
    kind: string,
    name: string,
    mutator: (current: Record<string, unknown>) => void,
    namespace = ACCEPTANCE_NAMESPACE,
  ) => {
    const key = storageKey(kind, kind === 'namespace' ? '' : namespace, name)
    const current = objects.get(key)
    if (!current) throw new Error(`Object ${key} does not exist`)
    const next = structuredClone(current)
    mutator(next)
    const meta = asRecord(next.metadata) ?? {}
    meta.resourceVersion = nextRv()
    next.metadata = meta
    objects.set(key, next)
    return structuredClone(next)
  }

  const injectFaultOnce = (operationKey: string, fault: FaultInjection) => {
    const existing = faults.get(operationKey) ?? []
    existing.push(fault)
    faults.set(operationKey, existing)
  }

  const setPodLogs = (podName: string, logsText: string, namespace = ACCEPTANCE_NAMESPACE) => {
    podLogs.set(`${namespace}/${podName}`, logsText)
  }

  const createDurableControllerReconciler = (
    overrides: Partial<Parameters<typeof createAgentRunReconciler>[0]> = {},
  ) => {
    const hasJobCondition = (job: Record<string, unknown>, type: string) => {
      const conditions = readNested(job, ['status', 'conditions'])
      if (!Array.isArray(conditions)) return false
      return conditions.some((entry) => {
        const record = asRecord(entry)
        return asString(record?.type) === type && asString(record?.status) === 'True'
      })
    }
    return createAgentRunReconciler({
      setStatus: async (client, agentRun, nextStatus) => {
        const metadata = asRecord(agentRun.metadata) ?? {}
        const name = asString(metadata.name) ?? ''
        const namespace = asString(metadata.namespace) ?? ACCEPTANCE_NAMESPACE
        const latest = await client.get(RESOURCE_MAP.AgentRun, name, namespace)
        const latestRv = asString(readNested(latest, ['metadata', 'resourceVersion']))
        await client.applyStatus({
          apiVersion: RUN_API_VERSION,
          kind: 'AgentRun',
          metadata: {
            name,
            namespace,
            ...(latestRv ? { resourceVersion: latestRv } : {}),
          },
          status: nextStatus,
        })
      },
      nowIso: () => '2026-12-13T21:00:00.000Z',
      isKubeNotFoundError: () => false,
      resolveJobImage: () => 'registry.example/agent-runner:acceptance',
      getAgentRunRetentionDecision: () => ({ eligible: false }),
      getPrimitivesStore: async () => null,
      getTemporalClient: async () => ({}),
      reconcileWorkflowRun: async () => undefined,
      submitJobRun,
      submitCustomRun: async () => {
        throw new Error('custom runtime not used in durable acceptance')
      },
      submitTemporalRun: async () => {
        throw new Error('temporal runtime not used in durable acceptance')
      },
      reconcileTemporalRun: async () => undefined,
      buildConditions: (resource) => normalizeConditions(readNested(resource, ['status', 'conditions'])),
      isAgentRunImmutabilityEnforced: () => true,
      isAgentRunIdempotencyEnabled: () => false,
      parseQueueLimits: () => ({ perNamespace: 0, perRepo: 0, cluster: 0 }),
      parseRateLimits: () => ({ perNamespace: 0, perRepo: 0, cluster: 0, windowSeconds: 60 }),
      getControllerRateState: () => ({
        cluster: { count: 0, resetAt: 0 },
        perNamespace: new Map(),
        perRepo: new Map(),
      }),
      validateImplementationContract: () => ({ ok: true as const, requiredKeys: [] }),
      buildContractStatus: () => undefined,
      resolveRunnerServiceAccount: () => 'acceptance-runner',
      applyJobTtlAfterStatus: async () => undefined,
      verifyJobConfigMaps: async () => ({ ok: true as const, names: [] }),
      isJobComplete: (job) => hasJobCondition(job, 'Complete'),
      isJobFailed: (job) => hasJobCondition(job, 'Failed'),
      ...overrides,
    })
  }

  const defaultConcurrency = {
    perNamespace: 10,
    perAgent: 10,
    cluster: 100,
    uncappedAgents: new Set<string>(),
    repoConcurrency: { enabled: false, defaultLimit: 0, overrides: new Map<string, number>() },
  }

  const reconcileRun = async (
    reconciler: ReturnType<typeof createAgentRunReconciler>,
    runName: string,
    namespace = ACCEPTANCE_NAMESPACE,
  ) => {
    const current = getObject('agentrun', runName, namespace)
    if (!current) throw new Error(`AgentRun ${namespace}/${runName} not found`)
    return reconciler.reconcileAgentRun(kube, current, namespace, [], new AgentRunIndex(), defaultConcurrency)
  }

  const seedProviderAndAgent = (input: {
    providerName: string
    agentName: string
    adapterType: 'codex-app-server' | 'agy-cli' | 'exec'
    serviceAccountName?: string
  }) => {
    const adapterSpec =
      input.adapterType === 'codex-app-server'
        ? { type: 'codex-app-server', codex: { cwd: '/workspace/lab' } }
        : input.adapterType === 'agy-cli'
          ? { type: 'agy-cli', agy: { cwd: '/workspace/lab', adcAuth: false } }
          : { type: 'exec', exec: { binary: '/usr/local/bin/agent-runner' } }

    const provider = seed({
      apiVersion: RUN_API_VERSION,
      kind: 'AgentProvider',
      metadata: { name: input.providerName, namespace: ACCEPTANCE_NAMESPACE },
      spec: {
        binary: '/usr/local/bin/agent-runner',
        workload: {
          image: `registry.example/${input.providerName}:acceptance`,
          serviceAccountName: input.serviceAccountName ?? `${input.providerName}-runner`,
        },
        adapter: adapterSpec,
        outputArtifacts: [
          { name: 'runner-result', path: '/workspace/.agent/result.json', key: '{{ inputs.artifactKey }}' },
          { name: 'runner-log', path: '/workspace/.agent/runner.log' },
        ],
      },
      status: { conditions: [{ type: 'Ready', status: 'True' }] },
    })

    const agent = seed({
      apiVersion: RUN_API_VERSION,
      kind: 'Agent',
      metadata: { name: input.agentName, namespace: ACCEPTANCE_NAMESPACE },
      spec: {
        providerRef: { name: input.providerName },
        defaults: { systemPrompt: 'Acceptance system instructions — must never enter Restate journal.' },
      },
    })
    return { provider, agent }
  }

  const seedDurableAgentRun = (input: {
    name: string
    uid?: string
    agentName: string
    prompt?: string
    artifactKey?: string
    namespace?: string
    extraParameters?: Record<string, string>
  }) => {
    const uid = input.uid ?? randomUUID()
    const namespace = input.namespace ?? ACCEPTANCE_NAMESPACE
    return seed(
      {
        apiVersion: RUN_API_VERSION,
        kind: 'AgentRun',
        metadata: {
          name: input.name,
          namespace,
          uid,
          generation: 1,
          finalizers: ['agents.proompteng.ai/runtime-cleanup'],
        },
        spec: {
          agentRef: { name: input.agentName },
          implementation: {
            inline: {
              text: input.prompt ?? 'SECRET_MODEL_PROMPT_TEXT: fix durable execution bug and verify tests',
            },
          },
          runtime: {
            type: 'job',
            config: { execution: 'restate' },
          },
          parameters: {
            ...(input.artifactKey
              ? { artifactKey: input.artifactKey }
              : { artifactKey: `agentruns/${namespace}/${input.name}/${uid}/result.json` }),
            ...input.extraParameters,
          },
        },
        status: { phase: 'Pending' },
      },
      namespace,
    )
  }

  const seedJobPod = (input: {
    podName: string
    podUid: string
    jobName: string
    jobUid: string
    serviceAccountName: string
    phase?: string
    startTime?: string
    deletionTimestamp?: string | null
    evictedReason?: string
    terminationMessage?: string
    namespace?: string
  }) => {
    const namespace = input.namespace ?? ACCEPTANCE_NAMESPACE
    return seed(
      {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: {
          name: input.podName,
          namespace,
          uid: input.podUid,
          labels: {
            'job-name': input.jobName,
            'batch.kubernetes.io/job-name': input.jobName,
          },
          ...(input.deletionTimestamp ? { deletionTimestamp: input.deletionTimestamp } : {}),
          ownerReferences: [
            {
              apiVersion: 'batch/v1',
              kind: 'Job',
              name: input.jobName,
              uid: input.jobUid,
              controller: true,
            },
          ],
        },
        spec: {
          serviceAccountName: input.serviceAccountName,
        },
        status: {
          phase: input.phase ?? 'Running',
          startTime: input.startTime ?? '2026-12-13T21:00:05.000Z',
          ...(input.evictedReason ? { reason: input.evictedReason, message: 'Pod evicted via DisruptionTarget' } : {}),
          containerStatuses: [
            {
              name: 'agent-runner',
              state: input.terminationMessage
                ? { terminated: { exitCode: input.phase === 'Succeeded' ? 0 : 143, message: input.terminationMessage } }
                : { running: {} },
            },
          ],
        },
      },
      namespace,
    )
  }

  const simulatePodEvictionAndReplacement = (input: {
    jobName: string
    jobUid: string
    oldPodName: string
    newPodName: string
    newPodUid: string
    serviceAccountName: string
    namespace?: string
  }) => {
    const namespace = input.namespace ?? ACCEPTANCE_NAMESPACE
    updateObject(
      'pod',
      input.oldPodName,
      (pod) => {
        const meta = asRecord(pod.metadata) ?? {}
        meta.deletionTimestamp = '2026-12-13T21:01:00.000Z'
        pod.metadata = meta
        pod.status = {
          phase: 'Failed',
          reason: 'Evicted',
          message: 'Node preemption triggered DisruptionTarget',
          startTime: '2026-12-13T21:00:05.000Z',
          conditions: [{ type: 'DisruptionTarget', status: 'True', reason: 'PreemptionByScheduler' }],
          containerStatuses: [
            {
              name: 'agent-runner',
              state: { terminated: { exitCode: 143, reason: 'DisruptionTarget' } },
            },
          ],
        }
      },
      namespace,
    )
    updateObject(
      'job',
      input.jobName,
      (job) => {
        job.status = {
          ...asRecord(job.status),
          active: 1,
          failed: 1,
          startTime: '2026-12-13T21:00:01.000Z',
        }
      },
      namespace,
    )
    return seedJobPod({
      podName: input.newPodName,
      podUid: input.newPodUid,
      jobName: input.jobName,
      jobUid: input.jobUid,
      serviceAccountName: input.serviceAccountName,
      phase: 'Running',
      startTime: '2026-12-13T21:01:05.000Z',
      namespace,
    })
  }

  return {
    kube,
    effects,
    namespaceUid,
    artifactAccessKey,
    artifactSecretKey,
    seed,
    getObject,
    updateObject,
    injectFaultOnce,
    setPodLogs,
    createDurableControllerReconciler,
    reconcileRun,
    seedProviderAndAgent,
    seedDurableAgentRun,
    seedJobPod,
    simulatePodEvictionAndReplacement,
    isKubeConflict,
  }
}

export type RestateJournalCapture = {
  dispatchRequests: Array<{ url: string; body: string }>
  workflowInputs: unknown[]
  ctxRunResults: unknown[]
  sleepsMs: number[]
}

export const createAcceptanceRestateFixture = (options: {
  kube: Pick<KubernetesClient, 'get' | 'patch'>
  namespaces?: readonly string[]
}) => {
  const namespaces = options.namespaces ?? [ACCEPTANCE_NAMESPACE]
  let currentKeyPair = generateRestateKeyPair()
  let trustedPublicKeys = [currentKeyPair.publicKeyV1]
  let verifier = createRestateJwtVerifier(trustedPublicKeys)

  const acceptedWorkflows = new Map<
    string,
    { invocationId: string; input: AgentRunExecutionIdentity; attempts: number }
  >()
  const ingressFaults: Array<
    { kind: 'before'; responseOrError: Response | Error } | { kind: 'after'; responseOrError: Response | Error }
  > = []
  const controllerResponseFaults: Array<{ stage: 'before' | 'after'; error: Error }> = []

  const journal: RestateJournalCapture = {
    dispatchRequests: [],
    workflowInputs: [],
    ctxRunResults: [],
    sleepsMs: [],
  }

  const controllerHandler = createExecutionControllerHandler({
    kube: options.kube,
    namespaces,
    verifyAuth: (headers) => verifier(headers),
  })

  const controllerFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const fault = controllerResponseFaults.shift()
    if (fault?.stage === 'before') throw fault.error
    const response = await controllerHandler(new Request(input, init))
    if (fault?.stage === 'after') throw fault.error
    return response
  }) as typeof fetch

  const remoteReconciler = createRemoteExecutionReconciler(ACCEPTANCE_CONTROLLER_URL, controllerFetch)

  const ingressFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? init.body : ''
    journal.dispatchRequests.push({ url, body })

    const fault = ingressFaults.shift()
    if (fault?.kind === 'before') {
      if (fault.responseOrError instanceof Error) throw fault.responseOrError
      return fault.responseOrError
    }

    const match = /\/AgentRunExecution\/([^/]+)\/run\/send$/.exec(new URL(url).pathname)
    if (!match?.[1]) {
      return new Response('not found', { status: 404 })
    }
    const uid = decodeURIComponent(match[1])
    const parsed = JSON.parse(body) as AgentRunExecutionIdentity
    const existing = acceptedWorkflows.get(uid)
    let status: 'Accepted' | 'PreviouslyAccepted'
    let invocationId: string
    if (existing) {
      existing.attempts += 1
      status = 'PreviouslyAccepted'
      invocationId = existing.invocationId
    } else {
      invocationId = `inv_${sha256Hex(`restate-invocation:${uid}`).slice(0, 16)}`
      acceptedWorkflows.set(uid, { invocationId, input: parsed, attempts: 1 })
      status = 'Accepted'
    }

    if (fault?.kind === 'after') {
      if (fault.responseOrError instanceof Error) throw fault.responseOrError
      return fault.responseOrError
    }

    return new Response(JSON.stringify({ status, invocationId }), {
      status: 202,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const rotateSigningKey = (keepOldKey: boolean) => {
    const previous = currentKeyPair
    currentKeyPair = generateRestateKeyPair()
    trustedPublicKeys = keepOldKey ? [previous.publicKeyV1, currentKeyPair.publicKeyV1] : [currentKeyPair.publicKeyV1]
    verifier = createRestateJwtVerifier(trustedPublicKeys)
    return { previous, current: currentKeyPair }
  }

  const revokeAllTrustedKeys = () => {
    const replacement = generateRestateKeyPair()
    trustedPublicKeys = [replacement.publicKeyV1]
    verifier = createRestateJwtVerifier(trustedPublicKeys)
    return replacement
  }

  // Runs the REAL AgentRunExecution workflow handler with deterministic per-attempt Ed25519 JWT signing
  // and real ctx.run retry behavior on transient errors (non-TerminalError).
  const driveWorkflow = async (
    input: AgentRunExecutionIdentity,
    optionsDrive: {
      invocationId?: string
      maxSteps?: number
      maxRetriesPerStep?: number
      customJwt?: string | null
      onBeforeStep?: (stepIndex: number) => Promise<void> | void
      onAfterSleep?: (stepIndex: number, sleepMs: number) => Promise<void> | void
    } = {},
  ): Promise<AgentRunExecutionDecision> => {
    const maxSteps = optionsDrive.maxSteps ?? 12
    const maxRetriesPerStep = optionsDrive.maxRetriesPerStep ?? 3
    const invocationId =
      optionsDrive.invocationId ?? acceptedWorkflows.get(input.uid)?.invocationId ?? `inv_${input.uid.slice(0, 12)}`
    const workflow = createAgentRunExecution({ reconcile: remoteReconciler }) as unknown as {
      workflow: {
        run: (ctx: restate.WorkflowContext, payload: AgentRunExecutionIdentity) => Promise<AgentRunExecutionDecision>
      }
    }

    journal.workflowInputs.push(structuredClone(input))
    let stepIndex = 0
    let currentAttemptHeaders = new Map<string, string>()

    const refreshAttemptHeaders = async () => {
      if (optionsDrive.customJwt === null) {
        currentAttemptHeaders = new Map()
        return
      }
      const jwt = optionsDrive.customJwt ?? (await signRestateAttemptJwt(currentKeyPair.privateKey))
      currentAttemptHeaders = new Map([
        [RESTATE_SIGNATURE_SCHEME_HEADER, 'v1'],
        [RESTATE_JWT_V1_HEADER, jwt],
      ])
    }

    const ctx = {
      key: input.uid,
      request: () => ({ id: invocationId, attemptHeaders: currentAttemptHeaders }),
      run: async (_name: string, fn: () => Promise<AgentRunExecutionDecision>) => {
        stepIndex += 1
        if (stepIndex > maxSteps) {
          throw new Error(`Acceptance workflow exceeded maxSteps (${maxSteps})`)
        }
        let lastError: unknown
        for (let attempt = 1; attempt <= maxRetriesPerStep; attempt += 1) {
          await optionsDrive.onBeforeStep?.(stepIndex)
          await refreshAttemptHeaders()
          try {
            const value = await fn()
            journal.ctxRunResults.push(structuredClone(value))
            return value
          } catch (error) {
            lastError = error
            if (error instanceof Error && error.name === 'TerminalError') throw error
            if (attempt === maxRetriesPerStep) throw error
          }
        }
        throw lastError
      },
      sleep: async (ms: number) => {
        journal.sleepsMs.push(ms)
        await optionsDrive.onAfterSleep?.(stepIndex, ms)
      },
    } as unknown as restate.WorkflowContext

    return workflow.workflow.run(ctx, input)
  }

  const assertJournalFreeOfSensitiveData = (forbiddenSecretsAndModelTexts: readonly string[]) => {
    const serialized = JSON.stringify(journal)
    for (const sensitive of forbiddenSecretsAndModelTexts) {
      if (!sensitive) continue
      if (serialized.includes(sensitive)) {
        throw new Error(`Restate journal leaked sensitive data matching "${sensitive.slice(0, 32)}"`)
      }
    }
    if (serialized.includes('x-restate-jwt-v1') || serialized.includes('eyJhbGciOi')) {
      throw new Error('Restate journal leaked JWT token material')
    }
  }

  return {
    journal,
    acceptedWorkflows,
    controllerHandler,
    remoteReconciler,
    ingressFetch,
    getCurrentKeyPair: () => currentKeyPair,
    rotateSigningKey,
    revokeAllTrustedKeys,
    failIngressBeforeAcceptOnce: (responseOrError: Response | Error) => {
      ingressFaults.push({ kind: 'before', responseOrError })
    },
    failIngressAfterAcceptOnce: (responseOrError: Response | Error) => {
      ingressFaults.push({ kind: 'after', responseOrError })
    },
    failControllerResponseAfterCommitOnce: (error: Error) => {
      controllerResponseFaults.push({ stage: 'after', error })
    },
    failControllerBeforeRequestOnce: (error: Error) => {
      controllerResponseFaults.push({ stage: 'before', error })
    },
    driveWorkflow,
    assertJournalFreeOfSensitiveData,
  }
}

export type ArtifactStoreRequestRecord = {
  method: string
  key: string
  status: number
  ifNoneMatch: string | null
  sha256: string | null
}

export const createAcceptanceArtifactStoreFixture = (
  options: {
    bucket?: string
    accessKey?: string
    endpoint?: string
  } = {},
) => {
  const bucket = options.bucket ?? ACCEPTANCE_ARTIFACTS_BUCKET
  let activeAccessKey = options.accessKey ?? 'acceptance-rgw-key'
  const endpoint = options.endpoint ?? ACCEPTANCE_ARTIFACTS_ENDPOINT
  const objects = new Map<string, Buffer>()
  const requests: ArtifactStoreRequestRecord[] = []
  let nextPutFault: 'after-commit' | '429' | '503' | null = null
  let corruptNextRead = false

  const fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    const prefix = `/${bucket}/`
    const key = url.pathname.startsWith(prefix) ? decodeURIComponent(url.pathname.slice(prefix.length)) : ''
    const authorization = request.headers.get('authorization')
    const contentSha256 = request.headers.get('x-amz-content-sha256')
    const ifNoneMatch = request.headers.get('if-none-match')
    const body = method === 'PUT' ? Buffer.from(await request.arrayBuffer()) : Buffer.alloc(0)

    const record = (status: number) => {
      requests.push({ method, key, status, ifNoneMatch, sha256: contentSha256 })
    }

    if (
      !authorization?.startsWith(`AWS4-HMAC-SHA256 Credential=${activeAccessKey}/`) ||
      contentSha256 !== sha256Hex(body)
    ) {
      record(403)
      return new Response('SignatureDoesNotMatch', { status: 403 })
    }

    if (method === 'PUT') {
      const fault = nextPutFault
      nextPutFault = null
      if (fault === '429') {
        record(429)
        return new Response('SlowDown', { status: 429 })
      }
      if (fault === '503') {
        record(503)
        return new Response('ServiceUnavailable', { status: 503 })
      }
      if (ifNoneMatch === '*' && objects.has(key)) {
        record(412)
        return new Response('PreconditionFailed', { status: 412 })
      }
      objects.set(key, body)
      if (fault === 'after-commit') {
        record(500)
        throw new Error('ECONNRESET: lost HTTP response after S3 PUT committed')
      }
      record(200)
      return new Response('', { status: 200, headers: { etag: `"${sha256Hex(body)}"` } })
    }

    if (method === 'GET') {
      const stored = objects.get(key)
      if (!stored) {
        record(404)
        return new Response('NoSuchKey', { status: 404 })
      }
      let payload = stored
      if (corruptNextRead) {
        corruptNextRead = false
        payload = Buffer.from(`${stored.toString('utf8')}\n[CORRUPTED_STORAGE_BYTES]`, 'utf8')
      }
      const rangeHeader = request.headers.get('range')
      if (rangeHeader) {
        const tailMatch = /^bytes=-(\d+)$/.exec(rangeHeader)
        if (tailMatch?.[1]) {
          const maxTail = Number(tailMatch[1])
          const start = Math.max(0, payload.byteLength - maxTail)
          const slice = payload.subarray(start)
          record(206)
          return new Response(new Uint8Array(slice), {
            status: 206,
            headers: {
              'content-range': `bytes ${start}-${Math.max(start, payload.byteLength - 1)}/${payload.byteLength}`,
              'content-length': String(slice.byteLength),
            },
          })
        }
      }
      record(200)
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      })
    }

    record(405)
    return new Response('MethodNotAllowed', { status: 405 })
  }) as typeof fetch

  return {
    endpoint,
    bucket,
    objects,
    requests,
    fetchImpl,
    failPutAfterCommitOnce: () => {
      nextPutFault = 'after-commit'
    },
    throttlePut429Once: () => {
      nextPutFault = '429'
    },
    failPut503Once: () => {
      nextPutFault = '503'
    },
    corruptNextReadOnce: () => {
      corruptNextRead = true
    },
    deleteObjectBody: (key: string) => objects.delete(key),
    revokeAccessKey: () => {
      activeAccessKey = 'rotated-revoked-rgw-key'
    },
  }
}

export const createAcceptanceGitFixture = async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'durable-acceptance-git-'))
  const upstreamDir = join(rootDir, 'upstream')
  const checkoutDir = join(rootDir, 'lab')
  const cacheDir = join(rootDir, 'shared-cache')
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: rootDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }

  const runGitSync = (args: string[], cwd = rootDir, extraEnv?: Record<string, string>) =>
    spawnSync('git', ['-c', `url.file://${upstreamDir}.insteadOf=https://github.com/proompteng/lab.git`, ...args], {
      cwd,
      env: { ...baseEnv, ...extraEnv },
      encoding: 'utf8',
    })

  const ok = (args: string[], cwd = rootDir) => {
    const result = runGitSync(args, cwd)
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`)
    }
    return result.stdout.trim()
  }

  const commitFile = async (repoDir: string, relativePath: string, content: string, message: string) => {
    await writeFile(join(repoDir, relativePath), content, 'utf8')
    ok(['add', relativePath], repoDir)
    ok(['-c', 'user.name=Acceptance', '-c', 'user.email=acceptance@example.invalid', 'commit', '-m', message], repoDir)
    return ok(['rev-parse', 'HEAD'], repoDir)
  }

  ok(['init', '-b', 'main', upstreamDir])
  ok(['config', 'uploadpack.allowFilter', 'true'], upstreamDir)
  const initialSha = await commitFile(upstreamDir, 'README.md', '# acceptance baseline\n', 'baseline commit')

  const commands: string[][] = []
  const runner: AcceptanceCommandRunner = async (command, args, opts) => {
    commands.push([command, ...args])
    const result = runGitSync(args, opts?.cwd ?? rootDir, opts?.env)
    return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
  }

  return {
    rootDir,
    upstreamDir,
    checkoutDir,
    cacheDir,
    initialSha,
    commands,
    runner,
    ok,
    commitFile,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  }
}

export const createAcceptanceAuthFixture = () => {
  const tokenIdentities = new Map<string, TokenReviewIdentity>()
  const revokedTokens = new Set<string>()
  let operatorAllowedVerbs = new Set<'get' | 'patch'>(['get', 'patch'])

  const registerRunnerToken = (input: {
    token: string
    serviceAccountName: string
    podName: string
    podUid: string
    namespace?: string
    audiences?: string[]
  }) => {
    const namespace = input.namespace ?? ACCEPTANCE_NAMESPACE
    tokenIdentities.set(input.token, {
      authenticated: true,
      error: null,
      username: `system:serviceaccount:${namespace}:${input.serviceAccountName}`,
      groups: [`system:serviceaccounts:${namespace}`],
      audiences: input.audiences ?? [STEERING_AUDIENCE],
      extra: {
        'authentication.kubernetes.io/pod-name': [input.podName],
        'authentication.kubernetes.io/pod-uid': [input.podUid],
      },
    })
  }

  const registerOperatorToken = (token: string, username = 'oidc:operator') => {
    tokenIdentities.set(token, {
      authenticated: true,
      error: null,
      username,
      groups: ['system:authenticated'],
      audiences: [],
      extra: {},
    })
  }

  const revokeToken = (token: string) => {
    revokedTokens.add(token)
  }

  const setOperatorPermissions = (verbs: readonly ('get' | 'patch')[]) => {
    operatorAllowedVerbs = new Set(verbs)
  }

  const review = async (token: string, audience?: string): Promise<TokenReviewIdentity> => {
    if (revokedTokens.has(token)) {
      return { authenticated: false, error: 'token revoked', username: null, groups: [], audiences: [], extra: {} }
    }
    const found = tokenIdentities.get(token)
    if (!found) {
      return { authenticated: false, error: 'unknown token', username: null, groups: [], audiences: [], extra: {} }
    }
    if (audience && !found.audiences.includes(audience)) {
      return { ...found, authenticated: false, error: 'audience mismatch' }
    }
    return structuredClone(found)
  }

  const checkAccess = async (
    _review: TokenReviewIdentity,
    _target: { name: string; namespace: string },
    verb: 'get' | 'patch',
  ) => operatorAllowedVerbs.has(verb)

  return {
    registerRunnerToken,
    registerOperatorToken,
    revokeToken,
    setOperatorPermissions,
    review,
    checkAccess,
  }
}
