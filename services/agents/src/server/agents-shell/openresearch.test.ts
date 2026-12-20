import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, it, onTestFinished, vi } from 'vitest'

import { COLAB_AUDIENCE } from '../../colab-mcp/config'
import { openResearchSubject } from '../openresearch-identity'
import { connectProjectedMcpBridge } from '../projected-mcp-bridge'
import { defaultAgentsShellConfigFromEnv } from './config'
import { createAgentsShellRequestHandler } from './http'
import { createOpenResearchVerifier, shellAudience } from './openresearch'
import { createAgentsShellTools } from './tools'

const fixture = () => {
  const controller = (kind: string, name: string) => [
    { apiVersion: 'apps/v1', controller: true, kind, name, uid: name },
  ]
  const spec = { serviceAccountName: 'openresearch-colab' }
  const resources: Record<string, Record<string, unknown>> = {
    'pod/orx': {
      metadata: {
        uid: 'uid',
        labels: { 'app.kubernetes.io/name': 'openresearch' },
        ownerReferences: controller('ReplicaSet', 'rs'),
      },
      spec,
      status: { phase: 'Running' },
    },
    'replicasets/rs': { metadata: { uid: 'rs', ownerReferences: controller('Deployment', 'openresearch') } },
    'deployment/openresearch': { metadata: { uid: 'openresearch' }, spec: { template: { spec } } },
  }
  const review = {
    authenticated: true,
    username: openResearchSubject,
    groups: ['system:serviceaccounts:openresearch'],
    audiences: [shellAudience],
    error: null,
    extra: { 'authentication.kubernetes.io/pod-name': ['orx'], 'authentication.kubernetes.io/pod-uid': ['uid'] },
  }
  const reviewToken = vi.fn(async (_token: string, _audience: string) => review)
  const get = vi.fn(async (kind: string, name: string, ns: string) =>
    ns === 'openresearch' ? (resources[kind + '/' + name] ?? null) : null,
  )
  const verify = createOpenResearchVerifier({ get }, reviewToken)
  return { review, reviewToken, verify }
}

const gatewayUrl = new URL('http://agents-shell.agents.svc.cluster.local/mcp/openresearch')
it('accepts only the dedicated audience and current dashboard identity on the opt-in route', async () => {
  const { verify, review } = fixture()
  const root = await mkdtemp(join(tmpdir(), 'shell-auth-'))
  onTestFinished(async () => rm(root, { recursive: true, force: true }))
  const config = defaultAgentsShellConfigFromEnv({ AGENTS_SHELL_WORKSPACE_ROOT: root })
  const send = (token: string) =>
    new Request(gatewayUrl, { method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {} })
  expect((await createAgentsShellRequestHandler(config)(send('disabled'))).status).toBe(404)
  const handler = createAgentsShellRequestHandler(config, undefined, verify)
  expect((await handler(send(''))).status).toBe(401)
  await expect(verify('worker')).resolves.toMatchObject({
    subject: openResearchSubject,
    scopes: new Set(['agents-shell.read', 'agents-shell.write', 'agents-shell.admin']),
  })
  review.audiences = [COLAB_AUDIENCE]
  expect((await handler(send('colab'))).status).toBe(403)
  review.audiences = [shellAudience]
  review.username = 'system:serviceaccount:agents:agy-ultra'
  expect((await handler(send('runner'))).status).toBe(403)
  review.username = openResearchSubject
  review.extra['authentication.kubernetes.io/pod-uid'] = ['stale']
  expect((await handler(send('retired'))).status).toBe(403)
})

it('delivers the complete Agents Shell tool catalog and a real call with a rotated pod token', async () => {
  const { verify, reviewToken } = fixture()
  const root = await mkdtemp(join(tmpdir(), 'shell-auth-'))
  const tokenPath = join(root, 'token')
  const handle = createAgentsShellRequestHandler(
    defaultAgentsShellConfigFromEnv({ AGENTS_SHELL_WORKSPACE_ROOT: root }),
    undefined,
    verify,
  )
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'orx-worker', version: '1' })
  let stop: Awaited<ReturnType<typeof connectProjectedMcpBridge>> | undefined
  try {
    await writeFile(tokenPath, 'initial')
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
      createAgentsShellTools()
        .map((t) => t.name)
        .sort(),
    )
    expect(reviewToken).toHaveBeenCalledWith('initial', shellAudience)
    await writeFile(tokenPath, 'rotated')
    const reply = await client.callTool({ name: 'agent_guide', arguments: {} }, CallToolResultSchema)
    expect(reply).toMatchObject({ structuredContent: { guide: expect.stringContaining('/workspace/lab') } })
    expect(reviewToken).toHaveBeenCalledWith('rotated', shellAudience)
  } finally {
    await client.close()
    await stop?.()
    await rm(root, { recursive: true, force: true })
  }
})
