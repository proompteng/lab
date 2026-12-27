import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { run as runCel, type CelInput } from '@bufbuild/cel'
import type { StreamDelta, Turn } from '@proompteng/codex'
import { SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseAllDocuments } from 'yaml'

import { runAgyCliAdapter } from '../../../runner/agy-cli'
import { runCodexAppServerAdapter, type CodexAppServerRunnerClient } from '../../../runner/codex-app-server'
import type { SteeringTransport } from '../../../runner/steering'
import { RUNNER_ARTIFACT_SHA256_HEADER, runnerArtifactUploadPath } from '../../../runner-artifacts'
import { agentRunSteeringDirectiveSchema, steeringDirectivesSchema, steeringPath } from '../../../steering/schema'
import { readNested } from '../../primitives'
import type { Invocation, Target } from '../../relay/contract'
import { createRelayMcpHandler } from '../../relay/server'
import { createRelayRunsService } from '../../relay/service'
import { verifyRelayToken } from '../../relay/transport'
import { createRunnerArtifactHandlers } from '../../v1/runner-artifacts'
import { createSteeringHandlers } from '../../v1/steering'
import { RESTATE_EXECUTION_INVOKE_PATH, RESTATE_JWT_V1_HEADER, RESTATE_SIGNATURE_SCHEME_HEADER } from '../auth'
import { DURABLE_EXECUTION_RECONCILE_PATH } from '../controller-http'
import {
  ACCEPTANCE_ARTIFACTS_BUCKET,
  ACCEPTANCE_ARTIFACTS_ENDPOINT,
  ACCEPTANCE_NAMESPACE,
  ACCEPTANCE_RESTATE_INGRESS,
  createAcceptanceArtifactStoreFixture,
  createAcceptanceAuthFixture,
  createAcceptanceKubeFixture,
  createAcceptanceRestateFixture,
  generateRelayKeyPair,
  generateRestateKeyPair,
  sha256Hex,
  signRelayWorkloadJwt,
  signRestateAttemptJwt,
  snapshotAndClearRunnerEnv,
} from './harness'

let restoreEnv: (() => void) | null = null

beforeEach(() => {
  restoreEnv = snapshotAndClearRunnerEnv()
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreEnv?.()
  restoreEnv = null
})

const eventually = async (predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}

const makeSteeringTransportForPod = (input: {
  handlers: ReturnType<typeof createSteeringHandlers>
  runName: string
  runUid: string
  token: string
  onAckAfterCommit?: () => Error | null
}): SteeringTransport => ({
  list: async (after) => {
    const response = await input.handlers.get(
      new Request(
        `http://agents.local${steeringPath(input.runName, ACCEPTANCE_NAMESPACE)}&runner=true&after=${after}`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${input.token}`,
            'x-agent-run-uid': input.runUid,
          },
        },
      ),
      input.runName,
    )
    if (!response.ok) throw new Error(`steering list returned HTTP ${response.status}`)
    const payload = (await response.json()) as { directives: unknown }
    return steeringDirectivesSchema.parse(payload.directives)
  },
  ack: async (id, ack) => {
    const response = await input.handlers.ack(
      new Request(`http://agents.local${steeringPath(input.runName, ACCEPTANCE_NAMESPACE, `steering/${id}/ack`)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${input.token}`,
          'content-type': 'application/json',
          'x-agent-run-uid': input.runUid,
        },
        body: JSON.stringify(ack),
      }),
      input.runName,
      id,
    )
    const injected = input.onAckAfterCommit?.()
    if (injected) throw injected
    if (!response.ok) throw new Error(`steering ack returned HTTP ${response.status}`)
    const payload = (await response.json()) as { directive: unknown }
    return agentRunSteeringDirectiveSchema.parse(payload.directive)
  },
})

describe('durable AgentRun acceptance: interrupted steering and revoked authority', () => {
  it('handles mid-turn interrupt, lost terminal ack retry, and fences unconfirmed delivered directives on replacement Pod', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'durable-acceptance-steering-'))
    onTestFinished(() => rm(workDir, { recursive: true, force: true }))

    const kubeFixture = createAcceptanceKubeFixture()
    const authFixture = createAcceptanceAuthFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
      serviceAccountName: 'codex-runner',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'steer-durable-1', agentName: 'codex-agent' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))
    const controller = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controller, 'steer-durable-1')

    const jobUid = String(readNested(kubeFixture.getObject('job', 'steer-durable-1-job'), ['metadata', 'uid']))
    kubeFixture.seedJobPod({
      podName: 'steer-pod-1',
      podUid: 'pod-steer-uid-1',
      jobName: 'steer-durable-1-job',
      jobUid,
      serviceAccountName: 'codex-runner',
      phase: 'Running',
    })
    authFixture.registerOperatorToken('operator-token-1', 'oidc:supervisor')
    authFixture.registerRunnerToken({
      token: 'runner-token-pod-1',
      serviceAccountName: 'codex-runner',
      podName: 'steer-pod-1',
      podUid: 'pod-steer-uid-1',
    })

    const steeringHandlers = createSteeringHandlers({
      kube: kubeFixture.kube,
      review: authFixture.review,
      checkAccess: authFixture.checkAccess,
    })

    const enqueueDirective = async (body: Record<string, unknown>) => {
      const response = await steeringHandlers.steer(
        new Request(`http://agents.local${steeringPath('steer-durable-1', ACCEPTANCE_NAMESPACE, 'steer')}`, {
          method: 'POST',
          headers: { authorization: 'Bearer operator-token-1', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        'steer-durable-1',
      )
      expect(response.status).toBe(201)
      return ((await response.json()) as { directive: { id: string; seq: number; status: string } }).directive
    }

    const inspectQueue = async () => {
      const response = await steeringHandlers.get(
        new Request(`http://agents.local${steeringPath('steer-durable-1', ACCEPTANCE_NAMESPACE)}&snapshot=false`, {
          method: 'GET',
          headers: { authorization: 'Bearer operator-token-1' },
        }),
        'steer-durable-1',
      )
      expect(response.status).toBe(200)
      return (
        (await response.json()) as { directives: Array<{ id: string; seq: number; mode: string; status: string }> }
      ).directives
    }

    // 1) Active codex-app-server runner handles an interrupt directive AND survives a lost terminal ack response.
    const inputPath = join(workDir, 'run.json')
    const statusPath = join(workDir, 'status.json')
    const logPath = join(workDir, 'runner.log')
    await writeFile(inputPath, JSON.stringify({ prompt: 'Initial turn before interrupt' }))

    let releaseFirstTurn: ((status: Turn['status']) => void) | null = null
    const firstTurnDone = new Promise<Turn['status']>((resolve) => {
      releaseFirstTurn = resolve
    })
    const startedPrompts: string[] = []
    let interruptCalls = 0
    let droppedAppliedAckOnce = false

    const client: CodexAppServerRunnerClient = {
      runTurnStream: async (prompt) => {
        const turnIndex = startedPrompts.push(prompt)
        const turnId = `turn-${turnIndex}`
        async function* stream(): AsyncGenerator<StreamDelta, Turn | null, void> {
          if (turnIndex === 1) {
            const status = await firstTurnDone
            return {
              id: turnId,
              clientTurnId: null,
              rootTurnId: null,
              status,
              items: [],
              itemsView: 'full',
              error: null,
              startedAt: 1,
              completedAt: 2,
              durationMs: 1000,
            }
          }
          yield { type: 'message', delta: 'applied corrective steering' }
          return {
            id: turnId,
            clientTurnId: null,
            rootTurnId: null,
            status: 'completed',
            items: [],
            itemsView: 'full',
            error: null,
            startedAt: 1,
            completedAt: 2,
            durationMs: 1000,
          }
        }
        return { stream: stream(), turnId, threadId: 'thread-steer-1' }
      },
      interruptTurn: async () => {
        interruptCalls += 1
        releaseFirstTurn?.('interrupted')
      },
      waitForThreadIdle: async () => ({ lastTurn: null }),
      stopAndWait: async () => undefined,
    }

    const pod1Transport = makeSteeringTransportForPod({
      handlers: steeringHandlers,
      runName: 'steer-durable-1',
      runUid,
      token: 'runner-token-pod-1',
      onAckAfterCommit: () => {
        if (!droppedAppliedAckOnce && startedPrompts.length >= 2) {
          droppedAppliedAckOnce = true
          return new Error('lost HTTP response after applied steering ack committed')
        }
        return null
      },
    })

    const execution = runCodexAppServerAdapter(
      {
        provider: 'codex',
        payloads: { eventFilePath: inputPath },
        artifacts: { statusPath, logPath },
      },
      { cwd: workDir, prompt: 'Initial turn before interrupt' },
      {
        createClient: () => client,
        steeringTransport: pod1Transport,
        steeringPollIntervalMs: 10,
        publishTelemetry: async () => undefined,
      },
    )

    await eventually(() => startedPrompts.length === 1, 'initial codex turn start')
    const interruptDir = await enqueueDirective({ mode: 'interrupt', message: 'Stop and apply safe fix.' })
    const exitCode = await execution
    expect(exitCode).toBe(0)
    expect(interruptCalls).toBe(1)
    expect(startedPrompts).toHaveLength(2)
    expect(startedPrompts[1]).toContain('[SUPERVISOR STEERING #1]: Stop and apply safe fix.')
    const afterInterrupt = await inspectQueue()
    expect(afterInterrupt.find((entry) => entry.id === interruptDir.id)?.status).toBe('applied')

    // 2) Interrupted steering across Pod eviction:
    // Operator enqueues directive #2 (pause) -> Pod #1 applies it;
    // Operator enqueues directive #3 (steer) -> Pod #1 claims 'delivered', then gets evicted before applying!
    const pauseDir = await enqueueDirective({ mode: 'pause' })
    await pod1Transport.ack(pauseDir.id, { status: 'delivered' }, AbortSignal.timeout(2_000))
    await pod1Transport.ack(pauseDir.id, { status: 'applied' }, AbortSignal.timeout(2_000))

    const interruptedDir = await enqueueDirective({ mode: 'steer', message: 'Never replay uncertain delivery' })
    await pod1Transport.ack(interruptedDir.id, { status: 'delivered' }, AbortSignal.timeout(2_000))

    // Evict Pod #1 and launch replacement Pod #2 under the SAME Job UID.
    kubeFixture.simulatePodEvictionAndReplacement({
      jobName: 'steer-durable-1-job',
      jobUid,
      oldPodName: 'steer-pod-1',
      newPodName: 'steer-pod-2',
      newPodUid: 'pod-steer-uid-2',
      serviceAccountName: 'codex-runner',
    })
    authFixture.registerRunnerToken({
      token: 'runner-token-pod-2',
      serviceAccountName: 'codex-runner',
      podName: 'steer-pod-2',
      podUid: 'pod-steer-uid-2',
    })

    // Queue a fresh directive #4 (resume) for Pod #2.
    const resumeDir = await enqueueDirective({ mode: 'resume' })

    // Replacement Pod #2 polls from after=0:
    // - MUST inherit applied 'pause' gate (seq 2)
    // - MUST receive queued 'resume' (seq 4)
    // - MUST NOT receive Pod #1's unconfirmed 'delivered' directive #3 (no blind replay!)
    const pod2Transport = makeSteeringTransportForPod({
      handlers: steeringHandlers,
      runName: 'steer-durable-1',
      runUid,
      token: 'runner-token-pod-2',
    })
    const pod2Visible = await pod2Transport.list(0, AbortSignal.timeout(2_000))
    expect(pod2Visible.map((entry) => entry.id)).toEqual([pauseDir.id, resumeDir.id])
    expect(pod2Visible.some((entry) => entry.id === interruptedDir.id)).toBe(false)

    // If Pod #2 attempts to acknowledge Pod #1's claimed directive #3, the store rejects it with HTTP 409!
    const pod2CrossClaimAck = await steeringHandlers.ack(
      new Request(
        `http://agents.local${steeringPath('steer-durable-1', ACCEPTANCE_NAMESPACE, `steering/${interruptedDir.id}/ack`)}`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer runner-token-pod-2',
            'content-type': 'application/json',
            'x-agent-run-uid': runUid,
          },
          body: JSON.stringify({ status: 'applied' }),
        },
      ),
      'steer-durable-1',
      interruptedDir.id,
    )
    expect(pod2CrossClaimAck.status).toBe(409)

    // Operator inspection visibly surfaces directive #3 stuck in 'delivered' while Pod #2 completes directive #4.
    await pod2Transport.ack(resumeDir.id, { status: 'delivered' }, AbortSignal.timeout(2_000))
    await pod2Transport.ack(resumeDir.id, { status: 'applied' }, AbortSignal.timeout(2_000))
    // Re-acknowledging 'applied' with the same directive ID after a lost response is idempotent (HTTP 200).
    const duplicateAppliedAck = await pod2Transport.ack(resumeDir.id, { status: 'applied' }, AbortSignal.timeout(2_000))
    expect(duplicateAppliedAck.status).toBe('applied')

    const finalQueue = await inspectQueue()
    expect(finalQueue.find((entry) => entry.id === interruptedDir.id)?.status).toBe('delivered')
    expect(finalQueue.find((entry) => entry.id === resumeDir.id)?.status).toBe('applied')

    // Evicted Pod #1 is now permanently fenced from polling or acking (HTTP 403)!
    const stalePod1Poll = await steeringHandlers.get(
      new Request(`http://agents.local${steeringPath('steer-durable-1', ACCEPTANCE_NAMESPACE)}&runner=true&after=0`, {
        method: 'GET',
        headers: { authorization: 'Bearer runner-token-pod-1', 'x-agent-run-uid': runUid },
      }),
      'steer-durable-1',
    )
    expect(stalePod1Poll.status).toBe(403)
  })

  it('interrupts active agy-cli session via SIGINT and resumes in the same workspace with applied steering', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'durable-acceptance-agy-steer-'))
    onTestFinished(() => rm(workDir, { recursive: true, force: true }))

    const kubeFixture = createAcceptanceKubeFixture()
    const authFixture = createAcceptanceAuthFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'agy-ultra',
      agentName: 'agy-ultra',
      adapterType: 'agy-cli',
      serviceAccountName: 'agy-ultra',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'agy-ultra-steer-1', agentName: 'agy-ultra' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))
    const controller = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controller, 'agy-ultra-steer-1')
    const jobUid = String(readNested(kubeFixture.getObject('job', 'agy-ultra-steer-1-job'), ['metadata', 'uid']))
    kubeFixture.seedJobPod({
      podName: 'agy-steer-pod-1',
      podUid: 'agy-pod-uid-1',
      jobName: 'agy-ultra-steer-1-job',
      jobUid,
      serviceAccountName: 'agy-ultra',
      phase: 'Running',
    })
    authFixture.registerOperatorToken('operator-agy', 'oidc:supervisor')
    authFixture.registerRunnerToken({
      token: 'agy-runner-token-1',
      serviceAccountName: 'agy-ultra',
      podName: 'agy-steer-pod-1',
      podUid: 'agy-pod-uid-1',
    })

    const steeringHandlers = createSteeringHandlers({
      kube: kubeFixture.kube,
      review: authFixture.review,
      checkAccess: authFixture.checkAccess,
    })

    const mockAgyPath = join(workDir, 'mock-agy-steer')
    await writeFile(
      mockAgyPath,
      [
        '#!/usr/bin/env bun',
        "import { appendFileSync, existsSync, writeFileSync } from 'node:fs'",
        'const emit = (value) => console.log(JSON.stringify(value))',
        "const resume = process.argv.includes('--resume')",
        'const prompt = JSON.parse((await Bun.stdin.text()).trim()).message.content',
        "appendFileSync('agy-turns.ndjson', JSON.stringify({ resume, prompt, args: process.argv.slice(2) }) + '\\n')",
        "if (!resume) writeFileSync('saved-before-interrupt.txt', 'kept')",
        "emit({ event: 'init', conversation_id: 'agy-steer-conv' })",
        "emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'partial agy work' } })",
        'if (!resume) {',
        "  process.on('SIGINT', () => { writeFileSync('got-sigint.txt', 'SIGINT'); process.exit(130) })",
        "  writeFileSync('agy-ready.txt', '')",
        "  while (!existsSync('release-first')) await Bun.sleep(10)",
        '}',
        "emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy-steer-conv' } })",
      ].join('\n'),
      { mode: 0o700 },
    )
    const inputPath = join(workDir, 'run.json')
    await writeFile(inputPath, JSON.stringify({ prompt: 'Initial agy prompt' }))

    const agyTransport = makeSteeringTransportForPod({
      handlers: steeringHandlers,
      runName: 'agy-ultra-steer-1',
      runUid,
      token: 'agy-runner-token-1',
    })

    const execution = runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: inputPath },
        artifacts: { statusPath: join(workDir, 'status.json'), logPath: join(workDir, 'runner.log') },
      },
      { cwd: workDir, binaryPath: mockAgyPath, adcAuth: false },
      {
        steeringTransport: agyTransport,
        steeringPollIntervalMs: 10,
        env: { HOME: workDir, PATH: process.env.PATH },
        sigkillGraceMs: 200,
        publishTelemetry: async () => undefined,
      },
    )

    const { existsSync } = await import('node:fs')
    await eventually(() => existsSync(join(workDir, 'agy-ready.txt')), 'agy child ready')

    const enqueue = await steeringHandlers.steer(
      new Request(`http://agents.local${steeringPath('agy-ultra-steer-1', ACCEPTANCE_NAMESPACE, 'steer')}`, {
        method: 'POST',
        headers: { authorization: 'Bearer operator-agy', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'interrupt', message: 'Switch to safe durable path.' }),
      }),
      'agy-ultra-steer-1',
    )
    expect(enqueue.status).toBe(201)
    const { directive } = (await enqueue.json()) as { directive: { id: string } }

    expect(await execution).toBe(0)
    expect(existsSync(join(workDir, 'got-sigint.txt'))).toBe(true)
    expect(existsSync(join(workDir, 'saved-before-interrupt.txt'))).toBe(true)

    const inspect = await steeringHandlers.get(
      new Request(`http://agents.local${steeringPath('agy-ultra-steer-1', ACCEPTANCE_NAMESPACE)}&snapshot=false`, {
        headers: { authorization: 'Bearer operator-agy' },
      }),
      'agy-ultra-steer-1',
    )
    const queue = ((await inspect.json()) as { directives: Array<{ id: string; status: string }> }).directives
    expect(queue.find((entry) => entry.id === directive.id)?.status).toBe('applied')
  })

  it('fences revoked authority across Restate JWTs, runner tokens, operator RBAC, Relay SPIFFE tokens, and CEL admission', async () => {
    const kubeFixture = createAcceptanceKubeFixture()
    const authFixture = createAcceptanceAuthFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    const s3 = createAcceptanceArtifactStoreFixture({
      accessKey: kubeFixture.artifactAccessKey,
      bucket: ACCEPTANCE_ARTIFACTS_BUCKET,
      endpoint: ACCEPTANCE_ARTIFACTS_ENDPOINT,
    })

    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
      serviceAccountName: 'codex-runner',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'revoked-auth-run', agentName: 'codex-agent' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))
    const controller = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controller, 'revoked-auth-run')
    const invocationId = String(
      readNested(kubeFixture.getObject('agentrun', 'revoked-auth-run'), [
        'status',
        'runtimeRef',
        'restateInvocationId',
      ]),
    )
    const jobUid = String(readNested(kubeFixture.getObject('job', 'revoked-auth-run-job'), ['metadata', 'uid']))

    // 1) Revoked Restate Ed25519 key / expired JWT / HS256 downgrade rejected BEFORE touching Kubernetes!
    const oldJwt = await signRestateAttemptJwt(restateFixture.getCurrentKeyPair().privateKey)
    const expiredJwt = await signRestateAttemptJwt(restateFixture.getCurrentKeyPair().privateKey, {
      exp: Math.floor(Date.now() / 1000) - 30,
    })
    const hs256Jwt = await new SignJWT({
      aud: RESTATE_EXECUTION_INVOKE_PATH,
      exp: Math.floor(Date.now() / 1000) + 60,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .sign(new TextEncoder().encode('forged-hmac-secret'))

    // Rotate away the old Restate signing key completely.
    restateFixture.rotateSigningKey(false)
    const readsBefore = kubeFixture.effects.reads.length
    for (const badJwt of [oldJwt, expiredJwt, hs256Jwt]) {
      const response = await restateFixture.controllerHandler(
        new Request(`http://agents-controllers-execution:8093${DURABLE_EXECUTION_RECONCILE_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
            [RESTATE_JWT_V1_HEADER]: badJwt,
          },
          body: JSON.stringify({
            namespace: ACCEPTANCE_NAMESPACE,
            name: 'revoked-auth-run',
            uid: runUid,
            invocationId,
          }),
        }),
      )
      expect(response.status).toBe(401)
    }
    expect(kubeFixture.effects.reads.length).toBe(readsBefore)
    expect(kubeFixture.effects.jobPatches).toBe(0)

    // 2) Revoked runner Pod token fails closed on BOTH steering and private artifact upload before touching S3/ConfigMap!
    kubeFixture.seedJobPod({
      podName: 'revoked-pod-1',
      podUid: 'revoked-pod-uid-1',
      jobName: 'revoked-auth-run-job',
      jobUid,
      serviceAccountName: 'codex-runner',
      phase: 'Running',
    })
    authFixture.registerRunnerToken({
      token: 'runner-token-revokable',
      serviceAccountName: 'codex-runner',
      podName: 'revoked-pod-1',
      podUid: 'revoked-pod-uid-1',
    })
    authFixture.registerRunnerToken({
      token: 'triage-token-no-steering-aud',
      serviceAccountName: 'codex-runner',
      podName: 'revoked-pod-1',
      podUid: 'revoked-pod-uid-1',
      audiences: [],
    })
    authFixture.registerOperatorToken('operator-revokable', 'oidc:operator')

    const steeringHandlers = createSteeringHandlers({
      kube: kubeFixture.kube,
      review: authFixture.review,
      checkAccess: authFixture.checkAccess,
    })
    const artifactHandlers = createRunnerArtifactHandlers({
      kube: kubeFixture.kube,
      review: authFixture.review,
      env: {
        AGENTS_ARTIFACTS_ENDPOINT: ACCEPTANCE_ARTIFACTS_ENDPOINT,
        AGENTS_ARTIFACTS_BUCKET: ACCEPTANCE_ARTIFACTS_BUCKET,
        AGENTS_CONTROLLER_NAMESPACES: ACCEPTANCE_NAMESPACE,
      },
      fetch: s3.fetchImpl,
      namespaces: [ACCEPTANCE_NAMESPACE],
    })

    // Revoke runner token mid-flight -> 401 on steering AND 401 on artifact upload, zero S3 writes!
    authFixture.revokeToken('runner-token-revokable')
    expect(
      (
        await steeringHandlers.get(
          new Request(`http://agents.local${steeringPath('revoked-auth-run', ACCEPTANCE_NAMESPACE)}&runner=true`, {
            headers: { authorization: 'Bearer runner-token-revokable', 'x-agent-run-uid': runUid },
          }),
          'revoked-auth-run',
        )
      ).status,
    ).toBe(401)
    const artifactPayload = JSON.stringify({ responseText: 'blocked', responseTruncated: false })
    expect(
      (
        await artifactHandlers.upload(
          new Request(
            `http://agents.local${runnerArtifactUploadPath('revoked-auth-run', ACCEPTANCE_NAMESPACE, 'runner-result')}`,
            {
              method: 'PUT',
              headers: {
                authorization: 'Bearer runner-token-revokable',
                'x-agent-run-uid': runUid,
                [RUNNER_ARTIFACT_SHA256_HEADER]: sha256Hex(artifactPayload),
              },
              body: artifactPayload,
            },
          ),
          'revoked-auth-run',
          'runner-result',
        )
      ).status,
    ).toBe(401)
    expect(s3.requests).toHaveLength(0)

    // Revoked S3 RGW storage credentials fail closed (503) without emitting any verified receipt.
    authFixture.registerRunnerToken({
      token: 'runner-token-storage-revoked',
      serviceAccountName: 'codex-runner',
      podName: 'revoked-pod-1',
      podUid: 'revoked-pod-uid-1',
    })
    s3.revokeAccessKey()
    expect(
      (
        await artifactHandlers.upload(
          new Request(
            `http://agents.local${runnerArtifactUploadPath('revoked-auth-run', ACCEPTANCE_NAMESPACE, 'runner-result')}`,
            {
              method: 'PUT',
              headers: {
                authorization: 'Bearer runner-token-storage-revoked',
                'x-agent-run-uid': runUid,
                [RUNNER_ARTIFACT_SHA256_HEADER]: sha256Hex(artifactPayload),
              },
              body: artifactPayload,
            },
          ),
          'revoked-auth-run',
          'runner-result',
        )
      ).status,
    ).toBe(503)
    expect(s3.objects.size).toBe(0)

    // 3) Revoked operator RBAC ('patch' removed) & runner-as-operator escalation denied (HTTP 403)!
    authFixture.setOperatorPermissions(['get'])
    expect(
      (
        await steeringHandlers.steer(
          new Request(`http://agents.local${steeringPath('revoked-auth-run', ACCEPTANCE_NAMESPACE, 'steer')}`, {
            method: 'POST',
            headers: { authorization: 'Bearer operator-revokable', 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'pause' }),
          }),
          'revoked-auth-run',
        )
      ).status,
    ).toBe(403)
    expect(kubeFixture.effects.configMapCreates).toBe(0)

    // Runner triage token (no STEERING_AUDIENCE) cannot escalate into operator steering even if RBAC allows patch!
    authFixture.setOperatorPermissions(['get', 'patch'])
    expect(
      (
        await steeringHandlers.steer(
          new Request(`http://agents.local${steeringPath('revoked-auth-run', ACCEPTANCE_NAMESPACE, 'steer')}`, {
            method: 'POST',
            headers: { authorization: 'Bearer triage-token-no-steering-aud', 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'pause' }),
          }),
          'revoked-auth-run',
        )
      ).status,
    ).toBe(403)
    expect(kubeFixture.effects.configMapCreates).toBe(0)

    // 4) Revoked Relay SPIFFE workload identity & recreated target namespace UID denied before submission!
    const relayKeys = generateRelayKeyPair()
    const revokedRelayKeys = generateRelayKeyPair()
    const relayTarget: Target = {
      id: 'agents/lab',
      name: 'Lab',
      workspaceId: randomUUID(),
      namespace: ACCEPTANCE_NAMESPACE,
      namespaceUid: kubeFixture.namespaceUid,
      agent: 'codex-agent',
      repository: 'proompteng/lab',
      base: 'main',
      vcsRef: 'github',
      secretBindingRef: 'codex-github-token',
      secrets: ['codex-auth'],
      timeoutSeconds: 3600,
    }
    const relaySubmitSpy = vi.fn()
    const relayService = createRelayRunsService({
      submissions: {
        reserve: vi.fn(),
        get: vi.fn(),
        list: vi.fn(),
        accepted: vi.fn(),
        rejected: vi.fn(),
      },
      primitives: () => ({
        ready: Promise.resolve(),
        close: async () => undefined,
        getAgentRunByDeliveryId: async () => null,
        createAgentRun: vi.fn(),
      }),
      kube: kubeFixture.kube,
      submit: relaySubmitSpy,
      read: vi.fn(),
      cancel: vi.fn(),
      logs: vi.fn(),
      result: vi.fn(),
    })
    const relayHandler = createRelayMcpHandler({
      targets: { lab: relayTarget },
      verify: (token) => verifyRelayToken(token, () => relayKeys.publicKey),
      service: relayService,
    })

    // Expired or wrong-key Relay SPIFFE token -> 401 before touching service!
    const badRelayToken = await signRelayWorkloadJwt(revokedRelayKeys.privateKey)
    const relayUnauth = await relayHandler(
      new Request('http://agents.local/mcp/relay/lab', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${badRelayToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      'lab',
    )
    expect(relayUnauth.status).toBe(401)
    expect(relaySubmitSpy).not.toHaveBeenCalled()

    // Recreated namespace (namespace UID rotated) -> rejected before reservation/submission!
    const validRelayCtx: Invocation = {
      operationId: randomUUID(),
      clientService: 'opencode',
      actor: 'workload:spiffe://proompteng.ai/ns/opencode/sa/opencode',
      authorizationReceiptId: randomUUID(),
      action: 'agents.runs.start',
      resources: [{ kind: 'agents.target', id: relayTarget.id, target: '' }],
    }
    await expect(
      relayService.call('start_run', { task: 'blocked on rotated namespace' }, validRelayCtx, {
        ...relayTarget,
        namespaceUid: randomUUID(),
      }),
    ).rejects.toThrow(/namespace identity/i)
    expect(relaySubmitSpy).not.toHaveBeenCalled()

    // 5) Real CEL ValidatingAdmissionPolicy enforces unprivileged RestateDeployment (denying agents-sa).
    const admissionManifest = readFileSync(
      new URL('../../../../../../argocd/applications/agents/agy-ultra-admission.yaml', import.meta.url),
      'utf8',
    )
    const workloadPolicy = parseAllDocuments(admissionManifest)
      .map((doc) => doc.toJS() as Record<string, unknown>)
      .find(
        (doc) =>
          doc.kind === 'ValidatingAdmissionPolicy' &&
          readNested(doc, ['metadata', 'name']) === 'agents-agy-ultra-workload',
      )
    expect(workloadPolicy).toBeDefined()

    const privilegedRestateReplicaSet = {
      metadata: {
        name: 'agents-execution-escalation',
        ownerReferences: [
          { apiVersion: 'restate.dev/v1beta1', kind: 'RestateDeployment', name: 'agents-execution', controller: true },
        ],
      },
      spec: {
        template: {
          metadata: { labels: { 'app.kubernetes.io/name': 'agents-execution' } },
          spec: { serviceAccountName: 'agents-sa' },
        },
      },
    }
    const celRequest = {
      operation: 'CREATE',
      resource: { resource: 'replicasets' },
      userInfo: { username: 'system:serviceaccount:restate-operator:restate-operator' },
    }
    const variables: Record<string, unknown> = {}
    for (const variable of readNested(workloadPolicy, ['spec', 'variables']) as Array<{
      name: string
      expression: string
    }>) {
      variables[variable.name] = runCel(variable.expression, {
        object: privilegedRestateReplicaSet as CelInput,
        request: celRequest as CelInput,
        variables: variables as CelInput,
      })
    }
    const denied = (
      readNested(workloadPolicy, ['spec', 'validations']) as Array<{ expression: string; message: string }>
    ).some(
      (validation) =>
        !runCel(validation.expression, {
          object: privilegedRestateReplicaSet as CelInput,
          request: celRequest as CelInput,
          variables: variables as CelInput,
        }),
    )
    expect(denied).toBe(true)

    // Sanity check: unrelated unused keypair helper still produces valid Ed25519 keys.
    expect(generateRestateKeyPair().publicKeyV1).toMatch(/^publickeyv1_/)
  })
})
