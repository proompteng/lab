import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

import { createActor } from 'xstate'

import {
  type AgentRunSteeringDirective,
  type SteeringAck,
  STEERING_ATTEMPT_GENERATION_HEADER,
  STEERING_WORKSPACE_UID_HEADER,
  agentRunSteeringDirectiveSchema,
  steeringDirectivesSchema,
  steeringPath,
} from '../steering/schema'

import { waitWithSignal } from './shutdown'
import type { SteeringRecoveryState } from './session-recovery'
import { steeringMachine, type TerminalAck } from './steering-machine'
import type { createRunnerTelemetry } from './telemetry'
import {
  createRunnerToolsTransport,
  RunnerToolsRequestError,
  STEERING_ACK_EFFECT_POLICY,
  steeringAckLogicalStepId,
  steeringAckOperationId,
  type RunnerToolsTransportOptions,
} from './tools-transport'

const POLL_MS = 2_500
const HTTP_TIMEOUT_MS = 2_000
const ACTION_TIMEOUT_MS = 8_000

type Directive = AgentRunSteeringDirective

export type SteeringTransport = {
  list: (after: number, signal: AbortSignal) => Promise<Directive[]>
  ack: (id: string, value: SteeringAck, signal: AbortSignal) => Promise<Directive>
}

export class SteeringRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    cause?: unknown,
  ) {
    super('Steering API returned HTTP ' + status, cause !== undefined ? { cause } : undefined)
  }
}

export const createSteeringTransport = (
  env: NodeJS.ProcessEnv,
  options: RunnerToolsTransportOptions = {},
): SteeringTransport | undefined => {
  const {
    AGENTS_STEERING_RUNNER_URL: base,
    AGENTS_STEERING_TOKEN_PATH: tokenPath,
    AGENT_RUN_NAME: name,
    AGENT_RUN_NAMESPACE: namespace,
    AGENT_RUN_UID: uid,
    AGENTS_DURABLE_WORKSPACE_UID: workspaceUid,
    AGENTS_DURABLE_ATTEMPT_GENERATION: attemptGeneration,
  } = env
  if (!base || !tokenPath || !name || !namespace || !uid) return undefined
  const getFetch = () => options.fetch ?? fetch
  const httpTimeoutMs = options.timeoutMs ?? HTTP_TIMEOUT_MS
  const tools = createRunnerToolsTransport(env, options)
  const resolvedWorkspaceUid = tools?.fence.workspaceUid ?? workspaceUid?.trim()
  const resolvedAttemptGeneration = tools ? String(tools.fence.attemptGeneration) : attemptGeneration?.trim()
  const request = async (path: string, signal: AbortSignal, body?: SteeringAck) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(httpTimeoutMs)])
    // The kubelet rotates this Pod-bound token. Never log it or send it through a redirect.
    const token = (await readFile(tokenPath, { encoding: 'utf8', signal: deadline })).trim()
    const response = await getFetch()(new URL(path, base), {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-agent-run-uid': uid,
        ...(resolvedWorkspaceUid ? { [STEERING_WORKSPACE_UID_HEADER]: resolvedWorkspaceUid } : {}),
        ...(resolvedAttemptGeneration ? { [STEERING_ATTEMPT_GENERATION_HEADER]: resolvedAttemptGeneration } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: deadline,
      redirect: 'error',
    })
    if (!response.ok) throw new SteeringRequestError(response.status)
    return response.json()
  }
  return {
    list: async (after, signal) => {
      const result = await request(`${steeringPath(name, namespace)}&runner=true&after=${after}`, signal)
      return steeringDirectivesSchema.parse(result.directives)
    },
    ack: async (id, ack, signal) => {
      if (tools) {
        try {
          const outcome = await tools.executeWithRecovery(
            {
              operationId: steeringAckOperationId(id, ack.status),
              logicalStepId: steeringAckLogicalStepId(id),
              operation: 'steering.ack',
              input: {
                directiveId: id,
                status: ack.status,
                ...(ack.note !== undefined ? { note: ack.note } : {}),
              },
              expectedEffectPolicy: STEERING_ACK_EFFECT_POLICY,
            },
            { signal },
          )
          const payload =
            typeof outcome.result === 'object' && outcome.result !== null
              ? (outcome.result as Record<string, unknown>)
              : null
          return agentRunSteeringDirectiveSchema.parse(payload?.directive)
        } catch (error) {
          if (error instanceof RunnerToolsRequestError) {
            throw new SteeringRequestError(error.status, error.code, error)
          }
          throw error
        }
      }
      const result = await request(steeringPath(name, namespace, `steering/${id}/ack`), signal, ack)
      return agentRunSteeringDirectiveSchema.parse(result.directive)
    },
  }
}

type ActiveSteering = (directive: Directive, signal: AbortSignal) => Promise<'applied' | 'follow-up'>

export const steeringPrompt = (directives: readonly Directive[]) =>
  directives.flatMap(({ seq, message }) => (message ? [`[SUPERVISOR STEERING #${seq}]: ${message}`] : [])).join('\n\n')

export const effortUpdateNote = (effort: string) => `Updated reasoning effort to ${effort} for subsequent turns`

export const steeringActionSignal = (signal?: AbortSignal) => {
  const deadline = AbortSignal.timeout(ACTION_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

export const createRunnerSteering = ({
  transport,
  telemetry,
  signal: externalSignal,
  pollIntervalMs = POLL_MS,
  supportsEffort = false,
  initialRecoveryState,
}: {
  transport: SteeringTransport
  telemetry: Pick<ReturnType<typeof createRunnerTelemetry>, 'steeringEvent' | 'setPaused' | 'observe'>
  signal?: AbortSignal
  pollIntervalMs?: number
  supportsEffort?: boolean
  initialRecoveryState?: SteeringRecoveryState
}) => {
  const controller = new AbortController()
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
  const machine = createActor(steeringMachine)
  machine.on('directive', ({ directive, status }) => telemetry.steeringEvent(directive, status))
  machine.on('paused', ({ value }) => telemetry.setPaused(value))
  machine.start()
  if (initialRecoveryState) machine.send({ type: 'hydrate', state: initialRecoveryState })
  const snapshot = () => machine.getSnapshot()
  const send = machine.send.bind(machine)
  const isOpen = () => snapshot().matches('open')
  const exportRecoveryState = (): SteeringRecoveryState => {
    const snap = snapshot()
    const ctx = snap.context
    const unconfirmed = new Map<string, number>()
    if (ctx.delivery) {
      unconfirmed.set(ctx.delivery.directive.id, ctx.delivery.directive.seq)
    }
    for (const [id, item] of ctx.work) {
      if (item.stage === 'queued' || item.stage === 'starting') {
        unconfirmed.set(id, item.directive.seq)
      }
    }
    return {
      checkpointAfterSeq: ctx.after,
      gateSeq: ctx.gateSeq,
      paused: snap.hasTag('holding'),
      unconfirmedDeliveredIds: [...unconfirmed.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id),
      appliedDirectiveIds: [...ctx.appliedIds],
    }
  }
  let active: ActiveSteering | undefined
  let pause: ((signal: AbortSignal) => Promise<void>) | undefined
  let inFlight: Promise<void> | undefined
  let reportedFailure = false
  let timer: ReturnType<typeof setInterval> | undefined

  const abort = () => {
    clearInterval(timer)
    send({ type: 'abort' })
  }
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })

  const isMissing = (error: unknown) => error instanceof SteeringRequestError && error.status === 404

  const flushAcks = async (flushSignal: AbortSignal) => {
    for (const [id, item] of snapshot().context.work) {
      if (item.stage !== 'ack') continue
      flushSignal.throwIfAborted()
      try {
        await transport.ack(id, item.ack, flushSignal)
      } catch (error) {
        // The durable ack may have succeeded before the terminal entry was evicted.
        if (!isMissing(error)) throw error
      }
      send({ type: 'acknowledged', id })
    }
  }
  const apply = async (received: Directive) => {
    const actionSignal = steeringActionSignal(signal)
    const { id, mode, seq } = received
    const result = (value: 'applied' | 'follow-up' | 'rejected', note?: string) =>
      send({ type: 'result', id, result: value, note })
    try {
      actionSignal.throwIfAborted()
      if (received.effort && !supportsEffort) {
        result('rejected', 'This adapter does not support reasoning effort changes')
      } else if (mode === 'pause' || mode === 'resume') {
        if (mode === 'pause' && seq > snapshot().context.gateSeq && !snapshot().hasTag('holding') && pause) {
          await waitWithSignal(pause(actionSignal), actionSignal)
        }
        result('applied', mode === 'pause' ? 'Hold at the next turn boundary' : undefined)
      } else if (
        active &&
        (mode === 'interrupt' || ![...snapshot().context.work.values()].some(({ stage }) => stage === 'queued')) &&
        (await waitWithSignal(active(received, actionSignal), actionSignal)) === 'applied'
      ) {
        result('applied', received.effort && !received.message ? effortUpdateNote(received.effort) : undefined)
      } else {
        result('follow-up')
      }
    } catch {
      result('rejected', 'Provider did not confirm steering')
    }
  }
  const receive = async () => {
    const list = await transport.list(snapshot().context.after, signal)
    let failure: { cause: unknown } | undefined
    let checkpoint = snapshot().context.after
    // An uncertain delivery can be retried, but it must not block a later resume.
    // Only checkpoint the processed prefix; the machine remembers later claims across polls.
    for (const directive of list.toSorted((a, b) => a.seq - b.seq)) {
      if (!isOpen()) break
      if (directive.status === 'applied') {
        send({ type: 'gate', directive })
        continue
      }
      const offer = { type: 'offer', directive } as const
      if (snapshot().can(offer)) {
        send(offer)
        const { id } = directive
        try {
          const received = await transport.ack(id, { status: 'delivered' }, signal)
          if (
            received.id !== id ||
            received.seq !== directive.seq ||
            received.mode !== directive.mode ||
            received.status === 'queued'
          ) {
            throw new Error('Steering delivery acknowledgement does not match the directive')
          }
          send({ type: 'claim', id, result: received.status === 'delivered' ? 'delivered' : 'missing' })
        } catch (error) {
          const missing = isMissing(error)
          send({ type: 'claim', id, result: missing ? 'missing' : 'retry' })
          if (!missing) failure ??= { cause: error }
        }
        const delivering = snapshot().context.delivery
        if (isOpen() && delivering?.stage === 'applying') await apply(delivering.directive)
      }
      if (failure === undefined) checkpoint = Math.max(checkpoint, directive.seq)
    }
    send({ type: 'checkpoint', after: checkpoint })
    if (failure) throw failure.cause
  }
  const poll = () => {
    if (!isOpen()) return Promise.resolve()
    inFlight ??= receive()
      .finally(() => flushAcks(signal))
      .then(
        () => {
          reportedFailure = false
        },
        () => {
          if (!reportedFailure && !signal.aborted) {
            telemetry.observe({
              method: 'error',
              params: { error: { message: 'Steering queue temporarily unavailable' } },
            })
            reportedFailure = true
          }
        },
      )
      .finally(() => {
        inFlight = undefined
      })
    return inFlight
  }

  const seal = () => {
    send({ type: 'seal' })
    clearInterval(timer)
  }
  return {
    machine,
    hydrateRecoveryState: (state: SteeringRecoveryState) => {
      send({ type: 'hydrate', state })
    },
    exportRecoveryState,
    start: () => {
      if (!isOpen()) return
      timer ??= setInterval(() => void poll(), pollIntervalMs)
      timer.unref()
    },
    seal,
    setPauseHandler: (handler: typeof pause) => {
      pause = handler
    },
    setActive: (handler: typeof active) => {
      active = handler
    },
    boundary: async () => {
      await poll()
      while (snapshot().hasTag('holding')) {
        send({ type: 'boundary' })
        await sleep(pollIntervalMs, undefined, { signal })
        await poll()
      }
      signal.throwIfAborted()
      if (!isOpen()) return []
      const queued = [...snapshot().context.work.values()]
        .filter(({ stage }) => stage === 'queued')
        .map(({ directive }) => directive)
        .sort((a, b) => a.seq - b.seq)
      send({ type: 'take' })
      return queued
    },
    settle: (directives: readonly Directive[], status: TerminalAck['status'], note?: string) => {
      const ack = { status, ...(note ? { note } : {}) }
      for (const { id } of directives) send({ type: 'settle', id, ack })
    },
    close: async (flushSignal?: AbortSignal) => {
      seal()
      if (flushSignal && !flushSignal.aborted && !signal.aborted) {
        const deadline = AbortSignal.any([flushSignal, AbortSignal.timeout(2_500)])
        await waitWithSignal(inFlight ?? Promise.resolve(), deadline).catch(() => undefined)
        if (!deadline.aborted) await waitWithSignal(flushAcks(deadline), deadline).catch(() => undefined)
      }
      controller.abort()
    },
  }
}
