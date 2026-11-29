import { withProviderSessions } from './testing/market-calendar-fixture'
import { describe, expect, test } from 'bun:test'

import { Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from './broker/alpaca/normalizers'
import { makeIntradayCycleDraft, selectIntradayExecutionSession } from './cycle/runner/calendar-decisions'
import { MarketCalendarObservationSchema, type MarketCalendarObservation } from './broker/alpaca/model'
import { CycleState, type AutonomousCycle } from './cycle/model'
import {
  makeCycleDraft,
  makeCycleExecutionPolicyFromModel,
  makeCycleIdentity,
  makeExecutionCalendarObservation,
  makeIntradayCycleWindow,
} from './cycle/construction'
import {
  bindCycleExecutionSession,
  ExecutionSessionBindingSchema,
  type BindCycleExecutionSessionInput,
  type ExecutionSessionBinding,
} from './execution-session'
import { canonicalHashV1Result } from './hash'
import { strictParseOptions } from './schemas'
import { loadActiveStrategyProtocol } from './strategy'
import { intradayMomentumExecutionModel } from './strategy/intraday-momentum/protocol'

const hash = (character: string): string => character.repeat(64)

const value = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

const calendar = (closeAt = '2026-02-02T21:00:00.000Z'): MarketCalendarObservation => {
  const material = withProviderSessions({
    schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
    source: 'alpaca-v2-calendar' as const,
    requestedRange: { start: '2026-02-02', end: '2026-02-02' },
    timeZone: 'UTC' as const,
    sessions: [
      {
        date: '2026-02-02',
        openAt: '2026-02-02T14:30:00.000Z',
        closeAt,
      },
    ],
  })
  return { ...material, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(material)) }
}

const activeCycle = (): AutonomousCycle => {
  const session = calendar().sessions[0]
  if (session === undefined) throw new Error('test calendar requires one execution session')
  const observedCalendar = value(
    makeExecutionCalendarObservation({
      schemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
      source: 'alpaca-v2-calendar',
      ...session,
    }),
  )
  const executionPolicy = value(makeCycleExecutionPolicyFromModel(intradayMomentumExecutionModel))
  if (executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') {
    throw new Error('intraday execution must derive a v3 cycle policy')
  }
  const identity = value(
    makeCycleIdentity({
      schemaVersion: 'bayn.autonomous-cycle-identity.v4',
      entryAttemptOrdinal: 1,
      strategyName: 'jev',
      qualificationRunId: hash('1'),
      strategyProtocolHash: hash('2'),
      accountId: 'account-1',
      executionSessionDate: observedCalendar.executionSessionDate,
      executionCalendarSchemaVersion: observedCalendar.executionCalendarSchemaVersion,
      executionCalendarSource: observedCalendar.executionCalendarSource,
      executionCalendarHash: observedCalendar.executionCalendarHash,
      executionPolicy,
    }),
  )
  const window = value(makeIntradayCycleWindow(observedCalendar, executionPolicy))
  const draft = value(makeCycleDraft(identity, window))
  return {
    ...draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: '2026-02-02T14:00:00.000Z',
    updatedAt: window.submissionOpenAt,
  }
}

const input = (overrides: Partial<BindCycleExecutionSessionInput> = {}): BindCycleExecutionSessionInput => {
  const cycle = activeCycle()
  return {
    cycle,
    executionSessionDate: cycle.identity.executionSessionDate,
    planningBrokerState: {
      observedAt: cycle.window.submissionOpenAt,
      contentHash: hash('3'),
    },
    calendar: calendar(),
    executionModel: intradayMomentumExecutionModel,
    ...overrides,
  }
}

const bind = (overrides: Partial<BindCycleExecutionSessionInput> = {}): ExecutionSessionBinding =>
  value(bindCycleExecutionSession(input(overrides)))

describe('intraday execution-session binding', () => {
  test.each(['2026-11-27', '2026-12-24'])('binds the regular half-day and stops entry at 12:55 ET: %s', (date) => {
    const hours = value(
      normalizeMarketCalendarResult(
        [{ date, open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' }],
        { start: date, end: date },
      ),
    )
    const old = activeCycle()
    const policy = old.identity.executionPolicy
    if (policy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') throw new Error('Expected v3 policy')
    const observedAt = `${date}T15:02:09.000Z`
    const session = selectIntradayExecutionSession(hours, policy, observedAt)
    if (session === undefined) throw new Error('Expected regular equity session')
    const draft = value(
      makeIntradayCycleDraft(
        {
          cycleBindingId: hash('1'),
          strategyName: 'jev',
          strategyProtocolHash: hash('2'),
          accountId: 'account-1',
          executionPolicy: policy,
        },
        hours,
        session,
      ),
    )
    const binding = bind({
      cycle: { ...old, ...draft, createdAt: observedAt, updatedAt: observedAt },
      executionSessionDate: date,
      planningBrokerState: { observedAt, contentHash: hash('3') },
      calendar: hours,
    })
    expect(binding.executionSession).toEqual({
      date,
      openAt: `${date}T14:30:00.000Z`,
      closeAt: `${date}T18:00:00.000Z`,
    })
    expect(binding.calendar).toEqual(Schema.decodeUnknownSync(MarketCalendarObservationSchema)(hours))
    expect(binding.submissionCutoffAt).toBe(`${date}T17:55:00.000Z`)
    expect(selectIntradayExecutionSession(hours, policy, `${date}T17:55:00.000Z`)).toBeUndefined()
  })

  test('selects the Monday regular session for B0 after the Black Friday cutoff', () => {
    const friday = '2026-11-27'
    const monday = '2026-11-30'
    const hours = value(
      normalizeMarketCalendarResult(
        [
          { date: '2026-11-25', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
          { date: friday, open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' },
          { date: monday, open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
        ],
        { start: '2026-11-25', end: monday },
      ),
    )
    const { sharedProtocol } = value(loadActiveStrategyProtocol())
    const policy = value(makeCycleExecutionPolicyFromModel(sharedProtocol.executionModel))
    if (policy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') throw new Error('Expected v3 policy')
    expect(selectIntradayExecutionSession(hours, policy, '2026-11-27T17:55:00.000Z')).toMatchObject({
      date: monday,
      openAt: '2026-11-30T14:30:00.000Z',
      closeAt: '2026-11-30T21:00:00.000Z',
    })
    expect(selectIntradayExecutionSession(hours, policy, '2026-11-30T14:30:00.000Z')?.date).toBe(monday)
  })

  test('binds the exact session, warmup, cutoff, broker observation, and content hash', () => {
    const binding = bind()

    expect(binding).toMatchObject({
      schemaVersion: 'bayn.execution-session-binding.v3',
      executionSession: {
        date: '2026-02-02',
        openAt: '2026-02-02T14:30:00.000Z',
        closeAt: '2026-02-02T21:00:00.000Z',
      },
      submissionOpenAt: '2026-02-02T14:30:00.000Z',
      submissionCutoffAt: '2026-02-02T20:55:00.000Z',
      decisionAfterOpenMs: 0,
      submissionCutoffAfterOpenMs: 23_100_000,
    })
    expect(
      Schema.decodeUnknownSync(ExecutionSessionBindingSchema, strictParseOptions)(structuredClone(binding)),
    ).toEqual(binding)
  })

  test('allows reconciled broker state to narrow but never exhaust the submission window', () => {
    expect(
      bind({
        planningBrokerState: {
          observedAt: '2026-02-02T16:00:00.000Z',
          contentHash: hash('4'),
        },
      }).submissionOpenAt,
    ).toBe('2026-02-02T16:00:00.000Z')

    const exhausted = bindCycleExecutionSession(
      input({
        planningBrokerState: {
          observedAt: '2026-02-02T20:55:00.000Z',
          contentHash: hash('5'),
        },
      }),
    )
    expect(Result.isFailure(exhausted)).toBeTrue()
  })

  test('fails closed when the calendar or execution model diverges from the durable cycle', () => {
    const changedCalendar = bindCycleExecutionSession(input({ calendar: calendar('2026-02-02T18:00:00.000Z') }))
    expect(Result.isFailure(changedCalendar)).toBeTrue()
    if (Result.isFailure(changedCalendar)) {
      expect(changedCalendar.failure).toMatchObject({ operation: 'bind-cycle', reason: 'cycle-calendar' })
    }

    const changedModel = {
      ...intradayMomentumExecutionModel,
      order: {
        ...intradayMomentumExecutionModel.order,
        warmupAfterOpenMs: intradayMomentumExecutionModel.order.warmupAfterOpenMs + 60_000,
      },
    }
    const mismatchedModel = bindCycleExecutionSession(input({ executionModel: changedModel }))
    expect(Result.isFailure(mismatchedModel)).toBeTrue()
    if (Result.isFailure(mismatchedModel)) {
      expect(mismatchedModel.failure).toMatchObject({
        operation: 'bind-cycle',
        reason: 'cycle-policy',
        facts: { field: 'strategyExecutionModelHash' },
      })
    }
  })
})
