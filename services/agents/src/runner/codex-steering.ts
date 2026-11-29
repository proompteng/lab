import type { CodexAppServerRunnerClient } from './codex-app-server'
import { waitWithSignal } from './shutdown'
import { type createRunnerSteering, steeringPrompt } from './steering'
import { asString, isRecord } from './spec'

export const createCodexSteering = (steering: ReturnType<typeof createRunnerSteering>) => {
  const { machine } = steering
  const snapshot = () => machine.getSnapshot()

  return {
    observe: ({ method, params }: { method: string; params?: unknown }) => {
      if (method !== 'turn/started' && method !== 'turn/completed') return
      if (!isRecord(params) || !isRecord(params.turn)) return
      const threadId = asString(params.threadId)
      const turnId = asString(params.turn.id)
      if (!threadId || !turnId) return
      machine.send(
        method === 'turn/started'
          ? { type: 'turnStarted', source: 'notification', threadId, turnId }
          : { type: 'turnEnded', threadId, turnId },
      )
    },
    turnStarted: (threadId: string, turnId: string) => {
      machine.send({ type: 'turnStarted', source: 'response', threadId, turnId })
    },
    turnCompleted: (threadId: string, turnId: string) => {
      machine.send({ type: 'turnEnded', threadId, turnId })
    },
    bind: (client: CodexAppServerRunnerClient, goalEnabled: boolean, getThread: () => string | undefined) => {
      let goalWork: Promise<unknown> = Promise.resolve()
      const withGoal = <T>(work: () => Promise<T>) => {
        const next = goalWork.then(work)
        goalWork = next.catch(() => undefined)
        return next
      }

      const suspendGoal = (signal: AbortSignal) =>
        withGoal(async () => {
          signal.throwIfAborted()
          const threadId = getThread()
          if (
            !goalEnabled ||
            !threadId ||
            snapshot().context.suspendedGoal ||
            !client.getThreadGoal ||
            !client.setThreadGoal
          )
            return
          const goal = await waitWithSignal(client.getThreadGoal(threadId), signal)
          if (goal?.status !== 'active') return
          // A timed-out set can still reach Codex, so the boundary must reconcile the goal.
          machine.send({ type: 'goalSuspending', threadId })
          await waitWithSignal(client.setThreadGoal(threadId, { status: 'paused' }), signal)
        })
      steering.setPauseHandler(suspendGoal)
      steering.setActive(async (directive, signal) => {
        const { turn: target, steerSupport } = snapshot().context
        if (
          directive.mode === 'steer' &&
          target?.stage === 'active' &&
          steerSupport !== 'unsupported' &&
          client.steerTurn
        ) {
          const result = await waitWithSignal(
            client.steerTurn(target.threadId, target.turnId, steeringPrompt([directive])),
            signal,
          )
          if (result === 'applied') return result
          if (result === 'unsupported') machine.send({ type: 'steerUnsupported' })
          // Only an explicit inactive/unsupported response allows replay as a follow-up.
        }
        await suspendGoal(signal)
        const current = snapshot().context.turn
        if (
          directive.mode === 'interrupt' &&
          current?.stage === 'active' &&
          target?.turnId === current.turnId &&
          target.threadId === current.threadId
        ) {
          if (!client.interruptTurn) throw new Error('Codex app-server cannot interrupt this turn')
          signal.throwIfAborted()
          // Claim the interrupt before sending it; a lost response does not make it safe to retry.
          machine.send({ type: 'interrupting', threadId: current.threadId, turnId: current.turnId })
          await waitWithSignal(client.interruptTurn(current.turnId, current.threadId, { keepStream: true }), signal)
        }
        return 'follow-up'
      })
      return (signal?: AbortSignal) => {
        const deadline = AbortSignal.timeout(8_000)
        const boundSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
        return withGoal(async () => {
          boundSignal.throwIfAborted()
          const state = snapshot()
          const threadId = state.context.suspendedGoal
          if (!threadId || state.hasTag('holding') || !client.getThreadGoal || !client.setThreadGoal) return false
          const goal = await waitWithSignal(client.getThreadGoal(threadId), boundSignal)
          if (goal?.status === 'paused') {
            await waitWithSignal(client.setThreadGoal(threadId, { status: 'active' }), boundSignal)
          }
          machine.send({ type: 'goalResumed' })
          return goal?.status === 'paused'
        })
      }
    },
  }
}
