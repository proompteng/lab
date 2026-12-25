import { Result } from 'effect'
import { expect, test } from 'bun:test'

import { Authority, KillState, ReconciliationStatus } from '../execution/contracts'
import { CycleState, CycleTerminalReason } from './model'
import {
  CycleOperationsCondition,
  CycleOperationsReason,
  type CycleOperationsProjection,
  deriveCycleOperationsStatusResult,
} from './observability'

const checkedAt = '2026-08-31T18:00:00.000Z'
const projection: CycleOperationsProjection = {
  current: null,
  last: {
    cycleId: 'a'.repeat(64),
    accountId: 'sandbox-account',
    signalSessionDate: '2026-08-31',
    executionSessionDate: '2026-08-31',
    executionCalendarSchemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
    phase: CycleState.Blocked,
    snapshotId: null,
    decisionHash: null,
    terminalReason: CycleTerminalReason.Authority,
    publicationDeadlineAt: null,
    submissionOpenAt: '2026-08-31T14:30:00.000Z',
    submissionCutoffAt: '2026-08-31T19:00:00.000Z',
    executionOpenAt: '2026-08-31T13:30:00.000Z',
    executionCloseAt: '2026-08-31T20:00:00.000Z',
    createdAt: '2026-08-31T14:00:00.000Z',
    updatedAt: '2026-08-31T17:50:07.281Z',
    terminalAt: '2026-08-31T17:50:07.281Z',
  },
  unfinishedCycleCount: 0,
  authority: {
    generationHash: 'b'.repeat(64),
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    reason: null,
    updatedAt: '2026-08-31T17:50:08.648Z',
  },
  reconciliation: {
    accountId: 'sandbox-account',
    reconciliationId: 'c'.repeat(64),
    status: ReconciliationStatus.Exact,
    discrepancyCount: 0,
    reconciledAt: '2026-08-31T17:59:59.000Z',
    coversLatestMutation: true,
  },
  mutations: {
    eventCount: 0,
    recoveryFoundCount: 0,
    approvedIntentCount: 0,
    acknowledgedIntentCount: 0,
    unresolvedCount: 0,
    oldestUnresolvedAt: null,
    latestOccurredAt: null,
  },
}
const thresholds = {
  cycleStallThresholdMs: 60_000,
  reconciliationStaleThresholdMs: 60_000,
  unknownMutationThresholdMs: 60_000,
}

test('reports a blocked current session after authority recovers', () => {
  const status = Result.getOrThrow(
    deriveCycleOperationsStatusResult(projection, Date.parse(checkedAt), Authority.Execution, thresholds),
  )

  expect(status).toMatchObject({
    condition: CycleOperationsCondition.Failed,
    reason: CycleOperationsReason.LastCycleBlocked,
    alerts: { cycleFailed: true, killActive: false },
  })
})

test('does not carry a historical authority-blocked cycle into the next session health', () => {
  const now = Date.parse('2026-09-01T13:00:00.000Z')
  const status = Result.getOrThrow(
    deriveCycleOperationsStatusResult(
      {
        ...projection,
        reconciliation:
          projection.reconciliation === null
            ? null
            : {
                ...projection.reconciliation,
                reconciledAt: new Date(now).toISOString(),
              },
      },
      now,
      Authority.Execution,
      thresholds,
    ),
  )
  expect(status.condition).toBe(CycleOperationsCondition.Waiting)
  expect(status.alerts.cycleFailed).toBe(false)
})

test('keeps a non-authority terminal cycle failed while execution authority is configured', () => {
  const status = Result.getOrThrow(
    deriveCycleOperationsStatusResult(
      {
        ...projection,
        last: projection.last === null ? null : { ...projection.last, terminalReason: CycleTerminalReason.DataInvalid },
      },
      Date.parse(checkedAt),
      Authority.Execution,
      thresholds,
    ),
  )

  expect(status).toMatchObject({
    condition: CycleOperationsCondition.Failed,
    reason: CycleOperationsReason.LastCycleBlocked,
    alerts: { cycleFailed: true, killActive: false },
  })
})

test('continues to fail closed when the current authority kill remains active', () => {
  const status = Result.getOrThrow(
    deriveCycleOperationsStatusResult(
      {
        ...projection,
        authority: projection.authority === null ? null : { ...projection.authority, kill: KillState.Active },
      },
      Date.parse(checkedAt),
      Authority.Execution,
      thresholds,
    ),
  )

  expect(status).toMatchObject({
    condition: CycleOperationsCondition.Failed,
    reason: CycleOperationsReason.KillActive,
    alerts: { cycleFailed: true, killActive: true },
  })
})

test('a protected holding can share a session with a new entry without masking execution failures', () => {
  if (projection.last === null || projection.authority === null) throw new Error('missing active cycle fixture')
  const current = { ...projection.last, phase: CycleState.Active, terminalAt: null, terminalReason: null }
  const state = { ...projection, current, last: null, unfinishedCycleCount: 2 }
  const status = (value: CycleOperationsProjection) =>
    Result.getOrThrow(deriveCycleOperationsStatusResult(value, Date.parse(checkedAt), Authority.Execution, thresholds))
  expect(status(state).reason).toBe(CycleOperationsReason.MultipleUnfinishedCycles)
  const verified = { ...state, concurrentCyclesVerified: true as const }
  expect(status(verified)).toMatchObject({
    condition: CycleOperationsCondition.Running,
    reason: CycleOperationsReason.AwaitingDecision,
    unfinishedCycleCount: 2,
    alerts: { cycleFailed: false },
  })
  expect(status({ ...verified, authority: { ...projection.authority, kill: KillState.Active } }).reason).toBe(
    CycleOperationsReason.KillActive,
  )
  expect(status({ ...verified, mutations: { ...state.mutations, unresolvedCount: 1 } }).reason).toBe(
    CycleOperationsReason.UnresolvedMutation,
  )
  expect(status({ ...verified, current: { ...current, submissionCutoffAt: checkedAt } }).reason).toBe(
    CycleOperationsReason.MissedSubmissionCutoff,
  )
})

test('waits for a newly created intraday cycle to acquire its first snapshot', () => {
  if (projection.last === null) throw new Error('missing fixture cycle')
  const now = Date.parse(checkedAt)
  const current = {
    ...projection.last,
    phase: CycleState.Pending,
    terminalAt: null,
    terminalReason: null,
    publicationDeadlineAt: null,
    createdAt: new Date(now - 10_000).toISOString(),
    updatedAt: new Date(now - 10_000).toISOString(),
  }
  const state = { ...projection, current, last: null, unfinishedCycleCount: 1 }
  const status = Result.getOrThrow(deriveCycleOperationsStatusResult(state, now, Authority.Execution, thresholds))
  expect(status).toMatchObject({
    condition: CycleOperationsCondition.Waiting,
    reason: CycleOperationsReason.AwaitingSignalPublication,
    alerts: { cycleStalled: false },
  })
  const stale = Result.getOrThrow(
    deriveCycleOperationsStatusResult(state, now + 50_000, Authority.Execution, thresholds),
  )
  expect(stale).toMatchObject({
    condition: CycleOperationsCondition.Stalled,
    reason: CycleOperationsReason.AttemptStale,
    alerts: { cycleStalled: true },
  })
})

test('uses the actual publication deadline for a cycle with a scheduled publication', () => {
  if (projection.last === null) throw new Error('missing fixture cycle')
  const now = Date.parse(checkedAt)
  const current = {
    ...projection.last,
    phase: CycleState.Pending,
    terminalAt: null,
    terminalReason: null,
    publicationDeadlineAt: new Date(now + 30_000).toISOString(),
  }
  const state = { ...projection, current, last: null, unfinishedCycleCount: 1 }
  expect(
    Result.getOrThrow(deriveCycleOperationsStatusResult(state, now, Authority.Execution, thresholds)).condition,
  ).toBe(CycleOperationsCondition.Waiting)
  expect(
    Result.getOrThrow(deriveCycleOperationsStatusResult(state, now + 30_000, Authority.Execution, thresholds)),
  ).toMatchObject({
    condition: CycleOperationsCondition.Stalled,
    reason: CycleOperationsReason.MissedPublicationDeadline,
  })
})

test.each([KillState.Clear, KillState.Active])(
  'unused admission expiry preserves authority health with kill=%s',
  (kill) => {
    const status = Result.getOrThrow(
      deriveCycleOperationsStatusResult(
        {
          ...projection,
          last:
            projection.last === null
              ? null
              : { ...projection.last, terminalReason: CycleTerminalReason.UnusedEntryExpired },
          authority: projection.authority === null ? null : { ...projection.authority, kill },
        },
        Date.parse(checkedAt),
        Authority.Execution,
        thresholds,
      ),
    )
    expect(status.condition).toBe(
      kill === KillState.Clear ? CycleOperationsCondition.Waiting : CycleOperationsCondition.Failed,
    )
    expect(status.alerts.cycleFailed).toBe(kill === KillState.Active)
  },
)
