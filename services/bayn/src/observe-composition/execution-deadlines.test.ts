import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { AutonomousCycleSchema, CycleState, CycleTerminalReason } from '../cycle/model'
import { firstIntradayObservationAtMs, selectIntradayExecutionSession } from '../cycle/runner/calendar-decisions'
import type { CycleRunResult } from '../cycle/runner/model'
import { ClosedEntryWindowSchema } from '../cycle/runner/pass-observation'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { nativeJevFixture } from '../jev/native.test-support'
import { testHash } from '../system-assessment/fixtures.test-support'
import { operationalRegistrationFixture } from '../system-assessment/operational-period.test-support'
import type { RecoveryFirstCycleAdvance, RecoveryFirstWaitingCycleResult } from './model'
import { earliestProtectionWakeAt } from './recovery-driver/deadlines'
import { executionAdvanceDeadline, ExecutionDeadlineReason } from './recovery-driver'

const source = nativeJevFixture(undefined, '2026-09-04T14:56:54.802Z')
const observedAt = source.query.observedAt
const now = Date.parse(observedAt)
const at = (offset: number) => new Date(now + offset).toISOString()
const cycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
  ...source.draft,
  state: CycleState.Active,
  bindings: {},
  stateVersion: 1,
  createdAt: observedAt,
  updatedAt: observedAt,
})
const policy = { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 5 * 60_000 }
const waiting = (
  reason: Exclude<
    DecisionReadinessReason,
    DecisionReadinessReason.ExecutionRiskExpired
  > = DecisionReadinessReason.SnapshotUnavailable,
): CycleRunResult => ({
  outcome: 'RECOVERED',
  action: 'WAITING',
  observedAt,
  cycle,
  readiness: { reason, message: 'Awaiting original source evidence' },
})
const advance = (result: CycleRunResult): RecoveryFirstCycleAdvance => ({
  observation: { result: 'SUCCESS', outcome: 'RECOVERED', observedAt },
  result,
})

test.each(['preflight', 'cycle'] as const)(
  '%s broker observation waits retain the existing post-mutation continuation deadline',
  (phase) => {
    const pending: RecoveryFirstCycleAdvance = {
      observation: {
        result: 'SUCCESS',
        outcome: 'WAITING',
        waitReason: 'BROKER_OBSERVATION_PENDING',
        observedAt,
      },
      ...(phase === 'preflight'
        ? {}
        : {
            result: {
              outcome: 'RECOVERED' as const,
              action: 'WAITING' as const,
              observedAt,
              cycle: { ...cycle, bindings: { snapshotId: 'a'.repeat(64), decisionHash: 'b'.repeat(64) } },
              waitReason: 'BROKER_OBSERVATION_PENDING',
            },
          }),
    }

    for (const [nextDelayMs, expectedDelayMs] of [
      [undefined, 30_000],
      [1_000, 1_000],
      [60_000, 30_000],
      [0, 1],
    ] as const) {
      expect(
        executionAdvanceDeadline(
          { ...pending, ...(nextDelayMs === undefined ? {} : { nextDelayMs }) },
          observedAt,
          policy,
        ),
      ).toEqual({ at: at(expectedDelayMs), reason: ExecutionDeadlineReason.FinancialFreshness })
    }
    expect(
      executionAdvanceDeadline({ ...pending, nextDelayMs: 1_000, nextWakeAt: at(500) }, observedAt, policy),
    ).toEqual({
      at: at(500),
      reason: ExecutionDeadlineReason.Recovery,
    })
  },
)

test('source and inference waits retain their original admission expiry without discovery polling', () => {
  for (const reason of [
    DecisionReadinessReason.SnapshotUnavailable,
    DecisionReadinessReason.SnapshotCoverage,
    DecisionReadinessReason.SnapshotStale,
    DecisionReadinessReason.ArchiveWatermark,
    DecisionReadinessReason.DecisionPending,
    DecisionReadinessReason.InferenceUnavailable,
    DecisionReadinessReason.NoEligibleCandidate,
  ] as const) {
    const pending = advance(waiting(reason))
    expect(executionAdvanceDeadline(pending, observedAt, policy)).toEqual({
      at: at(60_000),
      reason: ExecutionDeadlineReason.Expiry,
    })
    expect(executionAdvanceDeadline(pending, at(55_000), policy)).toEqual({
      at: at(60_000),
      reason: ExecutionDeadlineReason.Expiry,
    })
  }
})

test('the mandatory completed-window eligibility wake uses its original absolute boundary', () => {
  const pending = advance({
    outcome: 'RECOVERED',
    action: 'WAITING',
    cycle,
    observedAt,
    readiness: {
      reason: DecisionReadinessReason.SignalWindowObserved,
      message: 'The next completed window is eligible two seconds after close',
      availableAt: at(7_000),
    },
  })
  expect(executionAdvanceDeadline(pending, observedAt, policy)).toEqual({
    at: at(7_000),
    reason: ExecutionDeadlineReason.Eligibility,
  })
  expect(executionAdvanceDeadline(pending, at(6_999), policy)?.at).toBe(at(7_000))
})

test('a passed source boundary waits for the stream instead of repeating an eligibility timer', () => {
  const pending = advance({
    outcome: 'RECOVERED',
    action: 'WAITING',
    cycle,
    observedAt,
    readiness: {
      reason: DecisionReadinessReason.SignalWindowObserved,
      message: 'The completed source has not arrived',
      availableAt: at(7_000),
    },
  })
  expect(executionAdvanceDeadline(pending, at(8_000), policy)).toEqual({
    at: at(60_000),
    reason: ExecutionDeadlineReason.Expiry,
  })
})

test('protection and maximum hold keep making progress independently of pending inference', () => {
  const heldCycle = { ...cycle, bindings: { snapshotId: 'a'.repeat(64), decisionHash: 'b'.repeat(64) } }
  const pending = advance({
    outcome: 'RECOVERED',
    action: 'WAITING',
    cycle: heldCycle,
    observedAt,
    waitReason: 'JEV_POSITION_HELD',
    maximumHoldDueAt: at(7_000),
    maximumHoldEvaluatedAt: observedAt,
  })
  expect(executionAdvanceDeadline(pending, observedAt, policy)).toEqual({
    at: at(5_000),
    reason: ExecutionDeadlineReason.Protection,
  })
  expect(executionAdvanceDeadline(pending, at(6_000), policy)).toEqual({
    at: at(7_000),
    reason: ExecutionDeadlineReason.Protection,
  })
  expect(executionAdvanceDeadline(pending, at(8_000), policy)?.at).toBe(at(8_001))
})

test('the earlier of a second held exit and a concurrent admission retry wins', () => {
  const held: RecoveryFirstWaitingCycleResult = {
    outcome: 'RECOVERED',
    action: 'WAITING',
    cycle: { ...cycle, bindings: { snapshotId: 'a'.repeat(64), decisionHash: 'b'.repeat(64) } },
    observedAt,
    waitReason: 'JEV_POSITION_HELD',
    maximumHoldDueAt: at(40_000),
    maximumHoldEvaluatedAt: observedAt,
    concurrentAdmissionWakeAt: at(3_000),
  }
  for (const [exitDelay, expectedDelay, reason] of [
    [1_250, 1_250, ExecutionDeadlineReason.Recovery],
    [4_500, 3_000, ExecutionDeadlineReason.Eligibility],
  ] as const) {
    const other = {
      ...held,
      cycle: { ...held.cycle, bindings: { snapshotId: 'c'.repeat(64), decisionHash: 'd'.repeat(64) } },
      maximumHoldExitAt: at(exitDelay),
      maximumHoldDueAt: at(exitDelay + 30_000),
    }
    for (const waits of [
      [other, held],
      [held, other],
    ]) {
      const nextWakeAt = earliestProtectionWakeAt(waits, observedAt)
      expect(nextWakeAt).toBe(at(exitDelay))
      const pending = { ...advance(held), nextWakeAt: nextWakeAt! }
      expect(executionAdvanceDeadline(pending, observedAt, policy)).toEqual({ at: at(expectedDelay), reason })
    }
  }
})

test('unknown mutation consistency retains a bounded recovery timer capped at mutation consistency delay', () => {
  const pending = advance({
    outcome: 'RECOVERED',
    action: 'WAITING',
    cycle: { ...cycle, bindings: { snapshotId: 'a'.repeat(64), decisionHash: 'b'.repeat(64) } },
    observedAt,
    waitReason: 'MUTATION_RECOVERY_BACKOFF',
  })
  expect(executionAdvanceDeadline(pending, observedAt, policy)).toEqual({
    at: at(1_000),
    reason: ExecutionDeadlineReason.UnknownMutation,
  })
  // Elapsed recording time shrinks remaining wait without falling back to 30s or spinning below 50ms.
  expect(executionAdvanceDeadline(pending, at(400), policy)).toEqual({
    at: at(1_000),
    reason: ExecutionDeadlineReason.UnknownMutation,
  })
  expect(executionAdvanceDeadline(pending, at(980), policy)).toEqual({
    at: at(1_030),
    reason: ExecutionDeadlineReason.UnknownMutation,
  })
  // Explicit shorter nextDelayMs is preserved while anything above 1s is capped at 1s.
  expect(executionAdvanceDeadline({ ...pending, nextDelayMs: 250 }, observedAt, policy)).toEqual({
    at: at(250),
    reason: ExecutionDeadlineReason.UnknownMutation,
  })
  expect(executionAdvanceDeadline({ ...pending, nextDelayMs: 30_000 }, observedAt, policy)).toEqual({
    at: at(1_000),
    reason: ExecutionDeadlineReason.UnknownMutation,
  })
})

test('ordinary terminal success does not schedule a successor tick', () => {
  for (const action of ['COMPLETED', 'NO_TRADE', 'BLOCKED'] as const) {
    const completed = advance({
      outcome: 'RECOVERED',
      action,
      cycle: { ...cycle, state: CycleState.Completed },
      observedAt,
    })

    expect(executionAdvanceDeadline(completed, observedAt, policy)).toBeUndefined()
  }
})

test.each([DecisionReadinessReason.SignalWindowObserved, DecisionReadinessReason.NoEligibleCandidate])(
  'a deferred terminal successor wakes at its known boundary without an unused lease or polling timer: %s',
  (reason) => {
    const terminal = { ...cycle, state: CycleState.Blocked, terminalReason: CycleTerminalReason.UnusedEntryExpired }
    const pending = advance({
      outcome: 'ALREADY_TERMINAL',
      cycle: terminal,
      observedAt,
      readiness: {
        reason,
        message: 'The current entry window is already consumed',
        availableAt: at(67_000),
      },
    })
    expect(executionAdvanceDeadline(pending, observedAt, policy)).toEqual({
      at: at(67_000),
      reason: ExecutionDeadlineReason.Eligibility,
    })
    expect(executionAdvanceDeadline(pending, at(66_999), policy)?.at).toBe(at(67_000))
    expect(executionAdvanceDeadline(pending, at(68_000), policy)).toEqual({
      at: at(68_001),
      reason: ExecutionDeadlineReason.Eligibility,
    })
    expect(
      executionAdvanceDeadline(
        advance({ outcome: 'ALREADY_TERMINAL', cycle: terminal, observedAt }),
        observedAt,
        policy,
      ),
    ).toBeUndefined()
  },
)

test('an expired unbound admission hands off once before the unchanged cutoff', () => {
  const expired = advance({
    outcome: 'RECOVERED',
    action: 'BLOCKED',
    cycle: { ...cycle, state: CycleState.Blocked, terminalReason: CycleTerminalReason.UnusedEntryExpired },
    observedAt: at(60_000),
  })
  expect(executionAdvanceDeadline(expired, at(60_000), policy)).toEqual({
    at: at(60_001),
    reason: ExecutionDeadlineReason.StateTransition,
  })
  expect(executionAdvanceDeadline(expired, cycle.window.submissionCutoffAt, policy)).toBeUndefined()
})

test('WINDOW_CLOSED crossing firstIntradayObservationAtMs schedules immediate eligibility instead of disappearing', () => {
  const registration = operationalRegistrationFixture()
  const candidate = registration.policies[0]
  const executionPolicy = Result.getOrThrow(
    makeCycleExecutionPolicyFromModel(registration.obligations.configuration.protocol.executionModel),
  )
  const session = selectIntradayExecutionSession(
    registration.calendar.marketCalendar,
    executionPolicy,
    '2026-11-04T14:30:00.000Z',
  )
  expect(session).toBeDefined()
  const eligibleAtMs = firstIntradayObservationAtMs(session!, executionPolicy)
  const evaluatedAt = new Date(eligibleAtMs - 10).toISOString()
  const crossedAt = new Date(eligibleAtMs + 5).toISOString()
  const closedEntryWindow = Schema.decodeUnknownSync(ClosedEntryWindowSchema)({
    schemaVersion: 'bayn.closed-entry-window.v1',
    accountId: candidate.riskPolicy.accountId,
    authorityGenerationHash: candidate.authorityGenerationHash,
    strategyProtocolHash: candidate.protocolHash,
    executionPolicy,
    evaluatedAt,
    decidedAt: new Date(eligibleAtMs + 2).toISOString(),
    calendar: registration.calendar.marketCalendar,
    calendarRead: {
      requestId: 'calendar-read-open-boundary',
      status: 200,
      contentHash: testHash('calendar-read-open-boundary'),
      observedAt: evaluatedAt,
    },
  })
  expect(
    executionAdvanceDeadline(
      {
        observation: { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: crossedAt },
        result: { outcome: 'WINDOW_CLOSED', observedAt: crossedAt, closedEntryWindow },
      },
      crossedAt,
      policy,
    ),
  ).toEqual({
    at: new Date(eligibleAtMs + 6).toISOString(),
    reason: ExecutionDeadlineReason.Eligibility,
  })
  const afterLastSession = new Date(
    Date.parse(registration.calendar.marketCalendar.sessions.at(-1)!.closeAt) + 60_000,
  ).toISOString()
  expect(
    executionAdvanceDeadline(
      {
        observation: { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: afterLastSession },
        result: { outcome: 'WINDOW_CLOSED', observedAt: afterLastSession, closedEntryWindow },
      },
      afterLastSession,
      policy,
    ),
  ).toBeUndefined()
})

test('intent-nonterminal with entryExpiryDueAt wakes at exact Expiry before recoveryDelayMs and avoids spin-loops', () => {
  const boundCycle = {
    ...cycle,
    bindings: { snapshotId: 'a'.repeat(64), decisionHash: 'b'.repeat(64) },
  }
  const expiryAt = at(8_000)
  const pending: RecoveryFirstCycleAdvance = {
    observation: {
      result: 'SUCCESS',
      outcome: 'RECOVERED',
      recoveryAction: 'WAITING',
      waitReason: 'intent-nonterminal',
      observedAt,
    },
    result: {
      outcome: 'RECOVERED',
      action: 'WAITING',
      observedAt,
      cycle: boundCycle,
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: expiryAt,
    },
  }
  // Future expiry wakes at exact entryExpiryDueAt (before 30s recoveryDelayMs).
  expect(executionAdvanceDeadline(pending, observedAt, policy)).toEqual({
    at: expiryAt,
    reason: ExecutionDeadlineReason.Expiry,
  })
  // Crossed during pass (result.observedAt < expiryAt <= now) wakes once at now + 1.
  expect(executionAdvanceDeadline(pending, at(8_200), policy)).toEqual({
    at: at(8_201),
    reason: ExecutionDeadlineReason.Expiry,
  })
  // Already expired before/at pass observation does not spin-loop on now + 1.
  const alreadyExpired: RecoveryFirstCycleAdvance = {
    observation: {
      result: 'SUCCESS',
      outcome: 'RECOVERED',
      recoveryAction: 'WAITING',
      waitReason: 'intent-nonterminal',
      observedAt: at(9_000),
    },
    result: {
      outcome: 'RECOVERED',
      action: 'WAITING',
      observedAt: at(9_000),
      cycle: boundCycle,
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: expiryAt,
    },
  }
  expect(executionAdvanceDeadline(alreadyExpired, at(9_000), policy)).toEqual({
    at: at(39_000),
    reason: ExecutionDeadlineReason.UnknownMutation,
  })
})
