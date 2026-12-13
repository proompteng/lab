import { afterEach, describe, expect, it, vi } from 'vitest'

import { RESOURCE_MAP } from '../kube-types'
import {
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  DURABLE_WORKSPACE_ENV,
  isRetryableRestateDispatchError,
  prepareDurableJob,
  sendExecution,
  validateExecutionConfig,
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

    for (const invalid of [
      { runtimeType: 'job', runtimeConfig: { execution: 'temporal' } },
      { runtimeType: 'job', runtimeConfig: { execution: 'RESTATE' } },
      { runtimeType: 'job', runtimeConfig: { execution: '' } },
      { runtimeType: 'job', runtimeConfig: { execution: true } },
      { runtimeType: 'workflow', runtimeConfig: { execution: 'restate' } },
      { runtimeType: 'temporal', runtimeConfig: { execution: 'restate' } },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate' }, hasWorkflow: true },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate' }, isSwarm: true },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate' }, nameSuffix: 'step-1' },
      { runtimeType: 'job', runtimeConfig: { execution: 'restate', backoffLimit: 2 } },
    ]) {
      expect(() => validateExecutionConfig(invalid)).toThrow()
    }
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
    expect(ws).toEqual({ claimName, uid: 'pvc-uid-1' })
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
    expect(pod.env).toContainEqual({ name: DURABLE_WORKSPACE_ENV, value: DURABLE_CHECKOUT_MOUNT_PATH })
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
