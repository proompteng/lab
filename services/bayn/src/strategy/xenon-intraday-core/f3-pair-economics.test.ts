import { describe, expect, test } from 'bun:test'

import {
  chooseMatchedWholeShares,
  isExactF3W1aOrder,
  planF3W1aBalancedPairShares,
  planF3W1aPartnerShares,
  type F3PairLegCandidate,
} from './f3-pair-economics'

const MIN_NOTIONAL = 3_000_000_000n // $3,000
const PLANNED_63K = 63_000_000_000n // $63,000

const leg = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  touchUsd: number,
  maxExecutableShares: bigint,
  plannedNotionalMicros = PLANNED_63K,
): F3PairLegCandidate => {
  const touchPriceMicros = BigInt(Math.round(touchUsd * 1_000_000))
  return {
    symbol,
    side,
    tag: side === 'LONG' ? 'F3_W1A_L' : 'F3_W1A_S',
    plannedNotionalMicros,
    entryPriceMicros: touchPriceMicros,
    touchPriceMicros,
    maxExecutableShares,
  }
}

describe('f3-pair-economics', () => {
  test('isExactF3W1aOrder accepts only exact side/tag pairings', () => {
    expect(isExactF3W1aOrder({ tag: 'F3_W1A_L', side: 'LONG' })).toBe(true)
    expect(isExactF3W1aOrder({ tag: 'F3_W1A_S', side: 'SHORT' })).toBe(true)
    expect(isExactF3W1aOrder({ tag: 'F3_W1A_L', side: 'SHORT' })).toBe(false)
    expect(isExactF3W1aOrder({ tag: 'F3_W1A_S', side: 'LONG' })).toBe(false)
    expect(isExactF3W1aOrder({ tag: 'F1_DIR_SEMI', side: 'LONG' })).toBe(false)
  })

  test('chooseMatchedWholeShares rounds to nearest share without exceeding planned notional or inflating subminimum', () => {
    // $20,460 target at $100 -> 205 shares ($20,500, diff $40) beats 204 shares ($20,400, diff $60).
    expect(
      chooseMatchedWholeShares({
        targetNotionalMicros: 20_460_000_000n,
        touchPriceMicros: 100_000_000n,
        maxExecutableShares: 630n,
        plannedNotionalMicros: PLANNED_63K,
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBe(205n)

    // Exact midpoint stays at floor (no upward bias).
    expect(
      chooseMatchedWholeShares({
        targetNotionalMicros: 20_450_000_000n,
        touchPriceMicros: 100_000_000n,
        maxExecutableShares: 630n,
        plannedNotionalMicros: PLANNED_63K,
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBe(204n)

    // Target above planned notional caps at planned notional.
    expect(
      chooseMatchedWholeShares({
        targetNotionalMicros: 70_000_000_000n,
        touchPriceMicros: 100_000_000n,
        maxExecutableShares: 700n,
        plannedNotionalMicros: PLANNED_63K,
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBe(630n)

    // Subminimum target returns 0n without inflating to $3,000.
    expect(
      chooseMatchedWholeShares({
        targetNotionalMicros: 2_999_000_000n,
        touchPriceMicros: 100_000_000n,
        maxExecutableShares: 630n,
        plannedNotionalMicros: PLANNED_63K,
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBe(0n)

    // High-priced stock where floor is 3 shares ($2,700 < $3,000 min) and ceil is 4 ($3,600):
    // $3,000 target stays at nearest share 3 ($2,700 < min) -> 0n (no inflation); $3,200 is closer to 4 -> 4n.
    expect(
      chooseMatchedWholeShares({
        targetNotionalMicros: 3_000_000_000n,
        touchPriceMicros: 900_000_000n,
        maxExecutableShares: 10n,
        plannedNotionalMicros: PLANNED_63K,
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBe(0n)
    expect(
      chooseMatchedWholeShares({
        targetNotionalMicros: 3_200_000_000n,
        touchPriceMicros: 900_000_000n,
        maxExecutableShares: 10n,
        plannedNotionalMicros: PLANNED_63K,
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBe(4n)
  })

  test('planF3W1aPartnerShares matches residual exposure and fails closed when residual is non-positive or subminimum', () => {
    const shortLeg = leg('AAPL', 'SHORT', 100, 630n)
    expect(
      planF3W1aPartnerShares({
        heldLongExposureMicros: 21_000_000_000n,
        heldShortExposureMicros: 0n,
        unfilledLegs: [shortLeg],
        minOrderNotionalMicros: MIN_NOTIONAL,
      })?.get('AAPL'),
    ).toBe(210n)

    expect(
      planF3W1aPartnerShares({
        heldLongExposureMicros: 1_500_000_000n,
        heldShortExposureMicros: 0n,
        unfilledLegs: [shortLeg],
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBeNull()

    expect(
      planF3W1aPartnerShares({
        heldLongExposureMicros: 10_000_000_000n,
        heldShortExposureMicros: 15_000_000_000n,
        unfilledLegs: [shortLeg],
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBeNull()

    // Respects totalCapMicros when aggregate headroom binds.
    expect(
      planF3W1aPartnerShares({
        heldLongExposureMicros: 40_000_000_000n,
        heldShortExposureMicros: 0n,
        unfilledLegs: [shortLeg],
        minOrderNotionalMicros: MIN_NOTIONAL,
        totalCapMicros: 25_000_000_000n,
      })?.get('AAPL'),
    ).toBe(250n)
  })

  test('planF3W1aBalancedPairShares matches unequal depth, high-priced whole lots, and 4-leg partial-fill residuals', () => {
    // Pre-fill unequal depth: LONG max 630 sh, SHORT max 200 sh @ $100 -> both get 200 sh.
    const unequal = planF3W1aBalancedPairShares({
      heldLongExposureMicros: 0n,
      heldShortExposureMicros: 0n,
      unfilledLongs: [leg('SMH', 'LONG', 100, 630n)],
      unfilledShorts: [leg('AAPL', 'SHORT', 100, 200n)],
      minOrderNotionalMicros: MIN_NOTIONAL,
    })
    expect(unequal?.get('SMH')).toBe(200n)
    expect(unequal?.get('AAPL')).toBe(200n)

    // Pre-fill high-priced whole lot: $900 SHORT vs $100 LONG under $18.5k cap -> 20 sh ($18k) vs 180 sh ($18k).
    const hp = planF3W1aBalancedPairShares({
      heldLongExposureMicros: 0n,
      heldShortExposureMicros: 0n,
      unfilledLongs: [leg('SMH', 'LONG', 100, 630n)],
      unfilledShorts: [leg('NFLX', 'SHORT', 900, 70n)],
      minOrderNotionalMicros: MIN_NOTIONAL,
      sideTargetCapMicros: 18_500_000_000n,
    })
    expect(hp?.get('NFLX')).toBe(20n)
    expect(hp?.get('SMH')).toBe(180n)

    // 4-leg residual neutralization: held L1=$20k, S1=$60k with $63k max each -> L2=$63k, S2=$23k ($83k vs $83k).
    const residual = planF3W1aBalancedPairShares({
      heldLongExposureMicros: 20_000_000_000n,
      heldShortExposureMicros: 60_000_000_000n,
      unfilledLongs: [leg('AVGO', 'LONG', 100, 630n)],
      unfilledShorts: [leg('MSFT', 'SHORT', 100, 630n)],
      minOrderNotionalMicros: MIN_NOTIONAL,
    })
    expect(residual?.get('AVGO')).toBe(630n)
    expect(residual?.get('MSFT')).toBe(230n)

    // Rejects subminimum pair when short max depth is $2,000.
    expect(
      planF3W1aBalancedPairShares({
        heldLongExposureMicros: 0n,
        heldShortExposureMicros: 0n,
        unfilledLongs: [leg('SMH', 'LONG', 100, 630n)],
        unfilledShorts: [leg('AAPL', 'SHORT', 100, 20n)],
        minOrderNotionalMicros: MIN_NOTIONAL,
      }),
    ).toBeNull()
  })
})
