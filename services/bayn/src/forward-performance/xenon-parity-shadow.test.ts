import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import {
  defaultXenonParitySymbols,
  simulateXenonParityShadow,
  summarizeXenonV59PairedEvidence,
  xenonParityToShadowChallengerReceipt,
  xenonV59ApprovedToShadowChallengerReceipt,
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

// Symbols with only BROAD_INDEX ETFs meeting minTobUsd so F3_W1A does not mask rolling P2_MID tests.
const rollingEtfOnlySymbols = defaultXenonParitySymbols.map((meta) =>
  meta.cluster === 'BROAD_INDEX' ? meta : { ...meta, tobUsd: 5_000 },
)

// Flat through m=29 (no F1/F3/W1B) followed by a clear drift from m=30..45 so rolling P2_MID fires at m=45.
const makeRollingOnlyBars = (totalMinutes: 390 | 210): Record<string, XenonMinuteBar[]> => {
  const bars: Record<string, XenonMinuteBar[]> = {}
  for (let i = 0; i < v52CandidateSymbols.length; i += 1) {
    const sym = v52CandidateSymbols[i]!
    const prevClose = 100 + i * 2 + (19 % 3) * 0.1
    bars[sym] = Array.from({ length: totalMinutes }, (_, m) => {
      const slope = m < 30 ? 0 : (m - 29) * 0.0001
      const open = prevClose * (1 + slope)
      const close = m < 30 ? prevClose : prevClose * (1 + slope + 0.0001)
      const high = Math.max(open, close) * 1.0001
      const low = Math.min(open, close) * 0.9999
      return { open, high, low, close, volume: 10_000 }
    })
  }
  return bars
}

// Perfectly flat session so neither opening nor rolling emits any deterministic signal.
const makeNoSignalBars = (totalMinutes: 390 | 210): Record<string, XenonMinuteBar[]> => {
  const bars: Record<string, XenonMinuteBar[]> = {}
  for (let i = 0; i < v52CandidateSymbols.length; i += 1) {
    const sym = v52CandidateSymbols[i]!
    const prevClose = 100 + i * 2 + (19 % 3) * 0.1
    bars[sym] = Array.from({ length: totalMinutes }, () => ({
      open: prevClose,
      high: prevClose,
      low: prevClose,
      close: prevClose,
      volume: 10_000,
    }))
  }
  return bars
}

const approveAllEvaluations = (
  receipt: XenonParityShadowReceipt,
  overrides?: Partial<XenonV59JevEvaluationObservation>,
): XenonV59JevEvaluationObservation[] =>
  receipt.theoreticalLegs.map((leg, i) => ({
    id: `ev-${receipt.sessionDate}-${i}`,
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
    ...overrides,
  }))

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
          },
        ],
        liveSkips: first.theoreticalLegs.slice(1).map((leg) => ({
          symbol: leg.symbol,
          side: leg.side,
          tag: leg.tag,
          reason: 'SHORT_BID_DEPTH',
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

  test('marks missing active-position bar before flatten window as INCOMPLETE and fails challenger closed', () => {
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

    const challenger = Result.getOrThrow(xenonParityToShadowChallengerReceipt(gapped))
    expect(challenger.status).toBe('INCOMPLETE')
    expect(challenger.grossPnlMicros).toBeNull()
    expect(challenger.netPnlMicros).toBeNull()
    expect(challenger.entryFillRate).toBeNull()
    expect(challenger.entryVsSignalMedianBps).toBeNull()
    expect(challenger.roundTrip).toEqual({ samples: 0, meanBps: null, medianBps: null })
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
    const fullBars = makeRollingOnlyBars(390)
    const halfBars = makeRollingOnlyBars(210)

    const fullRolling = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        symbols: rollingEtfOnlySymbols,
        priorHistory: history,
        minuteBarsBySymbol: fullBars,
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

    const fullChallenger = Result.getOrThrow(xenonParityToShadowChallengerReceipt(fullRolling))
    expect(fullChallenger.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')

    const halfRolling = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-11-27',
        totalMinutes: 210,
        openingEquityMicros: '93005280000',
        symbols: rollingEtfOnlySymbols,
        priorHistory: history,
        minuteBarsBySymbol: halfBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        liveLegs: [],
      }),
    )
    expect(halfRolling.status).toBe('MEASURED')
    expect(halfRolling.coverageGaps.some((g) => g.includes(':m180') || g.includes(':m150'))).toBe(false)
    expect(halfRolling.theoreticalLegs.some((leg) => leg.tag.startsWith('P2_MID_') && leg.signalMinute === 45)).toBe(
      true,
    )
    expect(halfRolling.theoreticalLegs.every((leg) => leg.signalMinute <= 165)).toBe(true)
  })

  test('minute-aware pairing prevents cross-minute live leg matching and cross-tag skip contamination', () => {
    const history = makeFlatHistory()
    const bars = makeRollingOnlyBars(390)
    const baseline = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        symbols: rollingEtfOnlySymbols,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        liveLegs: [],
      }),
    )
    const target = baseline.theoreticalLegs[0]!
    expect(target.signalMinute).toBe(45)

    // A live leg from minute 210 must NOT match minute 45 theoretical leg; skip for a DIFFERENT tag must NOT attach.
    const mismatched = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        symbols: rollingEtfOnlySymbols,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        liveLegs: [
          {
            entryId: 'late-live',
            symbol: target.symbol,
            side: target.side,
            tag: target.tag,
            filledShares: Number(target.shares),
            entryVwapMicros: target.entryPriceMicros,
            exitVwapMicros: target.exitPriceMicros,
            netPnlMicros: target.netPnlMicros,
            feesMicros: '0',
            signalMicros: target.signalPriceMicros,
            signalMinute: 210,
          },
        ],
        liveSkips: [
          {
            symbol: target.symbol,
            side: target.side,
            tag: 'F1_DIR_SEMI',
            reason: 'SPREAD_GATE',
            signalMinute: 45,
          },
        ],
      }),
    )
    expect(mismatched.matchedLegCount).toBe(0)
    expect(mismatched.extraLiveLegCount).toBe(1)
    const targetCmp = mismatched.comparisons.find((c) => c.symbol === target.symbol && c.matchStatus === 'MISSED')!
    expect(targetCmp.skipReason).toBe('UNATTRIBUTED_SKIP')

    // A live leg at minute 47 (within [45, 47] grace window) MUST match minute 45 theoretical leg.
    const graceMatched = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        symbols: rollingEtfOnlySymbols,
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        liveLegs: [
          {
            entryId: 'grace-live',
            symbol: target.symbol,
            side: target.side,
            tag: target.tag,
            filledShares: Number(target.shares),
            entryVwapMicros: target.entryPriceMicros,
            exitVwapMicros: target.exitPriceMicros,
            netPnlMicros: target.netPnlMicros,
            feesMicros: '0',
            signalMicros: target.signalPriceMicros,
            signalMinute: 47,
          },
        ],
      }),
    )
    expect(graceMatched.matchedLegCount).toBe(1)
    expect(graceMatched.extraLiveLegCount).toBe(0)
  })

  test('fails closed on partial prior history and unhealthy live evidence', () => {
    const bars = makeSyntheticBars(390)
    const shortHistory = makeFlatHistory(3)
    const shortResult = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: shortHistory,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        liveLegs: [],
      }),
    )
    expect(shortResult.status).toBe('INCOMPLETE')
    expect(shortResult.coverageGaps).toContain('PARTIAL_PRIOR_HISTORY')

    const healthyHistory = makeFlatHistory(20)
    const badLive = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: healthyHistory,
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

  test('computes exact paired v59 approval incremental economics, conviction counterfactual, and path-dependent rolling re-entry', () => {
    const history = makeFlatHistory()
    const bars = makeSyntheticBars(390)
    const detOnly = Result.getOrThrow(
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
    expect(detOnly.theoreticalLegs.length).toBeGreaterThanOrEqual(3)
    const [approvedLeg, vetoedLeg, droppedLeg, ...restLegs] = detOnly.theoreticalLegs
    const evaluations: XenonV59JevEvaluationObservation[] = [
      {
        id: 'ev-approved',
        decisionStatus: 'PLANNED',
        symbol: approvedLeg!.symbol,
        side: approvedLeg!.side,
        tag: approvedLeg!.tag,
        admissionMode: 'VETO_ONLY',
        usable: true,
        activeAdmitted: true,
        activeReason: null,
        convictionAdmitted: false,
        convictionReason: 'LOW_CONVICTION',
        basketDroppedReason: null,
        signalMinute: approvedLeg!.signalMinute,
      },
      {
        id: 'ev-vetoed',
        decisionStatus: 'NO_TRADE',
        symbol: vetoedLeg!.symbol,
        side: vetoedLeg!.side,
        tag: vetoedLeg!.tag,
        admissionMode: 'VETO_ONLY',
        usable: true,
        activeAdmitted: false,
        activeReason: 'JEV_NEGATIVE_EDGE',
        convictionAdmitted: false,
        convictionReason: 'JEV_NEGATIVE_EDGE',
        basketDroppedReason: null,
        signalMinute: vetoedLeg!.signalMinute,
      },
      {
        id: 'ev-dropped',
        decisionStatus: 'NO_TRADE',
        symbol: droppedLeg!.symbol,
        side: droppedLeg!.side,
        tag: droppedLeg!.tag,
        admissionMode: 'VETO_ONLY',
        usable: true,
        activeAdmitted: true,
        activeReason: null,
        convictionAdmitted: true,
        convictionReason: null,
        basketDroppedReason: 'UNPAIRED_HEDGE',
        signalMinute: droppedLeg!.signalMinute,
      },
      ...restLegs.map((leg, i) => ({
        id: `ev-rest-${i}`,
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
      })),
    ]

    const approvedLiveNet = BigInt(approvedLeg!.netPnlMicros) - 250_000n
    const paired = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: evaluations,
        liveLegs: [
          {
            entryId: 'live-approved-1',
            symbol: approvedLeg!.symbol,
            side: approvedLeg!.side,
            tag: approvedLeg!.tag,
            filledShares: Number(approvedLeg!.shares),
            entryVwapMicros: approvedLeg!.entryPriceMicros,
            exitVwapMicros: approvedLeg!.exitPriceMicros,
            netPnlMicros: approvedLiveNet.toString(),
            feesMicros: '0',
            signalMicros: approvedLeg!.signalPriceMicros,
            signalMinute: approvedLeg!.signalMinute,
          },
        ],
      }),
    )

    const approval = paired.v59ApprovalParity!
    expect(approval.pairedEvidenceStatus).toBe('MEASURED')
    expect(approval.sessionClassification).toBe('MEASURED_ACTIVE')
    expect(approval.vetoedCount).toBe(1)
    expect(approval.basketDroppedCount).toBe(1)
    expect(approval.approvedAndLiveFilledCount).toBe(1)
    expect(approval.approvedButLiveMissedCount).toBe(restLegs.length)

    const expectedIncremental =
      BigInt(approval.approvedTheoreticalNetPnlMicros) - BigInt(approval.evaluatedDeterministicNetPnlMicros)
    expect(BigInt(approval.pairedApprovalIncrementalNetPnlMicros)).toBe(expectedIncremental)
    expect(expectedIncremental).toBe(-(BigInt(vetoedLeg!.netPnlMicros) + BigInt(droppedLeg!.netPnlMicros)))
    expect(BigInt(approval.convictionVsActiveIncrementalNetPnlMicros)).toBe(
      BigInt(approval.convictionTheoreticalNetPnlMicros) - BigInt(approval.approvedTheoreticalNetPnlMicros),
    )
    const expectedRestNet = restLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros), 0n)
    expect(BigInt(approval.approvedExecutionShortfallMicros!)).toBe(
      BigInt(approval.approvedTheoreticalNetPnlMicros) - approvedLiveNet,
    )
    expect(BigInt(approval.approvedExecutionShortfallMicros!)).toBe(250_000n + expectedRestNet)

    // Path-dependent rolling re-entry: vetoing m=1 opening basket frees slot for rolling m=45 entry.
    const rollingBars = makeSyntheticBars(390)
    // Add slight drift after m=15 so rolling checkpoint at m=45 triggers a P2_MID candidate when flat.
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
    const allOpenVetoed: XenonV59JevEvaluationObservation[] = openingDet.theoreticalLegs.map((leg, i) => ({
      id: `open-veto-${i}`,
      decisionStatus: 'NO_TRADE',
      symbol: leg.symbol,
      side: leg.side,
      tag: leg.tag,
      admissionMode: 'VETO_ONLY',
      usable: true,
      activeAdmitted: false,
      activeReason: 'OPENING_VETO',
      convictionAdmitted: false,
      convictionReason: 'OPENING_VETO',
      basketDroppedReason: null,
      signalMinute: leg.signalMinute,
    }))
    // First discover which legs Sim 2 tries at m=45 when opening is vetoed.
    const withOpenVeto = Result.getOrThrow(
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
    expect(withOpenVeto.v59ApprovalParity!.sessionClassification).toBe('MEASURED_NO_TRADE_V59_BLOCKED')
    // Supplying a real rolling m=45 evaluation for a symbol not in openingDet must be consumed by Sim 2, not flagged unmatched.
    const rollingOnlyEval: XenonV59JevEvaluationObservation = {
      id: 'roll-45-qqq',
      decisionStatus: 'NO_TRADE',
      symbol: 'QQQ',
      side: 'LONG',
      tag: 'P2_MID_ETF',
      admissionMode: 'VETO_ONLY',
      usable: true,
      activeAdmitted: false,
      activeReason: 'ROLLING_VETO',
      convictionAdmitted: false,
      convictionReason: 'ROLLING_VETO',
      basketDroppedReason: null,
      signalMinute: 45,
    }
    const rollingWithEval = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: rollingBars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        rollingEntries: true,
        jevEvaluations: [...allOpenVetoed, rollingOnlyEval],
        liveLegs: [],
      }),
    )
    expect(rollingWithEval.v59ApprovalParity!.unmatchedJevEvaluationCount).toBe(0)
    expect(rollingWithEval.v59ApprovalParity!.pairedEvidenceStatus).toBe('MEASURED')
  })

  test('negative controls: always-approve, no-signal, all-vetoed, partial coverage, concentration, and time causality', () => {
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

    // 1. Always-approve control -> exactly $0 incremental value.
    const alwaysApprove = Result.getOrThrow(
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
    expect(alwaysApprove.v59ApprovalParity!.pairedApprovalIncrementalNetPnlMicros).toBe('0')
    expect(alwaysApprove.v59ApprovalParity!.v59GatedTrajectoryVsDeterministicNetPnlMicros).toBe('0')
    const alwaysApproveChallenger = Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(alwaysApprove))
    expect(alwaysApproveChallenger.status).toBe('MEASURED')
    expect(alwaysApproveChallenger.netPnlMicros).toBe(det.theoreticalNetPnlMicros)

    // 2. Clean no-signal date (all 17 symbols present, zero gaps, equity below minOrderNotionalUsd) -> CLEAN_NO_SIGNAL and NO_FILLS challenger.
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
    expect(noSignal.v59ApprovalParity!.pairedEvidenceStatus).toBe('NO_EVALUATED_CANDIDATES')
    expect(noSignal.v59ApprovalParity!.sessionClassification).toBe('CLEAN_NO_SIGNAL')
    expect(noSignal.v59ApprovalParity!.pairedApprovalIncrementalBps).toBeNull()
    const noSignalChallenger = Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(noSignal))
    expect(noSignalChallenger.status).toBe('NO_FILLS')
    expect(noSignalChallenger.netPnlMicros).toBe('0')

    // 3. All-vetoed no-trade date -> MEASURED_NO_TRADE_V59_BLOCKED & NO_FILLS challenger.
    const allVetoed = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: approveAllEvaluations(det, {
          activeAdmitted: false,
          activeReason: 'ALL_VETOED',
          decisionStatus: 'NO_TRADE',
        }),
        liveLegs: [],
      }),
    )
    expect(allVetoed.v59ApprovalParity!.sessionClassification).toBe('MEASURED_NO_TRADE_V59_BLOCKED')
    expect(BigInt(allVetoed.v59ApprovalParity!.pairedApprovalIncrementalNetPnlMicros)).toBe(
      -BigInt(det.theoreticalNetPnlMicros),
    )
    const allVetoedChallenger = Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(allVetoed))
    expect(allVetoedChallenger.status).toBe('NO_FILLS')
    expect(allVetoedChallenger.netPnlMicros).toBe('0')

    // 4. Partial coverage (unusable Jev, missing eval, unmatched eval, pre-filter block) -> fail closed.
    const unusable = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: approveAllEvaluations(det, { usable: false }),
        liveLegs: [],
      }),
    )
    expect(unusable.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(unusable.v59ApprovalParity!.pairedApprovalIncrementalBps).toBeNull()
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(unusable)).status).toBe('INCOMPLETE')

    const missingEval = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: [],
        liveLegs: [],
      }),
    )
    expect(missingEval.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(missingEval)).status).toBe('INCOMPLETE')

    const preFiltered = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: approveAllEvaluations(det).slice(1),
        liveSkips: [
          {
            symbol: det.theoreticalLegs[0]!.symbol,
            side: det.theoreticalLegs[0]!.side,
            tag: det.theoreticalLegs[0]!.tag,
            reason: 'SHORT_BID_DEPTH',
            signalMinute: det.theoreticalLegs[0]!.signalMinute,
          },
        ],
        liveLegs: [],
      }),
    )
    expect(preFiltered.v59ApprovalParity!.preFilterBlockedCount).toBe(1)
    expect(Result.getOrThrow(xenonV59ApprovedToShadowChallengerReceipt(preFiltered)).status).toBe('INCOMPLETE')

    const unmatchedEval = Result.getOrThrow(
      simulateXenonParityShadow({
        sessionDate: '2026-12-21',
        totalMinutes: 390,
        openingEquityMicros: '93005280000',
        priorHistory: history,
        minuteBarsBySymbol: bars,
        slippageBps: 2,
        protocolSchemaVersion: 'bayn.jev.protocol.v59',
        jevEvaluations: [
          ...approveAllEvaluations(det),
          {
            id: 'extra-unmatched',
            decisionStatus: 'NO_TRADE',
            symbol: 'COHR',
            side: 'SHORT',
            tag: 'F3_W1A_S',
            admissionMode: 'VETO_ONLY',
            usable: true,
            activeAdmitted: false,
            activeReason: 'JEV_VETO',
            convictionAdmitted: false,
            convictionReason: 'JEV_VETO',
            basketDroppedReason: null,
            signalMinute: 1,
          },
        ],
        liveLegs: [],
      }),
    )
    expect(unmatchedEval.v59ApprovalParity!.unmatchedJevEvaluationCount).toBe(1)
    expect(unmatchedEval.v59ApprovalParity!.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')

    // 5. Concentration negative control in summarizeXenonV59PairedEvidence.
    const makeConcentratedReceipt = (sessionDate: string): XenonParityShadowReceipt => ({
      ...det,
      sessionDate,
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
        {
          key: 'AAPL|LONG|F1_DIR_SEMI',
          symbol: 'AAPL',
          side: 'LONG',
          tag: 'F1_DIR_SEMI',
          signalMinute: 1,
          matchStatus: 'MISSED',
          skipReason: 'JEV_VETO',
          v59Disposition: 'VETOED',
          theoreticalNetPnlMicros: '200000000',
          liveNetPnlMicros: null,
          entrySlippageShortfallMicros: null,
          exitParityShortfallMicros: null,
        },
      ],
      v59ApprovalParity: {
        ...alwaysApprove.v59ApprovalParity!,
        pairedEvidenceStatus: 'MEASURED',
        sessionClassification: 'MEASURED_ACTIVE',
        pairedApprovalIncrementalNetPnlMicros: '300000000',
        pairedApprovalIncrementalBps: 32.256,
        evaluatedDeterministicNetPnlMicros: '-300000000',
        approvedTheoreticalNetPnlMicros: '0',
        vetoedTheoreticalNetPnlMicros: '-300000000',
      },
    })
    const concentratedSummary = Result.getOrThrow(
      summarizeXenonV59PairedEvidence(
        ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'].map(makeConcentratedReceipt),
        { minPairedSessions: 5 },
      ),
    )
    expect(concentratedSummary.concentration.topSymbol).toBe('NVDA')
    expect(BigInt(concentratedSummary.concentration.incrementalExcludingTopSymbolMicros!)).toBeLessThan(0n)
    expect(concentratedSummary.verdict).toBe('NEGATIVE_OR_ZERO_INCREMENTAL_EDGE')

    // 6. Time-causality perturbation: mutating all bars strictly after m=1 cannot change m=1 planned entries.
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
    const origM1 = det.theoreticalLegs
      .filter((leg) => leg.signalMinute === 1)
      .map((leg) => `${leg.symbol}|${leg.side}|${leg.tag}`)
      .sort()
    const pertM1 = perturbed.theoreticalLegs
      .filter((leg) => leg.signalMinute === 1)
      .map((leg) => `${leg.symbol}|${leg.side}|${leg.tag}`)
      .sort()
    expect(pertM1).toEqual(origM1)
  })
})
