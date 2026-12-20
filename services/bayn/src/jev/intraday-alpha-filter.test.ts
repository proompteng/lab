import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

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
  floor100TimedCooldownIntradayAlphaFilterPolicy,
  floor50TimedCooldownIntradayAlphaFilterPolicy,
  intradayAlphaFilterPolicyHash,
  prepareIntradayAlphaFilterEvaluator,
  timedCooldownIntradayAlphaFilterPolicy,
  v51TimedCooldownIntradayAlphaFilterPolicy,
  v52TimedCooldownIntradayAlphaFilterPolicy,
} from './intraday-alpha-filter'

describe('intraday alpha filter (Dec 11 EOD 10-session empirical gate)', () => {
  it('validates default and timed-cooldown presets with deterministic SHA-256 hashes', () => {
    const decodedDefault = Result.getOrThrow(decodeIntradayAlphaFilterPolicy(defaultIntradayAlphaFilterPolicy))
    const decodedTimed = Result.getOrThrow(decodeIntradayAlphaFilterPolicy(timedCooldownIntradayAlphaFilterPolicy))
    const timedHash = Result.getOrThrow(intradayAlphaFilterPolicyHash(decodedTimed))

    expect(decodedDefault).toEqual(defaultIntradayAlphaFilterPolicy)
    expect(decodedTimed).toEqual(timedCooldownIntradayAlphaFilterPolicy)
    expect(defaultIntradayAlphaFilterPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(timedHash).toMatch(/^[a-f0-9]{64}$/)
    expect(defaultIntradayAlphaFilterPolicyHash).not.toBe(timedHash)
    expect(Result.getOrThrow(intradayAlphaFilterPolicyHash(decodedDefault))).toBe(defaultIntradayAlphaFilterPolicyHash)

    const decodedFloor50 = Result.getOrThrow(
      decodeIntradayAlphaFilterPolicy(floor50TimedCooldownIntradayAlphaFilterPolicy),
    )
    expect(decodedFloor50).toEqual(floor50TimedCooldownIntradayAlphaFilterPolicy)
    expect(
      evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 1_900n,
        modeledLossMicros: 10_000n,
        excludedMinInclusiveBps: decodedFloor50.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedFloor50.excludedModeledRewardRiskMaxExclusiveBps,
      }).admitted,
    ).toBe(false)
    expect(
      evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 5_000n,
        modeledLossMicros: 10_000n,
        excludedMinInclusiveBps: decodedFloor50.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedFloor50.excludedModeledRewardRiskMaxExclusiveBps,
      }).admitted,
    ).toBe(true)

    const decodedV51 = Result.getOrThrow(decodeIntradayAlphaFilterPolicy(v51TimedCooldownIntradayAlphaFilterPolicy))
    expect(decodedV51).toEqual(v51TimedCooldownIntradayAlphaFilterPolicy)
    expect(
      [499n, 500n, 2_499n, 2_500n, 4_999n, 5_000n].map(
        (gain) =>
          evaluateModeledRewardRiskDeadZoneGate({
            modeledGainMicros: gain,
            modeledLossMicros: 10_000n,
            minimumModeledRewardRiskBps: decodedV51.minimumModeledRewardRiskBps,
            excludedMinInclusiveBps: decodedV51.excludedModeledRewardRiskMinInclusiveBps,
            excludedMaxExclusiveBps: decodedV51.excludedModeledRewardRiskMaxExclusiveBps,
          }).admitted,
      ),
    ).toEqual([false, true, true, false, false, true])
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
          minimumModeledRewardRiskBps: 2_501,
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

  describe('evaluateTimedPostStopCooldownGate', () => {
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

    it('enforces v52 friction-aware >=10bp target floor and >=75bp wide-stop >=0.50R gate with distinct rejection reasons', () => {
      const decodedV52 = Result.getOrThrow(decodeIntradayAlphaFilterPolicy(v52TimedCooldownIntradayAlphaFilterPolicy))
      expect(decodedV52).toEqual(v52TimedCooldownIntradayAlphaFilterPolicy)

      // Sub-10bp target rejected with TargetDistanceBelowMinimum (not dead-zone)
      const sub10bp = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 90_000n,
        modeledLossMicros: 500_000n,
        minimumTargetDistanceBps: decodedV52.minimumTargetDistanceBps,
        wideStopMinimumRewardRiskGate: decodedV52.wideStopMinimumRewardRiskGate,
        referencePriceMicros: 100_000_000n,
        stopDistanceMicros: 500_000n, // 50 bp
        targetDistanceMicros: 99_999n, // 9.9999 bp < 10 bp
        excludedMinInclusiveBps: decodedV52.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedV52.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(sub10bp.admitted).toBe(false)
      expect(sub10bp.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.TargetDistanceBelowMinimum)

      // Exact 10bp target on 50bp stop (0.20R < 0.25R) admitted
      const exact10bp = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 100_000n,
        modeledLossMicros: 500_000n,
        minimumTargetDistanceBps: decodedV52.minimumTargetDistanceBps,
        wideStopMinimumRewardRiskGate: decodedV52.wideStopMinimumRewardRiskGate,
        referencePriceMicros: 100_000_000n,
        stopDistanceMicros: 500_000n, // 50 bp (< 75 bp)
        targetDistanceMicros: 100_000n, // exact 10 bp
        excludedMinInclusiveBps: decodedV52.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedV52.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(exact10bp.admitted).toBe(true)

      // Wide-stop (>=75bp) penny-picking (<0.50R, e.g. 0.20R with 120bp stop & 24bp target) rejected
      const wideStopLowRr = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 240_000n,
        modeledLossMicros: 1_200_000n,
        minimumTargetDistanceBps: decodedV52.minimumTargetDistanceBps,
        wideStopMinimumRewardRiskGate: decodedV52.wideStopMinimumRewardRiskGate,
        referencePriceMicros: 100_000_000n,
        stopDistanceMicros: 1_200_000n, // 120 bp >= 75 bp
        targetDistanceMicros: 240_000n, // 24 bp >= 10 bp
        excludedMinInclusiveBps: decodedV52.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedV52.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(wideStopLowRr.admitted).toBe(false)
      expect(wideStopLowRr.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.WideStopRewardRiskTooLow)

      // Wide-stop (>=75bp) with >=0.50R (e.g. 120bp stop & 60bp target = 0.50R) admitted
      const wideStopHighRr = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 600_000n,
        modeledLossMicros: 1_200_000n,
        minimumTargetDistanceBps: decodedV52.minimumTargetDistanceBps,
        wideStopMinimumRewardRiskGate: decodedV52.wideStopMinimumRewardRiskGate,
        referencePriceMicros: 100_000_000n,
        stopDistanceMicros: 1_200_000n, // 120 bp >= 75 bp
        targetDistanceMicros: 600_000n, // 60 bp >= 10 bp
        excludedMinInclusiveBps: decodedV52.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedV52.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(wideStopHighRr.admitted).toBe(true)

      // v51 minimumModeledRewardRiskBps returns ModeledRewardRiskBelowMinimum (distinct from dead-zone)
      const v51BelowMin = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 400n,
        modeledLossMicros: 10_000n,
        minimumModeledRewardRiskBps: v51TimedCooldownIntradayAlphaFilterPolicy.minimumModeledRewardRiskBps,
        excludedMinInclusiveBps: v51TimedCooldownIntradayAlphaFilterPolicy.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: v51TimedCooldownIntradayAlphaFilterPolicy.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(v51BelowMin.admitted).toBe(false)
      expect(v51BelowMin.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.ModeledRewardRiskBelowMinimum)
    })

    it('supports hash-pinned floor100 (RR >= 1.0) policy and exact BigInt boundaries', () => {
      const decodedFloor100 = Result.getOrThrow(
        decodeIntradayAlphaFilterPolicy(floor100TimedCooldownIntradayAlphaFilterPolicy),
      )
      expect(decodedFloor100).toEqual(floor100TimedCooldownIntradayAlphaFilterPolicy)
      const floor50Hash = Result.getOrThrow(
        intradayAlphaFilterPolicyHash(floor50TimedCooldownIntradayAlphaFilterPolicy),
      )
      const floor100Hash = Result.getOrThrow(intradayAlphaFilterPolicyHash(decodedFloor100))
      const v52Hash = Result.getOrThrow(intradayAlphaFilterPolicyHash(v52TimedCooldownIntradayAlphaFilterPolicy))
      expect(floor100Hash).toMatch(/^[a-f0-9]{64}$/)
      expect(floor100Hash).not.toBe(floor50Hash)
      expect(floor100Hash).not.toBe(v52Hash)

      const largeLoss = 10_000_000_000_000_001n
      const belowUnity = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: largeLoss - 1n,
        modeledLossMicros: largeLoss,
        excludedMinInclusiveBps: decodedFloor100.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedFloor100.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(belowUnity.admitted).toBe(false)
      expect(belowUnity.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone)

      const exactUnity = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: largeLoss,
        modeledLossMicros: largeLoss,
        excludedMinInclusiveBps: decodedFloor100.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedFloor100.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(exactUnity.admitted).toBe(true)
      expect(exactUnity.rejectionReason).toBeNull()

      // Monotone floor100 enforces executableStopModeledLossMicros conservatively.
      const collarFailedFloor100 = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 1_050_000n,
        modeledLossMicros: 1_000_000n, // 1.05R at 5bp ref
        executableStopModeledLossMicros: 1_150_000n, // 0.913R at 20bp protective collar
        excludedMinInclusiveBps: decodedFloor100.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedFloor100.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(collarFailedFloor100.admitted).toBe(false)
      expect(collarFailedFloor100.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone)
    })

    it('applies executableStopModeledLossMicros only to monotone floors and preserves non-monotone dead-zone parity', () => {
      const decodedV52 = Result.getOrThrow(decodeIntradayAlphaFilterPolicy(v52TimedCooldownIntradayAlphaFilterPolicy))

      // 1) Wide-stop >=75bp gate: 5bp RR = 0.52R (>= 0.50R), 20bp collar RR = 0.45R (< 0.50R) -> REJECTED.
      const wideCollarRejected = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 520_000n,
        modeledLossMicros: 1_000_000n,
        executableStopModeledLossMicros: 1_150_000n,
        minimumTargetDistanceBps: decodedV52.minimumTargetDistanceBps,
        wideStopMinimumRewardRiskGate: decodedV52.wideStopMinimumRewardRiskGate,
        referencePriceMicros: 100_000_000n,
        stopDistanceMicros: 1_000_000n,
        targetDistanceMicros: 520_000n,
        excludedMinInclusiveBps: decodedV52.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedV52.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(wideCollarRejected.admitted).toBe(false)
      expect(wideCollarRejected.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.WideStopRewardRiskTooLow)

      // 2) Normal <75bp stop in non-monotone [0.25R, 0.50R) dead-zone: 5bp RR = 0.28R;
      // widening executable collar to 20bp (giving 0.22R) MUST NOT shift it down into < 0.25R admission!
      const deadZoneNotBypassed = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 140_000n,
        modeledLossMicros: 500_000n, // 0.28R -> inside [0.25R, 0.50R)
        executableStopModeledLossMicros: 650_000n, // 0.215R -> must NOT bypass dead-zone
        minimumTargetDistanceBps: decodedV52.minimumTargetDistanceBps,
        wideStopMinimumRewardRiskGate: decodedV52.wideStopMinimumRewardRiskGate,
        referencePriceMicros: 100_000_000n,
        stopDistanceMicros: 450_000n,
        targetDistanceMicros: 140_000n,
        excludedMinInclusiveBps: decodedV52.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: decodedV52.excludedModeledRewardRiskMaxExclusiveBps,
      })
      expect(deadZoneNotBypassed.admitted).toBe(false)
      expect(deadZoneNotBypassed.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone)

      // 3) Invalid non-positive executableStopModeledLossMicros fails closed.
      const invalidExecLoss = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: 500_000n,
        modeledLossMicros: 500_000n,
        executableStopModeledLossMicros: 0n,
      })
      expect(invalidExecLoss.admitted).toBe(false)
      expect(invalidExecLoss.rejectionReason).toBe(IntradayAlphaFilterRejectionReason.InvalidCandidate)

      // 4) Parity between prepareIntradayAlphaFilterEvaluator and evaluateIntradayAlphaFilter.
      const prepared = Result.getOrThrow(
        prepareIntradayAlphaFilterEvaluator(
          {
            symbol: 'MU',
            side: IntradayAlphaSide.Long,
            setup: IntradayAlphaSetup.SupportRecovery,
            evaluatedAt: '2026-12-18T15:00:00.000Z',
          },
          decodedV52,
        ),
      )
      const fast = Result.getOrThrow(
        prepared({
          modeledGainMicros: 520_000n,
          modeledLossMicros: 1_000_000n,
          executableStopModeledLossMicros: 1_150_000n,
          plannedTargetQuantityAtoms: quantityScale,
          displayedBidQuantityAtoms: 0n,
          referencePriceMicros: 100_000_000n,
          stopDistanceMicros: 1_000_000n,
          targetDistanceMicros: 520_000n,
        }),
      )
      const full = Result.getOrThrow(
        evaluateIntradayAlphaFilter(
          {
            symbol: 'MU',
            side: IntradayAlphaSide.Long,
            setup: IntradayAlphaSetup.SupportRecovery,
            modeledGainMicros: '520000',
            modeledLossMicros: '1000000',
            executableStopModeledLossMicros: '1150000',
            plannedTargetQuantityAtoms: quantityScale.toString(),
            displayedBidQuantityAtoms: '0',
            referencePriceMicros: '100000000',
            stopDistanceMicros: '1000000',
            targetDistanceMicros: '520000',
            evaluatedAt: '2026-12-18T15:00:00.000Z',
          },
          decodedV52,
        ),
      )
      expect(fast.admitted).toBe(full.admitted)
      expect(fast.rejectionReasons).toEqual(full.rejectionReasons)
      expect(fast.admitted).toBe(false)
      expect(fast.rejectionReasons).toEqual([IntradayAlphaFilterRejectionReason.WideStopRewardRiskTooLow])
    })
  })
})
