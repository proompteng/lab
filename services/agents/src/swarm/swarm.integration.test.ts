import { createHash } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createKyselyDb } from '../server/db'
import { RESOURCE_MAP, type KubernetesClient } from '../server/kube-types'
import { up } from '../server/migrations/20261129_agents_swarm_board'
import { readNested } from '../server/primitives'
import {
  AgentProviderStage,
  PROVIDER_AUTH_LEASE_ANNOTATION,
  PROVIDER_AUTH_MODEL_ANNOTATION,
  ProviderAuthorizationError,
  type AgentProviderAuthorizer,
  type AuthorizeAgentProviderInput,
} from '../server/provider-auth'
import type { TokenReviewIdentity } from '../linear-mcp/identity'
import type { SwarmDurableExecutionHooks } from './durable'
import { createSwarmHttpHandler } from './http'
import { createSwarmOperations, initializeSwarm } from './operations'
import { reconcileCoordinatedSwarm } from './reconciler'
import { parseSwarm, validateSwarmDurableLaunch } from './resources'
import {
  SWARM_API_VERSION,
  SWARM_ATTEMPT_GENERATION,
  SWARM_ATTEMPT_HEADER,
  SWARM_AUDIENCE,
  SWARM_INPUT_DIGEST,
  SWARM_LABEL,
  SWARM_LOGICAL_OP_ID,
  SWARM_MEMBER,
  SWARM_OPERATION_ID_HEADER,
  SWARM_WORKSPACE_UID,
  SWARM_WORKSPACE_UID_HEADER,
  swarmMemberLabel,
} from './schema'
import { createSwarmSignals } from './signals'
import { createSwarmStore } from './store'

const rawUrl = process.env.AGENTS_SWARM_TEST_DATABASE_URL ?? process.env.AGENTS_STORE_TEST_DATABASE_URL
const url = (() => {
  if (!rawUrl) return undefined
  const parsed = new URL(rawUrl)
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]'
  if (isLoopback && !parsed.searchParams.has('sslmode') && !process.env.PGSSLMODE && !process.env.AGENTS_DB_SSLMODE) {
    parsed.searchParams.set('sslmode', 'disable')
  }
  return parsed.href
})()
const human = { name: 'human' } as const
const signal = () => AbortSignal.timeout(5_000)

const fixture = () => {
  let id = 0
  const uid = crypto.randomUUID()
  const resource = {
    apiVersion: SWARM_API_VERSION,
    kind: 'Swarm',
    metadata: { name: 'test-swarm', namespace: 'agents', uid, resourceVersion: '1', generation: 1 },
    spec: {
      coordination: {
        brief: 'Coordinate the test',
        coordinator: { provider: 'codex' },
        steerMentions: true,
        workers: [{ name: 'worker_', provider: 'google', workspace: 'branch', brief: 'Implement' }],
        providers: [
          { name: 'codex', agentRef: 'codex-agent', models: ['sol', 'astra'] },
          { name: 'google', agentRef: 'google-agent', models: ['carbon'] },
          { name: 'anypi', agentRef: 'anypi-agent', models: ['qwen38-flamingo'] },
        ],
        vcs: { providerRef: 'github', repository: 'example/swarm', baseBranch: 'main' },
      },
    },
  }
  const resources = new Map<string, Record<string, unknown>>()
  const set = (kind: string, obj: Record<string, unknown>) =>
    resources.set(kind + '/' + readNested(obj, ['metadata', 'name']), obj)
  set(RESOURCE_MAP.Swarm, resource)
  for (const { name, agentRef } of resource.spec.coordination.providers) {
    set(RESOURCE_MAP.AgentProvider, { metadata: { name }, spec: {} })
    set(RESOURCE_MAP.Agent, { metadata: { name: agentRef }, spec: { providerRef: { name } } })
  }
  const get = async (kind: string, name: string) => structuredClone(resources.get(kind + '/' + name) ?? null)
  const kube: KubernetesClient = {
    get: vi.fn(get),
    list: vi.fn(async (kind: string, _ns: string, selector?: string) => ({
      items: [...resources]
        .filter(
          ([key, obj]) =>
            key.startsWith(kind + '/') &&
            (!selector ||
              selector.split(',').every((part) => {
                const [key, value] = part.split('=')
                return readNested(obj, ['metadata', 'labels', key!]) === value
              })),
        )
        .map(([, obj]) => structuredClone(obj)),
    })),
    createManifest: vi.fn(async (manifest) => {
      const obj = JSON.parse(manifest)
      obj.metadata.uid = 'fixture-' + ++id
      obj.metadata.resourceVersion = '1'
      const kinds = { AgentRun: RESOURCE_MAP.AgentRun, PersistentVolumeClaim: 'pvc', ConfigMap: 'configmap' }
      set(kinds[obj.kind as keyof typeof kinds], obj)
      return structuredClone(obj)
    }),
    applyStatus: vi.fn(async (obj) => obj),
    delete: vi.fn(async (kind, name) => {
      resources.delete(kind + '/' + name)
      return {}
    }),
    logs: vi.fn(async () => ''),
    apply: vi.fn(),
    applyManifest: vi.fn(),
    patch: vi.fn(),
    listEvents: vi.fn(),
  }
  return { resource, swarm: parseSwarm(resource), kube, set, resources }
}

describe.skipIf(!url)('Swarm over PostgreSQL and the HTTP/MCP boundary', () => {
  const schema = 'swarm_test_' + crypto.randomUUID().replaceAll('-', '')
  const root = url ? createKyselyDb(url) : undefined
  const database = url ? new URL(url) : undefined
  database?.searchParams.set('options', '-csearch_path=' + schema)
  const db = database ? createKyselyDb(database.href) : undefined
  const peerDb = database ? createKyselyDb(database.href) : undefined
  const store = db ? createSwarmStore(db) : undefined
  const peer = peerDb ? createSwarmStore(peerDb) : undefined
  const signals = url ? createSwarmSignals(url) : undefined
  beforeAll(async () => {
    await root!.schema.createSchema(schema).execute()
    await up(db!)
  })
  afterAll(async () => {
    await signals?.close()
    await peerDb?.destroy()
    await db?.destroy()
    await root?.schema.dropSchema(schema).ifExists().cascade().execute()
    await root?.destroy()
  })

  it('serializes concurrent authors, redacts before saving, and preserves int64 across cursor and exact reads', async () => {
    const { swarm, kube } = fixture()
    const ops = createSwarmOperations(store!, signals!, kube)
    await initializeSwarm(store!, kube, swarm)
    const key = swarm.metadata
    await db!.updateTable('agent_swarm_boards').set({ head: '9007199254740991' }).where('uid', '=', key.uid).execute()
    const author = createSwarmOperations(peer!, signals!, kube)
    const posts = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        (i % 2 ? author : ops).post(swarm, human, {
          text: `@worker_ see person@example.com ghp_veryPrivate${i}\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----`,
          kind: 'message',
          urgent: false,
        }),
      ),
    )
    expect(new Set(posts.map(({ post }) => post.seq)).size).toBe(24)
    expect(posts.every(({ post }) => post.mentions.join() === 'worker_')).toBe(true)
    expect(JSON.stringify(posts)).not.toMatch(/ghp_|BEGIN PRIVATE KEY|secret/)
    const recent = await store!.read(key.uid, {})
    expect(recent).toHaveLength(20)
    expect(recent.at(-1)?.seq).toBe('9007199254741015')
    const cursor = await peer!.read(key.uid, { since: '9007199254740990', limit: 2 })
    expect(cursor.map(({ seq }) => seq)).toEqual(['9007199254740992', '9007199254740993'])
    const exact = await peer!.read(key.uid, { seqs: [recent.at(-1)!.seq, '1', '999'] })
    expect(exact.map(({ seq }) => seq)).toEqual(['1', '9007199254741015'])
    const recreated = { ...key, uid: crypto.randomUUID() }
    expect(await store!.read(recreated.uid, {})).toEqual([])
  })

  it('binds pods, ignores irrelevant posts while parked, and wakes with the whole gap across replicas', async () => {
    const { swarm, resource, kube, set } = fixture()
    await reconcileCoordinatedSwarm(kube, store!, resource, signal())
    const member = (await store!.snapshot(swarm.metadata)).roster.members.find(({ name }) => name === 'worker_')!
    const run = member.run!
    const runRef = { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: run.name, uid: run.uid }
    const jobRef = { apiVersion: 'batch/v1', kind: 'Job', name: 'worker-job', uid: 'worker-job-uid' }
    const stored = (await kube.get(RESOURCE_MAP.AgentRun, run.name, 'agents'))!
    set(RESOURCE_MAP.AgentRun, { ...stored, status: { phase: 'Running', runtimeRef: { ...jobRef, type: 'job' } } })
    set('job', { metadata: { ...jobRef, ownerReferences: [runRef] } })
    set('pod', {
      metadata: { name: 'worker-pod', uid: 'worker-pod-uid', ownerReferences: [jobRef] },
      status: { phase: 'Running' },
      spec: { serviceAccountName: 'runner' },
    })
    const identity: TokenReviewIdentity = {
      authenticated: true,
      error: null,
      username: 'system:serviceaccount:agents:runner',
      groups: ['system:serviceaccounts:agents'],
      audiences: [SWARM_AUDIENCE],
      extra: {
        'authentication.kubernetes.io/pod-name': ['worker-pod'],
        'authentication.kubernetes.io/pod-uid': ['worker-pod-uid'],
      },
    }
    const handler = createSwarmHttpHandler({
      kube,
      signals: signals!,
      store: async () => store!,
      checkResource: async () => true,
      namespaces: ['agents'],
      review: async (token, audience) =>
        token === 'operator' && !audience
          ? { ...identity, username: 'operator', extra: {}, audiences: [] }
          : token === 'triage'
            ? { ...identity, audiences: [] }
            : identity,
    })
    const request = (endpoint: string, body?: object, overrides?: Record<string, string>) =>
      new Request('http://swarm.test/v1/swarms/test-swarm/' + endpoint, {
        method: body ? 'POST' : 'GET',
        body: body && JSON.stringify(body),
        headers: {
          authorization: 'Bearer runner',
          'x-agent-run-name': run.name,
          'x-agent-run-uid': run.uid!,
          'x-swarm-uid': swarm.metadata.uid,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...overrides,
        },
        signal: signal(),
      })
    expect((await handler(request('board', undefined, { 'x-swarm-uid': 'different-incarnation' }))).status).toBe(403)
    expect((await handler(request('board', undefined, { 'x-agent-run-uid': 'mismatched-run' }))).status).toBe(403)
    expect((await handler(request('board', undefined, { authorization: 'Bearer triage' }))).status).toBe(403)
    expect(
      (
        await handler(
          new Request('http://swarm.test/v1/swarms/test-swarm/board', {
            headers: { authorization: 'Bearer triage' },
          }),
        )
      ).status,
    ).toBe(403)
    expect((await handler(request('board', { text: 'fake', sender: 'coordinator' }))).status).toBe(400)

    const rpc = (id: number, method: string, params?: object) =>
      handler(request('mcp', { jsonrpc: '2.0', id, method, params }))
    const listed = await rpc(1, 'tools/list')
    expect(listed.status).toBe(200)
    expect((await listed.json()).result.tools.map(({ name }: { name: string }) => name)).toEqual([
      'swarm',
      'post_message',
      'read_board',
      'swarm_wait',
    ])
    const call = await rpc(2, 'tools/call', { name: 'post_message', arguments: { text: 'starting my assignment' } })
    const own = (await call.json()).result.structuredContent.post
    expect(own.sender).toBe('worker_')
    const waiting = rpc(3, 'tools/call', { name: 'swarm_wait', arguments: { since: own.seq } })
    await vi.waitFor(async () => {
      const current = await store!.snapshot(swarm.metadata)
      expect(current.roster.members.find(({ name }) => name === 'worker_')?.wait?.since).toBe(own.seq)
    })
    const author = createSwarmOperations(peer!, signals!, kube)
    await author.post(swarm, human, { text: 'public background', kind: 'message', urgent: false })
    expect((await store!.snapshot(swarm.metadata)).roster.members.find(({ name }) => name === 'worker_')?.state).toBe(
      'waiting',
    )
    await author.post(swarm, human, { text: '@all use this evidence', kind: 'message', urgent: false })
    expect(
      (await (await waiting).json()).result.structuredContent.posts.map(({ text }: { text: string }) => text),
    ).toEqual(['public background', '@all use this evidence'])

    const afterWake = (await store!.snapshot(swarm.metadata)).head
    const message = await author.post(swarm, human, { text: 'already here', kind: 'message', urgent: false })
    const immediate = await handler(request('wait', { since: afterWake, mentions_only: false }))
    expect(await immediate.json()).toEqual({ posts: [message.post] })
  })

  it('spawns authorized slices, preserves run lineage and workspace, revives and switches without creating two writers', async () => {
    const { swarm, resource, kube, set } = fixture()
    const reconcile = () => reconcileCoordinatedSwarm(kube, store!, resource, signal())
    await reconcile()
    const ops = createSwarmOperations(store!, signals!, kube)
    const members = async () => (await store!.snapshot(swarm.metadata)).roster.members
    const worker = (await members()).find(({ name }) => name === 'worker_')!
    const actor = { name: worker.name, run: { name: worker.run!.name, uid: worker.run!.uid! } }
    const added = await ops.action(swarm, actor, {
      action: 'add',
      name: 'slice',
      provider: 'anypi',
      tasks: ['API', 'helm'],
      brief: 'Verify',
      fork: 'worker_',
    })
    expect(added).toMatchObject({
      members: [
        { name: 'slice-1', spawnedBy: 'worker_', forkedFrom: 'worker_', state: 'working', provider: 'anypi' },
        { name: 'slice-2', spawnedBy: 'worker_', forkedFrom: 'worker_', state: 'working', provider: 'anypi' },
      ],
    })
    expect((await peer!.read(swarm.metadata.uid, { limit: 2 })).map(({ text }) => text)).toEqual([
      expect.stringContaining('Your slice: API'),
      expect.stringContaining('Your slice: helm'),
    ])
    await expect(
      ops.action(swarm, actor, { action: 'kill', name: 'coordinator', cleanupWorkspace: false }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      ops.action(swarm, actor, { action: 'add', name: 'outside', provider: 'unknown', brief: 'Denied' }),
    ).rejects.toMatchObject({ status: 403 })

    const active = (await kube.get(RESOURCE_MAP.AgentRun, worker.run!.name, 'agents'))!
    set(RESOURCE_MAP.AgentRun, { ...active, status: { phase: 'Succeeded', runner: { threadId: 'session-id' } } })
    await reconcile()
    expect((await members()).find(({ name }) => name === actor.name)).toMatchObject({
      state: 'stopped',
      session: { id: 'session-id' },
    })
    await ops.post(swarm, human, { text: '@worker_ another task', kind: 'message', urgent: false })
    await reconcile()
    const revived = (await members()).find(({ name }) => name === actor.name)!
    expect(revived).toMatchObject({ attempt: 2, workspaceClaim: worker.workspaceClaim, state: 'working' })
    expect(await kube.get(RESOURCE_MAP.AgentRun, revived.run!.name, 'agents')).toMatchObject({
      spec: {
        parameters: { repository: 'example/swarm', head: 'codex/swarm-test-swarm-worker_' },
        implementation: { inline: { text: expect.stringContaining('another task') } },
      },
    })
    const replacement = { name: revived.name, run: { name: revived.run!.name, uid: revived.run!.uid! } }
    await ops.action(swarm, replacement, {
      action: 'model',
      provider: 'codex',
      model: 'astra',
      reason: 'Quota exhausted',
    })
    const labels = { [SWARM_LABEL]: swarm.metadata.uid, [SWARM_MEMBER]: swarmMemberLabel(worker.name) }
    set('pods', { metadata: { name: 'lingering', labels }, status: { phase: 'Running' } })
    await reconcile()
    expect(kube.delete).toHaveBeenCalledWith(RESOURCE_MAP.AgentRun, replacement.run.name, 'agents', {
      uid: replacement.run.uid,
      foreground: true,
    })
    await reconcile()
    expect((await members()).find(({ name }) => name === actor.name)).toMatchObject({ attempt: 2, state: 'stopped' })
    set('pods', { metadata: { name: 'lingering', labels }, status: { phase: 'Failed' } })
    await reconcile()
    await reconcile()
    expect((await members()).find(({ name }) => name === actor.name)).toMatchObject({
      attempt: 3,
      workspaceClaim: worker.workspaceClaim,
      state: 'working',
      provider: 'codex',
      model: 'astra',
    })
    await ops.action(swarm, human, { action: 'kill', name: worker.name, cleanupWorkspace: false })
    await reconcile()
    await reconcile()
    expect((await members()).find(({ name }) => name === worker.name)).toMatchObject({
      state: 'killed',
      workspaceCleanup: 'retained',
    })
    await ops.post(swarm, human, { text: '@worker_ must not revive', kind: 'message', urgent: false })
    expect((await members()).find(({ name }) => name === worker.name)?.run).toBeUndefined()
    expect(await kube.get('pvc', worker.workspaceClaim, 'agents')).not.toBeNull()
  })

  it('serializes kill, urgent posts and competing reconciles during a replacement drain', async () => {
    const { swarm, resource, kube, set } = fixture()
    const reconcile = (dbStore = store!) => reconcileCoordinatedSwarm(kube, dbStore, resource, signal())
    const operator = createSwarmOperations(peer!, signals!, kube)
    const runner = createSwarmOperations(store!, signals!, kube)
    const worker = async () =>
      (await peer!.snapshot(swarm.metadata)).roster.members.find(({ name }) => name === 'worker_')!
    await Promise.all([reconcile(), reconcile(peer)])
    const original = await worker()
    const actor = { name: original.name, run: { name: original.run!.name, uid: original.run!.uid! } }
    await runner.action(swarm, actor, { action: 'model', provider: 'codex', model: 'astra', reason: 'Change provider' })
    const labels = { [SWARM_LABEL]: swarm.metadata.uid, [SWARM_MEMBER]: swarmMemberLabel(actor.name) }
    set('pods', { metadata: { name: 'unreaped', labels }, status: { phase: 'Running' } })
    const urgent = () =>
      operator.post(swarm, human, { text: '@worker_ late instruction', kind: 'message', urgent: true })
    await Promise.all([reconcile(), reconcile(peer), urgent()])
    expect(await worker()).toMatchObject({ attempt: original.attempt, replace: true, state: 'stopped' })
    await operator.action(swarm, human, { action: 'kill', name: actor.name, cleanupWorkspace: false })
    await expect(
      runner.post(swarm, actor, { text: 'old runner', kind: 'handoff', urgent: false }),
    ).rejects.toMatchObject({
      status: 403,
    })
    set('pods', { metadata: { name: 'unreaped', labels }, status: { phase: 'Failed' } })
    await Promise.all([reconcile(), urgent(), reconcile(peer)])
    await reconcile()
    const killed = await worker()
    expect(killed).toMatchObject({ attempt: original.attempt, state: 'killed' })
    expect(killed.run).toBeUndefined()
    expect(killed.replace).toBeUndefined()
    expect(killed.pendingSteer).toBeUndefined()
  })

  it('does not recreate an unbound assignment while its previous Pod is still using the workspace', async () => {
    const { swarm, resource, kube, set, resources } = fixture()
    const reconcile = () => reconcileCoordinatedSwarm(kube, store!, resource, signal())
    await initializeSwarm(store!, kube, swarm)
    const worker = async () =>
      (await store!.snapshot(swarm.metadata)).roster.members.find(({ name }) => name === 'worker_')!
    const original = (await worker()).run!
    const create = vi.mocked(kube.createManifest).getMockImplementation()!
    vi.mocked(kube.createManifest).mockImplementation(async (manifest, namespace) => {
      const result = await create(manifest, namespace)
      if (readNested(result, ['metadata', 'name']) === original.name) throw new Error('AgentRun creation response lost')
      return result
    })
    await reconcile()
    expect((await worker()).run?.uid).toBeUndefined()
    expect(await kube.get(RESOURCE_MAP.AgentRun, original.name, 'agents')).not.toBeNull()
    resources.delete(RESOURCE_MAP.AgentRun + '/' + original.name)
    vi.mocked(kube.createManifest).mockImplementation(create)
    const labels = { [SWARM_LABEL]: swarm.metadata.uid, [SWARM_MEMBER]: swarmMemberLabel('worker_') }
    set('pods', { metadata: { name: 'orphan-writer', labels }, status: { phase: 'Running' } })
    await reconcile()
    expect(await kube.get(RESOURCE_MAP.AgentRun, original.name, 'agents')).toBeNull()
    set('pods', { metadata: { name: 'orphan-writer', labels }, status: { phase: 'Failed' } })
    await reconcile()
    expect((await worker()).run).toMatchObject({ name: original.name, nonce: original.nonce, uid: expect.any(String) })
  })

  it('posts one targeted monitor diagnostic and delivers it through the existing steering queue', async () => {
    const { swarm, resource, kube, set } = fixture()
    const monitored = {
      ...resource,
      spec: {
        ...resource.spec,
        monitor: { enabled: true, staleAfterSeconds: 10, checkIntervalSeconds: 5, steer: true },
      },
    }
    const reconcile = () => reconcileCoordinatedSwarm(kube, store!, monitored, signal())
    await reconcile()
    const worker = (await store!.snapshot(swarm.metadata)).roster.members.find(({ name }) => name === 'worker_')!
    const run = (await kube.get(RESOURCE_MAP.AgentRun, worker.run!.name, 'agents'))!
    const startedAt = new Date(Date.now() - 30_000).toISOString()
    set(RESOURCE_MAP.AgentRun, {
      ...run,
      status: { phase: 'Running', startedAt, runtimeRef: { type: 'job', name: 'fixture-job', uid: 'fixture-job-uid' } },
    })
    await store!.lock(swarm.metadata, async ({ value }) => {
      value.roster.nextMonitorAt = startedAt
      value.roster.members.find(({ name }) => name === 'worker_')!.stateSince = startedAt
    })
    await reconcile()
    const diagnostics = (await store!.read(swarm.metadata.uid, {})).filter(({ kind }) => kind === 'monitor')
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatchObject({ sender: 'monitor', mentions: ['worker_'] })
    await reconcile()
    await reconcile()
    const queue = await kube.get('configmap', worker.run!.name + '-steering', 'agents')
    const receipt = JSON.parse(String(readNested(queue, ['data', 'directives.json'])))
    expect(receipt.directives).toEqual([
      expect.objectContaining({
        mode: 'steer',
        status: 'queued',
        message: expect.stringContaining('#' + diagnostics[0]!.seq),
      }),
    ])
  })

  it('enforces Ofz provider authorization across protected Swarm create, board, add, model, resume, delegation, revocation, and outage', async () => {
    const uid = crypto.randomUUID()
    let id = 0
    const resource = {
      apiVersion: SWARM_API_VERSION,
      kind: 'Swarm',
      metadata: { name: 'ultra-coord', namespace: 'agents', uid, resourceVersion: '1', generation: 1 },
      spec: {
        coordination: {
          brief: 'Coordinate protected Ultra research',
          coordinator: { provider: 'agy-ultra', model: 'gemini-4-neon' },
          steerMentions: true,
          workers: [{ name: 'codex-helper', provider: 'codex', model: 'sol', workspace: 'branch', brief: 'Verify' }],
          providers: [
            { name: 'agy-ultra', agentRef: 'agy-ultra', models: ['gemini-4-neon', 'gemini-4-flash'] },
            { name: 'codex', agentRef: 'codex-agent', models: ['sol'] },
          ],
          vcs: { providerRef: 'github', repository: 'example/swarm', baseBranch: 'main' },
        },
      },
    }
    const resources = new Map<string, Record<string, unknown>>()
    const set = (kind: string, obj: Record<string, unknown>) =>
      resources.set(kind + '/' + readNested(obj, ['metadata', 'name']), obj)
    set(RESOURCE_MAP.Swarm, resource)
    set(RESOURCE_MAP.AgentProvider, {
      metadata: { name: 'agy-ultra', namespace: 'agents' },
      spec: {
        authorization: {
          mode: 'ofz',
          resourceId: 'agents/agy-ultra',
          account: 'personal-google-ai',
          allowSwarmDelegation: true,
          requireJobRuntime: true,
        },
        adapter: { type: 'agy-cli', agy: { model: 'gemini-4-neon' } },
      },
    })
    set(RESOURCE_MAP.Agent, {
      metadata: { name: 'agy-ultra', namespace: 'agents' },
      spec: { providerRef: { name: 'agy-ultra' } },
    })
    set(RESOURCE_MAP.AgentProvider, {
      metadata: { name: 'codex', namespace: 'agents' },
      spec: { adapter: { type: 'codex-app-server', codex: { model: 'sol' } } },
    })
    set(RESOURCE_MAP.Agent, {
      metadata: { name: 'codex-agent', namespace: 'agents' },
      spec: { providerRef: { name: 'codex' } },
    })

    const kube: KubernetesClient = {
      get: vi.fn(async (kind: string, name: string) => structuredClone(resources.get(kind + '/' + name) ?? null)),
      list: vi.fn(async (kind: string, _ns: string, selector?: string) => ({
        items: [...resources]
          .filter(
            ([key, obj]) =>
              key.startsWith(kind + '/') &&
              (!selector ||
                selector.split(',').every((part) => {
                  const [k, v] = part.split('=')
                  return readNested(obj, ['metadata', 'labels', k!]) === v
                })),
          )
          .map(([, obj]) => structuredClone(obj)),
      })),
      createManifest: vi.fn(async (manifest) => {
        const obj = JSON.parse(manifest)
        obj.metadata.uid = 'ultra-fixture-' + ++id
        obj.metadata.resourceVersion = '1'
        const kinds = { AgentRun: RESOURCE_MAP.AgentRun, PersistentVolumeClaim: 'pvc', ConfigMap: 'configmap' }
        set(kinds[obj.kind as keyof typeof kinds], obj)
        return structuredClone(obj)
      }),
      applyStatus: vi.fn(async (obj) => obj),
      delete: vi.fn(async (kind, name) => {
        resources.delete(kind + '/' + name)
        return {}
      }),
      logs: vi.fn(async () => ''),
      apply: vi.fn(),
      applyManifest: vi.fn(),
      patch: vi.fn(),
      listEvents: vi.fn(),
    }

    const swarm = parseSwarm(resource)
    let revoked = false
    let outage = false
    let leaseSeq = 0
    const authCalls: AuthorizeAgentProviderInput[] = []
    const allowedModels = new Set(['gemini-4-neon', 'gemini-4-flash'])
    const authorizer: AgentProviderAuthorizer = {
      async authorize(req) {
        authCalls.push(structuredClone(req))
        if (outage) throw new ProviderAuthorizationError(503, 'Ofz unavailable', 'ProviderAuthUnavailable')
        if (revoked) {
          return {
            allowed: false,
            auditReceiptId: 'audit-revoked',
            revision: '2',
            recoveryGeneration: 1,
            grantId: '',
            leaseId: '',
            issuerHumanId: '',
            expiresAtUnixMs: 0,
            reason: 'swarm provider grant revoked',
          }
        }
        if (req.stage !== AgentProviderStage.SWARM_ACTION) {
          throw new ProviderAuthorizationError(403, 'unexpected stage')
        }
        if (req.principal) {
          if (req.principal.principal !== 'oidc:greg') {
            return {
              allowed: false,
              auditReceiptId: 'audit-deny-user',
              revision: '1',
              recoveryGeneration: 1,
              grantId: '',
              leaseId: '',
              issuerHumanId: '',
              expiresAtUnixMs: 0,
              reason: 'principal is not the Swarm provider owner',
            }
          }
        }
        if (req.model && !allowedModels.has(req.model)) {
          return {
            allowed: false,
            auditReceiptId: 'audit-deny-model',
            revision: '1',
            recoveryGeneration: 1,
            grantId: '',
            leaseId: '',
            issuerHumanId: '',
            expiresAtUnixMs: 0,
            reason: `model ${req.model} outside Swarm grant scope`,
          }
        }
        const isLeaseAction = req.action === 'create' || req.action === 'restart' || req.action === 'resume'
        return {
          allowed: true,
          auditReceiptId: `audit-${++leaseSeq}`,
          revision: '1',
          recoveryGeneration: 1,
          grantId: 'grant-swarm-ultra',
          leaseId: isLeaseAction && !req.principal ? `swarm-lease-${leaseSeq}` : '',
          issuerHumanId: 'human-greg',
          expiresAtUnixMs: Date.now() + 600_000,
          reason: '',
        }
      },
      async revoke() {
        revoked = true
        return { allowed: true, auditReceiptId: 'audit-revoke', revokedGrants: 1, revokedLeases: leaseSeq }
      },
    }

    // Reconciler requests Ofz lease for agy-ultra coordinator and attaches non-secret lease/model annotations.
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    const snap = await store!.snapshot(swarm.metadata)
    const coordinator = snap.roster.members.find((m) => m.name === 'coordinator')!
    const codexWorker = snap.roster.members.find((m) => m.name === 'codex-helper')!
    const coordRun = (await kube.get(RESOURCE_MAP.AgentRun, coordinator.run!.name, 'agents'))!
    const codexRun = (await kube.get(RESOURCE_MAP.AgentRun, codexWorker.run!.name, 'agents'))!
    expect(readNested(coordRun, ['metadata', 'annotations', PROVIDER_AUTH_LEASE_ANNOTATION])).toMatch(/^swarm-lease-/)
    expect(readNested(coordRun, ['metadata', 'annotations', PROVIDER_AUTH_MODEL_ANNOTATION])).toBe('gemini-4-neon')
    expect(readNested(codexRun, ['metadata', 'annotations', PROVIDER_AUTH_LEASE_ANNOTATION])).toBeNull()
    expect(authCalls.some((c) => c.providerResourceId === 'agents/agy-ultra' && c.action === 'create')).toBe(true)

    // HTTP boundary enforces verified caller principal for operator mutations and board operations.
    const ops = createSwarmOperations(store!, signals!, kube, authorizer)
    const handler = createSwarmHttpHandler({
      kube,
      store: async () => store!,
      signals: signals!,
      namespaces: ['agents'],
      authorizer,
      review: async (token): Promise<TokenReviewIdentity> => {
        if (token === 'greg-token')
          return { authenticated: true, username: 'oidc:greg', groups: [], audiences: [], extra: {}, error: null }
        if (token === 'mallory-token')
          return { authenticated: true, username: 'oidc:mallory', groups: [], audiences: [], extra: {}, error: null }
        return { authenticated: false, username: null, groups: [], audiences: [], extra: {}, error: 'denied' }
      },
      checkResource: async () => true,
    })

    // Unauthorized operator (even with K8s RBAC!) is denied board read and swarm add
    const malloryRead = await handler(
      new Request('http://swarm.local/v1/swarms/ultra-coord/board?namespace=agents', {
        headers: { authorization: 'Bearer mallory-token' },
      }),
    )
    expect(malloryRead.status).toBe(403)
    const malloryAdd = await handler(
      new Request('http://swarm.local/v1/swarms/ultra-coord/members?namespace=agents', {
        method: 'POST',
        headers: { authorization: 'Bearer mallory-token', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'add', name: 'rogue', provider: 'agy-ultra', brief: 'steal quota' }),
      }),
    )
    expect(malloryAdd.status).toBe(403)

    // Owner operator is authorized to add an Ultra worker and switch to an allowed model
    const gregAdd = await handler(
      new Request('http://swarm.local/v1/swarms/ultra-coord/members?namespace=agents', {
        method: 'POST',
        headers: { authorization: 'Bearer greg-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'add',
          name: 'analyst',
          provider: 'agy-ultra',
          model: 'gemini-4-neon',
          brief: 'Analyze results',
        }),
      }),
    )
    expect(gregAdd.status).toBe(200)

    // Reconcile the new Ultra analyst member (obtains Ofz create lease), park it in waiting,
    // then switch model within Swarm grant scope and reconcile its replacement (Ofz restart lease).
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    await store!.lock(swarm.metadata, async ({ value }) => {
      const analyst = value.roster.members.find((m) => m.name === 'analyst')!
      analyst.state = 'waiting'
    })

    const gregAllowedModel = await handler(
      new Request('http://swarm.local/v1/swarms/ultra-coord/members?namespace=agents', {
        method: 'POST',
        headers: { authorization: 'Bearer greg-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'model',
          name: 'analyst',
          provider: 'agy-ultra',
          model: 'gemini-4-flash',
          reason: 'Faster pass',
        }),
      }),
    )
    expect(gregAllowedModel.status).toBe(200)
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    expect(
      authCalls.some((c) => c.action === 'restart' && c.memberName === 'analyst' && c.model === 'gemini-4-flash'),
    ).toBe(true)

    // Mark analyst terminal (Succeeded) so it stops, then wake it via @analyst post (Ofz resume check + resume lease).
    const analystAfterSwitch = (await store!.snapshot(swarm.metadata)).roster.members.find((m) => m.name === 'analyst')!
    const analystRun = (await kube.get(RESOURCE_MAP.AgentRun, analystAfterSwitch.run!.name, 'agents'))!
    set(RESOURCE_MAP.AgentRun, { ...analystRun, status: { phase: 'Succeeded' } })
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    const wakePost = await handler(
      new Request('http://swarm.local/v1/swarms/ultra-coord/board?namespace=agents', {
        method: 'POST',
        headers: { authorization: 'Bearer greg-token', 'content-type': 'application/json' },
        body: JSON.stringify({ text: '@analyst follow up with final check', kind: 'message', urgent: false }),
      }),
    )
    expect(wakePost.status).toBe(201)
    expect(
      authCalls.some(
        (c) => c.action === 'resume' && c.memberName === 'analyst' && c.principal?.principal === 'oidc:greg',
      ),
    ).toBe(true)
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    expect(authCalls.some((c) => c.action === 'resume' && c.memberName === 'analyst' && !c.principal)).toBe(true)

    // Out-of-scope model reassignment denied even for owner
    await store!.lock(swarm.metadata, async ({ value }) => {
      const analyst = value.roster.members.find((m) => m.name === 'analyst')!
      analyst.state = 'waiting'
    })
    await expect(
      ops.action(
        swarm,
        { name: 'human', principal: 'oidc:greg' },
        {
          action: 'model',
          name: 'analyst',
          provider: 'agy-ultra',
          model: 'gemini-4-pro-unapproved',
          reason: 'Escalate model',
        },
      ),
    ).rejects.toMatchObject({ status: 403 })

    // Active coordinator runner can delegate a helper while Swarm grant is valid
    const coordActor = { name: 'coordinator', run: { name: coordinator.run!.name, uid: coordinator.run!.uid! } }
    await ops.action(swarm, coordActor, {
      action: 'add',
      name: 'helper-1',
      provider: 'agy-ultra',
      model: 'gemini-4-neon',
      brief: 'Sub-task',
    })
    expect(
      authCalls.some(
        (c) =>
          c.action === 'delegate' &&
          c.actorMemberName === 'coordinator' &&
          c.actorRunUid === coordinator.run!.uid &&
          c.memberName === 'helper-1',
      ),
    ).toBe(true)

    // Post-revocation: runner actions, operator actions, and reconciler lease creation all fail closed
    revoked = true
    await expect(
      ops.post(swarm, coordActor, { text: 'post after revoke', kind: 'message', urgent: false }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      ops.action(swarm, { name: 'human', principal: 'oidc:greg' }, { action: 'title', title: 'New title' }),
    ).rejects.toMatchObject({ status: 403 })
    await reconcileCoordinatedSwarm(kube, store!, resource, signal(), { authorizer })
    const helperAfterRevoke = (await store!.snapshot(swarm.metadata)).roster.members.find((m) => m.name === 'helper-1')!
    expect(helperAfterRevoke.run?.uid).toBeUndefined()
    expect(await kube.get(RESOURCE_MAP.AgentRun, helperAfterRevoke.run!.name, 'agents')).toBeNull()

    // Ofz outage fails closed with 503
    revoked = false
    outage = true
    const outageResp = await handler(
      new Request('http://swarm.local/v1/swarms/ultra-coord/board?namespace=agents', {
        headers: { authorization: 'Bearer greg-token' },
      }),
    )
    expect(outageResp.status).toBe(503)
  })

  it('supports checkpoint-aware durable Swarm restart, retry, reassignment, fencing, missing-body rejection, and cancellation', async () => {
    const { resource, kube, set } = fixture()
    const durableResource = {
      ...resource,
      spec: {
        ...resource.spec,
        coordination: {
          ...resource.spec.coordination,
          execution: 'restate' as const,
        },
      },
    }
    const durableSwarm = parseSwarm(durableResource)

    // Unsupported combination: execution=restate without wired durableExecution hooks MUST be rejected!
    await expect(reconcileCoordinatedSwarm(kube, store!, durableResource, signal())).rejects.toMatchObject({
      status: 400,
    })

    const dispatched = new Map<
      string,
      {
        agentRunUid: string
        inputDigest: string
        fence: { workspaceUid: string; attemptGeneration: number }
        invocationId: string
      }
    >()
    const artifactBodies = new Map<string, Uint8Array>()
    let failFirstWorkerDispatch = true
    let readbackUnknown = false
    const cancelledCalls: Array<{ member: string; reason: string; attempt: number }> = []

    const durableExecution: SwarmDurableExecutionHooks = {
      reconcileMemberExecution: vi.fn<SwarmDurableExecutionHooks['reconcileMemberExecution']>(async ({ identity }) => {
        expect(JSON.stringify(identity)).not.toContain('Coordinate the test')
        if (readbackUnknown && identity.member === 'worker_') {
          return { status: 'unknown', reason: 'restate-ingress-timeout' }
        }
        const entry = dispatched.get(identity.agentRunName)
        if (!entry) return { status: 'not_found' }
        return {
          status: 'active',
          agentRunUid: entry.agentRunUid,
          inputDigest: entry.inputDigest,
          fence: entry.fence,
          restateInvocationId: entry.invocationId,
        }
      }),
      dispatchMemberExecution: vi.fn<SwarmDurableExecutionHooks['dispatchMemberExecution']>(
        async ({ identity, inputDigest, fence, workspace }) => {
          expect(JSON.stringify({ identity, inputDigest, fence, workspace })).not.toContain('Coordinate the test')
          expect(workspace.source).toBe('swarm-retained-pvc')
          expect(workspace.allocateSecondCheckout).toBe(false)
          const invocationId = `inv-${identity.agentRunName}`
          dispatched.set(identity.agentRunName, {
            agentRunUid: identity.agentRunUid,
            inputDigest,
            fence,
            invocationId,
          })
          if (failFirstWorkerDispatch && identity.member === 'worker_') {
            failFirstWorkerDispatch = false
            return { status: 'unknown_outcome', reason: 'lost-dispatch-ack' }
          }
          return { status: 'accepted', restateInvocationId: invocationId }
        },
      ),
      cancelMemberExecution: vi.fn<SwarmDurableExecutionHooks['cancelMemberExecution']>(
        async ({ identity, fence, reason }) => {
          cancelledCalls.push({ member: identity.member, reason, attempt: fence.attemptGeneration })
        },
      ),
      readResultBody: vi.fn<NonNullable<SwarmDurableExecutionHooks['readResultBody']>>(async (ref) => {
        const body = artifactBodies.get(ref.artifactKey)
        return body ? { status: 'found', body } : { status: 'missing' }
      }),
    }

    const reconcile = () => reconcileCoordinatedSwarm(kube, store!, durableResource, signal(), { durableExecution })
    const getWorker = async () =>
      (await store!.snapshot(durableSwarm.metadata)).roster.members.find(({ name }) => name === 'worker_')!

    // 1. First reconcile: worker_ dispatch returns unknown_outcome after persisting on the remote side.
    await reconcile()
    const afterLostAck = await getWorker()
    expect(afterLostAck.workspaceUid).toBeTruthy()
    expect(afterLostAck.run).toMatchObject({
      writeOutcome: 'unknown_outcome',
      uid: expect.any(String),
      operationId: expect.any(String),
      inputDigest: expect.any(String),
    })
    expect(afterLostAck.run?.restateInvocationId).toBeUndefined()
    const originalWorkspaceUid = afterLostAck.workspaceUid!
    const originalOperationId = afterLostAck.run!.operationId!
    const originalInputDigest = afterLostAck.run!.inputDigest!
    const workerRun1 = (await kube.get(RESOURCE_MAP.AgentRun, afterLostAck.run!.name, 'agents'))!
    expect(readNested(workerRun1, ['spec', 'runtime', 'config'])).toEqual({ execution: 'restate' })
    expect(readNested(workerRun1, ['metadata', 'annotations'])).toMatchObject({
      [SWARM_LOGICAL_OP_ID]: originalOperationId,
      [SWARM_INPUT_DIGEST]: originalInputDigest,
      [SWARM_ATTEMPT_GENERATION]: '1',
      [SWARM_WORKSPACE_UID]: originalWorkspaceUid,
    })

    // 2. While readback is still unknown, reconcile MUST NOT repeat dispatchMemberExecution!
    const dispatchCountBefore = vi.mocked(durableExecution.dispatchMemberExecution).mock.calls.length
    readbackUnknown = true
    await reconcile()
    expect(vi.mocked(durableExecution.dispatchMemberExecution).mock.calls.length).toBe(dispatchCountBefore)

    // 3. Once readback confirms active dispatch, reconciler adopts restateInvocationId without repeating write!
    readbackUnknown = false
    await reconcile()
    expect(vi.mocked(durableExecution.dispatchMemberExecution).mock.calls.length).toBe(dispatchCountBefore)
    const adopted = await getWorker()
    expect(adopted.run).toMatchObject({
      writeOutcome: 'bound',
      restateInvocationId: `inv-${adopted.run!.name}`,
      operationId: originalOperationId,
    })

    // Verify validateSwarmDurableLaunch reuses the existing Swarm workspace PVC (never allocates a second checkout).
    const durableBinding = await validateSwarmDurableLaunch(kube, workerRun1, { store: store! })
    expect(durableBinding).toMatchObject({
      identity: { kind: 'swarm-member', member: 'worker_', logicalOperationId: originalOperationId },
      inputDigest: originalInputDigest,
      fence: { workspaceUid: originalWorkspaceUid, attemptGeneration: 1 },
      workspace: {
        source: 'swarm-retained-pvc',
        claimName: adopted.workspaceClaim,
        workspaceUid: originalWorkspaceUid,
        allocateSecondCheckout: false,
      },
    })

    // 4. Attempt 1 fails with a verified checkpoint artifact -> drains -> retry preserves logicalOperationId & increments attempt!
    const checkpointBody = new TextEncoder().encode('{"step":"checkpoint-1"}')
    const checkpointKey = `agentruns/agents/${adopted.run!.name}/${adopted.run!.uid!}/checkpoint.json`
    artifactBodies.set(checkpointKey, checkpointBody)
    set(RESOURCE_MAP.AgentRun, {
      ...workerRun1,
      status: {
        phase: 'Failed',
        runner: {
          status: 'failed',
          threadId: 'durable-session-1',
          artifacts: {
            outputArtifacts: [
              {
                name: 'checkpoint',
                key: checkpointKey,
                url: 's3://bucket/private',
                sha256: createHash('sha256').update(checkpointBody).digest('hex'),
                bytes: checkpointBody.byteLength,
                verifiedReadback: true,
              },
            ],
          },
        },
      },
    })
    await reconcile()
    const stopped = await getWorker()
    expect(stopped).toMatchObject({
      state: 'stopped',
      lastOperationId: originalOperationId,
      checkpoint: {
        operationId: originalOperationId,
        workspaceUid: originalWorkspaceUid,
        attempt: 1,
        resultRef: { artifactKey: checkpointKey, verifiedReadback: true },
      },
    })

    // Verify missing checkpoint body blocks resume (a receipt alone cannot restore a missing body!).
    const ops = createSwarmOperations(store!, signals!, kube)
    await ops.retry(durableSwarm, human, { name: 'worker_' })
    const retrying = await getWorker()
    expect(retrying).toMatchObject({
      state: 'working',
      attempt: 2,
      workspaceClaim: adopted.workspaceClaim,
      workspaceUid: originalWorkspaceUid,
      branch: 'codex/swarm-test-swarm-worker_',
      run: { operationId: originalOperationId },
    })

    artifactBodies.delete(checkpointKey)
    await reconcile()
    // Creation was blocked because checkpoint body is missing!
    expect((await getWorker()).run?.uid).toBeUndefined()
    expect(await kube.get(RESOURCE_MAP.AgentRun, retrying.run!.name, 'agents')).toBeNull()

    // Restore body -> retry succeeds with the EXACT SAME logicalOperationId, attempt=2, and existing Swarm PVC!
    artifactBodies.set(checkpointKey, checkpointBody)
    await reconcile()
    const attempt2 = await getWorker()
    expect(attempt2.run).toMatchObject({
      uid: expect.any(String),
      operationId: originalOperationId,
      writeOutcome: 'bound',
      restateInvocationId: `inv-${attempt2.run!.name}`,
    })
    expect(attempt2.attempt).toBe(2)
    expect(attempt2.workspaceUid).toBe(originalWorkspaceUid)

    // 5. HTTP fencing rejects stale attempt=1 or wrong workspace UID with 403 while accepting active attempt=2!
    const run2 = (await kube.get(RESOURCE_MAP.AgentRun, attempt2.run!.name, 'agents'))!
    const run2Ref = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      name: attempt2.run!.name,
      uid: attempt2.run!.uid,
    }
    const job2Ref = { apiVersion: 'batch/v1', kind: 'Job', name: 'worker-job-2', uid: 'worker-job-2-uid' }
    set(RESOURCE_MAP.AgentRun, { ...run2, status: { phase: 'Running', runtimeRef: { ...job2Ref, type: 'job' } } })
    set('job', { metadata: { ...job2Ref, ownerReferences: [run2Ref] } })
    set('pod', {
      metadata: { name: 'worker-pod-2', uid: 'worker-pod-2-uid', ownerReferences: [job2Ref] },
      status: { phase: 'Running' },
      spec: { serviceAccountName: 'runner' },
    })
    const runnerIdentity: TokenReviewIdentity = {
      authenticated: true,
      error: null,
      username: 'system:serviceaccount:agents:runner',
      groups: ['system:serviceaccounts:agents'],
      audiences: [SWARM_AUDIENCE],
      extra: {
        'authentication.kubernetes.io/pod-name': ['worker-pod-2'],
        'authentication.kubernetes.io/pod-uid': ['worker-pod-2-uid'],
      },
    }
    const handler = createSwarmHttpHandler({
      kube,
      signals: signals!,
      store: async () => store!,
      checkResource: async () => true,
      namespaces: ['agents'],
      review: async () => runnerIdentity,
    })
    const makeBoardReq = (headers: Record<string, string>) =>
      new Request('http://swarm.test/v1/swarms/test-swarm/board', {
        method: 'GET',
        headers: {
          authorization: 'Bearer runner',
          'x-agent-run-name': attempt2.run!.name,
          'x-agent-run-uid': attempt2.run!.uid!,
          'x-swarm-uid': durableSwarm.metadata.uid,
          ...headers,
        },
      })
    expect(
      (
        await handler(
          makeBoardReq({
            [SWARM_WORKSPACE_UID_HEADER]: originalWorkspaceUid,
            [SWARM_ATTEMPT_HEADER]: '1',
            [SWARM_OPERATION_ID_HEADER]: originalOperationId,
          }),
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await handler(
          makeBoardReq({
            [SWARM_WORKSPACE_UID_HEADER]: 'wrong-pvc-uid',
            [SWARM_ATTEMPT_HEADER]: '2',
            [SWARM_OPERATION_ID_HEADER]: originalOperationId,
          }),
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await handler(
          makeBoardReq({
            [SWARM_WORKSPACE_UID_HEADER]: originalWorkspaceUid,
            [SWARM_ATTEMPT_HEADER]: '2',
            [SWARM_OPERATION_ID_HEADER]: originalOperationId,
          }),
        )
      ).status,
    ).toBe(200)

    // 6. Reassignment (model/provider switch) cancels attempt 2, drains active pod, and preserves workspace & branch handoff!
    const actor2 = { name: 'worker_', run: { name: attempt2.run!.name, uid: attempt2.run!.uid! } }
    await ops.action(durableSwarm, actor2, {
      action: 'model',
      provider: 'codex',
      model: 'astra',
      reason: 'Reassign provider',
    })
    const memberLabels = { [SWARM_LABEL]: durableSwarm.metadata.uid, [SWARM_MEMBER]: swarmMemberLabel('worker_') }
    set('pods', { metadata: { name: 'writer-attempt-2', labels: memberLabels }, status: { phase: 'Running' } })
    await reconcile()
    expect(cancelledCalls).toContainEqual({ member: 'worker_', reason: 'replaced', attempt: 2 })
    // Must not start attempt 3 while attempt 2 pod is still active!
    await reconcile()
    expect((await getWorker()).attempt).toBe(2)

    set('pods', { metadata: { name: 'writer-attempt-2', labels: memberLabels }, status: { phase: 'Failed' } })
    await reconcile()
    await reconcile()
    const attempt3 = await getWorker()
    expect(attempt3).toMatchObject({
      state: 'working',
      attempt: 3,
      provider: 'codex',
      model: 'astra',
      workspaceClaim: adopted.workspaceClaim,
      workspaceUid: originalWorkspaceUid,
      branch: 'codex/swarm-test-swarm-worker_',
      run: {
        parentOperationId: originalOperationId,
        writeOutcome: 'bound',
      },
    })

    // 7. Cancellation (kill) cancels attempt 3 via durable hook, retains workspace, and prevents revival.
    await ops.action(durableSwarm, human, { action: 'kill', name: 'worker_', cleanupWorkspace: false })
    await reconcile()
    expect(cancelledCalls).toContainEqual({ member: 'worker_', reason: 'killed', attempt: 3 })
    await reconcile()
    const killed = await getWorker()
    expect(killed).toMatchObject({ state: 'killed', workspaceCleanup: 'retained' })
    expect(killed.run).toBeUndefined()
    expect(await kube.get('pvc', adopted.workspaceClaim, 'agents')).not.toBeNull()
  })
})
