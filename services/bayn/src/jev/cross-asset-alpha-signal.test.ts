import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { canonicalHashV1Result } from '../hash'
import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import {
  type CrossAssetBenchmarkBar,
  CrossAssetHeadwindMultiplierEvaluationSchema,
  CrossAssetLeadLagPolicySchema,
  CrossAssetLeadLagRejectionReason,
  CrossAssetLeadLagSide,
  CrossAssetLeadLagStatus,
  CrossAssetMissingBenchmarkBehavior,
  type OvernightCrossMarketPeerBar,
  OvernightCrossMarketEvaluationSchema,
  OvernightCrossMarketObservationSchema,
  OvernightCrossMarketPolicySchema,
  OvernightCrossMarketStatus,
  applyCrossAssetPositionMultiplier,
  defaultCrossAssetLeadLagPolicy,
  defaultOvernightSemiTransmissionPolicy,
  evaluateCrossAssetHeadwindMultiplier,
  evaluateOvernightCrossMarketTransmission,
  isMissingBenchmarkAvailabilityReason,
  neutralFallbackCrossAssetLeadLagPolicy,
  selectCausalBenchmarkBarPair,
} from './cross-asset-alpha-signal'

const decodePolicy = Schema.decodeUnknownResult(CrossAssetLeadLagPolicySchema, strictParseOptions)

describe('cross-asset lead-lag headwind sizing dampener (v47 empirical signal)', () => {
  it('validates default fail-closed and neutral-fallback presets and rejects malformed policies', () => {
    const decodedDefault = Result.getOrThrow(decodePolicy(defaultCrossAssetLeadLagPolicy))
    const decodedFallback = Result.getOrThrow(decodePolicy(neutralFallbackCrossAssetLeadLagPolicy))
    expect(decodedDefault).toEqual(defaultCrossAssetLeadLagPolicy)
    expect(decodedFallback).toEqual(neutralFallbackCrossAssetLeadLagPolicy)
    expect(decodedDefault.missingBenchmarkBehavior).toBe(CrossAssetMissingBenchmarkBehavior.FailClosed)
    expect(decodedFallback.missingBenchmarkBehavior).toBe(CrossAssetMissingBenchmarkBehavior.NeutralPassthrough)
    expect(Result.getOrThrow(canonicalHashV1Result(decodedDefault))).not.toBe(
      Result.getOrThrow(canonicalHashV1Result(decodedFallback)),
    )

    for (const badPolicy of [
      { ...defaultCrossAssetLeadLagPolicy, headwindDeadbandBps: 15, headwindFullDampenBps: 15 },
      { ...defaultCrossAssetLeadLagPolicy, headwindDeadbandBps: 20, headwindFullDampenBps: 15 },
      { ...defaultCrossAssetLeadLagPolicy, minPositionMultiplierBps: 10_000 },
      { ...defaultCrossAssetLeadLagPolicy, minPositionMultiplierBps: 999 },
      { ...defaultCrossAssetLeadLagPolicy, lookbackBars: 0 },
      { ...defaultCrossAssetLeadLagPolicy, extraField: true },
    ]) {
      expect(Result.isFailure(decodePolicy(badPolicy))).toBe(true)
    }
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
      expect(
        Result.getOrThrow(
          Schema.decodeUnknownResult(CrossAssetHeadwindMultiplierEvaluationSchema, strictParseOptions)(alignedShort),
        ),
      ).toEqual(alignedShort)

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

      // Sub-increment maxQuantityAtoms fails closed to 0n
      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 10n * quantityScale,
          multiplierBps: 10_000,
          maxQuantityAtoms: quantityScale - 1n,
        }),
      ).toBe(0n)

      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 0n,
          multiplierBps: 5_000,
        }),
      ).toBe(0n)
    })
  })

  describe('selectCausalBenchmarkBarPair & empirical dampening', () => {
    it('reproduces empirical Dec 11 NFLX SHORT, Dec 07 INTC SHORT, and Dec 10 NFLX LONG dampening', () => {
      // Dec 11 Trade #10 NFLX SHORT at 16:24:15Z: SPY rallied +19.97 bps over prior 5m -> 0.50x (305 -> 152 shares)
      const nflxShortBars = makeSpySeries('2026-12-11T16:18:00Z', [
        704_000_000n,
        704_200_000n,
        704_600_000n,
        704_900_000n,
        705_100_000n,
        705_406_000n,
      ])
      const nflxWindow = selectCausalBenchmarkBarPair(
        nflxShortBars,
        '2026-12-11T16:24:00.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(nflxWindow.ok).toBe(true)
      if (!nflxWindow.ok) throw new Error('expected causal bar pair')
      expect(nflxWindow.latestBarAgeMsFloor).toBe(0n)
      expect(nflxWindow.lookbackSpanMsFloor).toBe(300_000n)
      const nflxEval = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: BigInt(nflxWindow.startBar.closePriceMicros),
        endClosePriceMicros: BigInt(nflxWindow.endBar.closePriceMicros),
      })
      expect(nflxEval.status).toBe(CrossAssetLeadLagStatus.MaxDampened)
      expect(nflxEval.multiplierBps).toBe(5_000)
      expect(nflxEval.signedBenchmarkReturnBpsTrunc).toBe('-19')
      expect(nflxEval.adverseHeadwindBpsFloor).toBe('19')
      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 305n * quantityScale,
          multiplierBps: nflxEval.multiplierBps,
        }),
      ).toBe(152n * quantityScale)

      // Dec 07 INTC SHORT: SPY +11.11 bps over 5m -> 6_945 bps -> 336 -> 233 shares
      const intcBars = makeSpySeries('2026-12-07T18:11:00Z', [
        700_000_000n,
        700_100_000n,
        700_250_000n,
        700_400_000n,
        700_600_000n,
        700_777_700n,
      ])
      const intcWindow = selectCausalBenchmarkBarPair(
        intcBars,
        '2026-12-07T18:17:00.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(intcWindow.ok).toBe(true)
      if (!intcWindow.ok) throw new Error('expected causal bar pair')
      const intcEval = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: BigInt(intcWindow.startBar.closePriceMicros),
        endClosePriceMicros: BigInt(intcWindow.endBar.closePriceMicros),
      })
      expect(intcEval.status).toBe(CrossAssetLeadLagStatus.Dampened)
      expect(intcEval.multiplierBps).toBe(6_945)
      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 336n * quantityScale,
          multiplierBps: intcEval.multiplierBps,
        }),
      ).toBe(233n * quantityScale)

      // Dec 10 NFLX LONG: SPY -25.35 bps over 5m -> 5_000 bps -> 310 -> 155 shares
      const nflxLongBars = makeSpySeries('2026-12-10T15:56:00Z', [
        700_000_000n,
        699_500_000n,
        699_100_000n,
        698_800_000n,
        698_500_000n,
        698_225_500n,
      ])
      const nflxLongWindow = selectCausalBenchmarkBarPair(
        nflxLongBars,
        '2026-12-10T16:02:00.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(nflxLongWindow.ok).toBe(true)
      if (!nflxLongWindow.ok) throw new Error('expected causal bar pair')
      const nflxLongEval = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Long,
        startClosePriceMicros: BigInt(nflxLongWindow.startBar.closePriceMicros),
        endClosePriceMicros: BigInt(nflxLongWindow.endBar.closePriceMicros),
      })
      expect(nflxLongEval.status).toBe(CrossAssetLeadLagStatus.MaxDampened)
      expect(nflxLongEval.multiplierBps).toBe(5_000)
      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 310n * quantityScale,
          multiplierBps: nflxLongEval.multiplierBps,
        }),
      ).toBe(155n * quantityScale)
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

      const baseline = selectCausalBenchmarkBarPair(
        causalBars,
        '2026-12-11T16:24:30.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      const withFuture = selectCausalBenchmarkBarPair(
        withFutureBars,
        '2026-12-11T16:24:30.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(withFuture).toEqual(baseline)
      expect(withFuture.ok).toBe(true)
      if (!withFuture.ok) throw new Error('expected causal bar pair')
      const evaluation = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: BigInt(withFuture.startBar.closePriceMicros),
        endClosePriceMicros: BigInt(withFuture.endBar.closePriceMicros),
      })
      expect(evaluation.status).toBe(CrossAssetLeadLagStatus.AlignedOrNeutral)
      expect(evaluation.multiplierBps).toBe(10_000)
    })

    it('classifies stale/missing/single-bar availability vs corrupt series and tolerates gapped intermediate minutes', () => {
      const staleBars = makeSpySeries('2026-12-11T16:10:00Z', [
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
        704_000_000n,
      ])
      const staleRes = selectCausalBenchmarkBarPair(
        staleBars,
        '2026-12-11T16:24:00.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(staleRes).toEqual({ ok: false, reason: CrossAssetLeadLagRejectionReason.BenchmarkBarStale })
      expect(isMissingBenchmarkAvailabilityReason(CrossAssetLeadLagRejectionReason.BenchmarkBarStale)).toBe(true)

      const emptyRes = selectCausalBenchmarkBarPair(
        [],
        '2026-12-11T16:24:00.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(emptyRes).toEqual({ ok: false, reason: CrossAssetLeadLagRejectionReason.MissingBenchmarkBars })
      expect(isMissingBenchmarkAvailabilityReason(CrossAssetLeadLagRejectionReason.MissingBenchmarkBars)).toBe(true)

      const singleRes = selectCausalBenchmarkBarPair(
        [{ symbol: 'SPY', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '704000000' }],
        '2026-12-11T16:24:00.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(singleRes).toEqual({ ok: false, reason: CrossAssetLeadLagRejectionReason.InsufficientBenchmarkHistory })
      expect(isMissingBenchmarkAvailabilityReason(CrossAssetLeadLagRejectionReason.InsufficientBenchmarkHistory)).toBe(
        true,
      )

      // Unsorted or wrong-symbol benchmark bars ALWAYS classify as corrupt series (NOT missing availability)
      const unsortedBars: readonly CrossAssetBenchmarkBar[] = [
        { symbol: 'SPY', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '704000000' },
        { symbol: 'SPY', barStartAt: '2026-12-11T16:22:00Z', closePriceMicros: '704000000' },
      ]
      expect(
        selectCausalBenchmarkBarPair(unsortedBars, '2026-12-11T16:24:00.000Z', neutralFallbackCrossAssetLeadLagPolicy),
      ).toEqual({ ok: false, reason: CrossAssetLeadLagRejectionReason.InvalidBenchmarkBarSeries })
      expect(isMissingBenchmarkAvailabilityReason(CrossAssetLeadLagRejectionReason.InvalidBenchmarkBarSeries)).toBe(
        false,
      )

      const wrongSymbolBars: readonly CrossAssetBenchmarkBar[] = [
        { symbol: 'QQQ', barStartAt: '2026-12-11T16:18:00Z', closePriceMicros: '640000000' },
        { symbol: 'QQQ', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '640000000' },
      ]
      expect(
        selectCausalBenchmarkBarPair(
          wrongSymbolBars,
          '2026-12-11T16:24:00.000Z',
          neutralFallbackCrossAssetLeadLagPolicy,
        ),
      ).toEqual({ ok: false, reason: CrossAssetLeadLagRejectionReason.InvalidBenchmarkBarSeries })

      // Exact bar at t-5m missing, but bar at t-6m (360s span, within 300s + 300s tolerance) present
      const gappedBars: readonly CrossAssetBenchmarkBar[] = [
        { symbol: 'SPY', barStartAt: '2026-12-11T16:17:00Z', closePriceMicros: '700000000' },
        { symbol: 'SPY', barStartAt: '2026-12-11T16:23:00Z', closePriceMicros: '700700000' }, // +10 bps
      ]
      const gapped = selectCausalBenchmarkBarPair(
        gappedBars,
        '2026-12-11T16:24:00.000Z',
        neutralFallbackCrossAssetLeadLagPolicy,
      )
      expect(gapped.ok).toBe(true)
      if (!gapped.ok) throw new Error('expected gapped bar pair')
      expect(gapped.lookbackSpanMsFloor).toBe(360_000n)
      const gappedEval = evaluateCrossAssetHeadwindMultiplier({
        side: CrossAssetLeadLagSide.Short,
        startClosePriceMicros: BigInt(gapped.startBar.closePriceMicros),
        endClosePriceMicros: BigInt(gapped.endBar.closePriceMicros),
      })
      expect(gappedEval.multiplierBps).toBe(7_500)
      expect(
        applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: 200n * quantityScale,
          multiplierBps: gappedEval.multiplierBps,
        }),
      ).toBe(150n * quantityScale)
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

    it('property: causal bar selection is invariant to appended future bars and adjusted quantity respects bounds', () => {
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

            const winCausal = selectCausalBenchmarkBarPair(
              causalBars,
              '2026-12-11T16:24:00.000Z',
              neutralFallbackCrossAssetLeadLagPolicy,
            )
            const winFuture = selectCausalBenchmarkBarPair(
              withFuture,
              '2026-12-11T16:24:00.000Z',
              neutralFallbackCrossAssetLeadLagPolicy,
            )

            // Exact zero-lookahead invariance
            expect(winFuture).toEqual(winCausal)
            expect(winCausal.ok).toBe(true)
            if (!winCausal.ok) return

            const evalRes = evaluateCrossAssetHeadwindMultiplier({
              side,
              startClosePriceMicros: BigInt(winCausal.startBar.closePriceMicros),
              endClosePriceMicros: BigInt(winCausal.endBar.closePriceMicros),
            })
            const adj = applyCrossAssetPositionMultiplier({
              baseQuantityAtoms: baseQty,
              multiplierBps: evalRes.multiplierBps,
              maxQuantityAtoms: maxQty,
            })

            // Unconditional quantity safety bounds
            expect(adj).toBeGreaterThanOrEqual(quantityScale)
            expect(adj).toBeLessThanOrEqual(baseQty)
            expect(adj).toBeLessThanOrEqual(maxQty)
            expect(adj % quantityScale).toBe(0n)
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

const makeAsiaPeerBar = (overrides?: Partial<OvernightCrossMarketPeerBar>): OvernightCrossMarketPeerBar => ({
  symbol: '000660.KS',
  homeBenchmarkSymbol: 'KS11',
  peerSessionOpenAt: '2026-12-22T00:00:00.000Z',
  peerSessionCloseAt: '2026-12-22T06:30:00.000Z', // 01:30 ET (strictly before 09:30 ET open)
  peerOpenPriceMicros: '100000000',
  peerClosePriceMicros: '103000000', // +300 bps
  benchmarkSessionOpenAt: '2026-12-22T00:00:00.000Z',
  benchmarkSessionCloseAt: '2026-12-22T06:30:00.000Z',
  benchmarkOpenPriceMicros: '100000000',
  benchmarkClosePriceMicros: '101000000', // +100 bps -> +200 bps idiosyncratic
  ...overrides,
})

describe('overnight cross-market supply-chain transmission (shadow-only)', () => {
  const usOpenAt = '2026-12-22T14:30:00.000Z' // 09:30 ET
  const jpPeer = makeAsiaPeerBar({
    symbol: '8035.T',
    homeBenchmarkSymbol: 'N225',
    peerClosePriceMicros: '102000000', // +200 bps
    benchmarkClosePriceMicros: '101000000', // +100 bps -> +100 bps idiosyncratic
  })
  const krPeer = makeAsiaPeerBar() // +200 bps idiosyncratic; basket mean = +150 bps

  it('validates overnight schemas and computes exact BigInt idiosyncratic peer-minus-index transmission', () => {
    expect(
      Result.getOrThrow(
        Schema.decodeUnknownResult(
          OvernightCrossMarketPolicySchema,
          strictParseOptions,
        )(defaultOvernightSemiTransmissionPolicy),
      ),
    ).toEqual(defaultOvernightSemiTransmissionPolicy)

    const observation = Result.getOrThrow(
      Schema.decodeUnknownResult(
        OvernightCrossMarketObservationSchema,
        strictParseOptions,
      )({
        schemaVersion: 'bayn.jev-overnight-cross-market-observation.v1',
        usSessionDate: '2026-12-22',
        usRegularOpenAt: usOpenAt,
        usOpenBar0930StartAt: usOpenAt,
        peers: [krPeer, jpPeer],
      }),
    )

    const longEval = evaluateOvernightCrossMarketTransmission({
      side: CrossAssetLeadLagSide.Long,
      observation,
    })
    expect(
      Result.getOrThrow(Schema.decodeUnknownResult(OvernightCrossMarketEvaluationSchema, strictParseOptions)(longEval)),
    ).toEqual(longEval)
    expect(longEval.mode).toBe('shadow')
    expect(longEval.grantsLiveCapitalAuthority).toBe(false)
    expect(longEval.status).toBe(OvernightCrossMarketStatus.Aligned)
    expect(longEval.observedPeerCount).toBe(2)
    expect(longEval.meanIdiosyncraticReturnBpsTrunc).toBe('150')
    expect(longEval.signedTransmissionBpsTrunc).toBe('150')
    expect(longEval.shadowMultiplierBps).toBe(10_000)

    // Exact permutation invariance
    const reversed = evaluateOvernightCrossMarketTransmission({
      side: CrossAssetLeadLagSide.Long,
      observation: { ...observation, peers: [jpPeer, krPeer] },
    })
    expect(reversed).toEqual(longEval)

    // Opposite side (SHORT against +150 bps shock): HEADWIND, linearly dampened between 50 and 200 bps
    // excess = 150 - 50 = 100; span = 200 - 50 = 150; reduction = (5000 * 100) / 150 = 3333 -> 6667 bps
    const shortEval = evaluateOvernightCrossMarketTransmission({
      side: CrossAssetLeadLagSide.Short,
      observation,
    })
    expect(shortEval.status).toBe(OvernightCrossMarketStatus.Headwind)
    expect(shortEval.signedTransmissionBpsTrunc).toBe('-150')
    expect(shortEval.adverseHeadwindBpsFloor).toBe('150')
    expect(shortEval.shadowMultiplierBps).toBe(6_667)
  })

  it('fails closed on future foreign close (e.g. Europe 11:30 ET daily close or +1ns lookahead)', () => {
    const futurePeer = makeAsiaPeerBar({
      symbol: 'ASML.AS',
      homeBenchmarkSymbol: 'STOXX50E',
      peerSessionCloseAt: '2026-12-22T14:30:00.000000001Z', // 1ns past US open
    })
    const res = evaluateOvernightCrossMarketTransmission({
      side: CrossAssetLeadLagSide.Long,
      observation: {
        schemaVersion: 'bayn.jev-overnight-cross-market-observation.v1',
        usSessionDate: '2026-12-22',
        usRegularOpenAt: usOpenAt,
        usOpenBar0930StartAt: usOpenAt,
        peers: [krPeer, futurePeer],
      },
    })
    expect(res.status).toBe(OvernightCrossMarketStatus.CausalityViolationFutureForeignClose)
    expect(res.mode).toBe('shadow')
    expect(res.grantsLiveCapitalAuthority).toBe(false)
    expect(res.shadowMultiplierBps).toBe(10_000)
  })

  it('never infers US 09:30 open from a 09:34 print or missing bar-0', () => {
    for (const badOpen of [null, '2026-12-22T14:34:00.000Z']) {
      const res = evaluateOvernightCrossMarketTransmission({
        side: CrossAssetLeadLagSide.Long,
        observation: {
          schemaVersion: 'bayn.jev-overnight-cross-market-observation.v1',
          usSessionDate: '2026-12-22',
          usRegularOpenAt: usOpenAt,
          usOpenBar0930StartAt: badOpen,
          peers: [krPeer, jpPeer],
        },
      })
      expect(res.status).toBe(OvernightCrossMarketStatus.UnobservableMissingUsOpen0930)
      expect(res.meanIdiosyncraticReturnBpsTrunc).toBeNull()
      expect(res.shadowMultiplierBps).toBe(10_000)
    }
  })

  it('marks foreign holidays and stale foreign sessions explicitly without imputing zero', () => {
    const holiday = evaluateOvernightCrossMarketTransmission({
      side: CrossAssetLeadLagSide.Long,
      observation: {
        schemaVersion: 'bayn.jev-overnight-cross-market-observation.v1',
        usSessionDate: '2026-12-22',
        usRegularOpenAt: usOpenAt,
        usOpenBar0930StartAt: usOpenAt,
        peers: [krPeer], // < minObservedPeers (2)
      },
    })
    expect(holiday.status).toBe(OvernightCrossMarketStatus.UnobservableForeignHoliday)
    expect(holiday.observedPeerCount).toBe(1)
    expect(holiday.meanIdiosyncraticReturnBpsTrunc).toBeNull()

    const stalePeer = makeAsiaPeerBar({
      peerSessionOpenAt: '2026-12-20T00:00:00.000Z',
      peerSessionCloseAt: '2026-12-20T06:30:00.000Z',
      benchmarkSessionOpenAt: '2026-12-20T00:00:00.000Z',
      benchmarkSessionCloseAt: '2026-12-20T06:30:00.000Z',
    })
    const stale = evaluateOvernightCrossMarketTransmission({
      side: CrossAssetLeadLagSide.Long,
      observation: {
        schemaVersion: 'bayn.jev-overnight-cross-market-observation.v1',
        usSessionDate: '2026-12-22',
        usRegularOpenAt: usOpenAt,
        usOpenBar0930StartAt: usOpenAt,
        peers: [stalePeer],
      },
    })
    expect(stale.status).toBe(OvernightCrossMarketStatus.StaleForeignSession)
    expect(stale.observedPeerCount).toBe(0)
  })

  it('property: shadowMultiplierBps never expands leverage and is monotonically bounded', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(CrossAssetLeadLagSide.Long, CrossAssetLeadLagSide.Short),
        fc.bigInt({ min: 10_000_000n, max: 500_000_000n }),
        fc.bigInt({ min: 10_000_000n, max: 500_000_000n }),
        fc.bigInt({ min: 10_000_000n, max: 500_000_000n }),
        fc.bigInt({ min: 10_000_000n, max: 500_000_000n }),
        (side, p1Close, p2Close, b1Close, b2Close) => {
          const res = evaluateOvernightCrossMarketTransmission({
            side,
            observation: {
              schemaVersion: 'bayn.jev-overnight-cross-market-observation.v1',
              usSessionDate: '2026-12-22',
              usRegularOpenAt: usOpenAt,
              usOpenBar0930StartAt: usOpenAt,
              peers: [
                makeAsiaPeerBar({
                  peerClosePriceMicros: p1Close.toString(),
                  benchmarkClosePriceMicros: b1Close.toString(),
                }),
                makeAsiaPeerBar({
                  symbol: '8035.T',
                  homeBenchmarkSymbol: 'N225',
                  peerClosePriceMicros: p2Close.toString(),
                  benchmarkClosePriceMicros: b2Close.toString(),
                }),
              ],
            },
          })
          expect(res.mode).toBe('shadow')
          expect(res.grantsLiveCapitalAuthority).toBe(false)
          expect(res.shadowMultiplierBps).toBeGreaterThanOrEqual(
            defaultOvernightSemiTransmissionPolicy.minPositionMultiplierBps,
          )
          expect(res.shadowMultiplierBps).toBeLessThanOrEqual(10_000)
        },
      ),
      { numRuns: 200 },
    )
  })
})
