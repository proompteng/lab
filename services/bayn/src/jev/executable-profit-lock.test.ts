import { describe, expect, test } from 'bun:test'

import { quantityScale } from '../quantity'
import {
  decodeXenonExecutableProfitLockPolicy,
  evaluateExecutableProfitLockQuoteTrace,
  isTightTwoSidedQuoteMicros,
  xenonExecutableProfitLockPolicy,
  xenonExecutableProfitLockPolicyHash,
  type ExecutableProfitLockQuote,
} from './executable-profit-lock'

const at = (seconds: number) => new Date(Date.parse('2026-12-28T15:30:00Z') + seconds * 1000).toISOString()

const quote = (
  seconds: number,
  priceMicros: number,
  oppositePriceMicros?: number,
  displayedShares = 300,
): ExecutableProfitLockQuote => ({
  tickAt: at(seconds),
  eventAt: at(seconds - 0.1),
  ingestedAt: at(seconds - 0.05),
  priceMicros: String(priceMicros),
  ...(oppositePriceMicros === undefined ? {} : { oppositePriceMicros: String(oppositePriceMicros) }),
  displayedShares,
})

const baseInput = (quotes: readonly ExecutableProfitLockQuote[], side: 'LONG' | 'SHORT' = 'LONG') => {
  const shares = 200n
  const entryPriceMicros = 140_000_000n
  const entryNotionalMicros = shares * entryPriceMicros
  return {
    symbol: 'NVDA',
    side,
    entryNotionalMicros,
    quantityAtoms: shares * quantityScale,
    entryCompletedAt: at(0),
    firstExitAt: at(9_000),
    actualGrossMicros: side === 'LONG' ? -20_000_000n : -20_000_000n,
    quotes,
  }
}

describe('xenonExecutableProfitLockPolicy', () => {
  test('policy defaults are frozen, non-authoritative, and hash-deterministic', () => {
    expect(Object.isFrozen(xenonExecutableProfitLockPolicy)).toBe(true)
    expect(xenonExecutableProfitLockPolicy.grantsLiveCapitalAuthority).toBe(false)
    expect(xenonExecutableProfitLockPolicy.preserveInitialStop).toBe(true)
    expect(xenonExecutableProfitLockPolicy.armBps).toBe(50)
    expect(xenonExecutableProfitLockPolicy.minimumHoldMinutes).toBe(75)
    expect(xenonExecutableProfitLockPolicy.givebackBpsOfPeak).toBe(5_000)
    expect(xenonExecutableProfitLockPolicy.maximumSpreadBps).toBe(15)
    expect(xenonExecutableProfitLockPolicy.minimumSustainedPeakSeconds).toBe(15)
    expect(xenonExecutableProfitLockPolicy.minimumMarketSeparationBps).toBe(10)
    expect(xenonExecutableProfitLockPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(decodeXenonExecutableProfitLockPolicy(xenonExecutableProfitLockPolicy)).toEqual(
      xenonExecutableProfitLockPolicy,
    )
  })

  test('isTightTwoSidedQuoteMicros enforces exact integer 15bp spread boundary', () => {
    // Mid = 100.00 -> 15bp = $0.15
    expect(isTightTwoSidedQuoteMicros(100_000_000n, 100_150_112n, 15)).toBe(true) // 14.9999bp
    expect(isTightTwoSidedQuoteMicros(99_925_000n, 100_075_000n, 15)).toBe(true) // exact 15.0000bp
    expect(isTightTwoSidedQuoteMicros(99_924_999n, 100_075_000n, 15)).toBe(false) // > 15bp
    expect(isTightTwoSidedQuoteMicros(137_000_000n, 138_210_000n, 15)).toBe(false) // Dec 23 NVDA 87.9bp stub
    expect(isTightTwoSidedQuoteMicros(100_000_000n, 99_990_000n, 15)).toBe(false) // crossed
    expect(isTightTwoSidedQuoteMicros(0n, 100_000_000n, 15)).toBe(false) // zero bid
  })
})

describe('evaluateExecutableProfitLockQuoteTrace', () => {
  test('ignores wide IEX stub quotes for both peak setting and resting stop triggers', () => {
    // Sustained +100bp move (141.40) spanning 18s -> armed at 75m with lock at 140.70 (+50bp).
    // Then Dec-23-style 87.9bp wide stub (bid 137.00 / ask 138.21) must NOT trigger stop.
    // Then a wide fake spike (bid 145.00 / ask 146.00 = 68.7bp) must NOT raise peak.
    const quotes: ExecutableProfitLockQuote[] = [
      quote(4_500, 141_400_000, 141_420_000),
      quote(4_506, 141_400_000, 141_420_000),
      quote(4_512, 141_400_000, 141_420_000),
      quote(4_518, 141_400_000, 141_420_000),
      quote(4_600, 137_000_000, 138_210_000), // 87.9bp stub — MUST BE IGNORED
      quote(4_606, 145_000_000, 146_000_000), // 68.7bp wide spike — MUST BE IGNORED
      quote(4_612, 141_300_000, 141_320_000),
    ]
    const result = evaluateExecutableProfitLockQuoteTrace(baseInput(quotes))
    expect(result).not.toBeNull()
    expect(result?.rejectedWideSpreadSamples).toBe(2)
    expect(result?.tightSamples).toBe(5)
    expect(result?.sustainedPeak?.priceMicros).toBe('141400000')
    expect(result?.armed?.stopPriceMicros).toBe('140700000')
    expect(result?.triggered).toBeNull()
  })

  test('single-tick spike does not set sustained peak; contiguous >=15s sustained floor does', () => {
    const spikeOnly: ExecutableProfitLockQuote[] = [
      quote(4_500, 140_200_000, 140_220_000),
      quote(4_506, 141_500_000, 141_520_000), // single-tick +107bp spike
      quote(4_512, 140_200_000, 140_220_000),
      quote(4_518, 140_200_000, 140_220_000),
    ]
    const rSpike = evaluateExecutableProfitLockQuoteTrace(baseInput(spikeOnly))
    expect(rSpike?.armed).toBeNull()
    expect(rSpike?.sustainedPeak?.grossMicros).toBe('40000000') // +$40 (+14.3bp)

    const gapBroken: ExecutableProfitLockQuote[] = [
      quote(4_500, 141_000_000, 141_020_000),
      quote(4_516, 141_000_000, 141_020_000), // 16s gap > 10s maxGap
    ]
    expect(evaluateExecutableProfitLockQuoteTrace(baseInput(gapBroken))?.sustainedPeak).toBeNull()
  })

  test('arms monotonically, enforces 10bp separation, avoids premature bottom-selling, and freezes on trigger', () => {
    // Peak +60bp (140.84) sustained at 4500..4518s, still at 140.84 -> lock = 140.42 (sep ~30bp >= 10bp).
    // Price rallies to +100bp (141.40) -> lock ratchets UP to 140.70.
    // Price gaps down through stop to 140.65 -> fills conservatively at 140.65 (not 140.70).
    // Appended future high (145.00) must NOT alter armed or triggered.
    const core: ExecutableProfitLockQuote[] = [
      quote(4_500, 140_840_000, 140_860_000),
      quote(4_506, 140_840_000, 140_860_000),
      quote(4_512, 140_840_000, 140_860_000),
      quote(4_518, 140_840_000, 140_860_000),
      quote(4_600, 141_400_000, 141_420_000),
      quote(4_606, 141_400_000, 141_420_000),
      quote(4_612, 141_400_000, 141_420_000),
      quote(4_618, 141_400_000, 141_420_000),
      quote(4_700, 140_650_000, 140_670_000, 150), // shallow (150 < 200) gap-through fill
    ]
    const before = evaluateExecutableProfitLockQuoteTrace(baseInput(core))
    const after = evaluateExecutableProfitLockQuoteTrace(
      baseInput([...core, quote(4_750, 145_000_000, 145_020_000), quote(4_756, 145_000_000, 145_020_000)]),
    )
    expect(before?.armed?.stopPriceMicros).toBe('140420000')
    expect(before?.finalStopPriceMicros).toBe('140700000')
    expect(before?.ratchetUpdateCount).toBe(2)
    expect(before?.triggered).toMatchObject({
      tickAt: at(4_700),
      stopPriceMicros: '140700000',
      observedPriceMicros: '140650000',
      fillPriceMicros: '140650000',
      displayedShares: 150,
      fullSizeConfirmed: false,
      grossMicros: '130000000', // (140.65 - 140.00) * 200 = $130
      deltaMicros: '150000000', // $130 - (-$20) = $150
    })
    // 2bp drag on exit value $28,130 = ceil(5.626) = $5.626000
    expect(before?.triggered?.deltaAfter2BpsMicros).toBe('144374000')
    expect(after).toEqual({ ...before!, samples: before!.samples + 2 })

    // Already retreated before 75m (peak +80bp at 40m, back to +30bp at 75m): separation < 10bp -> does NOT arm/sell!
    const retreated: ExecutableProfitLockQuote[] = [
      quote(2_400, 141_120_000, 141_140_000),
      quote(2_406, 141_120_000, 141_140_000),
      quote(2_412, 141_120_000, 141_140_000),
      quote(2_418, 141_120_000, 141_140_000),
      quote(4_500, 140_420_000, 140_440_000),
    ]
    expect(evaluateExecutableProfitLockQuoteTrace(baseInput(retreated))?.armed).toBeNull()
  })

  test('supports SHORT buy-to-cover profit lock with conservative UP tick rounding and adverse gap fill', () => {
    // SHORT 200 shares @ 140.00 -> sustained drop to 138.60 (+100bp) -> lock stop @ 139.30.
    // Gap up through stop to 139.35 -> fills conservatively at 139.35 (+$130 gross).
    const quotes: ExecutableProfitLockQuote[] = [
      quote(4_500, 138_600_000, 138_580_000),
      quote(4_506, 138_600_000, 138_580_000),
      quote(4_512, 138_600_000, 138_580_000),
      quote(4_518, 138_600_000, 138_580_000),
      quote(4_600, 139_350_000, 139_330_000),
    ]
    const result = evaluateExecutableProfitLockQuoteTrace(baseInput(quotes, 'SHORT'))
    expect(result?.armed?.stopPriceMicros).toBe('139300000')
    expect(result?.triggered).toMatchObject({
      stopPriceMicros: '139300000',
      fillPriceMicros: '139350000',
      grossMicros: '130000000',
      fullSizeConfirmed: true,
    })
  })

  test('excludes quotes missing oppositePriceMicros from peaks, arming, and triggers', () => {
    const missingOpp: ExecutableProfitLockQuote[] = [
      quote(4_500, 141_400_000),
      quote(4_506, 141_400_000),
      quote(4_512, 141_400_000),
      quote(4_518, 141_400_000),
      quote(4_600, 140_500_000),
    ]
    const result = evaluateExecutableProfitLockQuoteTrace(baseInput(missingOpp))
    expect(result).toMatchObject({
      samples: 5,
      tightSamples: 0,
      missingSpreadSamples: 5,
      rejectedWideSpreadSamples: 0,
      sustainedPeak: null,
      armed: null,
      finalStopPriceMicros: null,
      ratchetUpdateCount: 0,
      triggered: null,
    })
  })

  test('fails closed on crossed, non-monotonic, stale, or out-of-window quotes', () => {
    const valid = quote(4_500, 140_500_000, 140_520_000)
    for (const bad of [
      [valid, valid], // duplicate tick
      [quote(4_500, 140_550_000, 140_500_000)], // crossed LONG quote
      [quote(4_500, 140_500_000, 140_550_000)], // wide ok? no, let's test stale below
      [{ ...valid, eventAt: at(4_489) }], // > 10s stale
      [{ ...valid, ingestedAt: at(4_501) }], // ingested after tick
      [quote(9_000, 140_500_000, 140_520_000)], // at firstExitAt
      [{ ...valid, displayedShares: 0 }], // zero shares
    ]) {
      const res = evaluateExecutableProfitLockQuoteTrace(baseInput(bad))
      if (bad[0]?.priceMicros === '140500000' && bad[0]?.oppositePriceMicros === '140550000') {
        expect(res).not.toBeNull()
      } else {
        expect(res).toBeNull()
      }
    }
  })
})
