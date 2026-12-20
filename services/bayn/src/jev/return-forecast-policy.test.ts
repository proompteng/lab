import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { candidateJevProtocolV52Identity } from './protocol'
import {
  computeCausalRealizedVolatility,
  computeWholeShareTargetOrder,
  decodeJevReturnForecastPolicy,
  defaultSectorMatchedReturnForecastPolicy,
  defaultSectorMatchedReturnForecastPolicyHash,
  evaluateSectorMatchedReturnForecast,
  hashJevReturnForecastPolicy,
  resolveForecastExitMinute,
  scoreProposalAlignment,
  type JevReturnForecastSnapshot,
  type JevReturnForecastSymbolInput,
} from './return-forecast-policy'
import { v52EquityPolicyHash } from './v47-equity-policy'

const makeSymbolInput = (
  symbol: string,
  opts: {
    readonly prevGap?: number
    readonly prevOc?: number
    readonly multiDayRev?: number
    readonly openMove?: number
    readonly vol?: number
    readonly omitBarZero?: boolean
    readonly includeFutureBars?: boolean
    readonly extraBars?: readonly {
      readonly minute: number
      readonly open: number
      readonly close: number
      readonly volume: number
    }[]
  } = {},
): JevReturnForecastSymbolInput => {
  const prevGap = opts.prevGap ?? 0
  const prevOc = opts.prevOc ?? 0
  const multiDayRev = opts.multiDayRev ?? 0
  const openMove = opts.openMove ?? 0
  const vol = opts.vol ?? 0.002

  // Construct exact prior history of length 6 (indices 0..5, where index 5 is d-1, index 4 is d-2, index 0 is d-6)
  // multiDayRev = (close[4] - close[0]) / close[0]
  // prevGap = (open[5] - close[4]) / close[4]
  // prevOc = (close[5] - open[5]) / open[5]
  const c0 = 100
  const c4 = c0 * (1 + multiDayRev)
  const o5 = c4 * (1 + prevGap)
  const c5 = o5 * (1 + prevOc)

  const priorDayOpens = [100, 100, 100, 100, 100, o5]
  const priorDayCloses = [c0, 100, 100, 100, c4, c5]
  const priorDayReturnStddevs = Array.from({ length: 10 }, () => vol)

  const curOpen = 100
  const curClose = curOpen * (1 + openMove)
  const currentSessionBars = opts.extraBars
    ? [...opts.extraBars]
    : [
        ...(opts.omitBarZero ? [] : [{ minute: 0, open: curOpen, close: curOpen, volume: 10_000 }]),
        { minute: 5, open: curOpen, close: curClose, volume: 10_000 },
        ...(opts.includeFutureBars
          ? [
              { minute: 6, open: curClose * 1.5, close: curClose * 2.0, volume: 50_000 },
              { minute: 120, open: curClose * 0.2, close: curClose * 0.1, volume: 50_000 },
            ]
          : []),
      ]

  return {
    symbol,
    priorDayOpens,
    priorDayCloses,
    priorDayReturnStddevs,
    currentSessionBars,
  }
}

const makeSyntheticSnapshot = (includeFutureBars = false): JevReturnForecastSnapshot => ({
  sessionDate: '2026-12-10',
  sessionLengthMinutes: 390,
  symbols: [
    // SEMICONDUCTORS (4 symbols)
    makeSymbolInput('AMD', { prevGap: 0.01, prevOc: 0.02, multiDayRev: -0.02, openMove: -0.01, includeFutureBars }),
    makeSymbolInput('NVDA', { prevGap: -0.01, prevOc: -0.015, multiDayRev: 0.03, openMove: 0.012, includeFutureBars }),
    makeSymbolInput('AVGO', { prevGap: 0.002, prevOc: 0.003, multiDayRev: -0.001, openMove: 0.001, includeFutureBars }),
    makeSymbolInput('MU', { prevGap: -0.002, prevOc: -0.001, multiDayRev: 0.004, openMove: -0.002, includeFutureBars }),
    // MEGACAP_TECH (4 symbols)
    makeSymbolInput('AAPL', { prevGap: 0.008, prevOc: 0.01, multiDayRev: -0.015, openMove: -0.006, includeFutureBars }),
    makeSymbolInput('META', { prevGap: -0.012, prevOc: -0.01, multiDayRev: 0.02, openMove: 0.008, includeFutureBars }),
    makeSymbolInput('MSFT', { prevGap: 0.001, prevOc: 0.002, multiDayRev: -0.002, openMove: 0.002, includeFutureBars }),
    makeSymbolInput('AMZN', { prevGap: -0.001, prevOc: 0.0, multiDayRev: 0.001, openMove: -0.001, includeFutureBars }),
    // BROAD_INDEX (excluded from activeClusters)
    makeSymbolInput('QQQ', { prevGap: 0.01, prevOc: 0.01, multiDayRev: 0, openMove: 0, includeFutureBars }),
  ],
})

describe('Jev return forecast policy', () => {
  test('default preset validates and hashes deterministically', () => {
    const decoded = decodeJevReturnForecastPolicy(defaultSectorMatchedReturnForecastPolicy)
    expect(Result.isSuccess(decoded)).toBe(true)
    const hashed = hashJevReturnForecastPolicy(defaultSectorMatchedReturnForecastPolicy)
    expect(Result.isSuccess(hashed)).toBe(true)
    if (Result.isSuccess(hashed)) {
      expect(hashed.success).toBe(defaultSectorMatchedReturnForecastPolicyHash)
    }
  })

  test('fails closed on invalid policy parameters', () => {
    expect(
      Result.isFailure(
        decodeJevReturnForecastPolicy({
          ...defaultSectorMatchedReturnForecastPolicy,
          maxPerPositionWeightBps: 18_000,
          targetGrossWeightBps: 15_000,
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        decodeJevReturnForecastPolicy({
          ...defaultSectorMatchedReturnForecastPolicy,
          activeClusters: ['SEMICONDUCTORS', 'SEMICONDUCTORS'],
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        decodeJevReturnForecastPolicy({
          ...defaultSectorMatchedReturnForecastPolicy,
          activeClusters: [],
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        decodeJevReturnForecastPolicy({
          ...defaultSectorMatchedReturnForecastPolicy,
          entryDecisionMinute: 0,
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        decodeJevReturnForecastPolicy({
          ...defaultSectorMatchedReturnForecastPolicy,
          multiDayReversalEndLagDays: 1,
        }),
      ),
    ).toBe(true)
  })

  test('produces exact v52-compliant sector-matched 1L+1S pairs with deterministic hashes', () => {
    const snapshot = makeSyntheticSnapshot(false)
    const res1 = evaluateSectorMatchedReturnForecast(defaultSectorMatchedReturnForecastPolicy, snapshot)
    const res2 = evaluateSectorMatchedReturnForecast(defaultSectorMatchedReturnForecastPolicy, snapshot)

    expect(Result.isSuccess(res1)).toBe(true)
    expect(Result.isSuccess(res2)).toBe(true)
    if (!Result.isSuccess(res1) || !Result.isSuccess(res2)) return

    const decision = res1.success
    expect(decision.decisionHash).toBe(res2.success.decisionHash)
    expect(decision.policyHash).toBe(defaultSectorMatchedReturnForecastPolicyHash)
    expect(decision.entryDecisionMinute).toBe(5)
    expect(decision.entryFillMinute).toBe(6)
    expect(decision.exitMinute).toBe(385)
    expect(decision.excludedSymbols).toEqual(['QQQ'])

    expect(decision.legs.length).toBe(4)
    expect(decision.grossWeightBps).toBe(13_332)
    expect(decision.netWeightBps).toBe(0)

    const longWeightBps = decision.legs
      .filter((leg) => leg.side === 'LONG')
      .reduce((acc, leg) => acc + leg.weightBps, 0)
    const shortWeightBps = decision.legs
      .filter((leg) => leg.side === 'SHORT')
      .reduce((acc, leg) => acc + leg.weightBps, 0)
    // Exact 150% short-collateral cash fundability: long + 0.5 * short <= 100% equity
    expect(longWeightBps + Math.ceil((shortWeightBps * 5_000) / 10_000)).toBeLessThanOrEqual(10_000)

    const semiLegs = decision.legs.filter((leg) => leg.cluster === 'SEMICONDUCTORS')
    const megaLegs = decision.legs.filter((leg) => leg.cluster === 'MEGACAP_TECH')
    expect(semiLegs.length).toBe(2)
    expect(megaLegs.length).toBe(2)
    expect(semiLegs.find((leg) => leg.side === 'LONG')?.symbol).toBe('AMD')
    expect(semiLegs.find((leg) => leg.side === 'SHORT')?.symbol).toBe('NVDA')
    expect(megaLegs.find((leg) => leg.side === 'LONG')?.symbol).toBe('AAPL')
    expect(megaLegs.find((leg) => leg.side === 'SHORT')?.symbol).toBe('META')

    for (const leg of decision.legs) {
      expect(leg.weightBps).toBe(3_333)
      expect(leg.weightBps).toBeLessThanOrEqual(5_000)
    }

    // Score arithmetic sanity: within-cluster z-scores sum to ~0 per cluster
    const semiScores = decision.scores.filter((item) => item.cluster === 'SEMICONDUCTORS')
    const sumSemiGapZ = semiScores.reduce((acc, item) => acc + item.priorDayGapZ, 0)
    expect(Math.abs(sumSemiGapZ)).toBeLessThan(1e-6)
  })

  test('clips extreme z-scores and breaks ties deterministically by symbol ascending', () => {
    const snapshot: JevReturnForecastSnapshot = {
      sessionDate: '2026-12-10',
      sessionLengthMinutes: 390,
      symbols: [
        makeSymbolInput('AMD', { prevGap: 0.01, prevOc: 0.01, multiDayRev: 0, openMove: 0 }),
        makeSymbolInput('AVGO', { prevGap: 0.01, prevOc: 0.01, multiDayRev: 0, openMove: 0 }),
        makeSymbolInput('INTC', { prevGap: -0.01, prevOc: -0.01, multiDayRev: 0, openMove: 0 }),
        makeSymbolInput('NVDA', { prevGap: -0.01, prevOc: -0.01, multiDayRev: 0, openMove: 0 }),
      ],
    }
    const res = evaluateSectorMatchedReturnForecast(defaultSectorMatchedReturnForecastPolicy, snapshot)
    expect(Result.isSuccess(res)).toBe(true)
    if (!Result.isSuccess(res)) return

    expect(res.success.legs.find((leg) => leg.side === 'LONG')?.symbol).toBe('AMD')
    expect(res.success.legs.find((leg) => leg.side === 'SHORT')?.symbol).toBe('INTC')

    // Verify z-score clipping with 12 symbols where one is an extreme outlier
    const many = [
      makeSymbolInput('AMD', { prevGap: 10.0 }),
      ...['AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA', 'SMH', 'SNDK', 'WDC', 'LITE', 'CRDO'].map((sym) =>
        makeSymbolInput(sym, { prevGap: 0.0 }),
      ),
    ]
    const clipRes = evaluateSectorMatchedReturnForecast(defaultSectorMatchedReturnForecastPolicy, {
      sessionDate: '2026-12-10',
      sessionLengthMinutes: 390,
      symbols: many,
    })
    expect(Result.isSuccess(clipRes)).toBe(true)
    if (!Result.isSuccess(clipRes)) return
    const amdScore = clipRes.success.scores.find((s) => s.symbol === 'AMD')
    expect(amdScore?.priorDayGapZ).toBe(3)
  })

  test('is strictly causal: mutating bars with minute > entryDecisionMinute leaves decisionHash bit-identical', () => {
    const clean = evaluateSectorMatchedReturnForecast(
      defaultSectorMatchedReturnForecastPolicy,
      makeSyntheticSnapshot(false),
    )
    const perturbed = evaluateSectorMatchedReturnForecast(
      defaultSectorMatchedReturnForecastPolicy,
      makeSyntheticSnapshot(true),
    )
    expect(Result.isSuccess(clean)).toBe(true)
    expect(Result.isSuccess(perturbed)).toBe(true)
    if (!Result.isSuccess(clean) || !Result.isSuccess(perturbed)) return
    expect(perturbed.success.decisionHash).toBe(clean.success.decisionHash)
  })

  test('is sign-symmetric: negating all returns negates all scores and swaps LONG/SHORT legs', () => {
    const baseSnapshot: JevReturnForecastSnapshot = {
      sessionDate: '2026-12-10',
      sessionLengthMinutes: 390,
      symbols: [
        makeSymbolInput('AMD', { prevGap: 0.01, prevOc: 0.02, multiDayRev: -0.02, openMove: -0.01 }),
        makeSymbolInput('NVDA', { prevGap: -0.01, prevOc: -0.015, multiDayRev: 0.03, openMove: 0.012 }),
        makeSymbolInput('AVGO', { prevGap: 0.002, prevOc: 0.003, multiDayRev: -0.001, openMove: 0.001 }),
        makeSymbolInput('MU', { prevGap: -0.002, prevOc: -0.001, multiDayRev: 0.004, openMove: -0.002 }),
      ],
    }
    const negatedSnapshot: JevReturnForecastSnapshot = {
      sessionDate: '2026-12-10',
      sessionLengthMinutes: 390,
      symbols: [
        makeSymbolInput('AMD', { prevGap: -0.01, prevOc: -0.02, multiDayRev: 0.02, openMove: 0.01 }),
        makeSymbolInput('NVDA', { prevGap: 0.01, prevOc: 0.015, multiDayRev: -0.03, openMove: -0.012 }),
        makeSymbolInput('AVGO', { prevGap: -0.002, prevOc: -0.003, multiDayRev: 0.001, openMove: -0.001 }),
        makeSymbolInput('MU', { prevGap: 0.002, prevOc: 0.001, multiDayRev: -0.004, openMove: 0.002 }),
      ],
    }

    const r1 = evaluateSectorMatchedReturnForecast(defaultSectorMatchedReturnForecastPolicy, baseSnapshot)
    const r2 = evaluateSectorMatchedReturnForecast(defaultSectorMatchedReturnForecastPolicy, negatedSnapshot)
    expect(Result.isSuccess(r1)).toBe(true)
    expect(Result.isSuccess(r2)).toBe(true)
    if (!Result.isSuccess(r1) || !Result.isSuccess(r2)) return

    expect(r1.success.legs.find((l) => l.side === 'LONG')?.symbol).toBe(
      r2.success.legs.find((l) => l.side === 'SHORT')?.symbol,
    )
    expect(r1.success.legs.find((l) => l.side === 'SHORT')?.symbol).toBe(
      r2.success.legs.find((l) => l.side === 'LONG')?.symbol,
    )
  })

  test('excludes symbols with missing bar zero or short history and handles early-close days', () => {
    const snapshot: JevReturnForecastSnapshot = {
      sessionDate: '2026-11-27',
      sessionLengthMinutes: 210,
      symbols: [
        makeSymbolInput('AMD', { omitBarZero: true }),
        makeSymbolInput('NVDA', { prevGap: 0.01, prevOc: 0.01 }),
        makeSymbolInput('AVGO', { prevGap: -0.01, prevOc: -0.01 }),
        makeSymbolInput('MU', { prevGap: 0.0, prevOc: 0.0 }),
        {
          symbol: 'INTC',
          priorDayOpens: [100, 100],
          priorDayCloses: [100, 100],
          priorDayReturnStddevs: [0.002],
          currentSessionBars: [
            { minute: 0, open: 100, close: 100, volume: 1000 },
            { minute: 5, open: 100, close: 100, volume: 1000 },
          ],
        },
      ],
    }
    const res = evaluateSectorMatchedReturnForecast(defaultSectorMatchedReturnForecastPolicy, snapshot)
    expect(Result.isSuccess(res)).toBe(true)
    if (!Result.isSuccess(res)) return

    expect(res.success.excludedSymbols).toEqual(['AMD', 'INTC'])
    expect(res.success.exitMinute).toBe(205)
    expect(resolveForecastExitMinute(210, 5, 6)).toBe(205)
    expect(resolveForecastExitMinute(390, 0, 6)).toBe(389)
    expect(resolveForecastExitMinute(10, 5, 6)).toBe(6)
    expect(res.success.legs.length).toBe(2)
    expect(res.success.legs[0]?.weightBps).toBe(5_000) // capped at maxPerPositionWeightBps
    expect(res.success.grossWeightBps).toBe(10_000)
  })

  test('computes exact BigInt whole-share target sizing with participation cap', () => {
    // $93,000 * 0.375 = $34,875 / $100 = 348 shares; 25% of 10,000 = 2,500 shares -> 348
    expect(
      computeWholeShareTargetOrder({
        equityMicros: 93_000_000_000n,
        weightBps: 3_750,
        entryPriceMicros: 100_000_000n,
        entryBarVolumeShares: 10_000n,
        participationCapBps: 2_500,
      }),
    ).toBe(348n)

    // Volume-constrained: 25% of 400 = 100 shares < 348
    expect(
      computeWholeShareTargetOrder({
        equityMicros: 93_000_000_000n,
        weightBps: 3_750,
        entryPriceMicros: 100_000_000n,
        entryBarVolumeShares: 400n,
        participationCapBps: 2_500,
      }),
    ).toBe(100n)

    // Zero volume -> 0 shares
    expect(
      computeWholeShareTargetOrder({
        equityMicros: 93_000_000_000n,
        weightBps: 3_750,
        entryPriceMicros: 100_000_000n,
        entryBarVolumeShares: 0n,
        participationCapBps: 2_500,
      }),
    ).toBe(0n)
  })

  test('computes causal realized volatility floor and proposal alignment', () => {
    expect(computeCausalRealizedVolatility([], 10)).toBe(1e-4)
    expect(computeCausalRealizedVolatility([0, 0.00001], 10)).toBe(1e-4)
    expect(computeCausalRealizedVolatility([0.01, 0.002, 0.004], 2)).toBeCloseTo(0.003, 10)

    const res = evaluateSectorMatchedReturnForecast(
      defaultSectorMatchedReturnForecastPolicy,
      makeSyntheticSnapshot(false),
    )
    expect(Result.isSuccess(res)).toBe(true)
    if (!Result.isSuccess(res)) return

    const amdLong = scoreProposalAlignment(res.success, 'AMD', 'LONG')
    const amdShort = scoreProposalAlignment(res.success, 'AMD', 'SHORT')
    expect(amdLong).not.toBeNull()
    expect(amdLong).toBeGreaterThan(0)
    expect(amdShort).toBe(-(amdLong ?? 0))
    expect(scoreProposalAlignment(res.success, 'QQQ', 'LONG')).toBeNull()
  })

  test('preserves pinned active v52 protocol identity hashes unchanged', () => {
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(candidateJevProtocolV52Identity.schemaVersion).toBe('bayn.jev.protocol.v52')
    expect(candidateJevProtocolV52Identity.equityPolicyHash).toBe(v52EquityPolicyHash)
  })
})
