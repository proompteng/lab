import { Result } from 'effect'

import { compareCodePoint } from '../../../compare'
import { canonicalHashV1Result } from '../../../hash'
import { freezeEvidence } from '../../../immutable-evidence'
import { compareIntradayInstants } from '../../../market-data/intraday/time'
import { isContinuousMarket, regularEquitySessions, type MarketHours } from '../../../market-hours'
import type { IsoDate } from '../../../schemas'
import { priceNumberToMicros } from '../../../strategy/execution-model/fixed-point'
import {
  planXenonProtectiveBracket,
  usdToNotionalMicros,
  type XenonProtectiveBracketMicros,
} from '../../../strategy/xenon-intraday-core/signals'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../../../time'
import { jevEntryQuoteIsFresh, jevMaximumHoldDueAt } from '../../exit'
import { computeExitSpreadBps } from '../../exit-advice-policy'
import { jevSignalIntervalMs, jevSignalWindowEndMs } from '../../observation-query'
import {
  evaluateSessionReentryGate,
  type SessionClosedRoundTrip,
  type SessionReentryPolicy,
} from '../../session-reentry-policy'
import type { VisualBar } from '../../chart-evidence'
import { classifyVolumeRatioValue } from '../../xenon-observed-market'
import type { ProposalBatch, ProposalLeg, SetupVersion } from '../types'

export const OPENING_RANGE_MINUTES = 15 as const
export const OPENING_RANGE_CONFIRMATION_BARS = 2 as const
/** Zero-based minute index of the 17th completed exchange minute (bars 0..14 OR + 15..16 confirm). */
export const OPENING_RANGE_FIRST_COMPLETED_MINUTE = 16 as const
export const OPENING_RANGE_TAGS = Object.freeze({
  long: 'ORB_15M_LONG',
  short: 'ORB_15M_SHORT',
} as const)

export type OpeningRangeTag = (typeof OPENING_RANGE_TAGS)[keyof typeof OPENING_RANGE_TAGS]
export type BreakoutDirection = 'LONG' | 'SHORT'
export type BreakoutVolumeRatioBucket = 'LOW' | 'NORMAL' | 'ELEVATED'
export type BreakoutSessionWindowBucket = 'OPENING_BREAKOUT' | 'MIDDAY' | 'LATE_SESSION'
export type RangePosture = 'RETURNED_INSIDE_RANGE' | 'BROKEN_THROUGH_RANGE'
export type DepthInsideRangeBucket = 'SHALLOW_EDGE' | 'MID_BAND' | 'DEEP_OPPOSITE_HALF' | 'BEYOND_OPPOSITE_EDGE'
export type UnrealizedPosture = 'PROFITABLE' | 'FLAT' | 'ADVERSE'
export type SpreadCondition = 'TIGHT' | 'NORMAL' | 'WIDE'
export type HoldStage = 'EARLY' | 'MID' | 'LATE'
export type OpeningRangeVwapSide = 'ABOVE_VWAP' | 'AT_VWAP' | 'BELOW_VWAP' | 'UNAVAILABLE'
export type OpeningRangeVwapPosture = 'FAVORABLE' | 'AT_VWAP' | 'ADVERSE' | 'UNAVAILABLE'
export type OpeningRangeVwapDistanceBand =
  | 'FAR_ADVERSE'
  | 'MODERATE_ADVERSE'
  | 'SLIGHT_ADVERSE'
  | 'AT_VWAP'
  | 'SLIGHT_FAVORABLE'
  | 'MODERATE_FAVORABLE'
  | 'FAR_FAVORABLE'
  | 'UNAVAILABLE'
export type OpeningRangeOrderFlowPosture =
  | 'STRONG_FAVORABLE'
  | 'FAVORABLE'
  | 'BALANCED'
  | 'ADVERSE'
  | 'STRONG_ADVERSE'
  | 'UNAVAILABLE'
export type OpeningRangeQuoteDepthBalance =
  | 'FAVORABLE_HEAVY'
  | 'FAVORABLE_LEAN'
  | 'BALANCED'
  | 'ADVERSE_LEAN'
  | 'ADVERSE_HEAVY'
  | 'UNAVAILABLE'
export type OpeningRangeBarDeltaPath =
  | 'FAVORABLE_ACCELERATING'
  | 'FAVORABLE_STEADY'
  | 'MIXED_CHOP'
  | 'ADVERSE_REVERSAL'
  | 'UNAVAILABLE'
export type OpeningRangeRvolTier = 'ZERO_VOLUME' | 'DRY' | 'LIGHT' | 'NORMAL' | 'ELEVATED' | 'SURGE' | 'UNAVAILABLE'

export interface OpeningRangeVwapEvidence {
  readonly sessionVwap: number | null
  readonly priceVsVwapBps: number | null
  readonly side: OpeningRangeVwapSide
  readonly posture: OpeningRangeVwapPosture
  readonly distanceBand: OpeningRangeVwapDistanceBand
}

export interface OpeningRangeOrderFlowEvidence {
  readonly availability: 'AVAILABLE' | 'UNAVAILABLE'
  readonly buyVolume: number | null
  readonly sellVolume: number | null
  readonly netVolumeDelta: number | null
  readonly directionalImbalanceRatio: number | null
  readonly barImbalancePosture: OpeningRangeOrderFlowPosture
  readonly quoteDepthImbalanceRatio: number | null
  readonly quoteDepthBalance: OpeningRangeQuoteDepthBalance
  readonly recentBarPath: OpeningRangeBarDeltaPath
}

export interface OpeningRangeRvolEvidence {
  readonly relativeVolumeRatio: number | null
  readonly rvolTier: OpeningRangeRvolTier
  readonly volumeRatioBucket: BreakoutVolumeRatioBucket
}

export interface OpeningRangeBar {
  readonly symbol: string
  readonly eventAt: string
  readonly ingestedAt: string
  readonly availableAt?: string
  readonly channel: 'bars' | 'updatedBars'
  readonly final: boolean
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
  readonly sourceOffset?: string
}

export interface OpeningRangeQuote {
  readonly symbol: string
  readonly eventAt: string
  readonly ingestedAt?: string
  readonly bidPrice: number
  readonly askPrice: number
  readonly bidSize: number
  readonly askSize: number
}

export interface OpeningRangePause {
  readonly symbol: string
  readonly startAt: string
  readonly endAt: string
  readonly reason: string
}

export interface OpeningRangeFundingState {
  readonly availableBuyingPowerMicros: string
  readonly minimumOrderNotionalMicros: string
  readonly targetOrderNotionalUsd: number
  readonly maxConcurrentPositions: number
  readonly occupiedSymbols: readonly string[]
  readonly shortEligibleSymbols: readonly string[]
}

export interface OpeningRangeEvaluationInput {
  readonly sessionDate: IsoDate
  readonly observedAt: string
  readonly calendar: MarketHours
  readonly bars: readonly OpeningRangeBar[]
  readonly latestQuotes: Readonly<Record<string, OpeningRangeQuote>>
  readonly pauses?: readonly OpeningRangePause[]
  readonly reentry: {
    readonly sessionClosedRoundTrips: readonly SessionClosedRoundTrip[]
    readonly sessionIncompleteSymbols: readonly string[]
    readonly policy?: SessionReentryPolicy
  }
  readonly funding: OpeningRangeFundingState
}

export interface FrozenOpeningRange {
  readonly symbol: string
  readonly sessionDate: IsoDate
  readonly windowStartAt: string
  readonly windowEndAt: string
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly barCount: typeof OPENING_RANGE_MINUTES
  readonly rangeHash: string
}

export interface OpeningRangeBreakoutParameters {
  readonly candidateSymbols: readonly string[]
  readonly decisionDelaySeconds: 1 | 2
  readonly entryCutoffMinutesBeforeClose: number
  readonly flattenBeforeCloseMinutes: number
  readonly maximumHoldingMinutes: number
  readonly minimumRemainingHoldMinutes: number
  readonly maximumQuoteAgeMs: number
  readonly maximumSpreadBps: number
  readonly protectiveStopBps: number
  readonly stopLimitSlippageBps: number
  readonly entryLimitSlippageBps: number
  readonly profitTargetBps: number
  readonly minEntryIdentifiableMicros: string
  readonly minEntryConvictionMicros: string
  readonly minEntryStructureProbMicros: string
  readonly maxEntryFalseBreakoutMicros: string
  readonly minExitIdentifiableMicros: string
  readonly minExitFailureConfirmedMicros: string
  readonly minExitFailedBreakoutProbMicros: string
}

export type OpeningRangeExclusionReason =
  | 'MARKET_PAUSE'
  | 'MISSING_OPENING_RANGE_BAR'
  | 'DEGENERATE_OPENING_RANGE'
  | 'MISSING_CONFIRMATION_BAR'
  | 'NO_CONFIRMED_BREAKOUT'
  | 'BREAKOUT_ALREADY_CONFIRMED'
  | 'EQUALITY_RESET'
  | 'OCCUPIED_SYMBOL'
  | 'MAX_POSITIONS_REACHED'
  | 'SHORT_NOT_ELIGIBLE'
  | 'REENTRY_BLOCKED'
  | 'STALE_OR_MISSING_QUOTE'
  | 'WIDE_SPREAD'
  | 'INSUFFICIENT_FUNDING'
  | 'INVALID_BRACKET'

export type OpeningRangeAbstentionReason =
  | 'INVALID_SESSION_CALENDAR'
  | 'BEFORE_FIRST_EVALUATION'
  | 'AFTER_ENTRY_CUTOFF'
  | 'NO_ELIGIBLE_CANDIDATES'

export interface OpeningRangeExclusion {
  readonly symbol: string
  readonly reason: OpeningRangeExclusionReason
  readonly detail: string
}

export interface OpeningRangeEntryFacts {
  readonly symbol: string
  readonly direction: BreakoutDirection
  readonly sessionDate: IsoDate
  readonly observedAt: string
  readonly windowEndAt: string
  readonly frozenRange: FrozenOpeningRange
  readonly confirmationBars: readonly [OpeningRangeBar, OpeningRangeBar]
  readonly consecutiveBreakoutBars: number
  readonly latestClose: number
  readonly extensionBeyondRangeBps: number
  readonly rangeWidthBps: number
  readonly spreadBps: number
  readonly volumeRatioBucket: BreakoutVolumeRatioBucket
  readonly sessionWindowBucket: BreakoutSessionWindowBucket
  readonly priorClosedRoundTrips: number
  readonly bracketMicros: XenonProtectiveBracketMicros
  readonly maximumHoldExitAt: string
  readonly sessionFlattenAt: string
  readonly chartBars?: readonly VisualBar[]
  readonly visibleSessionVwap?: readonly number[]
  readonly vwapEvidence?: OpeningRangeVwapEvidence
  readonly orderFlowEvidence?: OpeningRangeOrderFlowEvidence
  readonly rvolEvidence?: OpeningRangeRvolEvidence
}

export interface OpeningRangeProposal extends ProposalLeg {
  readonly setupRef: SetupVersion
  readonly symbol: string
  readonly side: BreakoutDirection
  readonly role: 'DIRECTIONAL_CORE'
  readonly direction: BreakoutDirection
  readonly tag: OpeningRangeTag
  readonly notionalUsd: number
  readonly notionalMicros: bigint
  readonly bracketMicros: XenonProtectiveBracketMicros
  readonly facts: OpeningRangeEntryFacts
}

export type OpeningRangeEvaluationResult =
  | {
      readonly kind: 'PROPOSAL'
      readonly setupRef: SetupVersion
      readonly observedAt: string
      readonly windowEndAt: string
      readonly proposals: readonly OpeningRangeProposal[]
      readonly exclusions: readonly OpeningRangeExclusion[]
    }
  | {
      readonly kind: 'ABSTENTION'
      readonly setupRef: SetupVersion
      readonly observedAt: string
      readonly reason: OpeningRangeAbstentionReason
      readonly detail: string
      readonly exclusions: readonly OpeningRangeExclusion[]
    }

export interface OpeningRangeManagementFacts {
  readonly symbol: string
  readonly direction: BreakoutDirection
  readonly observedAt: string
  readonly checkpointMinuteEndAt: string
  readonly frozenRange: FrozenOpeningRange
  readonly checkpointClose: number
  readonly rangePosture: RangePosture
  readonly depthInsideRangeBucket: DepthInsideRangeBucket
  readonly unrealizedPosture: UnrealizedPosture
  readonly spreadCondition: SpreadCondition
  readonly holdStage: HoldStage
  readonly rangeWidthBps?: number
  readonly reentryPenetrationBps?: number
  readonly fillPriceMicros?: string
  readonly stopPriceMicros?: string
  readonly stopDistanceBps?: number
  readonly chartBars?: readonly VisualBar[]
  readonly visibleSessionVwap?: readonly number[]
  readonly vwapEvidence?: OpeningRangeVwapEvidence
  readonly orderFlowEvidence?: OpeningRangeOrderFlowEvidence
  readonly rvolEvidence?: OpeningRangeRvolEvidence
}

export type OpeningRangeCheckpointResult =
  | { readonly kind: 'CHECKPOINT'; readonly facts: OpeningRangeManagementFacts }
  | { readonly kind: 'HOLD_OUTSIDE_RANGE' }
  | { readonly kind: 'UNAVAILABLE'; readonly detail: string }

const MINUTE_MS = 60_000

const effectiveBarAvailableAt = (bar: OpeningRangeBar): string => bar.availableAt ?? bar.ingestedAt

const compareBarRevisions = (left: OpeningRangeBar, right: OpeningRangeBar): number => {
  const byAvailability = compareIntradayInstants(effectiveBarAvailableAt(left), effectiveBarAvailableAt(right))
  if (byAvailability !== 0) return byAvailability
  const leftOffset = left.sourceOffset ?? ''
  const rightOffset = right.sourceOffset ?? ''
  if (leftOffset !== rightOffset) {
    if (/^[0-9]+$/.test(leftOffset) && /^[0-9]+$/.test(rightOffset)) {
      const l = BigInt(leftOffset)
      const r = BigInt(rightOffset)
      return l < r ? -1 : l > r ? 1 : 0
    }
    return compareCodePoint(leftOffset, rightOffset)
  }
  return left.channel === right.channel ? 0 : left.channel === 'updatedBars' ? 1 : -1
}

/** Selects completed final 1m bars causally available at or before `observedAt`. */
export const selectCausalCompletedBars = (
  bars: readonly OpeningRangeBar[],
  symbol: string,
  sessionOpenMs: number,
  windowEndMs: number,
  observedAt: string,
): ReadonlyMap<number, OpeningRangeBar> => {
  const byMinuteStart = new Map<number, OpeningRangeBar>()
  for (const bar of bars) {
    if (bar.symbol !== symbol || !bar.final) continue
    const barStartMs = parseUtcMillis(bar.eventAt)
    if (barStartMs === undefined || barStartMs % MINUTE_MS !== 0 || (barStartMs - sessionOpenMs) % MINUTE_MS !== 0) {
      continue
    }
    const barEndMs = barStartMs + MINUTE_MS
    if (barStartMs < sessionOpenMs || barEndMs > windowEndMs) continue
    if (
      !Number.isFinite(bar.open) ||
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close) ||
      !Number.isFinite(bar.volume) ||
      bar.open <= 0 ||
      bar.high <= 0 ||
      bar.low <= 0 ||
      bar.close <= 0 ||
      bar.volume < 0 ||
      bar.high < Math.max(bar.open, bar.close, bar.low) ||
      bar.low > Math.min(bar.open, bar.close)
    ) {
      continue
    }
    const availableAt = effectiveBarAvailableAt(bar)
    const barEndAt = utcInstantFromEpochMillis(barEndMs)
    if (compareIntradayInstants(availableAt, observedAt) > 0 || compareIntradayInstants(availableAt, barEndAt) < 0) {
      continue
    }
    const existing = byMinuteStart.get(barStartMs)
    if (existing === undefined || compareBarRevisions(bar, existing) > 0) {
      byMinuteStart.set(barStartMs, bar)
    }
  }
  return byMinuteStart
}

const isPausedDuringInterval = (
  pauses: readonly OpeningRangePause[] | undefined,
  symbol: string,
  startMs: number,
  endMs: number,
): OpeningRangePause | undefined => {
  if (pauses === undefined || pauses.length === 0) return undefined
  for (const pause of pauses) {
    if (pause.symbol !== symbol) continue
    const pauseStartMs = parseUtcMillis(pause.startAt)
    const pauseEndMs = parseUtcMillis(pause.endAt)
    if (pauseStartMs === undefined || pauseEndMs === undefined || pauseEndMs <= pauseStartMs) continue
    if (pauseStartMs < endMs && pauseEndMs > startMs) return pause
  }
  return undefined
}

export const computeQuoteSpreadBps = (quote: OpeningRangeQuote): number | null => {
  const spread = computeExitSpreadBps(quote.bidPrice, quote.askPrice)
  return Number.isFinite(spread) ? spread : null
}

const round2 = (value: number): number => Math.round(value * 100) / 100
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000
const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000

const MAX_CHART_BARS = 120

const extractOpeningRangeChartWindow = (
  causalBarsByMinute: ReadonlyMap<number, OpeningRangeBar>,
  windowEndMs: number,
): {
  readonly chartBars: readonly VisualBar[]
  readonly visibleSessionVwap: readonly number[] | undefined
  readonly sessionVwap: number | null
} => {
  const ordered = [...causalBarsByMinute.entries()].sort((left, right) => left[0] - right[0])
  if (ordered.length === 0) {
    return { chartBars: [], visibleSessionVwap: undefined, sessionVwap: null }
  }

  let cumulativePv = 0
  let cumulativeVolume = 0
  let cumulativeTypical = 0
  let validBarCount = 0
  const chartBars: VisualBar[] = []
  const alignedVwap: number[] = []
  let hasPositiveVolumeAtAnyVisibleBar = false
  let allVisibleVwapPositive = true

  for (let i = 0; i < ordered.length; i += 1) {
    const [minuteStartMs, bar] = ordered[i]!
    const diffMs = windowEndMs - minuteStartMs
    if (
      diffMs % MINUTE_MS !== 0 ||
      !Number.isFinite(bar.open) ||
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close) ||
      !Number.isFinite(bar.volume) ||
      bar.open <= 0 ||
      bar.high <= 0 ||
      bar.low <= 0 ||
      bar.close <= 0 ||
      bar.volume < 0 ||
      bar.high < Math.max(bar.open, bar.close, bar.low) ||
      bar.low > Math.min(bar.open, bar.close)
    ) {
      continue
    }
    validBarCount += 1
    const typical = (bar.high + bar.low + bar.close) / 3
    cumulativeTypical += typical
    if (bar.volume > 0) {
      cumulativePv += typical * bar.volume
      cumulativeVolume += bar.volume
    }
    const vwapPoint = cumulativeVolume > 0 ? cumulativePv / cumulativeVolume : cumulativeTypical / validBarCount

    const minuteBeforeWindowEnd = Math.round(diffMs / MINUTE_MS)
    if (
      !Number.isInteger(minuteBeforeWindowEnd) ||
      minuteBeforeWindowEnd < 1 ||
      minuteBeforeWindowEnd > MAX_CHART_BARS
    ) {
      continue
    }
    chartBars.push({
      minuteBeforeWindowEnd,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    })
    if (cumulativeVolume > 0) hasPositiveVolumeAtAnyVisibleBar = true
    if (Number.isFinite(vwapPoint) && vwapPoint > 0) {
      alignedVwap.push(round6(vwapPoint))
    } else {
      allVisibleVwapPositive = false
    }
  }

  const sessionVwap =
    cumulativeVolume > 0 && Number.isFinite(cumulativePv / cumulativeVolume)
      ? round6(cumulativePv / cumulativeVolume)
      : null
  const visibleSessionVwap =
    chartBars.length > 0 &&
    hasPositiveVolumeAtAnyVisibleBar &&
    allVisibleVwapPositive &&
    alignedVwap.length === chartBars.length
      ? alignedVwap
      : undefined
  return { chartBars, visibleSessionVwap, sessionVwap }
}

export const computeOpeningRangeVwapEvidence = (
  sessionVwap: number | null,
  referencePrice: number,
  direction: BreakoutDirection,
): OpeningRangeVwapEvidence => {
  if (
    sessionVwap === null ||
    !Number.isFinite(sessionVwap) ||
    sessionVwap <= 0 ||
    !Number.isFinite(referencePrice) ||
    referencePrice <= 0
  ) {
    return freezeEvidence({
      sessionVwap: null,
      priceVsVwapBps: null,
      side: 'UNAVAILABLE',
      posture: 'UNAVAILABLE',
      distanceBand: 'UNAVAILABLE',
    })
  }
  const rawDiffBps = ((referencePrice - sessionVwap) / sessionVwap) * 10_000
  const directionalDiffBps = direction === 'LONG' ? rawDiffBps : -rawDiffBps
  if (!Number.isFinite(rawDiffBps) || !Number.isFinite(directionalDiffBps)) {
    return freezeEvidence({
      sessionVwap: null,
      priceVsVwapBps: null,
      side: 'UNAVAILABLE',
      posture: 'UNAVAILABLE',
      distanceBand: 'UNAVAILABLE',
    })
  }
  const side: OpeningRangeVwapSide =
    Math.abs(rawDiffBps) <= 4 ? 'AT_VWAP' : rawDiffBps > 0 ? 'ABOVE_VWAP' : 'BELOW_VWAP'
  const posture: OpeningRangeVwapPosture =
    Math.abs(directionalDiffBps) <= 4 ? 'AT_VWAP' : directionalDiffBps > 0 ? 'FAVORABLE' : 'ADVERSE'
  const distanceBand: OpeningRangeVwapDistanceBand =
    Math.abs(directionalDiffBps) <= 4
      ? 'AT_VWAP'
      : directionalDiffBps > 40
        ? 'FAR_FAVORABLE'
        : directionalDiffBps > 15
          ? 'MODERATE_FAVORABLE'
          : directionalDiffBps > 4
            ? 'SLIGHT_FAVORABLE'
            : directionalDiffBps < -40
              ? 'FAR_ADVERSE'
              : directionalDiffBps < -15
                ? 'MODERATE_ADVERSE'
                : 'SLIGHT_ADVERSE'
  return freezeEvidence({
    sessionVwap,
    priceVsVwapBps: round2(directionalDiffBps),
    side,
    posture,
    distanceBand,
  })
}

export const computeOpeningRangeOrderFlowEvidence = (
  recentBars: readonly OpeningRangeBar[],
  quote: OpeningRangeQuote | undefined,
  direction: BreakoutDirection,
): OpeningRangeOrderFlowEvidence => {
  const dir = direction === 'LONG' ? 1 : -1
  let buyVolumeSum = 0
  let sellVolumeSum = 0
  let totalVolume = 0
  for (const bar of recentBars) {
    if (!Number.isFinite(bar.volume) || bar.volume <= 0) continue
    const span = bar.high - bar.low
    const buyFraction =
      span > 0
        ? Math.max(0, Math.min(1, (bar.close - bar.low) / span))
        : bar.close > bar.open
          ? 1
          : bar.close < bar.open
            ? 0
            : 0.5
    buyVolumeSum += bar.volume * buyFraction
    sellVolumeSum += bar.volume * (1 - buyFraction)
    totalVolume += bar.volume
  }

  let buyVolume: number | null = null
  let sellVolume: number | null = null
  let netVolumeDelta: number | null = null
  let directionalImbalanceRatio: number | null = null
  let barImbalancePosture: OpeningRangeOrderFlowPosture = 'UNAVAILABLE'
  if (totalVolume > 0) {
    buyVolume = round2(buyVolumeSum)
    sellVolume = round2(sellVolumeSum)
    netVolumeDelta = round2(buyVolumeSum - sellVolumeSum)
    const directional = dir * ((buyVolumeSum - sellVolumeSum) / totalVolume)
    directionalImbalanceRatio = round4(directional)
    barImbalancePosture =
      directional >= 0.5
        ? 'STRONG_FAVORABLE'
        : directional >= 0.15
          ? 'FAVORABLE'
          : directional > -0.15
            ? 'BALANCED'
            : directional > -0.5
              ? 'ADVERSE'
              : 'STRONG_ADVERSE'
  }

  let quoteDepthImbalanceRatio: number | null = null
  let quoteDepthBalance: OpeningRangeQuoteDepthBalance = 'UNAVAILABLE'
  if (
    quote !== undefined &&
    Number.isFinite(quote.bidPrice) &&
    Number.isFinite(quote.askPrice) &&
    Number.isFinite(quote.bidSize) &&
    Number.isFinite(quote.askSize) &&
    quote.bidPrice > 0 &&
    quote.askPrice >= quote.bidPrice &&
    quote.bidSize > 0 &&
    quote.askSize > 0
  ) {
    const bidNotional = quote.bidPrice * quote.bidSize
    const askNotional = quote.askPrice * quote.askSize
    const totalNotional = bidNotional + askNotional
    if (Number.isFinite(totalNotional) && totalNotional > 0) {
      const aligned = dir * ((bidNotional - askNotional) / totalNotional)
      quoteDepthImbalanceRatio = round4(aligned)
      quoteDepthBalance =
        aligned >= 0.5
          ? 'FAVORABLE_HEAVY'
          : aligned >= 0.15
            ? 'FAVORABLE_LEAN'
            : aligned > -0.15
              ? 'BALANCED'
              : aligned > -0.5
                ? 'ADVERSE_LEAN'
                : 'ADVERSE_HEAVY'
    }
  }

  let recentBarPath: OpeningRangeBarDeltaPath = 'UNAVAILABLE'
  if (recentBars.length >= 2) {
    const first = recentBars[0]!
    const prev = recentBars.at(-2)!
    const last = recentBars.at(-1)!
    const firstBody = dir * (first.close - first.open)
    const lastBody = dir * (last.close - last.open)
    const lastMove = dir * (last.close - prev.close)
    if (lastBody > 0 && lastMove > 0 && (firstBody >= 0 || lastBody > Math.abs(firstBody))) {
      recentBarPath = lastBody > firstBody && firstBody > 0 ? 'FAVORABLE_ACCELERATING' : 'FAVORABLE_STEADY'
    } else if (lastBody < 0 && lastMove < 0) {
      recentBarPath = 'ADVERSE_REVERSAL'
    } else {
      recentBarPath = 'MIXED_CHOP'
    }
  } else if (recentBars.length === 1) {
    const only = recentBars[0]!
    const body = dir * (only.close - only.open)
    recentBarPath = body > 0 ? 'FAVORABLE_STEADY' : body < 0 ? 'ADVERSE_REVERSAL' : 'MIXED_CHOP'
  }

  const availability =
    barImbalancePosture !== 'UNAVAILABLE' || quoteDepthBalance !== 'UNAVAILABLE' ? 'AVAILABLE' : 'UNAVAILABLE'

  return freezeEvidence({
    availability,
    buyVolume,
    sellVolume,
    netVolumeDelta,
    directionalImbalanceRatio,
    barImbalancePosture,
    quoteDepthImbalanceRatio,
    quoteDepthBalance,
    recentBarPath,
  })
}

const computeOpeningRangeRvolEvidence = (
  causalBarsByMinute: ReadonlyMap<number, OpeningRangeBar>,
  recentBars: readonly OpeningRangeBar[],
  sessionOpenMs: number,
): OpeningRangeRvolEvidence => {
  if (recentBars.length === 0) {
    return freezeEvidence({ relativeVolumeRatio: null, rvolTier: 'UNAVAILABLE', volumeRatioBucket: 'NORMAL' })
  }
  let orCount = 0
  let orVolume = 0
  for (let m = 0; m < OPENING_RANGE_MINUTES; m += 1) {
    const orBar = causalBarsByMinute.get(sessionOpenMs + m * MINUTE_MS)
    if (orBar !== undefined) {
      orCount += 1
      orVolume += orBar.volume
    }
  }
  let baselineAvg = 0
  if (orCount === OPENING_RANGE_MINUTES && orVolume > 0) {
    baselineAvg = orVolume / OPENING_RANGE_MINUTES
  } else {
    const earliestRecentMs = parseUtcMillis(recentBars[0]!.eventAt) ?? Number.POSITIVE_INFINITY
    let priorSum = 0
    let priorCount = 0
    for (const [minuteStartMs, bar] of causalBarsByMinute) {
      if (minuteStartMs < earliestRecentMs && Number.isFinite(bar.volume) && bar.volume >= 0) {
        priorSum += bar.volume
        priorCount += 1
      }
    }
    if (priorCount >= 3 && priorSum > 0) {
      baselineAvg = priorSum / priorCount
    }
  }
  if (baselineAvg <= 0) {
    return freezeEvidence({ relativeVolumeRatio: null, rvolTier: 'UNAVAILABLE', volumeRatioBucket: 'NORMAL' })
  }
  const recentAvg = recentBars.reduce((sum, bar) => sum + bar.volume, 0) / recentBars.length
  const ratio = recentAvg / baselineAvg
  if (!Number.isFinite(ratio) || ratio < 0) {
    return freezeEvidence({ relativeVolumeRatio: null, rvolTier: 'UNAVAILABLE', volumeRatioBucket: 'NORMAL' })
  }
  const relativeVolumeRatio = round2(ratio)
  const rvolTier = classifyVolumeRatioValue(ratio)
  const volumeRatioBucket: BreakoutVolumeRatioBucket = ratio >= 1.25 ? 'ELEVATED' : ratio < 0.75 ? 'LOW' : 'NORMAL'
  return freezeEvidence({ relativeVolumeRatio, rvolTier, volumeRatioBucket })
}

/** Computes and freezes the exact 15 completed exchange minutes opening range (bars 0..14). */
export const computeCausalOpeningRange = (
  causalBarsByMinute: ReadonlyMap<number, OpeningRangeBar>,
  sessionOpenMs: number,
  sessionDate: IsoDate,
  symbol: string,
): Result.Result<FrozenOpeningRange, { readonly reason: OpeningRangeExclusionReason; readonly detail: string }> => {
  let open = Number.NaN
  let close = Number.NaN
  let high = Number.NEGATIVE_INFINITY
  let low = Number.POSITIVE_INFINITY
  for (let minute = 0; minute < OPENING_RANGE_MINUTES; minute += 1) {
    const minuteStartMs = sessionOpenMs + minute * MINUTE_MS
    const bar = causalBarsByMinute.get(minuteStartMs)
    if (bar === undefined) {
      return Result.fail({
        reason: 'MISSING_OPENING_RANGE_BAR',
        detail: `Missing opening-range bar for minute ${minute} at ${utcInstantFromEpochMillis(minuteStartMs)}`,
      })
    }
    if (minute === 0) open = bar.open
    if (minute === OPENING_RANGE_MINUTES - 1) close = bar.close
    if (bar.high > high) high = bar.high
    if (bar.low < low) low = bar.low
  }
  if (
    !Number.isFinite(open) ||
    !Number.isFinite(close) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    open <= 0 ||
    close <= 0 ||
    high <= low
  ) {
    return Result.fail({
      reason: 'DEGENERATE_OPENING_RANGE',
      detail: `Opening range for ${symbol} is invalid or flat (high=${high}, low=${low})`,
    })
  }
  const material = {
    symbol,
    sessionDate,
    windowStartAt: utcInstantFromEpochMillis(sessionOpenMs),
    windowEndAt: utcInstantFromEpochMillis(sessionOpenMs + OPENING_RANGE_MINUTES * MINUTE_MS),
    open,
    high,
    low,
    close,
    barCount: OPENING_RANGE_MINUTES,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({
      reason: 'DEGENERATE_OPENING_RANGE',
      detail: `Opening range for ${symbol} could not be hashed`,
    })
  }
  return Result.succeed(freezeEvidence({ ...material, rangeHash: hashed.success }))
}

const evaluateBreakoutStreak = (input: {
  readonly causalBarsByMinute: ReadonlyMap<number, OpeningRangeBar>
  readonly openingRange: FrozenOpeningRange
  readonly sessionOpenMs: number
  readonly windowEndMs: number
  readonly pauses?: readonly OpeningRangePause[]
  readonly symbol: string
}): Result.Result<
  {
    readonly direction: BreakoutDirection
    readonly confirmationBars: readonly [OpeningRangeBar, OpeningRangeBar]
    readonly consecutiveBreakoutBars: number
    readonly latestClose: number
  },
  { readonly reason: OpeningRangeExclusionReason; readonly detail: string }
> => {
  const { causalBarsByMinute, openingRange, sessionOpenMs, windowEndMs, pauses, symbol } = input
  const lastCompletedMinute = Math.floor((windowEndMs - sessionOpenMs) / MINUTE_MS) - 1
  if (lastCompletedMinute < OPENING_RANGE_FIRST_COMPLETED_MINUTE) {
    return Result.fail({
      reason: 'MISSING_CONFIRMATION_BAR',
      detail: 'Fewer than two completed bars after the opening range',
    })
  }
  for (let offset = OPENING_RANGE_CONFIRMATION_BARS - 1; offset >= 0; offset -= 1) {
    const startMs = sessionOpenMs + (lastCompletedMinute - offset) * MINUTE_MS
    const pause = isPausedDuringInterval(pauses, symbol, startMs, startMs + MINUTE_MS)
    if (pause !== undefined) {
      return Result.fail({
        reason: 'MARKET_PAUSE',
        detail: `Pause ${pause.reason} overlapped confirmation bar at ${utcInstantFromEpochMillis(startMs)}`,
      })
    }
    if (!causalBarsByMinute.has(startMs)) {
      return Result.fail({
        reason: 'MISSING_CONFIRMATION_BAR',
        detail: `Missing confirmation bar at ${utcInstantFromEpochMillis(startMs)}`,
      })
    }
  }

  let longStreak = 0
  let shortStreak = 0
  let lastResetByEquality = false
  for (let minute = OPENING_RANGE_MINUTES; minute <= lastCompletedMinute; minute += 1) {
    const startMs = sessionOpenMs + minute * MINUTE_MS
    if (isPausedDuringInterval(pauses, symbol, startMs, startMs + MINUTE_MS) !== undefined) {
      longStreak = 0
      shortStreak = 0
      lastResetByEquality = false
      continue
    }
    const bar = causalBarsByMinute.get(startMs)
    if (bar === undefined) {
      longStreak = 0
      shortStreak = 0
      lastResetByEquality = false
      continue
    }
    if (bar.close > openingRange.high) {
      longStreak += 1
      shortStreak = 0
      lastResetByEquality = false
    } else if (bar.close < openingRange.low) {
      shortStreak += 1
      longStreak = 0
      lastResetByEquality = false
    } else {
      // Equality with range high/low or any close inside the range strictly resets confirmation.
      longStreak = 0
      shortStreak = 0
      lastResetByEquality = bar.close === openingRange.high || bar.close === openingRange.low
    }
  }

  const prevBar = causalBarsByMinute.get(sessionOpenMs + (lastCompletedMinute - 1) * MINUTE_MS)
  const latestBar = causalBarsByMinute.get(sessionOpenMs + lastCompletedMinute * MINUTE_MS)
  if (prevBar === undefined || latestBar === undefined) {
    return Result.fail({ reason: 'MISSING_CONFIRMATION_BAR', detail: 'Confirmation pair incomplete' })
  }
  if (longStreak === OPENING_RANGE_CONFIRMATION_BARS) {
    return Result.succeed({
      direction: 'LONG',
      confirmationBars: [prevBar, latestBar],
      consecutiveBreakoutBars: longStreak,
      latestClose: latestBar.close,
    })
  }
  if (shortStreak === OPENING_RANGE_CONFIRMATION_BARS) {
    return Result.succeed({
      direction: 'SHORT',
      confirmationBars: [prevBar, latestBar],
      consecutiveBreakoutBars: shortStreak,
      latestClose: latestBar.close,
    })
  }
  if (longStreak > OPENING_RANGE_CONFIRMATION_BARS) {
    return Result.fail({
      reason: 'BREAKOUT_ALREADY_CONFIRMED',
      detail: `LONG breakout already confirmed on an earlier bar (streak=${longStreak}; proposals emit only on onset streak=${OPENING_RANGE_CONFIRMATION_BARS})`,
    })
  }
  if (shortStreak > OPENING_RANGE_CONFIRMATION_BARS) {
    return Result.fail({
      reason: 'BREAKOUT_ALREADY_CONFIRMED',
      detail: `SHORT breakout already confirmed on an earlier bar (streak=${shortStreak}; proposals emit only on onset streak=${OPENING_RANGE_CONFIRMATION_BARS})`,
    })
  }
  if (lastResetByEquality) {
    return Result.fail({
      reason: 'EQUALITY_RESET',
      detail: `Close equaled opening-range boundary (${latestBar.close}) and reset confirmation`,
    })
  }
  return Result.fail({
    reason: 'NO_CONFIRMED_BREAKOUT',
    detail: `No two consecutive strict closes outside [${openingRange.low}, ${openingRange.high}]`,
  })
}

const classifySessionWindowBucket = (
  windowEndMs: number,
  sessionOpenMs: number,
  sessionCloseMs: number,
): BreakoutSessionWindowBucket => {
  if ((windowEndMs - sessionOpenMs) / MINUTE_MS <= 60) return 'OPENING_BREAKOUT'
  if ((sessionCloseMs - windowEndMs) / MINUTE_MS <= 60) return 'LATE_SESSION'
  return 'MIDDAY'
}

const resolveRegularSession = (
  calendar: MarketHours,
  sessionDate: IsoDate,
): Result.Result<{ readonly openMs: number; readonly closeMs: number }, string> => {
  if (isContinuousMarket(calendar)) {
    return Result.fail('Opening-range breakout requires an exchange-session equity calendar')
  }
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)
  if (session === undefined) return Result.fail(`No regular equity session found for ${sessionDate}`)
  const openMs = parseUtcMillis(session.openAt)
  const closeMs = parseUtcMillis(session.closeAt)
  if (openMs === undefined || closeMs === undefined || openMs >= closeMs) {
    return Result.fail(`Invalid regular equity session bounds for ${sessionDate}`)
  }
  return Result.succeed({ openMs, closeMs })
}

const abstain = (
  setupRef: SetupVersion,
  observedAt: string,
  reason: OpeningRangeAbstentionReason,
  detail: string,
  exclusions: readonly OpeningRangeExclusion[],
): OpeningRangeEvaluationResult =>
  freezeEvidence({ kind: 'ABSTENTION', setupRef, observedAt, reason, detail, exclusions })

/** Computes required buying power in micros: 100% notional for LONG, 150% Reg-T initial margin for SHORT. */
export const requiredOpeningRangeBuyingPowerMicros = (direction: BreakoutDirection, notionalMicros: bigint): bigint =>
  direction === 'SHORT' ? (notionalMicros * 3n + 1n) / 2n : notionalMicros

export const evaluateOpeningRangeBreakout = (
  setupRef: SetupVersion,
  params: OpeningRangeBreakoutParameters,
  input: OpeningRangeEvaluationInput,
): OpeningRangeEvaluationResult => {
  const sessionResult = resolveRegularSession(input.calendar, input.sessionDate)
  if (Result.isFailure(sessionResult)) {
    return abstain(setupRef, input.observedAt, 'INVALID_SESSION_CALENDAR', sessionResult.failure, [])
  }
  const { openMs, closeMs } = sessionResult.success
  const observedAtMs = parseUtcMillis(input.observedAt)
  if (observedAtMs === undefined) {
    return abstain(setupRef, input.observedAt, 'INVALID_SESSION_CALENDAR', 'Invalid observedAt timestamp', [])
  }

  const firstEvalMs =
    openMs + (OPENING_RANGE_MINUTES + OPENING_RANGE_CONFIRMATION_BARS) * MINUTE_MS + params.decisionDelaySeconds * 1000
  if (observedAtMs < firstEvalMs) {
    return abstain(
      setupRef,
      input.observedAt,
      'BEFORE_FIRST_EVALUATION',
      `First evaluation allowed at ${utcInstantFromEpochMillis(firstEvalMs)}`,
      [],
    )
  }

  const entryCutoffMs = closeMs - params.entryCutoffMinutesBeforeClose * MINUTE_MS
  if (observedAtMs >= entryCutoffMs) {
    return abstain(
      setupRef,
      input.observedAt,
      'AFTER_ENTRY_CUTOFF',
      `Entry cutoff reached at ${utcInstantFromEpochMillis(entryCutoffMs)}`,
      [],
    )
  }

  const sessionFlattenMs = closeMs - params.flattenBeforeCloseMinutes * MINUTE_MS
  const sessionFlattenAt = utcInstantFromEpochMillis(sessionFlattenMs)
  const rawMaxHoldAt = jevMaximumHoldDueAt(input.observedAt, params.maximumHoldingMinutes)
  const maxHoldMs = Math.min(parseUtcMillis(rawMaxHoldAt) ?? sessionFlattenMs, sessionFlattenMs)
  if (maxHoldMs - observedAtMs < params.minimumRemainingHoldMinutes * MINUTE_MS) {
    return abstain(
      setupRef,
      input.observedAt,
      'AFTER_ENTRY_CUTOFF',
      'Remaining session time below minimum holding duration',
      [],
    )
  }
  const maximumHoldExitAt = utcInstantFromEpochMillis(maxHoldMs)

  const windowEndMs = jevSignalWindowEndMs(observedAtMs, { decisionDelaySeconds: params.decisionDelaySeconds })
  const windowEndAt = utcInstantFromEpochMillis(windowEndMs)
  const expectedFirstWindowEndMs =
    openMs + (OPENING_RANGE_MINUTES + OPENING_RANGE_CONFIRMATION_BARS) * jevSignalIntervalMs
  if (windowEndMs < expectedFirstWindowEndMs) {
    return abstain(
      setupRef,
      input.observedAt,
      'BEFORE_FIRST_EVALUATION',
      `Completed window ${windowEndAt} precedes ${utcInstantFromEpochMillis(expectedFirstWindowEndMs)}`,
      [],
    )
  }

  const notionalMicros = usdToNotionalMicros(input.funding.targetOrderNotionalUsd)
  const availableBuyingPower = /^[0-9]+$/.test(input.funding.availableBuyingPowerMicros)
    ? BigInt(input.funding.availableBuyingPowerMicros)
    : null
  const minNotional = /^[0-9]+$/.test(input.funding.minimumOrderNotionalMicros)
    ? BigInt(input.funding.minimumOrderNotionalMicros)
    : null
  const occupiedSet = new Set(input.funding.occupiedSymbols)
  const occupiedCount = occupiedSet.size
  let remainingPositionSlots = Number.isFinite(input.funding.maxConcurrentPositions)
    ? Math.max(0, Math.floor(input.funding.maxConcurrentPositions) - occupiedCount)
    : 0
  let remainingBuyingPower = availableBuyingPower
  const shortEligibleSet = new Set(input.funding.shortEligibleSymbols)
  const incompleteSet = new Set(input.reentry.sessionIncompleteSymbols)
  const sortedCandidates = [...new Set(params.candidateSymbols)].sort(compareCodePoint)

  const proposals: OpeningRangeProposal[] = []
  const exclusions: OpeningRangeExclusion[] = []

  for (const symbol of sortedCandidates) {
    const activePause = isPausedDuringInterval(input.pauses, symbol, observedAtMs, observedAtMs + 1)
    if (activePause !== undefined) {
      exclusions.push({ symbol, reason: 'MARKET_PAUSE', detail: `Pause active: ${activePause.reason}` })
      continue
    }
    const openingRangePause = isPausedDuringInterval(
      input.pauses,
      symbol,
      openMs,
      openMs + OPENING_RANGE_MINUTES * MINUTE_MS,
    )
    if (openingRangePause !== undefined) {
      exclusions.push({
        symbol,
        reason: 'MARKET_PAUSE',
        detail: `Pause ${openingRangePause.reason} overlapped opening range`,
      })
      continue
    }
    const causalBars = selectCausalCompletedBars(input.bars, symbol, openMs, windowEndMs, input.observedAt)
    const openingRangeResult = computeCausalOpeningRange(causalBars, openMs, input.sessionDate, symbol)
    if (Result.isFailure(openingRangeResult)) {
      exclusions.push({ symbol, ...openingRangeResult.failure })
      continue
    }
    const frozenRange = openingRangeResult.success
    const confirmationResult = evaluateBreakoutStreak({
      causalBarsByMinute: causalBars,
      openingRange: frozenRange,
      sessionOpenMs: openMs,
      windowEndMs,
      ...(input.pauses === undefined ? {} : { pauses: input.pauses }),
      symbol,
    })
    if (Result.isFailure(confirmationResult)) {
      exclusions.push({ symbol, ...confirmationResult.failure })
      continue
    }
    const confirmation = confirmationResult.success

    if (occupiedSet.has(symbol)) {
      exclusions.push({ symbol, reason: 'OCCUPIED_SYMBOL', detail: `${symbol} is already occupied` })
      continue
    }
    if (remainingPositionSlots <= 0) {
      const heldAndAdmitted = occupiedCount + proposals.length
      exclusions.push({
        symbol,
        reason: 'MAX_POSITIONS_REACHED',
        detail: `Account already holds or admitted ${heldAndAdmitted}/${input.funding.maxConcurrentPositions} positions`,
      })
      continue
    }
    if (confirmation.direction === 'SHORT' && !shortEligibleSet.has(symbol)) {
      exclusions.push({ symbol, reason: 'SHORT_NOT_ELIGIBLE', detail: `${symbol} is not short-eligible` })
      continue
    }
    if (incompleteSet.has(symbol)) {
      exclusions.push({ symbol, reason: 'REENTRY_BLOCKED', detail: `${symbol} has incomplete prior fills` })
      continue
    }
    const reentry = evaluateSessionReentryGate({
      symbol,
      side: confirmation.direction,
      evaluatedAt: input.observedAt,
      closedRoundTrips: input.reentry.sessionClosedRoundTrips,
      ...(input.reentry.policy === undefined ? {} : { policy: input.reentry.policy }),
    })
    if (!reentry.admitted) {
      exclusions.push({
        symbol,
        reason: 'REENTRY_BLOCKED',
        detail: `Session reentry blocked: ${reentry.reason ?? 'UNKNOWN'}`,
      })
      continue
    }

    const quote = input.latestQuotes[symbol]
    if (
      quote === undefined ||
      !jevEntryQuoteIsFresh(
        { eventAt: quote.eventAt, ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }) },
        input.observedAt,
        params.maximumQuoteAgeMs,
      )
    ) {
      exclusions.push({ symbol, reason: 'STALE_OR_MISSING_QUOTE', detail: `No fresh quote for ${symbol}` })
      continue
    }
    const spreadBps = computeQuoteSpreadBps(quote)
    if (spreadBps === null || spreadBps > params.maximumSpreadBps) {
      exclusions.push({
        symbol,
        reason: 'WIDE_SPREAD',
        detail: `Spread ${spreadBps === null ? 'invalid' : `${round2(spreadBps)}bp`} exceeds ${params.maximumSpreadBps}bp`,
      })
      continue
    }
    const requiredBuyingPowerMicros = requiredOpeningRangeBuyingPowerMicros(confirmation.direction, notionalMicros)
    if (
      remainingBuyingPower === null ||
      minNotional === null ||
      notionalMicros <= 0n ||
      notionalMicros < minNotional ||
      remainingBuyingPower < requiredBuyingPowerMicros
    ) {
      exclusions.push({
        symbol,
        reason: 'INSUFFICIENT_FUNDING',
        detail: `Remaining buying power ${remainingBuyingPower === null ? input.funding.availableBuyingPowerMicros : remainingBuyingPower.toString()} insufficient for ${confirmation.direction} required ${requiredBuyingPowerMicros.toString()}`,
      })
      continue
    }

    const referencePrice = confirmation.direction === 'LONG' ? quote.askPrice : quote.bidPrice
    const refPriceMicros = priceNumberToMicros(referencePrice, 'referencePrice', 'NEAREST')
    const bracketMicros = Result.isSuccess(refPriceMicros)
      ? planXenonProtectiveBracket({
          symbol,
          side: confirmation.direction,
          refPriceMicros: refPriceMicros.success,
          stopBps: Math.round(params.protectiveStopBps),
          stopLimitSlippageBps: Math.round(params.stopLimitSlippageBps),
          entryLimitSlippageBps: Math.round(params.entryLimitSlippageBps),
          safetyTakeProfitBps: Math.round(params.profitTargetBps),
        })
      : null
    if (bracketMicros === null) {
      exclusions.push({ symbol, reason: 'INVALID_BRACKET', detail: `Could not plan bracket for ${symbol}` })
      continue
    }

    const rangeWidthBps = round2(((frozenRange.high - frozenRange.low) / frozenRange.open) * 10_000)
    const extensionBeyondRangeBps =
      confirmation.direction === 'LONG'
        ? round2(((confirmation.latestClose - frozenRange.high) / frozenRange.high) * 10_000)
        : round2(((frozenRange.low - confirmation.latestClose) / frozenRange.low) * 10_000)
    const priorClosedRoundTrips = input.reentry.sessionClosedRoundTrips.filter((trip) => trip.symbol === symbol).length
    const chartWindow = extractOpeningRangeChartWindow(causalBars, windowEndMs)
    const vwapEvidence = computeOpeningRangeVwapEvidence(
      chartWindow.sessionVwap,
      confirmation.latestClose,
      confirmation.direction,
    )
    const orderFlowEvidence = computeOpeningRangeOrderFlowEvidence(
      confirmation.confirmationBars,
      quote,
      confirmation.direction,
    )
    const rvolEvidence = computeOpeningRangeRvolEvidence(causalBars, confirmation.confirmationBars, openMs)

    proposals.push({
      setupRef,
      symbol,
      side: confirmation.direction,
      role: 'DIRECTIONAL_CORE',
      direction: confirmation.direction,
      tag: confirmation.direction === 'LONG' ? OPENING_RANGE_TAGS.long : OPENING_RANGE_TAGS.short,
      notionalUsd: input.funding.targetOrderNotionalUsd,
      notionalMicros,
      bracketMicros,
      facts: {
        symbol,
        direction: confirmation.direction,
        sessionDate: input.sessionDate,
        observedAt: input.observedAt,
        windowEndAt,
        frozenRange,
        confirmationBars: confirmation.confirmationBars,
        consecutiveBreakoutBars: confirmation.consecutiveBreakoutBars,
        latestClose: confirmation.latestClose,
        extensionBeyondRangeBps,
        rangeWidthBps,
        spreadBps: round2(spreadBps),
        volumeRatioBucket: rvolEvidence.volumeRatioBucket,
        sessionWindowBucket: classifySessionWindowBucket(windowEndMs, openMs, closeMs),
        priorClosedRoundTrips,
        bracketMicros,
        maximumHoldExitAt,
        sessionFlattenAt,
        chartBars: chartWindow.chartBars,
        ...(chartWindow.visibleSessionVwap === undefined ? {} : { visibleSessionVwap: chartWindow.visibleSessionVwap }),
        vwapEvidence,
        orderFlowEvidence,
        rvolEvidence,
      },
    })
    remainingPositionSlots -= 1
    remainingBuyingPower -= requiredBuyingPowerMicros
  }

  if (proposals.length === 0) {
    return abstain(
      setupRef,
      input.observedAt,
      'NO_ELIGIBLE_CANDIDATES',
      'No symbols satisfied causal opening-range breakout and funding criteria',
      exclusions,
    )
  }
  return freezeEvidence({
    kind: 'PROPOSAL',
    setupRef,
    observedAt: input.observedAt,
    windowEndAt,
    proposals,
    exclusions,
  })
}

/** Projects evaluated ORB proposals into generic PR #18054 `ProposalBatch` records for shared conflict resolution. */
export const toOpeningRangeProposalBatches = (
  evaluation: Extract<OpeningRangeEvaluationResult, { readonly kind: 'PROPOSAL' }>,
  priority: number,
): readonly ProposalBatch<OpeningRangeProposal>[] =>
  freezeEvidence(
    evaluation.proposals.map((proposal) => ({
      kind: 'PROPOSAL' as const,
      setupRef: proposal.setupRef,
      groupKey: `${proposal.setupRef.setupId}:${proposal.symbol}:${proposal.tag}`,
      priority,
      requiresCompletePair: false,
      legs: [proposal],
    })),
  )

const classifyDepthInsideRange = (
  direction: BreakoutDirection,
  close: number,
  range: FrozenOpeningRange,
): { readonly posture: RangePosture; readonly depth: DepthInsideRangeBucket } => {
  const width = range.high - range.low
  if (direction === 'LONG') {
    if (close < range.low) return { posture: 'BROKEN_THROUGH_RANGE', depth: 'BEYOND_OPPOSITE_EDGE' }
    const penetration = (range.high - close) / width
    if (penetration < 0.25) return { posture: 'RETURNED_INSIDE_RANGE', depth: 'SHALLOW_EDGE' }
    if (penetration < 0.6) return { posture: 'RETURNED_INSIDE_RANGE', depth: 'MID_BAND' }
    return { posture: 'RETURNED_INSIDE_RANGE', depth: 'DEEP_OPPOSITE_HALF' }
  }
  if (close > range.high) return { posture: 'BROKEN_THROUGH_RANGE', depth: 'BEYOND_OPPOSITE_EDGE' }
  const penetration = (close - range.low) / width
  if (penetration < 0.25) return { posture: 'RETURNED_INSIDE_RANGE', depth: 'SHALLOW_EDGE' }
  if (penetration < 0.6) return { posture: 'RETURNED_INSIDE_RANGE', depth: 'MID_BAND' }
  return { posture: 'RETURNED_INSIDE_RANGE', depth: 'DEEP_OPPOSITE_HALF' }
}

/**
 * Evaluates a management checkpoint strictly against the decision-frozen opening range.
 * Mandatory stop, target, and deadline enforcement stays in Bayn's shared `src/jev/exit.ts` path.
 */
export const evaluateFrozenRangeReentryCheckpoint = (input: {
  readonly frozenRange: FrozenOpeningRange
  readonly direction: BreakoutDirection
  readonly openedAt: string
  readonly fillPriceMicros: string
  readonly stopPriceMicros?: string
  readonly stopDistanceBps?: number
  readonly maximumHoldExitAt: string
  readonly maximumQuoteAgeMs: number
  readonly decisionDelaySeconds: 1 | 2
  readonly observedAt: string
  readonly calendar: MarketHours
  readonly bars: readonly OpeningRangeBar[]
  readonly quote: OpeningRangeQuote | undefined
}): OpeningRangeCheckpointResult => {
  const sessionResult = resolveRegularSession(input.calendar, input.frozenRange.sessionDate)
  if (Result.isFailure(sessionResult)) return { kind: 'UNAVAILABLE', detail: sessionResult.failure }
  const observedAtMs = parseUtcMillis(input.observedAt)
  const openedAtMs = parseUtcMillis(input.openedAt)
  const maxHoldMs = parseUtcMillis(input.maximumHoldExitAt)
  if (observedAtMs === undefined || openedAtMs === undefined || maxHoldMs === undefined || observedAtMs <= openedAtMs) {
    return { kind: 'UNAVAILABLE', detail: 'Invalid checkpoint timestamps' }
  }
  const checkpointMinuteEndMs = jevSignalWindowEndMs(observedAtMs, {
    decisionDelaySeconds: input.decisionDelaySeconds,
  })
  const checkpointBarStartMs = checkpointMinuteEndMs - MINUTE_MS
  if (checkpointBarStartMs < openedAtMs) {
    return { kind: 'UNAVAILABLE', detail: 'No completed post-fill bar available yet' }
  }
  const causalBars = selectCausalCompletedBars(
    input.bars,
    input.frozenRange.symbol,
    sessionResult.success.openMs,
    checkpointMinuteEndMs,
    input.observedAt,
  )
  const bar = causalBars.get(checkpointBarStartMs)
  if (bar === undefined) {
    return {
      kind: 'UNAVAILABLE',
      detail: `Missing checkpoint bar at ${utcInstantFromEpochMillis(checkpointBarStartMs)}`,
    }
  }
  if (
    input.quote === undefined ||
    !jevEntryQuoteIsFresh(
      {
        eventAt: input.quote.eventAt,
        ...(input.quote.ingestedAt === undefined ? {} : { ingestedAt: input.quote.ingestedAt }),
      },
      input.observedAt,
      input.maximumQuoteAgeMs,
    )
  ) {
    return { kind: 'UNAVAILABLE', detail: `No fresh quote for ${input.frozenRange.symbol}` }
  }
  const spreadBps = computeQuoteSpreadBps(input.quote)
  if (spreadBps === null) return { kind: 'UNAVAILABLE', detail: 'Invalid quote spread' }

  const stayedOutside =
    input.direction === 'LONG' ? bar.close >= input.frozenRange.high : bar.close <= input.frozenRange.low
  if (stayedOutside) return { kind: 'HOLD_OUTSIDE_RANGE' }

  const { posture, depth } = classifyDepthInsideRange(input.direction, bar.close, input.frozenRange)
  const executable = input.direction === 'LONG' ? input.quote.bidPrice : input.quote.askPrice
  const fillPrice = Number(BigInt(input.fillPriceMicros)) / 1_000_000
  const pnlBps =
    fillPrice > 0
      ? input.direction === 'LONG'
        ? ((executable - fillPrice) / fillPrice) * 10_000
        : ((fillPrice - executable) / fillPrice) * 10_000
      : 0
  const unrealizedPosture: UnrealizedPosture = pnlBps >= 5 ? 'PROFITABLE' : pnlBps <= -5 ? 'ADVERSE' : 'FLAT'
  const spreadCondition: SpreadCondition = spreadBps <= 5 ? 'TIGHT' : spreadBps <= 15 ? 'NORMAL' : 'WIDE'
  const totalHold = maxHoldMs - openedAtMs
  const progress = totalHold > 0 ? (observedAtMs - openedAtMs) / totalHold : 1
  const holdStage: HoldStage = progress < 0.33 ? 'EARLY' : progress < 0.66 ? 'MID' : 'LATE'
  const rangeWidthBps = round2(((input.frozenRange.high - input.frozenRange.low) / input.frozenRange.open) * 10_000)
  const reentryPenetrationBps =
    input.direction === 'LONG'
      ? round2(((input.frozenRange.high - bar.close) / input.frozenRange.high) * 10_000)
      : round2(((bar.close - input.frozenRange.low) / input.frozenRange.low) * 10_000)
  const chartWindow = extractOpeningRangeChartWindow(causalBars, checkpointMinuteEndMs)
  const recentCheckpointBars: OpeningRangeBar[] = []
  for (let offset = 2; offset >= 0; offset -= 1) {
    const recentBar = causalBars.get(checkpointBarStartMs - offset * MINUTE_MS)
    if (recentBar !== undefined) recentCheckpointBars.push(recentBar)
  }
  const vwapEvidence = computeOpeningRangeVwapEvidence(chartWindow.sessionVwap, bar.close, input.direction)
  const orderFlowEvidence = computeOpeningRangeOrderFlowEvidence(recentCheckpointBars, input.quote, input.direction)
  const rvolEvidence = computeOpeningRangeRvolEvidence(causalBars, recentCheckpointBars, sessionResult.success.openMs)

  return freezeEvidence({
    kind: 'CHECKPOINT',
    facts: {
      symbol: input.frozenRange.symbol,
      direction: input.direction,
      observedAt: input.observedAt,
      checkpointMinuteEndAt: utcInstantFromEpochMillis(checkpointMinuteEndMs),
      frozenRange: input.frozenRange,
      checkpointClose: bar.close,
      rangePosture: posture,
      depthInsideRangeBucket: depth,
      unrealizedPosture,
      spreadCondition,
      holdStage,
      rangeWidthBps,
      reentryPenetrationBps,
      fillPriceMicros: input.fillPriceMicros,
      ...(input.stopPriceMicros === undefined ? {} : { stopPriceMicros: input.stopPriceMicros }),
      ...(input.stopDistanceBps === undefined ? {} : { stopDistanceBps: input.stopDistanceBps }),
      chartBars: chartWindow.chartBars,
      ...(chartWindow.visibleSessionVwap === undefined ? {} : { visibleSessionVwap: chartWindow.visibleSessionVwap }),
      vwapEvidence,
      orderFlowEvidence,
      rvolEvidence,
    },
  })
}
