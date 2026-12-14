import type { AgentRunSteeringDirective } from '../steering/schema'
import type { CodexAppServerRunnerClient } from './codex-app-server'
import { waitWithSignal } from './shutdown'
import { type createRunnerSteering, effortUpdateNote, steeringActionSignal, steeringPrompt } from './steering'
import { asString, isRecord } from './spec'

export const createCodexSteering = (
  steering: ReturnType<typeof createRunnerSteering>,
  getThread: () => string | undefined,
  setEffort: (effort: string) => void,
) => {
  const { machine } = steering
  const snapshot = () => machine.getSnapshot()

  return {
    observe: ({ method, params }: { method: string; params?: unknown }) => {
      if (method !== 'turn/started' && method !== 'turn/completed') return
      if (!isRecord(params) || !isRecord(params.turn)) return
      const threadId = asString(params.threadId)
      const turnId = asString(params.turn.id)
      const runnerThread = getThread()
      if (!threadId || !turnId || (runnerThread && threadId !== runnerThread)) return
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
    bind: (client: CodexAppServerRunnerClient, goalEnabled: boolean) => {
      let lastEffortSeq = 0
      const updateEffort = async (
        { seq, effort }: AgentRunSteeringDirective,
        threadId: string | undefined,
        signal: AbortSignal,
      ) => {
        // An interrupt or unsupported live steer reaches the boundary after already changing effort.
        if (!effort || seq <= lastEffortSeq) return
        signal.throwIfAborted()
        const result =
          threadId && client.updateThreadSettings
            ? await waitWithSignal(client.updateThreadSettings(threadId, { effort }), signal)
            : 'unsupported'
        lastEffortSeq = seq
        setEffort(effort)
        return result
      }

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
        let effortNeedsFollowUp = false
        if (directive.effort && target?.stage === 'active') {
          const result = await updateEffort(directive, target.threadId, signal)
          if (directive.mode === 'steer' && !directive.message && result === 'applied') return 'applied'
          if (result !== 'applied') effortNeedsFollowUp = true
        }
        if (
          directive.mode === 'steer' &&
          directive.message &&
          !effortNeedsFollowUp &&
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
      const resumeGoal = (signal?: AbortSignal) => {
        const boundSignal = steeringActionSignal(signal)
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

      const boundary = async (interrupted: boolean, signal?: AbortSignal) => {
        let directives = await steering.boundary()
        let latest = directives.findLast(({ effort }) => effort)
        const threadId = getThread()
        let applied = false
        if (latest) {
          try {
            applied = (await updateEffort(latest, threadId, steeringActionSignal(signal))) === 'applied'
          } catch {
            signal?.throwIfAborted()
            // A later settings failure must not discard an already confirmed interrupt.
            const failed = directives.filter(({ effort, seq }) => effort && seq > lastEffortSeq)
            steering.settle(failed, 'rejected', 'Codex did not confirm the effort change')
            directives = directives.filter(({ effort, seq }) => !effort || seq <= lastEffortSeq)
            latest = directives.findLast(({ effort }) => effort)
          }
        }
        const prompt = steeringPrompt(directives)
        if (!threadId || prompt || !latest?.effort) return { directives, prompt }
        if (!interrupted && applied) {
          steering.settle(directives, 'applied', effortUpdateNote(latest.effort))
          return { directives: [], prompt: '' }
        }
        return {
          directives,
          prompt:
            interrupted || latest.mode === 'interrupt'
              ? `Continue the task from your current workspace state with updated reasoning effort (${latest.effort}).`
              : `Continue the task using updated reasoning effort (${latest.effort}).`,
        }
      }
      return { boundary, resumeGoal }
    },
  }
}
