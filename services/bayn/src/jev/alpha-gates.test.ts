import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { strictParseOptions } from '../schemas'
import {
  AlphaGateRejectionReason,
  AlphaGateSide,
  ShortBidDepthGateEvaluationSchema,
  defaultMinimumShortBidDepthCoverageBps,
  evaluateShortDisplayedBidDepthGate,
} from './alpha-gates'

describe('short displayed IEX bid-depth alpha gate', () => {
  it('enforces exact 90.00% BigInt boundary without float truncation drift and round-trips schema', () => {
    expect(defaultMinimumShortBidDepthCoverageBps).toBe(9_000)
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
    expect(
      Result.getOrThrow(Schema.decodeUnknownResult(ShortBidDepthGateEvaluationSchema, strictParseOptions)(exactPass)),
    ).toEqual(exactPass)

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

    for (const invalidThreshold of [0, 10_001, 9_000.5]) {
      expect(
        evaluateShortDisplayedBidDepthGate({
          side: AlphaGateSide.Short,
          plannedTargetQuantityAtoms: 100n,
          displayedBidQuantityAtoms: 100n,
          minimumShortBidDepthCoverageBps: invalidThreshold,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: AlphaGateRejectionReason.InvalidPolicy })
    }
  })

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
})
