import { describe, expect, it, vi } from 'vitest'

import { STEERING_AUDIENCE } from '../../steering/schema'
import type { TokenReviewIdentity } from '../../linear-mcp/identity'
import { STEERING_RUN_RESOURCE } from '../../steering/store'
import {
  createRunnerListenerHandler,
  createSteeringHandlers,
  handleRunnerSteering,
  RUNNER_STEERING_MAX_BODY_BYTES,
} from './steering'

const RUN_VERSION = 'agents.proompteng.ai/v1alpha1'
const metadata = (kind: string, apiVersion: string, name: string) => ({ kind, apiVersion, name, uid: name + '-uid' })
const agentRun = (name: string) => ({
  metadata: { ...metadata('AgentRun', RUN_VERSION, name), namespace: 'agents' },
  status: { phase: 'Running', runtimeRef: { type: 'job', name: name + '-job', uid: name + '-job-uid' } },
})
const job = (name: string) => ({
  metadata: {
    ...metadata('Job', 'batch/v1', name + '-job'),
    ownerReferences: [metadata('AgentRun', RUN_VERSION, name)],
  },
})
const pod = (name: string) => ({
  metadata: { ...metadata('Pod', 'v1', name + '-pod'), ownerReferences: [metadata('Job', 'batch/v1', name + '-job')] },
  spec: { serviceAccountName: 'runner' },
  status: { phase: 'Running' },
})
const caller: TokenReviewIdentity = {
  authenticated: true,
  error: null,
  username: 'system:serviceaccount:agents:runner',
  groups: ['system:serviceaccounts:agents'],
  audiences: [STEERING_AUDIENCE],
  extra: {
    'authentication.kubernetes.io/pod-name': ['run-a-pod'],
    'authentication.kubernetes.io/pod-uid': ['run-a-pod-uid'],
  },
}

const fixture = () => {
  const resources = new Map<string, Record<string, unknown>>()
  for (const name of ['run-a', 'run-b']) {
    resources.set(STEERING_RUN_RESOURCE + '/' + name, agentRun(name))
    resources.set('job/' + name + '-job', job(name))
    resources.set('pod/' + name + '-pod', pod(name))
  }
  const review = vi.fn(async (token: string, audience?: string) => {
    if (token === 'runner-token') return caller
    if (token === 'triage-token') return { ...caller, audiences: [] }
    if (token === 'operator-token' && !audience) return { ...caller, audiences: [], extra: {}, username: 'supervisor' }
    return { ...caller, authenticated: false }
  })
  const kube = {
    get: vi.fn(async (kind: string, name: string) => structuredClone(resources.get(kind + '/' + name) ?? null)),
    list: vi.fn(async () => ({ items: [] })),
    logs: vi.fn(async () => ''),
    createManifest: vi.fn(async (manifest: string) => {
      const object = JSON.parse(manifest)
      object.metadata.resourceVersion = '1'
      resources.set('configmap/' + object.metadata.name, object)
      return object
    }),
    patch: vi.fn(async (_resource: string, name: string, _namespace: string, patch: Record<string, unknown>) => {
      const object = { ...resources.get('configmap/' + name), data: patch.data }
      resources.set('configmap/' + name, object)
      return object
    }),
  }
  const checkAccess = vi.fn(async () => true)
  return { kube, checkAccess, resources, handlers: createSteeringHandlers({ kube, review, checkAccess }) }
}

const request = (path: string, token = 'operator-token', body?: unknown, uid?: string) =>
  new Request('http://agents.local/v1/agent-runs/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: 'Bearer ' + token, ...(uid ? { 'x-agent-run-uid': uid } : {}) },
  })

describe('AgentRun steering HTTP auth', () => {
  it('delivers effort-only directives to the runner and rejects invalid effort on the HTTP route', async () => {
    const { handlers } = fixture()
    const steer = (body: unknown) => handlers.steer(request('run-a/steer', 'operator-token', body), 'run-a')
    expect((await steer({ mode: 'resume', effort: 'low' })).status).toBe(400)
    expect((await steer({ mode: 'steer', effort: 'minimal' })).status).toBe(400)
    const input = { mode: 'interrupt', effort: 'persistent' }
    expect((await steer(input)).status).toBe(201)
    const list = await handlers.get(
      request('run-a/steering?runner=true', 'runner-token', undefined, 'run-a-uid'),
      'run-a',
    )
    expect(await list.json()).toMatchObject({ directives: [{ ...input, seq: 1, status: 'queued' }] })
  })

  it('enqueues with the verified sender, authorizes runner GET/ack, and shows the same durable result', async () => {
    const { handlers, checkAccess } = fixture()
    const enqueue = await handlers.steer(
      request('run-a/steer', 'operator-token', { mode: 'steer', message: ' do this ' }),
      'run-a',
    )
    expect(enqueue.status).toBe(201)
    const { directive } = await enqueue.json()
    expect(directive).toMatchObject({ sender: 'supervisor', seq: 1, status: 'queued', message: 'do this' })
    expect(checkAccess).toHaveBeenLastCalledWith(expect.anything(), { name: 'run-a', namespace: 'agents' }, 'patch')

    const list = await handlers.get(
      request('run-a/steering?runner=true', 'runner-token', undefined, 'run-a-uid'),
      'run-a',
    )
    expect(await list.json()).toEqual({ ok: true, directives: [directive] })
    for (const status of ['delivered', 'applied']) {
      const result = await handlers.ack(
        request('run-a/steering/' + directive.id + '/ack', 'runner-token', { status }, 'run-a-uid'),
        'run-a',
        directive.id,
      )
      expect(result.status).toBe(200)
      expect(await result.json()).toMatchObject({ directive: { status, acknowledgedAt: expect.any(String) } })
    }
    const inspect = await handlers.get(request('run-a/steering'), 'run-a')
    expect(inspect.headers.get('cache-control')).toBe('no-store')
    expect(await inspect.json()).toMatchObject({ snapshot: { phase: 'Running' }, directives: [{ status: 'applied' }] })
  })

  it('denies cross-run reads and acknowledgements even with a shared account and a guessed target UID', async () => {
    const { handlers, kube } = fixture()
    const b = await handlers.steer(request('run-b/steer', 'operator-token', { mode: 'pause' }), 'run-b')
    const { directive } = await b.json()
    kube.get.mockClear()
    const read = await handlers.get(
      request('run-b/steering?runner=true', 'runner-token', undefined, 'run-b-uid'),
      'run-b',
    )
    expect(read.status).toBe(403)
    const ack = await handlers.ack(
      request('run-b/steering/' + directive.id + '/ack', 'runner-token', { status: 'delivered' }, 'run-b-uid'),
      'run-b',
      directive.id,
    )
    expect(ack.status).toBe(403)
    expect(kube.get.mock.calls.some(([kind]) => kind === 'configmap')).toBe(false)
    expect(kube.patch).not.toHaveBeenCalled()
    expect((await handlers.get(request('run-b/steering', 'runner-token'), 'run-b')).status).toBe(403)
    expect((await handlers.get(request('run-b/steering', 'triage-token'), 'run-b')).status).toBe(403)
    expect(
      (await handlers.get(request('run-a/steering?runner=true', 'triage-token', undefined, 'run-a-uid'), 'run-a'))
        .status,
    ).toBe(401)
  })

  it('rejects a Pod from a previous Job with the same name and matching AgentRun', async () => {
    const { handlers, resources, kube } = fixture()
    const old = pod('run-a')
    old.metadata.ownerReferences[0]!.uid = 'old-job-uid'
    resources.set('pod/run-a-pod', old)
    const result = await handlers.get(
      request('run-a/steering?runner=true', 'runner-token', undefined, 'run-a-uid'),
      'run-a',
    )
    expect(result.status).toBe(403)
    expect(kube.get.mock.calls.some(([kind]) => kind === 'configmap')).toBe(false)
  })

  it('does not let an unprivileged or unauthenticated client submit or inspect', async () => {
    const { handlers, checkAccess, kube } = fixture()
    checkAccess.mockResolvedValue(false)
    expect((await handlers.steer(request('run-a/steer', 'operator-token', { mode: 'pause' }), 'run-a')).status).toBe(
      403,
    )
    expect((await handlers.get(new Request('http://agents.local/v1/agent-runs/run-a/steering'), 'run-a')).status).toBe(
      401,
    )
    expect(kube.get).not.toHaveBeenCalled()
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect((await handleRunnerSteering(request('run-a/steer', 'operator-token', { mode: 'pause' }))).status).toBe(404)
    expect((await handleRunnerSteering(request('run-a/steering'))).status).toBe(404)
    expect((await handleRunnerSteering(request('run-a/artifacts/canonical-scores'))).status).toBe(404)
    expect(
      (
        await handleRunnerSteering(
          new Request('http://agents.local/v1/agent-runs/run-a/artifacts/canonical-scores?namespace=agents', {
            method: 'PUT',
          }),
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await handleRunnerSteering(
          new Request('http://agents.local/v1/agent-runs/run-a/steering?namespace=agents&runner=true', {
            method: 'GET',
            headers: { 'content-length': String(RUNNER_STEERING_MAX_BODY_BYTES + 1) },
          }),
        )
      ).status,
    ).toBe(413)
    expect(
      (
        await handleRunnerSteering(
          new Request(
            'http://agents.local/v1/agent-runs/run-a/steering/00000000-0000-4000-8000-000000000001/ack?namespace=agents',
            {
              method: 'POST',
              headers: { 'content-length': String(RUNNER_STEERING_MAX_BODY_BYTES + 1) },
              body: 'x'.repeat(RUNNER_STEERING_MAX_BODY_BYTES + 1),
            },
          ),
        )
      ).status,
    ).toBe(413)
    expect(
      (
        await handleRunnerSteering(
          new Request('http://agents.local/v1/agent-runs/run-a/steer?namespace=agents', {
            method: 'POST',
            headers: { 'content-length': String(RUNNER_STEERING_MAX_BODY_BYTES + 1) },
            body: 'x'.repeat(RUNNER_STEERING_MAX_BODY_BYTES + 1),
          }),
        )
      ).status,
    ).toBe(413)
    expect(
      (
        await handleRunnerSteering(
          new Request('http://agents.local/v1/agent-runs/run-a/steering?namespace=agents&runner=true', {
            method: 'GET',
            headers: { 'transfer-encoding': 'chunked' },
          }),
        )
      ).status,
    ).toBe(413)
  })

  it('routes /internal/agent-run-tools/operations* on the runner listener without imposing the 4 KiB steering cap', async () => {
    const toolsSpy = vi.fn(async (req: Request) =>
      Response.json({ ok: true, path: new URL(req.url).pathname, len: (await req.text()).length }),
    )
    const listener = createRunnerListenerHandler({
      steering: () => ({
        get: async () => new Response('steering', { status: 200 }),
        ack: async () => new Response('ack', { status: 200 }),
      }),
      artifacts: () => ({
        upload: async () => new Response('artifact', { status: 200 }),
      }),
      tools: () => toolsSpy,
    })

    const largeBody = JSON.stringify({ payload: 'a'.repeat(RUNNER_STEERING_MAX_BODY_BYTES + 2_048) })
    const res = await listener(
      new Request('http://agents.local/internal/agent-run-tools/operations/execute', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(largeBody)),
        },
        body: largeBody,
      }),
    )
    expect(res.status).toBe(200)
    expect(toolsSpy).toHaveBeenCalledTimes(1)
    expect(await res.json()).toEqual({
      ok: true,
      path: '/internal/agent-run-tools/operations/execute',
      len: largeBody.length,
    })

    const opsRes = await listener(new Request('http://agents.local/internal/agent-run-tools/operations'))
    expect(opsRes.status).toBe(200)
    expect(toolsSpy).toHaveBeenCalledTimes(2)
  })
})
