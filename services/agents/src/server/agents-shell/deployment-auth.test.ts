import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { Effect } from 'effect'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { expect, it, onTestFinished, vi } from 'vitest'
import { parseAllDocuments } from 'yaml'

import * as identity from '../../linear-mcp/identity'
import * as kubernetes from '../kube-types'
import { invokeAgentRunMcpTool } from '../mcp'
import { connectProjectedMcpBridge } from '../projected-mcp-bridge'
import { authorizeWorkloadIsolatedSubmissionRequest, submitAgentRunEffect } from '../v1/agent-run-submit'
import { postAgentRunsHandler } from '../v1/agent-runs'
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

it('submits agy-ultra through Agents Shell with default job runtime, pinned runner image, and GitHub SecretBinding', async () => {
  const readYaml = (relativePath: string) =>
    parseAllDocuments(readFileSync(new URL(relativePath, import.meta.url), 'utf8')).map(
      (doc) => doc.toJS() as Record<string, unknown>,
    )
  const ultraDocs = readYaml('../../../../../argocd/applications/agents/agy-ultra-agent.yaml')
  const ultraProvider = ultraDocs.find((doc) => doc.kind === 'AgentProvider')!
  const ultraAgent = ultraDocs.find((doc) => doc.kind === 'Agent')!
  const ultraSecretBinding = readYaml('../../../../../argocd/applications/agents/agy-ultra-secretbinding.yaml')[0]!
  const codexSecretBinding = readYaml('../../../../../argocd/applications/agents/codex-secretbinding.yaml')[0]!
  const githubVcsProvider = readYaml('../../../../../argocd/applications/agents/codex-versioncontrolprovider.yaml')[0]!

  const shellSubject = 'system:serviceaccount:agents:agents-shell'
  const audience = 'agents.proompteng.ai/agent-run-submit'
  const controller = (kind: string, name: string) => [
    { apiVersion: 'apps/v1', controller: true, kind, name, uid: name },
  ]
  const spec = { serviceAccountName: 'agents-shell' }
  const resources: Record<string, Record<string, unknown>> = {
    'pod/agents-shell-pod': {
      metadata: {
        uid: 'shell-pod-uid',
        labels: { 'app.kubernetes.io/name': 'agents-shell' },
        ownerReferences: controller('ReplicaSet', 'agents-shell-rs'),
      },
      spec,
      status: { phase: 'Running' },
    },
    'replicasets/agents-shell-rs': {
      metadata: { uid: 'agents-shell-rs', ownerReferences: controller('Deployment', 'agents-shell') },
    },
    'deployment/agents-shell': { metadata: { uid: 'agents-shell' }, spec: { template: { spec } } },
  }
  const review = {
    authenticated: true,
    username: shellSubject,
    groups: ['system:serviceaccounts:agents'],
    audiences: [audience],
    error: null,
    extra: {
      'authentication.kubernetes.io/pod-name': ['agents-shell-pod'],
      'authentication.kubernetes.io/pod-uid': ['shell-pod-uid'],
    },
  }
  const reviewToken = vi.fn(async () => review)
  const checkResource = vi.fn(async () => true)
  const recordsByDeliveryId = new Map<string, Record<string, unknown>>()
  const createdRuns = new Map<string, Record<string, unknown>>()
  const get = vi.fn(async (kind: string, name: string, ns: string) => {
    if (ns !== 'agents') return null
    if (kind === kubernetes.RESOURCE_MAP.Agent && name === 'agy-ultra') return ultraAgent
    if (kind === kubernetes.RESOURCE_MAP.AgentProvider && name === 'agy-ultra') return ultraProvider
    if (kind === kubernetes.RESOURCE_MAP.SecretBinding && name === 'agy-ultra-github-token') return ultraSecretBinding
    if (kind === kubernetes.RESOURCE_MAP.SecretBinding && name === 'codex-github-token') return codexSecretBinding
    if (kind === kubernetes.RESOURCE_MAP.VersionControlProvider && name === 'github') return githubVcsProvider
    if (kind === kubernetes.RESOURCE_MAP.AgentRun) return createdRuns.get(name) ?? null
    return resources[`${kind}/${name}`] ?? null
  })
  const kube = {
    ...kubernetes.createKubernetesClient(),
    get,
    list: vi.fn(async () => ({ items: [] })),
    createManifest: vi.fn(async (manifest: string) => {
      const parsed = JSON.parse(manifest) as Record<string, unknown>
      const name = 'agy-ultra-shell-1'
      const resource = {
        ...parsed,
        metadata: { ...(parsed.metadata as Record<string, unknown>), name, uid: 'uid-agy-ultra-shell-1' },
        status: { phase: 'Pending' },
      }
      createdRuns.set(name, resource)
      return resource
    }),
  } as unknown as kubernetes.KubernetesClient
  const store = {
    ready: Promise.resolve(),
    close: async () => {},
    listAgentRuns: async () => [],
    getAgentRunByDeliveryId: async (deliveryId: string) => recordsByDeliveryId.get(deliveryId) ?? null,
    getAgentRunIdempotencyKey: async () => null,
    reserveAgentRunIdempotencyKey: async (input: { namespace: string; agentName: string; idempotencyKey: string }) => ({
      created: true,
      record: { ...input, agentRunName: null, agentRunUid: null, createdAt: new Date() },
    }),
    deleteAgentRunIdempotencyKey: async () => true,
    assignAgentRunIdempotencyKey: async () => null,
    createAgentRun: async (input: {
      agentName: string
      deliveryId: string
      provider: string
      status: string
      externalRunId: string | null
      payload: Record<string, unknown>
    }) => {
      const record = { id: 'id-1', ...input }
      recordsByDeliveryId.set(input.deliveryId, record)
      return record
    },
    createAuditEvent: async () => ({ id: 'audit-1' }),
  }

  const root = await mkdtemp(join(tmpdir(), 'shell-ultra-'))
  const tokenPath = join(root, 'token')
  vi.stubEnv('AGENTS_SUBMISSION_TOKEN_PATH', tokenPath)
  vi.stubEnv('AGENTS_SUBMISSION_AUDIENCE', audience)
  vi.stubEnv('MCP_DEPLOYMENT_BINDINGS', '{"agents":{"agents-shell":"agents-shell"}}')
  onTestFinished(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  const apiDeps = {
    storeFactory: () => store as never,
    kubeClient: kube,
    runtimeConfig: { env: { AGENTS_AGENT_RUNNER_IMAGE: 'registry.ide-newton.ts.net/lab/agents-runner:pinned' } },
    authorizeWorkloadIsolatedSubmission: (
      request: Request,
      input: { namespace: string; providerName: string; kube: Pick<kubernetes.KubernetesClient, 'get'> },
    ) =>
      authorizeWorkloadIsolatedSubmissionRequest(request, {
        ...input,
        authenticator: { review: reviewToken, checkResource },
      }),
  }
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const request = new Request(url, init)
    expect(request.redirect).toBe('error')
    return postAgentRunsHandler(request, apiDeps)
  })

  const actor = { sender: 'greg', namespaces: new Set(['agents']) }
  const invoke = (
    payload: Record<string, unknown>,
    opts: { deliveryId?: string; dryRun?: boolean; secretBindingRef?: string } = {},
  ) =>
    invokeAgentRunMcpTool(
      'create_agent_run',
      {
        deliveryId: opts.deliveryId ?? 'ultra-shell-1',
        ...(opts.dryRun === false ? {} : { dryRun: true }),
        ...(opts.secretBindingRef ? { secretBindingRef: opts.secretBindingRef } : {}),
        payload,
      },
      gatewayUrl.href,
      actor,
    )

  await writeFile(tokenPath, token('rotated-1', shellSubject))
  const ok = await invoke({
    namespace: 'agents',
    agentRef: { name: 'agy-ultra' },
    implementation: { text: 'Reply with AGY_READY.' },
    vcsPolicy: { required: false, mode: 'none' },
  })
  expect(ok.structuredContent).toMatchObject({
    ok: true,
    result: {
      dryRun: true,
      providerName: 'agy-ultra',
      resolvedWorkloadImage: 'registry.ide-newton.ts.net/lab/agents-runner:pinned',
      resource: { spec: { runtime: { type: 'job' } } },
    },
  })
  expect(reviewToken).toHaveBeenLastCalledWith(token('rotated-1', shellSubject), audience)

  const githubPayload = {
    namespace: 'agents',
    agentRef: { name: 'agy-ultra' },
    implementation: { text: 'Open a bounded PR for proompteng/lab.' },
    parameters: { repository: 'proompteng/lab' },
    vcsRef: { name: 'github' },
    vcsPolicy: { required: true, mode: 'read-write' },
  }
  const ghDryRun = await invoke(githubPayload, { deliveryId: 'ultra-shell-gh-dry' })
  expect(ghDryRun.structuredContent).toMatchObject({
    ok: true,
    result: {
      dryRun: true,
      providerName: 'agy-ultra',
      policy: { secretBindingRef: 'agy-ultra-github-token', requiredSecrets: ['github-token'] },
      resource: { spec: { runtime: { type: 'job' }, vcsRef: { name: 'github' } } },
    },
  })
  const ghCreate = await invoke(githubPayload, { deliveryId: 'ultra-shell-gh-live', dryRun: false })
  expect(ghCreate.structuredContent).toMatchObject({
    ok: true,
    result: {
      agentRun: { id: 'id-1', deliveryId: 'ultra-shell-gh-live', externalRunId: 'agy-ultra-shell-1' },
    },
  })
  const ghReplay = await invoke(githubPayload, { deliveryId: 'ultra-shell-gh-live', dryRun: false })
  expect(ghReplay.structuredContent).toMatchObject({ ok: true, result: { idempotent: true } })

  await expect(
    invoke({ ...githubPayload, parameters: { repository: 'other/repo' } }, { deliveryId: 'ultra-shell-bad-repo' }),
  ).rejects.toThrow('not allowed')
  await expect(
    invoke(githubPayload, { deliveryId: 'ultra-shell-codex-binding', secretBindingRef: 'codex-github-token' }),
  ).rejects.toThrow('does not include subject Agent/agy-ultra')
  await expect(
    invoke({ ...githubPayload, secrets: ['github-token'] }, { deliveryId: 'ultra-shell-secret' }),
  ).rejects.toThrow('payload.policy.secretBindingRef is required')

  await expect(
    invoke({
      namespace: 'other',
      agentRef: { name: 'agy-ultra' },
      implementation: { text: 'Reply with AGY_READY.' },
      vcsPolicy: { mode: 'none' },
    }),
  ).rejects.toThrow('outside')

  await expect(
    invoke({
      namespace: 'agents',
      agentRef: { name: 'agy-ultra' },
      implementation: { text: 'Reply with AGY_READY.' },
      vcsPolicy: { mode: 'none' },
      workload: { image: 'alpine:3.20' },
    }),
  ).rejects.toThrow('pinned runner image')

  review.audiences = [shellAudience]
  await writeFile(tokenPath, token('wrong-aud', shellSubject))
  await expect(
    invoke({
      namespace: 'agents',
      agentRef: { name: 'agy-ultra' },
      implementation: { text: 'Reply with AGY_READY.' },
      vcsPolicy: { mode: 'none' },
    }),
  ).rejects.toThrow('invalid_token')

  // Verify direct submitAgentRunEffect also preserves the dependency contract used above.
  const directCheck = await Effect.runPromise(
    submitAgentRunEffect(
      new Request('http://agents.local/v1/agent-runs?dryRun=true', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'direct-unauth' },
        body: JSON.stringify({
          namespace: 'agents',
          agentRef: { name: 'agy-ultra' },
          runtime: { type: 'job' },
          implementation: { text: 'Reply with AGY_READY.' },
        }),
      }),
      apiDeps,
    ).pipe(Effect.result),
  )
  expect(directCheck._tag).toBe('Failure')
  expect(send).toHaveBeenCalled()
})
