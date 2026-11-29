import type { CodexAppServerRunnerClient } from './codex-app-server'
import { waitWithSignal } from './shutdown'
import { type createRunnerSteering, steeringPrompt } from './steering'
import { asString, isRecord } from './spec'

export const createCodexSteering = (steering: ReturnType<typeof createRunnerSteering>) => {
  let active: { threadId: string; turnId: string } | undefined
  let lastCompleted: string | undefined
  let suspendedThread: string | undefined
  let interruptRequestedFor: string | undefined
  let nativeSteerSupported = true

  return {
    observe: ({ method, params }: { method: string; params?: unknown }) => {
      if (method !== 'turn/started' && method !== 'turn/completed') return
      if (!isRecord(params) || !isRecord(params.turn)) return
      const threadId = asString(params.threadId)
      const turnId = asString(params.turn.id)
      if (!threadId || !turnId) return
      if (method === 'turn/started') active = { threadId, turnId }
      else {
        lastCompleted = turnId
        if (active?.turnId === turnId && active.threadId === threadId) active = undefined
      }
    },
    turnStarted: (threadId: string, turnId: string) => {
      if (!active && lastCompleted !== turnId) active = { threadId, turnId }
    },
    turnCompleted: (turnId: string) => {
      if (active?.turnId === turnId) active = undefined
    },
    bind: (client: CodexAppServerRunnerClient, goalEnabled: boolean, getThread: () => string | undefined) => {
      const suspendGoal = async (signal: AbortSignal) => {
        const threadId = getThread()
        if (!goalEnabled || !threadId || suspendedThread || !client.getThreadGoal || !client.setThreadGoal) return
        const goal = await waitWithSignal(client.getThreadGoal(threadId), signal)
        if (goal?.status !== 'active') return
        await waitWithSignal(client.setThreadGoal(threadId, { status: 'paused' }), signal)
        suspendedThread = threadId
      }
      steering.setGateHandler((paused, signal) => (paused ? suspendGoal(signal) : Promise.resolve()))
      steering.setActive(async (directive, signal) => {
        const target = active
        if (
          directive.mode === 'steer' &&
          target &&
          interruptRequestedFor !== target.turnId &&
          nativeSteerSupported &&
          client.steerTurn
        ) {
          try {
            const result = await waitWithSignal(
              client.steerTurn(target.threadId, target.turnId, steeringPrompt([directive])),
              signal,
            )
            if (result === 'applied') return result
            if (result === 'unsupported') nativeSteerSupported = false
          } catch (error) {
            // A racing completion can make the expected turn stale. Do not replay ambiguous RPC timeouts.
            if (signal.aborted || active === target) throw error
          }
        }
        await suspendGoal(signal)
        if (directive.mode === 'interrupt' && target && active === target && interruptRequestedFor !== target.turnId) {
          if (!client.interruptTurn) throw new Error('Codex app-server cannot interrupt this turn')
          try {
            await waitWithSignal(client.interruptTurn(target.turnId, target.threadId, { keepStream: true }), signal)
            interruptRequestedFor = target.turnId
          } catch (error) {
            if (signal.aborted || active === target) throw error
          }
        }
        return 'follow-up'
      })
      return async (signal?: AbortSignal) => {
        if (!suspendedThread || steering.isPauseRequested() || !client.getThreadGoal || !client.setThreadGoal)
          return false
        const deadline = AbortSignal.timeout(8_000)
        const boundSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
        const goal = await waitWithSignal(client.getThreadGoal(suspendedThread), boundSignal)
        if (goal?.status === 'paused') {
          await waitWithSignal(client.setThreadGoal(suspendedThread, { status: 'active' }), boundSignal)
        }
        suspendedThread = undefined
        return goal?.status === 'paused'
      }
    },
  }
}
