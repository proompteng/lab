import { AuthenticationV1Api, type V1SubjectAccessReview, type V1TokenReview } from '@kubernetes/client-node'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { STEERING_AUDIENCE } from '../steering/schema'
import { STEERING_RUN_RESOURCE } from '../steering/store'
import { createAgentsHttpRuntime } from './http-runtime'

const { kube, createTokenReview, createSubjectAccessReview } = vi.hoisted(() => ({
  kube: { get: vi.fn(), list: vi.fn(), createManifest: vi.fn(), patch: vi.fn() },
  createTokenReview: vi.fn(),
  createSubjectAccessReview: vi.fn(),
}))

vi.mock('./kube-types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./kube-types')>()),
  createKubernetesClient: () => kube,
  getNativeKubeClients: () => ({
    kubeConfig: {
      makeApiClient: (api: unknown) =>
        api === AuthenticationV1Api ? { createTokenReview } : { createSubjectAccessReview },
    },
  }),
}))

const target = { name: 'disposable-run', namespace: 'steering-test' }
const directive = { ...target, mode: 'steer', message: 'Use the local fixture.' }
const operator = { username: 'fixture-operator', groups: ['fixture-operators'], extra: {} }
const limitedOperator = { ...operator, username: 'fixture-read-only-operator' }

const runtime = await createAgentsHttpRuntime({ routeModules: [() => import('../routes/mcp')], enableWebSocket: false })
const call = async (name: string, args: Record<string, unknown>, authorization?: string) => {
  const response = await runtime.handleRequest(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  )
  expect(response.status).toBe(200)
  return response.json()
}

const reviewSpec = (verb: 'get' | 'patch', user = operator, resource = target) => ({
  user: user.username,
  groups: user.groups,
  extra: user.extra,
  resourceAttributes: { ...resource, verb, group: 'agents.proompteng.ai', resource: 'agentruns' },
})

describe('AgentRun operator authentication through POST /mcp', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let queue: { metadata: { name: string; resourceVersion: string } } | null = null
    kube.get.mockImplementation(async (kind: string, name: string, namespace: string) => {
      if (namespace !== target.namespace) return null
      if (kind === 'configmap') return queue?.metadata.name === name ? queue : null
      if (kind !== STEERING_RUN_RESOURCE || name !== target.name) return null
      return {
        metadata: { ...target, uid: 'local-run-uid' },
        status: { phase: 'Running', runtimeRef: { type: 'job', name: 'local-job', uid: 'local-job-uid' } },
      }
    })
    kube.list.mockResolvedValue({ items: [] })
    kube.createManifest.mockImplementation(async (manifest: string) => {
      const configMap = JSON.parse(manifest)
      configMap.metadata.resourceVersion = '1'
      return (queue = configMap)
    })
    createTokenReview.mockImplementation(async ({ body }: { body: V1TokenReview }) => {
      switch (body.spec?.token) {
        case 'fixture-operator':
          return { status: { authenticated: true, user: operator } }
        case 'fixture-read-only':
          return { status: { authenticated: true, user: limitedOperator } }
        case 'fixture-runner':
          return {
            status: { authenticated: true, user: { username: 'fixture-runner' }, audiences: [STEERING_AUDIENCE] },
          }
        default:
          return { status: { authenticated: false } }
      }
    })
    createSubjectAccessReview.mockImplementation(async ({ body }: { body: V1SubjectAccessReview }) => {
      const { spec } = body
      const access = spec.resourceAttributes
      const allowed =
        access?.namespace === target.namespace &&
        access.name === target.name &&
        (spec.user === operator.username || (spec.user === limitedOperator.username && access.verb === 'get'))
      return { status: { allowed } }
    })
  })

  it.each([
    { mode: 'steer', effort: 'max' },
    { mode: 'interrupt', effort: 'persistent' },
    { mode: 'steer', effort: 'low', message: 'Try another approach.' },
    { mode: 'interrupt', effort: 'ultra', message: 'Use the existing files.' },
  ])('preserves $mode with effort $effort through the steering endpoint', async (input) => {
    const response = await call('steer_agent_run', { ...target, ...input }, 'Bearer fixture-operator')
    const queued = response.result?.structuredContent?.result?.directive
    expect(queued).toMatchObject({ ...input, sender: operator.username, status: 'queued' })
    const inspect = await call('inspect_agent_run', target, 'Bearer fixture-operator')
    expect(inspect.result?.structuredContent?.result.directives).toEqual([queued])
  })

  it.each([
    { mode: 'steer', effort: 'invalid', message: 'Continue' },
    { mode: 'interrupt', effort: 'none' },
    { mode: 'pause', effort: 'max' },
    { mode: 'resume', effort: 'low' },
  ])('rejects $mode with invalid effort $effort', async (input) => {
    const response = await call('steer_agent_run', { ...target, ...input }, 'Bearer fixture-operator')
    expect(response.error).toMatchObject({ code: -32602 })
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('queues under the reviewed operator identity and inspects the same directive', async () => {
    const steer = await call('steer_agent_run', directive, 'Bearer fixture-operator')
    expect(steer.error).toBeUndefined()
    const queued = steer.result?.structuredContent?.result?.directive
    expect(queued).toMatchObject({
      mode: directive.mode,
      message: directive.message,
      sender: operator.username,
      status: 'queued',
    })
    const inspect = await call('inspect_agent_run', target, 'Bearer fixture-operator')
    expect(inspect.error).toBeUndefined()
    expect(inspect.result?.structuredContent?.result).toMatchObject({
      directives: [queued],
      snapshot: { phase: 'Running' },
    })
    expect(createTokenReview.mock.calls.map(([{ body }]) => body.spec)).toEqual([
      { token: 'fixture-operator' },
      { token: 'fixture-operator' },
    ])
    expect(createSubjectAccessReview.mock.calls.map(([{ body }]) => body.spec)).toEqual([
      reviewSpec('get'),
      reviewSpec('patch'),
      reviewSpec('get'),
    ])
    expect(kube.createManifest).toHaveBeenCalledExactlyOnceWith(expect.any(String), target.namespace)
  })

  it.each([
    [undefined, 'Steering bearer token required', false],
    ['Basic invalid', 'Steering bearer token required', false],
    ['Bearer invalid', 'Invalid steering bearer token', true],
  ])('rejects unauthenticated steering (%s)', async (authorization, message, reviewed) => {
    const response = await call('steer_agent_run', directive, authorization)
    expect(response.error).toMatchObject({ message, data: { status: 401 } })
    expect(createTokenReview).toHaveBeenCalledTimes(reviewed ? 1 : 0)
    expect(createSubjectAccessReview).not.toHaveBeenCalled()
    expect(kube.get).not.toHaveBeenCalled()
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('rejects the projected runner audience before authorizing a run', async () => {
    const response = await call('steer_agent_run', directive, 'Bearer fixture-runner')
    expect(response.error).toMatchObject({ message: 'Runner tokens cannot act as operators', data: { status: 403 } })
    expect(createSubjectAccessReview).not.toHaveBeenCalled()
    expect(kube.get).not.toHaveBeenCalled()
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it.each([
    { ...target, name: 'different-run' },
    { ...target, namespace: 'different-namespace' },
  ])('does not inspect outside the named run and namespace: %j', async (deniedTarget) => {
    const response = await call('inspect_agent_run', deniedTarget, 'Bearer fixture-operator')
    expect(response.error).toMatchObject({ data: { status: 403 } })
    expect(createSubjectAccessReview).toHaveBeenCalledExactlyOnceWith({
      body: { spec: reviewSpec('get', operator, deniedTarget) },
    })
    expect(kube.get).not.toHaveBeenCalled()
  })

  it('does not enqueue for an operator with get but no patch access', async () => {
    const response = await call('steer_agent_run', directive, 'Bearer fixture-read-only')
    expect(response.error).toMatchObject({ data: { status: 403 } })
    expect(createSubjectAccessReview.mock.calls.map(([{ body }]) => body.spec)).toEqual([
      reviewSpec('get', limitedOperator),
      reviewSpec('patch', limitedOperator),
    ])
    expect(kube.get).not.toHaveBeenCalled()
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect(kube.patch).not.toHaveBeenCalled()
  })
})
