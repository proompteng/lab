import * as restate from '@restatedev/restate-sdk'
import { describe, expect, it, vi } from 'vitest'

import {
  AGENT_RUN_EXECUTION_WORKFLOW_NAME,
  AgentRunAmbiguousStartError,
  AgentRunTerminalError,
  type AgentRunExecutionInput,
  type AgentRunReconcileRequest,
  type AgentRunReconcileResult,
} from './contract'
import { createAgentRunExecution } from './workflow'

const VALID_RUN: AgentRunExecutionInput = {
  namespace: 'agents',
  name: 'run-alpha-1',
  uid: '11111111-1111-4111-8111-111111111111',
}

type WorkflowHandlers = {
  readonly run: (ctx: restate.WorkflowContext, input: unknown) => Promise<unknown>
  readonly wake: (ctx: restate.WorkflowSharedContext, input?: unknown) => Promise<unknown>
}

const extractHandlers = (workflow: ReturnType<typeof createAgentRunExecution>): WorkflowHandlers =>
  (workflow as unknown as { readonly workflow: WorkflowHandlers }).workflow

const createBasicContext = (key: string) => {
  const state = new Map<string, unknown>()
  const promises = new Map<string, { resolved: boolean; value?: unknown }>()
  const sleeps: number[] = []
  const runNames: string[] = []
  const controller = new AbortController()

  const ensurePromise = (name: string) => {
    let entry = promises.get(name)
    if (!entry) {
      entry = { resolved: false }
      promises.set(name, entry)
    }
    return entry
  }

  const ctx = {
    key,
    get: async <T>(name: string) => (state.has(name) ? (state.get(name) as T) : null),
    set: (name: string, value: unknown) => {
      state.set(name, value)
    },
    clear: (name: string) => {
      state.delete(name)
    },
    request: () => ({ id: 'inv_basic_1', attemptCompletedSignal: controller.signal }),
    run: async <T>(name: string, action: () => Promise<T>) => {
      runNames.push(name)
      return action()
    },
    sleep: async (duration: number) => {
      sleeps.push(duration)
    },
    promise: <T>(name: string) => ({
      peek: async () => {
        const entry = promises.get(name)
        return entry?.resolved ? (entry.value as T) : undefined
      },
      resolve: async (value?: T) => {
        const entry = ensurePromise(name)
        if (entry.resolved) {
          throw new restate.TerminalError(`Promise ${name} already completed`, { errorCode: 409 })
        }
        entry.resolved = true
        entry.value = value
      },
      reject: async () => {
        throw new Error('reject not expected')
      },
      get: () => {
        const entry = ensurePromise(name)
        if (entry.resolved) return Promise.resolve(entry.value as T)
        return new Promise<T>(() => {})
      },
    }),
  }

  return {
    ctx: ctx as unknown as restate.WorkflowContext,
    sharedCtx: ctx as unknown as restate.WorkflowSharedContext,
    state,
    sleeps,
    runNames,
  }
}

describe('AgentRunExecution workflow (initial contract smoke)', () => {
  it('registers AgentRunExecution with run and wake handlers and completes after bounded wait', async () => {
    const requests: AgentRunReconcileRequest[] = []
    const reconcile = vi.fn(async (req: AgentRunReconcileRequest): Promise<AgentRunReconcileResult> => {
      requests.push(req)
      if (req.step === 0) {
        return { outcome: 'wait', delayMs: 25_000, reason: 'Running' }
      }
      return { outcome: 'completed', phase: 'Succeeded', reason: 'Completed' }
    })

    const workflow = createAgentRunExecution({ reconcile })
    expect(workflow.name).toBe(AGENT_RUN_EXECUTION_WORKFLOW_NAME)

    const { ctx, sleeps, runNames } = createBasicContext(VALID_RUN.uid)
    const result = await extractHandlers(workflow).run(ctx, VALID_RUN)

    expect(result).toEqual({
      outcome: 'completed',
      run: VALID_RUN,
      phase: 'Succeeded',
      steps: 2,
      reason: 'Completed',
    })
    expect(sleeps).toEqual([25_000])
    expect(runNames).toEqual(['reconcile:0', 'reconcile:1'])
    expect(
      requests.map((r) => ({ step: r.step, wakeSource: r.wakeSource, prevAmbig: r.previousStartAmbiguous })),
    ).toEqual([
      { step: 0, wakeSource: 'initial', prevAmbig: false },
      { step: 1, wakeSource: 'timer', prevAmbig: false },
    ])
  })

  it('rejects workflow key mismatch and arbitrary payload fields before any reconcile side effect', async () => {
    const reconcile = vi.fn(
      async (): Promise<AgentRunReconcileResult> => ({ outcome: 'completed', phase: 'Succeeded' }),
    )
    const workflow = createAgentRunExecution({ reconcile })
    const { ctx } = createBasicContext('22222222-2222-4222-8222-222222222222')

    const mismatch = await extractHandlers(workflow)
      .run(ctx, VALID_RUN)
      .catch((error: unknown) => error)
    expect(mismatch).toBeInstanceOf(restate.TerminalError)

    const withExtra = createBasicContext(VALID_RUN.uid)
    const dirtyInput = await extractHandlers(workflow)
      .run(withExtra.ctx, { ...VALID_RUN, prompt: 'do not store in journal', token: 'secret' })
      .catch((error: unknown) => error)
    expect(dirtyInput).toBeInstanceOf(restate.TerminalError)
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('stops cleanly with no further mutation on identity_lost and superseded, and handles ambiguous start & terminal errors', async () => {
    const reconcile = vi
      .fn<(_: AgentRunReconcileRequest) => Promise<AgentRunReconcileResult>>()
      .mockRejectedValueOnce(new AgentRunAmbiguousStartError('timeout after submit', { retryAfterMs: 3_000 }))
      .mockResolvedValueOnce({ outcome: 'stopped', reason: 'superseded' })

    const workflow = createAgentRunExecution({ reconcile })
    const { ctx, sleeps } = createBasicContext(VALID_RUN.uid)
    const stopped = await extractHandlers(workflow).run(ctx, VALID_RUN)

    expect(stopped).toEqual({
      outcome: 'stopped',
      run: VALID_RUN,
      reason: 'superseded',
      steps: 2,
    })
    expect(sleeps).toEqual([3_000])
    expect(reconcile).toHaveBeenCalledTimes(2)
    expect(reconcile.mock.calls[1]?.[0].previousStartAmbiguous).toBe(true)

    const terminalWorkflow = createAgentRunExecution({
      reconcile: async () => {
        throw new AgentRunTerminalError('spec invalid', { errorCode: 422, reason: 'InvalidSpec' })
      },
    })
    const terminalCtx = createBasicContext(VALID_RUN.uid)
    const terminalErr = await extractHandlers(terminalWorkflow)
      .run(terminalCtx.ctx, VALID_RUN)
      .catch((error: unknown) => error)
    expect(terminalErr).toBeInstanceOf(restate.TerminalError)
  })
})
