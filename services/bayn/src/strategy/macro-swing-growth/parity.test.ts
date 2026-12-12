import { expect, test } from 'bun:test'
import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { Result } from 'effect'

import { sha256 } from '../../hash'
import { synthetic } from './fixtures.test-support'
import { replayMacroSwingGrowthReturns } from './planner'
import { decodeMacroSwingGrowthPolicy, growthPolicy, parameters, universe } from './policy'
import { replayMacroSwingGrowthSignals } from './signals'

type Matrix = readonly (readonly number[])[]
type Prices = readonly (readonly (number | null)[])[]

const replay = (closes: Prices, opens: Prices, partitions: readonly [number, number][]) => {
  const weights = Result.getOrThrow(replayMacroSwingGrowthSignals(growthPolicy, { universe, closes }))
  const returns = parameters.roundTripBps.map((roundTripBps) =>
    partitions.flatMap(([start, end]) =>
      Result.getOrThrow(
        replayMacroSwingGrowthReturns({
          universe,
          roundTripBps,
          weights: weights.slice(start, end),
          opens: opens.slice(start, end),
          closes: closes.slice(start, end),
        }),
      ),
    ),
  )
  return { weights, returns }
}

test('matches CUDA FP64 at ETF and stock eligibility boundaries, across all costs and terminal liquidation', () => {
  const closes = synthetic()
  const opens = closes.map((row) => row.map((x) => x - 127))
  const { weights, returns } = replay(closes, opens, [[0, 226]])
  const indices = [60, 61, 121, 200, 201, 225]
  const sample = [...indices.flatMap((t) => weights[t]), ...returns.flatMap((row) => indices.map((t) => row[t]))]
  expect(sample).toHaveLength(132)
  // Same 12-decimal bin implies an absolute difference below 1e-12. No private panel in CI.
  expect(sha256(sample.map((x) => x.toFixed(12)).join(','))).toBe(
    '9be008319d4a71deb6eb2dee444727ee97e983db9d046d1b921644efe344c228',
  )
})

const maxError = (actual: Matrix, reference: Matrix) => {
  expect(actual.length).toBe(reference.length)
  let error = 0
  for (const [i, row] of actual.entries()) {
    expect(row.length).toBe(reference[i].length)
    for (const [j, value] of row.entries()) error = Math.max(error, Math.abs(value - reference[i][j]))
  }
  return error
}

const path = process.env['BAYN_MACRO_SWING_PARITY_RECEIPT']
if (path !== undefined) {
  test('matches every private CUDA weight and return over 2,264 development and 488 sealed sessions', () => {
    const bytes = readFileSync(path)
    expect(sha256(bytes)).toBe('82ecfd8847303ae5d1c761a4708ea6cfc2147d6f2bd9b1745f78091e198430c4')
    const signed: { public: string; payload: string; signature: string } = JSON.parse(bytes.toString())
    const key = createPublicKey({
      format: 'jwk',
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(signed.public, 'hex').toString('base64url') },
    })
    expect(verify(null, Buffer.from(signed.payload), key, Buffer.from(signed.signature, 'hex'))).toBe(true)
    const receipt: {
      freeze: string
      costs: readonly number[]
      typescript: { policyHash: string }
      reference: { universe: readonly string[]; opens: Prices; closes: Prices; weights: Matrix; returns: Matrix }
    } = JSON.parse(signed.payload)
    expect(receipt.freeze).toBe(parameters.freezeSha256)
    expect(receipt.costs).toEqual(parameters.roundTripBps)
    expect(receipt.typescript.policyHash).toBe(Result.getOrThrow(decodeMacroSwingGrowthPolicy(growthPolicy)).hash)
    const ref = receipt.reference
    expect(ref.universe).toEqual(universe)
    expect(ref.opens).toHaveLength(2752)
    expect(ref.closes).toHaveLength(2752)
    // Signals keep their development history. Only the account resets at the OOS boundary.
    const { weights, returns } = replay(ref.closes, ref.opens, [
      [0, 2264],
      [2264, 2752],
    ])
    expect(maxError(weights, ref.weights)).toBeLessThan(1e-12)
    expect(maxError(returns, ref.returns)).toBeLessThan(1e-12)
  })
}
