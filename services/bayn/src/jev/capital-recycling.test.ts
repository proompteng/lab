import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  capitalRecyclingPolicyHash,
  computeCausalVolCalibratedStopBps,
  computeProtectiveStopPriceMicros,
  computeRoundTripRegulatoryFeesMicros,
  decodeJevCapitalRecyclingPolicy,
  defaultPositionReplacementPolicy,
  evaluatePositionReplacement,
  riskV6TwoWaveCapitalRecyclingPolicy,
  simulateMultiWaveCapitalRecyclingSession,
  v52MorningControlRecyclingPolicy,
  v52TwoWaveCapitalRecyclingPolicy,
  type MinuteBarMicros,
  type RecyclingSessionInput,
  type SymbolSessionInput,
} from './capital-recycling'
import { v52EquityPolicyHash } from './v47-equity-policy'

const USD = 1_000_000n

const makeBar = (
  openUsd: number,
  highUsd: number,
  lowUsd: number,
  closeUsd: number,
  volumeShares = 100_000n,
): MinuteBarMicros => ({
  openMicros: BigInt(Math.round(openUsd * 1_000_000)),
  highMicros: BigInt(Math.round(highUsd * 1_000_000)),
  lowMicros: BigInt(Math.round(lowUsd * 1_000_000)),
  closeMicros: BigInt(Math.round(closeUsd * 1_000_000)),
  volumeShares,
})

const buildLinearBars = (
  startMinute: number,
  endMinute: number,
  startPrice: number,
  endPrice: number,
  volumeShares = 100_000n,
): Map<number, MinuteBarMicros> => {
  const map = new Map<number, MinuteBarMicros>()
  const span = Math.max(1, endMinute - startMinute)
  for (let m = startMinute; m <= endMinute; m += 1) {
    const px = startPrice + ((endPrice - startPrice) * (m - startMinute)) / span
    map.set(m, makeBar(px, px * 1.001, px * 0.999, px, volumeShares))
  }
  return map
}

const makeSym = (
  symbol: string,
  prevClose: number,
  prevHigh: number,
  prevLow: number,
  iexBars: Map<number, MinuteBarMicros>,
  execBars: Map<number, MinuteBarMicros> = iexBars,
): SymbolSessionInput => ({
  symbol,
  prevDayCloseMicros: BigInt(Math.round(prevClose * 1_000_000)),
  prevDayHighMicros: BigInt(Math.round(prevHigh * 1_000_000)),
  prevDayLowMicros: BigInt(Math.round(prevLow * 1_000_000)),
  iexBars,
  executionBars: execBars,
})

describe('Jev capital recycling policy', () => {
  test('leaves active pinned v52 equity policy hash untouched', () => {
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
  })

  test('validates presets and yields deterministic canonical SHA-256 hashes', () => {
    const presets = [
      v52MorningControlRecyclingPolicy,
      v52TwoWaveCapitalRecyclingPolicy,
      riskV6TwoWaveCapitalRecyclingPolicy,
    ]
    const hashes = presets.map((preset) => {
      expect(Result.isSuccess(decodeJevCapitalRecyclingPolicy(preset))).toBe(true)
      const first = Result.getOrThrow(capitalRecyclingPolicyHash(preset))
      const second = Result.getOrThrow(capitalRecyclingPolicyHash(preset))
      expect(first).toMatch(/^[a-f0-9]{64}$/)
      expect(first).toBe(second)
      return first
    })
    expect(new Set(hashes).size).toBe(3)
  })

  test('fails closed on invalid wave schedules, stop bounds, and duplicate wave ids', () => {
    expect(
      Result.isFailure(
        decodeJevCapitalRecyclingPolicy({
          ...v52TwoWaveCapitalRecyclingPolicy,
          waves: [
            {
              ...v52TwoWaveCapitalRecyclingPolicy.waves[0],
              entryMinutes: [20, 20],
            },
          ],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeJevCapitalRecyclingPolicy({
          ...v52TwoWaveCapitalRecyclingPolicy,
          riskEnvelope: {
            ...v52TwoWaveCapitalRecyclingPolicy.riskEnvelope,
            minStopBps: 500,
            maxStopBps: 200,
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeJevCapitalRecyclingPolicy({
          ...v52TwoWaveCapitalRecyclingPolicy,
          waves: [v52TwoWaveCapitalRecyclingPolicy.waves[0], v52TwoWaveCapitalRecyclingPolicy.waves[0]],
        }),
      ),
    ).toBe(true)
  })

  test('computes causal vol-calibrated stops clamped to [150, 500] bps', () => {
    const env = v52TwoWaveCapitalRecyclingPolicy.riskEnvelope
    expect(computeCausalVolCalibratedStopBps(100_500_000n, 100_000_000n, 100_000_000n, env)).toBe(150)
    expect(computeCausalVolCalibratedStopBps(103_000_000n, 100_000_000n, 100_000_000n, env)).toBe(300)
    expect(computeCausalVolCalibratedStopBps(112_000_000n, 100_000_000n, 100_000_000n, env)).toBe(500)
    expect(computeProtectiveStopPriceMicros('LONG', 100_000_000n, 200)).toBe(98_000_000n)
    expect(computeProtectiveStopPriceMicros('SHORT', 100_000_000n, 200)).toBe(102_000_000n)
    expect(() => computeCausalVolCalibratedStopBps(103_000_000n, 100_000_000n, 0n, env)).toThrow(RangeError)
    expect(() => computeCausalVolCalibratedStopBps(103_000_000n, 0n, 100_000_000n, env)).toThrow(RangeError)
    expect(() => computeCausalVolCalibratedStopBps(99_000_000n, 100_000_000n, 100_000_000n, env)).toThrow(RangeError)
    const badSession: RecyclingSessionInput = {
      sessionDate: '2026-10-15',
      sessionLengthMinutes: 390,
      openingEquityMicros: 93_000n * USD,
      symbols: [makeSym('COHR', 100, 99, 101, buildLinearBars(0, 389, 102, 104))],
    }
    expect(() =>
      simulateMultiWaveCapitalRecyclingSession(v52TwoWaveCapitalRecyclingPolicy, badSession, {
        slippageBpsPerSide: 2,
      }),
    ).toThrow(RangeError)
  })

  test('caps TAF fee at $8.30 on large share counts', () => {
    const fees = computeRoundTripRegulatoryFeesMicros(100_000n, 10_000_000n)
    const cat = 5_300_000n // 100k shares * $0.0000265 * 2 sides = $5.30
    const taf = 8_300_000n // capped at $8.30
    const sec = 27_800_000n // $1,000,000 * 0.0000278 = $27.80
    expect(fees).toBe(cat + taf + sec)
  })

  test('enforces opportunity-cost position replacement gates deterministically', () => {
    const incumbents = [
      { symbol: 'NVDA', entryMinute: 10, unrealizedReturnBps: -40, remainingRewardBps: 10 },
      { symbol: 'AAPL', entryMinute: 10, unrealizedReturnBps: 25, remainingRewardBps: 30 },
    ]
    expect(
      evaluatePositionReplacement(
        defaultPositionReplacementPolicy,
        incumbents,
        { symbol: 'AMD', expectedRewardBps: 30 },
        20,
      ),
    ).toEqual({
      shouldReplace: true,
      evictSymbol: 'NVDA',
      reason: 'UPGRADE_ADMITTED',
      netEdgeMarginBps: 20,
    })
    expect(
      evaluatePositionReplacement(
        defaultPositionReplacementPolicy,
        incumbents,
        { symbol: 'AMD', expectedRewardBps: 20 },
        20,
      ),
    ).toMatchObject({ shouldReplace: false, reason: 'INSUFFICIENT_EDGE_MARGIN' })
    expect(
      evaluatePositionReplacement(
        defaultPositionReplacementPolicy,
        [{ symbol: 'NVDA', entryMinute: 18, unrealizedReturnBps: -40, remainingRewardBps: 10 }],
        { symbol: 'AMD', expectedRewardBps: 50 },
        20,
      ),
    ).toMatchObject({ shouldReplace: false, reason: 'NO_ELIGIBLE_INCUMBENT' })
    expect(
      evaluatePositionReplacement(
        defaultPositionReplacementPolicy,
        [{ symbol: 'AAPL', entryMinute: 10, unrealizedReturnBps: 10, remainingRewardBps: 5 }],
        { symbol: 'AMD', expectedRewardBps: 50 },
        20,
      ),
    ).toMatchObject({ shouldReplace: false, reason: 'NO_ELIGIBLE_INCUMBENT' })
  })

  test('reuses the same capital pool across Wave 1 and Wave 2 with peak gross bounded', () => {
    const barsA = buildLinearBars(0, 389, 102, 106)
    const barsB = buildLinearBars(0, 389, 98, 94)
    const session: RecyclingSessionInput = {
      sessionDate: '2026-10-15',
      sessionLengthMinutes: 390,
      openingEquityMicros: 93_000n * USD,
      symbols: [makeSym('COHR', 100, 103, 100, barsA), makeSym('AMD', 100, 103, 100, barsB)],
    }
    const result = simulateMultiWaveCapitalRecyclingSession(v52TwoWaveCapitalRecyclingPolicy, session, {
      slippageBpsPerSide: 2,
    })
    const w1Trades = result.trades.filter((t) => t.waveId === 'W1_MORNING_DRIFT')
    const w2Trades = result.trades.filter((t) => t.waveId === 'W2_POWER_HOUR_UNWIND')
    expect(w1Trades.length).toBeGreaterThan(0)
    expect(w2Trades.length).toBeGreaterThan(0)
    expect(Math.max(...w1Trades.map((t) => t.exitMinute))).toBeLessThan(Math.min(...w2Trades.map((t) => t.entryMinute)))
    expect(result.peakGrossNotionalMicros).toBeLessThanOrEqual((93_000n * USD * 15_000n) / 10_000n)
    expect(result.skippedWaves).toEqual([])
  })

  test('enforces risk-v6 absolute dollar ceilings ($180k gross, $100k net) even at $100k equity', () => {
    const upSymbols = ['COHR', 'AMD', 'TSLA'].map((sym) =>
      makeSym(sym, 100, 103, 100, buildLinearBars(0, 389, 103, 104, 1_000_000n)),
    )
    const downSymbols = ['MRVL', 'MU', 'META'].map((sym) =>
      makeSym(sym, 100, 103, 100, buildLinearBars(0, 389, 97, 96, 1_000_000n)),
    )
    const session: RecyclingSessionInput = {
      sessionDate: '2026-10-01',
      sessionLengthMinutes: 390,
      openingEquityMicros: 100_000n * USD,
      symbols: [...upSymbols, ...downSymbols],
    }
    const result = simulateMultiWaveCapitalRecyclingSession(riskV6TwoWaveCapitalRecyclingPolicy, session, {
      slippageBpsPerSide: 0,
    })
    expect(result.peakGrossNotionalMicros).toBeLessThanOrEqual(180_000n * USD)
    expect(result.peakGrossNotionalMicros).toBeGreaterThan(150_000n * USD)
    const w1Long = result.trades
      .filter((t) => t.waveId === 'W1_MORNING_DRIFT' && t.side === 'LONG')
      .reduce((acc, t) => acc + t.entryNotionalMicros, 0n)
    const w1Short = result.trades
      .filter((t) => t.waveId === 'W1_MORNING_DRIFT' && t.side === 'SHORT')
      .reduce((acc, t) => acc + t.entryNotionalMicros, 0n)
    const netAbs = w1Long >= w1Short ? w1Long - w1Short : w1Short - w1Long
    expect(netAbs).toBeLessThanOrEqual(100_000n * USD)
  })

  test('skips Wave 2 cleanly and flattens by 205 on early-close half-days (210m)', () => {
    const bars = buildLinearBars(0, 209, 102, 105)
    const session: RecyclingSessionInput = {
      sessionDate: '2026-11-27',
      sessionLengthMinutes: 210,
      openingEquityMicros: 93_000n * USD,
      symbols: [makeSym('COHR', 100, 103, 100, bars)],
    }
    const result = simulateMultiWaveCapitalRecyclingSession(v52TwoWaveCapitalRecyclingPolicy, session, {
      slippageBpsPerSide: 2,
    })
    expect(result.flatMinute).toBe(205)
    expect(result.skippedWaves).toContain('W2_POWER_HOUR_UNWIND')
    expect(result.trades.every((t) => t.exitMinute <= 205)).toBe(true)
  })

  test('fills gap-through stops at adverse open and enforces zero lookahead on future mutations', () => {
    const baseBars = buildLinearBars(0, 389, 102, 102)
    baseBars.set(14, makeBar(102, 102.1, 101.9, 102, 100n))
    const mutatedBars = buildLinearBars(0, 389, 102, 102)
    mutatedBars.set(14, makeBar(102, 102.1, 101.9, 102, 100n))
    // Mutate bar 15 (after signalMinute=14 for entry 15) volume dramatically
    mutatedBars.set(15, makeBar(102, 102.1, 101.9, 102, 1n))
    const baseExec = new Map(baseBars)
    const mutExec = new Map(mutatedBars)
    // Gap stop at minute 30 below stop (102 * 0.97 = 98.94 -> open 95)
    baseExec.set(30, makeBar(95, 95.5, 94.5, 95, 100_000n))
    mutExec.set(30, makeBar(95, 95.5, 94.5, 95, 100_000n))

    const policy = {
      ...v52MorningControlRecyclingPolicy,
      waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15] }],
    }
    const r1 = simulateMultiWaveCapitalRecyclingSession(
      policy,
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('COHR', 100, 103, 100, baseBars, baseExec)],
      },
      { slippageBpsPerSide: 2 },
    )
    const r2 = simulateMultiWaveCapitalRecyclingSession(
      policy,
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('COHR', 100, 103, 100, mutatedBars, mutExec)],
      },
      { slippageBpsPerSide: 2 },
    )
    expect(r1.trades[0]?.shares).toBe(25n)
    expect(r2.trades[0]?.shares).toBe(25n)
    expect(r1.trades[0]?.exitReason).toBe('STOP_GAP')
    expect(r1.trades[0]?.exitMinute).toBe(30)
    expect(r1.trades[0]?.exitPriceMicros).toBeLessThan(95_000_000n)
  })

  test('excludes pending delayed entries from mark-to-market drawdown halt checks', () => {
    const bars = buildLinearBars(0, 389, 102, 102)
    // Entry bar is 15 + 2 = 17, gapping dramatically to 130 so marking at bar 15/16 against 102 would halt falsely.
    bars.set(17, makeBar(130, 130.5, 129.5, 130, 100_000n))
    for (let m = 18; m <= 389; m += 1) bars.set(m, makeBar(130, 130.5, 129.5, 130, 100_000n))
    const policy = {
      ...v52MorningControlRecyclingPolicy,
      waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15] }],
    }
    const result = simulateMultiWaveCapitalRecyclingSession(
      policy,
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('COHR', 100, 103, 100, bars)],
      },
      { slippageBpsPerSide: 0, delayBars: 2 },
    )
    expect(result.halted).toBe(false)
    expect(result.trades[0]?.entryMinute).toBe(17)
  })

  test('enforces cluster limits across overlapping waves', () => {
    const bars = buildLinearBars(0, 389, 103, 103)
    const policy = {
      ...v52MorningControlRecyclingPolicy,
      waves: [
        { ...v52MorningControlRecyclingPolicy.waves[0]!, id: 'W1', entryMinutes: [15], holdMinutes: 60 },
        { ...v52MorningControlRecyclingPolicy.waves[0]!, id: 'W2', entryMinutes: [25], holdMinutes: 60 },
      ],
    }
    const result = simulateMultiWaveCapitalRecyclingSession(
      policy,
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: ['AMD', 'NVDA', 'MU'].map((s) => makeSym(s, 100, 103, 100, bars)),
      },
      { slippageBpsPerSide: 0 },
    )
    expect(new Set(result.trades.map((t) => t.symbol))).toEqual(new Set(['AMD', 'MU']))
    expect(result.trades.some((t) => t.symbol === 'NVDA')).toBe(false)
  })

  test('charges short-sale SEC fee on the entry sell leg and rejects missing flatMinute bars', () => {
    const bars = buildLinearBars(0, 389, 97, 97)
    // Short enters at 97, exits near 50 at EOD => sell leg is 97, not 50.
    for (let m = 200; m <= 389; m += 1) bars.set(m, makeBar(50, 50.5, 49.5, 50, 100_000n))
    const policy = {
      ...v52MorningControlRecyclingPolicy,
      waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15], holdMinutes: 250 }],
    }
    const result = simulateMultiWaveCapitalRecyclingSession(
      policy,
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('COHR', 100, 103, 100, bars)],
      },
      { slippageBpsPerSide: 0 },
    )
    const tr = result.trades[0]!
    expect(tr.side).toBe('SHORT')
    expect(tr.feesMicros).toBe(computeRoundTripRegulatoryFeesMicros(tr.shares, tr.entryPriceMicros))

    // Missing flatMinute bar throws explicitly instead of fabricating entry-price fill.
    const missingFlatBars = new Map(bars)
    missingFlatBars.delete(385)
    expect(() =>
      simulateMultiWaveCapitalRecyclingSession(
        {
          ...v52MorningControlRecyclingPolicy,
          waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [350], holdMinutes: 100 }],
        },
        {
          sessionDate: '2026-10-16',
          sessionLengthMinutes: 390,
          openingEquityMicros: 93_000n * USD,
          symbols: [makeSym('COHR', 100, 103, 100, missingFlatBars)],
        },
        { slippageBpsPerSide: 0 },
      ),
    ).toThrow('Missing liquidation close bar')
  })

  test('preserves last mark on missing minute bar, cancels delayed entries on halt, and shares participation cap', () => {
    // 1) Missing minute bar preserves prior $120 mark (no false drawdown halt back to $102 entry).
    const gapMarkBars = buildLinearBars(0, 389, 102, 102)
    for (let m = 20; m <= 389; m += 1) gapMarkBars.set(m, makeBar(120, 120.5, 119.5, 120, 100_000n))
    gapMarkBars.delete(50)
    const resMark = simulateMultiWaveCapitalRecyclingSession(
      {
        ...v52MorningControlRecyclingPolicy,
        waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15], holdMinutes: 120 }],
      },
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('COHR', 100, 103, 100, gapMarkBars)],
      },
      { slippageBpsPerSide: 0 },
    )
    expect(resMark.halted).toBe(false)

    // 2) Delayed entries pending when drawdown halt fires are cancelled and never execute.
    const haltBars = buildLinearBars(0, 389, 102, 102)
    for (let m = 26; m <= 389; m += 1) haltBars.set(m, makeBar(70, 70.5, 69.5, 70, 100_000n))
    const resHalt = simulateMultiWaveCapitalRecyclingSession(
      {
        ...v52MorningControlRecyclingPolicy,
        waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15, 20], holdMinutes: 120 }],
      },
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('COHR', 100, 103, 100, haltBars)],
      },
      { slippageBpsPerSide: 0, delayBars: 10 },
    )
    expect(resHalt.halted).toBe(true)
    expect(resHalt.trades.every((t) => t.entryMinute === 25)).toBe(true)

    // 3) Simultaneous waves at the same entry minute share the prior-bar participation cap.
    const sharedVolBars = buildLinearBars(0, 389, 102, 102, 100n)
    const resPart = simulateMultiWaveCapitalRecyclingSession(
      {
        ...v52MorningControlRecyclingPolicy,
        waves: [
          { ...v52MorningControlRecyclingPolicy.waves[0]!, id: 'W1', entryMinutes: [15], holdMinutes: 60 },
          { ...v52MorningControlRecyclingPolicy.waves[0]!, id: 'W2', entryMinutes: [15], holdMinutes: 60 },
        ],
      },
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('AAPL', 100, 103, 100, sharedVolBars)],
      },
      { slippageBpsPerSide: 0 },
    )
    const totalShares = resPart.trades.reduce((acc, t) => acc + t.shares, 0n)
    expect(totalShares).toBe(25n)

    // 4) Position stopped out on its entry bar still counts toward peakGrossNotionalMicros.
    const entryStopBars = buildLinearBars(0, 389, 102, 102, 100_000n)
    entryStopBars.set(15, makeBar(102, 102.5, 95, 96, 100_000n))
    const resEntryStop = simulateMultiWaveCapitalRecyclingSession(
      {
        ...v52MorningControlRecyclingPolicy,
        waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15], holdMinutes: 60 }],
      },
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [makeSym('COHR', 100, 103, 100, entryStopBars)],
      },
      { slippageBpsPerSide: 0 },
    )
    expect(resEntryStop.trades[0]?.exitMinute).toBe(15)
    expect(resEntryStop.peakGrossNotionalMicros).toBe(resEntryStop.trades[0]!.entryNotionalMicros)
  })

  test('restricts candidate admission to v52RecyclingStockSymbols and ignores ETFs', () => {
    const etfBars = buildLinearBars(0, 389, 110, 115, 100_000n)
    const stockBars = buildLinearBars(0, 389, 102, 104, 100_000n)
    const res = simulateMultiWaveCapitalRecyclingSession(
      {
        ...v52MorningControlRecyclingPolicy,
        waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15], holdMinutes: 60 }],
      },
      {
        sessionDate: '2026-10-16',
        sessionLengthMinutes: 390,
        openingEquityMicros: 93_000n * USD,
        symbols: [
          makeSym('QQQ', 100, 101, 99, etfBars),
          makeSym('SMH', 100, 99, 101, etfBars), // ETF with inverted range is ignored
          makeSym('IWM', 100, 101, 99, etfBars),
          makeSym('AAPL', 100, 103, 100, stockBars),
        ],
      },
      { slippageBpsPerSide: 0 },
    )
    expect(res.trades.map((t) => t.symbol)).toEqual(['AAPL'])
  })

  test('fails closed on missing scheduled time-exit bar unless CARRY_TO_NEXT_BAR is explicitly set', () => {
    const bars = buildLinearBars(0, 389, 102, 102, 100_000n)
    bars.delete(75)
    bars.set(76, makeBar(110, 110.1, 109.9, 110, 100_000n))
    const policy = {
      ...v52MorningControlRecyclingPolicy,
      waves: [{ ...v52MorningControlRecyclingPolicy.waves[0]!, entryMinutes: [15], holdMinutes: 60 }],
    }
    const session: RecyclingSessionInput = {
      sessionDate: '2026-10-16',
      sessionLengthMinutes: 390,
      openingEquityMicros: 93_000n * USD,
      symbols: [makeSym('AAPL', 100, 103, 100, bars)],
    }
    expect(() => simulateMultiWaveCapitalRecyclingSession(policy, session, { slippageBpsPerSide: 0 })).toThrow(
      RangeError,
    )
    const carried = simulateMultiWaveCapitalRecyclingSession(policy, session, {
      slippageBpsPerSide: 0,
      missingScheduledExitPolicy: 'CARRY_TO_NEXT_BAR',
    })
    expect(carried.trades[0]?.exitMinute).toBe(76)
  })
})
