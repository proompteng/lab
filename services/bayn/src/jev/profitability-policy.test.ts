import { describe, expect, test } from 'bun:test'

import {
  computeCausalRatchetedStopMicros,
  decodeJevProfitabilityPolicy,
  evaluateCandidateAdmission,
  jevProfitabilityPolicyPresets,
  type CausalStopInput,
  type JevProfitabilitySetup,
  v44IncumbentPolicy,
  v45CandidateHold45Breakeven30FilteredPolicy,
  v45CandidateHold45Breakeven30Policy,
} from './profitability-policy'

const filtered = v45CandidateHold45Breakeven30FilteredPolicy

describe('Jev profitability policy', () => {
  test.each([0, 61, 1.5, Number.NaN])('rejects invalid maximumHoldingMinutes %p', (maximumHoldingMinutes) => {
    expect(() => decodeJevProfitabilityPolicy({ ...filtered, maximumHoldingMinutes })).toThrow()
  })

  test('rejects a trailing distance bigger than activation and a negative breakeven offset', () => {
    expect(() =>
      decodeJevProfitabilityPolicy({
        ...filtered,
        trailingStop: { mode: 'peak_favorable', activateFavorableBps: 20, trailDistanceBps: 21 },
      }),
    ).toThrow('trail distance must not exceed activation')
    expect(() =>
      decodeJevProfitabilityPolicy({
        ...filtered,
        breakevenRatchet: { mode: 'entry_breakeven', activateFavorableBps: 30, offsetBps: -1 },
      }),
    ).toThrow()
  })

  test.each([
    { minInclusiveBps: 5_000, maxExclusiveBps: 2_500 },
    { minInclusiveBps: 5_000, maxExclusiveBps: 5_000 },
  ])('rejects a reversed or empty RR band %p', (band) => {
    expect(() =>
      decodeJevProfitabilityPolicy({
        ...filtered,
        setupAdmission: { ...filtered.setupAdmission, excludedRewardRiskBands: [band] },
      }),
    ).toThrow('RR band must have positive width')
  })

  test('requires a disposition for every setup and rejects fields on disabled variants', () => {
    expect(() =>
      decodeJevProfitabilityPolicy({
        ...filtered,
        setupAdmission: { ...filtered.setupAdmission, setups: { BASE_BREAKOUT: 'allow' } },
      }),
    ).toThrow()
    expect(() =>
      decodeJevProfitabilityPolicy({ ...filtered, trailingStop: { mode: 'disabled', trailDistanceBps: 20 } }),
    ).toThrow()
  })

  test('compares exact half-open RR bands even beyond Number.MAX_SAFE_INTEGER', () => {
    const unit = 123_456_789_012_345_678n
    const admit = (reward: bigint) =>
      evaluateCandidateAdmission(filtered, {
        setup: 'RESISTANCE_REJECTION',
        modeledRewardMicros: reward,
        modeledRiskMicros: 10_000n * unit,
      })
    const excluded = { admitted: false, reason: 'RR_BAND_EXCLUDED' } as const
    expect(admit(2_499n * unit)).toEqual({ admitted: true })
    expect(admit(2_500n * unit - 1n)).toEqual({ admitted: true })
    expect(admit(2_500n * unit)).toEqual(excluded)
    expect(admit(4_999n * unit)).toEqual(excluded)
    expect(admit(5_000n * unit - 1n)).toEqual(excluded)
    expect(admit(5_000n * unit)).toEqual({ admitted: true })
  })

  const setups: readonly [JevProfitabilitySetup, boolean][] = [
    ['RESISTANCE_REJECTION', true],
    ['BASE_BREAKOUT', true],
    ['SUPPORT_RECOVERY', true],
    ['BASE_BREAKDOWN', false],
    ['ORB30_BREAKDOWN_SHORT', false],
  ]
  test.each(setups)('filters %s without changing incumbent admission', (setup, admitted) => {
    const candidate = { setup, modeledRiskMicros: 10_000n, modeledRewardMicros: 2_499n }
    expect(evaluateCandidateAdmission(filtered, candidate)).toEqual(
      admitted ? { admitted: true } : { admitted: false, reason: 'SETUP_EXCLUDED' },
    )
    expect(evaluateCandidateAdmission(v44IncumbentPolicy, candidate)).toEqual({ admitted: true })
  })

  test('rejects nonpositive modeled economics even if the setup would be allowed', () => {
    for (const [modeledRewardMicros, modeledRiskMicros] of [
      [-1n, 1n],
      [1n, 0n],
      [0n, 1n],
    ] as const) {
      expect(
        evaluateCandidateAdmission(filtered, { setup: 'BASE_BREAKOUT', modeledRiskMicros, modeledRewardMicros }),
      ).toEqual({ admitted: false, reason: 'INVALID_ECONOMICS' })
    }
  })

  test('the four preregistered policy documents retain their canonical identities', () => {
    expect(
      Object.values(jevProfitabilityPolicyPresets).map(({ id, policy, policyHash }) => ({
        id,
        hold: decodeJevProfitabilityPolicy(policy).maximumHoldingMinutes,
        policyHash,
      })),
    ).toEqual([
      { id: 'v44-incumbent', hold: 15, policyHash: '51889c9ab8bdae7baa53fe4b51c58cf2d6be0d9d2e2ff832a965393e3d5d0e04' },
      {
        id: 'v45-hold45-be30',
        hold: 45,
        policyHash: '082e14e6da2dd78d3abaf4d8a1ef0e168745e81301e039de037ae97b08a784f7',
      },
      {
        id: 'v45-hold45-be30-filtered',
        hold: 45,
        policyHash: 'b9056f7c69b2625dccb2e97dd5768cfd51bb71a6137f4389ccd3578b53796736',
      },
      {
        id: 'v45-hold60-symmetric-be30',
        hold: 60,
        policyHash: '35ead00fb8284d89eeb4453b9f6a9cf2be893843cc5e046d6681c16653a16965',
      },
    ])
  })
})

describe('completed-bar stop update', () => {
  const policy = v45CandidateHold45Breakeven30Policy
  const long: CausalStopInput = {
    side: 'LONG',
    entryPriceMicros: 100_000_000n,
    initialStopMicros: 99_000_000n,
    currentStopMicros: 99_000_000n,
    peakFavorablePriceMicros: 100_300_000n,
    policy,
  }
  const short: CausalStopInput = {
    ...long,
    side: 'SHORT',
    initialStopMicros: 101_000_000n,
    currentStopMicros: 101_000_000n,
    peakFavorablePriceMicros: 99_700_000n,
  }

  test('activates symmetrically at exactly 30 bps, not one micro earlier', () => {
    expect(computeCausalRatchetedStopMicros({ ...long, peakFavorablePriceMicros: 100_299_999n })).toBe(99_000_000n)
    expect(computeCausalRatchetedStopMicros(long)).toBe(100_000_000n)
    expect(computeCausalRatchetedStopMicros({ ...short, peakFavorablePriceMicros: 99_700_001n })).toBe(101_000_000n)
    expect(computeCausalRatchetedStopMicros(short)).toBe(100_000_000n)
  })

  test('quantizes an offset and retains any tighter protection', () => {
    const offsetPolicy = { ...policy, breakevenRatchet: { ...policy.breakevenRatchet, offsetBps: 7 } }
    expect(computeCausalRatchetedStopMicros({ ...long, entryPriceMicros: 99_975_001n, policy: offsetPolicy })).toBe(
      100_040_000n,
    )
    expect(computeCausalRatchetedStopMicros({ ...short, entryPriceMicros: 100_024_999n, policy: offsetPolicy })).toBe(
      99_960_000n,
    )
    expect(computeCausalRatchetedStopMicros({ ...long, currentStopMicros: 100_100_000n })).toBe(100_100_000n)
    expect(computeCausalRatchetedStopMicros({ ...short, currentStopMicros: 99_900_000n })).toBe(99_900_000n)
    expect(
      computeCausalRatchetedStopMicros({
        ...long,
        currentStopMicros: 98_000_000n,
        peakFavorablePriceMicros: 100_000_000n,
      }),
    ).toBe(99_000_000n)
    expect(
      computeCausalRatchetedStopMicros({
        ...short,
        currentStopMicros: 102_000_000n,
        peakFavorablePriceMicros: 100_000_000n,
      }),
    ).toBe(101_000_000n)
  })

  test('combines a peak trail with breakeven and conservatively rounds toward the entry', () => {
    const trailPolicy = {
      ...policy,
      trailingStop: {
        mode: 'peak_favorable',
        activateFavorableBps: 40,
        trailDistanceBps: 15,
      },
    } as const
    expect(computeCausalRatchetedStopMicros({ ...long, policy: trailPolicy })).toBe(100_000_000n)
    expect(
      computeCausalRatchetedStopMicros({ ...long, policy: trailPolicy, peakFavorablePriceMicros: 100_456_789n }),
    ).toBe(100_300_000n)
    expect(
      computeCausalRatchetedStopMicros({ ...short, policy: trailPolicy, peakFavorablePriceMicros: 99_543_211n }),
    ).toBe(99_700_000n)
  })
})
