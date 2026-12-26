import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import {
  XENON_V59_CONDITIONAL_EXCURSION_HOLD_MINUTES,
  compareXenonSchedules,
  defaultXenonParitySymbols,
  resolveCausalQuoteRecoveryEntry,
  simulateXenonParityShadow,
  summarizeXenonV59PairedEvidence,
  xenonParityToShadowChallengerReceipt,
  xenonV59ApprovedToShadowChallengerReceipt,
  xenonV59PayoffCaptureToShadowChallengerReceipt,
  type XenonMarketQuoteObservation,
  type XenonMinuteBar,
  type XenonParityShadowReceipt,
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
  excursionBand: 'UNCERTAIN',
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
    const gap = series.map((bar, m) => (m === mark ? { ...bar, open: bar.open * 1.05, high: bar.high * 1.05 } : bar))
    const changed = run(approvals, { ...bars, [sample.symbol]: gap }).v59ApprovalParity!.v59GatedTrajectoryLegs.find(
      (leg) => leg.signalMinute === sample.signalMinute && leg.symbol === sample.symbol,
    )
    expect(changed?.shares).toBe(sample.shares)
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

  test('regression Codex P2 #3: selects terminal Jev evaluation by decidedAt, not lexicographic ID hash', () => {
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

    // Reverse: 'zzz-early' (approval at +100ms) vs 'aaa-late' (veto at +400ms) -> MUST select later veto.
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
    expect(lateVeto.v59ApprovalParity!.vetoedCount).toBe(1)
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

    // Single-symbol concentration guard (Codex P2 #4): 1 contributing symbol MUST NOT bypass guard.
    const singleSymReceipt: XenonParityShadowReceipt = {
      ...det,
      status: 'MEASURED',
      comparisons: [
        {
          key: 'NVDA|LONG|F1_DIR_SEMI',
          symbol: 'NVDA',
          side: 'LONG',
          tag: 'F1_DIR_SEMI',
          signalMinute: 1,
          matchStatus: 'MISSED',
          skipReason: 'JEV_VETO',
          v59Disposition: 'VETOED',
          theoreticalNetPnlMicros: '-500000000',
          liveNetPnlMicros: null,
          entrySlippageShortfallMicros: null,
          exitParityShortfallMicros: null,
        },
      ],
      v59ApprovalParity: {
        ...alwaysApprove.v59ApprovalParity!,
        pairedEvidenceStatus: 'MEASURED',
        sessionClassification: 'MEASURED_ACTIVE',
        pairedApprovalIncrementalNetPnlMicros: '500000000',
        pairedApprovalIncrementalBps: 53.76,
        evaluatedDeterministicNetPnlMicros: '-500000000',
        approvedTheoreticalNetPnlMicros: '0',
        vetoedTheoreticalNetPnlMicros: '-500000000',
      },
    }
    const singleSymSummary = Result.getOrThrow(
      summarizeXenonV59PairedEvidence(
        ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'].map((sessionDate) => ({
          ...singleSymReceipt,
          sessionDate,
        })),
        { minPairedSessions: 5 },
      ),
    )
    expect(singleSymSummary.concentration.distinctContributingSymbols).toBe(1)
    expect(singleSymSummary.concentration.incrementalExcludingTopSymbolMicros).toBe('0')
    expect(singleSymSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // Multi-symbol positive ex-top -> POSITIVE_INCREMENTAL_EDGE.
    const diversifiedReceipt: XenonParityShadowReceipt = {
      ...singleSymReceipt,
      comparisons: [
        ...singleSymReceipt.comparisons,
        {
          key: 'AAPL|LONG|F1_DIR_SEMI',
          symbol: 'AAPL',
          side: 'LONG',
          tag: 'F1_DIR_SEMI',
          signalMinute: 1,
          matchStatus: 'MISSED',
          skipReason: 'JEV_VETO',
          v59Disposition: 'VETOED',
          theoreticalNetPnlMicros: '-200000000',
          liveNetPnlMicros: null,
          entrySlippageShortfallMicros: null,
          exitParityShortfallMicros: null,
        },
      ],
      v59ApprovalParity: {
        ...singleSymReceipt.v59ApprovalParity!,
        pairedApprovalIncrementalNetPnlMicros: '700000000',
      },
    }
    const diversifiedSummary = Result.getOrThrow(
      summarizeXenonV59PairedEvidence(
        ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'].map((sessionDate) => ({
          ...diversifiedReceipt,
          sessionDate,
        })),
        { minPairedSessions: 5 },
      ),
    )
    expect(BigInt(diversifiedSummary.concentration.incrementalExcludingTopSymbolMicros!)).toBeGreaterThan(0n)
    expect(diversifiedSummary.verdict).toBe('POSITIVE_INCREMENTAL_EDGE')

    // Time-causality perturbation: mutating all bars strictly after m=1 cannot change m=1 planned entries.
    const perturbedBars: Record<string, XenonMinuteBar[]> = {}
    for (const [sym, series] of Object.entries(bars)) {
      perturbedBars[sym] = series.map((bar, m) =>
        m > 1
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

  test('v59 payoff capture fails closed on missing excursionBand while baseline stays MEASURED', () => {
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
    const evalsMissingBand = approveAllEvaluations(det).map(({ excursionBand: _dropped, ...rest }) => rest)
    const res = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: evalsMissingBand,
        liveLegs: [],
      }),
    )
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(res)).status).toBe('MEASURED')
    expect(res.v59ApprovalParity!.v59PayoffCapture!.status).toBe('INCOMPLETE')
    expect(res.v59ApprovalParity!.v59PayoffCapture!.vsApprovedBaselineNetPnlMicros).toBeNull()
    expect(
      res.v59ApprovalParity!.v59PayoffCapture!.coverageGaps.some((g) => g.startsWith('MISSING_JEV_EXCURSION_BAND:')),
    ).toBe(true)
    const payoffReceipt = Result.getOrThrow(xenonV59PayoffCaptureToShadowChallengerReceipt(res))
    expect(payoffReceipt.challengerId).toBe('xenon-v59-jev-payoff-capture')
    expect(payoffReceipt.status).toBe('INCOMPLETE')
    expect(payoffReceipt.netPnlMicros).toBeNull()
    expect(payoffReceipt.grantsLiveCapitalAuthority).toBe(false)
  })

  test('v59 payoff capture fails closed on missing/SIP-only quotes and tolerates legacy persisted receipts', () => {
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
    const approvals = approveAllEvaluations(det).map((ev) => ({
      ...ev,
      barCloseAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000).toISOString(),
      decidedAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000 + 400).toISOString(),
      decisionDelayMs: 400,
    }))
    const sipOnlyQuotes: XenonMarketQuoteObservation[] = det.theoreticalLegs.map((leg) => {
      const closeMicros = Math.round(bars[leg.symbol]![leg.signalMinute]!.close * 1_000_000)
      return {
        symbol: leg.symbol,
        at: new Date(openMs + (leg.signalMinute + 1) * 60_000 + 2_000).toISOString(),
        feed: 'sip',
        bidMicros: String(closeMicros - 10_000),
        askMicros: String(closeMicros + 10_000),
        bidShares: 100,
        askShares: 100,
      }
    })
    for (const marketQuotes of [undefined, sipOnlyQuotes]) {
      const missingQuotes = Result.getOrThrow(
        simulateXenonParityShadow({
          sessionDate: '2026-12-21',
          totalMinutes: 390,
          openingEquityMicros: '93005280000',
          sessionOpenAt: openAt,
          priorHistory: history,
          minuteBarsBySymbol: bars,
          slippageBps: 2,
          protocolSchemaVersion: 'bayn.jev.protocol.v59',
          jevEvaluations: approvals,
          ...(marketQuotes === undefined ? {} : { marketQuotes }),
          liveLegs: [],
        }),
      )
      expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(missingQuotes)).status).toBe('MEASURED')
      const payoff = missingQuotes.v59ApprovalParity!.v59PayoffCapture!
      expect(payoff.status).toBe('INCOMPLETE')
      expect(payoff.vsApprovedBaselineNetPnlMicros).toBeNull()
      expect(payoff.coverageGaps.some((g) => g.startsWith('MISSING_QUOTE_COVERAGE:'))).toBe(true)
      const challenger = Result.getOrThrow(xenonV59PayoffCaptureToShadowChallengerReceipt(missingQuotes))
      expect(challenger.status).toBe('INCOMPLETE')
      expect(challenger.netPnlMicros).toBeNull()
    }

    // Missing sessionOpenAt fails closed with MISSING_QUOTE_RECOVERY_CLOCK.
    const missingClock = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: approveAllEvaluations(det),
        liveLegs: [],
      }),
    )
    expect(
      missingClock.v59ApprovalParity!.v59PayoffCapture!.coverageGaps.some((g) =>
        g.startsWith('MISSING_QUOTE_RECOVERY_CLOCK:'),
      ),
    ).toBe(true)
    expect(missingClock.v59ApprovalParity!.v59PayoffCapture!.status).toBe('INCOMPLETE')

    // Legacy persisted v59 receipt without v59PayoffCapture must NOT throw in summarizeXenonV59PairedEvidence.
    const { v59PayoffCapture: _legacyOmitted, ...legacyApproval } = missingClock.v59ApprovalParity!
    const legacyReceipt: XenonParityShadowReceipt = {
      ...missingClock,
      v59ApprovalParity: legacyApproval,
    }
    const legacySummary = Result.getOrThrow(summarizeXenonV59PairedEvidence([legacyReceipt], { minPairedSessions: 1 }))
    expect(legacySummary.payoffCapture.measuredSessions).toBe(0)
    expect(legacySummary.payoffCapture.incompleteSessions).toBe(1)
    expect(Result.getOrThrow(xenonV59PayoffCaptureToShadowChallengerReceipt(legacyReceipt)).status).toBe('INCOMPLETE')
  })

  test('v59 payoff capture applies conditional 60m hold, 1.0R TP, and conservative STOP-first tie-break', () => {
    const history = makeFlatHistory()
    const baseBars = makeSyntheticBars(390)
    const openAt = '2026-12-21T14:30:00.000Z'
    const openMs = Date.parse(openAt)
    const det = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: baseBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        liveLegs: [],
      }),
    )
    const target = det.theoreticalLegs.find((leg) => leg.exitReason === 'MAX_HOLD')!
    expect(target).toBeDefined()
    expect(target.exitReason).toBe('MAX_HOLD')

    const makeImmediateQuotes = (bars: Record<string, XenonMinuteBar[]>): XenonMarketQuoteObservation[] =>
      det.theoreticalLegs.map((leg) => {
        const closeMicros = Math.round(bars[leg.symbol]![leg.signalMinute]!.close * 1_000_000)
        return {
          symbol: leg.symbol,
          at: new Date(openMs + (leg.signalMinute + 1) * 60_000 + 2_000).toISOString(),
          feed: 'iex',
          bidMicros: String(closeMicros - 10_000),
          askMicros: String(closeMicros + 10_000),
          bidShares: 100,
          askShares: 100,
        }
      })

    // 1) excursionBand === 'YES' caps hold horizon at entryMinute + 60 when no TP/STOP hits.
    const capped = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: baseBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        marketQuotes: makeImmediateQuotes(baseBars),
        jevEvaluations: approveAllEvaluations(det).map((ev) => ({
          ...ev,
          barCloseAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000).toISOString(),
          decidedAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000 + 400).toISOString(),
          decisionDelayMs: 400,
          ...(ev.symbol === target.symbol && ev.tag === target.tag ? { excursionBand: 'YES' as const } : {}),
        })),
        liveLegs: [],
      }),
    )
    const cappedLeg = capped.v59ApprovalParity!.v59PayoffCapture!.legs.find(
      (l) => l.symbol === target.symbol && l.tag === target.tag,
    )!
    expect(capped.v59ApprovalParity!.v59PayoffCapture!.status).toBe('MEASURED')
    expect(cappedLeg.exitReason).toBe('CONDITIONAL_EXCURSION_HOLD')
    expect(cappedLeg.exitMinute).toBe(cappedLeg.entryMinute + XENON_V59_CONDITIONAL_EXCURSION_HOLD_MINUTES)
    expect(capped.v59ApprovalParity!.v59PayoffCapture!.conditionalExcursionHoldCount).toBeGreaterThanOrEqual(1)
    const baselineLeg = capped.v59ApprovalParity!.v59GatedTrajectoryLegs.find(
      (l) => l.symbol === target.symbol && l.tag === target.tag,
    )!
    expect(baselineLeg.exitReason).toBe('MAX_HOLD')

    // 2) Clean 1.0R target touch exits as CONDITIONAL_TAKE_PROFIT; simultaneous STOP+TP bar exits as STOP.
    const isLong = target.side === 'LONG'
    const tpBars = structuredClone(baseBars)
    const entryMin = target.signalMinute + 2
    const touchMin = entryMin + 5
    const symSeries = tpBars[target.symbol]!
    const entryBar = symSeries[entryMin]!
    symSeries[touchMin] = isLong
      ? {
          open: entryBar.open,
          high: entryBar.open * 1.05,
          low: entryBar.open * 0.999,
          close: entryBar.open * 1.03,
          volume: 10_000,
        }
      : {
          open: entryBar.open,
          high: entryBar.open * 1.001,
          low: entryBar.open * 0.95,
          close: entryBar.open * 0.97,
          volume: 10_000,
        }
    const tpRun = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: tpBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        marketQuotes: makeImmediateQuotes(tpBars),
        jevEvaluations: approveAllEvaluations(det).map((ev) => ({
          ...ev,
          barCloseAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000).toISOString(),
          decidedAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000 + 400).toISOString(),
          decisionDelayMs: 400,
          ...(ev.symbol === target.symbol && ev.tag === target.tag ? { excursionBand: 'YES' as const } : {}),
        })),
        liveLegs: [],
      }),
    )
    const tpLeg = tpRun.v59ApprovalParity!.v59PayoffCapture!.legs.find(
      (l) => l.symbol === target.symbol && l.tag === target.tag,
    )!
    expect(tpLeg.exitReason).toBe('CONDITIONAL_TAKE_PROFIT')
    expect(tpLeg.exitMinute).toBe(touchMin)
    expect(tpRun.v59ApprovalParity!.v59PayoffCapture!.conditionalTakeProfitCount).toBeGreaterThanOrEqual(1)

    // Simultaneous stop + TP on the same bar MUST choose STOP conservatively.
    const tieBars = structuredClone(tpBars)
    tieBars[target.symbol]![touchMin] = {
      open: entryBar.open,
      high: entryBar.open * 1.05,
      low: entryBar.open * 0.95,
      close: entryBar.open,
      volume: 10_000,
    }
    const tieRun = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: tieBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        marketQuotes: makeImmediateQuotes(tieBars),
        jevEvaluations: approveAllEvaluations(det).map((ev) => ({
          ...ev,
          barCloseAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000).toISOString(),
          decidedAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000 + 400).toISOString(),
          decisionDelayMs: 400,
          ...(ev.symbol === target.symbol && ev.tag === target.tag ? { excursionBand: 'YES' as const } : {}),
        })),
        liveLegs: [],
      }),
    )
    const tieLeg = tieRun.v59ApprovalParity!.v59PayoffCapture!.legs.find(
      (l) => l.symbol === target.symbol && l.tag === target.tag,
    )!
    expect(tieLeg.exitReason).toBe('STOP')
    expect(tieLeg.exitMinute).toBe(touchMin)
  })

  test('causal quote recovery handles immediate, recovered, persistent-wide, stop-breach, and pre-arrival quotes', () => {
    const decisionOffsetMs = 120_400
    const flattenOffsetMs = 385 * 60_000
    const signalPriceMicros = 100_000_000n
    const stopPriceMicros = 98_500_000n

    // Pre-arrival quote at <= decisionOffsetMs + 1_000 is ignored -> NO_QUOTE_OBSERVATIONS.
    expect(
      resolveCausalQuoteRecoveryEntry({
        quotes: [
          {
            offsetMs: decisionOffsetMs + 500,
            bidMicros: 100_000_000n,
            askMicros: 100_020_000n,
            bidShares: 100,
            askShares: 100,
          },
        ],
        side: 'LONG',
        decisionOffsetMs,
        flattenOffsetMs,
        signalPriceMicros,
        stopPriceMicros,
      }),
    ).toEqual({ status: 'NO_QUOTE_OBSERVATIONS', entryOffsetMs: decisionOffsetMs })

    // Immediate tight quote within 10s.
    expect(
      resolveCausalQuoteRecoveryEntry({
        quotes: [
          {
            offsetMs: decisionOffsetMs + 2_000,
            bidMicros: 100_000_000n,
            askMicros: 100_050_000n,
            bidShares: 100,
            askShares: 100,
          },
        ],
        side: 'LONG',
        decisionOffsetMs,
        flattenOffsetMs,
        signalPriceMicros,
        stopPriceMicros,
      }),
    ).toEqual({ status: 'IMMEDIATE_USABLE', entryOffsetMs: decisionOffsetMs + 2_000 })

    // Wide spread (>15bp) recovers at +25s -> RECOVERED at +25s.
    expect(
      resolveCausalQuoteRecoveryEntry({
        quotes: [
          {
            offsetMs: decisionOffsetMs + 2_000,
            bidMicros: 99_500_000n,
            askMicros: 100_500_000n,
            bidShares: 100,
            askShares: 100,
          },
          {
            offsetMs: decisionOffsetMs + 25_000,
            bidMicros: 100_000_000n,
            askMicros: 100_050_000n,
            bidShares: 100,
            askShares: 100,
          },
        ],
        side: 'LONG',
        decisionOffsetMs,
        flattenOffsetMs,
        signalPriceMicros,
        stopPriceMicros,
      }),
    ).toEqual({ status: 'RECOVERED', entryOffsetMs: decisionOffsetMs + 25_000 })

    // Persistent wide spread across 60s -> UNUSABLE_NO_RECOVERY.
    expect(
      resolveCausalQuoteRecoveryEntry({
        quotes: [
          {
            offsetMs: decisionOffsetMs + 2_000,
            bidMicros: 99_500_000n,
            askMicros: 100_500_000n,
            bidShares: 100,
            askShares: 100,
          },
          {
            offsetMs: decisionOffsetMs + 55_000,
            bidMicros: 99_500_000n,
            askMicros: 100_500_000n,
            bidShares: 100,
            askShares: 100,
          },
        ],
        side: 'LONG',
        decisionOffsetMs,
        flattenOffsetMs,
        signalPriceMicros,
        stopPriceMicros,
      }),
    ).toEqual({ status: 'UNUSABLE_NO_RECOVERY' })

    // Stop breach while waiting aborts immediately.
    expect(
      resolveCausalQuoteRecoveryEntry({
        quotes: [
          {
            offsetMs: decisionOffsetMs + 2_000,
            bidMicros: 99_500_000n,
            askMicros: 100_500_000n,
            bidShares: 100,
            askShares: 100,
          },
          {
            offsetMs: decisionOffsetMs + 10_000,
            bidMicros: 98_400_000n,
            askMicros: 98_450_000n,
            bidShares: 100,
            askShares: 100,
          },
          {
            offsetMs: decisionOffsetMs + 25_000,
            bidMicros: 100_000_000n,
            askMicros: 100_050_000n,
            bidShares: 100,
            askShares: 100,
          },
        ],
        side: 'LONG',
        decisionOffsetMs,
        flattenOffsetMs,
        signalPriceMicros,
        stopPriceMicros,
      }),
    ).toEqual({ status: 'STOP_BREACHED_WAITING_QUOTE' })

    // Integrated end-to-end quote recovery in simulateXenonParityShadow + causality perturbation.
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
    const signalClose = bars[target.symbol]![target.signalMinute]!.close
    const closeMicros = Math.round(signalClose * 1_000_000)
    const barCloseMs = openMs + (target.signalMinute + 1) * 60_000
    const decidedMs = barCloseMs + 400
    const quotes: XenonMarketQuoteObservation[] = det.theoreticalLegs.map((leg) => {
      const closeMicros = Math.round(bars[leg.symbol]![leg.signalMinute]!.close * 1_000_000)
      return {
        symbol: leg.symbol,
        at: new Date(openMs + (leg.signalMinute + 1) * 60_000 + 2_000).toISOString(),
        feed: 'iex',
        bidMicros: String(closeMicros - 10_000),
        askMicros: String(closeMicros + 10_000),
        bidShares: 100,
        askShares: 100,
      }
    })
    // Override target leg with wide arrival spread + recovery at decidedMs + 60_000 -> entryMinute = signalMinute + 3.
    const targetIdx = quotes.findIndex((q) => q.symbol === target.symbol)
    quotes.splice(
      targetIdx,
      1,
      {
        symbol: target.symbol,
        at: new Date(decidedMs + 2_000).toISOString(),
        feed: 'iex',
        bidMicros: String(Math.round(closeMicros * 0.995)),
        askMicros: String(Math.round(closeMicros * 1.005)),
        bidShares: 100,
        askShares: 100,
      },
      {
        symbol: target.symbol,
        at: new Date(decidedMs + 60_000).toISOString(),
        feed: 'iex',
        bidMicros: String(closeMicros - 10_000),
        askMicros: String(closeMicros + 10_000),
        bidShares: 100,
        askShares: 100,
      },
    )
    const recRun = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        sessionOpenAt: openAt,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        marketQuotes: quotes,
        jevEvaluations: approveAllEvaluations(det).map((ev) => ({
          ...ev,
          barCloseAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000).toISOString(),
          decidedAt: new Date(openMs + (ev.signalMinute! + 1) * 60_000 + 400).toISOString(),
          decisionDelayMs: 400,
        })),
        liveLegs: [],
      }),
    )
    expect(recRun.v59ApprovalParity!.v59PayoffCapture!.quoteRecoveredCount).toBe(1)
    const recLeg = recRun.v59ApprovalParity!.v59PayoffCapture!.legs.find(
      (l) => l.symbol === target.symbol && l.tag === target.tag,
    )!
    expect(recLeg.entryMinute).toBe(Math.ceil((decidedMs + 60_000 - openMs) / 60_000))
    const summary = Result.getOrThrow(summarizeXenonV59PairedEvidence([recRun], { minPairedSessions: 1 }))
    expect(summary.payoffCapture.measuredSessions).toBe(1)
    expect(summary.payoffCapture.quoteRecoveredCount).toBe(1)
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

for (const n of [210, 390] as const) {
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
