import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import {
  compareXenonSchedules,
  defaultXenonParitySymbols,
  simulateXenonParityShadow,
  simulateXenonV59CausalShadowSuite,
  simulateXenonV59P2SingleLegShadow,
  simulateXenonV59P2SingleLegWinnerHoldShadow,
  simulateXenonV59WinnerHoldShadow,
  summarizeXenonCoverageGaps,
  summarizeXenonV59PairedEvidence,
  xenonParityToShadowChallengerReceipt,
  xenonV59ApprovedToShadowChallengerReceipt,
  xenonV59CausalControlChallengerId,
  xenonV59P2SingleLegChallengerId,
  xenonV59P2SingleLegWinnerHoldChallengerId,
  xenonV59ReentryGatedChallengerId,
  xenonV59ReentryGatedToShadowChallengerReceipt,
  xenonV59RetireRollingWinnerProtectChallengerId,
  xenonV59StrongRollingChallengerId,
  xenonV59StrongRollingWinnerProtectChallengerId,
  xenonV59WinnerHoldChallengerId,
  type XenonMinuteBar,
  type XenonParityShadowReceipt,
  type XenonTheoreticalLeg,
  type XenonV59JevEvaluationObservation,
} from './xenon-parity-shadow'

const makeFlatHistory = (days = 20) => {
  const n = v52CandidateSymbols.length
  const histCloses = Array.from({ length: days }, (_, d) =>
    Array.from({ length: n }, (_, i) => 100 + i * 2 + (d % 3) * 0.1),
  )
  const histRanges = Array.from({ length: days }, () => Array.from({ length: n }, () => 200))
  const histDvols = Array.from({ length: days }, () => Array.from({ length: n }, () => 100_000_000))
  return {
    histCloses,
    histRanges,
    histDvols,
    lastSymbols: [...v52CandidateSymbols],
  }
}

const makeSyntheticBars = (totalMinutes: 390 | 210): Record<string, XenonMinuteBar[]> => {
  const bars: Record<string, XenonMinuteBar[]> = {}
  for (let i = 0; i < v52CandidateSymbols.length; i += 1) {
    const sym = v52CandidateSymbols[i]!
    const prevClose = 100 + i * 2 + (19 % 3) * 0.1
    const isQqq = sym === 'QQQ'
    const isSemi = sym === 'NVDA' || sym === 'AMD' || sym === 'SMH' || sym === 'AVGO'
    bars[sym] = Array.from({ length: totalMinutes }, (_, m) => {
      // Strong positive macro & semi open move to trigger F1 entries deterministically.
      const drift = isQqq ? 0.004 : isSemi ? 0.012 : 0.002
      const open = m === 0 ? prevClose * (1 + drift) : prevClose * (1 + drift + m * 0.00002)
      const close = open * (m < 120 ? 1.0003 : 0.9999)
      const high = Math.max(open, close) * 1.0005
      const low = Math.min(open, close) * 0.9995
      return { open, high, low, close, volume: 10_000 }
    })
  }
  return bars
}

const rollingEtfOnlySymbols = defaultXenonParitySymbols.map((s) => (s.symbol === 'QQQ' ? s : { ...s, tobUsd: 1 }))

const makeRollingOnlyBars = (totalMinutes: 390 | 210): Record<string, XenonMinuteBar[]> =>
  Object.fromEntries(
    rollingEtfOnlySymbols.map(({ symbol }) => [
      symbol,
      Array.from({ length: totalMinutes }, (_, m) => {
        const price = symbol === 'QQQ' && m >= 30 ? 100.1 : 100
        return { open: price, high: price, low: price, close: price, volume: 10_000 }
      }),
    ]),
  )

const makeNoSignalBars = (totalMinutes: 390 | 210): Record<string, XenonMinuteBar[]> =>
  Object.fromEntries(
    v52CandidateSymbols.map((symbol) => [
      symbol,
      Array.from({ length: totalMinutes }, () => ({ open: 100, high: 100, low: 100, close: 100, volume: 10_000 })),
    ]),
  )

const makeEval = (
  id: string,
  leg: {
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly tag: string
    readonly signalMinute: number
  },
  overrides: Partial<XenonV59JevEvaluationObservation> = {},
): XenonV59JevEvaluationObservation => ({
  id,
  decisionStatus: 'PLANNED',
  symbol: leg.symbol,
  side: leg.side,
  tag: leg.tag,
  admissionMode: 'VETO_ONLY',
  usable: true,
  activeAdmitted: true,
  activeReason: null,
  convictionAdmitted: true,
  convictionReason: null,
  basketDroppedReason: null,
  signalMinute: leg.signalMinute,
  decisionDelayMs: 400,
  ...overrides,
})

const approveAllEvaluations = (
  det: XenonParityShadowReceipt,
  overrides: Partial<XenonV59JevEvaluationObservation> = {},
): XenonV59JevEvaluationObservation[] =>
  det.theoreticalLegs.map((leg, idx) => makeEval(`ev-det-${idx}`, leg, overrides))

describe('xenon-parity-shadow', () => {
  test('sizes the opening hedge from admitted F1 notionals in every gated trajectory', () => {
    const history = makeFlatHistory()
    const base = {
      sessionDate: '2026-12-23',
      sessionOpenAt: '2026-12-23T14:30:00.000Z',
      totalMinutes: 390 as const,
      openingEquityMicros: '93005280000',
      priorHistory: { ...history, histCloses: history.histCloses.map((row, d) => row.map((p) => p + d * 0.1)) },
      minuteBarsBySymbol: makeSyntheticBars(390),
      feeBpsPerSide: 0,
      slippageBps: 0,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      liveLegs: [],
    }
    const det = Result.getOrThrow(simulateXenonParityShadow(base))
    const hedge = (legs: readonly XenonTheoreticalLeg[]) => legs.find((leg) => leg.tag === 'F1_MEGA_HEDGE')
    expect(hedge(det.theoreticalLegs)?.shares).toBe('359')
    const jevEvaluations = approveAllEvaluations(det).map((ev) =>
      ev.signalMinute === 1 && ev.symbol === 'NVDA' ? { ...ev, activeAdmitted: false, activeReason: 'VETO' } : ev,
    )
    const input = { ...base, jevEvaluations }
    const gated = Result.getOrThrow(simulateXenonParityShadow(input))
    const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(input, gated))
    expect(gated.v59ApprovalParity!.v59GatedCoverageGaps).toEqual([])
    expect(suite.coverageGaps).toEqual([])
    for (const legs of [
      gated.v59ApprovalParity!.v59GatedTrajectoryLegs,
      gated.v59ApprovalParity!.v59ReentryParity!.trajectoryLegs,
      suite.matchedControlLegs,
      suite.p2SingleLegLegs,
      suite.winnerHoldLegs,
      suite.p2SingleLegWinnerHoldLegs,
    ]) {
      // $36,000 hedge × ($36,000 INTC + $43,402.46 QQQ) / ($115,402.46 planned) at the AAPL limit.
      expect(hedge(legs)).toMatchObject({ symbol: 'AAPL', shares: '247', entryMinute: 3 })
      expect(
        legs
          .filter((leg) => leg.signalMinute === 1)
          .map((leg) => leg.symbol)
          .sort(),
      ).toEqual(['AAPL', 'INTC', 'QQQ'])
    }
    expect(gated.theoreticalLegs).toEqual(det.theoreticalLegs)

    // A later veto cannot retroactively resize an already executable hedge.
    const split = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite({
        ...base,
        jevEvaluations: jevEvaluations.map((ev) => (ev.activeAdmitted ? ev : { ...ev, decisionDelayMs: 61_000 })),
      }),
    )
    expect(split.coverageGaps).toContain('GATED_INCOHERENT_F1_BASKET:m1')
    expect(hedge(split.matchedControlLegs)).toBeUndefined()
    expect(split.p2SingleLegNetDeltaMicros).toBeNull()
  })

  test('defaultXenonParitySymbols mirrors the 17 v52CandidateSymbols exactly', () => {
    expect(defaultXenonParitySymbols.map((s) => s.symbol)).toEqual([...v52CandidateSymbols])
  })

  test('fails closed on non-positive equity or negative slippage/fees', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    expect(
      Result.isFailure(
        simulateXenonParityShadow({
          sessionDate: '2026-12-21',
          totalMinutes: 390,
          openingEquityMicros: '0',
          priorHistory: history,
          minuteBarsBySymbol: bars,
          slippageBps: 2,
          liveLegs: [],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        simulateXenonParityShadow({
          sessionDate: '2026-12-21',
          totalMinutes: 390,
          openingEquityMicros: '100000000000',
          priorHistory: history,
          minuteBarsBySymbol: bars,
          slippageBps: -1,
          liveLegs: [],
        }),
      ),
    ).toBe(true)
  })

  test('replays deterministically, decomposes shortfall & converts to ShadowChallengerSessionReceipt', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const first = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        feeBpsPerSide: 0,
        liveLegs: [],
      }),
    )
    const second = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        feeBpsPerSide: 0,
        liveLegs: [],
      }),
    )

    expect(first.schemaVersion).toBe('bayn.xenon-parity-shadow.v1')
    expect(first.mode).toBe('shadow')
    expect(first.grantsLiveCapitalAuthority).toBe(false)
    expect(first.contentHash).toBe(second.contentHash)
    expect(first.theoreticalLegCount).toBeGreaterThan(0)
    expect(first.missedLegCount).toBe(first.theoreticalLegCount)
    expect(first.missedLegOpportunityMicros).toBe(first.theoreticalNetPnlMicros)

    const sampleTheo = first.theoreticalLegs[0]!
    const paired = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        liveLegs: [
          {
            entryId: 'live-1',
            symbol: sampleTheo.symbol,
            side: sampleTheo.side,
            tag: sampleTheo.tag,
            filledShares: Number(sampleTheo.shares),
            entryVwapMicros: (BigInt(sampleTheo.entryPriceMicros) + 50_000n).toString(),
            exitVwapMicros: sampleTheo.exitPriceMicros,
            netPnlMicros: (BigInt(sampleTheo.netPnlMicros) - 50_000n * BigInt(sampleTheo.shares)).toString(),
            feesMicros: '0',
            signalMicros: sampleTheo.entryPriceMicros,
            signalMinute: sampleTheo.signalMinute,
          },
          {
            entryId: 'extra-1',
            symbol: 'TSLA',
            side: 'LONG',
            tag: 'F1_DIR_SEMI',
            filledShares: 10,
            entryVwapMicros: '250000000',
            exitVwapMicros: '251000000',
            netPnlMicros: '10000000',
            feesMicros: '0',
            signalMicros: '250000000',
            signalMinute: 1,
          },
        ],
        liveSkips: first.theoreticalLegs.slice(1).map((leg) => ({
          symbol: leg.symbol,
          side: leg.side,
          tag: leg.tag,
          reason: 'SHORT_BID_DEPTH',
          signalMinute: leg.signalMinute,
        })),
      }),
    )

    expect(paired.matchedLegCount).toBe(1)
    expect(paired.extraLiveLegCount).toBe(1)
    expect(paired.extraLiveLegPnlMicros).toBe('10000000')
    expect(paired.missedLegCount).toBe(first.theoreticalLegCount - 1)
    if (paired.missedLegCount > 0) {
      expect(paired.missedByReason['SHORT_BID_DEPTH']).toBeDefined()
    }
    const sign = sampleTheo.side === 'LONG' ? 1n : -1n
    expect(paired.entrySlippageShortfallMicros).toBe((sign * 50_000n * BigInt(sampleTheo.shares)).toString())
    expect(paired.exitParityShortfallMicros).toBe('0')

    const challenger = Result.getOrThrow(xenonParityToShadowChallengerReceipt(first))
    expect(challenger.schemaVersion).toBe('bayn.shadow-challenger-session.v1')
    expect(challenger.mode).toBe('shadow')
    expect(challenger.grantsLiveCapitalAuthority).toBe(false)
    expect(challenger.challengerId).toBe('xenon-v2d-theoretical-parity')
    expect(challenger.netPnlMicros).toBe(first.theoreticalNetPnlMicros)
    expect(challenger.entryVsReferenceMedianBps).toBeNull()
    expect(challenger.entryVsSignalMedianBps).not.toBeNull()
  })

  test('marks missing active-position bar before flatten window as INCOMPLETE', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const baseline = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    const leg = baseline.theoreticalLegs[0]!
    const gappedBars: Record<string, (XenonMinuteBar | null)[]> = {
      ...bars,
      [leg.symbol]: bars[leg.symbol]!.map((b, m) => (m === leg.entryMinute + 5 ? null : b)),
    }
    const gapped = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: gappedBars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(gapped.status).toBe('INCOMPLETE')
    expect(gapped.coverageGaps.some((g) => g.startsWith(`MISSING_ACTIVE_BAR:${leg.symbol}:m`))).toBe(true)
    const gappedChallenger = Result.getOrThrow(xenonParityToShadowChallengerReceipt(gapped))
    expect(gappedChallenger.status).toBe('INCOMPLETE')
    expect(gappedChallenger.netPnlMicros).toBeNull()
    expect(gappedChallenger.grossPnlMicros).toBeNull()
  })

  test('marks missing decision-bar evidence as INCOMPLETE and computes comparable round-trip slippage', () => {
    const history = makeFlatHistory()
    const empty = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: {},
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(empty.status).toBe('INCOMPLETE')
    expect(empty.coverageGaps.some((g) => g.startsWith('MISSING_DECISION_BAR:'))).toBe(true)

    const bars = makeSyntheticBars(390)
    const parity = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    const challenger = Result.getOrThrow(xenonParityToShadowChallengerReceipt(parity))
    const legRts = parity.theoreticalLegs.flatMap((leg) => (leg.roundTripBps === null ? [] : [leg.roundTripBps]))
    expect(challenger.roundTrip.samples).toBe(legRts.length)
    expect(challenger.roundTrip.meanBps).not.toBeNull()
    expect(challenger.roundTrip.medianBps).not.toBeNull()
    const expectedMean = Number((legRts.reduce((a, b) => a + b, 0) / legRts.length).toFixed(6))
    expect(challenger.roundTrip.meanBps).toBe(expectedMean)
    // Round-trip reflects entry signal-to-open gap + exit slippage, not just constant 2 * slippageBps.
    expect(challenger.roundTrip.medianBps).not.toBe(4)
  })

  test('rolling v59 schedule fires on 390m and 210m half-days without spurious m180/m150 coverage gaps', () => {
    const history = makeFlatHistory()
    const fullRolling = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        symbols: rollingEtfOnlySymbols,
        priorHistory: history,
        minuteBarsBySymbol: makeRollingOnlyBars(390),
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        liveLegs: [],
      }),
    )
    expect(fullRolling.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
    expect(fullRolling.rollingEntries).toBe(true)
    expect(fullRolling.status).toBe('MEASURED')
    expect(fullRolling.theoreticalLegs.some((leg) => leg.tag.startsWith('P2_MID_') && leg.signalMinute === 45)).toBe(
      true,
    )
    expect(Result.getOrThrow(xenonParityToShadowChallengerReceipt(fullRolling)).protocolSchemaVersion).toBe(
      'bayn.jev.protocol.v59',
    )

    const halfRolling = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-11-27',
        totalMinutes: 210,
        openingEquityMicros: '93005280000',
        symbols: rollingEtfOnlySymbols,
        priorHistory: history,
        minuteBarsBySymbol: makeRollingOnlyBars(210),
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        liveLegs: [],
      }),
    )
    expect(halfRolling.status).toBe('MEASURED')
    expect(halfRolling.coverageGaps.some((g) => g.includes(':m180') || g.includes(':m150'))).toBe(false)
    expect(halfRolling.theoreticalLegs.every((leg) => leg.signalMinute <= 165)).toBe(true)
  })

  test('fails closed on partial prior history and unhealthy live evidence', () => {
    const bars = makeSyntheticBars(390)
    const shortResult = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: makeFlatHistory(3),
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(shortResult.status).toBe('INCOMPLETE')
    expect(shortResult.coverageGaps).toContain('INCOMPLETE_PRIOR_HISTORY')

    const badLive = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: makeFlatHistory(20),
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        liveLegs: [],
        liveEvidence: { unverifiedDecisions: 1, noAdmissibleCut: 2, controllerPasses: 0 },
      }),
    )
    expect(badLive.status).toBe('INCOMPLETE')
    expect(badLive.coverageGaps).toContain('LIVE_UNVERIFIED_DECISIONS')
    expect(badLive.coverageGaps).toContain('LIVE_NO_ADMISSIBLE_CUT')
    expect(badLive.coverageGaps).toContain('NO_LIVE_CONTROLLER_PASSES')
  })

  test('applies matched-date regulatory fees (2027 resumed TAF > Q4 2026 TAF waiver)', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const dec2026 = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        feeBpsPerSide: 0,
        applyRegulatoryFees: true,
        liveLegs: [],
      }),
    )
    const jan2027 = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2027-01-04',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        feeBpsPerSide: 0,
        applyRegulatoryFees: true,
        liveLegs: [],
      }),
    )
    expect(BigInt(dec2026.theoreticalFeesMicros)).toBeGreaterThan(0n)
    expect(BigInt(jan2027.theoreticalFeesMicros)).toBeGreaterThan(BigInt(dec2026.theoreticalFeesMicros))
    expect(BigInt(jan2027.theoreticalNetPnlMicros)).toBeLessThan(BigInt(dec2026.theoreticalNetPnlMicros))
  })

  test('uses the first bar open at or after approval, keeping filter attribution at matched control prices', () => {
    const bars = makeSyntheticBars(390)
    const openAt = '2026-12-21T14:30:00.000Z'
    const input = {
      sessionDate: '2026-12-21',
      sessionOpenAt: openAt,
      totalMinutes: 390,
      openingEquityMicros: '93005280000',
      priorHistory: makeFlatHistory(),
      minuteBarsBySymbol: bars,
      slippageBps: 0,
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      liveLegs: [],
    } as const
    const control = Result.getOrThrow(simulateXenonParityShadow(input))
    const approvals = approveAllEvaluations(control).map((ev) => {
      const close = Date.parse(openAt) + (ev.signalMinute! + 1) * 60_000
      return { ...ev, barCloseAt: new Date(close).toISOString(), decidedAt: new Date(close + 400).toISOString() }
    })
    const run = (
      jevEvaluations: readonly XenonV59JevEvaluationObservation[],
      minuteBarsBySymbol: Record<string, readonly (XenonMinuteBar | null)[]> = bars,
    ) => Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations, minuteBarsBySymbol }))
    const withDelay = run(approvals)
    const paired = withDelay.v59ApprovalParity!
    expect(withDelay.theoreticalLegs).toEqual(control.theoreticalLegs)
    expect(paired.pairedApprovalIncrementalNetPnlMicros).toBe('0')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(withDelay)).status).toBe('MEASURED')
    expect(paired.v59GatedTrajectoryLegs.length).toBeGreaterThan(0)
    for (const leg of paired.v59GatedTrajectoryLegs) {
      expect(leg.entryMinute).toBe(leg.signalMinute + 2)
      expect(leg.entryPriceMicros).toBe(String(Math.round(bars[leg.symbol]![leg.entryMinute]!.open * 1_000_000)))
    }

    const lateInBar = run(
      approvals.map((ev) => ({
        ...ev,
        decidedAt: new Date(Date.parse(ev.barCloseAt) + 53_163).toISOString(),
        decisionDelayMs: 53_163,
      })),
    )
    expect(lateInBar.v59ApprovalParity?.v59GatedTrajectoryLegs).toEqual(paired.v59GatedTrajectoryLegs)
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(lateInBar)).status).toBe('MEASURED')

    const sample = paired.v59GatedTrajectoryLegs[0]!
    const mark = sample.entryMinute
    const series = bars[sample.symbol]!
    const repriced = series.map((bar, m) => (m === mark ? { ...bar, open: bar.high } : bar))
    const rerun = run(approvals, { ...bars, [sample.symbol]: repriced })
    const entered = rerun.v59ApprovalParity!.v59GatedTrajectoryLegs.find(
      (leg) => leg.signalMinute === sample.signalMinute && leg.symbol === sample.symbol,
    )
    expect(entered?.entryPriceMicros).toBe(String(Math.round(series[mark]!.high * 1_000_000)))
    expect(entered?.entryPriceMicros).not.toBe(sample.entryPriceMicros)
    expect(entered?.shares).toBe(sample.shares)
    const inLimitShift = sample.side === 'LONG' ? 1.0005 : 0.9995
    const inLimitBars = series.map((bar, m) =>
      m === mark ? { ...bar, open: bar.open * inLimitShift, high: Math.max(bar.high, bar.open * inLimitShift) } : bar,
    )
    const inLimitLeg = run(approvals, {
      ...bars,
      [sample.symbol]: inLimitBars,
    }).v59ApprovalParity!.v59GatedTrajectoryLegs.find(
      (leg) => leg.signalMinute === sample.signalMinute && leg.symbol === sample.symbol,
    )
    expect(inLimitLeg?.shares).toBe(sample.shares)
    const gap = series.map((bar, m) => (m === mark ? { ...bar, open: bar.open * 1.05, high: bar.high * 1.05 } : bar))
    const changed = run(approvals, { ...bars, [sample.symbol]: gap }).v59ApprovalParity!.v59GatedTrajectoryLegs.find(
      (leg) => leg.signalMinute === sample.signalMinute && leg.symbol === sample.symbol,
    )
    expect(changed).toBeUndefined()
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(withDelay)).entryFillRate).toBeNull()
    const missing = run(approvals, { ...bars, [sample.symbol]: series.map((bar, m) => (m === mark ? null : bar)) })
    expect(missing.v59ApprovalParity!.v59GatedCoverageGaps).toContain(`MISSING_ENTRY_BAR:${sample.symbol}:m${mark}`)
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(missing)).netPnlMicros).toBeNull()

    const ev = approvals[0]!
    const veto = { ...ev, id: 'veto', activeAdmitted: false }
    const graceVeto = { ...veto, signalMinute: ev.signalMinute! + 2, barCloseAt: null, decidedAt: null }
    const staleClock = { ...ev, decisionDelayMs: 0 }
    for (const trials of [
      [...approvals, veto],
      [...approvals, graceVeto],
      [staleClock, ...approvals.slice(1)],
    ]) {
      const invalid = run(trials)
      expect(invalid.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
      expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(invalid)).netPnlMicros).toBeNull()
    }
    expect(Result.isFailure(summarizeXenonV59PairedEvidence([withDelay, withDelay]))).toBe(true)
  })

  test('regression Probe 1: 2-min-late Jev approval (via decidedAt or grace bar) never fills earlier and fails closed', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const openAt = '2026-12-21T14:30:00.000Z'
    const openMs = Date.parse(openAt)
    const det = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        liveLegs: [],
      }),
    )

    // Probe 1a: decidedAt 2 minutes (120,000 ms) after barCloseAt -> deferred entry >= signalMinute + 3, INCOMPLETE.
    const lateByClock = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: det.theoreticalLegs.map((leg, i) => {
          const barCloseMs = openMs + (leg.signalMinute + 1) * 60_000
          return makeEval(`late-clock-${i}`, leg, {
            barCloseAt: new Date(barCloseMs).toISOString(),
            decidedAt: new Date(barCloseMs + 120_000).toISOString(),
            decisionDelayMs: null,
          })
        }),
        liveLegs: [],
      }),
    )
    expect(lateByClock.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(lateByClock.v59ApprovalParity!.v59GatedCoverageGaps.some((g) => g.startsWith('LATE_JEV_APPROVAL:'))).toBe(
      true,
    )
    for (const leg of lateByClock.v59ApprovalParity!.v59GatedTrajectoryLegs) {
      expect(leg.entryMinute).toBeGreaterThanOrEqual(leg.signalMinute + 3)
    }
    const lateByClockChallenger = Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(lateByClock))
    expect(lateByClockChallenger.status).toBe('INCOMPLETE')
    expect(lateByClockChallenger.netPnlMicros).toBeNull()

    // Probe 1b: grace-window bar signalMinute = m + 2 -> expired (never fills at m + 1) and INCOMPLETE.
    const lateByGrace = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: det.theoreticalLegs.map((leg, i) =>
          makeEval(`late-grace-${i}`, leg, { signalMinute: leg.signalMinute + 2, decisionDelayMs: 400 }),
        ),
        liveLegs: [],
      }),
    )
    expect(lateByGrace.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(lateByGrace.v59ApprovalParity!.v59GatedCoverageGaps.some((g) => g.startsWith('LATE_JEV_APPROVAL:'))).toBe(
      true,
    )
    expect(lateByGrace.v59ApprovalParity!.v59GatedTrajectoryLegs).toHaveLength(0)
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(lateByGrace)).status).toBe('INCOMPLETE')

    // Probe 1c: inverted clock (decidedAt < barCloseAt) and untimed Jev evaluation fail closed.
    const invalidClock = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: det.theoreticalLegs.map((leg, i) => {
          const barCloseMs = openMs + (leg.signalMinute + 1) * 60_000
          if (i === 0) {
            return makeEval(`inverted-${i}`, leg, {
              barCloseAt: new Date(barCloseMs).toISOString(),
              decidedAt: new Date(barCloseMs - 1_000).toISOString(),
              decisionDelayMs: null,
            })
          }
          if (i === 1) {
            return makeEval(`untimed-${i}`, leg, {
              barCloseAt: null,
              decidedAt: null,
              decisionDelayMs: null,
            })
          }
          return makeEval(`ok-${i}`, leg)
        }),
        liveLegs: [],
      }),
    )
    expect(invalidClock.v59ApprovalParity!.v59GatedCoverageGaps).toContain('INVALID_JEV_DECISION_TIME:inverted-0')
    expect(invalidClock.v59ApprovalParity!.v59GatedCoverageGaps).toContain('UNTIMED_JEV_EVALUATION:untimed-1')
    expect(invalidClock.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(invalidClock)).status).toBe('INCOMPLETE')
  })

  test('regression Probe 2: 8 untimed live fills are never matched and force INCOMPLETE', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const det = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        liveLegs: [],
      }),
    )
    const untimedLegs = Array.from({ length: 8 }, (_, i) => {
      const leg = det.theoreticalLegs[i % det.theoreticalLegs.length]!
      return {
        entryId: `untimed-${i}`,
        symbol: leg.symbol,
        side: leg.side,
        tag: leg.tag,
        filledShares: Number(leg.shares),
        entryVwapMicros: leg.entryPriceMicros,
        exitVwapMicros: leg.exitPriceMicros,
        netPnlMicros: leg.netPnlMicros,
        feesMicros: leg.feesMicros,
        signalMicros: leg.signalPriceMicros,
        ...(i % 2 === 0 ? { signalMinute: null } : {}),
      }
    })
    const result = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: approveAllEvaluations(det),
        liveLegs: untimedLegs,
      }),
    )
    expect(result.matchedLegCount).toBe(0)
    expect(result.extraLiveLegCount).toBe(8)
    expect(result.status).toBe('INCOMPLETE')
    for (let i = 0; i < 8; i += 1) {
      expect(result.coverageGaps).toContain(`UNTIMED_LIVE_LEG:untimed-${i}`)
    }
    expect(Result.getOrThrow(xenonParityToShadowChallengerReceipt(result)).status).toBe('INCOMPLETE')
    expect(Result.getOrThrow(xenonParityToShadowChallengerReceipt(result)).netPnlMicros).toBeNull()
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(result)).status).toBe('INCOMPLETE')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(result)).netPnlMicros).toBeNull()
  })

  test('regression Codex P2 #1 & #2: propagates Sim 2 market gaps and gated-only missing/unusable evaluations', () => {
    const history = makeFlatHistory()
    const rollingBars = makeSyntheticBars(390)
    const qqq = rollingBars['QQQ']!
    for (let m = 15; m < 60; m += 1) {
      const base = qqq[15]!.close * (1 + (m - 15) * 0.0002)
      qqq[m] = { open: base, high: base * 1.0002, low: base * 0.9998, close: base * 1.0001, volume: 10_000 }
    }
    const openingDet = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: rollingBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        liveLegs: [],
      }),
    )
    const allOpenVetoed = approveAllEvaluations(openingDet, {
      decisionStatus: 'NO_TRADE',
      activeAdmitted: false,
      activeReason: 'OPENING_VETO',
      convictionAdmitted: false,
      convictionReason: 'OPENING_VETO',
    })

    // Codex P2 #2a: Sim 2 discovers a rolling m=45 candidate absent from Sim 1 with NO evaluation -> INCOMPLETE.
    const missingGated = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: rollingBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        jevEvaluations: allOpenVetoed,
        liveLegs: [],
      }),
    )
    expect(
      missingGated.v59ApprovalParity!.v59GatedCoverageGaps.some((g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:')),
    ).toBe(true)
    expect(missingGated.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(missingGated)).status).toBe('INCOMPLETE')

    // Extract the gated-only candidates discovered above (exact symbol, side, tag, signalMinute).
    const gatedOnlyKeys = missingGated
      .v59ApprovalParity!.v59GatedCoverageGaps.filter((g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:'))
      .map((g) => {
        const [, symbol, side, tag, minuteStr] = g.split(':')
        return {
          symbol: symbol!,
          side: side as 'LONG' | 'SHORT',
          tag: tag!,
          signalMinute: Number(minuteStr!.slice(1)),
        }
      })
    expect(gatedOnlyKeys.length).toBeGreaterThan(0)

    // Codex P2 #2b: Unusable evaluation on a gated-only candidate -> GATED_JEV_UNAVAILABLE & INCOMPLETE.
    const unusableGated = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: rollingBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        jevEvaluations: [
          ...allOpenVetoed,
          ...gatedOnlyKeys.map((k, i) =>
            makeEval(`gated-unusable-${i}`, k, { usable: false, activeAdmitted: false, decisionStatus: 'NO_TRADE' }),
          ),
        ],
        liveLegs: [],
      }),
    )
    expect(
      unusableGated.v59ApprovalParity!.v59GatedCoverageGaps.some((g) => g.startsWith('GATED_JEV_UNAVAILABLE:')),
    ).toBe(true)
    expect(unusableGated.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')

    // When all gated-only candidates are validly vetoed, session is cleanly MEASURED_NO_TRADE_V59_BLOCKED.
    const gatedVetoed = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: rollingBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        jevEvaluations: [
          ...allOpenVetoed,
          ...gatedOnlyKeys.map((k, i) =>
            makeEval(`gated-veto-${i}`, k, {
              activeAdmitted: false,
              activeReason: 'ROLLING_VETO',
              decisionStatus: 'NO_TRADE',
            }),
          ),
        ],
        liveLegs: [],
      }),
    )
    expect(gatedVetoed.v59ApprovalParity!.unmatchedJevEvaluationCount).toBe(0)
    expect(gatedVetoed.v59ApprovalParity!.pairedEvidenceStatus).toBe('MEASURED')
    expect(gatedVetoed.v59ApprovalParity!.sessionClassification).toBe('MEASURED_NO_TRADE_V59_BLOCKED')

    // Codex P2 #1: Approve a gated-only candidate and drop an active bar ONLY after its entry.
    const sim2Target = gatedOnlyKeys[0]!
    const sim2GapMinute = sim2Target.signalMinute + 4
    const sim2Bars = rollingBars[sim2Target.symbol]!.map((b, m) => (m === sim2GapMinute ? null : b))
    const gapSim1 = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: { ...rollingBars, [sim2Target.symbol]: sim2Bars },
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        jevEvaluations: [
          ...allOpenVetoed,
          ...gatedOnlyKeys.map((k, i) =>
            makeEval(`gated-approve-${i}`, k, {
              activeAdmitted: i === 0,
              decisionStatus: i === 0 ? 'PLANNED' : 'NO_TRADE',
            }),
          ),
        ],
        liveLegs: [],
      }),
    )
    expect(
      gapSim1.v59ApprovalParity!.v59GatedCoverageGaps.some((g) =>
        g.startsWith(`MISSING_ACTIVE_BAR:${sim2Target.symbol}:`),
      ),
    ).toBe(true)
    expect(gapSim1.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(gapSim1)).status).toBe('INCOMPLETE')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(gapSim1)).netPnlMicros).toBeNull()
  })

  test('locks the first timely Jev approval in decision order and flags contradictory retries', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const openAt = '2026-12-21T14:30:00.000Z'
    const openMs = Date.parse(openAt)
    const det = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        liveLegs: [],
      }),
    )
    const target = det.theoreticalLegs[0]!
    const barCloseMs = openMs + (target.signalMinute + 1) * 60_000
    const rest = det.theoreticalLegs.slice(1).map((leg, i) => makeEval(`rest-${i}`, leg))

    // 'zzz-early' (veto at +100ms) vs 'aaa-late' (approval at +400ms) -> MUST select later approval.
    const lateApprove = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: [
          makeEval('zzz-early', target, {
            decisionStatus: 'NO_TRADE',
            activeAdmitted: false,
            activeReason: 'EARLY_VETO',
            barCloseAt: new Date(barCloseMs).toISOString(),
            decidedAt: new Date(barCloseMs + 100).toISOString(),
            decisionDelayMs: null,
          }),
          makeEval('aaa-late', target, {
            decisionStatus: 'PLANNED',
            activeAdmitted: true,
            activeReason: null,
            barCloseAt: new Date(barCloseMs).toISOString(),
            decidedAt: new Date(barCloseMs + 400).toISOString(),
            decisionDelayMs: null,
          }),
          ...rest,
        ],
        liveLegs: [],
      }),
    )
    expect(lateApprove.v59ApprovalParity!.vetoedCount).toBe(0)
    expect(lateApprove.v59ApprovalParity!.approvedCount).toBe(det.theoreticalLegs.length)

    // A later veto cannot withdraw the admission while it awaits the next opening print.
    const lateVeto = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: [
          makeEval('zzz-early', target, {
            decisionStatus: 'PLANNED',
            activeAdmitted: true,
            activeReason: null,
            barCloseAt: new Date(barCloseMs).toISOString(),
            decidedAt: new Date(barCloseMs + 100).toISOString(),
            decisionDelayMs: null,
          }),
          makeEval('aaa-late', target, {
            decisionStatus: 'NO_TRADE',
            activeAdmitted: false,
            activeReason: 'LATE_VETO',
            barCloseAt: new Date(barCloseMs).toISOString(),
            decidedAt: new Date(barCloseMs + 400).toISOString(),
            decisionDelayMs: null,
          }),
          ...rest,
        ],
        liveLegs: [],
      }),
    )
    const locked = lateVeto.v59ApprovalParity!
    expect(locked.vetoedCount).toBe(0)
    expect(locked.approvedCount).toBe(det.theoreticalLegCount)
    expect(locked.v59GatedTrajectoryLegs).toEqual(lateApprove.v59ApprovalParity!.v59GatedTrajectoryLegs)
    expect(locked.v59GatedCoverageGaps).toContain('LATE_JEV_DECISION:aaa-late')
    expect(locked.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(lateVeto)).netPnlMicros).toBeNull()
  })

  test('regression Codex P2 #4 & negative controls: single-symbol concentration, always-approve, no-signal, causality', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const det = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        liveLegs: [],
      }),
    )

    // Always-approve at zero latency -> exactly $0 incremental.
    const alwaysApprove = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: approveAllEvaluations(det, { decisionDelayMs: 0 }),
        liveLegs: [],
      }),
    )
    expect(alwaysApprove.v59ApprovalParity!.pairedApprovalIncrementalNetPnlMicros).toBe('0')
    expect(alwaysApprove.v59ApprovalParity!.v59GatedTrajectoryVsDeterministicNetPnlMicros).toBe('0')

    // Clean no-signal date -> CLEAN_NO_SIGNAL & NO_FILLS.
    const noSignal = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '1000000',
        priorHistory: history,
        minuteBarsBySymbol: makeNoSignalBars(390),
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: [],
        liveLegs: [],
      }),
    )
    expect(noSignal.status).toBe('NO_FILLS')
    expect(noSignal.v59ApprovalParity!.sessionClassification).toBe('CLEAN_NO_SIGNAL')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(noSignal)).status).toBe('NO_FILLS')

    // Price the same vetoes against unchanged and empty gated books, so a
    // positive incremental result with zero absolute net remains distinguishable.
    const controlled = (losses: Record<string, number>, unchanged: boolean) => {
      const legs = Object.entries(losses).map(([symbol, loss]) => ({
        ...det.theoreticalLegs[0]!,
        symbol,
        tag: 'P2_MID_SEMI',
        side: 'LONG' as const,
        signalMinute: 180,
        entryMinute: 181,
        exitMinute: 329,
        shares: '100',
        entryPriceMicros: '100000000',
        exitPriceMicros: String(100_000_000 - loss / 100),
        grossPnlMicros: String(-loss),
        feesMicros: '0',
        netPnlMicros: String(-loss),
      }))
      const total = Object.values(losses).reduce((sum, v) => sum + v, 0)
      const receipts = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'].map(
        (sessionDate): XenonParityShadowReceipt => ({
          ...alwaysApprove,
          sessionDate,
          theoreticalLegCount: legs.length,
          theoreticalLegs: legs,
          theoreticalNetPnlMicros: String(-total),
          comparisons: legs.map((leg) => ({
            ...det.comparisons[0]!,
            key: `${leg.symbol}|LONG|${leg.tag}`,
            symbol: leg.symbol,
            side: leg.side,
            tag: leg.tag,
            signalMinute: leg.signalMinute,
            skipReason: 'JEV_VETO',
            v59Disposition: 'VETOED',
            theoreticalNetPnlMicros: leg.netPnlMicros,
          })),
          v59ApprovalParity: {
            ...alwaysApprove.v59ApprovalParity!,
            evaluatedDeterministicNetPnlMicros: String(-total),
            approvedTheoreticalNetPnlMicros: '0',
            pairedApprovalIncrementalNetPnlMicros: String(total),
            vetoedTheoreticalNetPnlMicros: String(-total),
            v59GatedTrajectoryVsDeterministicNetPnlMicros: unchanged ? '0' : String(total),
            v59GatedTrajectoryNetPnlMicros: unchanged ? String(-total) : '0',
            v59GatedTrajectoryLegCount: unchanged ? legs.length : 0,
            v59GatedTrajectoryLegs: unchanged ? legs : [],
          },
        }),
      )
      return Result.getOrThrow(summarizeXenonV59PairedEvidence(receipts))
    }
    const singleSymSummary = controlled({ NVDA: 500_000_000 }, false)
    expect(singleSymSummary.concentration.distinctContributingSymbols).toBe(1)
    expect(singleSymSummary.concentration.incrementalExcludingTopSymbolMicros).toBe('0')
    expect(singleSymSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    const losses = { NVDA: 500_000_000, AAPL: 200_000_000 }
    const diversifiedZeroGatedSummary = controlled(losses, true)
    expect(BigInt(diversifiedZeroGatedSummary.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(diversifiedZeroGatedSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros).toBe('0')
    expect(diversifiedZeroGatedSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    const diversifiedSummary = controlled(losses, false)
    expect(BigInt(diversifiedSummary.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(diversifiedSummary.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(diversifiedSummary.gatedConcentration.deltaExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(diversifiedSummary.cumulativeV59GatedTrajectoryNetPnlMicros).toBe('0')
    expect(diversifiedSummary.verdict).toBe('POSITIVE_INCREMENTAL_EDGE')

    // Time-causality perturbation: mutating all bars strictly after the m=1 entry open (m > 2) cannot change m=1 entries.
    const perturbedBars: Record<string, XenonMinuteBar[]> = {}
    for (const [sym, series] of Object.entries(bars)) {
      perturbedBars[sym] = series.map((bar, m) =>
        m > 2
          ? {
              open: bar.open * 1.5,
              high: bar.high * 1.5,
              low: bar.low * 1.5,
              close: bar.close * 1.5,
              volume: bar.volume * 3,
            }
          : bar,
      )
    }
    const perturbed = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: perturbedBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        liveLegs: [],
      }),
    )
    const keyM1 = (r: XenonParityShadowReceipt) =>
      r.theoreticalLegs
        .filter((leg) => leg.signalMinute === 1)
        .map((leg) => `${leg.symbol}|${leg.side}|${leg.tag}`)
        .sort()
    expect(keyM1(perturbed)).toEqual(keyM1(det))
  })
})

// Isolate the rolling candidate by leaving only QQQ eligible and holding all prices flat through m29.
const rollingFixture = (totalMinutes: 210 | 390, drift: boolean) => {
  const symbols = defaultXenonParitySymbols.map((s) => (s.symbol === 'QQQ' ? s : { ...s, tobUsd: 1 }))
  const history = (value: number) => Array.from({ length: 10 }, () => symbols.map(() => value))
  const minuteBarsBySymbol = Object.fromEntries(
    symbols.map(({ symbol }) => [
      symbol,
      Array.from({ length: totalMinutes }, (_, m) => {
        const price = drift && symbol === 'QQQ' && m >= 30 ? 100.1 : 100
        return { open: price, high: price, low: price, close: price, volume: 10_000 }
      }),
    ]),
  )
  return {
    sessionDate: totalMinutes === 210 ? '2026-11-27' : '2026-12-21',
    totalMinutes,
    symbols,
    minuteBarsBySymbol,
    openingEquityMicros: '93005280000',
    priorHistory: {
      histCloses: history(100),
      histRanges: history(200),
      histDvols: history(100_000_000),
      lastSymbols: symbols.map((s) => s.symbol),
    },
    slippageBps: 2,
    liveLegs: [],
  } as const
}

test('a missing execution open cannot create a signal-close fill, fees or measured comparison', () => {
  const input = { ...rollingFixture(210, true), rollingEntries: true, applyRegulatoryFees: true }
  const leg = Result.getOrThrow(simulateXenonParityShadow(input)).theoreticalLegs[0]!
  const bars = input.minuteBarsBySymbol
  for (const bad of [null, { ...bars[leg.symbol]![leg.entryMinute]!, open: 0 }]) {
    const broken = bars[leg.symbol]!.map((bar, m) => (m === leg.entryMinute ? bad : bar))
    const timed = {
      ...input,
      minuteBarsBySymbol: { ...bars, [leg.symbol]: broken },
      jevEvaluations: [makeEval('instant', leg, { decisionDelayMs: 0 })],
    }
    const receipt = Result.getOrThrow(simulateXenonParityShadow(timed))
    const gap = `MISSING_ENTRY_BAR:${leg.symbol}:m${leg.entryMinute}`
    expect(receipt.coverageGaps).toContain(gap)
    expect(receipt.theoreticalLegs).toEqual([])
    expect(receipt.theoreticalFeesMicros).toBe('0')
    expect(receipt.v59ApprovalParity!.v59GatedCoverageGaps).toContain(gap)
    expect(receipt.v59ApprovalParity!.v59GatedTrajectoryLegs).toEqual([])
    const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(timed, receipt))
    expect(suite.matchedControlChallenger.status).toBe('INCOMPLETE')
    expect(suite.matchedControlChallenger.netPnlMicros).toBeNull()
  }
})

test('a nanosecond after the signal close needs a later open, even when another approval confirms it', () => {
  const input = { ...rollingFixture(390, true), rollingEntries: true, sessionOpenAt: '2026-12-21T14:30:00Z' }
  const leg = Result.getOrThrow(simulateXenonParityShadow(input)).theoreticalLegs[0]!
  const ev = makeEval('first', leg, {
    barCloseAt: '2026-12-21T15:16:00Z',
    decidedAt: '2026-12-21T15:16:00.000000001Z',
    decisionDelayMs: null,
  })
  const retry = { ...ev, id: 'retry', decidedAt: '2026-12-21T15:17:00.000000001Z' }
  const receipt = Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations: [retry, ev] }))
  expect(receipt.v59ApprovalParity!.v59GatedTrajectoryLegs[0]!.entryMinute).toBe(47)
  expect(receipt.v59ApprovalParity!.v59GatedCoverageGaps).toEqual([])
})

for (const n of [210, 390] as const) {
  test(`anchors MAX_HOLD to the entry mark across Jev minute boundaries on a ${n}-minute day`, () => {
    const sessionOpenAt = n === 210 ? '2026-11-27T14:30:00Z' : '2026-12-21T14:30:00Z'
    const input = { ...rollingFixture(n, true), sessionOpenAt, rollingEntries: true }
    const leg = Result.getOrThrow(simulateXenonParityShadow(input)).theoreticalLegs[0]!
    expect(leg).toMatchObject({ signalMinute: 45, entryMinute: 46, exitMinute: 194 })
    const close = Date.parse(sessionOpenAt) + 46 * 60_000
    for (const [decisionDelayMs, entryMinute] of [
      [0, 46],
      [1, 47],
      [60_000, 47],
      [60_001, 48],
      [119_999, 48],
    ] as const) {
      const ev = makeEval('timed', leg, {
        decisionDelayMs,
        barCloseAt: new Date(close).toISOString(),
        decidedAt: new Date(close + decisionDelayMs).toISOString(),
      })
      const timed = { ...input, jevEvaluations: [ev] }
      const receipt = Result.getOrThrow(simulateXenonParityShadow(timed))
      expect(receipt.theoreticalLegs).toEqual([leg])
      const approval = receipt.v59ApprovalParity!
      expect(approval.pairedEvidenceStatus).toBe('MEASURED')
      // The benchmark marks the last completed bar. The causal suite uses the following open.
      for (const legs of [approval.v59GatedTrajectoryLegs, approval.v59ReentryParity!.trajectoryLegs]) {
        expect(legs[0]).toMatchObject({ entryMinute, exitMinute: entryMinute + 148, exitReason: 'MAX_HOLD' })
      }
      const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(timed, receipt))
      expect(suite.coverageGaps).toEqual([])
      for (const legs of [
        suite.matchedControlLegs,
        suite.p2SingleLegLegs,
        suite.winnerHoldLegs,
        suite.p2SingleLegWinnerHoldLegs,
      ]) {
        expect(legs[0]).toMatchObject({ entryMinute, exitMinute: entryMinute + 149, exitReason: 'MAX_HOLD' })
      }
    }
  })

  test(`prices rolling signals independently of the fixed schedule over ${n} minutes`, () => {
    const input = rollingFixture(n, true)
    const { scheduled, comparison } = Result.getOrThrow(compareXenonSchedules(input))
    expect(scheduled).toEqual(Result.getOrThrow(simulateXenonParityShadow(input)))
    expect(scheduled.theoreticalLegs).toEqual([])
    expect(comparison.rolling.theoreticalLegs.map((l) => [l.symbol, l.tag, l.entryMinute])).toEqual([
      ['QQQ', 'P2_MID_ETF', 46],
    ])
    expect(comparison.rolling.variant).toBe('rolling')
    expect(comparison.netDeltaMicros).toEqual(comparison.rolling.theoreticalNetPnlMicros)
    expect(BigInt(comparison.netDeltaMicros!)).toBeLessThan(0n)
    expect(comparison.rolling.grantsLiveCapitalAuthority).toBe(false)
    expect(comparison.rolling).not.toHaveProperty('comparisons')
    const flat = Result.getOrThrow(compareXenonSchedules(rollingFixture(n, false)))
    expect(flat.comparison.netDeltaMicros).toBe('0')
    expect(flat.comparison.rolling.status).toBe('NO_FILLS')
  })
}

test('withholds the paired delta for incomplete history, lookbacks and missing entry bars', () => {
  for (const m of [13, 15, 45, 46]) {
    const input = rollingFixture(390, true)
    const rows: (XenonMinuteBar | null)[] = [...input.minuteBarsBySymbol['QQQ']!]
    rows[m] = null
    const { comparison } = Result.getOrThrow(
      compareXenonSchedules({ ...input, minuteBarsBySymbol: { ...input.minuteBarsBySymbol, QQQ: rows } }),
    )
    expect(comparison.rolling.status).toBe('INCOMPLETE')
    expect(comparison.rolling.theoreticalNetPnlMicros).toBeNull()
    expect(comparison.netDeltaMicros).toBeNull()
  }
  const input = rollingFixture(390, true)
  for (const badHistory of [
    { histRanges: [] },
    { histDvols: input.priorHistory.histDvols.slice(1) },
    { histCloses: input.priorHistory.histCloses.map((row) => row.map(() => 0)) },
    { histRanges: input.priorHistory.histRanges.map((row) => row.map(() => -1)) },
    { lastSymbols: input.priorHistory.lastSymbols.toReversed() },
  ]) {
    const { comparison } = Result.getOrThrow(
      compareXenonSchedules({ ...input, priorHistory: { ...input.priorHistory, ...badHistory } }),
    )
    expect(comparison.netDeltaMicros).toBeNull()
  }
})

test('keeps the two model paths comparable without crediting an unresolved paper leg', () => {
  const input = rollingFixture(390, true)
  const baseline = Result.getOrThrow(compareXenonSchedules(input))
  const unresolved = Result.getOrThrow(
    compareXenonSchedules({
      ...input,
      liveLegs: [
        {
          entryId: 'unfinished',
          symbol: 'QQQ',
          side: 'LONG',
          tag: 'P2_MID_ETF',
          filledShares: 1,
          entryVwapMicros: '100120020',
          exitVwapMicros: null,
          netPnlMicros: null,
          feesMicros: '0',
          signalMicros: null,
          signalMinute: 45,
        },
      ],
    }),
  )
  expect(unresolved.scheduled.status).toBe('INCOMPLETE')
  expect(unresolved.scheduled.liveNetPnlMicros).toBeNull()
  expect(unresolved.scheduled.totalShortfallMicros).toBeNull()
  expect(baseline.comparison.netDeltaMicros).not.toBeNull()
  expect(unresolved.comparison).toEqual(baseline.comparison)
})

test('a delayed entry keeps the shortened-day phase close and flatten boundaries', () => {
  const base = rollingFixture(210, false)
  const QQQ = base.minuteBarsBySymbol['QQQ']!.map((bar, minute) => {
    const price = minute < 60 ? 100 : minute <= 62 ? 100.2 : 100.8
    return { ...bar, open: price, close: price, high: price, low: price }
  })
  const input = {
    ...base,
    rollingEntries: true,
    minuteBarsBySymbol: { ...base.minuteBarsBySymbol, QQQ },
    jevEvaluations: [makeEval('delayed', { symbol: 'QQQ', side: 'LONG', tag: 'P2_MID_ETF', signalMinute: 60 })],
  }
  const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(input))
  expect(suite.coverageGaps).toEqual([])
  expect(suite.matchedControlLegs[0]).toMatchObject({ entryMinute: 62, exitMinute: 201, exitReason: 'P2_EXIT' })
  expect(suite.winnerHoldLegs[0]).toMatchObject({ entryMinute: 62, exitMinute: 205, exitReason: 'EOD_FLATTEN' })
})

describe('simulateXenonV59WinnerHoldShadow', () => {
  const makeRollingWinnerFixture = (
    pathPrice: (m: number) => number,
    options?: {
      readonly lowAt?: Readonly<Record<number, number>>
      readonly highAt?: Readonly<Record<number, number>>
      readonly openAt?: Readonly<Record<number, number>>
      readonly barOverride?: Readonly<Record<number, XenonMinuteBar | null>>
      readonly gapMinute?: number
      readonly side?: 'LONG' | 'SHORT'
    },
  ) => {
    const base = rollingFixture(390, true)
    const side = options?.side ?? 'LONG'
    const minuteBarsBySymbol = Object.fromEntries(
      rollingEtfOnlySymbols.map(({ symbol }) => [
        symbol,
        Array.from({ length: 390 }, (_, m): XenonMinuteBar | null => {
          if (symbol === 'QQQ' && options?.gapMinute === m) return null
          if (symbol === 'QQQ' && options?.barOverride !== undefined && m in options.barOverride) {
            return options.barOverride[m] ?? null
          }
          const price = symbol === 'QQQ' ? pathPrice(m) : 100
          const open = symbol === 'QQQ' ? (options?.openAt?.[m] ?? price) : price
          const low = symbol === 'QQQ' ? (options?.lowAt?.[m] ?? Math.min(open, price)) : price
          const high = symbol === 'QQQ' ? (options?.highAt?.[m] ?? Math.max(open, price)) : price
          return { open, high, low, close: price, volume: 10_000 }
        }),
      ]),
    )
    const sessionOpenAt = '2026-12-21T14:30:00.000Z'
    const barCloseAtFor = (signalMinute: number) =>
      new Date(Date.parse(sessionOpenAt) + (signalMinute + 1) * 60_000).toISOString()
    const approveAt45 = makeEval(
      'jev-p2-45',
      { symbol: 'QQQ', side, tag: 'P2_MID_ETF', signalMinute: 45 },
      // Admit exactly at m46 so the m195 opening-gap and m194 stop fixtures target expiry.
      { activeAdmitted: true, convictionAdmitted: true, barCloseAt: barCloseAtFor(45), decisionDelayMs: 0 },
    )
    const vetoAt195 = makeEval(
      'jev-p2-195',
      { symbol: 'QQQ', side, tag: 'P2_MID_ETF', signalMinute: 195 },
      {
        activeAdmitted: false,
        convictionAdmitted: false,
        activeReason: 'VETO',
        barCloseAt: barCloseAtFor(195),
      },
    )
    const vetoAt210 = makeEval(
      'jev-p2-210',
      { symbol: 'QQQ', side, tag: 'P2_MID_ETF', signalMinute: 210 },
      {
        activeAdmitted: false,
        convictionAdmitted: false,
        activeReason: 'VETO',
        barCloseAt: barCloseAtFor(210),
      },
    )
    return {
      ...base,
      sessionOpenAt,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      rollingEntries: true,
      minuteBarsBySymbol,
      jevEvaluations: [approveAt45, vetoAt195, vetoAt210],
    }
  }

  test('extends profitable P2_MID_ETF past MAX_HOLD and P2_EXIT to EOD_FLATTEN vs matched causal control', () => {
    const input = makeRollingWinnerFixture((m) => {
      if (m < 30) return 100
      if (m <= 47) return 100.2
      if (m <= 194) return 100.8
      if (m <= 329) return 101.4
      return 102.0
    })
    const controlBefore = Result.getOrThrow(simulateXenonParityShadow(input))
    const controlReceipt = Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(controlBefore))
    const result = Result.getOrThrow(simulateXenonV59WinnerHoldShadow(input, controlBefore))
    const controlAfter = Result.getOrThrow(simulateXenonParityShadow(input))

    expect(controlAfter).toEqual(controlBefore)
    expect(controlAfter.contentHash).toBe(controlBefore.contentHash)
    expect(result.challenger.challengerId).toBe(xenonV59WinnerHoldChallengerId)
    expect(result.matchedControlChallenger.challengerId).toBe(xenonV59CausalControlChallengerId)
    expect(result.challenger.mode).toBe('shadow')
    expect(result.matchedControlChallenger.mode).toBe('shadow')
    expect(result.challenger.grantsLiveCapitalAuthority).toBe(false)
    expect(result.matchedControlChallenger.grantsLiveCapitalAuthority).toBe(false)
    expect(result.challenger.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
    expect(result.challenger.entryFillRate).toBeNull()
    expect(result.challenger.entryVsReferenceMedianBps).toBeNull()
    expect(result.matchedControlChallenger.entryFillRate).toBeNull()
    expect(result.challenger.status).toBe('MEASURED')
    expect(result.matchedControlChallenger.status).toBe('MEASURED')
    expect(result.extendedLegCount).toBe(1)
    expect(result.legs).toHaveLength(1)
    expect(result.legs[0]?.exitReason).toBe('EOD_FLATTEN')
    expect(result.legs[0]?.exitMinute).toBe(385)
    // Matched causal comparator (no extension) exits MAX_HOLD strictly at bar[195].open (not bar[194].close).
    expect(result.matchedControlLegs[0]?.exitReason).toBe('MAX_HOLD')
    expect(result.matchedControlLegs[0]?.exitMinute).toBe(195)
    expect(controlReceipt.status).toBe('MEASURED')
    expect(result.controlNetPnlMicros).toBe(result.matchedControlChallenger.netPnlMicros)
    expect(BigInt(result.challenger.netPnlMicros!)).toBeGreaterThan(
      BigInt(result.matchedControlChallenger.netPnlMicros!),
    )
    expect(result.netDeltaMicros).toBe(
      (BigInt(result.challenger.netPnlMicros!) - BigInt(result.matchedControlChallenger.netPnlMicros!)).toString(),
    )
  })

  test('declining extension executes at bar[m+1].open and matches causal control identically', () => {
    const makeUnderwater = (openAt195: number) => {
      const base = makeRollingWinnerFixture(
        (m) => {
          if (m < 30) return 100
          if (m <= 47) return 100.2
          if (m <= 194) return 99.8
          return openAt195
        },
        { openAt: { 195: openAt195 } },
      )
      const sessionOpenMs = Date.parse(base.sessionOpenAt)
      return {
        ...base,
        jevEvaluations: [
          base.jevEvaluations[0]!,
          makeEval(
            'jev-p2-short-195',
            { symbol: 'QQQ', side: 'SHORT', tag: 'P2_MID_ETF', signalMinute: 195 },
            {
              activeAdmitted: false,
              convictionAdmitted: false,
              activeReason: 'VETO',
              barCloseAt: new Date(sessionOpenMs + 196 * 60_000).toISOString(),
            },
          ),
          makeEval(
            'jev-p2-short-210',
            { symbol: 'QQQ', side: 'SHORT', tag: 'P2_MID_ETF', signalMinute: 210 },
            {
              activeAdmitted: false,
              convictionAdmitted: false,
              activeReason: 'VETO',
              barCloseAt: new Date(sessionOpenMs + 211 * 60_000).toISOString(),
            },
          ),
        ],
      }
    }
    const resA = Result.getOrThrow(simulateXenonV59WinnerHoldShadow(makeUnderwater(99.7)))
    expect(resA.challenger.status).toBe('MEASURED')
    expect(resA.matchedControlChallenger.status).toBe('MEASURED')
    expect(resA.extendedLegCount).toBe(0)
    expect(resA.legs[0]?.exitReason).toBe('MAX_HOLD')
    expect(resA.legs[0]?.exitMinute).toBe(195)
    expect(resA.matchedControlLegs[0]?.exitReason).toBe('MAX_HOLD')
    expect(resA.matchedControlLegs[0]?.exitMinute).toBe(195)
    expect(resA.netDeltaMicros).toBe('0')

    // Perturbing bar[195].open changes fill price strictly after decision while keeping no-extension decision identical.
    const resB = Result.getOrThrow(simulateXenonV59WinnerHoldShadow(makeUnderwater(99.4)))
    expect(resB.extendedLegCount).toBe(0)
    expect(resB.legs[0]?.exitMinute).toBe(195)
    expect(BigInt(resB.legs[0]!.exitPriceMicros)).toBeLessThan(BigInt(resA.legs[0]!.exitPriceMicros))
    expect(resB.netDeltaMicros).toBe('0')
  })

  test('extends profitable P2_MID legs while keeping F3_W1A and F3_W1B_DROP on nominal exits', () => {
    const symbols = defaultXenonParitySymbols
    const bars = makeSyntheticBars(390)
    const sessionOpenAt = '2026-12-21T14:30:00.000Z'
    const baseInput = {
      sessionDate: '2026-12-21',
      totalMinutes: 390 as const,
      openingEquityMicros: '93005280000',
      sessionOpenAt,
      symbols,
      priorHistory: makeFlatHistory(20),
      minuteBarsBySymbol: bars,
      slippageBps: 2,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      rollingEntries: false,
      liveLegs: [],
    }
    const detLegs = Result.getOrThrow(simulateXenonParityShadow(baseInput)).theoreticalLegs
    expect(detLegs.some((leg) => leg.tag === 'F3_W1A_L' && BigInt(leg.netPnlMicros) > 0n)).toBe(true)
    expect(detLegs.some((leg) => leg.exitReason === 'F3_W1B_DROP')).toBe(true)
    expect(detLegs.some((leg) => leg.tag === 'P2_MID_SEMI')).toBe(true)
    const sessionOpenMs = Date.parse(sessionOpenAt)
    const approveAll = detLegs.map((leg, i) =>
      makeEval(`dir-${i}`, leg, {
        activeAdmitted: true,
        convictionAdmitted: true,
        barCloseAt: new Date(sessionOpenMs + (leg.signalMinute + 1) * 60_000).toISOString(),
      }),
    )
    const result = Result.getOrThrow(simulateXenonV59WinnerHoldShadow({ ...baseInput, jevEvaluations: approveAll }))
    expect(result.challenger.status).toBe('MEASURED')
    expect(result.matchedControlChallenger.status).toBe('MEASURED')
    expect(result.extendedLegCount).toBe(3)
    expect(result.legs.some((leg) => leg.exitReason === 'F3_W1B_DROP')).toBe(true)
    for (const leg of result.legs) {
      if (leg.tag === 'F1_MEGA_HEDGE' || leg.tag.startsWith('F3_')) {
        expect(leg.exitMinute).toBeLessThan(385)
      } else if (leg.tag.startsWith('P2_MID_')) {
        expect(leg.exitReason).toBe('EOD_FLATTEN')
        expect(leg.exitMinute).toBe(385)
      }
    }
  })

  test('keeps original protective stop active during extended hold (intrabar and gap breach)', () => {
    const intrabar = makeRollingWinnerFixture(
      (m) => {
        if (m < 30) return 100
        if (m <= 47) return 100.2
        if (m <= 219) return 100.8
        return 100.5
      },
      { lowAt: { 220: 98.0 } },
    )
    const intrabarRes = Result.getOrThrow(simulateXenonV59WinnerHoldShadow(intrabar))
    expect(intrabarRes.extendedLegCount).toBe(1)
    expect(intrabarRes.legs[0]?.exitReason).toBe('STOP')
    expect(intrabarRes.legs[0]?.exitMinute).toBe(220)

    const gap = makeRollingWinnerFixture(
      (m) => {
        if (m < 30) return 100
        if (m <= 47) return 100.2
        if (m <= 219) return 100.8
        return 97.5
      },
      { openAt: { 220: 97.5 }, lowAt: { 220: 97.5 } },
    )
    const gapRes = Result.getOrThrow(simulateXenonV59WinnerHoldShadow(gap))
    expect(gapRes.extendedLegCount).toBe(1)
    expect(gapRes.legs[0]?.exitReason).toBe('STOP')
    expect(gapRes.legs[0]?.exitMinute).toBe(220)
    expect(BigInt(gapRes.legs[0]!.exitPriceMicros)).toBeLessThan(98_000_000n)
  })

  test('pending next-open MAX_HOLD is invariant to later bar[m+1] range (LONG and SHORT) and handles opening gaps', () => {
    // 1. LONG invariance: bar[195].open = 99.7 (above stop ~98.5). Extreme low/high/close on bar[195] must NOT affect exit.
    const makeLongRange = (bar195: XenonMinuteBar) => {
      const base = makeRollingWinnerFixture(
        (m) => {
          if (m < 30) return 100
          if (m <= 47) return 100.2
          if (m <= 194) return 99.8
          return 99.7
        },
        { barOverride: { 195: bar195 } },
      )
      const sessionOpenMs = Date.parse(base.sessionOpenAt)
      return {
        ...base,
        jevEvaluations: [
          base.jevEvaluations[0]!,
          makeEval(
            'jev-p2-short-195',
            { symbol: 'QQQ', side: 'SHORT', tag: 'P2_MID_ETF', signalMinute: 195 },
            {
              activeAdmitted: false,
              convictionAdmitted: false,
              activeReason: 'VETO',
              barCloseAt: new Date(sessionOpenMs + 196 * 60_000).toISOString(),
            },
          ),
          makeEval(
            'jev-p2-short-210',
            { symbol: 'QQQ', side: 'SHORT', tag: 'P2_MID_ETF', signalMinute: 210 },
            {
              activeAdmitted: false,
              convictionAdmitted: false,
              activeReason: 'VETO',
              barCloseAt: new Date(sessionOpenMs + 211 * 60_000).toISOString(),
            },
          ),
        ],
      }
    }
    const longFlat = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeLongRange({ open: 99.7, high: 99.7, low: 99.7, close: 99.7, volume: 10_000 }),
      ),
    )
    const longWild = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeLongRange({ open: 99.7, high: 105.0, low: 95.0, close: 99.7, volume: 10_000 }),
      ),
    )
    expect(longFlat.challenger.status).toBe('MEASURED')
    expect(longWild.challenger.status).toBe('MEASURED')
    expect(longWild.legs[0]?.exitReason).toBe('MAX_HOLD')
    expect(longWild.legs[0]?.exitMinute).toBe(195)
    expect(longWild.legs[0]?.exitPriceMicros).toBe(longFlat.legs[0]?.exitPriceMicros)
    expect(longWild.legs[0]?.netPnlMicros).toBe(longFlat.legs[0]?.netPnlMicros)
    expect(longWild.challenger.contentHash).toBe(longFlat.challenger.contentHash)
    expect(longWild.matchedControlChallenger.contentHash).toBe(longFlat.matchedControlChallenger.contentHash)
    expect(longWild.netDeltaMicros).toBe('0')

    // 2. SHORT invariance: bar[195].open = 100.3 (below short stop ~101.5). Extreme high/low/close on bar[195] must NOT affect exit.
    const makeShortRange = (bar195: XenonMinuteBar) => {
      const base = makeRollingWinnerFixture(
        (m) => {
          if (m < 30) return 100
          if (m <= 47) return 99.8
          if (m <= 194) return 100.2
          return 100.3
        },
        { side: 'SHORT', barOverride: { 195: bar195 } },
      )
      const sessionOpenMs = Date.parse(base.sessionOpenAt)
      return {
        ...base,
        jevEvaluations: [
          base.jevEvaluations[0]!,
          makeEval(
            'jev-p2-long-195',
            { symbol: 'QQQ', side: 'LONG', tag: 'P2_MID_ETF', signalMinute: 195 },
            {
              activeAdmitted: false,
              convictionAdmitted: false,
              activeReason: 'VETO',
              barCloseAt: new Date(sessionOpenMs + 196 * 60_000).toISOString(),
            },
          ),
          makeEval(
            'jev-p2-long-210',
            { symbol: 'QQQ', side: 'LONG', tag: 'P2_MID_ETF', signalMinute: 210 },
            {
              activeAdmitted: false,
              convictionAdmitted: false,
              activeReason: 'VETO',
              barCloseAt: new Date(sessionOpenMs + 211 * 60_000).toISOString(),
            },
          ),
        ],
      }
    }
    const shortFlat = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeShortRange({ open: 100.3, high: 100.3, low: 100.3, close: 100.3, volume: 10_000 }),
      ),
    )
    const shortWild = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeShortRange({ open: 100.3, high: 108.0, low: 95.0, close: 100.3, volume: 10_000 }),
      ),
    )
    expect(shortFlat.challenger.status).toBe('MEASURED')
    expect(shortWild.challenger.status).toBe('MEASURED')
    expect(shortWild.legs[0]?.exitReason).toBe('MAX_HOLD')
    expect(shortWild.legs[0]?.exitMinute).toBe(195)
    expect(shortWild.legs[0]?.exitPriceMicros).toBe(shortFlat.legs[0]?.exitPriceMicros)
    expect(shortWild.legs[0]?.netPnlMicros).toBe(shortFlat.legs[0]?.netPnlMicros)
    expect(shortWild.challenger.contentHash).toBe(shortFlat.challenger.contentHash)
    expect(shortWild.matchedControlChallenger.contentHash).toBe(shortFlat.matchedControlChallenger.contentHash)
    expect(shortWild.netDeltaMicros).toBe('0')

    // 3. Opening gap through stop at bar[195].open DOES trigger STOP before next-open exit.
    const openingGapBase = makeLongRange({ open: 98.0, high: 98.5, low: 97.9, close: 98.1, volume: 10_000 })
    const openingGap = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow({
        ...openingGapBase,
        jevEvaluations: [
          ...openingGapBase.jevEvaluations,
          makeEval(
            'jev-p2-long-225',
            { symbol: 'QQQ', side: 'LONG', tag: 'P2_MID_ETF', signalMinute: 225 },
            {
              activeAdmitted: false,
              convictionAdmitted: false,
              activeReason: 'VETO',
              barCloseAt: new Date(Date.parse(openingGapBase.sessionOpenAt) + 226 * 60_000).toISOString(),
            },
          ),
        ],
      }),
    )
    expect(openingGap.challenger.status).toBe('MEASURED')
    expect(openingGap.legs[0]?.exitReason).toBe('STOP')
    expect(openingGap.legs[0]?.exitMinute).toBe(195)
    expect(openingGap.matchedControlLegs[0]?.exitReason).toBe('STOP')
    expect(openingGap.matchedControlLegs[0]?.exitMinute).toBe(195)
    expect(BigInt(openingGap.legs[0]!.exitPriceMicros)).toBeLessThan(98_000_000n)

    // 4. Protective stop on deadline bar m=194 still fires STOP before any extension decision.
    const stopOnDeadlineBase = makeRollingWinnerFixture(
      (m) => {
        if (m < 30) return 100
        if (m <= 47) return 100.2
        return 100.8
      },
      { lowAt: { 194: 98.0 } },
    )
    const stopOnDeadlineRes = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow({
        ...stopOnDeadlineBase,
        jevEvaluations: stopOnDeadlineBase.jevEvaluations.slice(0, 1),
      }),
    )
    expect(stopOnDeadlineRes.challenger.status).toBe('MEASURED')
    expect(stopOnDeadlineRes.extendedLegCount).toBe(0)
    expect(stopOnDeadlineRes.legs[0]?.exitReason).toBe('STOP')
    expect(stopOnDeadlineRes.legs[0]?.exitMinute).toBe(194)
  })

  test('P2_EXIT and coinciding m=180 MAX_HOLD decide on bar[329].close and stay invariant to bar[330] range', () => {
    const makeP2Fixture = (signalMinute: number, priceAt329: number, bar330: XenonMinuteBar) => {
      const base = makeRollingWinnerFixture(
        (m) => {
          if (m < signalMinute) return 100
          if (m <= signalMinute + 2) return 100.2
          if (m <= 329) return priceAt329
          return 101.2
        },
        { barOverride: { 330: bar330 } },
      )
      const sessionOpenMs = Date.parse(base.sessionOpenAt)
      return {
        ...base,
        jevEvaluations: [
          makeEval(
            `jev-p2-${signalMinute}`,
            { symbol: 'QQQ', side: 'LONG', tag: 'P2_MID_ETF', signalMinute },
            {
              decisionDelayMs: 0,
              activeAdmitted: true,
              convictionAdmitted: true,
              barCloseAt: new Date(sessionOpenMs + (signalMinute + 1) * 60_000).toISOString(),
            },
          ),
        ],
      }
    }

    // signalMinute=195 (exitDeadline=344 > p2ExitMinute=329): profitable @329 extends even if bar[330] opens lower.
    const p2Extend = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeP2Fixture(195, 100.8, { open: 99.8, high: 100.0, low: 99.5, close: 99.8, volume: 10_000 }),
      ),
    )
    expect(p2Extend.challenger.status).toBe('MEASURED')
    expect(p2Extend.extendedLegCount).toBe(1)
    expect(p2Extend.legs[0]?.exitReason).toBe('EOD_FLATTEN')
    expect(p2Extend.legs[0]?.exitMinute).toBe(385)

    // Underwater @329 does not extend; matches causal control and ignores wild bar[330] range.
    const p2Flat = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeP2Fixture(195, 99.8, { open: 100.8, high: 100.8, low: 100.8, close: 100.8, volume: 10_000 }),
      ),
    )
    const p2Wild = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeP2Fixture(195, 99.8, { open: 100.8, high: 105.0, low: 95.0, close: 96.0, volume: 10_000 }),
      ),
    )
    expect(p2Wild.challenger.status).toBe('MEASURED')
    expect(p2Wild.extendedLegCount).toBe(0)
    expect(p2Wild.legs[0]?.exitReason).toBe('P2_EXIT')
    expect(p2Wild.legs[0]?.exitMinute).toBe(330)
    expect(p2Wild.netDeltaMicros).toBe('0')
    expect(p2Wild.challenger.contentHash).toBe(p2Flat.challenger.contentHash)

    // signalMinute=180 (exitDeadlineMinute === p2ExitMinute === 329): pendingMaxHoldExit is not overridden by P2_EXIT.
    const m180Gap = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow(
        makeP2Fixture(180, 99.8, { open: 98.0, high: 98.5, low: 97.9, close: 98.1, volume: 10_000 }),
      ),
    )
    expect(m180Gap.challenger.status).toBe('MEASURED')
    expect(m180Gap.extendedLegCount).toBe(0)
    expect(m180Gap.legs[0]?.exitReason).toBe('STOP')
    expect(m180Gap.legs[0]?.exitMinute).toBe(330)
    expect(m180Gap.matchedControlLegs[0]?.exitReason).toBe('STOP')
    expect(m180Gap.matchedControlLegs[0]?.exitMinute).toBe(330)
  })

  test('fails closed on non-v59, missing/late Jev eval, missing bar[m]/bar[m+1]; returns NO_FILLS on clean veto day', () => {
    const base = rollingFixture(390, true)
    const nonV59 = Result.getOrThrow(simulateXenonV59WinnerHoldShadow(base))
    expect(nonV59.challenger.status).toBe('INCOMPLETE')
    expect(nonV59.challenger.netPnlMicros).toBeNull()
    expect(nonV59.matchedControlChallenger.status).toBe('INCOMPLETE')
    expect(nonV59.matchedControlChallenger.netPnlMicros).toBeNull()
    expect(nonV59.coverageGaps).toContain('WINNER_HOLD_REQUIRES_V59')

    const missingEval = makeRollingWinnerFixture((m) => (m < 30 ? 100 : m <= 46 ? 100.2 : 100.8))
    const missingEvalRes = Result.getOrThrow(simulateXenonV59WinnerHoldShadow({ ...missingEval, jevEvaluations: [] }))
    expect(missingEvalRes.challenger.status).toBe('INCOMPLETE')
    expect(missingEvalRes.challenger.netPnlMicros).toBeNull()

    const gapAtDeadline = makeRollingWinnerFixture((m) => (m < 30 ? 100 : m <= 46 ? 100.2 : 100.8), { gapMinute: 194 })
    const gapRes = Result.getOrThrow(simulateXenonV59WinnerHoldShadow(gapAtDeadline))
    expect(gapRes.challenger.status).toBe('INCOMPLETE')
    expect(gapRes.challenger.netPnlMicros).toBeNull()

    // Declined extension with missing bar[195] must fail closed with MISSING_EXIT_BAR:QQQ:m195.
    const gapAtNextOpenBase = makeRollingWinnerFixture((m) => (m < 30 ? 100 : m <= 47 ? 100.2 : 99.8), {
      gapMinute: 195,
    })
    const gapNextOpenRes = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow({
        ...gapAtNextOpenBase,
        jevEvaluations: gapAtNextOpenBase.jevEvaluations.slice(0, 1),
      }),
    )
    expect(gapNextOpenRes.challenger.status).toBe('INCOMPLETE')
    expect(gapNextOpenRes.challenger.netPnlMicros).toBeNull()
    expect(gapNextOpenRes.matchedControlChallenger.status).toBe('INCOMPLETE')
    expect(gapNextOpenRes.coverageGaps).toContain('MISSING_EXIT_BAR:QQQ:m195')

    const allVetoedInput = makeRollingWinnerFixture((m) => (m < 30 ? 100 : m <= 46 ? 100.2 : 100.8))
    const detLegs = Result.getOrThrow(simulateXenonParityShadow(allVetoedInput)).theoreticalLegs
    const sessionOpenMs = Date.parse(allVetoedInput.sessionOpenAt)
    const vetoEvals = detLegs.map((leg, i) =>
      makeEval(`veto-${i}`, leg, {
        activeAdmitted: false,
        convictionAdmitted: false,
        activeReason: 'VETO',
        barCloseAt: new Date(sessionOpenMs + (leg.signalMinute + 1) * 60_000).toISOString(),
      }),
    )
    const discovered = Result.getOrThrow(simulateXenonParityShadow({ ...allVetoedInput, jevEvaluations: vetoEvals }))
    const extraEvals = (discovered.v59ApprovalParity?.v59GatedCoverageGaps ?? [])
      .filter((g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:'))
      .map((g, i) => {
        const [, symbol, side, tag, minuteStr] = g.split(':')
        const signalMinute = Number(minuteStr!.slice(1))
        return makeEval(
          `veto-extra-${i}`,
          { symbol: symbol!, side: side as 'LONG' | 'SHORT', tag: tag!, signalMinute },
          {
            activeAdmitted: false,
            convictionAdmitted: false,
            activeReason: 'VETO',
            barCloseAt: new Date(sessionOpenMs + (signalMinute + 1) * 60_000).toISOString(),
          },
        )
      })
    const cleanVeto = Result.getOrThrow(
      simulateXenonV59WinnerHoldShadow({ ...allVetoedInput, jevEvaluations: [...vetoEvals, ...extraEvals] }),
    )
    expect(cleanVeto.challenger.status).toBe('NO_FILLS')
    expect(cleanVeto.challenger.netPnlMicros).toBe('0')
    expect(cleanVeto.matchedControlChallenger.status).toBe('NO_FILLS')
    expect(cleanVeto.matchedControlChallenger.netPnlMicros).toBe('0')
    expect(cleanVeto.extendedLegCount).toBe(0)
  })
})

describe('simulateXenonV59CausalShadowSuite and P2 single-leg concentration', () => {
  const makeMultiLegP2Fixture = () => {
    const symbols = defaultXenonParitySymbols.map((s) =>
      s.symbol === 'QQQ' || s.symbol === 'NVDA' ? s : { ...s, tobUsd: 1 },
    )
    const history = (value: number) => Array.from({ length: 10 }, () => symbols.map(() => value))
    const minuteBarsBySymbol = Object.fromEntries(
      symbols.map(({ symbol }) => [
        symbol,
        Array.from({ length: 390 }, (_, m) => {
          const isDriver = symbol === 'QQQ' || symbol === 'NVDA'
          const px = isDriver && m >= 30 ? 100.1 + m * 0.003 : 100
          return { open: px, high: px, low: px, close: px, volume: 10_000 }
        }),
      ]),
    )
    const sessionOpenAt = '2026-12-21T14:30:00.000Z'
    const sessionOpenMs = Date.parse(sessionOpenAt)
    const baseInput = {
      sessionDate: '2026-12-21',
      totalMinutes: 390 as const,
      sessionOpenAt,
      symbols,
      minuteBarsBySymbol,
      openingEquityMicros: '93005280000',
      priorHistory: {
        histCloses: history(100),
        histRanges: history(200),
        histDvols: history(100_000_000),
        lastSymbols: symbols.map((s) => s.symbol),
      },
      slippageBps: 2,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      rollingEntries: true,
      liveLegs: [],
    }
    const det = Result.getOrThrow(simulateXenonParityShadow(baseInput))
    const allApproved = det.theoreticalLegs.map((leg, i) =>
      makeEval(`suite-${i}`, leg, {
        activeAdmitted: true,
        convictionAdmitted: true,
        barCloseAt: new Date(sessionOpenMs + (leg.signalMinute + 1) * 60_000).toISOString(),
      }),
    )
    return { baseInput, det, allApproved, sessionOpenMs }
  }

  test('runs matched 4-arm suite with identical dates, exact deltas, and invariant control hash', () => {
    const { baseInput, det, allApproved } = makeMultiLegP2Fixture()
    const m45Det = det.theoreticalLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))
    expect(m45Det.length).toBeGreaterThanOrEqual(2)

    // A delayed mark occupies m195. The next eligible window (m210) has no recorded approval.
    const delayed = Result.getOrThrow(simulateXenonV59CausalShadowSuite({ ...baseInput, jevEvaluations: allApproved }))
    expect(delayed.matchedControlLegs[0]).toMatchObject({ entryMinute: 47, exitMinute: 196 })
    expect(delayed.coverageGaps).toContain('GATED_MISSING_JEV_EVALUATION:QQQ:LONG:P2_MID_ETF:m210')
    expect(delayed.controlNetPnlMicros).toBeNull()
    expect(delayed.p2SingleLegWinnerHoldNetDeltaMicros).toBeNull()

    const input = { ...baseInput, jevEvaluations: allApproved.map((ev) => ({ ...ev, decisionDelayMs: 0 })) }
    const controlBefore = Result.getOrThrow(simulateXenonParityShadow(input))
    const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(input, controlBefore))
    const controlAfter = Result.getOrThrow(simulateXenonParityShadow(input))

    expect(controlAfter.contentHash).toBe(controlBefore.contentHash)
    expect(suite.matchedControlChallenger.challengerId).toBe(xenonV59CausalControlChallengerId)
    expect(suite.p2SingleLegChallenger.challengerId).toBe(xenonV59P2SingleLegChallengerId)
    expect(suite.winnerHoldChallenger.challengerId).toBe(xenonV59WinnerHoldChallengerId)
    expect(suite.p2SingleLegWinnerHoldChallenger.challengerId).toBe(xenonV59P2SingleLegWinnerHoldChallengerId)
    expect(suite.strongRollingChallenger.challengerId).toBe(xenonV59StrongRollingChallengerId)
    expect(suite.strongRollingWinnerProtectChallenger.challengerId).toBe(xenonV59StrongRollingWinnerProtectChallengerId)
    expect(suite.retireRollingWinnerProtectChallenger.challengerId).toBe(xenonV59RetireRollingWinnerProtectChallengerId)
    expect(suite.retireRollingWinnerProtectLegs.filter((l) => l.tag.startsWith('P2_'))).toHaveLength(0)
    expect(suite.retireRollingBlockedWindows).toBeGreaterThan(0)
    expect(suite.strongRollingNetDeltaMicros).toBe(
      (BigInt(suite.strongRollingNetPnlMicros!) - BigInt(suite.controlNetPnlMicros!)).toString(),
    )
    expect(suite.strongRollingWinnerProtectNetDeltaMicros).toBe(
      (BigInt(suite.strongRollingWinnerProtectNetPnlMicros!) - BigInt(suite.controlNetPnlMicros!)).toString(),
    )
    expect(suite.retireRollingWinnerProtectNetDeltaMicros).toBe(
      (BigInt(suite.retireRollingWinnerProtectNetPnlMicros!) - BigInt(suite.controlNetPnlMicros!)).toString(),
    )

    for (const c of [
      suite.matchedControlChallenger,
      suite.p2SingleLegChallenger,
      suite.winnerHoldChallenger,
      suite.p2SingleLegWinnerHoldChallenger,
      suite.strongRollingChallenger,
      suite.strongRollingWinnerProtectChallenger,
      suite.retireRollingWinnerProtectChallenger,
    ]) {
      expect(c.status === 'MEASURED' || c.status === 'NO_FILLS').toBe(true)
      expect(c.grantsLiveCapitalAuthority).toBe(false)
      expect(c.entryFillRate).toBeNull()
    }

    const m45Ctrl = suite.matchedControlLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))
    const m45Sel = suite.p2SingleLegLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))
    const m45Hold = suite.winnerHoldLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))
    const m45Comb = suite.p2SingleLegWinnerHoldLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))

    expect(m45Ctrl.length).toBeGreaterThanOrEqual(2)
    expect(m45Ctrl.every((l) => l.exitReason === 'MAX_HOLD' && l.exitMinute === 195)).toBe(true)

    expect(m45Sel).toHaveLength(1)
    expect(m45Sel[0]!.exitReason).toBe('MAX_HOLD')
    expect(m45Sel[0]!.exitMinute).toBe(195)
    expect(suite.p2SingleLegDroppedCount).toBeGreaterThan(0)

    expect(m45Hold.length).toBeGreaterThanOrEqual(2)
    expect(m45Hold.every((l) => l.exitReason === 'EOD_FLATTEN' && l.exitMinute === 385)).toBe(true)
    expect(suite.winnerHoldExtendedLegCount).toBeGreaterThanOrEqual(2)

    expect(m45Comb).toHaveLength(1)
    expect(m45Comb[0]!.exitReason).toBe('EOD_FLATTEN')
    expect(m45Comb[0]!.exitMinute).toBe(385)
    expect(suite.combinedP2DroppedCount).toBeGreaterThan(0)
    expect(suite.combinedExtendedLegCount).toBeGreaterThanOrEqual(1)

    expect(suite.p2SingleLegNetDeltaMicros).toBe(
      (BigInt(suite.p2SingleLegNetPnlMicros!) - BigInt(suite.controlNetPnlMicros!)).toString(),
    )
    expect(suite.winnerHoldNetDeltaMicros).toBe(
      (BigInt(suite.winnerHoldNetPnlMicros!) - BigInt(suite.controlNetPnlMicros!)).toString(),
    )
    expect(suite.p2SingleLegWinnerHoldNetDeltaMicros).toBe(
      (BigInt(suite.p2SingleLegWinnerHoldNetPnlMicros!) - BigInt(suite.controlNetPnlMicros!)).toString(),
    )
    expect(suite.combinedVsP2SingleLegNetDeltaMicros).toBe(
      (BigInt(suite.p2SingleLegWinnerHoldNetPnlMicros!) - BigInt(suite.p2SingleLegNetPnlMicros!)).toString(),
    )
    expect(suite.combinedVsWinnerHoldNetDeltaMicros).toBe(
      (BigInt(suite.p2SingleLegWinnerHoldNetPnlMicros!) - BigInt(suite.winnerHoldNetPnlMicros!)).toString(),
    )

    // Standalone single-variant exports agree identically with the 4-arm suite.
    const selOnly = Result.getOrThrow(simulateXenonV59P2SingleLegShadow(input, controlBefore))
    const combOnly = Result.getOrThrow(simulateXenonV59P2SingleLegWinnerHoldShadow(input, controlBefore))
    expect(selOnly.p2SelectionPolicyHash).toBe(suite.p2SelectionPolicyHash)
    expect(selOnly.challenger.contentHash).toBe(suite.p2SingleLegChallenger.contentHash)
    expect(combOnly.challenger.contentHash).toBe(suite.p2SingleLegWinnerHoldChallenger.contentHash)
  })

  test('keeps Jev consequential on P2 single-leg promotion and drop accounting', () => {
    const { baseInput, allApproved } = makeMultiLegP2Fixture()
    const baseSuite = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite({ ...baseInput, jevEvaluations: allApproved }),
    )
    const firstLeg = baseSuite.p2SingleLegLegs.find((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))!
    const secondLeg = baseSuite.matchedControlLegs.find(
      (l) => l.signalMinute === 45 && l.tag.startsWith('P2_') && l.symbol !== firstLeg.symbol,
    )!

    // Vetoing the first admitted leg promotes the second Jev-admitted leg in both selection and combined arms.
    const vetoFirst = allApproved.map((ev) =>
      ev.symbol === firstLeg.symbol && ev.signalMinute === 45
        ? { ...ev, activeAdmitted: false, activeReason: 'RED_FLAG_VETO' }
        : ev,
    )
    const promoted = Result.getOrThrow(simulateXenonV59CausalShadowSuite({ ...baseInput, jevEvaluations: vetoFirst }))
    const m45Sel = promoted.p2SingleLegLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))
    const m45Comb = promoted.p2SingleLegWinnerHoldLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))
    expect(m45Sel.map((l) => l.symbol)).toEqual([secondLeg.symbol])
    expect(m45Comb.map((l) => l.symbol)).toEqual([secondLeg.symbol])

    // Vetoing the second leg removes it via Jev (not counted as a concentration drop).
    const vetoSecond = allApproved.map((ev) =>
      ev.symbol === secondLeg.symbol && ev.signalMinute === 45
        ? { ...ev, activeAdmitted: false, activeReason: 'RED_FLAG_VETO' }
        : ev,
    )
    const secondVetoed = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite({ ...baseInput, jevEvaluations: vetoSecond }),
    )
    expect(secondVetoed.p2SingleLegDroppedCount).toBe(baseSuite.p2SingleLegDroppedCount - 1)
    expect(secondVetoed.combinedP2DroppedCount).toBe(baseSuite.combinedP2DroppedCount - 1)
  })

  test('fails all 4 suite arms closed on non-v59, counterfactual single-arm gap, and returns NO_FILLS on all-veto day', () => {
    const base = rollingFixture(390, true)
    const nonV59Suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(base))
    expect(nonV59Suite.coverageGaps).toContain('V59_SHADOW_SUITE_REQUIRES_V59')
    for (const c of [
      nonV59Suite.matchedControlChallenger,
      nonV59Suite.p2SingleLegChallenger,
      nonV59Suite.winnerHoldChallenger,
      nonV59Suite.p2SingleLegWinnerHoldChallenger,
    ]) {
      expect(c.status).toBe('INCOMPLETE')
      expect(c.netPnlMicros).toBeNull()
    }
    const nonV59Sel = Result.getOrThrow(simulateXenonV59P2SingleLegShadow(base))
    expect(nonV59Sel.challenger.status).toBe('INCOMPLETE')
    expect(nonV59Sel.coverageGaps).toContain('P2_SINGLE_LEG_REQUIRES_V59')
    const nonV59Comb = Result.getOrThrow(simulateXenonV59P2SingleLegWinnerHoldShadow(base))
    expect(nonV59Comb.challenger.status).toBe('INCOMPLETE')
    expect(nonV59Comb.coverageGaps).toContain('WINNER_HOLD_REQUIRES_V59')

    // Missing Jev evaluation on the second P2 leg still fails ALL 4 arms closed (never masked by SINGLE_LEG_PER_WINDOW).
    const { baseInput, det, allApproved, sessionOpenMs } = makeMultiLegP2Fixture()
    const m45Second = det.theoreticalLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))[1]!
    const missingSecondEval = allApproved.filter(
      (ev) => !(ev.symbol === m45Second.symbol && ev.signalMinute === m45Second.signalMinute),
    )
    const partialSuite = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite({ ...baseInput, jevEvaluations: missingSecondEval }),
    )
    for (const c of [
      partialSuite.matchedControlChallenger,
      partialSuite.p2SingleLegChallenger,
      partialSuite.winnerHoldChallenger,
      partialSuite.p2SingleLegWinnerHoldChallenger,
    ]) {
      expect(c.status).toBe('INCOMPLETE')
      expect(c.netPnlMicros).toBeNull()
    }
    expect(partialSuite.p2SingleLegWinnerHoldNetDeltaMicros).toBeNull()

    // Clean all-vetoed day returns NO_FILLS and '0' across all 4 arms.
    const vetoEvals = det.theoreticalLegs.map((leg, i) =>
      makeEval(`suite-veto-${i}`, leg, {
        activeAdmitted: false,
        convictionAdmitted: false,
        activeReason: 'VETO',
        barCloseAt: new Date(sessionOpenMs + (leg.signalMinute + 1) * 60_000).toISOString(),
      }),
    )
    const discovered = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: vetoEvals }))
    const extraEvals = (discovered.v59ApprovalParity?.v59GatedCoverageGaps ?? [])
      .filter((g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:'))
      .map((g, i) => {
        const [, symbol, side, tag, minuteStr] = g.split(':')
        const signalMinute = Number(minuteStr!.slice(1))
        return makeEval(
          `suite-veto-extra-${i}`,
          { symbol: symbol!, side: side as 'LONG' | 'SHORT', tag: tag!, signalMinute },
          {
            activeAdmitted: false,
            convictionAdmitted: false,
            activeReason: 'VETO',
            barCloseAt: new Date(sessionOpenMs + (signalMinute + 1) * 60_000).toISOString(),
          },
        )
      })
    const cleanVeto = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite({ ...baseInput, jevEvaluations: [...vetoEvals, ...extraEvals] }),
    )
    for (const c of [
      cleanVeto.matchedControlChallenger,
      cleanVeto.p2SingleLegChallenger,
      cleanVeto.winnerHoldChallenger,
      cleanVeto.p2SingleLegWinnerHoldChallenger,
    ]) {
      expect(c.status).toBe('NO_FILLS')
      expect(c.netPnlMicros).toBe('0')
    }
  })
})

test('gatedRolling skips weak windows, admits first strong window, and caps P2 baskets at 1 per session', () => {
  const symbols = defaultXenonParitySymbols.map((s) => (s.symbol === 'QQQ' ? s : { ...s, tobUsd: 1 }))
  const history = (value: number) => Array.from({ length: 10 }, () => symbols.map(() => value))
  const totalMinutes = 390
  // Construct QQQ tape:
  // m=0..29: 100.00 (no opening move)
  // m=30..59: 100.05 (+5 bps < 0.05 * 200 bps = 10 bps -> weak, blocked by gatedRolling, taken by rolling)
  // m=60..61: 100.25 (+20 bps vs m=30 -> strong, gatedRolling enters its 1st P2 basket)
  // m=62..179: 98.00 (triggers protective stop on both positions so both are flat before m=180)
  // m=180..389: 98.20 (+20.4 bps vs m=150 -> strong, rolling enters a 2nd P2 basket, gatedRolling caps at 1)
  const qqqPrices = Array.from({ length: totalMinutes }, (_, m) => {
    if (m < 30) return 100
    if (m < 60) return 100.05
    if (m < 62) return 100.25
    if (m < 180) return 98
    return 98.2
  })
  const minuteBarsBySymbol = Object.fromEntries(
    symbols.map(({ symbol }) => [
      symbol,
      Array.from({ length: totalMinutes }, (_, m) => {
        const price = symbol === 'QQQ' ? qqqPrices[m]! : 100
        return { open: price, high: price, low: price, close: price, volume: 10_000 }
      }),
    ]),
  )
  const input = {
    sessionDate: '2026-12-21',
    totalMinutes: 390 as const,
    symbols,
    minuteBarsBySymbol,
    openingEquityMicros: '93005280000',
    priorHistory: {
      histCloses: history(100),
      histRanges: history(200),
      histDvols: history(100_000_000),
      lastSymbols: symbols.map((s) => s.symbol),
    },
    slippageBps: 2,
    liveLegs: [],
  }

  const { scheduled, comparison } = Result.getOrThrow(compareXenonSchedules(input))
  expect(scheduled).toEqual(Result.getOrThrow(simulateXenonParityShadow(input)))
  expect(comparison.gatedRolling.variant).toBe('gated_rolling')
  expect(comparison.gatedRolling.grantsLiveCapitalAuthority).toBe(false)
  expect(comparison.gatedRolling.status).toBe('MEASURED')
  expect(comparison.rolling.theoreticalLegs.map((l) => l.signalMinute)).toEqual([45, 75])
  expect(comparison.gatedRolling.theoreticalLegs.map((l) => l.signalMinute)).toEqual([60])
  expect(comparison.gatedRolling.blockedWindows).toBeGreaterThanOrEqual(2)
  expect(comparison.gatedRolling.blockedByReason['WEAK_VOL_NORMALIZED_SIGNAL']).toBeGreaterThanOrEqual(1)
  expect(comparison.gatedRolling.blockedByReason['P2_SESSION_CAP_REACHED']).toBeGreaterThanOrEqual(1)
  expect(comparison.gatedRollingVsRollingDeltaMicros).toBe(
    (
      BigInt(comparison.gatedRolling.theoreticalNetPnlMicros!) - BigInt(comparison.rolling.theoreticalNetPnlMicros!)
    ).toString(),
  )
  expect(comparison.gatedRollingVsScheduledDeltaMicros).toBe(
    (BigInt(comparison.gatedRolling.theoreticalNetPnlMicros!) - BigInt(scheduled.theoreticalNetPnlMicros)).toString(),
  )

  // Missing bar withholds gatedRolling deltas
  const rows: (XenonMinuteBar | null)[] = [...input.minuteBarsBySymbol['QQQ']!]
  rows[60] = null
  const missing = Result.getOrThrow(
    compareXenonSchedules({ ...input, minuteBarsBySymbol: { ...input.minuteBarsBySymbol, QQQ: rows } }),
  )
  expect(missing.comparison.gatedRolling.status).toBe('INCOMPLETE')
  expect(missing.comparison.gatedRolling.theoreticalNetPnlMicros).toBeNull()
  expect(missing.comparison.gatedRollingVsRollingDeltaMicros).toBeNull()
  expect(missing.comparison.gatedRollingVsScheduledDeltaMicros).toBeNull()
})

test('v59 reentry-gated shadow challenger enforces POST_WIN_SAME_ONLY_AND_MAX_2 while requiring Jev approvals', () => {
  const input = {
    ...rollingFixture(390, true),
    protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
    rollingEntries: true,
    sessionOpenAt: '2026-12-21T14:30:00.000Z',
  }
  const control = Result.getOrThrow(simulateXenonParityShadow(input))
  const approvals = approveAllEvaluations(control).map((ev) => {
    const close = Date.parse(input.sessionOpenAt) + (ev.signalMinute! + 1) * 60_000
    return { ...ev, barCloseAt: new Date(close).toISOString(), decidedAt: new Date(close + 400).toISOString() }
  })

  const full = Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations: approvals }))
  const reentry = full.v59ApprovalParity?.v59ReentryParity
  expect(reentry).toBeDefined()
  expect(reentry!.policyHash).toMatch(/^[a-f0-9]{64}$/)
  expect(reentry!.coverageGaps).toEqual([])
  // Replay stays deterministic across repeated runs and never mutates sim1 or sim2.
  const fullRepeat = Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations: approvals }))
  expect(fullRepeat.v59ApprovalParity?.v59ReentryParity).toEqual(reentry)
  expect(full.theoreticalLegs).toEqual(control.theoreticalLegs)

  // Every leg in the reentry-gated trajectory respects the session cap, win-only, and same-side invariants.
  const closedBySym = new Map<string, { side: 'LONG' | 'SHORT'; net: bigint }[]>()
  for (const leg of reentry!.trajectoryLegs) {
    const prior = closedBySym.get(leg.symbol) ?? []
    expect(prior.length).toBeLessThan(2)
    if (prior.length > 0) {
      const last = prior.at(-1)!
      expect(last.net > 0n).toBe(true)
      expect(leg.side).toBe(last.side)
    }
    closedBySym.set(leg.symbol, [...prior, { side: leg.side, net: BigInt(leg.netPnlMicros) }])
  }

  const receipt = Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(full))
  expect(receipt.challengerId).toBe('xenon-v59-jev-reentry-gated-parity')
  expect(receipt.status).toBe(reentry!.trajectoryLegCount > 0 ? 'MEASURED' : 'NO_FILLS')
  expect(receipt.entryFillRate).toBeNull()
  expect(receipt.netPnlMicros).toBe(reentry!.trajectoryNetPnlMicros)

  // Jev still has a consequential veto on every admitted entry: vetoing all yields NO_FILLS and 0 P&L.
  const allVetoed = approvals.map((ev) => ({ ...ev, activeAdmitted: false, activeReason: 'RED_FLAG_VETO' }))
  const vetoedRun = Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations: allVetoed }))
  const vetoedReceipt = Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(vetoedRun))
  expect(vetoedReceipt.status).toBe('NO_FILLS')
  expect(vetoedReceipt.netPnlMicros).toBe('0')

  // Missing Jev evaluation forces fail-closed INCOMPLETE status and null P&L.
  const missingRun = Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations: [] }))
  const missingReceipt = Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(missingRun))
  expect(missingReceipt.status).toBe('INCOMPLETE')
  expect(missingReceipt.netPnlMicros).toBeNull()
})

test('v59 reentry-gated shadow records blocks when a session has repeated losing or flipped entries', () => {
  // Construct a synthetic session with alternating momentum reversals so rolling entries close and re-enter.
  const n = v52CandidateSymbols.length
  const totalMinutes = 390
  const bars: Record<string, XenonMinuteBar[]> = {}
  for (let i = 0; i < n; i += 1) {
    const sym = v52CandidateSymbols[i]!
    const base = 100 + i * 2
    const rows: XenonMinuteBar[] = []
    let px = base
    for (let m = 0; m < totalMinutes; m += 1) {
      // Sharp reversal between morning up-leg, midday drop, and afternoon rebound.
      const step = m < 100 ? 0.0008 : m < 220 ? -0.0012 : 0.0009
      const open = px
      const close = px * (1 + (sym === 'QQQ' ? step * 0.5 : step))
      rows.push({
        open,
        high: Math.max(open, close) * 1.0004,
        low: Math.min(open, close) * 0.9996,
        close,
        volume: 10_000,
      })
      px = close
    }
    bars[sym] = rows
  }
  const input = {
    sessionDate: '2026-12-22',
    sessionOpenAt: '2026-12-22T14:30:00.000Z',
    totalMinutes: 390 as const,
    openingEquityMicros: '93005280000',
    priorHistory: makeFlatHistory(),
    minuteBarsBySymbol: bars,
    slippageBps: 2,
    feeBpsPerSide: 0,
    applyRegulatoryFees: true,
    protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
    rollingEntries: true,
    liveLegs: [],
  }
  const control = Result.getOrThrow(simulateXenonParityShadow(input))
  const approvals = approveAllEvaluations(control).map((ev) => {
    const close = Date.parse(input.sessionOpenAt) + (ev.signalMinute! + 1) * 60_000
    return { ...ev, barCloseAt: new Date(close).toISOString(), decidedAt: new Date(close + 400).toISOString() }
  })
  const run = Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations: approvals }))
  const reentry = run.v59ApprovalParity!.v59ReentryParity!
  expect(reentry.reentryBlockedCount).toBeGreaterThan(0)
  const reasonSum = Object.values(reentry.reentryBlockedByReason).reduce((a, b) => a + b, 0)
  expect(reasonSum).toBe(reentry.reentryBlockedCount)
  expect(reentry.trajectoryLegCount).toBeLessThan(run.v59ApprovalParity!.v59GatedTrajectoryLegCount)
  expect(BigInt(reentry.vsApprovedNetPnlMicros)).toBe(
    BigInt(reentry.trajectoryNetPnlMicros) - BigInt(run.v59ApprovalParity!.v59GatedTrajectoryNetPnlMicros),
  )
})

test('combined v59 rolling session runs approved, reentry, gatedRolling, and 4-arm suite with invariant hash and fail-closed nulls', () => {
  const input = {
    ...rollingFixture(390, true),
    protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
    rollingEntries: true,
    sessionOpenAt: '2026-12-21T14:30:00.000Z',
  }
  const control = Result.getOrThrow(simulateXenonParityShadow(input))
  const approvals = approveAllEvaluations(control).map((ev) => {
    const close = Date.parse(input.sessionOpenAt) + (ev.signalMinute! + 1) * 60_000
    return { ...ev, barCloseAt: new Date(close).toISOString(), decidedAt: new Date(close + 400).toISOString() }
  })
  const fullInput = { ...input, jevEvaluations: approvals }

  const before = Result.getOrThrow(simulateXenonParityShadow(fullInput))
  const approvedReceipt = Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(before))
  const reentryReceipt = Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(before))
  const schedules = Result.getOrThrow(compareXenonSchedules(fullInput))
  const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(fullInput, before))
  const after = Result.getOrThrow(simulateXenonParityShadow(fullInput))

  expect(after.contentHash).toBe(before.contentHash)
  expect(approvedReceipt.challengerId).toBe('xenon-v59-jev-approved-parity')
  expect(reentryReceipt.challengerId).toBe(xenonV59ReentryGatedChallengerId)
  expect(schedules.comparison.gatedRolling.variant).toBe('gated_rolling')
  expect(suite.matchedControlChallenger.challengerId).toBe(xenonV59CausalControlChallengerId)
  expect(suite.p2SingleLegChallenger.challengerId).toBe(xenonV59P2SingleLegChallengerId)
  expect(suite.winnerHoldChallenger.challengerId).toBe(xenonV59WinnerHoldChallengerId)
  expect(suite.p2SingleLegWinnerHoldChallenger.challengerId).toBe(xenonV59P2SingleLegWinnerHoldChallengerId)

  // Missing Jev evaluations fail all 6 challengers closed with null netPnlMicros.
  const missingInput = { ...input, jevEvaluations: [] }
  const missingParity = Result.getOrThrow(simulateXenonParityShadow(missingInput))
  const missingSuite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(missingInput, missingParity))
  for (const r of [
    Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(missingParity)),
    Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(missingParity)),
    missingSuite.matchedControlChallenger,
    missingSuite.p2SingleLegChallenger,
    missingSuite.winnerHoldChallenger,
    missingSuite.p2SingleLegWinnerHoldChallenger,
  ]) {
    expect(r.status).toBe('INCOMPLETE')
    expect(r.netPnlMicros).toBeNull()
  }
})

describe('paired v59 attribution validity regressions', () => {
  const makeTimedEval = (
    id: string,
    leg: {
      readonly symbol: string
      readonly side: 'LONG' | 'SHORT'
      readonly tag: string
      readonly signalMinute: number
    },
    openMs: number,
    delayMs: number,
    overrides?: Partial<XenonV59JevEvaluationObservation>,
  ): XenonV59JevEvaluationObservation => {
    const barCloseMs = openMs + (leg.signalMinute + 1) * 60_000
    return makeEval(id, leg, {
      barCloseAt: new Date(barCloseMs).toISOString(),
      decidedAt: new Date(barCloseMs + delayMs).toISOString(),
      decisionDelayMs: delayMs,
      ...overrides,
    })
  }

  test('accepts consistent reconciled-basket grace re-evaluations while rejecting contradictory or late flips', () => {
    const openAt = '2026-12-23T14:30:00.000Z'
    const openMs = Date.parse(openAt)
    const bars = makeSyntheticBars(390)
    const baseInput = {
      sessionDate: '2026-12-23',
      totalMinutes: 390 as const,
      openingEquityMicros: '93005280000',
      sessionOpenAt: openAt,
      priorHistory: makeFlatHistory(),
      minuteBarsBySymbol: bars,
      slippageBps: 2,
      feeBpsPerSide: 0,
      applyRegulatoryFees: true,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      rollingEntries: false,
      liveLegs: [],
    }
    const det = Result.getOrThrow(simulateXenonParityShadow(baseInput))

    // 1. Consistent sig=1 -> sig=2 approvals (Dec 23/24 pattern) preserve earlier causal entryMinute and stay MEASURED.
    const singlePassEvals = det.theoreticalLegs.map((leg, i) => makeTimedEval(`sp-${i}`, leg, openMs, 4_140))
    const singlePass = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: singlePassEvals }))
    const overlapEvals = det.theoreticalLegs.flatMap((leg, i) => [
      makeTimedEval(`ov-${i}-s1`, leg, openMs, 4_140),
      makeTimedEval(`ov-${i}-s2`, { ...leg, signalMinute: leg.signalMinute + 1 }, openMs, 3_840),
      makeTimedEval(`ov-${i}-s3`, { ...leg, signalMinute: leg.signalMinute + 2 }, openMs, 13_310),
    ])
    const overlap = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: overlapEvals }))
    const overlapSuite = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite({ ...baseInput, jevEvaluations: overlapEvals }, overlap),
    )
    expect(overlap.v59ApprovalParity!.pairedEvidenceStatus).toBe('MEASURED')
    expect(overlap.v59ApprovalParity!.v59GatedCoverageGaps).toEqual([])
    expect(overlap.v59ApprovalParity!.v59GatedTrajectoryLegs).toEqual(
      singlePass.v59ApprovalParity!.v59GatedTrajectoryLegs,
    )
    for (const r of [
      Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(overlap)),
      Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(overlap)),
      overlapSuite.matchedControlChallenger,
      overlapSuite.p2SingleLegChallenger,
      overlapSuite.winnerHoldChallenger,
      overlapSuite.p2SingleLegWinnerHoldChallenger,
    ]) {
      expect(r.status).toBe('MEASURED')
    }

    // 2. Consistent m -> m+1 -> m+2 veto retry (Dec 22 pattern) resolves cleanly to MEASURED_NO_TRADE_V59_BLOCKED.
    const vetoRetryEvals = det.theoreticalLegs.flatMap((leg, i) => [
      makeTimedEval(`vr-${i}-s0`, leg, openMs, 5_190, {
        decisionStatus: 'NO_TRADE',
        activeAdmitted: false,
        activeReason: 'VETO',
      }),
      makeTimedEval(`vr-${i}-s1`, { ...leg, signalMinute: leg.signalMinute + 1 }, openMs, 6_700, {
        decisionStatus: 'NO_TRADE',
        activeAdmitted: false,
        activeReason: 'VETO',
      }),
      makeTimedEval(`vr-${i}-s2`, { ...leg, signalMinute: leg.signalMinute + 2 }, openMs, 5_100, {
        decisionStatus: 'NO_TRADE',
        activeAdmitted: false,
        activeReason: 'VETO',
      }),
    ])
    const vetoRetry = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: vetoRetryEvals }))
    expect(vetoRetry.v59ApprovalParity!.pairedEvidenceStatus).toBe('MEASURED')
    expect(vetoRetry.v59ApprovalParity!.sessionClassification).toBe('MEASURED_NO_TRADE_V59_BLOCKED')
    expect(vetoRetry.v59ApprovalParity!.v59GatedCoverageGaps).toEqual([])
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(vetoRetry)).status).toBe('NO_FILLS')

    // 3. Contradictory re-evaluations and slow/late-only retries still fail closed.
    const target = det.theoreticalLegs[0]!
    const rest = det.theoreticalLegs.slice(1).map((leg, i) => makeTimedEval(`r-${i}`, leg, openMs, 4_000))
    const contradictoryCases: readonly (readonly XenonV59JevEvaluationObservation[])[] = [
      // sig=1 approve -> sig=2 veto
      [
        makeTimedEval('c1-a', target, openMs, 4_000, { activeAdmitted: true }),
        makeTimedEval('c1-b', { ...target, signalMinute: target.signalMinute + 1 }, openMs, 3_000, {
          activeAdmitted: false,
          activeReason: 'LATE_VETO',
        }),
        ...rest,
      ],
      // sig=1 veto -> sig=3 approve (contradictory late verdict flip)
      [
        makeTimedEval('c2-a', target, openMs, 4_000, { activeAdmitted: false, activeReason: 'EARLY_VETO' }),
        makeTimedEval('c2-b', { ...target, signalMinute: target.signalMinute + 2 }, openMs, 4_000, {
          activeAdmitted: true,
        }),
        ...rest,
      ],
      // sig=1 approve -> sig=2 unusable
      [
        makeTimedEval('c3-a', target, openMs, 4_000, { activeAdmitted: true }),
        makeTimedEval('c3-b', { ...target, signalMinute: target.signalMinute + 1 }, openMs, 3_000, {
          usable: false,
          activeAdmitted: false,
        }),
        ...rest,
      ],
      // sig=m+2 retry exceeding 60s of its own bar close
      [
        makeTimedEval('c4-a', target, openMs, 4_000, { activeAdmitted: true }),
        makeTimedEval('c4-b', { ...target, signalMinute: target.signalMinute + 2 }, openMs, 65_000, {
          activeAdmitted: true,
        }),
        ...rest,
      ],
      // sig=m+2-only approval (no earlier timely verdict)
      [
        makeTimedEval('c5-a', { ...target, signalMinute: target.signalMinute + 2 }, openMs, 4_000, {
          activeAdmitted: true,
        }),
        ...rest,
      ],
    ]
    for (const jevEvaluations of contradictoryCases) {
      const res = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations }))
      expect(res.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
      expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(res)).status).toBe('INCOMPLETE')
      expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(res)).netPnlMicros).toBeNull()
    }
  })

  test('classifies occupied path-divergent sim1 legs without deadlocking sim2, while keeping flat missing evals fail-closed', () => {
    const openAt = '2026-12-24T14:30:00.000Z'
    const openMs = Date.parse(openAt)
    const bars: Record<string, XenonMinuteBar[]> = Object.fromEntries(
      defaultXenonParitySymbols.map(({ symbol }, i) => [
        symbol,
        Array.from({ length: 390 }, (_, m) => {
          let px = 100 + i
          if (m === 0) px = (100 + i) * (i % 2 === 0 ? 1.005 : 0.995)
          else if (m < 30) px = (100 + i) * (i % 2 === 0 ? 1.006 : 0.994)
          else if (m < 195) px = (100 + i) * (i % 2 === 0 ? 1.006 : 0.994) * (1 + 0.0002 * (m - 30))
          else px = (100 + i) * (i % 2 === 0 ? 1.006 : 0.994) * (1 + 0.0002 * 165)
          return { open: px, high: px * 1.0002, low: px * 0.9998, close: px, volume: 10_000 }
        }),
      ]),
    )
    const baseInput = {
      sessionDate: '2026-12-24',
      totalMinutes: 390 as const,
      openingEquityMicros: '93005280000',
      sessionOpenAt: openAt,
      priorHistory: makeFlatHistory(),
      minuteBarsBySymbol: bars,
      slippageBps: 2,
      feeBpsPerSide: 0,
      applyRegulatoryFees: true,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      rollingEntries: true,
      liveLegs: [],
    }
    const det = Result.getOrThrow(simulateXenonParityShadow(baseInput))
    const m120Legs = det.theoreticalLegs.filter((l) => l.signalMinute === 120)
    expect(m120Legs.length).toBeGreaterThan(0)

    const openVetoes = det.theoreticalLegs
      .filter((l) => l.signalMinute < 45)
      .map((l, i) => makeTimedEval(`div-v-${i}`, l, openMs, 400, { activeAdmitted: false, activeReason: 'VETO' }))
    const probe1 = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: openVetoes }))
    const m45Approvals = probe1
      .v59ApprovalParity!.v59GatedCoverageGaps.filter(
        (g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:') && g.endsWith(':m45'),
      )
      .map((g, i) => {
        const [, sym, side, tag, minStr] = g.split(':')
        return makeTimedEval(
          `div-a-${i}`,
          { symbol: sym!, side: side as 'LONG' | 'SHORT', tag: tag!, signalMinute: Number(minStr!.slice(1)) },
          openMs,
          400,
          { activeAdmitted: true },
        )
      })
    expect(m45Approvals.length).toBeGreaterThan(0)

    const probe2 = Result.getOrThrow(
      simulateXenonParityShadow({ ...baseInput, jevEvaluations: [...openVetoes, ...m45Approvals] }),
    )
    const postExitVetoes = probe2
      .v59ApprovalParity!.v59GatedCoverageGaps.filter((g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:'))
      .map((g, i) => {
        const [, sym, side, tag, minStr] = g.split(':')
        return makeTimedEval(
          `div-pv-${i}`,
          { symbol: sym!, side: side as 'LONG' | 'SHORT', tag: tag!, signalMinute: Number(minStr!.slice(1)) },
          openMs,
          400,
          { activeAdmitted: false, activeReason: 'VETO' },
        )
      })

    const measured = Result.getOrThrow(
      simulateXenonParityShadow({
        ...baseInput,
        jevEvaluations: [...openVetoes, ...m45Approvals, ...postExitVetoes],
      }),
    )
    const suite = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite(
        { ...baseInput, jevEvaluations: [...openVetoes, ...m45Approvals, ...postExitVetoes] },
        measured,
      ),
    )
    expect(measured.v59ApprovalParity!.pairedEvidenceStatus).toBe('MEASURED')
    expect(measured.v59ApprovalParity!.unattributedMissedCount).toBe(0)
    expect(
      measured.comparisons
        .filter((c) => c.signalMinute === 120)
        .every((c) => c.v59Disposition === 'NOT_EVALUATED_PATH_DIVERGENT'),
    ).toBe(true)
    for (const r of [
      Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(measured)),
      Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(measured)),
      suite.matchedControlChallenger,
      suite.p2SingleLegChallenger,
      suite.winnerHoldChallenger,
      suite.p2SingleLegWinnerHoldChallenger,
    ]) {
      expect(r.status).toBe('MEASURED')
    }

    // Counter-test: when sim2 IS flat at m=120 and lacks evals, all 6 challengers fail closed.
    const flatMissing = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: openVetoes }))
    expect(flatMissing.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(flatMissing.v59ApprovalParity!.v59GatedCoverageGaps.some((g) => g.includes(':m120'))).toBe(true)
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(flatMissing)).status).toBe('INCOMPLETE')
  })

  test('executes P2_EXIT and F3_W1B_DROP causally at bar[m+1].open with opening-gap stop checks', () => {
    // 1. P2_EXIT at m=329 with opening gap through stop on bar[330].open classifies as STOP and ignores bar[330] range.
    const qqqOnly = defaultXenonParitySymbols.map((s) => (s.symbol === 'QQQ' ? s : { ...s, tobUsd: 1 }))
    const openAt = '2026-12-21T14:30:00.000Z'
    const openMs = Date.parse(openAt)
    const makeP2ExitGapBars = (bar330: XenonMinuteBar): Record<string, XenonMinuteBar[]> =>
      Object.fromEntries(
        qqqOnly.map(({ symbol }) => [
          symbol,
          Array.from({ length: 390 }, (_, m) => {
            if (symbol !== 'QQQ') return { open: 100, high: 100, low: 100, close: 100, volume: 10_000 }
            if (m === 330) return bar330
            const px = m < 195 ? 100 : m === 195 ? 100.2 : m <= 329 ? 99.8 : 98.1
            return { open: px, high: px, low: px, close: px, volume: 10_000 }
          }),
        ]),
      )
    const runP2Exit = (bar330: XenonMinuteBar) =>
      Result.getOrThrow(
        simulateXenonParityShadow({
          ...rollingFixture(390, false),
          sessionOpenAt: openAt,
          minuteBarsBySymbol: makeP2ExitGapBars(bar330),
          protocolSchemaVersion: 'bayn.jev.protocol.v59',
          rollingEntries: true,
          jevEvaluations: [
            makeTimedEval(
              'p2gap-195',
              { symbol: 'QQQ', side: 'LONG', tag: 'P2_MID_ETF', signalMinute: 195 },
              openMs,
              400,
            ),
          ],
        }),
      )
    const p2GapFlat = runP2Exit({ open: 98, high: 98, low: 98, close: 98, volume: 10_000 })
    const p2GapWild = runP2Exit({ open: 98, high: 106, low: 92, close: 105, volume: 10_000 })
    expect(p2GapFlat.theoreticalLegs[0]?.exitReason).toBe('STOP')
    expect(p2GapFlat.theoreticalLegs[0]?.exitMinute).toBe(330)
    expect(p2GapWild.theoreticalLegs[0]).toEqual(p2GapFlat.theoreticalLegs[0])
    expect(p2GapWild.v59ApprovalParity!.v59GatedTrajectoryLegs[0]?.exitReason).toBe('STOP')
    expect(p2GapWild.v59ApprovalParity!.v59GatedTrajectoryLegs[0]?.exitMinute).toBe(330)

    const ordinary = runP2Exit({ open: 99.8, high: 99.8, low: 99.8, close: 99.8, volume: 10_000 })
    const wild = runP2Exit({ open: 99.8, high: 106, low: 92, close: 105, volume: 10_000 })
    expect(ordinary.theoreticalLegs[0]?.exitReason).toBe('P2_EXIT')
    expect(wild.theoreticalLegs[0]).toEqual(ordinary.theoreticalLegs[0])
    expect(wild.v59ApprovalParity!.v59GatedTrajectoryLegs).toEqual(ordinary.v59ApprovalParity!.v59GatedTrajectoryLegs)

    // F3_W1B_DROP at m=29 with an opening gap through the stop executes as STOP at m=30.
    const dropBars = makeSyntheticBars(390)
    const runDrop = (
      minuteBarsBySymbol: Record<string, XenonMinuteBar[]>,
      jevEvaluations: XenonV59JevEvaluationObservation[] = [],
    ) =>
      Result.getOrThrow(
        simulateXenonParityShadow({
          sessionDate: '2026-12-21',
          totalMinutes: 390,
          openingEquityMicros: '93005280000',
          priorHistory: makeFlatHistory(20),
          // Keep the dropped SMH leg eligible for a later P2 reentry.
          symbols: defaultXenonParitySymbols.map((s) => (s.symbol === 'SMH' ? { ...s, tobUsd: 80_000 } : s)),
          jevEvaluations,
          minuteBarsBySymbol,
          slippageBps: 2,
          protocolSchemaVersion: 'bayn.jev.protocol.v59',
          liveLegs: [],
        }),
      )
    const baseDrop = runDrop(dropBars)
    const droppedLeg = baseDrop.theoreticalLegs.find((l) => l.exitReason === 'F3_W1B_DROP')
    expect(droppedLeg).toBeDefined()
    if (droppedLeg !== undefined) {
      const entryPx = Number(droppedLeg.entryPriceMicros) / 1_000_000
      const gapPx = droppedLeg.side === 'LONG' ? entryPx * 0.9 : entryPx * 1.1
      const gappedBars = {
        ...dropBars,
        [droppedLeg.symbol]: dropBars[droppedLeg.symbol]!.map((b, m) =>
          m === 30 ? { open: gapPx, high: gapPx, low: gapPx, close: gapPx, volume: 10_000 } : b,
        ),
      }
      const gappedDrop = runDrop(gappedBars, approveAllEvaluations(baseDrop, { decisionDelayMs: 0 }))
      const isReentry = (leg: XenonTheoreticalLeg) => leg.symbol === droppedLeg.symbol && leg.tag === 'P2_MID_SEMI'
      const parity = gappedDrop.v59ApprovalParity!
      expect(parity.v59GatedTrajectoryLegs.some(isReentry)).toBe(true)
      expect(parity.v59ReentryParity!.coverageGaps).toEqual([])
      expect(parity.v59ReentryParity!.trajectoryLegs.some(isReentry)).toBe(false)
      const afterDrop = gappedDrop.theoreticalLegs.find(
        (l) => l.symbol === droppedLeg.symbol && l.tag === droppedLeg.tag && l.signalMinute === droppedLeg.signalMinute,
      )
      expect(afterDrop?.exitReason).toBe('STOP')
      expect(afterDrop?.exitMinute).toBe(30)
    }
  })

  test('sim3 evaluates Jev before reentry gate so vetoes are never miscounted and missing evals fail closed', () => {
    const qqqOnly = defaultXenonParitySymbols.map((s) => (s.symbol === 'QQQ' ? s : { ...s, tobUsd: 1 }))
    const openAt = '2026-12-22T14:30:00.000Z'
    const openMs = Date.parse(openAt)
    const bars: Record<string, XenonMinuteBar[]> = Object.fromEntries(
      qqqOnly.map(({ symbol }) => [
        symbol,
        Array.from({ length: 390 }, (_, m) => {
          const px =
            symbol !== 'QQQ' ? 100 : m < 45 ? 100 + (m >= 30 ? 0.2 : 0) : m <= 60 ? 100.2 : m <= 180 ? 98.0 : 98.2
          return { open: px, high: px, low: px, close: px, volume: 10_000 }
        }),
      ]),
    )
    const baseInput = {
      sessionDate: '2026-12-22',
      totalMinutes: 390 as const,
      openingEquityMicros: '93005280000',
      sessionOpenAt: openAt,
      symbols: qqqOnly,
      priorHistory: {
        histCloses: Array.from({ length: 10 }, () => qqqOnly.map(() => 100)),
        histRanges: Array.from({ length: 10 }, () => qqqOnly.map(() => 200)),
        histDvols: Array.from({ length: 10 }, () => qqqOnly.map(() => 100_000_000)),
        lastSymbols: qqqOnly.map((s) => s.symbol),
      },
      minuteBarsBySymbol: bars,
      slippageBps: 2,
      feeBpsPerSide: 0,
      applyRegulatoryFees: true,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      rollingEntries: true,
      liveLegs: [],
    }
    const det = Result.getOrThrow(simulateXenonParityShadow(baseInput))
    expect(det.theoreticalLegs.length).toBeGreaterThanOrEqual(2)

    // Veto all legs after the first losing stop-out -> reentryBlockedCount MUST be 0 (Jev vetoed them first!).
    const vetoAfterFirst = det.theoreticalLegs.map((l, i) =>
      makeTimedEval(`re-v-${i}`, l, openMs, 400, { activeAdmitted: i === 0, activeReason: i === 0 ? null : 'VETO' }),
    )
    const vetoed = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: vetoAfterFirst }))
    expect(vetoed.v59ApprovalParity!.v59ReentryParity!.reentryBlockedCount).toBe(0)
    expect(vetoed.v59ApprovalParity!.v59ReentryParity!.reentryBlockedByReason).toEqual({})

    // Missing Jev evaluation on a counterfactual reentry leg MUST still fail sim3 closed (never masked by reentry gate).
    const firstOnly = [makeTimedEval('re-0', det.theoreticalLegs[0]!, openMs, 400, { activeAdmitted: true })]
    const missingReentry = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, jevEvaluations: firstOnly }))
    expect(
      missingReentry.v59ApprovalParity!.v59ReentryParity!.coverageGaps.some((g) =>
        g.startsWith('GATED_MISSING_JEV_EVALUATION:'),
      ),
    ).toBe(true)
    expect(Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(missingReentry)).status).toBe('INCOMPLETE')
    expect(Result.getOrThrow(xenonV59ReentryGatedToShadowChallengerReceipt(missingReentry)).netPnlMicros).toBeNull()
  })

  test('summarizeXenonV59PairedEvidence enforces symmetric guards on actual paired gated-minus-deterministic series', () => {
    const dates = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']
    const openAtFor = (date: string) => `${date}T14:30:00.000Z`
    const runSim = (
      date: string,
      bars: Record<string, XenonMinuteBar[]>,
      opts?: {
        readonly jevEvaluations?: (det: XenonParityShadowReceipt) => readonly XenonV59JevEvaluationObservation[]
        readonly liveSkips?: (det: XenonParityShadowReceipt) => readonly {
          readonly symbol: string
          readonly side: 'LONG' | 'SHORT'
          readonly tag: string | null
          readonly reason: string
          readonly signalMinute: number
        }[]
      },
    ): XenonParityShadowReceipt => {
      const base = {
        sessionDate: date,
        totalMinutes: 390 as const,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAtFor(date),
        priorHistory: makeFlatHistory(),
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        feeBpsPerSide: 0,
        applyRegulatoryFees: true,
        protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
        rollingEntries: false,
        liveLegs: [],
      }
      const det = Result.getOrThrow(simulateXenonParityShadow({ ...base, jevEvaluations: [] }))
      const evals = opts?.jevEvaluations ? opts.jevEvaluations(det) : []
      const liveSkips = opts?.liveSkips ? opts.liveSkips(det) : undefined
      return Result.getOrThrow(
        simulateXenonParityShadow({
          ...base,
          jevEvaluations: evals,
          ...(liveSkips === undefined ? {} : { liveSkips }),
        }),
      )
    }

    const bars = makeSyntheticBars(390)
    const probeDet = runSim(dates[0]!, bars)
    const losingLegs = probeDet.theoreticalLegs.filter((l) => BigInt(l.netPnlMicros) < 0n)
    const losingSymbols = [...new Set(losingLegs.map((l) => l.symbol))]
    expect(losingLegs.length).toBeGreaterThanOrEqual(2)
    expect(losingSymbols.length).toBeGreaterThanOrEqual(2)
    const [loserA, loserB] = [
      losingLegs.find((l) => l.symbol === losingSymbols[0])!,
      losingLegs.find((l) => l.symbol === losingSymbols[1])!,
    ]
    const approvedLegs = probeDet.theoreticalLegs.filter(
      (l) =>
        !(l.symbol === loserA.symbol && l.side === loserA.side && l.tag === loserA.tag) &&
        !(l.symbol === loserB.symbol && l.side === loserB.side && l.tag === loserB.tag),
    )
    expect(approvedLegs.length).toBeGreaterThanOrEqual(1)

    // Helper: construct a bar tape where approved legs suffer a worse entry on a delayed m+2 open (4s timely approval)
    // and/or vetoed legs drop further while keeping their own m=1..29 signal/ranking unchanged.
    const makeDelayedLossBars = (
      extraDropFactor: number,
      loserDropFactor: number,
      approvedGainFactor = 0,
    ): Record<string, XenonMinuteBar[]> => {
      const copy: Record<string, XenonMinuteBar[]> = {}
      const approvedBySym = new Map<string, XenonTheoreticalLeg>()
      for (const l of approvedLegs) {
        if (!approvedBySym.has(l.symbol)) approvedBySym.set(l.symbol, l)
      }
      const loserBySym = new Map<string, XenonTheoreticalLeg>()
      for (const l of [loserA, loserB]) {
        if (!loserBySym.has(l.symbol)) loserBySym.set(l.symbol, l)
      }
      for (const [sym, series] of Object.entries(bars)) {
        const appLeg = approvedBySym.get(sym)
        const loseLeg = loserBySym.get(sym)
        copy[sym] = series.map((b, m) => {
          if (appLeg !== undefined && m === appLeg.entryMinute + 1) {
            // Move only the delayed entry bar open (m+2) adversely so 4s timely approval enters worse
            // while deterministic m+1 entry & exit bars stay identical.
            const factor = appLeg.side === 'LONG' ? 1 + extraDropFactor : 1 - extraDropFactor
            const px = b.open * factor
            return { open: px, high: Math.max(b.high, px), low: Math.min(b.low, px), close: b.close, volume: b.volume }
          }
          if (
            appLeg !== undefined &&
            loseLeg === undefined &&
            approvedGainFactor > 0 &&
            m >= appLeg.entryMinute + 2 &&
            m <= appLeg.exitMinute
          ) {
            const factor = appLeg.side === 'LONG' ? 1 + approvedGainFactor : 1 - approvedGainFactor
            return {
              open: b.open * factor,
              high: b.high * factor,
              low: b.low * factor,
              close: b.close * factor,
              volume: b.volume,
            }
          }
          if (loseLeg !== undefined && m >= 35 && m <= 65) {
            const factor = loseLeg.side === 'LONG' ? 1 - loserDropFactor : 1 + loserDropFactor
            return {
              open: b.open * factor,
              high: b.high * factor,
              low: b.low * factor,
              close: b.close * factor,
              volume: b.volume,
            }
          }
          return b
        })
      }
      return copy
    }

    const vetoTwoEval = (
      date: string,
      det: XenonParityShadowReceipt,
      approvedDelayMs: number,
    ): readonly XenonV59JevEvaluationObservation[] => {
      const openMs = Date.parse(openAtFor(date))
      return det.theoreticalLegs.map((leg, i) => {
        const isVetoed =
          (leg.symbol === loserA.symbol && leg.side === loserA.side && leg.tag === loserA.tag) ||
          (leg.symbol === loserB.symbol && leg.side === loserB.side && leg.tag === loserB.tag)
        return makeTimedEval(`ev-${date}-${i}`, leg, openMs, isVetoed ? 400 : approvedDelayMs, {
          decisionStatus: isVetoed ? 'NO_TRADE' : 'PLANNED',
          activeAdmitted: !isVetoed,
          activeReason: isVetoed ? 'VETO' : null,
        })
      })
    }

    // The gated gain survives removing the top symbol, but vanishes without the best day.
    const smallBars = makeDelayedLossBars(0.002, 0, 0.002)
    const bigBars = makeDelayedLossBars(0, 0.05)
    const outlierReceipts = dates.map((d, i) =>
      runSim(d, i === 4 ? bigBars : smallBars, {
        jevEvaluations: (det) => vetoTwoEval(d, det, i === 4 ? 0 : 4_000),
      }),
    )
    const outlierSummary = Result.getOrThrow(summarizeXenonV59PairedEvidence(outlierReceipts))
    expect(outlierSummary.pairedMeasuredSessions).toBe(5)
    expect(BigInt(outlierSummary.cumulativePairedIncrementalNetPnlMicros)).toBeGreaterThan(0n)
    expect(BigInt(outlierSummary.concentration.incrementalExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(BigInt(outlierSummary.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(outlierSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros)).toBeGreaterThan(0n)
    expect(BigInt(outlierSummary.gatedConcentration.deltaExcludingBestSessionMicros!)).toBeLessThan(0n)
    expect(outlierSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    expect(BigInt(outlierSummary.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    const dayDeltas = outlierReceipts.map((r) =>
      BigInt(r.v59ApprovalParity!.v59GatedTrajectoryVsDeterministicNetPnlMicros),
    )
    const totalDelta = dayDeltas.reduce((a, b) => a + b, 0n)
    expect(outlierSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros).toBe(totalDelta.toString())
    expect(outlierSummary.gatedConcentration.deltaExcludingBestSessionMicros).toBe(
      (totalDelta - dayDeltas[4]!).toString(),
    )

    // Zero incremental returns on actual always-approve paired series -> NEGATIVE_OR_ZERO_INCREMENTAL_EDGE.
    const alwaysApproveReceipts = dates.map((d) =>
      runSim(d, bars, {
        jevEvaluations: (det) =>
          det.theoreticalLegs.map((leg, i) => makeTimedEval(`aa-${d}-${i}`, leg, Date.parse(openAtFor(d)), 0)),
      }),
    )
    const alwaysApproveSummary = Result.getOrThrow(summarizeXenonV59PairedEvidence(alwaysApproveReceipts))
    expect(alwaysApproveSummary.cumulativePairedIncrementalNetPnlMicros).toBe('0')
    expect(alwaysApproveSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros).toBe('0')
    expect(alwaysApproveSummary.gatedConcentration.distinctContributingSymbols).toBe(0)
    expect(alwaysApproveSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // Negative gated trajectory on actual paired series despite positive static incremental.
    const negGatedReceipts = dates.map((d) =>
      runSim(d, smallBars, {
        jevEvaluations: (det) => vetoTwoEval(d, det, 4_000),
      }),
    )
    const negGatedSummary = Result.getOrThrow(summarizeXenonV59PairedEvidence(negGatedReceipts))
    expect(BigInt(negGatedSummary.cumulativePairedIncrementalNetPnlMicros)).toBeGreaterThan(0n)
    expect(BigInt(negGatedSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros)).toBeLessThan(0n)
    expect(negGatedSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // Single-symbol gated concentration on actual paired series -> NEGATIVE_OR_ZERO_INCREMENTAL_EDGE.
    const vetoOnlyLoserA = (
      date: string,
      det: XenonParityShadowReceipt,
      approvedDelayMs = 0,
    ): readonly XenonV59JevEvaluationObservation[] => {
      const openMs = Date.parse(openAtFor(date))
      return det.theoreticalLegs.map((leg, i) => {
        const isVetoed = leg.symbol === loserA.symbol && leg.side === loserA.side && leg.tag === loserA.tag
        return makeTimedEval(`one-${date}-${i}`, leg, openMs, isVetoed ? 0 : approvedDelayMs, {
          decisionStatus: isVetoed ? 'NO_TRADE' : 'PLANNED',
          activeAdmitted: !isVetoed,
          activeReason: isVetoed ? 'VETO' : null,
        })
      })
    }
    const oneGatedSymReceipts = dates.map((d) => runSim(d, bars, { jevEvaluations: (det) => vetoOnlyLoserA(d, det) }))
    const oneGatedSymSummary = Result.getOrThrow(summarizeXenonV59PairedEvidence(oneGatedSymReceipts))
    expect(BigInt(oneGatedSymSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros)).toBeGreaterThan(0n)
    expect(oneGatedSymSummary.gatedConcentration.distinctContributingSymbols).toBe(1)
    expect(oneGatedSymSummary.gatedConcentration.deltaExcludingTopSymbolMicros).toBe('0')
    expect(oneGatedSymSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // The gated gain depends on one symbol even though static gains are diversified.
    const slightlyWorse = makeDelayedLossBars(0.001, 0)
    const gatedBySymbol = Result.getOrThrow(
      summarizeXenonV59PairedEvidence(
        dates.map((d) => runSim(d, slightlyWorse, { jevEvaluations: (det) => vetoTwoEval(d, det, 4_000) })),
      ),
    )
    expect(BigInt(gatedBySymbol.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(gatedBySymbol.gatedConcentration.deltaExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(BigInt(gatedBySymbol.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeLessThan(0n)
    expect(gatedBySymbol.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // Genuine diversified positive paired series on actual simulateXenonParityShadow runs.
    const positiveReceipts = dates.map((d) =>
      runSim(d, bars, {
        jevEvaluations: (det) => vetoTwoEval(d, det, 0),
      }),
    )
    const positiveSummary = Result.getOrThrow(summarizeXenonV59PairedEvidence(positiveReceipts))
    expect(BigInt(positiveSummary.cumulativePairedIncrementalNetPnlMicros)).toBeGreaterThan(0n)
    expect(BigInt(positiveSummary.concentration.incrementalExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(BigInt(positiveSummary.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(positiveSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros)).toBeGreaterThan(0n)
    expect(BigInt(positiveSummary.gatedConcentration.deltaExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(BigInt(positiveSummary.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(positiveSummary.verdict).toBe('POSITIVE_INCREMENTAL_EDGE')

    const gap = '2026-12-21'
    const after = ['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29']
    const resumed = (series: readonly XenonParityShadowReceipt[]) =>
      series.map((r, i) => ({ ...r, sessionDate: after[i]! }))
    const afterGap = (prior: readonly XenonParityShadowReceipt[], fresh: readonly XenonParityShadowReceipt[]) =>
      Result.getOrThrow(
        summarizeXenonV59PairedEvidence([...resumed(fresh), ...prior], { unavailableSessionDates: [gap] }),
      )
    for (const fresh of [[], positiveReceipts.slice(0, 4)]) {
      expect(afterGap(positiveReceipts, fresh)).toMatchObject({
        pairedMeasuredSessions: positiveReceipts.length + fresh.length,
        pairedMeasuredSessionsSinceLastGap: fresh.length,
        partialOrIncompleteSessions: 1,
        verdict: 'INSUFFICIENT_PAIRED_EVIDENCE',
      })
    }
    const stale = afterGap(positiveReceipts, alwaysApproveReceipts)
    expect(stale.cumulativePairedIncrementalNetPnlMicros).toBe(positiveSummary.cumulativePairedIncrementalNetPnlMicros)
    expect(stale.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')
    const recovered = afterGap(positiveReceipts, positiveReceipts)
    expect(recovered).toMatchObject({
      pairedMeasuredSessions: 10,
      pairedMeasuredSessionsSinceLastGap: 5,
      verdict: 'POSITIVE_INCREMENTAL_EDGE',
    })
    const losses = afterGap(negGatedReceipts, positiveReceipts)
    expect(BigInt(losses.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros)).toBe(
      BigInt(positiveSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros) +
        BigInt(negGatedSummary.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros),
    )
    expect(losses.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')
    const last = positiveReceipts[4]!
    const extra = {
      ...last.comparisons[0]!,
      matchStatus: 'EXTRA_LIVE' as const,
      v59Disposition: null,
      theoreticalNetPnlMicros: null,
    }
    const withExtra = { ...last, comparisons: [...last.comparisons, extra] }
    expect(Result.getOrThrow(summarizeXenonV59PairedEvidence([...positiveReceipts.slice(0, 4), withExtra]))).toEqual(
      positiveSummary,
    )
    for (const missing of [
      runSim(gap, bars),
      { ...last, sessionDate: gap, comparisons: last.comparisons.slice(1) },
      { ...last, sessionDate: gap, v59ApprovalParity: { ...last.v59ApprovalParity!, v59GatedTrajectoryLegs: [] } },
      { ...last, sessionDate: gap, coverageGaps: ['MISSING_ENTRY_BAR'] },
    ]) {
      expect(Result.getOrThrow(summarizeXenonV59PairedEvidence([...positiveReceipts, missing]))).toMatchObject({
        pairedMeasuredSessions: 5,
        partialOrIncompleteSessions: 1,
        pairedMeasuredSessionsSinceLastGap: 0,
        verdict: 'INSUFFICIENT_PAIRED_EVIDENCE',
      })
    }

    const missingDay = Result.getOrThrow(
      summarizeXenonV59PairedEvidence(positiveReceipts.slice(0, 4), { unavailableSessionDates: [dates[4]!] }),
    )
    expect(missingDay).toMatchObject({
      totalSessions: 5,
      pairedMeasuredSessions: 4,
      partialOrIncompleteSessions: 1,
      verdict: 'INSUFFICIENT_PAIRED_EVIDENCE',
    })
    expect(
      Result.isFailure(summarizeXenonV59PairedEvidence(positiveReceipts, { unavailableSessionDates: [dates[4]!] })),
    ).toBe(true)

    // Only the first day has static gains. Better delayed entries give the other days gated gains.
    const improved = makeDelayedLossBars(-0.001, 0)
    const staticOneDay = Result.getOrThrow(
      summarizeXenonV59PairedEvidence([
        positiveReceipts[0]!,
        ...dates.slice(1).map((d) =>
          runSim(d, improved, {
            jevEvaluations: (det) =>
              det.theoreticalLegs.map((leg, i) => makeTimedEval('improved-' + i, leg, Date.parse(openAtFor(d)), 4_000)),
          }),
        ),
      ]),
    )
    expect(BigInt(staticOneDay.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(staticOneDay.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(staticOneDay.gatedConcentration.deltaExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(staticOneDay.concentration.incrementalExcludingBestSessionMicros).toBe('0')
    expect(staticOneDay.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // Vetoing a single loser concentrates static gains, even when the delayed fills are diversified.
    const staticOneSymbol = Result.getOrThrow(
      summarizeXenonV59PairedEvidence(
        dates.map((d) => runSim(d, improved, { jevEvaluations: (det) => vetoOnlyLoserA(d, det, 4_000) })),
      ),
    )
    expect(staticOneSymbol.concentration.incrementalExcludingTopSymbolMicros).toBe('0')
    expect(BigInt(staticOneSymbol.concentration.incrementalExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(BigInt(staticOneSymbol.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(BigInt(staticOneSymbol.gatedConcentration.deltaExcludingBestSessionMicros!)).toBeGreaterThan(0n)
    expect(staticOneSymbol.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // Exercise live skip classification and isolate the prefilter guard on otherwise measured receipts.
    const preFilterReceipts = dates.map((d, i) =>
      runSim(d, bars, {
        jevEvaluations: (det) =>
          i === 0
            ? det.theoreticalLegs
                .filter((l) => !(l.symbol === loserA.symbol && l.side === loserA.side && l.tag === loserA.tag))
                .map((leg, idx) => makeTimedEval(`pf-${d}-${idx}`, leg, Date.parse(openAtFor(d)), 0))
            : vetoTwoEval(d, det, 0),
        ...(i === 0
          ? {
              liveSkips: () => [
                {
                  symbol: loserA.symbol,
                  side: loserA.side,
                  tag: loserA.tag,
                  reason: 'SHORT_BID_DEPTH',
                  signalMinute: loserA.signalMinute,
                },
              ],
            }
          : {}),
      }),
    )
    const withPreFilter = Result.getOrThrow(summarizeXenonV59PairedEvidence(preFilterReceipts))
    expect(withPreFilter.partialOrIncompleteSessions).toBe(1)
    expect(withPreFilter.pairedMeasuredSessions).toBe(4)
    expect(withPreFilter.verdict).toBe('INSUFFICIENT_PAIRED_EVIDENCE')

    expect(preFilterReceipts[0]!.v59ApprovalParity!.preFilterBlockedCount).toBe(1)
    const preFilterOnly = Result.getOrThrow(
      summarizeXenonV59PairedEvidence(
        positiveReceipts.map((r, i) =>
          i !== 0 ? r : { ...r, v59ApprovalParity: { ...r.v59ApprovalParity!, preFilterBlockedCount: 1 } },
        ),
      ),
    )
    expect(preFilterOnly.partialOrIncompleteSessions).toBe(1)
    expect(preFilterOnly.verdict).toBe('INSUFFICIENT_PAIRED_EVIDENCE')

    // No leg attribution is available to support the reported gated gain.
    const emptyLegsSpoof = positiveReceipts.map((r) => {
      return {
        ...r,
        theoreticalLegs: [],
        v59ApprovalParity: {
          ...r.v59ApprovalParity!,
          v59GatedTrajectoryLegs: [],
        },
      }
    })
    const spoofSummary = Result.getOrThrow(summarizeXenonV59PairedEvidence(emptyLegsSpoof))
    expect(spoofSummary.gatedConcentration.topSymbol).toBeNull()
    expect(spoofSummary.partialOrIncompleteSessions).toBe(5)
    expect(spoofSummary.verdict).toBe('INSUFFICIENT_PAIRED_EVIDENCE')
  })
})

describe('paired fixed-fill sensitivity', () => {
  const dates = ['2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15', '2026-10-16']
  const history = makeFlatHistory()
  const trend = { ...history, histCloses: history.histCloses.map((row, d) => row.map((price) => price + d * 0.1)) }
  const base = (date: string) => ({
    sessionDate: date,
    sessionOpenAt: date + 'T13:30:00.000Z',
    totalMinutes: 390 as const,
    openingEquityMicros: '93005280000',
    priorHistory: trend,
    minuteBarsBySymbol: makeSyntheticBars(390),
    slippageBps: 2,
    applyRegulatoryFees: true,
    protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
    liveLegs: [],
  })
  const veto = {
    decisionStatus: 'NO_TRADE' as const,
    activeAdmitted: false,
    activeReason: 'VETO',
    convictionAdmitted: false,
    convictionReason: 'VETO',
  }

  test.each([false, true])('reprices both books symmetrically across tied fills, swap names %s', (swap) => {
    const rename = (s: string) => (swap && s === 'NVDA' ? 'INTC' : swap && s === 'INTC' ? 'NVDA' : s)
    const replay = (split: boolean) =>
      dates.map((date, i) => {
        const input = base(date)
        // At this exit one semi earns $0.735 gross. Alphabetical fill order
        // can assign $0.73 or $0.75 of fees without changing the session bill.
        for (const [symbol, price] of [
          ['INTC', 111.480175 - i * 0.00002],
          ['NVDA', 128.123546],
          ['QQQ', 129.127764 + i * 0.000015],
        ] as const)
          input.minuteBarsBySymbol[symbol]![329] = { open: price, close: price, high: price, low: price, volume: 10000 }
        const setup = {
          ...input,
          symbols: defaultXenonParitySymbols.map((meta) => ({ ...meta, symbol: rename(meta.symbol) })),
          priorHistory: { ...trend, lastSymbols: trend.lastSymbols.map(rename) },
          minuteBarsBySymbol: Object.fromEntries(
            Object.entries(input.minuteBarsBySymbol).map(([s, bars]) => [rename(s), bars]),
          ),
        }
        const det = Result.getOrThrow(simulateXenonParityShadow(setup))
        const jevEvaluations = approveAllEvaluations(det, { decisionDelayMs: 0 }).map((ev) =>
          ev.tag === 'P2_MID_SEMI' && (!split || rename(ev.symbol) === ['INTC', 'NVDA'][i]) ? { ...ev, ...veto } : ev,
        )
        return Result.getOrThrow(simulateXenonParityShadow({ ...setup, jevEvaluations }))
      })
    const full = Result.getOrThrow(summarizeXenonV59PairedEvidence(replay(false)))
    expect(full.concentration.incrementalExcludingTopSymbolMicros).toBe('-25000')
    expect(full.gatedConcentration.deltaExcludingTopSymbolMicros).toBe('-25000')
    expect(full.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')
    const split = Result.getOrThrow(summarizeXenonV59PairedEvidence(replay(true)))
    expect(split.verdictBasis).toBe('REPRICED_FIXED_FILLS')
    expect(split.cumulativePairedIncrementalNetPnlMicros).toBe('413745049')
    expect(split.concentration.repricedIncrementalNetPnlMicros).toBe('413735049')
    expect(split.concentration.incrementalExcludingBestSessionMicros).toBe('5000')
    expect(split.concentration.incrementalExcludingTopSymbolMicros).toBe('-5000')
    expect(split.gatedConcentration.deltaExcludingTopSymbolMicros).toBe('-5000')
    expect(split.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')
  })

  const opening = (date: string, family: string, redundant = false) => {
    const input = { ...base(date), priorHistory: family === 'F3' ? history : trend }
    const names = family === 'F3' ? ['NVDA'] : family === 'resized' ? ['INTC', 'AAPL'] : ['INTC', 'QQQ']
    for (const symbol of names) {
      const bar = input.minuteBarsBySymbol[symbol]![120]!
      const price = bar.open * (symbol === 'AAPL' ? 0.985 : 0.996)
      input.minuteBarsBySymbol[symbol]![120] = { ...bar, open: price, close: price, low: price, high: price }
    }
    const det = Result.getOrThrow(simulateXenonParityShadow(input))
    const jevEvaluations = approveAllEvaluations(det, { decisionDelayMs: 0 }).map((ev) => {
      if (ev.signalMinute !== 1) return ev
      if (family === 'resized') return ev.symbol === 'INTC' ? { ...ev, ...veto } : ev
      if (ev.symbol === 'AAPL' || (ev.symbol === 'NVDA' && redundant)) return { ...ev, ...veto }
      if (family === 'F3' && ev.symbol !== 'NVDA') return ev
      return {
        ...ev,
        decisionStatus: 'NO_TRADE' as const,
        basketDroppedReason: family === 'F1' ? 'VETO_MISSING_HEDGE' : 'VETO_UNPAIRED_F3_EXCESS_LONG',
      }
    })
    return Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations }))
  }

  test('retains the cost of resizing an approved hedge when excluding its vetoes on other dates', () => {
    const series = dates.map((date, i) => opening(date, i === 0 ? 'resized' : 'F1'))
    const summary = Result.getOrThrow(summarizeXenonV59PairedEvidence(series))
    expect(BigInt(summary.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(summary.concentration.incrementalExcludingTopVetoMicros).toBe('74567840')
    expect(summary.gatedConcentration.deltaExcludingTopVetoMicros).toBe('-63176496')
    expect(summary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')
  })

  test.each(['F1', 'F3'])('a redundant veto cannot diversify a canceled %s basket', (family) => {
    const first = dates.map((date) => opening(date, family))
    const second = dates.map((date) => opening(date, family, true))
    expect(second.map((r) => r.v59ApprovalParity!.v59GatedTrajectoryLegs)).toEqual(
      first.map((r) => r.v59ApprovalParity!.v59GatedTrajectoryLegs),
    )
    for (const series of [first, second]) {
      const summary = Result.getOrThrow(summarizeXenonV59PairedEvidence(series))
      expect(BigInt(summary.gatedConcentration.deltaExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
      expect(BigInt(summary.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
      expect(summary.concentration.incrementalExcludingTopVetoMicros).toBe('0')
      expect(summary.gatedConcentration.deltaExcludingTopVetoMicros).toBe('0')
      expect(summary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')
    }
  })
})

test.each(['2026-12-14', '2027-01-04'])(
  'allocates regulatory fees in fill order within each trajectory on %s',
  (sessionDate) => {
    const input = {
      sessionDate,
      totalMinutes: 390 as const,
      openingEquityMicros: '93005280000',
      priorHistory: makeFlatHistory(),
      minuteBarsBySymbol: makeSyntheticBars(390),
      slippageBps: 2,
      applyRegulatoryFees: true,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      liveLegs: [],
    }
    const det = Result.getOrThrow(simulateXenonParityShadow(input))
    const jevEvaluations = approveAllEvaluations(det).map((ev) =>
      ['AAPL', 'GOOGL'].includes(ev.symbol)
        ? { ...ev, decisionStatus: 'NO_TRADE' as const, activeAdmitted: false, activeReason: 'VETO' }
        : ev,
    )
    const parity = Result.getOrThrow(simulateXenonParityShadow({ ...input, jevEvaluations }))
    const gated = parity.v59ApprovalParity!
    const reentry = gated.v59ReentryParity!
    expect(parity.theoreticalLegs).toEqual(det.theoreticalLegs)
    expect(gated.v59GatedTrajectoryLegCount).toBeLessThan(det.theoreticalLegCount)
    expect(reentry.trajectoryLegCount).toBeGreaterThan(0)

    for (const [legs, fees, net] of [
      [det.theoreticalLegs, det.theoreticalFeesMicros, det.theoreticalNetPnlMicros],
      [gated.v59GatedTrajectoryLegs, gated.v59GatedTrajectoryFeesMicros, gated.v59GatedTrajectoryNetPnlMicros],
      [reentry.trajectoryLegs, reentry.trajectoryFeesMicros, reentry.trajectoryNetPnlMicros],
    ] as const) {
      const fills = legs
        .flatMap((leg) => [
          { leg, minute: leg.entryMinute, entry: true, price: leg.entryPriceMicros },
          { leg, minute: leg.exitMinute, entry: false, price: leg.exitPriceMicros },
        ])
        .sort(
          (a, b) =>
            a.minute - b.minute || Number(b.entry) - Number(a.entry) || a.leg.symbol.localeCompare(b.leg.symbol),
        )
      const byLeg = new Map<XenonTheoreticalLeg, bigint>()
      const ceilCent = (amount: bigint, unit = 10_000n) => ((amount + unit - 1n) / unit) * 10_000n
      let sellMicros = 0n
      let taf = 0n
      let shares = 0n
      let prior = 0n
      for (const { leg, entry, price } of fills) {
        const quantity = BigInt(leg.shares)
        shares += quantity
        if (entry === (leg.side === 'SHORT')) {
          sellMicros += quantity * BigInt(price)
          const perOrder = quantity * 195n
          if (sessionDate === '2027-01-04') taf += perOrder > 9_790_000n ? 9_790_000n : perOrder
        }
        const total = ceilCent(sellMicros * 206n, 100_000_000_000n) + ceilCent(shares * 3n) + ceilCent(taf)
        byLeg.set(leg, (byLeg.get(leg) ?? 0n) + total - prior)
        prior = total
      }
      expect(BigInt(fees)).toBe(prior)
      for (const leg of legs) {
        expect(BigInt(leg.feesMicros)).toBe(byLeg.get(leg)!)
        expect(BigInt(leg.netPnlMicros)).toBe(BigInt(leg.grossPnlMicros) - byLeg.get(leg)!)
      }
      expect(BigInt(net)).toBe(legs.reduce((total, leg) => total + BigInt(leg.grossPnlMicros), 0n) - prior)
    }
  },
)

describe('v59 strong-rolling and mature-giveback causal shadow arms', () => {
  const buildSingleDriverP2Input = (opts: {
    readonly driverCloses: (m: number) => { open: number; high: number; low: number; close: number }
    readonly atrBps?: number
    readonly slippageBps?: number
  }) => {
    const symbols = defaultXenonParitySymbols.map((s) =>
      s.symbol === 'QQQ' || s.symbol === 'NVDA' ? s : { ...s, tobUsd: 1 },
    )
    const history = (value: number) => Array.from({ length: 20 }, () => symbols.map(() => value))
    const minuteBarsBySymbol = Object.fromEntries(
      symbols.map(({ symbol }) => [
        symbol,
        Array.from({ length: 390 }, (_, m) => {
          if (symbol === 'QQQ' || symbol === 'NVDA') {
            return { ...opts.driverCloses(m), volume: 10_000 }
          }
          return { open: 100, high: 100, low: 100, close: 100, volume: 10_000 }
        }),
      ]),
    )
    const sessionOpenAt = '2026-12-21T14:30:00.000Z'
    const sessionOpenMs = Date.parse(sessionOpenAt)
    const base = {
      sessionDate: '2026-12-21',
      totalMinutes: 390 as const,
      sessionOpenAt,
      symbols,
      minuteBarsBySymbol,
      openingEquityMicros: '93005280000',
      priorHistory: {
        histCloses: history(100),
        histRanges: history(opts.atrBps ?? 100),
        histDvols: history(100_000_000),
        lastSymbols: symbols.map((s) => s.symbol),
      },
      slippageBps: opts.slippageBps ?? 0,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      rollingEntries: true,
      liveLegs: [],
    }
    return { base, sessionOpenMs }
  }

  test('strongRolling admits strong early wave (|rq| >= max(30, 0.25*ATR10), m <= 240) and blocks late/2nd waves while mature giveback exits at next open', () => {
    // At m=45: QQQ jumped from 100.00 (m=15) to 100.60 (m=45) => rq = +60bp >= max(30, 0.25*100=25).
    // Entry fills at m=46 open = 100.60. Peak hits 101.30 (+69.6bp) at m=100.
    // At m=121 (hold=75m): close drops to 100.90 (+29.8bp => giveback 39.8bp / 69.6bp = 57% >= 50%)!
    // Must exit strictly at m=122 open (100.85), NOT m=121 close (100.90).
    const { base, sessionOpenMs } = buildSingleDriverP2Input({
      atrBps: 100,
      driverCloses: (m) => {
        if (m < 30) return { open: 100, high: 100, low: 100, close: 100 }
        if (m <= 45) return { open: 100.6, high: 100.6, low: 100.6, close: 100.6 }
        if (m < 100) return { open: 100.6, high: 100.6, low: 100.6, close: 100.6 }
        if (m < 121) return { open: 101.3, high: 101.3, low: 101.3, close: 101.3 }
        if (m === 121) return { open: 101.1, high: 101.1, low: 100.9, close: 100.9 }
        if (m === 122) return { open: 100.85, high: 100.85, low: 100.85, close: 100.85 }
        if (m >= 245) return { open: 101.5, high: 101.5, low: 101.5, close: 101.5 }
        return { open: 100.85, high: 100.85, low: 100.85, close: 100.85 }
      },
    })
    const det = Result.getOrThrow(simulateXenonParityShadow(base))
    const jevEvaluations = det.theoreticalLegs.map((leg, i) => ({
      id: `mg-${i}`,
      decisionStatus: 'PLANNED' as const,
      symbol: leg.symbol,
      side: leg.side,
      tag: leg.tag,
      admissionMode: 'VETO_ONLY' as const,
      usable: true,
      activeAdmitted: true,
      activeReason: null,
      convictionAdmitted: true,
      convictionReason: null,
      basketDroppedReason: null,
      signalMinute: leg.signalMinute,
      barCloseAt: new Date(sessionOpenMs + (leg.signalMinute + 1) * 60_000).toISOString(),
      decisionDelayMs: 0,
    }))
    const input = { ...base, jevEvaluations }
    const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite(input))

    // Strong-rolling admits m=45 wave and blocks subsequent rolling windows.
    expect(suite.strongRollingLegs.some((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))).toBe(true)
    expect(suite.strongRollingLegs.every((l) => !l.tag.startsWith('P2_') || l.signalMinute === 45)).toBe(true)
    expect(suite.strongRollingBlockedWindows).toBeGreaterThan(0)

    // Retire-rolling blocks every P2 wave.
    expect(suite.retireRollingWinnerProtectLegs.filter((l) => l.tag.startsWith('P2_'))).toHaveLength(0)

    // Isolated current-entry winner-protect challenger preserves post-m240 rolling waves while applying MATURE_GIVEBACK.
    expect(suite.winnerProtectChallenger.challengerId).toBe('xenon-v59-jev-winner-protect-shadow')
    expect(suite.winnerProtectLegs.some((l) => l.signalMinute > 240 && l.tag.startsWith('P2_'))).toBe(true)
    expect(suite.winnerProtectLegs.filter((l) => l.exitReason === 'MATURE_GIVEBACK').length).toBeGreaterThanOrEqual(1)
    expect(suite.winnerProtectMatureGivebackExitCount).toBe(
      suite.winnerProtectLegs.filter((l) => l.exitReason === 'MATURE_GIVEBACK').length,
    )

    // Mature-giveback triggers at m=121 close and fills strictly at m=122 open (100.85).
    const mgLegs = suite.strongRollingWinnerProtectLegs.filter((l) => l.exitReason === 'MATURE_GIVEBACK')
    expect(mgLegs.length).toBeGreaterThanOrEqual(1)
    expect(suite.strongRollingWinnerProtectMatureGivebackExitCount).toBe(mgLegs.length)
    for (const leg of mgLegs) {
      expect(leg.exitMinute).toBe(122)
      expect(leg.exitPriceMicros).toBe('100850000')
      expect(leg.exitBenchmarkMicros).toBe('100900000')
    }

    // Causality invariance: scrambling bars strictly after m=122 must not alter the MATURE_GIVEBACK exit at m=122.
    const scrambledBars = {
      ...base.minuteBarsBySymbol,
      QQQ: base.minuteBarsBySymbol['QQQ']!.map((b, m) =>
        m > 122 ? { open: 150, high: 155, low: 145, close: 150, volume: 10_000 } : b,
      ),
      NVDA: base.minuteBarsBySymbol['NVDA']!.map((b, m) =>
        m > 122 ? { open: 50, high: 55, low: 45, close: 50, volume: 10_000 } : b,
      ),
    }
    const scrambledSuite = Result.getOrThrow(
      simulateXenonV59CausalShadowSuite({ ...input, minuteBarsBySymbol: scrambledBars }),
    )
    expect(scrambledSuite.strongRollingWinnerProtectLegs.filter((l) => l.exitReason === 'MATURE_GIVEBACK')).toEqual(
      mgLegs,
    )
  })

  test('opening-gap stop takes priority over scheduled MATURE_GIVEBACK exit on bar m+1 open', () => {
    // Same trigger at m=121 close (100.90), but m=122 opens below the 150bp stop (99.091).
    const { base, sessionOpenMs } = buildSingleDriverP2Input({
      atrBps: 100,
      driverCloses: (m) => {
        if (m < 30) return { open: 100, high: 100, low: 100, close: 100 }
        if (m < 100) return { open: 100.6, high: 100.6, low: 100.6, close: 100.6 }
        if (m < 121) return { open: 101.3, high: 101.3, low: 101.3, close: 101.3 }
        if (m === 121) return { open: 101.1, high: 101.1, low: 100.9, close: 100.9 }
        if (m === 122) return { open: 98.5, high: 98.5, low: 98.5, close: 98.5 }
        return { open: 98.5, high: 98.5, low: 98.5, close: 98.5 }
      },
    })
    const det = Result.getOrThrow(simulateXenonParityShadow(base))
    const jevEvaluations = det.theoreticalLegs.map((leg, i) => ({
      id: `gap-${i}`,
      decisionStatus: 'PLANNED' as const,
      symbol: leg.symbol,
      side: leg.side,
      tag: leg.tag,
      admissionMode: 'VETO_ONLY' as const,
      usable: true,
      activeAdmitted: true,
      activeReason: null,
      convictionAdmitted: true,
      convictionReason: null,
      basketDroppedReason: null,
      signalMinute: leg.signalMinute,
      barCloseAt: new Date(sessionOpenMs + (leg.signalMinute + 1) * 60_000).toISOString(),
      decisionDelayMs: 0,
    }))
    const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite({ ...base, jevEvaluations }))
    const m45Legs = suite.strongRollingWinnerProtectLegs.filter((l) => l.signalMinute === 45 && l.tag.startsWith('P2_'))
    expect(m45Legs.length).toBeGreaterThanOrEqual(1)
    for (const leg of m45Legs) {
      expect(leg.exitMinute).toBe(122)
      expect(leg.exitReason).toBe('STOP')
      expect(leg.exitPriceMicros).toBe('98500000')
    }
  })

  test('measures MATURE_GIVEBACK hold age at completed-bar close (75m at m=120 for entryMinute=46)', () => {
    const { base, sessionOpenMs } = buildSingleDriverP2Input({
      atrBps: 100,
      driverCloses: (m) => {
        if (m < 30) return { open: 100, high: 100, low: 100, close: 100 }
        if (m < 100) return { open: 100.6, high: 100.6, low: 100.6, close: 100.6 }
        if (m < 119) return { open: 101.3, high: 101.3, low: 101.3, close: 101.3 }
        // At m=119 close (74m held), giveback reaches 50% but must NOT trigger yet.
        if (m === 119) return { open: 101.3, high: 101.3, low: 100.9, close: 100.9 }
        // At m=120 close (closes at m=121 -> 75m held), giveback triggers and fills at m=121 open.
        if (m === 120) return { open: 101.1, high: 101.1, low: 100.9, close: 100.9 }
        if (m === 121) return { open: 100.85, high: 100.85, low: 100.85, close: 100.85 }
        return { open: 101.2, high: 101.2, low: 101.2, close: 101.2 }
      },
    })
    const det = Result.getOrThrow(simulateXenonParityShadow(base))
    const jevEvaluations = det.theoreticalLegs.map((leg, i) => ({
      id: `hold75-${i}`,
      decisionStatus: 'PLANNED' as const,
      symbol: leg.symbol,
      side: leg.side,
      tag: leg.tag,
      admissionMode: 'VETO_ONLY' as const,
      usable: true,
      activeAdmitted: true,
      activeReason: null,
      convictionAdmitted: true,
      convictionReason: null,
      basketDroppedReason: null,
      signalMinute: leg.signalMinute,
      barCloseAt: new Date(sessionOpenMs + (leg.signalMinute + 1) * 60_000).toISOString(),
      decisionDelayMs: 0,
    }))
    const suite = Result.getOrThrow(simulateXenonV59CausalShadowSuite({ ...base, jevEvaluations }))
    const mgLegs = suite.strongRollingWinnerProtectLegs.filter((l) => l.exitReason === 'MATURE_GIVEBACK')
    expect(mgLegs.length).toBeGreaterThanOrEqual(1)
    for (const leg of mgLegs) {
      expect(leg.entryMinute).toBe(46)
      expect(leg.exitMinute).toBe(121)
      expect(leg.exitPriceMicros).toBe('100850000')
      expect(leg.exitBenchmarkMicros).toBe('100900000')
    }
  })
})

describe('decoupled execution feed, scoped decision checks, and gap attribution', () => {
  test('uses execution bars for fills and stops while keeping signal bars separate and failing closed on missing execution bars', () => {
    const history = makeFlatHistory()
    const completeBars = makeSyntheticBars(390)
    const baseline = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: completeBars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    const leg = baseline.theoreticalLegs[0]!
    const stopMinute = leg.entryMinute + 5
    const silentSignalBars: Record<string, (XenonMinuteBar | null)[]> = {
      ...completeBars,
      [leg.symbol]: completeBars[leg.symbol]!.map((b, m) => (m === stopMinute ? null : b)),
    }

    // 1. Silent IEX active bar + complete SIP execution bar -> MEASURED.
    const decoupledOk = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: silentSignalBars,
        executionMinuteBarsBySymbol: completeBars,
        signalFeed: 'iex',
        executionFeed: 'sip',
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(decoupledOk.status).toBe('MEASURED')
    expect(decoupledOk.coverageGaps).toEqual([])
    expect(decoupledOk.gapAttribution.primaryBottleneck).toBe('NONE')
    expect(decoupledOk.marketDataCoverage.signal).toMatchObject({ feed: 'iex', missingBars: 1 })
    expect(decoupledOk.marketDataCoverage.execution).toMatchObject({ feed: 'sip', missingBars: 0 })

    // 2. Stop hit on SIP execution bar during silent IEX minute executes causally.
    const entryPx = Number(leg.entryPriceMicros) / 1_000_000
    const stopPx = leg.side === 'LONG' ? entryPx * 0.95 : entryPx * 1.05
    const stoppedExecBars: Record<string, (XenonMinuteBar | null)[]> = {
      ...completeBars,
      [leg.symbol]: completeBars[leg.symbol]!.map((b, m) =>
        m === stopMinute ? { open: stopPx, high: stopPx * 1.001, low: stopPx * 0.999, close: stopPx, volume: 1000 } : b,
      ),
    }
    const stopped = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: silentSignalBars,
        executionMinuteBarsBySymbol: stoppedExecBars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(stopped.status).toBe('MEASURED')
    const stoppedLeg = stopped.theoreticalLegs.find(
      (l) => l.symbol === leg.symbol && l.signalMinute === leg.signalMinute,
    )
    expect(stoppedLeg?.exitReason).toBe('STOP')
    expect(stoppedLeg?.exitMinute).toBe(stopMinute)

    // 3. Missing SIP execution bar during active hold still fails closed.
    const gappedExecBars: Record<string, (XenonMinuteBar | null)[]> = {
      ...completeBars,
      [leg.symbol]: completeBars[leg.symbol]!.map((b, m) => (m === stopMinute ? null : b)),
    }
    const gappedExec = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: completeBars,
        executionMinuteBarsBySymbol: gappedExecBars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(gappedExec.status).toBe('INCOMPLETE')
    expect(gappedExec.coverageGaps).toContain(`MISSING_ACTIVE_BAR:${leg.symbol}:m${stopMinute}`)
    expect(gappedExec.gapAttribution.primaryBottleneck).toBe('ACTIVE_EXECUTION_BARS')
    expect(gappedExec.marketDataCoverage.execution.worstSymbols[0]).toEqual({ symbol: leg.symbol, missingBars: 1 })
  })

  test('scopes opening and rolling decision bar gaps strictly to necessary inputs', () => {
    const history = makeFlatHistory()

    // 1. On an F1 day (strong macro trend so m=1 fires F1), missing m=2..28 opening bar does NOT emit MISSING_OPENING_BAR.
    const f1History = {
      ...history,
      histCloses: Array.from({ length: 20 }, (_, d) =>
        Array.from({ length: v52CandidateSymbols.length }, (_, i) => (100 + i * 2) * (1 + d * 0.005)),
      ),
    }
    const f1Bars: Record<string, XenonMinuteBar[]> = Object.fromEntries(
      v52CandidateSymbols.map((sym, i) => {
        const prevClose = (100 + i * 2) * (1 + 19 * 0.005)
        return [
          sym,
          Array.from({ length: 390 }, (_, m) => {
            const open = prevClose * (1 + m * 0.0005)
            const close = prevClose * (1 + (m + 1) * 0.0005)
            return {
              open,
              high: Math.max(open, close) * 1.0002,
              low: Math.min(open, close) * 0.9998,
              close,
              volume: 10_000,
            }
          }),
        ]
      }),
    )
    const f1WithOpeningHole: Record<string, (XenonMinuteBar | null)[]> = {
      ...f1Bars,
      COHR: f1Bars['COHR']!.map((b, m) => (m === 10 ? null : b)),
    }
    const f1Receipt = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: f1History,
        minuteBarsBySymbol: f1WithOpeningHole,
        executionMinuteBarsBySymbol: f1Bars,
        rollingEntries: true,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(f1Receipt.theoreticalLegs.some((leg) => leg.tag.startsWith('F1_'))).toBe(true)
    expect(f1Receipt.status).toBe('MEASURED')
    expect(f1Receipt.coverageGaps.some((g) => g.startsWith('MISSING_OPENING_BAR:'))).toBe(false)

    // 2. On a non-F1 rolling day, missing m=2..28 opening bar DOES still emit MISSING_OPENING_BAR.
    const flatBars = makeNoSignalBars(390)
    const flatOpeningHole: Record<string, (XenonMinuteBar | null)[]> = {
      ...flatBars,
      COHR: flatBars['COHR']!.map((b, m) => (m === 10 ? null : b)),
    }
    const flatOpeningReceipt = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        priorHistory: history,
        minuteBarsBySymbol: flatOpeningHole,
        rollingEntries: true,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(flatOpeningReceipt.status).toBe('INCOMPLETE')
    expect(flatOpeningReceipt.coverageGaps).toContain('MISSING_OPENING_BAR:COHR:m10')
    expect(flatOpeningReceipt.gapAttribution.primaryBottleneck).toBe('OPENING_BARS')

    // 3. Flat rolling P2 minute: missing unused MEGACAP_TECH / lower-ranked semi (COHR, META)
    //    produces NO gap when QQQ (top ETF) and top-2 semis (NVDA, INTC) are valid.
    //    Keep only 3 eligible non-ETF names (NVDA, INTC, COHR) so F3_W1A (needs >=4) stays idle and
    //    rolling P2_MID fires cleanly at m=45.
    const rollingTestSymbols = defaultXenonParitySymbols.map((s) =>
      s.symbol === 'QQQ' || s.symbol === 'NVDA' || s.symbol === 'INTC' || s.symbol === 'COHR' ? s : { ...s, tobUsd: 1 },
    )
    const flatPrevHistory = {
      ...history,
      histCloses: Array.from({ length: 20 }, () => Array.from({ length: v52CandidateSymbols.length }, () => 100)),
    }
    const rollingBars: Record<string, (XenonMinuteBar | null)[]> = Object.fromEntries(
      v52CandidateSymbols.map((sym) => [
        sym,
        Array.from({ length: 390 }, (_, m) => {
          const px = sym === 'QQQ' && m >= 45 ? 100.2 : 100
          return { open: px, high: px, low: px, close: px, volume: 10_000 }
        }),
      ]),
    )
    const unusedGapped: Record<string, (XenonMinuteBar | null)[]> = {
      ...rollingBars,
      // Unused lower-ranked semi (COHR) and MEGACAP_TECH (META) at flat P2 minutes (m=45, m=195) and lookback (m=150).
      COHR: rollingBars['COHR']!.map((b, m) => (m === 45 || m === 150 || m === 195 ? null : b)),
      META: rollingBars['META']!.map((b, m) => (m === 45 || m === 195 ? null : b)),
      // While occupied (entered at m=46, held through m=194), even QQQ missing at m=105 is not a decision gap
      // (m=150 is also occupied, so m=105 is never read as a lookback either).
      QQQ: rollingBars['QQQ']!.map((b, m) => (m === 105 ? null : b)),
    }
    const scopedOk = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        symbols: rollingTestSymbols,
        priorHistory: flatPrevHistory,
        minuteBarsBySymbol: unusedGapped,
        executionMinuteBarsBySymbol: rollingBars,
        rollingEntries: true,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(scopedOk.theoreticalLegs.some((leg) => leg.tag.startsWith('P2_MID_') && leg.signalMinute === 45)).toBe(true)
    expect(scopedOk.status).toBe('MEASURED')
    expect(scopedOk.coverageGaps).toEqual([])

    // 4. Missing top-2 semi (INTC) when |rqBps| >= 10bp DOES emit MISSING_DECISION_BAR.
    const missingTopSemi: Record<string, (XenonMinuteBar | null)[]> = {
      ...rollingBars,
      INTC: rollingBars['INTC']!.map((b, m) => (m === 45 ? null : b)),
    }
    const semiGapReceipt = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        symbols: rollingTestSymbols,
        priorHistory: flatPrevHistory,
        minuteBarsBySymbol: missingTopSemi,
        executionMinuteBarsBySymbol: rollingBars,
        rollingEntries: true,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(semiGapReceipt.status).toBe('INCOMPLETE')
    expect(semiGapReceipt.coverageGaps).toContain('MISSING_DECISION_BAR:INTC:m45')

    // 5. Missing top ETF (QQQ) at m=45 or lookbackMinute=0 fails closed.
    const missingTopEtf: Record<string, (XenonMinuteBar | null)[]> = {
      ...rollingBars,
      QQQ: rollingBars['QQQ']!.map((b, m) => (m === 45 ? null : b)),
    }
    const etfGapReceipt = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '100000000000',
        symbols: rollingTestSymbols,
        priorHistory: flatPrevHistory,
        minuteBarsBySymbol: missingTopEtf,
        executionMinuteBarsBySymbol: rollingBars,
        rollingEntries: true,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(etfGapReceipt.status).toBe('INCOMPLETE')
    expect(etfGapReceipt.coverageGaps).toContain('MISSING_DECISION_BAR:QQQ:m45')
  })

  test('summarizeXenonCoverageGaps classifies reasons, excludes non-symbol IDs, and picks primaryBottleneck', () => {
    const empty = summarizeXenonCoverageGaps([])
    expect(empty).toEqual({
      totalGaps: 0,
      primaryBottleneck: 'NONE',
      byCategory: {},
      byReason: {},
      bySymbol: {},
      topSymbols: [],
    })

    const attr = summarizeXenonCoverageGaps([
      'MISSING_ACTIVE_BAR:SMH:m60',
      'MISSING_ACTIVE_BAR:SMH:m61',
      'MISSING_ACTIVE_BAR:SMH:m60', // duplicate
      'MISSING_EXIT_BAR:QQQ:m120',
      'LATE_JEV_APPROVAL:eval-abc-123',
      'UNTIMED_LIVE_LEG:leg-xyz-999',
      'GATED_MISSING_JEV_EVALUATION:NVDA:LONG:P2_MID_SEMI:m45',
      'CONFLICTING_JEV_EVALUATIONS:NVDA:LONG:P2_MID_SEMI:m45',
    ])
    expect(attr.totalGaps).toBe(7)
    expect(attr.primaryBottleneck).toBe('ACTIVE_EXECUTION_BARS')
    expect(attr.byCategory).toEqual({
      JEV_COVERAGE: 1,
      JEV_TIMING: 2,
      LIVE_EVIDENCE: 1,
      MARKET_DATA_ACTIVE: 2,
      MARKET_DATA_EXECUTION: 1,
    })
    expect(attr.bySymbol).toEqual({
      NVDA: 2,
      QQQ: 1,
      SMH: 2,
    })
    expect(attr.bySymbol['eval-abc-123']).toBeUndefined()
    expect(attr.bySymbol['leg-xyz-999']).toBeUndefined()
    expect(attr.topSymbols).toEqual([
      { symbol: 'NVDA', count: 2 },
      { symbol: 'SMH', count: 2 },
      { symbol: 'QQQ', count: 1 },
    ])
  })

  test('never fills pending LONG or SHORT entries beyond entryLimitPriceMicros and caps adverse slippage at limit', () => {
    const history = makeFlatHistory()
    const baseInput = {
      sessionDate: '2026-12-23',
      sessionOpenAt: '2026-12-23T14:30:00.000Z',
      totalMinutes: 390 as const,
      openingEquityMicros: '93005280000',
      priorHistory: { ...history, histCloses: history.histCloses.map((row, d) => row.map((p) => p + d * 0.1)) },
      minuteBarsBySymbol: makeSyntheticBars(390),
      feeBpsPerSide: 0,
      slippageBps: 0,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      liveLegs: [],
    }
    const baseline = Result.getOrThrow(simulateXenonParityShadow(baseInput))
    const sampleLong = baseline.theoreticalLegs.find((l) => l.side === 'LONG' && l.signalMinute === 1)
    expect(sampleLong).toBeDefined()
    const entryM = sampleLong!.entryMinute
    const sym = sampleLong!.symbol

    // Gap entry bar open +30bp above signal close (exceeds 10bp entry limit): must NOT fill.
    const gappedLongBars = {
      ...baseInput.minuteBarsBySymbol,
      [sym]: baseInput.minuteBarsBySymbol[sym]!.map((b, m) =>
        m === entryM ? { ...b, open: b.open * 1.003, high: Math.max(b.high, b.open * 1.004) } : b,
      ),
    }
    const gappedLong = Result.getOrThrow(
      simulateXenonParityShadow({ ...baseInput, minuteBarsBySymbol: gappedLongBars }),
    )
    expect(gappedLong.theoreticalLegs.find((l) => l.symbol === sym && l.signalMinute === 1)).toBeUndefined()

    // Short limit breach: gap entry bar open -30bp below signal close (below 10bp short limit): must NOT fill.
    const shortHistory = { ...history, histCloses: history.histCloses.map((row, d) => row.map((p) => p - d * 0.1)) }
    const shortBars = Object.fromEntries(
      v52CandidateSymbols.map((symbol, i) => {
        const prevClose = 100 + i * 2 + (19 % 3) * 0.1
        const drift = symbol === 'QQQ' ? -0.004 : ['NVDA', 'AMD', 'SMH', 'AVGO'].includes(symbol) ? -0.012 : -0.002
        return [
          symbol,
          Array.from({ length: 390 }, (_, m) => {
            const open = m === 0 ? prevClose * (1 + drift) : prevClose * (1 + drift - m * 0.00002)
            const close = open * (m < 120 ? 0.9997 : 1.0001)
            return {
              open,
              high: Math.max(open, close) * 1.0005,
              low: Math.min(open, close) * 0.9995,
              close,
              volume: 10_000,
            }
          }),
        ]
      }),
    )
    const shortBase = Result.getOrThrow(
      simulateXenonParityShadow({ ...baseInput, priorHistory: shortHistory, minuteBarsBySymbol: shortBars }),
    )
    const sampleShort = shortBase.theoreticalLegs.find((l) => l.side === 'SHORT' && l.signalMinute === 1)
    expect(sampleShort).toBeDefined()
    const shortSym = sampleShort!.symbol
    const shortEntryM = sampleShort!.entryMinute
    const gappedShortBars = {
      ...shortBars,
      [shortSym]: shortBars[shortSym]!.map((b, m) =>
        m === shortEntryM ? { ...b, open: b.open * 0.997, low: Math.min(b.low, b.open * 0.996) } : b,
      ),
    }
    const gappedShort = Result.getOrThrow(
      simulateXenonParityShadow({ ...baseInput, priorHistory: shortHistory, minuteBarsBySymbol: gappedShortBars }),
    )
    expect(gappedShort.theoreticalLegs.find((l) => l.symbol === shortSym && l.signalMinute === 1)).toBeUndefined()

    // Slippage cap: open sits 2bp inside the 10bp limit, slippageBps=20 would exceed limit, fill caps at limit.
    const cappedSlip = Result.getOrThrow(simulateXenonParityShadow({ ...baseInput, slippageBps: 20 }))
    const cappedLeg = cappedSlip.theoreticalLegs.find((l) => l.symbol === sym && l.signalMinute === 1)
    expect(cappedLeg).toBeDefined()
    const sigPrice = BigInt(cappedLeg!.signalPriceMicros!)
    const maxExpectedLong = (sigPrice * 10_010n) / 10_000n
    expect(BigInt(cappedLeg!.entryPriceMicros)).toBeLessThanOrEqual(maxExpectedLong)

    // Inverted bracket: open gaps past protective stopPriceMicros (below stop for LONG): must NOT fill.
    const stopGapLongBars = {
      ...baseInput.minuteBarsBySymbol,
      [sym]: baseInput.minuteBarsBySymbol[sym]!.map((b, m) =>
        m === entryM ? { ...b, open: b.open * 0.95, low: b.open * 0.94 } : b,
      ),
    }
    const stopGapLong = Result.getOrThrow(
      simulateXenonParityShadow({ ...baseInput, minuteBarsBySymbol: stopGapLongBars }),
    )
    expect(stopGapLong.theoreticalLegs.find((l) => l.symbol === sym && l.signalMinute === 1)).toBeUndefined()
  })

  test('releases P2 basket allowance when every entry leg misses its limit', () => {
    const symbols = defaultXenonParitySymbols.map((s) => (s.symbol === 'QQQ' ? s : { ...s, tobUsd: 1 }))
    const history = (value: number) => Array.from({ length: 10 }, () => symbols.map(() => value))
    const totalMinutes = 390
    // m=60 close triggers strong LONG QQQ P2_MID; m=61 open gaps +30bp (misses 10bp limit).
    // Later m=180 strong move must still be admitted instead of hitting P2_SESSION_CAP_REACHED.
    const qqqBars = Array.from({ length: totalMinutes }, (_, m) => {
      if (m < 30) return { open: 100, high: 100, low: 100, close: 100, volume: 10_000 }
      if (m < 60) return { open: 100.05, high: 100.05, low: 100.05, close: 100.05, volume: 10_000 }
      if (m === 60) return { open: 100.25, high: 100.25, low: 100.25, close: 100.25, volume: 10_000 }
      if (m === 61) return { open: 100.55, high: 100.55, low: 100.25, close: 100.25, volume: 10_000 }
      if (m < 180) return { open: 98, high: 98, low: 98, close: 98, volume: 10_000 }
      return { open: 98.2, high: 98.2, low: 98.2, close: 98.2, volume: 10_000 }
    })
    const minuteBarsBySymbol = Object.fromEntries(
      symbols.map(({ symbol }) => [
        symbol,
        symbol === 'QQQ'
          ? qqqBars
          : Array.from({ length: totalMinutes }, () => ({
              open: 100,
              high: 100,
              low: 100,
              close: 100,
              volume: 10_000,
            })),
      ]),
    )
    const { comparison } = Result.getOrThrow(
      compareXenonSchedules({
        sessionDate: '2026-12-21',
        totalMinutes: 390 as const,
        symbols,
        minuteBarsBySymbol,
        openingEquityMicros: '93005280000',
        priorHistory: {
          histCloses: history(100),
          histRanges: history(200),
          histDvols: history(100_000_000),
          lastSymbols: symbols.map((s) => s.symbol),
        },
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(comparison.gatedRolling.theoreticalLegs.some((l) => l.signalMinute === 60)).toBe(false)
    expect(comparison.gatedRolling.theoreticalLegs.some((l) => l.signalMinute > 60)).toBe(true)
    expect(comparison.gatedRolling.blockedByReason['P2_SESSION_CAP_REACHED'] ?? 0).toBe(0)
  })
})
