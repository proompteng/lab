import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import {
  RiskParityBindingConstraint,
  RiskParityRejectionReason,
  RiskParitySide,
  RiskParitySizingDecisionSchema,
  conservativeRiskParitySizingPolicy,
  conservativeRiskParitySizingPolicyHash,
  decodeRiskParitySizingCandidate,
  decodeRiskParitySizingPolicy,
  defaultRiskParitySizingPolicy,
  defaultRiskParitySizingPolicyHash,
  evaluateEffectiveStopFloorGuard,
  evaluateRiskParityEntrySizing,
  riskParitySizingPolicyHash,
} from './risk-parity-sizing'

describe('inverse-stop-distance risk-parity sizing and post-drift stop guard', () => {
  it('validates default and conservative presets with deterministic canonical SHA-256 hashes', () => {
    const decodedDefault = Result.getOrThrow(decodeRiskParitySizingPolicy(defaultRiskParitySizingPolicy))
    const decodedConservative = Result.getOrThrow(decodeRiskParitySizingPolicy(conservativeRiskParitySizingPolicy))

    expect(decodedDefault).toEqual(defaultRiskParitySizingPolicy)
    expect(decodedConservative).toEqual(conservativeRiskParitySizingPolicy)
    expect(defaultRiskParitySizingPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(conservativeRiskParitySizingPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(defaultRiskParitySizingPolicyHash).not.toBe(conservativeRiskParitySizingPolicyHash)
    expect(Result.getOrThrow(riskParitySizingPolicyHash(decodedDefault))).toBe(defaultRiskParitySizingPolicyHash)
    expect(Result.getOrThrow(riskParitySizingPolicyHash(decodedConservative))).toBe(
      conservativeRiskParitySizingPolicyHash,
    )
  })

  it('rejects malformed policies (inverted bounds, out-of-range bps, floats, excess fields)', () => {
    expect(
      Result.isFailure(
        decodeRiskParitySizingPolicy({
          ...defaultRiskParitySizingPolicy,
          minimumWeightBps: 2_500,
          maximumWeightBps: 2_000,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRiskParitySizingPolicy({
          ...defaultRiskParitySizingPolicy,
          minimumPlanStopBps: 12,
          minimumEffectiveStopBps: 15,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRiskParitySizingPolicy({
          ...defaultRiskParitySizingPolicy,
          riskBudgetBps: 0,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRiskParitySizingPolicy({
          ...defaultRiskParitySizingPolicy,
          riskBudgetBps: 1_001,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRiskParitySizingPolicy({
          ...defaultRiskParitySizingPolicy,
          maximumWeightBps: 10_001,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRiskParitySizingPolicy({
          ...defaultRiskParitySizingPolicy,
          riskBudgetBps: 12.5,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRiskParitySizingPolicy({
          ...defaultRiskParitySizingPolicy,
          extraField: true,
        }),
      ),
    ).toBe(true)
  })

  describe('post-drift effective stop floor guard', () => {
    it('enforces exact 15.00 bps BigInt boundary without float truncation drift', () => {
      // Entry $100.00, stop $99.85 -> exact 15.00 bps stop distance (admitted)
      const exactPass = evaluateEffectiveStopFloorGuard({
        side: RiskParitySide.Long,
        plannedEntryPriceMicros: 100_000_000n,
        effectiveEntryPriceMicros: 100_000_000n,
        stopPriceMicros: 99_850_000n,
      })
      expect(exactPass.admitted).toBe(true)
      expect(exactPass.rejectionReason).toBeNull()
      expect(exactPass.effectiveStopBpsFloor).toBe('15')
      expect(exactPass.adverseDriftTowardStopBpsFloor).toBe('0')

      // 1 micro tighter ($99.850001 -> 149,999 micros < 150,000 micros) -> rejected
      const oneMicroTighter = evaluateEffectiveStopFloorGuard({
        side: RiskParitySide.Long,
        plannedEntryPriceMicros: 100_000_000n,
        effectiveEntryPriceMicros: 100_000_000n,
        stopPriceMicros: 99_850_001n,
      })
      expect(oneMicroTighter.admitted).toBe(false)
      expect(oneMicroTighter.rejectionReason).toBe(RiskParityRejectionReason.PlanStopBelowFloor)
      expect(oneMicroTighter.effectiveStopBpsFloor).toBe('14')
    })

    it('rejects live 2026-12-11 10:29 INTC post-drift stop collapse (27.6 bps -> 7.4 bps)', () => {
      // Live trade: INTC SHORT plan limit $54.35, stop $54.50 (27.59 bps), filled at $54.46 (7.34 bps left to stop)
      const intcDrift = evaluateEffectiveStopFloorGuard({
        side: RiskParitySide.Short,
        plannedEntryPriceMicros: 54_350_000n,
        effectiveEntryPriceMicros: 54_460_000n,
        stopPriceMicros: 54_500_000n,
      })
      expect(intcDrift.admitted).toBe(false)
      expect(intcDrift.rejectionReason).toBe(RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor)
      expect(intcDrift.plannedStopDistanceMicros).toBe('150000')
      expect(intcDrift.effectiveStopDistanceMicros).toBe('40000')
      expect(intcDrift.plannedStopBpsFloor).toBe('27')
      expect(intcDrift.effectiveStopBpsFloor).toBe('7')
      expect(intcDrift.adverseDriftTowardStopBpsFloor).toBe('20')
    })

    it('fails closed on crossed stops, non-positive prices, and invalid floor policy', () => {
      // Live 2026-12-07 19:09 INTC: effective fill reached stop price (0 bps remaining)
      expect(
        evaluateEffectiveStopFloorGuard({
          side: RiskParitySide.Short,
          plannedEntryPriceMicros: 54_000_000n,
          effectiveEntryPriceMicros: 54_120_000n,
          stopPriceMicros: 54_120_000n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: RiskParityRejectionReason.InvalidBracketGeometry })

      // Inverted long stop above entry
      expect(
        evaluateEffectiveStopFloorGuard({
          side: RiskParitySide.Long,
          plannedEntryPriceMicros: 100_000_000n,
          effectiveEntryPriceMicros: 100_000_000n,
          stopPriceMicros: 100_500_000n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: RiskParityRejectionReason.InvalidBracketGeometry })

      // Non-positive price
      expect(
        evaluateEffectiveStopFloorGuard({
          side: RiskParitySide.Long,
          plannedEntryPriceMicros: 0n,
          effectiveEntryPriceMicros: 100_000_000n,
          stopPriceMicros: 99_000_000n,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: RiskParityRejectionReason.InvalidInput })

      // Invalid policy floor
      expect(
        evaluateEffectiveStopFloorGuard({
          side: RiskParitySide.Long,
          plannedEntryPriceMicros: 100_000_000n,
          effectiveEntryPriceMicros: 100_000_000n,
          stopPriceMicros: 99_000_000n,
          minimumPlanStopBps: 10,
          minimumEffectiveStopBps: 15,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: RiskParityRejectionReason.InvalidPolicy })
    })
  })

  describe('inverse-stop-distance risk-parity sizing on live v44 episodes', () => {
    it('preserves full 20% allocation on tight-stop winners (2026-12-11 09:55 NFLX 31.6 bps stop)', () => {
      const decision = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Short,
          equityMicros: '92951330000', // $92,951.33
          plannedEntryPriceMicros: '60050000', // $60.05
          effectiveEntryPriceMicros: '60050000',
          stopPriceMicros: '60240000', // $60.24 (+31.6 bps)
        }),
      )
      expect(decision.admitted).toBe(true)
      expect(decision.rejectionReasons).toEqual([])
      expect(decision.bindingConstraint).toBe(RiskParityBindingConstraint.MaxWeight)
      expect(decision.targetQuantityAtoms).toBe('309000000000') // Full 309 shares preserved
      expect(BigInt(decision.estimatedStopLossMicros) <= BigInt(decision.riskBudgetMicros)).toBe(true)
      expect(
        Result.isSuccess(Schema.decodeUnknownResult(RiskParitySizingDecisionSchema, strictParseOptions)(decision)),
      ).toBe(true)
    })

    it('scales down wide-stop tail-risk entries (2026-12-11 10:02 NVDA 88.2 bps, 2026-11-27 GOOGL 166.2 bps)', () => {
      // 2026-12-11 10:02 NVDA: entry $124.71, stop $125.81 ($1.10/sh = 88.2 bps), equity $93,004.54
      // Equal-notional took 149 shares (-$154.02); risk-parity (12 bps = $111.60) sizes to 101 shares ($111.10 max stop loss)
      const nvda = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Short,
          equityMicros: '93004540000',
          plannedEntryPriceMicros: '124710000',
          effectiveEntryPriceMicros: '124710000',
          stopPriceMicros: '125810000',
        }),
      )
      expect(nvda.admitted).toBe(true)
      expect(nvda.bindingConstraint).toBe(RiskParityBindingConstraint.RiskBudget)
      expect(nvda.targetQuantityAtoms).toBe('101000000000') // 101 shares instead of 149
      expect(nvda.estimatedStopLossMicros).toBe('111100000') // $111.10 <= $111.605448 risk budget
      expect(nvda.riskBudgetExceededByMinWeightFloor).toBe(false)

      // Conservative 10 bps preset sizes NVDA to 84 shares ($92.40 max stop loss)
      const nvdaConservative = Result.getOrThrow(
        evaluateRiskParityEntrySizing(
          {
            side: RiskParitySide.Short,
            equityMicros: '93004540000',
            plannedEntryPriceMicros: '124710000',
            effectiveEntryPriceMicros: '124710000',
            stopPriceMicros: '125810000',
          },
          conservativeRiskParitySizingPolicy,
        ),
      )
      expect(nvdaConservative.admitted).toBe(true)
      expect(nvdaConservative.targetQuantityAtoms).toBe('84000000000')
      expect(nvdaConservative.estimatedStopLossMicros).toBe('92400000')

      // 2026-11-27 GOOGL: entry $271.00, stop $275.50 ($4.50/sh = 166.1 bps), equity $93,052
      // Equal-notional took 103 shares (-$489.26); risk-parity sizes to 24 shares ($108.00 max stop loss)
      const googl = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Short,
          equityMicros: '93052000000',
          plannedEntryPriceMicros: '271000000',
          effectiveEntryPriceMicros: '271000000',
          stopPriceMicros: '275500000',
        }),
      )
      expect(googl.admitted).toBe(true)
      expect(googl.bindingConstraint).toBe(RiskParityBindingConstraint.RiskBudget)
      expect(googl.targetQuantityAtoms).toBe('24000000000') // 24 shares instead of 103
      expect(googl.estimatedStopLossMicros).toBe('108000000')
    })

    it('never scales up when inference drift compresses stop distance, and rejects below 15 bps', () => {
      // Planned stop $1.00 (100 bps), live entry drifted $0.40 toward stop so effective stop is $0.60 (60 bps).
      // Must still size using max(planned=$1.00, effective=$0.60) = $1.00 so adverse drift does not enlarge size.
      const drifted = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Short,
          equityMicros: '100000000000', // $100k -> 12 bps risk budget = $120
          plannedEntryPriceMicros: '100000000',
          effectiveEntryPriceMicros: '100400000',
          stopPriceMicros: '101000000',
        }),
      )
      expect(drifted.admitted).toBe(true)
      expect(drifted.sizingStopDistanceMicros).toBe('1000000')
      expect(drifted.targetQuantityAtoms).toBe('120000000000') // 120 shares (not 200 shares!)

      // Post-drift collapse below 15 bps (2026-12-11 10:29 INTC) fails closed with 0 target quantity
      const collapsed = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Short,
          equityMicros: '92807260000',
          plannedEntryPriceMicros: '54350000',
          effectiveEntryPriceMicros: '54460000',
          stopPriceMicros: '54500000',
        }),
      )
      expect(collapsed.admitted).toBe(false)
      expect(collapsed.rejectionReasons).toEqual([RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor])
      expect(collapsed.bindingConstraint).toBe(RiskParityBindingConstraint.None)
      expect(collapsed.targetQuantityAtoms).toBe('0')
      expect(
        Result.isSuccess(Schema.decodeUnknownResult(RiskParitySizingDecisionSchema, strictParseOptions)(collapsed)),
      ).toBe(true)
    })

    it('enforces gross-exposure headroom, short displayed bid depth, min-weight floor, and zero-qty fail-closed', () => {
      // Gross exposure headroom caps below both risk budget and max weight
      const grossCapped = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Long,
          equityMicros: '100000000000', // $100k
          plannedEntryPriceMicros: '100000000', // $100
          effectiveEntryPriceMicros: '100000000',
          stopPriceMicros: '99700000', // 30 bps stop
          remainingGrossExposureMicros: '5050000000', // $5,050 headroom -> 50 shares
        }),
      )
      expect(grossCapped.admitted).toBe(true)
      expect(grossCapped.bindingConstraint).toBe(RiskParityBindingConstraint.GrossExposure)
      expect(grossCapped.targetQuantityAtoms).toBe('50000000000')

      // Short displayed bid depth caps shorts, while longs ignore displayedBidQuantityAtoms
      const shortBidCapped = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Short,
          equityMicros: '100000000000',
          plannedEntryPriceMicros: '100000000',
          effectiveEntryPriceMicros: '100000000',
          stopPriceMicros: '100300000',
          displayedBidQuantityAtoms: '75500000000', // 75.5 shares -> quantized down to 75 whole shares
        }),
      )
      expect(shortBidCapped.admitted).toBe(true)
      expect(shortBidCapped.bindingConstraint).toBe(RiskParityBindingConstraint.ShortBidDepth)
      expect(shortBidCapped.targetQuantityAtoms).toBe('75000000000')

      const longIgnoresBid = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Long,
          equityMicros: '100000000000',
          plannedEntryPriceMicros: '100000000',
          effectiveEntryPriceMicros: '100000000',
          stopPriceMicros: '99700000',
          displayedBidQuantityAtoms: '10000000000',
        }),
      )
      expect(longIgnoresBid.admitted).toBe(true)
      expect(longIgnoresBid.bindingConstraint).toBe(RiskParityBindingConstraint.MaxWeight)
      expect(longIgnoresBid.targetQuantityAtoms).toBe('200000000000')

      // Positive minimumWeightBps lifts ultra-wide stop up to min floor and flags riskBudgetExceededByMinWeightFloor
      const floored = Result.getOrThrow(
        evaluateRiskParityEntrySizing(
          {
            side: RiskParitySide.Long,
            equityMicros: '100000000000', // $100k, riskBudget=$120, minWeight 5% = $5k (50 sh)
            plannedEntryPriceMicros: '100000000',
            effectiveEntryPriceMicros: '100000000',
            stopPriceMicros: '96000000', // 400 bps ($4/sh) -> risk-capped = 30 sh < 50 sh min floor
          },
          { ...defaultRiskParitySizingPolicy, minimumWeightBps: 500 },
        ),
      )
      expect(floored.admitted).toBe(true)
      expect(floored.bindingConstraint).toBe(RiskParityBindingConstraint.MinWeightFloor)
      expect(floored.targetQuantityAtoms).toBe('50000000000')
      expect(floored.estimatedStopLossMicros).toBe('200000000') // $200 > $120 risk budget
      expect(floored.riskBudgetExceededByMinWeightFloor).toBe(true)

      // Zero allocated quantity fails closed
      const zeroQty = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Short,
          equityMicros: '100000000000',
          plannedEntryPriceMicros: '100000000',
          effectiveEntryPriceMicros: '100000000',
          stopPriceMicros: '100500000',
          displayedBidQuantityAtoms: '500000000', // 0.5 shares < 1 share increment -> 0 shares
        }),
      )
      expect(zeroQty.admitted).toBe(false)
      expect(zeroQty.rejectionReasons).toEqual([RiskParityRejectionReason.ZeroAllocatedQuantity])
      expect(zeroQty.targetQuantityAtoms).toBe('0')
    })

    it('detects tampered decisionHash and rejects malformed candidate inputs', () => {
      const valid = Result.getOrThrow(
        evaluateRiskParityEntrySizing({
          side: RiskParitySide.Long,
          equityMicros: '100000000000',
          plannedEntryPriceMicros: '100000000',
          effectiveEntryPriceMicros: '100000000',
          stopPriceMicros: '99500000',
        }),
      )
      const tampered = {
        ...valid,
        decisionHash: valid.decisionHash === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64),
      }
      expect(
        Result.isFailure(Schema.decodeUnknownResult(RiskParitySizingDecisionSchema, strictParseOptions)(tampered)),
      ).toBe(true)

      expect(
        Result.isFailure(
          decodeRiskParitySizingCandidate({
            side: RiskParitySide.Long,
            equityMicros: '0',
            plannedEntryPriceMicros: '100000000',
            effectiveEntryPriceMicros: '100000000',
            stopPriceMicros: '99500000',
          }),
        ),
      ).toBe(true)
    })
  })

  describe('property-based invariants', () => {
    it('property: post-drift effective stop floor matches exact BigInt rational inequalities', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(RiskParitySide.Long, RiskParitySide.Short),
          fc.bigInt({ min: 10_000_000n, max: 1_000_000_000n }),
          fc.bigInt({ min: 1n, max: 5_000_000n }),
          fc.bigInt({ min: -4_000_000n, max: 4_000_000n }),
          fc.integer({ min: 5, max: 100 }),
          fc.integer({ min: 5, max: 100 }),
          (side, planEntry, planStopDist, drift, a, b) => {
            const minEffBps = Math.min(a, b)
            const minPlanBps = Math.max(a, b)
            const stop = side === RiskParitySide.Long ? planEntry - planStopDist : planEntry + planStopDist
            const effEntry = planEntry + drift
            if (effEntry <= 0n || stop <= 0n) return

            const res = evaluateEffectiveStopFloorGuard({
              side,
              plannedEntryPriceMicros: planEntry,
              effectiveEntryPriceMicros: effEntry,
              stopPriceMicros: stop,
              minimumPlanStopBps: minPlanBps,
              minimumEffectiveStopBps: minEffBps,
            })

            const effStopDist = side === RiskParitySide.Long ? effEntry - stop : stop - effEntry
            if (effStopDist <= 0n) {
              expect(res.admitted).toBe(false)
              expect(res.rejectionReason).toBe(RiskParityRejectionReason.InvalidBracketGeometry)
              return
            }

            const planOk = planStopDist * 10_000n >= planEntry * BigInt(minPlanBps)
            const effOk = effStopDist * 10_000n >= effEntry * BigInt(minEffBps)
            expect(res.admitted).toBe(planOk && effOk)
            if (!planOk) expect(res.rejectionReason).toBe(RiskParityRejectionReason.PlanStopBelowFloor)
            else if (!effOk)
              expect(res.rejectionReason).toBe(RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor)
            else expect(res.rejectionReason).toBeNull()
          },
        ),
        { numRuns: 250 },
      )
    })

    it('property: unconditional risk-budget, weight, gross-exposure, liquidity, and monotonicity invariants', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(RiskParitySide.Long, RiskParitySide.Short),
          fc.bigInt({ min: 10_000_000_000n, max: 5_000_000_000_000n }), // $10k – $5M equity
          fc.bigInt({ min: 10_000_000n, max: 500_000_000n }), // $10 – $500 price
          fc.bigInt({ min: 200_000n, max: 25_000_000n }), // stop distance
          fc.bigInt({ min: 1n, max: 10_000_000n }), // extra stop widening for monotonicity
          fc.bigInt({ min: 0n, max: 500_000_000_000n }), // optional gross exposure headroom
          fc.bigInt({ min: 0n, max: 5_000_000_000_000n }), // optional displayed bid depth
          (side, equity, entry, stopDist, extraStop, grossHeadroom, bidDepth) => {
            const stop = side === RiskParitySide.Long ? entry - stopDist : entry + stopDist
            const widerStop = side === RiskParitySide.Long ? stop - extraStop : stop + extraStop
            if (stop <= 0n || widerStop <= 0n) return

            const candidate = {
              side,
              equityMicros: equity.toString(),
              plannedEntryPriceMicros: entry.toString(),
              effectiveEntryPriceMicros: entry.toString(),
              stopPriceMicros: stop.toString(),
              remainingGrossExposureMicros: grossHeadroom.toString(),
              displayedBidQuantityAtoms: bidDepth.toString(),
            }
            const decision = Result.getOrThrow(evaluateRiskParityEntrySizing(candidate))
            const widerDecision = Result.getOrThrow(
              evaluateRiskParityEntrySizing({
                ...candidate,
                stopPriceMicros: widerStop.toString(),
              }),
            )

            expect(
              Result.isSuccess(
                Schema.decodeUnknownResult(RiskParitySizingDecisionSchema, strictParseOptions)(decision),
              ),
            ).toBe(true)

            const qty = BigInt(decision.targetQuantityAtoms)
            const widerQty = BigInt(widerDecision.targetQuantityAtoms)
            expect(qty % quantityScale).toBe(0n)

            if (decision.admitted) {
              // Unconditional BigInt invariants when minimumWeightBps === 0
              expect(BigInt(decision.estimatedStopLossMicros) <= BigInt(decision.riskBudgetMicros)).toBe(true)
              expect(decision.riskBudgetExceededByMinWeightFloor).toBe(false)
              expect(BigInt(decision.targetNotionalMicros) <= BigInt(decision.maxWeightNotionalMicros)).toBe(true)
              expect(BigInt(decision.targetNotionalMicros) <= grossHeadroom).toBe(true)
              if (side === RiskParitySide.Short) {
                expect(qty <= bidDepth).toBe(true)
              }
              // Widening stop distance can never increase allocated quantity
              if (widerDecision.admitted) {
                expect(widerQty <= qty).toBe(true)
              }
            }
          },
        ),
        { numRuns: 200 },
      )
    })
  })
})
