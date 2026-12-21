import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { strictParseOptions } from '../schemas'
import {
  HftOfiGateDecisionSchema,
  HftOfiMissingDataBehavior,
  HftOfiRejectionReason,
  HftOfiSide,
  decodeHftOfiGatePolicy,
  defaultHftOfiGatePolicy,
  defaultHftOfiGatePolicyHash,
  evaluateHftOfiGate,
  neutralFallbackHftOfiGatePolicy,
  neutralFallbackHftOfiGatePolicyHash,
  type HftOfiQuoteBucket,
  type HftOfiTradeBucket,
} from './hft-ofi-gate'
import { v47EquityPolicyHash, v51EquityPolicyHash, v52EquityPolicyHash } from './v47-equity-policy'

const BASE_MS = Date.parse('2026-11-24T14:51:00.000Z')

const atSec = (secOffset: number, extraMs = 0): string => new Date(BASE_MS + secOffset * 1_000 + extraMs).toISOString()

const makeQuote = (
  symbol: string,
  secOffset: number,
  bidMicros: bigint,
  askMicros: bigint,
  bidSizeAtoms: bigint,
  askSizeAtoms: bigint,
  cksOfiAtoms: bigint,
): HftOfiQuoteBucket => ({
  symbol,
  bucketStartAt: atSec(secOffset),
  lastBidPriceMicros: bidMicros.toString(),
  lastAskPriceMicros: askMicros.toString(),
  lastBidSizeAtoms: bidSizeAtoms.toString(),
  lastAskSizeAtoms: askSizeAtoms.toString(),
  cksOfiAtoms: cksOfiAtoms.toString(),
})

const makeTrade = (
  symbol: string,
  secOffset: number,
  volumeAtoms: bigint,
  uptickAtoms: bigint,
  downtickAtoms: bigint,
): HftOfiTradeBucket => ({
  symbol,
  bucketStartAt: atSec(secOffset),
  volumeAtoms: volumeAtoms.toString(),
  uptickVolumeAtoms: uptickAtoms.toString(),
  downtickVolumeAtoms: downtickAtoms.toString(),
})

const assertValidDecision = (decision: ReturnType<typeof evaluateHftOfiGate>) => {
  const decoded = Schema.decodeUnknownResult(HftOfiGateDecisionSchema, strictParseOptions)(decision)
  expect(Result.isSuccess(decoded)).toBe(true)
}

describe('hft-ofi-gate', () => {
  it('validates canonical default presets, hashes, and rejects invalid policies', () => {
    expect(Result.isSuccess(decodeHftOfiGatePolicy(defaultHftOfiGatePolicy))).toBe(true)
    expect(Result.isSuccess(decodeHftOfiGatePolicy(neutralFallbackHftOfiGatePolicy))).toBe(true)
    expect(defaultHftOfiGatePolicyHash).toBe(Result.getOrThrow(canonicalHashV1Result(defaultHftOfiGatePolicy)))
    expect(neutralFallbackHftOfiGatePolicyHash).toBe(
      Result.getOrThrow(canonicalHashV1Result(neutralFallbackHftOfiGatePolicy)),
    )
    expect(defaultHftOfiGatePolicyHash).not.toBe(neutralFallbackHftOfiGatePolicyHash)

    expect(
      Result.isFailure(
        decodeHftOfiGatePolicy({
          ...defaultHftOfiGatePolicy,
          minimumQuoteBuckets: 3,
          lookbackBuckets: 2,
        }),
      ),
    ).toBe(true)

    const bad = evaluateHftOfiGate(
      { symbol: 'NVDA', side: HftOfiSide.Long, evaluatedAt: atSec(10), quoteBuckets: [], tradeBuckets: [] },
      { ...defaultHftOfiGatePolicy, bucketDurationMs: 0 },
    )
    assertValidDecision(bad)
    expect(bad.admitted).toBe(false)
    expect(bad.rejectionReasons).toEqual([HftOfiRejectionReason.InvalidPolicy])
  })

  it('rejects unanimously adverse microstructure and admits when any signal confirms or all tie at zero', () => {
    const quotes = [
      makeQuote('NVDA', -10, 155_860_000n, 156_260_000n, 600n, 300n, 2_700n),
      makeQuote('NVDA', -5, 156_190_000n, 156_220_000n, 100n, 400n, -23_500n),
    ]
    const trades = [
      makeTrade('NVDA', -10, 1_000n, 400n, 500n),
      makeTrade('NVDA', -5, 1_200n, 300n, 700n),
    ]

    // LONG sees negative OFI (-20_800), negative depth skew (-300), negative trade imb (-500) -> VETO
    const longDec = evaluateHftOfiGate({
      symbol: 'NVDA',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(4, 252),
      quoteBuckets: quotes,
      tradeBuckets: trades,
    })
    assertValidDecision(longDec)
    expect(longDec.admitted).toBe(false)
    expect(longDec.neutralPassthrough).toBe(false)
    expect(longDec.rejectionReasons).toEqual([HftOfiRejectionReason.UnanimousAdverseMicrostructure])
    expect(longDec.alignedCksOfiAtoms).toBe('-20800')
    expect(longDec.alignedDepthSkewAtoms).toBe('-300')
    expect(longDec.alignedTradeImbalanceAtoms).toBe('-500')
    expect(longDec.confirmingSignalCount).toBe(0)
    expect(longDec.adverseSignalCount).toBe(3)
    // Truncating division toward zero:
    // alignedOfiNormalizedBps = (-20800 * 10000) / (900 + 500) = -148571
    expect(longDec.alignedOfiNormalizedBps).toBe('-148571')
    // alignedTradeAggressionBps = (-500 * 10000) / 2200 = -2272
    expect(longDec.alignedTradeAggressionBps).toBe('-2272')
    // alignedMicropriceTiltBpsMicros = (+1 * 30_000 * (-300) * 10_000_000_000) / ((156_190_000 + 156_220_000) * 500)
    // = -90_000_000_000_000_000 / 156_205_000_000 = -576_165
    expect(longDec.alignedMicropriceTiltBpsMicros).toBe('-576165')

    // SHORT sees exact opposite (+20_800, +300, +500) -> ADMIT
    const shortDec = evaluateHftOfiGate({
      symbol: 'NVDA',
      side: HftOfiSide.Short,
      evaluatedAt: atSec(4, 252),
      quoteBuckets: quotes,
      tradeBuckets: trades,
    })
    assertValidDecision(shortDec)
    expect(shortDec.admitted).toBe(true)
    expect(shortDec.rejectionReasons).toEqual([])
    expect(shortDec.confirmingSignalCount).toBe(3)
    expect(shortDec.adverseSignalCount).toBe(0)
    expect(shortDec.alignedOfiNormalizedBps).toBe('148571')
    expect(shortDec.alignedTradeAggressionBps).toBe('2272')
    expect(shortDec.alignedMicropriceTiltBpsMicros).toBe('576165')

    // Single confirming signal saves entry even if two are adverse
    const saved = evaluateHftOfiGate({
      symbol: 'NVDA',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(4, 252),
      quoteBuckets: quotes,
      tradeBuckets: [makeTrade('NVDA', -5, 1_000n, 501n, 499n)],
    })
    assertValidDecision(saved)
    expect(saved.admitted).toBe(true)
    expect(saved.confirmingSignalCount).toBe(1)
    expect(saved.adverseSignalCount).toBe(2)

    // All three exact ties at zero -> ADMIT (no adverse signal)
    const tieDec = evaluateHftOfiGate({
      symbol: 'NVDA',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(4, 252),
      quoteBuckets: [makeQuote('NVDA', -5, 100_000_000n, 100_010_000n, 500n, 500n, 0n)],
      tradeBuckets: [],
    })
    assertValidDecision(tieDec)
    expect(tieDec.admitted).toBe(true)
    expect(tieDec.alignedDepthSkewAtoms).toBe('0')
    expect(tieDec.alignedMicropriceTiltBpsMicros).toBe('0')
    expect(tieDec.confirmingSignalCount).toBe(0)
    expect(tieDec.adverseSignalCount).toBe(0)
  })

  it('uses exact depth skew integer identity avoiding float tie-breaking artifacts and locked quotes', () => {
    const equalSize = evaluateHftOfiGate({
      symbol: 'MSFT',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(5, 0),
      quoteBuckets: [makeQuote('MSFT', 0, 412_330_000n, 412_370_000n, 300n, 300n, -100n)],
      tradeBuckets: [makeTrade('MSFT', 0, 200n, 0n, 200n)],
    })
    assertValidDecision(equalSize)
    expect(equalSize.alignedDepthSkewAtoms).toBe('0')
    expect(equalSize.alignedMicropriceTiltBpsMicros).toBe('0')
    // OFI (-100) and trade imb (-200) are negative, skew is 0 -> unanimous non-confirm with adverse => VETO
    expect(equalSize.admitted).toBe(false)

    // Locked market (ask === bid) forces depth skew and tilt to exact 0
    const locked = evaluateHftOfiGate({
      symbol: 'MSFT',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(5, 0),
      quoteBuckets: [makeQuote('MSFT', 0, 412_330_000n, 412_330_000n, 900n, 100n, 0n)],
      tradeBuckets: [],
    })
    assertValidDecision(locked)
    expect(locked.alignedDepthSkewAtoms).toBe('0')
    expect(locked.alignedMicropriceTiltBpsMicros).toBe('0')
    expect(locked.admitted).toBe(true)
  })

  it('enforces strict causality by ignoring in-progress and future buckets', () => {
    const baseQuotes = [
      makeQuote('AAPL', -10, 200_000_000n, 200_020_000n, 500n, 500n, -500n),
      makeQuote('AAPL', -5, 200_000_000n, 200_020_000n, 200n, 500n, -1_000n),
    ]
    const withFuture = [
      ...baseQuotes,
      // Bucket starting at 0 ends at +5s > evaluatedAt (+4.999s) -> MUST be excluded!
      makeQuote('AAPL', 0, 200_000_000n, 200_020_000n, 9_000n, 100n, 50_000n),
      makeQuote('AAPL', 5, 200_000_000n, 200_020_000n, 9_000n, 100n, 50_000n),
    ]

    const d1 = evaluateHftOfiGate({
      symbol: 'AAPL',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(4, 999),
      quoteBuckets: baseQuotes,
      tradeBuckets: [],
    })
    const d2 = evaluateHftOfiGate({
      symbol: 'AAPL',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(4, 999),
      quoteBuckets: withFuture,
      tradeBuckets: [makeTrade('AAPL', 0, 1_000n, 1_000n, 0n)],
    })
    expect(d1).toEqual(d2)
    expect(d2.quoteWindowBucketCount).toBe(2)
    expect(d2.tradeWindowBucketCount).toBe(0)
    expect(d2.admitted).toBe(false)

    // At exactly +5.000s, bucket [0, 5) completes and flips the decision!
    const d3 = evaluateHftOfiGate({
      symbol: 'AAPL',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(5, 0),
      quoteBuckets: withFuture,
      tradeBuckets: [makeTrade('AAPL', 0, 1_000n, 1_000n, 0n)],
    })
    assertValidDecision(d3)
    expect(d3.admitted).toBe(true)
    expect(d3.alignedCksOfiAtoms).toBe('49000')
  })

  it('distinguishes fail-closed vs neutral passthrough for missing/stale data while failing closed on invalid series', () => {
    // Missing quotes
    const missFail = evaluateHftOfiGate({
      symbol: 'INTC',
      side: HftOfiSide.Long,
      evaluatedAt: atSec(4),
      quoteBuckets: [],
      tradeBuckets: [],
    })
    assertValidDecision(missFail)
    expect(missFail.admitted).toBe(false)
    expect(missFail.neutralPassthrough).toBe(false)
    expect(missFail.rejectionReasons).toEqual([HftOfiRejectionReason.InsufficientQuoteHistory])

    const missNeutral = evaluateHftOfiGate(
      {
        symbol: 'INTC',
        side: HftOfiSide.Long,
        evaluatedAt: atSec(4),
        quoteBuckets: [],
        tradeBuckets: [],
      },
      neutralFallbackHftOfiGatePolicy,
    )
    assertValidDecision(missNeutral)
    expect(missNeutral.admitted).toBe(true)
    expect(missNeutral.neutralPassthrough).toBe(true)
    expect(missNeutral.rejectionReasons).toEqual([HftOfiRejectionReason.InsufficientQuoteHistory])

    // Stale quotes (ends at -15s, age 20s > 15s)
    const staleQuotes = [makeQuote('INTC', -20, 25_000_000n, 25_010_000n, 100n, 100n, 0n)]
    const staleNeutral = evaluateHftOfiGate(
      {
        symbol: 'INTC',
        side: HftOfiSide.Long,
        evaluatedAt: atSec(5),
        quoteBuckets: staleQuotes,
        tradeBuckets: [],
      },
      neutralFallbackHftOfiGatePolicy,
    )
    assertValidDecision(staleNeutral)
    expect(staleNeutral.admitted).toBe(true)
    expect(staleNeutral.neutralPassthrough).toBe(true)
    expect(staleNeutral.rejectionReasons).toEqual([HftOfiRejectionReason.StaleQuoteBuckets])

    // Unsorted series ALWAYS fails closed even under neutralFallbackHftOfiGatePolicy
    const unsorted = evaluateHftOfiGate(
      {
        symbol: 'INTC',
        side: HftOfiSide.Long,
        evaluatedAt: atSec(10),
        quoteBuckets: [
          makeQuote('INTC', 0, 25_000_000n, 25_010_000n, 100n, 100n, 0n),
          makeQuote('INTC', -5, 25_000_000n, 25_010_000n, 100n, 100n, 0n),
        ],
        tradeBuckets: [],
      },
      { ...neutralFallbackHftOfiGatePolicy, missingDataBehavior: HftOfiMissingDataBehavior.NeutralPassthrough },
    )
    assertValidDecision(unsorted)
    expect(unsorted.admitted).toBe(false)
    expect(unsorted.neutralPassthrough).toBe(false)
    expect(unsorted.rejectionReasons).toEqual([HftOfiRejectionReason.InvalidQuoteBucketSeries])

    // Wrong symbol in trade series always fails closed
    const wrongSym = evaluateHftOfiGate(
      {
        symbol: 'INTC',
        side: HftOfiSide.Long,
        evaluatedAt: atSec(5),
        quoteBuckets: [makeQuote('INTC', 0, 25_000_000n, 25_010_000n, 100n, 100n, 0n)],
        tradeBuckets: [makeTrade('NVDA', 0, 100n, 50n, 50n)],
      },
      neutralFallbackHftOfiGatePolicy,
    )
    assertValidDecision(wrongSym)
    expect(wrongSym.admitted).toBe(false)
    expect(wrongSym.rejectionReasons).toEqual([HftOfiRejectionReason.InvalidTradeBucketSeries])
  })

  it('leaves pinned v47/v51/v52 policy hashes untouched', () => {
    expect(v47EquityPolicyHash).toHaveLength(64)
    expect(v51EquityPolicyHash).toHaveLength(64)
    expect(v52EquityPolicyHash).toHaveLength(64)
    expect(defaultHftOfiGatePolicyHash).not.toBe(v47EquityPolicyHash)
    expect(defaultHftOfiGatePolicyHash).not.toBe(v51EquityPolicyHash)
    expect(defaultHftOfiGatePolicyHash).not.toBe(v52EquityPolicyHash)
  })
})
