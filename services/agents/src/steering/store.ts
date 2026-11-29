import { createHash } from 'node:crypto'
import {
  type AgentRunSteeringDirective,
  type SteeringAck,
  type SteeringInput,
  agentRunSteeringDirectiveSchema,
  MAX_STEERING_DIRECTIVES,
  steeringRunSchema,
  steeringQueueSchema,
  steeringConfigMapSchema,
  type SteeringQueue,
} from './schema'
import { setTimeout as sleep } from 'node:timers/promises'

const API_VERSION = 'agents.proompteng.ai/v1alpha1'
export const STEERING_RUN_RESOURCE = 'agentruns.agents.proompteng.ai'
const DATA_KEY = 'directives.json'
// Keep room for acknowledgement notes, JSON escaping, and the Kubernetes object envelope.
const MAX_QUEUE_BYTES = 640 * 1024
const MAX_UPDATE_ATTEMPTS = 6

export class SteeringError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export type RunIdentity = { name: string; namespace: string; uid: string }
export type SteeringTarget = Pick<RunIdentity, 'name' | 'namespace'>
export type ConfigMapAccess = {
  get: (name: string, namespace: string) => Promise<unknown>
  create: (body: Record<string, unknown>, namespace: string) => Promise<unknown>
  update: (
    name: string,
    namespace: string,
    resourceVersion: string,
    data: Record<string, string>,
    previous: unknown,
  ) => Promise<unknown>
}

export const loadSteeringRun = async (
  { name, namespace }: SteeringTarget,
  get: (name: string, namespace: string) => Promise<unknown>,
) => {
  const raw = await get(name, namespace)
  const parsed = steeringRunSchema.safeParse(raw)
  if (!raw || parsed.data?.metadata.deletionTimestamp) throw new SteeringError(404, 'AgentRun not found')
  if (!parsed.success || parsed.data.metadata.name !== name || parsed.data.metadata.namespace !== namespace) {
    throw new SteeringError(502, 'Invalid AgentRun identity from Kubernetes')
  }
  return { identity: { name, namespace, uid: parsed.data.metadata.uid }, status: parsed.data.status, raw }
}

export const requireSteerableRun = (run: Awaited<ReturnType<typeof loadSteeringRun>>) => {
  const ref = run.status?.runtimeRef
  if (run.status?.phase !== 'Running' || !ref?.uid || !['job', 'workflow'].includes(ref.type)) {
    throw new SteeringError(409, 'AgentRun has no active runner Job')
  }
}

export const steeringConfigMapName = (name: string) => {
  // Kubernetes names allow 253 characters; use a stable suffix for exceptionally long run names.
  if (name.length <= 244) return `${name}-steering`
  return `${name.slice(0, 227).replace(/[.-]+$/, '')}-${digestName(name)}-steering`
}

const digestName = (name: string) => createHash('sha256').update(name).digest('hex').slice(0, 16)

export const createSteeringStore = (
  access: ConfigMapAccess,
  isConflict: (error: unknown) => boolean,
  now = () => new Date(),
) => {
  const read = async (run: RunIdentity) => {
    const name = steeringConfigMapName(run.name)
    const raw = await access.get(name, run.namespace)
    const empty: SteeringQueue = { directives: [], claims: {} }
    if (raw === null) return { name, queue: empty, resourceVersion: null, raw }
    const map = steeringConfigMapSchema.safeParse(raw)
    if (
      !map.success ||
      map.data.metadata.name !== name ||
      map.data.metadata.namespace !== run.namespace ||
      map.data.metadata.deletionTimestamp ||
      map.data.metadata.ownerReferences.length !== 1 ||
      !map.data.metadata.ownerReferences.some(
        (ref) =>
          ref.apiVersion === API_VERSION && ref.kind === 'AgentRun' && ref.name === run.name && ref.uid === run.uid,
      )
    ) {
      throw new SteeringError(409, 'Steering ConfigMap does not belong to this AgentRun UID')
    }
    let queue: SteeringQueue
    try {
      queue = steeringQueueSchema.parse(JSON.parse(map.data.data[DATA_KEY] ?? ''))
    } catch {
      throw new SteeringError(409, 'Steering ConfigMap contains an invalid queue')
    }
    return { name, queue, resourceVersion: map.data.metadata.resourceVersion, raw }
  }

  const mutate = async (
    run: RunIdentity,
    change: (queue: SteeringQueue) => { directive: AgentRunSteeringDirective; changed: boolean },
  ) => {
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const { name, queue, resourceVersion, raw } = await read(run)
      const { directive, changed } = change(queue)
      if (!changed) return directive
      const data = { [DATA_KEY]: JSON.stringify(queue) }
      try {
        if (resourceVersion) await access.update(name, run.namespace, resourceVersion, data, raw)
        else {
          await access.create(
            {
              apiVersion: 'v1',
              kind: 'ConfigMap',
              metadata: {
                name,
                namespace: run.namespace,
                ownerReferences: [{ apiVersion: API_VERSION, kind: 'AgentRun', name: run.name, uid: run.uid }],
              },
              data,
            },
            run.namespace,
          )
        }
        return directive
      } catch (error) {
        if (!isConflict(error)) throw error
        if (attempt + 1 < MAX_UPDATE_ATTEMPTS) await sleep(10 * (attempt + 1))
      }
    }
    throw new SteeringError(409, 'Steering queue was updated concurrently; retry the request')
  }

  return {
    list: async (run: RunIdentity, runner?: { podUid: string; after: number }) => {
      const { queue } = await read(run)
      if (!runner) return queue.directives
      // A replacement Pod cannot replay a directive delivered to a previous Pod.
      const outstanding = queue.directives
        .filter(
          (directive) =>
            directive.seq > runner.after &&
            (directive.status === 'queued' || queue.claims[directive.id] === runner.podUid),
        )
        .slice(0, 16)
      if (runner.after > 0) return outstanding
      const gate = queue.directives.findLast(
        ({ mode, status }) => status === 'applied' && (mode === 'pause' || mode === 'resume'),
      )
      return gate ? [...outstanding, gate].sort((a, b) => a.seq - b.seq) : outstanding
    },
    enqueue: (run: RunIdentity, input: SteeringInput, sender: string, id: string = crypto.randomUUID()) => {
      const createdAt = now().toISOString()
      return mutate(run, (queue) => {
        const existing = queue.directives.find((directive) => directive.id === id)
        if (existing) return { directive: existing, changed: false }
        const directive = agentRunSteeringDirectiveSchema.parse({
          ...input,
          id,
          seq: (queue.directives.at(-1)?.seq ?? 0) + 1,
          sender,
          createdAt,
          status: 'queued',
        })
        queue.directives.push(directive)
        // Retain unconfirmed work and the latest applied gate; evict only old terminal history.
        const gate = queue.directives.findLast(
          (item) => item.status === 'applied' && (item.mode === 'pause' || item.mode === 'resume'),
        )
        // Leave slots for a pause and resume even when the prompt backlog is full.
        const isGate = directive.mode === 'pause' || directive.mode === 'resume'
        const maxEntries = isGate ? MAX_STEERING_DIRECTIVES : MAX_STEERING_DIRECTIVES - 2
        const maxBytes = isGate ? MAX_QUEUE_BYTES + 48 * 1024 : MAX_QUEUE_BYTES
        while (queue.directives.length > maxEntries || Buffer.byteLength(JSON.stringify(queue)) > maxBytes) {
          const index = queue.directives.findIndex(
            (item) => item !== gate && (item.status === 'applied' || item.status === 'rejected'),
          )
          if (index < 0) throw new SteeringError(409, 'Steering queue is full')
          queue.directives.splice(index, 1)
        }
        return { directive, changed: true }
      })
    },
    ack: (run: RunIdentity, podUid: string, id: string, ack: SteeringAck) =>
      mutate(run, (queue) => {
        const directive = queue.directives.find((item) => item.id === id)
        if (!directive) throw new SteeringError(404, 'Steering directive not found')
        if (directive.status === ack.status && (directive.status !== 'delivered' || queue.claims[id] === podUid))
          return { directive, changed: false }
        if (directive.status === 'queued' && ack.status === 'delivered') queue.claims[id] = podUid
        else if (directive.status === 'delivered' && ack.status !== 'delivered' && queue.claims[id] === podUid)
          delete queue.claims[id]
        else throw new SteeringError(409, 'Invalid steering acknowledgement transition')

        directive.status = ack.status
        directive.acknowledgedAt = now().toISOString()
        directive.note = ack.note
        return { directive, changed: true }
      }),
  }
}
