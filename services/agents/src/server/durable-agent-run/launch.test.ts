import { afterEach, describe, expect, it, vi } from 'vitest'

import { RESOURCE_MAP } from '../kube-types'
import {
  ATTEMPT_GENERATION,
  CHECKPOINT_ID,
  defaultDurableOperationId,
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
  durableAttemptJobSuffix,
  durableJobPolicy,
  durableJobReference,
  isRetryableRestateDispatchError,
  isStandaloneRestateRun,
  OPERATION_ID,
  prepareDurableJob,
  resolveDurableMaxRecoveryAttempts,
  RESTATE_INVOCATION,
  RESULT_DIGEST,
  RESULT_REF,
  sendExecution,
  validateExecutionConfig,
  WORKSPACE_UID,
} from './launch'
import { runWorkspaceClaimName } from './workspace'

const run = {
  apiVersion: 'agents.proompteng.ai/v1alpha1',
  kind: 'AgentRun',
  metadata: { name: 'durable-run', namespace: 'agents', uid: '075d9eab-4230-42d1-80f6-6761f0768d50' },
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('durable execution launch helpers', () => {
  it('validates execution config strictly with no silent fallback', () => {
    expect(validateExecutionConfig({ runtimeType: 'job', runtimeConfig: {} })).toBe(false)
    expect(validateExecutionConfig({ runtimeType: 'job', runtimeConfig: { execution: 'restate' } })).toBe(true)
    expect(
      validateExecutionConfig({ runtimeType: 'job', runtimeConfig: { execution: 'restate', maxRecoveryAttempts: 0 } }),
    ).toBe(true)
    expect(
      validateExecutionConfig({ runtimeType: 'job', runtimeConfig: { execution: 'restate', maxRecoveryAttempts: 5 } }),
    ).toBe(true)
    expect(resolveDurableMaxRecoveryAttempts({})).toBe(2)
    expect(resolveDurableMaxRecoveryAttempts({ maxRecoveryAttempts: 4 })).toBe(4)

    for (const invalid of [
      { runtimeType: 'job', runtimeConfig: { execution: 'temporal' } },
      { runtimeType: 'job', runtimeConfig: { execution: 'RESTATE' } },
      { runtimeType: 'job', runtimeConfig: { execution: '' } },
      { runtimeType: 'job', runtimeConfig: { execution: true } },
      { runtimeType: 'job', runtimeConfig: { managed: true } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', managed: true } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', managed: 'true' }, allowManaged: true },
      {
        runtimeType: 'workflow',
        runtimeConfig: { execution: 'restate', managed: true },
        hasWorkflow: true,
        allowWorkflow: true,
        allowManaged: true,
      },
      {
        runtimeType: 'job',
        runtimeConfig: { execution: 'restate', managed: true },
        isSwarm: true,
        allowSwarm: true,
        allowManaged: true,
      },
      {
        runtimeType: 'job',
        runtimeConfig: { execution: 'restate', managed: true },
        nameSuffix: 'step-1',
        allowManaged: true,
      },
      { runtimeType: 'workflow', runtimeConfig: { execution: 'restate' } },
      { runtimeType: 'temporal', runtimeConfig: { execution: 'restate' } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate' }, hasWorkflow: true },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate' }, isSwarm: true },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate' }, nameSuffix: 'step-1' },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', backoffLimit: 2 } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', maxRecoveryAttempts: -1 } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', maxRecoveryAttempts: 1.5 } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', maxRecoveryAttempts: 11 } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', maxRecoveryAttempts: '2' } },
    ]) {
      expect(() => validateExecutionConfig(invalid)).toThrow()
    }
    expect(
      validateExecutionConfig({
        runtimeType: 'job',
        runtimeConfig: { execution: 'restate', managed: true },
        allowManaged: true,
      }),
    ).toBe(true)
    expect(
      isStandaloneRestateRun({
        ...run,
        spec: { runtime: { type: 'job', config: { execution: 'restate', managed: true } } },
      }),
    ).toBe(false)
    expect(
      isStandaloneRestateRun({
        ...run,
        spec: { runtime: { type: 'job', config: { execution: 'restate' } } },
      }),
    ).toBe(true)
    expect(durableJobPolicy.backoffLimit).toBe(0)
    expect(durableJobPolicy.suspend).toBe(true)
    expect(durableAttemptJobSuffix(1)).toBe('job')
    expect(durableAttemptJobSuffix(2)).toBe('job-a2')
    expect(() => durableAttemptJobSuffix(0)).toThrow()
  })

  it.each([
    { label: 'exact /workspace/lab', mount: { name: 'user', mountPath: '/workspace/lab' } },
    { label: 'duplicate slashes', mount: { name: 'user', mountPath: '/workspace//lab/' } },
    { label: 'dot-dot traversal to /workspace/lab', mount: { name: 'user', mountPath: '/workspace/tmp/../lab' } },
    { label: 'nested subpath under /workspace/lab', mount: { name: 'user', mountPath: '/workspace/./lab/sub' } },
    { label: 'read-only parent /workspace mount', mount: { name: 'user', mountPath: '/workspace', readOnly: true } },
  ])('rejects normalized mount collision ($label) before creating a PVC', async ({ mount }) => {
    const kube = { get: vi.fn(), createManifest: vi.fn() }
    await expect(prepareDurableJob(kube, run, { mounts: [mount], volumes: [], env: [] })).rejects.toThrow('reserved')
    expect(kube.get).not.toHaveBeenCalled()
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('mounts durable checkout PVC with subPath=checkout alongside writable /workspace scratch', async () => {
    const claimName = runWorkspaceClaimName(run.metadata.uid)
    const kube = {
      get: vi.fn(async () => null),
      createManifest: vi.fn(async (manifestText: string) => {
        const parsed = JSON.parse(manifestText) as Record<string, unknown>
        ;(parsed.metadata as Record<string, unknown>).uid = 'pvc-uid-1'
        ;(parsed.spec as Record<string, unknown>).storageClassName = 'rook-ceph-block'
        return parsed
      }),
    }
    const pod = {
      mounts: [{ name: 'scratch', mountPath: '/workspace' }] as Record<string, unknown>[],
      volumes: [{ name: 'scratch', spec: { emptyDir: {} } }],
      env: [{ name: 'EXISTING', value: '1' }],
    }

    const ws = await prepareDurableJob(kube, run, pod)
    expect(ws).toEqual({
      claimName,
      uid: 'pvc-uid-1',
      fence: {
        agentRunUid: run.metadata.uid,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
      },
      operationId: defaultDurableOperationId(run.metadata.uid),
    })
    expect(kube.get).toHaveBeenCalledWith(RESOURCE_MAP.PersistentVolumeClaim, claimName, 'agents')
    expect(pod.volumes).toContainEqual({
      name: DURABLE_CHECKOUT_VOLUME,
      spec: { persistentVolumeClaim: { claimName } },
    })
    expect(pod.mounts).toContainEqual({
      name: DURABLE_CHECKOUT_VOLUME,
      mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
      subPath: 'checkout',
    })
    expect(pod.env).toEqual(
      expect.arrayContaining([
        { name: DURABLE_WORKSPACE_ENV, value: DURABLE_CHECKOUT_MOUNT_PATH },
        { name: DURABLE_WORKSPACE_UID_ENV, value: 'pvc-uid-1' },
        { name: DURABLE_ATTEMPT_GENERATION_ENV, value: '1' },
        { name: DURABLE_OPERATION_ID_ENV, value: defaultDurableOperationId(run.metadata.uid) },
      ]),
    )
  })

  it('requires committed checkpoint bindings for recovery attempts and rejects reserved fencing env collisions', async () => {
    const claimName = runWorkspaceClaimName(run.metadata.uid)
    const digest = 'a'.repeat(64)
    const resultDigest = 'b'.repeat(64)
    const kube = {
      get: vi.fn(async () => ({
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: claimName,
          namespace: 'agents',
          uid: 'pvc-uid-1',
          labels: {
            'agents.proompteng.ai/agent-run': 'durable-run',
            'agents.proompteng.ai/run-uid': run.metadata.uid,
            'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
          },
          ownerReferences: [
            {
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              name: 'durable-run',
              uid: run.metadata.uid,
              controller: true,
            },
          ],
        },
        spec: {
          accessModes: ['ReadWriteOncePod'],
          volumeMode: 'Filesystem',
          storageClassName: 'rook-ceph-block',
          resources: { requests: { storage: '16Gi' } },
        },
        status: { phase: 'Bound' },
      })),
      createManifest: vi.fn(),
    }

    await expect(
      prepareDurableJob(kube, run, {
        mounts: [],
        volumes: [],
        env: [{ name: DURABLE_ATTEMPT_GENERATION_ENV, value: '99' }],
      }),
    ).rejects.toThrow('reserved')

    await expect(
      prepareDurableJob(
        kube,
        run,
        { mounts: [], volumes: [], env: [] },
        { attemptGeneration: 2, operationId: 'op-step-2', inputDigest: digest },
      ),
    ).rejects.toThrow('committed checkpoint')

    await expect(
      prepareDurableJob(
        kube,
        run,
        { mounts: [], volumes: [], env: [] },
        {
          attemptGeneration: 2,
          operationId: 'op-step-2',
          inputDigest: digest,
          resumeCheckpoint: {
            checkpointId: 'cp-1',
            resultRef: 'https://storage.example/obj?X-Amz-Signature=secret',
            resultDigest,
          },
        },
      ),
    ).rejects.toThrow('invalid checkpoint ID, result reference, or digest')

    const pod = {
      mounts: [] as Record<string, unknown>[],
      volumes: [] as { name: string; spec: Record<string, unknown> }[],
      env: [] as { name: string; value?: string }[],
    }
    const prepared = await prepareDurableJob(kube, run, pod, {
      attemptGeneration: 2,
      operationId: 'op-step-2',
      inputDigest: digest,
      resumeCheckpoint: {
        checkpointId: 'cp-1',
        resultRef: 'artifact://agents/durable-run/cp-1',
        resultDigest,
      },
    })
    expect(prepared.fence.attemptGeneration).toBe(2)
    expect(pod.env).toEqual(
      expect.arrayContaining([
        { name: DURABLE_WORKSPACE_UID_ENV, value: 'pvc-uid-1' },
        { name: DURABLE_ATTEMPT_GENERATION_ENV, value: '2' },
        { name: DURABLE_OPERATION_ID_ENV, value: 'op-step-2' },
        { name: DURABLE_INPUT_DIGEST_ENV, value: digest },
        { name: DURABLE_CHECKPOINT_ID_ENV, value: 'cp-1' },
        { name: DURABLE_RESULT_REF_ENV, value: 'artifact://agents/durable-run/cp-1' },
        { name: DURABLE_RESULT_DIGEST_ENV, value: resultDigest },
      ]),
    )
    expect(
      durableJobReference({
        metadata: {
          annotations: {
            [RESTATE_INVOCATION]: 'inv_1',
            [WORKSPACE_UID]: 'pvc-uid-1',
            [ATTEMPT_GENERATION]: '2',
            [OPERATION_ID]: 'op-step-2',
            [CHECKPOINT_ID]: 'cp-1',
            [RESULT_REF]: 'artifact://agents/durable-run/cp-1',
            [RESULT_DIGEST]: resultDigest,
          },
        },
      }),
    ).toEqual({
      restateInvocationId: 'inv_1',
      workspaceUid: 'pvc-uid-1',
      attemptGeneration: 2,
      operationId: 'op-step-2',
      resumeCheckpointId: 'cp-1',
      resumeResultRef: 'artifact://agents/durable-run/cp-1',
      resumeResultDigest: resultDigest,
    })
  })

  it('handles Accepted, PreviouslyAccepted, retryable transient outages/lost receipts, and permanent rejections', async () => {
    vi.stubEnv('AGENTS_RESTATE_INGRESS_URL', 'http://restate.restate.svc.cluster.local:8080')

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'Accepted', invocationId: 'inv_1' }), { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'PreviouslyAccepted', invocationId: 'inv_1' }), { status: 202 }),
      )
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('{truncated', { status: 202 }))
      .mockRejectedValueOnce(new Error('socket closed'))
      .mockResolvedValueOnce(new Response('bad request', { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)

    expect(await sendExecution(run)).toBe('inv_1')
    expect(await sendExecution(run)).toBe('inv_1')
    expect(fetchMock.mock.calls[0]?.[0]?.toString()).toBe(
      `http://restate.restate.svc.cluster.local:8080/AgentRunExecution/${run.metadata.uid}/run/send`,
    )
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined
    expect(JSON.parse(String(firstInit?.body))).toEqual(run.metadata)

    for (let i = 0; i < 3; i += 1) {
      let caught: unknown
      try {
        await sendExecution(run)
      } catch (error) {
        caught = error
      }
      expect(isRetryableRestateDispatchError(caught)).toBe(true)
    }

    let permanent: unknown
    try {
      await sendExecution(run)
    } catch (error) {
      permanent = error
    }
    expect(isRetryableRestateDispatchError(permanent)).toBe(false)
  })
})
