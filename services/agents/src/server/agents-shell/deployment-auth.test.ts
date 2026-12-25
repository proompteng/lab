import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { expect, it, onTestFinished, vi } from 'vitest'

import * as identity from '../../linear-mcp/identity'
import * as kubernetes from '../kube-types'
import { invokeAgentRunMcpTool } from '../mcp'
import { connectProjectedMcpBridge } from '../projected-mcp-bridge'
import { authorizeWorkloadIsolatedSubmissionRequest } from '../v1/agent-run-submit'
import { AuthVerifier } from './auth'
import { testShellConfig } from './test-config'
import { createAgentsShellRequestHandler } from './http'
import { createAgentsShellTools } from './tools'

const subject = 'system:serviceaccount:science:analyst'
const env = {
  AGENTS_SHELL_DEPLOYMENT_ROLES: JSON.stringify({ [subject]: 'admin' }),
  MCP_DEPLOYMENT_BINDINGS: '{"science":{"analyst":"lab"}}',
}
const shellAudience = testShellConfig(env).resource
const gatewayUrl = new URL('http://shell.test/mcp')
const token = (id: string, sub = subject) =>
  ['e30', Buffer.from(JSON.stringify({ sub, jti: id })).toString('base64url'), 'signature'].join('.')

const fixture = () => {
  const controller = (kind: string, name: string) => [
    { apiVersion: 'apps/v1', controller: true, kind, name, uid: name },
  ]
  const spec = { serviceAccountName: 'analyst' }
  const resources: Record<string, Record<string, unknown>> = {
    'pod/worker': {
      metadata: {
        uid: 'uid',
        labels: { 'app.kubernetes.io/name': 'lab' },
        ownerReferences: controller('ReplicaSet', 'rs'),
      },
      spec,
      status: { phase: 'Running' },
    },
    'replicasets/rs': { metadata: { uid: 'rs', ownerReferences: controller('Deployment', 'lab') } },
    'deployment/lab': { metadata: { uid: 'lab' }, spec: { template: { spec } } },
  }
  const review = {
    authenticated: true,
    username: subject,
    groups: ['system:serviceaccounts:science'],
    audiences: [shellAudience],
    error: null,
    extra: { 'authentication.kubernetes.io/pod-name': ['worker'], 'authentication.kubernetes.io/pod-uid': ['uid'] },
  }
  const reviewToken = vi.fn(async (_token: string, _audience?: string) => review)
  const get = vi.fn(async (kind: string, name: string, ns: string) =>
    ns === 'science' ? (resources[kind + '/' + name] ?? null) : null,
  )
  vi.spyOn(identity, 'createKubernetesTokenReviewer').mockReturnValue(reviewToken)
  const kube = kubernetes.createKubernetesClient()
  vi.spyOn(kubernetes, 'createKubernetesClient').mockReturnValue({ ...kube, get })
  onTestFinished(() => {
    vi.restoreAllMocks()
  })
  return { review, reviewToken, get }
}

it('continues to verify OAuth signatures and granted scopes independently of workload access', async () => {
  const { reviewToken, get } = fixture()
  const config = testShellConfig({ ...env, AGENTS_SHELL_ALLOWED_USERNAMES: 'owner' })
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ keys: [await exportJWK(publicKey)] }))
  const bearer = await new SignJWT({ preferred_username: 'owner', scope: 'agents-shell.read' })
    .setSubject('oauth-user')
    .setIssuer(config.issuer)
    .setAudience(config.resource)
    .setProtectedHeader({ alg: 'ES256' })
    .setExpirationTime('2m')
    .sign(privateKey)
  const verifier = new AuthVerifier(config)
  const verified = await verifier.verify(bearer)
  expect(verified.subject).toBe('oauth-user')
  expect(verified.scopes).toEqual(new Set(['agents-shell.read']))
  await expect(verifier.verify(bearer + 'x')).rejects.toThrow()
  expect(reviewToken).not.toHaveBeenCalled()
  expect(get).not.toHaveBeenCalled()
})

it.each(['read', 'write', 'admin'])('assigns only the configured %s workload scope', async (role) => {
  fixture()
  const verifier = new AuthVerifier(
    testShellConfig({ ...env, AGENTS_SHELL_DEPLOYMENT_ROLES: JSON.stringify({ [subject]: role }) }),
  )
  expect((await verifier.verify(token('active'))).scopes).toEqual(new Set(['agents-shell.' + role]))
})

it('requires exactly one known role per bound workload', () => {
  for (const grants of [{}, { [subject]: 'owner' }, { [subject]: 'admin', other: 'admin' }, [], null]) {
    expect(() => testShellConfig({ ...env, AGENTS_SHELL_DEPLOYMENT_ROLES: JSON.stringify(grants) })).toThrow()
  }
})

it('requires a verified, current and explicitly bound workload for the resource audience', async () => {
  const { review, reviewToken, get } = fixture()
  const verifier = new AuthVerifier(testShellConfig(env))
  await expect(verifier.verify(token('active'))).resolves.toMatchObject({
    subject,
    scopes: new Set(['agents-shell.admin']),
  })
  expect(reviewToken).toHaveBeenCalledWith(token('active'), shellAudience)
  expect(get).toHaveBeenLastCalledWith('deployment', 'lab', 'science')
  review.audiences = ['another-resource']
  await expect(verifier.verify(token('wrong-audience'))).rejects.toThrow()
  review.audiences = [shellAudience]
  review.username = 'system:serviceaccount:science:other'
  await expect(verifier.verify(token('spoofed'))).rejects.toThrow()
  review.username = subject
  review.extra['authentication.kubernetes.io/pod-uid'] = ['stale']
  await expect(verifier.verify(token('retired'))).rejects.toThrow()
  expect(testShellConfig({}).deployments.size).toBe(0)
})

it('delivers the complete Agents Shell tool catalog and a real call with a rotated pod token', async () => {
  const { reviewToken } = fixture()
  const root = await mkdtemp(join(tmpdir(), 'shell-auth-'))
  const tokenPath = join(root, 'token')
  const handle = createAgentsShellRequestHandler(testShellConfig({ ...env, AGENTS_SHELL_WORKSPACE_ROOT: root }))
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-worker', version: '1' })
  let stop: Awaited<ReturnType<typeof connectProjectedMcpBridge>> | undefined
  try {
    await writeFile(tokenPath, token('initial'))
    stop = await connectProjectedMcpBridge(serverSide, {
      name: 'agents-shell',
      gatewayUrl,
      tokenPath,
      timeoutMs: 10000,
      fetch: (url, init) => handle(new Request(url, init)),
    })
    await client.connect(clientSide)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(
      createAgentsShellTools(testShellConfig(env))
        .map((t) => t.name)
        .concat('agent_guide')
        .sort(),
    )
    expect(reviewToken).toHaveBeenCalledWith(token('initial'), shellAudience)
    await writeFile(tokenPath, token('rotated'))
    const reply = await client.callTool({ name: 'agent_guide', arguments: {} }, CallToolResultSchema)
    expect(reply).toMatchObject({ structuredContent: { guide: expect.stringContaining(join(root, 'lab')) } })
    expect(reviewToken).toHaveBeenCalledWith(token('rotated'), shellAudience)
  } finally {
    await client.close()
    await stop?.()
    await rm(root, { recursive: true, force: true })
  }
})

it('submits through the signed-in MCP actor using only its rotating Deployment identity', async () => {
  const { review, reviewToken, get } = fixture()
  const audience = 'test-submit'
  const root = await mkdtemp(join(tmpdir(), 'submit-'))
  const tokenPath = join(root, 'token')
  vi.stubEnv('AGENTS_SUBMISSION_TOKEN_PATH', tokenPath)
  vi.stubEnv('AGENTS_SUBMISSION_AUDIENCE', audience)
  vi.stubEnv('MCP_DEPLOYMENT_BINDINGS', env.MCP_DEPLOYMENT_BINDINGS)
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  review.audiences = [audience]
  const checkResource = vi.fn(async () => true)
  const authorize = (request: Request) =>
    authorizeWorkloadIsolatedSubmissionRequest(request, {
      namespace: 'science',
      providerName: 'isolated',
      kube: { get },
      authenticator: { review: reviewToken, checkResource },
    })
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const request = new Request(url, init)
    expect(new URL(request.url).pathname).toBe('/v1/agent-runs')
    expect(request.redirect).toBe('error')
    await authorize(request)
    return Response.json({ ok: true, dryRun: true })
  })
  const actor = { sender: 'operator', namespaces: new Set(['science']) }
  const submit = (namespace: string) =>
    invokeAgentRunMcpTool(
      'create_agent_run',
      {
        deliveryId: 'one',
        dryRun: true,
        payload: { namespace, agentRef: { name: 'sample' }, implementation: { text: 'verify' } },
      },
      gatewayUrl.href,
      actor,
    )
  await expect(submit('other')).rejects.toThrow('outside')
  expect(send).not.toHaveBeenCalled()
  for (const id of ['first', 'second']) {
    await writeFile(tokenPath, token(id))
    await submit('science')
    expect(reviewToken).toHaveBeenLastCalledWith(token(id), audience)
  }
  expect(checkResource).toHaveBeenCalledWith(
    review,
    expect.objectContaining({ namespace: 'science', verb: 'create', resource: 'agentruns' }),
  )
  checkResource.mockResolvedValueOnce(false)
  await expect(submit('science')).rejects.toThrow('RBAC denied')
  review.audiences = [shellAudience]
  await expect(submit('science')).rejects.toThrow('invalid_token')
  await expect(authorize(new Request(gatewayUrl))).rejects.toThrow('bearer token required')
})
