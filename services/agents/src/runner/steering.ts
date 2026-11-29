import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  type AgentRunSteeringDirective,
  type SteeringAck,
  agentRunSteeringDirectiveSchema,
  steeringDirectivesSchema,
  steeringPath,
} from '../steering/schema'

import { waitWithSignal } from './shutdown'
import type { createRunnerTelemetry } from './telemetry'

const POLL_MS = 2_500
const HTTP_TIMEOUT_MS = 2_000
const ACTION_TIMEOUT_MS = 8_000

type Directive = AgentRunSteeringDirective

export type SteeringTransport = {
  list: (after: number, signal: AbortSignal) => Promise<Directive[]>
  ack: (id: string, value: SteeringAck, signal: AbortSignal) => Promise<Directive>
}

class SteeringRequestError extends Error {
  constructor(readonly status: number) {
    super('Steering API returned HTTP ' + status)
  }
}

export const createSteeringTransport = (env: NodeJS.ProcessEnv): SteeringTransport | undefined => {
  const {
    AGENTS_STEERING_RUNNER_URL: base,
    AGENTS_STEERING_TOKEN_PATH: tokenPath,
    AGENT_RUN_NAME: name,
    AGENT_RUN_NAMESPACE: namespace,
    AGENT_RUN_UID: uid,
  } = env
  if (!base || !tokenPath || !name || !namespace || !uid) return undefined
  const request = async (path: string, signal: AbortSignal, body?: SteeringAck) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)])
    // The kubelet rotates this Pod-bound token. Never log it or send it through a redirect.
    const token = (await readFile(tokenPath, { encoding: 'utf8', signal: deadline })).trim()
    const response = await fetch(new URL(path, base), {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-agent-run-uid': uid },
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
      const result = await request(steeringPath(name, namespace, `steering/${id}/ack`), signal, ack)
      return agentRunSteeringDirectiveSchema.parse(result.directive)
    },
  }
}

type ActiveSteering = (directive: Directive, signal: AbortSignal) => Promise<'applied' | 'follow-up'>

export const steeringPrompt = (directives: readonly Directive[]) =>
  directives.map(({ seq, message }) => `[SUPERVISOR STEERING #${seq}]: ${message}`).join('\n\n')

export const createRunnerSteering = ({
  transport,
  telemetry,
  signal: externalSignal,
  pollIntervalMs = POLL_MS,
}: {
  transport: SteeringTransport
  telemetry: Pick<ReturnType<typeof createRunnerTelemetry>, 'steeringEvent' | 'setPaused' | 'observe'>
  signal?: AbortSignal
  pollIntervalMs?: number
}) => {
  const controller = new AbortController()
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
  const pending: Directive[] = []
  const acks = new Map<string, SteeringAck>()
  let active: ActiveSteering | undefined
  let gate: ((paused: boolean, signal: AbortSignal) => Promise<void>) | undefined
  let requestedPause = false
  let paused = false
  let lastGate = 0
  let after = 0
  let inFlight: Promise<void> | undefined
  let reportedFailure = false
  let sealed = false

  const settle = (directives: readonly Directive[], status: 'applied' | 'rejected', note?: string) => {
    for (const directive of directives) {
      acks.set(directive.id, { status, ...(note ? { note } : {}) })
      telemetry.steeringEvent(directive, status)
    }
  }
  const flushAcks = async () => {
    for (const [id, ack] of acks) {
      try {
        await transport.ack(id, ack, signal)
      } catch (error) {
        // The durable ack may have succeeded, with the terminal entry since evicted.
        if (!(error instanceof SteeringRequestError && error.status === 404)) throw error
      }
      acks.delete(id)
    }
  }
  const setPause = async (directive: Directive, actionSignal: AbortSignal) => {
    if (directive.seq <= lastGate) return
    const next = directive.mode === 'pause'
    if (next !== requestedPause) await gate?.(next, actionSignal)
    requestedPause = next
    lastGate = directive.seq
    if (!next && paused) {
      paused = false
      telemetry.setPaused(false)
    }
  }
  const receive = async () => {
    await flushAcks()
    const list = await transport.list(after, signal)
    for (const directive of list) {
      if (signal.aborted || sealed) return
      const actionSignal = AbortSignal.any([signal, AbortSignal.timeout(ACTION_TIMEOUT_MS)])
      if (directive.status === 'applied') {
        // Only the latest durable pause/resume gate is returned to a replacement runner.
        if (directive.seq > lastGate) {
          requestedPause = directive.mode === 'pause'
          lastGate = directive.seq
        }
        continue
      }
      const received = await transport.ack(directive.id, { status: 'delivered' }, signal)
      if (received.status !== 'delivered') continue
      after = received.seq
      telemetry.steeringEvent(received, 'delivered')
      if (sealed || signal.aborted) {
        settle([received], 'rejected', 'Runner finished before applying the directive')
        return
      }
      try {
        if (received.mode === 'pause' || received.mode === 'resume') {
          await setPause(received, actionSignal)
          settle([received], 'applied', received.mode === 'pause' ? 'Hold at the next turn boundary' : undefined)
        } else if (
          active &&
          (received.mode === 'interrupt' || pending.length === 0) &&
          (await active(received, actionSignal)) === 'applied'
        ) {
          settle([received], 'applied')
        } else {
          pending.push(received)
        }
      } catch {
        settle([received], 'rejected', 'Provider did not confirm steering')
      }
      await flushAcks()
    }
  }
  const poll = () => {
    if (signal.aborted || sealed) return Promise.resolve()
    inFlight ??= receive()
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

  let timer: ReturnType<typeof setInterval> | undefined
  const start = () => {
    timer ??= setInterval(() => void poll(), pollIntervalMs)
    timer.unref()
  }

  const seal = () => {
    sealed = true
    clearInterval(timer)
  }
  return {
    start,
    seal,
    setGateHandler: (handler: typeof gate) => {
      gate = handler
    },
    setActive: (handler: typeof active) => {
      active = handler
    },
    isPauseRequested: () => requestedPause,
    boundary: async () => {
      await poll()
      while (requestedPause && !signal.aborted) {
        if (!paused) {
          paused = true
          telemetry.setPaused(true)
        }
        await sleep(pollIntervalMs, undefined, { signal })
        await poll()
      }
      signal.throwIfAborted()
      return pending.splice(0)
    },
    settle,
    close: async (flushSignal?: AbortSignal) => {
      seal()
      if (flushSignal && !flushSignal.aborted && !signal.aborted) {
        const deadline = AbortSignal.any([flushSignal, AbortSignal.timeout(2_500)])
        await waitWithSignal(inFlight ?? Promise.resolve(), deadline).catch(() => undefined)
        settle(pending.splice(0), 'rejected', 'Runner finished before starting the follow-up')
        if (!deadline.aborted) await waitWithSignal(flushAcks(), deadline).catch(() => undefined)
      }
      controller.abort()
    },
  }
}
