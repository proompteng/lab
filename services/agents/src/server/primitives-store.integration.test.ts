import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { getAgentRunHandler, getRunHandler } from './v1/run-read'
import { createKubernetesClient } from './kube-types'
import type { AgentsDatabase } from './db'
import { __test as reconciler } from './primitives-reconciler'
import { createPrimitivesStore } from './primitives-store'

vi.mock('./kysely-migrations', () => ({ ensureMigrations: async () => undefined }))

const databaseUrl = process.env.AGENTS_STORE_TEST_DATABASE_URL

describe.skipIf(!databaseUrl)('AgentRun updates on PostgreSQL', () => {
  let store: ReturnType<typeof createPrimitivesStore>
  beforeAll(async () => {
    const db = new Kysely<AgentsDatabase>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl, max: 1 }) }),
    })
    await sql`create temporary table agent_runs (
      id uuid primary key default gen_random_uuid(),
      agent_name text not null,
      delivery_id text not null unique,
      provider text not null,
      status text not null,
      external_run_id text,
      payload jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`.execute(db)
    await sql`create temporary table agent_run_idempotency_keys (
      id uuid primary key default gen_random_uuid(),
      namespace text not null, agent_name text not null, idempotency_key text not null,
      agent_run_name text, agent_run_uid text, terminal_phase text, terminal_at timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
      unique (namespace,agent_name,idempotency_key)
    )`.execute(db)
    store = createPrimitivesStore({ url: databaseUrl, createDb: () => db })
    await store.ready
  })
  afterAll(async () => {
    await store?.close()
  })

  const seed = () =>
    store.createAgentRun({
      agentName: 'codex-agent',
      deliveryId: crypto.randomUUID(),
      provider: 'job',
      status: 'Running',
      externalRunId: 'run-1',
      payload: { resource: { metadata: { uid: 'original-uid' }, status: { phase: 'Running' } } },
    })

  it('scopes partial updates and repeated resource UIDs to one projection', async () => {
    const target = await seed()
    const other = await seed()
    await store.updateAgentRunDetails({ id: target.id, status: 'Unknown' })
    expect(await store.getAgentRunById(other.id)).toEqual(other)
    await store.updateAgentRunDetails({ id: target.id, status: 'Failed', payload: target.payload })
    expect(await store.getAgentRunById(other.id)).toEqual(other)
    expect(await store.getAgentRunById(target.id)).toMatchObject({ status: 'Failed' })
  })

  const boundRun = async (namespace: string, suffix: string, deliveryId?: string) => {
    const key = { namespace, agentName: 'codex-agent', idempotencyKey: crypto.randomUUID() }
    const metadata = { namespace, name: 'run-' + suffix, uid: crypto.randomUUID() }
    const resource = { metadata, spec: { idempotencyKey: key.idempotencyKey }, status: { phase: 'Running' } }
    const run = await store.createAgentRun({
      agentName: key.agentName,
      deliveryId: deliveryId ?? key.idempotencyKey,
      provider: 'job',
      status: 'Running',
      externalRunId: metadata.name,
      payload: { resource },
    })
    await store.reserveAgentRunIdempotencyKey(key)
    const identity = { ...key, agentRunUid: metadata.uid }
    await store.assignAgentRunIdempotencyKey({ ...identity, agentRunName: metadata.name })
    return { run, identity, resource }
  }

  it('verifies each absent UID and leaves other namespaces, replacement names and failed lookups alone', async () => {
    const { run } = await boundRun('sweep', 'absent')
    const other = await boundRun('other', 'absent')
    const replacement = await boundRun('sweep', 'reused')
    const unavailable = await boundRun('sweep', 'error')
    const cancelling = await boundRun('sweep', 'cancel')
    await store.updateAgentRunDetails({
      id: cancelling.run.id,
      status: 'Cancelling',
      payload: { cancellation: { uid: cancelling.identity.agentRunUid } },
    })
    const kube = {
      ...createKubernetesClient(),
      list: async () => ({ items: [] }),
      get: async (_resource: string, name: string) => {
        if (name === 'run-reused') return { metadata: { uid: 'different' } }
        if (name === 'run-error') throw new Error('temporarily unavailable')
        return null
      },
    }
    await reconciler.reconcileAgentRuns('sweep', store, kube)
    expect(await store.getAgentRunById(run.id)).toMatchObject({ status: 'Unknown', payload: run.payload })
    expect(await store.getAgentRunById(cancelling.run.id)).toMatchObject({ status: 'Cancelled' })
    for (const item of [other, replacement, unavailable])
      expect(await store.getAgentRunById(item.run.id)).toEqual(item.run)
  })

  it('skips absence checks on a partial or malformed list', async () => {
    const { run } = await boundRun('partial', 'absent')
    const get = vi.fn(async () => null)
    for (const response of [{ items: [], metadata: { continue: 'next' } }, { items: [{}] }, {}]) {
      await reconciler.reconcileAgentRuns('partial', store, {
        ...createKubernetesClient(),
        list: async () => response,
        get,
      })
    }
    expect(get).not.toHaveBeenCalled()
    expect(await store.getAgentRunById(run.id)).toEqual(run)
  })

  it('uses a deleted snapshot only for its own UID and retains a final outcome', async () => {
    const { run, resource } = await boundRun('watch', 'done')
    await reconciler.reconcileAgentRunItem(
      { ...resource, metadata: { ...resource.metadata, uid: 'another' } },
      store,
      true,
    )
    expect(await store.getAgentRunById(run.id)).toEqual(run)
    await reconciler.reconcileAgentRunItem({ ...resource, status: { phase: 'Succeeded' } }, store, true)
    await reconciler.reconcileAgentRunItem(resource, store, true)
    expect(await store.getAgentRunById(run.id)).toMatchObject({
      status: 'Succeeded',
      payload: { resource: { status: { phase: 'Succeeded' } } },
    })
    const missing = await boundRun('watch', 'gone')
    await reconciler.reconcileAgentRunItem(missing.resource, store, true)
    expect(await store.getAgentRunById(missing.run.id)).toMatchObject({ status: 'Unknown' })
  })

  it('prevents a recycled key or a later conflicting result from rewriting a terminal receipt', async () => {
    const { identity } = await boundRun('receipt', 'guard')
    const terminalAt = new Date('2026-11-01T00:00:00Z')
    const receipt = { ...identity, terminalPhase: 'Failed', terminalAt }
    expect(await store.markAgentRunIdempotencyKeyTerminal({ ...receipt, agentRunUid: 'other' })).toBeNull()
    expect(await store.markAgentRunIdempotencyKeyTerminal(receipt)).toMatchObject(receipt)
    expect(await store.markAgentRunIdempotencyKeyTerminal({ ...receipt, terminalPhase: 'Succeeded' })).toBeNull()
    await store.markAgentRunIdempotencyKeyTerminal({ ...receipt, terminalAt: null })
    expect(await store.getAgentRunIdempotencyKey(identity)).toMatchObject(receipt)
  })

  it('ignores undated receipts and preserves evidence when a stale watch trails a dated receipt', async () => {
    const { run, identity, resource } = await boundRun('lag', 'read')
    const terminal = { ...identity, terminalPhase: 'Failed' }
    await store.markAgentRunIdempotencyKeyTerminal(terminal)
    expect(await store.getAgentRunById(run.id)).toEqual(run)
    await store.markAgentRunIdempotencyKeyTerminal({ ...terminal, terminalAt: new Date() })
    const stale = { ...resource, status: { phase: 'Pending' } }
    const response = await getAgentRunHandler(run.id, new Request('https://agents.local/read'), {
      storeFactory: () => ({ ...store, close: async () => {} }),
      kubeClient: { ...createKubernetesClient(), get: async () => stale },
    })
    expect(response.status).toBe(200)
    const saved = await store.getAgentRunById(run.id)
    expect(saved).toMatchObject({ status: 'Failed', payload: run.payload })
    await reconciler.reconcileAgentRunItem(stale, store)
    expect(await store.getAgentRunById(run.id)).toEqual(saved)
  })

  it('settles a distinct delivery ID from the resource idempotency key', async () => {
    const { identity, run } = await boundRun('distinct', 'bound', crypto.randomUUID())
    await store.markAgentRunIdempotencyKeyTerminal({ ...identity, terminalPhase: 'Failed', terminalAt: new Date() })
    await reconciler.reconcileAgentRuns('distinct', store, {
      ...createKubernetesClient(),
      list: async () => ({ items: [] }),
      get: async () => null,
    })
    expect(await store.getAgentRunById(run.id)).toMatchObject({ status: 'Failed', payload: run.payload })
  })

  it.each(['missing', 'observed', 'cancelled'])(
    'distinguishes inferred from witnessed cancellation with a late receipt (%s)',
    async (source) => {
      const { identity, run, resource } = await boundRun('late', source)
      await store.updateAgentRunDetails({
        id: run.id,
        status: 'Cancelled',
        payload: {
          cancellation: { uid: identity.agentRunUid },
          resource: source === 'cancelled' ? { ...resource, status: { phase: 'Cancelled' } } : resource,
        },
      })
      await store.markAgentRunIdempotencyKeyTerminal({
        ...identity,
        terminalPhase: 'Succeeded',
        terminalAt: new Date(),
      })
      if (source === 'missing') {
        await reconciler.reconcileAgentRuns('late', store, {
          ...createKubernetesClient(),
          list: async () => ({ items: [] }),
          get: async () => null,
        })
      } else {
        const response = await getRunHandler(run.id, new Request('https://agents.local/read'), {
          storeFactory: () => ({ ...store, close: async () => {} }),
          kubeClient: {
            ...createKubernetesClient(),
            get: async () => ({ ...resource, status: { phase: 'Succeeded' } }),
          },
        })
        expect(response.status).toBe(source === 'cancelled' ? 409 : 200)
      }
      expect((await store.getAgentRunById(run.id))?.status).toBe(source === 'cancelled' ? 'Cancelled' : 'Succeeded')
    },
  )

  it('uses dated UID-bound receipts for disappeared runs and exposes contradictions to both routes', async () => {
    const kubeClient = { ...createKubernetesClient(), get: async () => null }
    for (const read of [getAgentRunHandler, getRunHandler]) {
      for (const conflict of [false, true]) {
        const { run, identity } = await boundRun('receipt', 'read')
        if (conflict) await store.updateAgentRunDetails({ id: run.id, status: 'Succeeded' })
        await store.markAgentRunIdempotencyKeyTerminal({ ...identity, terminalPhase: 'Failed', terminalAt: new Date() })
        const response = await read(run.id, new Request('https://agents.local/read'), {
          storeFactory: () => ({ ...store, close: async () => {} }),
          kubeClient,
        })
        expect(response.status).toBe(conflict ? 409 : 200)
        expect((await store.getAgentRunById(run.id))?.status).toBe(conflict ? 'Succeeded' : 'Failed')
      }
    }
  })

  it('preserves cancellation against a projection writer with an older snapshot', async () => {
    const run = await seed()
    const cancellation = { requestedAt: '2026-11-01T00:00:00Z', uid: 'original-uid' }
    await Promise.all([
      store.updateAgentRunDetails({ id: run.id, status: 'Cancelling', payload: { ...run.payload, cancellation } }),
      store.updateAgentRunDetails({ id: run.id, status: 'Running', payload: run.payload }),
    ])
    expect(await store.getAgentRunById(run.id)).toMatchObject({ status: 'Cancelling', payload: { cancellation } })
  })

  it('preserves terminal results against a late running snapshot or cancellation', async () => {
    const run = await seed()
    const resource = {
      metadata: { uid: 'original-uid' },
      status: { phase: 'Succeeded', artifacts: [{ name: 'result', url: 's3://agents/result.json' }] },
    }
    await store.updateAgentRunDetails({ id: run.id, status: 'Succeeded', payload: { resource } })
    await store.updateAgentRunDetails({ id: run.id, status: 'Running', payload: run.payload })
    await store.updateAgentRunDetails({
      id: run.id,
      status: 'Cancelled',
      payload: { ...run.payload, cancellation: { uid: 'original-uid' } },
    })
    expect(await store.getAgentRunById(run.id)).toMatchObject({ status: 'Succeeded', payload: { resource } })
  })

  it('keeps the first cancellation receipt across retries', async () => {
    const run = await seed()
    const cancellation = { requestedAt: '2026-11-01T00:00:00Z', uid: 'original-uid' }
    await store.updateAgentRunDetails({ id: run.id, status: 'Cancelling', payload: { cancellation } })
    await store.updateAgentRunDetails({
      id: run.id,
      status: 'Cancelling',
      payload: { cancellation: { ...cancellation, requestedAt: 'later' } },
    })
    expect(await store.getAgentRunById(run.id)).toMatchObject({
      payload: { cancellation, resource: run.payload.resource },
    })
  })

  it('allows rerun review states after completion and retains them against stale execution updates', async () => {
    const run = await seed()
    const resource = { ...(run.payload.resource as object), status: { phase: 'Succeeded' } }
    await store.updateAgentRunDetails({ id: run.id, status: 'Succeeded', payload: { resource } })
    await store.updateAgentRunDetails({ id: run.id, status: 'needs_iteration', payload: { rerun: { attempt: 1 } } })
    await store.updateAgentRunDetails({ id: run.id, status: 'Succeeded', payload: { resource } })
    expect(await store.getAgentRunById(run.id)).toMatchObject({
      status: 'needs_iteration',
      payload: { resource, rerun: { attempt: 1 } },
    })
    await store.updateAgentRunDetails({ id: run.id, status: 'needs_human', payload: { rerun: { error: 'rejected' } } })
    expect(await store.getAgentRunById(run.id)).toMatchObject({
      status: 'needs_human',
      payload: { rerun: { error: 'rejected' } },
    })
  })

  it('keeps the first terminal result when a competing writer disagrees', async () => {
    const run = await seed()
    await store.updateAgentRunDetails({ id: run.id, status: 'Failed', payload: { result: 'original' } })
    await store.updateAgentRunDetails({ id: run.id, status: 'Succeeded', payload: { result: 'replacement' } })
    expect(await store.getAgentRunById(run.id)).toMatchObject({ status: 'Failed', payload: { result: 'original' } })
  })

  it.each(['Running', 'Succeeded'])('rejects name reuse in phase %s on both read routes', async (phase) => {
    const run = await seed()
    const kubeClient = {
      ...createKubernetesClient(),
      get: async () => ({ metadata: { uid: 'other-uid' }, status: { phase } }),
    }
    for (const read of [getAgentRunHandler, getRunHandler]) {
      const response = await read(run.id, new Request('http://agents.local/read'), {
        storeFactory: () => ({ ...store, close: async () => {} }),
        kubeClient,
      })
      expect(response.status).toBe(409)
      expect(await store.getAgentRunById(run.id)).toEqual(run)
    }
  })

  it('rejects rebinding the projection to another Kubernetes UID', async () => {
    const run = await seed()
    await expect(
      store.updateAgentRunDetails({
        id: run.id,
        status: 'Running',
        payload: { resource: { metadata: { uid: 'replacement-uid' } } },
      }),
    ).rejects.toThrow('AgentRun resource UID cannot change')
    expect(await store.getAgentRunById(run.id)).toMatchObject({ payload: run.payload })
  })
})
