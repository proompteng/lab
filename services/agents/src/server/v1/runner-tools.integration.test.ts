import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { TokenReviewIdentity } from '../../linear-mcp/identity'
import { createRunnerSteering, createSteeringTransport } from '../../runner/steering'
import {
  createRunnerToolsTransport,
  RUNNER_TOOLS_EXECUTE_PATH,
  RUNNER_TOOLS_OPERATIONS_PATH,
  STEERING_ACK_EFFECT_POLICY,
  steeringAckLogicalStepId,
  steeringAckOperationId,
} from '../../runner/tools-transport'
import { STEERING_AUDIENCE } from '../../steering/schema'
import { SWARM_LABEL } from '../../swarm/schema'
import {
  BUILTIN_OPERATION_EFFECT_POLICIES,
  computeCanonicalInputDigest,
  createPostgresOperationReceiptStore,
  DEFAULT_DENIED_OPERATOR_SERVICE_ACCOUNTS,
} from '../agent-run-tools'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../agents-controller/job-runtime'
import { createKyselyDb, type Db } from '../db'
import {
  ATTEMPT_GENERATION,
  DISPATCHED_BY,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from '../durable-agent-run/launch'
import { runWorkspaceClaimName } from '../durable-agent-run/workspace'
import type { KubernetesClient } from '../kube-types'
import { up as upAgentRunToolOperations } from '../migrations/20261214_agents_run_tool_operations'
import { createRunnerToolsHandler, RUNNER_TOOLS_TOKEN_MOUNT_PATH } from './runner-tools'
import { createRunnerListenerHandler, createSteeringHandlers, createSteeringOperations } from './steering'

const rawUrl = process.env.AGENTS_STORE_TEST_DATABASE_URL
const strictIntegration = process.env.AGENTS_DURABLE_INTEGRATION_STRICT === '1'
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

if (strictIntegration && !url) {
  throw new Error('AGENTS_DURABLE_INTEGRATION_STRICT=1 requires AGENTS_STORE_TEST_DATABASE_URL')
}

const createCountingS3 = () => {
  const objects = new Map<string, Uint8Array>()
  let putCount = 0
  let getCount = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const key = decodeURIComponent(reqUrl.pathname.replace(/^\/+/, ''))
    const headers = new Headers(init?.headers)
    if (!headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')) {
      return new Response('missing sigv4 auth', { status: 403 })
    }
    if (method === 'PUT') {
      putCount += 1
      const body = init?.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : new Uint8Array(0)
      if (headers.get('if-none-match') === '*' && objects.has(key)) {
        return new Response(null, { status: 412 })
      }
      objects.set(key, body)
      return new Response(null, { status: 200 })
    }
    if (method === 'GET') {
      getCount += 1
      const stored = objects.get(key)
      if (!stored) return new Response(null, { status: 404 })
      return new Response(new Uint8Array(stored), {
        status: 200,
        headers: { 'content-length': String(stored.byteLength) },
      })
    }
    return new Response(null, { status: 405 })
  }) as typeof fetch

  return {
    objects,
    get putCount() {
      return putCount
    },
    get getCount() {
      return getCount
    },
    fetch: fetchImpl,
  }
}

const tempDirs: string[] = []
const makeTempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe.skipIf(!url)(
  'End-to-end agent-run-tools production entrypoint & lost-response recovery over PostgreSQL + S3',
  () => {
    const schema = `agents_runner_tools_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    let db: Db

    beforeAll(async () => {
      const parsed = new URL(url!)
      parsed.searchParams.set('options', `-c search_path=${schema}`)
      const adminDb = createKyselyDb(url!)
      await sql.raw(`CREATE SCHEMA "${schema}"`).execute(adminDb)
      await adminDb.destroy()
      db = createKyselyDb(parsed.href)
      await upAgentRunToolOperations(db)
    })

    afterEach(async () => {
      while (tempDirs.length > 0) {
        await rm(tempDirs.pop()!, { recursive: true, force: true })
      }
    })

    afterAll(async () => {
      if (db) await db.destroy()
      const adminDb = createKyselyDb(url!)
      await sql.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).execute(adminDb)
      await adminDb.destroy()
    })

    const createProductionHarness = (options: { runName: string; swarmRun?: boolean }) => {
      const namespace = 'agents'
      const runName = options.runName
      const runUid = `run-uid-${crypto.randomUUID().slice(0, 8)}`
      const workspaceUid = `pvc-uid-${crypto.randomUUID().slice(0, 8)}`
      const serviceAccount = 'codex-auto-ontology-runner'
      const agentName = 'codex-agent'
      const providerName = 'codex-provider'
      const restateInvocationId = `inv_${crypto.randomUUID().slice(0, 8)}`
      const claimName = options.swarmRun ? 'swarm-ws-shared-1' : runWorkspaceClaimName(runUid)

      let attemptGeneration = 1
      let jobName = `${runName}-a1`
      let jobUid = `job-uid-${crypto.randomUUID().slice(0, 8)}`
      let podName = `${jobName}-pod-1`
      let podUid = `pod-uid-${crypto.randomUUID().slice(0, 8)}`

      const s3 = createCountingS3()
      const configMaps = new Map<string, Record<string, unknown>>()
      let configMapPatchCount = 0
      let configMapCreateCount = 0
      let kubeGetCount = 0
      let rvCounter = 1
      let extraRunningPods: Record<string, unknown>[] = []

      const baseRunSpec = {
        agentRef: { name: agentName },
        runtime: { type: 'job', config: { workspace: 'durable' } },
        parameters: { repository: 'proompteng/lab' },
      }
      const runResource: Record<string, unknown> = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: {
          name: runName,
          namespace,
          uid: runUid,
          ...(options.swarmRun ? { labels: { [SWARM_LABEL]: 'swarm-1' } } : {}),
        },
        spec: baseRunSpec,
        status: {
          phase: 'Running',
          specHash: '',
          runtimeRef: {
            type: 'job',
            name: jobName,
            namespace,
            uid: jobUid,
            workspaceUid,
            attemptGeneration,
            restateInvocationId,
          },
        },
      }
      const specHash = hashAgentRunImmutableSpec(runResource)
      ;(runResource.status as Record<string, unknown>).specHash = specHash

      const buildPod = (overrides?: {
        name?: string
        uid?: string
        jobName?: string
        jobUid?: string
        attemptGen?: number
      }) => {
        const pName = overrides?.name ?? podName
        const pUid = overrides?.uid ?? podUid
        const jName = overrides?.jobName ?? jobName
        const jUid = overrides?.jobUid ?? jobUid
        const gen = overrides?.attemptGen ?? attemptGeneration
        return {
          apiVersion: 'v1',
          kind: 'Pod',
          metadata: {
            name: pName,
            namespace,
            uid: pUid,
            labels: {
              'job-name': jName,
              [ATTEMPT_GENERATION]: String(gen),
            },
            ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: jName, uid: jUid }],
          },
          spec: {
            serviceAccountName: serviceAccount,
            volumes: [
              {
                name: 'agents-steering-token',
                projected: {
                  sources: [
                    {
                      serviceAccountToken: {
                        audience: STEERING_AUDIENCE,
                        expirationSeconds: 3600,
                        path: 'token',
                      },
                    },
                  ],
                },
              },
            ],
            containers: [
              {
                name: 'agent-runner',
                env: [
                  { name: DURABLE_WORKSPACE_UID_ENV, value: workspaceUid },
                  { name: DURABLE_ATTEMPT_GENERATION_ENV, value: String(gen) },
                ],
                volumeMounts: [
                  {
                    name: 'agents-steering-token',
                    mountPath: RUNNER_TOOLS_TOKEN_MOUNT_PATH,
                    readOnly: true,
                  },
                ],
              },
            ],
          },
          status: { phase: 'Running' },
        }
      }

      const buildJob = (overrides?: { name?: string; uid?: string; attemptGen?: number }) => {
        const jName = overrides?.name ?? jobName
        const jUid = overrides?.uid ?? jobUid
        const gen = overrides?.attemptGen ?? attemptGeneration
        return {
          apiVersion: 'batch/v1',
          kind: 'Job',
          metadata: {
            name: jName,
            namespace,
            uid: jUid,
            labels: {
              'agents.proompteng.ai/agent-run': runName,
              'agents.proompteng.ai/run-uid': runUid,
              'agents.proompteng.ai/provider': providerName,
            },
            annotations: {
              [DISPATCHED_BY]: 'restate',
              [WORKSPACE_UID]: workspaceUid,
              [ATTEMPT_GENERATION]: String(gen),
              [RESTATE_INVOCATION]: restateInvocationId,
              [AGENT_RUN_SPEC_HASH_ANNOTATION]: specHash,
            },
            ownerReferences: [
              { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: runName, uid: runUid },
            ],
          },
          spec: {
            template: {
              spec: {
                serviceAccountName: serviceAccount,
                volumes: [
                  ...(options.swarmRun
                    ? [{ name: 'agents-swarm-workspace', persistentVolumeClaim: { claimName } }]
                    : [{ name: 'workspace', persistentVolumeClaim: { claimName } }]),
                  {
                    name: 'agents-steering-token',
                    projected: {
                      sources: [{ serviceAccountToken: { audience: STEERING_AUDIENCE, path: 'token' } }],
                    },
                  },
                ],
                containers: [
                  {
                    name: 'agent-runner',
                    volumeMounts: [
                      { name: 'agents-steering-token', mountPath: RUNNER_TOOLS_TOKEN_MOUNT_PATH, readOnly: true },
                    ],
                  },
                ],
              },
            },
          },
        }
      }

      const jobs = new Map<string, Record<string, unknown>>([[jobName, buildJob()]])
      const pods = new Map<string, Record<string, unknown>>([[podName, buildPod()]])

      const pvcResource: Record<string, unknown> = {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: claimName,
          namespace,
          uid: workspaceUid,
          ...(options.swarmRun
            ? {}
            : {
                labels: {
                  'agents.proompteng.ai/agent-run': runName,
                  'agents.proompteng.ai/run-uid': runUid,
                  'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
                },
                ownerReferences: [
                  {
                    apiVersion: 'agents.proompteng.ai/v1alpha1',
                    kind: 'AgentRun',
                    name: runName,
                    uid: runUid,
                    controller: true,
                  },
                ],
              }),
        },
        spec: {
          storageClassName: 'rook-ceph-block',
          accessModes: [options.swarmRun ? 'ReadWriteMany' : 'ReadWriteOncePod'],
          volumeMode: 'Filesystem',
          resources: { requests: { storage: '16Gi' } },
        },
        status: {
          phase: 'Bound',
          accessModes: [options.swarmRun ? 'ReadWriteMany' : 'ReadWriteOncePod'],
          capacity: { storage: '16Gi' },
        },
      }

      const agentResource = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'Agent',
        metadata: { name: agentName, namespace },
        spec: { providerRef: { name: providerName } },
      }

      const providerResource = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentProvider',
        metadata: { name: providerName, namespace },
        spec: {
          workload: {
            serviceAccountName: serviceAccount,
          },
        },
      }

      const artifactsSecret = {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: 'agents-artifacts', namespace },
        data: {
          AWS_ACCESS_KEY_ID: Buffer.from('test-access-key').toString('base64'),
          AWS_SECRET_ACCESS_KEY: Buffer.from('test-secret-key').toString('base64'),
        },
      }

      const tokenIdentities = new Map<string, TokenReviewIdentity>()
      const registerToken = (token: string, identity: TokenReviewIdentity) => {
        tokenIdentities.set(token, identity)
      }

      const attempt1Token = `steering-jwt-a1-${crypto.randomUUID()}`
      registerToken(attempt1Token, {
        authenticated: true,
        username: `system:serviceaccount:${namespace}:${serviceAccount}`,
        groups: ['system:serviceaccounts', `system:serviceaccounts:${namespace}`, 'system:authenticated'],
        audiences: [STEERING_AUDIENCE],
        extra: {
          'authentication.kubernetes.io/pod-name': [podName],
          'authentication.kubernetes.io/pod-uid': [podUid],
        },
        error: null,
      })

      const review = async (token: string, audience?: string): Promise<TokenReviewIdentity> => {
        const identity = tokenIdentities.get(token)
        if (!identity) {
          return { authenticated: false, username: null, groups: [], audiences: [], extra: {}, error: 'unknown token' }
        }
        if (audience && !identity.audiences.includes(audience)) {
          return { authenticated: false, username: null, groups: [], audiences: [], extra: {}, error: 'bad audience' }
        }
        return identity
      }

      const kube: Pick<KubernetesClient, 'get' | 'list' | 'logs' | 'createManifest' | 'patch'> = {
        get: async (resource, name, ns) => {
          kubeGetCount += 1
          if (ns !== namespace) return null
          if (resource === 'agentrun' || resource === 'agentruns.agents.proompteng.ai') {
            return name === runName ? structuredClone(runResource) : null
          }
          if (resource === 'job' || resource === 'jobs.batch') {
            const job = jobs.get(name)
            return job ? structuredClone(job) : null
          }
          if (resource === 'pod' || resource === 'pods') {
            const pod = pods.get(name)
            return pod ? structuredClone(pod) : null
          }
          if (resource === 'pvc' || resource === 'persistentvolumeclaim' || resource === 'persistentvolumeclaims') {
            return name === claimName ? structuredClone(pvcResource) : null
          }
          if (resource === 'agent' || resource === 'agents.agents.proompteng.ai') {
            return name === agentName ? structuredClone(agentResource) : null
          }
          if (resource === 'agentprovider' || resource === 'agentproviders.agents.proompteng.ai') {
            return name === providerName ? structuredClone(providerResource) : null
          }
          if (resource === 'secret' || resource === 'secrets') {
            return name === 'agents-artifacts' ? structuredClone(artifactsSecret) : null
          }
          if (resource === 'configmap' || resource === 'configmaps') {
            const cm = configMaps.get(name)
            return cm ? structuredClone(cm) : null
          }
          return null
        },
        list: async (resource, ns, labelSelector) => {
          if (ns !== namespace) return { items: [] }
          if (resource === 'pods' || resource === 'pod') {
            const matchJob = /^job-name=(.+)$/.exec(labelSelector ?? '')?.[1]
            const all = [...pods.values(), ...extraRunningPods]
            const items = matchJob
              ? all.filter((p) => (p.metadata as { labels?: Record<string, string> }).labels?.['job-name'] === matchJob)
              : all
            return { items: structuredClone(items) }
          }
          return { items: [] }
        },
        logs: async () => '',
        createManifest: async (manifest, ns) => {
          if (ns && ns !== namespace) throw new Error('unexpected namespace')
          const parsedManifest = JSON.parse(manifest) as Record<string, unknown>
          const kind = parsedManifest.kind as string | undefined
          const name = (parsedManifest.metadata as { name?: string } | undefined)?.name
          if (kind === 'ConfigMap' && name) {
            configMapCreateCount += 1
            const stored = structuredClone(parsedManifest)
            ;(stored.metadata as Record<string, unknown>).resourceVersion = String(++rvCounter)
            configMaps.set(name, stored)
            return structuredClone(stored)
          }
          return parsedManifest
        },
        patch: async (resource, name, ns, patch) => {
          if (ns !== namespace) throw new Error('unexpected namespace')
          if (resource === 'configmap' || resource === 'configmaps') {
            configMapPatchCount += 1
            const current = configMaps.get(name)
            if (!current) throw new Error('404 not found')
            const patchObj = patch as { metadata?: { resourceVersion?: string }; data?: Record<string, string> }
            const currentRv = (current.metadata as { resourceVersion?: string }).resourceVersion
            if (patchObj.metadata?.resourceVersion && patchObj.metadata.resourceVersion !== currentRv) {
              throw new Error('409 Conflict')
            }
            const next = structuredClone(current)
            ;(next.metadata as Record<string, unknown>).resourceVersion = String(++rvCounter)
            next.data = { ...(next.data as Record<string, string>), ...(patchObj.data ?? {}) }
            configMaps.set(name, next)
            return structuredClone(next)
          }
          throw new Error(`unexpected patch on ${resource}/${name}`)
        },
      }

      const env: NodeJS.ProcessEnv = {
        AGENTS_NAMESPACE: namespace,
        AGENTS_CONTROLLER_NAMESPACES: 'agents,synthesis',
        AGENTS_ARTIFACTS_ENDPOINT: 'http://s3.test:80',
        AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
        AGENTS_ARTIFACTS_REGION: 'us-east-1',
        AGENTS_ARTIFACTS_SECURE: 'false',
      }

      const makeReplicaHandler = () => {
        const steering = createSteeringHandlers({
          kube,
          review,
          checkAccess: async () => true,
        })
        const tools = createRunnerToolsHandler({
          kube,
          review,
          getDb: () => db,
          env,
          fetch: s3.fetch,
          runMigrations: false,
        })
        return createRunnerListenerHandler({
          steering: () => steering,
          artifacts: () => ({
            upload: async () => new Response('not used', { status: 404 }),
          }),
          tools: () => tools,
        })
      }

      const replica1 = makeReplicaHandler()
      const replica2 = makeReplicaHandler()
      const steeringStore = createSteeringOperations(kube).store

      const promoteAttempt = (nextGen: number) => {
        attemptGeneration = nextGen
        jobName = `${runName}-a${nextGen}`
        jobUid = `job-uid-${crypto.randomUUID().slice(0, 8)}`
        podName = `${jobName}-pod-1`
        podUid = `pod-uid-${crypto.randomUUID().slice(0, 8)}`
        jobs.set(jobName, buildJob())
        pods.set(podName, buildPod())
        const runtimeRef = (runResource.status as Record<string, unknown>).runtimeRef as Record<string, unknown>
        runtimeRef.name = jobName
        runtimeRef.uid = jobUid
        runtimeRef.attemptGeneration = nextGen
        const nextToken = `steering-jwt-a${nextGen}-${crypto.randomUUID()}`
        registerToken(nextToken, {
          authenticated: true,
          username: `system:serviceaccount:${namespace}:${serviceAccount}`,
          groups: ['system:serviceaccounts', `system:serviceaccounts:${namespace}`, 'system:authenticated'],
          audiences: [STEERING_AUDIENCE],
          extra: {
            'authentication.kubernetes.io/pod-name': [podName],
            'authentication.kubernetes.io/pod-uid': [podUid],
          },
          error: null,
        })
        return { nextToken, nextJobName: jobName, nextJobUid: jobUid, nextPodName: podName, nextPodUid: podUid }
      }

      return {
        namespace,
        runName,
        runUid,
        workspaceUid,
        get attemptGeneration() {
          return attemptGeneration
        },
        get jobUid() {
          return jobUid
        },
        get podUid() {
          return podUid
        },
        restateInvocationId,
        attempt1Token,
        registerToken,
        promoteAttempt,
        addConcurrentRunningPod: () => {
          extraRunningPods = [
            buildPod({ name: `${jobName}-pod-2`, uid: `pod-uid-dup-${crypto.randomUUID().slice(0, 8)}` }),
          ]
        },
        clearConcurrentRunningPods: () => {
          extraRunningPods = []
        },
        kube,
        env,
        s3,
        steeringStore,
        replica1,
        replica2,
        get configMapPatchCount() {
          return configMapPatchCount
        },
        get configMapCreateCount() {
          return configMapCreateCount
        },
        get kubeGetCount() {
          return kubeGetCount
        },
        resetKubeGetCount: () => {
          kubeGetCount = 0
        },
      }
    }

    it('recovers steering.ack across lost HTTP responses and truncated bodies across two controller replicas with zero duplicate K8s patches', async () => {
      const h = createProductionHarness({ runName: 'durable-lost-resp-1' })
      const dir = await makeTempDir('runner-tools-e2e-')
      const tokenPath = join(dir, 'token')
      await writeFile(tokenPath, `${h.attempt1Token}\n`, 'utf8')

      const secretDirectiveMessage = 'Follow the exact rebase steps and verify with token note-secret-999'
      const directive = await h.steeringStore.enqueue(
        { name: h.runName, namespace: h.namespace, uid: h.runUid },
        { mode: 'steer', message: secretDirectiveMessage },
        'supervisor',
      )
      expect(h.configMapCreateCount).toBe(1)
      expect(h.configMapPatchCount).toBe(0)

      // Route alternating requests across replica1 and replica2, injecting two real lost-response faults:
      // 1) execute #1 (delivered): replica1 commits K8s patch + S3 PUT + PG receipt, then HTTP connection drops.
      // 2) execute #3 (applied): replica1 commits K8s patch + S3 PUT + PG receipt, then HTTP body is truncated mid-JSON.
      let executeCallIndex = 0
      const observedExecutePaths: string[] = []
      const observedReplicas: string[] = []
      const observedReplayedFlags: boolean[] = []

      const faultInjectingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const parsed = new URL(reqUrl)
        const request = new Request(reqUrl, init)

        if (parsed.pathname === RUNNER_TOOLS_EXECUTE_PATH) {
          executeCallIndex += 1
          observedExecutePaths.push(parsed.pathname)
          const useReplica1 = executeCallIndex % 2 === 1
          observedReplicas.push(useReplica1 ? 'replica1' : 'replica2')
          const handler = useReplica1 ? h.replica1 : h.replica2
          const response = await handler(request)

          if (executeCallIndex === 1) {
            // Replica 1 already committed the K8s patch, S3 PUT, and PG receipt — now lose the HTTP response!
            expect(response.status).toBe(200)
            expect(h.configMapPatchCount).toBe(1)
            expect(h.s3.putCount).toBe(1)
            throw new TypeError('socket closed before HTTP response headers arrived')
          }

          if (executeCallIndex === 3) {
            // Replica 1 committed the terminal applied ack — now truncate the 200 JSON body in transit!
            expect(response.status).toBe(200)
            expect(h.configMapPatchCount).toBe(2)
            expect(h.s3.putCount).toBe(2)
            return new Response('{"outcome":"succeeded","repla', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }

          const clone = (await response.clone().json()) as { replayed?: boolean }
          if (typeof clone.replayed === 'boolean') observedReplayedFlags.push(clone.replayed)
          return response
        }

        // All other endpoints (GET steering list, GET operations, receipt, result) hit replica2.
        return await h.replica2(request)
      }) as typeof fetch

      const runnerEnv: NodeJS.ProcessEnv = {
        AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
        AGENTS_STEERING_TOKEN_PATH: tokenPath,
        AGENT_RUN_NAME: h.runName,
        AGENT_RUN_NAMESPACE: h.namespace,
        AGENT_RUN_UID: h.runUid,
        AGENTS_DURABLE_WORKSPACE_UID: h.workspaceUid,
        AGENTS_DURABLE_ATTEMPT_GENERATION: '1',
      }

      // 1. Verify production discovery endpoint exposes only steering.* (not workspace.* on controller pods).
      const directReplica1Fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        h.replica1(
          new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init),
        )) as typeof fetch
      const directTools = createRunnerToolsTransport(runnerEnv, { fetch: directReplica1Fetch, retryDelayMs: 0 })!
      const operations = (await directTools.listOperations()) as Array<{ operation: string }>
      expect(operations.map((entry) => entry.operation)).toEqual(['steering.poll', 'steering.ack'])

      // Workspace operations fail closed on controller-hosted gateway without AGENTS_RUN_TOOLS_WORKSPACE_ROOT.
      await expect(
        directTools.execute({
          operationId: 'ws-denied-1',
          logicalStepId: 'ws-denied',
          operation: 'workspace.read_file',
          input: { path: 'README.md' },
        }),
      ).rejects.toMatchObject({ status: 403, code: 'operation_not_registered' })

      const toolsTransport = createRunnerToolsTransport(runnerEnv, { fetch: faultInjectingFetch, retryDelayMs: 0 })!

      // 2. Drive the real provider-neutral runner steering loop (shared by codex-app-server, agy-cli, exec).
      const steeringTransport = createSteeringTransport(runnerEnv, { fetch: faultInjectingFetch, retryDelayMs: 0 })!
      const telemetry = { steeringEvent: vi.fn(), setPaused: vi.fn(), observe: vi.fn() }
      const runnerSteering = createRunnerSteering({
        transport: steeringTransport,
        telemetry,
        pollIntervalMs: 60_000,
      })

      try {
        // boundary() lists directives, calls ack(delivered) -> lost on replica1 -> retries on replica2 -> recovers!
        const queued = await runnerSteering.boundary()
        expect(queued).toHaveLength(1)
        expect(queued[0]!.id).toBe(directive.id)
        expect(h.configMapPatchCount).toBe(1)
        expect(h.s3.putCount).toBe(1)

        // Settle terminal applied ack with a note -> truncated on replica1 -> retries on replica2 -> recovers!
        const noteText = 'Applied steering directive without duplicating K8s patch'
        runnerSteering.settle(queued, 'applied', noteText)
        await runnerSteering.boundary()

        expect(observedExecutePaths).toEqual([
          RUNNER_TOOLS_EXECUTE_PATH,
          RUNNER_TOOLS_EXECUTE_PATH,
          RUNNER_TOOLS_EXECUTE_PATH,
          RUNNER_TOOLS_EXECUTE_PATH,
        ])
        expect(observedReplicas).toEqual(['replica1', 'replica2', 'replica1', 'replica2'])
        expect(observedReplayedFlags).toEqual([true, true])

        // Exactly 2 K8s ConfigMap patches (1 delivered + 1 applied) and 2 S3 PUTs despite 4 HTTP execute attempts.
        expect(h.configMapPatchCount).toBe(2)
        expect(h.s3.putCount).toBe(2)

        // Verify journal-safe receipt in PostgreSQL contains zero bearer tokens and zero raw steering message/note text.
        const receipt = await toolsTransport.getReceipt(steeringAckOperationId(directive.id, 'applied'))
        const serializedReceipt = JSON.stringify(receipt)
        expect(serializedReceipt).not.toContain(h.attempt1Token)
        expect(serializedReceipt).not.toContain(secretDirectiveMessage)
        expect(serializedReceipt).not.toContain(noteText)
        expect(receipt.state).toBe('succeeded')
        expect(receipt.attempts).toBe(1)

        // 3. Reusing the same operationId with a mutated note fails closed with 409 idempotency_conflict (0 extra patches).
        await expect(
          toolsTransport.execute({
            operationId: steeringAckOperationId(directive.id, 'applied'),
            logicalStepId: steeringAckLogicalStepId(directive.id),
            operation: 'steering.ack',
            input: { directiveId: directive.id, status: 'applied', note: 'mutated-note' },
            expectedEffectPolicy: STEERING_ACK_EFFECT_POLICY,
          }),
        ).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' })
        expect(h.configMapPatchCount).toBe(2)
      } finally {
        await runnerSteering.close()
      }
    })

    it('fails closed on missing or corrupted S3 result bodies and orphaned in-flight writes without repeating side effects', async () => {
      const h = createProductionHarness({ runName: 'durable-fault-inject-2' })
      const dir = await makeTempDir('runner-tools-faults-')
      const tokenPath = join(dir, 'token')
      await writeFile(tokenPath, h.attempt1Token, 'utf8')

      const d1 = await h.steeringStore.enqueue(
        { name: h.runName, namespace: h.namespace, uid: h.runUid },
        { mode: 'pause' },
        'supervisor',
      )
      const d2 = await h.steeringStore.enqueue(
        { name: h.runName, namespace: h.namespace, uid: h.runUid },
        { mode: 'resume' },
        'supervisor',
      )

      const runnerEnv: NodeJS.ProcessEnv = {
        AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
        AGENTS_STEERING_TOKEN_PATH: tokenPath,
        AGENT_RUN_NAME: h.runName,
        AGENT_RUN_NAMESPACE: h.namespace,
        AGENT_RUN_UID: h.runUid,
        AGENTS_DURABLE_WORKSPACE_UID: h.workspaceUid,
        AGENTS_DURABLE_ATTEMPT_GENERATION: '1',
      }
      const replica2Fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        h.replica2(
          new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init),
        )) as typeof fetch

      const tools = createRunnerToolsTransport(runnerEnv, { fetch: replica2Fetch, retryDelayMs: 0 })!
      const patchesBeforeAck = h.configMapPatchCount

      // First execute succeeds and commits S3 body + PG receipt.
      const first = await tools.executeWithRecovery({
        operationId: steeringAckOperationId(d1.id, 'delivered'),
        logicalStepId: steeringAckLogicalStepId(d1.id),
        operation: 'steering.ack',
        input: { directiveId: d1.id, status: 'delivered' },
        expectedEffectPolicy: STEERING_ACK_EFFECT_POLICY,
      })
      expect(first.replayed).toBe(false)
      expect(h.configMapPatchCount).toBe(patchesBeforeAck + 1)
      expect(h.s3.objects.size).toBe(1)

      // Corrupt 1 byte in S3 -> replay must fail closed with 502 result_body_corrupted and 0 extra patches.
      const [storedKey, originalBytes] = [...h.s3.objects.entries()][0]!
      const corrupted = new Uint8Array(originalBytes)
      corrupted[0] = (corrupted[0]! ^ 0xff) & 0xff
      h.s3.objects.set(storedKey, corrupted)
      await expect(
        tools.executeWithRecovery({
          operationId: steeringAckOperationId(d1.id, 'delivered'),
          logicalStepId: steeringAckLogicalStepId(d1.id),
          operation: 'steering.ack',
          input: { directiveId: d1.id, status: 'delivered' },
          expectedEffectPolicy: STEERING_ACK_EFFECT_POLICY,
        }),
      ).rejects.toMatchObject({ status: 502, code: 'result_body_corrupted' })
      expect(h.configMapPatchCount).toBe(patchesBeforeAck + 1)

      // Delete the S3 object -> replay must fail closed with 410 result_body_unavailable and 0 extra patches.
      h.s3.objects.delete(storedKey)
      await expect(
        tools.executeWithRecovery({
          operationId: steeringAckOperationId(d1.id, 'delivered'),
          logicalStepId: steeringAckLogicalStepId(d1.id),
          operation: 'steering.ack',
          input: { directiveId: d1.id, status: 'delivered' },
          expectedEffectPolicy: STEERING_ACK_EFFECT_POLICY,
        }),
      ).rejects.toMatchObject({ status: 410, code: 'result_body_unavailable' })
      expect(h.configMapPatchCount).toBe(patchesBeforeAck + 1)

      // Simulate replica1 crashing after reserving & claiming d2's ack in PostgreSQL (`state = 'in_flight'`).
      const rawStore = createPostgresOperationReceiptStore(db, { runMigrations: false })
      const orphanOpId = steeringAckOperationId(d2.id, 'delivered')
      const orphanStepId = steeringAckLogicalStepId(d2.id)
      const orphanInput = { directiveId: d2.id, status: 'delivered' as const }
      const orphanFence = {
        workspaceUid: h.workspaceUid,
        attemptGeneration: 1,
        jobUid: h.jobUid,
        podUid: h.podUid,
        restateInvocationId: h.restateInvocationId,
      }
      await rawStore.reserve({
        agentRunUid: h.runUid,
        agentRun: h.runName,
        namespace: h.namespace,
        logicalStepId: orphanStepId,
        operationId: orphanOpId,
        operation: 'steering.ack',
        inputDigest: computeCanonicalInputDigest('steering.ack', orphanStepId, orphanInput),
        effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['steering.ack'],
        authorityDigest: first.receipt.authorityDigest as string,
        fence: orphanFence,
      })
      await rawStore.claim(h.runUid, orphanOpId, orphanFence)

      // Retry on replica2 marks the orphaned write indeterminate and refuses to repeat the K8s patch.
      await expect(
        tools.executeWithRecovery({
          operationId: orphanOpId,
          logicalStepId: orphanStepId,
          operation: 'steering.ack',
          input: orphanInput,
          expectedEffectPolicy: STEERING_ACK_EFFECT_POLICY,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: 'indeterminate_outcome',
        indeterminateReason: 'attempt_lost_while_in_flight',
      })
      expect(h.configMapPatchCount).toBe(patchesBeforeAck + 1)
    })

    it('enforces authenticated run identity, attempt fencing, dual-writer fencing, operator denial, and swarm workspace verification', async () => {
      const h = createProductionHarness({ runName: 'durable-identity-3' })
      const directive = await h.steeringStore.enqueue(
        { name: h.runName, namespace: h.namespace, uid: h.runUid },
        { mode: 'pause' },
        'supervisor',
      )

      const postExecute = (token: string, body: Record<string, unknown>, handler = h.replica1) =>
        handler(
          new Request(`http://agents-runner-steering.agents.svc.cluster.local:8091${RUNNER_TOOLS_EXECUTE_PATH}`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(body),
          }),
        )

      // 1. Wrong audience token -> 401 invalid_token.
      const wrongAudienceToken = 'wrong-aud-jwt'
      h.registerToken(wrongAudienceToken, {
        authenticated: true,
        username: `system:serviceaccount:${h.namespace}:codex-auto-ontology-runner`,
        groups: ['system:serviceaccounts', `system:serviceaccounts:${h.namespace}`],
        audiences: ['https://kubernetes.default.svc'],
        extra: {},
        error: null,
      })
      const wrongAudRes = await postExecute(wrongAudienceToken, {
        operationId: 'op-aud',
        logicalStepId: 'step-aud',
        operation: 'steering.poll',
        input: { after: 0 },
      })
      expect(wrongAudRes.status).toBe(401)

      // 2. Denied operator ServiceAccounts fail closed before any K8s resource lookups.
      for (const sa of DEFAULT_DENIED_OPERATOR_SERVICE_ACCOUNTS) {
        const opToken = `operator-jwt-${sa}`
        h.registerToken(opToken, {
          authenticated: true,
          username: `system:serviceaccount:${h.namespace}:${sa}`,
          groups: ['system:serviceaccounts', `system:serviceaccounts:${h.namespace}`],
          audiences: [STEERING_AUDIENCE],
          extra: {},
          error: null,
        })
        h.resetKubeGetCount()
        const deniedRes = await postExecute(opToken, {
          operationId: `op-denied-${sa}`,
          logicalStepId: 'step-denied',
          operation: 'steering.poll',
          input: { after: 0 },
        })
        expect(deniedRes.status).toBe(403)
        expect(((await deniedRes.json()) as { error: string }).error).toBe('operator_proxy_denied')
        expect(h.kubeGetCount).toBe(0)
      }

      // 3. Disallowed operator operation fails closed with 403 operator_proxy_denied.
      const kubectlRes = await postExecute(h.attempt1Token, {
        operationId: 'op-kubectl',
        logicalStepId: 'step-kubectl',
        operation: 'kubectl',
        input: { args: ['get', 'pods'] },
      })
      expect(kubectlRes.status).toBe(403)
      expect(((await kubectlRes.json()) as { error: string }).error).toBe('operator_proxy_denied')

      // 4. Dual concurrent Running writer Pods on the same Job are fenced with 409 stale_attempt.
      h.addConcurrentRunningPod()
      const dualRes = await postExecute(h.attempt1Token, {
        operationId: steeringAckOperationId(directive.id, 'delivered'),
        logicalStepId: steeringAckLogicalStepId(directive.id),
        operation: 'steering.ack',
        input: { directiveId: directive.id, status: 'delivered' },
        workspaceUid: h.workspaceUid,
        attemptGeneration: 1,
      })
      expect(dualRes.status).toBe(409)
      expect(((await dualRes.json()) as { error: string }).error).toBe('stale_attempt')
      expect(h.configMapPatchCount).toBe(0)
      h.clearConcurrentRunningPods()

      // 5. Attempt 1 succeeds once dual writer clears.
      const a1Res = await postExecute(h.attempt1Token, {
        operationId: steeringAckOperationId(directive.id, 'delivered'),
        logicalStepId: steeringAckLogicalStepId(directive.id),
        operation: 'steering.ack',
        input: { directiveId: directive.id, status: 'delivered' },
        workspaceUid: h.workspaceUid,
        attemptGeneration: 1,
      })
      expect(a1Res.status).toBe(200)
      expect(h.configMapPatchCount).toBe(1)

      // 6. Controller promotes to Attempt 2 -> Attempt 1 is permanently fenced (409 stale_attempt),
      // while Attempt 2 recovers Attempt 1's committed receipt on replica2 with replayed: true and 0 new patches.
      const { nextToken } = h.promoteAttempt(2)
      const staleRes = await postExecute(h.attempt1Token, {
        operationId: 'op-stale-poll',
        logicalStepId: 'step-stale-poll',
        operation: 'steering.poll',
        input: { after: 0 },
        workspaceUid: h.workspaceUid,
        attemptGeneration: 1,
      })
      expect(staleRes.status).toBe(409)
      expect(((await staleRes.json()) as { error: string }).error).toBe('stale_attempt')

      const replayRes = await postExecute(
        nextToken,
        {
          operationId: steeringAckOperationId(directive.id, 'delivered'),
          logicalStepId: steeringAckLogicalStepId(directive.id),
          operation: 'steering.ack',
          input: { directiveId: directive.id, status: 'delivered' },
          workspaceUid: h.workspaceUid,
          attemptGeneration: 2,
        },
        h.replica2,
      )
      expect(replayRes.status).toBe(200)
      const replayJson = (await replayRes.json()) as {
        replayed: boolean
        result: { directive: { id: string; status: string } }
      }
      expect(replayJson.replayed).toBe(true)
      expect(replayJson.result.directive).toMatchObject({ id: directive.id, status: 'delivered' })
      expect(h.configMapPatchCount).toBe(1)

      // 7. Swarm durable run with shared swarm workspace PVC verifies cleanly.
      const swarmHarness = createProductionHarness({ runName: 'durable-swarm-4', swarmRun: true })
      const swarmOpsRes = await swarmHarness.replica1(
        new Request(`http://agents-runner-steering.agents.svc.cluster.local:8091${RUNNER_TOOLS_OPERATIONS_PATH}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${swarmHarness.attempt1Token}` },
        }),
      )
      expect(swarmOpsRes.status).toBe(200)

      // 8. Missing DB and wildcard namespace allowlist fail closed with 503.
      const noDbHandler = createRunnerToolsHandler({
        kube: h.kube,
        review: async () => ({
          authenticated: false,
          username: null,
          groups: [],
          audiences: [],
          extra: {},
          error: null,
        }),
        getDb: () => null,
        env: h.env,
      })
      const noDbRes = await noDbHandler(
        new Request(`http://agents-runner-steering.agents.svc.cluster.local:8091${RUNNER_TOOLS_OPERATIONS_PATH}`),
      )
      expect(noDbRes.status).toBe(503)

      const wildcardHandler = createRunnerToolsHandler({
        kube: h.kube,
        review: async () => ({
          authenticated: false,
          username: null,
          groups: [],
          audiences: [],
          extra: {},
          error: null,
        }),
        getDb: () => db,
        namespaces: ['*'],
        env: h.env,
      })
      const wildcardRes = await wildcardHandler(
        new Request(`http://agents-runner-steering.agents.svc.cluster.local:8091${RUNNER_TOOLS_OPERATIONS_PATH}`),
      )
      expect(wildcardRes.status).toBe(503)
    })
  },
)
