import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import type { IntradayBar } from '../market-data/intraday/model'
import {
  decodeTechnicalMarketFeature,
  technicalInputRevisionSum,
  technicalInputsDigest,
  TechnicalReadiness,
  TechnicalMarketValuesSchema,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import fixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import fixtureV3 from '../market-data/features/fixtures/technical-indicators-v3.json'
import fixtureV4 from '../market-data/features/fixtures/technical-indicators-v4.json'
import {
  DEFAULT_ABLATION_TECHNICAL_VALUES as readyValues,
  DEFAULT_OBSERVED_RET_FOR,
} from './xenon-observed.test-support'
import { captureObservedWire } from './xenon-wire.test-support'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { buildV59XenonJevRequest, lintV59XenonJevRequest, type XenonFeatureInputs } from './v59-xenon-jev-questions'
import {
  computeObservedTechnicalCompleteness,
  matchesObservedMarket,
  observedMarketForCandidate,
  ObservedMarketSchema,
  type ObservedMarket,
  type ObservedMarketBarContextInput,
  type ObservedMarketQuoteInput,
} from './xenon-observed-market'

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
  technicalAvailability: 'MISSING' as const,
  closeVsFiveMinuteVwap: 'UNAVAILABLE' as const,
  closeVsBollingerBands: 'UNAVAILABLE' as const,
  fastVsSlowEma: 'UNAVAILABLE' as const,
  macdVsSignal: 'UNAVAILABLE' as const,
})

test('observed market facts preserve direction and exact price comparisons in micros', () => {
  expect(observedMarketForCandidate(input)).toMatchObject({
    minuteBars: 'COMPLETE',
    closeVsFiveMinuteVwap: 'FAR_ABOVE',
    closeVsBollingerBands: 'AT_MIDDLE',
    fastVsSlowEma: 'AT',
    macdVsSignal: 'AT',
  })
  expect(observedMarketForCandidate({ ...input, lastCloseMicros: 99_499_999n })).toMatchObject({
    closeVsFiveMinuteVwap: 'SLIGHTLY_BELOW',
    closeVsBollingerBands: 'FAR_BELOW_LOWER',
  })
})

test('a valid gapped technical feature marks recursive indicators GAP while keeping contiguous 5m VWAP', () => {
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
  ).toMatchObject({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'FAR_ABOVE',
    closeVsBollingerBands: 'AT_MIDDLE',
    fastVsSlowEma: 'GAP',
    macdVsSignal: 'GAP',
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
    expect(observedMarketForCandidate({ ...input, ...override })).toMatchObject(allUnavailable())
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
  expect(observedMarketForCandidate(base)).toMatchObject({
    minuteBars: 'COMPLETE',
    closeVsFiveMinuteVwap: 'FAR_ABOVE',
    closeVsBollingerBands: 'AT_MIDDLE',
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
  expect(observedMarketForCandidate({ ...base, technical: tamperedValues })).toMatchObject(allUnavailable())

  // Mismatched sessionDate, windowStartMs, or future technicalAvailableAtMs.
  expect(observedMarketForCandidate({ ...base, sessionDate: '2026-09-12' })).toMatchObject(allUnavailable())
  expect(
    observedMarketForCandidate({ ...base, windowStartMs: technical.material.windowStartMs + 60_000 }),
  ).toMatchObject(allUnavailable())
  expect(observedMarketForCandidate({ ...base, technicalAvailableAtMs: technical.computedAtMs + 1 })).toMatchObject(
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
  ).toMatchObject(allUnavailable())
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
    expect(observedMarketForCandidate({ ...base, ...override })).toMatchObject(allUnavailable())
  }
})

test('preserves missingness reasons for SOURCE_MISSING, ZERO_VOLUME, 5m/20m gaps, and inconsistent Bollinger bands', () => {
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
  ).toBe('SOURCE_MISSING')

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
  ).toBe('ZERO_VOLUME')

  // Missing bar inside the last 5 minutes makes vwap5m/Bollinger/EMA/MACD all GAP and marks GAPS.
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
  ).toMatchObject({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'GAP',
    closeVsBollingerBands: 'GAP',
    fastVsSlowEma: 'GAP',
    macdVsSignal: 'GAP',
  })

  // A 20m gap preserves vwap5m while marking Bollinger, EMA, and MACD GAP.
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
  ).toMatchObject({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'FAR_ABOVE',
    closeVsBollingerBands: 'GAP',
    fastVsSlowEma: 'GAP',
    macdVsSignal: 'GAP',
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

  // Calling with hasMinuteGaps: true without bars still forces EMA and MACD to GAP.
  expect(observedMarketForCandidate({ ...input, hasMinuteGaps: true })).toMatchObject({
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'FAR_ABOVE',
    fastVsSlowEma: 'GAP',
    macdVsSignal: 'GAP',
  })
})

const baseTechnical = technical

const withValues = (values: TechnicalMarketFeature['material']['values']) =>
  Result.getOrThrow(decodeTechnicalMarketFeature(rehash({ ...technical.material, values })))
const richTechnical = withValues(readyValues)
const baseQuote: ObservedMarketQuoteInput = {
  symbol: richTechnical.material.symbol,
  bidPrice: 100.39,
  askPrice: 100.41,
  bidSize: 300,
  askSize: 250,
  ageMs: 500,
  maximumQuoteAgeMs: 10_000,
  ingestedAgeMs: 250,
  excluded: false,
}

const baseBarContext: ObservedMarketBarContextInput = {
  recentFiveMinuteReturnBps: 18,
  recentFiveMinuteReturnStatus: 'READY',
  lookbackReturnBps: 45,
  lookbackReturnStatus: 'READY',
  lookbackPathEfficiency: 0.62,
  lookbackPathEfficiencyStatus: 'READY',
  sessionRangeLocation: 0.78,
  sessionRangeStatus: 'READY',
  recentFiveMinuteAvgVolume: 1_400,
  earlierTodayAvgVolume: 1_000,
  recentVolumeStatus: 'READY',
  sessionAvgDollarVolumePerMinute: 1_300_000,
  historicalAvgDollarVolumePerMinute: 1_000_000,
}

const baseInput = {
  technical: richTechnical,
  symbol: richTechnical.material.symbol,
  sessionDate: richTechnical.material.sessionDate,
  observedAtMs: richTechnical.computedAtMs,
  windowEndMs: richTechnical.material.windowEndMs,
  lastBarAtMs: richTechnical.material.windowEndMs - 60_000,
  lastCloseMicros: 100_400_000n,
  hasMinuteGaps: false,
  side: 'LONG' as 'LONG' | 'SHORT',
  quote: baseQuote,
  barContext: baseBarContext,
}

const sampleBars: VisualBar[] = Array.from({ length: 10 }, (_, i) => {
  const open = 100 + i * 0.04
  const close = open + 0.03
  return {
    minuteBeforeWindowEnd: 10 - i,
    open,
    high: close + 0.05,
    low: open - 0.05,
    close,
    volume: 10_000 + i * 100,
  }
})

const renderedChart = Result.getOrThrow(
  renderXenonCandidateChart(sampleBars, {
    referencePrice: sampleBars.at(-1)!.close,
    direction: 'LONG',
    stopPrice: sampleBars.at(-1)!.close * 0.985,
    stopBps: 150,
    lookbackStartIndex: 0,
    lookbackEndIndex: 9,
  }),
)

const makeBaseFeatures = (observedMarket: ObservedMarket): XenonFeatureInputs => ({
  symbol: 'AAPL',
  tag: 'P2_MID_MEGA',
  side: 'LONG',
  rawSignalValue: 25,
  atr10Bps: 200,
  volScale: 1,
  dvol10Usd: 2_000_000_000,
  tobUsd: 25_000,
  spreadBps: 2,
  wideRecovered: false,
  stopBps: 150,
  observedMarket,
})

const requestHashFor = (observedMarket: ObservedMarket): string => {
  const built = Result.getOrThrow(
    buildV59XenonJevRequest({
      features: makeBaseFeatures(observedMarket),
      pngBase64: renderedChart.dataBase64,
      pngHash: renderedChart.pngHash,
    }),
  )
  expect(lintV59XenonJevRequest(built.request)).toEqual([])
  return built.requestHash
}

describe('xenon observed market features', () => {
  test('emits all 27 compact normalized fields from verified technical, bar, and quote inputs', () => {
    const result = observedMarketForCandidate(baseInput)
    expect(result).toEqual({
      minuteBars: 'COMPLETE',
      technicalAvailability: 'COMPLETE',
      closeVsFastEma: 'ABOVE',
      closeVsSlowEma: 'FAR_ABOVE',
      fastVsSlowEma: 'ABOVE',
      macdLevel: 'STRONGLY_POSITIVE',
      macdVsSignal: 'FAR_ABOVE',
      macdHistogram: 'STRONGLY_POSITIVE',
      rsiRegime: 'FIRM',
      closeVsBollingerBands: 'UPPER_HALF',
      bollingerBandwidth: 'WIDE',
      closeVsFiveMinuteVwap: 'SLIGHTLY_ABOVE',
      closeVsSessionVwap: 'FAR_ABOVE',
      fiveMinuteVsSessionVwap: 'ABOVE',
      closeVsFiveMinuteWeightedClose: 'SLIGHTLY_ABOVE',
      closeVsSessionWeightedClose: 'ABOVE',
      realizedVolatility: 'MODERATE',
      recentFiveMinuteReturn: 'UP',
      lookbackReturn: 'FAR_UP',
      lookbackPathEfficiency: 'ORDERLY',
      sessionRangeLocation: 'UPPER_THIRD',
      observedSpread: 'TIGHT',
      executionSideDepth: 'MODERATE',
      quoteDepthBalance: 'BALANCED',
      quoteVsLastClose: 'AT',
      fiveMinuteVsEarlierTodayShareVolume: 'ELEVATED',
      sessionVsHistoricalDollarVolume: 'ELEVATED',
    })
    const built = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeBaseFeatures(result),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
      }),
    )
    expect(lintV59XenonJevRequest(built.request)).toEqual([])
    expect(Buffer.byteLength(JSON.stringify(built.request.state), 'utf8')).toBeLessThan(SINGLE_STAGE_MAX_STATE_BYTES)
  })

  test('carries all 14 technical indicators independently through the admitted HTTP request and its hash', async () => {
    const send = async (values: TechnicalMarketFeature['material']['values']) => {
      const sent = await captureObservedWire({
        minute: 75,
        attachTechnicalSymbol: 'AMD',
        technicalValues: values,
        retFor: (symbol) => (symbol === 'AMD' ? 40 : DEFAULT_OBSERVED_RET_FOR(symbol)),
      })
      return sent.get('AMD')!
    }
    const control = await send(readyValues)
    const controlMarket = control.request.state.candidate.observedMarket
    if (controlMarket?.technicalAvailability !== 'COMPLETE') throw new Error('Expected all indicators on the wire')
    const baseline = observedMarketForCandidate(baseInput)
    const baselineHash = requestHashFor(baseline)

    const cases: readonly {
      readonly field: keyof typeof readyValues
      readonly value: string
      readonly expectedChanged: Readonly<Partial<ObservedMarket>>
    }[] = [
      {
        field: 'ema12PriceMicros',
        value: '100900000',
        expectedChanged: { closeVsFastEma: 'FAR_BELOW', fastVsSlowEma: 'FAR_ABOVE' },
      },
      {
        field: 'ema26PriceMicros',
        value: '100900000',
        expectedChanged: { closeVsSlowEma: 'FAR_BELOW', fastVsSlowEma: 'FAR_BELOW' },
      },
      {
        field: 'macdPriceMicros',
        value: '-300000',
        expectedChanged: { macdLevel: 'STRONGLY_NEGATIVE', macdVsSignal: 'FAR_BELOW' },
      },
      {
        field: 'macdSignalPriceMicros',
        value: '600000',
        expectedChanged: { macdVsSignal: 'FAR_BELOW' },
      },
      {
        field: 'macdHistogramPriceMicros',
        value: '-100000',
        expectedChanged: { macdHistogram: 'STRONGLY_NEGATIVE' },
      },
      {
        field: 'rsi14Micros',
        value: '22000000',
        expectedChanged: { rsiRegime: 'OVERSOLD' },
      },
      {
        field: 'bollingerMiddlePriceMicros',
        value: '100400000',
        expectedChanged: { closeVsBollingerBands: 'AT_MIDDLE' },
      },
      {
        field: 'bollingerUpperPriceMicros',
        value: '100300000',
        expectedChanged: { closeVsBollingerBands: 'ABOVE_UPPER', bollingerBandwidth: 'NORMAL' },
      },
      {
        field: 'bollingerLowerPriceMicros',
        value: '97000000',
        expectedChanged: { bollingerBandwidth: 'EXTREME_WIDE' },
      },
      {
        field: 'weightedClose5mPriceMicros',
        value: '100900000',
        expectedChanged: { closeVsFiveMinuteWeightedClose: 'FAR_BELOW' },
      },
      {
        field: 'weightedCloseSessionPriceMicros',
        value: '100900000',
        expectedChanged: { closeVsSessionWeightedClose: 'FAR_BELOW' },
      },
      {
        field: 'vwap5mPriceMicros',
        value: '100900000',
        expectedChanged: { closeVsFiveMinuteVwap: 'FAR_BELOW', fiveMinuteVsSessionVwap: 'FAR_ABOVE' },
      },
      {
        field: 'vwapSessionPriceMicros',
        value: '100900000',
        expectedChanged: { closeVsSessionVwap: 'FAR_BELOW', fiveMinuteVsSessionVwap: 'FAR_BELOW' },
      },
      {
        field: 'realizedVolatility60ReturnsPpm',
        value: '4500',
        expectedChanged: { realizedVolatility: 'HIGH' },
      },
    ]

    expect(cases).toHaveLength(14)
    expect(Object.keys(TechnicalMarketValuesSchema.fields).toSorted()).toEqual(
      cases.map(({ field }) => field).toSorted(),
    )
    for (const c of cases) {
      const values = { ...readyValues, [c.field]: { status: TechnicalReadiness.Ready, value: c.value } }
      const next = observedMarketForCandidate({ ...baseInput, technical: withValues(values) })
      expect(next).toMatchObject(c.expectedChanged)
      expect(next).not.toEqual(baseline)
      expect(requestHashFor(next)).not.toBe(baselineHash)

      const { request, requestHash } = await send(values)
      expect(request.state.candidate.observedMarket, c.field).toEqual({
        ...controlMarket,
        ...c.expectedChanged,
      })
      expect(requestHash, c.field).not.toBe(control.requestHash)
      expect(request.questions).toEqual(control.request.questions)
      expect(request.assets).toEqual(control.request.assets)
    }
  }, 60_000)

  test('rejects impossible readiness on a complete window, keeps independently unavailable volume inputs distinct', () => {
    for (const status of [TechnicalReadiness.Gap, TechnicalReadiness.Warming]) {
      const material = { ...technical.material, values: { ...readyValues, ema12PriceMicros: { status, value: null } } }
      expect(Result.isFailure(decodeTechnicalMarketFeature(rehash(material)))).toBe(true)
    }
    const values = {
      ...readyValues,
      vwap5mPriceMicros: { status: TechnicalReadiness.SourceMissing, value: null },
      weightedClose5mPriceMicros: { status: TechnicalReadiness.ZeroVolume, value: null },
    }
    const partial = observedMarketForCandidate({ ...baseInput, technical: withValues(values) })
    expect(partial).toMatchObject({
      closeVsFiveMinuteVwap: 'SOURCE_MISSING',
      closeVsFiveMinuteWeightedClose: 'ZERO_VOLUME',
      rsiRegime: 'FIRM',
    })
  })

  test('preserves exact 1-micro price ordering and rejects inverted Bollinger geometry', () => {
    expect(
      observedMarketForCandidate({
        ...baseInput,
        technical: baseTechnical,
        lastCloseMicros: 99_499_999n,
      }),
    ).toMatchObject({
      closeVsFiveMinuteVwap: 'SLIGHTLY_BELOW',
      closeVsBollingerBands: 'FAR_BELOW_LOWER',
      bollingerBandwidth: 'ZERO_FLAT',
      realizedVolatility: 'ZERO_FLAT',
      macdLevel: 'FLAT',
      macdVsSignal: 'AT',
      macdHistogram: 'FLAT',
      rsiRegime: 'EXTREME_OVERSOLD',
    })

    expect(
      observedMarketForCandidate({
        ...baseInput,
        technical: baseTechnical,
        lastCloseMicros: 99_500_000n,
      }).closeVsFiveMinuteVwap,
    ).toBe('AT')

    expect(
      observedMarketForCandidate({
        ...baseInput,
        technical: withValues({
          ...readyValues,
          bollingerLowerPriceMicros: { status: TechnicalReadiness.Ready, value: '101000000' },
          bollingerUpperPriceMicros: { status: TechnicalReadiness.Ready, value: '99000000' },
        }),
      }),
    ).toMatchObject({
      closeVsBollingerBands: 'UNAVAILABLE',
      bollingerBandwidth: 'UNAVAILABLE',
    })
  })

  test('fails closed on missing, mismatched, future, stale technical provenance and invalid quotes', () => {
    for (const override of [
      { technical: undefined },
      { symbol: 'QQQ' },
      { sessionDate: '2026-09-12' },
      { observedAtMs: baseInput.observedAtMs - 1 },
      { windowEndMs: baseInput.windowEndMs + 60_000, lastBarAtMs: baseInput.windowEndMs },
      { lastBarAtMs: baseInput.lastBarAtMs - 60_000 },
      { lastCloseMicros: 0n },
    ]) {
      const result = observedMarketForCandidate({ ...baseInput, ...override })
      expect(result.technicalAvailability).toBe('MISSING')
      expect(result.closeVsFastEma).toBe('UNAVAILABLE')
      expect(result.closeVsSlowEma).toBe('UNAVAILABLE')
      expect(result.fastVsSlowEma).toBe('UNAVAILABLE')
      expect(result.macdLevel).toBe('UNAVAILABLE')
      expect(result.macdVsSignal).toBe('UNAVAILABLE')
      expect(result.macdHistogram).toBe('UNAVAILABLE')
      expect(result.rsiRegime).toBe('UNAVAILABLE')
      expect(result.closeVsBollingerBands).toBe('UNAVAILABLE')
      expect(result.bollingerBandwidth).toBe('UNAVAILABLE')
      expect(result.closeVsFiveMinuteVwap).toBe('UNAVAILABLE')
      expect(result.closeVsSessionVwap).toBe('UNAVAILABLE')
      expect(result.fiveMinuteVsSessionVwap).toBe('UNAVAILABLE')
      expect(result.closeVsFiveMinuteWeightedClose).toBe('UNAVAILABLE')
      expect(result.closeVsSessionWeightedClose).toBe('UNAVAILABLE')
      expect(result.realizedVolatility).toBe('UNAVAILABLE')
    }

    // Stale bar clears quoteVsLastClose but keeps verified live quote fields
    const staleBar = observedMarketForCandidate({
      ...baseInput,
      lastBarAtMs: baseInput.lastBarAtMs - 60_000,
    })
    expect(staleBar.quoteVsLastClose).toBe('UNAVAILABLE')
    expect(staleBar.observedSpread).toBe('TIGHT')
    expect(staleBar.executionSideDepth).toBe('MODERATE')
    expect(staleBar.quoteDepthBalance).toBe('BALANCED')

    // Invalid quotes fail closed on all 4 quote fields without erasing technical/bar fields
    for (const badQuote of [
      undefined,
      { ...baseQuote, excluded: true },
      { ...baseQuote, symbol: 'QQQ' },
      { ...baseQuote, bidPrice: 100.5, askPrice: 100.4 },
      { ...baseQuote, bidSize: 0 },
      { ...baseQuote, askSize: -1 },
      { ...baseQuote, ageMs: -1 },
      { ...baseQuote, ageMs: 10_001, maximumQuoteAgeMs: 10_000 },
      { ...baseQuote, ingestedAgeMs: -1 },
    ]) {
      const result = observedMarketForCandidate({
        technical: baseInput.technical,
        symbol: baseInput.symbol,
        sessionDate: baseInput.sessionDate,
        observedAtMs: baseInput.observedAtMs,
        windowEndMs: baseInput.windowEndMs,
        lastBarAtMs: baseInput.lastBarAtMs,
        lastCloseMicros: baseInput.lastCloseMicros,
        hasMinuteGaps: baseInput.hasMinuteGaps,
        side: baseInput.side,
        barContext: baseInput.barContext,
        ...(badQuote === undefined ? {} : { quote: badQuote }),
      })
      expect(result.observedSpread).toBe('UNAVAILABLE')
      expect(result.executionSideDepth).toBe('UNAVAILABLE')
      expect(result.quoteDepthBalance).toBe('UNAVAILABLE')
      expect(result.quoteVsLastClose).toBe('UNAVAILABLE')
      expect(result.closeVsFastEma).toBe('ABOVE')
      expect(result.recentFiveMinuteReturn).toBe('UP')
    }
  })

  test('is individually sensitive to candidate bar, quote, side-depth, and relative volume fields', () => {
    const baseline = observedMarketForCandidate(baseInput)
    const baselineHash = requestHashFor(baseline)

    const mutations: readonly {
      readonly override: Partial<typeof baseInput>
      readonly expected: Partial<ObservedMarket>
    }[] = [
      {
        override: { barContext: { ...baseBarContext, recentFiveMinuteReturnBps: -45 } },
        expected: { recentFiveMinuteReturn: 'FAR_DOWN' },
      },
      {
        override: { barContext: { ...baseBarContext, lookbackReturnBps: -20 } },
        expected: { lookbackReturn: 'DOWN' },
      },
      {
        override: { barContext: { ...baseBarContext, lookbackPathEfficiency: 0.15 } },
        expected: { lookbackPathEfficiency: 'CHOPPY' },
      },
      {
        override: { barContext: { ...baseBarContext, sessionRangeLocation: 0.05 } },
        expected: { sessionRangeLocation: 'AT_LOW' },
      },
      {
        override: { quote: { ...baseQuote, bidPrice: 100.2, askPrice: 100.6 } },
        expected: { observedSpread: 'VERY_WIDE' },
      },
      {
        override: { quote: { ...baseQuote, askSize: 20 } },
        expected: { executionSideDepth: 'THIN' },
      },
      {
        override: { side: 'SHORT', quote: { ...baseQuote, bidSize: 600, askSize: 20 } },
        expected: { executionSideDepth: 'DEEP', quoteDepthBalance: 'HEAVY_BID' },
      },
      {
        override: { quote: { ...baseQuote, bidSize: 50, askSize: 500 } },
        expected: { quoteDepthBalance: 'HEAVY_ASK' },
      },
      {
        override: { quote: { ...baseQuote, bidPrice: 100.69, askPrice: 100.71 } },
        expected: { quoteVsLastClose: 'FAR_ABOVE' },
      },
      {
        override: { barContext: { ...baseBarContext, recentFiveMinuteAvgVolume: 2_500 } },
        expected: { fiveMinuteVsEarlierTodayShareVolume: 'SURGE' },
      },
      {
        override: { barContext: { ...baseBarContext, sessionAvgDollarVolumePerMinute: 400_000 } },
        expected: { sessionVsHistoricalDollarVolume: 'DRY' },
      },
    ]

    for (const m of mutations) {
      const next = observedMarketForCandidate({ ...baseInput, ...m.override })
      expect(next).toMatchObject(m.expected)
      expect(requestHashFor(next)).not.toBe(baselineHash)
    }

    // Opening warm-up (m=1) keeps genuinely observed fields and marks short-window stats WARMING
    const warmup = observedMarketForCandidate({
      ...baseInput,
      barContext: {
        ...baseBarContext,
        recentFiveMinuteReturnBps: null,
        recentFiveMinuteReturnStatus: 'WARMING',
        lookbackPathEfficiency: null,
        lookbackPathEfficiencyStatus: 'WARMING',
        recentFiveMinuteAvgVolume: null,
        recentVolumeStatus: 'WARMING',
      },
    })
    expect(warmup).toMatchObject({
      recentFiveMinuteReturn: 'WARMING',
      lookbackPathEfficiency: 'WARMING',
      fiveMinuteVsEarlierTodayShareVolume: 'WARMING',
      lookbackReturn: 'FAR_UP',
      sessionRangeLocation: 'UPPER_THIRD',
      sessionVsHistoricalDollarVolume: 'ELEVATED',
      observedSpread: 'TIGHT',
    })
  })

  test('every literal in ObservedMarketSchema passes jaggedness lint cleanly', () => {
    const astFields = Object.entries(ObservedMarketSchema.fields)
    expect(astFields).toHaveLength(27)
    const sample = observedMarketForCandidate(baseInput)
    for (const [key, fieldSchema] of astFields) {
      const ast = fieldSchema.ast as {
        readonly _tag?: string
        readonly types?: readonly { readonly literal?: string }[]
      }
      const literals =
        ast._tag === 'Union' && Array.isArray(ast.types)
          ? ast.types.map((t) => t.literal).filter((v): v is string => typeof v === 'string')
          : []
      expect(literals.length).toBeGreaterThanOrEqual(2)
      for (const lit of literals) {
        const candidate = { ...sample, [key]: lit } as ObservedMarket
        const built = Result.getOrThrow(
          buildV59XenonJevRequest({
            features: makeBaseFeatures(candidate),
            pngBase64: renderedChart.dataBase64,
            pngHash: renderedChart.pngHash,
          }),
        )
        expect(lintV59XenonJevRequest(built.request)).toEqual([])
      }
    }
  })

  test('preserves v3 recovered recursive indicators on gapped sessions while keeping session-wide values GAP', () => {
    const gap = { status: TechnicalReadiness.Gap, value: null }
    const v3Base = Result.getOrThrow(decodeTechnicalMarketFeature(fixtureV3))
    // Drop minute 0 so 60 contiguous bars remain (61 elapsed): recursive + bollinger + 5m READY; session + rv60 GAP.
    const gappedV3Material = {
      ...v3Base.material,
      inputs: v3Base.material.inputs.slice(1),
      values: {
        ...readyValues,
        weightedCloseSessionPriceMicros: gap,
        vwapSessionPriceMicros: gap,
        realizedVolatility60ReturnsPpm: gap,
      },
    }
    const gappedV3 = Result.getOrThrow(
      decodeTechnicalMarketFeature({
        ...fixtureV3,
        material: gappedV3Material,
        featureId: Result.getOrThrow(canonicalHashV1Result(gappedV3Material)),
      }),
    )
    const sparseBars = sourceBarsFor(gappedV3Material).map((bar) => ({ ...bar, close: 100.4 }))
    const lastBar = sparseBars.at(-1)!
    const v3Observed = observedMarketForCandidate({
      technical: gappedV3,
      symbol: gappedV3.material.symbol,
      sessionDate: gappedV3.material.sessionDate,
      observedAtMs: gappedV3.computedAtMs,
      windowStartMs: gappedV3.material.windowStartMs,
      windowEndMs: gappedV3.material.windowEndMs,
      lastBarAtMs: Date.parse(lastBar.eventAt),
      lastCloseMicros: 100_400_000n,
      hasMinuteGaps: true,
      side: 'LONG',
      quote: baseQuote,
      barContext: baseBarContext,
    })
    expect(v3Observed).toMatchObject({
      minuteBars: 'GAPS',
      technicalAvailability: 'PARTIAL_GAPS',
      closeVsFastEma: 'ABOVE',
      closeVsSlowEma: 'FAR_ABOVE',
      fastVsSlowEma: 'ABOVE',
      macdLevel: 'STRONGLY_POSITIVE',
      macdVsSignal: 'FAR_ABOVE',
      macdHistogram: 'STRONGLY_POSITIVE',
      rsiRegime: 'FIRM',
      closeVsBollingerBands: 'UPPER_HALF',
      bollingerBandwidth: 'WIDE',
      closeVsFiveMinuteVwap: 'SLIGHTLY_ABOVE',
      closeVsFiveMinuteWeightedClose: 'SLIGHTLY_ABOVE',
      closeVsSessionVwap: 'GAP',
      fiveMinuteVsSessionVwap: 'GAP',
      closeVsSessionWeightedClose: 'GAP',
      realizedVolatility: 'GAP',
    })
    expect(
      computeObservedTechnicalCompleteness({
        technical: gappedV3,
        symbol: gappedV3.material.symbol,
        sessionDate: gappedV3.material.sessionDate,
        observedAtMs: gappedV3.computedAtMs,
        windowStartMs: gappedV3.material.windowStartMs,
        windowEndMs: gappedV3.material.windowEndMs,
        lastBarAtMs: Date.parse(lastBar.eventAt),
        lastCloseMicros: 100_400_000n,
        hasMinuteGaps: true,
      }),
    ).toEqual({ readyCount: 11, expectedCount: 14 })

    const comparisons = {
      symbol: gappedV3.material.symbol,
      windowStartMs: gappedV3.material.windowStartMs,
      windowEndMs: gappedV3.material.windowEndMs,
      observedAtMs: gappedV3.computedAtMs,
      lastBarAtMs: Date.parse(lastBar.eventAt),
      lastCloseMicros: 100_400_000n,
      side: 'LONG' as const,
      quote: baseQuote,
      barContext: baseBarContext,
    }
    // fullSession=true verifies hasMinuteGaps === technicalGap (via session-wide indicators, NOT ema12).
    expect(
      matchesObservedMarket(v3Observed, { ...comparisons, hasMinuteGaps: true }, gappedV3.material.values, true),
    ).toBe(true)
    expect(
      matchesObservedMarket(v3Observed, { ...comparisons, hasMinuteGaps: false }, gappedV3.material.values, true),
    ).toBe(false)
    // fullSession=false (gap before last 120m chart slice) still matches minuteBars='GAPS' and recovered recursive values.
    expect(
      matchesObservedMarket(v3Observed, { ...comparisons, hasMinuteGaps: false }, gappedV3.material.values, false),
    ).toBe(true)
    expect(
      matchesObservedMarket(
        { ...v3Observed, minuteBars: 'COMPLETE' },
        { ...comparisons, hasMinuteGaps: false },
        gappedV3.material.values,
        false,
      ),
    ).toBe(false)
  })

  test('supports v4 compact complete sessions and carried-forward session VWAP across isolated gaps', () => {
    const gap = { status: TechnicalReadiness.Gap, value: null }
    const v3Base = Result.getOrThrow(decodeTechnicalMarketFeature(fixtureV3))
    const v4Base = Result.getOrThrow(decodeTechnicalMarketFeature(fixtureV4))
    const completeBars = sourceBarsFor(v3Base.material)
    const lastCompleteBar = completeBars.at(-1)!

    // Complete v4 session has inputs.length=1, inputCount=61 -> minuteBars MUST stay COMPLETE and 14/14 ready.
    const completeObserved = observedMarketForCandidate({
      technical: v4Base,
      symbol: v4Base.material.symbol,
      sessionDate: v4Base.material.sessionDate,
      observedAtMs: v4Base.computedAtMs,
      windowStartMs: v4Base.material.windowStartMs,
      windowEndMs: v4Base.material.windowEndMs,
      lastBarAtMs: Date.parse(lastCompleteBar.eventAt),
      lastCloseMicros: 100_000_000n,
      hasMinuteGaps: false,
      bars: completeBars,
      side: 'LONG',
      quote: baseQuote,
      barContext: baseBarContext,
    })
    expect(completeObserved.minuteBars).toBe('COMPLETE')
    expect(completeObserved.technicalAvailability).toBe('COMPLETE')
    expect(completeObserved.closeVsSessionVwap).toBe('FAR_ABOVE')
    expect(
      computeObservedTechnicalCompleteness({
        technical: v4Base,
        symbol: v4Base.material.symbol,
        sessionDate: v4Base.material.sessionDate,
        observedAtMs: v4Base.computedAtMs,
        windowStartMs: v4Base.material.windowStartMs,
        windowEndMs: v4Base.material.windowEndMs,
        lastBarAtMs: Date.parse(lastCompleteBar.eventAt),
        lastCloseMicros: 100_000_000n,
        hasMinuteGaps: false,
        bars: completeBars,
      }),
    ).toEqual({ readyCount: 14, expectedCount: 14 })

    // Isolated 1m gap at index 5 in v4 preserves carried-forward session VWAP and weighted close as READY.
    const isolatedInputs = v3Base.material.inputs.filter((_, idx) => idx !== 5)
    const isolatedV4Material: TechnicalMarketFeature['material'] = {
      ...v4Base.material,
      inputsDigest: Result.getOrThrow(technicalInputsDigest(isolatedInputs)),
      inputCount: isolatedInputs.length,
      inputRevisionSum: technicalInputRevisionSum(isolatedInputs),
      suffixCount: 55,
      openAnchored: true,
      maxGap: 1,
      vwapCarried: true,
      barTraded: true,
      values: {
        ...readyValues,
        realizedVolatility60ReturnsPpm: gap,
      },
    }
    const isolatedV4 = Result.getOrThrow(
      decodeTechnicalMarketFeature({
        ...fixtureV4,
        material: isolatedV4Material,
        featureId: Result.getOrThrow(canonicalHashV1Result(isolatedV4Material)),
      }),
    )
    const isolatedObserved = observedMarketForCandidate({
      technical: isolatedV4,
      symbol: isolatedV4.material.symbol,
      sessionDate: isolatedV4.material.sessionDate,
      observedAtMs: isolatedV4.computedAtMs,
      windowStartMs: isolatedV4.material.windowStartMs,
      windowEndMs: isolatedV4.material.windowEndMs,
      lastBarAtMs: Date.parse(lastCompleteBar.eventAt),
      lastCloseMicros: 100_400_000n,
      hasMinuteGaps: true,
      side: 'LONG',
      quote: baseQuote,
      barContext: baseBarContext,
    })
    expect(isolatedObserved).toMatchObject({
      minuteBars: 'GAPS',
      technicalAvailability: 'PARTIAL_GAPS',
      closeVsSessionVwap: 'FAR_ABOVE',
      fiveMinuteVsSessionVwap: 'ABOVE',
      closeVsSessionWeightedClose: 'ABOVE',
      realizedVolatility: 'GAP',
    })
    expect(
      computeObservedTechnicalCompleteness({
        technical: isolatedV4,
        symbol: isolatedV4.material.symbol,
        sessionDate: isolatedV4.material.sessionDate,
        observedAtMs: isolatedV4.computedAtMs,
        windowStartMs: isolatedV4.material.windowStartMs,
        windowEndMs: isolatedV4.material.windowEndMs,
        lastBarAtMs: Date.parse(lastCompleteBar.eventAt),
        lastCloseMicros: 100_400_000n,
        hasMinuteGaps: true,
      }),
    ).toEqual({ readyCount: 13, expectedCount: 14 })

    const comparisons = {
      symbol: isolatedV4.material.symbol,
      windowStartMs: isolatedV4.material.windowStartMs,
      windowEndMs: isolatedV4.material.windowEndMs,
      observedAtMs: isolatedV4.computedAtMs,
      lastBarAtMs: Date.parse(lastCompleteBar.eventAt),
      lastCloseMicros: 100_400_000n,
      side: 'LONG' as const,
      quote: baseQuote,
      barContext: baseBarContext,
    }
    expect(
      matchesObservedMarket(
        isolatedObserved,
        { ...comparisons, hasMinuteGaps: true },
        isolatedV4.material.values,
        true,
      ),
    ).toBe(true)
    expect(
      matchesObservedMarket(
        { ...isolatedObserved, minuteBars: 'COMPLETE' },
        { ...comparisons, hasMinuteGaps: true },
        isolatedV4.material.values,
        true,
      ),
    ).toBe(false)
    expect(
      matchesObservedMarket(
        isolatedObserved,
        { ...comparisons, hasMinuteGaps: false },
        isolatedV4.material.values,
        false,
      ),
    ).toBe(true)
  })
})
