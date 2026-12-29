import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { decodeTechnicalMarketFeature, TechnicalReadiness } from '../market-data/features/technical-contract'
import fixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { buildV59XenonJevRequest, lintV59XenonJevRequest, type XenonFeatureInputs } from './v59-xenon-jev-questions'
import {
  observedMarketForCandidate,
  ObservedMarketSchema,
  type ObservedMarket,
  type ObservedMarketBarContextInput,
  type ObservedMarketQuoteInput,
} from './xenon-observed-market'

const baseTechnical = Result.getOrThrow(decodeTechnicalMarketFeature(fixture))

const readyValues = {
  ema12PriceMicros: { status: TechnicalReadiness.Ready, value: '100200000' },
  ema26PriceMicros: { status: TechnicalReadiness.Ready, value: '99900000' },
  macdPriceMicros: { status: TechnicalReadiness.Ready, value: '300000' },
  macdSignalPriceMicros: { status: TechnicalReadiness.Ready, value: '200000' },
  macdHistogramPriceMicros: { status: TechnicalReadiness.Ready, value: '100000' },
  rsi14Micros: { status: TechnicalReadiness.Ready, value: '62000000' },
  bollingerMiddlePriceMicros: { status: TechnicalReadiness.Ready, value: '100000000' },
  bollingerUpperPriceMicros: { status: TechnicalReadiness.Ready, value: '100800000' },
  bollingerLowerPriceMicros: { status: TechnicalReadiness.Ready, value: '99600000' },
  weightedClose5mPriceMicros: { status: TechnicalReadiness.Ready, value: '100300000' },
  weightedCloseSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '100100000' },
  vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '100250000' },
  vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '99950000' },
  realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Ready, value: '1200' },
} as const

const richTechnical = {
  ...baseTechnical,
  material: {
    ...baseTechnical.material,
    values: readyValues,
  },
}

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
  priorSessionAvgVolume: 1_000,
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
  test('emits all 28 compact normalized fields from verified technical, bar, and quote inputs', () => {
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
      closeVsBollingerMiddle: 'FAR_ABOVE',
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
      recentVolumeVsPrior: 'ELEVATED',
      sessionRelativeVolume: 'ELEVATED',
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

  test('is individually sensitive to every one of the 14 technical indicator values in both state and requestHash', () => {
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
        expectedChanged: { closeVsBollingerMiddle: 'AT', closeVsBollingerBands: 'AT_MIDDLE' },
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
    for (const c of cases) {
      const next = observedMarketForCandidate({
        ...baseInput,
        technical: {
          ...richTechnical,
          material: {
            ...richTechnical.material,
            values: {
              ...readyValues,
              [c.field]: { status: TechnicalReadiness.Ready, value: c.value },
            },
          },
        },
      })
      expect(next).toMatchObject(c.expectedChanged)
      expect(next).not.toEqual(baseline)
      expect(requestHashFor(next)).not.toBe(baselineHash)
    }
  })

  test('propagates WARMING, GAP, ZERO_VOLUME, and SOURCE_MISSING without erasing unrelated indicators', () => {
    const partialGap = observedMarketForCandidate({
      ...baseInput,
      hasMinuteGaps: true,
      technical: {
        ...richTechnical,
        material: {
          ...richTechnical.material,
          values: {
            ...readyValues,
            ema12PriceMicros: { status: TechnicalReadiness.Gap, value: null },
            vwap5mPriceMicros: { status: TechnicalReadiness.SourceMissing, value: null },
            weightedClose5mPriceMicros: { status: TechnicalReadiness.ZeroVolume, value: null },
            realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
          },
        },
      },
    })
    expect(partialGap).toMatchObject({
      minuteBars: 'GAPS',
      technicalAvailability: 'PARTIAL_GAPS',
      closeVsFastEma: 'GAP',
      fastVsSlowEma: 'GAP',
      closeVsSlowEma: 'FAR_ABOVE',
      closeVsFiveMinuteVwap: 'SOURCE_MISSING',
      fiveMinuteVsSessionVwap: 'SOURCE_MISSING',
      closeVsSessionVwap: 'FAR_ABOVE',
      closeVsFiveMinuteWeightedClose: 'ZERO_VOLUME',
      closeVsSessionWeightedClose: 'ABOVE',
      realizedVolatility: 'WARMING',
      rsiRegime: 'FIRM',
    })

    const partialWarming = observedMarketForCandidate({
      ...baseInput,
      technical: {
        ...richTechnical,
        material: {
          ...richTechnical.material,
          values: {
            ...readyValues,
            rsi14Micros: { status: TechnicalReadiness.Warming, value: null },
          },
        },
      },
    })
    expect(partialWarming.technicalAvailability).toBe('PARTIAL_WARMING')
    expect(partialWarming.rsiRegime).toBe('WARMING')
    expect(partialWarming.closeVsSlowEma).toBe('FAR_ABOVE')

    const allWarmingValues = Object.fromEntries(
      Object.keys(readyValues).map((k) => [k, { status: TechnicalReadiness.Warming, value: null }]),
    ) as unknown as typeof baseTechnical.material.values
    expect(
      observedMarketForCandidate({
        ...baseInput,
        technical: { ...richTechnical, material: { ...richTechnical.material, values: allWarmingValues } },
      }).technicalAvailability,
    ).toBe('WARMING')

    const allGapValues = Object.fromEntries(
      Object.keys(readyValues).map((k) => [k, { status: TechnicalReadiness.Gap, value: null }]),
    ) as unknown as typeof baseTechnical.material.values
    expect(
      observedMarketForCandidate({
        ...baseInput,
        technical: { ...richTechnical, material: { ...richTechnical.material, values: allGapValues } },
      }).technicalAvailability,
    ).toBe('GAPS')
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
        technical: {
          ...richTechnical,
          material: {
            ...richTechnical.material,
            values: {
              ...readyValues,
              bollingerLowerPriceMicros: { status: TechnicalReadiness.Ready, value: '101000000' },
              bollingerUpperPriceMicros: { status: TechnicalReadiness.Ready, value: '99000000' },
            },
          },
        },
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
      expect(result.closeVsBollingerMiddle).toBe('UNAVAILABLE')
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
        expected: { recentVolumeVsPrior: 'SURGE' },
      },
      {
        override: { barContext: { ...baseBarContext, sessionAvgDollarVolumePerMinute: 400_000 } },
        expected: { sessionRelativeVolume: 'DRY' },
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
      recentVolumeVsPrior: 'WARMING',
      lookbackReturn: 'FAR_UP',
      sessionRangeLocation: 'UPPER_THIRD',
      sessionRelativeVolume: 'ELEVATED',
      observedSpread: 'TIGHT',
    })
  })

  test('every literal in ObservedMarketSchema passes jaggedness lint cleanly', () => {
    const astFields = Object.entries(ObservedMarketSchema.fields)
    expect(astFields).toHaveLength(28)
    const sample = observedMarketForCandidate(baseInput)
    for (const [key, fieldSchema] of astFields) {
      const ast = fieldSchema.ast as { readonly _tag?: string; readonly types?: readonly { readonly literal?: string }[] }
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
})
