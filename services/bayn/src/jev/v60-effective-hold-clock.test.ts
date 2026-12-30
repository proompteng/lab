import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import type { MarketCalendarObservation } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
} from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { MarketHours } from '../market-hours'
import { regularEquitySessions } from '../market-hours'
import type { VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { planXenonProtectiveBracket, usdToMicros } from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from './batch'
import { prepareEntryInferenceInput, type EntryInferenceInput } from './entry-inference-input'
import { decideJevExit, JevExitReason, JevExitTargetSchema, jevMaximumHoldSchedule, xenonExitCheckpoint } from './exit'
import { decideJevPositionHold } from './hold'
import { nativeJevFixture } from './native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from './portfolio'
import {
  candidateJevProtocolV55Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  decodeJevProtocol,
  v60EquityPolicyHash,
} from './protocol'
import { evaluateJevPositionManagement, jevPricingQuery } from './runtime'
import { prepareJevTradingSignalBatch, xenonV59RequestFromObservation } from './trading-signals'
import { v58SafetyTakeProfitBps } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { fundXenonEntry } from './xenon-orders'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  xenonTestSession,
} from './xenon-observed.test-support'
import {
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  TRIPLE_RISK_FLAGS,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'
import { nextXenonEntryWindowDueAtMs, xenonEntryWindow } from './xenon-window'

const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))

const baseCalendar = xenonTestSession.calendar
const sessionDate = xenonTestSession.sessionDate
const baseSession = regularEquitySessions(baseCalendar).find((day) => day.date === sessionDate)!
const openMs = Date.parse(baseSession.openAt)
const at = (minute: number, seconds = 0) => new Date(openMs + minute * 60_000 + seconds * 1_000).toISOString()

const calendarWithMinutes = (totalMinutes: number): MarketCalendarObservation => {
  const closeMinutesEt = 9 * 60 + 30 + totalMinutes
  const hh = String(Math.floor(closeMinutesEt / 60)).padStart(2, '0')
  const mm = String(closeMinutesEt % 60).padStart(2, '0')
  return Result.getOrThrow(
    normalizeMarketCalendarResult(
      [{ date: sessionDate, session_open: '0930', session_close: `${hh}${mm}`, open: '09:30', close: `${hh}:${mm}` }],
      { start: sessionDate, end: sessionDate },
    ),
  )
}

const makeManaged = (options: {
  readonly protocol: typeof v58 | typeof v59 | typeof v60
  readonly calendar?: MarketHours
  readonly tag: 'F1_DIR_SEMI' | 'F3_W1A_L' | 'F3_W1B_ETF' | 'P2_MID_SEMI'
  readonly hold: number
  readonly sourceEndMinute: number
  readonly fillMinute: number
  readonly fillSeconds?: number
  readonly observedMinute: number
  readonly observedSeconds?: number
}) => {
  const calendar = options.calendar ?? baseCalendar
  const observedAt = at(options.observedMinute, options.observedSeconds ?? 2)
  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const base = original.exitPolicy.plans['AAPL']
  if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long plan')
  const plan = {
    ...base,
    levels: {
      ...base.levels,
      source: { setup: 'XENON_V2D' as const, tag: options.tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
      sourceStartAt: baseSession.openAt,
      sourceEndAt: at(options.sourceEndMinute, 0),
      maximumHoldingMinutes: options.hold,
    },
  }
  const state = original.brokerState
  const hash = Result.getOrThrow(reconciledStateHash(state))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...original,
      concurrentDisjointPositions: true,
      brokerState: {
        ...state,
        reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
      },
      entryFills: original.entryFills.map((fill) => ({
        ...fill,
        occurredAt: at(options.fillMinute, options.fillSeconds ?? 40),
      })),
      exitPolicy: {
        ...original.exitPolicy,
        maximumHoldingMinutes: options.protocol.maximumHoldingMinutes,
        plans: { AAPL: plan },
      },
    }),
  )
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  return { fixture, plan, portfolio, observedAt, calendar }
}

const makePricingSnapshot = (
  fixture: ReturnType<typeof makeManaged>['fixture'],
  protocol: typeof v58 | typeof v60,
  calendar: MarketHours,
  observedAt: string,
  quoteKind: 'fresh' | 'missing' | 'stale' = 'fresh',
): VerifiedStrategyMarketSnapshot => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, ['AAPL'], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...pricingQuery, archiveWatermarks: [] })
  const snapshot = streamingFixtureFromRaw(raw, pricingQuery).snapshot
  if (quoteKind === 'missing') {
    const { AAPL: _removed, ...rest } = snapshot.latestQuotes
    return {
      ...snapshot,
      latestQuotes: rest,
      quotes: snapshot.quotes.filter((quote) => quote.symbol !== 'AAPL'),
    } as VerifiedStrategyMarketSnapshot
  }
  if (quoteKind === 'stale') {
    const staleAt = new Date(Date.parse(observedAt) - protocol.maximumQuoteAgeMs - 1_000).toISOString()
    return {
      ...snapshot,
      quotes: snapshot.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, eventAt: staleAt, ingestedAt: staleAt } : quote,
      ),
      latestQuotes: {
        ...snapshot.latestQuotes,
        AAPL: { ...snapshot.latestQuotes['AAPL']!, eventAt: staleAt, ingestedAt: staleAt },
      },
    } as VerifiedStrategyMarketSnapshot
  }
  return snapshot
}

const runManagement = (
  fixture: ReturnType<typeof makeManaged>['fixture'],
  portfolio: ReturnType<typeof makeManaged>['portfolio'],
  protocol: typeof v58 | typeof v60,
  calendar: MarketHours,
  observedAt: string,
  marketData: IntradayMarketDataService,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      return yield* evaluateJevPositionManagement({
        cycle: {
          ...fixture.draft,
          state: CycleState.Active,
          bindings: { decisionHash: portfolio.entryDecisionHash },
          stateVersion: 1,
          createdAt: observedAt,
          updatedAt: observedAt,
        },
        entryDecisionHash: portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        protocol,
        calendar,
        brokerState: portfolio.brokerState,
        symbol: 'AAPL',
        marketData,
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(JevPositionStore, { read: () => Effect.succeed(portfolio) }), TestClock.layer()),
      ),
    ),
  )

const expectRequestRejected = (input: EntryInferenceInput, label: string) => {
  expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(input)), label).toBe(true)
  expect(Result.isFailure(prepareEntryInferenceInput(input)), label).toBe(true)
}

const record = (value: Schema.Json | undefined): Record<string, Schema.Json> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected JSON object')
  }
  return value as Record<string, Schema.Json>
}

const errorChainMessage = (error: unknown): string => {
  const parts: string[] = []
  let current: unknown = error
  while (current !== undefined && current !== null && typeof current === 'object') {
    const message = (current as { message?: unknown }).message
    if (typeof message === 'string') parts.push(message)
    current = (current as { cause?: unknown }).cause
  }
  return parts.join(' -> ')
}

describe('V60 effective hold horizon bound to phase and session close', () => {
  test('clamps late LONG/SHORT rolling holds and preserves healthy checkpoints across 1x/3x and ranking modes', () => {
    const cases: readonly (readonly [number, number])[] = [
      [1, 119],
      [29, 90],
      [45, 149],
      [180, 149],
      [181, 148],
      [195, 134],
      [315, 14],
      [316, 13],
      [317, 12],
    ]
    const flagSets = [OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS, TRIPLE_RISK_FLAGS, OBSERVED_TRIPLE_RISK_FLAGS] as const
    for (const [minute, expectedHold] of cases) {
      const fixture = makeObservedEntryFixture({
        minute,
        shortAllowed: true,
        retFor: (symbol) =>
          symbol === 'AMD'
            ? 95
            : symbol === 'MSFT'
              ? 85
              : symbol === 'NVDA'
                ? -90
                : symbol === 'INTC'
                  ? -80
                  : 15,
      })
      for (const featureFlags of flagSets) {
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const enters = plan.orders.filter((order) => order.action === 'ENTER')
        expect(enters.length, `expected entries at m=${minute}`).toBeGreaterThan(0)
        for (const order of enters) {
          expect(order.maxHoldMinutes, `m=${minute} ${order.tag} ${order.symbol} ${order.side}`).toBe(expectedHold)
        }
        const ctxEnters = plan.featureContexts.map((ctx) => ctx.order.maxHoldMinutes)
        expect(ctxEnters.every((hold) => hold === expectedHold)).toBe(true)

        if (minute === 315) {
          const longOrder = enters.find((order) => order.side === 'LONG')
          const shortOrder = enters.find((order) => order.side === 'SHORT')
          for (const candidate of [longOrder, shortOrder]) {
            if (candidate === undefined) continue
            const funded = Result.getOrThrow(
              fundXenonEntry(
                fixture.owned.verified,
                candidate,
                () => 1_000n,
                { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2', featureFlags },
              ),
            )
            expect(funded).not.toBeNull()
            expect(funded?.exitPlan.levels.maximumHoldingMinutes).toBe(14)
          }
        }
      }
    }
  })

  test('clamps rolling holds on a 210m half-day and opening holds on a 100m ultra-short session', () => {
    const halfDay = calendarWithMinutes(210)
    for (const [minute, expectedHold] of [
      [45, 149],
      [60, 140],
      [165, 35],
      [166, 34],
      [167, 33],
    ] as const) {
      const fixture = makeObservedEntryFixture({ minute, calendar: halfDay })
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      )
      const enters = plan.orders.filter((order) => order.action === 'ENTER')
      expect(enters.length, `half-day m=${minute}`).toBeGreaterThan(0)
      for (const order of enters) {
        expect(order.maxHoldMinutes, `half-day m=${minute} ${order.tag}`).toBe(expectedHold)
      }
    }

    const ultraShort = calendarWithMinutes(100)
    for (const [minute, expectedHold] of [
      [1, 93],
      [29, 65],
    ] as const) {
      const fixture = makeObservedEntryFixture({ minute, calendar: ultraShort })
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      )
      const enters = plan.orders.filter((order) => order.action === 'ENTER')
      expect(enters.length, `100m m=${minute}`).toBeGreaterThan(0)
      for (const order of enters) {
        expect(order.maxHoldMinutes, `100m m=${minute} ${order.tag}`).toBe(expectedHold)
      }
    }
  })

  test('prevents grace past rolling and session cutoffs and bounds xenonEntryWindow on shortened clocks', () => {
    // 216m: flatten=211, maxRollingExclusive=min(329, 181)=181
    expect(originatingXenonDecisionMinute(180, 2, v60, 216)).toBe(180)
    expect(originatingXenonDecisionMinute(181, 2, v60, 216)).toBeNull()
    expect(originatingXenonDecisionMinute(182, 2, v60, 216)).toBeNull()
    const cal216 = calendarWithMinutes(216)
    const session216 = regularEquitySessions(cal216).find((day) => day.date === sessionDate)!
    expect(xenonEntryWindow(session216, v60, at(181))?.lastRangeEndAt).toBe(at(181))
    expect(nextXenonEntryWindowDueAtMs(session216, v60, Date.parse(at(182, 5)))).toBeNull()

    // 351m: flatten=346, maxRollingExclusive=min(329, 316)=316
    expect(originatingXenonDecisionMinute(315, 2, v60, 351)).toBe(315)
    expect(originatingXenonDecisionMinute(316, 2, v60, 351)).toBeNull()
    expect(originatingXenonDecisionMinute(317, 2, v60, 351)).toBeNull()

    // 60m: flatten=55, 55 - 29 = 26 < 45
    expect(originatingXenonDecisionMinute(29, 2, v60, 60)).toBeNull()

    // 390m: p2ExitMinute=329
    expect(originatingXenonDecisionMinute(329, 2, v60, 390)).toBeNull()
    expect(originatingXenonDecisionMinute(330, 2, v60, 390)).toBeNull()

    // Direct fundXenonEntry at m=330 must return null even when handed a raw P2 order
    const late315 = makeObservedEntryFixture({ minute: 315 })
    const rawOrder = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(late315.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    ).orders.find((order) => order.action === 'ENTER')!
    const late330 = makeObservedEntryFixture({ minute: 330 })
    expect(
      Result.getOrThrow(
        fundXenonEntry(late330.owned.verified, rawOrder, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ),
    ).toBeNull()
  })

  test(
    'binds V60 request task.horizonMinutes and entryEconomics.maximumHoldingMinutes to effective hold and rejects tampering',
    () => {
    const cases = [
      { minute: 315, calendar: baseCalendar, expected: 14 },
      { minute: 165, calendar: calendarWithMinutes(210), expected: 35 },
      { minute: 1, calendar: baseCalendar, expected: 119 },
    ] as const
    for (const { minute, calendar, expected } of cases) {
      const fixture = makeObservedEntryFixture({ minute, calendar })
      const { entryInput } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS)
      const task = record(entryInput.input.numericalState['task'])
      const economics = record(entryInput.input.numericalState['entryEconomics'])
      expect(task['horizonMinutes'], `m=${minute} task.horizonMinutes`).toBe(expected)
      expect(economics['maximumHoldingMinutes'], `m=${minute} entryEconomics.maximumHoldingMinutes`).toBe(expected)

      const tamperedTask = structuredClone(entryInput.input)
      record(tamperedTask.numericalState['task'])['horizonMinutes'] = 149
      expectRequestRejected(tamperedTask, `m=${minute} forged task.horizonMinutes=149`)

      const tamperedEcon = structuredClone(entryInput.input)
      record(tamperedEcon.numericalState['entryEconomics'])['maximumHoldingMinutes'] = 149
      expectRequestRejected(tamperedEcon, `m=${minute} forged entryEconomics.maximumHoldingMinutes=149`)
    }

    // Verify batch preparation path also carries the effective horizon
    const lateFixture = makeObservedEntryFixture({ minute: 315 })
    const expiresAt = new Date(Date.parse(lateFixture.observedAt) + v60.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(lateFixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested.length).toBeGreaterThan(0)
    for (const candidate of requested) {
      expect(record(candidate.request.request.numericalState['task'])['horizonMinutes']).toBe(14)
      expect(record(candidate.request.request.numericalState['entryEconomics'])['maximumHoldingMinutes']).toBe(14)
    }
  })

  test(
    'fires P2_EXIT -> MaximumHold backstop at m=330 on 390m day and m=201 on 210m half-day, and bounds position holds',
    async () => {
    // 390m regular day, entry at m=315, fill at m=316:40, hold=14 -> due at m=330:40, exitAt m=330:10
    const late = makeManaged({
      protocol: v60,
      tag: 'P2_MID_SEMI',
      hold: 14,
      sourceEndMinute: 316,
      fillMinute: 316,
      fillSeconds: 40,
      observedMinute: 330,
      observedSeconds: 2,
    })
    expect(jevMaximumHoldSchedule(at(316, 40), late.plan, v60)).toEqual({
      maximumHoldDueAt: at(330, 40),
      maximumHoldExitAt: at(330, 10),
    })
    expect(
      Result.isFailure(
        decodeJevPortfolio({
          ...late.portfolio,
          exitPolicy: {
            ...late.portfolio.exitPolicy,
            plans: { AAPL: { ...late.plan, levels: { ...late.plan.levels, maximumHoldingMinutes: 150 } } },
          },
        }),
      ),
    ).toBe(true)

    const fresh330 = makePricingSnapshot(late.fixture, v60, late.calendar, at(330, 2), 'fresh')
    const exitFresh = await runManagement(late.fixture, late.portfolio, v60, late.calendar, at(330, 2), {
      check: Effect.void,
      loadSnapshot: () => Effect.succeed(fresh330),
      verifyReference: () => Effect.die('unused'),
    })
    expect(exitFresh._tag).toBe('Exit')
    if (exitFresh._tag !== 'Exit') throw new Error('Expected XenonPhaseClose')
    expect(exitFresh.target.reason).toBe(JevExitReason.XenonPhaseClose)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(exitFresh.target))).toEqual(
      exitFresh.target,
    )

    for (const kind of ['missing', 'stale'] as const) {
      const badQuote = makePricingSnapshot(late.fixture, v60, late.calendar, at(330, 2), kind)
      const waitResult = await runManagement(late.fixture, late.portfolio, v60, late.calendar, at(330, 2), {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(badQuote),
        verifyReference: () => Effect.die('unused'),
      })
      expect(waitResult).toMatchObject({
        _tag: 'Wait',
        details: {
          readiness: { reason: DecisionReadinessReason.SnapshotStale },
          maximumHoldExitAt: at(330, 10),
          maximumHoldDueAt: at(330, 40),
        },
      })
    }

    const backstop = await runManagement(late.fixture, late.portfolio, v60, late.calendar, at(330, 10), {
      check: Effect.void,
      loadSnapshot: () => Effect.die('MaximumHold must bypass snapshot loading'),
      verifyReference: () => Effect.die('unused'),
    })
    expect(backstop._tag).toBe('Exit')
    if (backstop._tag !== 'Exit') throw new Error('Expected MaximumHold backstop')
    expect(backstop.target.reason).toBe(JevExitReason.MaximumHold)

    // Hold fails closed at P2_EXIT (330:02) and caps validUntil at P2_EXIT (330:00) when evaluated at 329:58
    const fresh330Rows = Result.getOrThrow(persistIntradayRecordRows(fresh330))
    const holdAtClose = decideJevPositionHold({
      cycleId: late.fixture.draft.identity.cycleId,
      authorityGenerationHash: '1'.repeat(64),
      protocol: v60,
      portfolio: late.portfolio,
      sessionDate,
      observedAt: at(330, 2),
      source: { manifest: fresh330.manifest, rows: fresh330Rows },
    })
    expect(Result.isFailure(holdAtClose)).toBe(true)
    if (Result.isFailure(holdAtClose)) {
      expect(errorChainMessage(holdAtClose.failure)).toContain('An executable exit threshold forbids a hold')
    }

    const beforeClose = makeManaged({
      protocol: v60,
      tag: 'P2_MID_SEMI',
      hold: 14,
      sourceEndMinute: 316,
      fillMinute: 316,
      fillSeconds: 40,
      observedMinute: 329,
      observedSeconds: 58,
    })
    const fresh329 = makePricingSnapshot(beforeClose.fixture, v60, beforeClose.calendar, at(329, 58), 'fresh')
    const fresh329Rows = Result.getOrThrow(persistIntradayRecordRows(fresh329))
    const holdBeforeClose = decideJevPositionHold({
      cycleId: beforeClose.fixture.draft.identity.cycleId,
      authorityGenerationHash: '1'.repeat(64),
      protocol: v60,
      portfolio: beforeClose.portfolio,
      sessionDate,
      observedAt: at(329, 58),
      source: { manifest: fresh329.manifest, rows: fresh329Rows },
    })
    expect(Result.isSuccess(holdBeforeClose)).toBe(true)
    if (Result.isSuccess(holdBeforeClose)) {
      expect(holdBeforeClose.success.validUntil).toBe(at(330, 0))
    }

    // Pre-rollout persisted V60 plans stamped with baseHold=149 still exit cleanly during transition.
    const legacyAtClose = makeManaged({
      protocol: v60,
      tag: 'P2_MID_SEMI',
      hold: 149,
      sourceEndMinute: 316,
      fillMinute: 316,
      fillSeconds: 40,
      observedMinute: 330,
      observedSeconds: 2,
    })
    const legacyPhaseClose = decideJevExit({
      cycleId: legacyAtClose.fixture.draft.identity.cycleId,
      protocol: v60,
      portfolio: legacyAtClose.portfolio,
      sessionDate,
      observedAt: at(330, 2),
      trigger: {
        reason: JevExitReason.XenonPhaseClose,
        manifest: fresh330.manifest,
        rows: fresh330Rows,
      },
    })
    expect(Result.isSuccess(legacyPhaseClose)).toBe(true)

    const legacyHoldAtClose = decideJevPositionHold({
      cycleId: legacyAtClose.fixture.draft.identity.cycleId,
      authorityGenerationHash: '1'.repeat(64),
      protocol: v60,
      portfolio: legacyAtClose.portfolio,
      sessionDate,
      observedAt: at(330, 2),
      source: { manifest: fresh330.manifest, rows: fresh330Rows },
    })
    expect(Result.isFailure(legacyHoldAtClose)).toBe(true)
    if (Result.isFailure(legacyHoldAtClose)) {
      expect(errorChainMessage(legacyHoldAtClose.failure)).toContain('An executable exit threshold forbids a hold')
    }

    const legacyBeforeClose = makeManaged({
      protocol: v60,
      tag: 'P2_MID_SEMI',
      hold: 149,
      sourceEndMinute: 316,
      fillMinute: 316,
      fillSeconds: 40,
      observedMinute: 329,
      observedSeconds: 58,
    })
    const stopPrice = Number(legacyBeforeClose.plan.levels.stopPriceMicros) / 1_000_000
    const stopQuery = Result.getOrThrow(
      jevPricingQuery(
        legacyBeforeClose.fixture.draft,
        v60,
        legacyBeforeClose.calendar,
        at(329, 58),
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const stopRaw = makeIntradayMomentumTestSnapshot(v60, { ...stopQuery, archiveWatermarks: [] })
    const stopSnapshot = streamingFixtureFromRaw(
      {
        ...stopRaw,
        quotes: stopRaw.quotes.map((quote) =>
          quote.symbol === 'AAPL' ? { ...quote, bidPrice: stopPrice - 0.1, askPrice: stopPrice } : quote,
        ),
      },
      stopQuery,
    ).snapshot
    const stopRows = Result.getOrThrow(persistIntradayRecordRows(stopSnapshot))
    const legacyStopExit = decideJevExit({
      cycleId: legacyBeforeClose.fixture.draft.identity.cycleId,
      protocol: v60,
      portfolio: legacyBeforeClose.portfolio,
      sessionDate,
      observedAt: at(329, 58),
      trigger: {
        reason: JevExitReason.ProtectiveStop,
        manifest: stopSnapshot.manifest,
        rows: stopRows,
      },
    })
    expect(Result.isSuccess(legacyStopExit)).toBe(true)

    const legacyHoldBeforeClose = decideJevPositionHold({
      cycleId: legacyBeforeClose.fixture.draft.identity.cycleId,
      authorityGenerationHash: '1'.repeat(64),
      protocol: v60,
      portfolio: legacyBeforeClose.portfolio,
      sessionDate,
      observedAt: at(329, 58),
      source: { manifest: fresh329.manifest, rows: fresh329Rows },
    })
    expect(Result.isSuccess(legacyHoldBeforeClose)).toBe(true)
    if (Result.isSuccess(legacyHoldBeforeClose)) {
      expect(legacyHoldBeforeClose.success.validUntil).toBe(at(330, 0))
    }

    // Arbitrary/forged V60 hold (neither expectedHold=14 nor legacy baseHold=149) must be rejected.
    const forged = makeManaged({
      protocol: v60,
      tag: 'P2_MID_SEMI',
      hold: 50,
      sourceEndMinute: 316,
      fillMinute: 316,
      fillSeconds: 40,
      observedMinute: 330,
      observedSeconds: 2,
    })
    const forgedExit = decideJevExit({
      cycleId: forged.fixture.draft.identity.cycleId,
      protocol: v60,
      portfolio: forged.portfolio,
      sessionDate,
      observedAt: at(330, 2),
      trigger: {
        reason: JevExitReason.XenonPhaseClose,
        manifest: fresh330.manifest,
        rows: fresh330Rows,
      },
    })
    expect(Result.isFailure(forgedExit)).toBe(true)
    if (Result.isFailure(forgedExit)) {
      expect(errorChainMessage(forgedExit.failure)).toContain('effective session horizon')
    }
    const forgedBeforeClose = makeManaged({
      protocol: v60,
      tag: 'P2_MID_SEMI',
      hold: 50,
      sourceEndMinute: 316,
      fillMinute: 316,
      fillSeconds: 40,
      observedMinute: 329,
      observedSeconds: 58,
    })
    const forgedHold = decideJevPositionHold({
      cycleId: forgedBeforeClose.fixture.draft.identity.cycleId,
      authorityGenerationHash: '1'.repeat(64),
      protocol: v60,
      portfolio: forgedBeforeClose.portfolio,
      sessionDate,
      observedAt: at(329, 58),
      source: { manifest: fresh329.manifest, rows: fresh329Rows },
    })
    expect(Result.isFailure(forgedHold)).toBe(true)
    if (Result.isFailure(forgedHold)) {
      expect(errorChainMessage(forgedHold.failure)).toContain('effective session horizon')
    }

    // 210m half-day, entry at m=165, fill at m=166:40, hold=35 -> P2_EXIT at m=201:00, maximumHoldExitAt m=201:10
    const halfDay = calendarWithMinutes(210)
    const halfManaged = makeManaged({
      protocol: v60,
      calendar: halfDay,
      tag: 'P2_MID_SEMI',
      hold: 35,
      sourceEndMinute: 166,
      fillMinute: 166,
      fillSeconds: 40,
      observedMinute: 201,
      observedSeconds: 2,
    })
    expect(xenonExitCheckpoint(v60, halfManaged.plan, halfDay, sessionDate, at(200, 59))).toBeUndefined()
    expect(xenonExitCheckpoint(v60, halfManaged.plan, halfDay, sessionDate, at(201, 0))).toBe(
      JevExitReason.XenonPhaseClose,
    )
    expect(jevMaximumHoldSchedule(at(166, 40), halfManaged.plan, v60)).toEqual({
      maximumHoldDueAt: at(201, 40),
      maximumHoldExitAt: at(201, 10),
    })
  })

  test('isolates the 1500bp safety take-profit from sizing while preserving mandatory bracket protection', () => {
    const refPriceMicros = usdToMicros(100)
    const with1500 = planXenonProtectiveBracket({
      symbol: 'AMD',
      side: 'LONG',
      refPriceMicros,
      stopBps: 150,
      stopLimitSlippageBps: 25,
      entryLimitSlippageBps: 10,
      safetyTakeProfitBps: v58SafetyTakeProfitBps,
    })
    const with500 = planXenonProtectiveBracket({
      symbol: 'AMD',
      side: 'LONG',
      refPriceMicros,
      stopBps: 150,
      stopLimitSlippageBps: 25,
      entryLimitSlippageBps: 10,
      safetyTakeProfitBps: 500,
    })
    expect(with1500).not.toBeNull()
    expect(with500).not.toBeNull()
    expect(with1500?.safetyTakeProfitPriceMicros).not.toBeNull()
    expect(with1500?.stopPriceMicros).toBe(with500?.stopPriceMicros)
    expect(with1500?.stopLimitPriceMicros).toBe(with500?.stopLimitPriceMicros)
    expect(with1500?.entryLimitPriceMicros).toBe(with500?.entryLimitPriceMicros)
    // Bracket ordering rejects safety take profit inside entry limit
    expect(
      planXenonProtectiveBracket({
        symbol: 'AMD',
        side: 'LONG',
        refPriceMicros,
        stopBps: 150,
        stopLimitSlippageBps: 25,
        entryLimitSlippageBps: 10,
        safetyTakeProfitBps: 0,
      }),
    ).toBeNull()
  })

  test('preserves v60EquityPolicyHash and legacy V58/V59 hold behavior bit-for-bit', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')

    // V59 retains legacy 149 hold and horizonMinutes=149 on late entries
    const v59Fixture = makeObservedEntryFixture({
      minute: 315,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v59Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59Fixture.owned.verified, { graceMinutes: 2 }),
    )
    const v59Enters = v59Plan.orders.filter((order) => order.action === 'ENTER')
    expect(v59Enters.length).toBeGreaterThan(0)
    for (const order of v59Enters) {
      expect(order.maxHoldMinutes).toBe(149)
    }
    const v59Ctx = v59Plan.featureContexts[0]!
    const v59Req = Result.getOrThrow(xenonV59RequestFromObservation(v59Fixture.owned.verified, v59Ctx))
    expect(record(v59Req.input.numericalState['task'])['horizonMinutes']).toBe(149)
    expect(record(v59Req.input.numericalState['entryEconomics'])['maximumHoldingMinutes']).toBe(149)

    // V58 decideJevExit still rejects hold - 1
    const v58Short = makeManaged({
      protocol: v58,
      tag: 'P2_MID_SEMI',
      hold: 148,
      sourceEndMinute: 181,
      fillMinute: 181,
      fillSeconds: 40,
      observedMinute: 330,
      observedSeconds: 2,
    })
    const snap = makePricingSnapshot(v58Short.fixture, v58, v58Short.calendar, at(330, 2), 'fresh')
    const snapRows = Result.getOrThrow(persistIntradayRecordRows(snap))
    const v58ShortExit = decideJevExit({
      cycleId: v58Short.fixture.draft.identity.cycleId,
      protocol: v58,
      portfolio: v58Short.portfolio,
      sessionDate,
      observedAt: at(330, 2),
      trigger: { reason: JevExitReason.XenonPhaseClose, manifest: snap.manifest, rows: snapRows },
    })
    expect(Result.isFailure(v58ShortExit)).toBe(true)
    if (Result.isFailure(v58ShortExit)) {
      expect(errorChainMessage(v58ShortExit.failure)).toContain(
        'maximumHoldingMinutes does not match the Xenon wave policy',
      )
    }
  })
})
