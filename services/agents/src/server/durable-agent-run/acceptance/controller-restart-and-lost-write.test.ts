import { randomUUID } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ArtifactConflictError, putAndVerifyS3Object } from '../../../artifact-storage'
import { hashAgentRunImmutableSpec } from '../../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../../agents-controller/job-runtime'
import type { AgentRunRecord } from '../../primitives-store'
import { asString, readNested } from '../../primitives'
import type { Invocation, Target } from '../../relay/contract'
import { createRelayRunsService } from '../../relay/service'
import type { Submission, SubmissionStore } from '../../relay/store'
import { DISPATCHED_BY } from '../launch'
import { runWorkspaceClaimName } from '../workspace'
import {
  ACCEPTANCE_ARTIFACTS_BUCKET,
  ACCEPTANCE_ARTIFACTS_ENDPOINT,
  ACCEPTANCE_NAMESPACE,
  ACCEPTANCE_RESTATE_INGRESS,
  createAcceptanceArtifactStoreFixture,
  createAcceptanceKubeFixture,
  createAcceptanceRestateFixture,
  sha256Hex,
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

describe('durable AgentRun acceptance: controller restart and lost response after a write', () => {
  it('survives controller restart after PVC + Restate dispatch (before Job create) with zero duplicate PVC/Job/workflow', async () => {
    const kubeFixture = createAcceptanceKubeFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'restart-pre-job', agentName: 'codex-agent' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))
    const claimName = runWorkspaceClaimName(runUid)

    // Fault: controller crashes right before Kubernetes persists the Job (after PVC + Restate dispatch succeeded).
    kubeFixture.injectFaultOnce('createManifest:job', {
      stage: 'before',
      error: new Error('Simulated controller crash before Job create'),
    })

    const controllerInstance1 = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controllerInstance1, 'restart-pre-job')

    expect(kubeFixture.effects.pvcCreates).toBe(1)
    expect(kubeFixture.effects.jobCreates).toBe(0)
    expect(restateFixture.acceptedWorkflows.size).toBe(1)
    const firstInvocationId = restateFixture.acceptedWorkflows.get(runUid)!.invocationId

    // Reset phase to Pending as if controller process died before writing terminal Failed status,
    // then spin up a brand-new controller instance (zero retained memory).
    kubeFixture.updateObject('agentrun', 'restart-pre-job', (run) => {
      run.status = { phase: 'Pending' }
    })

    const controllerInstance2 = kubeFixture.createDurableControllerReconciler()
    await kubeFixture.reconcileRun(controllerInstance2, 'restart-pre-job')

    // Observable effects: existing PVC reused, Restate returned PreviouslyAccepted with SAME invocationId, 1 Job created.
    expect(kubeFixture.effects.pvcCreates).toBe(1)
    expect(kubeFixture.effects.jobCreates).toBe(1)
    expect(restateFixture.acceptedWorkflows.size).toBe(1)
    expect(restateFixture.acceptedWorkflows.get(runUid)?.attempts).toBe(2)

    const liveRun = kubeFixture.getObject('agentrun', 'restart-pre-job')
    expect(readNested(liveRun, ['status', 'phase'])).toBe('Running')
    expect(readNested(liveRun, ['status', 'runtimeRef', 'restateInvocationId'])).toBe(firstInvocationId)
    expect(readNested(liveRun, ['status', 'runtimeRef', 'workspaceUid'])).toBe(
      readNested(kubeFixture.getObject('pvc', claimName), ['metadata', 'uid']),
    )

    // Restate unsuspends the Job exactly once.
    const outcome = await restateFixture.driveWorkflow(
      { namespace: ACCEPTANCE_NAMESPACE, name: 'restart-pre-job', uid: runUid },
      {
        onAfterSleep: async (step) => {
          if (step === 1) {
            kubeFixture.updateObject('job', 'restart-pre-job-job', (job) => {
              job.status = { succeeded: 1, conditions: [{ type: 'Complete', status: 'True' }] }
            })
            await kubeFixture.reconcileRun(controllerInstance2, 'restart-pre-job')
          }
        },
      },
    )
    expect(outcome).toEqual({ outcome: 'completed', phase: 'Succeeded' })
    expect(kubeFixture.effects.jobUnsuspends).toBe(1)
    expect(kubeFixture.effects.jobPatches).toBe(1)
  })

  it('survives controller restart after Job create (before status commit) by adopting Job without re-dispatching Restate', async () => {
    const kubeFixture = createAcceptanceKubeFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'agy-ultra',
      agentName: 'agy-ultra',
      adapterType: 'agy-cli',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'restart-post-job', agentName: 'agy-ultra' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))

    // Fault: API status write fails right after submitJobRun already created the suspended Job.
    kubeFixture.injectFaultOnce('applyStatus:agentrun', {
      stage: 'before',
      error: new Error('Controller killed before committing status.runtimeRef'),
    })

    const controllerInstance1 = kubeFixture.createDurableControllerReconciler()
    await expect(kubeFixture.reconcileRun(controllerInstance1, 'restart-post-job')).rejects.toThrow('Controller killed')

    expect(kubeFixture.effects.jobCreates).toBe(1)
    expect(restateFixture.journal.dispatchRequests).toHaveLength(1)
    expect(readNested(kubeFixture.getObject('agentrun', 'restart-post-job'), ['status', 'phase'])).toBe('Pending')

    // While controller #1 is down, Restate runs step 1: observes phase=Pending -> waits 1000ms without patching Job.
    // Then controller #2 boots, adopts existing Job preserving restateInvocationId + workspaceUid + specHash.
    const controllerInstance2 = kubeFixture.createDurableControllerReconciler()
    const outcome = await restateFixture.driveWorkflow(
      { namespace: ACCEPTANCE_NAMESPACE, name: 'restart-post-job', uid: runUid },
      {
        onAfterSleep: async (step) => {
          if (step === 1) {
            expect(kubeFixture.effects.jobPatches).toBe(0)
            await kubeFixture.reconcileRun(controllerInstance2, 'restart-post-job')
            expect(restateFixture.journal.dispatchRequests).toHaveLength(1)
          } else if (step === 2) {
            expect(kubeFixture.effects.jobUnsuspends).toBe(1)
            kubeFixture.updateObject('job', 'restart-post-job-job', (job) => {
              job.status = { succeeded: 1, conditions: [{ type: 'Complete', status: 'True' }] }
            })
            await kubeFixture.reconcileRun(controllerInstance2, 'restart-post-job')
          }
        },
      },
    )

    expect(outcome).toEqual({ outcome: 'completed', phase: 'Succeeded' })
    expect(restateFixture.journal.sleepsMs).toEqual([1000, 5000])
    expect(kubeFixture.effects.pvcCreates).toBe(1)
    expect(kubeFixture.effects.jobCreates).toBe(1)
    expect(kubeFixture.effects.jobPatches).toBe(1)
    expect(kubeFixture.effects.jobUnsuspends).toBe(1)
    expect(restateFixture.journal.dispatchRequests).toHaveLength(1)
  })

  it('keeps AgentRun Pending on transient Restate outage and PVC mid-binding transition with zero stranded Jobs', async () => {
    const kubeFixture = createAcceptanceKubeFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'transient-outage', agentName: 'codex-agent' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))
    const claimName = runWorkspaceClaimName(runUid)

    // Inject 503 Restate outage -> controller blocks as Pending (RestateDispatchUnavailable), creates ZERO Jobs.
    restateFixture.failIngressBeforeAcceptOnce(new Response('restate restarting', { status: 503 }))
    const controller = kubeFixture.createDurableControllerReconciler()
    const retryAt = await kubeFixture.reconcileRun(controller, 'transient-outage')
    expect(typeof retryAt).toBe('number')
    expect(kubeFixture.effects.pvcCreates).toBe(1)
    expect(kubeFixture.effects.jobCreates).toBe(0)
    expect(readNested(kubeFixture.getObject('agentrun', 'transient-outage'), ['status', 'phase'])).toBe('Pending')

    // Put PVC into Kubernetes mid-controller-binding transition (spec.volumeName set while status.phase is still Pending).
    kubeFixture.updateObject('pvc', claimName, (pvc) => {
      const meta = (pvc.metadata ?? {}) as Record<string, unknown>
      meta.annotations = {
        'pv.kubernetes.io/bind-completed': 'yes',
        'pv.kubernetes.io/bound-by-controller': 'yes',
      }
      pvc.metadata = meta
      ;(pvc.spec as Record<string, unknown>).volumeName = 'pv-mid-bind'
      pvc.status = { phase: 'Pending' }
    })

    const retryAtBind = await kubeFixture.reconcileRun(controller, 'transient-outage')
    expect(typeof retryAtBind).toBe('number')
    expect(kubeFixture.effects.jobCreates).toBe(0)

    // Once PVC finishes binding to Bound and Restate recovers, submission succeeds cleanly on the same PVC.
    kubeFixture.updateObject('pvc', claimName, (pvc) => {
      pvc.status = { phase: 'Bound' }
    })
    await kubeFixture.reconcileRun(controller, 'transient-outage')
    expect(kubeFixture.effects.pvcCreates).toBe(1)
    expect(kubeFixture.effects.jobCreates).toBe(1)
    expect(readNested(kubeFixture.getObject('agentrun', 'transient-outage'), ['status', 'phase'])).toBe('Running')
  })

  it('recovers lost responses after writes across Restate ingress, Job create, Job unsuspend CAS, Relay start_run, and S3 PUT without duplicates', async () => {
    const kubeFixture = createAcceptanceKubeFixture()
    const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
    process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
    vi.stubGlobal('fetch', restateFixture.ingressFetch)

    kubeFixture.seedProviderAndAgent({
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server',
    })
    const seeded = kubeFixture.seedDurableAgentRun({ name: 'lost-write-chain', agentName: 'codex-agent' })
    const runUid = String(readNested(seeded, ['metadata', 'uid']))
    const controller = kubeFixture.createDurableControllerReconciler()

    // 1) Lost HTTP response AFTER Restate durably accepted /AgentRunExecution/<uid>/run/send.
    restateFixture.failIngressAfterAcceptOnce(new Error('socket hang up after Restate accept'))
    const retryAfterLostReceipt = await kubeFixture.reconcileRun(controller, 'lost-write-chain')
    expect(typeof retryAfterLostReceipt).toBe('number')
    expect(kubeFixture.effects.jobCreates).toBe(0)
    expect(restateFixture.acceptedWorkflows.size).toBe(1)
    const originalInvocationId = restateFixture.acceptedWorkflows.get(runUid)!.invocationId

    // 2) Lost API response AFTER Kubernetes created the Job manifest.
    kubeFixture.injectFaultOnce('createManifest:job', {
      stage: 'after',
      error: new Error('ECONNRESET after Kubernetes persisted Job'),
    })
    await kubeFixture.reconcileRun(controller, 'lost-write-chain')

    // submitJobRun recovered the exact created Job without creating a second Job, preserving invocationId!
    expect(kubeFixture.effects.jobCreates).toBe(1)
    expect(
      readNested(kubeFixture.getObject('agentrun', 'lost-write-chain'), [
        'status',
        'runtimeRef',
        'restateInvocationId',
      ]),
    ).toBe(originalInvocationId)

    // 3) Lost HTTP response AFTER agents-controllers committed kube.patch(Job, suspend=false, DISPATCHED_BY).
    restateFixture.failControllerResponseAfterCommitOnce(new Error('HTTP connection reset after Job patch committed'))
    const outcome = await restateFixture.driveWorkflow(
      { namespace: ACCEPTANCE_NAMESPACE, name: 'lost-write-chain', uid: runUid },
      {
        maxRetriesPerStep: 3,
        onAfterSleep: async (step) => {
          if (step === 1) {
            // Even if someone flips suspend back to true, DISPATCHED_BY marker prevents any second patch!
            kubeFixture.updateObject('job', 'lost-write-chain-job', (job) => {
              ;(job.spec as Record<string, unknown>).suspend = true
            })
          } else if (step === 2) {
            kubeFixture.updateObject('job', 'lost-write-chain-job', (job) => {
              job.status = { succeeded: 1, conditions: [{ type: 'Complete', status: 'True' }] }
            })
            await kubeFixture.reconcileRun(controller, 'lost-write-chain')
          }
        },
      },
    )

    expect(outcome).toEqual({ outcome: 'completed', phase: 'Succeeded' })
    // Step 1's lost response was retried inside ctx.run; retry observed DISPATCHED_BY and returned 30000ms without re-patching!
    expect(restateFixture.journal.sleepsMs).toEqual([30000, 30000])
    expect(kubeFixture.effects.jobPatches).toBe(1)
    expect(kubeFixture.effects.jobUnsuspends).toBe(1)
    expect(
      readNested(kubeFixture.getObject('job', 'lost-write-chain-job'), ['metadata', 'annotations', DISPATCHED_BY]),
    ).toBe(originalInvocationId)

    // 4) Lost response AFTER Relay start_run created Kubernetes AgentRun (before projection write/HTTP reply).
    const rows = new Map<string, Submission>()
    const projections = new Map<string, AgentRunRecord>()
    const relayKubeRuns = new Map<string, Record<string, unknown>>()
    const namespaceUid = randomUUID()
    const target: Target = {
      id: 'agents/lab',
      name: 'Lab',
      workspaceId: randomUUID(),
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
    const opId = randomUUID()
    const startInvocation: Invocation = {
      operationId: opId,
      clientService: 'opencode',
      actor: 'workload:spiffe://proompteng.ai/ns/opencode/sa/opencode',
      authorizationReceiptId: randomUUID(),
      action: 'agents.runs.start',
      resources: [{ kind: 'agents.target', id: target.id, target: '' }],
    }
    const submissions: SubmissionStore = {
      reserve: async (input) => {
        const existing = rows.get(input.operation_id)
        if (existing) {
          if (existing.request_hash !== input.request_hash) throw new Error('submission conflict')
          return { created: false, submission: existing }
        }
        const row: Submission = { ...input, projection_id: null, rejection: null, created_at: new Date() }
        rows.set(row.operation_id, row)
        return { created: true, submission: row }
      },
      get: async (id, workspace, targetId) => {
        const row = rows.get(id)
        return row?.workspace_id === workspace && row.target_id === targetId ? row : null
      },
      list: async () => [],
      accepted: async (id, projectionId) => {
        const row = rows.get(id)
        if (row) row.projection_id = projectionId
      },
      rejected: async (id, status, message) => {
        const row = rows.get(id)
        if (row) row.rejection = { status, message }
      },
    }
    const store = {
      ready: Promise.resolve(),
      close: vi.fn(async () => undefined),
      getAgentRunByDeliveryId: vi.fn(async (id: string) => projections.get(id) ?? null),
      createAgentRun: vi.fn(
        async (input: {
          agentName: string
          deliveryId: string
          provider: string
          status: string
          externalRunId?: string | null
          payload?: Record<string, unknown>
        }) => {
          const record: AgentRunRecord = {
            id: randomUUID(),
            agentName: input.agentName,
            deliveryId: input.deliveryId,
            provider: input.provider,
            status: input.status,
            externalRunId: input.externalRunId ?? null,
            payload: input.payload ?? {},
            createdAt: new Date(),
            updatedAt: new Date(),
          }
          projections.set(input.deliveryId, record)
          return record
        },
      ),
    }
    let relaySubmitCount = 0
    const relayDeps = {
      submissions,
      primitives: () => store,
      kube: {
        get: async (kind: string, name: string) =>
          kind === 'namespace' ? { metadata: { uid: namespaceUid } } : (relayKubeRuns.get(name) ?? null),
      },
      submit: async (request: Request) => {
        relaySubmitCount += 1
        const body = (await request.json()) as Record<string, unknown>
        const meta = (body.metadata ?? {}) as Record<string, unknown>
        const runName = asString(meta.name) ?? ''
        // K8s object commits, then HTTP reply drops before projection commit!
        relayKubeRuns.set(runName, {
          metadata: { ...meta, namespace: ACCEPTANCE_NAMESPACE, uid: randomUUID() },
          status: { phase: 'Running' },
        })
        throw new Error('ECONNRESET after Kubernetes accepted AgentRun')
      },
      read: async (id: string) =>
        Response.json({
          agentRun: { id, status: 'Running' },
          resource: { status: { phase: 'Running' } },
        }),
      cancel: async () => Response.json({ agentRun: { status: 'Cancelling' } }),
      logs: async () => Response.json({ logs: '' }),
      result: async () => null,
    }

    const relay1 = createRelayRunsService(relayDeps)
    await expect(relay1.call('start_run', { task: 'run durable check' }, startInvocation, target)).rejects.toThrow(
      'ECONNRESET',
    )
    // Restart Relay service and retry start_run with SAME operationId: observes & repairs projection, NEVER submits again!
    const relay2 = createRelayRunsService(relayDeps)
    const recovered = await relay2.call('start_run', { task: 'run durable check' }, startInvocation, target)
    expect(recovered).toMatchObject({ runId: opId, status: 'Running' })
    expect(relaySubmitCount).toBe(1)
    expect(store.createAgentRun).toHaveBeenCalledTimes(1)

    // 5) Lost HTTP response AFTER S3 artifact PUT committed: retry with same bytes succeeds via 412+readback;
    // retry with different bytes fails closed with 409 ArtifactConflictError!
    const s3 = createAcceptanceArtifactStoreFixture()
    const config = {
      endpoint: ACCEPTANCE_ARTIFACTS_ENDPOINT,
      bucket: ACCEPTANCE_ARTIFACTS_BUCKET,
      accessKey: 'acceptance-rgw-key',
      secretKey: 'acceptance-rgw-secret',
      region: 'us-east-1',
      secure: false,
    }
    const artifactKey = `agentruns/${ACCEPTANCE_NAMESPACE}/lost-write-chain/${runUid}/result.json`
    const artifactBody = Buffer.from(JSON.stringify({ responseText: 'deterministic output', responseTruncated: false }))
    const artifactSha = sha256Hex(artifactBody)

    s3.failPutAfterCommitOnce()
    await expect(
      putAndVerifyS3Object({
        config,
        key: artifactKey,
        body: artifactBody,
        expectedSha256: artifactSha,
        ifNoneMatch: '*',
        maxBytes: 1024 * 1024,
        fetch: s3.fetchImpl,
        now: new Date('2026-12-13T21:00:00Z'),
      }),
    ).rejects.toThrow('lost HTTP response after S3 PUT committed')

    // Retry with identical bytes preserves object and verifies readback after 412 PreconditionFailed!
    const retryReceipt = await putAndVerifyS3Object({
      config,
      key: artifactKey,
      body: artifactBody,
      expectedSha256: artifactSha,
      ifNoneMatch: '*',
      maxBytes: 1024 * 1024,
      fetch: s3.fetchImpl,
      now: new Date('2026-12-13T21:00:05Z'),
    })
    expect(retryReceipt).toEqual({
      key: artifactKey,
      url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${artifactKey}`,
      sha256: artifactSha,
      bytes: artifactBody.byteLength,
      verifiedReadback: true,
    })

    // Conflicting bytes for the same artifact key fail closed with ArtifactConflictError!
    const conflictingBody = Buffer.from(JSON.stringify({ responseText: 'mutated output', responseTruncated: false }))
    await expect(
      putAndVerifyS3Object({
        config,
        key: artifactKey,
        body: conflictingBody,
        expectedSha256: sha256Hex(conflictingBody),
        ifNoneMatch: '*',
        maxBytes: 1024 * 1024,
        fetch: s3.fetchImpl,
        now: new Date('2026-12-13T21:00:10Z'),
      }),
    ).rejects.toBeInstanceOf(ArtifactConflictError)
    // Original stored object bytes remain untouched.
    expect(s3.objects.get(artifactKey)?.equals(artifactBody)).toBe(true)

    // Sanity check: spec hash annotation remained bound on the Job across retries.
    const finalJob = kubeFixture.getObject('job', 'lost-write-chain-job')
    const finalRun = kubeFixture.getObject('agentrun', 'lost-write-chain')!
    expect(readNested(finalJob, ['metadata', 'annotations', AGENT_RUN_SPEC_HASH_ANNOTATION])).toBe(
      hashAgentRunImmutableSpec(finalRun),
    )
  })
})
