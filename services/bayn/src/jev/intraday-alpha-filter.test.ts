import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { type Fill, type Order, OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import {
  IntradayAlphaFilterDecisionSchema,
  IntradayAlphaFilterRejectionReason,
  IntradayAlphaSetup,
  IntradayAlphaSide,
  decodeIntradayAlphaFilterCandidate,
  decodeIntradayAlphaFilterPolicy,
  defaultIntradayAlphaFilterPolicy,
  defaultIntradayAlphaFilterPolicyHash,
  evaluateIntradayAlphaFilter,
  evaluateModeledRewardRiskDeadZoneGate,
  evaluateSetupEligibilityGate,
  evaluateTimedPostStopCooldownGate,
  intradayAlphaFilterPolicyHash,
  latestSameSideStopTimestamp,
  timedCooldownIntradayAlphaFilterPolicy,
  timedCooldownIntradayAlphaFilterPolicyHash,
} from './intraday-alpha-filter'

describe('intraday alpha filter (Dec 11 EOD 10-session empirical gate)', () => {
  it('validates default and timed-cooldown presets with deterministic SHA-256 hashes', () => {
    const decodedDefault = Result.getOrThrow(decodeIntradayAlphaFilterPolicy(defaultIntradayAlphaFilterPolicy))
    const decodedTimed = Result.getOrThrow(decodeIntradayAlphaFilterPolicy(timedCooldownIntradayAlphaFilterPolicy))

    expect(decodedDefault).toEqual(defaultIntradayAlphaFilterPolicy)
    expect(decodedTimed).toEqual(timedCooldownIntradayAlphaFilterPolicy)
    expect(defaultIntradayAlphaFilterPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(timedCooldownIntradayAlphaFilterPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(defaultIntradayAlphaFilterPolicyHash).not.toBe(timedCooldownIntradayAlphaFilterPolicyHash)
    expect(Result.getOrThrow(intradayAlphaFilterPolicyHash(decodedDefault))).toBe(defaultIntradayAlphaFilterPolicyHash)
    expect(Result.getOrThrow(intradayAlphaFilterPolicyHash(decodedTimed))).toBe(
      timedCooldownIntradayAlphaFilterPolicyHash,
    )
  })

  it('rejects malformed policies (unsorted or duplicate setups, inverted RR bounds, out-of-range fields)', () => {
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          excludedSetups: [IntradayAlphaSetup.Orb30BreakdownShort, IntradayAlphaSetup.BaseBreakdown],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          excludedSetups: [IntradayAlphaSetup.BaseBreakdown, IntradayAlphaSetup.BaseBreakdown],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          excludedModeledRewardRiskMinInclusiveBps: 5_000,
          excludedModeledRewardRiskMaxExclusiveBps: 5_000,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          excludedModeledRewardRiskMinInclusiveBps: 6_000,
          excludedModeledRewardRiskMaxExclusiveBps: 5_000,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          minimumShortBidDepthCoverageBps: 0,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          minimumShortBidDepthCoverageBps: 10_001,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          postStopCooldownMs: -1,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          postStopCooldownMs: 86_400_001,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntradayAlphaFilterPolicy({
          ...defaultIntradayAlphaFilterPolicy,
          extraField: true,
        }),
      ),
    ).toBe(true)
  })

  describe('evaluateSetupEligibilityGate', () => {
    it('admits aligned non-excluded setups and rejects breakdown setups or side/setup mismatches', () => {
      expect(
        evaluateSetupEligibilityGate({
          side: IntradayAlphaSide.Short,
          setup: IntradayAlphaSetup.ResistanceRejection,
        }),
      ).toEqual({ admitted: true, rejectionReason: null })

      expect(
        evaluateSetupEligibilityGate({
          side: IntradayAlphaSide.Long,
          setup: IntradayAlphaSetup.BaseBreakout,
        }),
      ).toEqual({ admitted: true, rejectionReason: null })

      expect(
        evaluateSetupEligibilityGate({
          side: IntradayAlphaSide.Long,
          setup: IntradayAlphaSetup.SupportRecovery,
        }),
      ).toEqual({ admitted: true, rejectionReason: null })

      expect(
        evaluateSetupEligibilityGate({
          side: IntradayAlphaSide.Short,
          setup: IntradayAlphaSetup.BaseBreakdown,
        }),
      ).toEqual({ admitted: false, rejectionReason: IntradayAlphaFilterRejectionReason.SetupExcluded })

      expect(
        evaluateSetupEligibilityGate({
          side: IntradayAlphaSide.Short,
          setup: IntradayAlphaSetup.Orb30BreakdownShort,
        }),
      ).toEqual({ admitted: false, rejectionReason: IntradayAlphaFilterRejectionReason.SetupExcluded })

      expect(
        evaluateSetupEligibilityGate({
          side: IntradayAlphaSide.Long,
          setup: IntradayAlphaSetup.ResistanceRejection,
        }),
      ).toEqual({ admitted: false, rejectionReason: IntradayAlphaFilterRejectionReason.SideSetupMismatch })

      expect(
        evaluateSetupEligibilityGate({
          side: IntradayAlphaSide.Short,
          setup: IntradayAlphaSetup.BaseBreakout,
        }),
      ).toEqual({ admitted: false, rejectionReason: IntradayAlphaFilterRejectionReason.SideSetupMismatch })
    })
  })

  describe('evaluateModeledRewardRiskDeadZoneGate', () => {
    it('enforces exact BigInt half-open [0.25, 0.50) dead-zone boundaries with zero float drift', () => {
      // 1 micro below 0.25 (24,999,999 / 100,000,000 = 0.24999999) -> ADMITTED
      const justBelowMin = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 24_999_999n,
        modeledLossMicros: 100_000_000n,
      })
      expect(justBelowMin.admitted).toBe(true)
      expect(justBelowMin.rejectionReason).toBeNull()
      expect(justBelowMin.modeledRewardRiskBpsFloor).toBe('2499')

      // Exact 0.25 (25,000,000 / 100,000,000) -> REJECTED (inclusive lower bound)
      const exactMin = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 25_000_000n,
        modeledLossMicros: 100_000_000n,
      })
      expect(exactMin.admitted).toBe(false)
      expect(exactMin.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone)
      expect(exactMin.modeledRewardRiskBpsFloor).toBe('2500')

      // 1 micro below 0.50 (49,999,999 / 100,000,000) -> REJECTED
      const justBelowMax = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 49_999_999n,
        modeledLossMicros: 100_000_000n,
      })
      expect(justBelowMax.admitted).toBe(false)
      expect(justBelowMax.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone)
      expect(justBelowMax.modeledRewardRiskBpsFloor).toBe('4999')

      // Exact 0.50 (50,000,000 / 100,000,000) -> ADMITTED (exclusive upper bound)
      const exactMax = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 50_000_000n,
        modeledLossMicros: 100_000_000n,
      })
      expect(exactMax.admitted).toBe(true)
      expect(exactMax.rejectionReason).toBeNull()
      expect(exactMax.modeledRewardRiskBpsFloor).toBe('5000')
    })

    it('fails closed on non-positive modeled economics or invalid policy bounds', () => {
      expect(
        evaluateModeledRewardRiskDeadZoneGate({
          modeledGainMicros: 0n,
          modeledLossMicros: 100_000_000n,
        }).rejectionReason,
      ).toBe(IntradayAlphaFilterRejectionReason.InvalidCandidate)

      expect(
        evaluateModeledRewardRiskDeadZoneGate({
          modeledGainMicros: 50_000_000n,
          modeledLossMicros: 0n,
        }).rejectionReason,
      ).toBe(IntradayAlphaFilterRejectionReason.InvalidCandidate)

      expect(
        evaluateModeledRewardRiskDeadZoneGate({
          modeledGainMicros: 50_000_000n,
          modeledLossMicros: 100_000_000n,
          excludedMinInclusiveBps: 5_000,
          excludedMaxExclusiveBps: 5_000,
        }).rejectionReason,
      ).toBe(IntradayAlphaFilterRejectionReason.InvalidPolicy)
    })
  })

  describe('evaluateTimedPostStopCooldownGate & latestSameSideStopTimestamp', () => {
    it('enforces exact nanosecond 15m cooldown boundaries and fails closed on future timestamps', () => {
      const stopAt = '2026-12-11T15:46:10.000000000Z'

      // Disabled cooldown (0 ms) always admits
      expect(
        evaluateTimedPostStopCooldownGate({
          evaluatedAt: '2026-12-11T15:47:00.000Z',
          lastSameSideStopAt: stopAt,
          cooldownMs: 0,
        }),
      ).toEqual({
        applicable: false,
        admitted: true,
        rejectionReason: null,
        cooldownMs: 0,
        elapsedMsFloor: null,
      })

      // 1 nanosecond short of 15 minutes (16:01:09.999999999Z) -> REJECTED
      const oneNanoShort = evaluateTimedPostStopCooldownGate({
        evaluatedAt: '2026-12-11T16:01:09.999999999Z',
        lastSameSideStopAt: stopAt,
        cooldownMs: 900_000,
      })
      expect(oneNanoShort.admitted).toBe(false)
      expect(oneNanoShort.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.PostStopCooldownActive)
      expect(oneNanoShort.elapsedMsFloor).toBe('899999')

      // Exact 15 minutes (16:01:10.000000000Z) -> ADMITTED
      const exactExpiry = evaluateTimedPostStopCooldownGate({
        evaluatedAt: '2026-12-11T16:01:10.000000000Z',
        lastSameSideStopAt: stopAt,
        cooldownMs: 900_000,
      })
      expect(exactExpiry.admitted).toBe(true)
      expect(exactExpiry.rejectionReason).toBeNull()
      expect(exactExpiry.elapsedMsFloor).toBe('900000')

      // Future stop timestamp -> FAIL CLOSED
      const futureStop = evaluateTimedPostStopCooldownGate({
        evaluatedAt: '2026-12-11T15:46:09.999999999Z',
        lastSameSideStopAt: stopAt,
        cooldownMs: 900_000,
      })
      expect(futureStop.admitted).toBe(false)
      expect(futureStop.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.InvalidCooldownTimestamp)
    })

    it('derives latest same-session same-side STOP_LIMIT timestamp while ignoring opposite side, limit exits, and prior sessions', () => {
      const accountId = 'acct-1'
      const observedAt = '2026-12-11T17:00:00.000Z'
      const orders: readonly Order[] = [
        makeOrder({
          accountId,
          brokerOrderId: 'stop-long-1',
          symbol: 'INTC',
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          observedAt,
        }),
        makeOrder({
          accountId,
          brokerOrderId: 'stop-long-2',
          symbol: 'INTC',
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          observedAt,
        }),
        makeOrder({
          accountId,
          brokerOrderId: 'stop-short-1',
          symbol: 'INTC',
          side: OrderSide.Buy,
          orderType: OrderType.StopLimit,
          observedAt,
        }),
        makeOrder({
          accountId,
          brokerOrderId: 'limit-long-tp',
          symbol: 'INTC',
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          observedAt,
        }),
        makeOrder({
          accountId,
          brokerOrderId: 'stop-long-prev-day',
          symbol: 'INTC',
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          observedAt,
        }),
      ]
      const fills: readonly Fill[] = [
        makeFill({
          accountId,
          fillId: 'f1',
          brokerOrderId: 'stop-long-1',
          symbol: 'INTC',
          side: OrderSide.Sell,
          occurredAt: '2026-12-11T15:46:10.000Z',
        }),
        makeFill({
          accountId,
          fillId: 'f2',
          brokerOrderId: 'stop-long-2',
          symbol: 'INTC',
          side: OrderSide.Sell,
          occurredAt: '2026-12-11T16:12:05.123Z',
        }),
        makeFill({
          accountId,
          fillId: 'f3',
          brokerOrderId: 'stop-short-1',
          symbol: 'INTC',
          side: OrderSide.Buy,
          occurredAt: '2026-12-11T16:30:00.000Z',
        }),
        makeFill({
          accountId,
          fillId: 'f4',
          brokerOrderId: 'limit-long-tp',
          symbol: 'INTC',
          side: OrderSide.Sell,
          occurredAt: '2026-12-11T16:45:00.000Z',
        }),
        makeFill({
          accountId,
          fillId: 'f5',
          brokerOrderId: 'stop-long-prev-day',
          symbol: 'INTC',
          side: OrderSide.Sell,
          occurredAt: '2026-12-10T20:10:00.000Z',
        }),
      ]

      expect(
        latestSameSideStopTimestamp({
          orders,
          fills,
          sessionDate: '2026-12-11',
          symbol: 'INTC',
          side: IntradayAlphaSide.Long,
        }),
      ).toBe('2026-12-11T16:12:05.123Z')

      expect(
        latestSameSideStopTimestamp({
          orders,
          fills,
          sessionDate: '2026-12-11',
          symbol: 'INTC',
          side: IntradayAlphaSide.Short,
        }),
      ).toBe('2026-12-11T16:30:00.000Z')

      expect(
        latestSameSideStopTimestamp({
          orders,
          fills,
          sessionDate: '2026-12-11',
          symbol: 'NVDA',
          side: IntradayAlphaSide.Short,
        }),
      ).toBeNull()
    })
  })

  describe('2026-12-11 live EOD out-of-sample regression fixtures', () => {
    it('rejects Dec 11 Trade #2 NVDA SHORT (-$154.02, modeled_rr = 0.4581 in dead-zone)', () => {
      const decision = Result.getOrThrow(
        evaluateIntradayAlphaFilter({
          symbol: 'NVDA',
          side: IntradayAlphaSide.Short,
          setup: IntradayAlphaSetup.ResistanceRejection,
          modeledGainMicros: '80050000',
          modeledLossMicros: '174740000',
          plannedTargetQuantityAtoms: (149n * quantityScale).toString(),
          displayedBidQuantityAtoms: (200n * quantityScale).toString(),
          evaluatedAt: '2026-12-11T15:02:16.000Z',
        }),
      )

      expect(decision.admitted).toBe(false)
      expect(decision.rejectionReasons).toEqual([IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone])
      expect(decision.modeledRewardRiskGate.modeledRewardRiskBpsFloor).toBe('4581')
      expect(
        Result.isSuccess(Schema.decodeUnknownResult(IntradayAlphaFilterDecisionSchema, strictParseOptions)(decision)),
      ).toBe(true)
    })

    it('rejects Dec 11 Trade #13 NVDA SHORT (-$39.44, G1=68% AND modeled_rr=0.2556) with both rejection reasons', () => {
      const decision = Result.getOrThrow(
        evaluateIntradayAlphaFilter({
          symbol: 'NVDA',
          side: IntradayAlphaSide.Short,
          setup: IntradayAlphaSetup.ResistanceRejection,
          modeledGainMicros: '43690000',
          modeledLossMicros: '170930000',
          plannedTargetQuantityAtoms: (147n * quantityScale).toString(),
          displayedBidQuantityAtoms: (100n * quantityScale).toString(),
          evaluatedAt: '2026-12-11T16:53:15.000Z',
        }),
      )

      expect(decision.admitted).toBe(false)
      expect(decision.rejectionReasons).toEqual([
        IntradayAlphaFilterRejectionReason.ShortDisplayedBidDepthInsufficient,
        IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone,
      ])
    })

    it('admits Dec 11 Trade #12 INTC SHORT (+$64.61, modeled_rr=0.640, G1=325%) that shipped v45 starved out', () => {
      const decision = Result.getOrThrow(
        evaluateIntradayAlphaFilter({
          symbol: 'INTC',
          side: IntradayAlphaSide.Short,
          setup: IntradayAlphaSetup.ResistanceRejection,
          modeledGainMicros: '64000000',
          modeledLossMicros: '100000000',
          plannedTargetQuantityAtoms: (337n * quantityScale).toString(),
          displayedBidQuantityAtoms: (1_096n * quantityScale).toString(),
          evaluatedAt: '2026-12-11T16:36:15.000Z',
        }),
      )

      expect(decision.admitted).toBe(true)
      expect(decision.rejectionReasons).toEqual([])
      expect(decision.modeledRewardRiskGate.modeledRewardRiskBpsFloor).toBe('6400')
    })

    it('admits Dec 11 Trade #23 INTC LONG (+$31.60, exact modeled_rr = 0.246558 < 0.25) and Trade #9 after 15m cooldown expiry', () => {
      // Exact Trade #23 modeled micros from bayn-db-1
      const trade23 = Result.getOrThrow(
        evaluateIntradayAlphaFilter({
          symbol: 'INTC',
          side: IntradayAlphaSide.Long,
          setup: IntradayAlphaSetup.BaseBreakout,
          modeledGainMicros: '36877380',
          modeledLossMicros: '149568779',
          plannedTargetQuantityAtoms: (339n * quantityScale).toString(),
          displayedBidQuantityAtoms: (800n * quantityScale).toString(),
          evaluatedAt: '2026-12-11T20:44:15.000Z',
        }),
      )
      expect(trade23.admitted).toBe(true)
      expect(trade23.modeledRewardRiskGate.modeledRewardRiskBpsFloor).toBe('2465')

      // Trade #6 stopped at ~15:46Z; Trade #9 entered at 16:19:42Z (~33m later -> admitted under 15m timed cooldown!)
      const trade9 = Result.getOrThrow(
        evaluateIntradayAlphaFilter(
          {
            symbol: 'INTC',
            side: IntradayAlphaSide.Long,
            setup: IntradayAlphaSetup.BaseBreakout,
            modeledGainMicros: '10500000',
            modeledLossMicros: '150000000',
            plannedTargetQuantityAtoms: (339n * quantityScale).toString(),
            displayedBidQuantityAtoms: (500n * quantityScale).toString(),
            evaluatedAt: '2026-12-11T16:19:42.000Z',
            lastSameSideStopAt: '2026-12-11T15:46:10.000Z',
          },
          timedCooldownIntradayAlphaFilterPolicy,
        ),
      )
      expect(trade9.admitted).toBe(true)
      expect(trade9.postStopCooldownGate.admitted).toBe(true)
    })

    it('rejects tampered decisionHash or verdict/reasons mismatch via IntradayAlphaFilterDecisionSchema', () => {
      const valid = Result.getOrThrow(
        evaluateIntradayAlphaFilter({
          symbol: 'INTC',
          side: IntradayAlphaSide.Long,
          setup: IntradayAlphaSetup.BaseBreakout,
          modeledGainMicros: '15000000',
          modeledLossMicros: '100000000',
          plannedTargetQuantityAtoms: (300n * quantityScale).toString(),
          displayedBidQuantityAtoms: (300n * quantityScale).toString(),
          evaluatedAt: '2026-12-11T16:19:42.000Z',
        }),
      )
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(
            IntradayAlphaFilterDecisionSchema,
            strictParseOptions,
          )({
            ...valid,
            decisionHash: '0'.repeat(64),
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(
            IntradayAlphaFilterDecisionSchema,
            strictParseOptions,
          )({
            ...valid,
            admitted: false,
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          decodeIntradayAlphaFilterCandidate({
            symbol: 'INTC',
            side: IntradayAlphaSide.Long,
            setup: IntradayAlphaSetup.BaseBreakout,
            modeledGainMicros: '0',
            modeledLossMicros: '100000000',
            plannedTargetQuantityAtoms: (300n * quantityScale).toString(),
            displayedBidQuantityAtoms: (300n * quantityScale).toString(),
            evaluatedAt: '2026-12-11T16:19:42.000Z',
          }),
        ),
      ).toBe(true)
    })
  })

  describe('property: exact BigInt invariants (fast-check)', () => {
    it('property: modeled RR dead-zone gate matches exact rational inequality for all positive micros and bounds', () => {
      fc.assert(
        fc.property(
          fc.bigInt({ min: 1n, max: 100_000_000_000n }),
          fc.bigInt({ min: 1n, max: 100_000_000_000n }),
          fc.integer({ min: 0, max: 49_999 }),
          fc.integer({ min: 1, max: 50_000 }),
          (gain, loss, minBps, widthBps) => {
            const maxBps = minBps + widthBps
            const res = evaluateModeledRewardRiskDeadZoneGate({
              modeledGainMicros: gain,
              modeledLossMicros: loss,
              excludedMinInclusiveBps: minBps,
              excludedMaxExclusiveBps: maxBps,
            })
            const expectedInDeadZone = gain * 10_000n >= loss * BigInt(minBps) && gain * 10_000n < loss * BigInt(maxBps)
            expect(res.admitted).toBe(!expectedInDeadZone)
            expect(res.modeledRewardRiskBpsFloor).toBe(((gain * 10_000n) / loss).toString())
          },
        ),
        { numRuns: 250 },
      )
    })

    it('property: timed post-stop cooldown enforces exact nanosecond cutoff and monotonicity', () => {
      const baseEpochMs = Date.UTC(2026, 11, 11, 15, 0, 0)
      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 3_600_000 }),
          fc.integer({ min: -5_000, max: 4_000_000 }),
          (cooldownMs, deltaMs) => {
            const stopIso = new Date(baseEpochMs).toISOString()
            const evalIso = new Date(baseEpochMs + deltaMs).toISOString()
            const res = evaluateTimedPostStopCooldownGate({
              evaluatedAt: evalIso,
              lastSameSideStopAt: stopIso,
              cooldownMs,
            })
            if (deltaMs < 0) {
              expect(res.admitted).toBe(false)
              expect(res.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.InvalidCooldownTimestamp)
            } else if (deltaMs < cooldownMs) {
              expect(res.admitted).toBe(false)
              expect(res.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.PostStopCooldownActive)
              expect(res.elapsedMsFloor).toBe(String(deltaMs))
            } else {
              expect(res.admitted).toBe(true)
              expect(res.rejectionReason).toBeNull()
              expect(res.elapsedMsFloor).toBe(String(deltaMs))
            }
          },
        ),
        { numRuns: 250 },
      )
    })

    it('property: composed evaluateIntradayAlphaFilter is deterministic and always satisfies decision schema contract', () => {
      const validSideSetup = fc.constantFrom(
        { side: IntradayAlphaSide.Long, setup: IntradayAlphaSetup.BaseBreakout },
        { side: IntradayAlphaSide.Long, setup: IntradayAlphaSetup.SupportRecovery },
        { side: IntradayAlphaSide.Short, setup: IntradayAlphaSetup.ResistanceRejection },
        { side: IntradayAlphaSide.Short, setup: IntradayAlphaSetup.BaseBreakdown },
        { side: IntradayAlphaSide.Short, setup: IntradayAlphaSetup.Orb30BreakdownShort },
      )
      fc.assert(
        fc.property(
          validSideSetup,
          fc.bigInt({ min: 1n, max: 500_000_000n }),
          fc.bigInt({ min: 1n, max: 500_000_000n }),
          fc.bigInt({ min: 1n, max: 2_000n }),
          fc.bigInt({ min: 0n, max: 3_000n }),
          fc.integer({ min: 0, max: 1_800_000 }),
          fc.boolean(),
          (pair, gain, loss, targetShares, bidShares, deltaMs, useTimed) => {
            const policy = useTimed ? timedCooldownIntradayAlphaFilterPolicy : defaultIntradayAlphaFilterPolicy
            const stopIso = '2026-12-11T15:00:00.000Z'
            const evalIso = new Date(Date.parse(stopIso) + deltaMs).toISOString()
            const candidate = {
              symbol: 'NVDA',
              side: pair.side,
              setup: pair.setup,
              modeledGainMicros: gain.toString(),
              modeledLossMicros: loss.toString(),
              plannedTargetQuantityAtoms: (targetShares * quantityScale).toString(),
              displayedBidQuantityAtoms: (bidShares * quantityScale).toString(),
              evaluatedAt: evalIso,
              lastSameSideStopAt: stopIso,
            }
            const first = Result.getOrThrow(evaluateIntradayAlphaFilter(candidate, policy))
            const second = Result.getOrThrow(evaluateIntradayAlphaFilter(candidate, policy))
            expect(first).toEqual(second)
            expect(
              Result.isSuccess(
                Schema.decodeUnknownResult(IntradayAlphaFilterDecisionSchema, strictParseOptions)(first),
              ),
            ).toBe(true)
            const expectedAdmitted =
              first.setupGate.admitted &&
              first.shortBidDepthGate.admitted &&
              first.modeledRewardRiskGate.admitted &&
              first.postStopCooldownGate.admitted
            expect(first.admitted).toBe(expectedAdmitted)
          },
        ),
        { numRuns: 200 },
      )
    })
  })
})

// Helpers
const makeOrder = (input: {
  readonly accountId: string
  readonly brokerOrderId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly orderType: OrderType
  readonly observedAt: string
}): Order => ({
  schemaVersion: 'bayn.order.v3',
  accountId: input.accountId,
  brokerOrderId: input.brokerOrderId,
  clientOrderId: `cid-${input.brokerOrderId}`,
  symbol: input.symbol,
  side: input.side,
  orderType: input.orderType,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '100000000000',
  filledQuantityAtoms: '100000000000',
  limitPriceMicros: '55000000',
  ...(input.orderType === OrderType.StopLimit ? { stopPriceMicros: '55100000' } : {}),
  status: OrderStatus.Filled,
  observedAt: input.observedAt,
})

const makeFill = (input: {
  readonly accountId: string
  readonly fillId: string
  readonly brokerOrderId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly occurredAt: string
}): Fill => ({
  schemaVersion: 'bayn.fill.v2',
  accountId: input.accountId,
  fillId: input.fillId,
  brokerOrderId: input.brokerOrderId,
  clientOrderId: `cid-${input.brokerOrderId}`,
  symbol: input.symbol,
  side: input.side,
  quantityAtoms: '100000000000',
  priceAtoms: '55000000000',
  feeMicros: '0',
  occurredAt: input.occurredAt,
})
