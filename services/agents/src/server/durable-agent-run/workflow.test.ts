import { readFileSync } from 'node:fs'
import { createServer, connect } from 'node:http2'
import { fileURLToPath } from 'node:url'

import * as restate from '@restatedev/restate-sdk'
import { describe, expect, it, vi } from 'vitest'

import {
  AGENT_RUN_EXECUTION_WORKFLOW_NAME,
  AgentRunAmbiguousStartError,
  AgentRunContractValidationError,
  AgentRunTerminalError,
  agentRunLaunchIdempotencyKey,
  agentRunReconcileStepKey,
  agentRunWakePromiseName,
  type AgentRunExecutionInput,
  type AgentRunExecutionResult,
  type AgentRunReconcileOperation,
  type AgentRunReconcileResult,
  type AgentRunWakeSignalResult,
} from './contract'
import { FINISHED_WAIT_EPOCH, WAIT_EPOCH_STATE_KEY, createAgentRunExecution } from './workflow'

const VALID_RUN: AgentRunExecutionInput = {
  namespace: 'agents',
  name: 'run-alpha-1',
  uid: '11111111-1111-4111-8111-111111111111',
}

type WorkflowHandlers = {
  readonly run: (ctx: restate.WorkflowContext, input: unknown) => Promise<AgentRunExecutionResult>
  readonly wake: (ctx: restate.WorkflowSharedContext, input?: unknown) => Promise<AgentRunWakeSignalResult>
}

const extractHandlers = (workflow: ReturnType<typeof createAgentRunExecution>): WorkflowHandlers =>
  (workflow as unknown as { readonly workflow: WorkflowHandlers }).workflow

class JournalMismatchError extends Error {
  constructor(index: number, expected: string, actual: string) {
    super(`Journal mismatch at entry ${index}: expected ${expected}, got ${actual}`)
    this.name = 'JournalMismatchError'
  }
}

class SimulatedCrashError extends Error {
  constructor(message = 'Simulated worker crash before completion') {
    super(message)
    this.name = 'SimulatedCrashError'
  }
}

type JournalEntry =
  | { readonly type: 'SetState'; readonly key: string; readonly bytes: Uint8Array }
  | { readonly type: 'PeekPromise'; readonly name: string; readonly bytes: Uint8Array | null }
  | {
      readonly type: 'Run'
      readonly name: string
      readonly status: 'ok' | 'terminal'
      readonly bytes?: Uint8Array
      readonly error?: restate.TerminalError
    }
  | { readonly type: 'GetPromise'; readonly name: string }
  | { readonly type: 'Sleep'; readonly name: string; readonly durationMs: number }

interface ReplayRaceDecision {
  readonly step: number
  readonly winner: 'signal' | 'timer'
  readonly cancel?: boolean
  readonly onBeforeRace?: () => Promise<void> | void
  readonly onAfterRace?: () => Promise<void> | void
}

/**
 * Deterministic Restate Workflow journal + replay simulator faithful to @restatedev/restate-sdk 1.16.5:
 * - Enforces strict journal ordering on replay (throws JournalMismatchError on divergence).
 * - Buffers SetState locally until a server-ordered command (PeekPromise/GetPromise/Sleep/end) flushes it,
 *   mirroring real Restate SDK behavior where ctx.run starts before SetState is server-ACKed.
 * - Round-trips every state, run result, and promise payload through the handler's actual Serde.
 * - Supports mid-execution crashes, transient ctx.run retries with recorded retry policy, concurrent
 *   shared `wake()` calls against server-committed state, late wake resolutions on old epochs (which
 *   populate BOTH GetPromise and Sleep in StartMessage on replay), and CancelledError injection.
 */
class RestateWorkflowReplayHarness {
  readonly journal: JournalEntry[] = []
  readonly committedState = new Map<string, Uint8Array>()
  readonly promises = new Map<string, { resolved: boolean; bytes?: Uint8Array }>()
  readonly sleeps: Array<{ readonly name: string; readonly durationMs: number }> = []
  readonly runAttempts: Array<{
    readonly name: string
    readonly attempt: number
    readonly options: restate.RunOptions<unknown> | undefined
    readonly retryAfterMs?: number
  }> = []
  readonly serializedJournalChunks: Uint8Array[] = []

  private replayBothReadyOnRace = false
  private crashTrigger: ((entryIndex: number, phase: string) => boolean) | null = null
  private cancelAt: { readonly kind: 'peek' | 'run' | 'race'; readonly name?: string } | null = null
  private onBeforeRunAction: ((name: string, attempt: number) => Promise<void> | void) | null = null
  private onDuringRunAction: ((name: string, attempt: number) => Promise<void> | void) | null = null
  private onSleepStart: ((name: string, durationMs: number) => Promise<void> | void) | null = null
  private raceHandlers = new Map<number, ReplayRaceDecision>()

  constructor(private readonly workflow: ReturnType<typeof createAgentRunExecution>) {}

  setOnSleepStart(hook: ((name: string, durationMs: number) => Promise<void> | void) | null): void {
    this.onSleepStart = hook
  }

  setReplayBothReadyOnRace(enabled: boolean): void {
    this.replayBothReadyOnRace = enabled
  }

  setCrashTrigger(trigger: ((entryIndex: number, phase: string) => boolean) | null): void {
    this.crashTrigger = trigger
  }

  setCancelAt(target: { readonly kind: 'peek' | 'run' | 'race'; readonly name?: string } | null): void {
    this.cancelAt = target
  }

  setRunHooks(hooks: {
    readonly onBeforeRunAction?: (name: string, attempt: number) => Promise<void> | void
    readonly onDuringRunAction?: (name: string, attempt: number) => Promise<void> | void
  }): void {
    this.onBeforeRunAction = hooks.onBeforeRunAction ?? null
    this.onDuringRunAction = hooks.onDuringRunAction ?? null
  }

  setRaceDecision(decision: ReplayRaceDecision): void {
    this.raceHandlers.set(decision.step, decision)
  }

  async wake(
    key: string,
    input?: unknown,
    options?: { readonly forceConcurrentResolveConflict?: boolean },
  ): Promise<AgentRunWakeSignalResult> {
    const controller = new AbortController()
    let injectedConflict = options?.forceConcurrentResolveConflict === true

    const sharedCtx = {
      key,
      request: () => ({ id: 'inv_wake_1', attemptCompletedSignal: controller.signal }),
      get: async <T>(name: string, serde?: restate.Serde<T>): Promise<T | null> => {
        const bytes = this.committedState.get(name)
        if (bytes === undefined) return null
        return serde ? serde.deserialize(bytes) : (JSON.parse(new TextDecoder().decode(bytes)) as T)
      },
      promise: <T>(name: string, serde?: restate.Serde<T>) => ({
        peek: async (): Promise<T | undefined> => {
          const entry = this.promises.get(name)
          if (!entry?.resolved || entry.bytes === undefined) return undefined
          return serde ? serde.deserialize(entry.bytes) : (JSON.parse(new TextDecoder().decode(entry.bytes)) as T)
        },
        resolve: async (value?: T): Promise<void> => {
          if (this.cancelAt?.kind === 'run' && this.cancelAt.name === 'wake-resolve') {
            throw new restate.CancelledError()
          }
          if (injectedConflict) {
            injectedConflict = false
            this.promises.set(name, {
              resolved: true,
              bytes: serde ? serde.serialize(value as T) : new TextEncoder().encode(JSON.stringify(value)),
            })
            throw new restate.TerminalError(`Promise ${name} already completed`, { errorCode: 409 })
          }
          const existing = this.promises.get(name)
          if (existing?.resolved) {
            throw new restate.TerminalError(`Promise ${name} already completed`, { errorCode: 409 })
          }
          const bytes = serde ? serde.serialize(value as T) : new TextEncoder().encode(JSON.stringify(value))
          this.serializedJournalChunks.push(bytes)
          this.promises.set(name, { resolved: true, bytes })
        },
        reject: async () => {
          throw new Error('Unexpected promise.reject in wake')
        },
        get: () => {
          throw new Error('Unexpected promise.get in wake')
        },
      }),
    }

    return extractHandlers(this.workflow).wake(sharedCtx as unknown as restate.WorkflowSharedContext, input)
  }

  async runOnce(
    key: string,
    input: unknown,
    options?: { readonly abortController?: AbortController },
  ): Promise<AgentRunExecutionResult> {
    let cursor = 0
    const bufferedState = new Map<string, Uint8Array>()
    const abortController = options?.abortController ?? new AbortController()
    let pendingGetPromise: { readonly name: string; readonly serde?: restate.Serde<unknown> } | null = null

    const flushPendingState = () => {
      for (const [k, v] of bufferedState) {
        this.committedState.set(k, v)
      }
      bufferedState.clear()
    }

    const assertOrAppend = <T extends JournalEntry>(
      entry: T,
      describeEntry: (e: JournalEntry) => string,
    ): { readonly replayed: boolean; readonly existing?: JournalEntry } => {
      const idx = cursor
      cursor += 1
      if (idx < this.journal.length) {
        const existing = this.journal[idx]!
        if (describeEntry(existing) !== describeEntry(entry)) {
          throw new JournalMismatchError(idx, describeEntry(existing), describeEntry(entry))
        }
        return { replayed: true, existing }
      }
      this.journal.push(entry)
      return { replayed: false }
    }

    const describe = (e: JournalEntry): string => {
      switch (e.type) {
        case 'SetState':
          return `SetState(${e.key}=${new TextDecoder().decode(e.bytes)})`
        case 'PeekPromise':
          return `PeekPromise(${e.name})`
        case 'Run':
          return `Run(${e.name})`
        case 'GetPromise':
          return `GetPromise(${e.name})`
        case 'Sleep':
          return `Sleep(${e.name}:${e.durationMs})`
      }
    }

    const ctx = {
      key,
      request: () => ({ id: `inv_run_${key}`, attemptCompletedSignal: abortController.signal }),
      get: async <T>(name: string, serde?: restate.Serde<T>): Promise<T | null> => {
        const bytes = bufferedState.get(name) ?? this.committedState.get(name)
        if (bytes === undefined) return null
        return serde ? serde.deserialize(bytes) : (JSON.parse(new TextDecoder().decode(bytes)) as T)
      },
      set: <T>(name: string, value: T, serde?: restate.Serde<T>): void => {
        const bytes = serde ? serde.serialize(value) : new TextEncoder().encode(JSON.stringify(value))
        this.serializedJournalChunks.push(bytes)
        const { replayed } = assertOrAppend({ type: 'SetState', key: name, bytes }, describe)
        if (!replayed) {
          // Mirror real Restate SDK: SetState stays buffered locally until a server-ordered command flushes it.
          bufferedState.set(name, bytes)
        }
      },
      clear: () => {
        throw new Error('Unexpected ctx.clear')
      },
      run: async <T>(name: string, action: () => Promise<T>, runOptions?: restate.RunOptions<T>): Promise<T> => {
        const idx = cursor
        cursor += 1
        if (idx < this.journal.length) {
          const existing = this.journal[idx]!
          if (existing.type !== 'Run' || existing.name !== name) {
            throw new JournalMismatchError(idx, describe(existing), `Run(${name})`)
          }
          if (existing.status === 'terminal') {
            throw existing.error!
          }
          return runOptions?.serde
            ? runOptions.serde.deserialize(existing.bytes!)
            : (JSON.parse(new TextDecoder().decode(existing.bytes!)) as T)
        }

        // Notice: bufferedState is intentionally NOT flushed before ctx.run starts, matching Restate SDK!
        if (this.cancelAt?.kind === 'run' && (this.cancelAt.name === undefined || this.cancelAt.name === name)) {
          throw new restate.CancelledError()
        }

        const maxAttempts = runOptions?.maxRetryAttempts ?? 10
        let attempt = 0
        while (true) {
          attempt += 1
          await this.onBeforeRunAction?.(name, attempt)
          try {
            const actionPromise = action()
            await this.onDuringRunAction?.(name, attempt)
            const result = await actionPromise

            if (this.crashTrigger?.(idx, `run-before-commit:${name}`)) {
              throw new SimulatedCrashError(`Crash before committing ${name}`)
            }

            const bytes = runOptions?.serde
              ? runOptions.serde.serialize(result)
              : new TextEncoder().encode(JSON.stringify(result))
            this.serializedJournalChunks.push(bytes)
            this.runAttempts.push({ name, attempt, options: runOptions as restate.RunOptions<unknown> })
            this.journal.push({ type: 'Run', name, status: 'ok', bytes })

            if (this.crashTrigger?.(idx, `run-after-commit:${name}`)) {
              throw new SimulatedCrashError(`Crash after committing ${name}`)
            }

            return runOptions?.serde
              ? runOptions.serde.deserialize(bytes)
              : (JSON.parse(new TextDecoder().decode(bytes)) as T)
          } catch (error) {
            if (error instanceof SimulatedCrashError) {
              throw error
            }
            if (error instanceof restate.TerminalError) {
              this.runAttempts.push({ name, attempt, options: runOptions as restate.RunOptions<unknown> })
              this.journal.push({ type: 'Run', name, status: 'terminal', error })
              throw error
            }
            const retryAfterMs =
              error instanceof restate.RetryableError && typeof error.retryAfter === 'number'
                ? error.retryAfter
                : undefined
            this.runAttempts.push({
              name,
              attempt,
              options: runOptions as restate.RunOptions<unknown>,
              ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            })
            if (attempt >= maxAttempts) {
              const exhausted = new restate.TerminalError(error instanceof Error ? error.message : String(error), {
                errorCode: 500,
              })
              this.journal.push({ type: 'Run', name, status: 'terminal', error: exhausted })
              throw exhausted
            }
          }
        }
      },
      promise: <T>(name: string, serde?: restate.Serde<T>) => ({
        peek: async (): Promise<T | undefined> => {
          // Server-ordered command: commits all buffered SetState entries before reading promise.
          flushPendingState()
          if (this.cancelAt?.kind === 'peek' && (this.cancelAt.name === undefined || this.cancelAt.name === name)) {
            throw new restate.CancelledError()
          }
          const idx = cursor
          cursor += 1
          if (idx < this.journal.length) {
            const existing = this.journal[idx]!
            if (existing.type !== 'PeekPromise' || existing.name !== name) {
              throw new JournalMismatchError(idx, describe(existing), `PeekPromise(${name})`)
            }
            if (existing.bytes === null) return undefined
            return serde
              ? serde.deserialize(existing.bytes)
              : (JSON.parse(new TextDecoder().decode(existing.bytes)) as T)
          }
          const entry = this.promises.get(name)
          const bytes = entry?.resolved && entry.bytes !== undefined ? entry.bytes : null
          this.journal.push({ type: 'PeekPromise', name, bytes })
          if (bytes === null) return undefined
          return serde ? serde.deserialize(bytes) : (JSON.parse(new TextDecoder().decode(bytes)) as T)
        },
        resolve: async () => {
          throw new Error('Unexpected promise.resolve in run')
        },
        reject: async () => {
          throw new Error('Unexpected promise.reject in run')
        },
        get: (): restate.RestatePromise<T> => {
          flushPendingState()
          assertOrAppend({ type: 'GetPromise', name }, describe)
          pendingGetPromise = { name, serde: serde as restate.Serde<unknown> | undefined }
          // Will be resolved/raced in coordination with the immediately following ctx.sleep
          return new Promise<T>((resolve, reject) => {
            queueMicrotask(async () => {
              try {
                const match = /^wake:(\d+)$/.exec(name)
                const step = match ? Number(match[1]) : -1
                const decision = this.raceHandlers.get(step)
                const entry = this.promises.get(name)

                // On replay when BOTH GetPromise and Sleep have completed in StartMessage,
                // promise at index 0 resolves immediately!
                if (this.replayBothReadyOnRace && entry?.resolved && entry.bytes !== undefined) {
                  resolve(
                    serde ? serde.deserialize(entry.bytes) : (JSON.parse(new TextDecoder().decode(entry.bytes)) as T),
                  )
                  return
                }
                if (this.cancelAt?.kind === 'race') {
                  reject(new restate.CancelledError())
                  return
                }
                if (decision?.cancel) {
                  reject(new restate.CancelledError())
                  return
                }
                if (entry?.resolved && entry.bytes !== undefined) {
                  resolve(
                    serde ? serde.deserialize(entry.bytes) : (JSON.parse(new TextDecoder().decode(entry.bytes)) as T),
                  )
                  return
                }
                if (decision?.winner === 'signal') {
                  await decision.onBeforeRace?.()
                  const updated = this.promises.get(name)
                  if (updated?.resolved && updated.bytes !== undefined) {
                    resolve(
                      serde
                        ? serde.deserialize(updated.bytes)
                        : (JSON.parse(new TextDecoder().decode(updated.bytes)) as T),
                    )
                  }
                }
              } catch (err) {
                reject(err)
              }
            })
          }) as unknown as restate.RestatePromise<T>
        },
      }),
      sleep: (duration: number, name = 'sleep'): restate.RestatePromise<void> => {
        flushPendingState()
        const { replayed } = assertOrAppend({ type: 'Sleep', name, durationMs: duration }, describe)
        if (!replayed) {
          this.sleeps.push({ name, durationMs: duration })
        }
        const pairedWake = pendingGetPromise
        pendingGetPromise = null

        return new Promise<void>((resolve, reject) => {
          queueMicrotask(async () => {
            try {
              if (this.cancelAt?.kind === 'race') {
                reject(new restate.CancelledError())
                return
              }
              const match = /^wait:(\d+)$/.exec(name)
              const step = match ? Number(match[1]) : -1
              const decision = this.raceHandlers.get(step)
              if (decision?.cancel) {
                reject(new restate.CancelledError())
                return
              }
              if (pairedWake && this.promises.get(pairedWake.name)?.resolved) {
                if (this.replayBothReadyOnRace) {
                  // Sleep also ready on replay, after wake at index 0.
                  resolve()
                }
                return
              }
              if (pairedWake && decision?.winner === 'signal') {
                return
              }
              if (!replayed) {
                await decision?.onBeforeRace?.()
                await this.onSleepStart?.(name, duration)
              }
              if (this.crashTrigger?.(cursor - 1, `sleep:${name}`)) {
                reject(new SimulatedCrashError(`Crash during ${name}`))
                return
              }
              resolve()
              if (!replayed) {
                await decision?.onAfterRace?.()
              }
            } catch (err) {
              reject(err)
            }
          })
        }) as unknown as restate.RestatePromise<void>
      },
    }

    try {
      const output = await extractHandlers(this.workflow).run(ctx as unknown as restate.WorkflowContext, input)
      flushPendingState()
      return output
    } catch (error) {
      if (error instanceof restate.TerminalError) {
        flushPendingState()
      }
      throw error
    }
  }

  async runUntilComplete(key: string, input: unknown, maxRestarts = 10): Promise<AgentRunExecutionResult> {
    let restarts = 0
    while (true) {
      try {
        return await this.runOnce(key, input)
      } catch (error) {
        if (error instanceof SimulatedCrashError && restarts < maxRestarts) {
          restarts += 1
          continue
        }
        throw error
      }
    }
  }
}

const fetchDiscoveryManifest = async (workflow: ReturnType<typeof createAgentRunExecution>) => {
  const server = createServer(restate.createEndpointHandler({ services: [workflow] }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('Failed to bind ephemeral HTTP/2 server')
  }
  const client = connect(`http://127.0.0.1:${address.port}`)
  try {
    const request = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
        const stream = client.request({ ':path': path, ':method': 'GET', ...headers })
        let status = 0
        const chunks: Buffer[] = []
        stream.on('response', (responseHeaders) => {
          status = Number(responseHeaders[':status'] ?? 0)
        })
        stream.on('data', (chunk: Buffer) => chunks.push(chunk))
        stream.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }))
        stream.on('error', reject)
        stream.end()
      })

    const health = await request('/health')
    const discover = await request('/discover', { accept: 'application/vnd.restate.endpointmanifest.v4+json' })
    return {
      health,
      discoverStatus: discover.status,
      manifest: JSON.parse(discover.body) as {
        readonly services: Array<{
          readonly name: string
          readonly ty: string
          readonly enableLazyState?: boolean
          readonly inactivityTimeout?: number
          readonly abortTimeout?: number
          readonly retryPolicyInitialInterval?: number
          readonly retryPolicyMaxInterval?: number
          readonly retryPolicyExponentiationFactor?: number
          readonly handlers: Array<{
            readonly name: string
            readonly ty: string
            readonly enableLazyState?: boolean
            readonly workflowCompletionRetention?: number
            readonly input?: {
              readonly contentType?: string
              readonly jsonSchema?: Record<string, unknown>
            }
            readonly output?: {
              readonly contentType?: string
              readonly jsonSchema?: Record<string, unknown>
            }
          }>
        }>
      },
    }
  } finally {
    client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('AgentRunExecution real Restate SDK discovery and contract', () => {
  it('registers AgentRunExecution via real Restate SDK endpoint with strict schemas, disabled lazy state, and body-optional wake', async () => {
    const workflow = createAgentRunExecution({
      reconcile: async () => ({ outcome: 'completed', phase: 'Succeeded' }),
    })

    const { health, discoverStatus, manifest } = await fetchDiscoveryManifest(workflow)
    expect(health).toEqual({ status: 200, body: 'OK' })
    expect(discoverStatus).toBe(200)
    expect(manifest.services).toHaveLength(1)

    const service = manifest.services[0]!
    expect(service.name).toBe(AGENT_RUN_EXECUTION_WORKFLOW_NAME)
    expect(service.ty).toBe('WORKFLOW')
    expect(service.enableLazyState).toBe(false)
    expect(service.inactivityTimeout).toBe(120_000)
    expect(service.abortTimeout).toBe(15_000)
    expect(service.retryPolicyInitialInterval).toBe(500)
    expect(service.retryPolicyMaxInterval).toBe(15_000)
    expect(service.retryPolicyExponentiationFactor).toBe(2)

    const workflowHandlers = service.handlers.filter((h) => h.ty === 'WORKFLOW')
    const sharedHandlers = service.handlers.filter((h) => h.ty === 'SHARED')
    expect(workflowHandlers.map((h) => h.name)).toEqual(['run'])
    expect(sharedHandlers.map((h) => h.name)).toEqual(['wake'])

    const runHandler = workflowHandlers[0]!
    expect(runHandler.enableLazyState).toBe(false)
    expect(runHandler.workflowCompletionRetention).toBe(24 * 60 * 60_000)
    expect(runHandler.input?.jsonSchema).toMatchObject({
      type: 'object',
      required: ['namespace', 'name', 'uid'],
      additionalProperties: false,
    })

    const wakeHandler = sharedHandlers[0]!
    expect(wakeHandler.enableLazyState).toBe(false)
    // Body-less POST /AgentRunExecution/{uid}/wake/send must not be rejected with HTTP 415 by Restate ingress.
    expect(wakeHandler.input?.contentType).toBe('*/*')
    expect(wakeHandler.input?.jsonSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
    })
  })

  it('rejects invalid factory configuration synchronously', () => {
    expect(() => createAgentRunExecution({ reconcile: null as unknown as AgentRunReconcileOperation })).toThrow(
      AgentRunContractValidationError,
    )
    expect(() =>
      createAgentRunExecution({
        reconcile: async () => ({ outcome: 'completed', phase: 'Succeeded' }),
        options: { minWaitDelayMs: 0 },
      }),
    ).toThrow(AgentRunContractValidationError)
    expect(() =>
      createAgentRunExecution({
        reconcile: async () => ({ outcome: 'completed', phase: 'Succeeded' }),
        options: { minWaitDelayMs: 10_000, maxWaitDelayMs: 5_000 },
      }),
    ).toThrow(AgentRunContractValidationError)
    expect(() =>
      createAgentRunExecution({
        reconcile: async () => ({ outcome: 'completed', phase: 'Succeeded' }),
        options: { maxReconcileSteps: 0 },
      }),
    ).toThrow(AgentRunContractValidationError)
  })
})

describe('AgentRunExecution identity, key validation, and minimal journal safety', () => {
  it('validates workflow key and exact {namespace,name,uid} input before any side effect, state write, or timer', async () => {
    const reconcile = vi.fn(
      async (): Promise<AgentRunReconcileResult> => ({ outcome: 'completed', phase: 'Succeeded' }),
    )
    const workflow = createAgentRunExecution({ reconcile })

    const invalidCases: Array<{ readonly key: string; readonly input: unknown; readonly label: string }> = [
      { key: '', input: VALID_RUN, label: 'empty workflow key' },
      { key: '../bad/key', input: VALID_RUN, label: 'path traversal workflow key' },
      { key: '22222222-2222-4222-8222-222222222222', input: VALID_RUN, label: 'key mismatch' },
      { key: VALID_RUN.uid, input: null, label: 'null input' },
      { key: VALID_RUN.uid, input: [VALID_RUN], label: 'array input' },
      {
        key: VALID_RUN.uid,
        input: { namespace: 'AGENTS', name: 'run-1', uid: VALID_RUN.uid },
        label: 'uppercase namespace',
      },
      {
        key: VALID_RUN.uid,
        input: { namespace: 'agents', name: 'Bad_Name', uid: VALID_RUN.uid },
        label: 'invalid K8s name',
      },
      { key: VALID_RUN.uid, input: { namespace: 'agents', name: 'run-1' }, label: 'missing uid' },
      {
        key: VALID_RUN.uid,
        input: { ...VALID_RUN, prompt: 'steal secrets', credentials: 'sk-live', logs: 'stdout', model: 'x' },
        label: 'arbitrary payload fields',
      },
    ]

    for (const testCase of invalidCases) {
      const harness = new RestateWorkflowReplayHarness(workflow)
      const err = await harness.runOnce(testCase.key, testCase.input).catch((cause: unknown) => cause)
      expect(err, testCase.label).toBeInstanceOf(restate.TerminalError)
      expect((err as restate.TerminalError).code, testCase.label).toBe(400)
      expect(harness.journal, testCase.label).toEqual([])
      expect(harness.committedState.size, testCase.label).toBe(0)
      expect(harness.sleeps, testCase.label).toEqual([])
    }
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('rejects dirty or invalid reconciler outputs terminally before writing them into the Restate journal', async () => {
    const dirtyOutputs: unknown[] = [
      null,
      { outcome: 'unknown' },
      { outcome: 'wait', delayMs: -1 },
      { outcome: 'wait', delayMs: Number.NaN },
      { outcome: 'wait', delayMs: Number.POSITIVE_INFINITY },
      { outcome: 'wait', delayMs: 5_000, prompt: 'do not journal this' },
      { outcome: 'wait', delayMs: 5_000, reason: 'freeform log line with spaces and secret=abc' },
      { outcome: 'completed', phase: 'Running' },
      { outcome: 'completed', phase: 'Succeeded', logs: 'raw pod logs', token: 'secret-token' },
      { outcome: 'stopped', reason: 'deleted_unknown' },
      { outcome: 'stopped', reason: 'superseded', extra: true },
    ]

    for (const dirty of dirtyOutputs) {
      const workflow = createAgentRunExecution({
        reconcile: async () => dirty as AgentRunReconcileResult,
      })
      const harness = new RestateWorkflowReplayHarness(workflow)
      const err = await harness.runOnce(VALID_RUN.uid, VALID_RUN).catch((cause: unknown) => cause)
      expect(err).toBeInstanceOf(restate.TerminalError)
      expect((err as restate.TerminalError).code).toBe(500)
      // Verify no journaled Run entry stored the dirty payload as success.
      const runEntry = harness.journal.find((entry) => entry.type === 'Run')
      expect(runEntry).toMatchObject({ type: 'Run', status: 'terminal' })
      // Verify error message never echoes sensitive values.
      expect((err as Error).message).not.toContain('secret')
      expect((err as Error).message).not.toContain('raw pod logs')
      expect((err as Error).message).not.toContain('do not journal this')
    }
  })

  it('validates wake input strictly and rejects arbitrary payloads or mismatched uid', async () => {
    const workflow = createAgentRunExecution({
      reconcile: async () => ({ outcome: 'completed', phase: 'Succeeded' }),
    })
    const harness = new RestateWorkflowReplayHarness(workflow)

    const badKey = await harness.wake('bad/key').catch((e: unknown) => e)
    expect(badKey).toBeInstanceOf(restate.TerminalError)

    const mismatch = await harness
      .wake(VALID_RUN.uid, { uid: '22222222-2222-4222-8222-222222222222' })
      .catch((e: unknown) => e)
    expect(mismatch).toBeInstanceOf(restate.TerminalError)

    const dirty = await harness
      .wake(VALID_RUN.uid, { uid: VALID_RUN.uid, jobSpec: { env: ['TOKEN=1'] } })
      .catch((e: unknown) => e)
    expect(dirty).toBeInstanceOf(restate.TerminalError)

    expect(harness.promises.size).toBe(0)
  })
})

describe('AgentRunExecution replay safety, wake signals, and adversarial faults', () => {
  it('stays 100% replay-deterministic when a timer won originally and a late wake resolved the old epoch before replay', async () => {
    // Step 0: woken by signal (consecutiveSignalWakes = 1).
    // Step 1: timer wins first (wake:1 still unresolved at post-race PeekPromise) -> advances to step 2
    // WITHOUT signal-debounce sleep.
    // While reconcile:2 is starting, a late wake resolves wake:1 and the worker crashes before reconcile:2 commits.
    // On replay, StartMessage has BOTH wake:1 AND sleep(wait:1) completed!
    // Because the workflow ignores RestatePromise.race's un-journaled return value and reads the journaled
    // post-race PeekPromise, step 1 replays deterministically as 'timer' with ZERO JournalMismatchError.
    let reconcileCalls = 0
    const step2WakeSources: string[] = []
    const workflow = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        reconcileCalls += 1
        if (req.step === 0) return { outcome: 'wait', delayMs: 30_000, reason: 'Running' }
        if (req.step === 1) return { outcome: 'wait', delayMs: 30_000, reason: 'Running' }
        step2WakeSources.push(req.wakeSource)
        return { outcome: 'completed', phase: 'Succeeded', reason: 'Completed' }
      },
      options: { signalDebounceMs: 2_000 },
    })

    const harness = new RestateWorkflowReplayHarness(workflow)
    harness.setRaceDecision({
      step: 0,
      winner: 'signal',
      onBeforeRace: async () => {
        const res = await harness.wake(VALID_RUN.uid)
        expect(res).toEqual({ woken: true, epoch: 0 })
      },
    })
    harness.setRaceDecision({
      step: 1,
      winner: 'timer',
    })

    let lateWakeInjected = false
    harness.setRunHooks({
      onBeforeRunAction: (name) => {
        if (!lateWakeInjected && name === 'reconcile:2') {
          lateWakeInjected = true
          // Late wake resolves wake:1 AFTER step 1's post-race PeekPromise already journaled undefined!
          harness.promises.set(agentRunWakePromiseName(1), {
            resolved: true,
            bytes: new TextEncoder().encode('1'),
          })
        }
      },
    })

    let crashedOnce = false
    harness.setCrashTrigger((_idx, phase) => {
      if (!crashedOnce && phase === 'run-before-commit:reconcile:2') {
        crashedOnce = true
        // On replay after this crash, BOTH wake:1 and sleep(wait:1) are already completed!
        harness.setReplayBothReadyOnRace(true)
        return true
      }
      return false
    })

    const result = await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(result).toEqual({
      outcome: 'completed',
      run: VALID_RUN,
      phase: 'Succeeded',
      steps: 3,
      reason: 'Completed',
    })
    expect(lateWakeInjected).toBe(true)
    expect(crashedOnce).toBe(true)
    // Confirm step 1 truly took the timer path (no signal-debounce sleep) both before and after replay.
    expect(harness.sleeps.filter((s) => s.name.startsWith('signal-debounce:'))).toEqual([])
    expect(step2WakeSources).toEqual(['timer', 'timer'])
    // reconcile:0 and reconcile:1 were replayed from journal; reconcile:2 ran once before crash + once after crash.
    expect(reconcileCalls).toBe(4)
  })

  it('prevents lost wakeups when a job state change arrives while reconcile is still executing', async () => {
    let externalJobPhase: 'Running' | 'Succeeded' = 'Running'
    let wakeResultDuringRun: AgentRunWakeSignalResult | null = null

    const workflow = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        // Observe cluster state BEFORE external job finishes.
        const observed = externalJobPhase
        if (req.step === 0) {
          // While reconcile:0 is still in flight after reading 'Running', the job finishes and controller calls wake().
          externalJobPhase = 'Succeeded'
          wakeResultDuringRun = await harness.wake(VALID_RUN.uid, { uid: VALID_RUN.uid })
        }
        if (observed === 'Succeeded') {
          return { outcome: 'completed', phase: 'Succeeded', reason: 'Completed' }
        }
        return { outcome: 'wait', delayMs: 300_000, reason: 'Running' }
      },
    })

    const harness = new RestateWorkflowReplayHarness(workflow)
    const result = await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)

    // Because SetState(waitEpoch=0) was committed via PeekPromise barrier BEFORE reconcile:0 ran,
    // wake() saw waitEpoch=0 and resolved wake:0 immediately, so step 0 did NOT wait out the 5-minute timer!
    expect(wakeResultDuringRun).toEqual({ woken: true, epoch: 0 })
    expect(result).toEqual({
      outcome: 'completed',
      run: VALID_RUN,
      phase: 'Succeeded',
      steps: 2,
      reason: 'Completed',
    })
  })

  it('replays completed steps from journal after mid-execution crashes without re-executing side effects', async () => {
    const executedSteps: number[] = []
    const workflow = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        executedSteps.push(req.step)
        if (req.step === 0) return { outcome: 'wait', delayMs: 10_000, reason: 'Pending' }
        if (req.step === 1) return { outcome: 'wait', delayMs: 20_000, reason: 'Running' }
        return { outcome: 'completed', phase: 'Succeeded' }
      },
    })

    const harness = new RestateWorkflowReplayHarness(workflow)
    const crashedPhases = new Set<string>()
    harness.setCrashTrigger((_idx, phase) => {
      if (
        (phase === 'run-after-commit:reconcile:0' ||
          phase === 'sleep:wait:0' ||
          phase === 'run-after-commit:reconcile:1') &&
        !crashedPhases.has(phase)
      ) {
        crashedPhases.add(phase)
        return true
      }
      return false
    })

    const result = await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(result).toEqual({ outcome: 'completed', run: VALID_RUN, phase: 'Succeeded', steps: 3 })
    expect(crashedPhases.size).toBe(3)
    // Each logical reconcile step executed EXACTLY ONCE across 3 full crashes & replays!
    expect(executedSteps).toEqual([0, 1, 2])
  })

  it('retries transient reconcile errors safely with stable idempotency keys and clamps RetryableError hot-loop delays', async () => {
    const seenKeys: Array<{ readonly step: number; readonly idempotencyKey: string; readonly stepKey: string }> = []
    let step0Attempts = 0
    let step1Attempts = 0

    const workflow = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        seenKeys.push({ step: req.step, idempotencyKey: req.idempotencyKey, stepKey: req.stepKey })
        if (req.step === 0) {
          step0Attempts += 1
          if (step0Attempts < 3) {
            throw new Error('transient kube api 503')
          }
          return { outcome: 'wait', delayMs: 15_000, reason: 'Running' }
        }
        step1Attempts += 1
        if (step1Attempts === 1) {
          // Adversarial RetryableError attempting a 0ms hot retry loop.
          throw new restate.RetryableError('rate limited', { retryAfter: 0 })
        }
        return { outcome: 'completed', phase: 'Succeeded' }
      },
      options: {
        reconcileRetryPolicy: {
          initialRetryIntervalMs: 750,
          maxRetryIntervalMs: 12_000,
          retryIntervalFactor: 2,
        },
      },
    })

    const harness = new RestateWorkflowReplayHarness(workflow)
    const result = await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)

    expect(result).toEqual({ outcome: 'completed', run: VALID_RUN, phase: 'Succeeded', steps: 2 })
    expect(step0Attempts).toBe(3)
    expect(step1Attempts).toBe(2)

    // Identical deterministic idempotency keys across transient retries.
    const expectedLaunchKey = agentRunLaunchIdempotencyKey(VALID_RUN.uid)
    expect(seenKeys.slice(0, 3)).toEqual([
      { step: 0, idempotencyKey: expectedLaunchKey, stepKey: agentRunReconcileStepKey(VALID_RUN.uid, 0) },
      { step: 0, idempotencyKey: expectedLaunchKey, stepKey: agentRunReconcileStepKey(VALID_RUN.uid, 0) },
      { step: 0, idempotencyKey: expectedLaunchKey, stepKey: agentRunReconcileStepKey(VALID_RUN.uid, 0) },
    ])

    // RetryableError(retryAfter: 0) was clamped up to initialRetryIntervalMs (750ms).
    const step1Failure = harness.runAttempts.find((a) => a.name === 'reconcile:1' && a.attempt === 1)
    expect(step1Failure?.retryAfterMs).toBe(750)
    // Only ONE Run journal entry per logical reconcile step despite transient retries.
    expect(harness.journal.filter((e) => e.type === 'Run')).toHaveLength(2)
  })

  it('prevents repeated provider launches on ambiguous start (both AgentRunAmbiguousStartError and crash-before-commit)', async () => {
    // Part A: Explicit AgentRunAmbiguousStartError commits durable wait and switches next step to previousStartAmbiguous=true.
    let providerLaunches = 0
    const seenAmbiguousFlags: boolean[] = []
    const workflowA = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        seenAmbiguousFlags.push(req.previousStartAmbiguous)
        if (!req.previousStartAmbiguous && req.step === 0) {
          providerLaunches += 1
          throw new AgentRunAmbiguousStartError('socket closed after runtime submit', { retryAfterMs: 4_000 })
        }
        // Adoption/observation step must NOT launch a second provider.
        return { outcome: 'completed', phase: 'Succeeded', reason: 'AdoptedAndCompleted' }
      },
    })

    const harnessA = new RestateWorkflowReplayHarness(workflowA)
    const resultA = await harnessA.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(resultA).toEqual({
      outcome: 'completed',
      run: VALID_RUN,
      phase: 'Succeeded',
      steps: 2,
      reason: 'AdoptedAndCompleted',
    })
    expect(providerLaunches).toBe(1)
    expect(seenAmbiguousFlags).toEqual([false, true])
    expect(harnessA.sleeps).toEqual([{ name: 'wait:0', durationMs: 4_000 }])

    // Part B: Worker crash BEFORE ctx.run commits after an external launch keyed by idempotencyKey.
    const externalLaunches = new Map<string, string>()
    let externalCreateCalls = 0
    let crashedBeforeCommit = false
    const workflowB = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        if (!externalLaunches.has(req.idempotencyKey)) {
          externalCreateCalls += 1
          externalLaunches.set(req.idempotencyKey, 'job-1')
          return { outcome: 'wait', delayMs: 5_000, reason: 'Submitted' }
        }
        return { outcome: 'completed', phase: 'Succeeded' }
      },
    })

    const harnessB = new RestateWorkflowReplayHarness(workflowB)
    harnessB.setCrashTrigger((_idx, phase) => {
      if (!crashedBeforeCommit && phase === 'run-before-commit:reconcile:0') {
        crashedBeforeCommit = true
        return true
      }
      return false
    })
    const resultB = await harnessB.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(resultB).toEqual({ outcome: 'completed', run: VALID_RUN, phase: 'Succeeded', steps: 1 })
    expect(crashedBeforeCommit).toBe(true)
    expect(externalCreateCalls).toBe(1)
  })

  it('handles Succeeded, Failed, Cancelled completions and identity_lost/superseded stops with no extra mutation', async () => {
    for (const phase of ['Succeeded', 'Failed', 'Cancelled'] as const) {
      const reconcile = vi.fn(async (): Promise<AgentRunReconcileResult> => ({ outcome: 'completed', phase }))
      const workflow = createAgentRunExecution({ reconcile })
      const harness = new RestateWorkflowReplayHarness(workflow)

      const res = await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)
      expect(res).toEqual({ outcome: 'completed', run: VALID_RUN, phase, steps: 1 })
      expect(reconcile).toHaveBeenCalledTimes(1)
      // Finished state stops future wakes cleanly without touching promises.
      expect(await harness.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'finished' })
      expect(harness.promises.size).toBe(0)
    }

    for (const stopReason of ['identity_lost', 'superseded'] as const) {
      const reconcile = vi.fn(
        async (): Promise<AgentRunReconcileResult> => ({ outcome: 'stopped', reason: stopReason }),
      )
      const workflow = createAgentRunExecution({ reconcile })
      const harness = new RestateWorkflowReplayHarness(workflow)

      const res = await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)
      expect(res).toEqual({ outcome: 'stopped', run: VALID_RUN, reason: stopReason, steps: 1 })
      expect(reconcile).toHaveBeenCalledTimes(1)
      expect(harness.sleeps).toEqual([])
      expect(await harness.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'finished' })
    }
  })

  it('handles explicit TerminalError and AgentRunTerminalError without retrying and marks workflow finished', async () => {
    const restateTerminalReconcile = vi.fn(async (): Promise<AgentRunReconcileResult> => {
      throw new restate.TerminalError('immutable spec violated', {
        errorCode: 409,
        metadata: { reason: 'SpecImmutableViolation' },
      })
    })
    const wf1 = createAgentRunExecution({ reconcile: restateTerminalReconcile })
    const h1 = new RestateWorkflowReplayHarness(wf1)
    const err1 = await h1.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)
    expect(err1).toBeInstanceOf(restate.TerminalError)
    expect((err1 as restate.TerminalError).code).toBe(409)
    expect((err1 as restate.TerminalError).metadata).toEqual({ reason: 'SpecImmutableViolation' })
    expect(restateTerminalReconcile).toHaveBeenCalledTimes(1)
    expect(await h1.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'finished' })

    const domainTerminalReconcile = vi.fn(async (): Promise<AgentRunReconcileResult> => {
      throw new AgentRunTerminalError('policy rejected', { errorCode: 422, reason: 'PolicyDenied' })
    })
    const wf2 = createAgentRunExecution({ reconcile: domainTerminalReconcile })
    const h2 = new RestateWorkflowReplayHarness(wf2)
    const err2 = await h2.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)
    expect(err2).toBeInstanceOf(restate.TerminalError)
    expect((err2 as restate.TerminalError).code).toBe(422)
    expect((err2 as restate.TerminalError).metadata).toEqual({ reason: 'PolicyDenied' })
    expect(domainTerminalReconcile).toHaveBeenCalledTimes(1)
    expect(await h2.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'finished' })
  })

  it('propagates Restate CancelledError safely from wait, peek, run, and wake without swallowing cancellation', async () => {
    // 1. Cancellation during sleep/wake race.
    const reconcileRace = vi.fn(
      async (): Promise<AgentRunReconcileResult> => ({ outcome: 'wait', delayMs: 60_000, reason: 'Running' }),
    )
    const wfRace = createAgentRunExecution({ reconcile: reconcileRace })
    const hRace = new RestateWorkflowReplayHarness(wfRace)
    hRace.setRaceDecision({ step: 0, winner: 'timer', cancel: true })
    const cancelRace = await hRace.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)
    expect(cancelRace).toBeInstanceOf(restate.CancelledError)
    expect(reconcileRace).toHaveBeenCalledTimes(1)
    expect(await hRace.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'finished' })

    // 2. Cancellation during ctx.run.
    const wfRun = createAgentRunExecution({
      reconcile: async () => ({ outcome: 'completed', phase: 'Succeeded' }),
    })
    const hRun = new RestateWorkflowReplayHarness(wfRun)
    hRun.setCancelAt({ kind: 'run', name: 'reconcile:0' })
    const cancelRun = await hRun.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)
    expect(cancelRun).toBeInstanceOf(restate.CancelledError)
    expect(await hRun.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'finished' })

    // 3. Cancellation during peek barrier.
    const reconcilePeek = vi.fn(
      async (): Promise<AgentRunReconcileResult> => ({ outcome: 'completed', phase: 'Succeeded' }),
    )
    const wfPeek = createAgentRunExecution({ reconcile: reconcilePeek })
    const hPeek = new RestateWorkflowReplayHarness(wfPeek)
    hPeek.setCancelAt({ kind: 'peek', name: 'wake:0' })
    const cancelPeek = await hPeek.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)
    expect(cancelPeek).toBeInstanceOf(restate.CancelledError)
    expect(reconcilePeek).not.toHaveBeenCalled()

    // 4. Cancellation during wake() promise.resolve must NOT be swallowed as 'already_woken'!
    const wfWake = createAgentRunExecution({
      reconcile: async () => ({ outcome: 'completed', phase: 'Succeeded' }),
    })
    const hWake = new RestateWorkflowReplayHarness(wfWake)
    hWake.committedState.set(WAIT_EPOCH_STATE_KEY, new TextEncoder().encode('0'))
    hWake.setCancelAt({ kind: 'run', name: 'wake-resolve' })
    const cancelWake = await hWake.wake(VALID_RUN.uid).catch((e: unknown) => e)
    expect(cancelWake).toBeInstanceOf(restate.CancelledError)

    // 5. attemptCompletedSignal is passed into reconcile.
    const abortController = new AbortController()
    let receivedSignal: AbortSignal | null = null
    const wfSig = createAgentRunExecution({
      reconcile: async (req) => {
        receivedSignal = req.signal
        return { outcome: 'completed', phase: 'Succeeded' }
      },
    })
    const hSig = new RestateWorkflowReplayHarness(wfSig)
    await hSig.runOnce(VALID_RUN.uid, VALID_RUN, { abortController })
    expect(receivedSignal).toBe(abortController.signal)
  })

  it('bounds timers, coalesces wake storms, debounces consecutive signal bursts, and caps maxReconcileSteps without hot loops', async () => {
    // 1. Timer clamping + idle wait journal economy.
    const requestedDelays = [0, 5, 999_999_999]
    const wfClamp = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        if (req.step < requestedDelays.length) {
          return { outcome: 'wait', delayMs: requestedDelays[req.step]! }
        }
        return { outcome: 'completed', phase: 'Succeeded' }
      },
      options: { minWaitDelayMs: 1_500, maxWaitDelayMs: 60_000 },
    })
    const hClamp = new RestateWorkflowReplayHarness(wfClamp)
    const clampResult = await hClamp.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(clampResult).toEqual({ outcome: 'completed', run: VALID_RUN, phase: 'Succeeded', steps: 4 })
    expect(hClamp.sleeps).toEqual([
      { name: 'wait:0', durationMs: 1_500 },
      { name: 'wait:1', durationMs: 1_500 },
      { name: 'wait:2', durationMs: 60_000 },
    ])
    // Minimal journal footprint: total serialized bytes across the entire 4-step workflow stays tiny.
    const totalSerializedBytes = hClamp.serializedJournalChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    expect(totalSerializedBytes).toBeLessThan(1_024)

    // 2. Wake before run starts returns not_started without polluting promises.
    const wfStorm = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        if (req.step < 3) return { outcome: 'wait', delayMs: 60_000, reason: 'Running' }
        return { outcome: 'completed', phase: 'Succeeded' }
      },
      options: { signalDebounceMs: 1_000, maxSignalDebounceMs: 4_000 },
    })
    const hStorm = new RestateWorkflowReplayHarness(wfStorm)
    expect(await hStorm.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'not_started' })
    expect(hStorm.promises.size).toBe(0)

    // Coalesce 20 rapid wakes + a concurrent 409 conflict on epoch 0; then trigger signal wakes on epochs 1 & 2.
    hStorm.setRaceDecision({
      step: 0,
      winner: 'signal',
      onBeforeRace: async () => {
        const first = await hStorm.wake(VALID_RUN.uid)
        expect(first).toEqual({ woken: true, epoch: 0 })
        for (let i = 0; i < 19; i += 1) {
          expect(await hStorm.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'already_woken', epoch: 0 })
        }
      },
    })
    hStorm.setRaceDecision({
      step: 1,
      winner: 'signal',
      onBeforeRace: async () => {
        // Simulate two concurrent wakes hitting resolve() simultaneously (second receives 409 TerminalError).
        const conflictResult = await hStorm.wake(VALID_RUN.uid, undefined, { forceConcurrentResolveConflict: true })
        expect(conflictResult).toEqual({ woken: false, reason: 'already_woken', epoch: 1 })
      },
    })
    hStorm.setRaceDecision({
      step: 2,
      winner: 'signal',
      onBeforeRace: async () => {
        expect(await hStorm.wake(VALID_RUN.uid)).toEqual({ woken: true, epoch: 2 })
      },
    })

    const stormResult = await hStorm.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(stormResult).toEqual({ outcome: 'completed', run: VALID_RUN, phase: 'Succeeded', steps: 4 })
    // First signal wake (step 0) had 0ms added debounce; consecutive signal wakes (step 1 & step 2) debounced 1s then 2s.
    expect(hStorm.sleeps.filter((s) => s.name.startsWith('signal-debounce:'))).toEqual([
      { name: 'signal-debounce:1', durationMs: 1_000 },
      { name: 'signal-debounce:2', durationMs: 2_000 },
    ])

    // 3. Max reconcile steps fails terminally WITHOUT wasting a final sleep.
    const wfMax = createAgentRunExecution({
      reconcile: async () => ({ outcome: 'wait', delayMs: 5_000 }),
      options: { maxReconcileSteps: 3 },
    })
    const hMax = new RestateWorkflowReplayHarness(wfMax)
    const maxErr = await hMax.runOnce(VALID_RUN.uid, VALID_RUN).catch((e: unknown) => e)
    expect(maxErr).toBeInstanceOf(restate.TerminalError)
    expect((maxErr as restate.TerminalError).metadata).toEqual({ reason: 'MaxReconcileStepsExceeded' })
    expect(hMax.sleeps).toEqual([
      { name: 'wait:0', durationMs: 5_000 },
      { name: 'wait:1', durationMs: 5_000 },
    ])
    expect(hMax.committedState.get(WAIT_EPOCH_STATE_KEY)).toEqual(new TextEncoder().encode(String(FINISHED_WAIT_EPOCH)))
  })

  it('uses real restate.RestatePromise.race when RestatePromises are provided and skips wasted sleeps on pre-existing wake', async () => {
    const raceSpy = vi.spyOn(restate.RestatePromise, 'race')
    try {
      const workflow = createAgentRunExecution({
        reconcile: async (req): Promise<AgentRunReconcileResult> =>
          req.step === 0 ? { outcome: 'wait', delayMs: 10_000 } : { outcome: 'completed', phase: 'Succeeded' },
      })

      let peekCalls = 0
      const realPromiseCtx = {
        key: VALID_RUN.uid,
        request: () => ({ id: 'inv_restate_promise', attemptCompletedSignal: new AbortController().signal }),
        set: () => undefined,
        get: async () => null,
        run: async <T>(_name: string, action: () => Promise<T>) => action(),
        sleep: () => restate.RestatePromise.resolve(undefined),
        promise: () => ({
          peek: async () => {
            peekCalls += 1
            return peekCalls === 2 ? 1 : undefined
          },
          get: () => restate.RestatePromise.resolve(1),
          resolve: async () => undefined,
          reject: async () => undefined,
        }),
      }

      const result = await extractHandlers(workflow).run(
        realPromiseCtx as unknown as restate.WorkflowContext,
        VALID_RUN,
      )
      expect(result).toEqual({ outcome: 'completed', run: VALID_RUN, phase: 'Succeeded', steps: 2 })
      expect(raceSpy).toHaveBeenCalledTimes(1)
    } finally {
      raceSpy.mockRestore()
    }

    // Pre-existing wake already resolved before reconcile:0 started -> skips creating wasted GetPromise + Sleep.
    const wfPreWake = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> =>
        req.step === 0 ? { outcome: 'wait', delayMs: 60_000 } : { outcome: 'completed', phase: 'Succeeded' },
    })
    const hPreWake = new RestateWorkflowReplayHarness(wfPreWake)
    hPreWake.promises.set(agentRunWakePromiseName(0), {
      resolved: true,
      bytes: new TextEncoder().encode('1'),
    })
    const preWakeRes = await hPreWake.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(preWakeRes).toEqual({ outcome: 'completed', run: VALID_RUN, phase: 'Succeeded', steps: 2 })
    expect(hPreWake.sleeps).toEqual([])
    expect(hPreWake.journal.filter((entry) => entry.type === 'GetPromise')).toHaveLength(0)
  })

  it('coalesces wakes arriving during signal-debounce without losing the final job change', async () => {
    let clusterPhase: 'Running' | 'Succeeded' = 'Running'
    const wakesDuringDebounce: AgentRunWakeSignalResult[] = []

    const workflow = createAgentRunExecution({
      reconcile: async (req): Promise<AgentRunReconcileResult> => {
        if (clusterPhase === 'Succeeded') {
          return { outcome: 'completed', phase: 'Succeeded', reason: 'Completed' }
        }
        return { outcome: 'wait', delayMs: 60_000, reason: `Step${req.step}` }
      },
      options: { signalDebounceMs: 1_000, maxSignalDebounceMs: 4_000 },
    })

    const harness = new RestateWorkflowReplayHarness(workflow)
    harness.setRaceDecision({
      step: 0,
      winner: 'signal',
      onBeforeRace: async () => {
        await harness.wake(VALID_RUN.uid)
      },
    })
    harness.setRaceDecision({
      step: 1,
      winner: 'signal',
      onBeforeRace: async () => {
        await harness.wake(VALID_RUN.uid)
      },
    })

    // During signal-debounce:1, the job transitions to Succeeded and 5 rapid wakes arrive while waitEpoch stays at 1.
    harness.setOnSleepStart(async (name) => {
      if (name === 'signal-debounce:1') {
        clusterPhase = 'Succeeded'
        for (let i = 0; i < 5; i += 1) {
          wakesDuringDebounce.push(await harness.wake(VALID_RUN.uid))
        }
        // Confirm no speculative wake:2 promise was created during debounce.
        expect(harness.promises.has(agentRunWakePromiseName(2))).toBe(false)
      }
    })
    const result = await harness.runUntilComplete(VALID_RUN.uid, VALID_RUN)
    expect(result).toEqual({
      outcome: 'completed',
      run: VALID_RUN,
      phase: 'Succeeded',
      steps: 3,
      reason: 'Completed',
    })
    expect(wakesDuringDebounce).toEqual(
      Array.from({ length: 5 }, () => ({ woken: false, reason: 'already_woken', epoch: 1 })),
    )
    expect(await harness.wake(VALID_RUN.uid)).toEqual({ woken: false, reason: 'finished' })
  })

  it('preserves Restate PauseError and attempt AbortError as non-terminal signals', async () => {
    const wfPause = createAgentRunExecution({
      reconcile: async () => {
        throw new restate.PauseError('operator requested pause')
      },
      options: { reconcileRetryPolicy: { maxRetryAttempts: 1 } },
    })
    // Direct invocation of execute path via single-attempt ctx.run verifies PauseError is NOT mapped to TerminalError.
    let caughtInRun: unknown
    const ctx = {
      key: VALID_RUN.uid,
      request: () => ({ id: 'inv_pause', attemptCompletedSignal: new AbortController().signal }),
      set: () => undefined,
      get: async () => null,
      promise: () => ({ peek: async () => undefined }),
      run: async <T>(_name: string, action: () => Promise<T>) => {
        try {
          return await action()
        } catch (err) {
          caughtInRun = err
          throw new restate.TerminalError('stop-test')
        }
      },
    }
    await extractHandlers(wfPause)
      .run(ctx as unknown as restate.WorkflowContext, VALID_RUN)
      .catch(() => undefined)
    expect(caughtInRun).toBeInstanceOf(restate.PauseError)
    expect(caughtInRun).not.toBeInstanceOf(restate.TerminalError)

    const wfAbort = createAgentRunExecution({
      reconcile: async () => {
        const abortError = new Error('The operation was aborted')
        abortError.name = 'AbortError'
        throw abortError
      },
    })
    let caughtAbort: unknown
    const ctxAbort = {
      ...ctx,
      run: async <T>(_name: string, action: () => Promise<T>) => {
        try {
          return await action()
        } catch (err) {
          caughtAbort = err
          throw new restate.TerminalError('stop-test')
        }
      },
    }
    await extractHandlers(wfAbort)
      .run(ctxAbort as unknown as restate.WorkflowContext, VALID_RUN)
      .catch(() => undefined)
    expect(caughtAbort).toBeInstanceOf(Error)
    expect(caughtAbort).not.toBeInstanceOf(restate.TerminalError)
  })

  it('remains provider-neutral with no hardcoded agent, provider, or model names in contract or workflow', () => {
    const contractSource = readFileSync(fileURLToPath(new URL('./contract.ts', import.meta.url)), 'utf8')
    const workflowSource = readFileSync(fileURLToPath(new URL('./workflow.ts', import.meta.url)), 'utf8')
    const combined = `${contractSource}\n${workflowSource}`

    for (const forbidden of [
      /\bcodex\b/i,
      /\bclaude\b/i,
      /\bgemini\b/i,
      /\bopenai\b/i,
      /\banthropic\b/i,
      /\bflamingo\b/i,
      /\btemporal\b/i,
      /\bopencode\b/i,
      /\bgpt-/i,
    ]) {
      expect(combined).not.toMatch(forbidden)
    }
  })
})
