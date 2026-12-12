import { describe, expect, it } from 'vitest'

import { agentRunSteeringDirectiveSchema, steeringInputSchema } from './schema'
import { createSteeringStore, type ConfigMapAccess } from './store'

const identity = { name: 'the-run', namespace: 'agents', uid: 'the-run-uid' }

const setup = () => {
  let map: Record<string, any> | null = null
  let conflicts = 0
  const conflict = () => Object.assign(new Error('Conflict'), { code: 409 })
  const access: ConfigMapAccess = {
    get: async () => structuredClone(map),
    create: async (body) => {
      if (map) {
        conflicts++
        throw conflict()
      }
      map = { ...body, metadata: { ...(body.metadata as object), resourceVersion: '1' } }
    },
    update: async (_name, _namespace, resourceVersion, data) => {
      if (!map || resourceVersion !== map.metadata.resourceVersion) {
        conflicts++
        throw conflict()
      }
      map = { ...map, metadata: { ...map.metadata, resourceVersion: String(Number(resourceVersion) + 1) }, data }
    },
  }
  return {
    store: createSteeringStore(access, (error) => (error as { code?: number }).code === 409),
    map: () => map,
    conflicts: () => conflicts,
  }
}

describe('durable AgentRun steering queue', () => {
  it('validates the same effort and message combinations on input and stored directives', () => {
    const metadata = {
      id: crypto.randomUUID(),
      seq: 1,
      sender: 'operator',
      status: 'queued',
      createdAt: new Date().toISOString(),
    }
    for (const mode of ['steer', 'interrupt']) {
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
        for (const input of [
          { mode, effort },
          { mode, effort, message: 'Continue' },
        ]) {
          expect(steeringInputSchema.parse(input)).toEqual(input)
          expect(agentRunSteeringDirectiveSchema.parse({ ...metadata, ...input })).toMatchObject(input)
        }
      }
    }
    for (const input of [
      { mode: 'steer', message: ' ' },
      { mode: 'interrupt' },
      { mode: 'steer', message: 'Continue', effort: 'minimal' },
      { mode: 'interrupt', effort: null },
      { mode: 'pause', effort: 'max' },
      { mode: 'resume', effort: 'persistent', message: 'Continue' },
    ]) {
      expect(steeringInputSchema.safeParse(input).success).toBe(false)
      expect(agentRunSteeringDirectiveSchema.safeParse({ ...metadata, ...input }).success).toBe(false)
    }
  })

  it('validates and normalizes strict directives with a decoded UTF-8 limit', () => {
    expect(steeringInputSchema.parse({ mode: 'steer', message: '  Use this approach  ' })).toEqual({
      mode: 'steer',
      message: 'Use this approach',
    })
    expect(steeringInputSchema.parse({ mode: 'pause' })).toEqual({ mode: 'pause' })
    for (const input of [
      { mode: 'interrupt', message: ' \n ' },
      { mode: 'steer', message: '😀'.repeat(4_097) },
      { mode: 'steer', message: 'x', sender: 'spoofed' },
      { mode: 'cancel' },
    ])
      expect(steeringInputSchema.safeParse(input).success).toBe(false)
    const valid = {
      id: crypto.randomUUID(),
      seq: 1,
      mode: 'resume',
      sender: 'operator',
      status: 'queued',
      createdAt: new Date().toISOString(),
    }
    expect(agentRunSteeringDirectiveSchema.safeParse(valid).success).toBe(true)
    for (const changes of [
      { id: 'not-a-uuid' },
      { seq: 0 },
      { seq: 1.5 },
      { createdAt: '2026-11-01' },
      { acknowledgedAt: 'now' },
      { mode: 'steer' },
    ])
      expect(agentRunSteeringDirectiveSchema.safeParse({ ...valid, ...changes }).success).toBe(false)
  })

  it('preserves monotonic sequence through simultaneous creation and resourceVersion conflicts', async () => {
    const f = setup()
    const enqueues = (messages: string[]) =>
      Promise.all(messages.map((message) => f.store.enqueue(identity, { mode: 'steer', message }, 'operator')))
    const first = await enqueues(['first', 'second', 'third'])
    const next = await enqueues(['fourth', 'fifth', 'sixth'])
    expect([...first, ...next].map(({ seq }) => seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
    expect(f.conflicts()).toBeGreaterThanOrEqual(2)
    expect(f.map()?.metadata).toMatchObject({
      name: 'the-run-steering',
      namespace: 'agents',
      ownerReferences: [
        { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: 'the-run', uid: identity.uid },
      ],
    })
    expect((await f.store.list(identity)).map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('claims per Pod, keeps acknowledgement transitions monotonic, and fences a reused run name', async () => {
    const { store } = setup()
    const queued = await store.enqueue(identity, { mode: 'interrupt', message: 'correct the run' }, 'operator')
    const id = queued.id
    await expect(store.ack(identity, 'pod', id, { status: 'applied' })).rejects.toMatchObject({ status: 409 })
    const delivered = await store.ack(identity, 'pod', id, { status: 'delivered' })
    expect(delivered).toMatchObject({ status: 'delivered', acknowledgedAt: expect.any(String) })
    expect(await store.ack(identity, 'pod', id, { status: 'delivered' })).toEqual(delivered)
    expect(await store.list(identity, { podUid: 'replacement-pod', after: 0 })).toEqual([])
    await expect(store.ack(identity, 'replacement-pod', id, { status: 'rejected' })).rejects.toMatchObject({
      status: 409,
    })
    const applied = await store.ack(identity, 'pod', id, { status: 'applied' })
    expect(applied.status).toEqual('applied')
    await expect(store.ack(identity, 'pod', id, { status: 'rejected' })).rejects.toMatchObject({ status: 409 })

    const different = { ...identity, uid: 'new-uid' }
    await expect(store.list(different)).rejects.toMatchObject({ status: 409 })
    await expect(store.ack(different, 'pod', id, { status: 'applied' })).rejects.toMatchObject({ status: 409 })
  })

  it('retains the latest pause gate when bounding acknowledged queue history', async () => {
    const { store } = setup()
    const paused = await store.enqueue(identity, { mode: 'pause' }, 'operator')
    const acknowledge = async (id: string) => {
      await store.ack(identity, 'pod', id, { status: 'delivered' })
      await store.ack(identity, 'pod', id, { status: 'applied' })
    }
    await acknowledge(paused.id)
    for (let index = 0; index < 129; index++) {
      const directive = await store.enqueue(identity, { mode: 'steer', message: 'continue' }, 'operator')
      await acknowledge(directive.id)
    }
    const resume = await store.enqueue(identity, { mode: 'resume' }, 'operator')
    expect(resume.seq).toBe(131)
    expect(await store.list(identity, { podUid: 'replacement', after: 0 })).toMatchObject([
      { mode: 'pause', status: 'applied' },
      { mode: 'resume', status: 'queued' },
    ])
  })
})
