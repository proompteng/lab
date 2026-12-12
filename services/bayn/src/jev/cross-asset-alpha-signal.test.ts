import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import {
  type CrossAssetBenchmarkBar,
  CrossAssetLeadLagDecisionSchema,
  CrossAssetLeadLagRejectionReason,
  CrossAssetLeadLagSide,
  CrossAssetLeadLagStatus,
  CrossAssetMissingBenchmarkBehavior,
  applyCrossAssetPositionMultiplier,
  crossAssetLeadLagPolicyHash,
  decodeCrossAssetLeadLagCandidate,
  decodeCrossAssetLeadLagPolicy,
  defaultCrossAssetLeadLagPolicy,
  defaultCrossAssetLeadLagPolicyHash,
  evaluateCrossAssetHeadwindMultiplier,
  evaluateCrossAssetLeadLagSignal,
  neutralFallbackCrossAssetLeadLagPolicy,
  neutralFallbackCrossAssetLeadLagPolicyHash,
} from './cross-asset-alpha-signal'

describe('cross-asset lead-lag headwind sizing dampener (v47 empirical signal)', () => {
  it('validates default and neutral-fallback presets with deterministic SHA-256 hashes', () => {
    const decodedDefault = Result.getOrThrow(decodeCrossAssetLeadLagPolicy(defaultCrossAssetLeadLagPolicy))
    const decodedFallback = Result.getOrThrow(decodeCrossAssetLeadLagPolicy(neutralFallbackCrossAssetLeadLagPolicy))

    expect(decodedDefault).toEqual(defaultCrossAssetLeadLagPolicy)
    expect(decodedFallback).toEqual(neutralFallbackCrossAssetLeadLagPolicy)
    expect(decodedDefault.missingBenchmarkBehavior).toBe(CrossAssetMissingBenchmarkBehavior.FailClosed)
    expect(decodedFallback.missingBenchmarkBehavior).toBe(CrossAssetMissingBenchmarkBehavior.NeutralPassthrough)
    expect(defaultCrossAssetLeadLagPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(neutralFallbackCrossAssetLeadLagPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(defaultCrossAssetLeadLagPolicyHash).not.toBe(neutralFallbackCrossAssetLeadLagPolicyHash)
    expect(Result.getOrThrow(crossAssetLeadLagPolicyHash(decodedDefault))).toBe(defaultCrossAssetLeadLagPolicyHash)
    expect(Result.getOrThrow(crossAssetLeadLagPolicyHash(decodedFallback))).toBe(
      neutralFallbackCrossAssetLeadLagPolicyHash,
    )
  })

  it('rejects malformed policies (inverted deadband/full bounds, out-of-range multipliers, excess fields)', () => {
    expect(
      Result.isFailure(
        decodeCrossAssetLeadLagPolicy({
          ...defaultCrossAssetLeadLagPolicy,
          headwindDeadbandBps: 15,
          headwindFullDampenBps: 15,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeCrossAssetLeadLagPolicy({
          ...defaultCrossAssetLeadLagPolicy,
          headwindDeadbandBps: 20,
          headwindFullDampenBps: 15,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeCrossAssetLeadLagPolicy({
          ...defaultCrossAssetLeadLagPolicy,
          minPositionMultiplierBps: 10_000,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeCrossAssetLeadLagPolicy({
          ...defaultCrossAssetLeadLagPolicy,
          minPositionMultiplierBps: 999,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeCrossAssetLeadLagPolicy({
          ...defaultCrossAssetLeadLagPolicy,
          lookbackBars: 0,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeCrossAssetLeadLagPolicy({
          ...defaultCrossAssetLeadLagPolicy,
          extraField: true,
        }),
      ),
    ).toBe(true)
  })

  describe('evaluateCrossAssetHeadwindMultiplier', () => {
    it('enforces exact BigInt deadband (5 bps), midpoint (10 bps -> 7500 bps), and full-dampen (15 bps -> 5000 bps) boundaries', () => {
      const start = 700_000_000n // $700.000000

      // Aligned SHORT (SPY fell 10 bps): 10_000 bps (1.00x)
      const alignedShort = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: start,
        endClosePriceMicros: 699_300_000n,
      })
      expect(alignedShort.status).toBe(CrossAssetLeadLagStatus.AlignedOrNeutral)
      expect(alignedShort.multiplierBps).toBe(10_000)
      expect(alignedShort.signedBenchmarkReturnBpsTrunc).toBe('10')
      expect(alignedShort.adverseHeadwindBpsFloor).toBe('0')

      // Exact 5.00 bps adverse SHORT (SPY rose +5 bps = +$0.35): stays 10_000 bps
      const atDeadband = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: start,
        endClosePriceMicros: 700_350_000n,
      })
      expect(atDeadband.status).toBe(CrossAssetLeadLagStatus.AlignedOrNeutral)
      expect(atDeadband.multiplierBps).toBe(10_000)
      expect(atDeadband.adverseHeadwindBpsFloor).toBe('5')

      // 1 micro past deadband: transitions to Dampened (still bounded in [5000, 10000])
      const justPastDeadband = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: start,
        endClosePriceMicros: 700_350_001n,
      })
      expect(justPastDeadband.status).toBe(CrossAssetLeadLagStatus.Dampened)
      expect(justPastDeadband.multiplierBps).toBe(10_000)

      // Exact 10.00 bps adverse SHORT (midpoint of [5, 15]): exact 7_500 bps (0.75x)
      const midpointShort = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: start,
        endClosePriceMicros: 700_700_000n,
      })
      expect(midpointShort.status).toBe(CrossAssetLeadLagStatus.Dampened)
      expect(midpointShort.multiplierBps).toBe(7_500)
      expect(midpointShort.signedBenchmarkReturnBpsTrunc).toBe('-10')
      expect(midpointShort.adverseHeadwindBpsFloor).toBe('10')

      // Exact 15.00 bps adverse LONG (SPY fell -15 bps = -$1.05): exact 5_000 bps (0.50x)
      const fullLong = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Long,
        startClosePriceMicros: start,
        endClosePriceMicros: 698_950_000n,
      })
      expect(fullLong.status).toBe(CrossAssetLeadLagStatus.MaxDampened)
      expect(fullLong.multiplierBps).toBe(5_000)
      expect(fullLong.signedBenchmarkReturnBpsTrunc).toBe('-15')
      expect(fullLong.adverseHeadwindBpsFloor).toBe('15')

      // Extreme 40 bps adverse LONG: stays clamped at 5_000 bps floor
      const extremeLong = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Long,
        startClosePriceMicros: start,
        endClosePriceMicros: 697_200_000n,
      })
      expect(extremeLong.status).toBe(CrossAssetLeadLagStatus.MaxDampened)
      expect(extremeLong.multiplierBps).toBe(5_000)
    })

    it('fails closed on non-positive prices or invalid bounds', () => {
      expect(
        evaluateCrossAssetHeadwindMultiplier({
          side: CrossAssetLeadLagSide.Long,
          startClosePriceMicros: 0n,
          endClosePriceMicros: 700_000_000n,
        }).status,
      ).toBe(CrossAssetLeadLagStatus.Rejected)

      expect(
        evaluateCrossAssetHeadwindMultiplier({
          side: CrossAssetLeadLagSide.Short,
          startClosePriceMicros: 700_000_000n,
          endClosePriceMicros: 700_000_000n,
          headwindDeadbandBps: 15,
          headwindFullDampenBps: 10,
        }).status,
      ).toBe(CrossAssetLeadLagStatus.Rejected)
    })
  })

  describe('applyCrossAssetPositionMultiplier', () => {
    it('scales whole-share quantities cleanly, preserves at least 1 share, and respects maxQuantityAtoms', () => {
      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 305n * quantityScale,
          multiplierBps: 5_000,
        }),
      ).toBe(152n * quantityScale)

      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 1n * quantityScale,
          multiplierBps: 5_000,
        }),
      ).toBe(1n * quantityScale)

      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 300n * quantityScale,
          multiplierBps: 10_000,
          maxQuantityAtoms: 200n * quantityScale,
        }),
      ).toBe(200n * quantityScale)

      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 0n,
          multiplierBps: 5_000,
        }),
      ).toBe(0n)
    })
  })

  describe('evaluateCrossAssetLeadLagSignal', () => {
    it('reproduces empirical Dec 11 OOS NFLX SHORT severe headwind dampening (305 -> 152 shares)', () => {
      // Dec 11 Trade #10 NFLX SHORT at 16:24:15Z: SPY rallied +19.97 bps over prior 5m -> 0.50x
      const bars = makeSpySeries('2026-12-11T16:18:00Z', [
        704_000_000n,
        704_200_000n,
        704_600_000n,
        704_900_000n,
        705_100_000n,
        705_406_000n, // +19.97 bps vs 16:18 bar, ends at 16:24:00Z
      ])

      const decision = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'NFLX',
          side: CrossAssetLeadLagSide.Short,
          evaluatedAt: '2026-12-11T16:24:00.000Z',
          baseQuantityAtoms: (305n * quantityScale).toString(),
          benchmarkBars: bars,
        }),
      )

      expect(decision.admitted).toBe(true)
      expect(decision.status).toBe(CrossAssetLeadLagStatus.MaxDampened)
      expect(decision.multiplierBps).toBe(5_000)
      expect(decision.adjustedQuantityAtoms).toBe((152n * quantityScale).toString())
      expect(decision.signedBenchmarkReturnBpsTrunc).toBe('-19')
      expect(decision.adverseHeadwindBpsFloor).toBe('19')
      expect(decision.latestBarAgeMsFloor).toBe('0')
      expect(decision.lookbackSpanMsFloor).toBe('300000')
      expect(
        Result.isSuccess(Schema.decodeUnknownResult(CrossAssetLeadLagDecisionSchema, strictParseOptions)(decision)),
      ).toBe(true)
    })

    it('strictly ignores incomplete and future benchmark bars (zero-lookahead guarantee)', () => {
      const causalBars = makeSpySeries('2026-12-11T16:18:00Z', [
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_100_000n, // +1.42 bps (inside 5 bps deadband)
      ])
      const withFutureBars: readonly CrossAssetBenchmarkBar[] = [
        ...causalBars,
        // Incomplete bar [16:24:00, 16:25:00) at evaluatedAt = 16:24:30Z with extreme move
        { symbol: 'SPY', barStartAt: '2026-12-11T16:24:00Z', closePriceMicros: '720000000' },
        // Strictly future bar [16:25:00, 16:26:00)
        { symbol: 'SPY', barStartAt: '2026-12-11T16:25:00Z', closePriceMicros: '730000000' },
      ]

      const baseline = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'INTC',
          side: CrossAssetLeadLagSide.Short,
          evaluatedAt: '2026-12-11T16:24:30.000Z',
          baseQuantityAtoms: (300n * quantityScale).toString(),
          benchmarkBars: causalBars,
        }),
      )
      const withFuture = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'INTC',
          side: CrossAssetLeadLagSide.Short,
          evaluatedAt: '2026-12-11T16:24:30.000Z',
          baseQuantityAtoms: (300n * quantityScale).toString(),
          benchmarkBars: withFutureBars,
        }),
      )

      expect(withFuture).toEqual(baseline)
      expect(withFuture.status).toBe(CrossAssetLeadLagStatus.AlignedOrNeutral)
      expect(withFuture.multiplierBps).toBe(10_000)
      expect(withFuture.adjustedQuantityAtoms).toBe((300n * quantityScale).toString())
    })

    it('handles missing/stale/insufficient benchmark bars according to missingBenchmarkBehavior', () => {
      const staleBars = makeSpySeries('2026-12-11T16:10:00Z', [
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
      ])

      const failClosedStale = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal(
          {
            symbol: 'NVDA',
            side: CrossAssetLeadLagSide.Short,
            evaluatedAt: '2026-12-11T16:24:00.000Z',
            baseQuantityAtoms: (120n * quantityScale).toString(),
            benchmarkBars: staleBars,
          },
          defaultCrossAssetLeadLagPolicy,
        ),
      )
      expect(failClosedStale.admitted).toBe(false)
      expect(failClosedStale.rejectionReason).toBe(CrossAssetLeadLagRejectionReason.BenchmarkBarStale)
      expect(failClosedStale.adjustedQuantityAtoms).toBe('0')

      const neutralFallbackStale = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal(
          {
            symbol: 'NVDA',
            side: CrossAssetLeadLagSide.Short,
            evaluatedAt: '2026-12-11T16:24:00.000Z',
            baseQuantityAtoms: (120n * quantityScale).toString(),
            benchmarkBars: staleBars,
          },
          neutralFallbackCrossAssetLeadLagPolicy,
        ),
      )
      expect(neutralFallbackStale.admitted).toBe(true)
      expect(neutralFallbackStale.status).toBe(CrossAssetLeadLagStatus.NeutralBenchmarkUnavailable)
      expect(neutralFallbackStale.multiplierBps).toBe(10_000)
      expect(neutralFallbackStale.adjustedQuantityAtoms).toBe((120n * quantityScale).toString())

      // Corrupt/unsorted benchmark bars ALWAYS fail closed even under neutralFallback policy
      const unsortedBars: readonly CrossAssetBenchmarkBar[] = [
        { symbol: 'SPY', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '704000000' },
        { symbol: 'SPY', barStartAt: '2026-12-11T16:22:00Z', closePriceMicros: '704000000' },
      ]
      const corrupted = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal(
          {
            symbol: 'NVDA',
            side: CrossAssetLeadLagSide.Short,
            evaluatedAt: '2026-12-11T16:24:00.000Z',
            baseQuantityAtoms: (120n * quantityScale).toString(),
            benchmarkBars: unsortedBars,
          },
          neutralFallbackCrossAssetLeadLagPolicy,
        ),
      )
      expect(corrupted.admitted).toBe(false)
      expect(corrupted.rejectionReason).toBe(CrossAssetLeadLagRejectionReason.InvalidBenchmarkBarSeries)

      // Empty bars -> MissingBenchmarkBars (FailClosed) vs NeutralBenchmarkUnavailable (NeutralPassthrough)
      const emptyFail = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal(
          {
            symbol: 'INTC',
            side: CrossAssetLeadLagSide.Long,
            evaluatedAt: '2026-12-11T16:24:00.000Z',
            baseQuantityAtoms: (200n * quantityScale).toString(),
            benchmarkBars: [],
          },
          defaultCrossAssetLeadLagPolicy,
        ),
      )
      expect(emptyFail.admitted).toBe(false)
      expect(emptyFail.rejectionReason).toBe(CrossAssetLeadLagRejectionReason.MissingBenchmarkBars)

      const emptyNeutral = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal(
          {
            symbol: 'INTC',
            side: CrossAssetLeadLagSide.Long,
            evaluatedAt: '2026-12-11T16:24:00.000Z',
            baseQuantityAtoms: (200n * quantityScale).toString(),
            benchmarkBars: [],
          },
          neutralFallbackCrossAssetLeadLagPolicy,
        ),
      )
      expect(emptyNeutral.admitted).toBe(true)
      expect(emptyNeutral.status).toBe(CrossAssetLeadLagStatus.NeutralBenchmarkUnavailable)
      expect(emptyNeutral.adjustedQuantityAtoms).toBe((200n * quantityScale).toString())

      // Single bar (no 5m lookback) -> InsufficientBenchmarkHistory
      const singleBarFail = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'INTC',
          side: CrossAssetLeadLagSide.Long,
          evaluatedAt: '2026-12-11T16:24:00.000Z',
          baseQuantityAtoms: (200n * quantityScale).toString(),
          benchmarkBars: [{ symbol: 'SPY', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '704000000' }],
        }),
      )
      expect(singleBarFail.admitted).toBe(false)
      expect(singleBarFail.rejectionReason).toBe(CrossAssetLeadLagRejectionReason.InsufficientBenchmarkHistory)

      // Sub-increment maxQuantityAtoms -> ZeroAdjustedQuantity fail-closed
      const zeroQty = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'INTC',
          side: CrossAssetLeadLagSide.Short,
          evaluatedAt: '2026-12-11T16:24:00.000Z',
          baseQuantityAtoms: (10n * quantityScale).toString(),
          maxQuantityAtoms: (quantityScale - 1n).toString(),
          benchmarkBars: makeSpySeries('2026-12-11T16:18:00Z', [
            700_000_000n,
            700_000_000n,
            700_000_000n,
            700_000_000n,
            700_000_000n,
            700_000_000n,
          ]),
        }),
      )
      expect(zeroQty.admitted).toBe(false)
      expect(zeroQty.rejectionReason).toBe(CrossAssetLeadLagRejectionReason.ZeroAdjustedQuantity)
      expect(zeroQty.adjustedQuantityAtoms).toBe('0')
    })

    it('reproduces empirical Dec 07 INTC SHORT partial ramp (-11.11 bps -> 336 -> 233 shares) and Dec 10 NFLX LONG (-25.35 bps -> 310 -> 155 shares)', () => {
      // Dec 07 INTC SHORT: SPY +11.11 bps over 5m -> excess 6.11/10 => mult ~6_945 bps -> floor(336 * 6945 / 10000) = 233
      const intcBars = makeSpySeries('2026-12-07T18:11:00Z', [
        700_000_000n,
        700_100_000n,
        700_250_000n,
        700_400_000n,
        700_600_000n,
        700_777_700n, // +11.11 bps exact
      ])
      const intcDec = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'INTC',
          side: CrossAssetLeadLagSide.Short,
          evaluatedAt: '2026-12-07T18:17:00.000Z',
          baseQuantityAtoms: (336n * quantityScale).toString(),
          benchmarkBars: intcBars,
        }),
      )
      expect(intcDec.admitted).toBe(true)
      expect(intcDec.status).toBe(CrossAssetLeadLagStatus.Dampened)
      expect(intcDec.multiplierBps).toBe(6_945)
      expect(intcDec.adjustedQuantityAtoms).toBe((233n * quantityScale).toString())

      // Dec 10 NFLX LONG: SPY -25.35 bps over 5m -> MaxDampened 5_000 bps -> 310 -> 155 shares
      const nflxBars = makeSpySeries('2026-12-10T15:56:00Z', [
        700_000_000n,
        699_500_000n,
        699_100_000n,
        698_800_000n,
        698_500_000n,
        698_225_500n, // -25.35 bps
      ])
      const nflxDec = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'NFLX',
          side: CrossAssetLeadLagSide.Long,
          evaluatedAt: '2026-12-10T16:02:00.000Z',
          baseQuantityAtoms: (310n * quantityScale).toString(),
          benchmarkBars: nflxBars,
        }),
      )
      expect(nflxDec.admitted).toBe(true)
      expect(nflxDec.status).toBe(CrossAssetLeadLagStatus.MaxDampened)
      expect(nflxDec.multiplierBps).toBe(5_000)
      expect(nflxDec.adjustedQuantityAtoms).toBe((155n * quantityScale).toString())
    })

    it('rejects wrong benchmark symbol and tolerates a single missing intermediate IEX minute within tolerance', () => {
      const wrongSymbolBars: readonly CrossAssetBenchmarkBar[] = [
        { symbol: 'QQQ', barStartAt: '2026-12-11T16:18:00Z', closePriceMicros: '640000000' },
        { symbol: 'QQQ', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '640000000' },
      ]
      const wrongSym = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'NFLX',
          side: CrossAssetLeadLagSide.Long,
          evaluatedAt: '2026-12-11T16:24:00.000Z',
          baseQuantityAtoms: (100n * quantityScale).toString(),
          benchmarkBars: wrongSymbolBars,
        }),
      )
      expect(wrongSym.admitted).toBe(false)
      expect(wrongSym.rejectionReason).toBe(CrossAssetLeadLagRejectionReason.InvalidBenchmarkBarSeries)

      // Exact bar at t-5m missing, but bar at t-6m (360s span, within 300s + 300s tolerance) present
      const gappedBars: readonly CrossAssetBenchmarkBar[] = [
        { symbol: 'SPY', barStartAt: '2026-12-11T16:17:00Z', closePriceMicros: '700000000' },
        { symbol: 'SPY', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '700700000' }, // +10 bps
      ]
      const gapped = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'INTC',
          side: CrossAssetLeadLagSide.Short,
          evaluatedAt: '2026-12-11T16:24:00.000Z',
          baseQuantityAtoms: (200n * quantityScale).toString(),
          benchmarkBars: gappedBars,
        }),
      )
      expect(gapped.admitted).toBe(true)
      expect(gapped.multiplierBps).toBe(7_500)
      expect(gapped.adjustedQuantityAtoms).toBe((150n * quantityScale).toString())
      expect(gapped.lookbackSpanMsFloor).toBe('360000')
    })

    it('rejects tampered decisionHash on schema decode and rejects invalid candidates', () => {
      const bars = makeSpySeries('2026-12-11T16:18:00Z', [
        700_000_000n,
        700_100_000n,
        700_200_000n,
        700_300_000n,
        700_500_000n,
        700_700_000n,
      ])
      const decision = Result.getOrThrow(
        evaluateCrossAssetLeadLagSignal({
          symbol: 'NFLX',
          side: CrossAssetLeadLagSide.Short,
          evaluatedAt: '2026-12-11T16:24:00.000Z',
          baseQuantityAtoms: (200n * quantityScale).toString(),
          benchmarkBars: bars,
        }),
      )

      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(
            CrossAssetLeadLagDecisionSchema,
            strictParseOptions,
          )({
            ...decision,
            multiplierBps: 10_000,
          }),
        ),
      ).toBe(true)

      expect(
        Result.isFailure(
          decodeCrossAssetLeadLagCandidate({
            symbol: 'NFLX',
            side: CrossAssetLeadLagSide.Short,
            evaluatedAt: '2026-12-11T16:24:00.000Z',
            baseQuantityAtoms: '0',
            benchmarkBars: bars,
          }),
        ),
      ).toBe(true)
    })
  })

  describe('property: exact BigInt invariants, monotonicity, symmetry, and zero-lookahead', () => {
    it('property: multiplier is monotonically non-increasing in adverse headwind and bounded in [minMult, 10_000]', () => {
      fc.assert(
        fc.property(
          fc.bigInt({ min: 10_000_000n, max: 5_000_000_000n }),
          fc.integer({ min: -250, max: 250 }),
          fc.integer({ min: -250, max: 250 }),
          fc.integer({ min: 0, max: 30 }),
          fc.integer({ min: 1, max: 50 }),
          fc.integer({ min: 1_000, max: 9_500 }),
          (startMicros, deltaBps1, deltaBps2, deadband, span, minMult) => {
            const fullDampen = deadband + span
            const end1 = startMicros + (startMicros * BigInt(deltaBps1)) / 10_000n
            const end2 = startMicros + (startMicros * BigInt(deltaBps2)) / 10_000n
            if (end1 <= 0n || end2 <= 0n) return

            // For SHORT, larger end price = stronger adverse headwind
            const r1 = evaluateCrossAssetHeadwindMultiplier({
              side: CrossAssetLeadLagSide.Short,
              startClosePriceMicros: startMicros,
              endClosePriceMicros: end1,
              headwindDeadbandBps: deadband,
              headwindFullDampenBps: fullDampen,
              minPositionMultiplierBps: minMult,
            })
            const r2 = evaluateCrossAssetHeadwindMultiplier({
              side: CrossAssetLeadLagSide.Short,
              startClosePriceMicros: startMicros,
              endClosePriceMicros: end2,
              headwindDeadbandBps: deadband,
              headwindFullDampenBps: fullDampen,
              minPositionMultiplierBps: minMult,
            })

            expect(r1.multiplierBps).toBeGreaterThanOrEqual(minMult)
            expect(r1.multiplierBps).toBeLessThanOrEqual(10_000)
            expect(r2.multiplierBps).toBeGreaterThanOrEqual(minMult)
            expect(r2.multiplierBps).toBeLessThanOrEqual(10_000)

            if (end1 <= end2) {
              expect(r1.multiplierBps).toBeGreaterThanOrEqual(r2.multiplierBps)
            } else {
              expect(r2.multiplierBps).toBeGreaterThanOrEqual(r1.multiplierBps)
            }
          },
        ),
        { numRuns: 400 },
      )
    })

    it('property: LONG and SHORT headwinds are exact mirror images of benchmark price moves', () => {
      fc.assert(
        fc.property(
          fc.bigInt({ min: 50_000_000n, max: 2_000_000_000n }),
          fc.bigInt({ min: 0n, max: 5_000_000n }),
          (startMicros, moveMicros) => {
            if (startMicros <= moveMicros) return
            const shortAdverse = evaluateCrossAssetHeadwindMultiplier({
              side: CrossAssetLeadLagSide.Short,
              startClosePriceMicros: startMicros,
              endClosePriceMicros: startMicros + moveMicros,
            })
            const longAdverse = evaluateCrossAssetHeadwindMultiplier({
              side: CrossAssetLeadLagSide.Long,
              startClosePriceMicros: startMicros,
              endClosePriceMicros: startMicros - moveMicros,
            })

            expect(shortAdverse.multiplierBps).toBe(longAdverse.multiplierBps)
            expect(shortAdverse.status).toBe(longAdverse.status)
            expect(shortAdverse.adverseHeadwindBpsFloor).toBe(longAdverse.adverseHeadwindBpsFloor)
          },
        ),
        { numRuns: 300 },
      )
    })

    it('property: adjusted quantity never increases leverage, always respects increment and maxQuantityAtoms, and is invariant to appended future bars', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(CrossAssetLeadLagSide.Long, CrossAssetLeadLagSide.Short),
          fc.integer({ min: 1, max: 2_000 }),
          fc.integer({ min: 1, max: 2_000 }),
          fc.bigInt({ min: 100_000_000n, max: 900_000_000n }),
          fc.integer({ min: -100, max: 100 }),
          fc.bigInt({ min: 100_000_000n, max: 900_000_000n }),
          (side, baseShares, capShares, startMicros, moveBps, futureCloseMicros) => {
            const endMicros = startMicros + (startMicros * BigInt(moveBps)) / 10_000n
            if (endMicros <= 0n) return
            const baseQty = BigInt(baseShares) * quantityScale
            const maxQty = BigInt(capShares) * quantityScale
            const causalBars = makeSpySeries('2026-12-11T16:18:00Z', [
              startMicros,
              startMicros,
              startMicros,
              startMicros,
              startMicros,
              endMicros,
            ])
            const withFuture: readonly CrossAssetBenchmarkBar[] = [
              ...causalBars,
              { symbol: 'SPY', barStartAt: '2026-12-11T16:24:00Z', closePriceMicros: futureCloseMicros.toString() },
              {
                symbol: 'SPY',
                barStartAt: '2026-12-11T16:25:00Z',
                closePriceMicros: (futureCloseMicros + 1n).toString(),
              },
            ]

            const decCausal = Result.getOrThrow(
              evaluateCrossAssetLeadLagSignal({
                symbol: 'INTC',
                side,
                evaluatedAt: '2026-12-11T16:24:00.000Z',
                baseQuantityAtoms: baseQty.toString(),
                maxQuantityAtoms: maxQty.toString(),
                benchmarkBars: causalBars,
              }),
            )
            const decFuture = Result.getOrThrow(
              evaluateCrossAssetLeadLagSignal({
                symbol: 'INTC',
                side,
                evaluatedAt: '2026-12-11T16:24:00.000Z',
                baseQuantityAtoms: baseQty.toString(),
                maxQuantityAtoms: maxQty.toString(),
                benchmarkBars: withFuture,
              }),
            )

            // Exact zero-lookahead invariance including decisionHash
            expect(decFuture).toEqual(decCausal)

            // Unconditional quantity safety bounds
            const adj = BigInt(decCausal.adjustedQuantityAtoms)
            expect(decCausal.admitted).toBe(true)
            expect(adj).toBeGreaterThanOrEqual(quantityScale)
            expect(adj).toBeLessThanOrEqual(baseQty)
            expect(adj).toBeLessThanOrEqual(maxQty)
            expect(adj % quantityScale).toBe(0n)

            // Schema roundtrip integrity
            expect(
              Result.isSuccess(
                Schema.decodeUnknownResult(CrossAssetLeadLagDecisionSchema, strictParseOptions)(decCausal),
              ),
            ).toBe(true)
          },
        ),
        { numRuns: 300 },
      )
    })
  })
})

// Helpers
const makeSpySeries = (
  firstBarStartIso: string,
  closesMicros: readonly bigint[],
): readonly CrossAssetBenchmarkBar[] => {
  const startMs = Date.parse(firstBarStartIso)
  return closesMicros.map((closeMicros, index) => ({
    symbol: 'SPY',
    barStartAt: new Date(startMs + index * 60_000).toISOString(),
    closePriceMicros: closeMicros.toString(),
  }))
}
