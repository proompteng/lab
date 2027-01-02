import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../../hash'
import { freezeEvidence } from '../../../immutable-evidence'
import { strictParseOptions } from '../../../schemas'
import { parseUtcMillis } from '../../../time'
import {
  XENON_CHART_MAX_STOP_BPS,
  XENON_CHART_MIN_STOP_BPS,
  computeXenonBoundedExcursionPrice,
  renderXenonCandidateChart,
  type AnnotatedChartProjection,
} from '../../annotated-chart-renderer'
import type { VisualBar } from '../../chart-evidence'
import {
  JevContractError,
  isVerifiedJevResponse,
  jevModel,
  prepareJevRequest,
  type JevRequest,
  type JevResponse,
} from '../../contract'
import {
  JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN,
  JEV_EXIT_ADVICE_CHART_ASSET_PREFIX,
  JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
} from '../../exit-advice-policy'
import {
  SINGLE_STAGE_MAX_STATE_BYTES,
  SingleStageChartLegendSchema,
  checkSingleStageStateValue,
  decodeSingleStageJevResponse,
  lintSingleStageQuestions,
  roundUnitToMicros,
  shrinkScoreToMicros,
  type SingleStageChartLegend,
  type SingleStageJaggednessLintIssue,
  type SingleStageJevResponse,
  type SingleStageQuestion,
} from '../../single-stage-kernel'
import type { JevRule, ReviewedQuestions, VerifiedAnswer } from '../types'
import type {
  OpeningRangeBreakoutParameters,
  OpeningRangeEntryFacts,
  OpeningRangeManagementFacts,
  OpeningRangeOrderFlowEvidence,
  OpeningRangeRvolEvidence,
  OpeningRangeVwapEvidence,
} from './breakout'

export const ORB_ENTRY_QUESTION_NAMES = Object.freeze({
  evidenceIdentifiable: 'orb_evidence_identifiable',
  breakoutStructure: 'orb_breakout_structure',
  directionalConviction: 'orb_directional_conviction',
  falseBreakoutRisk: 'orb_false_breakout_risk',
} as const)

export const ORB_ENTRY_CHOICE_COMPANION_NOULS: Readonly<Record<string, string>> = Object.freeze({
  [ORB_ENTRY_QUESTION_NAMES.breakoutStructure]: ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable,
})

export const ORB_EXIT_QUESTION_NAMES = Object.freeze({
  evidenceIdentifiable: 'orb_exit_evidence_identifiable',
  reentryPosture: 'orb_reentry_posture',
  rangeFailureConfirmed: 'orb_range_failure_confirmed',
} as const)

export const ORB_EXIT_CHOICE_COMPANION_NOULS: Readonly<Record<string, string>> = Object.freeze({
  [ORB_EXIT_QUESTION_NAMES.reentryPosture]: ORB_EXIT_QUESTION_NAMES.evidenceIdentifiable,
})

export type OpeningRangeJevState = Readonly<Record<string, unknown>>

export interface BuiltOpeningRangeJevRequest {
  readonly state: OpeningRangeJevState
  readonly request: JevRequest
  readonly requestHash: string
  readonly body: string
}

export type OpeningRangeEntryJudgment =
  | {
      readonly decision: 'APPROVE'
      readonly reason: 'JEV_APPROVED'
      readonly identifiableMicros: string
      readonly convictionMicros: string
      readonly structureProbMicros: string
      readonly falseBreakoutMicros: string
      readonly requestHash: string
      readonly responseHash: string
    }
  | {
      readonly decision: 'ABSTAIN'
      readonly reason:
        | 'JEV_LOW_IDENTIFIABILITY'
        | 'JEV_UNFAVORABLE_STRUCTURE'
        | 'JEV_LOW_CONVICTION'
        | 'JEV_FALSE_BREAKOUT_RISK'
        | 'UNVERIFIED_ANSWER'
        | 'REQUEST_HASH_MISMATCH'
        | 'INVALID_RESPONSE'
      readonly detail: string
      readonly requestHash: string
      readonly responseHash: string
    }

export type OpeningRangeExitJudgment =
  | {
      readonly decision: 'EXIT'
      readonly reason: 'JEV_RANGE_FAILURE_EXIT'
      readonly identifiableMicros: string
      readonly failureConfirmedMicros: string
      readonly failedBreakoutProbMicros: string
      readonly requestHash: string
      readonly responseHash: string
    }
  | {
      readonly decision: 'HOLD'
      readonly reason:
        | 'JEV_LOW_IDENTIFIABILITY_HOLD'
        | 'JEV_RETEST_HOLD'
        | 'JEV_LOW_FAILURE_CONVICTION_HOLD'
        | 'UNVERIFIED_ANSWER'
        | 'REQUEST_HASH_MISMATCH'
        | 'INVALID_RESPONSE'
      readonly detail: string
      readonly requestHash: string
      readonly responseHash: string
    }

const MINUTE_MS = 60_000
const POSITIVE_DECIMAL_PATTERN = /^[1-9][0-9]*$/
const decodeChartLegend = Schema.decodeUnknownResult(SingleStageChartLegendSchema, strictParseOptions)

const assertLintClean = (
  label: string,
  questions: Readonly<Record<string, SingleStageQuestion>>,
  choiceCompanionNouls: Readonly<Record<string, string>>,
): Readonly<Record<string, SingleStageQuestion>> => {
  const issues: SingleStageJaggednessLintIssue[] = []
  lintSingleStageQuestions(
    questions,
    { maxQuestions: 16, boxForbiddenDetail: `${label} forbids Box questions`, choiceCompanionNouls },
    issues,
  )
  if (issues.length > 0) {
    throw new Error(
      `${label} failed jaggedness lint: ${issues.map((issue) => `${issue.code}@${issue.path}: ${issue.detail}`).join(', ')}`,
    )
  }
  return freezeEvidence(questions)
}

export const OPENING_RANGE_ENTRY_QUESTIONS = assertLintClean(
  'opening-range-breakout entry questions',
  {
    [ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable]: {
      type: 'noul',
      instructions: {
        question: 'Is the opening range breakout evidence identifiable from the supplied chart with market context?',
        inspect: ['chart', 'opening_range', 'vwap', 'order_flow'],
        focus:
          'Check chart readability, opening range posture, VWAP posture, quote depth availability, candle close location proxy.',
      },
      criteria: {
        true: 'Chart candles, opening range posture, VWAP posture, observed quote depth, and candle close location proxy give coherent breakout evidence even when trade side flow is unavailable',
        false:
          'Breakout evidence appears unreadable, missing, or contradictory across chart, quote depth, and candle close cues',
      },
    },
    [ORB_ENTRY_QUESTION_NAMES.breakoutStructure]: {
      type: 'choice',
      instructions: {
        question: 'Which structural class best fits this opening range breakout?',
        inspect: ['chart', 'opening_range', 'vwap', 'rvol'],
        focus: 'Classify breakout structure using chart candles, range geometry, VWAP posture, relative volume.',
      },
      criteria: {
        clean_expansion: {
          what: 'Strong directional candle expansion on favorable VWAP posture backed by elevated relative volume with tight spread',
          not_for: 'Thin volume drift or stretched whipsaw move stalling away from VWAP',
          examples: ['Elevated relative volume paired with favorable VWAP posture and clean breakout candles'],
        },
        orderly_followthrough: {
          what: 'Steady breakout progress respecting favorable VWAP posture on normal participation',
          not_for: 'Explosive climactic spike or erratic rejection pattern',
          examples: ['Normal relative volume with measured breakout candles holding outside the range'],
        },
        choppy_rejection: {
          what: 'Weak followthrough showing thin participation with opposing wicks or wide spread friction',
          not_for: 'Firm institutional expansion holding cleanly outside the range',
          examples: ['Light relative volume with wide spread and opposing wick rejection near the range edge'],
        },
        exhausted_extension: {
          what: 'Stretched extension far outside the opening range risking sharp snapback',
          not_for: 'Fresh controlled breakout near the opening range boundary',
          examples: ['Overextended breakout candle on wide spread during repeat session entry'],
        },
      },
    },
    [ORB_ENTRY_QUESTION_NAMES.directionalConviction]: {
      type: 'score',
      instructions: {
        question: 'What conviction level does this opening range breakout merit?',
        inspect: ['chart', 'vwap', 'order_flow', 'rvol'],
        focus:
          'Grade conviction from chart momentum, VWAP alignment, observed quote depth, candle close location proxy, relative volume while treating unavailable trade side flow as absent.',
      },
      criteria: [
        {
          what: 'Very weak conviction with adverse VWAP posture, adverse quote depth, weak candle close location proxy, and severe friction',
          examples: [
            'Dry volume with wide spread, adverse quote depth, adverse candle close location proxy, and stretched rejection',
          ],
        },
        {
          what: 'Weak conviction with limited participation support, mixed candle close location proxy, and absent trade side flow',
          examples: [
            'Light relative volume with balanced quote depth and balanced candle close location proxy during midday drift',
          ],
        },
        {
          what: 'Neutral conviction lacking decisive volume, observed quote depth, or candle close location confirmation',
          examples: ['Normal relative volume with flat VWAP posture, unavailable trade side flow, and moderate spread'],
        },
        {
          what: 'Firm conviction backed by favorable VWAP posture, supportive observed quote depth, and favorable candle close location proxy',
          examples: [
            'Normal to elevated relative volume with favorable quote depth and favorable candle close location proxy during opening breakout',
          ],
        },
        {
          what: 'High conviction backed by surging relative volume, favorable VWAP alignment, favorable observed quote depth, and strong candle close location proxy',
          examples: [
            'Surging relative volume with favorable heavy quote depth, strong favorable candle close location proxy, tight spread, and clean chart expansion',
          ],
        },
      ],
    },
    [ORB_ENTRY_QUESTION_NAMES.falseBreakoutRisk]: {
      type: 'noul',
      instructions: {
        question: 'Does this opening range breakout carry elevated false breakout risk?',
        inspect: ['chart', 'opening_range', 'order_flow', 'rvol'],
        focus:
          'Flag trap risk using chart wicks, range stretch, adverse quote depth, adverse candle close location proxy, weak relative volume.',
      },
      criteria: {
        true: 'Weak relative volume, adverse quote depth, adverse candle close location proxy, or stretched rejection wicks indicate trap risk',
        false:
          'Firm relative volume with supportive observed quote depth, strong candle close location proxy, and tight spread supports genuine continuation',
      },
    },
  },
  ORB_ENTRY_CHOICE_COMPANION_NOULS,
)

export const OPENING_RANGE_EXIT_QUESTIONS = assertLintClean(
  'opening-range-breakout exit questions',
  {
    [ORB_EXIT_QUESTION_NAMES.evidenceIdentifiable]: {
      type: 'noul',
      instructions: {
        question: 'Is the range reentry evidence identifiable from the supplied chart with market state?',
        inspect: ['chart', 'opening_range', 'order_flow', 'position'],
        focus:
          'Check chart readability, opening range posture, observed quote depth availability, candle close location proxy, quote spread.',
      },
      criteria: {
        true: 'Chart, reentry posture, observed quote depth, and candle close location proxy show clear structural evidence inside the frozen range even when trade side flow is unavailable',
        false: 'Reentry posture lacks coherent signal due to unreadable data or wide quote friction',
      },
    },
    [ORB_EXIT_QUESTION_NAMES.reentryPosture]: {
      type: 'choice',
      instructions: {
        question: 'Which reentry class best fits this return into the frozen range?',
        inspect: ['chart', 'opening_range', 'vwap', 'rvol'],
        focus:
          'Distinguish genuine failure from a shallow retest using chart candles, range depth, VWAP posture, relative volume.',
      },
      criteria: {
        failed_breakout: {
          what: 'Deep move back into the range or through the opposite boundary with adverse VWAP posture',
          not_for: 'Brief shallow probe near the breakout boundary on light volume',
          examples: ['Deep opposite half penetration on elevated relative volume with adverse VWAP posture'],
        },
        shallow_retest: {
          what: 'Modest pullback near the breakout edge while preserving flat or favorable posture',
          not_for: 'Decisive breakdown deep into the opposite half on surging volume',
          examples: ['Shallow edge return on light volume during early hold stage with tight spread'],
        },
        stalled_inside_band: {
          what: 'Mid band stagnation losing momentum with flat VWAP posture and fading participation',
          not_for: 'Immediate shallow retest holding the breakout boundary',
          examples: ['Mid band return on dry volume during late hold stage with flat posture'],
        },
      },
    },
    [ORB_EXIT_QUESTION_NAMES.rangeFailureConfirmed]: {
      type: 'noul',
      instructions: {
        question: 'Does the return into the frozen range confirm a failed breakout thesis?',
        inspect: ['opening_range', 'position', 'vwap', 'order_flow'],
        focus:
          'Assess thesis failure from range penetration, position posture, adverse VWAP alignment, adverse quote depth, adverse candle close location proxy.',
      },
      criteria: {
        true: 'Deep penetration inside the frozen range with adverse VWAP posture, adverse observed quote depth, and adverse candle close location proxy confirms failure',
        false:
          'Shallow boundary retest with supportive or balanced observed quote depth and resilient candle close location proxy keeps the breakout thesis alive',
      },
    },
  },
  ORB_EXIT_CHOICE_COMPANION_NOULS,
)

const ENTRY_REVIEWED_QUESTIONS: ReviewedQuestions = freezeEvidence({
  questionSetId: 'bayn.orb-entry-questions.v2',
  questionNames: Object.values(ORB_ENTRY_QUESTION_NAMES),
})

const EXIT_REVIEWED_QUESTIONS: ReviewedQuestions = freezeEvidence({
  questionSetId: 'bayn.orb-exit-questions.v2',
  questionNames: Object.values(ORB_EXIT_QUESTION_NAMES),
})

const sanitizeSymbol = (symbol: string): string => symbol.replaceAll(/[^A-Za-z_]/g, '').toLowerCase() || 'equity'

const classifyRangeWidthBand = (rangeWidthBps: number | undefined): string => {
  if (rangeWidthBps === undefined || !Number.isFinite(rangeWidthBps) || rangeWidthBps <= 0) return 'UNAVAILABLE'
  if (rangeWidthBps < 20) return 'very_narrow'
  if (rangeWidthBps < 40) return 'narrow'
  if (rangeWidthBps <= 100) return 'normal'
  if (rangeWidthBps <= 180) return 'wide'
  return 'very_wide'
}

const classifyBreakoutDistanceBand = (extensionBps: number): string => {
  if (!Number.isFinite(extensionBps) || extensionBps < 0) return 'UNAVAILABLE'
  if (extensionBps < 5) return 'at_edge'
  if (extensionBps < 15) return 'tight_breakout'
  if (extensionBps <= 35) return 'measured_breakout'
  if (extensionBps <= 70) return 'extended_breakout'
  return 'overextended_breakout'
}

const classifyPenetrationBand = (penetrationBps: number | undefined): string => {
  if (penetrationBps === undefined || !Number.isFinite(penetrationBps) || penetrationBps < 0) return 'UNAVAILABLE'
  if (penetrationBps < 10) return 'shallow_reentry'
  if (penetrationBps < 30) return 'moderate_reentry'
  if (penetrationBps < 60) return 'deep_reentry'
  return 'severe_reentry'
}

const presentVwapBlock = (vwap: OpeningRangeVwapEvidence | undefined) => {
  if (vwap === undefined) {
    return freezeEvidence({
      side: 'UNAVAILABLE' as const,
      posture: 'UNAVAILABLE' as const,
      distance_band: 'UNAVAILABLE' as const,
    })
  }
  const side = vwap.side === 'UNAVAILABLE' ? 'UNAVAILABLE' : vwap.side.toLowerCase()
  const posture =
    vwap.posture === 'UNAVAILABLE'
      ? 'UNAVAILABLE'
      : vwap.posture === 'AT_VWAP'
        ? 'at_vwap'
        : `${vwap.posture.toLowerCase()}_vwap`
  const distanceBand = vwap.distanceBand === 'UNAVAILABLE' ? 'UNAVAILABLE' : vwap.distanceBand.toLowerCase()
  return freezeEvidence({
    side,
    posture,
    distance_band: distanceBand,
  })
}

const presentOrderFlowBlock = (orderFlow: OpeningRangeOrderFlowEvidence | undefined, spreadConditionToken: string) => {
  if (orderFlow === undefined) {
    return freezeEvidence({
      availability: 'UNAVAILABLE' as const,
      trade_side_imbalance: 'UNAVAILABLE' as const,
      candle_close_location_proxy: 'UNAVAILABLE' as const,
      recent_bar_path: 'UNAVAILABLE' as const,
      quote_depth_availability: 'UNAVAILABLE' as const,
      quote_depth_balance: 'UNAVAILABLE' as const,
      spread_condition: spreadConditionToken,
    })
  }
  return freezeEvidence({
    availability: 'UNAVAILABLE' as const,
    trade_side_imbalance: 'UNAVAILABLE' as const,
    candle_close_location_proxy:
      orderFlow.candleCloseLocationPosture === 'UNAVAILABLE'
        ? 'UNAVAILABLE'
        : orderFlow.candleCloseLocationPosture.toLowerCase(),
    recent_bar_path: orderFlow.recentBarPath === 'UNAVAILABLE' ? 'UNAVAILABLE' : orderFlow.recentBarPath.toLowerCase(),
    quote_depth_availability: orderFlow.quoteDepthAvailability === 'AVAILABLE' ? 'available' : 'UNAVAILABLE',
    quote_depth_balance:
      orderFlow.quoteDepthBalance === 'UNAVAILABLE' ? 'UNAVAILABLE' : orderFlow.quoteDepthBalance.toLowerCase(),
    spread_condition: spreadConditionToken,
  })
}

const presentRvolBlock = (
  rvol: OpeningRangeRvolEvidence | undefined,
  fallbackBucket?: OpeningRangeEntryFacts['volumeRatioBucket'],
) => {
  const tier = rvol === undefined || rvol.rvolTier === 'UNAVAILABLE' ? 'UNAVAILABLE' : rvol.rvolTier.toLowerCase()
  const bucketSource =
    rvol !== undefined ? (rvol.rvolTier === 'UNAVAILABLE' ? undefined : rvol.volumeRatioBucket) : fallbackBucket
  const volumeBucket =
    bucketSource === undefined
      ? 'UNAVAILABLE'
      : bucketSource === 'LOW'
        ? 'low_volume'
        : bucketSource === 'ELEVATED'
          ? 'elevated_volume'
          : 'normal_volume'
  return freezeEvidence({
    tier,
    volume_bucket: volumeBucket,
  })
}

interface RenderedOrbChartAsset {
  readonly assetKey: string
  readonly dataBase64: string
  readonly legend: SingleStageChartLegend
}

const resolveLookbackBandIndices = (
  bars: readonly VisualBar[],
  windowEndAt: string,
  rangeStartAt: string,
  rangeEndAt: string,
): { readonly startIndex: number; readonly endIndex: number; readonly highlightsOpeningRange: boolean } => {
  const windowEndMs = parseUtcMillis(windowEndAt)
  const rangeStartMs = parseUtcMillis(rangeStartAt)
  const rangeEndMs = parseUtcMillis(rangeEndAt)
  if (
    windowEndMs !== undefined &&
    rangeStartMs !== undefined &&
    rangeEndMs !== undefined &&
    rangeEndMs > rangeStartMs
  ) {
    const firstOrOffset = Math.round((windowEndMs - rangeStartMs) / MINUTE_MS)
    const lastOrOffset = Math.round((windowEndMs - (rangeEndMs - MINUTE_MS)) / MINUTE_MS)
    let startIndex = -1
    let endIndex = -1
    for (let i = 0; i < bars.length; i += 1) {
      const offset = bars[i]!.minuteBeforeWindowEnd
      if (offset <= firstOrOffset && offset >= lastOrOffset) {
        if (startIndex === -1) startIndex = i
        endIndex = i
      }
    }
    if (startIndex !== -1 && endIndex !== -1) {
      return { startIndex, endIndex, highlightsOpeningRange: true }
    }
  }
  const fallbackStart = Math.max(0, bars.length - 2)
  return { startIndex: fallbackStart, endIndex: bars.length - 1, highlightsOpeningRange: false }
}

const buildOrbChartLegend = (
  purpose: 'ENTRY' | 'MANAGE',
  projection: AnnotatedChartProjection,
  highlightsOpeningRange: boolean,
): SingleStageChartLegend => {
  const refLabel = purpose === 'ENTRY' ? 'proposed entry reference price' : 'entry fill basis reference price'
  const arrowLabel =
    purpose === 'ENTRY'
      ? 'right margin arrow showing breakout direction'
      : 'right margin arrow showing held breakout direction'
  const bandLabel = highlightsOpeningRange
    ? 'frozen opening range candle span'
    : purpose === 'ENTRY'
      ? 'recent breakout confirmation candle span'
      : 'latest checkpoint lookback candle span'
  if (projection.bracketPanel === undefined) {
    return freezeEvidence({
      blue_dashed_line: refLabel,
      amber_solid_line: 'intraday session VWAP curve',
      crimson_dashed_line: 'exact protective stop invalidation level',
      emerald_dashed_line: 'bounded favorable excursion reference level',
      blue_shaded_band: bandLabel,
      directional_arrow: arrowLabel,
    })
  }
  return freezeEvidence({
    price_scale_layout:
      'split vertical scale: left candle pane zooms into recent prices, right inset uses a separate wider full-bracket scale; vertical positions are not shared across the split',
    right_bracket_inset:
      'compressed full-bracket inset: diagonal callout lines and gray shaded box map the entire left pane onto the dark candle range bar, showing true proportional stop and excursion corridor distance',
    blue_dashed_line: `${refLabel} (in both left candle pane and right bracket inset)`,
    amber_solid_line: 'intraday session VWAP curve (left candle pane scale)',
    crimson_dashed_line:
      projection.stopPriceY !== null
        ? 'exact protective stop invalidation level (in both left candle pane and right bracket inset)'
        : 'exact protective stop invalidation level (off-scale beyond left candle pane; shown only in right bracket inset)',
    emerald_dashed_line:
      projection.targetPriceY !== null
        ? 'bounded favorable excursion reference level (in both left candle pane and right bracket inset)'
        : 'bounded favorable excursion reference level (off-scale beyond left candle pane; shown only in right bracket inset)',
    blue_shaded_band: `${bandLabel} (left candle pane)`,
    directional_arrow: `${arrowLabel} (right bracket inset scale)`,
  })
}

const renderOrbChartFromWindow = (input: {
  readonly purpose: 'ENTRY' | 'MANAGE'
  readonly bars: readonly VisualBar[] | undefined
  readonly vwapSeries: readonly number[] | undefined
  readonly direction: 'LONG' | 'SHORT'
  readonly referencePrice: number
  readonly stopPrice: number
  readonly stopBps: number
  readonly windowEndAt: string
  readonly rangeStartAt: string
  readonly rangeEndAt: string
}): RenderedOrbChartAsset | null => {
  const { bars, vwapSeries } = input
  if (bars === undefined || bars.length === 0) return null
  // Require true volume-weighted session VWAP for every visible bar so the renderer never
  // falls back to an unweighted typical-price curve labeled as intraday session VWAP.
  if (vwapSeries === undefined || vwapSeries.length !== bars.length) return null
  if (vwapSeries.some((price) => !Number.isFinite(price) || price <= 0)) return null
  if (!Number.isFinite(input.referencePrice) || input.referencePrice <= 0) return null
  if (!Number.isFinite(input.stopPrice) || input.stopPrice <= 0) return null
  if (!Number.isFinite(input.stopBps) || input.stopBps <= 0) return null
  const stopOrderValid =
    input.direction === 'LONG' ? input.stopPrice < input.referencePrice : input.stopPrice > input.referencePrice
  if (!stopOrderValid) return null
  const clampedStopBps = Math.max(
    XENON_CHART_MIN_STOP_BPS,
    Math.min(XENON_CHART_MAX_STOP_BPS, Math.round(input.stopBps)),
  )
  const favorableExcursionPrice = computeXenonBoundedExcursionPrice(
    input.referencePrice,
    input.direction,
    clampedStopBps,
    1,
  )
  const { startIndex, endIndex, highlightsOpeningRange } = resolveLookbackBandIndices(
    bars,
    input.windowEndAt,
    input.rangeStartAt,
    input.rangeEndAt,
  )
  const windowMinutes = Math.min(120, Math.max(bars[0]!.minuteBeforeWindowEnd, bars.length))
  const rendered = renderXenonCandidateChart(bars, {
    referencePrice: input.referencePrice,
    vwapSeries,
    direction: input.direction,
    stopPrice: input.stopPrice,
    stopBps: clampedStopBps,
    lookbackStartIndex: startIndex,
    lookbackEndIndex: endIndex,
    favorableExcursionPrice,
    geometry: 'v60_focused',
    windowMinutes,
    lookbackStartMinuteBeforeWindowEnd: bars[startIndex]!.minuteBeforeWindowEnd,
    lookbackEndMinuteBeforeWindowEnd: bars[endIndex]!.minuteBeforeWindowEnd,
  })
  if (Result.isFailure(rendered)) return null
  const legend = buildOrbChartLegend(input.purpose, rendered.success.projection, highlightsOpeningRange)
  if (Result.isFailure(decodeChartLegend(legend))) return null
  return freezeEvidence({
    assetKey: `${JEV_EXIT_ADVICE_CHART_ASSET_PREFIX}${rendered.success.pngHash}`,
    dataBase64: rendered.success.dataBase64,
    legend,
  })
}

const renderOpeningRangeEntryChart = (facts: OpeningRangeEntryFacts): RenderedOrbChartAsset | null => {
  if (facts.vwapEvidence !== undefined && facts.vwapEvidence.sessionVwap === null) return null
  const referencePrice = Number(facts.bracketMicros.entryLimitPriceMicros) / 1_000_000
  const stopPrice = Number(facts.bracketMicros.stopPriceMicros) / 1_000_000
  return renderOrbChartFromWindow({
    purpose: 'ENTRY',
    bars: facts.chartBars,
    vwapSeries: facts.visibleSessionVwap,
    direction: facts.direction,
    referencePrice,
    stopPrice,
    stopBps: facts.bracketMicros.stopDistanceBps,
    windowEndAt: facts.windowEndAt,
    rangeStartAt: facts.frozenRange.windowStartAt,
    rangeEndAt: facts.frozenRange.windowEndAt,
  })
}

const renderOpeningRangeManagementChart = (facts: OpeningRangeManagementFacts): RenderedOrbChartAsset | null => {
  if (facts.vwapEvidence !== undefined && facts.vwapEvidence.sessionVwap === null) return null
  if (
    facts.fillPriceMicros === undefined ||
    !POSITIVE_DECIMAL_PATTERN.test(facts.fillPriceMicros) ||
    facts.stopPriceMicros === undefined ||
    !POSITIVE_DECIMAL_PATTERN.test(facts.stopPriceMicros)
  ) {
    return null
  }
  const referencePrice = Number(BigInt(facts.fillPriceMicros)) / 1_000_000
  const stopPrice = Number(BigInt(facts.stopPriceMicros)) / 1_000_000
  if (
    !Number.isFinite(referencePrice) ||
    referencePrice <= 0 ||
    !Number.isFinite(stopPrice) ||
    stopPrice <= 0 ||
    (facts.direction === 'LONG' ? stopPrice >= referencePrice : stopPrice <= referencePrice)
  ) {
    return null
  }
  const rawStopBps = (Math.abs(referencePrice - stopPrice) / referencePrice) * 10_000
  if (!Number.isFinite(rawStopBps) || rawStopBps <= 0) return null
  const stopBps = Math.max(XENON_CHART_MIN_STOP_BPS, Math.min(XENON_CHART_MAX_STOP_BPS, Math.round(rawStopBps)))
  return renderOrbChartFromWindow({
    purpose: 'MANAGE',
    bars: facts.chartBars,
    vwapSeries: facts.visibleSessionVwap,
    direction: facts.direction,
    referencePrice,
    stopPrice,
    stopBps,
    windowEndAt: facts.checkpointMinuteEndAt,
    rangeStartAt: facts.frozenRange.windowStartAt,
    rangeEndAt: facts.frozenRange.windowEndAt,
  })
}

interface PresentedOpeningRangeMaterial {
  readonly state: OpeningRangeJevState
  readonly chartAssetKey: string | null
  readonly assets: JevRequest['assets']
}

const presentOpeningRangeEntryMaterial = (facts: OpeningRangeEntryFacts): PresentedOpeningRangeMaterial => {
  const renderedChart = renderOpeningRangeEntryChart(facts)
  const spreadConditionToken =
    facts.spreadBps <= 5 ? 'tight_spread' : facts.spreadBps <= 15 ? 'normal_spread' : 'wide_spread'
  const sessionWindowToken =
    facts.sessionWindowBucket === 'OPENING_BREAKOUT'
      ? 'opening_breakout_window'
      : facts.sessionWindowBucket === 'LATE_SESSION'
        ? 'late_session_window'
        : 'midday_window'
  const state: OpeningRangeJevState = freezeEvidence({
    symbol_token: sanitizeSymbol(facts.symbol),
    direction: facts.direction === 'LONG' ? 'long_breakout' : 'short_breakout',
    chart: renderedChart === null ? ('UNAVAILABLE' as const) : renderedChart.assetKey,
    ...(renderedChart === null ? {} : { legend: renderedChart.legend }),
    opening_range: freezeEvidence({
      range_state: 'frozen_opening_range' as const,
      boundary_side: facts.direction === 'LONG' ? 'above_opening_range_high' : 'below_opening_range_low',
      range_width_band: classifyRangeWidthBand(facts.rangeWidthBps),
      breakout_distance_band: classifyBreakoutDistanceBand(facts.extensionBeyondRangeBps),
      session_window: sessionWindowToken,
      reentry_state: facts.priorClosedRoundTrips > 0 ? 'repeat_session_entry' : 'fresh_session_entry',
    }),
    vwap: presentVwapBlock(facts.vwapEvidence),
    order_flow: presentOrderFlowBlock(facts.orderFlowEvidence, spreadConditionToken),
    rvol: presentRvolBlock(facts.rvolEvidence, facts.volumeRatioBucket),
  })
  const assets: JevRequest['assets'] =
    renderedChart === null
      ? undefined
      : freezeEvidence({
          [renderedChart.assetKey]: {
            type: 'image' as const,
            format: 'png' as const,
            data_base64: renderedChart.dataBase64,
          },
        })
  return {
    state,
    chartAssetKey: renderedChart === null ? null : renderedChart.assetKey,
    assets,
  }
}

const presentOpeningRangeManagementMaterial = (facts: OpeningRangeManagementFacts): PresentedOpeningRangeMaterial => {
  const renderedChart = renderOpeningRangeManagementChart(facts)
  const spreadConditionToken = `${facts.spreadCondition.toLowerCase()}_spread`
  const computedRangeWidthBps =
    facts.rangeWidthBps ??
    (facts.frozenRange.open > 0
      ? Math.round(((facts.frozenRange.high - facts.frozenRange.low) / facts.frozenRange.open) * 10_000 * 100) / 100
      : undefined)
  const computedPenetrationBps =
    facts.reentryPenetrationBps ??
    (facts.direction === 'LONG' && facts.frozenRange.high > 0
      ? Math.round(((facts.frozenRange.high - facts.checkpointClose) / facts.frozenRange.high) * 10_000 * 100) / 100
      : facts.direction === 'SHORT' && facts.frozenRange.low > 0
        ? Math.round(((facts.checkpointClose - facts.frozenRange.low) / facts.frozenRange.low) * 10_000 * 100) / 100
        : undefined)
  const state: OpeningRangeJevState = freezeEvidence({
    schemaVersion: JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
    symbol: facts.symbol,
    task: freezeEvidence({ decisionPurpose: 'MANAGE' as const }),
    symbol_token: sanitizeSymbol(facts.symbol),
    direction: facts.direction === 'LONG' ? 'long_breakout' : 'short_breakout',
    chart: renderedChart === null ? ('UNAVAILABLE' as const) : renderedChart.assetKey,
    ...(renderedChart === null ? {} : { legend: renderedChart.legend }),
    opening_range: freezeEvidence({
      range_state: 'frozen_opening_range' as const,
      range_posture: facts.rangePosture === 'RETURNED_INSIDE_RANGE' ? 'returned_inside_range' : 'broken_through_range',
      depth_bucket: facts.depthInsideRangeBucket.toLowerCase(),
      range_width_band: classifyRangeWidthBand(computedRangeWidthBps),
      penetration_band: classifyPenetrationBand(computedPenetrationBps),
    }),
    position: freezeEvidence({
      unrealized_posture: `${facts.unrealizedPosture.toLowerCase()}_posture`,
      hold_stage: `${facts.holdStage.toLowerCase()}_hold`,
    }),
    vwap: presentVwapBlock(facts.vwapEvidence),
    order_flow: presentOrderFlowBlock(facts.orderFlowEvidence, spreadConditionToken),
    rvol: presentRvolBlock(facts.rvolEvidence),
  })
  const assets: JevRequest['assets'] =
    renderedChart === null
      ? undefined
      : freezeEvidence({
          [renderedChart.assetKey]: {
            type: 'image' as const,
            format: 'png' as const,
            data_base64: renderedChart.dataBase64,
          },
        })
  return {
    state,
    chartAssetKey: renderedChart === null ? null : renderedChart.assetKey,
    assets,
  }
}

export const presentOpeningRangeEntryFacts = (facts: OpeningRangeEntryFacts): OpeningRangeJevState =>
  presentOpeningRangeEntryMaterial(facts).state

export const presentOpeningRangeManagementFacts = (facts: OpeningRangeManagementFacts): OpeningRangeJevState =>
  presentOpeningRangeManagementMaterial(facts).state

const buildOpeningRangeJevRequest = (
  material: PresentedOpeningRangeMaterial,
  questions: Readonly<Record<string, SingleStageQuestion>>,
  label: string,
): Result.Result<BuiltOpeningRangeJevRequest, JevContractError> => {
  const { state, chartAssetKey, assets } = material
  const stateBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
  if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
    return Result.fail(
      new JevContractError({
        message: `${label} state ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
      }),
    )
  }
  const stateIssues: SingleStageJaggednessLintIssue[] = []
  checkSingleStageStateValue(
    state,
    '$.state',
    stateIssues,
    new Set<string>(),
    chartAssetKey === null ? null : { path: '$.state.chart', value: chartAssetKey },
  )
  const noChartValid =
    assets === undefined && chartAssetKey === null && state['chart'] === 'UNAVAILABLE' && !('legend' in state)
  const chartValid =
    assets !== undefined &&
    chartAssetKey !== null &&
    JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(chartAssetKey) &&
    state['chart'] === chartAssetKey &&
    chartAssetKey in assets &&
    'legend' in state
  if (!noChartValid && !chartValid) {
    stateIssues.push({
      code: 'assets',
      path: '$.state.chart',
      detail: `${label} chart/assets/legend binding is inconsistent`,
    })
  }
  if (stateIssues.length > 0) {
    return Result.fail(
      new JevContractError({
        message: `${label} state failed jaggedness lint: ${stateIssues.map((issue) => `${issue.code}@${issue.path}: ${issue.detail}`).join(', ')}`,
      }),
    )
  }
  const prepared = prepareJevRequest({
    model: jevModel,
    state,
    questions,
    ...(assets === undefined ? {} : { assets }),
  })
  if (Result.isFailure(prepared)) return Result.fail(prepared.failure)
  return Result.succeed(
    freezeEvidence({
      state,
      request: prepared.success.request,
      requestHash: prepared.success.requestHash,
      body: prepared.success.body,
    }),
  )
}

type VerifyFailure = {
  readonly reason: 'UNVERIFIED_ANSWER' | 'REQUEST_HASH_MISMATCH' | 'INVALID_RESPONSE'
  readonly detail: string
}

const verifyAndDecode = (
  answer: VerifiedAnswer<JevRequest, unknown>,
  material: PresentedOpeningRangeMaterial,
  questions: Readonly<Record<string, SingleStageQuestion>>,
  label: string,
): Result.Result<
  {
    readonly decoded: SingleStageJevResponse
    readonly requestHash: string
    readonly responseHash: string
  },
  VerifyFailure
> => {
  const expected = buildOpeningRangeJevRequest(material, questions, label)
  if (Result.isFailure(expected)) {
    return Result.fail({ reason: 'INVALID_RESPONSE' as const, detail: expected.failure.message })
  }
  const preparedAnswerRequest = prepareJevRequest(answer.request)
  if (Result.isFailure(preparedAnswerRequest)) {
    return Result.fail({
      reason: 'INVALID_RESPONSE' as const,
      detail: `${label} supplied request violates Jev contract: ${preparedAnswerRequest.failure.message}`,
    })
  }
  if (
    preparedAnswerRequest.success.requestHash !== expected.success.requestHash ||
    (answer.requestHash !== undefined && answer.requestHash !== expected.success.requestHash)
  ) {
    return Result.fail({
      reason: 'REQUEST_HASH_MISMATCH' as const,
      detail: `${label} requestHash does not match canonical request for these facts`,
    })
  }
  const computedResponseHash = canonicalHashV1Result(answer.response)
  if (Result.isFailure(computedResponseHash)) {
    return Result.fail({
      reason: 'INVALID_RESPONSE' as const,
      detail: `${label} response could not be canonically hashed`,
    })
  }
  if (answer.responseHash !== undefined && answer.responseHash !== computedResponseHash.success) {
    return Result.fail({
      reason: 'UNVERIFIED_ANSWER' as const,
      detail: `${label} responseHash does not match canonical hash of the supplied response`,
    })
  }
  if (!isVerifiedJevResponse(expected.success.requestHash, computedResponseHash.success, answer.response)) {
    return Result.fail({
      reason: 'UNVERIFIED_ANSWER' as const,
      detail: `${label} answer did not originate from an authenticated Jev dispatcher`,
    })
  }
  const decoded = decodeSingleStageJevResponse({ model: jevModel, questions }, answer.response as JevResponse, label)
  if (Result.isFailure(decoded)) {
    return Result.fail({ reason: 'INVALID_RESPONSE' as const, detail: decoded.failure.message })
  }
  return Result.succeed({
    decoded: decoded.success,
    requestHash: expected.success.requestHash,
    responseHash: computedResponseHash.success,
  })
}

export type OpeningRangeEntryJevRule = JevRule<
  OpeningRangeEntryFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeEntryFacts,
  OpeningRangeEntryJudgment,
  JevRequest
>

export type OpeningRangeExitJevRule = JevRule<
  OpeningRangeManagementFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeManagementFacts,
  OpeningRangeExitJudgment,
  JevRequest
>

export const createOpeningRangeEntryRule = (
  params: Pick<
    OpeningRangeBreakoutParameters,
    | 'minEntryIdentifiableMicros'
    | 'minEntryConvictionMicros'
    | 'minEntryStructureProbMicros'
    | 'maxEntryFalseBreakoutMicros'
  >,
): OpeningRangeEntryJevRule => {
  const minIdentifiable = BigInt(params.minEntryIdentifiableMicros)
  const minConviction = BigInt(params.minEntryConvictionMicros)
  const minStructureProb = BigInt(params.minEntryStructureProbMicros)
  const maxFalseBreakout = BigInt(params.maxEntryFalseBreakoutMicros)

  return freezeEvidence({
    questions: ENTRY_REVIEWED_QUESTIONS,
    present: (facts: OpeningRangeEntryFacts) =>
      buildOpeningRangeJevRequest(presentOpeningRangeEntryMaterial(facts), OPENING_RANGE_ENTRY_QUESTIONS, 'ORB entry'),
    interpret: (
      answer: VerifiedAnswer<JevRequest, unknown>,
      facts: OpeningRangeEntryFacts,
    ): OpeningRangeEntryJudgment => {
      const verified = verifyAndDecode(
        answer,
        presentOpeningRangeEntryMaterial(facts),
        OPENING_RANGE_ENTRY_QUESTIONS,
        'ORB entry',
      )
      if (Result.isFailure(verified)) {
        return {
          decision: 'ABSTAIN',
          reason: verified.failure.reason,
          detail: verified.failure.detail,
          requestHash: answer.requestHash ?? '',
          responseHash: answer.responseHash ?? '',
        }
      }
      const { decoded, requestHash, responseHash } = verified.success
      const identifiable = decoded.answers[ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable]
      const structure = decoded.answers[ORB_ENTRY_QUESTION_NAMES.breakoutStructure]
      const conviction = decoded.answers[ORB_ENTRY_QUESTION_NAMES.directionalConviction]
      const falseBreakout = decoded.answers[ORB_ENTRY_QUESTION_NAMES.falseBreakoutRisk]
      if (
        identifiable?.type !== 'noul' ||
        structure?.type !== 'choice' ||
        conviction?.type !== 'score' ||
        falseBreakout?.type !== 'noul'
      ) {
        return {
          decision: 'ABSTAIN',
          reason: 'INVALID_RESPONSE',
          detail: 'ORB entry response missing expected answer types',
          requestHash,
          responseHash,
        }
      }
      const identifiableMicros = roundUnitToMicros(identifiable.noul)
      const convictionMicros = shrinkScoreToMicros(conviction.score, conviction.confidence)
      const structureProbMicros = roundUnitToMicros(
        (structure.probabilities['clean_expansion'] ?? 0) + (structure.probabilities['orderly_followthrough'] ?? 0),
      )
      const falseBreakoutMicros = roundUnitToMicros(falseBreakout.noul)

      if (identifiableMicros < minIdentifiable) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_LOW_IDENTIFIABILITY',
          detail: `Evidence identifiability ${identifiableMicros} < ${minIdentifiable}`,
          requestHash,
          responseHash,
        }
      }
      if (
        (structure.choice !== 'clean_expansion' && structure.choice !== 'orderly_followthrough') ||
        structureProbMicros < minStructureProb
      ) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_UNFAVORABLE_STRUCTURE',
          detail: `Breakout structure ${structure.choice} (${structureProbMicros}) below threshold`,
          requestHash,
          responseHash,
        }
      }
      if (convictionMicros < minConviction) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_LOW_CONVICTION',
          detail: `Directional conviction ${convictionMicros} < ${minConviction}`,
          requestHash,
          responseHash,
        }
      }
      if (falseBreakoutMicros > maxFalseBreakout) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_FALSE_BREAKOUT_RISK',
          detail: `False breakout risk ${falseBreakoutMicros} > ${maxFalseBreakout}`,
          requestHash,
          responseHash,
        }
      }
      return {
        decision: 'APPROVE',
        reason: 'JEV_APPROVED',
        identifiableMicros: identifiableMicros.toString(),
        convictionMicros: convictionMicros.toString(),
        structureProbMicros: structureProbMicros.toString(),
        falseBreakoutMicros: falseBreakoutMicros.toString(),
        requestHash,
        responseHash,
      }
    },
  })
}

export const createOpeningRangeExitRule = (
  params: Pick<
    OpeningRangeBreakoutParameters,
    'minExitIdentifiableMicros' | 'minExitFailureConfirmedMicros' | 'minExitFailedBreakoutProbMicros'
  >,
): OpeningRangeExitJevRule => {
  const minIdentifiable = BigInt(params.minExitIdentifiableMicros)
  const minFailureConfirmed = BigInt(params.minExitFailureConfirmedMicros)
  const minFailedProb = BigInt(params.minExitFailedBreakoutProbMicros)

  return freezeEvidence({
    questions: EXIT_REVIEWED_QUESTIONS,
    present: (facts: OpeningRangeManagementFacts) =>
      buildOpeningRangeJevRequest(
        presentOpeningRangeManagementMaterial(facts),
        OPENING_RANGE_EXIT_QUESTIONS,
        'ORB exit',
      ),
    interpret: (
      answer: VerifiedAnswer<JevRequest, unknown>,
      facts: OpeningRangeManagementFacts,
    ): OpeningRangeExitJudgment => {
      const verified = verifyAndDecode(
        answer,
        presentOpeningRangeManagementMaterial(facts),
        OPENING_RANGE_EXIT_QUESTIONS,
        'ORB exit',
      )
      if (Result.isFailure(verified)) {
        return {
          decision: 'HOLD',
          reason: verified.failure.reason,
          detail: verified.failure.detail,
          requestHash: answer.requestHash ?? '',
          responseHash: answer.responseHash ?? '',
        }
      }
      const { decoded, requestHash, responseHash } = verified.success
      const identifiable = decoded.answers[ORB_EXIT_QUESTION_NAMES.evidenceIdentifiable]
      const posture = decoded.answers[ORB_EXIT_QUESTION_NAMES.reentryPosture]
      const failureConfirmed = decoded.answers[ORB_EXIT_QUESTION_NAMES.rangeFailureConfirmed]
      if (identifiable?.type !== 'noul' || posture?.type !== 'choice' || failureConfirmed?.type !== 'noul') {
        return {
          decision: 'HOLD',
          reason: 'INVALID_RESPONSE',
          detail: 'ORB exit response missing expected answer types',
          requestHash,
          responseHash,
        }
      }
      const identifiableMicros = roundUnitToMicros(identifiable.noul)
      const failureConfirmedMicros = roundUnitToMicros(failureConfirmed.noul)
      const failedProbMicros = roundUnitToMicros(posture.probabilities['failed_breakout'] ?? 0)

      if (identifiableMicros < minIdentifiable) {
        return {
          decision: 'HOLD',
          reason: 'JEV_LOW_IDENTIFIABILITY_HOLD',
          detail: `Exit evidence identifiability ${identifiableMicros} < ${minIdentifiable}`,
          requestHash,
          responseHash,
        }
      }
      if (posture.choice !== 'failed_breakout' || failedProbMicros < minFailedProb) {
        return {
          decision: 'HOLD',
          reason: 'JEV_RETEST_HOLD',
          detail: `Reentry posture ${posture.choice} (${failedProbMicros}) does not confirm exit`,
          requestHash,
          responseHash,
        }
      }
      if (failureConfirmedMicros < minFailureConfirmed) {
        return {
          decision: 'HOLD',
          reason: 'JEV_LOW_FAILURE_CONVICTION_HOLD',
          detail: `Range failure confirmation ${failureConfirmedMicros} < ${minFailureConfirmed}`,
          requestHash,
          responseHash,
        }
      }
      return {
        decision: 'EXIT',
        reason: 'JEV_RANGE_FAILURE_EXIT',
        identifiableMicros: identifiableMicros.toString(),
        failureConfirmedMicros: failureConfirmedMicros.toString(),
        failedBreakoutProbMicros: failedProbMicros.toString(),
        requestHash,
        responseHash,
      }
    },
  })
}
