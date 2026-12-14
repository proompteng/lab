import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { evidence, fixture, synthetic } from './fixtures.test-support'
import { asset, growthPolicy, universe } from './policy'
import { computeMacroSwingGrowthSignal, replayMacroSwingGrowthSignals } from './signals'

const replay = (closes: readonly (number | null)[][]) =>
  Result.getOrThrow(replayMacroSwingGrowthSignals(growthPolicy, { universe, closes }))
const signal = (snapshot: ReturnType<typeof fixture>) =>
  Result.getOrThrow(computeMacroSwingGrowthSignal(growthPolicy, evidence(snapshot)))

test('the same completed prefix produces the same next-open vector regardless of input order or subsequent shocks', () => {
  const snapshot = fixture(210)
  const actual = signal(snapshot)
  expect(actual).toMatchObject({
    signalDate: snapshot.calendar[209].date,
    signalCloseAt: snapshot.calendar[209].closeAt,
    executionDate: snapshot.calendar[210].date,
    executionOpenAt: snapshot.calendar[210].openAt,
  })
  for (const rows of snapshot.bars) rows.reverse()
  expect(signal(snapshot)).toEqual(actual)
  const prices = synthetic()
  const before = replay(prices)
  expect(before[210]).toEqual(actual.weights)
  for (const row of prices.slice(210)) row[asset.SPY] *= 0.1
  const changed = replay(prices)
  expect(changed.slice(0, 211)).toEqual(before.slice(0, 211))
  expect(changed[211]).not.toEqual(before[211])
  expect(Object.isFrozen(actual.weights)).toBe(true)
})

test('61 ETF and 201 stock closes must be contiguous; no padding or imputation', () => {
  const prices: (number | null)[][] = synthetic()
  prices[10][asset.NVDA] = null
  prices[21][asset.EEM] = null
  const weights = replay(prices)
  expect(
    weights
      .slice(0, 61)
      .flat()
      .every((w) => w === 0),
  ).toBe(true)
  expect(weights[61][asset.SPY]).toBeGreaterThan(0)
  expect(weights[82][asset.EEM]).toBe(0)
  expect(weights[83][asset.EEM]).toBeGreaterThan(0)
  expect(weights[200].slice(asset.NVDA).every((w) => w === 0)).toBe(true)
  expect(weights[201][asset.AVGO]).toBeGreaterThan(0)
  expect(weights[211][asset.NVDA]).toBe(0)
  expect(weights[212][asset.NVDA]).toBeGreaterThan(0)
})

test('missing SPY extinguishes equity risk and leaves only eligible defensive and commodity budgets', () => {
  const prices: (number | null)[][] = synthetic()
  prices[200][asset.SPY] = null
  const row = replay(prices)[201]
  expect([...row.slice(0, asset.DBC), ...row.slice(asset.NVDA)]).toEqual(Array(13).fill(0))
  expect(row[asset.GLD]).toBeGreaterThan(0)
})

test('constant prices hit the direct growth cap, while unallocated exposure stays in cash', () => {
  const prices = Array.from({ length: 202 }, () => universe.map(() => 100))
  const weights = replay(prices)[201]
  expect(weights.slice(asset.NVDA).reduce((sum, w) => sum + w, 0)).toBeCloseTo(0.24, 14)
  expect(Math.max(...weights.slice(asset.NVDA))).toBeLessThanOrEqual(0.05)
  expect(weights.reduce((sum, w) => sum + w, 0)).toBeLessThan(0.99)
})

test('perfectly correlated assets share one 12% annualized volatility ceiling', () => {
  const prices = Array.from({ length: 202 }, (_, t) => universe.map(() => (t % 2 === 0 ? 100 : 104)))
  const gross = replay(prices)[201].reduce((sum, w) => sum + w, 0)
  // Each even-length window contains equal numbers of up and down returns.
  const halfRange = (104 / 100 - 100 / 104) / 2
  const annualVol = halfRange * Math.sqrt(252 * ((0.4 * 20) / 19 + (0.6 * 60) / 59))
  expect(Math.abs(gross * annualVol - 0.12)).toBeLessThan(1e-12)
})

test('fails closed for insufficient or incomplete production tape, duplicate, wrong-day and mistimed closes', () => {
  const corruptions: ((s: ReturnType<typeof fixture>) => void)[] = [
    (s) => s.bars[20].pop(),
    (s) => s.bars[20].push(s.bars[20][0]),
    (s) => {
      s.bars[20][0].date = s.calendar[21].date
    },
    (s) => {
      s.bars[20][0].availableAt = s.calendar[20].closeAt - 1
    },
    (s) => {
      s.bars[20][0].availableAt = s.calendar[21].openAt + 1
    },
    (s) => {
      s.calendar[20] = s.calendar[21]
    },
    (s) => {
      s.calendar[20].closeAt = s.calendar[20].openAt
    },
    (s) => {
      s.adjustment = 'raw'
    },
    (s) => s.calendar.pop(),
  ]
  for (const corrupt of corruptions) {
    const snapshot = fixture()
    corrupt(snapshot)
    expect(Result.isFailure(computeMacroSwingGrowthSignal(growthPolicy, evidence(snapshot)))).toBe(true)
  }
  expect(Result.isFailure(computeMacroSwingGrowthSignal(growthPolicy, evidence(fixture(200))))).toBe(true)
})

test('binds the hash, cutoff and exact evidence shape', () => {
  const input = evidence(fixture())
  for (const change of [
    { asOf: input.asOf + 1 },
    { asOf: input.snapshot.calendar[200].closeAt - 1 },
    { unbound: true },
  ])
    expect(Result.isFailure(computeMacroSwingGrowthSignal(growthPolicy, { ...input, ...change }))).toBe(true)
  input.snapshot.bars[0][0].close++
  const result = computeMacroSwingGrowthSignal(growthPolicy, input)
  expect(Result.isFailure(result) && result.failure.message).toContain('SHA-256 mismatch')
})

test('invalid dimensions, reordered columns, nonpositive and nonfinite marks or arithmetic fail as Results', () => {
  for (const price of [NaN, Infinity, 0, -1, Number.MAX_VALUE, Number.MIN_VALUE]) {
    const closes = synthetic()
    closes[60][asset.SPY] = price
    expect(Result.isFailure(replayMacroSwingGrowthSignals(growthPolicy, { universe, closes }))).toBe(true)
  }
  expect(Result.isFailure(replayMacroSwingGrowthSignals(growthPolicy, { universe, closes: [[1, 2]] }))).toBe(true)
  expect(
    Result.isFailure(
      replayMacroSwingGrowthSignals(growthPolicy, { universe: [...universe].reverse(), closes: synthetic() }),
    ),
  ).toBe(true)
})
