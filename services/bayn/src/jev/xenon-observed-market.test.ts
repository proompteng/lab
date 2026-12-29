import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import type { IntradayBar } from '../market-data/intraday/model'
import {
  decodeTechnicalMarketFeature,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import fixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import { observedMarketForCandidate } from './xenon-observed-market'

type TestMaterial = typeof fixture.material | TechnicalMarketFeature['material']

const rehash = (material: TestMaterial, overrides?: Partial<typeof fixture>) => ({
  ...fixture,
  ...overrides,
  material,
  featureId: Result.getOrThrow(canonicalHashV1Result(material)),
})

const sourceBarsFor = (material: TestMaterial, overrides?: Partial<IntradayBar>): IntradayBar[] =>
  material.inputs.map((input) => ({
    provider: 'alpaca',
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    marketSession: 'regular',
    universeId: material.universeId,
    universeSymbolHash: material.universeSymbolHash,
    symbol: material.symbol,
    channel: 'bars',
    final: true,
    schemaVersion: 1,
    eventAt: new Date(Number(BigInt(input.eventTimeNanos) / 1_000_000n)).toISOString(),
    ingestedAt: new Date(Number(BigInt(input.ingestionTimeNanos) / 1_000_000n)).toISOString(),
    sourceTopic: input.sourceTopic,
    sourcePartition: input.sourcePartition,
    sourceOffset: input.sourceOffset,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 2,
    vwap: 99.5,
    tradeCount: '2',
    ...overrides,
  }))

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
const allUnavailable = (minuteBars: 'COMPLETE' | 'GAPS' = 'COMPLETE') => ({
  minuteBars,
  closeVsFiveMinuteVwap: 'UNAVAILABLE' as const,
  closeVsBollingerBands: 'UNAVAILABLE' as const,
  fastVsSlowEma: 'UNAVAILABLE' as const,
  macdVsSignal: 'UNAVAILABLE' as const,
})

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

test('a valid gapped technical feature marks recursive indicators UNAVAILABLE while keeping contiguous 5m VWAP', () => {
  const gap = { status: TechnicalReadiness.Gap, value: null }
  const gappedMaterial = {
    ...technical.material,
    inputs: technical.material.inputs.slice(1),
    values: {
      ...technical.material.values,
      ema12PriceMicros: gap,
      ema26PriceMicros: gap,
      macdPriceMicros: gap,
      macdSignalPriceMicros: gap,
      macdHistogramPriceMicros: gap,
      rsi14Micros: gap,
      weightedCloseSessionPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    },
  }
  const gappedFeature = Result.getOrThrow(decodeTechnicalMarketFeature(rehash(gappedMaterial)))
  const gappedBars = sourceBarsFor(gappedMaterial)
  expect(
    observedMarketForCandidate({
      ...input,
      technical: gappedFeature,
      sessionDate: gappedMaterial.sessionDate,
      windowStartMs: gappedMaterial.windowStartMs,
      technicalAvailableAtMs: gappedFeature.computedAtMs,
      observedAt: new Date(gappedFeature.computedAtMs).toISOString(),
      bars: gappedBars,
      hasMinuteGaps: true,
    }),
  ).toEqual({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'ABOVE',
    closeVsBollingerBands: 'INSIDE',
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
    expect(observedMarketForCandidate({ ...input, ...override })).toEqual(allUnavailable())
  }
})

test('rejects tampered featureId, mismatched session/window/availability, and future bar ingestion provenance', () => {
  const bars = sourceBarsFor(technical.material)
  const observedAt = new Date(technical.computedAtMs).toISOString()
  const base = {
    ...input,
    sessionDate: technical.material.sessionDate,
    windowStartMs: technical.material.windowStartMs,
    technicalAvailableAtMs: technical.computedAtMs,
    observedAt,
    bars,
  }
  expect(observedMarketForCandidate(base)).toEqual({
    minuteBars: 'COMPLETE',
    closeVsFiveMinuteVwap: 'ABOVE',
    closeVsBollingerBands: 'INSIDE',
    fastVsSlowEma: 'AT',
    macdVsSignal: 'AT',
  })

  // Unrehashed tampered values must fail closed even though fields look valid.
  const tamperedValues = {
    ...technical,
    material: {
      ...technical.material,
      values: {
        ...technical.material.values,
        vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '101000000' },
      },
    },
  }
  expect(observedMarketForCandidate({ ...base, technical: tamperedValues })).toEqual(allUnavailable())

  // Mismatched sessionDate, windowStartMs, or future technicalAvailableAtMs.
  expect(observedMarketForCandidate({ ...base, sessionDate: '2026-09-12' })).toEqual(allUnavailable())
  expect(
    observedMarketForCandidate({ ...base, windowStartMs: technical.material.windowStartMs + 60_000 }),
  ).toEqual(allUnavailable())
  expect(observedMarketForCandidate({ ...base, technicalAvailableAtMs: technical.computedAtMs + 1 })).toEqual(
    allUnavailable(),
  )

  // Future input ingestionTimeNanos relative to observedAt must fail closed.
  const futureObservedMs = technical.material.windowEndMs
  expect(
    observedMarketForCandidate({
      ...base,
      observedAtMs: futureObservedMs,
      observedAt: new Date(futureObservedMs).toISOString(),
      technicalAvailableAtMs: futureObservedMs,
      technical: { ...technical, computedAtMs: futureObservedMs },
    }),
  ).toEqual(allUnavailable())
})

test('rejects stale, revised, replaced, non-final, wrong-session bars or mismatched lastCloseMicros', () => {
  const bars = sourceBarsFor(technical.material)
  const observedAt = new Date(technical.computedAtMs).toISOString()
  const base = {
    ...input,
    sessionDate: technical.material.sessionDate,
    windowStartMs: technical.material.windowStartMs,
    technicalAvailableAtMs: technical.computedAtMs,
    observedAt,
    bars,
  }
  const replaceLast = (patch: Partial<IntradayBar>) =>
    bars.map((bar, idx) => (idx === bars.length - 1 ? { ...bar, ...patch } : bar))

  for (const override of [
    { bars: replaceLast({ close: 100.5 }) },
    { bars: replaceLast({ vwap: 99.75 }) },
    { bars: replaceLast({ sourceOffset: '9999' }) },
    { bars: replaceLast({ ingestedAt: new Date(technical.material.windowEndMs + 2_000).toISOString() }) },
    { bars: replaceLast({ final: false }) },
    { bars: replaceLast({ marketSession: 'pre' as const }) },
    { bars: replaceLast({ symbol: 'QQQ' }) },
    { lastCloseMicros: 100_000_001n },
  ]) {
    expect(observedMarketForCandidate({ ...base, ...override })).toEqual(allUnavailable())
  }
})

test('preserves honest UNAVAILABLE on SOURCE_MISSING, ZERO_VOLUME, 5m/20m gaps, and inconsistent Bollinger bands', () => {
  const bars = sourceBarsFor(technical.material)
  const observedAt = new Date(technical.computedAtMs).toISOString()
  const base = {
    ...input,
    sessionDate: technical.material.sessionDate,
    windowStartMs: technical.material.windowStartMs,
    technicalAvailableAtMs: technical.computedAtMs,
    observedAt,
    bars,
  }

  const sourceMissingMaterial = {
    ...technical.material,
    values: {
      ...technical.material.values,
      vwap5mPriceMicros: { status: TechnicalReadiness.SourceMissing, value: null },
      vwapSessionPriceMicros: { status: TechnicalReadiness.SourceMissing, value: null },
    },
  }
  expect(
    observedMarketForCandidate({
      ...base,
      technical: Result.getOrThrow(decodeTechnicalMarketFeature(rehash(sourceMissingMaterial))),
    }).closeVsFiveMinuteVwap,
  ).toBe('UNAVAILABLE')

  const zeroVolMaterial = {
    ...technical.material,
    values: {
      ...technical.material.values,
      vwap5mPriceMicros: { status: TechnicalReadiness.ZeroVolume, value: null },
      weightedClose5mPriceMicros: { status: TechnicalReadiness.ZeroVolume, value: null },
    },
  }
  expect(
    observedMarketForCandidate({
      ...base,
      technical: Result.getOrThrow(decodeTechnicalMarketFeature(rehash(zeroVolMaterial))),
    }).closeVsFiveMinuteVwap,
  ).toBe('UNAVAILABLE')

  // Missing bar inside the last 5 minutes makes vwap5m/Bollinger/EMA/MACD all UNAVAILABLE and marks GAPS.
  const fiveMinGapInputs = technical.material.inputs.filter((_, idx) => idx !== technical.material.inputs.length - 3)
  const fiveMinGapBars = bars.filter((_, idx) => idx !== bars.length - 3)
  const gap = { status: TechnicalReadiness.Gap, value: null }
  const fiveMinGapMaterial = {
    ...technical.material,
    inputs: fiveMinGapInputs,
    values: {
      ...technical.material.values,
      ema12PriceMicros: gap,
      ema26PriceMicros: gap,
      macdPriceMicros: gap,
      macdSignalPriceMicros: gap,
      macdHistogramPriceMicros: gap,
      rsi14Micros: gap,
      bollingerMiddlePriceMicros: gap,
      bollingerUpperPriceMicros: gap,
      bollingerLowerPriceMicros: gap,
      weightedClose5mPriceMicros: gap,
      weightedCloseSessionPriceMicros: gap,
      vwap5mPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    },
  }
  expect(
    observedMarketForCandidate({
      ...base,
      technical: Result.getOrThrow(decodeTechnicalMarketFeature(rehash(fiveMinGapMaterial))),
      bars: fiveMinGapBars,
      hasMinuteGaps: true,
    }),
  ).toEqual(allUnavailable('GAPS'))

  // A 20m gap preserves vwap5m while marking Bollinger, EMA, and MACD UNAVAILABLE.
  const twentyMinGapInputs = technical.material.inputs.filter((_, idx) => idx !== technical.material.inputs.length - 10)
  const twentyMinGapBars = bars.filter((_, idx) => idx !== bars.length - 10)
  const twentyMinGapMaterial = {
    ...technical.material,
    inputs: twentyMinGapInputs,
    values: {
      ...technical.material.values,
      ema12PriceMicros: gap,
      ema26PriceMicros: gap,
      macdPriceMicros: gap,
      macdSignalPriceMicros: gap,
      macdHistogramPriceMicros: gap,
      rsi14Micros: gap,
      bollingerMiddlePriceMicros: gap,
      bollingerUpperPriceMicros: gap,
      bollingerLowerPriceMicros: gap,
      weightedCloseSessionPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    },
  }
  expect(
    observedMarketForCandidate({
      ...base,
      technical: Result.getOrThrow(decodeTechnicalMarketFeature(rehash(twentyMinGapMaterial))),
      bars: twentyMinGapBars,
      hasMinuteGaps: true,
    }),
  ).toEqual({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'ABOVE',
    closeVsBollingerBands: 'UNAVAILABLE',
    fastVsSlowEma: 'UNAVAILABLE',
    macdVsSignal: 'UNAVAILABLE',
  })

  // Missing or inverted bollingerMiddlePriceMicros makes closeVsBollingerBands UNAVAILABLE.
  const badBollingerMaterial = {
    ...technical.material,
    values: {
      ...technical.material.values,
      bollingerMiddlePriceMicros: { status: TechnicalReadiness.Ready, value: '101000000' },
    },
  }
  expect(
    observedMarketForCandidate({
      ...base,
      technical: Result.getOrThrow(decodeTechnicalMarketFeature(rehash(badBollingerMaterial))),
    }).closeVsBollingerBands,
  ).toBe('UNAVAILABLE')

  // Calling with hasMinuteGaps: true without bars still forces EMA and MACD UNAVAILABLE.
  expect(observedMarketForCandidate({ ...input, hasMinuteGaps: true })).toMatchObject({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'ABOVE',
    fastVsSlowEma: 'UNAVAILABLE',
    macdVsSignal: 'UNAVAILABLE',
  })
})
