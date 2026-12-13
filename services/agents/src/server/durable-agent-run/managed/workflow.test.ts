import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import * as restate from '@restatedev/restate-sdk'
import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'
import { SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'

import { RESTATE_JWT_V1_HEADER, RESTATE_SIGNATURE_SCHEME_HEADER } from '../auth'
import { createInMemoryManagedCheckpointStore, createInMemoryManagedOperationLedger } from './checkpoint-store'
import {
  deriveApprovalId,
  deriveCheckpointRefId,
  deriveManagedOperationId,
  deriveRunInputCheckpointRefId,
  type ManagedApprovalDecision,
  type ManagedInterruptCommand,
  type ManagedReconcileResolution,
  type ManagedResumeCommand,
  type ManagedRunInput,
  type ManagedWorkflowOutcome,
  type ManagedWorkflowState,
  RESTATE_MANAGED_EXECUTION_INVOKE_PATH,
  toolLogicalStepId,
} from './contracts'
import { createInMemoryWorkspaceFenceAuthority, createManagedExecutionExecutor } from './executor'
import {
  createDirectManagedExecutionClient,
  createManagedExecutionControllerHandler,
  createManagedExecutionJwtVerifier,
  createRemoteManagedExecutionClient,
} from './http-bridge'
import {
  createManagedProviderRegistry,
  type ManagedProviderAdapter,
  ProviderAmbiguousOutcomeError,
} from './provider-adapter'
import { createManagedAgentRunExecution, type ManagedWorkflowStore } from './workflow'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const RUN_UID = '075d9eab-4230-42d1-80f6-6761f0768d50'
const SPEC_HASH = 'a'.repeat(64)
const AUTH_RECEIPT_1 = '11111111-2222-4333-8444-555555555555'
const AUTH_RECEIPT_2 = '22222222-3333-4444-8555-666666666666'
const CMD_ID_1 = '33333333-4444-4555-8666-777777777777'
const CMD_ID_2 = '44444444-5555-4666-8777-888888888888'

const encodeBase58 = (bytes: Uint8Array): string => {
  let num = BigInt(`0x${Buffer.from(bytes).toString('hex')}`)
  let out = ''
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out
    num /= 58n
  }
  for (const byte of bytes) {
    if (byte === 0) out = `1${out}`
    else break
  }
  return out
}

const generateRestateIdentityKeyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return {
    publicKeyV1: `publickeyv1_${encodeBase58(rawPublicKey)}`,
    privateKey,
  }
}

const signManagedJwt = async (privateKey: KeyObject) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ aud: RESTATE_MANAGED_EXECUTION_INVOKE_PATH, nbf: now - 5, exp: now + 60 })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .sign(privateKey)
}

class SimulatedWorkerCrashError extends Error {
  constructor(readonly runName: string) {
    super(`Simulated worker crash during ${runName}`)
    this.name = 'SimulatedWorkerCrashError'
  }
}

type FakeRestatePromise<T> = Promise<T> & {
  map<U>(mapper: (value?: T, failure?: restate.TerminalError) => U): FakeRestatePromise<U>
  orTimeout(millis: number): FakeRestatePromise<T>
}

const wrapRestatePromise = <T>(inner: Promise<T>): FakeRestatePromise<T> => {
  const wrapped = inner as FakeRestatePromise<T>
  wrapped.map = <U>(mapper: (value?: T, failure?: restate.TerminalError) => U) => {
    const mapped: Promise<U> = inner.then((value) => mapper(value, undefined))
    return wrapRestatePromise<U>(mapped)
  }
  wrapped.orTimeout = () => wrapped
  return wrapped
}

type DurablePromiseSlot = {
  resolved: boolean
  value: unknown
  waiters: Array<(value: unknown) => void>
}

/**
 * Deterministic Restate journal & crash-replay harness.
 * Records every journaled `ctx.run`, `ctx.set`, `ctx.promise`, and `ctx.sleep` entry,
 * replays memoized entries on crash recovery, and fires concurrent shared handlers
 * deterministically on phase transitions.
 */
const createDeterministicRestateHarness = (options: {
  key: string
  invocationId?: string
  initialJwt?: string
  fireTimersImmediately?: boolean
  onStateSet?: (state: ManagedWorkflowState) => void
}) => {
  const invocationId = options.invocationId ?? 'inv_managed_replay_1'
  const kvState = new Map<string, unknown>()
  const kvHistory: unknown[] = []
  const promises = new Map<string, DurablePromiseSlot>()
  const journalRuns = new Map<string, unknown>()
  const journalEntries: Array<{ type: string; name: string; value: unknown }> = []
  const slept: Array<{ name: string; ms: number }> = []
  const pendingTimers: Array<{ name: string; ms: number; resolve: () => void }> = []
  let crashConfig: { runName: string; afterBackend: boolean; triggered: boolean } | null = null

  const getPromiseSlot = (name: string): DurablePromiseSlot => {
    let slot = promises.get(name)
    if (!slot) {
      slot = { resolved: false, value: undefined, waiters: [] }
      promises.set(name, slot)
    }
    return slot
  }

  const makeDurablePromise = <T>(name: string): restate.DurablePromise<T> => {
    const slot = getPromiseSlot(name)
    const get = () =>
      wrapRestatePromise(
        slot.resolved
          ? Promise.resolve(structuredClone(slot.value) as T)
          : new Promise<T>((resolve) => {
              slot.waiters.push((value) => resolve(structuredClone(value) as T))
            }),
      )
    const base = get() as unknown as restate.DurablePromise<T>
    return Object.assign(base, {
      get: () => get() as unknown as restate.RestatePromise<T>,
      peek: async () => (slot.resolved ? (structuredClone(slot.value) as T) : undefined),
      resolve: async (value?: T) => {
        if (slot.resolved) throw new Error(`DurablePromise ${name} already resolved`)
        const cloned = structuredClone(value)
        slot.resolved = true
        slot.value = cloned
        journalEntries.push({ type: 'promise.resolve', name, value: cloned })
        const waiters = slot.waiters.splice(0, slot.waiters.length)
        for (const wake of waiters) wake(cloned)
      },
      reject: async (errorMsg: string) => {
        throw new Error(`Unexpected reject on ${name}: ${errorMsg}`)
      },
    })
  }

  const createRunContext = (
    jwt = options.initialJwt ?? 'CANARY_RESTATE_JWT_TOKEN',
  ): restate.WorkflowContext<ManagedWorkflowStore> => {
    const attemptHeaders = new Map<string, string>([
      [RESTATE_SIGNATURE_SCHEME_HEADER, 'v1'],
      [RESTATE_JWT_V1_HEADER, jwt],
    ])
    return {
      key: options.key,
      request: () => ({ id: invocationId, attemptHeaders }),
      get: async (name: string) => (kvState.has(name) ? structuredClone(kvState.get(name)) : null),
      set: (name: string, value: unknown) => {
        const cloned = structuredClone(value)
        kvState.set(name, cloned)
        kvHistory.push(cloned)
        journalEntries.push({ type: 'state.set', name, value: cloned })
        if (name === 'state') {
          options.onStateSet?.(cloned as ManagedWorkflowState)
        }
      },
      run: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
        if (journalRuns.has(name)) {
          return structuredClone(journalRuns.get(name)) as T
        }
        if (crashConfig && crashConfig.runName === name && !crashConfig.triggered && !crashConfig.afterBackend) {
          crashConfig.triggered = true
          throw new SimulatedWorkerCrashError(name)
        }
        const result = await fn()
        if (crashConfig && crashConfig.runName === name && !crashConfig.triggered && crashConfig.afterBackend) {
          crashConfig.triggered = true
          throw new SimulatedWorkerCrashError(name)
        }
        const cloned = structuredClone(result)
        journalRuns.set(name, cloned)
        journalEntries.push({ type: 'run', name, value: cloned })
        return cloned
      },
      promise: <T>(name: string) => makeDurablePromise<T>(name),
      sleep: (ms: number, name = 'sleep') => {
        slept.push({ name, ms })
        journalEntries.push({ type: 'sleep', name, value: ms })
        if (options.fireTimersImmediately) {
          return wrapRestatePromise(Promise.resolve()) as unknown as restate.RestatePromise<void>
        }
        return wrapRestatePromise(
          new Promise<void>((resolve) => {
            pendingTimers.push({ name, ms, resolve })
          }),
        ) as unknown as restate.RestatePromise<void>
      },
    } as unknown as restate.WorkflowContext<ManagedWorkflowStore>
  }

  const createSharedContext = (): restate.WorkflowSharedContext<ManagedWorkflowStore> =>
    ({
      key: options.key,
      get: async (name: string) => (kvState.has(name) ? structuredClone(kvState.get(name)) : null),
      promise: <T>(name: string) => makeDurablePromise<T>(name),
    }) as unknown as restate.WorkflowSharedContext<ManagedWorkflowStore>

  return {
    invocationId,
    journalEntries,
    kvHistory,
    slept,
    createRunContext,
    createSharedContext,
    armCrash: (runName: string, afterBackend = true) => {
      crashConfig = { runName, afterBackend, triggered: false }
    },
    fireNextTimer: () => {
      const next = pendingTimers.shift()
      next?.resolve()
    },
    serializeJournalSnapshot: () => JSON.stringify({ journalEntries, kvHistory }),
  }
}

type ManagedWorkflowHandlers = {
  run: (ctx: restate.WorkflowContext<ManagedWorkflowStore>, input: ManagedRunInput) => Promise<ManagedWorkflowOutcome>
  decideApproval: (
    ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>,
    decision: ManagedApprovalDecision,
  ) => Promise<{ accepted: true; duplicate: boolean; approvalId: string }>
  interrupt: (
    ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>,
    command: ManagedInterruptCommand,
  ) => Promise<{ accepted: true; duplicate: boolean; commandId: string; mode: 'cancel' | 'pause' }>
  resume: (
    ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>,
    command: ManagedResumeCommand,
  ) => Promise<{ accepted: true; duplicate: boolean; commandId: string; nextAttemptGeneration: number }>
  reconcileUnknownOutcome: (
    ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>,
    resolution: ManagedReconcileResolution,
  ) => Promise<{ accepted: true; duplicate: boolean; operationId: string }>
  status: (ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>) => Promise<ManagedWorkflowState | null>
}

const getHandlers = (workflow: ReturnType<typeof createManagedAgentRunExecution>): ManagedWorkflowHandlers =>
  (workflow as unknown as { workflow: ManagedWorkflowHandlers }).workflow

describe('ManagedAgentRunExecution Restate workflow', () => {
  const scope = { namespace: 'agents', name: 'managed-run', uid: RUN_UID }

  it('executes multi-step model + tool + approval checkpoints by reference across providers with zero journal leaks', async () => {
    const { publicKeyV1, privateKey } = generateRestateIdentityKeyPair()
    const validJwt = await signManagedJwt(privateKey)

    const CANARY_PROMPT = 'CANARY_SECRET_PROMPT_XYZ'
    const CANARY_REASONING = 'CANARY_THINKING_ABC'
    const CANARY_TOOL_ARG = 'CANARY_SQL_CRED_999'
    const CANARY_TOOL_RESULT = 'CANARY_TOOL_RESULT_777'
    const CANARY_FINAL_ANSWER = 'CANARY_FINAL_ANSWER_555'

    for (const providerName of ['codex', 'anypi'] as const) {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const ledger = createInMemoryManagedOperationLedger()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])

      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: CANARY_PROMPT, systemPrompt: 'native provider prompt' },
      })

      const executeModelStep = vi
        .fn()
        .mockResolvedValueOnce({
          decision: 'tool_calls' as const,
          text: 'Calling tools now',
          reasoning: { summary: CANARY_REASONING },
          toolCalls: [
            {
              toolName: 'repo.read',
              arguments: { path: 'src/index.ts', tokenHint: CANARY_TOOL_ARG },
              effectClass: 'read_only' as const,
              requiresApproval: false,
            },
            {
              toolName: 'repo.apply_patch',
              arguments: { patch: CANARY_TOOL_ARG },
              effectClass: 'idempotent_write' as const,
              requiresApproval: true,
            },
          ],
          usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
        })
        .mockImplementationOnce(async (modelInput) => {
          // Verify step 2 hydrated the full tool result bodies from access-controlled checkpoints!
          expect(modelInput.runInput.task).toBe(CANARY_PROMPT)
          expect(modelInput.transcript).toHaveLength(3)
          return {
            decision: 'final' as const,
            text: CANARY_FINAL_ANSWER,
            reasoning: { summary: CANARY_REASONING },
            usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
          }
        })

      const executeToolStep = vi.fn(async (toolInput) => ({
        output: { result: `${CANARY_TOOL_RESULT}:${toolInput.toolName}`, op: toolInput.operationId },
      }))

      const adapter: ManagedProviderAdapter = {
        provider: providerName,
        executeModelStep,
        executeToolStep,
        reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
        interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
      }

      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger,
        providers: createManagedProviderRegistry([adapter]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })

      const controllerHandler = createManagedExecutionControllerHandler({
        backend,
        verifyAuth: createManagedExecutionJwtVerifier([publicKeyV1]),
      })
      const remoteClient = createRemoteManagedExecutionClient('http://agents-controllers:8093', ((
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => controllerHandler(new Request(input, init))) as typeof fetch)
      const workflow = createManagedAgentRunExecution({ client: remoteClient })
      const handlers = getHandlers(workflow)

      let approvalScheduled = false
      const harness = createDeterministicRestateHarness({
        key: RUN_UID,
        initialJwt: validJwt,
        onStateSet: (state) => {
          if (state.phase === 'WaitingApproval' && state.pendingApproval && !approvalScheduled) {
            approvalScheduled = true
            const pending = state.pendingApproval
            queueMicrotask(() => {
              void (async () => {
                const decision: ManagedApprovalDecision = {
                  approvalId: pending.approvalId,
                  operationId: pending.operationId,
                  inputDigest: pending.inputDigest,
                  decision: 'approved',
                  actorRef: 'operator:alice',
                  authorizationReceiptId: AUTH_RECEIPT_1,
                  decidedAt: '2026-12-13T22:00:00Z',
                  attemptGeneration: pending.attemptGeneration,
                }
                const firstAck = await handlers.decideApproval(harness.createSharedContext(), decision)
                expect(firstAck).toEqual({ accepted: true, duplicate: false, approvalId: pending.approvalId })
                // Duplicate identical approval delivery is idempotent.
                const dupAck = await handlers.decideApproval(harness.createSharedContext(), decision)
                expect(dupAck).toEqual({ accepted: true, duplicate: true, approvalId: pending.approvalId })
                // Conflicting decision for the same approvalId is rejected with TerminalError(409).
                await expect(
                  handlers.decideApproval(harness.createSharedContext(), { ...decision, decision: 'denied' }),
                ).rejects.toBeInstanceOf(restate.TerminalError)
              })()
            })
          }
        },
      })

      const runInput: ManagedRunInput = {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: providerName,
        specHash: SPEC_HASH,
        initialInputRef,
        limits: {
          maxSteps: 6,
          maxToolCalls: 10,
          approvalTimeoutMs: 60_000,
          reconciliationWaitMs: 0,
        },
      }

      const outcome = await handlers.run(harness.createRunContext(validJwt), runInput)
      expect(outcome.outcome).toBe('completed')
      if (outcome.outcome === 'completed') {
        expect(outcome.stepsCompleted).toBe(2)
        expect(outcome.toolCallsExecuted).toBe(2)
        const finalBody = await checkpoints.read<{ text?: string }>(scope, outcome.finalOutputRef)
        expect(finalBody.text).toBe(CANARY_FINAL_ANSWER)
      }

      const finalStatus = await handlers.status(harness.createSharedContext())
      expect(finalStatus?.phase).toBe('Succeeded')

      // Strict privacy proof: NOTHING sensitive entered Restate journal, K/V state, or workflow output.
      const restateSnapshot = JSON.stringify({
        journal: harness.serializeJournalSnapshot(),
        outcome,
        status: finalStatus,
      })
      for (const forbidden of [
        CANARY_PROMPT,
        CANARY_REASONING,
        CANARY_TOOL_ARG,
        CANARY_TOOL_RESULT,
        CANARY_FINAL_ANSWER,
        validJwt,
        's3://',
        'native provider prompt',
      ]) {
        expect(restateSnapshot).not.toContain(forbidden)
      }
    }
  })

  it('recovers from worker crashes mid-step by replaying journal and preserving logical operationId without duplicate execution', async () => {
    const checkpoints = createInMemoryManagedCheckpointStore()
    const ledger = createInMemoryManagedOperationLedger()
    const fence = createInMemoryWorkspaceFenceAuthority([
      {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        invocationId: 'inv_managed_replay_1',
        specHash: SPEC_HASH,
      },
    ])
    const initialInputRef = await checkpoints.put(scope, {
      refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
      kind: 'run_input',
      payload: { task: 'crash-replay-test' },
    })

    const observedModelOps: string[] = []
    const observedToolOps: string[] = []
    const executeModelStep = vi
      .fn()
      .mockImplementationOnce(async (input) => {
        observedModelOps.push(input.operationId)
        return {
          decision: 'tool_calls' as const,
          toolCalls: [
            {
              toolName: 'repo.write_idempotent',
              arguments: { file: 'README.md' },
              effectClass: 'idempotent_write' as const,
              requiresApproval: false,
            },
          ],
        }
      })
      .mockImplementationOnce(async (input) => {
        observedModelOps.push(input.operationId)
        return { decision: 'final' as const, text: 'recovered cleanly' }
      })

    const executeToolStep = vi.fn(async (input) => {
      observedToolOps.push(input.operationId)
      return { output: { written: true } }
    })

    const adapter: ManagedProviderAdapter = {
      provider: 'codex',
      executeModelStep,
      executeToolStep,
      reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
      interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
    }

    const backend = createManagedExecutionExecutor({
      checkpoints,
      ledger,
      providers: createManagedProviderRegistry([adapter]),
      fence,
      authority: { verifyExecution: async () => ({ allowed: true }) },
      approvals: { publish: async () => {} },
    })
    const handlers = getHandlers(
      createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
    )
    const harness = createDeterministicRestateHarness({ key: RUN_UID })

    const runInput: ManagedRunInput = {
      namespace: 'agents',
      name: 'managed-run',
      uid: RUN_UID,
      workspaceUid: 'pvc-uid-1',
      attemptGeneration: 1,
      provider: 'codex',
      specHash: SPEC_HASH,
      initialInputRef,
      limits: { maxSteps: 5, maxToolCalls: 5, approvalTimeoutMs: 60_000, reconciliationWaitMs: 0 },
    }

    // Attempt 1 crashes AFTER backend committed model step 1, BEFORE Restate journaled it.
    harness.armCrash('model:step-0001-model', true)
    await expect(handlers.run(harness.createRunContext('jwt-attempt-1'), runInput)).rejects.toBeInstanceOf(
      SimulatedWorkerCrashError,
    )
    expect(executeModelStep).toHaveBeenCalledTimes(1)

    // Attempt 2 replays model step 1 (backend adopts existing verified checkpoint without re-calling provider!)
    // and crashes AFTER backend committed tool step 1, BEFORE Restate journaled it.
    harness.armCrash('tool:step-0001-tool-000', true)
    await expect(handlers.run(harness.createRunContext('jwt-attempt-2'), runInput)).rejects.toBeInstanceOf(
      SimulatedWorkerCrashError,
    )
    expect(executeModelStep).toHaveBeenCalledTimes(1)
    expect(executeToolStep).toHaveBeenCalledTimes(1)

    // Attempt 3 replays journaled step 1, adopts committed tool 0 without re-executing, runs model step 2, completes!
    const outcome = await handlers.run(harness.createRunContext('jwt-attempt-3'), runInput)
    expect(outcome.outcome).toBe('completed')
    expect(executeModelStep).toHaveBeenCalledTimes(2)
    expect(executeToolStep).toHaveBeenCalledTimes(1)
    expect(observedToolOps).toEqual([deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 0))])
  })

  it('handles approval denial, approval timeout, and immediate concurrent interrupt during approval wait', async () => {
    // 1. Approval denied -> tool is never executed; model receives denial checkpoint and completes.
    {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])
      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: 'approval-deny-test' },
      })
      const executeToolStep = vi.fn(async () => ({ output: { shouldNeverRun: true } }))
      const executeModelStep = vi
        .fn()
        .mockResolvedValueOnce({
          decision: 'tool_calls' as const,
          toolCalls: [
            {
              toolName: 'deploy.prod',
              arguments: { release: 'v1' },
              effectClass: 'non_idempotent_write' as const,
              requiresApproval: true,
            },
          ],
        })
        .mockImplementationOnce(async (input) => {
          expect(input.transcript[1]).toMatchObject({
            kind: 'tool_result',
            body: { outcome: 'denied', reasonCode: 'approval_denied' },
          })
          return { decision: 'final' as const, text: 'acknowledged denial' }
        })

      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger: createInMemoryManagedOperationLedger(),
        providers: createManagedProviderRegistry([
          {
            provider: 'codex',
            executeModelStep,
            executeToolStep,
            reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
            interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
          },
        ]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })
      const handlers = getHandlers(
        createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
      )
      const harness = createDeterministicRestateHarness({
        key: RUN_UID,
        onStateSet: (state) => {
          if (state.phase === 'WaitingApproval' && state.pendingApproval) {
            const pending = state.pendingApproval
            queueMicrotask(() => {
              void handlers.decideApproval(harness.createSharedContext(), {
                approvalId: pending.approvalId,
                operationId: pending.operationId,
                inputDigest: pending.inputDigest,
                decision: 'denied',
                actorRef: 'operator:bob',
                authorizationReceiptId: AUTH_RECEIPT_1,
                decidedAt: '2026-12-13T22:00:00Z',
                attemptGeneration: pending.attemptGeneration,
              })
            })
          }
        },
      })
      const outcome = await handlers.run(harness.createRunContext(), {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: 'codex',
        specHash: SPEC_HASH,
        initialInputRef,
        limits: { maxSteps: 4, maxToolCalls: 4, approvalTimeoutMs: 60_000, reconciliationWaitMs: 0 },
      })
      expect(outcome.outcome).toBe('completed')
      expect(executeToolStep).not.toHaveBeenCalled()
    }

    // 2. Concurrent interrupt (cancel) arrives during approval wait -> wakes immediately, verifies stop, fences gen 1!
    {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])
      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: 'interrupt-during-approval' },
      })
      const executeToolStep = vi.fn(async () => ({ output: {} }))
      const interruptRun = vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'not_started' as const }))
      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger: createInMemoryManagedOperationLedger(),
        providers: createManagedProviderRegistry([
          {
            provider: 'codex',
            executeModelStep: vi.fn(async () => ({
              decision: 'tool_calls' as const,
              toolCalls: [
                {
                  toolName: 'deploy.prod',
                  arguments: { release: 'v1' },
                  effectClass: 'non_idempotent_write' as const,
                  requiresApproval: true,
                },
              ],
            })),
            executeToolStep,
            reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
            interruptRun,
          },
        ]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })
      const handlers = getHandlers(
        createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
      )
      const harness = createDeterministicRestateHarness({
        key: RUN_UID,
        onStateSet: (state) => {
          if (state.phase === 'WaitingApproval') {
            queueMicrotask(() => {
              void handlers.interrupt(harness.createSharedContext(), {
                commandId: CMD_ID_1,
                mode: 'cancel',
                actorRef: 'operator:alice',
                authorizationReceiptId: AUTH_RECEIPT_1,
                reasonCode: 'operator_cancelled',
                requestedAt: '2026-12-13T22:01:00Z',
              })
            })
          }
        },
      })
      const outcome = await handlers.run(harness.createRunContext(), {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: 'codex',
        specHash: SPEC_HASH,
        initialInputRef,
        limits: { maxSteps: 4, maxToolCalls: 4, approvalTimeoutMs: 60_000, reconciliationWaitMs: 0 },
      })
      expect(outcome).toEqual({
        outcome: 'cancelled',
        phase: 'Cancelled',
        reasonCode: 'operator_cancelled',
        fencedGeneration: 2,
        cleanupVerified: true,
      })
      expect(executeToolStep).not.toHaveBeenCalled()
      expect(interruptRun).toHaveBeenCalledTimes(1)
      expect(fence.getRun(RUN_UID)?.attemptGeneration).toBe(2)
    }

    // 3. Approval timeout fires -> records approval_expired without executing tool.
    {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])
      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: 'approval-timeout' },
      })
      const executeToolStep = vi.fn(async () => ({ output: {} }))
      const executeModelStep = vi
        .fn()
        .mockResolvedValueOnce({
          decision: 'tool_calls' as const,
          toolCalls: [
            {
              toolName: 'deploy.prod',
              arguments: { release: 'v1' },
              effectClass: 'non_idempotent_write' as const,
              requiresApproval: true,
            },
          ],
        })
        .mockImplementationOnce(async (input) => {
          expect(input.transcript[1]).toMatchObject({
            kind: 'tool_result',
            body: { outcome: 'denied', reasonCode: 'approval_expired' },
          })
          return { decision: 'final' as const, text: 'timed out' }
        })
      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger: createInMemoryManagedOperationLedger(),
        providers: createManagedProviderRegistry([
          {
            provider: 'codex',
            executeModelStep,
            executeToolStep,
            reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
            interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
          },
        ]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })
      const handlers = getHandlers(
        createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
      )
      const harness = createDeterministicRestateHarness({ key: RUN_UID, fireTimersImmediately: true })
      const outcome = await handlers.run(harness.createRunContext(), {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: 'codex',
        specHash: SPEC_HASH,
        initialInputRef,
        limits: { maxSteps: 4, maxToolCalls: 4, approvalTimeoutMs: 5_000, reconciliationWaitMs: 0 },
      })
      expect(outcome.outcome).toBe('completed')
      expect(executeToolStep).not.toHaveBeenCalled()
    }
  })

  it('supports pause and resume with writer generation fencing and fails if a checkpoint body is missing on resume', async () => {
    const runPauseResumeCase = async (deleteCheckpointBeforeResume: boolean) => {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])
      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: 'pause-resume-test' },
      })

      let pauseSent = false
      let resumeSent = false
      const generationsSeen: number[] = []
      const executeModelStep = vi
        .fn()
        .mockImplementationOnce(async (input) => {
          generationsSeen.push(input.fence.attemptGeneration)
          return {
            decision: 'tool_calls' as const,
            toolCalls: [
              {
                toolName: 'repo.read',
                arguments: { path: 'a.ts' },
                effectClass: 'read_only' as const,
                requiresApproval: false,
              },
            ],
          }
        })
        .mockImplementationOnce(async (input) => {
          generationsSeen.push(input.fence.attemptGeneration)
          return { decision: 'final' as const, text: 'resumed at generation 2' }
        })

      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger: createInMemoryManagedOperationLedger(),
        providers: createManagedProviderRegistry([
          {
            provider: 'codex',
            executeModelStep,
            executeToolStep: vi.fn(async () => ({ output: { ok: true } })),
            reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
            interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
          },
        ]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })
      const handlers = getHandlers(
        createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
      )
      const harness = createDeterministicRestateHarness({
        key: RUN_UID,
        onStateSet: (state) => {
          if (!pauseSent && state.step === 1 && state.transcriptRefs.length === 1) {
            pauseSent = true
            void handlers.interrupt(harness.createSharedContext(), {
              commandId: CMD_ID_1,
              mode: 'pause',
              actorRef: 'operator:alice',
              authorizationReceiptId: AUTH_RECEIPT_1,
              reasonCode: 'operator_paused',
              requestedAt: '2026-12-13T22:02:00Z',
            })
          }
          if (state.phase === 'Paused' && !resumeSent) {
            resumeSent = true
            if (deleteCheckpointBeforeResume) {
              checkpoints.deleteRaw(scope, state.transcriptRefs[0]!)
            }
            queueMicrotask(() => {
              void handlers.resume(harness.createSharedContext(), {
                commandId: CMD_ID_2,
                pauseEpoch: state.pauseEpoch,
                nextAttemptGeneration: 2,
                actorRef: 'operator:alice',
                authorizationReceiptId: AUTH_RECEIPT_2,
                requestedAt: '2026-12-13T22:03:00Z',
              })
            })
          }
        },
      })

      const outcome = await handlers.run(harness.createRunContext(), {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: 'codex',
        specHash: SPEC_HASH,
        initialInputRef,
        limits: { maxSteps: 4, maxToolCalls: 4, approvalTimeoutMs: 60_000, reconciliationWaitMs: 0 },
      })
      return { outcome, generationsSeen, fence }
    }

    // Intact checkpoints: resumes at attemptGeneration 2 and completes.
    const okRun = await runPauseResumeCase(false)
    expect(okRun.outcome.outcome).toBe('completed')
    if (okRun.outcome.outcome === 'completed') {
      expect(okRun.outcome.attemptGeneration).toBe(2)
    }
    expect(okRun.generationsSeen).toEqual([1, 2])
    expect(okRun.fence.getRun(RUN_UID)?.attemptGeneration).toBe(2)

    // Missing checkpoint body on resume: receipt alone cannot restore missing body -> NeedsReconciliation!
    const missingBodyRun = await runPauseResumeCase(true)
    expect(missingBodyRun.outcome).toMatchObject({
      outcome: 'needs_reconciliation',
      phase: 'NeedsReconciliation',
      reasonCode: 'checkpoint_body_missing',
      attemptGeneration: 1,
    })
  })

  it('blocks blind retry of unknown-outcome writes and supports verified operator reconciliation (adopt or confirmed retry with same operationId)', async () => {
    const runReconcileCase = async (
      mode: 'halt_immediately' | 'confirm_not_started_retry' | 'adopt_verified_result',
    ) => {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])
      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: `unknown-write-${mode}` },
      })

      const observedToolOps: Array<{ operationId: string; generation: number }> = []
      let failFirst = true
      const executeToolStep = vi.fn(async (input) => {
        observedToolOps.push({ operationId: input.operationId, generation: input.fence.attemptGeneration })
        if (failFirst) {
          failFirst = false
          throw new ProviderAmbiguousOutcomeError('network dropped after write dispatch')
        }
        return { output: { committedAfterVerifiedRetry: true } }
      })
      const executeModelStep = vi
        .fn()
        .mockResolvedValueOnce({
          decision: 'tool_calls' as const,
          toolCalls: [
            {
              toolName: 'external.mutate',
              arguments: { id: 'order-1' },
              effectClass: 'non_idempotent_write' as const,
              requiresApproval: false,
            },
          ],
        })
        .mockResolvedValueOnce({ decision: 'final' as const, text: 'done after reconciliation' })

      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger: createInMemoryManagedOperationLedger(),
        providers: createManagedProviderRegistry([
          {
            provider: 'codex',
            executeModelStep,
            executeToolStep,
            reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
            interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
          },
        ]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })
      const handlers = getHandlers(
        createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
      )

      let resolvedUnknown = false
      const harness = createDeterministicRestateHarness({
        key: RUN_UID,
        onStateSet: (state) => {
          if (mode === 'halt_immediately' || resolvedUnknown) return
          if (state.phase === 'NeedsReconciliation' && state.unknownOutcome) {
            resolvedUnknown = true
            const unknown = state.unknownOutcome
            queueMicrotask(() => {
              void (async () => {
                if (mode === 'adopt_verified_result') {
                  const verifiedResultRef = await checkpoints.put(scope, {
                    refId: deriveCheckpointRefId(RUN_UID, unknown.operationId, 'tool_result'),
                    kind: 'tool_result',
                    payload: {
                      toolName: unknown.toolName,
                      outcome: 'completed',
                      output: { reconciledOutOfBand: true },
                    },
                  })
                  await handlers.reconcileUnknownOutcome(harness.createSharedContext(), {
                    operationId: unknown.operationId,
                    inputDigest: unknown.inputDigest,
                    attemptGeneration: unknown.attemptGeneration,
                    action: 'adopt_verified_result',
                    resultRef: verifiedResultRef,
                    nextAttemptGeneration: 2,
                    actorRef: 'operator:alice',
                    authorizationReceiptId: AUTH_RECEIPT_2,
                    decidedAt: '2026-12-13T22:05:00Z',
                  })
                } else {
                  await handlers.reconcileUnknownOutcome(harness.createSharedContext(), {
                    operationId: unknown.operationId,
                    inputDigest: unknown.inputDigest,
                    attemptGeneration: unknown.attemptGeneration,
                    action: 'confirm_not_started_retry',
                    nextAttemptGeneration: 2,
                    actorRef: 'operator:alice',
                    authorizationReceiptId: AUTH_RECEIPT_2,
                    decidedAt: '2026-12-13T22:05:00Z',
                  })
                }
              })()
            })
          }
        },
      })

      const outcome = await handlers.run(harness.createRunContext(), {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: 'codex',
        specHash: SPEC_HASH,
        initialInputRef,
        limits: {
          maxSteps: 4,
          maxToolCalls: 4,
          approvalTimeoutMs: 60_000,
          reconciliationWaitMs: mode === 'halt_immediately' ? 0 : 60_000,
        },
      })
      return { outcome, observedToolOps, executeToolStep }
    }

    // Default fail-closed halt: never repeats unknown-outcome write.
    const halted = await runReconcileCase('halt_immediately')
    expect(halted.outcome).toMatchObject({
      outcome: 'needs_reconciliation',
      phase: 'NeedsReconciliation',
      reasonCode: 'unknown_write_outcome',
      operationId: deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 0)),
    })
    expect(halted.executeToolStep).toHaveBeenCalledTimes(1)

    // Operator confirms not_started -> retries at generation 2 with the EXACT SAME logical operationId!
    const retried = await runReconcileCase('confirm_not_started_retry')
    expect(retried.outcome.outcome).toBe('completed')
    expect(retried.observedToolOps).toEqual([
      { operationId: deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 0)), generation: 1 },
      { operationId: deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 0)), generation: 2 },
    ])

    // Operator adopts verified result -> completes without re-executing tool!
    const adopted = await runReconcileCase('adopt_verified_result')
    expect(adopted.outcome.outcome).toBe('completed')
    expect(adopted.executeToolStep).toHaveBeenCalledTimes(1)
  })

  it('refuses unverified stop as NeedsReconciliation and validates real @restatedev/restate-sdk/fetch endpoint registration + Ed25519 JWT', async () => {
    // 1. Unverified stop cannot claim clean cancellation.
    const checkpoints = createInMemoryManagedCheckpointStore()
    const fence = createInMemoryWorkspaceFenceAuthority([
      {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        invocationId: 'inv_managed_replay_1',
        specHash: SPEC_HASH,
      },
    ])
    const initialInputRef = await checkpoints.put(scope, {
      refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
      kind: 'run_input',
      payload: { task: 'unverified-stop' },
    })
    const backend = createManagedExecutionExecutor({
      checkpoints,
      ledger: createInMemoryManagedOperationLedger(),
      providers: createManagedProviderRegistry([
        {
          provider: 'codex',
          executeModelStep: vi.fn(async () => ({ decision: 'final' as const, text: 'unused' })),
          executeToolStep: vi.fn(async () => ({ output: {} })),
          reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
          interruptRun: vi.fn(async () => ({ stopped: false as const, inFlightOutcome: 'still_running' as const })),
        },
      ]),
      fence,
      authority: { verifyExecution: async () => ({ allowed: true }) },
      approvals: { publish: async () => {} },
    })
    const workflow = createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) })
    const handlers = getHandlers(workflow)
    const harness = createDeterministicRestateHarness({ key: RUN_UID })

    await handlers.interrupt(harness.createSharedContext(), {
      commandId: CMD_ID_1,
      mode: 'cancel',
      actorRef: 'operator:alice',
      authorizationReceiptId: AUTH_RECEIPT_1,
      reasonCode: 'operator_cancelled',
      requestedAt: '2026-12-13T22:00:00Z',
    })

    const outcome = await handlers.run(harness.createRunContext(), {
      namespace: 'agents',
      name: 'managed-run',
      uid: RUN_UID,
      workspaceUid: 'pvc-uid-1',
      attemptGeneration: 1,
      provider: 'codex',
      specHash: SPEC_HASH,
      initialInputRef,
      limits: { maxSteps: 2, maxToolCalls: 2, approvalTimeoutMs: 60_000, reconciliationWaitMs: 0 },
    })
    expect(outcome).toEqual({
      outcome: 'needs_reconciliation',
      phase: 'NeedsReconciliation',
      reasonCode: 'stop_unverified',
      attemptGeneration: 2,
    })

    // 2. Real @restatedev/restate-sdk/fetch endpoint registration & Ed25519 JWT verification!
    const { publicKeyV1, privateKey } = generateRestateIdentityKeyPair()
    const validJwt = await signManagedJwt(privateKey)
    const discoverJwt = await new SignJWT({
      aud: '/discover',
      nbf: Math.floor(Date.now() / 1000) - 5,
      exp: Math.floor(Date.now() / 1000) + 60,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
      .sign(privateKey)

    const endpointHandler = createEndpointHandler({
      services: [workflow],
      identityKeys: [publicKeyV1],
    })

    const discoverResponse = await endpointHandler(
      new Request('http://localhost:9080/discover', {
        method: 'GET',
        headers: {
          accept: 'application/vnd.restate.endpointmanifest.v4+json',
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: discoverJwt,
        },
      }),
    )
    expect(discoverResponse.status).toBe(200)
    const manifest = (await discoverResponse.json()) as {
      services: Array<{ name: string; ty: string; handlers: Array<{ name: string; ty?: string }> }>
    }
    const managedSvc = manifest.services.find((svc) => svc.name === 'ManagedAgentRunExecution')
    expect(managedSvc?.ty).toBe('WORKFLOW')
    expect(managedSvc?.handlers.map((h) => h.name).sort()).toEqual([
      'decideApproval',
      'interrupt',
      'reconcileUnknownOutcome',
      'resume',
      'run',
      'status',
    ])

    const unauthInvoke = await endpointHandler(
      new Request(`http://localhost:9080${RESTATE_MANAGED_EXECUTION_INVOKE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.restate.invocation.v5' },
        body: new Uint8Array(),
      }),
    )
    expect(unauthInvoke.status).toBe(401)

    const authInvoke = await endpointHandler(
      new Request(`http://localhost:9080${RESTATE_MANAGED_EXECUTION_INVOKE_PATH}`, {
        method: 'POST',
        headers: {
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: validJwt,
          'content-type': 'application/vnd.restate.invocation.v5',
        },
        body: new Uint8Array(),
      }),
    )
    expect(authInvoke.status).not.toBe(401)
    expect(deriveApprovalId(RUN_UID, deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 0)), SPEC_HASH)).toMatch(
      /^apr_[a-f0-9]{32}$/,
    )
  })

  it('fences live writer workspace or generation drift mid-run and rejects receipt-only adoption of a missing body', async () => {
    // 1. Live writer fence drift mid-run -> stops immediately before executing step 2.
    {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])
      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: 'fence-drift-test' },
      })
      const executeModelStep = vi.fn(async () => ({
        decision: 'tool_calls' as const,
        toolCalls: [
          {
            toolName: 'repo.read',
            arguments: { path: 'a.ts' },
            effectClass: 'read_only' as const,
            requiresApproval: false,
          },
        ],
      }))
      const executeToolStep = vi.fn(async () => {
        // External recovery advances the workspace writer fence to generation 2 before model step 2 runs.
        fence.updateRun(RUN_UID, { attemptGeneration: 2 })
        return { output: { ok: true } }
      })
      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger: createInMemoryManagedOperationLedger(),
        providers: createManagedProviderRegistry([
          {
            provider: 'codex',
            executeModelStep,
            executeToolStep,
            reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
            interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
          },
        ]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })
      const handlers = getHandlers(
        createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
      )
      const harness = createDeterministicRestateHarness({ key: RUN_UID })

      const outcome = await handlers.run(harness.createRunContext(), {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: 'codex',
        specHash: SPEC_HASH,
        initialInputRef,
        limits: { maxSteps: 4, maxToolCalls: 4, approvalTimeoutMs: 60_000, reconciliationWaitMs: 0 },
      })
      expect(outcome).toEqual({
        outcome: 'stopped',
        phase: 'Stopped',
        reasonCode: 'stale_attempt_generation',
        attemptGeneration: 1,
      })
      expect(executeModelStep).toHaveBeenCalledTimes(1)
      expect(executeToolStep).toHaveBeenCalledTimes(1)
    }

    // 2. Operator tries adopt_verified_result with a receipt whose backing body was deleted -> NeedsReconciliation(checkpoint_body_missing).
    {
      const checkpoints = createInMemoryManagedCheckpointStore()
      const fence = createInMemoryWorkspaceFenceAuthority([
        {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          invocationId: 'inv_managed_replay_1',
          specHash: SPEC_HASH,
        },
      ])
      const initialInputRef = await checkpoints.put(scope, {
        refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
        kind: 'run_input',
        payload: { task: 'receipt-only-adopt-must-fail' },
      })
      const backend = createManagedExecutionExecutor({
        checkpoints,
        ledger: createInMemoryManagedOperationLedger(),
        providers: createManagedProviderRegistry([
          {
            provider: 'codex',
            executeModelStep: vi.fn(async () => ({
              decision: 'tool_calls' as const,
              toolCalls: [
                {
                  toolName: 'external.mutate',
                  arguments: { id: 'x' },
                  effectClass: 'non_idempotent_write' as const,
                  requiresApproval: false,
                },
              ],
            })),
            executeToolStep: vi.fn(async () => {
              throw new ProviderAmbiguousOutcomeError('unknown')
            }),
            reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
            interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
          },
        ]),
        fence,
        authority: { verifyExecution: async () => ({ allowed: true }) },
        approvals: { publish: async () => {} },
      })
      const handlers = getHandlers(
        createManagedAgentRunExecution({ client: createDirectManagedExecutionClient(backend) }),
      )
      let sent = false
      const harness = createDeterministicRestateHarness({
        key: RUN_UID,
        onStateSet: (state) => {
          if (!sent && state.phase === 'NeedsReconciliation' && state.unknownOutcome) {
            sent = true
            const unknown = state.unknownOutcome
            queueMicrotask(() => {
              void (async () => {
                const ghostRef = await checkpoints.put(scope, {
                  refId: deriveCheckpointRefId(RUN_UID, unknown.operationId, 'tool_result'),
                  kind: 'tool_result',
                  payload: { toolName: unknown.toolName, outcome: 'completed', output: { ok: true } },
                })
                // Delete the backing body before attempting adoption!
                checkpoints.deleteRaw(scope, ghostRef)
                await handlers.reconcileUnknownOutcome(harness.createSharedContext(), {
                  operationId: unknown.operationId,
                  inputDigest: unknown.inputDigest,
                  attemptGeneration: unknown.attemptGeneration,
                  action: 'adopt_verified_result',
                  resultRef: ghostRef,
                  nextAttemptGeneration: 2,
                  actorRef: 'operator:alice',
                  authorizationReceiptId: AUTH_RECEIPT_2,
                  decidedAt: '2026-12-13T22:05:00Z',
                })
              })()
            })
          }
        },
      })
      const outcome = await handlers.run(harness.createRunContext(), {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        provider: 'codex',
        specHash: SPEC_HASH,
        initialInputRef,
        limits: { maxSteps: 4, maxToolCalls: 4, approvalTimeoutMs: 60_000, reconciliationWaitMs: 60_000 },
      })
      expect(outcome).toMatchObject({
        outcome: 'needs_reconciliation',
        phase: 'NeedsReconciliation',
        reasonCode: 'checkpoint_body_missing',
        operationId: deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 0)),
        attemptGeneration: 1,
      })

      // 3. Mismatched workflow key or raw prompt field rejected immediately with TerminalError(400).
      const mismatchedHarness = createDeterministicRestateHarness({ key: '99999999-2222-4333-8444-555555555555' })
      await expect(
        handlers.run(mismatchedHarness.createRunContext(), {
          namespace: 'agents',
          name: 'managed-run',
          uid: RUN_UID,
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          provider: 'codex',
          specHash: SPEC_HASH,
          initialInputRef,
          limits: { maxSteps: 2, maxToolCalls: 2, approvalTimeoutMs: 60_000, reconciliationWaitMs: 0 },
        }),
      ).rejects.toBeInstanceOf(restate.TerminalError)
    }
  })
})
