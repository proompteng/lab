import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Option, Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { regularEquitySessions } from '../../market-hours'
import { CandidateObservationStore } from '../../observe-composition/candidate-observation'
import { isXenonEntryEligibilityRequired } from '../../observe-composition/entry-observation'
import { nextEntryWindowReadiness } from '../../observe-composition/entry-window'
import { IsoDateSchema } from '../../schemas'
import { utcInstantFromEpochMillis } from '../../time'
import { decodeJevResponse, jevModel, prepareJevRequest, type JevRequest } from '../contract'
import { candidateJevProtocolV60OrderFlowDocument } from '../protocol'
import { nextXenonEntryWindowDueAtMs, xenonEntryWindow } from '../xenon-window'
import {
  boundAdmittedSetupGroups,
  compileServingPolicy,
  compileSetupSchedule,
  defaultExitAdviceManagementRule,
  deriveRequiredHistoryFromPolicy,
  incumbentXenonServingPolicy,
  lookupSetupById,
  resolveSetupGroupConflicts,
  type AnySetupDefinition,
  type ProposalBatch,
  type SetupDefinition,
} from './index'

const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-12-31')
const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
  Result.getOrThrow(
    normalizeMarketCalendarResult(
      [
        {
          session_open: '0400',
          session_close: '2000',
          date: sessionDate,
          open: '09:30',
          close: '16:00',
        },
      ],
      { start: sessionDate, end: sessionDate },
    ),
  ),
)
const session = regularEquitySessions(calendar)[0]!

const atMinuteEnd = (minute: number, extraMs = 0) =>
  utcInstantFromEpochMillis(Date.parse(session.openAt) + (minute + 1) * 60_000 + extraMs)

interface BreakoutEntryInput {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly breakoutBps: number
}

interface BreakoutEntryJudgment {
  readonly admitted: boolean
  readonly reason: 'CONFIRMED' | 'NOT_CONFIRMED' | 'CHASE_RISK' | 'INVALID_RESPONSE'
  readonly convictionMicros: number
}

interface BreakoutExitInput {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly unrealizedBps: number
}

interface BreakoutExitJudgment {
  readonly action: 'EXIT' | 'HOLD'
  readonly reason: 'BREAKOUT_FAILED' | 'HOLD' | 'INVALID_RESPONSE'
}

interface PreparedBreakoutRequest {
  readonly request: JevRequest
  readonly requestHash: string
}

// Genuine non-Xenon setup: NO tags, NO Xenon enums or fields, REAL typed JevRules built on JevRequest/decodeJevResponse.
const minute17BreakoutSetupImpl: SetupDefinition<
  BreakoutEntryInput,
  PreparedBreakoutRequest,
  BreakoutEntryInput,
  BreakoutEntryJudgment,
  BreakoutExitInput,
  PreparedBreakoutRequest,
  BreakoutExitInput,
  BreakoutExitJudgment
> = {
  ref: Object.freeze({
    setupId: 'fixture-minute-17-breakout',
    family: 'BREAKOUT_17',
    version: '0.1.0-test',
    behaviorHash: 'a'.repeat(64),
    parameterHash: 'b'.repeat(64),
    versionHash: 'c'.repeat(64),
  }),
  priority: 50,
  schedule: Object.freeze({
    fixedMinutes: Object.freeze([Object.freeze({ minute: 17 })]),
    rolling: null,
    graceMinutes: 2,
    hardFlatBeforeCloseMinutes: 5,
    concurrentWindowRule: 'SAME_WINDOW_ONLY',
  }),
  inputs: Object.freeze({
    symbols: Object.freeze(['QQQ', 'NVDA']),
    requiredPriorSessions: 0,
    requiredLookbackMinutes: 17,
    requiresOpeningHistory: false,
    requiresObservedQuotes: true,
    requiresOrderFlow: false,
  }),
  requiresCompletePair: false,
  entry: {
    questions: Object.freeze({
      questionSetId: 'fixture.minute17-breakout.entry.v1',
      questionNames: Object.freeze(['breakout_confirmed', 'chase_risk'] as const),
    }),
    present: (input: BreakoutEntryInput) =>
      prepareJevRequest({
        model: jevModel,
        state: {
          purpose: 'ENTRY',
          symbol: input.symbol,
          side: input.side,
          breakoutBps: input.breakoutBps,
        },
        questions: {
          breakout_confirmed: {
            type: 'noul',
            instructions: 'Is the minute-17 range breakout confirmed by price structure?',
          },
          chase_risk: {
            type: 'noul',
            instructions: 'Is entering now chasing an exhausted spike?',
          },
        },
      }).pipe(Result.map((prepared) => ({ request: prepared.request, requestHash: prepared.requestHash }))),
    interpret: (answer) => {
      const decoded = decodeJevResponse(answer.request, answer.response)
      if (Result.isFailure(decoded)) {
        return { admitted: false, reason: 'INVALID_RESPONSE', convictionMicros: 0 }
      }
      const confirmed = decoded.success.answers['breakout_confirmed']
      const chase = decoded.success.answers['chase_risk']
      if (confirmed?.type !== 'noul' || chase?.type !== 'noul') {
        return { admitted: false, reason: 'INVALID_RESPONSE', convictionMicros: 0 }
      }
      if (chase.noul >= 0.7) {
        return { admitted: false, reason: 'CHASE_RISK', convictionMicros: Math.round(confirmed.noul * 1_000_000) }
      }
      if (confirmed.noul < 0.65) {
        return { admitted: false, reason: 'NOT_CONFIRMED', convictionMicros: Math.round(confirmed.noul * 1_000_000) }
      }
      return { admitted: true, reason: 'CONFIRMED', convictionMicros: Math.round(confirmed.noul * 1_000_000) }
    },
  },
  management: defaultExitAdviceManagementRule,
  exit: {
    questions: Object.freeze({
      questionSetId: 'fixture.minute17-breakout.exit.v1',
      questionNames: Object.freeze(['breakout_failed'] as const),
    }),
    present: (input: BreakoutExitInput) =>
      prepareJevRequest({
        model: jevModel,
        state: {
          purpose: 'MANAGE',
          symbol: input.symbol,
          side: input.side,
          unrealizedBps: input.unrealizedBps,
        },
        questions: {
          breakout_failed: {
            type: 'noul',
            instructions: 'Has the minute-17 breakout failed and reversed inside the range?',
          },
        },
      }).pipe(Result.map((prepared) => ({ request: prepared.request, requestHash: prepared.requestHash }))),
    interpret: (answer) => {
      const decoded = decodeJevResponse(answer.request, answer.response)
      if (Result.isFailure(decoded)) {
        return { action: 'HOLD', reason: 'INVALID_RESPONSE' }
      }
      const failed = decoded.success.answers['breakout_failed']
      if (failed?.type !== 'noul') {
        return { action: 'HOLD', reason: 'INVALID_RESPONSE' }
      }
      return failed.noul >= 0.7 ? { action: 'EXIT', reason: 'BREAKOUT_FAILED' } : { action: 'HOLD', reason: 'HOLD' }
    },
  },
}

const minute17BreakoutSetup = Object.freeze(minute17BreakoutSetupImpl)

describe('off-schedule non-Xenon minute-17 setup fixture with no invented tags', () => {
  const protocol = candidateJevProtocolV60OrderFlowDocument
  const fixturePolicy = compileServingPolicy([minute17BreakoutSetup])
  const composedPolicy = compileServingPolicy<AnySetupDefinition>([
    ...incumbentXenonServingPolicy.setups,
    minute17BreakoutSetup,
  ])
  const fixtureSchedule = compileSetupSchedule(fixturePolicy, protocol)
  const servingSchedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)

  test('installs cleanly standalone and alongside incumbent without inventing tags or polluting serving', () => {
    expect(minute17BreakoutSetup.tags).toBeUndefined()
    expect(fixturePolicy.setupByTag.size).toBe(0)
    expect(Result.isSuccess(lookupSetupById(fixturePolicy, minute17BreakoutSetup.ref.setupId))).toBe(true)
    expect(composedPolicy.setups).toHaveLength(incumbentXenonServingPolicy.setups.length + 1)
    expect(composedPolicy.setupByTag.size).toBe(incumbentXenonServingPolicy.setupByTag.size)
    // Live incumbent serving policy stays strictly limited to the 3 incumbent families.
    expect(Result.isFailure(lookupSetupById(incumbentXenonServingPolicy, minute17BreakoutSetup.ref.setupId))).toBe(true)
  })

  test('default serving policy rejects completed minute 17 while fixture schedule admits 17..19 and derives history', () => {
    expect(servingSchedule.originatingMinuteFor(17, 390)).toBeNull()
    expect(servingSchedule.originatingMinuteFor(18, 390)).toBeNull()
    expect(servingSchedule.originatingMinuteFor(19, 390)).toBeNull()

    expect(fixtureSchedule.originatingMinuteFor(16, 390)).toBeNull()
    expect(fixtureSchedule.originatingMinuteFor(17, 390)).toEqual({
      originatingMinute: 17,
      dueSetupIds: ['fixture-minute-17-breakout'],
    })
    expect(fixtureSchedule.originatingMinuteFor(18, 390)?.originatingMinute).toBe(17)
    expect(fixtureSchedule.originatingMinuteFor(19, 390)?.originatingMinute).toBe(17)
    expect(fixtureSchedule.originatingMinuteFor(20, 390)).toBeNull()

    expect(deriveRequiredHistoryFromPolicy(fixturePolicy)).toEqual({
      maxPriorSessions: 0,
      maxLookbackMinutes: 17,
      requiresOpeningHistory: false,
      requiresObservedQuotes: true,
      requiresOrderFlow: false,
    })
    expect(deriveRequiredHistoryFromPolicy(incumbentXenonServingPolicy).maxPriorSessions).toBeGreaterThan(0)
  })

  test('typed non-Xenon entry and exit rules build valid JevRequests, interpret verified responses, and fail closed', () => {
    const entryFacts: BreakoutEntryInput = { symbol: 'QQQ', side: 'LONG', breakoutBps: 24 }
    const preparedEntry = Result.getOrThrow(minute17BreakoutSetup.entry.present(entryFacts))
    expect(preparedEntry.request.model).toBe(jevModel)
    expect(Object.keys(preparedEntry.request.questions).sort()).toEqual(['breakout_confirmed', 'chase_risk'])

    const admitResp = {
      model: jevModel,
      usage: { input_tokens: 50, output_tokens: 10 },
      answers: {
        breakout_confirmed: { type: 'noul', noul: 0.82 },
        chase_risk: { type: 'noul', noul: 0.2 },
      },
    }
    expect(
      minute17BreakoutSetup.entry.interpret(
        { request: preparedEntry.request, response: admitResp, requestHash: preparedEntry.requestHash },
        entryFacts,
      ),
    ).toEqual({ admitted: true, reason: 'CONFIRMED', convictionMicros: 820_000 })

    const chaseResp = {
      model: jevModel,
      usage: { input_tokens: 50, output_tokens: 10 },
      answers: {
        breakout_confirmed: { type: 'noul', noul: 0.88 },
        chase_risk: { type: 'noul', noul: 0.78 },
      },
    }
    expect(
      minute17BreakoutSetup.entry.interpret({ request: preparedEntry.request, response: chaseResp }, entryFacts),
    ).toEqual({ admitted: false, reason: 'CHASE_RISK', convictionMicros: 880_000 })

    expect(
      minute17BreakoutSetup.entry.interpret(
        { request: preparedEntry.request, response: { invalid: true } },
        entryFacts,
      ),
    ).toEqual({ admitted: false, reason: 'INVALID_RESPONSE', convictionMicros: 0 })

    const exitFacts: BreakoutExitInput = { symbol: 'QQQ', side: 'LONG', unrealizedBps: -12 }
    const preparedExit = Result.getOrThrow(minute17BreakoutSetup.exit.present(exitFacts))
    const exitResp = {
      model: jevModel,
      usage: { input_tokens: 40, output_tokens: 8 },
      answers: { breakout_failed: { type: 'noul', noul: 0.85 } },
    }
    expect(
      minute17BreakoutSetup.exit.interpret({ request: preparedExit.request, response: exitResp }, exitFacts),
    ).toEqual({ action: 'EXIT', reason: 'BREAKOUT_FAILED' })
    expect(
      minute17BreakoutSetup.exit.interpret({ request: preparedExit.request, response: { invalid: true } }, exitFacts),
    ).toEqual({ action: 'HOLD', reason: 'INVALID_RESPONSE' })

    const group: ProposalBatch = {
      kind: 'PROPOSAL',
      setupRef: minute17BreakoutSetup.ref,
      groupKey: 'm17:QQQ',
      priority: minute17BreakoutSetup.priority,
      requiresCompletePair: false,
      legs: [{ setupRef: minute17BreakoutSetup.ref, symbol: 'QQQ', side: 'LONG' }],
    }
    expect(resolveSetupGroupConflicts([group]).admitted).toEqual([group])
    expect(boundAdmittedSetupGroups([group], composedPolicy).admitted).toEqual([group])
  })

  test('fixture reaches xenonEntryWindow, nextXenonEntryWindowDueAtMs, isXenonEntryEligibilityRequired, and allowsConcurrentWindow', () => {
    const win = xenonEntryWindow(session, protocol, atMinuteEnd(17), fixtureSchedule)
    expect(win).toEqual({
      startAt: atMinuteEnd(17),
      endAt: atMinuteEnd(17),
      lastRangeEndAt: atMinuteEnd(19),
    })
    expect(xenonEntryWindow(session, protocol, atMinuteEnd(17))).toBeNull()

    const earliestMs = Date.parse(atMinuteEnd(10))
    const nextFixtureDue = nextXenonEntryWindowDueAtMs(session, protocol, earliestMs, fixtureSchedule)
    const expectedDue = Date.parse(atMinuteEnd(17, protocol.decisionDelaySeconds * 1000))
    expect(nextFixtureDue).toBe(expectedDue)

    const nextServingDue = nextXenonEntryWindowDueAtMs(session, protocol, earliestMs)
    expect(nextServingDue).not.toBe(expectedDue)

    const baseCtx = {
      calendar,
      sessionDate,
      observation: { protocol } as unknown as Parameters<typeof isXenonEntryEligibilityRequired>[0]['observation'],
    }
    expect(
      isXenonEntryEligibilityRequired(
        {
          ...baseCtx,
          query: { rangeStartAt: session.openAt, rangeEndAt: atMinuteEnd(17) } as unknown as Parameters<
            typeof isXenonEntryEligibilityRequired
          >[0]['query'],
        },
        fixtureSchedule,
      ),
    ).toBe(true)
    expect(
      isXenonEntryEligibilityRequired(
        {
          ...baseCtx,
          query: { rangeStartAt: session.openAt, rangeEndAt: atMinuteEnd(20) } as unknown as Parameters<
            typeof isXenonEntryEligibilityRequired
          >[0]['query'],
        },
        fixtureSchedule,
      ),
    ).toBe(false)
    expect(
      isXenonEntryEligibilityRequired({
        ...baseCtx,
        query: { rangeStartAt: session.openAt, rangeEndAt: atMinuteEnd(17) } as unknown as Parameters<
          typeof isXenonEntryEligibilityRequired
        >[0]['query'],
      }),
    ).toBe(false)

    const bounds = fixtureSchedule.entryWindowFor(session, atMinuteEnd(17))!
    expect(fixtureSchedule.allowsConcurrentWindow(session, bounds, atMinuteEnd(18))).toBe(true)
    expect(fixtureSchedule.allowsConcurrentWindow(session, bounds, atMinuteEnd(20))).toBe(false)
  })

  test('fixture reaches nextEntryWindowReadiness (live wake) and wakes exactly at completed minute 17', async () => {
    const storeLayer = Layer.succeed(CandidateObservationStore, {
      record: () => Effect.void,
      latestJevWindowEnd: () => Effect.succeed(Option.none()),
    })
    const readiness = await Effect.runPromise(
      nextEntryWindowReadiness(
        undefined,
        protocol,
        {
          calendar,
          sessionDate,
          observedAt: atMinuteEnd(10),
        } as unknown as Parameters<typeof nextEntryWindowReadiness>[2],
        undefined,
        fixtureSchedule,
      ).pipe(Effect.provide(storeLayer)),
    )
    expect(Option.isSome(readiness)).toBe(true)
    if (Option.isSome(readiness)) {
      expect(readiness.value.availableAt).toBe(atMinuteEnd(17, protocol.decisionDelaySeconds * 1000))
    }

    const atWake = await Effect.runPromise(
      nextEntryWindowReadiness(
        undefined,
        protocol,
        {
          calendar,
          sessionDate,
          observedAt: atMinuteEnd(17, protocol.decisionDelaySeconds * 1000),
        } as unknown as Parameters<typeof nextEntryWindowReadiness>[2],
        undefined,
        fixtureSchedule,
      ).pipe(Effect.provide(storeLayer)),
    )
    expect(Option.isNone(atWake)).toBe(true)
  })
})
