import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { decodeMacroSwingGrowthPolicy, growthPolicy, MacroSwingGrowthError } from './policy'

test('binds the sole registered profile, model, ordered panel and risk limits to one immutable identity', () => {
  const receipt = Result.getOrThrow(decodeMacroSwingGrowthPolicy(growthPolicy))
  const { hash, ...policy } = receipt
  expect(policy.universe.join(' ')).toBe('SPY EFA EEM VNQ DBC GLD IEF TLT NVDA AVGO AMD MU MRVL COHR WDC LITE CRDO')
  expect(policy.parameters).toMatchObject({
    freezeSha256: 'adfce96087411a22657a31acce4afe7025e8f2fcde37b3b6064b0527a571780c',
    spyShare: 0.7,
    growthShare: 0.65,
    horizons: [20, 60, 120, 200],
    canaries: ['SPY', 'EEM'],
    targetVolatility: 0.12,
    stockCap: 0.05,
    growthCap: 0.24,
    grossCap: 0.99,
  })
  expect(Result.getOrThrow(canonicalHashV1Result(policy))).toBe(hash)
  expect(hash).toBe('f813c078b7fa8c283fec3329fa87babb2db858b7b22e534b42a8393205a3c9d7')
  for (const item of [
    receipt,
    policy.universe,
    policy.parameters,
    ...Object.values(policy.parameters).filter(Array.isArray),
  ])
    expect(Object.isFrozen(item)).toBe(true)
})

test('rejects other profiles, version changes and any parameter or universe override', () => {
  for (const input of [
    null,
    {},
    { ...growthPolicy, schema: 'bayn.macro-swing-growth-policy.v2' },
    { ...growthPolicy, profile: 'domestic' },
    { ...growthPolicy, universe: ['SPY'] },
    { ...growthPolicy, parameters: [0.7, 0.65] },
    { ...growthPolicy, targetVolatility: 0.2 },
  ]) {
    const decoded = decodeMacroSwingGrowthPolicy(input)
    expect(Result.isFailure(decoded) && decoded.failure).toBeInstanceOf(MacroSwingGrowthError)
  }
})
