import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { decodeTechnicalMarketFeature, TechnicalReadiness } from '../market-data/features/technical-contract'
import fixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import { observedMarketForCandidate } from './xenon-observed-market'

const technical = Result.getOrThrow(decodeTechnicalMarketFeature(fixture))
const input = {
  technical,
  symbol: technical.material.symbol,
  observedAtMs: technical.computedAtMs,
  windowEndMs: technical.material.windowEndMs,
  lastBarAtMs: technical.material.windowEndMs - 60_000,
  lastCloseMicros: 100_000_000n,
  hasMinuteGaps: false,
}

test('observed market facts preserve direction and exact price comparisons in micros', () => {
  expect(observedMarketForCandidate(input)).toEqual({
    minuteBars: 'COMPLETE',
    closeVsFiveMinuteVwap: 'ABOVE',
    closeVsBollingerBands: 'INSIDE',
    fastVsSlowEma: 'AT',
    macdVsSignal: 'AT',
  })
  expect(observedMarketForCandidate({ ...input, lastCloseMicros: 99_499_999n })).toMatchObject({
    closeVsFiveMinuteVwap: 'BELOW',
    closeVsBollingerBands: 'BELOW',
  })
})

test('a session gap cannot turn a missing EMA into zero or erase a valid five-minute reading', () => {
  const values = {
    ...technical.material.values,
    ema12PriceMicros: { status: TechnicalReadiness.Gap, value: null },
    macdPriceMicros: { status: TechnicalReadiness.Warming, value: null },
    bollingerLowerPriceMicros: { status: TechnicalReadiness.Gap, value: null },
  }
  expect(
    observedMarketForCandidate({
      ...input,
      hasMinuteGaps: true,
      technical: { ...technical, material: { ...technical.material, values } },
    }),
  ).toEqual({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'ABOVE',
    closeVsBollingerBands: 'UNAVAILABLE',
    fastVsSlowEma: 'UNAVAILABLE',
    macdVsSignal: 'UNAVAILABLE',
  })
})

test('never substitutes a different symbol, future observation, older window or missing close', () => {
  for (const override of [
    { technical: undefined },
    { symbol: 'QQQ' },
    { observedAtMs: input.observedAtMs - 1 },
    { windowEndMs: input.windowEndMs + 60_000, lastBarAtMs: input.windowEndMs },
    { lastBarAtMs: input.lastBarAtMs - 60_000 },
  ]) {
    expect(observedMarketForCandidate({ ...input, ...override })).toEqual({
      minuteBars: 'COMPLETE',
      closeVsFiveMinuteVwap: 'UNAVAILABLE',
      closeVsBollingerBands: 'UNAVAILABLE',
      fastVsSlowEma: 'UNAVAILABLE',
      macdVsSignal: 'UNAVAILABLE',
    })
  }
})
