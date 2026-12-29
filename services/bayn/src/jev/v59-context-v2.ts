import { Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { SymbolSchema, strictParseOptions } from '../schemas'
import {
  ANNOTATED_CHART_HEIGHT,
  ANNOTATED_CHART_WIDTH,
  XENON_CHART_MAX_STOP_BPS,
  XENON_CHART_MIN_STOP_BPS,
  computeCausalSessionVwap,
  computeXenonBoundedExcursionPrice,
  inspectIndexedPng,
  renderXenonCandidateChart,
  type AnnotatedChartProjection,
} from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevContractError, prepareJevRequest } from './contract'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { DEFAULT_CONSOLIDATED_ADV_USD_M } from './short-liquidity-gate'
import {
  SINGLE_STAGE_MAX_STATE_BYTES,
  SINGLE_STAGE_MAX_WIRE_BYTES,
  SINGLE_STAGE_PNG_BASE64_PATTERN,
  SINGLE_STAGE_SHA256_PATTERN,
  SingleStageChartLegendSchema,
  SingleStageQuestionNameSchema,
  SingleStageQuestionSchema,
  checkSingleStageStateValue,
  decodeSingleStageJevResponse,
  evaluateSingleStageAllChoiceOrderInvariance,
  lintSingleStageQuestions,
  reverseChoiceQuestions,
  reverseRecord,
  type SingleStageChoiceCriterion,
  type SingleStageChoiceOrderInvarianceReport,
  type SingleStageJaggednessLintIssue,
  type SingleStageJevResponse,
  type SingleStageQuestion,
} from './single-stage-kernel'
import {
  V59_CHART_ASSET_KEY_PATTERN,
  V59_XENON_CHART_ASSET_PREFIX,
  V59_XENON_JEV_MODEL,
  V59ChartAssetKeySchema,
  bucketXenonSignalStrength,
  bucketXenonSpreadCondition,
  bucketXenonStopWidth,
  bucketXenonVolatilityRegime,
  mapXenonTagToSemantics,
  v59XenonJevPolicy,
  v59XenonJevPolicyHash,
  type XenonBasketRole,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonLiquidityTier,
  type XenonSectorCluster,
  type XenonSleeveFamily,
} from './v59-xenon-features'
import { V59_CHOICE_COMPANION_NOULS, V59_XENON_QUESTION_NAMES, V59ImageAssetSchema } from './v59-xenon-prompt'

export const V59_CONTEXT_V2_STATE_SCHEMA_VERSION = 'bayn.xenon-jev-context-v2-state.v1' as const
export const V59_CONTEXT_V2_POLICY_SCHEMA_VERSION = 'bayn.xenon-jev-context-v2-policy.v1' as const

export const v59ContextV2Policy = Object.freeze({
  schemaVersion: V59_CONTEXT_V2_POLICY_SCHEMA_VERSION,
  model: V59_XENON_JEV_MODEL,
  baseV59PolicyHash: v59XenonJevPolicyHash,
  excursionReference: 'LATEST_COMPLETED_CLOSE',
  excursionHorizonMinutes: 30,
  excursionAtr10Multiple: 0.2,
  minExcursionBps: XENON_CHART_MIN_STOP_BPS,
  visibleWindowCalendarMinutes: 120,
  tapeCompleteVisibleMaxRatio: 0.02,
  tapeMinorGapLookbackMaxRatio: 0.15,
  tapeMinorGapVisibleMaxRatio: 0.2,
  deepMegaCapAdvUsdM: 5_000,
})

const computedContextV2PolicyHash = canonicalHashV1Result(v59ContextV2Policy)
if (Result.isFailure(computedContextV2PolicyHash)) {
  throw new Error('Failed to compute canonical v59 context v2 policy hash')
}
export const v59ContextV2PolicyHash: string = computedContextV2PolicyHash.success

export const V59_CONTEXT_V2_CHART_LEGEND = Object.freeze({
  blue_dashed_line: 'latest completed candle close',
  amber_solid_line: 'intraday session VWAP curve',
  crimson_dashed_line: 'symmetric volatility-scaled adverse excursion level',
  emerald_dashed_line: 'symmetric volatility-scaled favorable excursion level',
  blue_shaded_band: 'calendar-aligned signal lookback candle span',
  directional_arrow: 'right margin arrow showing intended trade direction',
})

export type V59ContextV2StopToVolatilityBucket = 'TIGHT_VS_ATR' | 'ALIGNED_VS_ATR' | 'WIDE_VS_ATR'
export type V59ContextV2TapeContinuity = 'COMPLETE_CONTINUOUS' | 'MINOR_GAPS' | 'SPARSE_GAPS'
export type V59ContextV2SessionContext = 'OPENING_WITH_PRIOR_CLOSE' | 'INTRADAY_CONTINUOUS'

export const V59ContextV2CandidateStateSchema = Schema.Struct({
  symbol: SymbolSchema,
  legend: SingleStageChartLegendSchema,
  chart: V59ChartAssetKeySchema,
  candidate: Schema.Struct({
    direction: Schema.Literals(['LONG', 'SHORT']),
    sectorCluster: Schema.Literals(['SEMICONDUCTORS', 'MEGACAP_TECH', 'BROAD_INDEX', 'OTHER']),
    sleeveFamily: Schema.Literals([
      'OPENING_TREND_BASKET',
      'OPENING_MEAN_REVERSION_PAIR',
      'MORNING_EFFICIENCY_OVERLAY',
      'MIDDAY_CONTINUATION_BASKET',
    ]),
    basketRole: Schema.Literals(['DIRECTIONAL_CORE', 'INDEX_ANCHOR', 'COUNTER_HEDGE', 'NEUTRAL_PAIR_LEG']),
    sessionWindow: Schema.Literals(['MARKET_OPEN', 'MORNING_SETTLE', 'MIDDAY_SESSION']),
    signalStrengthBucket: Schema.Literals(['MODEST', 'MODERATE', 'STRONG', 'EXTREME']),
    volatilityRegime: Schema.Literals(['CALM', 'NORMAL', 'ELEVATED', 'STRETCHED']),
    liquidityTier: Schema.Literals(['DEEP_MEGA_CAP', 'STANDARD_LIQUID', 'THIN_SPARSE']),
    spreadCondition: Schema.Literals(['TIGHT', 'NORMAL', 'WIDE_RECOVERED']),
    stopWidthBucket: Schema.Literals(['MODERATE', 'WIDE']),
    stopToVolatility: Schema.Literals(['TIGHT_VS_ATR', 'ALIGNED_VS_ATR', 'WIDE_VS_ATR']),
    tapeContinuity: Schema.Literals(['COMPLETE_CONTINUOUS', 'MINOR_GAPS', 'SPARSE_GAPS']),
    sessionContext: Schema.Literals(['OPENING_WITH_PRIOR_CLOSE', 'INTRADAY_CONTINUOUS']),
  }),
})
export type V59ContextV2CandidateState = typeof V59ContextV2CandidateStateSchema.Type

export const V59ContextV2RequestSchema = Schema.Struct({
  model: Schema.Literal(V59_XENON_JEV_MODEL),
  state: V59ContextV2CandidateStateSchema,
  questions: Schema.Record(SingleStageQuestionNameSchema, SingleStageQuestionSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 32),
  ),
  assets: Schema.Record(V59ChartAssetKeySchema, V59ImageAssetSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length === 1),
  ),
})
export type V59ContextV2Request = typeof V59ContextV2RequestSchema.Type

const invalid = (message: string, cause?: unknown) =>
  Result.fail(new JevContractError({ message, ...(cause === undefined ? {} : { cause }) }))

/**
 * Symmetric volatility-calibrated excursion barrier (bps) clamped to `[minExcursionBps, floor(stopBps)]`.
 * Prevents fixed 150-300 bps barriers from crushing low-ATR ETF/midday candles into thin strips.
 */
export const computeVolatilityCalibratedExcursionBps = (
  atr10Bps: number,
  stopBps: number,
): Result.Result<number, JevContractError> => {
  if (!Number.isFinite(atr10Bps) || atr10Bps <= 0) {
    return invalid('v59 context v2 requires positive finite atr10Bps')
  }
  if (!Number.isFinite(stopBps) || stopBps < XENON_CHART_MIN_STOP_BPS || stopBps > XENON_CHART_MAX_STOP_BPS) {
    return invalid(`v59 context v2 stopBps must be within [${XENON_CHART_MIN_STOP_BPS}, ${XENON_CHART_MAX_STOP_BPS}]`)
  }
  const scaled = Math.round(atr10Bps * v59ContextV2Policy.excursionAtr10Multiple)
  const bounded = Math.max(v59ContextV2Policy.minExcursionBps, Math.min(Math.floor(stopBps), scaled))
  return Result.succeed(bounded)
}

/**
 * Consolidated-ADV liquidity tier using `DEFAULT_CONSOLIDATED_ADV_USD_M` instead of IEX-only
 * `dvol10Usd` and frozen `tobUsd` thresholds (which misclassify TSLA/AMD/AVGO/MU/NFLX).
 */
export const bucketV59ContextV2LiquidityTier = (symbol: string): XenonLiquidityTier => {
  if (Object.hasOwn(DEFAULT_CONSOLIDATED_ADV_USD_M, symbol)) {
    const advUsdM = DEFAULT_CONSOLIDATED_ADV_USD_M[symbol as keyof typeof DEFAULT_CONSOLIDATED_ADV_USD_M]
    return advUsdM >= v59ContextV2Policy.deepMegaCapAdvUsdM ? 'DEEP_MEGA_CAP' : 'STANDARD_LIQUID'
  }
  return 'THIN_SPARSE'
}

export const bucketStopToVolatility = (stopBps: number, atr10Bps: number): V59ContextV2StopToVolatilityBucket => {
  if (!Number.isFinite(stopBps) || stopBps <= 0 || !Number.isFinite(atr10Bps) || atr10Bps <= 0) {
    return 'ALIGNED_VS_ATR'
  }
  const ratio = stopBps / atr10Bps
  if (ratio < 0.45) return 'TIGHT_VS_ATR'
  if (ratio <= 0.85) return 'ALIGNED_VS_ATR'
  return 'WIDE_VS_ATR'
}

export const bucketTapeContinuity = (
  missingLookbackBars: number,
  expectedLookbackBars: number,
  missingVisibleBars: number,
  expectedVisibleBars: number,
): V59ContextV2TapeContinuity => {
  const missLookbackRatio = expectedLookbackBars > 0 ? missingLookbackBars / expectedLookbackBars : 0
  const missVisibleRatio = expectedVisibleBars > 0 ? missingVisibleBars / expectedVisibleBars : 0
  if (missingLookbackBars === 0 && missVisibleRatio <= v59ContextV2Policy.tapeCompleteVisibleMaxRatio) {
    return 'COMPLETE_CONTINUOUS'
  }
  if (
    missLookbackRatio < v59ContextV2Policy.tapeMinorGapLookbackMaxRatio &&
    missVisibleRatio < v59ContextV2Policy.tapeMinorGapVisibleMaxRatio
  ) {
    return 'MINOR_GAPS'
  }
  return 'SPARSE_GAPS'
}

export interface ContextV2OhlcvBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

export interface WallClockVisibleWindow {
  readonly visibleBars: readonly VisualBar[]
  readonly visibleMinutes: readonly number[]
  readonly visibleSessionVwap: readonly number[]
  readonly calendarWindowStartMinute: number
  readonly expectedVisibleBars: number
  readonly missingVisibleBars: number
  readonly lookbackStartMinute: number
  readonly expectedLookbackBars: number
  readonly missingLookbackBars: number
  readonly lookbackStartIndex: number
  readonly lookbackEndIndex: number
  readonly legacyLookbackStartIndex: number
  readonly lookbackStartIndexShift: number
  readonly tapeContinuity: V59ContextV2TapeContinuity
}

/**
 * Builds a wall-clock-aligned 120-calendar-minute chart window preserving true missing-minute
 * gaps in `minuteBeforeWindowEnd` while aligning causal full-session VWAP and lookback shading.
 */
export const buildWallClockVisibleWindow = (input: {
  readonly barsByMinute: ReadonlyMap<number, ContextV2OhlcvBar>
  readonly signalMinute: number
  readonly signalLookbackStartMinute: number
}): Result.Result<WallClockVisibleWindow, JevContractError> => {
  const { barsByMinute, signalMinute, signalLookbackStartMinute } = input
  if (
    !Number.isInteger(signalMinute) ||
    signalMinute < 0 ||
    !Number.isInteger(signalLookbackStartMinute) ||
    signalLookbackStartMinute < 0 ||
    signalLookbackStartMinute > signalMinute
  ) {
    return invalid('v59 context v2 window received invalid signal/lookback minutes')
  }
  if (!barsByMinute.has(signalMinute)) {
    return invalid('v59 context v2 window requires a completed bar at signalMinute')
  }

  const orderedMinutes = [...barsByMinute.keys()]
    .filter((minute) => Number.isInteger(minute) && minute >= 0 && minute <= signalMinute)
    .toSorted((a, b) => a - b)
  if (orderedMinutes.length === 0) {
    return invalid('v59 context v2 window lacks causal session bars')
  }

  const fullAscending: VisualBar[] = orderedMinutes.map((minute, idx) => {
    const bar = barsByMinute.get(minute)!
    return {
      minuteBeforeWindowEnd: orderedMinutes.length - idx,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    }
  })
  const fullVwap = computeCausalSessionVwap(fullAscending)

  const calendarWindowStartMinute = Math.max(0, signalMinute - v59ContextV2Policy.visibleWindowCalendarMinutes + 1)
  const visibleBars: VisualBar[] = []
  const visibleMinutes: number[] = []
  const visibleSessionVwap: number[] = []
  for (let i = 0; i < orderedMinutes.length; i++) {
    const minute = orderedMinutes[i]!
    if (minute < calendarWindowStartMinute) continue
    const bar = barsByMinute.get(minute)!
    const vwap = fullVwap[i]
    if (vwap === undefined || !Number.isFinite(vwap) || vwap <= 0) {
      return invalid('v59 context v2 window computed invalid causal VWAP')
    }
    visibleMinutes.push(minute)
    visibleBars.push({
      minuteBeforeWindowEnd: signalMinute - minute + 1,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    })
    visibleSessionVwap.push(vwap)
  }

  if (visibleBars.length === 0) {
    return invalid('v59 context v2 window has no observed bars in the trailing 120-minute calendar span')
  }

  const expectedVisibleBars = signalMinute - calendarWindowStartMinute + 1
  const missingVisibleBars = expectedVisibleBars - visibleBars.length
  const lookbackStartMinute = Math.max(signalLookbackStartMinute, calendarWindowStartMinute)
  const expectedLookbackBars = signalMinute - lookbackStartMinute + 1
  const lookbackStartIndex = visibleMinutes.findIndex((minute) => minute >= lookbackStartMinute)
  if (lookbackStartIndex < 0) {
    return invalid('v59 context v2 window failed to resolve calendar lookback start index')
  }
  const lookbackEndIndex = visibleBars.length - 1
  const presentLookbackBars = visibleMinutes.length - lookbackStartIndex
  const missingLookbackBars = expectedLookbackBars - presentLookbackBars

  const legacyVisibleCount = Math.min(fullAscending.length, v59ContextV2Policy.visibleWindowCalendarMinutes)
  const legacyWindowStart = signalMinute - legacyVisibleCount + 1
  const legacyLookbackStartMinute = Math.max(signalLookbackStartMinute, legacyWindowStart)
  const legacyLookbackStartIndex = legacyLookbackStartMinute - legacyWindowStart
  const lookbackStartIndexShift = lookbackStartIndex - legacyLookbackStartIndex

  return Result.succeed({
    visibleBars,
    visibleMinutes,
    visibleSessionVwap,
    calendarWindowStartMinute,
    expectedVisibleBars,
    missingVisibleBars,
    lookbackStartMinute,
    expectedLookbackBars,
    missingLookbackBars,
    lookbackStartIndex,
    lookbackEndIndex,
    legacyLookbackStartIndex,
    lookbackStartIndexShift,
    tapeContinuity: bucketTapeContinuity(
      missingLookbackBars,
      expectedLookbackBars,
      missingVisibleBars,
      expectedVisibleBars,
    ),
  })
}

export const computeCandleHeightPx = (projection: AnnotatedChartProjection): number => {
  if (projection.bars.length === 0) return 0
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const bar of projection.bars) {
    if (bar.highY < minY) minY = bar.highY
    if (bar.lowY > maxY) maxY = bar.lowY
  }
  return maxY - minY
}

export const computeCorridorOverlapFraction = (
  bars: readonly VisualBar[],
  referencePrice: number,
  excursionPrice: number,
  side: XenonDirection,
): number => {
  const priorBars = bars.slice(0, -2)
  const span = Math.abs(excursionPrice - referencePrice)
  if (priorBars.length === 0 || !Number.isFinite(referencePrice) || !Number.isFinite(excursionPrice) || span <= 0) {
    return 0
  }
  if (side === 'LONG') {
    if (excursionPrice <= referencePrice) return 0
    let maxPriorHigh = Number.NEGATIVE_INFINITY
    for (const bar of priorBars) {
      if (bar.high > maxPriorHigh) maxPriorHigh = bar.high
    }
    if (maxPriorHigh <= referencePrice) return 0
    return Math.min(1, (maxPriorHigh - referencePrice) / span)
  }
  if (excursionPrice >= referencePrice) return 0
  let minPriorLow = Number.POSITIVE_INFINITY
  for (const bar of priorBars) {
    if (bar.low < minPriorLow) minPriorLow = bar.low
  }
  if (minPriorLow >= referencePrice) return 0
  return Math.min(1, (referencePrice - minPriorLow) / span)
}

const decodeAndVerifyPngBase64 = (
  pngBase64: string,
  expectedPngHash?: string,
): Result.Result<{ readonly pngHash: string; readonly assetKey: string }, JevContractError> => {
  if (!SINGLE_STAGE_PNG_BASE64_PATTERN.test(pngBase64) || pngBase64.length % 4 !== 0) {
    return invalid('v59 context v2 chart asset must be valid base64-encoded PNG data')
  }
  const pngBytes = Buffer.from(pngBase64, 'base64')
  const decoded = inspectIndexedPng(pngBytes)
  if (
    Result.isFailure(decoded) ||
    decoded.success.width !== ANNOTATED_CHART_WIDTH ||
    decoded.success.height !== ANNOTATED_CHART_HEIGHT ||
    decoded.success.chunkTypes.at(-1) !== 'IEND'
  ) {
    return invalid('v59 context v2 chart asset must be a complete indexed candidate chart')
  }
  const pngHash = sha256(pngBytes)
  if (
    expectedPngHash !== undefined &&
    (!SINGLE_STAGE_SHA256_PATTERN.test(expectedPngHash) || expectedPngHash !== pngHash)
  ) {
    return invalid('v59 context v2 chart asset pngHash does not match decoded PNG bytes')
  }
  return Result.succeed({ pngHash, assetKey: `${V59_XENON_CHART_ASSET_PREFIX}${pngHash}` })
}

export const buildV59ContextV2Questions = (
  side: XenonDirection,
  sleeveFamily: XenonSleeveFamily,
  basketRole: XenonBasketRole,
  reverseChoice = false,
): Record<string, SingleStageQuestion> => {
  const chartRef = '`chart`'
  const candRef = '`candidate`'
  const dirPhrase = side === 'LONG' ? 'upward long' : 'downward short'

  const regimeCriteria: Record<string, SingleStageChoiceCriterion> = {
    orderly_directional: {
      what: 'Steady directional candle bodies stepping cleanly with shallow pullbacks',
      not_for: 'Sideways overlapping bars trapped inside a narrow horizontal shelf',
      examples: [
        side === 'LONG'
          ? 'Series of crisp green bodies stepping steadily upward with mild dips'
          : 'Series of crisp red bodies stepping steadily downward with mild bounces',
      ],
    },
    tight_compression: {
      what: 'Narrow compact candle bodies clustering tightly around a flat equilibrium zone',
      not_for: 'Wide vertical bars accelerating strongly away from recent range bounds',
      examples: ['Row of small overlapping bodies hugging a flat central band'],
    },
    erratic_whipsaw: {
      what: 'Alternating opposing candle bodies with tall shadows crossing back repeatedly',
      not_for: 'Smooth directional progression holding firmly on one side of VWAP',
      examples: ['Tall green bar followed immediately by tall red engulfing wick'],
    },
    climactic_exhaustion: {
      what: 'Steep extended thrust stalling on oversized climactic volume with rejection wicks',
      not_for: 'Early calm expansion with modest balanced candle bodies',
      examples: ['Oversized vertical spike printing a long opposing rejection tail'],
    },
  }

  const vwapCriteria: Record<string, SingleStageChoiceCriterion> = {
    aligned_favorable: {
      what: 'Recent candles hold steadily on the favorable side of the amber VWAP curve',
      not_for: 'Candles slicing repeatedly across the amber VWAP curve in both directions',
      examples: ['Pullbacks find defense along the amber curve while closes stay aligned'],
    },
    aligned_adverse: {
      what: 'Recent candles hold steadily on the adverse side of the amber VWAP curve',
      not_for: 'Candles reclaiming the favorable side with sustained directional closes',
      examples: ['Counter moves stall at the amber curve away from the intended arrow'],
    },
    pinned_neutral: {
      what: 'Small compact candle bodies hug directly along the amber VWAP curve',
      not_for: 'Wide erratic swings stretching sharply far from the amber curve',
      examples: ['Flat cluster of narrow candles resting straight across the amber line'],
    },
    slicing_whipsaw: {
      what: 'Large alternating candles whip aggressively across the amber VWAP curve',
      not_for: 'Clean single-side separation respecting the amber VWAP curve',
      examples: ['Wide opposing bars crossing the amber line without holding ground'],
    },
  }

  const isFadeSleeve = sleeveFamily === 'OPENING_MEAN_REVERSION_PAIR' || sleeveFamily === 'MORNING_EFFICIENCY_OVERLAY'
  const catalystQuestion: SingleStageQuestion =
    basketRole === 'COUNTER_HEDGE'
      ? {
          type: 'noul',
          instructions: {
            question: `In ${chartRef}, do completed candles leave calm room inside the crimson dashed line for the ${dirPhrase} hedge?`,
            inspect: [chartRef, candRef],
          },
          criteria: {
            true: 'Orderly candles stay comfortably away from the crimson dashed line with balanced volume',
            false: 'Wide opposing surge pushes aggressively toward the crimson dashed line on heavy volume',
          },
        }
      : isFadeSleeve
        ? {
            type: 'noul',
            instructions: {
              question: `In ${chartRef}, do the latest completed candles turn along the ${dirPhrase} arrow from prior extension?`,
              inspect: [chartRef, candRef],
            },
            criteria: {
              true: `Extended move stalls with rejection wicks while bodies rotate back along the ${dirPhrase} arrow`,
              false: 'Strong opposing candles keep accelerating away toward the crimson dashed line',
            },
          }
        : {
            type: 'noul',
            instructions: {
              question: `In ${chartRef}, do the latest completed candles confirm the ${dirPhrase} sleeve thesis in ${candRef}?`,
              inspect: [chartRef, candRef],
            },
            criteria: {
              true: `Completed candles show clear directional follow-through matching the ${dirPhrase} arrow with intact structure`,
              false:
                'Completed candles stall sideways, print adverse rejection wicks, push toward the crimson dashed line',
            },
          }

  return {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: {
      type: 'noul',
      instructions: {
        question: `Does ${chartRef} show a clear readable candle structure across recent bars?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Recent bars show distinct readable bodies with coherent volume participation',
        false: 'Flat single-tick dashes with erratic gap prints obscure the candle structure',
      },
    },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      instructions: {
        question: `Which tape regime best fits the latest completed candles in ${chartRef}?`,
        inspect: [chartRef],
      },
      criteria: reverseChoice ? reverseRecord(regimeCriteria) : regimeCriteria,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: {
      type: 'noul',
      instructions: {
        question: `Is the amber VWAP curve clearly visible relative to candles in ${chartRef}?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'The solid amber line appears cleanly with readable separation from nearby bars',
        false: 'The amber line is clipped, missing, buried inside flat zero-range ticks',
      },
    },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      instructions: {
        question: `Which VWAP posture best fits the latest candles relative to the amber curve in ${chartRef}?`,
        inspect: [chartRef, candRef],
      },
      criteria: reverseChoice ? reverseRecord(vwapCriteria) : vwapCriteria,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: catalystQuestion,
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: {
      type: 'noul',
      instructions: {
        question: `From the latest close in ${chartRef}, is price likely to touch emerald ahead of crimson within the next thirty minutes?`,
        inspect: [chartRef, candRef],
        focus: `Judge whether visible ${dirPhrase} pressure favors hitting the emerald dashed line ahead of the crimson line.`,
      },
      criteria: {
        true: `Active ${dirPhrase} momentum with clean visual corridor favors reaching the emerald dashed line ahead of the crimson line`,
        false: 'Crimson is touched first or emerald stays untouched throughout the next thirty minutes',
      },
    },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, is this ${dirPhrase} entry chasing an exhausted vertical spike?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Latest candle displays an oversized climactic vertical thrust with stalling wicks near opposing highs',
        false: 'Entry sits calmly inside an orderly swing with controlled bodies leaving open space ahead',
      },
    },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, do recent candles display forceful opposing rejection against the ${dirPhrase} arrow?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Prominent long opposing wicks with engulfing counter bodies push firmly against the intended arrow',
        false: 'Candles hold calm balanced shadows progressing cleanly along the intended arrow direction',
      },
    },
    [V59_XENON_QUESTION_NAMES.brokenTape]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, does the tape show severe thin-print gaps across recent candles?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Repeated missing bars, flat tick dashes, isolated vertical jump prints dominate the window',
        false: 'Continuous liquid candle bars with steady active volume histogram fill the window',
      },
    },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how decisive is recent candle follow-through along the ${dirPhrase} arrow?`,
        inspect: [chartRef],
      },
      criteria: [
        {
          what: 'Forceful counter-directional candle driving sharply toward the crimson dashed line',
          examples: ['Full opposing body engulfing the blue shaded span'],
        },
        {
          what: 'Stalled tiny doji bodies with long adverse wicks showing weak direction',
          examples: ['Spinning top candles pinned flat beside the blue dashed line'],
        },
        {
          what: 'Tentative modest single bar nudging along the arrow inside overlapping shadows',
          examples: ['Small directional body sitting inside the neighboring wick range'],
        },
        {
          what: 'Steady consecutive directional closes pressing smoothly toward the emerald line',
          examples: ['Back-to-back clean bodies stepping away from the shaded span'],
        },
        {
          what: 'Decisive full-body directional expansion accelerating cleanly on firm volume',
          examples: ['Strong marubozu-style bars expanding sharply toward the emerald line'],
        },
      ],
    },
    [V59_XENON_QUESTION_NAMES.corridorClarity]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how unobstructed is the chart corridor toward the emerald dashed line?`,
        inspect: [chartRef],
      },
      criteria: [
        {
          what: 'Dense wall of prior candle bodies sitting immediately beside the blue dashed line',
          examples: ['Heavy congestion block occupying the entire visible corridor'],
        },
        {
          what: 'Prominent opposing swing ledge blocking the nearer stretch toward the emerald line',
          examples: ['Tall rejection cluster sitting directly in front of the entry line'],
        },
        {
          what: 'Single moderate pause shelf sitting midway along the path to the emerald line',
          examples: ['Brief sideways cluster visible partway toward the emerald line'],
        },
        {
          what: 'Mostly open visual corridor interrupted only by isolated thin wicks',
          examples: ['Clean vertical space with a stray single wick tip'],
        },
        {
          what: 'Completely open air with zero opposing bodies visible along the corridor',
          examples: ['Uncontested whitespace spanning cleanly toward the emerald dashed line'],
        },
      ],
    },
    [V59_XENON_QUESTION_NAMES.tapeQuality]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how liquid is the candle tape readability across the visible window?`,
        inspect: [chartRef],
      },
      criteria: [
        {
          what: 'Broken sparse tape with severe print gaps alongside flat tick dashes',
          examples: ['Isolated horizontal dashes separated by sudden vertical jumps'],
        },
        {
          what: 'Thin choppy tape dominated by wide erratic shadows obscuring bodies',
          examples: ['Tiny bodies buried inside wildly swinging opposing wicks'],
        },
        {
          what: 'Readable intraday tape showing occasional noisy wick spikes',
          examples: ['Mostly continuous candles with sporadic wide shadows'],
        },
        {
          what: 'Smooth liquid candles displaying clean body progression with balanced wicks',
          examples: ['Continuous overlapping bodies forming orderly swing pivots'],
        },
        {
          what: 'Institutional liquid tape with razor-sharp bodies alongside steady confirming volume',
          examples: ['Uniformly filled candles with persistent active volume bars'],
        },
      ],
    },
  }
}

export const lintV59ContextV2Request = (request: unknown): readonly SingleStageJaggednessLintIssue[] => {
  const issues: SingleStageJaggednessLintIssue[] = []
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return [{ code: 'request', path: '$', detail: 'Request must be a JSON object' }]
  }
  const obj = request as Record<string, unknown>
  if (obj['model'] !== V59_XENON_JEV_MODEL) {
    issues.push({ code: 'model', path: '$.model', detail: `Expected pinned model ${V59_XENON_JEV_MODEL}` })
  }
  const allowedTopKeys = new Set(['model', 'state', 'questions', 'assets'])
  const extraTopKeys = Object.keys(obj)
    .filter((k) => !allowedTopKeys.has(k))
    .toSorted()
  if (extraTopKeys.length > 0) {
    issues.push({ code: 'request', path: '$', detail: `Unexpected top-level keys: ${extraTopKeys.join(',')}` })
  }
  const wireBytes = Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (wireBytes > SINGLE_STAGE_MAX_WIRE_BYTES) {
    issues.push({
      code: 'payload',
      path: '$',
      detail: `Payload ${wireBytes} bytes exceeds ${SINGLE_STAGE_MAX_WIRE_BYTES}`,
    })
  }

  let verifiedChartAssetKey: string | null = null
  const assets = obj['assets']
  if (typeof assets !== 'object' || assets === null || Array.isArray(assets)) {
    issues.push({ code: 'assets', path: '$.assets', detail: 'v59 context v2 requires exactly 1 referenced PNG asset' })
  } else {
    const assetEntries = Object.entries(assets)
    if (assetEntries.length !== 1) {
      issues.push({
        code: 'assets',
        path: '$.assets',
        detail: 'v59 context v2 requires exactly 1 referenced PNG asset',
      })
    } else {
      const [assetKey, assetVal] = assetEntries[0]!
      if (!V59_CHART_ASSET_KEY_PATTERN.test(assetKey)) {
        issues.push({
          code: 'assets',
          path: `$.assets.${assetKey}`,
          detail: 'Asset key must match bayn_chart_image_<sha256>',
        })
      } else if (typeof assetVal !== 'object' || assetVal === null || Array.isArray(assetVal)) {
        issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: 'Invalid PNG asset object' })
      } else {
        const assetObj = assetVal as Record<string, unknown>
        const dataBase64 = assetObj['data_base64']
        if (assetObj['type'] !== 'image' || assetObj['format'] !== 'png' || typeof dataBase64 !== 'string') {
          issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: 'Invalid PNG base64 asset' })
        } else {
          const expectedHash = assetKey.slice(V59_XENON_CHART_ASSET_PREFIX.length)
          const verified = decodeAndVerifyPngBase64(dataBase64, expectedHash)
          if (Result.isFailure(verified)) {
            issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: verified.failure.message })
          } else {
            verifiedChartAssetKey = verified.success.assetKey
          }
        }
      }
    }
  }

  const state = obj['state']
  const stateStrings = new Set<string>()
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    issues.push({ code: 'state', path: '$.state', detail: 'State must be a non-empty object' })
  } else {
    const stateObj = state as Record<string, unknown>
    if (Object.keys(stateObj).length === 0) {
      issues.push({ code: 'state', path: '$.state', detail: 'State must be a non-empty object' })
    } else {
      const stateBytes = Buffer.byteLength(JSON.stringify(stateObj), 'utf8')
      if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
        issues.push({
          code: 'state_size',
          path: '$.state',
          detail: `State ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
        })
      }
      checkSingleStageStateValue(
        stateObj,
        '$.state',
        issues,
        stateStrings,
        verifiedChartAssetKey === null ? null : { path: '$.state.chart', value: verifiedChartAssetKey },
      )
    }
    if (verifiedChartAssetKey !== null && stateObj['chart'] !== verifiedChartAssetKey) {
      issues.push({ code: 'assets', path: '$.state.chart', detail: 'Asset key must match state.chart' })
    }
  }

  lintSingleStageQuestions(
    obj['questions'],
    {
      maxQuestions: 32,
      boxForbiddenDetail: 'v59 context v2 forbids Box questions',
      choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
    },
    issues,
  )

  return issues
}

export interface PreparedV59ContextV2Request {
  readonly request: V59ContextV2Request
  readonly requestHash: string
  readonly canonicalHash: string
  readonly policyHash: string
  readonly wireBody: string
  readonly wireOrderHash: string
  readonly questionCount: number
  readonly assetKey: string
  readonly pngHash: string
}

const finalizeContextV2Request = (
  rawRequest: unknown,
  assetKey: string,
  pngHash: string,
): Result.Result<PreparedV59ContextV2Request, JevContractError> =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(
      V59ContextV2RequestSchema,
      strictParseOptions,
    )(rawRequest).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'v59 context v2 request violates schema', cause })),
    )

    const issues = lintV59ContextV2Request(decoded)
    if (issues.length > 0) {
      return yield* invalid(
        `v59 context v2 request failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
      )
    }

    const prepared = yield* prepareJevRequest(decoded)
    const wireBody = JSON.stringify(decoded)
    const wireOrderHash = yield* canonicalHashV1Result({ wireBody }).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash v59 context v2 wire payload', cause }),
      ),
    )

    return {
      request: decoded,
      requestHash: prepared.requestHash,
      canonicalHash: prepared.requestHash,
      policyHash: v59ContextV2PolicyHash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
      assetKey,
      pngHash,
    }
  })

export const buildV59ContextV2CandidateState = (input: {
  readonly features: XenonFeatureInputs
  readonly chartAssetKey: string
  readonly tapeContinuity: V59ContextV2TapeContinuity
  readonly sessionContext?: V59ContextV2SessionContext
}): Result.Result<V59ContextV2CandidateState, JevContractError> =>
  Result.gen(function* () {
    const { features, chartAssetKey, tapeContinuity, sessionContext = 'INTRADAY_CONTINUOUS' } = input
    if (!V59_CHART_ASSET_KEY_PATTERN.test(chartAssetKey)) {
      return yield* invalid('v59 context v2 chart asset key must match bayn_chart_image_<sha256>')
    }
    if (
      !Number.isFinite(features.rawSignalValue) ||
      !Number.isFinite(features.atr10Bps) ||
      features.atr10Bps <= 0 ||
      !Number.isFinite(features.volScale) ||
      features.volScale <= 0 ||
      !Number.isFinite(features.dvol10Usd) ||
      features.dvol10Usd < 0 ||
      !Number.isFinite(features.tobUsd) ||
      features.tobUsd < 0 ||
      !Number.isFinite(features.spreadBps) ||
      features.spreadBps < 0 ||
      !Number.isFinite(features.stopBps) ||
      features.stopBps <= 0
    ) {
      return yield* invalid('v59 context v2 feature inputs must be finite and within domain bounds')
    }
    const { sleeveFamily, basketRole, sessionWindow } = yield* mapXenonTagToSemantics(features.tag)
    const sectorCluster: XenonSectorCluster = portfolioRiskClusterForSymbol(features.symbol) ?? 'OTHER'
    const candidateState = {
      symbol: features.symbol,
      legend: V59_CONTEXT_V2_CHART_LEGEND,
      chart: chartAssetKey,
      candidate: {
        direction: features.side,
        sectorCluster,
        sleeveFamily,
        basketRole,
        sessionWindow,
        signalStrengthBucket: bucketXenonSignalStrength(sleeveFamily, features.rawSignalValue),
        volatilityRegime: bucketXenonVolatilityRegime(features.atr10Bps, features.volScale),
        liquidityTier: bucketV59ContextV2LiquidityTier(features.symbol),
        spreadCondition: bucketXenonSpreadCondition(features.spreadBps, features.wideRecovered),
        stopWidthBucket: bucketXenonStopWidth(features.stopBps),
        stopToVolatility: bucketStopToVolatility(features.stopBps, features.atr10Bps),
        tapeContinuity,
        sessionContext,
      },
    }
    return yield* Schema.decodeUnknownResult(
      V59ContextV2CandidateStateSchema,
      strictParseOptions,
    )(candidateState).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'v59 context v2 candidate state violates schema', cause }),
      ),
    )
  })

export const buildV59ContextV2Request = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly tapeContinuity: V59ContextV2TapeContinuity
  readonly sessionContext?: V59ContextV2SessionContext
  readonly reverseChoiceOptions?: boolean
}): Result.Result<PreparedV59ContextV2Request, JevContractError> =>
  Result.gen(function* () {
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildV59ContextV2CandidateState({
      features: input.features,
      chartAssetKey: assetKey,
      tapeContinuity: input.tapeContinuity,
      sessionContext: input.sessionContext ?? 'INTRADAY_CONTINUOUS',
    })
    const { sleeveFamily, basketRole } = yield* mapXenonTagToSemantics(input.features.tag)
    const questions = buildV59ContextV2Questions(
      input.features.side,
      sleeveFamily,
      basketRole,
      input.reverseChoiceOptions === true,
    )
    const rawRequest = {
      model: V59_XENON_JEV_MODEL,
      state,
      questions,
      assets: {
        [assetKey]: {
          type: 'image' as const,
          format: 'png' as const,
          data_base64: input.pngBase64,
        },
      },
    }
    return yield* finalizeContextV2Request(rawRequest, assetKey, pngHash)
  })

export const reverseV59ContextV2ChoiceOptions = (
  request: V59ContextV2Request,
): Result.Result<PreparedV59ContextV2Request, JevContractError> => {
  const assetKey = request.state.chart
  const pngHash = assetKey.slice(V59_XENON_CHART_ASSET_PREFIX.length)
  return finalizeContextV2Request(
    {
      model: request.model,
      state: request.state,
      questions: reverseChoiceQuestions(request.questions),
      assets: request.assets,
    },
    assetKey,
    pngHash,
  )
}

export const evaluateV59ContextV2ChoiceOrderInvariance = (
  request: V59ContextV2Request,
  forwardResponse: SingleStageJevResponse,
  reversedResponse: SingleStageJevResponse,
  maxAllowedDrift: number = v59XenonJevPolicy.choiceOrderDriftMaxAllowed,
): Result.Result<SingleStageChoiceOrderInvarianceReport, JevContractError> =>
  evaluateSingleStageAllChoiceOrderInvariance(request, forwardResponse, reversedResponse, maxAllowedDrift, {
    roundDriftToMicros: true,
    tolerance: 1e-12,
  })

export const decodeV59ContextV2Response = (
  request: V59ContextV2Request,
  input: unknown,
): Result.Result<SingleStageJevResponse, JevContractError> =>
  decodeSingleStageJevResponse(request, input, 'v59 context v2')

/**
 * Renders the volatility-calibrated symmetric-excursion v2 chart and constructs the
 * role-aware, consolidated-ADV v2 System One request from extracted candidate bars.
 */
export const renderV59ContextV2CandidateRequest = (input: {
  readonly features: XenonFeatureInputs
  readonly visibleBars: readonly VisualBar[]
  readonly priorBars: readonly VisualBar[]
  readonly visibleSessionVwap: readonly number[]
  readonly lookbackStartIndex: number
  readonly lookbackEndIndex: number
  readonly tapeContinuity: V59ContextV2TapeContinuity
}): Result.Result<
  PreparedV59ContextV2Request & {
    readonly chartHash: string
    readonly projection: AnnotatedChartProjection
    readonly excursionBps: number
    readonly referencePrice: number
  },
  JevContractError
> =>
  Result.gen(function* () {
    const latestBar = input.visibleBars.at(-1)
    if (latestBar === undefined || !Number.isFinite(latestBar.close) || latestBar.close <= 0) {
      return yield* invalid('v59 context v2 requires a valid latest completed bar close')
    }
    const excursionBps = yield* computeVolatilityCalibratedExcursionBps(input.features.atr10Bps, input.features.stopBps)
    const referencePrice = latestBar.close
    const favorableExcursionPrice = computeXenonBoundedExcursionPrice(
      referencePrice,
      input.features.side,
      excursionBps,
      1,
    )
    const adverseExcursionPrice = computeXenonBoundedExcursionPrice(
      referencePrice,
      input.features.side === 'LONG' ? 'SHORT' : 'LONG',
      excursionBps,
      1,
    )
    const combinedBars = input.priorBars.length === 0 ? input.visibleBars : [...input.priorBars, ...input.visibleBars]
    const rendered = yield* renderXenonCandidateChart(combinedBars, {
      referencePrice,
      ...(input.priorBars.length === 0
        ? { vwapSeries: input.visibleSessionVwap }
        : { sessionStartIndex: input.priorBars.length }),
      direction: input.features.side,
      stopPrice: adverseExcursionPrice,
      stopBps: excursionBps,
      lookbackStartIndex: input.priorBars.length + input.lookbackStartIndex,
      lookbackEndIndex: input.priorBars.length + input.lookbackEndIndex,
      favorableExcursionPrice,
    })
    const sessionContext: V59ContextV2SessionContext =
      input.priorBars.length > 0 ? 'OPENING_WITH_PRIOR_CLOSE' : 'INTRADAY_CONTINUOUS'
    const prepared = yield* buildV59ContextV2Request({
      features: input.features,
      pngBase64: rendered.dataBase64,
      pngHash: rendered.pngHash,
      tapeContinuity: input.tapeContinuity,
      sessionContext,
    })
    const chartHash = yield* canonicalHashV1Result({
      schemaVersion: 'bayn.xenon-v59-chart-binding.v1',
      pngHash: rendered.pngHash,
      policyHash: v59ContextV2PolicyHash,
      assetKey: prepared.assetKey,
    }).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash Xenon v59 context v2 chart binding', cause }),
      ),
    )
    return {
      ...prepared,
      chartHash,
      projection: rendered.projection,
      excursionBps,
      referencePrice,
    }
  })

export { V59_XENON_JEV_MODEL, V59_XENON_QUESTION_NAMES }
