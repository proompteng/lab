import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'

import { strictParseOptions } from '../schemas'
import {
  CrossSymbolLeadLagRejectionReason,
  CrossSymbolLeadLagSide,
  CrossSymbolLeadLagSleeve,
  CrossSymbolMissingDataBehavior,
  CrossSymbolSessionLeadLagPolicySchema,
  MultiSymbolLeadLagOverlayPolicySchema,
  crossSymbolSessionLeadLagPolicyHash,
  defaultCrossSymbolSessionLeadLagPolicy,
  defaultMultiSymbolLeadLagOverlayPolicy,
  evaluateCrossSymbolSessionLeadLag,
  evaluateMultiSymbolLeadLagOverlay,
  multiSymbolLeadLagOverlayPolicyHash,
  type CrossSymbolCloseBar,
} from './cross-symbol-leadlag'
import { v52EquityPolicyHash } from './v47-equity-policy'

const decodeOverlayPolicy = Schema.decodeUnknownResult(MultiSymbolLeadLagOverlayPolicySchema, strictParseOptions)
const decodeSessionPolicy = Schema.decodeUnknownResult(CrossSymbolSessionLeadLagPolicySchema, strictParseOptions)

const barTimestamp = (minuteOffset: number): string => {
  const baseMs = Date.UTC(2026, 10, 10, 14, 30, 0, 0)
  return new Date(baseMs + minuteOffset * 60_000).toISOString()
}

const makeBars = (symbol: string, priceByMinute: ReadonlyMap<number, bigint>): readonly CrossSymbolCloseBar[] =>
  [...priceByMinute.entries()].map(([minute, micros]) => ({
    symbol,
    barStartAt: barTimestamp(minute),
    closePriceMicros: micros.toString(),
  }))

const makeFlatBars = (
  symbol: string,
  endMinute: number,
  baseMicros: bigint,
  overrides: ReadonlyMap<number, bigint> = new Map(),
): readonly CrossSymbolCloseBar[] => {
  const map = new Map<number, bigint>()
  for (let m = 0; m <= endMinute; m += 1) {
    map.set(m, overrides.get(m) ?? baseMicros)
  }
  return makeBars(symbol, map)
}

describe('cross-symbol lead-lag policy & overlay', () => {
  it('validates default policy schemas, produces deterministic hashes, and rejects invalid policies', () => {
    expect(Result.getOrThrow(decodeOverlayPolicy(defaultMultiSymbolLeadLagOverlayPolicy))).toEqual(
      defaultMultiSymbolLeadLagOverlayPolicy,
    )
    expect(Result.getOrThrow(decodeSessionPolicy(defaultCrossSymbolSessionLeadLagPolicy))).toEqual(
      defaultCrossSymbolSessionLeadLagPolicy,
    )

    const h1 = Result.getOrThrow(multiSymbolLeadLagOverlayPolicyHash())
    const h2 = Result.getOrThrow(multiSymbolLeadLagOverlayPolicyHash(defaultMultiSymbolLeadLagOverlayPolicy))
    expect(h1).toBe(h2)
    expect(h1).toMatch(/^[a-f0-9]{64}$/)

    const s1 = Result.getOrThrow(crossSymbolSessionLeadLagPolicyHash())
    const s2 = Result.getOrThrow(crossSymbolSessionLeadLagPolicyHash(defaultCrossSymbolSessionLeadLagPolicy))
    expect(s1).toBe(s2)
    expect(s1).toMatch(/^[a-f0-9]{64}$/)

    expect(
      Result.isFailure(
        decodeOverlayPolicy({
          ...defaultMultiSymbolLeadLagOverlayPolicy,
          sectorLeaderSymbol: 'IWM',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeOverlayPolicy({
          ...defaultMultiSymbolLeadLagOverlayPolicy,
          fastLookbackBars: 20,
          laggardLookbackBars: 15,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeSessionPolicy({
          ...defaultCrossSymbolSessionLeadLagPolicy,
          lateWindowStartMinute: 60,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeSessionPolicy({
          ...defaultCrossSymbolSessionLeadLagPolicy,
          openingMaxPositions: 8,
        }),
      ),
    ).toBe(true)
  })

  it('keeps active v52EquityPolicyHash strictly unchanged', () => {
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
  })

  describe('evaluateMultiSymbolLeadLagOverlay', () => {
    const buildScenario = (opts: {
      readonly iwmEnd?: bigint
      readonly smhEnd?: bigint
      readonly qqqStart30?: bigint
      readonly nvdaStart15?: bigint
      readonly nvdaEnd?: bigint
      readonly amdEnd?: bigint
      readonly avgoEnd?: bigint
      readonly futurePoison?: boolean
    }) => {
      const base = 100_000_000n
      const endM = 35
      // evaluatedAt = end of bar 35 (i.e. barStartAt(36))
      const bars: CrossSymbolCloseBar[] = [
        ...makeFlatBars('IWM', endM, base, new Map([[endM, opts.iwmEnd ?? base]])),
        ...makeFlatBars('SMH', endM, base, new Map([[endM, opts.smhEnd ?? base]])),
        ...makeFlatBars('QQQ', endM, base, new Map([[endM - 30, opts.qqqStart30 ?? base]])),
        ...makeFlatBars(
          'NVDA',
          endM,
          base,
          new Map([
            [endM - 15, opts.nvdaStart15 ?? base],
            [endM, opts.nvdaEnd ?? base],
          ]),
        ),
        ...makeFlatBars('AMD', endM, base, new Map([[endM, opts.amdEnd ?? base]])),
        ...makeFlatBars('AVGO', endM, base, new Map([[endM, opts.avgoEnd ?? base]])),
      ]
      if (opts.futurePoison === true) {
        // Bar 36 ends at barStartAt(37) > evaluatedAt, so it must be ignored completely.
        bars.push(
          { symbol: 'IWM', barStartAt: barTimestamp(36), closePriceMicros: '50000000' },
          { symbol: 'SMH', barStartAt: barTimestamp(36), closePriceMicros: '50000000' },
          { symbol: 'QQQ', barStartAt: barTimestamp(36), closePriceMicros: '200000000' },
        )
      }
      return {
        symbol: 'NVDA',
        side: CrossSymbolLeadLagSide.Long,
        evaluatedAt: barTimestamp(endM + 1),
        bars,
        clusterPeerSymbols: ['AMD', 'AVGO', 'NVDA'],
      }
    }

    it('admits aligned LONG and ignores future incomplete bars strictly after evaluatedAt', () => {
      const decision = evaluateMultiSymbolLeadLagOverlay(
        buildScenario({
          iwmEnd: 100_100_000n,
          smhEnd: 100_150_000n,
          futurePoison: true,
        }),
      )
      expect(decision.admitted).toBe(true)
      expect(decision.rejectionReasons).toEqual([])
      expect(decision.signedBroadRiskFastBpsTrunc).toBe('10')
      expect(decision.signedSectorFastBpsTrunc).toBe('15')
      expect(decision.signedLaggardGapBpsTrunc).toBe('0')
      expect(decision.signedExhaustionRunupBpsTrunc).toBe('0')
    })

    it('rejects dual 5m benchmark headwind but admits single-benchmark headwind', () => {
      const dual = evaluateMultiSymbolLeadLagOverlay(
        buildScenario({
          iwmEnd: 99_950_000n,
          smhEnd: 99_900_000n,
        }),
      )
      expect(dual.admitted).toBe(false)
      expect(dual.rejectionReasons).toContain(CrossSymbolLeadLagRejectionReason.DualFastHeadwind)

      const single = evaluateMultiSymbolLeadLagOverlay(
        buildScenario({
          iwmEnd: 99_950_000n,
          smhEnd: 100_050_000n,
        }),
      )
      expect(single.admitted).toBe(true)
    })

    it('rejects overextended chase relative to cluster peers (< -25 bps)', () => {
      const decision = evaluateMultiSymbolLeadLagOverlay(
        buildScenario({
          nvdaEnd: 100_400_000n, // +40 bps while peers are 0 bps -> gap = -40 bps
        }),
      )
      expect(decision.admitted).toBe(false)
      expect(decision.signedLaggardGapBpsTrunc).toBe('-40')
      expect(decision.rejectionReasons).toContain(CrossSymbolLeadLagRejectionReason.OverextendedChase)
    })

    it('rejects broad-index 30m exhaustion (> +40 bps) for LONG and symmetrically for SHORT', () => {
      const longEx = evaluateMultiSymbolLeadLagOverlay(
        buildScenario({
          qqqStart30: 99_500_000n, // QQQ rallied ~+50 bps into LONG entry
        }),
      )
      expect(longEx.admitted).toBe(false)
      expect(longEx.rejectionReasons).toContain(CrossSymbolLeadLagRejectionReason.ExhaustionRunup)

      const shortScenario = buildScenario({ qqqStart30: 100_500_000n })
      const shortEx = evaluateMultiSymbolLeadLagOverlay({
        ...shortScenario,
        side: CrossSymbolLeadLagSide.Short,
      })
      expect(shortEx.admitted).toBe(false)
      expect(shortEx.rejectionReasons).toContain(CrossSymbolLeadLagRejectionReason.ExhaustionRunup)
    })

    it('rejects fractional sub-bps dual headwind (-0.5 bp) and fractional exhaustion (+40.5 bp)', () => {
      // -0.5 bp on both IWM and SMH truncates to 0 bp if rounded early, so exact rational math must reject.
      const subBpsDual = evaluateMultiSymbolLeadLagOverlay(
        buildScenario({
          iwmEnd: 99_995_000n,
          smhEnd: 99_995_000n,
        }),
      )
      expect(subBpsDual.admitted).toBe(false)
      expect(subBpsDual.rejectionReasons).toContain(CrossSymbolLeadLagRejectionReason.DualFastHeadwind)
      expect(subBpsDual.signedBroadRiskFastBpsTrunc).toBe('0')

      // QQQ +40.5 bp (start = 100_000_000 / 1.00405 ~= 99_596_634) exceeds 40 bp threshold.
      const fracExhaustion = evaluateMultiSymbolLeadLagOverlay(
        buildScenario({
          qqqStart30: 99_596_634n,
        }),
      )
      expect(fracExhaustion.admitted).toBe(false)
      expect(fracExhaustion.rejectionReasons).toContain(CrossSymbolLeadLagRejectionReason.ExhaustionRunup)
      expect(fracExhaustion.signedExhaustionRunupBpsTrunc).toBe('40')
    })

    it('fails closed when a benchmark feed is stale relative to evaluatedAt', () => {
      const scenario = buildScenario({})
      // Drop IWM bars strictly after minute 30 so minute 30 is stale at evaluatedAt (barStartAt(36)).
      const staleBars = scenario.bars.filter((bar) => !(bar.symbol === 'IWM' && bar.barStartAt > barTimestamp(30)))
      const decision = evaluateMultiSymbolLeadLagOverlay({ ...scenario, bars: staleBars })
      expect(decision.admitted).toBe(false)
      expect(decision.signedBroadRiskFastBpsTrunc).toBeNull()
      expect(decision.rejectionReasons).toContain(CrossSymbolLeadLagRejectionReason.MissingBenchmarkData)
    })

    it('honors FAIL_CLOSED vs NEUTRAL_PASSTHROUGH when benchmark bars are missing', () => {
      const sparse = {
        symbol: 'NVDA',
        side: CrossSymbolLeadLagSide.Long,
        evaluatedAt: barTimestamp(40),
        bars: [],
        clusterPeerSymbols: ['AMD', 'NVDA'],
      }
      const closed = evaluateMultiSymbolLeadLagOverlay(sparse)
      expect(closed.admitted).toBe(false)
      expect(closed.rejectionReasons).toEqual([CrossSymbolLeadLagRejectionReason.MissingBenchmarkData])

      const neutral = evaluateMultiSymbolLeadLagOverlay(sparse, {
        ...defaultMultiSymbolLeadLagOverlayPolicy,
        missingDataBehavior: CrossSymbolMissingDataBehavior.NeutralPassthrough,
      })
      expect(neutral.admitted).toBe(true)
      expect(neutral.rejectionReasons).toEqual([])
    })
  })

  describe('evaluateCrossSymbolSessionLeadLag', () => {
    const buildSeries = (length: number, changes: Readonly<Record<string, Readonly<Record<number, string>>>>) => {
      const syms = ['IWM', 'SMH', 'QQQ', 'AMD', 'AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA']
      return syms.map((symbol) => {
        const closes: (string | null)[] = []
        const symChanges = changes[symbol] ?? {}
        for (let m = 0; m < length; m += 1) {
          closes.push(symChanges[m] ?? '100000000')
        }
        return { symbol, closesMicros: closes }
      })
    }

    it('fires Sleeve A LONG on IWM +20bp and selects exact 4 most-lagging semis deterministically', () => {
      const res = evaluateCrossSymbolSessionLeadLag({
        minuteIndex: 30,
        sessionLengthMinutes: 390,
        realizedDailyLossBps: 0,
        series: buildSeries(60, {
          IWM: { 30: '100250000' }, // +25 bps
          AMD: { 30: '100500000' }, // +50 bps (leader)
          AVGO: { 30: '100400000' }, // +40 bps
          COHR: { 30: '100300000' }, // +30 bps
          INTC: { 30: '99900000' }, // -10 bps (lag #1)
          MRVL: { 30: '100000000' }, // 0 bps (lag #2)
          MU: { 30: '100050000' }, // +5 bps (lag #3)
          NVDA: { 30: '100100000' }, // +10 bps (lag #4)
        }),
      })
      const proposals = Result.getOrThrow(res)
      expect(proposals.length).toBe(4)
      expect(proposals.every((p) => p.sleeve === CrossSymbolLeadLagSleeve.OpeningIwmLaggardCatchup)).toBe(true)
      expect(proposals.every((p) => p.side === CrossSymbolLeadLagSide.Long)).toBe(true)
      expect(proposals.map((p) => p.symbol)).toEqual(['INTC', 'MRVL', 'MU', 'NVDA'])
    })

    it('fires Sleeve A SHORT on IWM -20bp and selects exact 4 most-lagging semis (highest returns)', () => {
      const res = evaluateCrossSymbolSessionLeadLag({
        minuteIndex: 30,
        sessionLengthMinutes: 390,
        realizedDailyLossBps: 0,
        series: buildSeries(60, {
          IWM: { 30: '99750000' }, // -25 bps
          AMD: { 30: '99400000' }, // already dropped -60 bps
          AVGO: { 30: '99500000' }, // dropped -50 bps
          COHR: { 30: '99600000' }, // dropped -40 bps
          INTC: { 30: '100100000' }, // +10 bps (lag #1)
          MRVL: { 30: '100050000' }, // +5 bps (lag #2)
          MU: { 30: '100000000' }, // 0 bps (lag #3)
          NVDA: { 30: '99950000' }, // -5 bps (lag #4)
        }),
      })
      const proposals = Result.getOrThrow(res)
      expect(proposals.length).toBe(4)
      expect(proposals.every((p) => p.side === CrossSymbolLeadLagSide.Short)).toBe(true)
      expect(proposals.map((p) => p.symbol)).toEqual(['INTC', 'MRVL', 'MU', 'NVDA'])
    })

    it('fires Sleeve C counter-trend fade after minute 240 and disables on half-days', () => {
      const fullDay = Result.getOrThrow(
        evaluateCrossSymbolSessionLeadLag({
          minuteIndex: 250,
          sessionLengthMinutes: 390,
          realizedDailyLossBps: 0,
          series: buildSeries(390, { SMH: { 250: '100700000' } }), // +70 bps -> SHORT fade
        }),
      )
      expect(fullDay.length).toBe(4)
      expect(fullDay.every((p) => p.sleeve === CrossSymbolLeadLagSleeve.LateSmhOverextensionFade)).toBe(true)
      expect(fullDay.every((p) => p.side === CrossSymbolLeadLagSide.Short)).toBe(true)
      expect(fullDay.map((p) => p.symbol)).toEqual(['NVDA', 'AMD', 'MU', 'INTC'])

      const halfDay = Result.getOrThrow(
        evaluateCrossSymbolSessionLeadLag({
          minuteIndex: 250,
          sessionLengthMinutes: 255,
          realizedDailyLossBps: 0,
          series: buildSeries(255, { SMH: { 250: '100700000' } }),
        }),
      )
      expect(halfDay).toEqual([])
    })

    it('respects daily loss halt and strict causality perturbation', () => {
      const halted = Result.getOrThrow(
        evaluateCrossSymbolSessionLeadLag({
          minuteIndex: 30,
          sessionLengthMinutes: 390,
          realizedDailyLossBps: 500,
          series: buildSeries(60, { IWM: { 30: '100300000' } }),
        }),
      )
      expect(halted).toEqual([])

      const base = Result.getOrThrow(
        evaluateCrossSymbolSessionLeadLag({
          minuteIndex: 30,
          sessionLengthMinutes: 390,
          realizedDailyLossBps: 0,
          series: buildSeries(60, { IWM: { 30: '100300000' } }),
        }),
      )
      const poisoned = Result.getOrThrow(
        evaluateCrossSymbolSessionLeadLag({
          minuteIndex: 30,
          sessionLengthMinutes: 390,
          realizedDailyLossBps: 0,
          series: buildSeries(60, {
            IWM: { 30: '100300000', 31: '50000000', 45: '200000000' },
            NVDA: { 31: '10000000', 32: '300000000' },
          }),
        }),
      )
      expect(poisoned).toEqual(base)
    })
  })
})
