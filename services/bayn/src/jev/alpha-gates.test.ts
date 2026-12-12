import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { strictParseOptions } from '../schemas'
import {
  AlphaGateRejectionReason,
  AlphaGateSide,
  FreePlanAlphaAdmissionDecisionSchema,
  decodeFreePlanAlphaGateCandidate,
  decodeFreePlanAlphaGatePolicy,
  defaultFreePlanAlphaGatePolicy,
  defaultFreePlanAlphaGatePolicyHash,
  evaluateFreePlanAlphaAdmission,
  evaluateShortDisplayedBidDepthGate,
  evaluateSideSpecificPayoffGeometryGate,
  freePlanAlphaGatePolicyHash,
} from './alpha-gates'

describe('free-plan alpha admission gates', () => {
  it('validates the default policy and produces a deterministic canonical SHA-256 hash', () => {
    const decoded = Result.getOrThrow(decodeFreePlanAlphaGatePolicy(defaultFreePlanAlphaGatePolicy))
    expect(decoded).toEqual(defaultFreePlanAlphaGatePolicy)
    expect(defaultFreePlanAlphaGatePolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(Result.getOrThrow(freePlanAlphaGatePolicyHash(decoded))).toBe(defaultFreePlanAlphaGatePolicyHash)
  })

  it('rejects invalid policies (inverted dead-zone, out-of-range bps, floats, excess fields)', () => {
    expect(
      Result.isFailure(
        decodeFreePlanAlphaGatePolicy({
          ...defaultFreePlanAlphaGatePolicy,
          shortExcludedRewardRiskMinBps: 10_000,
          shortExcludedRewardRiskMaxBps: 10_000,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeFreePlanAlphaGatePolicy({
          ...defaultFreePlanAlphaGatePolicy,
          shortExcludedRewardRiskMinBps: 12_000,
          shortExcludedRewardRiskMaxBps: 10_000,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeFreePlanAlphaGatePolicy({
          ...defaultFreePlanAlphaGatePolicy,
          minimumShortBidDepthCoverageBps: 10_001,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeFreePlanAlphaGatePolicy({
          ...defaultFreePlanAlphaGatePolicy,
          minimumShortBidDepthCoverageBps: 0,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeFreePlanAlphaGatePolicy({
          ...defaultFreePlanAlphaGatePolicy,
          longMaximumRewardRiskBps: 2_500.5,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeFreePlanAlphaGatePolicy({
          ...defaultFreePlanAlphaGatePolicy,
          extraField: true,
        }),
      ),
    ).toBe(true)
  })

  describe('Gate 1: short displayed IEX bid-depth coverage', () => {
    it('enforces exact 90.00% BigInt boundary without float truncation drift', () => {
      const target = 1_000_000_000_000n // 1,000 shares in atoms

      const exactPass = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: target,
        displayedBidQuantityAtoms: 900_000_000_000n,
      })
      expect(exactPass.applicable).toBe(true)
      expect(exactPass.admitted).toBe(true)
      expect(exactPass.rejectionReason).toBeNull()
      expect(exactPass.coverageBpsFloor).toBe('9000')

      const oneAtomBelow = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: target,
        displayedBidQuantityAtoms: 899_999_999_999n,
      })
      expect(oneAtomBelow.applicable).toBe(true)
      expect(oneAtomBelow.admitted).toBe(false)
      expect(oneAtomBelow.rejectionReason).toBe(AlphaGateRejectionReason.ShortDisplayedBidDepthInsufficient)
      expect(oneAtomBelow.coverageBpsFloor).toBe('8999')
    })

    it('matches empirical live v44 short truncation cases and bypasses longs', () => {
      // 2026-11-24 NVDA full short: 119 / 119 shares -> admitted
      const fullNvda = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: 119_000_000_000n,
        displayedBidQuantityAtoms: 119_000_000_000n,
      })
      expect(fullNvda.admitted).toBe(true)

      // 2026-11-24 INTC truncated short: 100 / 343 shares (29.15%) -> rejected
      const thinIntc = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: 343_000_000_000n,
        displayedBidQuantityAtoms: 100_000_000_000n,
      })
      expect(thinIntc.admitted).toBe(false)
      expect(thinIntc.rejectionReason).toBe(AlphaGateRejectionReason.ShortDisplayedBidDepthInsufficient)
      expect(thinIntc.coverageBpsFloor).toBe('2915')

      // 2026-11-24 NVDA truncated short: 100 / 121 shares (82.64%) -> rejected
      const thinNvda = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: 121_000_000_000n,
        displayedBidQuantityAtoms: 100_000_000_000n,
      })
      expect(thinNvda.admitted).toBe(false)
      expect(thinNvda.coverageBpsFloor).toBe('8264')

      // Zero bid depth fails closed on shorts
      const zeroBidShort = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: 100_000_000_000n,
        displayedBidQuantityAtoms: 0n,
      })
      expect(zeroBidShort.admitted).toBe(false)
      expect(zeroBidShort.rejectionReason).toBe(AlphaGateRejectionReason.ShortDisplayedBidDepthInsufficient)

      // Longs are not gated by short bid-depth coverage
      const longBypass = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Long,
        plannedTargetQuantityAtoms: 300_000_000_000n,
        displayedBidQuantityAtoms: 0n,
      })
      expect(longBypass.applicable).toBe(false)
      expect(longBypass.admitted).toBe(true)
      expect(longBypass.rejectionReason).toBeNull()
    })

    it('fails closed on non-positive target atoms, negative bid atoms, or invalid threshold', () => {
      expect(
        evaluateShortDisplayedBidDepthGate({
          side: AlphaGateSide.Short,
          plannedTargetQuantityAtoms: 0n,
          displayedBidQuantityAtoms: 100n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidCandidate })

      expect(
        evaluateShortDisplayedBidDepthGate({
          side: AlphaGateSide.Short,
          plannedTargetQuantityAtoms: 100n,
          displayedBidQuantityAtoms: -1n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidCandidate })

      expect(
        evaluateShortDisplayedBidDepthGate({
          side: AlphaGateSide.Short,
          plannedTargetQuantityAtoms: 100n,
          displayedBidQuantityAtoms: 100n,
          minimumShortBidDepthCoverageBps: 0,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidPolicy })
    })
  })

  describe('Gate 2: side-specific payoff geometry', () => {
    it('admits longs strictly below 0.25 RR and rejects at or above 0.25 RR', () => {
      // Exact 0.25 RR: stopDist = 1_000_000 ($1.00), targetDist = 250_000 ($0.25) -> REJECTED
      const exactQuarter = evaluateSideSpecificPayoffGeometryGate({
        side: AlphaGateSide.Long,
        entryLimitPriceMicros: 100_000_000n,
        stopPriceMicros: 99_000_000n,
        profitLimitPriceMicros: 100_250_000n,
      })
      expect(exactQuarter.admitted).toBe(false)
      expect(exactQuarter.rejectionReason).toBe(AlphaGateRejectionReason.LongRewardRiskExceedsMaximum)
      expect(exactQuarter.rewardRiskBpsFloor).toBe('2500')

      // 1 micro below 0.25 RR -> ADMITTED
      const oneMicroBelow = evaluateSideSpecificPayoffGeometryGate({
        side: AlphaGateSide.Long,
        entryLimitPriceMicros: 100_000_000n,
        stopPriceMicros: 99_000_000n,
        profitLimitPriceMicros: 100_249_999n,
      })
      expect(oneMicroBelow.admitted).toBe(true)
      expect(oneMicroBelow.rejectionReason).toBeNull()
      expect(oneMicroBelow.rewardRiskBpsFloor).toBe('2499')
    })

    it('excludes short dead-zone [0.50, 1.00) with exact BigInt boundaries (zero float drift)', () => {
      // Strictly below 0.50 RR -> ADMITTED
      const belowDeadZone = evaluateSideSpecificPayoffGeometryGate({
        side: AlphaGateSide.Short,
        entryLimitPriceMicros: 100_000_000n,
        stopPriceMicros: 101_000_000n,
        profitLimitPriceMicros: 99_500_001n,
      })
      expect(belowDeadZone.admitted).toBe(true)
      expect(belowDeadZone.rejectionReason).toBeNull()

      // Exact 0.50 RR (would suffer float drift as 0.4999999999999645) -> REJECTED (inclusive lower bound)
      const exactHalf = evaluateSideSpecificPayoffGeometryGate({
        side: AlphaGateSide.Short,
        entryLimitPriceMicros: 59_100_000n,
        stopPriceMicros: 59_300_000n,
        profitLimitPriceMicros: 59_000_000n,
      })
      expect(exactHalf.admitted).toBe(false)
      expect(exactHalf.rejectionReason).toBe(AlphaGateRejectionReason.ShortRewardRiskInDeadZone)
      expect(exactHalf.rewardRiskBpsFloor).toBe('5000')

      // Mid dead-zone 0.75 RR -> REJECTED
      const midDeadZone = evaluateSideSpecificPayoffGeometryGate({
        side: AlphaGateSide.Short,
        entryLimitPriceMicros: 100_000_000n,
        stopPriceMicros: 100_400_000n,
        profitLimitPriceMicros: 99_700_000n,
      })
      expect(midDeadZone.admitted).toBe(false)
      expect(midDeadZone.rejectionReason).toBe(AlphaGateRejectionReason.ShortRewardRiskInDeadZone)

      // Exact 1.00 RR (would suffer float drift as 0.9999999999999406) -> ADMITTED (exclusive upper bound)
      const exactOne = evaluateSideSpecificPayoffGeometryGate({
        side: AlphaGateSide.Short,
        entryLimitPriceMicros: 54_700_000n,
        stopPriceMicros: 54_950_000n,
        profitLimitPriceMicros: 54_450_000n,
      })
      expect(exactOne.admitted).toBe(true)
      expect(exactOne.rejectionReason).toBeNull()
      expect(exactOne.rewardRiskBpsFloor).toBe('10000')

      // Live v44 NVDA short winner (2026-11-24): entry 156.01, stop 156.95, target 154.81 -> RR = 1.2766 -> ADMITTED
      const nvdaWinner = evaluateSideSpecificPayoffGeometryGate({
        side: AlphaGateSide.Short,
        entryLimitPriceMicros: 156_010_000n,
        stopPriceMicros: 156_950_000n,
        profitLimitPriceMicros: 154_810_000n,
      })
      expect(nvdaWinner.admitted).toBe(true)
      expect(nvdaWinner.targetDistanceMicros).toBe('1200000')
      expect(nvdaWinner.stopDistanceMicros).toBe('940000')
      expect(nvdaWinner.rewardRiskBpsFloor).toBe('12765')
    })

    it('fails closed on non-positive prices, inverted brackets, or invalid policy', () => {
      // Inverted long (stop above entry)
      expect(
        evaluateSideSpecificPayoffGeometryGate({
          side: AlphaGateSide.Long,
          entryLimitPriceMicros: 100_000_000n,
          stopPriceMicros: 101_000_000n,
          profitLimitPriceMicros: 100_200_000n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidCandidate })

      // Inverted short (target above entry)
      expect(
        evaluateSideSpecificPayoffGeometryGate({
          side: AlphaGateSide.Short,
          entryLimitPriceMicros: 100_000_000n,
          stopPriceMicros: 101_000_000n,
          profitLimitPriceMicros: 100_200_000n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidCandidate })

      // Zero price
      expect(
        evaluateSideSpecificPayoffGeometryGate({
          side: AlphaGateSide.Short,
          entryLimitPriceMicros: 0n,
          stopPriceMicros: 101_000_000n,
          profitLimitPriceMicros: 99_000_000n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidCandidate })

      // Invalid policy (min >= max)
      expect(
        evaluateSideSpecificPayoffGeometryGate({
          side: AlphaGateSide.Short,
          entryLimitPriceMicros: 100_000_000n,
          stopPriceMicros: 101_000_000n,
          profitLimitPriceMicros: 98_500_000n,
          shortExcludedRewardRiskMinBps: 10_000,
          shortExcludedRewardRiskMaxBps: 5_000,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidPolicy })
    })
  })

  describe('composed evaluateFreePlanAlphaAdmission', () => {
    it('admits valid full-size short outside dead-zone and binds a verified SHA-256 decision hash', () => {
      const candidate = {
        side: AlphaGateSide.Short,
        entryLimitPriceMicros: '156010000',
        stopPriceMicros: '156950000',
        profitLimitPriceMicros: '154810000',
        plannedTargetQuantityAtoms: '119000000000',
        displayedBidQuantityAtoms: '119000000000',
      }
      const decision = Result.getOrThrow(evaluateFreePlanAlphaAdmission(candidate))
      expect(decision.admitted).toBe(true)
      expect(decision.rejectionReasons).toEqual([])
      expect(decision.policyHash).toBe(defaultFreePlanAlphaGatePolicyHash)
      expect(decision.decisionHash).toMatch(/^[a-f0-9]{64}$/)

      // Verified against strict decision schema
      const decoded = Result.getOrThrow(
        Schema.decodeUnknownResult(FreePlanAlphaAdmissionDecisionSchema, strictParseOptions)(decision),
      )
      expect(decoded).toEqual(decision)

      // Tampering with decision fails schema verification
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(
            FreePlanAlphaAdmissionDecisionSchema,
            strictParseOptions,
          )({
            ...decision,
            admitted: false,
          }),
        ),
      ).toBe(true)
    })

    it('collects both rejection reasons deterministically when a thin short also enters the RR dead-zone', () => {
      const decision = Result.getOrThrow(
        evaluateFreePlanAlphaAdmission({
          side: AlphaGateSide.Short,
          entryLimitPriceMicros: '100000000',
          stopPriceMicros: '100400000',
          profitLimitPriceMicros: '99700000', // RR = 0.75 (dead-zone)
          plannedTargetQuantityAtoms: '300000000000',
          displayedBidQuantityAtoms: '100000000000', // 33.3% coverage (< 90%)
        }),
      )
      expect(decision.admitted).toBe(false)
      expect(decision.rejectionReasons).toEqual([
        AlphaGateRejectionReason.ShortDisplayedBidDepthInsufficient,
        AlphaGateRejectionReason.ShortRewardRiskInDeadZone,
      ])
      expect(
        Result.isSuccess(
          Schema.decodeUnknownResult(FreePlanAlphaAdmissionDecisionSchema, strictParseOptions)(decision),
        ),
      ).toBe(true)
    })

    it('rejects schema-invalid candidate payloads with JevContractError', () => {
      expect(
        Result.isFailure(
          decodeFreePlanAlphaGateCandidate({
            side: AlphaGateSide.Short,
            entryLimitPriceMicros: '0',
            stopPriceMicros: '101000000',
            profitLimitPriceMicros: '99000000',
            plannedTargetQuantityAtoms: '100000000000',
            displayedBidQuantityAtoms: '100000000000',
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          evaluateFreePlanAlphaAdmission({
            side: 'BUY', // invalid enum literal
            entryLimitPriceMicros: '100000000',
            stopPriceMicros: '99000000',
            profitLimitPriceMicros: '100200000',
            plannedTargetQuantityAtoms: '100000000000',
            displayedBidQuantityAtoms: '100000000000',
          }),
        ),
      ).toBe(true)
    })
  })

  describe('property-based invariants', () => {
    it('property: short bid-depth gate matches exact rational inequality for arbitrary BigInt quantities', () => {
      fc.assert(
        fc.property(
          fc.bigInt({ min: 1n, max: 10_000_000_000_000_000n }),
          fc.bigInt({ min: 0n, max: 20_000_000_000_000_000n }),
          fc.integer({ min: 1, max: 10_000 }),
          (planned, displayed, minBps) => {
            const res = evaluateShortDisplayedBidDepthGate({
              side: AlphaGateSide.Short,
              plannedTargetQuantityAtoms: planned,
              displayedBidQuantityAtoms: displayed,
              minimumShortBidDepthCoverageBps: minBps,
            })
            const expected = displayed > 0n && displayed * 10_000n >= planned * BigInt(minBps)
            expect(res.applicable).toBe(true)
            expect(res.admitted).toBe(expected)
            expect(res.rejectionReason).toBe(
              expected ? null : AlphaGateRejectionReason.ShortDisplayedBidDepthInsufficient,
            )
          },
        ),
        { numRuns: 250 },
      )
    })

    it('property: side-specific payoff geometry gate matches exact BigInt cross-multiplication on both sides', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(AlphaGateSide.Long, AlphaGateSide.Short),
          fc.bigInt({ min: 10_000_000n, max: 1_000_000_000n }),
          fc.bigInt({ min: 1n, max: 5_000_000n }),
          fc.bigInt({ min: 1n, max: 5_000_000n }),
          (side, entry, stopDist, targetDist) => {
            const stop = side === AlphaGateSide.Long ? entry - stopDist : entry + stopDist
            const target = side === AlphaGateSide.Long ? entry + targetDist : entry - targetDist
            const res = evaluateSideSpecificPayoffGeometryGate({
              side,
              entryLimitPriceMicros: entry,
              stopPriceMicros: stop,
              profitLimitPriceMicros: target,
            })
            const expected =
              side === AlphaGateSide.Long
                ? targetDist * 10_000n < stopDist * 2_500n
                : !(targetDist * 10_000n >= stopDist * 5_000n && targetDist * 10_000n < stopDist * 10_000n)
            expect(res.admitted).toBe(expected)
            expect(res.targetDistanceMicros).toBe(targetDist.toString())
            expect(res.stopDistanceMicros).toBe(stopDist.toString())
          },
        ),
        { numRuns: 250 },
      )
    })

    it('property: composed admission decision is deterministic, schema-valid, and hash-bound', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(AlphaGateSide.Long, AlphaGateSide.Short),
          fc.bigInt({ min: 10_000_000n, max: 500_000_000n }),
          fc.bigInt({ min: 1n, max: 5_000_000n }),
          fc.bigInt({ min: 1n, max: 5_000_000n }),
          fc.bigInt({ min: 1n, max: 1_000_000_000_000n }),
          fc.bigInt({ min: 0n, max: 2_000_000_000_000n }),
          (side, entry, stopDist, targetDist, planned, displayed) => {
            const candidate = {
              side,
              entryLimitPriceMicros: entry.toString(),
              stopPriceMicros: (side === AlphaGateSide.Long ? entry - stopDist : entry + stopDist).toString(),
              profitLimitPriceMicros: (side === AlphaGateSide.Long
                ? entry + targetDist
                : entry - targetDist
              ).toString(),
              plannedTargetQuantityAtoms: planned.toString(),
              displayedBidQuantityAtoms: displayed.toString(),
            }
            const first = Result.getOrThrow(evaluateFreePlanAlphaAdmission(candidate))
            const second = Result.getOrThrow(evaluateFreePlanAlphaAdmission(candidate))
            expect(first).toEqual(second)
            expect(
              Result.isSuccess(
                Schema.decodeUnknownResult(FreePlanAlphaAdmissionDecisionSchema, strictParseOptions)(first),
              ),
            ).toBe(true)
          },
        ),
        { numRuns: 150 },
      )
    })
  })
})
