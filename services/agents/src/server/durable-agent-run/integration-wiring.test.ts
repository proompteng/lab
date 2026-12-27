import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  computeBytesSha256,
  computeCanonicalInputDigest,
  defaultProviderCapabilities,
  fromVerifiedArtifactReceipt,
  makeLogicalOperationId,
  StaleAttemptError,
  type AgentRunIdentity,
  type FencedWriterScope,
} from '../../durable-execution/contract'
import {
  STEERING_ATTEMPT_GENERATION_HEADER,
  STEERING_AUDIENCE,
  STEERING_WORKSPACE_UID_HEADER,
} from '../../steering/schema'
import {
  SWARM_API_VERSION,
  SWARM_ATTEMPT_GENERATION,
  SWARM_INPUT_DIGEST,
  SWARM_LABEL,
  SWARM_LOGICAL_OP_ID,
  SWARM_MEMBER,
  SWARM_RUN_CONFIG,
  SWARM_WORKSPACE_BINDING,
  SWARM_WORKSPACE_PATH,
  SWARM_WORKSPACE_UID,
  SWARM_WORKSPACE_VOLUME,
  swarmMemberLabel,
} from '../../swarm/schema'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../agents-controller/job-runtime'
import { createKyselyDb, type Db } from '../db'
import { up } from '../migrations/20261213_agents_durable_execution_checkpoints'
import { asRecord, readNested } from '../primitives'
import { extractRunnerFenceHeaders, verifySteeringRunner } from '../v1/steering-auth'
import {
  ACCEPTANCE_ARTIFACTS_BUCKET,
  ACCEPTANCE_ARTIFACTS_ENDPOINT,
  ACCEPTANCE_NAMESPACE,
  ACCEPTANCE_RESTATE_INGRESS,
  createAcceptanceArtifactStoreFixture,
  createAcceptanceKubeFixture,
  createAcceptanceRestateFixture,
  generateRestateKeyPair,
  signRestateAttemptJwt,
  snapshotAndClearRunnerEnv,
} from './acceptance/harness'
import { createRestateJwtVerifier, RESTATE_JWT_V1_HEADER, RESTATE_SIGNATURE_SCHEME_HEADER } from './auth'
import { createCheckpointRecoveryBridge } from './checkpoint-recovery-bridge'
import { createDurableCheckpointStore, type DurableCheckpointStore } from './checkpoints'
import { createExecutionControllerHandler, DURABLE_EXECUTION_RECONCILE_PATH } from './controller-http'
import {
  ATTEMPT_GENERATION,
  buildOperationReplayIdentity,
  DISPATCHED_BY,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from './launch'
import {
  createManagedExecutionJwtVerifier,
  DURABLE_MANAGED_EXECUTION_BASE_PATH,
  RESTATE_MANAGED_EXECUTION_INVOKE_PATH,
  type ManagedExecutionBackend,
} from './managed'
import { reconcileExecution, reconcileIndeterminateWrite, reserveWriteOperation } from './reconcile'
import { createExecutionEndpointServices } from './server'

const rawUrl = process.env.AGENTS_STORE_TEST_DATABASE_URL
const dbUrl = (() => {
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

describe('cross-branch durable AgentRun integration wiring', () => {
  const restoreEnvCallbacks: Array<() => void> = []

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    while (restoreEnvCallbacks.length > 0) {
      restoreEnvCallbacks.pop()?.()
    }
  })

  it('keeps ManagedAgentRunExecution opt-in on server.ts and isolates Ed25519 JWT audiences on controller-http.ts', async () => {
    const keyPair = generateRestateKeyPair()

    // Default endpoint registers ONLY AgentRunExecution.
    const defaultServices = createExecutionEndpointServices({
      controllerUrl: `http://agents-controllers.agents.svc:8093${DURABLE_EXECUTION_RECONCILE_PATH}`,
    })
    expect(defaultServices.map((service) => service.name)).toEqual(['AgentRunExecution'])

    // Opt-in endpoint registers BOTH AgentRunExecution and ManagedAgentRunExecution on real Restate SDK.
    const optInServices = createExecutionEndpointServices({
      controllerUrl: `http://agents-controllers.agents.svc:8093${DURABLE_EXECUTION_RECONCILE_PATH}`,
      managedControllerUrl: 'http://agents-controllers.agents.svc:8093',
    })
    expect(optInServices.map((service) => service.name)).toEqual(['AgentRunExecution', 'ManagedAgentRunExecution'])
    const endpoint = createEndpointHandler({
      services: optInServices,
      identityKeys: [keyPair.publicKeyV1],
    })
    const managedJwt = await signRestateAttemptJwt(keyPair.privateKey, {
      aud: RESTATE_MANAGED_EXECUTION_INVOKE_PATH,
    })
    const standaloneJwt = await signRestateAttemptJwt(keyPair.privateKey)
    const managedSdkResp = await endpoint(
      new Request(`http://localhost:9080${RESTATE_MANAGED_EXECUTION_INVOKE_PATH}`, {
        method: 'POST',
        headers: {
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: managedJwt,
          'content-type': 'application/vnd.restate.invocation.v5',
        },
        body: new Uint8Array(),
      }),
    )
    expect(managedSdkResp.status).not.toBe(401)
    expect(managedSdkResp.status).not.toBe(404)

    // Without managedBackend, managed routes return 404 (default unchanged).
    const kubeFixture = createAcceptanceKubeFixture()
    const defaultHandler = createExecutionControllerHandler({
      kube: kubeFixture.kube,
      namespaces: [ACCEPTANCE_NAMESPACE],
      verifyAuth: createRestateJwtVerifier([keyPair.publicKeyV1]),
    })
    const disabledResp = await defaultHandler(
      new Request(`http://localhost:8093${DURABLE_MANAGED_EXECUTION_BASE_PATH}/model-step`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: managedJwt,
        },
        body: JSON.stringify({}),
      }),
    )
    expect(disabledResp.status).toBe(404)

    // With managedBackend, standalone and managed JWT audiences are strictly isolated.
    const stubManagedBackend = {
      executeModelStep: vi.fn(),
      publishApproval: vi.fn(),
      recordDeniedTool: vi.fn(),
      executeToolStep: vi.fn(),
      stopRun: vi.fn(),
      advanceFenceForResume: vi.fn(),
      applyReconcileResolution: vi.fn(),
    } as unknown as ManagedExecutionBackend
    const dualHandler = createExecutionControllerHandler({
      kube: kubeFixture.kube,
      namespaces: [ACCEPTANCE_NAMESPACE],
      verifyAuth: createRestateJwtVerifier([keyPair.publicKeyV1]),
      managedBackend: stubManagedBackend,
      verifyManagedAuth: createManagedExecutionJwtVerifier([keyPair.publicKeyV1]),
    })

    // Standalone JWT MUST be rejected (401) on managed route.
    const wrongAudManaged = await dualHandler(
      new Request(`http://localhost:8093${DURABLE_MANAGED_EXECUTION_BASE_PATH}/model-step`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: standaloneJwt,
        },
        body: JSON.stringify({}),
      }),
    )
    expect(wrongAudManaged.status).toBe(401)

    // Managed JWT MUST be rejected (401) on standalone reconcile route.
    const wrongAudStandalone = await dualHandler(
      new Request(`http://localhost:8093${DURABLE_EXECUTION_RECONCILE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: managedJwt,
        },
        body: JSON.stringify({
          namespace: ACCEPTANCE_NAMESPACE,
          name: 'any-run',
          uid: crypto.randomUUID(),
          invocationId: 'inv_1',
        }),
      }),
    )
    expect(wrongAudStandalone.status).toBe(401)
  })

  it('fails closed for unwired Swarm durable runs and delegates Swarm activation when loadSwarmAssignment is wired', async () => {
    const kubeFixture = createAcceptanceKubeFixture()
    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
    })

    const swarmUid = crypto.randomUUID()
    const runUid = crypto.randomUUID()
    const pvcUid = crypto.randomUUID()
    const runNonce = crypto.randomUUID()
    const workspaceBinding = crypto.randomUUID()
    const invocationId = 'inv_swarm_durable_1'
    const claimName = 'swarm-worker-ws'
    const operationId = 'swarm-op-worker-1'

    // 1. Standalone reconciler fails closed when a Swarm-labeled AgentRun asks for execution=restate.
    const swarmRunName = 'swarm-worker-run'
    const baseSwarmRun: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: swarmRunName,
        namespace: ACCEPTANCE_NAMESPACE,
        uid: runUid,
        generation: 1,
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
        labels: {
          [SWARM_LABEL]: swarmUid,
          [SWARM_MEMBER]: swarmMemberLabel('worker-1'),
        },
        annotations: {
          [SWARM_RUN_CONFIG]: runNonce,
          [SWARM_LOGICAL_OP_ID]: operationId,
          [SWARM_ATTEMPT_GENERATION]: '1',
          [SWARM_WORKSPACE_UID]: pvcUid,
        },
        ownerReferences: [
          {
            apiVersion: SWARM_API_VERSION,
            kind: 'Swarm',
            name: 'durable-swarm',
            uid: swarmUid,
            controller: true,
          },
        ],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate' } },
        implementation: { inline: { text: 'swarm task' } },
      },
      status: { phase: 'Pending' },
    }
    const specHash = hashAgentRunImmutableSpec(baseSwarmRun)
    ;(baseSwarmRun.metadata as { annotations: Record<string, string> }).annotations[SWARM_INPUT_DIGEST] = specHash

    kubeFixture.seed(baseSwarmRun)
    const controller = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controller, swarmRunName)
    const rejectedRun = kubeFixture.getObject('agentrun', swarmRunName)!
    expect(readNested(rejectedRun, ['status', 'phase'])).toBe('Failed')
    expect(readNested(rejectedRun, ['status', 'conditions'])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'InvalidSpec',
          status: 'True',
          reason: 'InvalidExecutionConfig',
        }),
      ]),
    )
    expect(kubeFixture.effects.pvcCreates).toBe(0)
    expect(kubeFixture.effects.jobCreates).toBe(0)

    // 2. reconcileExecution without loadSwarmAssignment returns Superseded (never falls back to standalone PVC).
    kubeFixture.seed({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: claimName,
        namespace: ACCEPTANCE_NAMESPACE,
        uid: pvcUid,
        labels: {
          [SWARM_LABEL]: swarmUid,
          [SWARM_MEMBER]: swarmMemberLabel('worker-1'),
        },
        annotations: {
          [SWARM_WORKSPACE_BINDING]: workspaceBinding,
        },
        ownerReferences: [
          {
            apiVersion: SWARM_API_VERSION,
            kind: 'Swarm',
            name: 'durable-swarm',
            uid: swarmUid,
            controller: true,
          },
        ],
      },
      spec: {
        accessModes: ['ReadWriteOncePod'],
        storageClassName: 'rook-ceph-block',
        volumeMode: 'Filesystem',
        resources: { requests: { storage: '16Gi' } },
      },
      status: { phase: 'Bound' },
    })
    const jobName = `${swarmRunName}-job`
    const jobUid = crypto.randomUUID()
    kubeFixture.seed({
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: jobName,
        namespace: ACCEPTANCE_NAMESPACE,
        uid: jobUid,
        labels: {
          'agents.proompteng.ai/agent-run': swarmRunName,
          'agents.proompteng.ai/run-uid': runUid,
        },
        annotations: {
          [AGENT_RUN_SPEC_HASH_ANNOTATION]: specHash,
          [RESTATE_INVOCATION]: invocationId,
          [WORKSPACE_UID]: pvcUid,
          [ATTEMPT_GENERATION]: '1',
        },
        ownerReferences: [
          {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            name: swarmRunName,
            uid: runUid,
          },
        ],
      },
      spec: {
        suspend: true,
        template: {
          spec: {
            volumes: [{ name: SWARM_WORKSPACE_VOLUME, persistentVolumeClaim: { claimName } }],
            containers: [
              {
                name: 'agent-runner',
                volumeMounts: [
                  {
                    name: SWARM_WORKSPACE_VOLUME,
                    mountPath: SWARM_WORKSPACE_PATH,
                    subPath: 'checkout',
                  },
                ],
              },
            ],
          },
        },
      },
    })
    kubeFixture.updateObject('agentrun', swarmRunName, (run) => {
      run.status = {
        phase: 'Running',
        specHash,
        runtimeRef: {
          type: 'job',
          namespace: ACCEPTANCE_NAMESPACE,
          name: jobName,
          uid: jobUid,
          restateInvocationId: invocationId,
          workspaceUid: pvcUid,
          attemptGeneration: 1,
        },
      }
    })

    expect(
      await reconcileExecution(
        kubeFixture.kube,
        [ACCEPTANCE_NAMESPACE],
        { namespace: ACCEPTANCE_NAMESPACE, name: swarmRunName, uid: runUid },
        invocationId,
      ),
    ).toBe('Superseded')
    expect(kubeFixture.effects.jobUnsuspends).toBe(0)

    // 3. reconcileExecution WITH loadSwarmAssignment unsuspends Swarm Job once while reusing retained Swarm PVC.
    const loadSwarmAssignment = vi.fn(async () => ({
      key: { namespace: ACCEPTANCE_NAMESPACE, name: 'durable-swarm', uid: swarmUid },
      member: {
        name: 'worker-1',
        state: 'working' as const,
        workspaceMode: 'share' as const,
        workspaceClaim: claimName,
        workspaceBinding,
        workspaceUid: pvcUid,
        attempt: 1,
        run: {
          name: swarmRunName,
          uid: runUid,
          nonce: runNonce,
          operationId,
          inputDigest: specHash,
          restateInvocationId: invocationId,
        },
      },
    }))

    expect(
      await reconcileExecution(
        kubeFixture.kube,
        [ACCEPTANCE_NAMESPACE],
        { namespace: ACCEPTANCE_NAMESPACE, name: swarmRunName, uid: runUid },
        invocationId,
        { loadSwarmAssignment },
      ),
    ).toBe(5000)
    expect(kubeFixture.effects.jobUnsuspends).toBe(1)
    expect(readNested(kubeFixture.getObject('job', jobName), ['metadata', 'annotations', DISPATCHED_BY])).toBe(
      invocationId,
    )
    // Replaying reconcileExecution observes DISPATCHED_BY and does NOT patch again.
    expect(
      await reconcileExecution(
        kubeFixture.kube,
        [ACCEPTANCE_NAMESPACE],
        { namespace: ACCEPTANCE_NAMESPACE, name: swarmRunName, uid: runUid },
        invocationId,
        { loadSwarmAssignment },
      ),
    ).toBe(30000)
    expect(kubeFixture.effects.jobUnsuspends).toBe(1)
  })

  it('enforces live workspaceUid, attemptGeneration, and single-writer active Pod fencing in verifySteeringRunner', async () => {
    const runUid = crypto.randomUUID()
    const jobUid = crypto.randomUUID()
    const pod1Uid = crypto.randomUUID()
    const pod2Uid = crypto.randomUUID()
    const workspaceUid = `pvc-${crypto.randomUUID().slice(0, 12)}`
    const run = {
      identity: { name: 'fenced-run', namespace: ACCEPTANCE_NAMESPACE, uid: runUid },
      status: {
        phase: 'Running',
        runtimeRef: {
          type: 'job',
          namespace: ACCEPTANCE_NAMESPACE,
          name: 'fenced-run-job-a2',
          uid: jobUid,
          workspaceUid,
          attemptGeneration: 2,
        },
      },
    }
    const job = {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: 'fenced-run-job-a2',
        namespace: ACCEPTANCE_NAMESPACE,
        uid: jobUid,
        ownerReferences: [
          {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            name: 'fenced-run',
            uid: runUid,
          },
        ],
        annotations: {
          [WORKSPACE_UID]: workspaceUid,
          [ATTEMPT_GENERATION]: '2',
        },
      },
    }
    const makePod = (name: string, uid: string, attemptGen = '2') => ({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name,
        namespace: ACCEPTANCE_NAMESPACE,
        uid,
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'fenced-run-job-a2', uid: jobUid }],
      },
      spec: {
        serviceAccountName: 'agents-runner',
        containers: [
          {
            name: 'agent-runner',
            env: [
              { name: DURABLE_WORKSPACE_UID_ENV, value: workspaceUid },
              { name: DURABLE_ATTEMPT_GENERATION_ENV, value: attemptGen },
            ],
          },
        ],
      },
      status: { phase: 'Running' },
    })

    const pod1 = makePod('fenced-run-job-a2-pod1', pod1Uid, '2')
    const pod2 = makePod('fenced-run-job-a2-pod2', pod2Uid, '2')
    let activePods = [pod1]

    const kube = {
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === 'job') return job
        if (kind === 'pod' && name === pod1.metadata.name) return pod1
        return null
      }),
      list: vi.fn(async () => ({ items: activePods })),
    }
    const review = {
      authenticated: true,
      username: `system:serviceaccount:${ACCEPTANCE_NAMESPACE}:agents-runner`,
      groups: [`system:serviceaccounts:${ACCEPTANCE_NAMESPACE}`],
      audiences: [STEERING_AUDIENCE],
      extra: {
        'authentication.kubernetes.io/pod-name': [pod1.metadata.name],
        'authentication.kubernetes.io/pod-uid': [pod1Uid],
      },
      error: null,
    }

    const headers = new Headers({
      [STEERING_WORKSPACE_UID_HEADER]: workspaceUid,
      [STEERING_ATTEMPT_GENERATION_HEADER]: '2',
    })
    const verified = await verifySteeringRunner(
      review,
      kube as unknown as Parameters<typeof verifySteeringRunner>[1],
      run,
      runUid,
      extractRunnerFenceHeaders(headers),
    )
    expect(verified).toBe(pod1Uid)

    // Mismatched workspaceUid header -> 403.
    await expect(
      verifySteeringRunner(review, kube as unknown as Parameters<typeof verifySteeringRunner>[1], run, runUid, {
        workspaceUid: 'pvc-wrong-workspace',
        attemptGeneration: '2',
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Stale attemptGeneration header -> 409.
    await expect(
      verifySteeringRunner(review, kube as unknown as Parameters<typeof verifySteeringRunner>[1], run, runUid, {
        workspaceUid,
        attemptGeneration: '1',
      }),
    ).rejects.toMatchObject({ status: 409 })

    // Dual concurrently Running Pods on the same fenced Job -> 409 single-writer fence!
    activePods = [pod1, pod2]
    await expect(
      verifySteeringRunner(review, kube as unknown as Parameters<typeof verifySteeringRunner>[1], run, runUid, {
        workspaceUid,
        attemptGeneration: '2',
      }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('derives canonical operation replay identity and rejects digest-as-operationId reuse', () => {
    const uid = crypto.randomUUID()
    const a = buildOperationReplayIdentity({
      agentRunUid: uid,
      logicalOperationId: 'step:write:01',
      payload: { b: 2, a: 1, nested: { z: true, y: 'ok' } },
    })
    const b = buildOperationReplayIdentity({
      agentRunUid: uid,
      logicalOperationId: 'step:write:01',
      payload: { nested: { y: 'ok', z: true }, a: 1, b: 2 },
    })
    const c = buildOperationReplayIdentity({
      agentRunUid: uid,
      logicalOperationId: 'step:write:01',
      payload: { a: 1, b: 3, nested: { y: 'ok', z: true } },
    })
    expect(a.canonicalInputDigest).toBe(b.canonicalInputDigest)
    expect(a.replayKey).toBe(`${uid}:step:write:01`)
    expect(c.canonicalInputDigest).not.toBe(a.canonicalInputDigest)
    expect(() =>
      buildOperationReplayIdentity({
        agentRunUid: uid,
        logicalOperationId: a.canonicalInputDigest,
        payload: { a: 1, b: 2, nested: { y: 'ok', z: true } },
      }),
    ).toThrow()
  })
})

describe.skipIf(!dbUrl)('PostgreSQL checkpoint store + S3 readback + recovery controller bridge', () => {
  const schema = `durable_bridge_test_${crypto.randomUUID().replaceAll('-', '')}`
  let root: Db | undefined
  let db: Db | undefined
  let store!: DurableCheckpointStore

  const restoreEnvCallbacks: Array<() => void> = []

  beforeAll(async () => {
    root = createKyselyDb(dbUrl!)
    await root.schema.createSchema(schema).execute()
    const scopedUrl = new URL(dbUrl!)
    scopedUrl.searchParams.set('options', `-csearch_path=${schema}`)
    db = createKyselyDb(scopedUrl.href)
    await up(db)
    store = createDurableCheckpointStore(db, { runMigrations: false })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    while (restoreEnvCallbacks.length > 0) {
      restoreEnvCallbacks.pop()?.()
    }
  })

  afterAll(async () => {
    await db?.destroy()
    if (root) {
      await sql`drop schema if exists ${sql.raw(schema)} cascade`.execute(root)
      await root.destroy()
    }
  })

  const setupStandaloneRun = async (runName: string) => {
    restoreEnvCallbacks.push(snapshotAndClearRunnerEnv())
    const kubeFixture = createAcceptanceKubeFixture()
    const s3Fixture = createAcceptanceArtifactStoreFixture({
      accessKey: kubeFixture.artifactAccessKey,
    })
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    process.env.AGENTS_ARTIFACTS_ENDPOINT = ACCEPTANCE_ARTIFACTS_ENDPOINT
    process.env.AGENTS_ARTIFACTS_BUCKET = ACCEPTANCE_ARTIFACTS_BUCKET
    process.env.AGENTS_ARTIFACTS_SECRET = 'agents-artifacts'

    vi.stubGlobal('fetch', restateFixture.ingressFetch)
    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
    })
    kubeFixture.seedDurableAgentRun({ name: runName, agentName: 'codex-agent' })

    const controller = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controller, runName)

    const liveRun = kubeFixture.getObject('agentrun', runName)!
    const runUid = String(readNested(liveRun, ['metadata', 'uid']))
    const specHash = String(readNested(liveRun, ['status', 'specHash']))
    const invocationId = String(readNested(liveRun, ['status', 'runtimeRef', 'restateInvocationId']))
    const workspaceUid = String(readNested(liveRun, ['status', 'runtimeRef', 'workspaceUid']))
    const jobName = `${runName}-job`

    const bridge = createCheckpointRecoveryBridge({
      store,
      kube: kubeFixture.kube,
      env: process.env,
      fetch: s3Fixture.fetchImpl,
    })

    // Unsuspend Attempt 1 Job through real controller-http + Ed25519 JWT + bridge.
    const keyPair = generateRestateKeyPair()
    const httpHandler = createExecutionControllerHandler({
      kube: kubeFixture.kube,
      namespaces: [ACCEPTANCE_NAMESPACE],
      verifyAuth: createRestateJwtVerifier([keyPair.publicKeyV1]),
      checkpointStore: bridge,
    })
    const invokeReconcile = async () => {
      const jwt = await signRestateAttemptJwt(keyPair.privateKey)
      const response = await httpHandler(
        new Request(`http://localhost:8093${DURABLE_EXECUTION_RECONCILE_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
            [RESTATE_JWT_V1_HEADER]: jwt,
          },
          body: JSON.stringify({
            namespace: ACCEPTANCE_NAMESPACE,
            name: runName,
            uid: runUid,
            invocationId,
          }),
        }),
      )
      expect(response.status).toBe(200)
      return (await response.json()) as Record<string, unknown>
    }

    expect(await invokeReconcile()).toEqual({ outcome: 'wait', delayMs: 5000 })
    // Controller observes Attempt 1 Job running (stamps jobObservedAt).
    await kubeFixture.reconcileRun(controller, runName)

    const identity: AgentRunIdentity = {
      agentRunUid: runUid,
      namespace: ACCEPTANCE_NAMESPACE,
      name: runName,
      specHash,
      workspaceUid,
    }
    const opened = await store.openOrResumeAttempt({
      identity,
      attempt: 1,
      expectedAttempt: 0,
      attemptOwnerId: 'attempt-1',
      invocationId,
      capabilities: defaultProviderCapabilities('codex-app-server'),
    })
    const scope1: FencedWriterScope = { ...identity, attempt: 1 }

    return {
      kubeFixture,
      s3Fixture,
      controller,
      bridge,
      invokeReconcile,
      identity,
      scope1,
      opened,
      runUid,
      specHash,
      invocationId,
      workspaceUid,
      jobName,
    }
  }

  it('recovers evicted Attempt 1 into fenced Attempt 2 via PostgreSQL checkpoint + verified S3 readback and rejects stale Attempt 1 writes', async () => {
    const env = await setupStandaloneRun('bridge-recovery-ok')
    const checkpointBody = Buffer.from(JSON.stringify({ sessionId: 'thread-1', step: 1 }), 'utf8')
    const artifactKey = `agentruns/${ACCEPTANCE_NAMESPACE}/bridge-recovery-ok/${env.runUid}/checkpoints/turn-1.json`
    env.s3Fixture.objects.set(artifactKey, checkpointBody)

    const resultRef = fromVerifiedArtifactReceipt(
      {
        key: artifactKey,
        sha256: computeBytesSha256(checkpointBody),
        bytes: checkpointBody.byteLength,
        verifiedReadback: true,
      },
      { contentType: 'application/json' },
    )
    const opId = makeLogicalOperationId('run', env.runUid, 'turn', '1')
    const inputDigest = computeCanonicalInputDigest({ turn: 1 })
    const reserved = await store.reserveOperation({
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      operationId: opId,
      inputDigest,
      kind: 'provider_turn',
      effectClass: 'read_only',
      resumable: true,
    })
    const started = await store.startOperation({
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      operationId: opId,
      inputDigest,
      expectedVersion: reserved.operation.version,
    })
    await store.completeOperation({
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      operationId: opId,
      inputDigest,
      expectedVersion: started.version,
      resultRef,
    })
    await store.saveCheckpoint({
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      expectedVersion: env.opened.checkpoint.version,
      turn: {
        status: 'completed',
        turnIndex: 1,
        completedTurns: 1,
        stateRef: resultRef,
      },
    })

    // Simulate Pod eviction (DisruptionTarget) -> Job Failed -> controller defers to RecoveryPending.
    env.kubeFixture.seed({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: `${env.jobName}-pod1`,
        namespace: ACCEPTANCE_NAMESPACE,
        labels: { 'job-name': env.jobName },
        ownerReferences: [
          {
            kind: 'Job',
            name: env.jobName,
            uid: String(readNested(env.kubeFixture.getObject('job', env.jobName), ['metadata', 'uid'])),
          },
        ],
      },
      status: {
        phase: 'Failed',
        conditions: [{ type: 'DisruptionTarget', status: 'True', reason: 'EvictionByEvictionAPI' }],
      },
    })
    env.kubeFixture.updateObject('job', env.jobName, (job) => {
      job.status = {
        failed: 1,
        conditions: [{ type: 'Failed', status: 'True', reason: 'PodFailurePolicy' }],
      }
    })
    await env.kubeFixture.reconcileRun(env.controller, 'bridge-recovery-ok')

    // Restate reconcile inspects PostgreSQL checkpoint, verifies S3 SHA-256 over HTTP, fences attempt 1 -> 2,
    // and writes status.runtimeRef.recovery for attempt 2!
    const recoveryDecision = await env.invokeReconcile()
    expect(recoveryDecision).toEqual({ outcome: 'wait', delayMs: 1000 })

    // Verify PostgreSQL fenced Attempt 1 out (stale Attempt 1 write now fails with StaleAttemptError).
    const postFenceCp = await store.getCheckpoint(env.runUid)
    expect(postFenceCp?.currentAttempt).toBe(2)
    await expect(
      store.saveCheckpoint({
        scope: env.scope1,
        attemptOwnerId: 'attempt-1',
        expectedVersion: postFenceCp!.version,
        turn: { turnIndex: 2, completedTurns: 2 },
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)

    // Controller launches Attempt 2 Job bound to same PVC + verified checkpoint, Restate unsuspends it once,
    // and completion settles the AgentRun as Succeeded.
    await env.kubeFixture.reconcileRun(env.controller, 'bridge-recovery-ok')
    const job2Name = 'bridge-recovery-ok-job-a2'
    const job2 = env.kubeFixture.getObject('job', job2Name)!
    expect(readNested(job2, ['metadata', 'annotations', ATTEMPT_GENERATION])).toBe('2')
    expect(readNested(job2, ['metadata', 'annotations', WORKSPACE_UID])).toBe(env.workspaceUid)
    expect(readNested(job2, ['spec', 'suspend'])).toBe(true)

    expect(await env.invokeReconcile()).toEqual({ outcome: 'wait', delayMs: 5000 })
    expect(readNested(env.kubeFixture.getObject('job', job2Name), ['spec', 'suspend'])).toBe(false)

    env.kubeFixture.updateObject('job', job2Name, (job) => {
      job.status = {
        succeeded: 1,
        conditions: [{ type: 'Complete', status: 'True' }],
        completionTime: '2026-12-13T22:55:00.000Z',
      }
    })
    await env.kubeFixture.reconcileRun(env.controller, 'bridge-recovery-ok')
    expect(await env.invokeReconcile()).toEqual({ outcome: 'completed', phase: 'Succeeded' })
    expect(env.kubeFixture.effects.pvcCreates).toBe(1)
    expect(env.kubeFixture.effects.jobCreates).toBe(2)
  })

  it('pauses honestly in NeedsReconciliation (CheckpointBodyMissing) when S3 checkpoint bytes are corrupted or missing', async () => {
    const env = await setupStandaloneRun('bridge-body-corrupt')
    const checkpointBody = Buffer.from(JSON.stringify({ sessionId: 'thread-2' }), 'utf8')
    const artifactKey = `agentruns/${ACCEPTANCE_NAMESPACE}/bridge-body-corrupt/${env.runUid}/checkpoints/turn-1.json`
    env.s3Fixture.objects.set(artifactKey, checkpointBody)

    const resultRef = fromVerifiedArtifactReceipt(
      {
        key: artifactKey,
        sha256: computeBytesSha256(checkpointBody),
        bytes: checkpointBody.byteLength,
        verifiedReadback: true,
      },
      { contentType: 'application/json' },
    )
    await store.saveCheckpoint({
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      expectedVersion: env.opened.checkpoint.version,
      turn: {
        status: 'completed',
        turnIndex: 1,
        completedTurns: 1,
        stateRef: resultRef,
      },
    })

    // Corrupt S3 body readback before Attempt 1 is evicted.
    env.s3Fixture.corruptNextReadOnce()
    env.kubeFixture.seed({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: `${env.jobName}-pod1`,
        namespace: ACCEPTANCE_NAMESPACE,
        labels: { 'job-name': env.jobName },
        ownerReferences: [
          {
            kind: 'Job',
            name: env.jobName,
            uid: String(readNested(env.kubeFixture.getObject('job', env.jobName), ['metadata', 'uid'])),
          },
        ],
      },
      status: {
        phase: 'Failed',
        conditions: [{ type: 'DisruptionTarget', status: 'True', reason: 'EvictionByEvictionAPI' }],
      },
    })
    env.kubeFixture.updateObject('job', env.jobName, (job) => {
      job.status = {
        failed: 1,
        conditions: [{ type: 'Failed', status: 'True', reason: 'PodFailurePolicy' }],
      }
    })
    await env.kubeFixture.reconcileRun(env.controller, 'bridge-body-corrupt')

    const decision = await env.invokeReconcile()
    expect(decision).toEqual({ outcome: 'needs_reconciliation', reason: 'CheckpointBodyMissing' })
    const paused = env.kubeFixture.getObject('agentrun', 'bridge-body-corrupt')!
    expect(readNested(paused, ['status', 'phase'])).toBe('NeedsReconciliation')
    expect(readNested(paused, ['status', 'reason'])).toBe('CheckpointBodyMissing')
    expect(env.kubeFixture.effects.jobCreates).toBe(1)
  })

  it('pauses honestly in NeedsReconciliation (UnknownWriteOutcome) for an unconfirmed non-idempotent write and reconciles cleanly', async () => {
    const env = await setupStandaloneRun('bridge-unknown-write')
    const opId = makeLogicalOperationId('run', env.runUid, 'tool', 'create-issue-1')
    const inputDigest = computeCanonicalInputDigest({ repo: 'proompteng/lab', title: 'durable test' })

    const reserved = await reserveWriteOperation(store, {
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      operationId: opId,
      inputDigest,
      kind: 'tool_call',
      effectClass: 'non_idempotent_write',
      resumable: true,
    })
    const started = await store.startOperation({
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      operationId: opId,
      inputDigest,
      expectedVersion: reserved.operation.version,
    })

    // Evict Attempt 1 while non-idempotent write is still in_flight!
    env.kubeFixture.seed({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: `${env.jobName}-pod1`,
        namespace: ACCEPTANCE_NAMESPACE,
        labels: { 'job-name': env.jobName },
        ownerReferences: [
          {
            kind: 'Job',
            name: env.jobName,
            uid: String(readNested(env.kubeFixture.getObject('job', env.jobName), ['metadata', 'uid'])),
          },
        ],
      },
      status: {
        phase: 'Failed',
        conditions: [{ type: 'DisruptionTarget', status: 'True', reason: 'EvictionByEvictionAPI' }],
      },
    })
    env.kubeFixture.updateObject('job', env.jobName, (job) => {
      job.status = {
        failed: 1,
        conditions: [{ type: 'Failed', status: 'True', reason: 'PodFailurePolicy' }],
      }
    })
    await env.kubeFixture.reconcileRun(env.controller, 'bridge-unknown-write')

    // Bridge MUST refuse blind retry and pause in NeedsReconciliation (UnknownWriteOutcome).
    const decision = await env.invokeReconcile()
    expect(decision).toEqual({ outcome: 'needs_reconciliation', reason: 'UnknownWriteOutcome' })
    expect(env.kubeFixture.effects.jobCreates).toBe(1)

    // Explicit reconciliation resolves the indeterminate operation without allocating a new operationId.
    const reconciled = await reconcileIndeterminateWrite(store, {
      scope: env.scope1,
      attemptOwnerId: 'attempt-1',
      operationId: opId,
      inputDigest,
      expectedVersion: started.version,
      resolution: {
        outcome: 'confirmed_not_applied',
        retryable: true,
        errorCode: 'ProcessEvictedBeforeCommit',
        errorSummary: 'Verified downstream resource was never created',
      },
    })
    expect(reconciled.operation.operationId).toBe(opId)
    expect(reconciled.operation.status).toBe('failed')
    expect(reconciled.operation.outcomeCertainty).toBe('confirmed_not_applied')
    expect(reconciled.operation.retryable).toBe(true)
    expect(asRecord(reconciled.operation)).toBeTruthy()
  })
})
