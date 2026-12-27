import { Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { SymbolSchema, strictParseOptions } from '../schemas'
import { usdToMicros } from '../strategy/xenon-intraday-core/signals'
import {
  ANNOTATED_CHART_HEIGHT,
  ANNOTATED_CHART_WIDTH,
  inspectIndexedPng,
  XENON_CHART_MAX_STOP_BPS,
  XENON_CHART_MIN_STOP_BPS,
  computeAnnotatedChartProjection,
  computeCausalSessionVwap,
  computeXenonBoundedExcursionPrice,
  renderXenonCandidateChart,
  type AnnotatedChartProjection,
} from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevContractError, prepareJevRequest } from './contract'
import type { OwnedJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { usesXenonJevSystemOneFilter } from './protocol-features'
import { usesXenonVetoes } from './protocol-schema'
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
import { xenonV59RequestFromObservation } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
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
import {
  V59_CHOICE_COMPANION_NOULS,
  V59_XENON_QUESTION_NAMES,
  V59ImageAssetSchema,
  type V59XenonJevRequest,
} from './v59-xenon-prompt'
import { maximumUnverifiedGap } from './xenon-history'
import type { XenonCandidateFeatureContext } from './xenon-signals'

export const V59_SHADOW_CONTEXT_STATE_SCHEMA_VERSION = 'bayn.xenon-jev-shadow-context-state.v1' as const
export const V59_SHADOW_CONTEXT_POLICY_SCHEMA_VERSION = 'bayn.xenon-jev-shadow-context-policy.v1' as const

export const v59ShadowContextPolicy = Object.freeze({
  schemaVersion: V59_SHADOW_CONTEXT_POLICY_SCHEMA_VERSION,
  mode: 'SHADOW_ONLY' as const,
  grantsLiveCapitalAuthority: false as const,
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

const computedShadowContextPolicyHash = canonicalHashV1Result(v59ShadowContextPolicy)
if (Result.isFailure(computedShadowContextPolicyHash)) {
  throw new Error('Failed to compute canonical v59 shadow context policy hash')
}
export const v59ShadowContextPolicyHash: string = computedShadowContextPolicyHash.success

export const V59_SHADOW_CHART_LEGEND = Object.freeze({
  blue_dashed_line: 'latest completed candle close',
  amber_solid_line: 'intraday session VWAP curve',
  crimson_dashed_line: 'symmetric volatility-scaled adverse excursion level',
  emerald_dashed_line: 'symmetric volatility-scaled favorable excursion level',
  blue_shaded_band: 'calendar-aligned signal lookback candle span',
  directional_arrow: 'right margin arrow showing intended trade direction',
})

export type V59ShadowStopToVolatilityBucket = 'TIGHT_VS_ATR' | 'ALIGNED_VS_ATR' | 'WIDE_VS_ATR'
export type V59ShadowTapeContinuity = 'COMPLETE_CONTINUOUS' | 'MINOR_GAPS' | 'SPARSE_GAPS'
export type V59ShadowSessionContext = 'OPENING_WITH_PRIOR_CLOSE' | 'INTRADAY_CONTINUOUS'

export const V59ShadowCandidateStateSchema = Schema.Struct({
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
export type V59ShadowCandidateState = typeof V59ShadowCandidateStateSchema.Type

export const V59ShadowContextRequestSchema = Schema.Struct({
  model: Schema.Literal(V59_XENON_JEV_MODEL),
  state: V59ShadowCandidateStateSchema,
  questions: Schema.Record(SingleStageQuestionNameSchema, SingleStageQuestionSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 32),
  ),
  assets: Schema.Record(V59ChartAssetKeySchema, V59ImageAssetSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length === 1),
  ),
})
export type V59ShadowContextRequest = typeof V59ShadowContextRequestSchema.Type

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
    return invalid('v59 shadow context requires positive finite atr10Bps')
  }
  if (!Number.isFinite(stopBps) || stopBps < XENON_CHART_MIN_STOP_BPS || stopBps > XENON_CHART_MAX_STOP_BPS) {
    return invalid(
      `v59 shadow context stopBps must be within [${XENON_CHART_MIN_STOP_BPS}, ${XENON_CHART_MAX_STOP_BPS}]`,
    )
  }
  const scaled = Math.round(atr10Bps * v59ShadowContextPolicy.excursionAtr10Multiple)
  const bounded = Math.max(v59ShadowContextPolicy.minExcursionBps, Math.min(Math.floor(stopBps), scaled))
  return Result.succeed(bounded)
}

/**
 * Consolidated-ADV liquidity tier using `DEFAULT_CONSOLIDATED_ADV_USD_M` instead of IEX-only
 * `dvol10Usd` and frozen `tobUsd` thresholds (which misclassify TSLA/AMD/AVGO/MU/NFLX).
 */
export const bucketShadowLiquidityTier = (symbol: string): XenonLiquidityTier => {
  if (Object.hasOwn(DEFAULT_CONSOLIDATED_ADV_USD_M, symbol)) {
    const advUsdM = DEFAULT_CONSOLIDATED_ADV_USD_M[symbol as keyof typeof DEFAULT_CONSOLIDATED_ADV_USD_M]
    return advUsdM >= v59ShadowContextPolicy.deepMegaCapAdvUsdM ? 'DEEP_MEGA_CAP' : 'STANDARD_LIQUID'
  }
  return 'THIN_SPARSE'
}

export const bucketStopToVolatility = (stopBps: number, atr10Bps: number): V59ShadowStopToVolatilityBucket => {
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
): V59ShadowTapeContinuity => {
  const missLookbackRatio = expectedLookbackBars > 0 ? missingLookbackBars / expectedLookbackBars : 0
  const missVisibleRatio = expectedVisibleBars > 0 ? missingVisibleBars / expectedVisibleBars : 0
  if (missingLookbackBars === 0 && missVisibleRatio <= v59ShadowContextPolicy.tapeCompleteVisibleMaxRatio) {
    return 'COMPLETE_CONTINUOUS'
  }
  if (
    missLookbackRatio < v59ShadowContextPolicy.tapeMinorGapLookbackMaxRatio &&
    missVisibleRatio < v59ShadowContextPolicy.tapeMinorGapVisibleMaxRatio
  ) {
    return 'MINOR_GAPS'
  }
  return 'SPARSE_GAPS'
}

export interface ShadowOhlcvBar {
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
  readonly tapeContinuity: V59ShadowTapeContinuity
}

/**
 * Builds a wall-clock-aligned 120-calendar-minute chart window preserving true missing-minute
 * gaps in `minuteBeforeWindowEnd` while aligning causal full-session VWAP and lookback shading.
 */
export const buildWallClockVisibleWindow = (input: {
  readonly barsByMinute: ReadonlyMap<number, ShadowOhlcvBar>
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
    return invalid('v59 shadow window received invalid signal/lookback minutes')
  }
  if (!barsByMinute.has(signalMinute)) {
    return invalid('v59 shadow window requires a completed bar at signalMinute')
  }

  const orderedMinutes = [...barsByMinute.keys()]
    .filter((minute) => Number.isInteger(minute) && minute >= 0 && minute <= signalMinute)
    .toSorted((a, b) => a - b)
  if (orderedMinutes.length === 0) {
    return invalid('v59 shadow window lacks causal session bars')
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

  const calendarWindowStartMinute = Math.max(0, signalMinute - v59ShadowContextPolicy.visibleWindowCalendarMinutes + 1)
  const visibleBars: VisualBar[] = []
  const visibleMinutes: number[] = []
  const visibleSessionVwap: number[] = []
  for (let i = 0; i < orderedMinutes.length; i++) {
    const minute = orderedMinutes[i]!
    if (minute < calendarWindowStartMinute) continue
    const bar = barsByMinute.get(minute)!
    const vwap = fullVwap[i]
    if (vwap === undefined || !Number.isFinite(vwap) || vwap <= 0) {
      return invalid('v59 shadow window computed invalid causal VWAP')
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
    return invalid('v59 shadow window has no observed bars in the trailing 120-minute calendar span')
  }

  const expectedVisibleBars = signalMinute - calendarWindowStartMinute + 1
  const missingVisibleBars = expectedVisibleBars - visibleBars.length
  const lookbackStartMinute = Math.max(signalLookbackStartMinute, calendarWindowStartMinute)
  const expectedLookbackBars = signalMinute - lookbackStartMinute + 1
  const lookbackStartIndex = visibleMinutes.findIndex((minute) => minute >= lookbackStartMinute)
  if (lookbackStartIndex < 0) {
    return invalid('v59 shadow window failed to resolve calendar lookback start index')
  }
  const lookbackEndIndex = visibleBars.length - 1
  const presentLookbackBars = visibleMinutes.length - lookbackStartIndex
  const missingLookbackBars = expectedLookbackBars - presentLookbackBars

  // Recompute the exact legacy dense-array index formula so diagnostics quantify the repaired shift.
  const legacyVisibleCount = Math.min(fullAscending.length, v59ShadowContextPolicy.visibleWindowCalendarMinutes)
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
    return invalid('v59 shadow chart asset must be valid base64-encoded PNG data')
  }
  const pngBytes = Buffer.from(pngBase64, 'base64')
  const decoded = inspectIndexedPng(pngBytes)
  if (
    Result.isFailure(decoded) ||
    decoded.success.width !== ANNOTATED_CHART_WIDTH ||
    decoded.success.height !== ANNOTATED_CHART_HEIGHT ||
    decoded.success.chunkTypes.at(-1) !== 'IEND'
  ) {
    return invalid('v59 shadow chart asset must be a complete indexed candidate chart')
  }
  const pngHash = sha256(pngBytes)
  if (
    expectedPngHash !== undefined &&
    (!SINGLE_STAGE_SHA256_PATTERN.test(expectedPngHash) || expectedPngHash !== pngHash)
  ) {
    return invalid('v59 shadow chart asset pngHash does not match decoded PNG bytes')
  }
  return Result.succeed({ pngHash, assetKey: `${V59_XENON_CHART_ASSET_PREFIX}${pngHash}` })
}

export const buildV59ShadowQuestions = (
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

export const lintV59ShadowContextRequest = (request: unknown): readonly SingleStageJaggednessLintIssue[] => {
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
    issues.push({ code: 'assets', path: '$.assets', detail: 'v59 shadow requires exactly 1 referenced PNG asset' })
  } else {
    const assetEntries = Object.entries(assets)
    if (assetEntries.length !== 1) {
      issues.push({ code: 'assets', path: '$.assets', detail: 'v59 shadow requires exactly 1 referenced PNG asset' })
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
      boxForbiddenDetail: 'v59 shadow forbids Box questions',
      choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
    },
    issues,
  )

  return issues
}

export interface PreparedV59ShadowContextRequest {
  readonly request: V59ShadowContextRequest
  readonly requestHash: string
  readonly canonicalHash: string
  readonly policyHash: string
  readonly wireBody: string
  readonly wireOrderHash: string
  readonly questionCount: number
  readonly assetKey: string
  readonly pngHash: string
}

const finalizeShadowRequest = (
  rawRequest: unknown,
  assetKey: string,
  pngHash: string,
): Result.Result<PreparedV59ShadowContextRequest, JevContractError> =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(
      V59ShadowContextRequestSchema,
      strictParseOptions,
    )(rawRequest).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'v59 shadow context request violates schema', cause }),
      ),
    )

    const issues = lintV59ShadowContextRequest(decoded)
    if (issues.length > 0) {
      return yield* invalid(
        `v59 shadow context request failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
      )
    }

    const prepared = yield* prepareJevRequest(decoded)
    const wireBody = JSON.stringify(decoded)
    const wireOrderHash = yield* canonicalHashV1Result({ wireBody }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v59 shadow wire payload', cause })),
    )

    return {
      request: decoded,
      requestHash: prepared.requestHash,
      canonicalHash: prepared.requestHash,
      policyHash: v59ShadowContextPolicyHash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
      assetKey,
      pngHash,
    }
  })

export const buildV59ShadowCandidateState = (input: {
  readonly features: XenonFeatureInputs
  readonly chartAssetKey: string
  readonly tapeContinuity: V59ShadowTapeContinuity
  readonly sessionContext?: V59ShadowSessionContext
}): Result.Result<V59ShadowCandidateState, JevContractError> =>
  Result.gen(function* () {
    const { features, chartAssetKey, tapeContinuity, sessionContext = 'INTRADAY_CONTINUOUS' } = input
    if (!V59_CHART_ASSET_KEY_PATTERN.test(chartAssetKey)) {
      return yield* invalid('v59 shadow chart asset key must match bayn_chart_image_<sha256>')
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
      return yield* invalid('v59 shadow feature inputs must be finite and within domain bounds')
    }
    const { sleeveFamily, basketRole, sessionWindow } = yield* mapXenonTagToSemantics(features.tag)
    const sectorCluster: XenonSectorCluster = portfolioRiskClusterForSymbol(features.symbol) ?? 'OTHER'
    const candidateState = {
      symbol: features.symbol,
      legend: V59_SHADOW_CHART_LEGEND,
      chart: chartAssetKey,
      candidate: {
        direction: features.side,
        sectorCluster,
        sleeveFamily,
        basketRole,
        sessionWindow,
        signalStrengthBucket: bucketXenonSignalStrength(sleeveFamily, features.rawSignalValue),
        volatilityRegime: bucketXenonVolatilityRegime(features.atr10Bps, features.volScale),
        liquidityTier: bucketShadowLiquidityTier(features.symbol),
        spreadCondition: bucketXenonSpreadCondition(features.spreadBps, features.wideRecovered),
        stopWidthBucket: bucketXenonStopWidth(features.stopBps),
        stopToVolatility: bucketStopToVolatility(features.stopBps, features.atr10Bps),
        tapeContinuity,
        sessionContext,
      },
    }
    return yield* Schema.decodeUnknownResult(
      V59ShadowCandidateStateSchema,
      strictParseOptions,
    )(candidateState).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'v59 shadow candidate state violates schema', cause }),
      ),
    )
  })

export const buildV59ShadowContextRequest = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly tapeContinuity: V59ShadowTapeContinuity
  readonly sessionContext?: V59ShadowSessionContext
  readonly reverseChoiceOptions?: boolean
}): Result.Result<PreparedV59ShadowContextRequest, JevContractError> =>
  Result.gen(function* () {
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildV59ShadowCandidateState({
      features: input.features,
      chartAssetKey: assetKey,
      tapeContinuity: input.tapeContinuity,
      sessionContext: input.sessionContext ?? 'INTRADAY_CONTINUOUS',
    })
    const { sleeveFamily, basketRole } = yield* mapXenonTagToSemantics(input.features.tag)
    const questions = buildV59ShadowQuestions(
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
    return yield* finalizeShadowRequest(rawRequest, assetKey, pngHash)
  })

export const reverseV59ShadowChoiceOptions = (
  request: V59ShadowContextRequest,
): Result.Result<PreparedV59ShadowContextRequest, JevContractError> => {
  const assetKey = request.state.chart
  const pngHash = assetKey.slice(V59_XENON_CHART_ASSET_PREFIX.length)
  return finalizeShadowRequest(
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

export const evaluateV59ShadowChoiceOrderInvariance = (
  request: V59ShadowContextRequest,
  forwardResponse: SingleStageJevResponse,
  reversedResponse: SingleStageJevResponse,
  maxAllowedDrift: number = v59XenonJevPolicy.choiceOrderDriftMaxAllowed,
): Result.Result<SingleStageChoiceOrderInvarianceReport, JevContractError> =>
  evaluateSingleStageAllChoiceOrderInvariance(request, forwardResponse, reversedResponse, maxAllowedDrift, {
    roundDriftToMicros: true,
    tolerance: 1e-12,
  })

export const decodeV59ShadowResponse = (
  request: V59ShadowContextRequest,
  input: unknown,
): Result.Result<SingleStageJevResponse, JevContractError> => decodeSingleStageJevResponse(request, input, 'v59 shadow')

export interface V59ShadowContextDiagnostics {
  readonly symbol: string
  readonly side: XenonDirection
  readonly tag: XenonFeatureInputs['tag']
  readonly actualStopBps: number
  readonly shadowReferencePrice: number
  readonly shadowExcursionBps: number
  readonly controlCandleHeightPx: number
  readonly shadowCandleHeightPx: number
  readonly controlCorridorOverlap: number
  readonly shadowCorridorOverlap: number
  readonly expectedVisibleBars: number
  readonly missingVisibleBars: number
  readonly expectedLookbackBars: number
  readonly missingLookbackBars: number
  readonly lookbackStartIndex: number
  readonly legacyLookbackStartIndex: number
  readonly lookbackStartIndexShift: number
  readonly controlLiquidityTier: XenonLiquidityTier
  readonly shadowLiquidityTier: XenonLiquidityTier
  readonly stopToVolatility: V59ShadowStopToVolatilityBucket
  readonly tapeContinuity: V59ShadowTapeContinuity
  readonly sessionContext: V59ShadowSessionContext
  readonly controlRequestHash: string
  readonly shadowRequestHash: string
  readonly shadowPolicyHash: string
}

export interface V59ShadowCandidatePair {
  readonly control: {
    readonly request: V59XenonJevRequest
    readonly requestHash: string
    readonly chartHash: string
    readonly policyHash: string
    readonly projection: AnnotatedChartProjection
  }
  readonly candidate: PreparedV59ShadowContextRequest & {
    readonly projection: AnnotatedChartProjection
    readonly visibleWindow: WallClockVisibleWindow
  }
  readonly diagnostics: V59ShadowContextDiagnostics
}

/**
 * Builds a side-by-side shadow-only pair comparing untouched production v59 (`control`) against
 * the wall-clock, volatility-calibrated, role-aware `v59-shadow-context` (`candidate`).
 * Never modifies runtime protocol, production hashes, or existing request payloads.
 */
export const buildV59ShadowCandidatePair = (
  observation: OwnedJevObservation['verified'],
  ctx: XenonCandidateFeatureContext,
): Result.Result<V59ShadowCandidatePair, JevContractError> =>
  Result.gen(function* () {
    if (!usesXenonJevSystemOneFilter(observation.protocol) || observation.portfolio.purpose !== JevPurpose.Entry) {
      return yield* invalid('v59 shadow candidate pair requires bayn.jev.protocol.v59 Entry observation')
    }
    const controlMaterial = yield* xenonV59RequestFromObservation(observation, ctx).pipe(
      Result.mapError((cause) =>
        cause._tag === 'JevContractError'
          ? cause
          : new JevContractError({ message: `Failed to reproduce v59 control for ${ctx.order.symbol}`, cause }),
      ),
    )
    const controlBuilt = yield* buildV59XenonJevRequestFromEntryInput(controlMaterial.input)

    const calendar = observation.snapshot.manifest.calendar
    if (isContinuousMarket(calendar)) {
      return yield* invalid('v59 shadow candidate pair requires a regular equity session calendar')
    }
    const regularSession = regularEquitySessions(calendar).find(
      (entry) => entry.date === observation.snapshot.manifest.sessionDate,
    )
    if (regularSession === undefined) {
      return yield* invalid('v59 shadow candidate pair requires a regular equity session definition')
    }
    const openMs = Date.parse(regularSession.openAt)
    const barsByMinute = new Map<number, ShadowOhlcvBar>()
    for (const bar of observation.snapshot.bars) {
      if (bar.symbol !== ctx.order.symbol || !bar.final) continue
      const minuteIndex = (Date.parse(bar.eventAt) - openMs) / 60_000
      if (!Number.isInteger(minuteIndex) || minuteIndex < 0 || minuteIndex > ctx.signalMinute) continue
      barsByMinute.set(minuteIndex, {
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      })
    }

    const completedMinute = (Date.parse(observation.snapshot.manifest.rangeEndAt) - openMs) / 60_000 - 1
    const origin = barsByMinute.get(ctx.originatingMinute)
    if (
      ctx.signalMinute !== completedMinute ||
      origin === undefined ||
      usdToMicros(origin.close) !== ctx.originatingBarCloseMicros
    ) {
      return yield* invalid('v59 shadow context does not match the observed minute and originating price')
    }
    const visibleWindow = yield* buildWallClockVisibleWindow({
      barsByMinute,
      signalMinute: ctx.signalMinute,
      signalLookbackStartMinute: ctx.signalLookbackStartMinute,
    })

    const controlContext = controlBuilt.context
    const history = controlContext.openingHistory
    if ((usesXenonVetoes(observation.protocol) && controlContext.originatingMinute === 1) !== (history !== undefined)) {
      return yield* invalid('Xenon opening history does not match the entry policy')
    }

    const maxCurrentMinuteBeforeEnd = visibleWindow.visibleBars[0]!.minuteBeforeWindowEnd
    const prior: VisualBar[] =
      history?.map(([minutes, open, high, low, close, volume]) => ({
        minuteBeforeWindowEnd: maxCurrentMinuteBeforeEnd + minutes + 1,
        open,
        high,
        low,
        close,
        volume,
      })) ?? []
    const lastClose = prior.at(-1)?.close
    if (
      lastClose !== undefined &&
      (visibleWindow.calendarWindowStartMinute !== 0 ||
        controlContext.signalMinute > 3 ||
        Math.abs(visibleWindow.visibleBars[0]!.open - lastClose) >= maximumUnverifiedGap * lastClose)
    ) {
      return yield* invalid('Discontinuous Xenon opening chart')
    }

    const referencePrice = Number(controlContext.entryPriceMicros) / 1_000_000
    const controlStopPrice = Number(controlContext.stopPriceMicros) / 1_000_000
    const controlFavorablePrice = computeXenonBoundedExcursionPrice(
      referencePrice,
      controlContext.side,
      controlContext.stopBps,
    )
    const controlPriorBars: VisualBar[] =
      history?.map(([minutes, open, high, low, close, volume]) => ({
        minuteBeforeWindowEnd: controlMaterial.input.chartSource.bars.length + minutes + 1,
        open,
        high,
        low,
        close,
        volume,
      })) ?? []
    const controlBarsForProjection = [...controlPriorBars, ...controlMaterial.input.chartSource.bars]
    const controlWindowStartMinute = controlContext.signalMinute - controlMaterial.input.chartSource.bars.length + 1
    const controlProjection = computeAnnotatedChartProjection(controlBarsForProjection, {
      referencePrice,
      ...(controlPriorBars.length === 0
        ? { vwapSeries: controlContext.visibleSessionVwap }
        : { sessionStartIndex: controlPriorBars.length }),
      direction: controlContext.side,
      stopPrice: controlStopPrice,
      stopBps: controlContext.stopBps,
      lookbackStartIndex: controlPriorBars.length + (controlContext.lookbackStartMinute - controlWindowStartMinute),
      lookbackEndIndex: controlPriorBars.length + (controlContext.lookbackEndMinute - controlWindowStartMinute),
      favorableExcursionPrice: controlFavorablePrice,
    })

    const features = controlContext.featureInputs
    const shadowExcursionBps = yield* computeVolatilityCalibratedExcursionBps(features.atr10Bps, features.stopBps)
    // A grace-minute decision can already be outside the originating candle's entire corridor.
    const shadowReferencePrice = visibleWindow.visibleBars.at(-1)!.close
    const shadowFavorablePrice = computeXenonBoundedExcursionPrice(
      shadowReferencePrice,
      controlContext.side,
      shadowExcursionBps,
      1,
    )
    const shadowAdversePrice = computeXenonBoundedExcursionPrice(
      shadowReferencePrice,
      controlContext.side === 'LONG' ? 'SHORT' : 'LONG',
      shadowExcursionBps,
      1,
    )
    const shadowBars = [...prior, ...visibleWindow.visibleBars]
    const rendered = yield* renderXenonCandidateChart(shadowBars, {
      referencePrice: shadowReferencePrice,
      ...(prior.length === 0 ? { vwapSeries: visibleWindow.visibleSessionVwap } : { sessionStartIndex: prior.length }),
      direction: controlContext.side,
      stopPrice: shadowAdversePrice,
      stopBps: shadowExcursionBps,
      lookbackStartIndex: prior.length + visibleWindow.lookbackStartIndex,
      lookbackEndIndex: prior.length + visibleWindow.lookbackEndIndex,
      favorableExcursionPrice: shadowFavorablePrice,
    })

    const sessionContext: V59ShadowSessionContext =
      prior.length > 0 ? 'OPENING_WITH_PRIOR_CLOSE' : 'INTRADAY_CONTINUOUS'
    const prepared = yield* buildV59ShadowContextRequest({
      features,
      pngBase64: rendered.dataBase64,
      pngHash: rendered.pngHash,
      tapeContinuity: visibleWindow.tapeContinuity,
      sessionContext,
    })

    const controlState = controlBuilt.jevRequest.state as {
      readonly candidate: { readonly liquidityTier: XenonLiquidityTier }
    }
    const diagnostics: V59ShadowContextDiagnostics = {
      symbol: features.symbol,
      side: features.side,
      tag: features.tag,
      actualStopBps: controlContext.stopBps,
      shadowReferencePrice,
      shadowExcursionBps,
      controlCandleHeightPx: computeCandleHeightPx(controlProjection),
      shadowCandleHeightPx: computeCandleHeightPx(rendered.projection),
      controlCorridorOverlap: computeCorridorOverlapFraction(
        controlBarsForProjection,
        referencePrice,
        controlFavorablePrice,
        controlContext.side,
      ),
      shadowCorridorOverlap: computeCorridorOverlapFraction(
        shadowBars,
        shadowReferencePrice,
        shadowFavorablePrice,
        controlContext.side,
      ),
      expectedVisibleBars: visibleWindow.expectedVisibleBars,
      missingVisibleBars: visibleWindow.missingVisibleBars,
      expectedLookbackBars: visibleWindow.expectedLookbackBars,
      missingLookbackBars: visibleWindow.missingLookbackBars,
      lookbackStartIndex: visibleWindow.lookbackStartIndex,
      legacyLookbackStartIndex: visibleWindow.legacyLookbackStartIndex,
      lookbackStartIndexShift: visibleWindow.lookbackStartIndexShift,
      controlLiquidityTier: controlState.candidate.liquidityTier,
      shadowLiquidityTier: prepared.request.state.candidate.liquidityTier,
      stopToVolatility: prepared.request.state.candidate.stopToVolatility,
      tapeContinuity: visibleWindow.tapeContinuity,
      sessionContext,
      controlRequestHash: controlBuilt.jevRequestHash,
      shadowRequestHash: prepared.requestHash,
      shadowPolicyHash: prepared.policyHash,
    }

    return {
      control: {
        request: controlBuilt.jevRequest as V59XenonJevRequest,
        requestHash: controlBuilt.jevRequestHash,
        chartHash: controlBuilt.chartHash,
        policyHash: controlBuilt.policyHash,
        projection: controlProjection,
      },
      candidate: {
        ...prepared,
        projection: rendered.projection,
        visibleWindow,
      },
      diagnostics,
    }
  })

export { V59_XENON_JEV_MODEL, V59_XENON_QUESTION_NAMES }
