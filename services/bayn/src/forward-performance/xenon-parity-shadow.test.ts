import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import {
  defaultXenonParitySymbols,
  simulateXenonParityShadow,
  compareXenonSchedules,
  xenonParityToShadowChallengerReceipt,
  type XenonMinuteBar,
} from './xenon-parity-shadow'

const makeFlatHistory = () => {
  const days = 20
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
