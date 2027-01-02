import { describe, expect, test } from 'bun:test'

import { Result } from 'effect'
import { maximumRetainedJevObservationReferences } from '../cycle/runner/pass-observation'

import {
  completeExecutionControllerTick,
  decodeExecutionControllerState,
  decodeExecutionAdvanceStepResult,
  decodeExecutionDeploymentActivation,
  decodeExecutionControllerTick,
  decideExecutionControllerActivation,
  decideExecutionDeploymentActivation,
  decideExecutionControllerDeactivation,
  decideExecutionControllerRotation,
  decideExecutionControllerTick,
  executionAdvanceObservationSummarySchemaVersion,
  executionControllerMaximumRecoveryWindow,
  executionControllerSuccessorSchedule,
  executionDeploymentProgress,
  slimExecutionAdvanceStepResult,
  summarizeExecutionAdvanceObservation,
  type ExecutionAdvanceStepResult,
  type ExecutionControllerActivation,
  type ExecutionControllerState,
} from './controller'
import { ExecutionControllerOutcome } from './controller-status'
import { decideSharedMarketDataWake } from './controller-wake'
import { DecisionReadinessReason } from '../cycle/runner/readiness'

const controllerKey = 'a'.repeat(64)
const planHash = 'b'.repeat(64)
const nextPlanHash = 'c'.repeat(64)
const sourceRevision = 'd'.repeat(40)
const nextSourceRevision = 'e'.repeat(40)

const activation = (overrides: Partial<ExecutionControllerActivation> = {}): ExecutionControllerActivation => ({
  schemaVersion: 'bayn.execution-controller-activation.v1',
  controllerKey,
  epoch: 1,
  firstSequence: 0,
  planHash,
  sourceRevision,
  ...overrides,
})

const activated = (): ExecutionControllerState =>
  Result.getOrThrow(decideExecutionControllerActivation(null, activation())).state

const completedResult: ExecutionAdvanceStepResult = {
  completedAt: '2026-08-13T18:00:00.000Z',
  outcome: {
    _tag: ExecutionControllerOutcome.Completed,
    receiptHash: 'f'.repeat(64),
    nextDelayMs: 30_000,
  },
}

describe('execution controller decisions', () => {
  test.each([
    { operation: 'reconcile', failure: 'market-data', nextWakeAt: undefined },
    { operation: 'reconcile', failure: 'market-data', nextWakeAt: '2026-08-13T18:01:00.000Z' },
    { operation: 'read-authority-slot', failure: 'context', nextWakeAt: undefined },
    { operation: 'read-authority-slot', failure: 'context', nextWakeAt: '2026-08-13T18:01:00.000Z' },
  ] as const)(
    '$operation market gate preserves explicit deadline $nextWakeAt and clears after progress',
    ({ operation, failure, nextWakeAt }) => {
      const state = Result.getOrThrow(
        completeExecutionControllerTick(
          activated(),
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
          {
            completedAt: '2026-08-13T18:00:00.000Z',
            observation: {
              result: 'FAILURE',
              observedAt: '2026-08-13T18:00:00.000Z',
              operation,
              failure,
              message: 'The diagnostic text does not determine scheduling',
            },
            outcome: {
              _tag: ExecutionControllerOutcome.Blocked,
              receiptHash: '1'.repeat(64),
              nextDelayMs: 1,
              ...(nextWakeAt === undefined ? {} : { nextWakeAt }),
            },
          },
          sourceRevision,
        ),
      )
      expect(state.nextDueAt).toBe(nextWakeAt)
      expect(state.marketEligibleAt).toBe(nextWakeAt)
      expect(Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))).toEqual(state)
      const recovered = Result.getOrThrow(
        completeExecutionControllerTick(
          state,
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 1 },
          completedResult,
          sourceRevision,
        ),
      )
      expect(recovered.marketEligibleAt).toBeUndefined()
      expect(recovered.nextDueAt).toBeUndefined()
    },
  )
  describe.each(['failed', 'pending', 'decision', 'containment', 'database', 'authority'] as const)(
    'recovery deadline after a %s observation',
    (kind) => {
      const at = (seconds: number) => new Date(Date.parse('2026-08-13T18:00:00.000Z') + seconds * 1_000).toISOString()

      test.each([
        { name: 'early completion', completed: 12, previous: 30, candidate: 42, expected: 30 },
        { name: 'completion at the deadline', completed: 30, previous: 30, candidate: 60, expected: 60 },
        { name: 'completion after the deadline', completed: 35, previous: 30, candidate: 65, expected: 65 },
        { name: 'earlier new obligation', completed: 12, previous: 30, candidate: 20, expected: 20 },
        { name: 'immediate authority rebind', completed: 12, previous: 30, candidate: 12.001, expected: 12.001 },
        { name: 'same obligation', completed: 12, previous: 30, candidate: 30, expected: 30 },
        { name: 'first obligation', completed: 12, previous: undefined, candidate: 42, expected: 42 },
        { name: 'no new obligation', completed: 12, previous: 30, candidate: undefined, expected: undefined },
      ])('$name', ({ completed, previous, candidate, expected }) => {
        const completedAt = at(completed)
        const state = Result.getOrThrow(
          completeExecutionControllerTick(
            {
              ...activated(),
              ...(previous === undefined ? {} : { nextDueAt: at(previous), marketEligibleAt: at(previous) }),
              wakeScheduledSequence: 0,
              wakeAcceptedAt: at(11),
            },
            { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
            {
              completedAt,
              observation:
                kind !== 'pending'
                  ? {
                      result: 'FAILURE',
                      observedAt: completedAt,
                      operation:
                        kind === 'decision'
                          ? 'build-decision'
                          : kind === 'authority'
                            ? 'read-authority-slot'
                            : 'reconcile',
                      failure:
                        kind === 'authority'
                          ? 'context'
                          : kind === 'containment'
                            ? 'operational'
                            : kind === 'database'
                              ? 'database'
                              : 'market-data',
                      message: 'Broker observation is unavailable or invalidated by a mutation',
                      ...(kind === 'decision' ? { brokerObservationFailure: 'NO_ADMISSIBLE_CUT' as const } : {}),
                    }
                  : {
                      result: 'SUCCESS',
                      observedAt: completedAt,
                      outcome: 'RECOVERED',
                      recoveryAction: 'WAITING',
                      waitReason: 'BROKER_OBSERVATION_PENDING',
                    },
              outcome: {
                _tag: kind !== 'pending' ? ExecutionControllerOutcome.Blocked : ExecutionControllerOutcome.Waiting,
                receiptHash: '1'.repeat(64),
                nextDelayMs: 30_000,
                ...(candidate === undefined ? {} : { nextWakeAt: at(candidate) }),
              },
            },
            sourceRevision,
          ),
        )
        expect(state.nextDueAt).toBe(expected === undefined ? undefined : at(expected))
        expect(state.marketEligibleAt).toBe(state.nextDueAt)
        expect(state.nextSequence).toBe(1)
        expect(state.wakeAcceptedAt).toBeUndefined()
        expect(state.wakeScheduledSequence).toBeUndefined()
        expect(Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))).toEqual(state)
      })
    },
  )

  test.each([
    { operation: 'build-decision', failure: 'market-data' },
    { operation: 'build-decision', failure: 'database' },
    { operation: 'build-decision', failure: 'operational' },
    { operation: 'build-decision', failure: 'context' },
    { operation: 'read-authority-slot', failure: 'store' },
    { operation: 'read-authority-slot', failure: 'operational' },
  ] as const)(
    'an unrelated $operation/$failure failure remains eligible for a market wake',
    ({ operation, failure }) => {
      const nextWakeAt = '2026-08-13T18:00:30.000Z'
      const state = Result.getOrThrow(
        completeExecutionControllerTick(
          activated(),
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
          {
            completedAt: completedResult.completedAt,
            observation: {
              result: 'FAILURE',
              observedAt: completedResult.completedAt,
              operation,
              failure,
              message: 'Broker observation is unavailable or invalidated by a mutation',
            },
            outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Blocked, nextWakeAt },
          },
          sourceRevision,
        ),
      )
      expect(state.nextDueAt).toBe(nextWakeAt)
      expect(state.marketEligibleAt).toBeUndefined()
    },
  )

  test('does not defer market data wakes behind entry readiness when concurrent positions are held', () => {
    const completedAt = '2026-12-28T15:00:00.000Z'
    const entryAvailableAt = '2026-12-28T15:30:00.000Z'
    const nextWakeAt = '2026-12-28T15:00:05.000Z'
    const baseObservation = {
      result: 'SUCCESS' as const,
      observedAt: completedAt,
      outcome: 'RECOVERED' as const,
      recoveryAction: 'WAITING' as const,
      readiness: {
        reason: DecisionReadinessReason.SignalWindowObserved as const,
        message: 'Next entry window is later',
        availableAt: entryAvailableAt,
      },
    }
    const tick = { schemaVersion: 'bayn.execution-controller-tick.v1' as const, epoch: 1, sequence: 0 }
    const positionMarks = [
      {
        entryId: '1'.repeat(64),
        symbol: 'NVDA',
        side: 'BUY' as const,
        observedAt: completedAt,
        eventAt: completedAt,
        ingestedAt: completedAt,
        priceMicros: '100000000',
        oppositePriceMicros: '100010000',
        displayedShares: 100,
      },
    ]

    // Without held position evidence, entry readiness still defers market data wakes.
    const flatState = Result.getOrThrow(
      completeExecutionControllerTick(
        activated(),
        tick,
        {
          completedAt,
          observation: baseObservation,
          outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
        },
        sourceRevision,
      ),
    )
    expect(flatState.marketEligibleAt).toBe(entryAvailableAt)
    expect(decideSharedMarketDataWake(flatState, Date.parse(completedAt) + 100)).toEqual({
      _tag: 'Deferred',
      marketEligibleAt: entryAvailableAt,
    })

    // With held position evidence, real-time quote ticks must forward immediately.
    const heldState = Result.getOrThrow(
      completeExecutionControllerTick(
        activated(),
        tick,
        {
          completedAt,
          observation: { ...baseObservation, positionMarks },
          outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
        },
        sourceRevision,
      ),
    )
    expect(heldState.nextDueAt).toBe(nextWakeAt)
    expect(heldState.marketEligibleAt).toBeUndefined()
    expect(decideSharedMarketDataWake(heldState, Date.parse(completedAt) + 100)).toEqual({ _tag: 'Forward' })

    // Broker-pending waits still gate market data wakes even when position evidence is absent.
    const pendingState = Result.getOrThrow(
      completeExecutionControllerTick(
        activated(),
        tick,
        {
          completedAt,
          observation: {
            result: 'SUCCESS',
            observedAt: completedAt,
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          },
          outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
        },
        sourceRevision,
      ),
    )
    expect(pendingState.marketEligibleAt).toBe(nextWakeAt)
  })

  test('CLOSE_QUOTE_PENDING preserves an earlier future deadline while keeping marketEligibleAt undefined', () => {
    const completedAt = '2026-12-30T19:59:43.307Z'
    const earlierDueAt = '2026-12-30T19:59:46.000Z'
    const laterCandidateAt = '2026-12-30T19:59:48.307Z'
    const tick = { schemaVersion: 'bayn.execution-controller-tick.v1' as const, epoch: 1, sequence: 0 }
    const observation = {
      result: 'SUCCESS' as const,
      observedAt: completedAt,
      outcome: 'RECOVERED' as const,
      recoveryAction: 'WAITING' as const,
      waitReason: 'CLOSE_QUOTE_PENDING' as const,
    }

    const earlyWake = Result.getOrThrow(
      completeExecutionControllerTick(
        { ...activated(), nextDueAt: earlierDueAt },
        tick,
        {
          completedAt,
          observation,
          outcome: {
            ...completedResult.outcome,
            _tag: ExecutionControllerOutcome.Waiting,
            nextWakeAt: laterCandidateAt,
          },
        },
        sourceRevision,
      ),
    )
    expect(earlyWake.nextDueAt).toBe(earlierDueAt)
    expect(earlyWake.marketEligibleAt).toBeUndefined()
    expect(decideSharedMarketDataWake(earlyWake, Date.parse(completedAt) + 100)).toEqual({ _tag: 'Forward' })

    const atDeadline = Result.getOrThrow(
      completeExecutionControllerTick(
        { ...activated(), nextDueAt: completedAt },
        tick,
        {
          completedAt,
          observation,
          outcome: {
            ...completedResult.outcome,
            _tag: ExecutionControllerOutcome.Waiting,
            nextWakeAt: laterCandidateAt,
          },
        },
        sourceRevision,
      ),
    )
    expect(atDeadline.nextDueAt).toBe(laterCandidateAt)
    expect(atDeadline.marketEligibleAt).toBeUndefined()

    const earlierCandidate = '2026-12-30T19:59:44.500Z'
    const tighterWake = Result.getOrThrow(
      completeExecutionControllerTick(
        { ...activated(), nextDueAt: earlierDueAt },
        tick,
        {
          completedAt,
          observation,
          outcome: {
            ...completedResult.outcome,
            _tag: ExecutionControllerOutcome.Waiting,
            nextWakeAt: earlierCandidate,
          },
        },
        sourceRevision,
      ),
    )
    expect(tighterWake.nextDueAt).toBe(earlierCandidate)
    expect(tighterWake.marketEligibleAt).toBeUndefined()
  })

  test('an expired close window is not awakened by market ticks', () => {
    const observedAt = '2026-11-27T22:00:02.000Z'
    const state = Result.getOrThrow(
      completeExecutionControllerTick(
        activated(),
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        {
          completedAt: observedAt,
          observation: {
            result: 'SUCCESS',
            observedAt,
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'CLOSE_WINDOW_EXPIRED',
          },
          outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting },
        },
        sourceRevision,
      ),
    )
    expect(state.nextDueAt).toBeUndefined()
    expect(state.marketDataWakeSuppressed).toBe(true)
  })

  test('successful progress replaces an earlier broker recovery deadline', () => {
    const nextWakeAt = '2026-08-13T18:00:42.000Z'
    const state = Result.getOrThrow(
      completeExecutionControllerTick(
        { ...activated(), nextDueAt: '2026-08-13T18:00:30.000Z', marketEligibleAt: '2026-08-13T18:00:30.000Z' },
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        {
          completedAt: '2026-08-13T18:00:12.000Z',
          observation: {
            result: 'SUCCESS',
            observedAt: '2026-08-13T18:00:12.000Z',
            outcome: 'RECOVERED',
            recoveryAction: 'ACTIVATED',
          },
          outcome: { ...completedResult.outcome, nextWakeAt },
        },
        sourceRevision,
      ),
    )
    expect(state.nextDueAt).toBe(nextWakeAt)
    expect(state.marketEligibleAt).toBeUndefined()
  })

  test('decodes bounded canonical Jev references while preserving unknown legacy evidence', () => {
    const observation = { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: completedResult.completedAt }
    expect(Result.isSuccess(decodeExecutionAdvanceStepResult({ ...completedResult, observation }))).toBe(true)
    const decode = (hashes: readonly string[]) =>
      decodeExecutionAdvanceStepResult({
        ...completedResult,
        observation: { ...observation, jevObservationReferences: { hashes, complete: true } },
      })
    expect(Result.isSuccess(decode([]))).toBe(true)
    expect(Result.isSuccess(decode(['a'.repeat(64), 'b'.repeat(64)]))).toBe(true)
    for (const hashes of [
      ['invalid'],
      ['b'.repeat(64), 'a'.repeat(64)],
      ['a'.repeat(64), 'a'.repeat(64)],
      Array.from({ length: maximumRetainedJevObservationReferences + 1 }, (_, index) =>
        index.toString(16).padStart(64, '0'),
      ),
    ]) {
      expect(Result.isFailure(decode(hashes))).toBe(true)
    }
  })

  test('activates once and replays only the same controller plan and source revision', () => {
    const state = activated()

    expect(state).toEqual({
      schemaVersion: 1,
      active: true,
      epoch: 1,
      planHash,
      sourceRevision,
      initialSequence: 0,
      nextSequence: 0,
    })
    expect(Result.getOrThrow(decideExecutionControllerActivation(state, activation()))).toEqual({
      _tag: 'Replayed',
      state,
    })
    for (const conflicting of [
      activation({ epoch: 2 }),
      activation({ firstSequence: 1 }),
      activation({ planHash: nextPlanHash }),
      activation({ sourceRevision: nextSourceRevision }),
    ]) {
      expect(Result.isFailure(decideExecutionControllerActivation(state, conflicting))).toBe(true)
    }
  })

  test.each([planHash, nextPlanHash])('requires the exact predecessor when rotating into plan %s', (targetPlanHash) => {
    const state = { ...activated(), nextSequence: 9 }
    const request = {
      schemaVersion: 'bayn.execution-deployment-activation.v2' as const,
      controllerKey,
      planHash: targetPlanHash,
      sourceRevision: nextSourceRevision,
    }

    expect(Result.getOrThrow(decideExecutionDeploymentActivation(state, request))).toEqual({
      _tag: 'Rotate',
      deactivation: {
        schemaVersion: 'bayn.execution-controller-deactivation.v1',
        controllerKey,
        epoch: 1,
        planHash,
        sourceRevision,
      },
    })
    expect(
      Result.getOrThrow(decideExecutionDeploymentActivation({ ...state, active: false, epoch: 2 }, request)),
    ).toEqual({ _tag: 'Activate', state: { ...state, active: false, epoch: 2 } })
    expect(
      Result.getOrThrow(
        decideExecutionDeploymentActivation(
          { ...state, planHash: targetPlanHash, sourceRevision: nextSourceRevision },
          request,
        ),
      ),
    ).toMatchObject({ _tag: 'Activate' })
  })

  test('rejects retired deployment activation contracts', () => {
    const current = {
      schemaVersion: 'bayn.execution-deployment-activation.v2',
      controllerKey,
      planHash,
      sourceRevision,
    }
    expect(Result.isSuccess(decodeExecutionDeploymentActivation(current))).toBe(true)
    for (const retired of [
      { ...current, schemaVersion: 'bayn.execution-deployment-activation.v1' },
      { ...current, previousBinding: { planHash, sourceRevision } },
    ]) {
      expect(Result.isFailure(decodeExecutionDeploymentActivation(retired))).toBe(true)
    }
  })

  test('accepts only the active epoch and exact next sequence', () => {
    const state = activated()
    const command = Result.getOrThrow(
      decideExecutionControllerTick(
        state,
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        controllerKey,
        sourceRevision,
      ),
    )
    expect(command).toEqual({
      _tag: 'Advance',
      command: {
        controllerKey,
        epoch: 1,
        sequence: 0,
        sourceRevision,
      },
    })
    expect(
      Result.getOrThrow(
        decideExecutionControllerTick(
          state,
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 2, sequence: 0 },
          controllerKey,
          sourceRevision,
        ),
      ),
    ).toEqual({ _tag: 'Ignored', reason: 'StaleEpoch' })
    expect(
      Result.getOrThrow(
        decideExecutionControllerTick(
          state,
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 1 },
          controllerKey,
          sourceRevision,
        ),
      ),
    ).toEqual({ _tag: 'Ignored', reason: 'StaleSequence' })
    expect(
      Result.getOrThrow(
        decideExecutionControllerTick(
          { ...state, active: false },
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
          controllerKey,
          sourceRevision,
        ),
      ),
    ).toEqual({ _tag: 'Ignored', reason: 'Inactive' })
  })

  test('accepts the bounded replacement handoff attempt range and rejects larger counters', () => {
    expect(
      Result.getOrThrow(
        decodeExecutionControllerTick({
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 1,
          sequence: 0,
          attempt: 6,
          sourceCatchUpRevision: nextSourceRevision,
        }),
      ),
    ).toMatchObject({ attempt: 6, sourceCatchUpRevision: nextSourceRevision })
    expect(
      Result.isFailure(
        decodeExecutionControllerTick({
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 1,
          sequence: 0,
          attempt: 7,
        }),
      ),
    ).toBe(true)
    expect(
      Result.getOrThrow(
        decodeExecutionControllerTick({
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 1,
          sequence: 0,
          recoveryWindow: executionControllerMaximumRecoveryWindow,
          retryWindowHash: 'f'.repeat(64),
        }),
      ),
    ).toMatchObject({ recoveryWindow: executionControllerMaximumRecoveryWindow })
    expect(
      Result.isFailure(
        decodeExecutionControllerTick({
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 1,
          sequence: 0,
          recoveryWindow: executionControllerMaximumRecoveryWindow + 1,
          retryWindowHash: 'f'.repeat(64),
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeExecutionControllerTick({
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 1,
          sequence: 0,
          sourceCatchUpRevision: 'not-a-source-revision',
        }),
      ),
    ).toBe(true)
  })

  test('rejects malformed retained session dates in durable pass evidence', () => {
    const candidate = {
      completedAt: '2026-08-13T18:00:00.000Z',
      observation: {
        result: 'SUCCESS',
        observedAt: '2026-08-13T18:00:00.000Z',
        outcome: 'NOT_DUE',
        cadence: 'EVERY_SESSION',
        notDueReason: 'STALE_CAPITAL_BOOTSTRAP',
        cadenceDecision: {
          schemaVersion: 'bayn.month-end-cadence-decision.v1',
          condition: 'EXPECTED_WAIT',
          reason: 'SIGNAL_AND_EXECUTION_SESSION_SAME_MONTH',
          signalSessionDate: 'zzz',
          executionSessionDate: 'zzzz',
          nextEligibility: {
            status: 'UNKNOWN',
            reason: 'FUTURE_CALENDAR_EVIDENCE_UNAVAILABLE',
          },
        },
      },
      outcome: {
        _tag: ExecutionControllerOutcome.Blocked,
        receiptHash: 'f'.repeat(64),
        nextDelayMs: 30_000,
      },
    }

    expect(Result.isFailure(decodeExecutionAdvanceStepResult(candidate))).toBe(true)
    expect(
      Result.isFailure(
        decodeExecutionAdvanceStepResult({
          ...candidate,
          observation: {
            ...candidate.observation,
            cadenceDecision: {
              ...candidate.observation.cadenceDecision,
              signalSessionDate: '2026-08-12',
              executionSessionDate: '2026-08-13',
              nextEligibility: {
                status: 'PROVEN',
                sessionDate: 'not-a-date',
                basis: 'EXECUTION_SESSION_MONTH_TRANSITION',
              },
            },
          },
        }),
      ),
    ).toBe(true)
  })

  test('rejects an exhausted exact sequence before issuing an advance command', () => {
    const state = activated()
    const decision = decideExecutionControllerTick(
      { ...state, initialSequence: Number.MAX_SAFE_INTEGER, nextSequence: Number.MAX_SAFE_INTEGER },
      {
        schemaVersion: 'bayn.execution-controller-tick.v1',
        epoch: state.epoch,
        sequence: Number.MAX_SAFE_INTEGER,
      },
      controllerKey,
      sourceRevision,
    )

    expect(Result.isFailure(decision)).toBe(true)
    if (Result.isSuccess(decision)) return
    expect(decision.failure).toMatchObject({ operation: 'tick', reason: 'counter-exhausted' })
  })

  test('rejects an exhausted epoch before initial activation or inactive rebinding', () => {
    const exhausted = activation({ epoch: Number.MAX_SAFE_INTEGER })
    const initial = decideExecutionControllerActivation(null, exhausted)
    const rebound = decideExecutionControllerActivation(
      { ...activated(), active: false, epoch: Number.MAX_SAFE_INTEGER },
      exhausted,
    )

    for (const decision of [initial, rebound]) {
      expect(Result.isFailure(decision)).toBe(true)
      if (Result.isFailure(decision)) {
        expect(decision.failure).toMatchObject({ operation: 'activate', reason: 'counter-exhausted' })
      }
    }
  })

  test('completes one tick monotonically and waits for a stream event without an explicit deadline', () => {
    const observation = {
      result: 'SUCCESS' as const,
      observedAt: completedResult.completedAt,
      outcome: 'WINDOW_CLOSED' as const,
    }
    const state = Result.getOrThrow(
      completeExecutionControllerTick(
        { ...activated(), nextDueAt: '2026-08-13T18:00:01.000Z' },
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        { ...completedResult, observation },
        sourceRevision,
      ),
    )

    expect(state).toMatchObject({
      active: true,
      epoch: 1,
      sourceRevision,
      nextSequence: 1,
      lastCompletion: {
        sequence: 0,
        outcome: 'Completed',
        receiptHash: completedResult.outcome.receiptHash,
        completedAt: completedResult.completedAt,
      },
    })
    expect(state.nextDueAt).toBeUndefined()
    expect(state.lastCompletion).not.toHaveProperty('lastPass')
    expect(
      Result.isFailure(
        completeExecutionControllerTick(
          state,
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
          completedResult,
          sourceRevision,
        ),
      ),
    ).toBe(true)
  })

  test.each([1_000, 5_000])('a retained %sms delay does not recreate ordinary polling after restart', (nextDelayMs) => {
    const state = Result.getOrThrow(
      completeExecutionControllerTick(
        activated(),
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        {
          completedAt: '2026-08-13T18:00:00.000Z',
          outcome: {
            _tag: ExecutionControllerOutcome.Blocked,
            receiptHash: '1'.repeat(64),
            nextDelayMs,
          },
        },
        sourceRevision,
      ),
    )

    expect(state.lastCompletion?.outcome).toBe(ExecutionControllerOutcome.Blocked)
    expect(state.nextDueAt).toBeUndefined()
    const resumed = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))
    expect(resumed).toEqual(state)
    expect(
      Result.getOrThrow(
        decideExecutionControllerTick(
          resumed,
          {
            schemaVersion: 'bayn.execution-controller-tick.v1',
            epoch: 1,
            sequence: resumed.nextSequence,
          },
          controllerKey,
          sourceRevision,
        ),
      ),
    ).toMatchObject({ _tag: 'Advance' })
  })

  test.each([
    { wakeAt: '2026-08-13T18:00:04.000Z', dueAt: '2026-08-13T18:00:04.000Z' },
    { wakeAt: '2026-08-13T18:00:02.000Z', dueAt: '2026-08-13T18:00:02.000Z' },
    { wakeAt: '2026-08-13T18:00:03.000Z', dueAt: '2026-08-13T18:00:03.000Z' },
    { wakeAt: '2026-08-13T18:00:20.000Z', dueAt: '2026-08-13T18:00:20.000Z' },
  ])('persists only the explicit absolute deadline across restart (%j)', ({ wakeAt, dueAt }) => {
    const state = Result.getOrThrow(
      completeExecutionControllerTick(
        activated(),
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        {
          completedAt: '2026-08-13T18:00:03.000Z',
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            receiptHash: '1'.repeat(64),
            nextDelayMs: 4_000,
            nextWakeAt: wakeAt,
          },
        },
        sourceRevision,
      ),
    )

    expect(state.nextDueAt).toBe(dueAt)
    expect(Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(state))))).toEqual(state)
  })

  test('rejects an explicit deadline outside the canonical UTC range', () => {
    const decision = completeExecutionControllerTick(
      activated(),
      { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
      {
        ...completedResult,
        completedAt: '9999-12-31T23:59:59.999Z',
        outcome: {
          ...completedResult.outcome,
          nextDelayMs: 1,
          nextWakeAt: '+010000-01-01T00:00:00.000Z',
        },
      },
      sourceRevision,
    )

    expect(Result.isFailure(decision)).toBe(true)
    if (Result.isFailure(decision)) {
      expect(decision.failure).toMatchObject({ operation: 'complete', reason: 'invalid-time' })
    }
  })

  test('the first completed financial pass proves activation without requiring a polling successor', () => {
    const state = Result.getOrThrow(
      completeExecutionControllerTick(
        activated(),
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        completedResult,
        sourceRevision,
      ),
    )
    expect(executionDeploymentProgress(state, activation())._tag).toBe('Completed')
    expect(executionDeploymentProgress(null, activation())._tag).toBe('AwaitingState')
    expect(executionDeploymentProgress(activated(), activation())._tag).toBe('AwaitingPass')
    expect(executionDeploymentProgress(state, { ...activation(), firstSequence: 1 })._tag).toBe('AwaitingPass')
    expect(executionDeploymentProgress({ ...state, active: false }, activation())._tag).toBe('Inactive')
    for (const change of [{ sourceRevision: nextSourceRevision }, { epoch: 2 }, { planHash: 'f'.repeat(64) }])
      expect(executionDeploymentProgress({ ...state, ...change }, activation())._tag).toBe('Superseded')
    for (const change of [{ nextSequence: 2 }, { initialSequence: 1 }])
      expect(executionDeploymentProgress({ ...state, ...change }, activation())._tag).toBe('InconsistentSequence')
  })

  test('deactivates by advancing the epoch and permits one explicitly rebound controller', () => {
    const deactivation = {
      schemaVersion: 'bayn.execution-controller-deactivation.v1' as const,
      controllerKey,
      epoch: 1,
      planHash,
      sourceRevision,
    }
    const inactive = Result.getOrThrow(decideExecutionControllerDeactivation(activated(), deactivation)).state

    expect(inactive).toMatchObject({ active: false, epoch: 2, planHash, sourceRevision })
    expect(inactive.nextDueAt).toBeUndefined()
    expect(Result.getOrThrow(decideExecutionControllerDeactivation(inactive, deactivation))._tag).toBe('Replayed')
    const rebound = Result.getOrThrow(
      decideExecutionControllerActivation(
        inactive,
        activation({
          epoch: 2,
          firstSequence: 17,
          planHash: nextPlanHash,
          sourceRevision: nextSourceRevision,
        }),
      ),
    ).state
    expect(rebound).toMatchObject({
      active: true,
      epoch: 2,
      initialSequence: 17,
      nextSequence: 17,
      planHash: nextPlanHash,
      sourceRevision: nextSourceRevision,
    })
  })

  test('round-trips slim observationSummary, union-decodes legacy observations, and preserves PositionExitLiveness market wakes', () => {
    const completedAt = '2026-12-28T15:00:00.000Z'
    const entryAvailableAt = '2026-12-28T15:30:00.000Z'
    const nextWakeAt = '2026-12-28T15:00:05.000Z'
    const cycleId = '2'.repeat(64)

    const markSummary = summarizeExecutionAdvanceObservation({
      result: 'SUCCESS',
      observedAt: completedAt,
      outcome: 'RECOVERED',
      recoveryAction: 'WAITING',
      readiness: {
        reason: DecisionReadinessReason.SignalWindowObserved,
        message: 'Next entry window is later',
        availableAt: entryAvailableAt,
      },
      positionMarks: [
        {
          entryId: '1'.repeat(64),
          symbol: 'NVDA',
          side: 'BUY',
          observedAt: completedAt,
          eventAt: completedAt,
          ingestedAt: completedAt,
          priceMicros: '100000000',
          oppositePriceMicros: '100010000',
          displayedShares: 100,
        },
      ],
    })
    expect(markSummary).toEqual({
      schemaVersion: executionAdvanceObservationSummarySchemaVersion,
      result: 'SUCCESS',
      outcome: 'RECOVERED',
      recoveryAction: 'WAITING',
      readinessAvailableAt: entryAvailableAt,
      hasHeldPositionEvidence: false,
      hasPositionMarks: true,
    })
    expect(Buffer.byteLength(JSON.stringify(markSummary), 'utf8')).toBeLessThan(300)

    const decodedSlim = Result.getOrThrow(
      decodeExecutionAdvanceStepResult({
        completedAt,
        observationSummary: markSummary,
        outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
      }),
    )
    expect(decodedSlim).toEqual({
      completedAt,
      observationSummary: markSummary,
      outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
    })

    // Slim summary with hasPositionMarks preserves immediate market wake forwarding (PositionExitLiveness).
    const heldByMarks = Result.getOrThrow(executionControllerSuccessorSchedule({}, decodedSlim))
    expect(heldByMarks.nextDueAt).toBe(nextWakeAt)
    expect(heldByMarks.marketEligibleAt).toBeUndefined()

    // Slim summary with hasHeldPositionEvidence also preserves immediate market wake forwarding.
    const heldByEvidence = Result.getOrThrow(
      executionControllerSuccessorSchedule(
        {},
        {
          completedAt,
          observationSummary: {
            schemaVersion: executionAdvanceObservationSummarySchemaVersion,
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'JEV_POSITION_HELD',
            hasHeldPositionEvidence: true,
            hasPositionMarks: false,
          },
          outcome: { _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
        },
      ),
    )
    expect(heldByEvidence.nextDueAt).toBe(nextWakeAt)
    expect(heldByEvidence.marketEligibleAt).toBeUndefined()

    // Without held position evidence, slim summary still defers market data wakes behind readinessAvailableAt.
    const flatSchedule = Result.getOrThrow(
      executionControllerSuccessorSchedule(
        {},
        {
          completedAt,
          observationSummary: {
            schemaVersion: executionAdvanceObservationSummarySchemaVersion,
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            readinessAvailableAt: entryAvailableAt,
            hasHeldPositionEvidence: false,
            hasPositionMarks: false,
          },
          outcome: { _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
        },
      ),
    )
    expect(flatSchedule.marketEligibleAt).toBe(entryAvailableAt)

    // Failure summary preserves reconciliation / NO_ADMISSIBLE_CUT control fields.
    const failureSummary = summarizeExecutionAdvanceObservation({
      result: 'FAILURE',
      observedAt: completedAt,
      operation: 'build-decision',
      failure: 'market-data',
      message: 'Local cut unavailable',
      brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
    })
    expect(failureSummary).toEqual({
      schemaVersion: executionAdvanceObservationSummarySchemaVersion,
      result: 'FAILURE',
      operation: 'build-decision',
      failure: 'market-data',
      brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
    })
    const decodedFailure = Result.getOrThrow(
      decodeExecutionAdvanceStepResult({
        completedAt,
        observationSummary: failureSummary,
        outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Blocked, nextWakeAt },
      }),
    )
    expect(Result.getOrThrow(executionControllerSuccessorSchedule({}, decodedFailure))).toEqual({
      nextDueAt: nextWakeAt,
      marketEligibleAt: nextWakeAt,
    })

    // Rolling-deploy union decoder accepts legacy full observation and slimExecutionAdvanceStepResult compacts it.
    const legacyDecoded = Result.getOrThrow(
      decodeExecutionAdvanceStepResult({
        completedAt,
        observation: {
          result: 'SUCCESS',
          observedAt: completedAt,
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'POST_MUTATION_RECONCILIATION',
          protectionReleaseCycleId: cycleId,
        },
        outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
      }),
    )
    expect(slimExecutionAdvanceStepResult(legacyDecoded)).toEqual({
      completedAt,
      observationSummary: {
        schemaVersion: executionAdvanceObservationSummarySchemaVersion,
        result: 'SUCCESS',
        outcome: 'RECOVERED',
        recoveryAction: 'WAITING',
        waitReason: 'POST_MUTATION_RECONCILIATION',
        protectionReleaseCycleId: cycleId,
        hasHeldPositionEvidence: false,
        hasPositionMarks: false,
      },
      outcome: { ...completedResult.outcome, _tag: ExecutionControllerOutcome.Waiting, nextWakeAt },
    })

    // Inconsistent observationSummary payloads fail strict validation.
    for (const badSummary of [
      {
        schemaVersion: executionAdvanceObservationSummarySchemaVersion,
        result: 'SUCCESS',
        outcome: 'WINDOW_CLOSED',
        hasHeldPositionEvidence: true,
        hasPositionMarks: false,
      },
      {
        schemaVersion: executionAdvanceObservationSummarySchemaVersion,
        result: 'SUCCESS',
        outcome: 'RECOVERED',
        recoveryAction: 'WAITING',
        waitReason: 'BROKER_OBSERVATION_PENDING',
        readinessAvailableAt: entryAvailableAt,
        hasHeldPositionEvidence: false,
        hasPositionMarks: false,
      },
      {
        schemaVersion: executionAdvanceObservationSummarySchemaVersion,
        result: 'FAILURE',
        operation: 'acquire-cycle',
        failure: 'database',
        brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
      },
    ]) {
      expect(
        Result.isFailure(
          decodeExecutionAdvanceStepResult({
            completedAt,
            observationSummary: badSummary,
            outcome: completedResult.outcome,
          }),
        ),
      ).toBe(true)
    }
  })

  test('round-trips pendingRetry and clears it on tick completion and deactivation', () => {
    const withRetry = {
      ...activated(),
      pendingRetry: {
        sequence: 0,
        invocationId: 'inv_1gKRBjlkpYmK3HG1xrb24aCNaWnykNLA9F',
        attempt: 1,
        issuedAt: '2026-08-13T18:00:00.000Z',
        retryWindowHash: 'a'.repeat(64),
        recoveryWindow: 2,
      },
    }
    const decoded = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(withRetry))))
    expect(decoded).toEqual(withRetry)

    const completed = Result.getOrThrow(
      completeExecutionControllerTick(
        decoded,
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        completedResult,
        sourceRevision,
      ),
    )
    expect('pendingRetry' in completed).toBe(false)

    const inactive = Result.getOrThrow(
      decideExecutionControllerDeactivation(decoded, {
        schemaVersion: 'bayn.execution-controller-deactivation.v1',
        controllerKey,
        epoch: 1,
        planHash,
        sourceRevision,
      }),
    ).state
    expect('pendingRetry' in inactive).toBe(false)
  })
})

test('only the active epoch can complete, rotate, and deactivate; the exact handoff can replay', () => {
  const owner = activated()
  const activationRequest = activation()
  const deployment = {
    schemaVersion: 'bayn.execution-deployment-activation.v2',
    controllerKey,
    planHash: nextPlanHash,
    sourceRevision: nextSourceRevision,
  } as const
  const deactivation = {
    schemaVersion: 'bayn.execution-controller-deactivation.v1',
    controllerKey,
    epoch: owner.epoch,
    planHash,
    sourceRevision,
  } as const
  const rotation = {
    schemaVersion: 'bayn.execution-controller-rotation.v1',
    deployment,
    predecessor: deactivation,
  } as const
  const inactive = Result.getOrThrow(decideExecutionControllerDeactivation(owner, deactivation)).state
  const tick = {
    schemaVersion: 'bayn.execution-controller-tick.v1',
    epoch: owner.epoch,
    sequence: owner.nextSequence,
  } as const
  const replacement = Result.getOrThrow(decideExecutionControllerRotation(owner, rotation)).state
  expect(Result.getOrThrow(decideExecutionControllerRotation(replacement, rotation))).toEqual({
    _tag: 'Replayed',
    state: replacement,
  })
  expect(Result.isFailure(decideExecutionControllerRotation(inactive, rotation))).toBe(true)
  expect(
    Result.isFailure(
      decideExecutionControllerRotation(owner, { ...rotation, deployment: { ...deployment, controllerKey: planHash } }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decideExecutionControllerRotation(owner, {
        ...rotation,
        predecessor: { ...deactivation, epoch: owner.epoch + 1 },
      }),
    ),
  ).toBe(true)
  expect(Result.isFailure(completeExecutionControllerTick(inactive, tick, completedResult, sourceRevision))).toBe(true)
  expect(Result.isFailure(completeExecutionControllerTick(replacement, tick, completedResult, sourceRevision))).toBe(
    true,
  )
  expect(Result.isFailure(decideExecutionControllerActivation(inactive, activationRequest))).toBe(true)
  expect(
    Result.getOrThrow(decideExecutionControllerActivation(inactive, { ...activationRequest, epoch: inactive.epoch }))
      ._tag,
  ).toBe('Activated')
})
