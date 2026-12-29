import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto'

import { SignJWT } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createAgentRunReconciler } from '../agents-controller/agent-run-reconciler'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { submitJobRun, verifyJobConfigMaps } from '../agents-controller/job-runtime'
import { AgentRunIndex } from '../agents-controller/queue-state'
import { createWorkflowReconciler } from '../agents-controller/workflow-reconciler'
import {
  WORKFLOW_INPUT_DIGEST_ANNOTATION,
  WORKFLOW_LOGICAL_OP_ID_ANNOTATION,
  WorkflowInputDigestConflictError,
  WriterFenceError,
} from '../agents-controller/workflow-checkpoint'
import { createKyselyDb, type Db } from '../db'
import { RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { up as upSwarmBoard } from '../migrations/20261129_agents_swarm_board'
import { up as upWorkflowCheckpoints } from '../migrations/20261214_agents_durable_workflow_checkpoints'
import { asRecord, asString, readNested } from '../primitives'
import { createSwarmDurableAssignmentLoader, createSwarmDurableExecutionHooks } from '../../swarm/durable-hooks'
import { initializeSwarm } from '../../swarm/operations'
import { reconcileCoordinatedSwarm } from '../../swarm/reconciler'
import { parseSwarm } from '../../swarm/resources'
import { SWARM_API_VERSION, SWARM_EXECUTION_MODE_RESTATE, SWARM_WORKSPACE_VOLUME } from '../../swarm/schema'
import { createSwarmStore } from '../../swarm/store'
import {
  createRestateJwtVerifier,
  RESTATE_EXECUTION_INVOKE_PATH,
  RESTATE_JWT_V1_HEADER,
  RESTATE_SIGNATURE_SCHEME_HEADER,
} from './auth'
import { createExecutionControllerHandler, DURABLE_EXECUTION_RECONCILE_PATH } from './controller-http'
import {
  DISPATCHED_BY,
  DURABLE_CHECKOUT_VOLUME,
  RESTATE_INVOCATION,
  RESULT_DIGEST,
  RESULT_REF,
  WORKSPACE_UID,
} from './launch'
import { createWorkflowDurableExecutionHooks } from './workflow-hooks'
import { runWorkspaceClaimName } from './workspace'

const rawUrl = process.env.AGENTS_STORE_TEST_DATABASE_URL
const url = (() => {
  if (!rawUrl) return undefined
  const parsed = new URL(rawUrl)
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]'
  if (isLoopback && !parsed.searchParams.has('sslmode') && !process.env.PGSSLMODE && !process.env.AGENTS_DB_SSLMODE) {
    parsed.searchParams.set('sslmode', 'disable')
  }
  return parsed.href
})()

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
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

const generateRestateIdentityKeyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return {
    publicKeyV1: `publickeyv1_${encodeBase58(rawPublicKey)}`,
    privateKey,
  }
}

const signRestateJwt = async (privateKey: KeyObject) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    aud: RESTATE_EXECUTION_INVOKE_PATH,
    nbf: now - 5,
    exp: now + 60,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .sign(privateKey)
}

const deepMerge = (target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...target }
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && asRecord(out[key])) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, value as Record<string, unknown>)
    } else {
      out[key] = structuredClone(value)
    }
  }
  return out
}

const kindKey = (kind: string) => {
  const normalized = kind.trim().toLowerCase()
  if (normalized === 'pvc' || normalized === 'persistentvolumeclaim' || normalized === 'persistentvolumeclaims') {
    return 'persistentvolumeclaims'
  }
  if (normalized === 'job' || normalized === 'jobs') return 'jobs'
  if (normalized === 'pod' || normalized === 'pods') return 'pods'
  if (normalized === 'configmap' || normalized === 'configmaps') return 'configmaps'
  if (normalized === 'secret' || normalized === 'secrets') return 'secrets'
  if (normalized === 'agentrun' || normalized === RESOURCE_MAP.AgentRun) return 'agentruns'
  if (normalized === 'agent' || normalized === RESOURCE_MAP.Agent) return 'agents'
  if (normalized === 'agentprovider' || normalized === RESOURCE_MAP.AgentProvider) return 'agentproviders'
  if (normalized === 'swarm' || normalized === RESOURCE_MAP.Swarm) return 'swarms'
  return normalized
}

const createInMemoryCluster = () => {
  let rv = 10
  let uidCounter = 1
  const objects = new Map<string, Record<string, unknown>>()
  const createdPvcs: string[] = []
  const logs = new Map<string, string>()

  const storeKey = (kind: string, namespace: string, name: string) => `${kindKey(kind)}/${namespace}/${name}`

  const put = (kind: string, resource: Record<string, unknown>) => {
    const meta = asRecord(resource.metadata) ?? {}
    const namespace = asString(meta.namespace) ?? 'agents'
    const name = asString(meta.name) ?? ''
    const next = structuredClone(resource)
    const nextMeta = asRecord(next.metadata) ?? {}
    if (!nextMeta.uid) {
      nextMeta.uid = `00000000-0000-4000-8000-${String(uidCounter++).padStart(12, '0')}`
    }
    nextMeta.resourceVersion = String(++rv)
    next.metadata = nextMeta
    objects.set(storeKey(kind, namespace, name), next)
    return structuredClone(next)
  }

  const kube: KubernetesClient = {
    get: vi.fn(async (kind: string, name: string, namespace = 'agents') => {
      const found = objects.get(storeKey(kind, namespace, name))
      return found ? structuredClone(found) : null
    }),
    list: vi.fn(async (kind: string, namespace = 'agents', labelSelector?: string) => {
      const prefix = `${kindKey(kind)}/${namespace}/`
      const requirements = (labelSelector ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => part.split('='))
      const items: Record<string, unknown>[] = []
      for (const [key, value] of objects.entries()) {
        if (!key.startsWith(prefix)) continue
        const labels = asRecord(readNested(value, ['metadata', 'labels'])) ?? {}
        const matches = requirements.every(([k, v]) => (v === undefined ? k in labels : labels[k] === v))
        if (matches) items.push(structuredClone(value))
      }
      return { items }
    }),
    apply: vi.fn(async (resource: Record<string, unknown>) => {
      const kind = asString(resource.kind) ?? ''
      return put(kind, resource)
    }),
    applyStatus: vi.fn(async (resource: Record<string, unknown>) => {
      const kind = asString(resource.kind) ?? ''
      const meta = asRecord(resource.metadata) ?? {}
      const namespace = asString(meta.namespace) ?? 'agents'
      const name = asString(meta.name) ?? ''
      const existing = objects.get(storeKey(kind, namespace, name))
      if (!existing) throw new Error(`NotFound: ${kind}/${namespace}/${name}`)
      const merged = {
        ...structuredClone(existing),
        status: structuredClone(resource.status),
      }
      return put(kind, merged)
    }),
    patch: vi.fn(async (kind: string, name: string, namespace = 'agents', patch: Record<string, unknown>) => {
      const existing = objects.get(storeKey(kind, namespace, name))
      if (!existing) throw new Error(`NotFound: ${kind}/${namespace}/${name}`)
      const merged = deepMerge(structuredClone(existing), patch)
      return put(kind, merged)
    }),
    createManifest: vi.fn(async (manifest: string, namespace = 'agents') => {
      const parsed = JSON.parse(manifest) as Record<string, unknown>
      const kind = asString(parsed.kind) ?? ''
      const meta = asRecord(parsed.metadata) ?? {}
      const name = asString(meta.name) ?? ''
      const k = storeKey(kind, namespace, name)
      if (objects.has(k)) throw new Error(`AlreadyExists: ${kind}/${namespace}/${name}`)
      const next = structuredClone(parsed)
      const nextMeta = asRecord(next.metadata) ?? {}
      nextMeta.namespace = namespace
      if (kindKey(kind) === 'persistentvolumeclaims') {
        createdPvcs.push(name)
        const spec = asRecord(next.spec) ?? {}
        if (!spec.storageClassName) spec.storageClassName = 'rook-ceph-block'
        next.spec = spec
        next.status = { phase: 'Bound' }
      }
      next.metadata = nextMeta
      return put(kind, next)
    }),
    delete: vi.fn(async (kind: string, name: string, namespace = 'agents') => {
      objects.delete(storeKey(kind, namespace, name))
      return {}
    }),
    logs: vi.fn(async ({ pod, namespace = 'agents' }: { pod: string; namespace?: string }) => {
      return logs.get(`${namespace}/${pod}`) ?? ''
    }),
  } as unknown as KubernetesClient

  const seedArtifactStorageConfig = (namespace: string) => {
    put('Secret', {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'agents-artifacts', namespace },
      data: {
        AWS_ACCESS_KEY_ID: Buffer.from('AKIAEXAMPLE').toString('base64'),
        AWS_SECRET_ACCESS_KEY: Buffer.from('secret-example-key').toString('base64'),
      },
    })
  }

  return { kube, objects, createdPvcs, put, storeKey, logs, seedArtifactStorageConfig }
}

const makeS3MockFetch = (bucket: string, s3Objects: Map<string, Uint8Array>): typeof fetch =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const headers = new Headers(init?.headers)
    if (!headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')) {
      return new Response('Forbidden', { status: 403 })
    }
    const prefix = `/${bucket}/`
    const key = decodeURIComponent(reqUrl.pathname.startsWith(prefix) ? reqUrl.pathname.slice(prefix.length) : '')
    const body = s3Objects.get(key)
    if (!body) return new Response('NotFound', { status: 404 })
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.byteLength) },
    })
  }) as unknown as typeof fetch

describe.skipIf(!url)('Durable Workflow & Swarm end-to-end integration on PostgreSQL', () => {
  const schema = `durable_wf_swarm_${crypto.randomUUID().replaceAll('-', '')}`
  let root: Db | undefined
  let db: Db | undefined

  const prevRestateIngress = process.env.AGENTS_RESTATE_INGRESS_URL
  const prevSwarmRunnerUrl = process.env.AGENTS_SWARM_RUNNER_URL
  const prevArtifactsEndpoint = process.env.AGENTS_ARTIFACTS_ENDPOINT
  const prevArtifactsBucket = process.env.AGENTS_ARTIFACTS_BUCKET

  beforeAll(async () => {
    root = createKyselyDb(url!)
    await root.schema.createSchema(schema).execute()
    const scopedUrl = new URL(url!)
    scopedUrl.searchParams.set('options', `-csearch_path=${schema}`)
    db = createKyselyDb(scopedUrl.href)
    await upSwarmBoard(db)
    await upWorkflowCheckpoints(db)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (prevRestateIngress === undefined) delete process.env.AGENTS_RESTATE_INGRESS_URL
    else process.env.AGENTS_RESTATE_INGRESS_URL = prevRestateIngress
    if (prevSwarmRunnerUrl === undefined) delete process.env.AGENTS_SWARM_RUNNER_URL
    else process.env.AGENTS_SWARM_RUNNER_URL = prevSwarmRunnerUrl
    if (prevArtifactsEndpoint === undefined) delete process.env.AGENTS_ARTIFACTS_ENDPOINT
    else process.env.AGENTS_ARTIFACTS_ENDPOINT = prevArtifactsEndpoint
    if (prevArtifactsBucket === undefined) delete process.env.AGENTS_ARTIFACTS_BUCKET
    else process.env.AGENTS_ARTIFACTS_BUCKET = prevArtifactsBucket
  })

  afterAll(async () => {
    await db?.destroy()
    if (root) {
      await root.schema.dropSchema(schema).ifExists().cascade().execute()
      await root.destroy()
    }
  })

  it('runs a 2-step durable workflow through Restate JWT activation, PostgreSQL checkpoints, SigV4 S3 readback, writer drain, fencing, and cancellation', async () => {
    process.env.AGENTS_RESTATE_INGRESS_URL = 'http://restate.restate.svc:8080'
    process.env.AGENTS_ARTIFACTS_ENDPOINT = 'https://s3.local'
    process.env.AGENTS_ARTIFACTS_BUCKET = 'agents-artifacts'

    const cluster = createInMemoryCluster()
    const s3Objects = new Map<string, Uint8Array>()
    const s3Fetch = makeS3MockFetch('agents-artifacts', s3Objects)
    cluster.seedArtifactStorageConfig('agents')

    const restateInvocationId = 'inv_durable_wf_e2e_1'
    const restateSendCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (reqUrl.startsWith('http://restate.restate.svc:8080/AgentRunExecution/')) {
          restateSendCalls.push(reqUrl)
          return new Response(JSON.stringify({ invocationId: restateInvocationId, status: 'Accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return s3Fetch(input, init)
      }),
    )

    cluster.put(RESOURCE_MAP.AgentProvider, {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentProvider',
      metadata: { name: 'codex-provider', namespace: 'agents' },
      spec: { adapter: { type: 'codex-app-server' }, workload: { image: 'ghcr.io/proompteng/agents-runner:test' } },
    })
    cluster.put(RESOURCE_MAP.Agent, {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'Agent',
      metadata: { name: 'wf-agent', namespace: 'agents' },
      spec: {
        providerRef: { name: 'codex-provider' },
        defaults: { systemPrompt: 'Durable workflow test system prompt' },
      },
    })

    const runUid = '11111111-2222-4333-8444-555555555501'
    const initialRun = cluster.put(RESOURCE_MAP.AgentRun, {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'durable-wf-run',
        namespace: 'agents',
        uid: runUid,
        generation: 1,
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'wf-agent' },
        runtime: { type: 'workflow', config: { execution: 'restate' } },
        implementation: { inline: { text: 'SECRET_PROMPT_NEVER_IN_JOURNAL' } },
        workflow: {
          steps: [
            { name: 'plan', parameters: { stage: 'plan' } },
            { name: 'apply', parameters: { stage: 'apply' } },
          ],
        },
      },
    })

    const hooks = createWorkflowDurableExecutionHooks({
      kube: cluster.kube,
      db: db!,
      fetch: s3Fetch,
      runMigrations: false,
    })

    const setStatus = async (
      kube: KubernetesClient,
      resource: Record<string, unknown>,
      nextStatus: Record<string, unknown>,
    ) => {
      await kube.applyStatus({
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: {
          name: asString(readNested(resource, ['metadata', 'name'])),
          namespace: asString(readNested(resource, ['metadata', 'namespace'])),
        },
        status: nextStatus,
      })
    }

    const { reconcileWorkflowRun } = createWorkflowReconciler({
      resolveRunnerServiceAccount: () => 'agents-runner',
      resolveJobImage: () => 'ghcr.io/proompteng/agents-runner:test',
      validateImplementationContract: () => ({ ok: true, requiredKeys: [] }),
      buildContractStatus: () => undefined,
      buildConditions: (r) =>
        Array.isArray(readNested(r, ['status', 'conditions'])) ? (readNested(r, ['status', 'conditions']) as []) : [],
      setStatus,
      nowIso: () => '2026-12-14T00:00:00.000Z',
      submitJobRun,
      applyJobTtlAfterStatus: async () => undefined,
      normalizeLabelValue: (v) => v.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
      verifyJobConfigMaps,
      isJobComplete: (job) => Number(readNested(job, ['status', 'succeeded']) ?? 0) > 0,
      isJobFailed: (job) => Number(readNested(job, ['status', 'failed']) ?? 0) > 0,
      durableExecution: hooks,
    })

    const reconciler = createAgentRunReconciler({
      setStatus,
      nowIso: () => '2026-12-14T00:00:00.000Z',
      isKubeNotFoundError: () => false,
      resolveJobImage: () => 'ghcr.io/proompteng/agents-runner:test',
      getAgentRunRetentionDecision: () => ({ eligible: false }),
      getPrimitivesStore: async () => null,
      getTemporalClient: async () => ({}),
      reconcileWorkflowRun,
      submitJobRun,
      submitCustomRun: async () => {
        throw new Error('unexpected custom')
      },
      submitTemporalRun: async () => {
        throw new Error('unexpected temporal')
      },
      reconcileTemporalRun: async () => undefined,
      buildConditions: (r) =>
        Array.isArray(readNested(r, ['status', 'conditions'])) ? (readNested(r, ['status', 'conditions']) as []) : [],
      isAgentRunImmutabilityEnforced: () => true,
      isAgentRunIdempotencyEnabled: () => false,
      parseQueueLimits: () => ({ perNamespace: 0, perRepo: 0, cluster: 0 }),
      parseRateLimits: () => ({
        windowSeconds: 60,
        perNamespace: 0,
        perRepo: 0,
        cluster: 0,
      }),
      getControllerRateState: () => ({
        perNamespace: new Map(),
        perRepo: new Map(),
        cluster: { count: 0, resetAt: 0 },
      }),
      validateImplementationContract: () => ({ ok: true, requiredKeys: [] }),
      buildContractStatus: () => undefined,
      resolveRunnerServiceAccount: () => 'agents-runner',
      applyJobTtlAfterStatus: async () => undefined,
      verifyJobConfigMaps,
      isJobComplete: (job) => Number(readNested(job, ['status', 'succeeded']) ?? 0) > 0,
      isJobFailed: (job) => Number(readNested(job, ['status', 'failed']) ?? 0) > 0,
      workflowDurableEnabled: true,
    })

    const runIndex = new AgentRunIndex(new Set())
    const concurrency = {
      perNamespace: 10,
      perAgent: 10,
      cluster: 10,
      uncappedAgents: new Set<string>(),
      repoConcurrency: { enabled: false, defaultLimit: 0, overrides: new Map<string, number>() },
    }

    const { publicKeyV1, privateKey } = generateRestateIdentityKeyPair()
    const controllerHandler = createExecutionControllerHandler({
      kube: cluster.kube,
      namespaces: ['agents'],
      verifyAuth: createRestateJwtVerifier([publicKeyV1]),
    })
    const invokeRestateReconcile = async () => {
      const jwt = await signRestateJwt(privateKey)
      const response = await controllerHandler(
        new Request(`http://controller.local${DURABLE_EXECUTION_RECONCILE_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
            [RESTATE_JWT_V1_HEADER]: jwt,
          },
          body: JSON.stringify({
            namespace: 'agents',
            name: 'durable-wf-run',
            uid: runUid,
            invocationId: restateInvocationId,
          }),
        }),
      )
      expect(response.status).toBe(200)
      return (await response.json()) as Record<string, unknown>
    }

    // 1. Initial submission creates single RWOP PVC + Step 1 suspended Job.
    await reconciler.reconcileAgentRun(cluster.kube, initialRun, 'agents', [], runIndex, concurrency)
    expect(cluster.createdPvcs).toEqual([runWorkspaceClaimName(runUid)])
    expect(restateSendCalls).toHaveLength(1)

    const runAfterStep1Submit = (await cluster.kube.get(RESOURCE_MAP.AgentRun, 'durable-wf-run', 'agents'))!
    const step1JobName = asString(readNested(runAfterStep1Submit, ['status', 'runtimeRef', 'name']))!
    expect(readNested(runAfterStep1Submit, ['status', 'phase'])).toBe('Running')
    expect(readNested(runAfterStep1Submit, ['status', 'runtimeRef', 'restateInvocationId'])).toBe(restateInvocationId)
    expect(readNested(runAfterStep1Submit, ['status', 'runtimeRef', 'attemptGeneration'])).toBe(1)
    expect(readNested(runAfterStep1Submit, ['status', 'runtimeRef', 'operationId'])).toBeTruthy()
    expect(readNested(runAfterStep1Submit, ['status', 'runtimeRef', 'inputDigest'])).toMatch(/^[a-f0-9]{64}$/)
    const step1JobBefore = (await cluster.kube.get('job', step1JobName, 'agents'))!
    expect(readNested(step1JobBefore, ['spec', 'suspend'])).toBe(true)
    expect(readNested(step1JobBefore, ['spec', 'backoffLimit'])).toBe(0)
    expect(readNested(step1JobBefore, ['metadata', 'annotations', WORKFLOW_LOGICAL_OP_ID_ANNOTATION])).toBeTruthy()
    expect(readNested(step1JobBefore, ['metadata', 'annotations', WORKFLOW_INPUT_DIGEST_ANNOTATION])).toMatch(
      /^[a-f0-9]{64}$/,
    )

    // 2. Restate activates Step 1 Job exactly once via CAS.
    const activate1 = await invokeRestateReconcile()
    expect(activate1).toEqual({ outcome: 'wait', delayMs: 5000 })
    const step1JobAfter = (await cluster.kube.get('job', step1JobName, 'agents'))!
    expect(readNested(step1JobAfter, ['spec', 'suspend'])).toBe(false)
    expect(readNested(step1JobAfter, ['metadata', 'annotations', DISPATCHED_BY])).toBe(restateInvocationId)

    // 3. Complete Step 1 Job with verified S3 artifact, BUT leave an active Pod running to test writer drain.
    const step1Body = new TextEncoder().encode(JSON.stringify({ summary: 'step1-ok' }))
    const step1Key = `agentruns/agents/durable-wf-run/${runUid}/step-1-result.json`
    s3Objects.set(step1Key, step1Body)
    const step1Pod = cluster.put('Pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: `${step1JobName}-pod-1`,
        namespace: 'agents',
        labels: {
          'job-name': step1JobName,
          'agents.proompteng.ai/run-uid': runUid,
        },
      },
      status: {
        phase: 'Running',
        containerStatuses: [
          {
            name: 'agent-runner',
            state: {
              terminated: {
                exitCode: 0,
                message: JSON.stringify({
                  status: 'succeeded',
                  provider: 'codex-provider',
                  artifacts: {
                    outputArtifacts: [
                      {
                        name: 'step-1-result',
                        key: step1Key,
                        url: `s3://agents-artifacts/${step1Key}`,
                        sha256: sha256(step1Body),
                        bytes: step1Body.byteLength,
                        verifiedReadback: true,
                      },
                    ],
                  },
                }),
              },
            },
          },
        ],
      },
    })
    cluster.put('Job', {
      ...step1JobAfter,
      status: { succeeded: 1, conditions: [{ type: 'Complete', status: 'True' }] },
    })

    // Step 2 must pause in WorkflowWriterDrainPending while Step 1 Pod is still non-terminal!
    await reconciler.reconcileAgentRun(cluster.kube, runAfterStep1Submit, 'agents', [], runIndex, concurrency)
    const runDuringDrain = (await cluster.kube.get(RESOURCE_MAP.AgentRun, 'durable-wf-run', 'agents'))!
    const drainSteps =
      (readNested(runDuringDrain, ['status', 'workflow', 'steps']) as Array<Record<string, unknown>>) ?? []
    expect(drainSteps[0]?.phase).toBe('Succeeded')
    expect(drainSteps[1]?.phase).toBe('Pending')
    const drainConditions =
      (readNested(runDuringDrain, ['status', 'conditions']) as Array<Record<string, unknown>>) ?? []
    expect(drainConditions.some((c) => c.reason === 'WorkflowWriterDrainPending')).toBe(true)
    // Restate must NOT falsely supersede while waiting for writer drain!
    const restateDuringDrain = await invokeRestateReconcile()
    expect(restateDuringDrain).toEqual({ outcome: 'wait', delayMs: 1000 })

    // 4. Mark Step 1 Pod Succeeded -> workflow advances to Step 2 on SAME PVC and SAME restateInvocationId!
    cluster.put('Pod', { ...step1Pod, status: { ...(step1Pod.status as Record<string, unknown>), phase: 'Succeeded' } })
    await reconciler.reconcileAgentRun(cluster.kube, runDuringDrain, 'agents', [], runIndex, concurrency)
    expect(cluster.createdPvcs).toEqual([runWorkspaceClaimName(runUid)])
    expect(restateSendCalls).toHaveLength(1) // Reused invocation ID without re-sending!

    const runAfterStep2Submit = (await cluster.kube.get(RESOURCE_MAP.AgentRun, 'durable-wf-run', 'agents'))!
    const step2JobName = asString(readNested(runAfterStep2Submit, ['status', 'runtimeRef', 'name']))!
    expect(step2JobName).not.toBe(step1JobName)
    expect(readNested(runAfterStep2Submit, ['status', 'runtimeRef', 'attemptGeneration'])).toBe(1)
    expect(readNested(runAfterStep2Submit, ['status', 'runtimeRef', 'operationId'])).toBeTruthy()
    expect(readNested(runAfterStep2Submit, ['status', 'runtimeRef', 'inputDigest'])).toMatch(/^[a-f0-9]{64}$/)
    const step2JobBefore = (await cluster.kube.get('job', step2JobName, 'agents'))!
    expect(readNested(step2JobBefore, ['spec', 'suspend'])).toBe(true)
    expect(readNested(step2JobBefore, ['metadata', 'annotations', RESTATE_INVOCATION])).toBe(restateInvocationId)
    expect(readNested(step2JobBefore, ['metadata', 'annotations', RESULT_REF])).toBe(step1Key)
    expect(readNested(step2JobBefore, ['metadata', 'annotations', RESULT_DIGEST])).toBe(sha256(step1Body))

    // 5. Restate activates Step 2 Job once via CAS.
    const activate2 = await invokeRestateReconcile()
    expect(activate2).toEqual({ outcome: 'wait', delayMs: 5000 })
    const step2JobAfter = (await cluster.kube.get('job', step2JobName, 'agents'))!
    expect(readNested(step2JobAfter, ['spec', 'suspend'])).toBe(false)
    expect(readNested(step2JobAfter, ['metadata', 'annotations', DISPATCHED_BY])).toBe(restateInvocationId)

    // 6. Verify PostgreSQL checkpoints contain NO prompt text and strictly enforce writer fence + inputDigest!
    const rows = await db!
      .selectFrom('durable_workflow_step_checkpoints')
      .selectAll()
      .where('agent_run_uid', '=', runUid)
      .execute()
    expect(rows).toHaveLength(2)
    expect(JSON.stringify(rows)).not.toContain('SECRET_PROMPT_NEVER_IN_JOURNAL')

    const step2Row = rows.find((r) => r.step_index === 2)!
    const step2Checkpoint = (await hooks.loadCheckpoint({
      kind: 'workflow-step',
      namespace: 'agents',
      agentRunName: 'durable-wf-run',
      agentRunUid: runUid,
      stepIndex: 2,
      stepName: 'apply',
      iteration: 0,
      logicalOperationId: step2Row.logical_operation_id,
    }))!
    await expect(
      hooks.saveCheckpoint({
        ...step2Checkpoint,
        inputDigest: sha256('mutated-input'),
      }),
    ).rejects.toBeInstanceOf(WorkflowInputDigestConflictError)
    await expect(
      hooks.saveCheckpoint({
        ...step2Checkpoint,
        fence: { workspaceUid: 'wrong-workspace-uid', attemptGeneration: 1 },
      }),
    ).rejects.toBeInstanceOf(WriterFenceError)

    // 7. Complete Step 2 Job with verified S3 artifact -> Workflow reaches Succeeded & Restate returns 'Succeeded'.
    const step2Body = new TextEncoder().encode(JSON.stringify({ summary: 'step2-ok' }))
    const step2Key = `agentruns/agents/durable-wf-run/${runUid}/step-2-result.json`
    s3Objects.set(step2Key, step2Body)
    cluster.put('Pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: `${step2JobName}-pod-1`,
        namespace: 'agents',
        labels: {
          'job-name': step2JobName,
          'agents.proompteng.ai/run-uid': runUid,
        },
      },
      status: {
        phase: 'Succeeded',
        containerStatuses: [
          {
            name: 'agent-runner',
            state: {
              terminated: {
                exitCode: 0,
                message: JSON.stringify({
                  status: 'succeeded',
                  provider: 'codex-provider',
                  artifacts: {
                    outputArtifacts: [
                      {
                        name: 'step-2-result',
                        key: step2Key,
                        url: `s3://agents-artifacts/${step2Key}`,
                        sha256: sha256(step2Body),
                        bytes: step2Body.byteLength,
                        verifiedReadback: true,
                      },
                    ],
                  },
                }),
              },
            },
          },
        ],
      },
    })
    cluster.put('Job', {
      ...step2JobAfter,
      status: { succeeded: 1, conditions: [{ type: 'Complete', status: 'True' }] },
    })
    await reconciler.reconcileAgentRun(cluster.kube, runAfterStep2Submit, 'agents', [], runIndex, concurrency)
    const finalRun = (await cluster.kube.get(RESOURCE_MAP.AgentRun, 'durable-wf-run', 'agents'))!
    expect(readNested(finalRun, ['status', 'phase'])).toBe('Succeeded')
    const terminalRestate = await invokeRestateReconcile()
    expect(terminalRestate).toEqual({ outcome: 'completed', phase: 'Succeeded' })

    // 8. Missing S3 body fails closed on readback (receipt alone never restores missing body).
    s3Objects.delete(step1Key)
    const missingRead = await hooks.readResultBody!(
      step2Checkpoint.resultRef ?? {
        artifactKey: step1Key,
        sha256: sha256(step1Body),
        bytes: step1Body.byteLength,
        verifiedReadback: true,
        scope: {
          namespace: 'agents',
          agentRunName: 'durable-wf-run',
          agentRunUid: runUid,
          logicalOperationId: rows.find((r) => r.step_index === 1)!.logical_operation_id,
        },
      },
    )
    expect(missingRead).toEqual({ status: 'missing' })

    // 9. Cancellation records Cancelled on non-terminal workflow checkpoints and deletes active step Job.
    const cancelUid = '11111111-2222-4333-8444-555555555502'
    const cancelOpId = 'wf-step-1-plan-i0'
    cluster.put('Job', {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: { name: 'cancel-wf-job', namespace: 'agents', uid: 'cancel-job-uid' },
    })
    await hooks.saveCheckpoint({
      identity: {
        kind: 'workflow-step',
        namespace: 'agents',
        agentRunName: 'cancel-wf',
        agentRunUid: cancelUid,
        stepIndex: 1,
        stepName: 'plan',
        iteration: 0,
        logicalOperationId: cancelOpId,
      },
      inputDigest: sha256('cancel-input'),
      fence: { workspaceUid: 'ws-cancel-1', attemptGeneration: 1 },
      phase: 'Running',
      writeOutcome: 'committed',
      jobRef: { name: 'cancel-wf-job', namespace: 'agents', uid: 'cancel-job-uid' },
      restateInvocationId: 'inv_cancel_1',
      updatedAt: '2026-12-14T00:00:00.000Z',
    })
    await hooks.cancelExecution!({
      namespace: 'agents',
      agentRunName: 'cancel-wf',
      agentRunUid: cancelUid,
      reason: 'AgentRunDeleting',
    })
    expect(await cluster.kube.get('job', 'cancel-wf-job', 'agents')).toBeNull()
    const cancelledCp = await hooks.loadCheckpoint({
      kind: 'workflow-step',
      namespace: 'agents',
      agentRunName: 'cancel-wf',
      agentRunUid: cancelUid,
      stepIndex: 1,
      stepName: 'plan',
      iteration: 0,
      logicalOperationId: cancelOpId,
    })
    expect(cancelledCp?.phase).toBe('Cancelled')
  })

  it('dispatches a durable Swarm member through Restate JWT activation reusing ONLY the retained Swarm PVC (zero second checkout) and enforces S3 readback and cancellation', async () => {
    process.env.AGENTS_RESTATE_INGRESS_URL = 'http://restate.restate.svc:8080'
    process.env.AGENTS_SWARM_RUNNER_URL = 'http://agents-swarm.agents.svc:8080'
    process.env.AGENTS_ARTIFACTS_ENDPOINT = 'https://s3.local'
    process.env.AGENTS_ARTIFACTS_BUCKET = 'agents-artifacts'

    const cluster = createInMemoryCluster()
    const s3Objects = new Map<string, Uint8Array>()
    const s3Fetch = makeS3MockFetch('agents-artifacts', s3Objects)
    cluster.seedArtifactStorageConfig('agents')

    const restateInvocationId = 'inv_durable_swarm_e2e_1'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (reqUrl.startsWith('http://restate.restate.svc:8080/AgentRunExecution/')) {
          return new Response(JSON.stringify({ invocationId: restateInvocationId, status: 'Accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        return s3Fetch(input, init)
      }),
    )

    cluster.put(RESOURCE_MAP.AgentProvider, {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentProvider',
      metadata: { name: 'codex', namespace: 'agents' },
      spec: { adapter: { type: 'codex-app-server' }, workload: { image: 'ghcr.io/proompteng/agents-runner:test' } },
    })
    cluster.put(RESOURCE_MAP.Agent, {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'Agent',
      metadata: { name: 'codex-agent', namespace: 'agents' },
      spec: { providerRef: { name: 'codex' } },
    })

    const swarmUid = '22222222-3333-4444-8555-666666666601'
    const swarm = cluster.put(RESOURCE_MAP.Swarm, {
      apiVersion: SWARM_API_VERSION,
      kind: 'Swarm',
      metadata: { name: 'durable-swarm', namespace: 'agents', uid: swarmUid, resourceVersion: '1', generation: 1 },
      spec: {
        coordination: {
          execution: SWARM_EXECUTION_MODE_RESTATE,
          brief: 'Coordinate durable swarm test',
          coordinator: { provider: 'codex' },
          providers: [{ name: 'codex', agentRef: 'codex-agent' }],
        },
      },
    })

    const store = createSwarmStore(db!)
    const swarmKey = { namespace: 'agents', name: 'durable-swarm', uid: swarmUid }
    await initializeSwarm(store, cluster.kube, parseSwarm(swarm))

    const swarmHooks = createSwarmDurableExecutionHooks({ kube: cluster.kube, fetch: s3Fetch })
    await reconcileCoordinatedSwarm(cluster.kube, store, swarm, AbortSignal.timeout(5_000), {
      durableExecution: swarmHooks,
    })

    // Swarm reconciler created the coordinator's retained Swarm PVC and Swarm-owned durable AgentRun!
    expect(cluster.createdPvcs).toHaveLength(1)
    expect(cluster.createdPvcs[0]).not.toMatch(/^agentrun-ws-/)

    const snap = await store.snapshot(swarmKey)
    const coordinator = snap.roster.members.find((m) => m.name === 'coordinator')!
    expect(coordinator.run?.name).toBeTruthy()
    expect(coordinator.run?.restateInvocationId).toBe(restateInvocationId)
    expect(coordinator.workspaceUid).toBeTruthy()

    const memberRun = (await cluster.kube.get(RESOURCE_MAP.AgentRun, coordinator.run!.name, 'agents'))!
    const memberRunUid = asString(readNested(memberRun, ['metadata', 'uid']))!
    expect(readNested(memberRun, ['spec', 'runtime', 'config', 'execution'])).toBe('restate')

    // Submit the Swarm member Job through submitJobRun (matching agent-run-reconciler with swarmDurableEnabled=true).
    const agent = (await cluster.kube.get(RESOURCE_MAP.Agent, 'codex-agent', 'agents'))!
    const provider = (await cluster.kube.get(RESOURCE_MAP.AgentProvider, 'codex', 'agents'))!
    const specHash = hashAgentRunImmutableSpec(memberRun)
    const runtimeRef = await submitJobRun(
      cluster.kube,
      memberRun,
      agent,
      provider,
      { text: 'Coordinate' },
      null,
      'agents',
      'ghcr.io/proompteng/agents-runner:test',
      'job',
      {
        specHash,
        allowSwarmDurable: true,
        swarmStore: store,
      },
    )

    // CRITICAL INVARIANT: ZERO second agentrun-ws-* PVC allocated!
    expect(cluster.createdPvcs).toHaveLength(1)
    expect(cluster.createdPvcs.some((name) => name.startsWith('agentrun-ws-'))).toBe(false)

    const swarmJobName = asString(runtimeRef.name)!
    const swarmJobBefore = (await cluster.kube.get('job', swarmJobName, 'agents'))!
    expect(readNested(swarmJobBefore, ['spec', 'suspend'])).toBe(true)
    expect(readNested(swarmJobBefore, ['spec', 'backoffLimit'])).toBe(0)
    expect(readNested(swarmJobBefore, ['metadata', 'annotations', RESTATE_INVOCATION])).toBe(restateInvocationId)
    expect(readNested(swarmJobBefore, ['metadata', 'annotations', WORKSPACE_UID])).toBe(coordinator.workspaceUid)

    const jobVolumes =
      (readNested(swarmJobBefore, ['spec', 'template', 'spec', 'volumes']) as Array<Record<string, unknown>>) ?? []
    expect(jobVolumes.some((v) => v.name === SWARM_WORKSPACE_VOLUME)).toBe(true)
    expect(jobVolumes.some((v) => v.name === DURABLE_CHECKOUT_VOLUME)).toBe(false)

    // Commit Running status on the Swarm AgentRun (as agent-run-reconciler does).
    await cluster.kube.applyStatus({
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: coordinator.run!.name, namespace: 'agents' },
      status: {
        phase: 'Running',
        specHash,
        runtimeRef,
      },
    })

    // Restate activates the Swarm Job via controller-http with createSwarmDurableAssignmentLoader!
    const { publicKeyV1, privateKey } = generateRestateIdentityKeyPair()
    const controllerHandler = createExecutionControllerHandler({
      kube: cluster.kube,
      namespaces: ['agents'],
      verifyAuth: createRestateJwtVerifier([publicKeyV1]),
      loadSwarmAssignment: createSwarmDurableAssignmentLoader({
        kube: cluster.kube,
        getStore: async () => store,
      }),
    })
    const invokeRestateSwarm = async () => {
      const jwt = await signRestateJwt(privateKey)
      const response = await controllerHandler(
        new Request(`http://controller.local${DURABLE_EXECUTION_RECONCILE_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
            [RESTATE_JWT_V1_HEADER]: jwt,
          },
          body: JSON.stringify({
            namespace: 'agents',
            name: coordinator.run!.name,
            uid: memberRunUid,
            invocationId: restateInvocationId,
          }),
        }),
      )
      expect(response.status).toBe(200)
      return (await response.json()) as Record<string, unknown>
    }

    const activated = await invokeRestateSwarm()
    expect(activated).toEqual({ outcome: 'wait', delayMs: 5000 })
    const swarmJobAfter = (await cluster.kube.get('job', swarmJobName, 'agents'))!
    expect(readNested(swarmJobAfter, ['spec', 'suspend'])).toBe(false)
    expect(readNested(swarmJobAfter, ['metadata', 'annotations', DISPATCHED_BY])).toBe(restateInvocationId)

    // Second Restate call observes DISPATCHED_BY idempotently (does not re-patch).
    const steady = await invokeRestateSwarm()
    expect(steady).toEqual({ outcome: 'wait', delayMs: 30000 })

    // Failed Swarm Job returns 5000ms prompt wake instead of stalling 30000ms.
    cluster.put('Job', {
      ...swarmJobAfter,
      status: { failed: 1, conditions: [{ type: 'Failed', status: 'True' }] },
    })
    expect(await invokeRestateSwarm()).toEqual({ outcome: 'wait', delayMs: 5000 })

    // AgentRun entering NeedsReconciliation propagates terminal needs_reconciliation to both Restate & Swarm hooks.
    const runningSwarmRun = (await cluster.kube.get(RESOURCE_MAP.AgentRun, coordinator.run!.name, 'agents'))!
    await cluster.kube.applyStatus({
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: coordinator.run!.name, namespace: 'agents' },
      status: {
        phase: 'NeedsReconciliation',
        reason: 'UnknownWriteOutcome',
        specHash,
        runtimeRef,
      },
    })
    expect(await invokeRestateSwarm()).toEqual({ outcome: 'needs_reconciliation', reason: 'UnknownWriteOutcome' })
    const hookReconciled = await swarmHooks.reconcileMemberExecution({
      identity: {
        kind: 'swarm-member',
        namespace: 'agents',
        swarmName: 'durable-swarm',
        swarmUid,
        member: 'coordinator',
        agentRunName: coordinator.run!.name,
        agentRunUid: memberRunUid,
        runNonce: coordinator.run!.nonce,
        logicalOperationId: coordinator.run!.operationId!,
      },
      inputDigest: coordinator.run!.inputDigest!,
      fence: { workspaceUid: coordinator.workspaceUid!, attemptGeneration: coordinator.attempt },
      workspace: {
        source: 'swarm-retained-pvc',
        claimName: coordinator.workspaceClaim,
        workspaceUid: coordinator.workspaceUid!,
        workspaceBinding: coordinator.workspaceBinding,
        workspaceMode: coordinator.workspaceMode,
        mountPath: '/workspace/lab',
        checkoutSubPath: 'checkout',
        allocateSecondCheckout: false,
      },
    })
    expect(hookReconciled).toMatchObject({
      status: 'terminal',
      phase: 'NeedsReconciliation',
      agentRunUid: memberRunUid,
    })
    await cluster.kube.applyStatus({
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: coordinator.run!.name, namespace: 'agents' },
      status: runningSwarmRun.status as Record<string, unknown>,
    })

    // Verified S3 readback succeeds for in-scope body, returns missing on 404, and denies out-of-scope key!
    const resultBody = new TextEncoder().encode('swarm-checkpoint-bytes')
    const validKey = `agentruns/agents/${coordinator.run!.name}/${memberRunUid}/summary.json`
    s3Objects.set(validKey, resultBody)
    const found = await swarmHooks.readResultBody!({
      artifactKey: validKey,
      sha256: sha256(resultBody),
      bytes: resultBody.byteLength,
      verifiedReadback: true,
      scope: {
        namespace: 'agents',
        agentRunName: coordinator.run!.name,
        agentRunUid: memberRunUid,
        logicalOperationId: coordinator.run!.operationId!,
        swarmUid,
        member: 'coordinator',
      },
    })
    expect(found.status).toBe('found')
    s3Objects.delete(validKey)
    const missing = await swarmHooks.readResultBody!({
      artifactKey: validKey,
      sha256: sha256(resultBody),
      bytes: resultBody.byteLength,
      verifiedReadback: true,
      scope: {
        namespace: 'agents',
        agentRunName: coordinator.run!.name,
        agentRunUid: memberRunUid,
        logicalOperationId: coordinator.run!.operationId!,
        swarmUid,
        member: 'coordinator',
      },
    })
    expect(missing).toEqual({ status: 'missing' })

    const denied = await swarmHooks.readResultBody!({
      artifactKey: 'agentruns/agents/other-run/other-uid/secret.json',
      sha256: sha256(resultBody),
      bytes: resultBody.byteLength,
      verifiedReadback: true,
      scope: {
        namespace: 'agents',
        agentRunName: coordinator.run!.name,
        agentRunUid: memberRunUid,
        logicalOperationId: coordinator.run!.operationId!,
        swarmUid,
        member: 'coordinator',
      },
    })
    expect(denied.status).toBe('access_denied')

    // Cancel deletes Swarm AgentRun + Job and Restate observes Superseded.
    await swarmHooks.cancelMemberExecution({
      identity: {
        kind: 'swarm-member',
        namespace: 'agents',
        swarmName: 'durable-swarm',
        swarmUid,
        member: 'coordinator',
        agentRunName: coordinator.run!.name,
        agentRunUid: memberRunUid,
        runNonce: coordinator.run!.nonce,
        logicalOperationId: coordinator.run!.operationId!,
      },
      fence: { workspaceUid: coordinator.workspaceUid!, attemptGeneration: coordinator.attempt },
      restateInvocationId,
      reason: 'killed',
    })
    expect(await cluster.kube.get(RESOURCE_MAP.AgentRun, coordinator.run!.name, 'agents')).toBeNull()
    expect(await cluster.kube.get('job', swarmJobName, 'agents')).toBeNull()
    const afterCancel = await invokeRestateSwarm()
    expect(afterCancel).toEqual({ outcome: 'stopped', reason: 'superseded' })
  })
})
