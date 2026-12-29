import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { inspectIndexedPng, PaletteIndex, renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { candidateJevProtocolV58Document, candidateJevProtocolV59Identity, v59EquityPolicyHash } from './protocol'
import { retainedReconciledV59EquityPolicyHash } from './protocol-schema'
import { xenonV59RequestFromObservation } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_XENON_ORDER_TAGS,
  mapXenonTagToSemantics,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import { makeRollingObservation } from './v59-shadow-context.test-support'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'
import {
  V59_SHADOW_CHART_LEGEND,
  V59_SHADOW_CONTEXT_POLICY_SCHEMA_VERSION,
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  bucketShadowLiquidityTier,
  bucketStopToVolatility,
  bucketTapeContinuity,
  buildV59ShadowCandidatePair,
  buildV59ShadowContextRequest,
  buildV59ShadowQuestions,
  buildWallClockVisibleWindow,
  computeCorridorOverlapFraction,
  computeVolatilityCalibratedExcursionBps,
  decodeV59ShadowResponse,
  evaluateV59ShadowChoiceOrderInvariance,
  lintV59ShadowContextRequest,
  reverseV59ShadowChoiceOptions,
  v59ShadowContextPolicy,
  v59ShadowContextPolicyHash,
} from './v59-shadow-context'

const makeBars = (count = 60, base = 100, amplitude = 0.2): VisualBar[] =>
  Array.from({ length: count }, (_, idx) => {
    const wave = Math.sin(idx * 0.25) * amplitude
    const open = Number((base + wave).toFixed(2))
    const close = Number((open + (idx % 2 === 0 ? 0.05 : -0.04)).toFixed(2))
    return {
      minuteBeforeWindowEnd: count - idx,
      open,
      high: Number((Math.max(open, close) + 0.06).toFixed(2)),
      low: Number((Math.min(open, close) - 0.06).toFixed(2)),
      close,
      volume: 10_000 + (idx % 7) * 1_500,
    }
  })

const makeFeatures = (overrides?: Partial<XenonFeatureInputs>): XenonFeatureInputs => ({
  symbol: 'QQQ',
  tag: 'P2_MID_ETF',
  side: 'LONG',
  rawSignalValue: 18,
  atr10Bps: 130,
  volScale: 1,
  dvol10Usd: 376_000_000,
  tobUsd: 180_000,
  spreadBps: 0.8,
  wideRecovered: false,
  stopBps: 150,
  ...overrides,
})

const sampleChart = (side: XenonDirection = 'LONG', atr10Bps = 130, stopBps = 150) => {
  const bars = makeBars(60, 100, 0.25)
  const ref = bars.at(-1)!.close
  const exBps = Result.getOrThrow(computeVolatilityCalibratedExcursionBps(atr10Bps, stopBps))
  return Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: ref,
      direction: side,
      stopPrice: ref * (side === 'LONG' ? 1 - exBps / 10_000 : 1 + exBps / 10_000),
      stopBps: exBps,
      lookbackStartIndex: 30,
      lookbackEndIndex: 59,
      favorableExcursionPrice: ref * (side === 'LONG' ? 1 + exBps / 10_000 : 1 - exBps / 10_000),
    }),
  )
}

describe('v59-shadow-context', () => {
  test('preserves all golden production v59 hashes and leaves control requestHash untouched', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(retainedReconciledV59EquityPolicyHash).toBe(
      '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89',
    )
    expect(v59EquityPolicyHash).toBe('e7eaacfe304e726a994959e0e2ef271c1fb2ef371dc0413be8c33fed8b72fbb0')
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      '8a64dbba6a727ab5cf63cce6f9d951059e11566126f64edbd1902fc8d7a0fca5',
    )
    expect(v59ShadowContextPolicy.schemaVersion).toBe(V59_SHADOW_CONTEXT_POLICY_SCHEMA_VERSION)
    expect(v59ShadowContextPolicy.mode).toBe('SHADOW_ONLY')
    expect(v59ShadowContextPolicy.grantsLiveCapitalAuthority).toBe(false)
    expect(v59ShadowContextPolicyHash).toMatch(/^[0-9a-f]{64}$/)

    const { observation } = makeRollingObservation({ minute: 90 })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
    const qqqCtx = contexts.find((c) => c.order.symbol === 'QQQ')
    if (qqqCtx === undefined) throw new Error('Expected QQQ rolling context')

    const directControl = Result.getOrThrow(
      buildV59XenonJevRequestFromEntryInput(
        Result.getOrThrow(xenonV59RequestFromObservation(observation, qqqCtx)).input,
      ),
    )
    const pair = Result.getOrThrow(buildV59ShadowCandidatePair(observation, qqqCtx))

    expect(pair.control.requestHash).toBe(directControl.jevRequestHash)
    expect(pair.control.chartHash).toBe(directControl.chartHash)
    expect(pair.control.policyHash).toBe(v59XenonJevPolicyHash)
    expect(pair.candidate.requestHash).not.toBe(pair.control.requestHash)
    expect(pair.candidate.policyHash).toBe(v59ShadowContextPolicyHash)
    expect(pair.candidate.request.state.legend).toEqual(V59_SHADOW_CHART_LEGEND)
    expect(pair.candidate.request.state.candidate.sessionContext).toBe('INTRADAY_CONTINUOUS')
    expect(pair.diagnostics.sessionContext).toBe('INTRADAY_CONTINUOUS')
  })

  test('regression: preserves 30-bar opening prior-close context, divider, and role phrasing at m=1', () => {
    const f1 = makeRollingObservation({
      minute: 1,
      trending: true,
      atr10RangeBpsBySymbol: { QQQ: 130, NVDA: 245, AAPL: 180 },
    })
    const f1Contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(f1.observation, { graceMinutes: 2 }))
    const f1EtfCtx = f1Contexts.find((c) => c.order.tag === 'F1_DIR_ETF')
    const f1HedgeCtx = f1Contexts.find((c) => c.order.tag === 'F1_MEGA_HEDGE')
    if (f1EtfCtx === undefined || f1HedgeCtx === undefined) {
      throw new Error('Expected F1_DIR_ETF and F1_MEGA_HEDGE opening contexts')
    }

    const directControl = Result.getOrThrow(
      buildV59XenonJevRequestFromEntryInput(
        Result.getOrThrow(xenonV59RequestFromObservation(f1.observation, f1EtfCtx)).input,
      ),
    )
    expect(directControl.context.openingHistory).toHaveLength(30)

    const etfPair = Result.getOrThrow(buildV59ShadowCandidatePair(f1.observation, f1EtfCtx))
    expect(etfPair.control.requestHash).toBe(directControl.jevRequestHash)
    expect(etfPair.diagnostics.sessionContext).toBe('OPENING_WITH_PRIOR_CLOSE')
    expect(etfPair.candidate.request.state.candidate.sessionContext).toBe('OPENING_WITH_PRIOR_CLOSE')
    expect(etfPair.diagnostics.shadowExcursionBps).toBe(26)
    // Fixture closingBars already span [98, 100] (200bp), so shadow fills the plot (232/250px) vs compressed control (~188px).
    expect(etfPair.diagnostics.shadowCandleHeightPx).toBeGreaterThan(200)
    expect(etfPair.diagnostics.shadowCandleHeightPx).toBeGreaterThan(etfPair.diagnostics.controlCandleHeightPx * 1.2)
    expect(lintV59ShadowContextRequest(etfPair.candidate.request)).toEqual([])

    const etfAsset = etfPair.candidate.request.assets[etfPair.candidate.request.state.chart]!
    const etfPng = Result.getOrThrow(inspectIndexedPng(Buffer.from(etfAsset.data_base64, 'base64')))
    expect(etfPng.colorCounts[PaletteIndex.Divider]).toBeGreaterThan(300)

    const hedgePair = Result.getOrThrow(buildV59ShadowCandidatePair(f1.observation, f1HedgeCtx))
    expect(hedgePair.diagnostics.sessionContext).toBe('OPENING_WITH_PRIOR_CLOSE')
    expect(JSON.stringify(hedgePair.candidate.request.questions[V59_XENON_QUESTION_NAMES.catalystConfirmed])).toContain(
      'calm room',
    )
    expect(lintV59ShadowContextRequest(hedgePair.candidate.request)).toEqual([])

    const f3 = makeRollingObservation({
      minute: 1,
      trending: false,
      atr10RangeBpsBySymbol: { QQQ: 130, NVDA: 245, AMD: 426, AVGO: 291, AAPL: 180, AMZN: 229, MSFT: 290, MU: 400 },
    })
    const f3Contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(f3.observation, { graceMinutes: 2 }))
    const f3Ctx = f3Contexts.find((c) => c.order.tag.startsWith('F3_W1A_'))
    if (f3Ctx === undefined) throw new Error('Expected F3_W1A opening context')

    const f3Pair = Result.getOrThrow(buildV59ShadowCandidatePair(f3.observation, f3Ctx))
    expect(f3Pair.diagnostics.sessionContext).toBe('OPENING_WITH_PRIOR_CLOSE')
    expect(f3Pair.candidate.request.state.candidate.sessionContext).toBe('OPENING_WITH_PRIOR_CLOSE')
    expect(f3Pair.diagnostics.actualStopBps).toBe(300)
    expect(f3Pair.diagnostics.shadowExcursionBps).toBeLessThan(300)
    expect(f3Pair.diagnostics.shadowCandleHeightPx).toBeGreaterThan(200)
    expect(f3Pair.diagnostics.shadowCandleHeightPx).toBeGreaterThanOrEqual(f3Pair.diagnostics.controlCandleHeightPx * 2)
    expect(JSON.stringify(f3Pair.candidate.request.questions[V59_XENON_QUESTION_NAMES.catalystConfirmed])).toContain(
      'prior extension',
    )
    expect(lintV59ShadowContextRequest(f3Pair.candidate.request)).toEqual([])
  })

  test('binds the supplied context and starts the thirty-minute shadow question at the last completed close', () => {
    const { observation } = makeRollingObservation({
      minute: 92,
      graceClose: 100.95,
      atr10RangeBpsBySymbol: { QQQ: 130 },
    })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
    const ctx = contexts.find((c) => c.order.symbol === 'QQQ')!
    const { candidate, control, diagnostics } = Result.getOrThrow(buildV59ShadowCandidatePair(observation, ctx))
    expect(ctx.originatingMinute).toBe(90)
    expect(ctx.signalMinute).toBe(92)
    expect(control.projection.referencePriceY).toBe(control.projection.priceY(100.25))
    expect(diagnostics.shadowReferencePrice).toBe(100.95)
    expect(diagnostics.shadowExcursionBps).toBe(26)
    expect(candidate.projection.referencePriceY).toBe(candidate.projection.priceY(100.95))
    expect(candidate.projection.targetPriceY).toBe(candidate.projection.priceY(100.95 * 1.0026))
    expect(candidate.projection.stopPriceY).toBe(candidate.projection.priceY(100.95 * 0.9974))
    expect(JSON.stringify(candidate.request.questions[V59_XENON_QUESTION_NAMES.favorableExcursion])).toContain(
      'thirty minutes',
    )
    for (const stale of [
      { ...ctx, signalMinute: 90 },
      { ...ctx, originatingBarCloseMicros: 100_000_000n },
    ]) {
      expect(Result.isFailure(buildV59ShadowCandidatePair(observation, stale))).toBe(true)
    }
  })

  test('rejects signatures and truncated PNGs even without a caller-supplied digest', () => {
    const png = sampleChart().png
    for (const bytes of [png.subarray(0, 8), png.subarray(0, 60), png.subarray(0, -12)]) {
      const result = buildV59ShadowContextRequest({
        features: makeFeatures(),
        tapeContinuity: 'COMPLETE_CONTINUOUS',
        pngBase64: bytes.toString('base64'),
      })
      expect(Result.isFailure(result)).toBe(true)
    }
  })

  test('regression: preserves missing-bar gaps in wall-clock coordinates and repairs lookbackStartIndex shift', () => {
    // Drop 5 bars before m=60 (20..24) and 5 bars inside [60, 90] (65..69) for QQQ.
    const missingQqq = new Set([20, 21, 22, 23, 24, 65, 66, 67, 68, 69])
    const { observation } = makeRollingObservation({
      minute: 90,
      missingMinutesBySymbol: { QQQ: missingQqq },
    })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
    const qqqCtx = contexts.find((c) => c.order.symbol === 'QQQ')
    if (qqqCtx === undefined) throw new Error('Expected QQQ rolling context')

    const pair = Result.getOrThrow(buildV59ShadowCandidatePair(observation, qqqCtx))
    const controlBars = Result.getOrThrow(xenonV59RequestFromObservation(observation, qqqCtx)).input.chartSource.bars

    // Legacy control compresses minuteBeforeWindowEnd into dense sequential indices with zero gaps.
    expect(controlBars.every((bar, i) => bar.minuteBeforeWindowEnd === controlBars.length - i)).toBe(true)

    // Shadow candidate preserves true wall-clock minuteBeforeWindowEnd and horizontal gap coordinates.
    const { visibleWindow, projection } = pair.candidate
    expect(visibleWindow.missingVisibleBars).toBe(10)
    expect(visibleWindow.missingLookbackBars).toBe(5)
    expect(visibleWindow.expectedVisibleBars).toBe(91)
    expect(visibleWindow.expectedLookbackBars).toBe(31)
    expect(visibleWindow.visibleMinutes[visibleWindow.lookbackStartIndex]).toBe(60)
    expect(visibleWindow.lookbackStartIndexShift).toBe(5)
    expect(visibleWindow.tapeContinuity).toBe('SPARSE_GAPS')
    expect(pair.diagnostics.lookbackStartIndexShift).toBe(5)
    expect(pair.diagnostics.missingVisibleBars).toBe(10)
    expect(pair.diagnostics.missingLookbackBars).toBe(5)

    // Check horizontal x-spacing jumps cleanly across the 5-minute gap between m=64 and m=70.
    const idx64 = visibleWindow.visibleMinutes.indexOf(64)
    const idx70 = visibleWindow.visibleMinutes.indexOf(70)
    const idx63 = visibleWindow.visibleMinutes.indexOf(63)
    const step1m = projection.bars[idx64]!.x - projection.bars[idx63]!.x
    const step6m = projection.bars[idx70]!.x - projection.bars[idx64]!.x
    expect(step6m).toBeGreaterThan(step1m * 4)
  })

  test('regression: calibrates excursion barrier to 0.20*ATR10 and eliminates candle compression', () => {
    const { observation } = makeRollingObservation({
      minute: 90,
      atr10RangeBpsBySymbol: { QQQ: 130 },
      intradayWave: 0.25,
    })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
    const qqqCtx = contexts.find((c) => c.order.symbol === 'QQQ')
    if (qqqCtx === undefined) throw new Error('Expected QQQ rolling context')

    const pair = Result.getOrThrow(buildV59ShadowCandidatePair(observation, qqqCtx))
    expect(pair.diagnostics.actualStopBps).toBe(150)
    expect(pair.diagnostics.shadowExcursionBps).toBe(26)
    expect(pair.diagnostics.controlCandleHeightPx).toBeLessThan(65)
    expect(pair.diagnostics.shadowCandleHeightPx).toBeGreaterThan(190)
    expect(pair.diagnostics.shadowCandleHeightPx).toBeGreaterThan(pair.diagnostics.controlCandleHeightPx * 2.5)
    expect(pair.diagnostics.shadowCorridorOverlap).toBeGreaterThan(pair.diagnostics.controlCorridorOverlap)

    // F3_W1A 300bp stop clamping check and low-ATR floor check.
    expect(Result.getOrThrow(computeVolatilityCalibratedExcursionBps(130, 300))).toBe(26)
    expect(Result.getOrThrow(computeVolatilityCalibratedExcursionBps(50, 150))).toBe(15)
    expect(Result.getOrThrow(computeVolatilityCalibratedExcursionBps(1_200, 150))).toBe(150)
  })

  test('regression: fixes liquidity tier, stop-to-ATR ratio, and sleeve/direction-aware questions', () => {
    expect(bucketShadowLiquidityTier('TSLA')).toBe('DEEP_MEGA_CAP')
    expect(bucketShadowLiquidityTier('AMD')).toBe('DEEP_MEGA_CAP')
    expect(bucketShadowLiquidityTier('AVGO')).toBe('DEEP_MEGA_CAP')
    expect(bucketShadowLiquidityTier('MU')).toBe('DEEP_MEGA_CAP')
    expect(bucketShadowLiquidityTier('QQQ')).toBe('DEEP_MEGA_CAP')
    expect(bucketShadowLiquidityTier('NFLX')).toBe('STANDARD_LIQUID')
    expect(bucketShadowLiquidityTier('SMH')).toBe('STANDARD_LIQUID')
    expect(bucketShadowLiquidityTier('INTC')).toBe('STANDARD_LIQUID')
    expect(bucketShadowLiquidityTier('MRVL')).toBe('STANDARD_LIQUID')
    expect(bucketShadowLiquidityTier('COHR')).toBe('THIN_SPARSE')

    expect(bucketStopToVolatility(150, 130)).toBe('WIDE_VS_ATR')
    expect(bucketStopToVolatility(150, 244)).toBe('ALIGNED_VS_ATR')
    expect(bucketStopToVolatility(150, 426)).toBe('TIGHT_VS_ATR')

    expect(bucketTapeContinuity(0, 31, 2, 120)).toBe('COMPLETE_CONTINUOUS')
    expect(bucketTapeContinuity(2, 31, 10, 120)).toBe('MINOR_GAPS')
    expect(bucketTapeContinuity(5, 31, 10, 120)).toBe('SPARSE_GAPS')

    const longTrend = buildV59ShadowQuestions('LONG', 'MIDDAY_CONTINUATION_BASKET', 'DIRECTIONAL_CORE')
    const shortTrend = buildV59ShadowQuestions('SHORT', 'MIDDAY_CONTINUATION_BASKET', 'DIRECTIONAL_CORE')
    const hedge = buildV59ShadowQuestions('SHORT', 'OPENING_TREND_BASKET', 'COUNTER_HEDGE')
    const fade = buildV59ShadowQuestions('SHORT', 'MORNING_EFFICIENCY_OVERLAY', 'INDEX_ANCHOR')
    const pairFade = buildV59ShadowQuestions('LONG', 'OPENING_MEAN_REVERSION_PAIR', 'NEUTRAL_PAIR_LEG')

    expect(JSON.stringify(longTrend[V59_XENON_QUESTION_NAMES.tapeRegime])).toContain('green bodies')
    expect(JSON.stringify(shortTrend[V59_XENON_QUESTION_NAMES.tapeRegime])).toContain('red bodies')
    expect(JSON.stringify(hedge[V59_XENON_QUESTION_NAMES.catalystConfirmed])).toContain('calm room')
    expect(JSON.stringify(fade[V59_XENON_QUESTION_NAMES.catalystConfirmed])).toContain('prior extension')
    expect(JSON.stringify(pairFade[V59_XENON_QUESTION_NAMES.catalystConfirmed])).toContain('prior extension')
  })

  test('passes jaggedness lint, PNG checks, and choice-order invariance for all 8 tags x 2 sides', () => {
    const chartLong = sampleChart('LONG')
    const chartShort = sampleChart('SHORT')
    for (const chart of [chartLong, chartShort]) {
      const info = Result.getOrThrow(inspectIndexedPng(chart.png))
      expect(info.width).toBe(640)
      expect(info.height).toBe(384)
      expect(info.bitDepth).toBe(4)
      expect(info.colorType).toBe(3)
      expect(info.colorCounts[PaletteIndex.RefBlue]).toBeGreaterThan(400)
      expect(info.colorCounts[PaletteIndex.VwapAmber]).toBeGreaterThan(400)
      expect(info.colorCounts[PaletteIndex.StopCrimson]).toBeGreaterThan(400)
      expect(info.colorCounts[PaletteIndex.TargetEmerald]).toBeGreaterThan(400)
      expect(info.colorCounts[PaletteIndex.StructFill]).toBeGreaterThan(500)
    }

    for (const tag of V59_XENON_ORDER_TAGS) {
      const semantics = Result.getOrThrow(mapXenonTagToSemantics(tag))
      for (const side of ['LONG', 'SHORT'] as const) {
        const chart = side === 'LONG' ? chartLong : chartShort
        const fwd = Result.getOrThrow(
          buildV59ShadowContextRequest({
            features: makeFeatures({
              tag: tag as XenonOrderTag,
              side,
              symbol: tag.includes('ETF') ? 'QQQ' : 'NVDA',
              stopBps: tag.startsWith('F3_W1A_') ? 300 : 150,
            }),
            pngBase64: chart.dataBase64,
            pngHash: chart.pngHash,
            tapeContinuity: 'COMPLETE_CONTINUOUS',
          }),
        )
        expect(fwd.request.model).toBe(V59_XENON_JEV_MODEL)
        expect(fwd.questionCount).toBe(12)
        expect(fwd.request.state.candidate.sleeveFamily).toBe(semantics.sleeveFamily)
        expect(lintV59ShadowContextRequest(fwd.request)).toEqual([])

        const rev = Result.getOrThrow(reverseV59ShadowChoiceOptions(fwd.request))
        expect(rev.requestHash).toBe(fwd.requestHash)
        expect(rev.wireOrderHash).not.toBe(fwd.wireOrderHash)
        expect(lintV59ShadowContextRequest(rev.request)).toEqual([])

        const fwdResp = makeV59Response(fwd.request as never)
        const revRespStable = structuredClone(fwdResp)
        const reportPass = Result.getOrThrow(
          evaluateV59ShadowChoiceOrderInvariance(fwd.request, fwdResp, revRespStable),
        )
        expect(reportPass.allPassed).toBe(true)

        const regimeAnswer = fwdResp.answers[V59_XENON_QUESTION_NAMES.tapeRegime]
        const revRespDrift =
          regimeAnswer?.type === 'choice'
            ? {
                ...fwdResp,
                answers: {
                  ...fwdResp.answers,
                  [V59_XENON_QUESTION_NAMES.tapeRegime]: {
                    ...regimeAnswer,
                    probabilities: {
                      ...regimeAnswer.probabilities,
                      orderly_directional: 0.5,
                      climactic_exhaustion: 0.26,
                    },
                  },
                },
              }
            : fwdResp
        const reportFail = Result.getOrThrow(evaluateV59ShadowChoiceOrderInvariance(fwd.request, fwdResp, revRespDrift))
        expect(reportFail.allPassed).toBe(false)
      }
    }
  })

  test('fails closed on invalid inputs, non-v59 protocol, missing history, discontinuities, and corrupt responses', () => {
    // Invalid excursion parameters
    expect(Result.isFailure(computeVolatilityCalibratedExcursionBps(0, 150))).toBe(true)
    expect(Result.isFailure(computeVolatilityCalibratedExcursionBps(Number.NaN, 150))).toBe(true)
    expect(Result.isFailure(computeVolatilityCalibratedExcursionBps(130, 10))).toBe(true)
    expect(Result.isFailure(computeVolatilityCalibratedExcursionBps(130, 1_500))).toBe(true)

    // Missing signalMinute bar in window
    expect(
      Result.isFailure(
        buildWallClockVisibleWindow({
          barsByMinute: new Map([[0, { open: 100, high: 101, low: 99, close: 100, volume: 1_000 }]]),
          signalMinute: 5,
          signalLookbackStartMinute: 0,
        }),
      ),
    ).toBe(true)

    // Corridor overlap edge case
    expect(computeCorridorOverlapFraction([], 100, 101, 'LONG')).toBe(0)

    // Non-v59 protocol (v58) fails closed
    const v58 = makeRollingObservation({ minute: 1, protocolDocument: candidateJevProtocolV58Document })
    const dummyCtx = {
      order: {
        action: 'ENTER' as const,
        symbol: 'QQQ',
        side: 'LONG' as const,
        notionalUsd: 10_000,
        notionalMicros: 10_000_000_000n,
        stopPrice: 98.5,
        maxHoldMinutes: 119,
        tag: 'F1_DIR_ETF' as const,
        bracketMicros: {
          entryLimitPriceMicros: 100_000_000n,
          stopPriceMicros: 98_500_000n,
          stopLimitPriceMicros: 98_300_000n,
          safetyTakeProfitPriceMicros: 115_000_000n,
          stopDistanceBps: 150,
        },
      },
      mac: 20,
      bar0Sc: null,
      mktEr: null,
      rqBps: null,
      rawSignalValue: 20,
      atr10Bps: 130,
      volScale: 1,
      dvol10Usd: 300_000_000,
      tobUsd: 180_000,
      stopBps: 150,
      signalLookbackStartMinute: 0,
      signalMinute: 1,
      originatingMinute: 1,
      originatingBarCloseMicros: 100_200_000n,
    }
    expect(Result.isFailure(buildV59ShadowCandidatePair(v58.observation, dummyCtx))).toBe(true)

    // Missing openingHistory and >=20% opening discontinuity fail closed at m=1
    const gap = makeRollingObservation({ minute: 1, firstOpen: 130, trending: true })
    const gapContexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(gap.observation, { graceMinutes: 2 }))
    expect(gapContexts.length).toBeGreaterThan(0)
    expect(Result.isFailure(buildV59ShadowCandidatePair(gap.observation, gapContexts[0]!))).toBe(true)

    const noHistory = makeRollingObservation({ minute: 1, dropClosingBars: true, trending: true })
    const noHistoryContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(noHistory.observation, { graceMinutes: 2 }),
    )
    expect(noHistoryContexts.length).toBeGreaterThan(0)
    expect(Result.isFailure(buildV59ShadowCandidatePair(noHistory.observation, noHistoryContexts[0]!))).toBe(true)

    // Decoder fail-closed controls
    const chart = sampleChart('LONG')
    const built = Result.getOrThrow(
      buildV59ShadowContextRequest({
        features: makeFeatures(),
        pngBase64: chart.dataBase64,
        pngHash: chart.pngHash,
        tapeContinuity: 'COMPLETE_CONTINUOUS',
      }),
    )
    const validResp = makeV59Response(built.request as never)
    expect(Result.isSuccess(decodeV59ShadowResponse(built.request, validResp))).toBe(true)

    // Wrong model
    expect(Result.isFailure(decodeV59ShadowResponse(built.request, { ...validResp, model: 'jev-1.14.0' }))).toBe(true)

    // Unit-mass violation
    const regimeOrig = validResp.answers[V59_XENON_QUESTION_NAMES.tapeRegime]
    if (regimeOrig?.type !== 'choice') throw new Error('Expected choice answer for tapeRegime')
    const badMass = {
      ...validResp,
      answers: {
        ...validResp.answers,
        [V59_XENON_QUESTION_NAMES.tapeRegime]: {
          ...regimeOrig,
          probabilities: { ...regimeOrig.probabilities, orderly_directional: 0.2 },
        },
      },
    }
    expect(Result.isFailure(decodeV59ShadowResponse(built.request, badMass))).toBe(true)

    // Argmax violation
    const badArgmax = {
      ...validResp,
      answers: {
        ...validResp.answers,
        [V59_XENON_QUESTION_NAMES.tapeRegime]: { ...regimeOrig, choice: 'climactic_exhaustion' },
      },
    }
    expect(Result.isFailure(decodeV59ShadowResponse(built.request, badArgmax))).toBe(true)

    // Missing question key
    const { [V59_XENON_QUESTION_NAMES.brokenTape]: _removed, ...withoutBrokenTape } = validResp.answers
    const missingKey = { ...validResp, answers: withoutBrokenTape }
    expect(Result.isFailure(decodeV59ShadowResponse(built.request, missingKey))).toBe(true)

    // Schema sanity check keeps Schema import used
    expect(Schema.is(Schema.String)(built.requestHash)).toBe(true)
  })
})
