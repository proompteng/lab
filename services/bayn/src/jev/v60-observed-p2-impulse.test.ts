import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import {
  OBSERVED_P2_RANKING_CONFIG,
  observedP2ContinuationRejection,
  resolveObservedSettlementStatus,
  selectObservedP2Candidates,
  type XenonObservedQuote,
  type XenonObservedSessionPath,
} from '../strategy/xenon-intraday-core/observed-ranking'
import { defaultXenonFrozenRankingInputs, defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import type { XenonSymbolMeta } from '../strategy/xenon-intraday-core/signals'
import { decideJevEntry } from './decision'
import { makeJevObservation, ownJevObservation } from './observation'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { rollingEntryRejection } from './rolling-entry-confirmation'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import { v52CandidateSymbols } from './v47-equity-policy'
import { makeObservedEntryFixture, type RawFixtureQuote, xenonTestSession } from './xenon-observed.test-support'
import { buildBatchResultForFixture } from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, observedRollingContinuationRejection } from './xenon-signals'

const OBSERVED_ON = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
const OBSERVED_OFF = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })

const symbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

const makeQuote = (mid: number, spreadBps = 2, bidUsd = 60_000, askUsd = 60_000): XenonObservedQuote => {
  const half = (mid * spreadBps) / 20_000
  return {
    bidPrice: mid - half,
    askPrice: mid + half,
    midPrice: mid,
    spreadBps,
    bidNotionalUsd: bidUsd,
    askNotionalUsd: askUsd,
  }
}

const makeSessionPath = (overrides: Partial<XenonObservedSessionPath> = {}): XenonObservedSessionPath => ({
  sessionOpen: 100,
  open30Close: 100.4,
  sessionDollarVolumeUsd: 60_000_000,
  elapsedMinutes: 181,
  prevClose: 100,
  settlementStatus: 'VALID',
  ...overrides,
})

const rebuildWithHistory = (
  fixture: ReturnType<typeof makeObservedEntryFixture>,
  updater: (
    history: NonNullable<ReturnType<typeof makeObservedEntryFixture>['observation']['payload']['xenonHistory']>,
  ) => NonNullable<ReturnType<typeof makeObservedEntryFixture>['observation']['payload']['xenonHistory']>,
) => {
  const history = updater(fixture.observation.payload.xenonHistory!)
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: fixture.observation.payload.cycleId,
      authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
      portfolio: fixture.portfolio,
      protocol: fixture.protocol,
      snapshot: fixture.snapshot,
      xenonHistory: history,
      ...(fixture.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
    }),
  )
  return Result.getOrThrow(ownJevObservation(observation.payload)).verified
}

describe('V60 observed P2 opening-gap vs regular-session repricing (TDD)', () => {
  test('pins pre-specified opening-repricing-v1 constants in OBSERVED_P2_RANKING_CONFIG', () => {
    expect(OBSERVED_P2_RANKING_CONFIG).toMatchObject({
      selectorModel: 'opening-repricing-v1',
      maxSettlementCalendarDays: 5,
      maxUnverifiedOvernightGapFraction: 0.2,
      openingBarMaxMinute: 4,
      openingPhaseMinEndMinute: 25,
      openingPhaseEndMinute: 29,
      minLargeGapBps: 50,
      minLargeGapAtrMultiple: 0.35,
      maxRelativeGapRejectionAtrMultiple: 0.1,
      minRthNetProgressBps: 10,
      minVolNormRthProgress: 0.05,
      minSessionParticipationRatio: 0.35,
      participationRefRatio: 1.5,
    })
  })

  test('prior failure: rejects large LONG and SHORT overnight gaps rejected by regular session', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const sgn = side === 'LONG' ? 1 : -1
      // Prev close 100 -> sessionOpen 101.2 (+120bp gap for LONG; -120bp for SHORT).
      // Regular session reverses to 99.8 (below open for LONG; above open for SHORT),
      // then bounces in the last 30m from 99.3 to 99.8 (+50bp trailing bounce).
      const prevClose = 100
      const sessionOpen = sgn > 0 ? 101.2 : 98.8
      const endClose = sgn > 0 ? 99.8 : 100.2
      const start30Close = sgn > 0 ? 99.3 : 100.7
      const fixture = makeObservedEntryFixture({
        minute: 180,
        closeAtMinute: (_sym, t) => {
          if (t === 0) return sessionOpen
          if (t <= 150) return start30Close
          const frac = (t - 150) / 30
          return start30Close + (endClose - start30Close) * frac
        },
        transformBar: (bar, t) => {
          const close =
            t === 0
              ? sessionOpen
              : t <= 150
                ? start30Close
                : start30Close + (endClose - start30Close) * ((t - 150) / 30)
          const open = t === 0 ? sessionOpen : close
          return {
            ...bar,
            open,
            high: Math.max(open, close) * 1.0005,
            low: Math.min(open, close) * 0.9995,
            close,
            volume: 5_000,
            vwap: close,
          }
        },
      })
      const verified = rebuildWithHistory(fixture, (history) =>
        history.map((day, idx) =>
          idx === history.length - 1
            ? {
                ...day,
                symbols: Object.fromEntries(
                  Object.entries(day.symbols).map(([sym, stats]) => [
                    sym,
                    {
                      ...stats,
                      close: prevClose,
                      rangeBps: 180,
                      ...(stats.closingBars === undefined
                        ? {}
                        : {
                            closingBars: stats.closingBars.map(([m, o, h, l, _c, v]) => [
                              m,
                              o,
                              Math.max(h, prevClose),
                              Math.min(l, prevClose),
                              prevClose,
                              v,
                            ] as const),
                          }),
                    },
                  ]),
                ),
              }
            : day,
        ),
      )

      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(verified, { graceMinutes: 2, featureFlags: OBSERVED_ON }),
      )
      expect(plan.orders.filter((o) => o.action === 'ENTER')).toEqual([])

      // Also verify grace rejection rejects the same rejected-gap leg
      const graceRej = observedRollingContinuationRejection({
        symbol: 'AMD',
        side,
        protocol: verified.protocol,
        manifest: verified.snapshot.manifest,
        bars: verified.snapshot.bars,
        latestQuotes: verified.snapshot.latestQuotes,
        ...(verified.xenonHistory === undefined ? {} : { xenonHistory: verified.xenonHistory }),
        open: xenonTestSession.openMs,
        minute: 180,
        originatingMinute: 180,
      })
      expect(graceRej).toBeDefined()
    }
  })

  test('admits confirmed regular-session repricing with participation and counter-gap reversal', () => {
    // Market opens down -100bp gap (prevClose 100 -> sessionOpen 99), then buyers reprice cleanly
    // upward during RTH to 100.2 (+121bp from open) with strong participation.
    const cm = symbols.map(() => 100.2)
    const c150 = symbols.map(() => 99.6)
    const valM = symbols.map(() => true)
    const val150 = symbols.map(() => true)
    const atr = symbols.map(() => 180)
    const dvol = symbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : 100_000_000))
    const quotes = symbols.map((_, i) => makeQuote(cm[i]!))
    const windowStats = symbols.map((_, i) => ({
      retRecentBps: 15,
      windowVwap: cm[i]! * 0.999,
      windowDollarVolumeUsd: 2_000_000,
      pathEfficiency: 0.85,
    }))
    const sessionPaths = symbols.map((s) =>
      makeSessionPath({
        sessionOpen: s.symbol === 'AMD' ? 99.0 : 99.2,
        open30Close: s.symbol === 'AMD' ? 99.5 : 99.4,
        sessionDollarVolumeUsd: s.symbol === 'QQQ' ? 450_000_000 : 80_000_000,
        prevClose: 100,
        settlementStatus: 'VALID',
      }),
    )

    const sel = selectObservedP2Candidates({
      policy: defaultXenonIntradayCorePolicy,
      symbols,
      cm,
      c150,
      valM,
      val150,
      atr,
      dvol,
      observed: { quotes, windowStats, sessionPaths },
    })
    expect(sel.side).toBe(1)
    expect(sel.coreLegs.map((l) => l.sym)).toContain('AMD')
    expect(sel.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])
  })

  test('resolves settlement status for missing, stale, holiday, extended closure, and split gaps', () => {
    expect(
      resolveObservedSettlementStatus({
        prevSessionDate: '2026-09-03',
        sessionDate: '2026-09-04',
        prevClose: undefined,
        sessionOpen: 100,
        calendarSessionDates: ['2026-09-03', '2026-09-04'],
      }),
    ).toBe('MISSING')

    // Stale: > 5 calendar days
    expect(
      resolveObservedSettlementStatus({
        prevSessionDate: '2026-09-01',
        sessionDate: '2026-09-07',
        prevClose: 100,
        sessionOpen: 101,
        calendarSessionDates: ['2026-09-01', '2026-09-07'],
      }),
    ).toBe('STALE')

    // Stale: intervening regular session skipped
    expect(
      resolveObservedSettlementStatus({
        prevSessionDate: '2026-09-02',
        sessionDate: '2026-09-04',
        prevClose: 100,
        sessionOpen: 101,
        calendarSessionDates: ['2026-09-02', '2026-09-03', '2026-09-04'],
      }),
    ).toBe('STALE')

    // Holiday gaps: 2d, 4d, 5d accepted when no intervening calendar session
    for (const prev of ['2026-09-02', '2026-08-31', '2026-08-30']) {
      expect(
        resolveObservedSettlementStatus({
          prevSessionDate: prev,
          sessionDate: '2026-09-04',
          prevClose: 100,
          sessionOpen: 101,
          calendarSessionDates: [prev, '2026-09-04'],
        }),
      ).toBe('VALID')
    }

    // Overnight split (>= 20% jump)
    expect(
      resolveObservedSettlementStatus({
        prevSessionDate: '2026-09-03',
        sessionDate: '2026-09-04',
        prevClose: 100,
        sessionOpen: 120,
        calendarSessionDates: ['2026-09-03', '2026-09-04'],
      }),
    ).toBe('UNVERIFIED_SPLIT')
  })

  test('enforces unverified split exclusion, small move floors, participation, and benchmark co-move', () => {
    // Low participation rejected
    const lowRvol = observedP2ContinuationRejection({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 100,
      endClose: 100.8,
      quote: makeQuote(100.8),
      windowStats: {
        retRecentBps: 15,
        windowVwap: 100.4,
        windowDollarVolumeUsd: 2_000_000,
        pathEfficiency: 0.85,
      },
      atrBps: 180,
      sessionPath: makeSessionPath({
        sessionOpen: 100,
        open30Close: 100.3,
        sessionDollarVolumeUsd: 10_000_000,
        elapsedMinutes: 181,
        prevClose: 100,
        settlementStatus: 'VALID',
      }),
      dvolUsd: 100_000_000,
      isEtf: false,
      benchGapBps: 0,
      benchRthRetBps: 30,
    })
    expect(lowRvol).toContain('participation')

    // Small RTH move (< 10bp net) rejected
    const tinyRth = observedP2ContinuationRejection({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 99.6,
      endClose: 100.1,
      quote: makeQuote(100.1),
      windowStats: {
        retRecentBps: 10,
        windowVwap: 99.9,
        windowDollarVolumeUsd: 2_000_000,
        pathEfficiency: 0.85,
      },
      atrBps: 180,
      sessionPath: makeSessionPath({ sessionOpen: 100, open30Close: 100.05, prevClose: 100 }),
      dvolUsd: 100_000_000,
      isEtf: false,
      benchGapBps: 0,
      benchRthRetBps: 5,
    })
    expect(tinyRth).toContain('progress')

    // Stock lagging benchmark RTH rejected
    const lagging = observedP2ContinuationRejection({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 100,
      endClose: 100.4,
      quote: makeQuote(100.4),
      windowStats: {
        retRecentBps: 10,
        windowVwap: 100.2,
        windowDollarVolumeUsd: 2_000_000,
        pathEfficiency: 0.85,
      },
      atrBps: 180,
      sessionPath: makeSessionPath({ sessionOpen: 100, open30Close: 100.2, prevClose: 100 }),
      dvolUsd: 100_000_000,
      isEtf: false,
      benchGapBps: 0,
      benchRthRetBps: 60,
    })
    expect(lagging).toContain('benchmark')

    // Small overnight gap (< 50bp) does not trigger large-gap veto when RTH is confirmed
    const smallGapOk = observedP2ContinuationRejection({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 100,
      endClose: 100.6,
      quote: makeQuote(100.6),
      windowStats: {
        retRecentBps: 10,
        windowVwap: 100.3,
        windowDollarVolumeUsd: 2_000_000,
        pathEfficiency: 0.85,
      },
      atrBps: 180,
      sessionPath: makeSessionPath({ sessionOpen: 100.3, open30Close: 100.4, prevClose: 100 }),
      dvolUsd: 100_000_000,
      isEtf: false,
      benchGapBps: 10,
      benchRthRetBps: 20,
    })
    expect(smallGapOk).toBeUndefined()
  })

  test('preserves legacy behavior on V59 and V60 with xenonObservedRanking=false', () => {
    const v60Fixture = makeObservedEntryFixture({ minute: 180 })
    const v59Fixture = makeObservedEntryFixture({ minute: 180, protocolDocument: candidateJevProtocolV59Document })
    const v60Off = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v60Fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_OFF }),
    )
    const v59On = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59Fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON }),
    )
    expect(v60Off.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['NVDA', 'INTC', 'QQQ'])
    expect(v59On.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['NVDA', 'INTC', 'QQQ'])
    expect(candidateJevProtocolV60Document.schemaVersion).toBe('bayn.jev.protocol.v60')
  })

  test('market-level rejected gap vetoes basket and unverified split is excluded from median', () => {
    const cm = symbols.map(() => 100.3)
    const c150 = symbols.map(() => 99.8)
    const valM = symbols.map(() => true)
    const val150 = symbols.map(() => true)
    const atr = symbols.map(() => 180)
    const dvol = symbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : 100_000_000))
    const quotes = symbols.map((_, i) => makeQuote(cm[i]!))
    const windowStats = symbols.map((_, i) => ({
      retRecentBps: 12,
      windowVwap: cm[i]! * 0.999,
      windowDollarVolumeUsd: 2_000_000,
      pathEfficiency: 0.8,
    }))
    // Benchmark QQQ gapped up +100bp (prevClose 100 -> open 101) and rejected to 100.3 (-69bp RTH).
    const rejectedPaths = symbols.map((s) =>
      makeSessionPath({
        sessionOpen: s.symbol === 'QQQ' ? 101 : 100,
        open30Close: s.symbol === 'QQQ' ? 100.5 : 100.1,
        sessionDollarVolumeUsd: s.symbol === 'QQQ' ? 300_000_000 : 80_000_000,
        prevClose: 100,
        settlementStatus: 'VALID',
      }),
    )
    const vetoed = selectObservedP2Candidates({
      policy: defaultXenonIntradayCorePolicy,
      symbols,
      cm,
      c150,
      valM,
      val150,
      atr,
      dvol,
      observed: { quotes, windowStats, sessionPaths: rejectedPaths },
    })
    expect(vetoed.side).toBeNull()
    expect(vetoed.coreLegs).toEqual([])
    expect(vetoed.etfLegs).toEqual([])

    // Unverified split on AMD (25% jump) is excluded from gap median and rejected cleanly.
    const splitPaths = symbols.map((s) =>
      makeSessionPath({
        sessionOpen: s.symbol === 'AMD' ? 125 : 100,
        open30Close: s.symbol === 'AMD' ? 125.2 : 100.1,
        sessionDollarVolumeUsd: s.symbol === 'QQQ' ? 300_000_000 : 80_000_000,
        prevClose: 100,
        settlementStatus: s.symbol === 'AMD' ? 'UNVERIFIED_SPLIT' : 'VALID',
      }),
    )
    const splitRes = selectObservedP2Candidates({
      policy: defaultXenonIntradayCorePolicy,
      symbols,
      cm: symbols.map((s) => (s.symbol === 'AMD' ? 125.5 : 100.3)),
      c150: symbols.map((s) => (s.symbol === 'AMD' ? 124.5 : 99.8)),
      valM,
      val150,
      atr,
      dvol,
      observed: { quotes: symbols.map((s) => makeQuote(s.symbol === 'AMD' ? 125.5 : 100.3)), windowStats, sessionPaths: splitPaths },
    })
    expect(splitRes.side).toBe(1)
    expect(splitRes.coreLegs.map((l) => l.sym)).not.toContain('AMD')
  })

  test('fails closed on missing opening bars and insufficient [0..29] coverage', () => {
    for (const dropKind of ['open0to4', 'open25to29', 'sparse0to29'] as const) {
      const fixture = makeObservedEntryFixture({
        minute: 180,
        filterBars: (bar) => {
          const t = Math.round((Date.parse(bar.eventAt) - xenonTestSession.openMs) / 60_000)
          if (dropKind === 'open0to4') return t > 4
          if (dropKind === 'open25to29') return t < 25 || t > 29
          return t > 29 || t % 3 === 0 // only 10 bars in [0..29] < 15
        },
      })
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON }),
      )
      expect(plan.orders.filter((o) => o.action === 'ENTER')).toEqual([])
    }
  })

  test('confirmed regular-session repricing outranks tired gap drifter and handles missing/stale settlement', () => {
    const cm = symbols.map(() => 100.4)
    const c150 = symbols.map(() => 99.9)
    const valM = symbols.map(() => true)
    const val150 = symbols.map(() => true)
    const atr = symbols.map(() => 180)
    const dvol = symbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : 100_000_000))
    const quotes = symbols.map((_, i) => makeQuote(cm[i]!))
    const windowStats = symbols.map((_, i) => ({
      retRecentBps: 12,
      windowVwap: cm[i]! * 0.999,
      windowDollarVolumeUsd: 2_000_000,
      pathEfficiency: 0.85,
    }))
    // AMD: strong RTH repricing from 99.2 (+121bp RTH) + high participation, open30 confirmed.
    // INTC: large gap (+100bp) that sold off in opening 30m (open30 < sessionOpen) and barely crawled back.
    // NVDA: missing settlement -> allowed when RTH progress and participation are confirmed.
    const paths = symbols.map((s) => {
      if (s.symbol === 'AMD') {
        return makeSessionPath({ sessionOpen: 99.2, open30Close: 99.8, sessionDollarVolumeUsd: 120_000_000, prevClose: 99.2, settlementStatus: 'VALID' })
      }
      if (s.symbol === 'INTC') {
        return makeSessionPath({ sessionOpen: 100.2, open30Close: 99.7, sessionDollarVolumeUsd: 40_000_000, prevClose: 99.2, settlementStatus: 'VALID' })
      }
      if (s.symbol === 'NVDA') {
        return makeSessionPath({ sessionOpen: 99.8, open30Close: 100.0, sessionDollarVolumeUsd: 80_000_000, prevClose: null, settlementStatus: 'MISSING' })
      }
      return makeSessionPath({ sessionOpen: 100.0, open30Close: 100.1, sessionDollarVolumeUsd: 60_000_000, prevClose: 100.0, settlementStatus: 'VALID' })
    })
    const res = selectObservedP2Candidates({
      policy: defaultXenonIntradayCorePolicy,
      symbols,
      cm,
      c150,
      valM,
      val150,
      atr,
      dvol,
      observed: { quotes, windowStats, sessionPaths: paths },
    })
    expect(res.coreLegs.map((l) => l.sym)).toContain('AMD')
    expect(res.coreLegs.map((l) => l.sym)).not.toContain('INTC')
    // Confirmed missing-settlement candidate still admitted via grace helper
    const missingOk = observedP2ContinuationRejection({
      symbol: 'NVDA',
      side: 'LONG',
      startClose: 99.9,
      endClose: 100.4,
      quote: makeQuote(100.4),
      windowStats: windowStats[0]!,
      atrBps: 180,
      sessionPath: makeSessionPath({ sessionOpen: 99.8, open30Close: 100.0, sessionDollarVolumeUsd: 80_000_000, prevClose: null, settlementStatus: 'MISSING' }),
      dvolUsd: 100_000_000,
      isEtf: false,
      benchGapBps: 0,
      benchRthRetBps: 40,
    })
    expect(missingOk).toBeUndefined()
  })

  test('grace reuses entry benchmark depth eligibility so disqualified QQQ does not reject MSFT (LONG)', async () => {
    const closeAt = (sign: 1 | -1) => (sym: string, t: number) => {
      const targetRet = sym === 'QQQ' ? 100 : sym === 'MSFT' ? 60 : sym === 'IWM' ? 20 : 15
      if (t <= 150) return 100
      const frac = Math.min(1, (t - 150) / 30)
      return 100 * (1 + (sign * targetRet * frac) / 10_000)
    }
    const transformQuote = (quote: RawFixtureQuote, close: number): RawFixtureQuote => {
      if (quote.symbol === 'QQQ') {
        return {
          ...quote,
          bidPrice: close - 0.01,
          askPrice: close + 0.01,
          bidSize: 39,
          askSize: 39,
        }
      }
      const halfSpread = quote.symbol === 'IWM' ? 0.02 : 0.01
      return {
        ...quote,
        bidPrice: close - halfSpread,
        askPrice: close + halfSpread,
        bidSize: 500,
        askSize: 500,
      }
    }
    const originFixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: closeAt(1),
      transformQuote,
      tradePrice: (sym) => closeAt(1)(sym, 180),
    })
    const graceFixture = makeObservedEntryFixture({
      minute: 181,
      closeAtMinute: closeAt(1),
      transformQuote,
      tradePrice: (sym) => closeAt(1)(sym, 180),
    })
    const originPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(originFixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON }),
    )
    expect(originPlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toContain('MSFT')
    expect(originPlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).not.toContain('QQQ')

    const gracePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(graceFixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON }),
    )
    expect(gracePlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toContain('MSFT')

    expect(
      observedRollingContinuationRejection({
        symbol: 'MSFT',
        side: 'LONG',
        protocol: graceFixture.owned.verified.protocol,
        manifest: graceFixture.owned.verified.snapshot.manifest,
        bars: graceFixture.owned.verified.snapshot.bars,
        latestQuotes: graceFixture.owned.verified.snapshot.latestQuotes,
        ...(graceFixture.owned.verified.xenonHistory === undefined
          ? {}
          : { xenonHistory: graceFixture.owned.verified.xenonHistory }),
        open: xenonTestSession.openMs,
        minute: 181,
        originatingMinute: 180,
      }),
    ).toBeUndefined()

    const batch = await buildBatchResultForFixture(originFixture, OBSERVED_ON, {
      responseFor: (sym, req) =>
        makeV59Response(
          req,
          sym === 'MSFT'
            ? {
                catalyst: 0.96,
                excursion: 0.95,
                exhaustionChase: 0.03,
                adverseReversal: 0.03,
                brokenTape: 0.02,
                scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
              }
            : {
                catalyst: 0.76,
                excursion: 0.75,
                exhaustionChase: 0.12,
                adverseReversal: 0.1,
                brokenTape: 0.08,
                scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
              },
        ),
    })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON }))
    expect(target.selectedSymbols).toContain('MSFT')
    expect(rollingEntryRejection(target, graceFixture.snapshot)).toBeUndefined()
  })

  test('grace reuses entry benchmark short eligibility so unshortable QQQ does not reject MSFT (SHORT)', async () => {
    const closeAt = (sym: string, t: number) => {
      const targetRet = sym === 'QQQ' ? 100 : sym === 'MSFT' ? 60 : sym === 'IWM' ? 20 : 15
      if (t <= 150) return 100
      const frac = Math.min(1, (t - 150) / 30)
      return 100 * (1 - (targetRet * frac) / 10_000)
    }
    const transformQuote = (quote: RawFixtureQuote, close: number): RawFixtureQuote => {
      const halfSpread = quote.symbol === 'IWM' ? 0.02 : 0.01
      return {
        ...quote,
        bidPrice: close - halfSpread,
        askPrice: close + halfSpread,
        bidSize: 500,
        askSize: 500,
      }
    }
    const mutateShortEligibility: NonNullable<Parameters<typeof makeObservedEntryFixture>[0]>['mutateShortEligibility'] = (
      base,
    ) => ({
      ...base,
      QQQ: { ...base['QQQ']!, shortable: false },
    })
    const eligibleCandidate = (sym: string, side?: 'LONG' | 'SHORT') => !(side === 'SHORT' && sym === 'QQQ')

    const originFixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: closeAt,
      transformQuote,
      tradePrice: (sym) => closeAt(sym, 180),
      mutateShortEligibility,
    })
    const graceFixture = makeObservedEntryFixture({
      minute: 181,
      closeAtMinute: closeAt,
      transformQuote,
      tradePrice: (sym) => closeAt(sym, 180),
      mutateShortEligibility,
    })
    const originPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(originFixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON,
        eligibleCandidate,
      }),
    )
    expect(originPlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toContain('MSFT')
    expect(originPlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).not.toContain('QQQ')

    const gracePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(graceFixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON,
        eligibleCandidate,
      }),
    )
    expect(gracePlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toContain('MSFT')

    // With eligibility filter, IWM (-20bp) is benchmark and MSFT (-60bp) stays admitted.
    expect(
      observedRollingContinuationRejection({
        symbol: 'MSFT',
        side: 'SHORT',
        protocol: graceFixture.owned.verified.protocol,
        manifest: graceFixture.owned.verified.snapshot.manifest,
        bars: graceFixture.owned.verified.snapshot.bars,
        latestQuotes: graceFixture.owned.verified.snapshot.latestQuotes,
        ...(graceFixture.owned.verified.xenonHistory === undefined
          ? {}
          : { xenonHistory: graceFixture.owned.verified.xenonHistory }),
        open: xenonTestSession.openMs,
        minute: 181,
        originatingMinute: 180,
        eligibleCandidate: (sym, side) => !(side === 'SHORT' && sym === 'QQQ'),
      }),
    ).toBeUndefined()

    // Negative control: without the eligibility filter, QQQ (-100bp) wins and rejects MSFT.
    expect(
      observedRollingContinuationRejection({
        symbol: 'MSFT',
        side: 'SHORT',
        protocol: graceFixture.owned.verified.protocol,
        manifest: graceFixture.owned.verified.snapshot.manifest,
        bars: graceFixture.owned.verified.snapshot.bars,
        latestQuotes: graceFixture.owned.verified.snapshot.latestQuotes,
        ...(graceFixture.owned.verified.xenonHistory === undefined
          ? {}
          : { xenonHistory: graceFixture.owned.verified.xenonHistory }),
        open: xenonTestSession.openMs,
        minute: 181,
        originatingMinute: 180,
      }),
    ).toContain('benchmark')

    const batch = await buildBatchResultForFixture(originFixture, OBSERVED_ON, {
      responseFor: (sym, req) =>
        makeV59Response(
          req,
          sym === 'MSFT'
            ? {
                catalyst: 0.96,
                excursion: 0.95,
                exhaustionChase: 0.03,
                adverseReversal: 0.03,
                brokenTape: 0.02,
                scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
              }
            : {
                catalyst: 0.76,
                excursion: 0.75,
                exhaustionChase: 0.12,
                adverseReversal: 0.1,
                brokenTape: 0.08,
                scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
              },
        ),
    })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON }))
    expect(target.selectedSymbols).toContain('MSFT')
    expect(rollingEntryRejection(target, graceFixture.snapshot)).toBeUndefined()
  })
})
