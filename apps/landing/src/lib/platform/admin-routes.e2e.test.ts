import { beforeEach, expect, mock, test } from 'bun:test'
import { create } from '@bufbuild/protobuf'
import {
  SessionSchema,
  ListPlatformAccessRequestsResponseSchema,
  ListPrincipalBindingsResponseSchema,
  PutPrincipalBindingResponseSchema,
  ReadWorkspaceActivityResponseSchema,
} from '@/lib/tengri/generated/proompteng/authz/v1/platform_pb'

void mock.module('server-only', () => ({}))
const auth = await import('./auth')
const ofz = await import('./ofz')
const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const identity = {
  subject: 'synthetic-admin',
  user: { id: 'synthetic', name: 'Synthetic', image: null, email: 'synthetic@example.invalid' },
  session: create(SessionSchema, { humanId: 'a'.repeat(64), id: '11111111-1111-4111-8111-111111111111' }),
}
let authenticated = true
let denied = false
let requireMfa = false
const calls: { name: string; input: unknown }[] = []
void mock.module('./auth', () => ({ ...auth, getPlatformIdentity: async () => (authenticated ? identity : null) }))
void mock.module('./ofz', () => ({
  ...ofz,
  ofzCall: async (method: { name: string }, input: unknown) => {
    calls.push({ name: method.name, input })
    if (requireMfa) throw new ofz.OfzError(428)
    if (denied) throw new ofz.OfzError(403)
    if (method.name === 'ReadWorkspaceActivity') return create(ReadWorkspaceActivityResponseSchema, { cursor: '91' })
    if (method.name === 'ListPlatformAccessRequests')
      return create(ListPlatformAccessRequestsResponseSchema, { cursor: `1793510000000:${requestId}` })
    if (method.name === 'ListPrincipalBindings')
      return create(ListPrincipalBindingsResponseSchema, {
        bindings: [
          {
            issuerNamespace: 'kubernetes',
            principal: 'oidc:owner',
            humanId: identity.session.humanId,
            enabled: true,
            reason: 'Owner binding',
            updatedBy: identity.session.humanId,
            updatedAtUnixMs: BigInt('1793510000000'),
          },
        ],
      })
    if (method.name === 'PutPrincipalBinding')
      return create(PutPrincipalBindingResponseSchema, {
        decision: { allowed: true, auditReceiptId: '22222222-2222-4222-8222-222222222222' },
      })
    throw new Error('Unexpected fixture call')
  },
}))
const activity = await import('../../app/api/platform/workspaces/[workspaceId]/activity/route')
const requests = await import('../../app/api/platform/access-requests/route')
const principalBindings = await import('../../app/api/platform/principal-bindings/route')
const context = { params: Promise.resolve({ workspaceId }) }
const request = (path: string, site = 'same-origin') =>
  new Request('https://admin.proompteng.ai' + path, { headers: { 'sec-fetch-site': site } })
const postRequest = (path: string, body: unknown, origin = 'https://admin.proompteng.ai', site = 'same-origin') =>
  new Request('https://admin.proompteng.ai' + path, {
    method: 'POST',
    headers: {
      origin,
      'sec-fetch-site': site,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
beforeEach(() => {
  authenticated = true
  denied = false
  requireMfa = false
  calls.length = 0
  process.env.PLATFORM_PORTAL = 'admin'
  process.env.PLATFORM_WEB_ORIGIN = 'https://admin.proompteng.ai'
})

test('activity forwards validated exact filters and opaque cursor with the current server identity', async () => {
  const result = await activity.GET(
    request(
      `/api/platform/workspaces/${workspaceId}/activity?action=ofz.relationships.write&outcome=denied&actorId=fixture&cursor=100`,
    ),
    context,
  )
  expect(result.status).toBe(200)
  expect(calls[0]).toEqual({
    name: 'ReadWorkspaceActivity',
    input: {
      administrator: auth.platformSession(identity),
      workspaceId,
      action: 'ofz.relationships.write',
      outcome: 'denied',
      actorId: 'fixture',
      cursor: '100',
    },
  })
  expect(await result.json()).toEqual({ cursor: '91' })
  expect(result.headers.get('cache-control')).toContain('no-store')
})
test('history and exact request details remain scoped by the Ofz workspace contract', async () => {
  const result = await requests.GET(
    request(`/api/platform/access-requests?workspaceId=${workspaceId}&history=true&requestId=${requestId}`),
  )
  expect(result.status).toBe(200)
  expect(calls[0]?.input).toEqual({
    administrator: auth.platformSession(identity),
    workspaceId,
    history: true,
    requestId,
    cursor: undefined,
  })
  denied = true
  expect((await requests.GET(request(`/api/platform/access-requests?workspaceId=${workspaceId}`))).status).toBe(403)
})
test('invalid filters and unbounded or forged query fields never reach Ofz', async () => {
  for (const query of [
    'outcome=unknown',
    'cursor=-1',
    'action=' + 'a'.repeat(129),
    'administrator=forged',
    'actorId=%00',
  ]) {
    expect(
      (await activity.GET(request(`/api/platform/workspaces/${workspaceId}/activity?${query}`), context)).status,
    ).toBe(400)
  }
  expect(
    (await requests.GET(request(`/api/platform/access-requests?workspaceId=${workspaceId}&requestId=invalid`))).status,
  ).toBe(400)
  expect(calls).toHaveLength(0)
})
test('cross-origin, missing-session and non-admin deployments cannot read either collection', async () => {
  expect(
    (await requests.GET(request(`/api/platform/access-requests?workspaceId=${workspaceId}`, 'cross-site'))).status,
  ).toBe(403)
  authenticated = false
  expect((await activity.GET(request(`/api/platform/workspaces/${workspaceId}/activity`), context)).status).toBe(401)
  process.env.PLATFORM_PORTAL = 'desktop'
  expect((await requests.GET(request(`/api/platform/access-requests?workspaceId=${workspaceId}`))).status).toBe(404)
  expect(calls).toHaveLength(0)
})
test('principal bindings route enforces admin portal, strict validation, reserved SA rejection and fresh MFA', async () => {
  const listed = await principalBindings.GET(request('/api/platform/principal-bindings'))
  expect(listed.status).toBe(200)
  expect(calls[0]).toEqual({
    name: 'ListPrincipalBindings',
    input: { administrator: auth.platformSession(identity) },
  })
  expect(await listed.json()).toEqual({
    bindings: [
      {
        issuerNamespace: 'kubernetes',
        principal: 'oidc:owner',
        humanId: identity.session.humanId,
        enabled: true,
        reason: 'Owner binding',
        updatedBy: identity.session.humanId,
        updatedAtUnixMs: '1793510000000',
      },
    ],
  })
  expect((await principalBindings.GET(request('/api/platform/principal-bindings?extra=1'))).status).toBe(400)

  const validBody = {
    operationId: requestId,
    issuerNamespace: 'kubernetes',
    principal: 'oidc:owner',
    humanId: identity.session.humanId,
    enabled: true,
    reason: 'Bind approved cluster principal',
  }
  const saved = await principalBindings.POST(postRequest('/api/platform/principal-bindings', validBody))
  expect(saved.status).toBe(200)
  expect(calls[1]).toEqual({
    name: 'PutPrincipalBinding',
    input: {
      ...validBody,
      administrator: auth.platformSession(identity),
    },
  })

  requireMfa = true
  expect((await principalBindings.POST(postRequest('/api/platform/principal-bindings', validBody))).status).toBe(428)
  requireMfa = false

  const before = calls.length
  for (const invalid of [
    { ...validBody, principal: 'system:serviceaccount:agents:agents-sa' },
    { ...validBody, principal: 'system:serviceaccount:agents:agents-swarm' },
    { ...validBody, principal: 'system:serviceaccount:agents:agents-provider-admission' },
    { ...validBody, principal: 'system:serviceaccount:argocd:argocd-application-controller' },
    { ...validBody, principal: 'admin' },
    { ...validBody, principal: 'Admin' },
    { ...validBody, issuerNamespace: 'github' },
    { ...validBody, humanId: 'not-a-sha256' },
    { ...validBody, reason: 'no' },
    { ...validBody, administrator: { forged: true } },
  ]) {
    expect((await principalBindings.POST(postRequest('/api/platform/principal-bindings', invalid))).status).toBe(400)
  }
  expect(
    (
      await principalBindings.POST(
        postRequest('/api/platform/principal-bindings', validBody, 'https://proompteng.ai', 'cross-site'),
      )
    ).status,
  ).toBe(403)
  process.env.PLATFORM_PORTAL = 'desktop'
  expect((await principalBindings.GET(request('/api/platform/principal-bindings'))).status).toBe(404)
  expect((await principalBindings.POST(postRequest('/api/platform/principal-bindings', validBody))).status).toBe(404)
  expect(calls).toHaveLength(before)
})
