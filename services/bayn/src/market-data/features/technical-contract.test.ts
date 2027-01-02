import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fixture from './fixtures/technical-indicators-v1.json'
import fixtureV3 from './fixtures/technical-indicators-v3.json'
import fixtureV4 from './fixtures/technical-indicators-v4.json'
import { canonicalHashV1Result } from '../../hash'
import type { IntradayBar } from '../intraday/model'
import {
  decodeTechnicalMarketFeature,
  isTechnicalFeatureV4,
  TechnicalFeatureDefinition,
  technicalFeatureInputCount,
  technicalFeatureMatchesBars,
  technicalInputRevisionSum,
  technicalInputsDigest,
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

test('v4 fixture decodes compactly, validates carried-forward session VWAP, and verifies full-session and partial-window bars', () => {
  const v3 = Result.getOrThrow(decodeTechnicalMarketFeature(fixtureV3))
  const v4 = Result.getOrThrow(decodeTechnicalMarketFeature(fixtureV4))
  expect<unknown>(v4).toEqual(fixtureV4)
  expect(isTechnicalFeatureV4(v4)).toBe(true)
  expect(isTechnicalFeatureV4(v3)).toBe(false)
  expect(v4.material.definitionId).toBe(TechnicalFeatureDefinition.Indicators1mV4)
  expect(v4.material.definitionHash).not.toBe(v3.material.definitionHash)
  expect(v4.material.inputs).toHaveLength(1)
  expect(technicalFeatureInputCount(v4)).toBe(61)
  expect(v4.material.inputRevisionSum).toBe(technicalInputRevisionSum(v3.material.inputs))
  expect(v4.material.suffixCount).toBe(61)
  expect(v4.material.openAnchored).toBe(true)
  expect(v4.material.maxGap).toBe(0)
  expect(v4.material.vwapCarried).toBe(false)
  expect(v4.material.barTraded).toBe(true)
  expect(v4.material.values).toEqual(v3.material.values)
  expect(v4.material.inputsDigest).toBe(Result.getOrThrow(technicalInputsDigest(v3.material.inputs)))
  expect(Buffer.byteLength(JSON.stringify(v4))).toBeLessThan(2200)

  const bars = rawBars()
  const windowStartMs = v4.material.windowEndMs - 30 * 60_000
  const last30 = bars.slice(-30)
  // Full session cryptographically verifies inputsDigest and inputRevisionSum over all 61 bars.
  expect(Result.getOrThrow(technicalFeatureMatchesBars(v4, bars, v4.material.windowStartMs))).toBe(true)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(v4, bars.toReversed(), v4.material.windowStartMs))).toBe(true)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(v4, bars))).toBe(true)
  // Tampering bar 0 or bar 40 (price, ingestion time, or offset while keeping latest bar 60 unchanged) fails closed.
  expect(
    Result.getOrThrow(
      technicalFeatureMatchesBars(
        v4,
        bars.map((bar, index) => (index === 0 ? { ...bar, close: 100.1 } : bar)),
        v4.material.windowStartMs,
      ),
    ),
  ).toBe(false)
  expect(
    Result.getOrThrow(
      technicalFeatureMatchesBars(
        v4,
        bars.map((bar, index) => (index === 40 ? { ...bar, close: 100.25 } : bar)),
        v4.material.windowStartMs,
      ),
    ),
  ).toBe(false)
  const latestIngestedMs = Date.parse(bars.at(-1)!.ingestedAt)
  expect(
    Result.getOrThrow(
      technicalFeatureMatchesBars(
        v4,
        bars.map((bar, index) =>
          index === 40
            ? { ...bar, ingestedAt: new Date(latestIngestedMs + 1_000).toISOString(), sourceOffset: '61' }
            : bar,
        ),
        v4.material.windowStartMs,
      ),
    ),
  ).toBe(false)
  // Partial 30-bar slices MUST fail closed on v4 (cannot verify overlapping non-latest bars without full session).
  expect(Result.getOrThrow(technicalFeatureMatchesBars(v4, last30, windowStartMs))).toBe(false)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(v4, last30))).toBe(false)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(v4, last30.slice(1), windowStartMs))).toBe(false)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(v4, bars.slice(0, 30)))).toBe(false)

  const gap = { status: TechnicalReadiness.Gap, value: null }
  const rehashV4 = (material: TechnicalMarketFeature['material']) => ({
    ...fixtureV4,
    material,
    featureId: Result.getOrThrow(canonicalHashV1Result(material)),
  })

  // Isolated 1m gap at index 5 (open anchored): session VWAP stays READY with vwapCarried=true; rv60 is GAP.
  const isolatedInputs = v3.material.inputs.filter((_, index) => index !== 5)
  const isolatedBars = bars.filter((_, index) => index !== 5)
  const isolatedMaterial: TechnicalMarketFeature['material'] = {
    ...v4.material,
    inputsDigest: Result.getOrThrow(technicalInputsDigest(isolatedInputs)),
    inputCount: isolatedInputs.length,
    inputRevisionSum: technicalInputRevisionSum(isolatedInputs),
    suffixCount: 55,
    openAnchored: true,
    maxGap: 1,
    vwapCarried: true,
    barTraded: true,
    values: {
      ...v4.material.values,
      realizedVolatility60ReturnsPpm: gap,
    },
  }
  const isolatedV4 = Result.getOrThrow(decodeTechnicalMarketFeature(rehashV4(isolatedMaterial)))
  expect(isolatedV4.material.values.vwapSessionPriceMicros.status).toBe(TechnicalReadiness.Ready)
  expect(isolatedV4.material.vwapCarried).toBe(true)
  expect(
    Result.getOrThrow(technicalFeatureMatchesBars(isolatedV4, isolatedBars, isolatedV4.material.windowStartMs)),
  ).toBe(true)

  // Over-reported maxGap on full-session bars MUST fail closed (observedMaxGap=1 vs claimed maxGap=2).
  const twoSeparateInputs = v3.material.inputs.filter((_, index) => index !== 5 && index !== 10)
  const twoSeparateBars = bars.filter((_, index) => index !== 5 && index !== 10)
  const overReportedMaxGapMaterial: TechnicalMarketFeature['material'] = {
    ...v4.material,
    inputsDigest: Result.getOrThrow(technicalInputsDigest(twoSeparateInputs)),
    inputCount: twoSeparateInputs.length,
    inputRevisionSum: technicalInputRevisionSum(twoSeparateInputs),
    suffixCount: 50,
    openAnchored: true,
    maxGap: 2,
    vwapCarried: false,
    barTraded: true,
    values: {
      ...v4.material.values,
      weightedCloseSessionPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: gap,
    },
  }
  const overReportedMaxGapV4 = Result.getOrThrow(decodeTechnicalMarketFeature(rehashV4(overReportedMaxGapMaterial)))
  expect(
    Result.getOrThrow(
      technicalFeatureMatchesBars(overReportedMaxGapV4, twoSeparateBars, overReportedMaxGapV4.material.windowStartMs),
    ),
  ).toBe(false)
  expect(Result.getOrThrow(technicalFeatureMatchesBars(overReportedMaxGapV4, twoSeparateBars))).toBe(false)

  // Zero-volume current bar on complete session: vwapCarried=true, barTraded=false.
  const zeroCurrentMaterial: TechnicalMarketFeature['material'] = {
    ...v4.material,
    vwapCarried: true,
    barTraded: false,
  }
  expect(Result.isSuccess(decodeTechnicalMarketFeature(rehashV4(zeroCurrentMaterial)))).toBe(true)

  // Unanchored opening (missing minute 0) and 2-minute continuity break MUST fail closed (session VWAP = GAP).
  const unanchoredInputs = v3.material.inputs.slice(1)
  const unanchoredMaterial: TechnicalMarketFeature['material'] = {
    ...v4.material,
    inputsDigest: Result.getOrThrow(technicalInputsDigest(unanchoredInputs)),
    inputCount: 60,
    inputRevisionSum: technicalInputRevisionSum(unanchoredInputs),
    suffixCount: 60,
    openAnchored: false,
    maxGap: 0,
    vwapCarried: false,
    barTraded: true,
    values: {
      ...v4.material.values,
      weightedCloseSessionPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: gap,
    },
  }
  expect(Result.isSuccess(decodeTechnicalMarketFeature(rehashV4(unanchoredMaterial)))).toBe(true)

  const twoMinuteBreakInputs = v3.material.inputs.filter((_, i) => i !== 10 && i !== 11)
  const twoMinuteBreakMaterial: TechnicalMarketFeature['material'] = {
    ...v4.material,
    inputsDigest: Result.getOrThrow(technicalInputsDigest(twoMinuteBreakInputs)),
    inputCount: 59,
    inputRevisionSum: technicalInputRevisionSum(twoMinuteBreakInputs),
    suffixCount: 49,
    openAnchored: true,
    maxGap: 2,
    vwapCarried: false,
    barTraded: true,
    values: {
      ...v4.material.values,
      weightedCloseSessionPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: gap,
    },
  }
  expect(Result.isSuccess(decodeTechnicalMarketFeature(rehashV4(twoMinuteBreakMaterial)))).toBe(true)

  // Forgeries MUST fail closed.
  const invalidV4 = [
    // Missing v4 fields or extra inputs in v4
    rehashV4({ ...v4.material, inputs: v3.material.inputs.slice(-2) }),
    // Forged inputRevisionSum format or out-of-bounds value
    rehashV4({ ...v4.material, inputRevisionSum: '12345' }),
    rehashV4({ ...v4.material, inputRevisionSum: '1:0:0' }),
    // Forged vwapCarried=false on isolated gap READY session VWAP
    rehashV4({ ...isolatedMaterial, vwapCarried: false }),
    // Forged READY session VWAP on unanchored opening
    rehashV4({
      ...unanchoredMaterial,
      values: { ...unanchoredMaterial.values, vwapSessionPriceMicros: v4.material.values.vwapSessionPriceMicros },
    }),
    // Forged READY session VWAP on 2-minute continuity break
    rehashV4({
      ...twoMinuteBreakMaterial,
      vwapCarried: true,
      values: { ...twoMinuteBreakMaterial.values, vwapSessionPriceMicros: v4.material.values.vwapSessionPriceMicros },
    }),
    // Forged ZERO_VOLUME when barTraded=true
    rehashV4({
      ...v4.material,
      values: { ...v4.material.values, vwapSessionPriceMicros: { status: TechnicalReadiness.ZeroVolume, value: null } },
    }),
    // Cross-version hash swap
    rehashV4({ ...v4.material, definitionHash: v3.material.definitionHash }),
    // Legacy v3 with injected v4 field
    {
      ...fixtureV3,
      material: { ...v3.material, inputCount: 61 },
      featureId: Result.getOrThrow(canonicalHashV1Result({ ...v3.material, inputCount: 61 })),
    },
  ]
  for (const forged of invalidV4) {
    expect(Result.isFailure(decodeTechnicalMarketFeature(forged))).toBe(true)
  }
})
