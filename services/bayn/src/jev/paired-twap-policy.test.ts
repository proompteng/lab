import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import {
  JevPairedTwapPolicySchema,
  calculatePairedTwapFeesMicros,
  cashCollateralPairedTwapPolicy,
  pairedTwapPolicyHash,
  simulatePairedTwapSession,
  v53PairedTwapPolicy,
  type PairedTwapBar,
} from './paired-twap-policy'
import { v53EquityPolicyHash } from './v47-equity-policy'

const MICROS = 1_000_000n
const EQ0 = 92_905_770_000n

const makeBar = (oUsd: number, hUsd: number, lUsd: number, cUsd: number, volume = 100_000): PairedTwapBar => ({
  openMicros: BigInt(Math.round(oUsd * 1_000_000)).toString(),
  highMicros: BigInt(Math.round(hUsd * 1_000_000)).toString(),
  lowMicros: BigInt(Math.round(lUsd * 1_000_000)).toString(),
  closeMicros: BigInt(Math.round(cUsd * 1_000_000)).toString(),
  volume: String(volume),
})

const buildFlatSeries = (price: number, volume = 100_000, minutes = 390): Map<number, PairedTwapBar> => {
  const map = new Map<number, PairedTwapBar>()
  for (let m = 0; m < minutes; m += 1) {
    map.set(m, makeBar(price, price, price, price, volume))
  }
  return map
}

const buildSyntheticUniverse = (minutes = 390) => {
  // 4 symbols spanning 2 clusters: NVDA, AMD (SEMICONDUCTORS), AAPL, MSFT (MEGACAP_TECH)
  const symbols = ['NVDA', 'AMD', 'AAPL', 'MSFT'] as const
  const priorClose = new Map<string, bigint>([
    ['NVDA', 100n * MICROS],
    ['AMD', 100n * MICROS],
    ['AAPL', 100n * MICROS],
    ['MSFT', 100n * MICROS],
  ])
  const bars = new Map<string, Map<number, PairedTwapBar>>()
  // At signal m=11: NVDA +5%, AMD +2%, AAPL -1%, MSFT -4% -> AM longs: NVDA, AMD; AM shorts: MSFT, AAPL
  // AM exit m=118..120: NVDA moves to 108, AMD to 103, MSFT drops to 94, AAPL drops to 97 (profit!)
  // At signal m=334: same ranking -> PM reversion longs: MSFT, AAPL; PM shorts: NVDA, AMD
  // PM exit m=383..385: MSFT rebounds to 96, AAPL to 99, NVDA eases to 106, AMD to 101 (profit!)
  const prices: Record<string, { amSig: number; amExit: number; pmSig: number; pmExit: number }> = {
    NVDA: { amSig: 105, amExit: 108, pmSig: 108, pmExit: 106 },
    AMD: { amSig: 102, amExit: 103, pmSig: 103, pmExit: 101 },
    AAPL: { amSig: 99, amExit: 97, pmSig: 97, pmExit: 99 },
    MSFT: { amSig: 96, amExit: 94, pmSig: 94, pmExit: 96 },
  }
  for (const sym of symbols) {
    const p = prices[sym]!
    const map = buildFlatSeries(p.amSig, 100_000, minutes)
    for (let m = 118; m < minutes; m += 1) {
      map.set(m, makeBar(p.amExit, p.amExit, p.amExit, p.amExit, 100_000))
    }
    for (let m = 334; m < Math.min(383, minutes); m += 1) {
      map.set(m, makeBar(p.pmSig, p.pmSig, p.pmSig, p.pmSig, 100_000))
    }
    for (let m = 383; m < minutes; m += 1) {
      map.set(m, makeBar(p.pmExit, p.pmExit, p.pmExit, p.pmExit, 100_000))
    }
    bars.set(sym, map)
  }
  return { symbols: [...symbols], priorClose, bars }
}

describe('paired-twap-policy', () => {
  test('validates schema invariants and preserves pinned v53 hash', () => {
    const h180 = Result.getOrThrow(pairedTwapPolicyHash(v53PairedTwapPolicy))
    const h133 = Result.getOrThrow(pairedTwapPolicyHash(cashCollateralPairedTwapPolicy))
    expect(h180).toHaveLength(64)
    expect(h133).toHaveLength(64)
    expect(h180).not.toBe(h133)
    expect(v53EquityPolicyHash).toHaveLength(64)

    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevPairedTwapPolicySchema)({
          ...v53PairedTwapPolicy,
          morningSleeve: { ...v53PairedTwapPolicy.morningSleeve, signalMinute: 12, entryStartMinute: 12 },
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevPairedTwapPolicySchema)({
          ...v53PairedTwapPolicy,
          afternoonSleeve: { ...v53PairedTwapPolicy.afternoonSleeve, entryStartMinute: 120 },
        }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevPairedTwapPolicySchema)({
          ...v53PairedTwapPolicy,
          maxGrossWeightBps: 5_000,
          maxPerPositionWeightBps: 8_000,
        }),
      ),
    ).toBe(true)
  })

  test('executes both sleeves cleanly on synthetic session with deterministic receipt hash', () => {
    const { symbols, priorClose, bars } = buildSyntheticUniverse(390)
    const r1 = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols,
        priorCloseBySymbolMicros: priorClose,
        triggerBarsBySymbol: bars,
        executionBarsBySymbol: bars,
        policy: v53PairedTwapPolicy,
      }),
    )
    const r2 = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols,
        priorCloseBySymbolMicros: priorClose,
        triggerBarsBySymbol: bars,
        executionBarsBySymbol: bars,
        policy: v53PairedTwapPolicy,
      }),
    )

    expect(r1.receipt.receiptHash).toBe(r2.receipt.receiptHash)
    expect(r1.receipt.tradeCount).toBe(8) // 2 pairs x 2 legs x 2 sleeves
    expect(r1.receipt.tafFeeMicros).toBe('0') // Q4 2026
    expect(BigInt(r1.receipt.netPnlMicros)).toBeGreaterThan(0n)
    expect(BigInt(r1.receipt.maxGrossMicros)).toBeLessThanOrEqual(180_000_000_000n)
    expect(BigInt(r1.receipt.maxNetMicros)).toBeLessThan(2_000_000_000n)
    expect(r1.receipt.policyHash).toBe(Result.getOrThrow(pairedTwapPolicyHash(v53PairedTwapPolicy)))
  })

  test('enforces strict causality on morning selection and entry fills', () => {
    const { symbols, priorClose, bars } = buildSyntheticUniverse(390)
    const mutatedBars = new Map<string, Map<number, PairedTwapBar>>()
    for (const [sym, map] of bars.entries()) {
      const m2 = new Map<number, PairedTwapBar>()
      for (const [m, bar] of map.entries()) {
        m2.set(m, m > 14 ? makeBar(500, 500, 500, 500, 999_999) : bar)
      }
      mutatedBars.set(sym, m2)
    }

    const base = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols,
        priorCloseBySymbolMicros: priorClose,
        triggerBarsBySymbol: bars,
        executionBarsBySymbol: bars,
      }),
    )
    const mut = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols,
        priorCloseBySymbolMicros: priorClose,
        triggerBarsBySymbol: mutatedBars,
        executionBarsBySymbol: mutatedBars,
      }),
    )

    const baseAm = base.trades
      .filter((t) => t.sleeve === 'MORNING_GAP_CONTINUATION')
      .map((t) => ({ sym: t.symbol, side: t.side, sh: t.shares, ep: t.entryPriceMicros }))
    const mutAm = mut.trades
      .filter((t) => t.sleeve === 'MORNING_GAP_CONTINUATION')
      .map((t) => ({ sym: t.symbol, side: t.side, sh: t.shares, ep: t.entryPriceMicros }))
    expect(mutAm).toEqual(baseAm)
  })

  test('balances paired slice notional when one leg hits prior-5m volume cap', () => {
    const { symbols, priorClose, bars } = buildSyntheticUniverse(390)
    // Cap NVDA volume to 100 shares -> 10% cap = 10 shares/slice = 30 shares total (~$3,150)
    const nvda = bars.get('NVDA')!
    for (let m = 0; m < 20; m += 1) {
      nvda.set(m, makeBar(105, 105, 105, 105, 100))
    }

    const res = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols,
        priorCloseBySymbolMicros: priorClose,
        triggerBarsBySymbol: bars,
        executionBarsBySymbol: bars,
      }),
    )
    const pair0 = res.trades.filter((t) => t.sleeve === 'MORNING_GAP_CONTINUATION' && t.pairIndex === 0)
    expect(pair0).toHaveLength(2)
    const longLeg = pair0.find((t) => t.side === 'LONG')!
    const shortLeg = pair0.find((t) => t.side === 'SHORT')!
    expect(BigInt(longLeg.shares)).toBe(30n)
    const longNot = BigInt(longLeg.shares) * BigInt(longLeg.entryPriceMicros)
    const shortNot = BigInt(shortLeg.shares) * BigInt(shortLeg.entryPriceMicros)
    const diff = longNot > shortNot ? longNot - shortNot : shortNot - longNot
    expect(diff).toBeLessThanOrEqual(3n * BigInt(shortLeg.entryPriceMicros))
  })

  test('triggers catastrophic leg stop and halts session at 3% drawdown', () => {
    const { symbols, priorClose, bars } = buildSyntheticUniverse(390)
    // Crash NVDA at m=25 by -6% (triggers 3% session halt before PM sleeve)
    const nvda = bars.get('NVDA')!
    nvda.set(25, makeBar(105, 105, 98, 98, 100_000))
    for (let m = 26; m < 130; m += 1) {
      nvda.set(m, makeBar(98, 98, 98, 98, 100_000))
    }

    const res = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols,
        priorCloseBySymbolMicros: priorClose,
        triggerBarsBySymbol: bars,
        executionBarsBySymbol: bars,
      }),
    )
    expect(res.receipt.halts).toBe(1)
    expect(res.trades.some((t) => t.exitReason === 'SESSION_HALT')).toBe(true)
    // PM sleeve must NOT open after morning session halt
    expect(res.trades.some((t) => t.sleeve === 'FINAL_HOUR_REVERSION')).toBe(false)
  })

  test('skips afternoon sleeve on shortened half-day sessions', () => {
    const { symbols, priorClose, bars } = buildSyntheticUniverse(210)
    const res = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-11-27',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 210,
        symbols,
        priorCloseBySymbolMicros: priorClose,
        triggerBarsBySymbol: bars,
        executionBarsBySymbol: bars,
      }),
    )
    expect(res.trades.some((t) => t.sleeve === 'MORNING_GAP_CONTINUATION')).toBe(true)
    expect(res.trades.some((t) => t.sleeve === 'FINAL_HOUR_REVERSION')).toBe(false)
  })

  test('applies effective-dated Q3/Q4/2027 TAF schedule and rejects unsupported dates', () => {
    const q3 = Result.getOrThrow(
      calculatePairedTwapFeesMicros({
        date: '2026-09-30',
        sellNotionalMicros: 50_000_000_000n,
        sellOrderShares: [1_000n],
        totalShares: 2_000n,
      }),
    )
    const q4 = Result.getOrThrow(
      calculatePairedTwapFeesMicros({
        date: '2026-10-01',
        sellNotionalMicros: 50_000_000_000n,
        sellOrderShares: [1_000n],
        totalShares: 2_000n,
      }),
    )
    const y2027 = Result.getOrThrow(
      calculatePairedTwapFeesMicros({
        date: '2027-01-04',
        sellNotionalMicros: 50_000_000_000n,
        sellOrderShares: [1_000n],
        totalShares: 2_000n,
      }),
    )
    expect(q3.tafMicros).toBe(200_000n) // 1000 * 195 = 195,000 -> ceiling to penny = $0.20
    expect(q4.tafMicros).toBe(0n)
    expect(y2027.tafMicros).toBe(200_000n)
    expect(q3.secMicros).toBe(q4.secMicros)
    expect(q3.catMicros).toBe(q4.catMicros)
    expect(q3.totalMicros - q4.totalMicros).toBe(200_000n)
    expect(y2027.totalMicros).toBe(q3.totalMicros)

    expect(
      Result.isFailure(
        calculatePairedTwapFeesMicros({
          date: '2026-06-30',
          sellNotionalMicros: 1_000_000n,
          sellOrderShares: [1n],
          totalShares: 2n,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        calculatePairedTwapFeesMicros({
          date: '2029-01-01',
          sellNotionalMicros: 1_000_000n,
          sellOrderShares: [1n],
          totalShares: 2n,
        }),
      ),
    ).toBe(true)
  })

  test('evaluates risk controls during entry slicing (m=12) and exit slicing (m=118)', () => {
    // Entry-slicing stop at minute 12: NVDA plunges to $90 during bar 12 -> stops at bar 13 open, 1 entry slice only.
    const uEntry = buildSyntheticUniverse(390)
    uEntry.bars.get('NVDA')!.set(12, makeBar(105, 105, 90, 90, 100_000))
    const rEntry = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols: uEntry.symbols,
        priorCloseBySymbolMicros: uEntry.priorClose,
        triggerBarsBySymbol: uEntry.bars,
        executionBarsBySymbol: uEntry.bars,
      }),
    )
    expect(rEntry.receipt.legStops + rEntry.receipt.halts).toBeGreaterThanOrEqual(1)
    const nvdaEntry = rEntry.trades.find((t) => t.sleeve === 'MORNING_GAP_CONTINUATION' && t.symbol === 'NVDA')!
    expect(nvdaEntry.sliceCount).toBe(1)
    expect(nvdaEntry.exitMinute).toBe(13)

    // Exit-slicing stop at minute 118: NVDA plunges to $90 during bar 118 -> exits remaining shares at bar 119 open.
    const uExit = buildSyntheticUniverse(390)
    uExit.bars.get('NVDA')!.set(118, makeBar(108, 108, 90, 90, 100_000))
    const rExit = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols: uExit.symbols,
        priorCloseBySymbolMicros: uExit.priorClose,
        triggerBarsBySymbol: uExit.bars,
        executionBarsBySymbol: uExit.bars,
      }),
    )
    expect(rExit.receipt.legStops + rExit.receipt.halts).toBeGreaterThanOrEqual(1)
    const nvdaExit = rExit.trades.find((t) => t.sleeve === 'MORNING_GAP_CONTINUATION' && t.symbol === 'NVDA')!
    expect(nvdaExit.exitMinute).toBe(119)
    expect(nvdaExit.exitReason).not.toBe('TWAP_EXIT')
  })

  test('session drawdown halt at minute m does not depend on minute m+1 open price', () => {
    const runWithNextOpen = (nextOpen: number) => {
      const u = buildSyntheticUniverse(390)
      const nvda = u.bars.get('NVDA')!
      // At minute 25 close, NVDA drops to $98 -> synchronized m=25 equity drops >= 3% -> SESSION_HALT at m=25
      // queued for m=26 open, regardless of what m=26 open is ($98 vs $105).
      nvda.set(25, makeBar(105, 105, 98, 98, 100_000))
      nvda.set(26, makeBar(nextOpen, nextOpen, nextOpen, nextOpen, 100_000))
      return Result.getOrThrow(
        simulatePairedTwapSession({
          date: '2026-10-15',
          openingEquityMicros: EQ0,
          sessionLengthMinutes: 390,
          symbols: u.symbols,
          priorCloseBySymbolMicros: u.priorClose,
          triggerBarsBySymbol: u.bars,
          executionBarsBySymbol: u.bars,
        }),
      )
    }

    const rLow = runWithNextOpen(98)
    const rHigh = runWithNextOpen(105)
    expect(rLow.receipt.halts).toBe(1)
    expect(rHigh.receipt.halts).toBe(1)
    expect(rLow.trades.some((t) => t.sleeve === 'FINAL_HOUR_REVERSION')).toBe(false)
    expect(rHigh.trades.some((t) => t.sleeve === 'FINAL_HOUR_REVERSION')).toBe(false)
    // Both AMD and NVDA exit synchronously at minute 26 open.
    expect(rLow.trades.every((t) => t.exitMinute === 26)).toBe(true)
    expect(rHigh.trades.every((t) => t.exitMinute === 26)).toBe(true)
  })

  test('fails closed instead of backdating exit when execution bars are truncated', () => {
    const u = buildSyntheticUniverse(390)
    for (const [sym, map] of u.bars.entries()) {
      for (const m of map.keys()) {
        if (m > 12) map.delete(m)
      }
      u.bars.set(sym, map)
    }
    const res = simulatePairedTwapSession({
      date: '2026-10-15',
      openingEquityMicros: EQ0,
      sessionLengthMinutes: 390,
      symbols: u.symbols,
      priorCloseBySymbolMicros: u.priorClose,
      triggerBarsBySymbol: u.bars,
      executionBarsBySymbol: u.bars,
    })
    expect(Result.isFailure(res)).toBe(true)
  })

  test('continues liquidating short leg after long leg reaches zero on small entry', () => {
    const u = buildSyntheticUniverse(390)
    // At m=12: prior5m avg vol NVDA=10 -> capShL=1 ($105.021), MSFT=30 -> capShS=3 ($149.97).
    // With openingEquityMicros=$800, sliceTarget ~$240 -> pairedNotional=$105.021 -> slL=1, slS=2.
    // At m=13..14: prior5m avg vol NVDA<=8 -> capShL=0, so only slice 12 fills (1 long, 2 short).
    // At m=118 (remSlices=3): exits 1 long (remL=0) and 1 short (remS=1); at m=119 exits final short share.
    // Keep MSFT at $50 (not $94 at m=15!) so the pair does not hit the 3% session halt at m=15.
    for (let m = 0; m < 118; m += 1) {
      u.bars.get('NVDA')!.set(m, makeBar(105, 105, 105, 105, m <= 11 ? 10 : 0))
      u.bars.get('MSFT')!.set(m, makeBar(50, 50, 50, 50, m <= 11 ? 30 : 0))
      u.bars.get('AMD')!.set(m, makeBar(102, 102, 102, 102, 100))
      u.bars.get('AAPL')!.set(m, makeBar(99, 99, 99, 99, 100))
    }
    for (let m = 118; m < 390; m += 1) {
      u.bars.get('MSFT')!.set(m, makeBar(50, 50, 50, 50, 100))
    }
    u.priorClose.set('MSFT', 55n * MICROS)
    const res = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: 800n * MICROS,
        sessionLengthMinutes: 390,
        symbols: u.symbols,
        priorCloseBySymbolMicros: u.priorClose,
        triggerBarsBySymbol: u.bars,
        executionBarsBySymbol: u.bars,
        policy: {
          ...v53PairedTwapPolicy,
          pairsPerSide: 1,
          sliceCount: 3,
          afternoonSleeve: { ...v53PairedTwapPolicy.afternoonSleeve, enabled: false },
        },
      }),
    )
    const pair0 = res.trades.filter((t) => t.pairIndex === 0)
    expect(pair0).toHaveLength(2)
    expect(pair0.find((t) => t.side === 'LONG')!.shares).toBe('1')
    expect(pair0.find((t) => t.side === 'SHORT')!.shares).toBe('2')
    expect(pair0.find((t) => t.side === 'LONG')!.exitMinute).toBe(119)
    expect(pair0.find((t) => t.side === 'SHORT')!.exitMinute).toBe(119)
    // At m=118 after closing the sole long share, 1 short share ($49.99) remains open -> maxNetMicros >= $49.99.
    expect(BigInt(res.receipt.maxNetMicros)).toBeGreaterThanOrEqual(49_990_000n)
  })

  test('records first executed slice minute as entryMinute when initial slice cannot fill', () => {
    const u = buildSyntheticUniverse(390)
    // Volume=1 share before minute 12 -> prior-5m 10% cap = 0 at m=12; normal volume at m=12 -> positive cap at m=13.
    for (const sym of u.symbols) {
      const map = u.bars.get(sym)!
      for (let m = 0; m < 12; m += 1) {
        const b = map.get(m)!
        map.set(m, { ...b, volume: '1' })
      }
    }
    const res = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-10-15',
        openingEquityMicros: EQ0,
        sessionLengthMinutes: 390,
        symbols: u.symbols,
        priorCloseBySymbolMicros: u.priorClose,
        triggerBarsBySymbol: u.bars,
        executionBarsBySymbol: u.bars,
        policy: {
          ...v53PairedTwapPolicy,
          afternoonSleeve: { ...v53PairedTwapPolicy.afternoonSleeve, enabled: false },
        },
      }),
    )
    expect(res.trades.length).toBeGreaterThan(0)
    expect(res.trades.every((t) => t.entryMinute === 13 && t.sliceCount === 2)).toBe(true)
  })

  test('fails closed on incomplete risk mark for an open pair', () => {
    const u = buildSyntheticUniverse(390)
    u.bars.get('MSFT')!.delete(21)
    const res = simulatePairedTwapSession({
      date: '2026-10-15',
      openingEquityMicros: EQ0,
      sessionLengthMinutes: 390,
      symbols: u.symbols,
      priorCloseBySymbolMicros: u.priorClose,
      triggerBarsBySymbol: u.bars,
      executionBarsBySymbol: u.bars,
    })
    expect(Result.isFailure(res)).toBe(true)
  })

  test('records short-sale TAF order cap per entry slice, not per exit order', () => {
    const u = buildSyntheticUniverse(390)
    // Crash NVDA at m=20 so the 3 entry slices all exit in ONE stop order.
    u.bars.get('NVDA')!.set(20, makeBar(105, 105, 90, 90, 100_000))
    const q3 = Result.getOrThrow(
      simulatePairedTwapSession({
        date: '2026-09-30',
        openingEquityMicros: 50_000_000_000_000n, // $50M scaled so single-name hits cap
        sessionLengthMinutes: 390,
        symbols: u.symbols,
        priorCloseBySymbolMicros: u.priorClose,
        triggerBarsBySymbol: u.bars,
        executionBarsBySymbol: u.bars,
        policy: {
          ...v53PairedTwapPolicy,
          maxAbsoluteGrossMicros: '20000000000000',
          maxAbsoluteSingleMicros: '15000000000000',
          prior5mVolCapBps: 10_000,
          afternoonSleeve: { ...v53PairedTwapPolicy.afternoonSleeve, enabled: false },
        },
      }),
    )
    // Direct unit check on calculatePairedTwapFeesMicros: 3 short entry orders of 53,333 sh ($9.79 cap each = $29.37)
    // + 1 long exit order of 159,999 sh ($9.79 cap) = $39.16 (NOT $19.58!).
    const feeCheck = Result.getOrThrow(
      calculatePairedTwapFeesMicros({
        date: '2026-09-30',
        sellNotionalMicros: 10_000_000_000_000n,
        sellOrderShares: [53_333n, 53_333n, 53_333n, 159_999n],
        totalShares: 319_998n,
      }),
    )
    expect(feeCheck.tafMicros).toBe(39_160_000n)
    expect(BigInt(q3.receipt.tafFeeMicros)).toBeGreaterThan(19_580_000n)
  })
})
