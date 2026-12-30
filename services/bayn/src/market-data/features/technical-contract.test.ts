import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fixture from './fixtures/technical-indicators-v1.json'
import fixtureV3 from './fixtures/technical-indicators-v3.json'
import { canonicalHashV1Result } from '../../hash'
import type { IntradayBar } from '../intraday/model'
import {
  decodeTechnicalMarketFeature,
  TechnicalFeatureDefinition,
  technicalFeatureMatchesBars,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from './technical-contract'

const rehash = (material: typeof fixture.material | TechnicalMarketFeature['material']) => ({
  ...fixture,
  material,
  featureId: Result.getOrThrow(canonicalHashV1Result(material)),
})
const rawBars = (): IntradayBar[] =>
  fixture.material.inputs.map((input) => ({
    provider: 'alpaca',
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    marketSession: 'regular',
    universeId: fixture.material.universeId,
    universeSymbolHash: fixture.material.universeSymbolHash,
    symbol: 'AAPL',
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
  }))

test('Kotlin fixture decodes with exact definition hash, readiness and units', () => {
  const feature = Result.getOrThrow(decodeTechnicalMarketFeature(fixture))
  expect<unknown>(feature).toEqual(fixture)
  expect(feature.material.inputs).toHaveLength(61)
  expect(feature.material.values.ema12PriceMicros).toEqual({ status: TechnicalReadiness.Ready, value: '100000000' })
  expect(feature.material.values.vwapSessionPriceMicros.value).toBe('99500000')
  expect(feature.material.values.macdPriceMicros.value).toBe('0')
  expect(feature.material.values.realizedVolatility60ReturnsPpm.value).toBe('0')
})

test('technical producer provenance joins the exact current raw window', () => {
  const feature = Result.getOrThrow(decodeTechnicalMarketFeature(fixture))
  const bars = rawBars().slice(-30)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(feature, bars))).toBe(true)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(feature, bars.toReversed()))).toBe(true)
  expect(
    Result.getOrThrow(
      technicalFeatureMatchesBars(
        feature,
        bars.map((bar, index) => (index === 0 ? { ...bar, sourceOffset: '999' } : bar)),
      ),
    ),
  ).toBe(false)
  expect(
    Result.getOrThrow(
      technicalFeatureMatchesBars(
        feature,
        bars.map((bar) => ({ ...bar, close: 100.1 })),
      ),
    ),
  ).toBe(false)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(feature, rawBars().slice(0, 30)))).toBe(false)
})

test('content, definition, timing, input and readiness forgeries fail even when rehashed', () => {
  const material = fixture.material
  const values = material.values
  const bad = [
    { ...fixture, featureId: 'a'.repeat(64) },
    rehash({ ...material, definitionHash: 'a'.repeat(64) }),
    rehash({ ...material, windowStartMs: material.windowStartMs + 60_000 }),
    rehash({ ...material, sessionDate: '2026-09-12' }),
    rehash({ ...material, inputs: material.inputs.toReversed() }),
    rehash({ ...material, inputs: material.inputs.slice(0, -1) }),
    rehash({ ...material, values: { ...values, ema12PriceMicros: { status: 'WARMING', value: '100000000' } } }),
    rehash({ ...material, values: { ...values, rsi14Micros: { status: 'READY', value: '100000001' } } }),
    rehash({ ...material, values: { ...values, realizedVolatility60ReturnsPpm: { status: 'READY', value: '-1' } } }),
    { ...fixture, computedAtMs: material.windowEndMs - 5001 },
    { ...fixture, unexpected: 'field' },
  ]
  for (const value of bad) expect(Result.isFailure(decodeTechnicalMarketFeature(value))).toBe(true)
})

test('gaps make recursive values unavailable while a contiguous tail can remain ready', () => {
  const material = fixture.material
  const gap = { status: TechnicalReadiness.Gap, value: null }
  const changed = {
    ...material,
    inputs: material.inputs.slice(1),
    values: {
      ...material.values,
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
  expect(
    Result.isSuccess(
      decodeTechnicalMarketFeature({
        ...fixture,
        material: changed,
        featureId: Result.getOrThrow(canonicalHashV1Result(changed)),
      }),
    ),
  ).toBe(true)
})

test('window-bounded provenance match rejects sparse windows missing prefix bars and orders fractional instants chronologically', () => {
  const feature = Result.getOrThrow(decodeTechnicalMarketFeature(fixture))
  const windowStartMs = feature.material.windowEndMs - 30 * 60_000
  const last30 = rawBars().slice(-30)
  // Full 30-minute window matches exactly when windowStartMs is supplied.
  expect(Result.getOrThrow(technicalFeatureMatchesBars(feature, last30, windowStartMs))).toBe(true)
  // Dropping the first bar inside [windowStartMs, windowEndMs) must NOT silently suffix-match.
  expect(Result.getOrThrow(technicalFeatureMatchesBars(feature, last30.slice(1), windowStartMs))).toBe(false)

  // A genuinely sparse feature where BOTH bars and material.inputs omit minute 0 matches cleanly.
  const gap = { status: TechnicalReadiness.Gap, value: null }
  const sparseMaterial = {
    ...feature.material,
    inputs: feature.material.inputs.slice(1),
    values: {
      ...feature.material.values,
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
  const sparseFeature = Result.getOrThrow(decodeTechnicalMarketFeature(rehash(sparseMaterial)))
  const sparseBars = rawBars().slice(1)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(sparseFeature, sparseBars, sparseMaterial.windowStartMs))).toBe(
    true,
  )
  expect(
    Result.getOrThrow(technicalFeatureMatchesBars(sparseFeature, sparseBars.slice(1), sparseMaterial.windowStartMs)),
  ).toBe(false)

  // Mixed fractional-second ISO strings ('...00Z' vs '...00.000Z') must still match chronologically.
  const mixedIsoBars = last30.map((bar, index) => ({
    ...bar,
    eventAt: index % 2 === 0 ? bar.eventAt.replace('.000Z', 'Z') : bar.eventAt.replace('.000Z', '.000000000Z'),
  }))
  expect(Result.getOrThrow(technicalFeatureMatchesBars(feature, mixedIsoBars.toReversed(), windowStartMs))).toBe(true)
})

test('v3 fixture decodes and allows post-gap recursive recovery while enforcing elapsed-horizon GAP and v2 replay isolation', () => {
  const v3 = Result.getOrThrow(decodeTechnicalMarketFeature(fixtureV3))
  expect<unknown>(v3).toEqual(fixtureV3)
  expect(v3.material.definitionId).toBe(TechnicalFeatureDefinition.Indicators1mV3)
  expect(v3.material.definitionHash).not.toBe(fixture.material.definitionHash)

  const gap = { status: TechnicalReadiness.Gap, value: null }
  const rehashV3 = (material: TechnicalMarketFeature['material']) => ({
    ...fixtureV3,
    material,
    featureId: Result.getOrThrow(canonicalHashV1Result(material)),
  })

  // Dropping minute 0 leaves 60 contiguous minutes (61 elapsed): recursive + bollinger + 5m stay READY;
  // session-wide AND realizedVolatility60ReturnsPpm MUST be GAP (not WARMING).
  const recoveredMaterial = {
    ...v3.material,
    inputs: v3.material.inputs.slice(1),
    values: {
      ...v3.material.values,
      weightedCloseSessionPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: gap,
    },
  }
  const recoveredV3 = Result.getOrThrow(decodeTechnicalMarketFeature(rehashV3(recoveredMaterial)))
  expect(recoveredV3.material.values.ema12PriceMicros.status).toBe(TechnicalReadiness.Ready)
  expect(recoveredV3.material.values.macdPriceMicros.status).toBe(TechnicalReadiness.Ready)
  expect(recoveredV3.material.values.rsi14Micros.status).toBe(TechnicalReadiness.Ready)
  expect(recoveredV3.material.values.realizedVolatility60ReturnsPpm.status).toBe(TechnicalReadiness.Gap)

  // v3 rejects WARMING once elapsedMinutes >= horizon.
  const badWarming = {
    ...recoveredMaterial,
    values: {
      ...recoveredMaterial.values,
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    },
  }
  expect(Result.isFailure(decodeTechnicalMarketFeature(rehashV3(badWarming)))).toBe(true)

  // v2 MUST reject READY ema12 on the exact same gapped input.
  const forgedV2 = {
    ...recoveredMaterial,
    definitionId: TechnicalFeatureDefinition.Indicators1m,
    definitionHash: fixture.material.definitionHash,
  }
  expect(Result.isFailure(decodeTechnicalMarketFeature(rehashV3(forgedV2)))).toBe(true)

  // Swapping v3 definitionId with v2 definitionHash must fail closed.
  expect(
    Result.isFailure(
      decodeTechnicalMarketFeature(rehashV3({ ...v3.material, definitionHash: fixture.material.definitionHash })),
    ),
  ).toBe(true)

  // Window-bounded provenance matching works identically on gapped v3 receipts.
  const sparseBars = rawBars().slice(1)
  expect(
    Result.getOrThrow(technicalFeatureMatchesBars(recoveredV3, sparseBars, recoveredV3.material.windowStartMs)),
  ).toBe(true)
})
