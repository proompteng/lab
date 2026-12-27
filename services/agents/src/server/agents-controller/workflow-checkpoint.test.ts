import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { RESOURCE_MAP } from '../kube-types'
import {
  assertMatchingInputDigest,
  assertWriterFence,
  buildWorkflowStepIdentity,
  computeWorkflowStepInputDigest,
  deriveWorkflowStepOperationId,
  formatReplayIdentityKey,
  validateOpaqueResultRef,
  validateWorkflowExecutionConfig,
  verifyOpaqueResultBody,
  WORKFLOW_ATTEMPT_LABEL,
  WORKFLOW_LOGICAL_OP_ID_LABEL,
  WorkflowExecutionConfigError,
  WorkflowInputDigestConflictError,
  WriterFenceError,
  type OpaqueResultRef,
  type WorkflowDurableExecutionHooks,
  type WorkflowStepCheckpoint,
} from './workflow-checkpoint'
import { createWorkflowReconciler, type WorkflowReconcilerDependencies } from './workflow-reconciler'

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

const RUN_UID = '11111111-2222-4333-8444-555555555555'
const WORKSPACE_UID = 'pvc-ws-uid-1'
const SECRET_PROMPT_TEXT = 'TOP_SECRET_PROMPT_TEXT_NEVER_IN_JOURNAL'
const SECRET_SYSTEM_PROMPT = 'TOP_SECRET_SYSTEM_PROMPT_NEVER_IN_JOURNAL'

const makeWorkflowFixture = (
  options: {
    steps?: Record<string, unknown>[]
    runtimeConfig?: Record<string, unknown>
    metadata?: Record<string, unknown>
    status?: Record<string, unknown>
    durableExecution?: WorkflowDurableExecutionHooks
  } = {},
) => {
  const agent = {
    metadata: { name: 'durable-agent' },
    spec: {
      providerRef: { name: 'durable-provider' },
      defaults: { systemPrompt: SECRET_SYSTEM_PROMPT },
    },
  }
  const provider = {
    metadata: { name: 'durable-provider' },
    spec: { workload: { serviceAccountName: 'runner-sa' } },
  }
  const jobs = new Map<string, Record<string, unknown>>()
  const podsByJob = new Map<string, Record<string, unknown>[]>()
  const statuses: Record<string, unknown>[] = []
  let currentRun: Record<string, unknown> = {
    apiVersion: 'agents.proompteng.ai/v1alpha1',
    kind: 'AgentRun',
    metadata: {
      name: 'wf-run',
      namespace: 'agents',
      uid: RUN_UID,
      generation: 1,
      ...options.metadata,
    },
    spec: {
      agentRef: { name: 'durable-agent' },
      implementation: { inline: { text: SECRET_PROMPT_TEXT } },
      runtime: {
        type: 'workflow',
        config: { execution: 'restate', ...options.runtimeConfig },
      },
      workflow: {
        steps: options.steps ?? [
          { name: 'plan', retries: 1, implementation: { inline: { text: SECRET_PROMPT_TEXT } } },
          { name: 'apply', retries: 0, implementation: { inline: { text: 'Apply change safely' } } },
        ],
      },
    },
    status: options.status ?? {},
  }

  const kube = {
    get: vi.fn(async (resource: string, name: string) => {
      if (resource === RESOURCE_MAP.Agent) return agent
      if (resource === RESOURCE_MAP.AgentProvider) return provider
      if (resource === 'job') return jobs.get(name) ?? null
      return null
    }),
    list: vi.fn(async (resource: string, _ns: string, selector?: string) => {
      if (resource === 'pods' && selector) {
        const jobName = selector.split('=')[1] ?? ''
        return { items: podsByJob.get(jobName) ?? [] }
      }
      return { items: [] }
    }),
    logs: vi.fn(async () => ''),
  }

  const deps: WorkflowReconcilerDependencies = {
    resolveRunnerServiceAccount: vi.fn(() => 'runner-sa'),
    resolveJobImage: vi.fn(() => 'registry.example/runner:v1'),
    validateImplementationContract: vi.fn(() => ({ ok: true as const, requiredKeys: [] })),
    buildContractStatus: vi.fn(() => undefined),
    buildConditions: vi.fn(() => []),
    setStatus: vi.fn(async (_kube, _resource, nextStatus) => {
      statuses.push(structuredClone(nextStatus))
      currentRun = { ...currentRun, status: structuredClone(nextStatus) }
    }),
    nowIso: () => '2026-12-13T12:00:00.000Z',
    submitJobRun: vi.fn(async (_k, _r, _a, _p, _i, _m, ns, _img, _rt, opts) => ({
      type: 'workflow',
      name: `wf-run-${String(opts?.nameSuffix ?? 'step')}`,
      namespace: ns,
      uid: `job-uid-${String(opts?.nameSuffix ?? 'step')}`,
    })),
    applyJobTtlAfterStatus: vi.fn(async () => undefined),
    normalizeLabelValue: (value: string) => value,
    verifyJobConfigMaps: vi.fn(async () => ({ ok: true as const, names: [] })),
    isJobComplete: vi.fn((job) => Number((job.status as Record<string, unknown> | undefined)?.succeeded ?? 0) > 0),
    isJobFailed: vi.fn((job) => Number((job.status as Record<string, unknown> | undefined)?.failed ?? 0) > 0),
    durableExecution: options.durableExecution,
  }

  return {
    kube,
    deps,
    jobs,
    podsByJob,
    statuses,
    getRun: () => currentRun,
    setRun: (next: Record<string, unknown>) => {
      currentRun = next
    },
    reconciler: createWorkflowReconciler(deps),
  }
}

describe('workflow-step durable identity, digest, fencing, and opaque result refs', () => {
  it('derives URL-safe replay identities that remain stable across retries and differ across steps/iterations', () => {
    const step1 = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'build' })
    const step1Retry = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'build' })
    const step2 = deriveWorkflowStepOperationId({ stepIndex: 2, stepName: 'build' })
    const iter1 = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'build', iteration: 1 })
    const iter2 = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'build', iteration: 2 })

    expect(step1).toBe(step1Retry)
    expect(step1).not.toBe(step2)
    expect(step1).not.toBe(iter1)
    expect(iter1).not.toBe(iter2)
    for (const id of [step1, step2, iter1, iter2]) {
      expect(encodeURIComponent(id)).toBe(id)
      const replayKey = formatReplayIdentityKey(RUN_UID, id)
      expect(encodeURIComponent(replayKey)).toBe(replayKey)
      expect(replayKey).toContain(RUN_UID)
      expect(replayKey).toContain(id)
    }
  })

  it('binds canonical input digests deterministically and detects conflicts', () => {
    const identity = buildWorkflowStepIdentity({
      namespace: 'agents',
      agentRunName: 'wf-run',
      agentRunUid: RUN_UID,
      stepIndex: 1,
      stepName: 'plan',
    })
    const digestA = computeWorkflowStepInputDigest({
      identity,
      agentName: 'agent-a',
      providerName: 'provider-a',
      workloadImage: 'img:1',
      implementation: { b: 2, a: 1, text: SECRET_PROMPT_TEXT },
      parameters: { z: '1', a: '2' },
      workload: null,
      systemPromptHash: sha256('sys'),
    })
    const digestB = computeWorkflowStepInputDigest({
      identity,
      agentName: 'agent-a',
      providerName: 'provider-a',
      workloadImage: 'img:1',
      implementation: { a: 1, b: 2, text: SECRET_PROMPT_TEXT },
      parameters: { a: '2', z: '1' },
      workload: null,
      systemPromptHash: sha256('sys'),
    })
    const digestChanged = computeWorkflowStepInputDigest({
      identity,
      agentName: 'agent-a',
      providerName: 'provider-a',
      workloadImage: 'img:1',
      implementation: { a: 1, b: 2, text: 'mutated' },
      parameters: { a: '2', z: '1' },
      workload: null,
      systemPromptHash: sha256('sys'),
    })

    expect(digestA).toBe(digestB)
    expect(digestA).not.toBe(digestChanged)
    expect(() => assertMatchingInputDigest(identity.logicalOperationId, digestA, digestB)).not.toThrow()
    expect(() => assertMatchingInputDigest(identity.logicalOperationId, digestA, digestChanged)).toThrow(
      WorkflowInputDigestConflictError,
    )
  })

  it('fences writers strictly by workspace UID and attempt generation', () => {
    const active = { workspaceUid: WORKSPACE_UID, attemptGeneration: 2 }
    expect(() => assertWriterFence(active, { workspaceUid: WORKSPACE_UID, attemptGeneration: 2 })).not.toThrow()
    expect(() => assertWriterFence(active, { workspaceUid: 'other-pvc-uid', attemptGeneration: 2 })).toThrow(
      WriterFenceError,
    )
    expect(() => assertWriterFence(active, { workspaceUid: WORKSPACE_UID, attemptGeneration: 1 })).toThrow(
      WriterFenceError,
    )
    expect(() => assertWriterFence(active, { workspaceUid: WORKSPACE_UID, attemptGeneration: 3 })).toThrow(
      WriterFenceError,
    )
  })

  it('enforces access-controlled opaque result refs and proves a receipt alone cannot restore a missing body', async () => {
    const opId = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'plan' })
    const scope = {
      namespace: 'agents',
      agentRunName: 'wf-run',
      agentRunUid: RUN_UID,
      logicalOperationId: opId,
    }
    const bodyBytes = new TextEncoder().encode('{"summary":"verified"}')
    const validRef: OpaqueResultRef = {
      artifactKey: `agentruns/agents/wf-run/${RUN_UID}/steps/${opId}/result.json`,
      sha256: sha256(bodyBytes),
      bytes: bodyBytes.byteLength,
      verifiedReadback: true,
      scope,
    }

    expect(validateOpaqueResultRef(validRef, scope)).toEqual(validRef)
    // Rejects presigned URLs, inline body text, or cross-run object keys.
    expect(() => validateOpaqueResultRef({ ...validRef, url: 'https://s3.invalid?sig=secret' }, scope)).toThrow()
    expect(() => validateOpaqueResultRef({ ...validRef, body: 'inline' }, scope)).toThrow()
    expect(() =>
      validateOpaqueResultRef({ ...validRef, artifactKey: `agentruns/agents/other-run/${RUN_UID}/result.json` }, scope),
    ).toThrow()

    expect(
      await verifyOpaqueResultBody(validRef, scope, {
        readResultBody: async () => ({ status: 'found', body: bodyBytes }),
      }),
    ).toMatchObject({ ok: true, ref: validRef })

    // A receipt alone cannot restore a missing body.
    expect(
      await verifyOpaqueResultBody(validRef, scope, {
        readResultBody: async () => ({ status: 'missing' }),
      }),
    ).toMatchObject({ ok: false, reason: 'missing_body' })

    // Corrupted body fails closed on SHA-256 mismatch.
    expect(
      await verifyOpaqueResultBody(validRef, scope, {
        readResultBody: async () => ({ status: 'found', body: new TextEncoder().encode('{"summary":"tampered"}') }),
      }),
    ).toMatchObject({ ok: false, reason: 'digest_mismatch' })

    // Access denial fails closed.
    expect(
      await verifyOpaqueResultBody(validRef, scope, {
        readResultBody: async () => ({ status: 'access_denied', message: 'forbidden' }),
      }),
    ).toMatchObject({ ok: false, reason: 'access_denied' })
  })

  it('rejects unsupported workflow execution combinations strictly', () => {
    const baseRun = { metadata: { name: 'wf-run', namespace: 'agents', uid: RUN_UID } }
    const stubHooks: WorkflowDurableExecutionHooks = {
      ensureWorkspace: vi.fn(),
      loadCheckpoint: vi.fn(),
      saveCheckpoint: vi.fn(),
      reconcileStepWrite: vi.fn(),
    }
    const step = {
      name: 's1',
      implementationSpecRefName: null,
      implementationInline: null,
      parameters: {},
      workload: null,
      retries: 0,
      retryBackoffSeconds: 0,
      timeoutSeconds: 0,
      loop: null,
    }

    expect(validateWorkflowExecutionConfig({ agentRun: baseRun, runtimeConfig: {}, steps: [step] })).toEqual({
      mode: 'standard',
    })
    expect(
      validateWorkflowExecutionConfig({
        agentRun: baseRun,
        runtimeConfig: { execution: 'restate' },
        steps: [step],
        durableExecution: stubHooks,
      }),
    ).toEqual({ mode: 'restate', hooks: stubHooks })

    for (const invalid of [
      { agentRun: baseRun, runtimeConfig: { execution: 'temporal' }, steps: [step], durableExecution: stubHooks },
      { agentRun: baseRun, runtimeConfig: { execution: 'RESTATE' }, steps: [step], durableExecution: stubHooks },
      { agentRun: baseRun, runtimeConfig: { execution: '' }, steps: [step], durableExecution: stubHooks },
      // Missing wired durable hooks keeps Restate workflow execution rejected!
      { agentRun: baseRun, runtimeConfig: { execution: 'restate' }, steps: [step] },
      // Custom backoffLimit rejected.
      {
        agentRun: baseRun,
        runtimeConfig: { execution: 'restate', backoffLimit: 2 },
        steps: [step],
        durableExecution: stubHooks,
      },
      // Missing AgentRun UID rejected.
      {
        agentRun: { metadata: { name: 'wf-run', namespace: 'agents' } },
        runtimeConfig: { execution: 'restate' },
        steps: [step],
        durableExecution: stubHooks,
      },
      // Swarm-owned AgentRun cannot use workflow runtime.
      {
        agentRun: {
          metadata: {
            name: 'wf-run',
            namespace: 'agents',
            uid: RUN_UID,
            labels: { 'agents.proompteng.ai/swarm-uid': 'swarm-1' },
          },
        },
        runtimeConfig: { execution: 'restate' },
        steps: [step],
        durableExecution: stubHooks,
      },
      // Loops rejected unless wired hooks explicitly support loops.
      {
        agentRun: baseRun,
        runtimeConfig: { execution: 'restate' },
        steps: [{ ...step, loop: { maxIterations: 2, condition: null, state: { required: true, volumeNames: [] } } }],
        durableExecution: stubHooks,
      },
    ]) {
      expect(() => validateWorkflowExecutionConfig(invalid)).toThrow(WorkflowExecutionConfigError)
    }
  })
})

describe('workflow reconciler checkpoint-aware restart, retry, unknown-outcome, and cancellation behavior', () => {
  it('rejects execution=restate in reconcileWorkflowRun when durableExecution hooks are not wired', async () => {
    const fx = makeWorkflowFixture({ runtimeConfig: { execution: 'restate' } })
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [], { initialSubmit: true })

    expect(fx.deps.submitJobRun).not.toHaveBeenCalled()
    expect(fx.statuses.at(-1)).toMatchObject({
      phase: 'Failed',
      conditions: expect.arrayContaining([
        expect.objectContaining({ type: 'InvalidSpec', reason: 'InvalidExecutionConfig' }),
      ]),
    })
  })

  it('never repeats an unknown-outcome write, adopts on readback, preserves logicalOperationId across retry, and keeps journal free of prompt text', async () => {
    const checkpoints = new Map<string, WorkflowStepCheckpoint>()
    const dispatchedRequests: unknown[] = []
    let readbackMode: 'not_found' | 'unknown' | 'active_writer' | 'found' = 'not_found'
    let failDispatchOnce = true

    const hooks: WorkflowDurableExecutionHooks = {
      ensureWorkspace: vi.fn(async () => ({ claimName: 'wf-ws-claim', workspaceUid: WORKSPACE_UID })),
      loadCheckpoint: vi.fn(async (id) => checkpoints.get(id.logicalOperationId) ?? null),
      saveCheckpoint: vi.fn(async (cp) => {
        // Journal hygiene: neither checkpoints nor dispatch metadata may contain raw prompt or system prompt text.
        const serialized = JSON.stringify(cp)
        expect(serialized).not.toContain(SECRET_PROMPT_TEXT)
        expect(serialized).not.toContain(SECRET_SYSTEM_PROMPT)
        checkpoints.set(cp.identity.logicalOperationId, structuredClone(cp))
      }),
      reconcileStepWrite: vi.fn<WorkflowDurableExecutionHooks['reconcileStepWrite']>(
        async ({ expectedJobName, expectedInputDigest, expectedFence }) => {
          if (readbackMode === 'unknown') return { status: 'unknown', reason: 'api-timeout' }
          if (readbackMode === 'active_writer') return { status: 'not_found', activeWriterPresent: true }
          if (readbackMode === 'found') {
            return {
              status: 'found',
              inputDigest: expectedInputDigest,
              fence: expectedFence,
              jobRef: { name: expectedJobName, namespace: 'agents', uid: 'adopted-job-uid' },
              restateInvocationId: 'inv-step-1',
              phase: 'Running',
            }
          }
          return { status: 'not_found', activeWriterPresent: false }
        },
      ),
      dispatchStep: vi.fn<NonNullable<WorkflowDurableExecutionHooks['dispatchStep']>>(async (request) => {
        const serialized = JSON.stringify(request)
        expect(serialized).not.toContain(SECRET_PROMPT_TEXT)
        expect(serialized).not.toContain(SECRET_SYSTEM_PROMPT)
        dispatchedRequests.push(structuredClone(request))
        if (failDispatchOnce) {
          failDispatchOnce = false
          throw new Error('network reset after send')
        }
        return {
          status: 'dispatched',
          jobRef: { name: request.expectedJobName, namespace: 'agents', uid: `job-${request.fence.attemptGeneration}` },
          restateInvocationId: `inv-attempt-${request.fence.attemptGeneration}`,
        }
      }),
    }

    const fx = makeWorkflowFixture({ durableExecution: hooks })
    const opId1 = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'plan' })

    // 1. Initial dispatch throws ambiguous network error -> checkpoint marked unknown_outcome without advancing attempt.
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [], { initialSubmit: true })
    expect(hooks.dispatchStep).toHaveBeenCalledTimes(1)
    expect(checkpoints.get(opId1)).toMatchObject({
      writeOutcome: 'unknown_outcome',
      fence: { workspaceUid: WORKSPACE_UID, attemptGeneration: 1 },
    })

    // 2. Next reconcile while readback is still unknown -> MUST NOT repeat dispatch!
    readbackMode = 'unknown'
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [])
    expect(hooks.dispatchStep).toHaveBeenCalledTimes(1)

    // 3. Authoritative readback finds the Job created by the lost-ACK dispatch -> adopts without repeating write!
    readbackMode = 'found'
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [])
    expect(hooks.dispatchStep).toHaveBeenCalledTimes(1)
    expect(checkpoints.get(opId1)).toMatchObject({
      phase: 'Running',
      writeOutcome: 'committed',
      fence: { workspaceUid: WORKSPACE_UID, attemptGeneration: 1 },
      jobRef: { uid: 'adopted-job-uid' },
      restateInvocationId: 'inv-step-1',
    })

    // 4. Attempt 1 Job fails -> transitions to Retrying, preserving logicalOperationId.
    const attempt1JobName = checkpoints.get(opId1)!.jobRef!.name
    fx.jobs.set(attempt1JobName, {
      metadata: {
        name: attempt1JobName,
        uid: 'adopted-job-uid',
        labels: { [WORKFLOW_LOGICAL_OP_ID_LABEL]: opId1, [WORKFLOW_ATTEMPT_LABEL]: '1' },
      },
      status: { failed: 1 },
    })
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [])
    expect(checkpoints.get(opId1)).toMatchObject({
      phase: 'Retrying',
      writeOutcome: 'failed',
      fence: { workspaceUid: WORKSPACE_UID, attemptGeneration: 1 },
    })

    // 5. While an old writer Pod is still draining, retry MUST NOT launch attempt 2!
    readbackMode = 'active_writer'
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [])
    expect(hooks.dispatchStep).toHaveBeenCalledTimes(1)

    // 6. Once drained, attempt 2 dispatches with the EXACT SAME logicalOperationId and incremented attemptGeneration=2!
    readbackMode = 'not_found'
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [])
    expect(hooks.dispatchStep).toHaveBeenCalledTimes(2)
    expect(dispatchedRequests[0]).toMatchObject({
      identity: { logicalOperationId: opId1 },
      fence: { workspaceUid: WORKSPACE_UID, attemptGeneration: 1 },
    })
    expect(dispatchedRequests[1]).toMatchObject({
      identity: { logicalOperationId: opId1 },
      fence: { workspaceUid: WORKSPACE_UID, attemptGeneration: 2 },
    })
    expect((dispatchedRequests[1] as { inputDigest: string }).inputDigest).toBe(
      (dispatchedRequests[0] as { inputDigest: string }).inputDigest,
    )
  })

  it('rejects canonical input digest conflicts on restart/replay without dispatching', async () => {
    const opId1 = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'plan' })
    const checkpoints = new Map<string, WorkflowStepCheckpoint>([
      [
        opId1,
        {
          identity: buildWorkflowStepIdentity({
            namespace: 'agents',
            agentRunName: 'wf-run',
            agentRunUid: RUN_UID,
            stepIndex: 1,
            stepName: 'plan',
            logicalOperationId: opId1,
          }),
          inputDigest: sha256('different-original-input'),
          fence: { workspaceUid: WORKSPACE_UID, attemptGeneration: 1 },
          phase: 'Pending',
          writeOutcome: 'unknown_outcome',
          updatedAt: '2026-12-13T11:59:00.000Z',
        },
      ],
    ])
    const hooks: WorkflowDurableExecutionHooks = {
      ensureWorkspace: vi.fn(async () => ({ claimName: 'wf-ws-claim', workspaceUid: WORKSPACE_UID })),
      loadCheckpoint: vi.fn(async (id) => checkpoints.get(id.logicalOperationId) ?? null),
      saveCheckpoint: vi.fn(async () => undefined),
      reconcileStepWrite: vi.fn(),
      dispatchStep: vi.fn(),
    }
    const fx = makeWorkflowFixture({ durableExecution: hooks })
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [])

    expect(hooks.reconcileStepWrite).not.toHaveBeenCalled()
    expect(hooks.dispatchStep).not.toHaveBeenCalled()
    expect(fx.statuses.at(-1)).toMatchObject({
      phase: 'Failed',
      reason: 'WorkflowStepInputConflict',
    })
  })

  it('resumes past verified checkpointed steps on restart, but fails closed if the checkpoint body is missing', async () => {
    const opId1 = deriveWorkflowStepOperationId({ stepIndex: 1, stepName: 'plan' })
    const opId2 = deriveWorkflowStepOperationId({ stepIndex: 2, stepName: 'apply' })
    const body = new TextEncoder().encode('{"plan":"step-1-complete"}')
    const resultRef: OpaqueResultRef = {
      artifactKey: `agentruns/agents/wf-run/${RUN_UID}/steps/${opId1}/result.json`,
      sha256: sha256(body),
      bytes: body.byteLength,
      verifiedReadback: true,
      scope: {
        namespace: 'agents',
        agentRunName: 'wf-run',
        agentRunUid: RUN_UID,
        logicalOperationId: opId1,
      },
    }
    const step1Checkpoint: WorkflowStepCheckpoint = {
      identity: buildWorkflowStepIdentity({
        namespace: 'agents',
        agentRunName: 'wf-run',
        agentRunUid: RUN_UID,
        stepIndex: 1,
        stepName: 'plan',
        logicalOperationId: opId1,
      }),
      inputDigest: sha256('plan-input'),
      fence: { workspaceUid: WORKSPACE_UID, attemptGeneration: 1 },
      phase: 'Succeeded',
      writeOutcome: 'committed',
      jobRef: { name: 'wf-run-step-1-attempt-1', namespace: 'agents', uid: 'job-1' },
      resultRef,
      updatedAt: '2026-12-13T11:59:00.000Z',
    }

    // Case A: Body is missing in artifact storage -> receipt alone CANNOT restore it; fails closed without starting step 2!
    const missingBodyHooks: WorkflowDurableExecutionHooks = {
      ensureWorkspace: vi.fn(async () => ({ claimName: 'wf-ws-claim', workspaceUid: WORKSPACE_UID })),
      loadCheckpoint: vi.fn(async (id) => (id.logicalOperationId === opId1 ? step1Checkpoint : null)),
      saveCheckpoint: vi.fn(async () => undefined),
      reconcileStepWrite: vi.fn<WorkflowDurableExecutionHooks['reconcileStepWrite']>(async () => ({
        status: 'not_found',
        activeWriterPresent: false,
      })),
      dispatchStep: vi.fn(),
      readResultBody: vi.fn<NonNullable<WorkflowDurableExecutionHooks['readResultBody']>>(async () => ({
        status: 'missing',
      })),
    }
    const missingFx = makeWorkflowFixture({ durableExecution: missingBodyHooks })
    await missingFx.reconciler.reconcileWorkflowRun(missingFx.kube as never, missingFx.getRun(), 'agents', [])
    expect(missingBodyHooks.dispatchStep).not.toHaveBeenCalled()
    expect(missingFx.statuses.at(-1)).toMatchObject({
      phase: 'Failed',
      reason: 'WorkflowCheckpointBodyMissing',
    })

    // Case B: Body is present and SHA-256 verified -> skips step 1 on restart and dispatches step 2 with priorResultRef!
    const presentBodyHooks: WorkflowDurableExecutionHooks = {
      ensureWorkspace: vi.fn(async () => ({ claimName: 'wf-ws-claim', workspaceUid: WORKSPACE_UID })),
      loadCheckpoint: vi.fn(async (id) => (id.logicalOperationId === opId1 ? step1Checkpoint : null)),
      saveCheckpoint: vi.fn(async () => undefined),
      reconcileStepWrite: vi.fn<WorkflowDurableExecutionHooks['reconcileStepWrite']>(async () => ({
        status: 'not_found',
        activeWriterPresent: false,
      })),
      dispatchStep: vi.fn<NonNullable<WorkflowDurableExecutionHooks['dispatchStep']>>(async (request) => ({
        status: 'dispatched',
        jobRef: { name: request.expectedJobName, namespace: 'agents', uid: 'job-2' },
        restateInvocationId: 'inv-step-2',
      })),
      readResultBody: vi.fn<NonNullable<WorkflowDurableExecutionHooks['readResultBody']>>(async () => ({
        status: 'found',
        body,
      })),
    }
    const resumeFx = makeWorkflowFixture({ durableExecution: presentBodyHooks })
    await resumeFx.reconciler.reconcileWorkflowRun(resumeFx.kube as never, resumeFx.getRun(), 'agents', [])
    expect(presentBodyHooks.dispatchStep).toHaveBeenCalledTimes(1)
    expect(presentBodyHooks.dispatchStep).toHaveBeenCalledWith(
      expect.objectContaining({
        identity: expect.objectContaining({ logicalOperationId: opId2, stepName: 'apply' }),
        priorResultRef: resultRef,
      }),
    )
  })

  it('invokes cancelExecution on deletion and never dispatches subsequent steps', async () => {
    const cancelExecution = vi.fn(async () => undefined)
    const hooks: WorkflowDurableExecutionHooks = {
      ensureWorkspace: vi.fn(async () => ({ claimName: 'wf-ws-claim', workspaceUid: WORKSPACE_UID })),
      loadCheckpoint: vi.fn(async () => null),
      saveCheckpoint: vi.fn(async () => undefined),
      reconcileStepWrite: vi.fn(),
      dispatchStep: vi.fn(),
      cancelExecution,
    }
    const fx = makeWorkflowFixture({
      metadata: { deletionTimestamp: '2026-12-13T12:00:00.000Z' },
      durableExecution: hooks,
    })
    await fx.reconciler.reconcileWorkflowRun(fx.kube as never, fx.getRun(), 'agents', [])

    expect(cancelExecution).toHaveBeenCalledWith({
      namespace: 'agents',
      agentRunName: 'wf-run',
      agentRunUid: RUN_UID,
      logicalOperationId: undefined,
      fence: undefined,
      reason: 'AgentRunDeleting',
    })
    expect(hooks.ensureWorkspace).not.toHaveBeenCalled()
    expect(hooks.dispatchStep).not.toHaveBeenCalled()
  })
})
