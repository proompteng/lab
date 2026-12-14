import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { ArtifactStorageError, getS3ObjectTail } from '../../../artifact-storage'
import { uploadOutputArtifacts } from '../../../runner/artifact-upload'
import { RUNNER_ARTIFACT_SHA256_HEADER, runnerArtifactUploadPath } from '../../../runner-artifacts'
import { RUNNER_LOG_SUFFIX } from '../../../runner-telemetry'
import { limitAgentRunStatusArtifacts } from '../../agents-controller/agentrun-artifacts'
import { hashAgentRunImmutableSpec } from '../../agents-controller/immutable-spec'
import type { AgentRunRecord } from '../../primitives-store'
import { readNested } from '../../primitives'
import type { Invocation, Target } from '../../relay/contract'
import { createRelayRunsService } from '../../relay/service'
import type { Submission, SubmissionStore } from '../../relay/store'
import { readRetainedRunLogs, RetainedRunLogsNotFound } from '../../retained-run-logs'
import { createRunnerArtifactHandlers } from '../../v1/runner-artifacts'
import { reconcileExecution } from '../reconcile'
import {
  ACCEPTANCE_ARTIFACTS_BUCKET,
  ACCEPTANCE_ARTIFACTS_ENDPOINT,
  ACCEPTANCE_NAMESPACE,
  ACCEPTANCE_RESTATE_INGRESS,
  createAcceptanceArtifactStoreFixture,
  createAcceptanceAuthFixture,
  createAcceptanceKubeFixture,
  createAcceptanceRestateFixture,
  sha256Hex,
  snapshotAndClearRunnerEnv,
} from './harness'
import { buildReplayIdentityKey, computeCanonicalInputDigest } from './integration-contracts'

let restoreEnv: (() => void) | null = null

beforeEach(() => {
  restoreEnv = snapshotAndClearRunnerEnv()
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreEnv?.()
  restoreEnv = null
})

describe('durable AgentRun acceptance: result recovery, indeterminate outcomes, and no duplicate effects', () => {
  it('verifies opaque run-scoped artifact upload with SHA-256 readback and proves a receipt alone cannot restore a missing body', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'durable-acceptance-artifacts-'))
    onTestFinished(() => rm(workDir, { recursive: true, force: true }))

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
    const seededRun = kubeFixture.seedDurableAgentRun({ name: 'result-recovery-run', agentName: 'codex-agent' })
    const runUid = String(readNested(seededRun, ['metadata', 'uid']))
    const resultKey = `agentruns/${ACCEPTANCE_NAMESPACE}/result-recovery-run/${runUid}/result.json`
    const logKey = `${resultKey}${RUNNER_LOG_SUFFIX}`

    const controller = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controller, 'result-recovery-run')
    const job = kubeFixture.getObject('job', 'result-recovery-run-job')!
    const jobUid = String(readNested(job, ['metadata', 'uid']))

    kubeFixture.seedJobPod({
      podName: 'result-recovery-pod-1',
      podUid: 'pod-result-1',
      jobName: 'result-recovery-run-job',
      jobUid,
      serviceAccountName: 'codex-runner',
      phase: 'Running',
    })
    authFixture.registerRunnerToken({
      token: 'runner-token-result-1',
      serviceAccountName: 'codex-runner',
      podName: 'result-recovery-pod-1',
      podUid: 'pod-result-1',
    })

    const tokenPath = join(workDir, 'runner.token')
    const resultPath = join(workDir, 'result.json')
    const logPath = join(workDir, 'runner.log')
    const symlinkPath = join(workDir, 'symlink-result.json')
    const resultBody = JSON.stringify({ responseText: 'retained durable result body', responseTruncated: false })
    const logBody = 'step 1 ok\nstep 2 verified\n'
    await writeFile(tokenPath, 'runner-token-result-1\n', 'utf8')
    await writeFile(resultPath, resultBody, 'utf8')
    await writeFile(logPath, logBody, 'utf8')
    await symlink(resultPath, symlinkPath)

    const env = {
      AGENTS_ARTIFACTS_ENDPOINT: ACCEPTANCE_ARTIFACTS_ENDPOINT,
      AGENTS_ARTIFACTS_BUCKET: ACCEPTANCE_ARTIFACTS_BUCKET,
      AGENTS_CONTROLLER_NAMESPACES: ACCEPTANCE_NAMESPACE,
    }
    const artifactHandlers = createRunnerArtifactHandlers({
      kube: kubeFixture.kube,
      review: authFixture.review,
      env,
      fetch: s3.fetchImpl,
      now: () => new Date('2026-12-13T21:10:00Z'),
      namespaces: [ACCEPTANCE_NAMESPACE],
    })

    let injectTransport429Once = true
    const routeArtifactFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      const match = /^\/v1\/agent-runs\/([^/]+)\/artifacts\/([^/]+)$/.exec(url.pathname)
      if (!match?.[1] || !match[2]) return new Response('not found', { status: 404 })
      if (injectTransport429Once && match[2] === 'runner-result') {
        injectTransport429Once = false
        return new Response(JSON.stringify({ error: 'Artifact upload concurrency budget reached; retry shortly' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '1' },
        })
      }
      return artifactHandlers.upload(request, match[1], match[2])
    }) as typeof fetch

    // Reject symlink staging path before touching upload handler.
    await expect(
      uploadOutputArtifacts([{ name: 'runner-result', path: symlinkPath, key: resultKey }], {
        env: {
          AGENTS_STEERING_RUNNER_URL: 'http://agents-runner.local',
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
          AGENT_RUN_NAME: 'result-recovery-run',
          AGENT_RUN_NAMESPACE: ACCEPTANCE_NAMESPACE,
          AGENT_RUN_UID: runUid,
        },
        fetch: routeArtifactFetch,
      }),
    ).rejects.toThrow(/symlink/i)

    // Upload both result and log via real private runner transport (including a transient 429 retry preserving key).
    const uploaded = await uploadOutputArtifacts(
      [
        { name: 'runner-result', path: resultPath, key: resultKey },
        { name: 'runner-log', path: logPath, key: logKey },
      ],
      {
        env: {
          AGENTS_STEERING_RUNNER_URL: 'http://agents-runner.local',
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
          AGENT_RUN_NAME: 'result-recovery-run',
          AGENT_RUN_NAMESPACE: ACCEPTANCE_NAMESPACE,
          AGENT_RUN_UID: runUid,
        },
        fetch: routeArtifactFetch,
      },
    )

    expect(uploaded).toEqual([
      {
        name: 'runner-result',
        path: resultPath,
        key: resultKey,
        url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${resultKey}`,
        sha256: sha256Hex(resultBody),
        bytes: Buffer.byteLength(resultBody),
        verifiedReadback: true,
      },
      {
        name: 'runner-log',
        path: logPath,
        key: logKey,
        url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${logKey}`,
        sha256: sha256Hex(logBody),
        bytes: Buffer.byteLength(logBody),
        verifiedReadback: true,
      },
    ])

    // Inline data: URLs are stripped by status artifact limits so bodies never bloat CRD status.
    const limited = limitAgentRunStatusArtifacts(
      [
        { name: 'inline-bad', url: 'data:text/plain;base64,c2VjcmV0' },
        { name: 'runner-result', key: resultKey, url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${resultKey}` },
      ],
      { maxEntries: 50, strict: true, urlMaxLength: 2048 },
    )
    expect(limited.strippedUrlCount).toBe(1)
    expect(limited.strictViolation).toBe(true)
    expect(limited.artifacts[0]).toEqual({ name: 'inline-bad' })

    // Persist verified receipts on the AgentRun projection record and confirm recovery succeeds while body exists.
    const projectionRecord: AgentRunRecord = {
      id: randomUUID(),
      agentName: 'codex-agent',
      deliveryId: randomUUID(),
      provider: 'job',
      status: 'Succeeded',
      externalRunId: 'result-recovery-run',
      payload: {
        request: { namespace: ACCEPTANCE_NAMESPACE },
        resource: {
          metadata: { name: 'result-recovery-run', namespace: ACCEPTANCE_NAMESPACE, uid: runUid },
          spec: { parameters: { artifactKey: resultKey } },
          status: {
            phase: 'Succeeded',
            artifacts: uploaded.map(({ name, key, url }) => ({ name, key, url })),
            runner: {
              telemetry: { podName: 'result-recovery-pod-1' },
              artifacts: { outputArtifacts: uploaded },
            },
          },
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const recoveredLogs = await readRetainedRunLogs({
      record: projectionRecord,
      name: 'result-recovery-run',
      namespace: ACCEPTANCE_NAMESPACE,
      kube: kubeFixture.kube,
      env,
      fetch: s3.fetchImpl,
      tailLines: 20,
      pod: null,
      container: null,
    })
    expect(recoveredLogs.logs).toBe('step 1 ok\nstep 2 verified\n')

    // Access control: namespace outside controller scope is rejected.
    await expect(
      readRetainedRunLogs({
        record: projectionRecord,
        name: 'result-recovery-run',
        namespace: ACCEPTANCE_NAMESPACE,
        kube: kubeFixture.kube,
        env: { ...env, AGENTS_CONTROLLER_NAMESPACES: 'other-namespace' },
        fetch: s3.fetchImpl,
        tailLines: 20,
        pod: null,
        container: null,
      }),
    ).rejects.toThrow(/outside controller artifact scope/i)

    // Corrupted S3 readback during upload fails closed (HTTP 502) and never returns a verified receipt.
    const secondKey = `agentruns/${ACCEPTANCE_NAMESPACE}/result-recovery-run/${runUid}/result-corrupt.json`
    kubeFixture.updateObject('agentrun', 'result-recovery-run', (run) => {
      const params = (readNested(run, ['spec', 'parameters']) ?? {}) as Record<string, unknown>
      params.outputArtifacts = JSON.stringify([{ name: 'extra-check', path: resultPath, key: secondKey }])
      ;(run.spec as Record<string, unknown>).parameters = params
    })
    s3.corruptNextReadOnce()
    const corruptUpload = await artifactHandlers.upload(
      new Request(
        `http://agents-runner.local${runnerArtifactUploadPath('result-recovery-run', ACCEPTANCE_NAMESPACE, 'extra-check')}`,
        {
          method: 'PUT',
          headers: {
            authorization: 'Bearer runner-token-result-1',
            'x-agent-run-uid': runUid,
            [RUNNER_ARTIFACT_SHA256_HEADER]: sha256Hex(resultBody),
          },
          body: resultBody,
        },
      ),
      'result-recovery-run',
      'extra-check',
    )
    expect(corruptUpload.status).toBe(502)

    // Receipt alone CANNOT restore a missing body: delete the S3 objects while retaining the full verified receipts!
    s3.deleteObjectBody(logKey)
    s3.deleteObjectBody(resultKey)

    await expect(
      readRetainedRunLogs({
        record: projectionRecord,
        name: 'result-recovery-run',
        namespace: ACCEPTANCE_NAMESPACE,
        kube: kubeFixture.kube,
        env,
        fetch: s3.fetchImpl,
        tailLines: 20,
        pod: null,
        container: null,
      }),
    ).rejects.toBeInstanceOf(RetainedRunLogsNotFound)

    // Relay get_result also refuses to synthesize a missing result body from a receipt (returns result: null).
    const s3Config = {
      endpoint: ACCEPTANCE_ARTIFACTS_ENDPOINT,
      bucket: ACCEPTANCE_ARTIFACTS_BUCKET,
      accessKey: kubeFixture.artifactAccessKey,
      secretKey: kubeFixture.artifactSecretKey,
      region: 'us-east-1',
      secure: false,
    }
    const relayOpId = randomUUID()
    const relayWorkspaceId = randomUUID()
    const relayTarget: Target = {
      id: 'agents/lab',
      name: 'Lab',
      workspaceId: relayWorkspaceId,
      namespace: ACCEPTANCE_NAMESPACE,
      namespaceUid: kubeFixture.namespaceUid,
      agent: 'codex-agent',
      repository: 'proompteng/lab',
      base: 'main',
      vcsRef: 'github',
      secretBindingRef: 'codex-github-token',
      secrets: ['codex-auth', 'agents-artifacts'],
      timeoutSeconds: 3600,
    }
    const completedSubmission: Submission = {
      operation_id: relayOpId,
      workspace_id: relayWorkspaceId,
      target_id: relayTarget.id,
      client_service: 'opencode',
      actor: 'workload:spiffe://proompteng.ai/ns/opencode/sa/opencode',
      authorization_receipt_id: randomUUID(),
      request_hash: sha256Hex('completed'),
      request_payload: {
        namespace: ACCEPTANCE_NAMESPACE,
        metadata: { annotations: { 'relay.proompteng.ai/namespace-uid': kubeFixture.namespaceUid } },
        parameters: { artifactKey: resultKey },
      },
      run_name: 'result-recovery-run',
      projection_id: projectionRecord.id,
      rejection: null,
      created_at: new Date('2026-12-13T21:00:00Z'),
    }
    const relayForResult = createRelayRunsService({
      submissions: {
        reserve: vi.fn(),
        get: async (id) => (id === relayOpId ? completedSubmission : null),
        list: async () => [],
        accepted: async () => undefined,
        rejected: async () => undefined,
      },
      primitives: () => ({
        ready: Promise.resolve(),
        close: async () => undefined,
        getAgentRunByDeliveryId: async () => projectionRecord,
        createAgentRun: vi.fn(),
      }),
      kube: kubeFixture.kube,
      submit: vi.fn(),
      read: async () =>
        Response.json({
          agentRun: { id: projectionRecord.id, status: 'Succeeded' },
          resource: projectionRecord.payload.resource,
        }),
      cancel: vi.fn(),
      logs: vi.fn(),
      result: async () =>
        getS3ObjectTail({
          config: s3Config,
          key: resultKey,
          fetch: s3.fetchImpl,
          now: new Date('2026-12-13T21:11:00Z'),
        })
          .then((tail) => JSON.parse(tail.text) as unknown)
          .catch((error: unknown) => {
            if (error instanceof ArtifactStorageError && error.status === 404) return null
            throw error
          }),
    })
    const relayMissingBody = await relayForResult.call(
      'get_result',
      { runId: relayOpId },
      {
        operationId: randomUUID(),
        clientService: 'opencode',
        actor: completedSubmission.actor,
        authorizationReceiptId: randomUUID(),
        action: 'agents.runs.read',
        resources: [{ kind: 'agents.target', id: relayTarget.id, target: '' }],
      },
      relayTarget,
    )
    expect(relayMissingBody).toMatchObject({
      runId: relayOpId,
      status: 'Succeeded',
      result: null,
      message: 'No retained final response is available for this run.',
    })
  })

  it('keeps indeterminate Relay submissions Unconfirmed without repeating writes and enforces canonical input digest conflict detection', async () => {
    const namespaceUid = randomUUID()
    const workspaceId = randomUUID()
    const target: Target = {
      id: 'agents/lab',
      name: 'Lab',
      workspaceId,
      namespace: ACCEPTANCE_NAMESPACE,
      namespaceUid,
      agent: 'codex-agent',
      repository: 'proompteng/lab',
      base: 'main',
      vcsRef: 'github',
      secretBindingRef: 'codex-github-token',
      secrets: ['codex-auth', 'agents-artifacts'],
      timeoutSeconds: 3600,
    }

    const rows = new Map<string, Submission>()
    const submissions: SubmissionStore = {
      reserve: async (input) => {
        const existing = rows.get(input.operation_id)
        if (existing) {
          if (
            existing.request_hash !== input.request_hash ||
            existing.actor !== input.actor ||
            existing.workspace_id !== input.workspace_id ||
            existing.target_id !== input.target_id
          ) {
            throw new Error('submission identity conflicts with its original request')
          }
          return { created: false, submission: existing }
        }
        const row: Submission = { ...input, projection_id: null, rejection: null, created_at: new Date() }
        rows.set(row.operation_id, row)
        return { created: true, submission: row }
      },
      get: async (id, ws, targetId) => {
        const row = rows.get(id)
        return row?.workspace_id === ws && row.target_id === targetId ? row : null
      },
      list: async () => [],
      accepted: async () => undefined,
      rejected: async (id, status, message) => {
        const row = rows.get(id)
        if (row) row.rejection = { status, message }
      },
    }

    let submitAttempts = 0
    const relayDeps = {
      submissions,
      primitives: () => ({
        ready: Promise.resolve(),
        close: async () => undefined,
        getAgentRunByDeliveryId: async () => null,
        createAgentRun: vi.fn(),
      }),
      kube: {
        get: async (kind: string) => (kind === 'namespace' ? { metadata: { uid: namespaceUid } } : null),
      },
      submit: async () => {
        submitAttempts += 1
        // Network partition: unknown whether upstream accepted or dropped the write!
        throw new Error('ETIMEDOUT: unknown submission outcome')
      },
      read: vi.fn(),
      cancel: vi.fn(),
      logs: vi.fn(),
      result: vi.fn(async () => null),
    }

    const opId = randomUUID()
    const startCtx: Invocation = {
      operationId: opId,
      clientService: 'opencode',
      actor: 'workload:spiffe://proompteng.ai/ns/opencode/sa/opencode',
      authorizationReceiptId: randomUUID(),
      action: 'agents.runs.start',
      resources: [{ kind: 'agents.target', id: target.id, target: '' }],
    }
    const readCtx: Invocation = { ...startCtx, operationId: randomUUID(), action: 'agents.runs.read' }

    const relay = createRelayRunsService(relayDeps)
    await expect(relay.call('start_run', { task: 'apply safe patch' }, startCtx, target)).rejects.toThrow('ETIMEDOUT')
    expect(submitAttempts).toBe(1)

    // After restart, get_run observes indeterminate status 'Unconfirmed' — NOT 'Failed' or 'Succeeded'.
    const restartedRelay = createRelayRunsService(relayDeps)
    expect(await restartedRelay.call('get_run', { runId: opId }, readCtx, target)).toMatchObject({
      runId: opId,
      status: 'Unconfirmed',
    })

    // Retrying start_run with the SAME logical operationId MUST NOT blindly repeat submit!
    expect(await restartedRelay.call('start_run', { task: 'apply safe patch' }, startCtx, target)).toMatchObject({
      runId: opId,
      status: 'Unconfirmed',
    })
    expect(submitAttempts).toBe(1)

    // Reusing the SAME logical operationId with a mutated payload fails closed with conflict (no duplicate submit).
    await expect(
      restartedRelay.call('start_run', { task: 'mutated different task' }, startCtx, target),
    ).rejects.toThrow(/conflicts/i)
    expect(submitAttempts).toBe(1)

    // Cross-workspace isolation: another workspace cannot read or cancel this submission.
    await expect(
      restartedRelay.call('get_run', { runId: opId }, readCtx, { ...target, workspaceId: randomUUID() }),
    ).rejects.toThrow(/not found/i)

    // Canonical input digest stability & AgentRun immutable spec conflict fencing:
    const digestA = computeCanonicalInputDigest({ b: 2, a: { y: 'yes', x: 'no' } })
    const digestB = computeCanonicalInputDigest({ a: { x: 'no', y: 'yes' }, b: 2 })
    const digestChanged = computeCanonicalInputDigest({ a: { x: 'no', y: 'changed' }, b: 2 })
    expect(digestA).toBe(digestB)
    expect(digestA).not.toBe(digestChanged)
    expect(buildReplayIdentityKey('run-uid-1', 'step-op-1')).toBe('run-uid-1:step-op-1')

    const runA = {
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate' } },
        secrets: ['b-secret', 'a-secret'],
        implementation: { inline: { text: 'hello' } },
      },
    }
    const runB = {
      spec: {
        implementation: { inline: { text: 'hello' } },
        secrets: ['a-secret', 'b-secret'],
        runtime: { config: { execution: 'restate' }, type: 'job' },
        agentRef: { name: 'codex-agent' },
      },
    }
    expect(hashAgentRunImmutableSpec(runA)).toBe(hashAgentRunImmutableSpec(runB))
  })

  it('fences spec drift, stale invocationId, and missing Job without duplicating Jobs or guessing Succeeded', async () => {
    const kubeFixture = createAcceptanceKubeFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'indeterminate-job-loss', agentName: 'codex-agent' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))
    const controller = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controller, 'indeterminate-job-loss')

    const liveRun = kubeFixture.getObject('agentrun', 'indeterminate-job-loss')!
    const invocationId = String(readNested(liveRun, ['status', 'runtimeRef', 'restateInvocationId']))

    // Stale invocation ID is fenced as Superseded with zero Job patches.
    expect(
      await reconcileExecution(
        kubeFixture.kube,
        [ACCEPTANCE_NAMESPACE],
        { namespace: ACCEPTANCE_NAMESPACE, name: 'indeterminate-job-loss', uid: runUid },
        'inv_stale_replay',
      ),
    ).toBe('Superseded')
    expect(kubeFixture.effects.jobPatches).toBe(0)

    // Mutating immutable spec after acceptance drifts specHash -> reconcileExecution fences as Superseded!
    const originalImpl = readNested(liveRun, ['spec', 'implementation'])
    kubeFixture.updateObject('agentrun', 'indeterminate-job-loss', (run) => {
      ;(run.spec as Record<string, unknown>).implementation = { inline: { text: 'tampered after admission' } }
    })
    expect(
      await reconcileExecution(
        kubeFixture.kube,
        [ACCEPTANCE_NAMESPACE],
        { namespace: ACCEPTANCE_NAMESPACE, name: 'indeterminate-job-loss', uid: runUid },
        invocationId,
      ),
    ).toBe('Superseded')
    expect(kubeFixture.effects.jobPatches).toBe(0)

    // Restore unmodified immutable spec to observe normal running Job, then delete the Job without terminal status.
    kubeFixture.updateObject('agentrun', 'indeterminate-job-loss', (run) => {
      ;(run.spec as Record<string, unknown>).implementation = originalImpl
    })
    await kubeFixture.reconcileRun(controller, 'indeterminate-job-loss')
    await kubeFixture.kube.delete('job', 'indeterminate-job-loss-job', ACCEPTANCE_NAMESPACE)
    await kubeFixture.reconcileRun(controller, 'indeterminate-job-loss')

    // Controller defers missing durable Job to recovery orchestration (RecoveryPending) without duplicating Jobs,
    // and Restate reconcileExecution pauses honestly in NeedsReconciliation when no resumable checkpoint exists.
    const pending = kubeFixture.getObject('agentrun', 'indeterminate-job-loss')!
    expect(readNested(pending, ['status', 'phase'])).toBe('Running')
    const pendingConditions = (readNested(pending, ['status', 'conditions']) as Record<string, unknown>[]) ?? []
    expect(pendingConditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'RecoveryPending',
          status: 'True',
          reason: 'JobMissing',
        }),
      ]),
    )
    expect(kubeFixture.effects.jobCreates).toBe(1)

    expect(
      await reconcileExecution(
        kubeFixture.kube,
        [ACCEPTANCE_NAMESPACE],
        { namespace: ACCEPTANCE_NAMESPACE, name: 'indeterminate-job-loss', uid: runUid },
        invocationId,
      ),
    ).toEqual({ kind: 'NeedsReconciliation', reason: 'NoCommittedCheckpoint' })
    const paused = kubeFixture.getObject('agentrun', 'indeterminate-job-loss')!
    expect(readNested(paused, ['status', 'phase'])).toBe('NeedsReconciliation')
    expect(readNested(paused, ['status', 'reason'])).toBe('NoCommittedCheckpoint')
    expect(kubeFixture.effects.jobCreates).toBe(1)

    // Conversely, if status.runner WAS preserved before the Job disappeared, controller deterministically recovers it!
    const preserved = kubeFixture.seedDurableAgentRun({ name: 'preserved-status-job-loss', agentName: 'codex-agent' })
    const preservedUid = String(readNested(preserved, ['metadata', 'uid']))
    await kubeFixture.reconcileRun(controller, 'preserved-status-job-loss')
    await kubeFixture.reconcileRun(controller, 'preserved-status-job-loss')
    const retainedKey = `agentruns/${ACCEPTANCE_NAMESPACE}/preserved-status-job-loss/${preservedUid}/result.json`
    kubeFixture.updateObject('agentrun', 'preserved-status-job-loss', (run) => {
      const status = (run.status ?? {}) as Record<string, unknown>
      status.runner = {
        status: 'succeeded',
        provider: 'codex',
        adapter: 'codex-app-server',
        artifacts: {
          outputArtifacts: [
            { name: 'runner-result', key: retainedKey, url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${retainedKey}` },
          ],
        },
      }
      run.status = status
    })
    await kubeFixture.kube.delete('job', 'preserved-status-job-loss-job', ACCEPTANCE_NAMESPACE)
    await kubeFixture.reconcileRun(controller, 'preserved-status-job-loss')
    const recoveredFromRunner = kubeFixture.getObject('agentrun', 'preserved-status-job-loss')!
    expect(readNested(recoveredFromRunner, ['status', 'phase'])).toBe('Succeeded')
    expect(kubeFixture.effects.jobCreates).toBe(2)
  })
})
