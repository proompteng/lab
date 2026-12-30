import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { OrderSide, OrderStatus } from '../execution/contracts'
import { decidePositionProtection } from '../execution/position-protection'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions, type MarketHours } from '../market-hours'
import { liquidationReasonUrgency } from '../observe-composition/multi-symbol-protection-machine'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevExit, JevExitReason, JevExitTargetSchema } from './exit'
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
import { evaluateJevPositionManagement, jevBreadthRegimeQuery, jevPricingQuery } from './runtime'
import { evaluateResolvedSessionReentryGate, resolveCausalSessionReentry } from './session-reentry-policy'
import {
  evaluateXenonP2ContinuityExit,
  isXenonP2ContinuityProtocol,
  xenonP2ContinuityCheckpoint,
} from './xenon-p2-continuity-exit'

const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
const { calendar: baseCalendar, sessionDate } = streamingFixtureRequest()
const baseSession = regularEquitySessions(baseCalendar).find((day) => day.date === sessionDate)!
const openMs = Date.parse(baseSession.openAt)
const at = (minute: number, seconds = 2) => new Date(openMs + minute * 60_000 + seconds * 1_000).toISOString()

const calendarWithMinutes = (totalMinutes: number): MarketHours => {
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

type P2OrOtherTag = 'F1_DIR_SEMI' | 'F3_W1A_L' | 'F3_W1B_ETF' | 'P2_MID_SEMI' | 'P2_MID_MEGA' | 'P2_MID_ETF'

const makeManaged = (options: {
  readonly protocol?: typeof v58 | typeof v59 | typeof v60
  readonly calendar?: MarketHours
  readonly symbol?: string
  readonly side?: 'LONG' | 'SHORT'
  readonly tag?: P2OrOtherTag
  readonly hold?: number
  readonly sourceEndMinute?: number
  readonly fillMinute?: number
  readonly fillSeconds?: number
  readonly observedMinute: number
  readonly observedSeconds?: number
}) => {
  const protocol = options.protocol ?? v60
  const calendar = options.calendar ?? baseCalendar
  const symbol = options.symbol ?? 'NVDA'
  const side = options.side ?? 'LONG'
  const tag = options.tag ?? 'P2_MID_SEMI'
  const hold = options.hold ?? 149
  const sourceEndMinute = options.sourceEndMinute ?? 45
  const fillMinute = options.fillMinute ?? sourceEndMinute
  const fillSeconds = options.fillSeconds ?? 40
  const observedAt = at(options.observedMinute, options.observedSeconds ?? 2)
  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const base = original.exitPolicy.plans['AAPL']
  if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long base plan')

  const longPlan = {
    ...base,
    levels: {
      ...base.levels,
      symbol,
      source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
      sourceStartAt: baseSession.openAt,
      sourceEndAt: at(sourceEndMinute, 0),
      maximumHoldingMinutes: hold,
    },
  }
  const { maximumEntryPriceMicros: _maxEntry, ...commonLevels } = longPlan.levels
  const plan =
    side === 'SHORT'
      ? {
          schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
          levels: {
            ...commonLevels,
            schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
            positionSide: 'SHORT' as const,
            minimumEntryPriceMicros: '99000000',
            stopPriceMicros: '110000000',
            stopLimitPriceMicros: '111000000',
            profitLimitPriceMicros: '90000000',
          },
          maximumQuantityAtoms: '10000000000',
          collateralMicros: '500000000',
          saleNetProceedsMicros: '500000000',
          estimatedStopPnlMicros: '-50000000',
          estimatedTargetPnlMicros: '50000000',
        }
      : longPlan

  const state = original.brokerState
  const basePos = state.positions[0]!
  const baseOrder = state.orders[0]!
  const positions = [
    side === 'SHORT'
      ? {
          ...basePos,
          symbol,
          quantityAtoms: '-5000000000',
          costBasisMicros: '-500000000',
          marketValueMicros: '-500000000',
          unrealizedPnlMicros: '0',
        }
      : { ...basePos, symbol },
  ]
  const orders = [{ ...baseOrder, symbol, side: side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy }]
  const hash = Result.getOrThrow(reconciledStateHash({ ...state, positions, orders }))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...original,
      concurrentDisjointPositions: true,
      brokerState: {
        ...state,
        positions,
        orders,
        reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
      },
      entryFills: original.entryFills.map((fill) => ({
        ...fill,
        symbol,
        side: side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy,
        occurredAt: at(fillMinute, fillSeconds),
      })),
      exitPolicy: {
        ...original.exitPolicy,
        maximumHoldingMinutes: protocol.maximumHoldingMinutes,
        plans: { [symbol]: plan },
      },
    }),
  )
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  return { fixture, plan, portfolio, observedAt, calendar, symbol, protocol }
}

const makePricingSnapshot = (
  fixture: ReturnType<typeof makeManaged>['fixture'],
  symbol: string,
  protocol: typeof v58 | typeof v59 | typeof v60,
  calendar: MarketHours,
  observedAt: string,
  override?: {
    readonly bidPrice?: number
    readonly askPrice?: number
    readonly bidSize?: number
    readonly askSize?: number
    readonly stale?: boolean
  },
): VerifiedStrategyMarketSnapshot => {
  const q = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })
  const staleAt = override?.stale
    ? new Date(Date.parse(observedAt) - protocol.maximumQuoteAgeMs - 1_000).toISOString()
    : undefined
  const customized = {
    ...raw,
    quotes: raw.quotes.map((quote) =>
      quote.symbol === symbol
        ? {
            ...quote,
            ...(override?.bidPrice === undefined ? {} : { bidPrice: override.bidPrice }),
            ...(override?.askPrice === undefined ? {} : { askPrice: override.askPrice }),
            ...(override?.bidSize === undefined ? {} : { bidSize: override.bidSize }),
            ...(override?.askSize === undefined ? {} : { askSize: override.askSize }),
            ...(staleAt === undefined ? {} : { eventAt: staleAt, ingestedAt: staleAt }),
          }
        : quote,
    ),
    latestQuotes: {
      ...raw.latestQuotes,
      ...(raw.latestQuotes[symbol] === undefined
        ? {}
        : {
            [symbol]: {
              ...raw.latestQuotes[symbol]!,
              ...(override?.bidPrice === undefined ? {} : { bidPrice: override.bidPrice }),
              ...(override?.askPrice === undefined ? {} : { askPrice: override.askPrice }),
              ...(override?.bidSize === undefined ? {} : { bidSize: override.bidSize }),
              ...(override?.askSize === undefined ? {} : { askSize: override.askSize }),
              ...(staleAt === undefined ? {} : { eventAt: staleAt, ingestedAt: staleAt }),
            },
          }),
    },
  }
  return streamingFixtureFromRaw(customized, q).snapshot
}

const makeBreadthSnapshot = (
  fixture: ReturnType<typeof makeManaged>['fixture'],
  protocol: typeof v58 | typeof v59 | typeof v60,
  calendar: MarketHours,
  observedAt: string,
  options: {
    readonly prevMinute: number
    readonly currMinute: number
    readonly closeAtCurrBySymbol: Readonly<Record<string, number>>
    readonly defaultPrevClose?: number
    readonly defaultCurrClose?: number
    readonly mutateBar?: (
      bar: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number],
    ) => ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number] | null
    readonly duplicateSymbol?: string
  },
): VerifiedStrategyMarketSnapshot => {
  const q = Result.getOrThrow(jevBreadthRegimeQuery(fixture.draft, protocol, calendar, observedAt))
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })
  const prevAt = at(options.prevMinute, 0)
  const currAt = at(options.currMinute, 0)
  const defaultPrev = options.defaultPrevClose ?? 100
  const defaultCurr = options.defaultCurrClose ?? 100
  const bars: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number][] = []
  for (const bar of raw.bars) {
    let close = bar.close
    if (bar.eventAt === prevAt) {
      close = defaultPrev
    } else if (bar.eventAt === currAt) {
      close = options.closeAtCurrBySymbol[bar.symbol] ?? defaultCurr
    }
    const next = {
      ...bar,
      open: close,
      close,
      high: close,
      low: close,
      vwap: close,
      volume: bar.volume > 0 ? bar.volume : 1_000,
    }
    const mutated = options.mutateBar ? options.mutateBar(next) : next
    if (mutated !== null) {
      bars.push(mutated)
      if (options.duplicateSymbol === mutated.symbol && mutated.eventAt === currAt) {
        bars.push({ ...mutated })
      }
    }
  }
  return streamingFixtureFromRaw({ ...raw, bars }, q).snapshot
}

const runManagement = (ctx: ReturnType<typeof makeManaged>, marketData: IntradayMarketDataService) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(ctx.observedAt))
      return yield* evaluateJevPositionManagement({
        cycle: {
          ...ctx.fixture.draft,
          state: CycleState.Active,
          bindings: { decisionHash: ctx.portfolio.entryDecisionHash },
          stateVersion: 1,
          createdAt: ctx.observedAt,
          updatedAt: ctx.observedAt,
        },
        entryDecisionHash: ctx.portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        protocol: ctx.protocol,
        calendar: ctx.calendar,
        brokerState: ctx.portfolio.brokerState,
        symbol: ctx.symbol,
        marketData,
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(JevPositionStore, { read: () => Effect.succeed(ctx.portfolio) }),
          TestClock.layer(),
        ),
      ),
    ),
  )

describe('V60 P2 RV-continuity exit', () => {
  test('restricts protocol scope to V60 PAPER and preserves v60EquityPolicyHash', () => {
    expect(isXenonP2ContinuityProtocol(v60)).toBe(true)
    expect(isXenonP2ContinuityProtocol(v59)).toBe(false)
    expect(isXenonP2ContinuityProtocol(v58)).toBe(false)
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
  })

  test('enforces checkpoint cadence, entry grace, non-P2 exclusion, and half-day close bound', () => {
    const p2At45 = makeManaged({ tag: 'P2_MID_SEMI', sourceEndMinute: 45, observedMinute: 60 })
    expect(xenonP2ContinuityCheckpoint(v60, p2At45.plan, baseCalendar, sessionDate, at(45))).toBeUndefined()
    expect(xenonP2ContinuityCheckpoint(v60, p2At45.plan, baseCalendar, sessionDate, at(60))).toBeUndefined()
    expect(xenonP2ContinuityCheckpoint(v60, p2At45.plan, baseCalendar, sessionDate, at(61))).toEqual({
      previousMinute: 45,
      minute: 60,
    })
    expect(xenonP2ContinuityCheckpoint(v60, p2At45.plan, baseCalendar, sessionDate, at(59))).toBeUndefined()
    expect(xenonP2ContinuityCheckpoint(v60, p2At45.plan, baseCalendar, sessionDate, at(62))).toBeUndefined()
    expect(xenonP2ContinuityCheckpoint(v60, p2At45.plan, baseCalendar, sessionDate, at(75))).toBeUndefined()
    expect(xenonP2ContinuityCheckpoint(v60, p2At45.plan, baseCalendar, sessionDate, at(76))).toEqual({
      previousMinute: 60,
      minute: 75,
    })

    // Grace entry at originating minute 45 with sourceEndMinute=47 first checks at m=60 (observed m+1=61).
    const grace = makeManaged({ tag: 'P2_MID_SEMI', sourceEndMinute: 47, observedMinute: 61 })
    expect(xenonP2ContinuityCheckpoint(v60, grace.plan, baseCalendar, sessionDate, at(48))).toBeUndefined()
    expect(xenonP2ContinuityCheckpoint(v60, grace.plan, baseCalendar, sessionDate, at(61))).toEqual({
      previousMinute: 45,
      minute: 60,
    })

    // V58/V59 and non-P2 legs are ignored.
    expect(xenonP2ContinuityCheckpoint(v59, p2At45.plan, baseCalendar, sessionDate, at(61))).toBeUndefined()
    expect(xenonP2ContinuityCheckpoint(v58, p2At45.plan, baseCalendar, sessionDate, at(61))).toBeUndefined()
    for (const nonP2 of ['F1_DIR_SEMI', 'F3_W1A_L', 'F3_W1B_ETF'] as const) {
      const other = makeManaged({
        tag: nonP2,
        hold: nonP2 === 'F3_W1B_ETF' ? 90 : 119,
        sourceEndMinute: 1,
        observedMinute: 61,
      })
      expect(xenonP2ContinuityCheckpoint(v60, other.plan, baseCalendar, sessionDate, at(61))).toBeUndefined()
    }

    // Half-day 210m: flatten=205, xenonP2ExitMinute=200. m=195 eligible, m=200 excluded.
    const halfDay = calendarWithMinutes(210)
    const halfP2 = makeManaged({ calendar: halfDay, tag: 'P2_MID_SEMI', sourceEndMinute: 165, observedMinute: 196 })
    expect(xenonP2ContinuityCheckpoint(v60, halfP2.plan, halfDay, sessionDate, at(196))).toEqual({
      previousMinute: 180,
      minute: 195,
    })
    expect(xenonP2ContinuityCheckpoint(v60, halfP2.plan, halfDay, sessionDate, at(201))).toBeUndefined()
  })

  test('triggers LONG and SHORT across P2_MID_SEMI, P2_MID_MEGA, and P2_MID_ETF when RV and broad tape both flip', () => {
    const cases: readonly {
      readonly symbol: string
      readonly tag: 'P2_MID_SEMI' | 'P2_MID_MEGA' | 'P2_MID_ETF'
      readonly side: 'LONG' | 'SHORT'
      readonly closes: Readonly<Record<string, number>>
      readonly defaultCurrClose: number
    }[] = [
      {
        symbol: 'NVDA',
        tag: 'P2_MID_SEMI',
        side: 'LONG',
        closes: { QQQ: 99.8, IWM: 99.8, NVDA: 99.5 },
        defaultCurrClose: 99.9,
      },
      {
        symbol: 'MSFT',
        tag: 'P2_MID_MEGA',
        side: 'SHORT',
        closes: { QQQ: 100.2, IWM: 100.2, MSFT: 100.5 },
        defaultCurrClose: 100.1,
      },
      {
        symbol: 'QQQ',
        tag: 'P2_MID_ETF',
        side: 'LONG',
        closes: { QQQ: 99.6, IWM: 99.8 },
        defaultCurrClose: 99.9,
      },
      {
        symbol: 'IWM',
        tag: 'P2_MID_ETF',
        side: 'SHORT',
        closes: { QQQ: 100.2, IWM: 100.4 },
        defaultCurrClose: 100.1,
      },
    ]

    for (const c of cases) {
      const ctx = makeManaged({
        symbol: c.symbol,
        tag: c.tag,
        side: c.side,
        sourceEndMinute: 45,
        observedMinute: 61,
      })
      const snapshot = makeBreadthSnapshot(ctx.fixture, v60, baseCalendar, ctx.observedAt, {
        prevMinute: 45,
        currMinute: 60,
        closeAtCurrBySymbol: c.closes,
        defaultCurrClose: c.defaultCurrClose,
      })
      const decision = Result.getOrThrow(evaluateXenonP2ContinuityExit({ protocol: v60, plan: ctx.plan, snapshot }))
      expect(decision.shouldExit, `${c.tag} ${c.symbol} ${c.side}`).toBe(true)
      expect(decision.checkpoint).toEqual({ previousMinute: 45, minute: 60 })
      expect(decision.side).toBe(c.side)
      expect(decision.rvReturnBps).not.toBeNull()
      expect(decision.broadEtfReturnBps).not.toBeNull()
      expect(decision.broadTapeMedianBps).not.toBeNull()
    }
  })

  test('holds when any single condition fails or sits at exact zero', () => {
    const ctx = makeManaged({ symbol: 'NVDA', side: 'LONG', sourceEndMinute: 45, observedMinute: 61 })
    const scenarios: readonly {
      readonly name: string
      readonly closes: Readonly<Record<string, number>>
      readonly defaultCurrClose: number
    }[] = [
      // RV adverse, but broad ETF positive
      { name: 'rv-adverse-etf-positive', closes: { QQQ: 100.2, IWM: 100.2, NVDA: 99.8 }, defaultCurrClose: 99.8 },
      // Broad ETF & median flipped, but RV positive (outperforming ETF)
      { name: 'etf-median-down-rv-positive', closes: { QQQ: 99.5, IWM: 99.5, NVDA: 99.7 }, defaultCurrClose: 99.6 },
      // Broad ETF down & RV adverse, but universe median positive
      { name: 'rv-etf-down-median-positive', closes: { QQQ: 99.8, IWM: 99.8, NVDA: 99.5 }, defaultCurrClose: 100.2 },
      // Exact zero RV
      { name: 'rv-exact-zero', closes: { QQQ: 99.8, IWM: 99.8, NVDA: 99.8 }, defaultCurrClose: 99.8 },
      // Exact zero broad ETF
      { name: 'etf-exact-zero', closes: { QQQ: 100, IWM: 100, NVDA: 99.5 }, defaultCurrClose: 99.8 },
      // Exact zero universe median
      { name: 'median-exact-zero', closes: { QQQ: 99.8, IWM: 99.8, NVDA: 99.5 }, defaultCurrClose: 100 },
    ]
    for (const s of scenarios) {
      const snapshot = makeBreadthSnapshot(ctx.fixture, v60, baseCalendar, ctx.observedAt, {
        prevMinute: 45,
        currMinute: 60,
        closeAtCurrBySymbol: s.closes,
        defaultCurrClose: s.defaultCurrClose,
      })
      const decision = Result.getOrThrow(evaluateXenonP2ContinuityExit({ protocol: v60, plan: ctx.plan, snapshot }))
      expect(decision.shouldExit, s.name).toBe(false)
    }
  })

  test('fails closed on missing/stale/invalid bars and rejects duplicate bars', () => {
    const ctx = makeManaged({ symbol: 'NVDA', side: 'LONG', sourceEndMinute: 45, observedMinute: 61 })
    const baseOpts = {
      prevMinute: 45,
      currMinute: 60,
      closeAtCurrBySymbol: { QQQ: 99.8, IWM: 99.8, NVDA: 99.5 },
      defaultCurrClose: 99.9,
    }
    const failClosedMutations: readonly {
      readonly name: string
      readonly mutateBar: (
        bar: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number],
      ) => ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number] | null
    }[] = [
      { name: 'missing-held-bar', mutateBar: (b) => (b.symbol === 'NVDA' && b.eventAt === at(60, 0) ? null : b) },
      {
        name: 'missing-both-etfs',
        mutateBar: (b) => ((b.symbol === 'QQQ' || b.symbol === 'IWM') && b.eventAt === at(45, 0) ? null : b),
      },
      {
        name: 'fewer-than-4-valid',
        mutateBar: (b) => (b.eventAt === at(60, 0) && !['NVDA', 'QQQ', 'IWM'].includes(b.symbol) ? null : b),
      },
      {
        name: 'zero-volume-held',
        mutateBar: (b) => (b.symbol === 'NVDA' && b.eventAt === at(60, 0) ? { ...b, volume: 0 } : b),
      },
      {
        name: 'future-ingestedAt',
        mutateBar: (b) => (b.symbol === 'NVDA' && b.eventAt === at(60, 0) ? { ...b, ingestedAt: at(61, 5) } : b),
      },
      {
        name: 'non-regular-session',
        mutateBar: (b) =>
          b.symbol === 'NVDA' && b.eventAt === at(60, 0) ? { ...b, marketSession: 'post' as const } : b,
      },
      {
        name: 'non-final-bar',
        mutateBar: (b) => (b.symbol === 'NVDA' && b.eventAt === at(60, 0) ? { ...b, final: false } : b),
      },
    ]

    const baseSnapshot = makeBreadthSnapshot(ctx.fixture, v60, baseCalendar, ctx.observedAt, baseOpts)
    for (const m of failClosedMutations) {
      const mutatedBars = baseSnapshot.bars
        .map((bar) => m.mutateBar(bar))
        .filter((bar): bar is NonNullable<typeof bar> => bar !== null)
      const decision = Result.getOrThrow(
        evaluateXenonP2ContinuityExit({
          protocol: v60,
          plan: ctx.plan,
          snapshot: { ...baseSnapshot, bars: mutatedBars },
        }),
      )
      expect(decision.shouldExit, m.name).toBe(false)
    }

    const dupBars = [...baseSnapshot.bars]
    const targetBar = dupBars.find((bar) => bar.symbol === 'NVDA' && bar.eventAt === at(60, 0))!
    dupBars.push({ ...targetBar })
    expect(
      Result.isFailure(
        evaluateXenonP2ContinuityExit({
          protocol: v60,
          plan: ctx.plan,
          snapshot: { ...baseSnapshot, bars: dupBars },
        }),
      ),
    ).toBe(true)
  })

  test('drives evaluateJevPositionManagement, strict replay, protection cancel/liquidate, and urgency', async () => {
    expect(liquidationReasonUrgency(JevExitReason.XenonP2ContinuityExit)).toBe(4)

    const ctx = makeManaged({ symbol: 'NVDA', side: 'LONG', sourceEndMinute: 45, observedMinute: 61 })
    const pricing = makePricingSnapshot(ctx.fixture, 'NVDA', v60, baseCalendar, ctx.observedAt)
    const breadth = makeBreadthSnapshot(ctx.fixture, v60, baseCalendar, ctx.observedAt, {
      prevMinute: 45,
      currMinute: 60,
      closeAtCurrBySymbol: { QQQ: 99.8, IWM: 99.8, NVDA: 99.5 },
      defaultCurrClose: 99.9,
    })
    const result = await runManagement(ctx, {
      check: Effect.void,
      loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth : pricing),
      verifyReference: () => Effect.die('unused'),
    })
    expect(result._tag).toBe('Exit')
    if (result._tag !== 'Exit') throw new Error('Expected XenonP2ContinuityExit')
    expect(result.target.reason).toBe(JevExitReason.XenonP2ContinuityExit)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)

    // Armed protection must cancel first; absent protection must liquidate.
    const cancelAction = decidePositionProtection({
      plan: ctx.plan,
      prices: ctx.plan.levels,
      entry: { _tag: 'Settled' },
      quantityAtoms: 5_000_000_000n,
      protection: {
        _tag: 'Armed',
        intentId: 'a'.repeat(64),
        method: 'STOP_LIMIT',
        quantityAtoms: 5_000_000_000n,
        stopPriceMicros: BigInt(ctx.plan.levels.stopPriceMicros),
        stopLimitPriceMicros: BigInt(ctx.plan.levels.stopLimitPriceMicros),
        profitLimitPriceMicros: null,
      },
      exitDue: false,
      exitTarget: result.target,
      observedAt: ctx.observedAt,
    })
    expect(cancelAction._tag).toBe('CancelProtection')

    const liquidateAction = decidePositionProtection({
      plan: ctx.plan,
      prices: ctx.plan.levels,
      entry: { _tag: 'Settled' },
      quantityAtoms: 5_000_000_000n,
      protection: { _tag: 'Absent' },
      exitDue: false,
      exitTarget: result.target,
      observedAt: ctx.observedAt,
    })
    expect(liquidateAction._tag).toBe('Liquidate')

    // V59 replay rejects P2_RV_CONTINUITY_EXIT.
    expect(Result.isFailure(decideJevExit({ ...result.target.evidence, protocol: v59 }))).toBe(true)

    // Hold still succeeds cleanly when the pricing snapshot is valid.
    const pricingRows = Result.getOrThrow(persistIntradayRecordRows(pricing))
    expect(
      Result.isSuccess(
        decideJevPositionHold({
          cycleId: result.target.cycleId,
          authorityGenerationHash: '1'.repeat(64),
          protocol: v60,
          portfolio: ctx.portfolio,
          sessionDate,
          observedAt: ctx.observedAt,
          source: { manifest: pricing.manifest, rows: pricingRows },
        }),
      ),
    ).toBe(true)
  })

  test('preserves ProtectiveStop precedence and never bypasses stale/zero-bid quotes during gaps', async () => {
    const ctx = makeManaged({ symbol: 'NVDA', side: 'LONG', sourceEndMinute: 45, observedMinute: 61 })
    const stopPrice = Number(ctx.plan.levels.stopPriceMicros) / 1_000_000
    const stoppedPricing = makePricingSnapshot(ctx.fixture, 'NVDA', v60, baseCalendar, ctx.observedAt, {
      bidPrice: stopPrice - 0.1,
      askPrice: stopPrice,
    })
    const stopped = await runManagement(ctx, {
      check: Effect.void,
      loadSnapshot: (q) =>
        q.purpose === IntradaySnapshotPurpose.BreadthRegime
          ? Effect.die('ProtectiveStop must win before breadth lookup')
          : Effect.succeed(stoppedPricing),
      verifyReference: () => Effect.die('unused'),
    })
    expect(stopped._tag).toBe('Exit')
    if (stopped._tag === 'Exit') expect(stopped.target.reason).toBe(JevExitReason.ProtectiveStop)

    const breadth = makeBreadthSnapshot(ctx.fixture, v60, baseCalendar, ctx.observedAt, {
      prevMinute: 45,
      currMinute: 60,
      closeAtCurrBySymbol: { QQQ: 99.8, IWM: 99.8, NVDA: 99.5 },
      defaultCurrClose: 99.9,
    })
    const basePricing = makePricingSnapshot(ctx.fixture, 'NVDA', v60, baseCalendar, ctx.observedAt)
    const staleAt = new Date(Date.parse(ctx.observedAt) - v60.maximumQuoteAgeMs - 1_000).toISOString()
    const badPricings: readonly VerifiedStrategyMarketSnapshot[] = [
      {
        ...basePricing,
        quotes: basePricing.quotes.map((q) =>
          q.symbol === 'NVDA' ? { ...q, eventAt: staleAt, ingestedAt: staleAt } : q,
        ),
        latestQuotes: {
          ...basePricing.latestQuotes,
          NVDA: { ...basePricing.latestQuotes['NVDA']!, eventAt: staleAt, ingestedAt: staleAt },
        },
      } as VerifiedStrategyMarketSnapshot,
      {
        ...basePricing,
        quotes: basePricing.quotes.map((q) => (q.symbol === 'NVDA' ? { ...q, bidSize: 0 } : q)),
        latestQuotes: { ...basePricing.latestQuotes, NVDA: { ...basePricing.latestQuotes['NVDA']!, bidSize: 0 } },
      } as VerifiedStrategyMarketSnapshot,
    ]
    for (const badPricing of badPricings) {
      const waited = await runManagement(ctx, {
        check: Effect.void,
        loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth : badPricing),
        verifyReference: () => Effect.die('unused'),
      })
      expect(waited).toMatchObject({
        _tag: 'Wait',
        details: { readiness: { reason: DecisionReadinessReason.SnapshotStale } },
      })
    }
  })

  test('preserves P2 pair independence and no-loser-rebuy after a losing continuity exit', async () => {
    const nvdaCtx = makeManaged({ symbol: 'NVDA', side: 'LONG', sourceEndMinute: 45, observedMinute: 61 })
    const msftCtx = makeManaged({ symbol: 'MSFT', side: 'LONG', sourceEndMinute: 45, observedMinute: 61 })
    const breadth = makeBreadthSnapshot(nvdaCtx.fixture, v60, baseCalendar, nvdaCtx.observedAt, {
      prevMinute: 45,
      currMinute: 60,
      closeAtCurrBySymbol: { QQQ: 99.8, IWM: 99.8, NVDA: 99.5, MSFT: 100.0 },
      defaultCurrClose: 99.9,
    })
    const nvdaPricing = makePricingSnapshot(nvdaCtx.fixture, 'NVDA', v60, baseCalendar, nvdaCtx.observedAt)
    const msftPricing = makePricingSnapshot(msftCtx.fixture, 'MSFT', v60, baseCalendar, msftCtx.observedAt)

    const nvdaResult = await runManagement(nvdaCtx, {
      check: Effect.void,
      loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth : nvdaPricing),
      verifyReference: () => Effect.die('unused'),
    })
    const msftResult = await runManagement(msftCtx, {
      check: Effect.void,
      loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth : msftPricing),
      verifyReference: () => Effect.die('unused'),
    })
    expect(nvdaResult._tag).toBe('Exit')
    if (nvdaResult._tag === 'Exit') expect(nvdaResult.target.reason).toBe(JevExitReason.XenonP2ContinuityExit)
    expect(msftResult).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })

    // No loser rebuy: a net-losing early continuity exit blocks same-session reentry on NVDA.
    const accountId = 'acct-p2-rv'
    const history = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate,
        accountId,
        cutoffAt: at(75, 2),
        cutoffMinute: 75,
        sessionFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            fillId: 'fill-entry',
            brokerOrderId: 'ord-entry',
            clientOrderId: 'cid-entry',
            intentId: '1'.repeat(64),
            accountId,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: '10000000000',
            priceAtoms: '100000000000',
            feeMicros: '0',
            occurredAt: at(45, 40),
          },
          {
            schemaVersion: 'bayn.fill.v2',
            fillId: 'fill-exit',
            brokerOrderId: 'ord-exit',
            clientOrderId: 'cid-exit',
            intentId: '2'.repeat(64),
            accountId,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: '10000000000',
            priceAtoms: '99500000000',
            feeMicros: '0',
            occurredAt: at(61, 10),
          },
        ],
        brokerOrders: [
          {
            brokerOrderId: 'ord-entry',
            accountId,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            status: OrderStatus.Filled,
            filledQuantityAtoms: '10000000000',
          },
          {
            brokerOrderId: 'ord-exit',
            accountId,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            status: OrderStatus.Filled,
            filledQuantityAtoms: '10000000000',
          },
        ],
      }),
    )
    const reentry = evaluateResolvedSessionReentryGate({
      history,
      symbol: 'NVDA',
      side: 'LONG',
      evaluatedAt: at(75, 2),
      evaluatedMinute: 75,
    })
    expect(reentry.admitted).toBe(false)
    expect(reentry.reason).toBe('PRIOR_CLOSE_NON_POSITIVE')
  })
})
