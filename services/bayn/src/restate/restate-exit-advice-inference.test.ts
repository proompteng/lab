import { describe, expect, test } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { Duration, Effect, Fiber, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { operationalError } from '../errors'

import type { ExecutionControllerState } from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { exitAdviceCompletedEventId } from '../execution/events'
import { canonicalHashV1Result } from '../hash'
import { JevClient, JevError } from '../jev/client'
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel } from '../jev/contract'
import {
  buildJevExitAdviceRequest,
  computeJevExitAdviceSnapshotId,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdvicePolicyHash,
  JevExitAdviceStore,
  makeJevExitAdviceEvaluationRequest,
  prepareJevExitAdviceQuote,
  type ExitAdviceInferenceCompletion,
  type ExitAdviceStepDispatch,
  type JevExitAdviceExecutionClaim,
  type JevExitAdviceFacts,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../jev/exit-advice'
import { executeJevExitAdviceInference } from '../jev/exit-consultation'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from '../jev/protocol'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import {
  executionActivationAuthorizationHash,
  makeBaynExecutionController,
  type ExecutionControllerConfig,
  type NativeExecutionRuntime,
} from './restate-execution-controller'
import {
  exitAdviceCompletionWakeIdempotencyKey,
  exitAdviceDispatchIdempotencyKey,
  makeBaynExitAdviceInference,
  type ExitAdviceInferenceDispatch,
  type ExitAdviceInferenceRuntime,
} from './restate-exit-advice-inference'

const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
const controllerKey = 'a'.repeat(64)
const planHash = 'b'.repeat(64)
const sourceRevision = 'c'.repeat(40)
const token = Buffer.alloc(32, 9).toString('base64url')
const config: ExecutionControllerConfig = {
  controllerKey,
  planHash,
  sourceRevision,
  operationTimeoutMs: 30_000,
}

const makeQuote = (symbol: string, bidPrice: number, askPrice: number, eventAt: string): IntradayQuote => ({
  provider: 'alpaca',
  universeId: 'test',
  universeSymbolHash: '0'.repeat(64),
  feed: 'iex',
  marketSession: 'regular',
  delayClass: 'real_time_exchange_only',
  symbol,
  eventAt,
  ingestedAt: eventAt,
  sourceTopic: 'quotes',
  sourcePartition: 0,
  sourceOffset: '1',
  schemaVersion: 1,
  bidPrice,
  bidSize: 500,
  askPrice,
  askSize: 500,
})

const makeBars = (symbol: string, startIso: string, closes: readonly number[]): IntradayBar[] => {
  const startMs = Date.parse(startIso)
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    const high = Math.max(open, close) + 0.05
    const low = Math.min(open, close) - 0.05
    const eventAt = new Date(startMs + idx * 60_000).toISOString()
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt,
      ingestedAt: new Date(startMs + (idx + 1) * 60_000).toISOString(),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high,
      low,
      close,
      volume: 1000,
      vwap: (high + low + close) / 3,
      tradeCount: '10',
    }
  })
}

const buildSampleDispatch = () => {
  const fillAt = '2026-09-04T14:31:00.000Z'
  const checkpointMinuteEndAt = '2026-09-04T14:47:00.000Z'
  const observedAt = '2026-09-04T14:47:10.000Z'
  const expiresAt = '2026-09-04T14:47:20.000Z'
  const exitAt = '2026-09-04T17:00:00.000Z'
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const symbol = native.portfolio.entryFills[0]!.symbol
  const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
  const short = isShortExitPlan(exitPlan)
  const entryPrice =
    Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) / 1_000_000
  const closes = Array.from({ length: 16 }, (_, i) =>
    short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
  )
  const bars = makeBars(symbol, fillAt, closes)
  const lastClose = closes.at(-1)!
  const quote = makeQuote(symbol, lastClose - 0.01, lastClose + 0.01, observedAt)
  const contextSnapshotId = '9'.repeat(64)
  const contextSnapshot = {
    bars,
    quotes: [quote],
    trades: [],
    latestQuotes: { [symbol]: quote },
    manifest: { rangeEndAt: checkpointMinuteEndAt, snapshotId: contextSnapshotId },
  } as unknown as StrategyMarketSnapshot
  const portfolio = native.portfolio
  const facts: JevExitAdviceFacts = Result.getOrThrow(
    prepareJevExitAdviceQuote({
      portfolio,
      exitPlan,
      protocol: v60,
      symbol,
      observedAt,
      exitAt,
      quote,
    }),
  ).withMarketContext(contextSnapshot)
  const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
  const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
  const cycleId = '1'.repeat(64)
  const authorityGenerationHash = '2'.repeat(64)
  const entryDecisionHash = portfolio.entryDecisionHash
  const snapshotId = Result.getOrThrow(
    computeJevExitAdviceSnapshotId({
      cycleId,
      entryDecisionHash,
      symbol,
      checkpointMinuteEndAt,
      contextSnapshotId,
      factsHash,
    }),
  )
  const evaluation = Result.getOrThrow(
    makeJevExitAdviceEvaluationRequest({
      cycleId,
      authorityGenerationHash,
      snapshotId,
      symbol,
      observedAt,
      expiresAt,
      requestHash: built.requestHash,
      request: built.request,
    }),
  )
  const stepDispatch: ExitAdviceStepDispatch = {
    schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
    cycleId,
    entryDecisionHash,
    authorityGenerationHash,
    symbol,
    checkpointMinuteEndAt,
    observedAt,
    requestId: evaluation.requestId,
    requestHash: evaluation.requestHash,
    expiresAt: evaluation.expiresAt,
    optionalCutoffAt: expiresAt,
    safetyDeadlineAt: '2026-09-04T16:59:00.000Z',
    holdValidUntil: '2026-09-04T14:49:00.000Z',
    contextSnapshotId,
    factsHash,
    policyHash: jevExitAdvicePolicyHash,
    facts,
  }
  const command: ExitAdviceInferenceDispatch = {
    ...stepDispatch,
    schemaVersion: 'bayn.exit-advice-dispatch.v1',
    controllerKey,
    epoch: 2,
    sequence: 10,
    sourceRevision,
  }
  return { evaluation, stepDispatch, command, observedAt }
}

const makeInferenceResponse = (
  request: ReturnType<typeof buildSampleDispatch>['evaluation']['request'],
  at: string,
  action: 'EXIT' | 'HOLD',
) => {
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const partQuestion = request.questions[q.participationQuality]
  const legend =
    partQuestion?.type === 'score'
      ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
      : {}
  const regime =
    action === 'EXIT'
      ? { favorable_continuation: 0.05, orderly_pullback: 0.05, stalled_drift: 0.15, adverse_reversal: 0.75 }
      : { favorable_continuation: 0.65, orderly_pullback: 0.2, stalled_drift: 0.1, adverse_reversal: 0.05 }
  const choice = action === 'EXIT' ? 'adverse_reversal' : 'favorable_continuation'
  const probs = { '0': 0.4, '1': 0.45, '2': 0.1, '3': 0.05, '4': 0 }
  const raw = {
    model: jevModel,
    answers: {
      [q.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
      [q.trajectoryRegime]: { type: 'choice', choice, confidence: 0.85, probabilities: regime },
      [q.thesisIntact]: { type: 'noul', noul: action === 'EXIT' ? 0.15 : 0.75 },
      [q.adverseReversalConfirmed]: { type: 'noul', noul: action === 'EXIT' ? 0.85 : 0.15 },
      [q.continuationLikely]: { type: 'noul', noul: action === 'EXIT' ? 0.15 : 0.75 },
      [q.participationQuality]: {
        type: 'score',
        score: Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0),
        confidence: 0.9,
        probabilities: probs,
        legend,
      },
      [q.winnerExhaustion]: { type: 'noul', noul: 0.2 },
    },
    usage: { input_tokens: 410, output_tokens: 28 },
  }
  const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
  const requestHash = Result.getOrThrow(canonicalHashV1Result(request))
  const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
  return {
    requestHash,
    responseHash,
    startedAt: at,
    completedAt: at,
    response: authenticateJevResponse(requestHash, responseHash, decoded),
  }
}

const makeEvaluateHandler = (runtime: ExitAdviceInferenceRuntime, overrideConfig: ExecutionControllerConfig = config) =>
  (
    makeBaynExitAdviceInference(overrideConfig, runtime) as unknown as {
      service: { evaluate: (ctx: restate.Context, input: unknown) => Promise<void> }
    }
  ).service.evaluate

describe('BaynExitAdviceInference stateless Restate worker', () => {
  test('executes Jev MANAGE HTTP off the exclusive controller lock, persists outcome, and wakes controller with epoch/sequence fencing', async () => {
    const sample = buildSampleDispatch()
    const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
    let jevCalls = 0
    let controllerLockHeld = false
    let jevSawLockHeld = false

    const claimedIds = new Set<string>()
    const store: JevExitAdviceStore['Service'] = {
      readPositionHistory: () => Effect.succeed({ evaluationCount: 1, latestCheckpointMinuteEndAt: null }),
      claimRequest: () => Effect.succeed('CLAIMED'),
      recordOutcome: (input) =>
        Effect.sync(() => {
          recorded.push(input)
        }),
      claimExecution: ({ request }) =>
        Effect.sync((): JevExitAdviceExecutionClaim => {
          const done = recorded.find((r) => r.request.requestId === request.requestId)
          if (done !== undefined) {
            return {
              status: 'ALREADY_RECORDED',
              recordedOutcome: {
                action: done.action,
                subreason: done.subreason,
                receiptHash: done.receipt.receiptHash,
                completedAt: done.receipt.completedAt,
                outcomeStatus: done.receipt.outcome.status,
              },
            }
          }
          if (claimedIds.has(request.requestId)) return { status: 'ALREADY_CLAIMED_UNRECORDED' }
          claimedIds.add(request.requestId)
          return { status: 'CLAIMED' }
        }),
    }

    const client: JevClient['Service'] = {
      evaluate: (req) =>
        Effect.sync(() => {
          jevCalls += 1
          jevSawLockHeld = controllerLockHeld
          expect(req).toEqual(sample.evaluation.request)
          return makeInferenceResponse(sample.evaluation.request, '2026-09-04T14:47:11.000Z', 'EXIT')
        }),
    }

    let state: ExecutionControllerState = {
      schemaVersion: 1,
      active: true,
      epoch: 2,
      planHash,
      sourceRevision,
      initialSequence: 0,
      nextSequence: 10,
    }
    const sends: Array<{
      readonly service: string
      readonly method: string
      readonly key?: string
      readonly parameter: unknown
      readonly idempotencyKey?: string
    }> = []
    const seenKeys = new Set<string>()
    const dedupSend = (delivery: (typeof sends)[number]) => {
      const k = `${delivery.service}:${delivery.method}:${delivery.idempotencyKey ?? ''}`
      if (seenKeys.has(k)) return
      seenKeys.add(k)
      sends.push(delivery)
    }

    const controller = makeBaynExecutionController(
      {
        ...config,
        activationAuthorizationHash: Result.getOrThrow(executionActivationAuthorizationHash(token)),
      },
      {
        prepareActivation: async () => undefined,
        projectState: async () => undefined,
        log: async () => undefined,
        advance: async () => {
          controllerLockHeld = true
          try {
            return {
              completedAt: '2026-09-04T14:47:10.050Z',
              observationSummary: {
                schemaVersion: 'bayn.execution-advance-observation-summary.v1',
                result: 'SUCCESS',
                outcome: 'RECOVERED',
                recoveryAction: 'WAITING',
                waitReason: 'JEV_POSITION_HELD',
                hasHeldPositionEvidence: true,
                hasPositionMarks: true,
              },
              exitAdviceDispatches: [sample.stepDispatch],
              outcome: {
                _tag: ExecutionControllerOutcome.Waiting,
                receiptHash: 'e'.repeat(64),
                nextDelayMs: 60_000,
              },
            }
          } finally {
            controllerLockHeld = false
          }
        },
      } satisfies NativeExecutionRuntime,
      [],
      { currentTimeMillisUnsafe: () => Date.parse('2026-09-04T14:47:10.050Z') },
    ) as unknown as {
      object: {
        tick: (ctx: restate.ObjectContext, input: unknown) => Promise<void>
        wake: (ctx: restate.ObjectContext, input: unknown) => Promise<void>
      }
    }

    const controllerCtx = {
      key: controllerKey,
      get: async (key: string) => (key === 'controller' ? state : null),
      set: (key: string, next: ExecutionControllerState) => {
        if (key === 'controller') state = next
      },
      clear: () => undefined,
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      date: { now: async () => Date.parse('2026-09-04T14:47:12.050Z') },
      request: () => ({ id: 'tick-10', attemptCompletedSignal: new AbortController().signal }),
      genericSend: dedupSend,
      console: { warn: () => undefined },
    } as unknown as restate.ObjectContext

    // Step 1: Controller tick completes immediately without calling Jev HTTP and dispatches BaynExitAdviceInference.
    await controller.object.tick(controllerCtx, {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: 2,
      sequence: 10,
    })
    expect(jevCalls).toBe(0)
    expect(state.nextSequence).toBe(11)
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      service: 'BaynExitAdviceInference',
      method: 'evaluate',
      idempotencyKey: exitAdviceDispatchIdempotencyKey(2, sample.evaluation.requestId),
      parameter: {
        schemaVersion: 'bayn.exit-advice-dispatch.v1',
        controllerKey,
        epoch: 2,
        sequence: 10,
        sourceRevision,
        requestId: sample.evaluation.requestId,
      },
    })

    // Step 2: Stateless BaynExitAdviceInference runs Jev HTTP completely off the controller lock.
    const workerSends: typeof sends = []
    const worker = makeEvaluateHandler({
      executeExitAdvice: (cmd) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.000Z'))
            return yield* executeJevExitAdviceInference(
              { ...cmd, schemaVersion: 'bayn.exit-advice-step-dispatch.v1' },
              { fence: { controllerKey: cmd.controllerKey, planHash, epoch: cmd.epoch } },
            )
          }).pipe(
            Effect.provideService(JevExitAdviceStore, store),
            Effect.provideService(JevClient, client),
            Effect.provide(TestClock.layer()),
          ),
        ),
    })

    await worker(
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: (typeof sends)[number]) => workerSends.push(delivery),
      } as unknown as restate.Context,
      sends[0]!.parameter,
    )

    expect(jevCalls).toBe(1)
    expect(jevSawLockHeld).toBe(false)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.action).toBe('EXIT')
    expect(recorded[0]!.facts).toBeDefined()
    expect(workerSends).toHaveLength(1)
    expect(workerSends[0]).toMatchObject({
      service: 'BaynExecutionController',
      method: 'wake',
      key: controllerKey,
      idempotencyKey: exitAdviceCompletionWakeIdempotencyKey(2, sample.evaluation.requestId),
      parameter: {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'ExitAdviceCompleted',
        epoch: 2,
        sequence: 10,
        requestId: sample.evaluation.requestId,
        cycleId: sample.stepDispatch.cycleId,
        authorityGenerationHash: sample.stepDispatch.authorityGenerationHash,
        symbol: sample.stepDispatch.symbol,
        action: 'EXIT',
      },
    })

    // Step 3: Replaying the same dispatch is idempotent (recordedOutcome prevents a second Jev HTTP call)
    // and produces the exact same wake idempotency key.
    await worker(
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: (typeof sends)[number]) => workerSends.push(delivery),
      } as unknown as restate.Context,
      sends[0]!.parameter,
    )
    expect(jevCalls).toBe(1)
    expect(workerSends[1]!.idempotencyKey).toBe(workerSends[0]!.idempotencyKey)

    // Step 4: Controller wake schedules immediate tick(epoch=2, sequence=11) to act on recorded EXIT.
    sends.length = 0
    seenKeys.clear()
    await controller.object.wake(controllerCtx, workerSends[0]!.parameter)
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      service: 'BaynExecutionController',
      method: 'tick',
      key: controllerKey,
      parameter: { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 2, sequence: 11 },
      idempotencyKey: 'bayn-execution-wake-2-11',
    })
  })

  test('duplicate dispatch idempotency keys deduplicate EXIT wakes with servicePrefix and HOLD skips wake', async () => {
    const sample = buildSampleDispatch()
    const prefixedConfig: ExecutionControllerConfig = { ...config, servicePrefix: 'sleeve-4' }
    const accepted = new Map<string, unknown>()
    const dedupSend = (delivery: {
      readonly service: string
      readonly method: string
      readonly idempotencyKey?: string
    }) => {
      const k = `${delivery.service}:${delivery.method}:${delivery.idempotencyKey ?? ''}`
      if (!accepted.has(k)) accepted.set(k, delivery)
    }
    const exitCompletion: ExitAdviceInferenceCompletion = {
      schemaVersion: 'bayn.exit-advice-completion.v1',
      status: 'Completed',
      requestId: sample.command.requestId,
      cycleId: sample.command.cycleId,
      authorityGenerationHash: sample.command.authorityGenerationHash,
      symbol: sample.command.symbol,
      action: 'EXIT',
      subreason: 'FAILED_THESIS',
      receiptHash: '8'.repeat(64),
      expiresAt: sample.command.expiresAt,
      completedAt: '2026-09-04T14:47:12.000Z',
      outcomeStatus: 'RECEIVED',
    }
    const exitWorker = makeEvaluateHandler({ executeExitAdvice: async () => exitCompletion }, prefixedConfig)
    const ctx = {
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      request: () => ({ attemptCompletedSignal: new AbortController().signal }),
      genericSend: dedupSend,
    } as unknown as restate.Context

    await exitWorker(ctx, sample.command)
    await exitWorker(ctx, sample.command)
    expect(accepted.size).toBe(1)
    const wake = [...accepted.values()][0]
    expect(wake).toMatchObject({
      service: 'sleeve-4-BaynExecutionController',
      method: 'wake',
      idempotencyKey: exitAdviceCompletionWakeIdempotencyKey(2, sample.command.requestId),
      parameter: {
        _tag: 'ExitAdviceCompleted',
        action: 'EXIT',
      },
    })

    // HOLD outcomes do not trigger an immediate extra controller wake tick.
    const holdSends: unknown[] = []
    const holdCompletion: ExitAdviceInferenceCompletion = {
      ...exitCompletion,
      action: 'HOLD',
      subreason: null,
    }
    const holdWorker = makeEvaluateHandler({ executeExitAdvice: async () => holdCompletion }, prefixedConfig)
    await holdWorker(
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: unknown) => holdSends.push(delivery),
      } as unknown as restate.Context,
      sample.command,
    )
    expect(holdSends).toEqual([])
  })

  test('stale epoch and stale authority generation fence both worker execution and controller wakes safely', async () => {
    const sample = buildSampleDispatch()
    const sends: unknown[] = []
    const worker = makeEvaluateHandler({
      executeExitAdvice: async (cmd) => ({
        schemaVersion: 'bayn.exit-advice-completion.v1',
        status: 'Fenced',
        requestId: cmd.requestId,
        cycleId: cmd.cycleId,
        authorityGenerationHash: cmd.authorityGenerationHash,
        symbol: cmd.symbol,
        reason: 'stale-authority',
        completedAt: '2026-09-04T14:47:11.000Z',
      }),
    })
    await worker(
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: unknown) => sends.push(delivery),
      } as unknown as restate.Context,
      sample.command,
    )
    expect(sends).toEqual([])

    // Verify controller wake rejects stale epoch, out-of-order/future sequence, and tampered eventId.
    const state: ExecutionControllerState = {
      schemaVersion: 1,
      active: true,
      epoch: 3,
      planHash,
      sourceRevision,
      initialSequence: 0,
      nextSequence: 11,
    }
    const controllerSends: unknown[] = []
    const controller = makeBaynExecutionController(
      {
        ...config,
        activationAuthorizationHash: Result.getOrThrow(executionActivationAuthorizationHash(token)),
      },
      {
        prepareActivation: async () => undefined,
        projectState: async () => undefined,
        log: async () => undefined,
        advance: async () => {
          throw new Error('must not advance')
        },
      },
    ) as unknown as {
      object: { wake: (ctx: restate.ObjectContext, input: unknown) => Promise<void> }
    }
    const controllerCtx = {
      key: controllerKey,
      get: async (key: string) => (key === 'controller' ? state : null),
      set: () => undefined,
      clear: () => undefined,
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      date: { now: async () => Date.parse('2026-09-04T14:47:12.000Z') },
      request: () => ({ id: 'wake-test', attemptCompletedSignal: new AbortController().signal }),
      genericSend: (delivery: unknown) => controllerSends.push(delivery),
      console: { warn: () => undefined },
    } as unknown as restate.ObjectContext

    const completedAt = '2026-09-04T14:47:12.000Z'
    const baseWake = {
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'ExitAdviceCompleted',
      sourceRevision,
      eventId: exitAdviceCompletedEventId(sample.command.requestId, 'EXIT', completedAt),
      epoch: 2, // stale epoch (< 3)
      sequence: 10,
      requestId: sample.command.requestId,
      cycleId: sample.command.cycleId,
      authorityGenerationHash: sample.command.authorityGenerationHash,
      symbol: sample.command.symbol,
      action: 'EXIT',
      expiresAt: sample.command.expiresAt,
      completedAt,
    }
    await controller.object.wake(controllerCtx, baseWake)
    expect(controllerSends).toEqual([])

    // Out-of-order/future sequence (>= state.nextSequence) must also be ignored safely.
    await controller.object.wake(controllerCtx, { ...baseWake, epoch: 3, sequence: 11 })
    expect(controllerSends).toEqual([])

    // Tampered eventId fails closed with TerminalError.
    const tampered = await controller.object
      .wake(controllerCtx, { ...baseWake, epoch: 3, sequence: 10, eventId: '0'.repeat(64) })
      .catch((cause: unknown) => cause)
    expect(tampered).toBeInstanceOf(restate.TerminalError)
    expect(controllerSends).toEqual([])
  })

  test('Jev HTTP failure or timeout records safe HOLD without wedging the controller', async () => {
    const sample = buildSampleDispatch()
    const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
    const store: JevExitAdviceStore['Service'] = {
      readPositionHistory: () => Effect.succeed({ evaluationCount: 1, latestCheckpointMinuteEndAt: null }),
      claimRequest: () => Effect.succeed('CLAIMED'),
      recordOutcome: (input) =>
        Effect.sync(() => {
          recorded.push(input)
        }),
      claimExecution: () => Effect.succeed({ status: 'CLAIMED' }),
    }
    const timeoutClient: JevClient['Service'] = {
      evaluate: () =>
        Effect.fail(
          new JevError({
            failure: JevFailure.Timeout,
            message: 'Jev MANAGE timed out in stateless worker',
          }),
        ),
    }

    const sends: unknown[] = []
    const worker = makeEvaluateHandler({
      executeExitAdvice: (cmd) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.000Z'))
            return yield* executeJevExitAdviceInference(
              { ...cmd, schemaVersion: 'bayn.exit-advice-step-dispatch.v1' },
              { fence: { controllerKey: cmd.controllerKey, planHash, epoch: cmd.epoch } },
            )
          }).pipe(
            Effect.provideService(JevExitAdviceStore, store),
            Effect.provideService(JevClient, timeoutClient),
            Effect.provide(TestClock.layer()),
          ),
        ),
    })

    await worker(
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: unknown) => sends.push(delivery),
      } as unknown as restate.Context,
      sample.command,
    )

    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.action).toBe('HOLD')
    expect(recorded[0]!.receipt.outcome.status).toBe('FAILED')
    // HOLD fallback outcomes skip waking the controller immediately.
    expect(sends).toEqual([])
  })

  test('foreign account, malformed dispatch, and unknown claim are terminal while foreign sourceRevision is ignored cleanly', async () => {
    const sample = buildSampleDispatch()
    let calls = 0
    let wakes = 0
    const handler = makeEvaluateHandler({
      executeExitAdvice: async () => {
        calls += 1
        return null
      },
    })
    const ctx = {
      run: async <A>(_name: string, action: () => Promise<A>) => action(),
      request: () => ({ attemptCompletedSignal: new AbortController().signal }),
      genericSend: () => {
        wakes += 1
      },
    } as unknown as restate.Context

    const malformed = await handler(ctx, { ...sample.command, requestId: 'bad' }).catch((c: unknown) => c)
    const wrongAccount = await handler(ctx, { ...sample.command, controllerKey: 'f'.repeat(64) }).catch(
      (c: unknown) => c,
    )
    const wrongSource = await handler(ctx, { ...sample.command, sourceRevision: 'f'.repeat(40) })
    expect(malformed).toBeInstanceOf(restate.TerminalError)
    expect(wrongAccount).toBeInstanceOf(restate.TerminalError)
    expect(wrongSource).toBeUndefined()
    expect(calls).toBe(0)

    const unknownClaim = await handler(ctx, sample.command).catch((c: unknown) => c)
    expect(unknownClaim).toBeInstanceOf(restate.TerminalError)
    expect(String(unknownClaim)).toContain('durable claim')
    expect(calls).toBe(1)
    expect(wakes).toBe(0)
  })

  test('cross-pod negative clock skew waits out bounded skew (<= 250ms) and refuses large skew (> 250ms) before claim or Jev call', async () => {
    const sample = buildSampleDispatch()
    const observedMs = Date.parse(sample.evaluation.observedAt)

    // Case 1: Bounded 120ms negative clock skew sleeps 121ms, then claims and calls Jev cleanly with startedAt >= observedAt.
    let smallSkewClaims = 0
    let smallSkewCalls = 0
    const smallSkewRecorded: JevExitAdviceStoreRecordOutcomeInput[] = []
    const smallSkewStore: JevExitAdviceStore['Service'] = {
      readPositionHistory: () => Effect.succeed({ evaluationCount: 0, latestCheckpointMinuteEndAt: null }),
      claimRequest: () => Effect.succeed('CLAIMED'),
      claimExecution: () =>
        Effect.sync(() => {
          smallSkewClaims += 1
          return { status: 'CLAIMED' as const }
        }),
      recordOutcome: (input) =>
        Effect.sync(() => {
          smallSkewRecorded.push(input)
        }),
    }
    const smallSkewClient: JevClient['Service'] = {
      evaluate: () =>
        Effect.sync(() => {
          smallSkewCalls += 1
          return makeInferenceResponse(sample.evaluation.request, new Date(observedMs + 1).toISOString(), 'EXIT')
        }),
    }

    const smallSkewCompletion = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(observedMs - 120)
        const fiber = yield* Effect.forkChild(
          executeJevExitAdviceInference(sample.stepDispatch, {
            fence: { controllerKey, planHash, epoch: 2 },
          }),
        )
        yield* TestClock.adjust(Duration.millis(121))
        return yield* Fiber.join(fiber)
      }).pipe(
        Effect.provideService(JevExitAdviceStore, smallSkewStore),
        Effect.provideService(JevClient, smallSkewClient),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(smallSkewClaims).toBe(1)
    expect(smallSkewCalls).toBe(1)
    expect(smallSkewRecorded).toHaveLength(1)
    expect(smallSkewRecorded[0]!.receipt.startedAt).toBe(new Date(observedMs + 1).toISOString())
    expect(smallSkewCompletion).toMatchObject({
      status: 'Completed',
      action: 'EXIT',
      requestId: sample.evaluation.requestId,
    })

    // Case 2: Large 500ms negative clock skew refuses before claiming DB slot or calling Jev (0 claims, 0 HTTP calls, 0 wakes).
    let largeSkewClaims = 0
    let largeSkewCalls = 0
    let largeSkewRecordCalls = 0
    const largeSkewStore: JevExitAdviceStore['Service'] = {
      ...smallSkewStore,
      claimExecution: () =>
        Effect.sync(() => {
          largeSkewClaims += 1
          return { status: 'CLAIMED' as const }
        }),
      recordOutcome: () =>
        Effect.sync(() => {
          largeSkewRecordCalls += 1
        }),
    }
    const largeSkewClient: JevClient['Service'] = {
      evaluate: () =>
        Effect.sync(() => {
          largeSkewCalls += 1
          return makeInferenceResponse(sample.evaluation.request, sample.evaluation.observedAt, 'EXIT')
        }),
    }

    const largeSkewSends: unknown[] = []
    const worker = makeEvaluateHandler({
      executeExitAdvice: (cmd) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(observedMs - 500)
            return yield* executeJevExitAdviceInference(
              { ...cmd, schemaVersion: 'bayn.exit-advice-step-dispatch.v1' },
              { fence: { controllerKey: cmd.controllerKey, planHash, epoch: cmd.epoch } },
            )
          }).pipe(
            Effect.provideService(JevExitAdviceStore, largeSkewStore),
            Effect.provideService(JevClient, largeSkewClient),
            Effect.provide(TestClock.layer()),
          ),
        ),
    })

    await worker(
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: unknown) => largeSkewSends.push(delivery),
      } as unknown as restate.Context,
      sample.command,
    )

    expect(largeSkewClaims).toBe(0)
    expect(largeSkewCalls).toBe(0)
    expect(largeSkewRecordCalls).toBe(0)
    expect(largeSkewSends).toEqual([])
  })

  test('recordOutcome conflict recovers committed EXIT outcome and still emits ExitAdviceCompleted wake', async () => {
    const sample = buildSampleDispatch()
    const committedReceiptHash = '7'.repeat(64)
    const committedCompletedAt = '2026-09-04T14:47:11.250Z'
    let claimCalls = 0
    let jevCalls = 0

    const racingStore: JevExitAdviceStore['Service'] = {
      readPositionHistory: () => Effect.succeed({ evaluationCount: 1, latestCheckpointMinuteEndAt: null }),
      claimRequest: () => Effect.succeed('CLAIMED'),
      claimExecution: () =>
        Effect.sync(() => {
          claimCalls += 1
          // First call claims execution; reconciliation call after recordOutcome conflict observes committed EXIT.
          if (claimCalls === 1) return { status: 'CLAIMED' as const }
          return {
            status: 'ALREADY_RECORDED' as const,
            recordedOutcome: {
              action: 'EXIT' as const,
              subreason: 'FAILED_THESIS' as const,
              receiptHash: committedReceiptHash,
              completedAt: committedCompletedAt,
              outcomeStatus: 'RECEIVED' as const,
            },
          }
        }),
      recordOutcome: () =>
        Effect.fail(
          operationalError({
            component: 'database',
            operation: 'jev-exit-advice',
            message: 'Existing exit advice outcome conflicts with committed request evidence',
          }),
        ),
    }

    const replayClient: JevClient['Service'] = {
      evaluate: () =>
        Effect.sync(() => {
          jevCalls += 1
          return makeInferenceResponse(sample.evaluation.request, '2026-09-04T14:47:11.800Z', 'HOLD')
        }),
    }

    const wakeSends: unknown[] = []
    const worker = makeEvaluateHandler({
      executeExitAdvice: (cmd) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.800Z'))
            return yield* executeJevExitAdviceInference(
              { ...cmd, schemaVersion: 'bayn.exit-advice-step-dispatch.v1' },
              { fence: { controllerKey: cmd.controllerKey, planHash, epoch: cmd.epoch } },
            )
          }).pipe(
            Effect.provideService(JevExitAdviceStore, racingStore),
            Effect.provideService(JevClient, replayClient),
            Effect.provide(TestClock.layer()),
          ),
        ),
    })

    await worker(
      {
        run: async <A>(_name: string, action: () => Promise<A>) => action(),
        request: () => ({ attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: unknown) => wakeSends.push(delivery),
      } as unknown as restate.Context,
      sample.command,
    )

    expect(jevCalls).toBe(1)
    expect(claimCalls).toBe(2)
    expect(wakeSends).toHaveLength(1)
    expect(wakeSends[0]).toMatchObject({
      service: 'BaynExecutionController',
      method: 'wake',
      key: controllerKey,
      idempotencyKey: exitAdviceCompletionWakeIdempotencyKey(2, sample.command.requestId),
      parameter: {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'ExitAdviceCompleted',
        eventId: exitAdviceCompletedEventId(sample.command.requestId, 'EXIT', committedCompletedAt),
        requestId: sample.command.requestId,
        action: 'EXIT',
        completedAt: committedCompletedAt,
      },
    })
  })

  test('Ambiguous, Duplicate, and Expired completions send zero wakes, and tampered dispatch fails closed before claim or Jev call', async () => {
    const sample = buildSampleDispatch()
    const nonWakeCompletions: ExitAdviceInferenceCompletion[] = [
      {
        schemaVersion: 'bayn.exit-advice-completion.v1',
        status: 'Ambiguous',
        requestId: sample.command.requestId,
        cycleId: sample.command.cycleId,
        authorityGenerationHash: sample.command.authorityGenerationHash,
        symbol: sample.command.symbol,
        reason: 'claim-unrecorded',
        completedAt: '2026-09-04T14:47:11.000Z',
      },
      {
        schemaVersion: 'bayn.exit-advice-completion.v1',
        status: 'Duplicate',
        requestId: sample.command.requestId,
        cycleId: sample.command.cycleId,
        authorityGenerationHash: sample.command.authorityGenerationHash,
        symbol: sample.command.symbol,
        reason: 'slot-already-claimed',
        completedAt: '2026-09-04T14:47:11.000Z',
      },
      {
        schemaVersion: 'bayn.exit-advice-completion.v1',
        status: 'Expired',
        requestId: sample.command.requestId,
        cycleId: sample.command.cycleId,
        authorityGenerationHash: sample.command.authorityGenerationHash,
        symbol: sample.command.symbol,
        completedAt: '2026-09-04T14:47:20.000Z',
      },
    ]

    for (const completion of nonWakeCompletions) {
      const sends: unknown[] = []
      const worker = makeEvaluateHandler({ executeExitAdvice: async () => completion })
      await worker(
        {
          run: async <A>(_name: string, action: () => Promise<A>) => action(),
          request: () => ({ attemptCompletedSignal: new AbortController().signal }),
          genericSend: (delivery: unknown) => sends.push(delivery),
        } as unknown as restate.Context,
        sample.command,
      )
      expect(sends).toEqual([])
    }

    // Tampered requestHash / factsHash / observedAt must fail closed before claimExecution or JevClient.evaluate.
    let claims = 0
    let jevCalls = 0
    const store: JevExitAdviceStore['Service'] = {
      readPositionHistory: () => Effect.succeed({ evaluationCount: 0, latestCheckpointMinuteEndAt: null }),
      claimRequest: () => Effect.succeed('CLAIMED'),
      recordOutcome: () => Effect.void,
      claimExecution: () =>
        Effect.sync(() => {
          claims += 1
          return { status: 'CLAIMED' as const }
        }),
    }
    const client: JevClient['Service'] = {
      evaluate: () =>
        Effect.sync(() => {
          jevCalls += 1
          throw new Error('must not call Jev on tampered dispatch')
        }),
    }
    const worker = makeEvaluateHandler({
      executeExitAdvice: (cmd) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.000Z'))
            return yield* executeJevExitAdviceInference({ ...cmd, schemaVersion: 'bayn.exit-advice-step-dispatch.v1' })
          }).pipe(
            Effect.provideService(JevExitAdviceStore, store),
            Effect.provideService(JevClient, client),
            Effect.provide(TestClock.layer()),
          ),
        ),
    })
    for (const tampered of [
      { ...sample.command, requestHash: '0'.repeat(64) },
      { ...sample.command, factsHash: '0'.repeat(64) },
      { ...sample.command, observedAt: '2026-09-04T14:47:11.000Z' },
    ]) {
      const sends: unknown[] = []
      const err = await worker(
        {
          run: async <A>(_name: string, action: () => Promise<A>) => action(),
          request: () => ({ attemptCompletedSignal: new AbortController().signal }),
          genericSend: (delivery: unknown) => sends.push(delivery),
        } as unknown as restate.Context,
        tampered,
      ).catch((cause: unknown) => cause)
      expect(err).toBeInstanceOf(restate.TerminalError)
      expect(sends).toEqual([])
    }
    expect(claims).toBe(0)
    expect(jevCalls).toBe(0)
  })
})
