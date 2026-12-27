import * as restate from '@restatedev/restate-sdk'
import { describe, expect, it, vi } from 'vitest'

import { RESTATE_JWT_V1_HEADER, RESTATE_SIGNATURE_SCHEME_HEADER } from './auth'
import { createAgentRunExecution } from './workflow'

const validInput = {
  namespace: 'agents',
  name: 'durable-run-1',
  uid: '075d9eab-4230-42d1-80f6-6761f0768d50',
}

const makeWorkflowCtx = (
  overrides: {
    key?: string
    invocationId?: string
    attemptHeaders?: ReadonlyMap<string, string | string[] | undefined>
  } = {},
) => {
  const slept: number[] = []
  const journaled: unknown[] = []
  const attemptHeaders =
    overrides.attemptHeaders ??
    new Map<string, string>([
      [RESTATE_SIGNATURE_SCHEME_HEADER, 'v1'],
      [RESTATE_JWT_V1_HEADER, 'signed-jwt-token'],
    ])
  const ctx = {
    key: overrides.key ?? validInput.uid,
    request: () => ({ id: overrides.invocationId ?? 'inv_test_123', attemptHeaders }),
    run: vi.fn(async (_name: string, fn: () => Promise<unknown>) => {
      const value = await fn()
      journaled.push(value)
      return value
    }),
    sleep: vi.fn(async (ms: number) => {
      slept.push(ms)
    }),
  } as unknown as restate.WorkflowContext
  return { ctx, slept, journaled }
}

describe('AgentRunExecution Restate workflow', () => {
  it('forwards invocationId and per-attempt auth headers without journaling prompts, credentials, or JWTs', async () => {
    const reconcile = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'wait', delayMs: 250 })
      .mockResolvedValueOnce({ outcome: 'wait', delayMs: 999_999 })
      .mockResolvedValueOnce({ outcome: 'completed', phase: 'Succeeded' })
    const workflow = createAgentRunExecution({ reconcile }) as unknown as {
      workflow: { run: (ctx: restate.WorkflowContext, input: typeof validInput) => Promise<unknown> }
    }
    const { ctx, slept, journaled } = makeWorkflowCtx({ invocationId: 'inv_exact_777' })

    const outcome = await workflow.workflow.run(ctx, validInput)

    expect(outcome).toEqual({ outcome: 'completed', phase: 'Succeeded' })
    expect(reconcile).toHaveBeenCalledTimes(3)
    expect(reconcile).toHaveBeenNthCalledWith(1, validInput, 'inv_exact_777', {
      scheme: 'v1',
      jwt: 'signed-jwt-token',
    })
    expect(slept).toEqual([1000, 300000])
    expect(journaled).toEqual([
      { outcome: 'wait', delayMs: 250 },
      { outcome: 'wait', delayMs: 999_999 },
      { outcome: 'completed', phase: 'Succeeded' },
    ])
    expect(JSON.stringify(journaled)).not.toContain('signed-jwt-token')
  })

  it('rejects mismatched workflow key, missing invocationId, extra fields, and invalid retry delays with TerminalError', async () => {
    const reconcile = vi.fn(async () => ({ outcome: 'wait' as const, delayMs: Number.NaN }))
    const workflow = createAgentRunExecution({ reconcile }) as unknown as {
      workflow: { run: (ctx: restate.WorkflowContext, input: unknown) => Promise<unknown> }
    }

    await expect(
      workflow.workflow.run(makeWorkflowCtx({ key: '11111111-2222-4333-8444-555555555555' }).ctx, validInput),
    ).rejects.toBeInstanceOf(restate.TerminalError)

    await expect(workflow.workflow.run(makeWorkflowCtx({ invocationId: '' }).ctx, validInput)).rejects.toBeInstanceOf(
      restate.TerminalError,
    )

    await expect(
      workflow.workflow.run(makeWorkflowCtx().ctx, { ...validInput, prompt: 'secret prompt must not enter journal' }),
    ).rejects.toBeInstanceOf(restate.TerminalError)

    await expect(
      workflow.workflow.run(makeWorkflowCtx().ctx, { ...validInput, name: 'bad..dotted.name' }),
    ).rejects.toBeInstanceOf(restate.TerminalError)

    expect(reconcile).not.toHaveBeenCalled()

    await expect(workflow.workflow.run(makeWorkflowCtx().ctx, validInput)).rejects.toBeInstanceOf(restate.TerminalError)
  })

  it('returns typed needs_reconciliation decisions and rejects free-form text or extra fields from entering the journal', async () => {
    const reconcile = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'wait', delayMs: 2000 })
      .mockResolvedValueOnce({ outcome: 'needs_reconciliation', reason: 'InterruptedTurnNeedsReconciliation' })
    const workflow = createAgentRunExecution({ reconcile }) as unknown as {
      workflow: { run: (ctx: restate.WorkflowContext, input: typeof validInput) => Promise<unknown> }
    }
    const { ctx, slept, journaled } = makeWorkflowCtx({ invocationId: 'inv_reconcile_1' })

    const outcome = await workflow.workflow.run(ctx, validInput)
    expect(outcome).toEqual({ outcome: 'needs_reconciliation', reason: 'InterruptedTurnNeedsReconciliation' })
    expect(slept).toEqual([2000])
    expect(journaled).toEqual([
      { outcome: 'wait', delayMs: 2000 },
      { outcome: 'needs_reconciliation', reason: 'InterruptedTurnNeedsReconciliation' },
    ])

    const leakyReconcile = vi.fn(async () => ({
      outcome: 'needs_reconciliation',
      reason: 'InterruptedTurnNeedsReconciliation',
      modelText: 'must never be accepted',
    }))
    const strictWorkflow = createAgentRunExecution({ reconcile: leakyReconcile as never }) as unknown as {
      workflow: { run: (ctx: restate.WorkflowContext, input: typeof validInput) => Promise<unknown> }
    }
    await expect(strictWorkflow.workflow.run(makeWorkflowCtx().ctx, validInput)).rejects.toBeInstanceOf(
      restate.TerminalError,
    )
  })
})
