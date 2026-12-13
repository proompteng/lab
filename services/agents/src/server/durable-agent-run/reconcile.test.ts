import { describe, expect, it, vi } from 'vitest'

import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../agents-controller/job-runtime'
import { RESOURCE_MAP } from '../kube-types'
import {
  DISPATCHED_BY,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from './launch'
import { reconcileExecution } from './reconcile'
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
