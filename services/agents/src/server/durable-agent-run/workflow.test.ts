import { readFileSync } from 'node:fs'
import { connect, createServer } from 'node:http2'
import { fileURLToPath } from 'node:url'

import * as restate from '@restatedev/restate-sdk'
import { describe, expect, it, vi } from 'vitest'

import {
  AGENT_RUN_EXECUTION_WORKFLOW_NAME,
  type AgentRunExecutionInput,
  type AgentRunExecutionResult,
  type AgentRunReconcileResult,
} from './contract'
import { createAgentRunExecution } from './workflow'

const VALID_RUN: AgentRunExecutionInput = {
  namespace: 'agents',
  name: 'run-alpha-1',
  uid: '11111111-1111-4111-8111-111111111111',
}

type RunHandler = (ctx: restate.WorkflowContext, input: unknown) => Promise<AgentRunExecutionResult>

const getRunHandler = (workflow: ReturnType<typeof createAgentRunExecution>): RunHandler =>
  (workflow as unknown as { readonly workflow: { readonly run: RunHandler } }).workflow.run

class SimulatedCrashError extends Error {}

type JournalEntry =
  | { readonly type: 'Run'; readonly name: string; readonly json?: string; readonly error?: restate.TerminalError }
  | { readonly type: 'Sleep'; readonly durationMs: number }

class ReplayHarness {
  readonly journal: JournalEntry[] = []
  readonly sleeps: number[] = []
  readonly runOptions: Array<restate.RunOptions<unknown> | undefined> = []
  private crashAt: ((index: number, phase: string) => boolean) | null = null
  private cancelAt: 'run' | 'sleep' | null = null

  constructor(private readonly workflow: ReturnType<typeof createAgentRunExecution>) {}

  setCrashAt(fn: ((index: number, phase: string) => boolean) | null): void {
    this.crashAt = fn
  }

  setCancelAt(target: 'run' | 'sleep' | null): void {
    this.cancelAt = target
  }

  async runOnce(key: string, input: unknown): Promise<AgentRunExecutionResult> {
    let cursor = 0
    const ctx = {
      key,
      run: async <T>(name: string, action: () => Promise<T>, options?: restate.RunOptions<T>): Promise<T> => {
        const idx = cursor++
        if (idx < this.journal.length) {
          const entry = this.journal[idx]!
          if (entry.type !== 'Run' || entry.name !== name) {
            throw new Error(`Journal mismatch at ${idx}: expected ${entry.type}, got Run(${name})`)
          }
          if (entry.error) throw entry.error
          return JSON.parse(entry.json!) as T
        }
        if (this.cancelAt === 'run') throw new restate.CancelledError()
        this.runOptions.push(options as restate.RunOptions<unknown> | undefined)

        for (let attempt = 1; ; attempt += 1) {
          try {
            const value = await action()
            if (this.crashAt?.(idx, `run-before-commit:${name}`)) throw new SimulatedCrashError(name)
            const json = JSON.stringify(value)
            this.journal.push({ type: 'Run', name, json })
            if (this.crashAt?.(idx, `run-after-commit:${name}`)) throw new SimulatedCrashError(name)
            return JSON.parse(json) as T
          } catch (error) {
            if (error instanceof SimulatedCrashError) throw error
            if (error instanceof restate.TerminalError) {
              this.journal.push({ type: 'Run', name, error })
              throw error
            }
            if (attempt >= 5) throw error
          }
        }
      },
      sleep: async (durationMs: number): Promise<void> => {
        const idx = cursor++
        if (idx < this.journal.length) {
          const entry = this.journal[idx]!
          if (entry.type !== 'Sleep' || entry.durationMs !== durationMs) {
            throw new Error(`Journal mismatch at ${idx}: expected ${entry.type}, got Sleep(${durationMs})`)
          }
          return
        }
        if (this.cancelAt === 'sleep') throw new restate.CancelledError()
        this.sleeps.push(durationMs)
        this.journal.push({ type: 'Sleep', durationMs })
        if (this.crashAt?.(idx, `sleep:${idx}`)) throw new SimulatedCrashError('sleep')
      },
    }

    return getRunHandler(this.workflow)(ctx as unknown as restate.WorkflowContext, input)
  }

  async runUntilComplete(key: string, input: unknown): Promise<AgentRunExecutionResult> {
    for (let restarts = 0; restarts < 10; restarts += 1) {
      try {
        return await this.runOnce(key, input)
      } catch (error) {
        if (!(error instanceof SimulatedCrashError)) throw error
      }
    }
    throw new Error('Exceeded simulated restart limit')
  }
}

const fetchDiscovery = async (workflow: ReturnType<typeof createAgentRunExecution>) => {
  const server = createServer(restate.createEndpointHandler({ services: [workflow] }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('Failed to bind local HTTP/2 server')
  }
  const client = connect(`http://127.0.0.1:${address.port}`)
  try {
    const get = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
        const stream = client.request({ ':path': path, ':method': 'GET', ...headers })
        let status = 0
        const chunks: Buffer[] = []
        stream.on('response', (h) => {
          status = Number(h[':status'] ?? 0)
        })
        stream.on('data', (chunk: Buffer) => chunks.push(chunk))
        stream.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }))
        stream.on('error', reject)
        stream.end()
      })
    const health = await get('/health')
    const discover = await get('/discover', { accept: 'application/vnd.restate.endpointmanifest.v4+json' })
    return {
      health,
      discoverStatus: discover.status,
      manifest: JSON.parse(discover.body) as {
        readonly services: Array<{
          readonly name: string
          readonly ty: string
          readonly enableLazyState?: boolean
          readonly handlers: Array<{ readonly name: string; readonly ty: string }>
        }>
      },
    }
  } finally {
    client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('AgentRunExecution workflow', () => {
  it('registers AgentRunExecution with a single run workflow handler and disabled lazy state', async () => {
    const workflow = createAgentRunExecution(async () => ({ outcome: 'completed', phase: 'Succeeded' }))
    const { health, discoverStatus, manifest } = await fetchDiscovery(workflow)

    expect(health).toEqual({ status: 200, body: 'OK' })
    expect(discoverStatus).toBe(200)
    expect(manifest.services).toHaveLength(1)
    expect(manifest.services[0]).toMatchObject({
      name: AGENT_RUN_EXECUTION_WORKFLOW_NAME,
      ty: 'WORKFLOW',
      enableLazyState: false,
      handlers: [{ name: 'run', ty: 'WORKFLOW' }],
    })
  })

  it('validates strict {namespace,name,uid} input and UID workflow key before any side effect', async () => {
    const reconcile = vi.fn(
      async (): Promise<AgentRunReconcileResult> => ({ outcome: 'completed', phase: 'Succeeded' }),
    )
    const workflow = createAgentRunExecution(reconcile)

    const invalidCases: Array<{ readonly key: string; readonly input: unknown }> = [
      { key: '', input: VALID_RUN },
      { key: '22222222-2222-4222-8222-222222222222', input: VALID_RUN },
      { key: VALID_RUN.uid, input: null },
      { key: VALID_RUN.uid, input: { namespace: 'AGENTS', name: 'run-1', uid: VALID_RUN.uid } },
      { key: VALID_RUN.uid, input: { namespace: 'agents', name: 'Bad_Name', uid: VALID_RUN.uid } },
      { key: VALID_RUN.uid, input: { namespace: 'agents', name: 'run-1' } },
      { key: VALID_RUN.uid, input: { ...VALID_RUN, prompt: 'secret', token: 'sk-1', logs: 'stdout' } },
    ]

    for (const testCase of invalidCases) {
      const harness = new ReplayHarness(workflow)
      const err = await harness.runOnce(testCase.key, testCase.input).catch((cause: unknown) => cause)
      expect(err).toBeInstanceOf(restate.TerminalError)
      expect((err as restate.TerminalError).code).toBe(400)
      expect(harness.journal).toEqual([])
      expect(harness.sleeps).toEqual([])
    }
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('bounds durable sleeps to 1-300s, passes only validated input, and returns completed or stopped outcomes', async () => {
    const delays = [0, 250, 15_000, 999_999]
    let calls = 0
    const reconcile = vi.fn(async (input: AgentRunExecutionInput): Promise<AgentRunReconcileResult> => {
      expect(input).toEqual(VALID_RUN)
      const delayMs = delays[calls++]
      return delayMs === undefined ? { outcome: 'completed', phase: 'Succeeded' } : { outcome: 'wait', delayMs }
    })

    const harness = new ReplayHarness(createAgentRunExecution(reconcile))
    expect(await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)).toEqual({
      outcome: 'completed',
      phase: 'Succeeded',
    })
    expect(harness.sleeps).toEqual([1_000, 1_000, 15_000, 300_000])
    expect(reconcile).toHaveBeenCalledTimes(5)

    for (const expected of [
      { outcome: 'completed', phase: 'Failed' },
      { outcome: 'completed', phase: 'Cancelled' },
      { outcome: 'stopped', reason: 'superseded' },
      { outcome: 'stopped', reason: 'identity_lost' },
    ] as const) {
      const fn = vi.fn(async (): Promise<AgentRunReconcileResult> => expected)
      const h = new ReplayHarness(createAgentRunExecution(fn))
      expect(await h.runUntilComplete(VALID_RUN.uid, VALID_RUN)).toEqual(expected)
      expect(fn).toHaveBeenCalledTimes(1)
      expect(h.sleeps).toEqual([])
    }
  })

  it('rejects invalid or dirty reconciler results terminally before journaling', async () => {
    const badResults: unknown[] = [
      null,
      { outcome: 'unknown' },
      { outcome: 'wait', delayMs: -1 },
      { outcome: 'wait', delayMs: Number.NaN },
      { outcome: 'wait', delayMs: Number.POSITIVE_INFINITY },
      { outcome: 'wait', delayMs: 5_000, prompt: 'do-not-journal' },
      { outcome: 'completed', phase: 'Running' },
      { outcome: 'completed', phase: 'Succeeded', logs: 'pod-logs' },
      { outcome: 'stopped', reason: 'deleted' },
      { outcome: 'stopped', reason: 'superseded', extra: true },
    ]

    for (const bad of badResults) {
      const harness = new ReplayHarness(createAgentRunExecution(async () => bad as AgentRunReconcileResult))
      const err = await harness.runOnce(VALID_RUN.uid, VALID_RUN).catch((cause: unknown) => cause)
      expect(err).toBeInstanceOf(restate.TerminalError)
      expect((err as restate.TerminalError).code).toBe(500)
      expect(harness.journal).toHaveLength(1)
      expect(harness.journal[0]).toMatchObject({
        type: 'Run',
        name: 'reconcile-0',
        error: expect.any(restate.TerminalError),
      })
      expect((err as Error).message).not.toContain('do-not-journal')
      expect((err as Error).message).not.toContain('pod-logs')
    }
  })

  it('replays completed steps from the journal across crashes without repeating job release mutations', async () => {
    let jobReleasedCount = 0
    let stepCalls = 0
    const workflow = createAgentRunExecution(async (): Promise<AgentRunReconcileResult> => {
      stepCalls += 1
      if (stepCalls === 1) {
        jobReleasedCount += 1
        return { outcome: 'wait', delayMs: 10_000 }
      }
      if (stepCalls === 2) return { outcome: 'wait', delayMs: 20_000 }
      return { outcome: 'completed', phase: 'Succeeded' }
    })

    const harness = new ReplayHarness(workflow)
    const crashed = new Set<string>()
    harness.setCrashAt((_idx, phase) => {
      if (
        (phase === 'run-after-commit:reconcile-0' || phase === 'sleep:1' || phase === 'run-after-commit:reconcile-1') &&
        !crashed.has(phase)
      ) {
        crashed.add(phase)
        return true
      }
      return false
    })

    expect(await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)).toEqual({
      outcome: 'completed',
      phase: 'Succeeded',
    })
    expect(crashed.size).toBe(3)
    expect(jobReleasedCount).toBe(1)
    expect(stepCalls).toBe(3)
    expect(harness.sleeps).toEqual([10_000, 20_000])
  })

  it('retries ordinary transient errors with short backoff and propagates explicit TerminalError and CancelledError', async () => {
    let attempts = 0
    const harness = new ReplayHarness(
      createAgentRunExecution(async (): Promise<AgentRunReconcileResult> => {
        attempts += 1
        if (attempts < 3) throw new Error('transient kube 503')
        return { outcome: 'completed', phase: 'Succeeded' }
      }),
    )

    expect(await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)).toEqual({
      outcome: 'completed',
      phase: 'Succeeded',
    })
    expect(attempts).toBe(3)
    expect(harness.journal).toHaveLength(1)
    expect(harness.runOptions[0]).toEqual({
      initialRetryInterval: 500,
      maxRetryInterval: 5_000,
      retryIntervalFactor: 2,
    })

    const terminalReconcile = vi.fn(async (): Promise<AgentRunReconcileResult> => {
      throw new restate.TerminalError('immutable spec mismatch', { errorCode: 409 })
    })
    const hTerm = new ReplayHarness(createAgentRunExecution(terminalReconcile))
    const termErr = await hTerm.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)
    expect(termErr).toBeInstanceOf(restate.TerminalError)
    expect((termErr as restate.TerminalError).code).toBe(409)
    expect(terminalReconcile).toHaveBeenCalledTimes(1)

    const cancelDuringSleepReconcile = vi.fn(
      async (): Promise<AgentRunReconcileResult> => ({ outcome: 'wait', delayMs: 30_000 }),
    )
    const hCancelSleep = new ReplayHarness(createAgentRunExecution(cancelDuringSleepReconcile))
    hCancelSleep.setCancelAt('sleep')
    expect(await hCancelSleep.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)).toBeInstanceOf(
      restate.CancelledError,
    )
    expect(cancelDuringSleepReconcile).toHaveBeenCalledTimes(1)

    const hCancelRun = new ReplayHarness(
      createAgentRunExecution(async () => ({ outcome: 'completed', phase: 'Succeeded' })),
    )
    hCancelRun.setCancelAt('run')
    expect(await hCancelRun.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)).toBeInstanceOf(
      restate.CancelledError,
    )
  })

  it('stays provider-neutral and compact (<= 100 runtime lines combined)', () => {
    const contractSource = readFileSync(fileURLToPath(new URL('./contract.ts', import.meta.url)), 'utf8')
    const workflowSource = readFileSync(fileURLToPath(new URL('./workflow.ts', import.meta.url)), 'utf8')
    const combinedLines = contractSource.trimEnd().split('\n').length + workflowSource.trimEnd().split('\n').length

    expect(combinedLines).toBeLessThanOrEqual(100)
    for (const forbidden of [
      /\bcodex\b/i,
      /\bclaude\b/i,
      /\bgemini\b/i,
      /\bopenai\b/i,
      /\banthropic\b/i,
      /\btemporal\b/i,
    ]) {
      expect(`${contractSource}\n${workflowSource}`).not.toMatch(forbidden)
    }
  })
})
