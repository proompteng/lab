import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  exportAgyNativeSessionState,
  resolveAgyCliHome,
  restoreAgyNativeSessionState,
} from '../../runner/agy-session-recovery'
import { createHttpSessionCheckpointStore, resolveRunnerRecoveryOptions } from '../../runner/checkpoint-transport'
import {
  createInMemorySessionCheckpointStore,
  DurableSessionRecoveryError,
  resolveDurableWriterFenceFromEnv,
} from '../../runner/session-recovery'
import { STEERING_AUDIENCE } from '../../steering/schema'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import {
  ATTEMPT_GENERATION,
  DISPATCHED_BY,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from '../durable-agent-run/launch'
import { reconcileExecution } from '../durable-agent-run/reconcile'
import { classifyDurableAttemptFailure } from '../durable-agent-run/reconcile-recovery'
import { runWorkspaceClaimName } from '../durable-agent-run/workspace'
import { createRunnerCheckpointHandlers } from './runner-checkpoints'
import { createRunnerListenerHandler } from './steering'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const makeTempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

const createMockS3Fetch = () => {
  const objects = new Map<string, Uint8Array>()
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
    if (method === 'PUT') {
      const body = init?.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : new Uint8Array(0)
      if (init?.headers && new Headers(init.headers).get('if-none-match') === '*' && objects.has(key)) {
        return new Response(null, { status: 412 })
      }
      objects.set(key, body)
      return new Response(null, { status: 200 })
    }
    if (method === 'GET') {
      const stored = objects.get(key)
      if (!stored) return new Response(null, { status: 404 })
      return new Response(new Uint8Array(stored), {
        status: 200,
        headers: { 'content-length': String(stored.byteLength) },
      })
    }
    return new Response(null, { status: 405 })
  }) as typeof fetch
  return { objects, fetch: fetchMock }
}

describe('durable runner checkpoint transport & recovery wiring', () => {
  it('parses AGENTS_DURABLE_ATTEMPT_GENERATION in resolveDurableWriterFenceFromEnv and opts in only for durable runs', async () => {
    const dir = await makeTempDir('agents-fence-env-')
    const tokenPath = join(dir, 'token')
    await writeFile(tokenPath, 'pod-token-1')

    expect(
      resolveDurableWriterFenceFromEnv({
        AGENT_RUN_UID: 'run-uid-1',
        AGENTS_DURABLE_WORKSPACE_UID: 'ws-uid-1',
        AGENTS_DURABLE_ATTEMPT_GENERATION: '3',
      }),
    ).toEqual({
      agentRunUid: 'run-uid-1',
      workspaceUid: 'ws-uid-1',
      attemptGeneration: 3,
    })

    // Non-durable run (missing AGENTS_DURABLE_WORKSPACE_UID) does not enable HTTP checkpointing.
    expect(
      resolveRunnerRecoveryOptions({
        AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering:8091',
        AGENTS_STEERING_TOKEN_PATH: tokenPath,
        AGENT_RUN_NAME: 'std-run',
        AGENT_RUN_NAMESPACE: 'agents',
        AGENT_RUN_UID: 'run-uid-1',
      }),
    ).toBeUndefined()

    const durable = resolveRunnerRecoveryOptions({
      AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering:8091',
      AGENTS_STEERING_TOKEN_PATH: tokenPath,
      AGENT_RUN_NAME: 'dur-run',
      AGENT_RUN_NAMESPACE: 'agents',
      AGENT_RUN_UID: 'run-uid-1',
      AGENTS_DURABLE_WORKSPACE_UID: 'ws-uid-1',
      AGENTS_DURABLE_ATTEMPT_GENERATION: '2',
      AGENTS_DURABLE_OPERATION_ID: 'run:run-uid-1:execute',
    })
    expect(durable).toBeDefined()
    expect(durable?.fence).toEqual({ agentRunUid: 'run-uid-1', workspaceUid: 'ws-uid-1', attemptGeneration: 2 })
    expect(durable?.operationId).toBe('run:run-uid-1:execute')
  })

  it('compresses large (>16 MiB raw) AGY SQLite WAL archives with gzip and restores them with full SHA-256 verification', async () => {
    const dir = await makeTempDir('agents-agy-gzip-')
    const home1 = join(dir, 'home-1')
    const home2 = join(dir, 'home-2')
    const convId = 'agy-large-wal-1'
    const cliHome1 = resolveAgyCliHome(home1)
    await mkdir(join(cliHome1, 'conversations'), { recursive: true })
    await mkdir(join(cliHome1, 'brain', convId, '.system_generated', 'logs'), { recursive: true })

    const dbBytes = Buffer.concat([Buffer.from('SQLite format 3\0', 'utf8'), Buffer.alloc(4096)])
    // 20 MiB repetitive WAL payload (exceeds 16 MiB uncompressed, compresses to <256 KiB gzip).
    const walBytes = Buffer.from('AGY_WAL_PAGE_0123456789abcdef\n'.repeat(700_000), 'utf8')
    expect(walBytes.byteLength).toBeGreaterThan(16 * 1024 * 1024)
    await writeFile(join(cliHome1, 'conversations', `${convId}.db`), dbBytes)
    await writeFile(join(cliHome1, 'conversations', `${convId}.db-wal`), walBytes)
    await writeFile(
      join(cliHome1, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE' })}\n`,
    )

    const store = createInMemorySessionCheckpointStore()
    const fence = { agentRunUid: 'run-wal', workspaceUid: 'ws-wal', attemptGeneration: 1 }
    const stateRef = await exportAgyNativeSessionState({
      homeDir: home1,
      conversationId: convId,
      fence,
      operationId: 'op-wal',
      checkpointStore: store,
    })
    expect(stateRef).toBeDefined()
    expect(stateRef!.contentType).toBe('application/gzip')
    expect(stateRef!.bytes).toBeLessThan(1024 * 1024)

    const restored = await restoreAgyNativeSessionState({
      homeDir: home2,
      conversationId: convId,
      fence: { ...fence, attemptGeneration: 2 },
      stateRef: stateRef!,
      checkpointStore: store,
    })
    expect(restored.restoredFiles).toEqual(
      expect.arrayContaining([
        `conversations/${convId}.db`,
        `conversations/${convId}.db-wal`,
        `brain/${convId}/.system_generated/logs/transcript.jsonl`,
      ]),
    )
    const restoredWal = await readFile(join(resolveAgyCliHome(home2), 'conversations', `${convId}.db-wal`))
    expect(sha256(restoredWal)).toBe(sha256(walBytes))
  })

  it('enforces writer fencing, run-scoped blob isolation, and browser-origin denial on runner durable HTTP routes', async () => {
    const dir = await makeTempDir('agents-cp-http-')
    const tokenPath = join(dir, 'token')
    await writeFile(tokenPath, 'valid-pod-jwt')

    const s3 = createMockS3Fetch()
    const runUid = '11111111-1111-4111-8111-111111111111'
    const workspaceUid = 'pvc-ws-111'
    let activeAttempt = 1

    const makeRun = () => {
      const base = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: { name: 'dur-http-run', namespace: 'agents', uid: runUid },
        spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job', config: { execution: 'restate' } } },
      }
      return {
        ...base,
        status: {
          phase: 'Running',
          specHash: hashAgentRunImmutableSpec(base),
          runtimeRef: {
            type: 'job',
            namespace: 'agents',
            name: activeAttempt === 1 ? 'dur-http-run-job' : `dur-http-run-job-a${activeAttempt}`,
            uid: `job-uid-${activeAttempt}`,
            workspaceUid,
            attemptGeneration: activeAttempt,
            restateInvocationId: 'inv-1',
          },
        },
      }
    }

    const kube = {
      get: async (kind: string, name: string) => {
        if (kind === 'secret' && name === 'agents-artifacts') {
          return {
            data: {
              AWS_ACCESS_KEY_ID: Buffer.from('key').toString('base64'),
              AWS_SECRET_ACCESS_KEY: Buffer.from('secret').toString('base64'),
            },
          }
        }
        if (kind === 'agentruns.agents.proompteng.ai') return makeRun()
        if (kind === 'job') {
          return {
            metadata: {
              name,
              namespace: 'agents',
              uid: `job-uid-${activeAttempt}`,
              annotations: { [WORKSPACE_UID]: workspaceUid, [ATTEMPT_GENERATION]: String(activeAttempt) },
              ownerReferences: [
                { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: 'dur-http-run', uid: runUid },
              ],
            },
          }
        }
        if (kind === 'pod') {
          return {
            metadata: {
              name,
              namespace: 'agents',
              uid: `pod-uid-${activeAttempt}`,
              ownerReferences: [
                {
                  apiVersion: 'batch/v1',
                  kind: 'Job',
                  name: activeAttempt === 1 ? 'dur-http-run-job' : `dur-http-run-job-a${activeAttempt}`,
                  uid: `job-uid-${activeAttempt}`,
                },
              ],
            },
            spec: {
              serviceAccountName: 'agy-ultra',
              containers: [
                {
                  name: 'agent-runner',
                  env: [
                    { name: DURABLE_WORKSPACE_UID_ENV, value: workspaceUid },
                    { name: DURABLE_ATTEMPT_GENERATION_ENV, value: String(activeAttempt) },
                  ],
                },
              ],
            },
            status: { phase: 'Running' },
          }
        }
        return null
      },
      list: async () => ({ items: [] }),
    }

    const review = async (token: string, audience?: string) => ({
      authenticated: token === 'valid-pod-jwt',
      username: 'system:serviceaccount:agents:agy-ultra',
      groups: ['system:serviceaccounts:agents'],
      audiences: audience ? [audience] : [STEERING_AUDIENCE],
      extra: {
        'authentication.kubernetes.io/pod-name': [`dur-http-run-pod-${activeAttempt}`],
        'authentication.kubernetes.io/pod-uid': [`pod-uid-${activeAttempt}`],
      },
      error: null,
    })

    const env: NodeJS.ProcessEnv = {
      AGENTS_ARTIFACTS_ENDPOINT: 'http://s3.local',
      AGENTS_ARTIFACTS_ACCESS_KEY_ID: 'key',
      AGENTS_ARTIFACTS_SECRET_ACCESS_KEY: 'secret',
      AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
      AGENTS_CONTROLLER_NAMESPACES: 'agents',
    }

    const handlers = createRunnerCheckpointHandlers({
      kube,
      review,
      getDb: () => null,
      env,
      fetch: s3.fetch,
      namespaces: ['agents'],
    })
    const listener = createRunnerListenerHandler({
      steering: () => {
        throw new Error('steering not expected')
      },
      artifacts: () => {
        throw new Error('artifacts not expected')
      },
      checkpoints: () => handlers,
    })

    const clientFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init)
      return listener(request)
    }) as typeof fetch

    const store = createHttpSessionCheckpointStore(
      {
        AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
        AGENTS_STEERING_TOKEN_PATH: tokenPath,
        AGENT_RUN_NAME: 'dur-http-run',
        AGENT_RUN_NAMESPACE: 'agents',
        AGENT_RUN_UID: runUid,
        AGENTS_DURABLE_WORKSPACE_UID: workspaceUid,
        AGENTS_DURABLE_ATTEMPT_GENERATION: '1',
      },
      { fetch: clientFetch },
    )!

    // 1. Blob upload & readback round-trip through fenced HTTP -> S3.
    const body = new TextEncoder().encode('state-archive-payload')
    const ref = await store.putStateBlob!({
      fence: { agentRunUid: runUid, workspaceUid, attemptGeneration: 1 },
      provider: 'agy-cli',
      conversationId: 'conv-1',
      operationId: 'op-1',
      body,
      contentType: 'application/json',
    })
    expect(ref.ref).toMatch(new RegExp(`^agentruns/agents/dur-http-run/${runUid}/durable/state/[a-f0-9]{64}\\.bin$`))
    const fetched = await store.getStateBlob!({
      fence: { agentRunUid: runUid, workspaceUid, attemptGeneration: 1 },
      ref,
    })
    expect(new TextDecoder().decode(fetched!)).toBe('state-archive-payload')

    // 2. Cross-run blob read is rejected with 403.
    await expect(
      store.getStateBlob!({
        fence: { agentRunUid: runUid, workspaceUid, attemptGeneration: 1 },
        ref: { ...ref, ref: 'agentruns/agents/other-run/22222222-2222-4222-8222-222222222222/durable/state/abc.bin' },
      }),
    ).rejects.toThrow(/outside this AgentRun durable scope/i)

    // 3. Stale Attempt 1 write after Attempt 2 becomes active is rejected with 409 stale_writer_fence.
    activeAttempt = 2
    const staleErr = await store.putStateBlob!({
      fence: { agentRunUid: runUid, workspaceUid, attemptGeneration: 1 },
      provider: 'agy-cli',
      conversationId: 'conv-1',
      operationId: 'op-1',
      body,
      contentType: 'application/json',
    }).catch((error: unknown) => error)
    expect(staleErr).toBeInstanceOf(DurableSessionRecoveryError)
    expect((staleErr as DurableSessionRecoveryError).code).toBe('stale_writer_fence')

    // 4. Browser Origin header is rejected with 403.
    const browserResp = await listener(
      new Request(
        `http://agents-runner-steering.agents.svc.cluster.local:8091/v1/agent-runs/dur-http-run/durable/checkpoint?namespace=agents`,
        {
          method: 'GET',
          headers: { origin: 'https://evil.example', authorization: 'Bearer valid-pod-jwt' },
        },
      ),
    )
    expect(browserResp.status).toBe(403)

    // 5. Missing DB fails closed with 503 on checkpoint metadata load.
    await expect(store.load({ agentRunUid: runUid, workspaceUid, attemptGeneration: 2 })).rejects.toThrow(
      /database is unavailable/i,
    )
  })

  it('surfaces runner reconciliationReason honestly as AgentRun NeedsReconciliation without blind retry', async () => {
    const runUid = '33333333-3333-4333-8333-333333333333'
    const workspaceUid = 'pvc-ws-333'
    const jobName = 'ambig-run-job'
    const jobUid = 'job-uid-333'
    const runnerStatusJson = JSON.stringify({
      status: 'failed',
      exitCode: 1,
      provider: 'agy-ultra',
      adapter: 'agy-cli',
      reconciliationReason: 'unresolved_tool_calls',
      error: 'AGY NOT_FOUND (404) recovery refused (unfinished_tool_steps)',
    })

    const baseRun = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: 'ambig-run', namespace: 'agents', uid: runUid, resourceVersion: '10' },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job', config: { execution: 'restate' } } },
    }
    const specHash = hashAgentRunImmutableSpec(baseRun)
    let storedRun: Record<string, unknown> = {
      ...baseRun,
      status: {
        phase: 'Running',
        specHash,
        runtimeRef: {
          type: 'job',
          namespace: 'agents',
          name: jobName,
          uid: jobUid,
          workspaceUid,
          attemptGeneration: 1,
          restateInvocationId: 'inv-333',
        },
      },
    }

    const failedJob = {
      metadata: {
        name: jobName,
        namespace: 'agents',
        uid: jobUid,
        resourceVersion: '20',
        labels: { 'agents.proompteng.ai/agent-run': 'ambig-run', 'agents.proompteng.ai/run-uid': runUid },
        annotations: {
          [WORKSPACE_UID]: workspaceUid,
          [ATTEMPT_GENERATION]: '1',
          [RESTATE_INVOCATION]: 'inv-333',
          [DISPATCHED_BY]: 'inv-333',
          'agents.proompteng.ai/spec-hash': specHash,
        },
        ownerReferences: [
          { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: 'ambig-run', uid: runUid },
        ],
      },
      spec: {
        suspend: false,
        template: {
          spec: {
            volumes: [
              { name: 'durable-checkout', persistentVolumeClaim: { claimName: runWorkspaceClaimName(runUid) } },
            ],
            containers: [
              {
                name: 'agent-runner',
                volumeMounts: [{ name: 'durable-checkout', mountPath: '/workspace/lab', subPath: 'checkout' }],
              },
            ],
          },
        },
      },
      status: {
        failed: 1,
        conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job failed' }],
      },
    }

    const failedPod = {
      metadata: {
        name: 'ambig-run-job-pod1',
        namespace: 'agents',
        uid: 'pod-uid-333',
        labels: { 'job-name': jobName, 'agents.proompteng.ai/run-uid': runUid },
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: jobName, uid: jobUid }],
      },
      status: {
        phase: 'Failed',
        containerStatuses: [
          {
            name: 'agent-runner',
            state: { terminated: { exitCode: 1, reason: 'Error', message: runnerStatusJson } },
          },
        ],
      },
    }

    const kube = {
      get: async (kind: string) => {
        if (kind.includes('agentrun')) return storedRun
        if (kind === 'job') return failedJob
        if (kind.includes('persistentvolumeclaim')) {
          return {
            metadata: {
              name: runWorkspaceClaimName(runUid),
              namespace: 'agents',
              uid: workspaceUid,
              ownerReferences: [
                { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: 'ambig-run', uid: runUid },
              ],
            },
            status: { phase: 'Bound' },
          }
        }
        return null
      },
      list: async () => ({ items: [failedPod] }),
      logs: async () => '',
      patch: async (kind: string, _name: string, _ns: string, body: Record<string, unknown>) => {
        if (kind === 'job') {
          if (body.spec && typeof body.spec === 'object') {
            Object.assign(failedJob.spec, body.spec)
          }
          return failedJob
        }
        storedRun = { ...storedRun, status: body.status }
        return storedRun
      },
      applyStatus: async (manifest: Record<string, unknown>) => {
        storedRun = { ...storedRun, status: manifest.status }
        return storedRun
      },
    }

    const classification = await classifyDurableAttemptFailure(kube, 'agents', jobName, failedJob)
    expect(classification).toMatchObject({
      kind: 'needs_reconciliation',
      reason: 'InterruptedTurnNeedsReconciliation',
    })

    const outcome = await reconcileExecution(
      kube,
      ['agents'],
      { namespace: 'agents', name: 'ambig-run', uid: runUid },
      'inv-333',
    )
    expect(outcome).toEqual({ kind: 'NeedsReconciliation', reason: 'InterruptedTurnNeedsReconciliation' })
    expect((storedRun.status as Record<string, unknown>).phase).toBe('NeedsReconciliation')
    expect((storedRun.status as Record<string, unknown>).reason).toBe('InterruptedTurnNeedsReconciliation')
    expect(((storedRun.status as Record<string, unknown>).runner as Record<string, unknown>).reconciliationReason).toBe(
      'unresolved_tool_calls',
    )
    expect((failedJob.spec as Record<string, unknown>).ttlSecondsAfterFinished).toBeGreaterThan(0)
  })
})
