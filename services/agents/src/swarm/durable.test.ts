import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { hashAgentRunImmutableSpec } from '../server/agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../server/agents-controller/job-runtime'
import {
  DISPATCHED_BY,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from '../server/durable-agent-run/launch'
import { RESOURCE_MAP } from '../server/kube-types'
import {
  assertSingleSwarmWorkspaceMount,
  assertSwarmInputDigestMatches,
  assertSwarmRunnerFence,
  buildSwarmMemberIdentity,
  buildSwarmWorkspaceBinding,
  computeSwarmMemberInputDigest,
  deriveSwarmOperationId,
  formatSwarmReplayKey,
  reconcileSwarmDurableActivation,
  validateSwarmExecutionConfig,
  validateSwarmOpaqueResultRef,
  validateSwarmWorkspaceClaim,
  verifySwarmResultBody,
  type SwarmDurableExecutionHooks,
  type SwarmOpaqueResultRef,
} from './durable'
import { swarmDurableEnvVars, SWARM_BRIDGE_ENV } from './projection'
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
  SwarmError,
  swarmMemberLabel,
} from './schema'

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

const SWARM_UID = '22222222-3333-4444-8555-666666666666'
const RUN_UID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const BINDING_UUID = '99999999-8888-4777-8666-555555555555'
const PVC_UID = 'swarm-pvc-uid-1'
const INVOCATION_ID = 'inv-swarm-1'
const CLAIM_NAME = 'swarm-abcdef012345678901234567'

const key = { namespace: 'agents', name: 'coord-swarm', uid: SWARM_UID }

describe('Swarm durable member identity, existing workspace reuse, fencing, and opaque result refs', () => {
  it('derives URL-safe K8s-label-safe logical operation IDs even for members with trailing underscores', () => {
    const op1 = deriveSwarmOperationId(CLAIM_NAME, 'worker_', '2')
    const op1Same = deriveSwarmOperationId(CLAIM_NAME, 'worker_', '2')
    const op2 = deriveSwarmOperationId(CLAIM_NAME, 'worker_', '5')

    expect(op1).toBe(op1Same)
    expect(op1).not.toBe(op2)
    expect(encodeURIComponent(op1)).toBe(op1)
    expect(op1.length).toBeLessThanOrEqual(63)
    const replayKey = formatSwarmReplayKey(RUN_UID, op1)
    expect(encodeURIComponent(replayKey)).toBe(replayKey)

    const identity = buildSwarmMemberIdentity({
      key,
      member: 'worker_',
      agentRunName: `${CLAIM_NAME}-1`,
      agentRunUid: RUN_UID,
      runNonce: BINDING_UUID,
      logicalOperationId: op1,
    })
    expect(identity).toMatchObject({
      kind: 'swarm-member',
      swarmUid: SWARM_UID,
      member: 'worker_',
      agentRunUid: RUN_UID,
      logicalOperationId: op1,
    })
  })

  it('reuses the existing Swarm workspace PVC and strictly rejects a second durable checkout mount or standalone PVC', () => {
    const member = {
      name: 'worker_',
      workspaceClaim: CLAIM_NAME,
      workspaceBinding: BINDING_UUID,
      workspaceUid: PVC_UID,
      workspaceMode: 'branch' as const,
      branch: 'codex/swarm-coord-swarm-worker_',
      baseBranch: 'main',
    }
    const binding = buildSwarmWorkspaceBinding(member)
    expect(binding).toMatchObject({
      source: 'swarm-retained-pvc',
      claimName: CLAIM_NAME,
      workspaceUid: PVC_UID,
      mountPath: SWARM_WORKSPACE_PATH,
      checkoutSubPath: 'checkout',
      allocateSecondCheckout: false,
    })

    expect(() => buildSwarmWorkspaceBinding({ ...member, workspaceUid: undefined })).toThrow(SwarmError)
    expect(() =>
      buildSwarmWorkspaceBinding({ ...member, workspaceClaim: 'agentrun-ws-0123456789abcdef01234567' }),
    ).toThrow(SwarmError)

    const validClaim = {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: CLAIM_NAME,
        namespace: 'agents',
        uid: PVC_UID,
        labels: { [SWARM_LABEL]: SWARM_UID, [SWARM_MEMBER]: swarmMemberLabel('worker_') },
        annotations: { [SWARM_WORKSPACE_BINDING]: BINDING_UUID },
      },
      spec: { accessModes: ['ReadWriteOnce'] },
    }
    expect(validateSwarmWorkspaceClaim(validClaim, key, member, PVC_UID)).toEqual({
      claimName: CLAIM_NAME,
      workspaceUid: PVC_UID,
    })
    expect(() =>
      validateSwarmWorkspaceClaim(
        { ...validClaim, metadata: { ...validClaim.metadata, uid: 'different-uid' } },
        key,
        member,
        PVC_UID,
      ),
    ).toThrow(SwarmError)

    const singleWorkspaceJob = {
      spec: {
        template: {
          spec: {
            volumes: [{ name: SWARM_WORKSPACE_VOLUME, persistentVolumeClaim: { claimName: CLAIM_NAME } }],
            containers: [
              {
                name: 'agent-runner',
                volumeMounts: [{ name: SWARM_WORKSPACE_VOLUME, mountPath: SWARM_WORKSPACE_PATH, subPath: 'checkout' }],
              },
            ],
          },
        },
      },
    }
    expect(() => assertSingleSwarmWorkspaceMount(singleWorkspaceJob, binding)).not.toThrow()

    // Rejects a Job that also allocates/mounts the standalone durable-checkout PVC!
    const doubleCheckoutJob = {
      spec: {
        template: {
          spec: {
            volumes: [
              { name: SWARM_WORKSPACE_VOLUME, persistentVolumeClaim: { claimName: CLAIM_NAME } },
              { name: DURABLE_CHECKOUT_VOLUME, persistentVolumeClaim: { claimName: 'agentrun-ws-duplicate' } },
            ],
            containers: [
              {
                name: 'agent-runner',
                volumeMounts: [
                  { name: SWARM_WORKSPACE_VOLUME, mountPath: SWARM_WORKSPACE_PATH, subPath: 'checkout' },
                  { name: DURABLE_CHECKOUT_VOLUME, mountPath: DURABLE_CHECKOUT_MOUNT_PATH, subPath: 'checkout' },
                ],
              },
            ],
          },
        },
      },
    }
    expect(() => assertSingleSwarmWorkspaceMount(doubleCheckoutJob, binding)).toThrow(SwarmError)
  })

  it('binds canonical input digests and detects input/fence conflicts', () => {
    const opId = deriveSwarmOperationId(CLAIM_NAME, 'worker_', '2')
    const member = {
      name: 'worker_',
      provider: 'codex',
      model: 'astra',
      agentRef: 'codex-agent',
      workspaceMode: 'branch' as const,
      workspaceClaim: CLAIM_NAME,
      workspaceBinding: BINDING_UUID,
      workspaceUid: PVC_UID,
      baseBranch: 'main',
      branch: 'codex/swarm-coord-swarm-worker_',
      briefSeq: '2',
    }
    const digest = computeSwarmMemberInputDigest({
      key,
      member,
      logicalOperationId: opId,
      activatedThrough: '2',
      executionMode: 'restate',
      prompt: 'Do assigned work on branch',
    })
    const changed = computeSwarmMemberInputDigest({
      key,
      member: { ...member, model: 'sol' },
      logicalOperationId: opId,
      activatedThrough: '2',
      executionMode: 'restate',
      prompt: 'Do assigned work on branch',
    })
    expect(digest).not.toBe(changed)
    expect(() => assertSwarmInputDigestMatches(opId, digest, changed)).toThrow(SwarmError)

    const activeMember = { workspaceUid: PVC_UID, attempt: 2, run: { operationId: opId } }
    expect(() =>
      assertSwarmRunnerFence(activeMember, {
        workspaceUid: PVC_UID,
        attemptGeneration: 2,
        logicalOperationId: opId,
      }),
    ).not.toThrow()
    expect(() => assertSwarmRunnerFence(activeMember, { workspaceUid: 'other-pvc', attemptGeneration: 2 })).toThrow(
      SwarmError,
    )
    expect(() => assertSwarmRunnerFence(activeMember, { workspaceUid: PVC_UID, attemptGeneration: 1 })).toThrow(
      SwarmError,
    )
    expect(() =>
      assertSwarmRunnerFence(activeMember, {
        workspaceUid: PVC_UID,
        attemptGeneration: 2,
        logicalOperationId: 'other',
      }),
    ).toThrow(SwarmError)
  })

  it('rejects unsupported Swarm execution configurations and missing checkpoint bodies', async () => {
    const stubHooks: SwarmDurableExecutionHooks = {
      reconcileMemberExecution: vi.fn(),
      dispatchMemberExecution: vi.fn(),
      cancelMemberExecution: vi.fn(),
    }
    expect(validateSwarmExecutionConfig({ execution: undefined })).toEqual({ mode: 'standard' })
    expect(validateSwarmExecutionConfig({ execution: 'restate', durableExecution: stubHooks })).toEqual({
      mode: 'restate',
      hooks: stubHooks,
    })
    for (const invalid of [
      { execution: 'restate' },
      { execution: 'temporal', durableExecution: stubHooks },
      { execution: 'RESTATE', durableExecution: stubHooks },
      { execution: 'restate', runtimeType: 'workflow', durableExecution: stubHooks },
      { execution: 'restate', backoffLimit: 0, durableExecution: stubHooks },
    ]) {
      expect(() => validateSwarmExecutionConfig(invalid)).toThrow(SwarmError)
    }

    const opId = deriveSwarmOperationId(CLAIM_NAME, 'worker_', '2')
    const scope = {
      namespace: 'agents',
      agentRunName: `${CLAIM_NAME}-1`,
      agentRunUid: RUN_UID,
      logicalOperationId: opId,
      swarmUid: SWARM_UID,
      member: 'worker_',
    }
    const body = new TextEncoder().encode('{"handoff":"branch-ready"}')
    const ref: SwarmOpaqueResultRef = {
      artifactKey: `agentruns/agents/${CLAIM_NAME}-1/${RUN_UID}/checkpoint.json`,
      sha256: sha256(body),
      bytes: body.byteLength,
      verifiedReadback: true,
      scope,
    }
    expect(validateSwarmOpaqueResultRef(ref, scope)).toEqual(ref)
    expect(
      await verifySwarmResultBody(ref, scope, {
        readResultBody: async () => ({ status: 'missing' }),
      }),
    ).toMatchObject({ ok: false, reason: 'missing_body' })
    expect(
      await verifySwarmResultBody(ref, scope, {
        readResultBody: async () => ({ status: 'found', body }),
      }),
    ).toMatchObject({ ok: true, ref })
  })

  it('exposes durable fencing env vars in SWARM_BRIDGE_ENV', () => {
    const vars = swarmDurableEnvVars({
      workspaceUid: PVC_UID,
      attemptGeneration: 3,
      logicalOperationId: 'sm-12345678-worker_-s2',
    })
    for (const entry of vars) {
      expect(SWARM_BRIDGE_ENV).toContain(entry.name)
    }
  })
})

describe('reconcileSwarmDurableActivation hook', () => {
  const buildActivationFixture = () => {
    const opId = deriveSwarmOperationId(CLAIM_NAME, 'worker_', '2')
    const inputDigest = sha256('swarm-member-canonical-input')
    const runName = `${CLAIM_NAME}-1`
    const jobName = `${runName}-job`
    const runtimeRef = {
      type: 'job',
      name: jobName,
      uid: 'job-uid-1',
      namespace: 'agents',
      workspaceUid: PVC_UID,
      restateInvocationId: INVOCATION_ID,
    }
    const run: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: runName,
        namespace: 'agents',
        uid: RUN_UID,
        resourceVersion: '10',
        deletionTimestamp: null as string | null,
        ownerReferences: [{ apiVersion: SWARM_API_VERSION, kind: 'Swarm', name: key.name, uid: SWARM_UID }],
        labels: { [SWARM_LABEL]: SWARM_UID, [SWARM_MEMBER]: swarmMemberLabel('worker_') },
        annotations: {
          [SWARM_RUN_CONFIG]: BINDING_UUID,
          [SWARM_LOGICAL_OP_ID]: opId,
          [SWARM_INPUT_DIGEST]: inputDigest,
          [SWARM_ATTEMPT_GENERATION]: '1',
          [SWARM_WORKSPACE_UID]: PVC_UID,
        },
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate' } },
      },
      status: { phase: 'Running', runtimeRef, specHash: '' },
    }
    ;(run.status as Record<string, unknown>).specHash = hashAgentRunImmutableSpec(run)

    const job: Record<string, unknown> = {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: jobName,
        namespace: 'agents',
        uid: runtimeRef.uid,
        resourceVersion: '40',
        ownerReferences: [
          { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: runName, uid: RUN_UID },
        ],
        labels: { 'agents.proompteng.ai/agent-run': runName, 'agents.proompteng.ai/run-uid': RUN_UID },
        annotations: {
          [AGENT_RUN_SPEC_HASH_ANNOTATION]: (run.status as Record<string, unknown>).specHash,
          [WORKSPACE_UID]: PVC_UID,
          [RESTATE_INVOCATION]: INVOCATION_ID,
        },
      },
      spec: {
        suspend: true,
        template: {
          spec: {
            volumes: [{ name: SWARM_WORKSPACE_VOLUME, persistentVolumeClaim: { claimName: CLAIM_NAME } }],
            containers: [
              {
                name: 'agent-runner',
                volumeMounts: [{ name: SWARM_WORKSPACE_VOLUME, mountPath: SWARM_WORKSPACE_PATH, subPath: 'checkout' }],
              },
            ],
          },
        },
      },
    }

    const pvc: Record<string, unknown> = {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: CLAIM_NAME,
        namespace: 'agents',
        uid: PVC_UID,
        labels: { [SWARM_LABEL]: SWARM_UID, [SWARM_MEMBER]: swarmMemberLabel('worker_') },
        annotations: { [SWARM_WORKSPACE_BINDING]: BINDING_UUID },
      },
      spec: { accessModes: ['ReadWriteOnce'] },
    }

    const member = {
      name: 'worker_',
      state: 'working' as 'waiting' | 'working' | 'stopped' | 'killed',
      replace: undefined as boolean | undefined,
      workspaceMode: 'branch' as const,
      workspaceClaim: CLAIM_NAME,
      workspaceBinding: BINDING_UUID,
      workspaceUid: PVC_UID,
      branch: 'codex/swarm-coord-swarm-worker_',
      baseBranch: 'main',
      attempt: 1,
      run: {
        name: runName,
        uid: RUN_UID,
        nonce: BINDING_UUID,
        operationId: opId,
        inputDigest,
        restateInvocationId: INVOCATION_ID,
      },
    }

    const kube = {
      get: vi.fn(async (resource: string, name: string) => {
        if (resource === RESOURCE_MAP.AgentRun && name === runName) return structuredClone(run)
        if (resource === 'job' && name === jobName) return structuredClone(job)
        if (resource === RESOURCE_MAP.PersistentVolumeClaim && name === CLAIM_NAME) return structuredClone(pvc)
        return null
      }),
      patch: vi.fn(async () => ({})),
    }

    const invoke = (inv = INVOCATION_ID) =>
      reconcileSwarmDurableActivation({
        kube,
        namespaces: ['agents'],
        identity: { namespace: 'agents', name: runName, uid: RUN_UID },
        invocationId: inv,
        loadActiveAssignment: async () => ({ key, member }),
      })

    return { run, job, pvc, member, kube, invoke }
  }

  it('unsuspends the Swarm durable Job once using the existing Swarm PVC with CAS marker', async () => {
    const fx = buildActivationFixture()
    fx.kube.patch.mockImplementationOnce(async () => {
      ;(fx.job.metadata as { annotations: Record<string, string> }).annotations[DISPATCHED_BY] = INVOCATION_ID
      ;(fx.job.spec as Record<string, unknown>).suspend = false
      throw new Error('lost patch response')
    })

    await expect(fx.invoke()).rejects.toThrow('lost patch response')
    expect(fx.kube.patch).toHaveBeenCalledTimes(1)
    expect(await fx.invoke()).toBe(30000)
    expect(fx.kube.patch).toHaveBeenCalledTimes(1)
  })

  it.each([
    'killed-member',
    'replacing-member',
    'stale-attempt',
    'wrong-operation-id',
    'wrong-input-digest',
    'wrong-workspace-uid',
    'double-checkout',
    'mismatched-invocation',
  ])('fences %s as Superseded without unsuspending the Job', async (scenario) => {
    const fx = buildActivationFixture()
    if (scenario === 'killed-member') fx.member.state = 'killed'
    if (scenario === 'replacing-member') fx.member.replace = true
    if (scenario === 'stale-attempt') fx.member.attempt = 2
    if (scenario === 'wrong-operation-id')
      fx.member.run.operationId = deriveSwarmOperationId(CLAIM_NAME, 'worker_', '9')
    if (scenario === 'wrong-input-digest') fx.member.run.inputDigest = sha256('mutated')
    if (scenario === 'wrong-workspace-uid') fx.member.workspaceUid = 'new-pvc-uid'
    if (scenario === 'double-checkout') {
      const volumes = (fx.job.spec as { template: { spec: { volumes: Record<string, unknown>[] } } }).template.spec
        .volumes
      volumes.push({ name: DURABLE_CHECKOUT_VOLUME, persistentVolumeClaim: { claimName: 'agentrun-ws-extra' } })
    }
    const result = await fx.invoke(scenario === 'mismatched-invocation' ? 'inv-other' : INVOCATION_ID)
    expect(result).toBe('Superseded')
    expect(fx.kube.patch).not.toHaveBeenCalled()
  })

  it('propagates NeedsReconciliation and wakes promptly when a dispatched Swarm Job fails', async () => {
    const fx = buildActivationFixture()
    ;(fx.job.metadata as { annotations: Record<string, string> }).annotations[DISPATCHED_BY] = INVOCATION_ID
    ;(fx.job.spec as Record<string, unknown>).suspend = false
    fx.job.status = { failed: 1, conditions: [{ type: 'Failed', status: 'True' }] }
    expect(await fx.invoke()).toBe(5000)

    ;(fx.run.status as Record<string, unknown>).phase = 'NeedsReconciliation'
    ;(fx.run.status as Record<string, unknown>).reason = 'InterruptedTurnNeedsReconciliation'
    expect(await fx.invoke()).toEqual({
      kind: 'NeedsReconciliation',
      reason: 'InterruptedTurnNeedsReconciliation',
    })
  })
})
