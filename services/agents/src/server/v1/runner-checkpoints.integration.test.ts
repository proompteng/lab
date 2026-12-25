import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Turn } from '@proompteng/codex'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { runAgyCliAdapter } from '../../runner/agy-cli'
import { resolveAgyCliHome } from '../../runner/agy-session-recovery'
import { createHttpSessionCheckpointStore, resolveRunnerRecoveryOptions } from '../../runner/checkpoint-transport'
import { runCodexAppServerAdapter, type CodexAppServerRunnerClient } from '../../runner/codex-app-server'
import {
  AGY_CLI_RECOVERY_CAPABILITIES,
  DurableSessionRecoveryError,
  EMPTY_STEERING_RECOVERY_STATE,
  SESSION_CHECKPOINT_SCHEMA_VERSION,
  type SessionCheckpoint,
} from '../../runner/session-recovery'
import { STEERING_AUDIENCE } from '../../steering/schema'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { createKyselyDb, type Db } from '../db'
import { createCheckpointRecoveryBridge } from '../durable-agent-run/checkpoint-recovery-bridge'
import { createDurableCheckpointStore } from '../durable-agent-run/checkpoints'
import {
  ATTEMPT_GENERATION,
  DISPATCHED_BY,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from '../durable-agent-run/launch'
import { reconcileExecution } from '../durable-agent-run/reconcile'
import { runWorkspaceClaimName } from '../durable-agent-run/workspace'
import { up as upDurableCheckpoints } from '../migrations/20261213_agents_durable_execution_checkpoints'
import { createRunnerCheckpointHandlers } from './runner-checkpoints'
import { createRunnerListenerHandler } from './steering'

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

const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

const createInMemoryS3 = () => {
  const objects = new Map<string, Uint8Array>()
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const key = decodeURIComponent(reqUrl.pathname.replace(/^\/+/, ''))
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

const tempDirs: string[] = []
const makeTempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe.skipIf(!url)(
  'End-to-end durable runner checkpointing & recovery over PostgreSQL + S3 + Restate reconcile',
  () => {
    const schema = `agents_runner_cp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    let db: Db
    const isolatedEnvKeys = [
      'CODEX_SYSTEM_PROMPT_PATH',
      'CODEX_SYSTEM_PROMPT_EXPECTED_HASH',
      'CODEX_SYSTEM_PROMPT_REQUIRED',
      'AGENTS_STEERING_RUNNER_URL',
      'AGENTS_STEERING_TOKEN_PATH',
      'AGENTS_DURABLE_WORKSPACE',
      'AGENTS_DURABLE_WORKSPACE_UID',
      'AGENTS_DURABLE_ATTEMPT_GENERATION',
    ] as const
    const savedEnv = Object.fromEntries(isolatedEnvKeys.map((key) => [key, process.env[key]]))

    beforeEach(() => {
      for (const key of isolatedEnvKeys) delete process.env[key]
    })

    beforeAll(async () => {
      const parsed = new URL(url!)
      parsed.searchParams.set('options', `-c search_path=${schema}`)
      const adminDb = createKyselyDb(url!)
      await sql.raw(`CREATE SCHEMA "${schema}"`).execute(adminDb)
      await adminDb.destroy()
      db = createKyselyDb(parsed.href)
      await upDurableCheckpoints(db)
    })

    afterEach(async () => {
      for (const key of isolatedEnvKeys) {
        const value = savedEnv[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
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

    const createHarness = (runName: string, agentName: string) => {
      const runUid = crypto.randomUUID()
      const workspaceUid = `pvc-${crypto.randomUUID().slice(0, 12)}`
      const invocationId = `inv-${crypto.randomUUID().slice(0, 12)}`
      const s3 = createInMemoryS3()
      const env: NodeJS.ProcessEnv = {
        AGENTS_ARTIFACTS_ENDPOINT: 'http://s3.local',
        AGENTS_ARTIFACTS_ACCESS_KEY_ID: 'key',
        AGENTS_ARTIFACTS_SECRET_ACCESS_KEY: 'secret',
        AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
        AGENTS_CONTROLLER_NAMESPACES: 'agents',
      }

      const baseRun = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: { name: runName, namespace: 'agents', uid: runUid, resourceVersion: '10' },
        spec: {
          agentRef: { name: agentName },
          runtime: { type: 'job', config: { execution: 'restate', maxRecoveryAttempts: 2 } },
        },
      }
      const specHash = hashAgentRunImmutableSpec(baseRun)

      let activeAttempt = 1
      let podEvicted = false
      let runObj: Record<string, unknown> = {
        ...baseRun,
        status: {
          phase: 'Running',
          specHash,
          runtimeRef: {
            type: 'job',
            namespace: 'agents',
            name: `${runName}-job`,
            uid: `job-uid-1`,
            workspaceUid,
            attemptGeneration: 1,
            restateInvocationId: invocationId,
            operationId: `run:${runUid}:execute`,
            inputDigest: specHash,
          },
        },
      }

      const jobNameFor = (attempt: number) => (attempt === 1 ? `${runName}-job` : `${runName}-job-a${attempt}`)
      const jobObjFor = (attempt: number) => ({
        metadata: {
          name: jobNameFor(attempt),
          namespace: 'agents',
          uid: `job-uid-${attempt}`,
          resourceVersion: String(20 + attempt),
          labels: { 'agents.proompteng.ai/agent-run': runName, 'agents.proompteng.ai/run-uid': runUid },
          annotations: {
            [WORKSPACE_UID]: workspaceUid,
            [ATTEMPT_GENERATION]: String(attempt),
            [RESTATE_INVOCATION]: invocationId,
            [DISPATCHED_BY]: invocationId,
            'agents.proompteng.ai/spec-hash': specHash,
          },
          ownerReferences: [
            { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: runName, uid: runUid },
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
        status: podEvicted
          ? {
              failed: 1,
              conditions: [
                { type: 'Failed', status: 'True', reason: 'PodFailurePolicy', message: 'Pod DisruptionTarget evicted' },
              ],
            }
          : { active: 1 },
      })

      const podObjFor = (attempt: number) => ({
        metadata: {
          name: `${jobNameFor(attempt)}-pod`,
          namespace: 'agents',
          uid: `pod-uid-${attempt}`,
          labels: { 'job-name': jobNameFor(attempt), 'agents.proompteng.ai/run-uid': runUid },
          ownerReferences: [
            { apiVersion: 'batch/v1', kind: 'Job', name: jobNameFor(attempt), uid: `job-uid-${attempt}` },
          ],
        },
        spec: {
          serviceAccountName: agentName,
          containers: [
            {
              name: 'agent-runner',
              env: [
                { name: DURABLE_WORKSPACE_UID_ENV, value: workspaceUid },
                { name: DURABLE_ATTEMPT_GENERATION_ENV, value: String(attempt) },
              ],
            },
          ],
        },
        status: podEvicted
          ? {
              phase: 'Failed',
              reason: 'Evicted',
              message: 'Node drained under memory pressure',
              conditions: [{ type: 'DisruptionTarget', status: 'True', reason: 'EvictionByEvictionAPI' }],
            }
          : { phase: 'Running' },
      })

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
          if (kind.includes('agentrun')) return runObj
          if (kind === 'job') return jobObjFor(activeAttempt)
          if (kind === 'pod') {
            const match = /-a(\d+)-pod$/.exec(name)
            return podObjFor(match ? Number(match[1]) : 1)
          }
          if (kind.includes('persistentvolumeclaim')) {
            return {
              apiVersion: 'v1',
              kind: 'PersistentVolumeClaim',
              metadata: {
                name: runWorkspaceClaimName(runUid),
                namespace: 'agents',
                uid: workspaceUid,
                labels: {
                  'agents.proompteng.ai/agent-run': runName,
                  'agents.proompteng.ai/run-uid': runUid,
                  'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
                },
                annotations: {
                  'pv.kubernetes.io/bound-by-controller': 'yes',
                  'pv.kubernetes.io/bind-completed': 'yes',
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
              },
              spec: {
                accessModes: ['ReadWriteOncePod'],
                storageClassName: 'rook-ceph-block',
                volumeMode: 'Filesystem',
                volumeName: `pv-${workspaceUid}`,
                resources: { requests: { storage: '16Gi' } },
              },
              status: {
                phase: 'Bound',
                accessModes: ['ReadWriteOncePod'],
                capacity: { storage: '16Gi' },
              },
            }
          }
          return null
        },
        list: async () => ({ items: [podObjFor(activeAttempt)] }),
        logs: async () => '',
        patch: async (kind: string, _name: string, _ns: string, body: Record<string, unknown>) => {
          if (kind === 'job') {
            const job = jobObjFor(activeAttempt)
            if (body.spec && typeof body.spec === 'object') {
              Object.assign(job.spec, body.spec)
            }
            return job
          }
          runObj = { ...runObj, status: body.status }
          return runObj
        },
        applyStatus: async (manifest: Record<string, unknown>) => {
          runObj = { ...runObj, status: manifest.status }
          return runObj
        },
      }

      const review = async (token: string, audience?: string) => {
        const match = /^pod-jwt-a(\d+)$/.exec(token)
        const attempt = match ? Number(match[1]) : 0
        return {
          authenticated: attempt >= 1,
          username: `system:serviceaccount:agents:${agentName}`,
          groups: ['system:serviceaccounts:agents'],
          audiences: audience ? [audience] : [STEERING_AUDIENCE],
          extra: {
            'authentication.kubernetes.io/pod-name': [`${jobNameFor(attempt)}-pod`],
            'authentication.kubernetes.io/pod-uid': [`pod-uid-${attempt}`],
          },
          error: null,
        }
      }

      const pgStore = createDurableCheckpointStore(db, { runMigrations: false })
      const checkpointBridge = createCheckpointRecoveryBridge({
        store: pgStore,
        kube,
        env,
        fetch: s3.fetch,
      })
      const handlers = createRunnerCheckpointHandlers({
        kube,
        review,
        checkpointStore: pgStore,
        env,
        fetch: s3.fetch,
        namespaces: ['agents'],
      })
      const listener = createRunnerListenerHandler({
        steering: () => {
          throw new Error('steering unused')
        },
        artifacts: () => {
          throw new Error('artifacts unused')
        },
        checkpoints: () => handlers,
      })
      const clientFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init)
        return listener(req)
      }) as typeof fetch

      return {
        runUid,
        workspaceUid,
        invocationId,
        specHash,
        s3,
        pgStore,
        checkpointBridge,
        kube,
        clientFetch,
        getRun: () => runObj,
        evictAttempt: () => {
          podEvicted = true
        },
        activateAttempt: (nextAttempt: number) => {
          activeAttempt = nextAttempt
          podEvicted = false
          const status = runObj.status as Record<string, unknown>
          const ref = status.runtimeRef as Record<string, unknown>
          runObj = {
            ...runObj,
            status: {
              ...status,
              phase: 'Running',
              runtimeRef: {
                ...ref,
                name: jobNameFor(nextAttempt),
                uid: `job-uid-${nextAttempt}`,
                attemptGeneration: nextAttempt,
                recovery: null,
              },
            },
          }
        },
      }
    }

    it('recovers AGY Attempt 1 eviction through PostgreSQL checkpoints + SigV4 S3 readback -> Attempt 2 fenced resume and rejects stale Attempt 1 writes', async () => {
      const dir = await makeTempDir('agents-e2e-agy-durable-')
      const h = createHarness('agy-e2e-recover', 'agy-ultra')
      const cwd = join(dir, 'workspace')
      const home1 = join(dir, 'home-1')
      const home2 = join(dir, 'home-2')
      await mkdir(cwd, { recursive: true })
      await mkdir(join(resolveAgyCliHome(home1)), { recursive: true })
      await mkdir(join(resolveAgyCliHome(home2)), { recursive: true })
      await writeFile(
        join(resolveAgyCliHome(home2), 'antigravity-oauth-token'),
        '{"token":{"refresh_token":"pod-2-seed"}}',
      )

      const token1Path = join(dir, 'token-a1')
      const token2Path = join(dir, 'token-a2')
      await writeFile(token1Path, 'pod-jwt-a1')
      await writeFile(token2Path, 'pod-jwt-a2')

      const envAttempt1 = {
        AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
        AGENTS_STEERING_TOKEN_PATH: token1Path,
        AGENT_RUN_NAME: 'agy-e2e-recover',
        AGENT_RUN_NAMESPACE: 'agents',
        AGENT_RUN_UID: h.runUid,
        AGENTS_DURABLE_WORKSPACE_UID: h.workspaceUid,
        AGENTS_DURABLE_ATTEMPT_GENERATION: '1',
        AGENTS_DURABLE_OPERATION_ID: `run:${h.runUid}:execute`,
      }

      // Attempt 1 commits an idle checkpoint with native AGY state blob + workspace progress, then gets evicted.
      const store1 = createHttpSessionCheckpointStore(envAttempt1, { fetch: h.clientFetch })!
      const fence1 = { agentRunUid: h.runUid, workspaceUid: h.workspaceUid, attemptGeneration: 1 }
      const convId = 'agy-conv-e2e-1'
      const transcriptBody = `${[
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' }),
      ].join('\n')}\n`
      const statePayload = JSON.stringify({
        format: 'agents.proompteng.ai/agy-session-state/v1',
        conversationId: convId,
        files: [
          {
            relPath: `conversations/${convId}.db`,
            sha256: sha256(Buffer.from('SQLite format 3\0attempt1')),
            bytes: Buffer.from('SQLite format 3\0attempt1').byteLength,
            contentBase64: Buffer.from('SQLite format 3\0attempt1').toString('base64'),
          },
          {
            relPath: `brain/${convId}/.system_generated/logs/transcript.jsonl`,
            sha256: sha256(transcriptBody),
            bytes: Buffer.byteLength(transcriptBody),
            contentBase64: Buffer.from(transcriptBody).toString('base64'),
          },
        ],
      })
      const stateRef = await store1.putStateBlob!({
        fence: fence1,
        provider: 'agy-cli',
        conversationId: convId,
        operationId: 'turn-1',
        body: new TextEncoder().encode(statePayload),
        contentType: 'application/json',
      })
      const cp1: SessionCheckpoint = {
        schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
        provider: 'agy-cli',
        fence: fence1,
        conversationId: convId,
        status: 'idle',
        stateRef,
        turns: [
          {
            operationId: 'turn-1',
            inputDigest: sha256('turn-1-input'),
            turnId: 'turn-1',
            turnSequence: 1,
            status: 'completed',
            toolCalls: [],
          },
        ],
        steering: EMPTY_STEERING_RECOVERY_STATE,
        pendingApprovals: [],
        capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
        updatedAt: new Date().toISOString(),
      }
      const saved1 = await store1.save(cp1, { expectedRevision: null })
      expect(saved1.revision).toBe('2')

      // Pod 1 evicted -> reconcileExecution verifies stop proof + S3 readback + fences Attempt 2 in PostgreSQL!
      h.evictAttempt()
      const outcome = await reconcileExecution(
        h.kube,
        ['agents'],
        { namespace: 'agents', name: 'agy-e2e-recover', uid: h.runUid },
        h.invocationId,
        { checkpointStore: h.checkpointBridge },
      )
      expect(outcome).toBe(1000)
      const pendingRecovery = ((h.getRun().status as Record<string, unknown>).runtimeRef as Record<string, unknown>)
        .recovery as Record<string, unknown>
      expect(pendingRecovery).toMatchObject({
        fromAttemptGeneration: 1,
        targetAttemptGeneration: 2,
        workspaceUid: h.workspaceUid,
      })

      // Attempt 2 becomes active in cluster.
      h.activateAttempt(2)

      // Stale Attempt 1 writer MUST be rejected with 409 stale_writer_fence.
      const staleErr = await store1.save(cp1, { expectedRevision: saved1.revision }).catch((error: unknown) => error)
      expect(staleErr).toBeInstanceOf(DurableSessionRecoveryError)
      expect((staleErr as DurableSessionRecoveryError).code).toBe('stale_writer_fence')

      // Attempt 2 runs real runAgyCliAdapter wired through resolveRunnerRecoveryOptions -> restores native state -> resumes via --resume -> completes!
      const fakeAgyPath = join(dir, 'fake-agy')
      const runPath = join(dir, 'run.json')
      const resultPath = join(dir, 'result.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const argsLogPath = join(dir, 'args.json')
      await writeFile(runPath, JSON.stringify({ prompt: 'Continue after eviction' }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dbRestored = existsSync(join(process.env.HOME, '.gemini/antigravity-cli/conversations/${convId}.db'))
writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify({ args: process.argv.slice(2), dbRestored }))
console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: 'Attempt 2 resumed cleanly' } }))
`,
        { mode: 0o700 },
      )
      await chmod(fakeAgyPath, 0o700)

      const envAttempt2 = {
        ...envAttempt1,
        AGENTS_STEERING_TOKEN_PATH: token2Path,
        AGENTS_DURABLE_ATTEMPT_GENERATION: '2',
        AGENTS_DURABLE_OPERATION_ID: 'turn-2',
      }
      const recovery2 = resolveRunnerRecoveryOptions(envAttempt2, { fetch: h.clientFetch })!
      expect(recovery2.fence?.attemptGeneration).toBe(2)

      const code = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { resultPath, statusPath, logPath },
        },
        { binaryPath: fakeAgyPath, cwd, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
        {
          recovery: recovery2,
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: home2 },
        },
      )
      expect(code).toBe(0)
      const captured = JSON.parse(await readFile(argsLogPath, 'utf8'))
      expect(captured.dbRestored).toBe(true)
      expect(captured.args.slice(-2)).toEqual(['--resume', convId])
      // Pod 2's own OAuth seed remained untouched.
      expect(await readFile(join(resolveAgyCliHome(home2), 'antigravity-oauth-token'), 'utf8')).toContain('pod-2-seed')
      // PostgreSQL checkpoint finalized to succeeded at attempt 2.
      const pgFinal = await h.pgStore.getCheckpoint(h.runUid)
      expect(pgFinal?.status).toBe('succeeded')
      expect(pgFinal?.currentAttempt).toBe(2)
    })

    it('refuses blind retry on mid-turn eviction (NeedsReconciliation) and corrupted S3 checkpoint body (CheckpointBodyMissing), while allowing pre-turn workspace-ready Codex recovery', async () => {
      const dir = await makeTempDir('agents-e2e-codex-durable-')

      // 1. Codex pre-turn workspace-ready checkpoint survives eviction before Turn 1 and completes on Attempt 2.
      const hPre = createHarness('codex-e2e-preturn', 'codex-agent')
      const token1Path = join(dir, 'codex-t1')
      const token2Path = join(dir, 'codex-t2')
      await writeFile(token1Path, 'pod-jwt-a1')
      await writeFile(token2Path, 'pod-jwt-a2')
      const cwd = join(dir, 'codex-ws')
      await mkdir(cwd, { recursive: true })
      const runPath = join(dir, 'run.json')
      await writeFile(runPath, JSON.stringify({ prompt: 'Pre-turn eviction test' }))

      const envPre1 = {
        AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
        AGENTS_STEERING_TOKEN_PATH: token1Path,
        AGENT_RUN_NAME: 'codex-e2e-preturn',
        AGENT_RUN_NAMESPACE: 'agents',
        AGENT_RUN_UID: hPre.runUid,
        AGENTS_DURABLE_WORKSPACE_UID: hPre.workspaceUid,
        AGENTS_DURABLE_ATTEMPT_GENERATION: '1',
        AGENTS_DURABLE_OPERATION_ID: `run:${hPre.runUid}:execute`,
      }

      // Attempt 1 crashes right after workspace-ready checkpoint (simulated by createClient throwing after prepareCodexCwdEffect).
      const preRec1 = resolveRunnerRecoveryOptions(envPre1, { fetch: hPre.clientFetch })!
      await expect(
        runCodexAppServerAdapter(
          { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { statusPath: join(dir, 's1.json') } },
          { cwd, prompt: 'Pre-turn eviction test' },
          {
            recovery: preRec1,
            createClient: () => {
              throw new Error('pod evicted before app-server ready')
            },
            uploadArtifacts: async (artifacts) => artifacts,
          },
        ),
      ).rejects.toThrow()

      // Checkpoint is in PG + S3 at status 'idle' -> eviction recovery authorizes Attempt 2!
      hPre.evictAttempt()
      const preOutcome = await reconcileExecution(
        hPre.kube,
        ['agents'],
        { namespace: 'agents', name: 'codex-e2e-preturn', uid: hPre.runUid },
        hPre.invocationId,
        { checkpointStore: hPre.checkpointBridge },
      )
      expect(preOutcome).toBe(1000)
      expect(
        ((hPre.getRun().status as Record<string, unknown>).runtimeRef as Record<string, unknown>).recovery,
      ).toMatchObject({
        targetAttemptGeneration: 2,
      })

      // Attempt 2 completes cleanly!
      hPre.activateAttempt(2)
      const preRec2 = resolveRunnerRecoveryOptions(
        { ...envPre1, AGENTS_STEERING_TOKEN_PATH: token2Path, AGENTS_DURABLE_ATTEMPT_GENERATION: '2' },
        { fetch: hPre.clientFetch },
      )!
      const mockClient: CodexAppServerRunnerClient = {
        runTurnStream: async () => ({
          threadId: 'codex-thread-2',
          turnId: 'codex-turn-1',
          stream: (async function* () {
            yield { type: 'message' as const, delta: 'Codex Attempt 2 finished cleanly' }
            return { id: 'codex-turn-1', status: 'completed', items: [] } as unknown as Turn
          })(),
        }),
      }
      const exitCode = await runCodexAppServerAdapter(
        {
          provider: 'codex',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath: join(dir, 's2.json'), resultPath: join(dir, 'r2.json') },
        },
        { cwd, prompt: 'Pre-turn eviction test' },
        {
          recovery: preRec2,
          createClient: () => mockClient,
          uploadArtifacts: async (artifacts) => artifacts,
        },
      )
      expect(exitCode).toBe(0)
      expect((await hPre.pgStore.getCheckpoint(hPre.runUid))?.status).toBe('succeeded')

      // 2. Mid-turn eviction (status: 'running' saved) -> NeedsReconciliation (InterruptedTurnNeedsReconciliation)!
      const hMid = createHarness('agy-e2e-midturn', 'agy-ultra')
      const storeMid = createHttpSessionCheckpointStore(
        {
          ...envPre1,
          AGENT_RUN_NAME: 'agy-e2e-midturn',
          AGENT_RUN_UID: hMid.runUid,
          AGENTS_DURABLE_WORKSPACE_UID: hMid.workspaceUid,
        },
        { fetch: hMid.clientFetch },
      )!
      await storeMid.save(
        {
          schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
          provider: 'agy-cli',
          fence: { agentRunUid: hMid.runUid, workspaceUid: hMid.workspaceUid, attemptGeneration: 1 },
          conversationId: 'conv-midturn',
          status: 'running',
          currentOperation: { agentRunUid: hMid.runUid, operationId: 'turn-1', inputDigest: sha256('mid') },
          turns: [
            {
              operationId: 'turn-1',
              inputDigest: sha256('mid'),
              turnSequence: 1,
              status: 'in_progress',
              toolCalls: [],
            },
          ],
          steering: EMPTY_STEERING_RECOVERY_STATE,
          pendingApprovals: [],
          capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
          updatedAt: new Date().toISOString(),
        },
        { expectedRevision: null },
      )
      hMid.evictAttempt()
      const midOutcome = await reconcileExecution(
        hMid.kube,
        ['agents'],
        { namespace: 'agents', name: 'agy-e2e-midturn', uid: hMid.runUid },
        hMid.invocationId,
        { checkpointStore: hMid.checkpointBridge },
      )
      expect(midOutcome).toEqual({ kind: 'NeedsReconciliation', reason: 'InterruptedTurnNeedsReconciliation' })
      expect((hMid.getRun().status as Record<string, unknown>).phase).toBe('NeedsReconciliation')

      // 3. Corrupted S3 checkpoint body -> NeedsReconciliation (CheckpointBodyMissing)!
      const hCorrupt = createHarness('agy-e2e-corrupt', 'agy-ultra')
      const storeCorrupt = createHttpSessionCheckpointStore(
        {
          ...envPre1,
          AGENT_RUN_NAME: 'agy-e2e-corrupt',
          AGENT_RUN_UID: hCorrupt.runUid,
          AGENTS_DURABLE_WORKSPACE_UID: hCorrupt.workspaceUid,
        },
        { fetch: hCorrupt.clientFetch },
      )!
      await storeCorrupt.save(
        {
          schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
          provider: 'agy-cli',
          fence: { agentRunUid: hCorrupt.runUid, workspaceUid: hCorrupt.workspaceUid, attemptGeneration: 1 },
          status: 'idle',
          turns: [],
          steering: EMPTY_STEERING_RECOVERY_STATE,
          pendingApprovals: [],
          capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
          updatedAt: new Date().toISOString(),
        },
        { expectedRevision: null },
      )
      // Corrupt every S3 object for this run so SHA-256 readback fails.
      for (const key of hCorrupt.s3.objects.keys()) {
        hCorrupt.s3.objects.set(key, new TextEncoder().encode('tampered-bytes'))
      }
      hCorrupt.evictAttempt()
      const corruptOutcome = await reconcileExecution(
        hCorrupt.kube,
        ['agents'],
        { namespace: 'agents', name: 'agy-e2e-corrupt', uid: hCorrupt.runUid },
        hCorrupt.invocationId,
        { checkpointStore: hCorrupt.checkpointBridge },
      )
      expect(corruptOutcome).toEqual({ kind: 'NeedsReconciliation', reason: 'CheckpointBodyMissing' })
      expect((hCorrupt.getRun().status as Record<string, unknown>).phase).toBe('NeedsReconciliation')
    })
  },
)
