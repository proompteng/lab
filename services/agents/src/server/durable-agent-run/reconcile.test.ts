import { describe, expect, it, vi } from 'vitest'

import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../agents-controller/job-runtime'
import { RESOURCE_MAP } from '../kube-types'
import {
  createExecutionControllerHandler,
  DURABLE_EXECUTION_RECONCILE_PATH,
  toExecutionDecision,
} from './controller-http'
import {
  ATTEMPT_GENERATION,
  ATTEMPT_GENERATION_LABEL,
  CHECKPOINT_ID,
  defaultDurableOperationId,
  DISPATCHED_BY,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_CHECKPOINT_ID_ENV,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  DURABLE_INPUT_DIGEST_ENV,
  DURABLE_OPERATION_ID_ENV,
  DURABLE_RESULT_DIGEST_ENV,
  DURABLE_RESULT_REF_ENV,
  DURABLE_WORKSPACE_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  OPERATION_ID,
  RESTATE_INVOCATION,
  RESULT_DIGEST,
  RESULT_REF,
  WORKSPACE_UID,
} from './launch'
import {
  DURABLE_NEEDS_RECONCILIATION_PHASE,
  reconcileExecution,
  type DurableCheckpointStore,
  type DurableCommittedCheckpoint,
  type DurableExecutionKubeClient,
  type DurablePendingRecovery,
} from './reconcile'
import { DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH, runWorkspaceClaimName } from './workspace'

const RUN_API = 'agents.proompteng.ai/v1alpha1'
const id = { namespace: 'agents', name: 'example', uid: '075d9eab-4230-42d1-80f6-6761f0768d50' }
const invocationId = 'inv_abc123'
const expectedClaimName = runWorkspaceClaimName(id.uid)

const fixture = () => {
  const runtimeRef = {
    type: 'job',
    name: 'example-job',
    uid: 'job-uid',
    namespace: id.namespace,
    workspaceUid: 'pvc-uid',
    restateInvocationId: invocationId,
  }
  const run = {
    apiVersion: RUN_API,
    kind: 'AgentRun',
    metadata: { ...id, resourceVersion: '10', deletionTimestamp: null as string | null },
    spec: { agentRef: { name: 'any-provider' }, runtime: { type: 'job', config: { execution: 'restate' } } },
    status: { phase: 'Running', runtimeRef, specHash: '' },
  }
  run.status.specHash = hashAgentRunImmutableSpec(run)
  const job = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      uid: runtimeRef.uid,
      resourceVersion: '40',
      name: runtimeRef.name,
      namespace: id.namespace,
      ownerReferences: [{ apiVersion: RUN_API, kind: 'AgentRun', name: id.name, uid: id.uid }],
      labels: { 'agents.proompteng.ai/agent-run': id.name, 'agents.proompteng.ai/run-uid': id.uid } as Record<
        string,
        string | undefined
      >,
      annotations: {
        [AGENT_RUN_SPEC_HASH_ANNOTATION]: run.status.specHash,
        [WORKSPACE_UID]: runtimeRef.workspaceUid,
        [RESTATE_INVOCATION]: runtimeRef.restateInvocationId,
        [DISPATCHED_BY]: undefined as string | undefined,
      },
    },
    spec: {
      suspend: true,
      template: {
        spec: {
          containers: [
            {
              name: 'agent-runner',
              volumeMounts: [
                {
                  name: DURABLE_CHECKOUT_VOLUME,
                  mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
                  subPath: DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
                },
              ] as Array<Record<string, unknown>>,
            },
          ],
          volumes: [
            {
              name: DURABLE_CHECKOUT_VOLUME,
              persistentVolumeClaim: { claimName: expectedClaimName, readOnly: false },
            },
          ],
        },
      },
    },
  }
  const pvc = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: expectedClaimName,
      namespace: id.namespace,
      uid: runtimeRef.workspaceUid,
      deletionTimestamp: null as string | null,
      labels: {
        'agents.proompteng.ai/agent-run': id.name,
        'agents.proompteng.ai/run-uid': id.uid,
        'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
      },
      ownerReferences: [{ apiVersion: RUN_API, kind: 'AgentRun', name: id.name, uid: id.uid, controller: true }],
    },
    spec: {
      accessModes: ['ReadWriteOncePod'],
      volumeMode: 'Filesystem',
      storageClassName: 'rook-ceph-block',
      resources: { requests: { storage: '16Gi' } },
    },
    status: { phase: 'Pending' },
  }
  const get = vi.fn(async (kind: string, name: string) => {
    if (kind === RESOURCE_MAP.AgentRun && name === id.name) return structuredClone(run)
    if (kind === 'job' && name === runtimeRef.name) return structuredClone(job)
    if (kind === RESOURCE_MAP.PersistentVolumeClaim && name === expectedClaimName) return structuredClone(pvc)
    throw new Error(`unexpected read: ${kind}/${name}`)
  })
  const patch = vi.fn(async () => ({}))
  const execute = (inv = invocationId) => reconcileExecution({ get, patch }, ['agents'], id, inv)
  return { run, job, pvc, get, patch, execute }
}

describe('durable AgentRun activation', () => {
  it('releases the approved Job once with invocationId CAS marker, even if Restate loses the patch response', async () => {
    const { job, execute, patch } = fixture()
    patch.mockImplementationOnce(async () => {
      job.metadata.annotations[DISPATCHED_BY] = invocationId
      job.spec.suspend = false
      throw new Error('lost response')
    })
    await expect(execute()).rejects.toThrow('lost response')
    expect(patch).toHaveBeenCalledWith('job', 'example-job', 'agents', {
      metadata: { uid: 'job-uid', resourceVersion: '40', annotations: { [DISPATCHED_BY]: invocationId } },
      spec: { suspend: false },
    })
    expect(await execute()).toBeGreaterThan(0)
    job.spec.suspend = true
    expect(await execute()).toBeGreaterThan(0)
    expect(patch).toHaveBeenCalledTimes(1)
  })

  it.each(['Succeeded', 'Failed', 'Cancelled'])('persists %s without re-dispatching', async (phase) => {
    const { run, execute, patch } = fixture()
    run.status.phase = phase
    expect(await execute()).toBe(phase)
    expect(patch).not.toHaveBeenCalled()
  })

  it('waits for acceptance and skips work if deletion wins the authorization race', async () => {
    const { run, execute, patch, get } = fixture()
    run.status.phase = 'Pending'
    expect(await execute()).toBeGreaterThan(0)
    run.status.phase = 'Running'
    const snapshot = structuredClone(run)
    get.mockResolvedValueOnce(snapshot)
    run.metadata.deletionTimestamp = '2026-12-13T00:00:00Z'
    expect(await execute()).toBe('Cancelled')
    expect(patch).not.toHaveBeenCalled()
  })

  it('never performs a cross-namespace read', async () => {
    const { get, patch } = fixture()
    expect(await reconcileExecution({ get, patch }, ['elsewhere'], id, invocationId)).toBe('Superseded')
    expect(get).not.toHaveBeenCalled()
  })

  it('fences a mismatched ctx.request().id invocationId', async () => {
    const { execute, patch } = fixture()
    expect(await execute('inv_other_invocation')).toBe('Superseded')
    expect(await execute('')).toBe('Superseded')
    expect(patch).not.toHaveBeenCalled()
  })

  it.each([
    'run',
    'job',
    'job-missing-uid-label',
    'job-missing-owner',
    'job-extra-owner',
    'job-wrong-owner-apiVersion',
    'claim-uid',
    'claim-name',
    'claim-owner',
    'claim-deleting',
    'claim-mode',
    'checkout-subpath',
    'checkout-readonly',
    'spec',
    'receipt',
    'suspension',
  ])('fences a different or invalid %s', async (key) => {
    const { run, job, pvc, execute, patch } = fixture()
    if (key === 'run') run.metadata.uid = 'different'
    if (key === 'job') job.metadata.uid = 'different'
    if (key === 'job-missing-uid-label') delete job.metadata.labels['agents.proompteng.ai/run-uid']
    if (key === 'job-missing-owner') job.metadata.ownerReferences = []
    if (key === 'job-extra-owner') {
      job.metadata.ownerReferences.push({ apiVersion: RUN_API, kind: 'AgentRun', name: 'other', uid: 'other-uid' })
    }
    if (key === 'job-wrong-owner-apiVersion') job.metadata.ownerReferences[0]!.apiVersion = 'v1'
    if (key === 'claim-uid') pvc.metadata.uid = 'different'
    if (key === 'claim-name') job.spec.template.spec.volumes[0]!.persistentVolumeClaim.claimName = 'foreign-pvc'
    if (key === 'claim-owner') pvc.metadata.ownerReferences[0]!.uid = 'foreign-owner-uid'
    if (key === 'claim-deleting') pvc.metadata.deletionTimestamp = '2026-12-13T00:00:00Z'
    if (key === 'claim-mode') pvc.spec.accessModes = ['ReadWriteOnce']
    if (key === 'checkout-subpath') delete job.spec.template.spec.containers[0]!.volumeMounts[0]!.subPath
    if (key === 'checkout-readonly') job.spec.template.spec.containers[0]!.volumeMounts[0]!.readOnly = true
    if (key === 'spec') run.spec.agentRef.name = 'different'
    if (key === 'receipt') run.status.runtimeRef.restateInvocationId = 'different'
    if (key === 'suspension') job.spec.suspend = false
    expect(await execute()).toBe('Superseded')
    expect(patch).not.toHaveBeenCalled()
  })

  it('retries PVC observed mid-controller-binding transition without releasing a mismatched claim', async () => {
    const { pvc, execute, patch } = fixture()
    const pvcRecord = pvc as Record<string, unknown>
    const meta = pvcRecord.metadata as Record<string, unknown>
    const spec = pvcRecord.spec as Record<string, unknown>
    const status = pvcRecord.status as Record<string, unknown>

    // Normal K8s 1.35 binder transition: spec.volumeName + controller-binding annotations written before status.phase=Bound.
    meta.annotations = {
      'pv.kubernetes.io/bind-completed': 'yes',
      'pv.kubernetes.io/bound-by-controller': 'yes',
    }
    spec.volumeName = 'pvc-pvc-uid-1'
    status.phase = 'Pending'

    expect(await execute()).toBe(1000)
    expect(patch).not.toHaveBeenCalled()

    // Mismatched UID during the same intermediate state is still fenced as Superseded, never retried.
    const wrongUid = fixture()
    const wrongPvc = wrongUid.pvc as Record<string, unknown>
    ;(wrongPvc.metadata as Record<string, unknown>).uid = 'wrong-pvc-uid'
    ;(wrongPvc.metadata as Record<string, unknown>).annotations = {
      'pv.kubernetes.io/bind-completed': 'yes',
      'pv.kubernetes.io/bound-by-controller': 'yes',
    }
    ;(wrongPvc.spec as Record<string, unknown>).volumeName = 'pvc-wrong-pvc-uid'
    ;(wrongPvc.status as Record<string, unknown>).phase = 'Pending'
    expect(await wrongUid.execute()).toBe('Superseded')
    expect(wrongUid.patch).not.toHaveBeenCalled()

    // Once Kubernetes updates status.phase to Bound, the next retry unsuspends the Job.
    status.phase = 'Bound'
    expect(await execute()).toBe(5000)
    expect(patch).toHaveBeenCalledTimes(1)
  })
})

const VALID_RESULT_DIGEST = 'd'.repeat(64)
const VALID_RESULT_REF = `artifact://agents/${id.uid}/checkpoints/cp-1`

const makeCommittedCheckpoint = (
  specHash: string,
  overrides: Partial<DurableCommittedCheckpoint> = {},
): DurableCommittedCheckpoint => ({
  checkpointId: 'cp-1',
  replayIdentity: {
    agentRunUid: id.uid,
    operationId: defaultDurableOperationId(id.uid),
  },
  inputDigest: specHash,
  fence: {
    agentRunUid: id.uid,
    workspaceUid: 'pvc-uid',
    attemptGeneration: 1,
  },
  result: {
    ref: VALID_RESULT_REF,
    digest: VALID_RESULT_DIGEST,
    bodyAvailable: true,
  },
  committedAt: '2026-12-13T21:00:00Z',
  ...overrides,
})

const makeRecoveryFixture = (options: { maxRecoveryAttempts?: number } = {}) => {
  const baseRun = {
    apiVersion: RUN_API,
    kind: 'AgentRun',
    metadata: { ...id, resourceVersion: '10', deletionTimestamp: null as string | null },
    spec: {
      agentRef: { name: 'any-provider' },
      runtime: {
        type: 'job',
        config: {
          execution: 'restate',
          ...(options.maxRecoveryAttempts !== undefined ? { maxRecoveryAttempts: options.maxRecoveryAttempts } : {}),
        },
      },
    },
  }
  const specHash = hashAgentRunImmutableSpec(baseRun)
  const initialOpId = defaultDurableOperationId(id.uid)
  const run: Record<string, unknown> = {
    ...baseRun,
    status: {
      phase: 'Running',
      specHash,
      runtimeRef: {
        type: 'job',
        name: 'example-job',
        uid: 'job-uid-1',
        namespace: id.namespace,
        workspaceUid: 'pvc-uid',
        restateInvocationId: invocationId,
        attemptGeneration: 1,
        operationId: initialOpId,
        inputDigest: specHash,
        jobObservedAt: '2026-12-13T20:59:00Z',
      } as Record<string, unknown>,
    } as Record<string, unknown>,
  }

  const jobs = new Map<string, Record<string, unknown>>()
  const makeJob = (input: {
    name: string
    uid: string
    resourceVersion: string
    attemptGeneration: number
    operationId: string
    suspend: boolean
    dispatched?: string
    failed?: boolean
    failedReason?: string
    failedMessage?: string
    active?: number
    terminating?: number
    checkpoint?: { id: string; ref: string; digest: string }
    backoffLimit?: number
  }): Record<string, unknown> => ({
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      uid: input.uid,
      resourceVersion: input.resourceVersion,
      name: input.name,
      namespace: id.namespace,
      ownerReferences: [{ apiVersion: RUN_API, kind: 'AgentRun', name: id.name, uid: id.uid }],
      labels: {
        'agents.proompteng.ai/agent-run': id.name,
        'agents.proompteng.ai/run-uid': id.uid,
        [ATTEMPT_GENERATION_LABEL]: String(input.attemptGeneration),
      },
      annotations: {
        [AGENT_RUN_SPEC_HASH_ANNOTATION]: specHash,
        [WORKSPACE_UID]: 'pvc-uid',
        [RESTATE_INVOCATION]: invocationId,
        [ATTEMPT_GENERATION]: String(input.attemptGeneration),
        [OPERATION_ID]: input.operationId,
        ...(input.dispatched ? { [DISPATCHED_BY]: input.dispatched } : {}),
        ...(input.checkpoint
          ? {
              [CHECKPOINT_ID]: input.checkpoint.id,
              [RESULT_REF]: input.checkpoint.ref,
              [RESULT_DIGEST]: input.checkpoint.digest,
            }
          : {}),
      },
    },
    spec: {
      suspend: input.suspend,
      backoffLimit: input.backoffLimit ?? 0,
      template: {
        spec: {
          containers: [
            {
              name: 'agent-runner',
              env: [
                { name: DURABLE_WORKSPACE_ENV, value: DURABLE_CHECKOUT_MOUNT_PATH },
                { name: DURABLE_WORKSPACE_UID_ENV, value: 'pvc-uid' },
                { name: DURABLE_ATTEMPT_GENERATION_ENV, value: String(input.attemptGeneration) },
                { name: DURABLE_OPERATION_ID_ENV, value: input.operationId },
                { name: DURABLE_INPUT_DIGEST_ENV, value: specHash },
                ...(input.checkpoint
                  ? [
                      { name: DURABLE_CHECKPOINT_ID_ENV, value: input.checkpoint.id },
                      { name: DURABLE_RESULT_REF_ENV, value: input.checkpoint.ref },
                      { name: DURABLE_RESULT_DIGEST_ENV, value: input.checkpoint.digest },
                    ]
                  : []),
              ],
              volumeMounts: [
                {
                  name: DURABLE_CHECKOUT_VOLUME,
                  mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
                  subPath: DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
                },
              ],
            },
          ],
          volumes: [
            {
              name: DURABLE_CHECKOUT_VOLUME,
              persistentVolumeClaim: { claimName: expectedClaimName, readOnly: false },
            },
          ],
        },
      },
    },
    status: {
      active: input.active ?? 0,
      terminating: input.terminating ?? 0,
      ...(input.failed
        ? {
            failed: 1,
            conditions: [
              {
                type: 'Failed',
                status: 'True',
                reason: input.failedReason ?? 'PodFailurePolicy',
                message: input.failedMessage ?? 'Pod failed due to DisruptionTarget condition',
              },
            ],
          }
        : {}),
    },
  })

  jobs.set(
    'example-job',
    makeJob({
      name: 'example-job',
      uid: 'job-uid-1',
      resourceVersion: '40',
      attemptGeneration: 1,
      operationId: initialOpId,
      suspend: false,
      dispatched: invocationId,
      failed: true,
    }),
  )

  let pods: Record<string, unknown>[] = [
    {
      metadata: {
        name: 'example-job-pod-1',
        uid: 'pod-uid-1',
        namespace: id.namespace,
        labels: {
          'job-name': 'example-job',
          'agents.proompteng.ai/run-uid': id.uid,
          [ATTEMPT_GENERATION_LABEL]: '1',
        },
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
      },
      status: {
        phase: 'Failed',
        reason: 'Evicted',
        message: 'Node was drained',
        conditions: [{ type: 'DisruptionTarget', status: 'True', reason: 'EvictionByEvictionAPI' }],
        containerStatuses: [
          {
            name: 'agent-runner',
            state: { terminated: { exitCode: 143, reason: 'Error' } },
          },
        ],
      },
    },
  ]

  let pvc: Record<string, unknown> | null = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: expectedClaimName,
      namespace: id.namespace,
      uid: 'pvc-uid',
      deletionTimestamp: null as string | null,
      labels: {
        'agents.proompteng.ai/agent-run': id.name,
        'agents.proompteng.ai/run-uid': id.uid,
        'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
      },
      ownerReferences: [{ apiVersion: RUN_API, kind: 'AgentRun', name: id.name, uid: id.uid, controller: true }],
    },
    spec: {
      accessModes: ['ReadWriteOncePod'],
      volumeMode: 'Filesystem',
      storageClassName: 'rook-ceph-block',
      resources: { requests: { storage: '16Gi' } },
    },
    status: { phase: 'Bound' },
  }

  let podLogs = ''
  let rvSeq = 10

  const get = vi.fn(async (kind: string, name: string) => {
    if (kind === RESOURCE_MAP.AgentRun && name === id.name) return structuredClone(run)
    if (kind === 'job') {
      const found = jobs.get(name)
      return found ? structuredClone(found) : null
    }
    if (kind === RESOURCE_MAP.PersistentVolumeClaim && name === expectedClaimName) {
      return pvc ? structuredClone(pvc) : null
    }
    return null
  })
  const list = vi.fn(async (kind: string) => {
    if (kind === 'pods') return { items: structuredClone(pods) }
    return { items: [] }
  })
  const logs = vi.fn(async () => podLogs)
  const patch = vi.fn(async (kind: string, name: string, _ns: string, body: Record<string, unknown>) => {
    if (kind === 'job') {
      const target = jobs.get(name)
      if (!target) throw new Error(`missing job ${name}`)
      const targetMeta = target.metadata as Record<string, unknown>
      const patchMeta = (body.metadata ?? {}) as Record<string, unknown>
      if (patchMeta.uid && patchMeta.uid !== targetMeta.uid) throw new Error('uid mismatch')
      if (patchMeta.resourceVersion && patchMeta.resourceVersion !== targetMeta.resourceVersion) {
        throw Object.assign(new Error('conflict'), { code: 409 })
      }
      targetMeta.annotations = {
        ...(targetMeta.annotations as Record<string, unknown> | undefined),
        ...(patchMeta.annotations as Record<string, unknown> | undefined),
      }
      if (body.spec) {
        target.spec = {
          ...(target.spec as Record<string, unknown> | undefined),
          ...(body.spec as Record<string, unknown>),
        }
      }
      rvSeq += 1
      targetMeta.resourceVersion = String(rvSeq)
      return structuredClone(target)
    }
    return {}
  })
  const applyStatus = vi.fn(async (resource: Record<string, unknown>) => {
    const meta = resource.metadata as Record<string, unknown>
    const currentMeta = run.metadata as Record<string, unknown>
    if (meta.resourceVersion !== currentMeta.resourceVersion) {
      throw Object.assign(new Error('status conflict'), { code: 409 })
    }
    const incomingStatus = structuredClone(resource.status as Record<string, unknown>)
    const incomingRef = incomingStatus.runtimeRef as Record<string, unknown> | undefined
    if (incomingRef && incomingRef.recovery === null) delete incomingRef.recovery
    run.status = incomingStatus
    rvSeq += 1
    currentMeta.resourceVersion = String(rvSeq)
    return structuredClone(run)
  })

  const kube: DurableExecutionKubeClient = { get, list, logs, patch, applyStatus }
  return {
    run,
    specHash,
    initialOpId,
    jobs,
    makeJob,
    kube,
    get,
    list,
    logs,
    patch,
    applyStatus,
    setPods: (next: Record<string, unknown>[]) => {
      pods = next
    },
    setPvc: (next: Record<string, unknown> | null) => {
      pvc = next
    },
    setPodLogs: (next: string) => {
      podLogs = next
    },
  }
}

describe('durable AgentRun recovery orchestration', () => {
  it('enforces stop proof, fences attempt 2, survives lost ACKs on fence/status/dispatch, and unsuspends replacement once', async () => {
    const fx = makeRecoveryFixture({ maxRecoveryAttempts: 2 })
    const fencedByGen = new Map<number, string>()
    let failNextFenceAck = true

    const checkpointStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
        kind: 'resumable',
        checkpoint: makeCommittedCheckpoint(fx.specHash),
        nextOperationId: 'op-step-2',
        nextInputDigest: fx.specHash,
      })),
      verifyResultBody: vi.fn(async () => true),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(async (req) => {
        const key = `${req.agentRunUid}:${req.workspaceUid}:${req.operationId}:${req.inputDigest}:${req.checkpointId}`
        const existing = fencedByGen.get(req.nextAttemptGeneration)
        if (existing && existing !== key) {
          return { ok: false as const, reason: 'conflict' as const, message: 'conflicting fence request' }
        }
        fencedByGen.set(req.nextAttemptGeneration, key)
        if (failNextFenceAck) {
          failNextFenceAck = false
          throw new Error('fence response lost in transit')
        }
        return {
          ok: true as const,
          fence: {
            agentRunUid: req.agentRunUid,
            workspaceUid: req.workspaceUid,
            attemptGeneration: req.nextAttemptGeneration,
          },
        }
      }),
    }

    // 1. Stop proof pending while previous Pod is still Running/Terminating -> waits without inspecting or fencing.
    fx.setPods([
      {
        metadata: {
          name: 'example-job-pod-1',
          uid: 'pod-uid-1',
          deletionTimestamp: '2026-12-13T21:00:01Z',
          labels: {
            'job-name': 'example-job',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '1',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
        },
        status: {
          phase: 'Running',
          conditions: [{ type: 'DisruptionTarget', status: 'True' }],
          containerStatuses: [{ name: 'agent-runner', state: { running: { startedAt: '2026-12-13T20:59:05Z' } } }],
        },
      },
    ])
    expect(await reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore })).toBe(2000)
    expect(checkpointStore.inspectRecovery).not.toHaveBeenCalled()
    expect(checkpointStore.fenceAttempt).not.toHaveBeenCalled()
    expect(fx.applyStatus).not.toHaveBeenCalled()

    // 2. Previous Pod finishes terminating -> fenceAttempt succeeds in store but loses ACK.
    fx.setPods([
      {
        metadata: {
          name: 'example-job-pod-1',
          uid: 'pod-uid-1',
          labels: {
            'job-name': 'example-job',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '1',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
        },
        status: {
          phase: 'Failed',
          reason: 'Evicted',
          conditions: [{ type: 'DisruptionTarget', status: 'True' }],
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143, reason: 'Error' } } }],
        },
      },
    ])
    await expect(reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore })).rejects.toThrow(
      'fence response lost',
    )
    expect(fx.applyStatus).not.toHaveBeenCalled()

    // 3. Retry reuses identical fence request idempotently; simulate lost ACK on applyStatus committing runtimeRef.recovery.
    const realApplyStatus = fx.applyStatus.getMockImplementation()!
    fx.applyStatus.mockImplementationOnce(async (resource) => {
      await realApplyStatus(resource)
      throw new Error('status commit response lost')
    })
    await expect(reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore })).rejects.toThrow(
      'status commit response lost',
    )
    const committedRecovery = ((fx.run.status as Record<string, unknown>).runtimeRef as Record<string, unknown>)
      .recovery as DurablePendingRecovery
    expect(committedRecovery).toMatchObject({
      fromAttemptGeneration: 1,
      targetAttemptGeneration: 2,
      operationId: 'op-step-2',
      inputDigest: fx.specHash,
      checkpointId: 'cp-1',
      resultRef: VALID_RESULT_REF,
      resultDigest: VALID_RESULT_DIGEST,
      workspaceUid: 'pvc-uid',
      restateInvocationId: invocationId,
    })

    // 4. Retry after lost status ACK observes committed runtimeRef.recovery and waits WITHOUT re-fencing or incrementing to 3!
    const fenceCallsAfterCommit = vi.mocked(checkpointStore.fenceAttempt).mock.calls.length
    expect(await reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore })).toBe(1000)
    expect(checkpointStore.fenceAttempt).toHaveBeenCalledTimes(fenceCallsAfterCommit)

    // 5. Controller creates suspended attempt-2 Job and advances status.runtimeRef.
    fx.jobs.set(
      'example-job-a2',
      fx.makeJob({
        name: 'example-job-a2',
        uid: 'job-uid-2',
        resourceVersion: '60',
        attemptGeneration: 2,
        operationId: 'op-step-2',
        suspend: true,
        checkpoint: { id: 'cp-1', ref: VALID_RESULT_REF, digest: VALID_RESULT_DIGEST },
      }),
    )
    ;(fx.run.status as Record<string, unknown>).runtimeRef = {
      type: 'job',
      name: 'example-job-a2',
      uid: 'job-uid-2',
      namespace: id.namespace,
      workspaceUid: 'pvc-uid',
      restateInvocationId: invocationId,
      attemptGeneration: 2,
      operationId: 'op-step-2',
      inputDigest: fx.specHash,
      resumeCheckpointId: 'cp-1',
      resumeResultRef: VALID_RESULT_REF,
      resumeResultDigest: VALID_RESULT_DIGEST,
      recoveryAttempts: 1,
    }

    // 6. Replacement Job dispatch loses patch ACK -> retry sees DISPATCHED_BY and never double-patches!
    const realPatch = fx.patch.getMockImplementation()!
    fx.patch.mockImplementationOnce(async (kind, name, ns, body) => {
      await realPatch(kind, name, ns, body)
      throw new Error('replacement unsuspend ACK lost')
    })
    await expect(reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore })).rejects.toThrow(
      'replacement unsuspend ACK lost',
    )
    expect(fx.patch).toHaveBeenCalledTimes(1)
    expect(fx.patch).toHaveBeenCalledWith('job', 'example-job-a2', 'agents', {
      metadata: { uid: 'job-uid-2', resourceVersion: '60', annotations: { [DISPATCHED_BY]: invocationId } },
      spec: { suspend: false },
    })
    expect(await reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore })).toBe(30000)
    expect(fx.patch).toHaveBeenCalledTimes(1)
  })

  it('preserves logical operationId across retries and rejects operationId drift without checkpoint advancement', async () => {
    const fx = makeRecoveryFixture({ maxRecoveryAttempts: 3 })
    const runtimeRef = (fx.run.status as Record<string, unknown>).runtimeRef as Record<string, unknown>
    runtimeRef.name = 'example-job-a2'
    runtimeRef.uid = 'job-uid-2'
    runtimeRef.attemptGeneration = 2
    runtimeRef.operationId = 'op-step-2'
    runtimeRef.resumeCheckpointId = 'cp-1'
    runtimeRef.resumeResultRef = VALID_RESULT_REF
    runtimeRef.resumeResultDigest = VALID_RESULT_DIGEST

    fx.jobs.set(
      'example-job-a2',
      fx.makeJob({
        name: 'example-job-a2',
        uid: 'job-uid-2',
        resourceVersion: '70',
        attemptGeneration: 2,
        operationId: 'op-step-2',
        suspend: false,
        dispatched: invocationId,
        failed: true,
        checkpoint: { id: 'cp-1', ref: VALID_RESULT_REF, digest: VALID_RESULT_DIGEST },
      }),
    )
    fx.setPods([
      {
        metadata: {
          name: 'example-job-a2-pod-1',
          uid: 'pod-uid-2',
          labels: {
            'job-name': 'example-job-a2',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '2',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job-a2', uid: 'job-uid-2' }],
        },
        status: {
          phase: 'Failed',
          reason: 'Evicted',
          conditions: [{ type: 'DisruptionTarget', status: 'True' }],
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143 } } }],
        },
      },
    ])

    // Drift: same checkpoint cp-1 but minted a brand new operationId op-step-3 -> NeedsReconciliation!
    const driftingStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
        kind: 'resumable',
        checkpoint: makeCommittedCheckpoint(fx.specHash),
        nextOperationId: 'op-step-3',
        nextInputDigest: fx.specHash,
      })),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
    }
    const drifted = await reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore: driftingStore })
    expect(drifted).toEqual({ kind: 'NeedsReconciliation', reason: 'OperationIdentityMismatch' })
    expect(driftingStore.fenceAttempt).not.toHaveBeenCalled()

    // Preserved: same checkpoint cp-1 AND same operationId op-step-2 -> authorizes attempt 3!
    const fxOk = makeRecoveryFixture({ maxRecoveryAttempts: 3 })
    const okRef = (fxOk.run.status as Record<string, unknown>).runtimeRef as Record<string, unknown>
    Object.assign(okRef, {
      name: 'example-job-a2',
      uid: 'job-uid-2',
      attemptGeneration: 2,
      operationId: 'op-step-2',
      resumeCheckpointId: 'cp-1',
      resumeResultRef: VALID_RESULT_REF,
      resumeResultDigest: VALID_RESULT_DIGEST,
    })
    fxOk.jobs.set(
      'example-job-a2',
      fxOk.makeJob({
        name: 'example-job-a2',
        uid: 'job-uid-2',
        resourceVersion: '70',
        attemptGeneration: 2,
        operationId: 'op-step-2',
        suspend: false,
        dispatched: invocationId,
        failed: true,
        checkpoint: { id: 'cp-1', ref: VALID_RESULT_REF, digest: VALID_RESULT_DIGEST },
      }),
    )
    fxOk.setPods([
      {
        metadata: {
          name: 'example-job-a2-pod-1',
          uid: 'pod-uid-2',
          labels: {
            'job-name': 'example-job-a2',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '2',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job-a2', uid: 'job-uid-2' }],
        },
        status: {
          phase: 'Failed',
          reason: 'Evicted',
          conditions: [{ type: 'DisruptionTarget', status: 'True' }],
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143 } } }],
        },
      },
    ])
    const preservingStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
        kind: 'resumable',
        checkpoint: makeCommittedCheckpoint(fxOk.specHash),
        nextOperationId: 'op-step-2',
        nextInputDigest: fxOk.specHash,
      })),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(async (req) => ({
        ok: true,
        fence: {
          agentRunUid: req.agentRunUid,
          workspaceUid: req.workspaceUid,
          attemptGeneration: req.nextAttemptGeneration,
        },
      })),
    }
    expect(
      await reconcileExecution(fxOk.kube, ['agents'], id, invocationId, { checkpointStore: preservingStore }),
    ).toBe(1000)
    expect(preservingStore.fenceAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        previousAttemptGeneration: 2,
        nextAttemptGeneration: 3,
        operationId: 'op-step-2',
        checkpointId: 'cp-1',
      }),
    )
  })

  it.each([
    {
      label: 'no checkpoint store wired',
      store: undefined,
      expectedReason: 'NoCommittedCheckpoint',
    },
    {
      label: 'no committed checkpoint available',
      store: (): DurableCheckpointStore => ({
        inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({ kind: 'none' })),
        fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
      }),
      expectedReason: 'NoCommittedCheckpoint',
    },
    {
      label: 'interrupted turn must not be blindly repeated',
      store: (): DurableCheckpointStore => ({
        inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
          kind: 'interrupted_turn',
          operationId: 'op-turn-1',
          reason: 'Turn was active when pod was evicted',
        })),
        fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
      }),
      expectedReason: 'InterruptedTurnNeedsReconciliation',
    },
    {
      label: 'write with unknown outcome must never be blindly repeated',
      store: (): DurableCheckpointStore => ({
        inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
          kind: 'unknown_write_outcome',
          operationId: 'op-write-1',
          reason: 'External write ack was not observed before disruption',
        })),
        fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
      }),
      expectedReason: 'UnknownWriteOutcome',
    },
    {
      label: 'receipt alone with bodyAvailable=false cannot restore missing body',
      store: (specHash: string): DurableCheckpointStore => ({
        inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
          kind: 'resumable',
          checkpoint: makeCommittedCheckpoint(specHash, {
            result: { ref: VALID_RESULT_REF, digest: VALID_RESULT_DIGEST, bodyAvailable: false },
          }),
          nextOperationId: 'op-step-2',
          nextInputDigest: specHash,
        })),
        fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
      }),
      expectedReason: 'CheckpointBodyMissing',
    },
    {
      label: 'verifyResultBody fails when body is missing from artifact storage',
      store: (specHash: string): DurableCheckpointStore => ({
        inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
          kind: 'resumable',
          checkpoint: makeCommittedCheckpoint(specHash),
          nextOperationId: 'op-step-2',
          nextInputDigest: specHash,
        })),
        verifyResultBody: vi.fn(async () => false),
        fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
      }),
      expectedReason: 'CheckpointBodyMissing',
    },
    {
      label: 'canonical input digest mismatch triggers conflict detection',
      store: (specHash: string): DurableCheckpointStore => ({
        inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
          kind: 'resumable',
          checkpoint: makeCommittedCheckpoint('f'.repeat(64)),
          nextOperationId: 'op-step-2',
          nextInputDigest: specHash,
        })),
        fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
      }),
      expectedReason: 'CheckpointInputConflict',
    },
    {
      label: 'attempt fence conflict blocks duplicate live writer',
      store: (specHash: string): DurableCheckpointStore => ({
        inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
          kind: 'resumable',
          checkpoint: makeCommittedCheckpoint(specHash),
          nextOperationId: 'op-step-2',
          nextInputDigest: specHash,
        })),
        fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(async () => ({
          ok: false,
          reason: 'stale_generation',
          message: 'generation 2 already fenced by newer authority',
        })),
      }),
      expectedReason: 'AttemptFenceConflict',
    },
  ])('transitions to NeedsReconciliation ($label)', async ({ store, expectedReason }) => {
    const fx = makeRecoveryFixture()
    const resolvedStore = typeof store === 'function' ? store(fx.specHash) : store

    // Simulate lost ACK on the NeedsReconciliation status write as well.
    const realApplyStatus = fx.applyStatus.getMockImplementation()!
    fx.applyStatus.mockImplementationOnce(async (resource) => {
      await realApplyStatus(resource)
      throw new Error('needs-reconciliation status ACK lost')
    })

    await expect(
      reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore: resolvedStore }),
    ).rejects.toThrow('needs-reconciliation status ACK lost')
    expect((fx.run.status as Record<string, unknown>).phase).toBe(DURABLE_NEEDS_RECONCILIATION_PHASE)
    expect((fx.run.status as Record<string, unknown>).reason).toBe(expectedReason)

    // Retry observes persisted NeedsReconciliation and returns cleanly without writing again.
    expect(await reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore: resolvedStore })).toEqual(
      {
        kind: 'NeedsReconciliation',
        reason: expectedReason,
      },
    )
    expect(fx.applyStatus).toHaveBeenCalledTimes(1)
  })

  it('transitions to NeedsReconciliation when stop proof is unavailable, retry budget is exhausted, or workspace PVC is broken', async () => {
    // 1. Unknown Pod phase (node lost) -> StopProofUnavailable without fencing.
    const fxUnknown = makeRecoveryFixture()
    const store = { inspectRecovery: vi.fn(), fenceAttempt: vi.fn() } satisfies DurableCheckpointStore
    fxUnknown.setPods([
      {
        metadata: {
          name: 'example-job-pod-1',
          uid: 'pod-uid-1',
          labels: {
            'job-name': 'example-job',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '1',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
        },
        status: { phase: 'Unknown', reason: 'NodeLost' },
      },
    ])
    expect(await reconcileExecution(fxUnknown.kube, ['agents'], id, invocationId, { checkpointStore: store })).toEqual({
      kind: 'NeedsReconciliation',
      reason: 'StopProofUnavailable',
    })
    expect(store.inspectRecovery).not.toHaveBeenCalled()
    expect(store.fenceAttempt).not.toHaveBeenCalled()

    // 2. Retry budget exhausted (maxRecoveryAttempts: 0) -> RecoveryBudgetExhausted.
    const fxBudget = makeRecoveryFixture({ maxRecoveryAttempts: 0 })
    expect(await reconcileExecution(fxBudget.kube, ['agents'], id, invocationId, { checkpointStore: store })).toEqual({
      kind: 'NeedsReconciliation',
      reason: 'RecoveryBudgetExhausted',
    })
    expect(store.inspectRecovery).not.toHaveBeenCalled()

    // 3. Pinned workspace PVC lost -> WorkspaceBindingBroken.
    const fxPvc = makeRecoveryFixture()
    fxPvc.setPvc(null)
    expect(await reconcileExecution(fxPvc.kube, ['agents'], id, invocationId, { checkpointStore: store })).toEqual({
      kind: 'NeedsReconciliation',
      reason: 'WorkspaceBindingBroken',
    })
    expect(store.inspectRecovery).not.toHaveBeenCalled()
  })

  it('distinguishes provider terminal failure and cancellation from recoverable infrastructure loss', async () => {
    const store = { inspectRecovery: vi.fn(), fenceAttempt: vi.fn() } satisfies DurableCheckpointStore

    // 1. Plain non-zero container exit without disruption -> terminal Failed.
    const fxExit = makeRecoveryFixture()
    fxExit.jobs.set(
      'example-job',
      fxExit.makeJob({
        name: 'example-job',
        uid: 'job-uid-1',
        resourceVersion: '40',
        attemptGeneration: 1,
        operationId: fxExit.initialOpId,
        suspend: false,
        dispatched: invocationId,
        failed: true,
        failedReason: 'PodFailurePolicy',
        failedMessage: 'Container agent-runner failed with exit code 1',
      }),
    )
    fxExit.setPods([
      {
        metadata: {
          name: 'example-job-pod-1',
          uid: 'pod-uid-1',
          labels: { 'job-name': 'example-job', 'agents.proompteng.ai/run-uid': id.uid },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
        },
        status: {
          phase: 'Failed',
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 1, reason: 'Error' } } }],
        },
      },
    ])
    expect(await reconcileExecution(fxExit.kube, ['agents'], id, invocationId, { checkpointStore: store })).toBe(
      'Failed',
    )
    expect((fxExit.run.status as Record<string, unknown>).phase).toBe('Failed')
    expect(store.inspectRecovery).not.toHaveBeenCalled()

    // 2. Provider auth/capacity failure in logs wins even if pod was disrupted -> terminal Failed.
    const fxQuota = makeRecoveryFixture()
    fxQuota.setPodLogs('Error: insufficient_quota - you have hit your usage limit\n')
    expect(await reconcileExecution(fxQuota.kube, ['agents'], id, invocationId, { checkpointStore: store })).toBe(
      'Failed',
    )
    expect((fxQuota.run.status as Record<string, unknown>).reason).toBe('ProviderCapacityExhausted')
    expect(store.inspectRecovery).not.toHaveBeenCalled()

    // 3. Checkpoint store reports provider terminal failure -> terminal Failed (never retried).
    const fxCheckpointFail = makeRecoveryFixture()
    const providerFailStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
        kind: 'provider_terminal_failure',
        reason: 'ProviderRejectedRequest',
        message: 'Provider rejected the model request permanently',
      })),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
    }
    expect(
      await reconcileExecution(fxCheckpointFail.kube, ['agents'], id, invocationId, {
        checkpointStore: providerFailStore,
      }),
    ).toBe('Failed')
    expect((fxCheckpointFail.run.status as Record<string, unknown>).reason).toBe('ProviderRejectedRequest')
    expect(providerFailStore.fenceAttempt).not.toHaveBeenCalled()

    // 4. Deletion winning the race before fenceAttempt cancels without fencing.
    const fxCancel = makeRecoveryFixture()
    const cancelStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => {
        ;(fxCancel.run.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T21:05:00Z'
        return {
          kind: 'resumable',
          checkpoint: makeCommittedCheckpoint(fxCancel.specHash),
          nextOperationId: 'op-step-2',
          nextInputDigest: fxCancel.specHash,
        }
      }),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
    }
    expect(
      await reconcileExecution(fxCancel.kube, ['agents'], id, invocationId, { checkpointStore: cancelStore }),
    ).toBe('Cancelled')
    expect(cancelStore.fenceAttempt).not.toHaveBeenCalled()
  })

  it('fences invalid or unfenced replacement Jobs and maps needs_reconciliation over controller HTTP', async () => {
    // Unfenced replacement Job with backoffLimit: 1 is rejected as Superseded without unsuspending.
    const fx = makeRecoveryFixture()
    ;(fx.run.status as Record<string, unknown>).runtimeRef = {
      type: 'job',
      name: 'example-job-a2',
      uid: 'job-uid-2',
      namespace: id.namespace,
      workspaceUid: 'pvc-uid',
      restateInvocationId: invocationId,
      attemptGeneration: 2,
      operationId: 'op-step-2',
      inputDigest: fx.specHash,
      resumeCheckpointId: 'cp-1',
      resumeResultRef: VALID_RESULT_REF,
      resumeResultDigest: VALID_RESULT_DIGEST,
    }
    fx.jobs.set(
      'example-job-a2',
      fx.makeJob({
        name: 'example-job-a2',
        uid: 'job-uid-2',
        resourceVersion: '80',
        attemptGeneration: 2,
        operationId: 'op-step-2',
        suspend: true,
        backoffLimit: 1,
        checkpoint: { id: 'cp-1', ref: VALID_RESULT_REF, digest: VALID_RESULT_DIGEST },
      }),
    )
    expect(await reconcileExecution(fx.kube, ['agents'], id, invocationId)).toBe('Superseded')
    expect(fx.patch).not.toHaveBeenCalled()

    // Controller HTTP endpoint maps NeedsReconciliation cleanly.
    expect(toExecutionDecision({ kind: 'NeedsReconciliation', reason: 'CheckpointBodyMissing' })).toEqual({
      outcome: 'needs_reconciliation',
      reason: 'CheckpointBodyMissing',
    })

    const fxHttp = makeRecoveryFixture()
    const handler = createExecutionControllerHandler({
      kube: fxHttp.kube,
      namespaces: ['agents'],
      verifyAuth: async () => true,
      checkpointStore: {
        inspectRecovery: async () => ({
          kind: 'interrupted_turn',
          operationId: 'op-1',
          reason: 'Turn interrupted during eviction',
        }),
        fenceAttempt: vi.fn(),
      },
    })
    const response = await handler(
      new Request(`http://agents-controllers-execution:8093${DURABLE_EXECUTION_RECONCILE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...id, invocationId }),
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      outcome: 'needs_reconciliation',
      reason: 'InterruptedTurnNeedsReconciliation',
    })
  })

  it('treats an orphaned terminal Pod stuck on deletionTimestamp/job-tracking as stopped once sandbox teardown finishes', async () => {
    const fx = makeRecoveryFixture()
    fx.jobs.delete('example-job')
    const store = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({ kind: 'none' })),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(),
    }

    // 1. Failed Pod with deletionTimestamp still waiting on sandbox teardown (PodReadyToStartContainers=True) -> stays pending.
    fx.setPods([
      {
        metadata: {
          name: 'example-job-pod-1',
          uid: 'pod-uid-1',
          deletionTimestamp: '2026-12-28T10:22:49Z',
          finalizers: ['batch.kubernetes.io/job-tracking'],
          labels: {
            'job-name': 'example-job',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '1',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
        },
        status: {
          phase: 'Failed',
          conditions: [{ type: 'PodReadyToStartContainers', status: 'True' }],
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143, reason: 'Error' } } }],
        },
      },
    ])
    expect(await reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore: store })).toBe(2000)
    expect(store.inspectRecovery).not.toHaveBeenCalled()

    // 2. Same orphaned Failed Pod after sandbox teardown (PodReadyToStartContainers=False) -> stop proof passes and recovery resolves.
    fx.setPods([
      {
        metadata: {
          name: 'example-job-pod-1',
          uid: 'pod-uid-1',
          deletionTimestamp: '2026-12-28T10:22:49Z',
          finalizers: ['batch.kubernetes.io/job-tracking'],
          labels: {
            'job-name': 'example-job',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '1',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
        },
        status: {
          phase: 'Failed',
          conditions: [{ type: 'PodReadyToStartContainers', status: 'False', reason: 'PodSandboxNotReady' }],
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143, reason: 'Error' } } }],
        },
      },
    ])
    expect(await reconcileExecution(fx.kube, ['agents'], id, invocationId, { checkpointStore: store })).toEqual({
      kind: 'NeedsReconciliation',
      reason: 'NoCommittedCheckpoint',
    })
    expect(store.inspectRecovery).toHaveBeenCalledTimes(1)
  })

  it('handles FailureTarget=True + Suspended=True with stopped worker, waits on active/unobserved pods, and preserves suspended-only Jobs', async () => {
    const store = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
        kind: 'resumable',
        checkpoint: makeCommittedCheckpoint('0'.repeat(64)),
        nextOperationId: 'op-step-2',
        nextInputDigest: '0'.repeat(64),
      })),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(async (req) => ({
        ok: true,
        fence: {
          agentRunUid: req.agentRunUid,
          workspaceUid: req.workspaceUid,
          attemptGeneration: req.nextAttemptGeneration,
        },
      })),
    }

    // 1. FailureTarget=True + Suspended=True + exit 143 pod (no Failed=True, no DisruptionTarget) -> terminal Failed.
    const fxTerminal = makeRecoveryFixture()
    const terminalJob = fxTerminal.makeJob({
      name: 'example-job',
      uid: 'job-uid-1',
      resourceVersion: '40',
      attemptGeneration: 1,
      operationId: fxTerminal.initialOpId,
      suspend: true,
      dispatched: invocationId,
      failed: false,
    })
    terminalJob.status = {
      active: 0,
      terminating: 0,
      conditions: [
        {
          type: 'FailureTarget',
          status: 'True',
          reason: 'PodFailurePolicy',
          message: 'Pod example-job-pod-1 matched rule 1 (exit code 143)',
        },
        { type: 'Suspended', status: 'True', reason: 'JobSuspended' },
      ],
    }
    fxTerminal.jobs.set('example-job', terminalJob)
    fxTerminal.setPods([
      {
        metadata: {
          name: 'example-job-pod-1',
          uid: 'pod-uid-1',
          labels: {
            'job-name': 'example-job',
            'agents.proompteng.ai/run-uid': id.uid,
            [ATTEMPT_GENERATION_LABEL]: '1',
          },
          ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'example-job', uid: 'job-uid-1' }],
        },
        status: {
          phase: 'Failed',
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143, reason: 'Error' } } }],
        },
      },
    ])
    expect(await reconcileExecution(fxTerminal.kube, ['agents'], id, invocationId, { checkpointStore: store })).toBe(
      'Failed',
    )
    expect(fxTerminal.run.status).toMatchObject({
      phase: 'Failed',
      reason: 'PodFailurePolicy',
      message: 'Pod example-job-pod-1 matched rule 1 (exit code 143)',
    })
    expect(store.inspectRecovery).not.toHaveBeenCalled()

    // The suspended worker may already have been garbage-collected before a new controller observes it.
    const afterGc = makeRecoveryFixture()
    afterGc.jobs.set('example-job', structuredClone(terminalJob))
    afterGc.setPods([])
    expect(await reconcileExecution(afterGc.kube, ['agents'], id, invocationId, { checkpointStore: store })).toBe(
      'Failed',
    )
    expect(afterGc.run.status).toMatchObject({ phase: 'Failed', reason: 'PodFailurePolicy' })
    expect(afterGc.patch).not.toHaveBeenCalled()
    expect(store.inspectRecovery).not.toHaveBeenCalled()

    // 2. FailureTarget=True + DisruptionTarget terminated pod -> stop proof passes and authorizes Attempt 2.
    const fxRecover = makeRecoveryFixture({ maxRecoveryAttempts: 2 })
    const recoverJob = fxRecover.makeJob({
      name: 'example-job',
      uid: 'job-uid-1',
      resourceVersion: '40',
      attemptGeneration: 1,
      operationId: fxRecover.initialOpId,
      suspend: true,
      dispatched: invocationId,
      failed: false,
    })
    recoverJob.status = {
      active: 0,
      terminating: 0,
      conditions: [
        { type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy', message: 'DisruptionTarget matched' },
        { type: 'Suspended', status: 'True', reason: 'JobSuspended' },
      ],
    }
    fxRecover.jobs.set('example-job', recoverJob)
    const recoverStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async () => ({
        kind: 'resumable',
        checkpoint: makeCommittedCheckpoint(fxRecover.specHash),
        nextOperationId: 'op-step-2',
        nextInputDigest: fxRecover.specHash,
      })),
      fenceAttempt: store.fenceAttempt,
    }
    expect(
      await reconcileExecution(fxRecover.kube, ['agents'], id, invocationId, { checkpointStore: recoverStore }),
    ).toBe(1000)
    expect(recoverStore.inspectRecovery).toHaveBeenCalledTimes(1)
    expect(
      ((fxRecover.run.status as Record<string, unknown>).runtimeRef as Record<string, unknown>).recovery,
    ).toMatchObject({
      fromAttemptGeneration: 1,
      targetAttemptGeneration: 2,
      checkpointId: 'cp-1',
    })

    // 3. FailureTarget=True while pod is still Running or unobserved -> waits 2000ms without failing or fencing.
    const fxPending = makeRecoveryFixture()
    const pendingJob = fxPending.makeJob({
      name: 'example-job',
      uid: 'job-uid-1',
      resourceVersion: '40',
      attemptGeneration: 1,
      operationId: fxPending.initialOpId,
      suspend: true,
      dispatched: invocationId,
      failed: false,
    })
    pendingJob.status = {
      active: 0,
      terminating: 0,
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
    }
    fxPending.jobs.set('example-job', pendingJob)
    fxPending.setPods([])
    expect(await reconcileExecution(fxPending.kube, ['agents'], id, invocationId, { checkpointStore: store })).toBe(
      2000,
    )
    expect(fxPending.applyStatus).not.toHaveBeenCalled()

    // 4. Dispatched Job suspended WITHOUT FailureTarget -> stays Running and sleeps 30000ms (never unsuspends or fails).
    const fxSuspended = makeRecoveryFixture()
    const suspendedJob = fxSuspended.makeJob({
      name: 'example-job',
      uid: 'job-uid-1',
      resourceVersion: '40',
      attemptGeneration: 1,
      operationId: fxSuspended.initialOpId,
      suspend: true,
      dispatched: invocationId,
      failed: false,
    })
    suspendedJob.status = {
      active: 0,
      terminating: 0,
      conditions: [{ type: 'Suspended', status: 'True', reason: 'JobSuspended' }],
    }
    fxSuspended.jobs.set('example-job', suspendedJob)
    expect(await reconcileExecution(fxSuspended.kube, ['agents'], id, invocationId, { checkpointStore: store })).toBe(
      30000,
    )
    expect(fxSuspended.patch).not.toHaveBeenCalled()
    expect(fxSuspended.applyStatus).not.toHaveBeenCalled()
  })
})
