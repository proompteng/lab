import { Result } from 'effect'

import { compareCodePoint } from '../../../compare'
import { canonicalHashV1Result } from '../../../hash'
import { freezeEvidence } from '../../../immutable-evidence'
import { currentEquityUniverse, sp100EntrySymbols } from '../../../strategy/intraday-market'
import { XENON_ORDER_TAGS } from '../../../strategy/xenon-intraday-core/signals'
import { operationalReliabilityPolicy } from '../../../system-assessment/operational-period'
import { JevAcceptanceVersion } from '../../acceptance'
import type { VisualBar } from '../../chart-evidence'
import { JevContractError, type JevRequest } from '../../contract'
import {
  compileServingPolicy,
  decodeVerifiedSetupBuilderIdentity,
  defaultExitAdviceManagementRule,
  incumbentXenonServingPolicy,
  type AnySetupDefinition,
  type CandidateSelectionExclusion,
  type CompiledServingPolicy,
  type DispatchedEntryDecision,
  type DispatchedExitDecision,
  type DispatchedSetupProposalLeg,
  type ProposalBatch,
  type SessionSchedule,
  type SetupDefinition,
  type SetupManagementCheckpointInput,
  type SetupManagementCheckpointResult,
  type SetupProposalContext,
  type SetupProposalEvaluation,
  type SetupVersion,
  type SetupWorkflowAdapter,
  type VerifiedAnswer,
} from '../index'
import rawBuilderRevision from './builder-revision.json'
import {
  OPENING_RANGE_FIRST_COMPLETED_MINUTE,
  OPENING_RANGE_MINUTES,
  OPENING_RANGE_TAGS,
  evaluateFrozenRangeReentryCheckpoint,
  evaluateOpeningRangeBreakout,
  toOpeningRangeProposalBatches,
  type FrozenOpeningRange,
  type OpeningRangeBar,
  type OpeningRangeBreakoutParameters,
  type OpeningRangeEntryFacts,
  type OpeningRangeExclusionReason,
  type OpeningRangeManagementFacts,
  type OpeningRangeOrderFlowEvidence,
  type OpeningRangeRvolEvidence,
  type OpeningRangeTag,
  type OpeningRangeVwapEvidence,
} from './breakout'
import {
  OPENING_RANGE_ENTRY_QUESTIONS,
  OPENING_RANGE_EXIT_QUESTIONS,
  createOpeningRangeEntryRule,
  createOpeningRangeExitRule,
  type BuiltOpeningRangeJevRequest,
  type OpeningRangeEntryJudgment,
  type OpeningRangeExitJudgment,
} from './jev-rules'

export const OPENING_RANGE_BREAKOUT_SETUP_ID = 'opening-range-breakout' as const
export const OPENING_RANGE_BREAKOUT_FAMILY = 'OPENING_RANGE_BREAKOUT' as const
export const OPENING_RANGE_BREAKOUT_VERSION = '1.0.0' as const

const openingRangeBreakoutBuilderIdentity = decodeVerifiedSetupBuilderIdentity(
  rawBuilderRevision,
  OPENING_RANGE_BREAKOUT_SETUP_ID,
)

export interface OpeningRangeBreakoutSetupDefinition extends SetupDefinition<
  OpeningRangeEntryFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeEntryFacts,
  OpeningRangeEntryJudgment,
  OpeningRangeManagementFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeManagementFacts,
  OpeningRangeExitJudgment,
  JevRequest,
  JevRequest
> {
  readonly tags: readonly OpeningRangeTag[]
}

const hashCanonical = (label: string, value: unknown): string => {
  const hashed = canonicalHashV1Result(value)
  if (Result.isFailure(hashed)) throw new Error(`Failed to hash ${label}`)
  return hashed.success
}

export const defaultOpeningRangeBreakoutParameters: OpeningRangeBreakoutParameters = freezeEvidence({
  candidateSymbols: [...sp100EntrySymbols]
    .filter((symbol) => currentEquityUniverse.symbols.includes(symbol))
    .sort(compareCodePoint),
  decisionDelaySeconds: 1,
  entryCutoffMinutesBeforeClose: 15,
  flattenBeforeCloseMinutes: 5,
  maximumHoldingMinutes: 90,
  minimumRemainingHoldMinutes: 5,
  maximumQuoteAgeMs: 5_000,
  maximumSpreadBps: 25,
  protectiveStopBps: 60,
  stopLimitSlippageBps: 15,
  entryLimitSlippageBps: 10,
  profitTargetBps: 120,
  minEntryIdentifiableMicros: '700000',
  minEntryConvictionMicros: '600000',
  minEntryStructureProbMicros: '550000',
  maxEntryFalseBreakoutMicros: '400000',
  minExitIdentifiableMicros: '700000',
  minExitFailureConfirmedMicros: '650000',
  minExitFailedBreakoutProbMicros: '550000',
})

const OPENING_RANGE_BEHAVIOR_MATERIAL = Object.freeze({
  setupId: OPENING_RANGE_BREAKOUT_SETUP_ID,
  family: OPENING_RANGE_BREAKOUT_FAMILY,
  version: OPENING_RANGE_BREAKOUT_VERSION,
  openingRangeMinutes: OPENING_RANGE_MINUTES,
  confirmationBars: 2,
  equalityRule: 'RESET_STREAK',
  exitTrigger: 'RETURN_INSIDE_FROZEN_RANGE_JEV_CONFIRMATION',
  mandatoryProtection: 'SHARED_BAYN_EXIT_AND_DEADLINES',
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isDecimalString = (value: unknown): value is string => typeof value === 'string' && /^[0-9]+$/.test(value)

const isPositiveDecimalString = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]*$/.test(value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const verifyFrozenOpeningRange = (raw: unknown): Result.Result<FrozenOpeningRange, JevContractError> => {
  if (!isRecord(raw)) {
    return Result.fail(new JevContractError({ message: 'Invalid ORB frozenRange payload' }))
  }
  const { symbol, sessionDate, windowStartAt, windowEndAt, open, high, low, close, barCount, rangeHash } = raw
  if (
    typeof symbol !== 'string' ||
    typeof sessionDate !== 'string' ||
    typeof windowStartAt !== 'string' ||
    typeof windowEndAt !== 'string' ||
    !isFiniteNumber(open) ||
    !isFiniteNumber(high) ||
    !isFiniteNumber(low) ||
    !isFiniteNumber(close) ||
    barCount !== OPENING_RANGE_MINUTES ||
    typeof rangeHash !== 'string'
  ) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB frozenRange fields' }))
  }
  const material = { symbol, sessionDate, windowStartAt, windowEndAt, open, high, low, close, barCount }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed) || hashed.success !== rangeHash) {
    return Result.fail(new JevContractError({ message: 'ORB frozenRange hash does not reproduce' }))
  }
  return Result.succeed(freezeEvidence({ ...material, rangeHash }) as FrozenOpeningRange)
}

const isOpeningRangeBar = (raw: unknown): raw is OpeningRangeBar =>
  isRecord(raw) &&
  typeof raw['symbol'] === 'string' &&
  typeof raw['eventAt'] === 'string' &&
  typeof raw['ingestedAt'] === 'string' &&
  (raw['channel'] === 'bars' || raw['channel'] === 'updatedBars') &&
  typeof raw['final'] === 'boolean' &&
  isFiniteNumber(raw['open']) &&
  isFiniteNumber(raw['high']) &&
  isFiniteNumber(raw['low']) &&
  isFiniteNumber(raw['close']) &&
  isFiniteNumber(raw['volume'])

const isVisualBar = (raw: unknown): raw is VisualBar =>
  isRecord(raw) &&
  typeof raw['minuteBeforeWindowEnd'] === 'number' &&
  Number.isInteger(raw['minuteBeforeWindowEnd']) &&
  raw['minuteBeforeWindowEnd'] >= 1 &&
  raw['minuteBeforeWindowEnd'] <= 120 &&
  isFiniteNumber(raw['open']) &&
  isFiniteNumber(raw['high']) &&
  isFiniteNumber(raw['low']) &&
  isFiniteNumber(raw['close']) &&
  isFiniteNumber(raw['volume']) &&
  raw['open'] > 0 &&
  raw['high'] > 0 &&
  raw['low'] > 0 &&
  raw['close'] > 0 &&
  raw['volume'] >= 0 &&
  raw['high'] >= Math.max(raw['open'], raw['close'], raw['low']) &&
  raw['low'] <= Math.min(raw['open'], raw['close'])

const isNullableFiniteNumber = (value: unknown): value is number | null => value === null || isFiniteNumber(value)

const decodeOptionalChartBars = (raw: unknown): Result.Result<readonly VisualBar[] | undefined, JevContractError> => {
  if (raw === undefined) return Result.succeed(undefined)
  if (!Array.isArray(raw) || raw.length > 120) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB chartBars payload' }))
  }
  const bars: VisualBar[] = []
  let previousMinute = Number.POSITIVE_INFINITY
  for (const item of raw) {
    if (!isVisualBar(item) || item.minuteBeforeWindowEnd >= previousMinute) {
      return Result.fail(new JevContractError({ message: 'Malformed or unordered ORB chartBars entry' }))
    }
    previousMinute = item.minuteBeforeWindowEnd
    bars.push({
      minuteBeforeWindowEnd: item.minuteBeforeWindowEnd,
      open: item.open,
      high: item.high,
      low: item.low,
      close: item.close,
      volume: item.volume,
    })
  }
  return Result.succeed(bars)
}

const decodeOptionalVisibleSessionVwap = (
  raw: unknown,
  chartBars: readonly VisualBar[] | undefined,
): Result.Result<readonly number[] | undefined, JevContractError> => {
  if (raw === undefined) return Result.succeed(undefined)
  if (!Array.isArray(raw) || raw.length > 120 || chartBars === undefined || raw.length !== chartBars.length) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB visibleSessionVwap payload' }))
  }
  const series: number[] = []
  for (const entry of raw) {
    if (!isFiniteNumber(entry) || entry <= 0) {
      return Result.fail(new JevContractError({ message: 'Invalid ORB visibleSessionVwap entry' }))
    }
    series.push(entry)
  }
  return Result.succeed(series)
}

const VWAP_SIDES: ReadonlySet<string> = new Set(['ABOVE_VWAP', 'AT_VWAP', 'BELOW_VWAP', 'UNAVAILABLE'])
const VWAP_POSTURES: ReadonlySet<string> = new Set(['FAVORABLE', 'AT_VWAP', 'ADVERSE', 'UNAVAILABLE'])
const VWAP_DISTANCE_BANDS: ReadonlySet<string> = new Set([
  'FAR_ADVERSE',
  'MODERATE_ADVERSE',
  'SLIGHT_ADVERSE',
  'AT_VWAP',
  'SLIGHT_FAVORABLE',
  'MODERATE_FAVORABLE',
  'FAR_FAVORABLE',
  'UNAVAILABLE',
])
const CANDLE_CLOSE_LOCATION_POSTURES: ReadonlySet<string> = new Set([
  'STRONG_FAVORABLE',
  'FAVORABLE',
  'BALANCED',
  'ADVERSE',
  'STRONG_ADVERSE',
  'UNAVAILABLE',
])
const QUOTE_DEPTH_BALANCES: ReadonlySet<string> = new Set([
  'FAVORABLE_HEAVY',
  'FAVORABLE_LEAN',
  'BALANCED',
  'ADVERSE_LEAN',
  'ADVERSE_HEAVY',
  'UNAVAILABLE',
])
const BAR_PATHS: ReadonlySet<string> = new Set([
  'FAVORABLE_ACCELERATING',
  'FAVORABLE_STEADY',
  'MIXED_CHOP',
  'ADVERSE_REVERSAL',
  'UNAVAILABLE',
])
const RVOL_TIERS: ReadonlySet<string> = new Set([
  'ZERO_VOLUME',
  'DRY',
  'LIGHT',
  'NORMAL',
  'ELEVATED',
  'SURGE',
  'UNAVAILABLE',
])

const decodeOptionalVwapEvidence = (
  raw: unknown,
): Result.Result<OpeningRangeVwapEvidence | undefined, JevContractError> => {
  if (raw === undefined) return Result.succeed(undefined)
  if (
    !isRecord(raw) ||
    !isNullableFiniteNumber(raw['sessionVwap']) ||
    !isNullableFiniteNumber(raw['priceVsVwapBps']) ||
    typeof raw['side'] !== 'string' ||
    !VWAP_SIDES.has(raw['side']) ||
    typeof raw['posture'] !== 'string' ||
    !VWAP_POSTURES.has(raw['posture']) ||
    typeof raw['distanceBand'] !== 'string' ||
    !VWAP_DISTANCE_BANDS.has(raw['distanceBand'])
  ) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB vwapEvidence payload' }))
  }
  return Result.succeed({
    sessionVwap: raw['sessionVwap'],
    priceVsVwapBps: raw['priceVsVwapBps'],
    side: raw['side'] as OpeningRangeVwapEvidence['side'],
    posture: raw['posture'] as OpeningRangeVwapEvidence['posture'],
    distanceBand: raw['distanceBand'] as OpeningRangeVwapEvidence['distanceBand'],
  })
}

const LEGACY_ORDER_FLOW_KEYS = [
  'buyVolume',
  'sellVolume',
  'netVolumeDelta',
  'directionalImbalanceRatio',
  'barImbalancePosture',
] as const

const decodeOptionalOrderFlowEvidence = (
  raw: unknown,
): Result.Result<OpeningRangeOrderFlowEvidence | undefined, JevContractError> => {
  if (raw === undefined) return Result.succeed(undefined)
  if (!isRecord(raw)) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB orderFlowEvidence payload' }))
  }
  if (LEGACY_ORDER_FLOW_KEYS.some((key) => Object.prototype.hasOwnProperty.call(raw, key))) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB orderFlowEvidence payload' }))
  }
  const candleCloseLocationPosture = raw['candleCloseLocationPosture']
  const candleCloseLocationRatio = raw['candleCloseLocationRatio']
  const quoteDepthAvailability = raw['quoteDepthAvailability']
  const quoteDepthImbalanceRatio = raw['quoteDepthImbalanceRatio']
  const quoteDepthBalance = raw['quoteDepthBalance']
  const recentBarPath = raw['recentBarPath']
  if (
    raw['availability'] !== 'UNAVAILABLE' ||
    raw['tradeSideFlowAvailability'] !== 'UNAVAILABLE' ||
    typeof candleCloseLocationPosture !== 'string' ||
    !CANDLE_CLOSE_LOCATION_POSTURES.has(candleCloseLocationPosture) ||
    !isNullableFiniteNumber(candleCloseLocationRatio) ||
    (candleCloseLocationPosture === 'UNAVAILABLE'
      ? candleCloseLocationRatio !== null
      : candleCloseLocationRatio === null || candleCloseLocationRatio < -1 || candleCloseLocationRatio > 1) ||
    (quoteDepthAvailability !== 'AVAILABLE' && quoteDepthAvailability !== 'UNAVAILABLE') ||
    !isNullableFiniteNumber(quoteDepthImbalanceRatio) ||
    typeof quoteDepthBalance !== 'string' ||
    !QUOTE_DEPTH_BALANCES.has(quoteDepthBalance) ||
    (quoteDepthAvailability === 'UNAVAILABLE'
      ? quoteDepthImbalanceRatio !== null || quoteDepthBalance !== 'UNAVAILABLE'
      : quoteDepthImbalanceRatio === null ||
        quoteDepthImbalanceRatio < -1 ||
        quoteDepthImbalanceRatio > 1 ||
        quoteDepthBalance === 'UNAVAILABLE') ||
    typeof recentBarPath !== 'string' ||
    !BAR_PATHS.has(recentBarPath)
  ) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB orderFlowEvidence payload' }))
  }
  return Result.succeed({
    availability: 'UNAVAILABLE',
    tradeSideFlowAvailability: 'UNAVAILABLE',
    candleCloseLocationRatio,
    candleCloseLocationPosture:
      candleCloseLocationPosture as OpeningRangeOrderFlowEvidence['candleCloseLocationPosture'],
    quoteDepthAvailability,
    quoteDepthImbalanceRatio,
    quoteDepthBalance: quoteDepthBalance as OpeningRangeOrderFlowEvidence['quoteDepthBalance'],
    recentBarPath: recentBarPath as OpeningRangeOrderFlowEvidence['recentBarPath'],
  })
}

const decodeOptionalRvolEvidence = (
  raw: unknown,
): Result.Result<OpeningRangeRvolEvidence | undefined, JevContractError> => {
  if (raw === undefined) return Result.succeed(undefined)
  if (
    !isRecord(raw) ||
    !isNullableFiniteNumber(raw['relativeVolumeRatio']) ||
    typeof raw['rvolTier'] !== 'string' ||
    !RVOL_TIERS.has(raw['rvolTier']) ||
    (raw['volumeRatioBucket'] !== 'LOW' &&
      raw['volumeRatioBucket'] !== 'NORMAL' &&
      raw['volumeRatioBucket'] !== 'ELEVATED')
  ) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB rvolEvidence payload' }))
  }
  return Result.succeed({
    relativeVolumeRatio: raw['relativeVolumeRatio'],
    rvolTier: raw['rvolTier'] as OpeningRangeRvolEvidence['rvolTier'],
    volumeRatioBucket: raw['volumeRatioBucket'],
  })
}

const serializeEntryFacts = (facts: OpeningRangeEntryFacts): Record<string, unknown> => ({
  ...facts,
  bracketMicros: {
    entryLimitPriceMicros: facts.bracketMicros.entryLimitPriceMicros.toString(),
    stopPriceMicros: facts.bracketMicros.stopPriceMicros.toString(),
    stopLimitPriceMicros: facts.bracketMicros.stopLimitPriceMicros.toString(),
    safetyTakeProfitPriceMicros:
      facts.bracketMicros.safetyTakeProfitPriceMicros === null
        ? null
        : facts.bracketMicros.safetyTakeProfitPriceMicros.toString(),
    stopDistanceBps: facts.bracketMicros.stopDistanceBps,
  },
})

const decodeOrbEntryFacts = (raw: unknown): Result.Result<OpeningRangeEntryFacts, JevContractError> => {
  if (!isRecord(raw)) {
    return Result.fail(new JevContractError({ message: 'Invalid ORB entryFacts payload' }))
  }
  const frozenRangeResult = verifyFrozenOpeningRange(raw['frozenRange'])
  if (Result.isFailure(frozenRangeResult)) return Result.fail(frozenRangeResult.failure)
  const rawBars = raw['confirmationBars']
  const rawBracket = raw['bracketMicros']
  if (
    typeof raw['symbol'] !== 'string' ||
    (raw['direction'] !== 'LONG' && raw['direction'] !== 'SHORT') ||
    typeof raw['sessionDate'] !== 'string' ||
    typeof raw['observedAt'] !== 'string' ||
    typeof raw['windowEndAt'] !== 'string' ||
    !Array.isArray(rawBars) ||
    rawBars.length !== 2 ||
    !isOpeningRangeBar(rawBars[0]) ||
    !isOpeningRangeBar(rawBars[1]) ||
    !isFiniteNumber(raw['consecutiveBreakoutBars']) ||
    !isFiniteNumber(raw['latestClose']) ||
    !isFiniteNumber(raw['extensionBeyondRangeBps']) ||
    !isFiniteNumber(raw['rangeWidthBps']) ||
    !isFiniteNumber(raw['spreadBps']) ||
    (raw['volumeRatioBucket'] !== 'LOW' &&
      raw['volumeRatioBucket'] !== 'NORMAL' &&
      raw['volumeRatioBucket'] !== 'ELEVATED') ||
    (raw['sessionWindowBucket'] !== 'OPENING_BREAKOUT' &&
      raw['sessionWindowBucket'] !== 'MIDDAY' &&
      raw['sessionWindowBucket'] !== 'LATE_SESSION') ||
    !isFiniteNumber(raw['priorClosedRoundTrips']) ||
    !isRecord(rawBracket) ||
    !isPositiveDecimalString(rawBracket['entryLimitPriceMicros']) ||
    !isPositiveDecimalString(rawBracket['stopPriceMicros']) ||
    !isPositiveDecimalString(rawBracket['stopLimitPriceMicros']) ||
    !(
      rawBracket['safetyTakeProfitPriceMicros'] === null ||
      isPositiveDecimalString(rawBracket['safetyTakeProfitPriceMicros'])
    ) ||
    !isFiniteNumber(rawBracket['stopDistanceBps']) ||
    typeof raw['maximumHoldExitAt'] !== 'string' ||
    typeof raw['sessionFlattenAt'] !== 'string'
  ) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB entryFacts fields' }))
  }
  const chartBarsResult = decodeOptionalChartBars(raw['chartBars'])
  if (Result.isFailure(chartBarsResult)) return Result.fail(chartBarsResult.failure)
  const visibleVwapResult = decodeOptionalVisibleSessionVwap(raw['visibleSessionVwap'], chartBarsResult.success)
  if (Result.isFailure(visibleVwapResult)) return Result.fail(visibleVwapResult.failure)
  const vwapResult = decodeOptionalVwapEvidence(raw['vwapEvidence'])
  if (Result.isFailure(vwapResult)) return Result.fail(vwapResult.failure)
  const orderFlowResult = decodeOptionalOrderFlowEvidence(raw['orderFlowEvidence'])
  if (Result.isFailure(orderFlowResult)) return Result.fail(orderFlowResult.failure)
  const rvolResult = decodeOptionalRvolEvidence(raw['rvolEvidence'])
  if (Result.isFailure(rvolResult)) return Result.fail(rvolResult.failure)
  return Result.succeed(
    freezeEvidence({
      symbol: raw['symbol'],
      direction: raw['direction'],
      sessionDate: raw['sessionDate'] as OpeningRangeEntryFacts['sessionDate'],
      observedAt: raw['observedAt'],
      windowEndAt: raw['windowEndAt'],
      frozenRange: frozenRangeResult.success,
      confirmationBars: [rawBars[0], rawBars[1]] as const,
      consecutiveBreakoutBars: raw['consecutiveBreakoutBars'],
      latestClose: raw['latestClose'],
      extensionBeyondRangeBps: raw['extensionBeyondRangeBps'],
      rangeWidthBps: raw['rangeWidthBps'],
      spreadBps: raw['spreadBps'],
      volumeRatioBucket: raw['volumeRatioBucket'],
      sessionWindowBucket: raw['sessionWindowBucket'],
      priorClosedRoundTrips: raw['priorClosedRoundTrips'],
      bracketMicros: {
        entryLimitPriceMicros: BigInt(rawBracket['entryLimitPriceMicros']),
        stopPriceMicros: BigInt(rawBracket['stopPriceMicros']),
        stopLimitPriceMicros: BigInt(rawBracket['stopLimitPriceMicros']),
        safetyTakeProfitPriceMicros:
          rawBracket['safetyTakeProfitPriceMicros'] === null ? null : BigInt(rawBracket['safetyTakeProfitPriceMicros']),
        stopDistanceBps: rawBracket['stopDistanceBps'],
      },
      maximumHoldExitAt: raw['maximumHoldExitAt'],
      sessionFlattenAt: raw['sessionFlattenAt'],
      ...(chartBarsResult.success === undefined ? {} : { chartBars: chartBarsResult.success }),
      ...(visibleVwapResult.success === undefined ? {} : { visibleSessionVwap: visibleVwapResult.success }),
      ...(vwapResult.success === undefined ? {} : { vwapEvidence: vwapResult.success }),
      ...(orderFlowResult.success === undefined ? {} : { orderFlowEvidence: orderFlowResult.success }),
      ...(rvolResult.success === undefined ? {} : { rvolEvidence: rvolResult.success }),
    }) as unknown as OpeningRangeEntryFacts,
  )
}

const decodeOrbManagementFacts = (raw: unknown): Result.Result<OpeningRangeManagementFacts, JevContractError> => {
  if (!isRecord(raw)) {
    return Result.fail(new JevContractError({ message: 'Invalid ORB managementFacts payload' }))
  }
  const frozenRangeResult = verifyFrozenOpeningRange(raw['frozenRange'])
  if (Result.isFailure(frozenRangeResult)) return Result.fail(frozenRangeResult.failure)
  if (
    typeof raw['symbol'] !== 'string' ||
    (raw['direction'] !== 'LONG' && raw['direction'] !== 'SHORT') ||
    typeof raw['observedAt'] !== 'string' ||
    typeof raw['checkpointMinuteEndAt'] !== 'string' ||
    !isFiniteNumber(raw['checkpointClose']) ||
    (raw['rangePosture'] !== 'RETURNED_INSIDE_RANGE' && raw['rangePosture'] !== 'BROKEN_THROUGH_RANGE') ||
    (raw['depthInsideRangeBucket'] !== 'SHALLOW_EDGE' &&
      raw['depthInsideRangeBucket'] !== 'MID_BAND' &&
      raw['depthInsideRangeBucket'] !== 'DEEP_OPPOSITE_HALF' &&
      raw['depthInsideRangeBucket'] !== 'BEYOND_OPPOSITE_EDGE') ||
    (raw['unrealizedPosture'] !== 'PROFITABLE' &&
      raw['unrealizedPosture'] !== 'FLAT' &&
      raw['unrealizedPosture'] !== 'ADVERSE') ||
    (raw['spreadCondition'] !== 'TIGHT' && raw['spreadCondition'] !== 'NORMAL' && raw['spreadCondition'] !== 'WIDE') ||
    (raw['holdStage'] !== 'EARLY' && raw['holdStage'] !== 'MID' && raw['holdStage'] !== 'LATE')
  ) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB managementFacts fields' }))
  }
  const chartBarsResult = decodeOptionalChartBars(raw['chartBars'])
  if (Result.isFailure(chartBarsResult)) return Result.fail(chartBarsResult.failure)
  const visibleVwapResult = decodeOptionalVisibleSessionVwap(raw['visibleSessionVwap'], chartBarsResult.success)
  if (Result.isFailure(visibleVwapResult)) return Result.fail(visibleVwapResult.failure)
  const vwapResult = decodeOptionalVwapEvidence(raw['vwapEvidence'])
  if (Result.isFailure(vwapResult)) return Result.fail(vwapResult.failure)
  const orderFlowResult = decodeOptionalOrderFlowEvidence(raw['orderFlowEvidence'])
  if (Result.isFailure(orderFlowResult)) return Result.fail(orderFlowResult.failure)
  const rvolResult = decodeOptionalRvolEvidence(raw['rvolEvidence'])
  if (Result.isFailure(rvolResult)) return Result.fail(rvolResult.failure)
  const rawRangeWidthBps = raw['rangeWidthBps']
  const rawPenetrationBps = raw['reentryPenetrationBps']
  const rawFillPriceMicros = raw['fillPriceMicros']
  const rawStopPriceMicros = raw['stopPriceMicros']
  const rawStopDistanceBps = raw['stopDistanceBps']
  if (
    (rawRangeWidthBps !== undefined && !isFiniteNumber(rawRangeWidthBps)) ||
    (rawPenetrationBps !== undefined && !isFiniteNumber(rawPenetrationBps)) ||
    (rawFillPriceMicros !== undefined && !isPositiveDecimalString(rawFillPriceMicros)) ||
    (rawStopPriceMicros !== undefined && !isPositiveDecimalString(rawStopPriceMicros)) ||
    (rawStopDistanceBps !== undefined && (!isFiniteNumber(rawStopDistanceBps) || rawStopDistanceBps <= 0))
  ) {
    return Result.fail(new JevContractError({ message: 'Malformed ORB managementFacts evidence numeric fields' }))
  }
  return Result.succeed(
    freezeEvidence({
      symbol: raw['symbol'],
      direction: raw['direction'],
      observedAt: raw['observedAt'],
      checkpointMinuteEndAt: raw['checkpointMinuteEndAt'],
      frozenRange: frozenRangeResult.success,
      checkpointClose: raw['checkpointClose'],
      rangePosture: raw['rangePosture'],
      depthInsideRangeBucket: raw['depthInsideRangeBucket'],
      unrealizedPosture: raw['unrealizedPosture'],
      spreadCondition: raw['spreadCondition'],
      holdStage: raw['holdStage'],
      ...(rawRangeWidthBps === undefined ? {} : { rangeWidthBps: rawRangeWidthBps }),
      ...(rawPenetrationBps === undefined ? {} : { reentryPenetrationBps: rawPenetrationBps }),
      ...(rawFillPriceMicros === undefined ? {} : { fillPriceMicros: rawFillPriceMicros }),
      ...(rawStopPriceMicros === undefined ? {} : { stopPriceMicros: rawStopPriceMicros }),
      ...(rawStopDistanceBps === undefined ? {} : { stopDistanceBps: rawStopDistanceBps }),
      ...(chartBarsResult.success === undefined ? {} : { chartBars: chartBarsResult.success }),
      ...(visibleVwapResult.success === undefined ? {} : { visibleSessionVwap: visibleVwapResult.success }),
      ...(vwapResult.success === undefined ? {} : { vwapEvidence: vwapResult.success }),
      ...(orderFlowResult.success === undefined ? {} : { orderFlowEvidence: orderFlowResult.success }),
      ...(rvolResult.success === undefined ? {} : { rvolEvidence: rvolResult.success }),
    }) as unknown as OpeningRangeManagementFacts,
  )
}

const mapExclusionCategory = (reason: OpeningRangeExclusionReason): CandidateSelectionExclusion['category'] => {
  switch (reason) {
    case 'MISSING_OPENING_RANGE_BAR':
    case 'DEGENERATE_OPENING_RANGE':
    case 'MISSING_CONFIRMATION_BAR':
    case 'STALE_OR_MISSING_QUOTE':
      return 'MISSING_DATA'
    case 'NO_CONFIRMED_BREAKOUT':
    case 'BREAKOUT_ALREADY_CONFIRMED':
    case 'EQUALITY_RESET':
      return 'NO_SIGNAL'
    case 'OCCUPIED_SYMBOL':
    case 'MAX_POSITIONS_REACHED':
      return 'OCCUPIED_SYMBOL'
    case 'INSUFFICIENT_FUNDING':
      return 'FUNDING_REJECTION'
    case 'MARKET_PAUSE':
    case 'SHORT_NOT_ELIGIBLE':
    case 'REENTRY_BLOCKED':
    case 'WIDE_SPREAD':
    case 'INVALID_BRACKET':
      return 'EXECUTION_CONSTRAINT'
    default: {
      const _exhaustive: never = reason
      return _exhaustive
    }
  }
}

/**
 * Constructs a generic typed `SetupDefinition` for the research-only opening-range breakout strategy.
 * Never registered in `incumbentXenonServingPolicy`.
 */
export const createOpeningRangeBreakoutSetup = (
  overrides?: Partial<OpeningRangeBreakoutParameters>,
): OpeningRangeBreakoutSetupDefinition => {
  const params: OpeningRangeBreakoutParameters = freezeEvidence({
    ...defaultOpeningRangeBreakoutParameters,
    ...overrides,
    candidateSymbols: [
      ...new Set(overrides?.candidateSymbols ?? defaultOpeningRangeBreakoutParameters.candidateSymbols),
    ].sort(compareCodePoint),
  })

  const schedule: SessionSchedule = freezeEvidence({
    fixedMinutes: [],
    rolling: {
      firstMinute: OPENING_RANGE_FIRST_COMPLETED_MINUTE,
      intervalMinutes: 1,
      lookbackMinutes: OPENING_RANGE_FIRST_COMPLETED_MINUTE + 1,
      minimumMinutesBeforeFlatten: Math.max(
        params.minimumRemainingHoldMinutes,
        params.entryCutoffMinutesBeforeClose - params.flattenBeforeCloseMinutes,
      ),
      latestExitMinute: 390 - params.flattenBeforeCloseMinutes,
    },
    graceMinutes: 0,
    hardFlatBeforeCloseMinutes: params.flattenBeforeCloseMinutes,
    concurrentWindowRule: 'SAME_WINDOW_ONLY',
  })

  const tags: readonly OpeningRangeTag[] = freezeEvidence([OPENING_RANGE_TAGS.long, OPENING_RANGE_TAGS.short])

  const entryRule = createOpeningRangeEntryRule(params)
  const exitRule = createOpeningRangeExitRule(params)

  const behaviorHash = hashCanonical('orbBehavior', {
    ...OPENING_RANGE_BEHAVIOR_MATERIAL,
    entryQuestions: OPENING_RANGE_ENTRY_QUESTIONS,
    exitQuestions: OPENING_RANGE_EXIT_QUESTIONS,
  })
  const parameterHash = hashCanonical('orbParameters', { params, schedule, tags })
  const versionHash = hashCanonical('orbVersion', {
    setupId: OPENING_RANGE_BREAKOUT_SETUP_ID,
    family: OPENING_RANGE_BREAKOUT_FAMILY,
    version: OPENING_RANGE_BREAKOUT_VERSION,
    behaviorHash,
    parameterHash,
  })

  const ref: SetupVersion = freezeEvidence({
    setupId: OPENING_RANGE_BREAKOUT_SETUP_ID,
    family: OPENING_RANGE_BREAKOUT_FAMILY,
    version: OPENING_RANGE_BREAKOUT_VERSION,
    behaviorHash,
    parameterHash,
    versionHash,
  })

  const workflow: SetupWorkflowAdapter<OpeningRangeEntryFacts, OpeningRangeManagementFacts> = freezeEvidence({
    managementPolicyHash: ref.versionHash,
    propose: (context: SetupProposalContext): SetupProposalEvaluation => {
      const candidateSymbols = params.candidateSymbols.filter(
        (symbol) => context.candidateSymbols.includes(symbol) && !context.excludedSymbols.has(symbol),
      )
      const equityUsd = isDecimalString(context.equityMicros)
        ? Math.floor(Number(BigInt(context.equityMicros)) / 1_000_000)
        : 0
      const targetOrderNotionalUsd = Math.max(0, Math.min(10_000, Math.floor(equityUsd * 0.25)))
      const decisionDelaySeconds = (
        params.decisionDelaySeconds >= context.decisionDelaySeconds
          ? params.decisionDelaySeconds
          : context.decisionDelaySeconds
      ) as 1 | 2
      const effectiveParams: OpeningRangeBreakoutParameters = {
        ...params,
        candidateSymbols,
        decisionDelaySeconds,
      }
      const evaluation = evaluateOpeningRangeBreakout(ref, effectiveParams, {
        sessionDate: context.sessionDate,
        observedAt: context.observedAt,
        calendar: context.calendar,
        bars: context.bars,
        latestQuotes: context.latestQuotes,
        reentry: {
          sessionClosedRoundTrips: context.sessionClosedRoundTrips,
          sessionIncompleteSymbols: context.sessionIncompleteSymbols,
          ...(context.reentryPolicy === undefined ? {} : { policy: context.reentryPolicy }),
        },
        funding: {
          availableBuyingPowerMicros: context.availableBuyingPowerMicros,
          minimumOrderNotionalMicros: context.minimumOrderNotionalMicros,
          targetOrderNotionalUsd,
          maxConcurrentPositions: context.maxConcurrentPositions,
          occupiedSymbols: context.occupiedSymbols,
          shortEligibleSymbols: context.shortEligibleSymbols,
        },
      })
      const exclusions: CandidateSelectionExclusion[] = evaluation.exclusions.map((entry) => ({
        symbol: entry.symbol,
        side: null,
        setupFamily: OPENING_RANGE_BREAKOUT_FAMILY,
        originatingMinute: OPENING_RANGE_FIRST_COMPLETED_MINUTE,
        signalMinute: null,
        category: mapExclusionCategory(entry.reason),
        stage: entry.reason,
        detail: entry.detail,
      }))
      if (evaluation.kind !== 'PROPOSAL') {
        return { batches: [], exclusions }
      }
      const rawBatches = toOpeningRangeProposalBatches(evaluation, 50)
      const batches: ProposalBatch<DispatchedSetupProposalLeg>[] = rawBatches
        .map((batch) => ({
          kind: 'PROPOSAL' as const,
          setupRef: batch.setupRef,
          groupKey: batch.groupKey,
          priority: batch.priority,
          requiresCompletePair: batch.requiresCompletePair,
          legs: batch.legs.flatMap((proposal): DispatchedSetupProposalLeg[] => {
            if (proposal.bracketMicros.safetyTakeProfitPriceMicros === null) return []
            const bracketMicros = {
              entryLimitPriceMicros: proposal.bracketMicros.entryLimitPriceMicros.toString(),
              stopPriceMicros: proposal.bracketMicros.stopPriceMicros.toString(),
              stopLimitPriceMicros: proposal.bracketMicros.stopLimitPriceMicros.toString(),
              takeProfitPriceMicros: proposal.bracketMicros.safetyTakeProfitPriceMicros.toString(),
              stopDistanceBps: proposal.bracketMicros.stopDistanceBps,
              takeProfitBps: Math.round(params.profitTargetBps),
            }
            const proposalHash = hashCanonical('orbProposal', {
              schemaVersion: 'bayn.orb-proposal.v1',
              setupVersionHash: ref.versionHash,
              symbol: proposal.symbol,
              side: proposal.side,
              tag: proposal.tag,
              rangeHash: proposal.facts.frozenRange.rangeHash,
              notionalMicros: proposal.notionalMicros.toString(),
              bracketMicros,
            })
            const observedMs = Date.parse(context.observedAt)
            const maxHoldExitMs = Date.parse(proposal.facts.maximumHoldExitAt)
            const effectiveHoldingMinutes =
              Number.isFinite(observedMs) && Number.isFinite(maxHoldExitMs) && maxHoldExitMs > observedMs
                ? Math.max(1, Math.min(params.maximumHoldingMinutes, Math.floor((maxHoldExitMs - observedMs) / 60_000)))
                : params.maximumHoldingMinutes
            return [
              {
                setupRef: proposal.setupRef,
                symbol: proposal.symbol,
                side: proposal.side,
                role: proposal.role,
                tag: proposal.tag,
                proposalHash,
                notionalMicros: proposal.notionalMicros.toString(),
                maximumHoldingMinutes: effectiveHoldingMinutes,
                bracketMicros,
                entryFacts: serializeEntryFacts(proposal.facts),
                positionSourceMeta: {
                  frozenRange: proposal.facts.frozenRange,
                  sessionFlattenAt: proposal.facts.sessionFlattenAt,
                  stopPriceMicros: proposal.bracketMicros.stopPriceMicros.toString(),
                  stopDistanceBps: proposal.bracketMicros.stopDistanceBps,
                },
              },
            ]
          }),
        }))
        .filter((batch) => batch.legs.length > 0)
      return { batches, exclusions }
    },
    decodeEntryFacts: decodeOrbEntryFacts,
    presentEntry: (facts: OpeningRangeEntryFacts) =>
      entryRule.present(facts).pipe(
        Result.flatMap((built) =>
          canonicalHashV1Result({
            schemaVersion: 'bayn.orb-entry-binding.v1',
            setupVersionHash: ref.versionHash,
            rangeHash: facts.frozenRange.rangeHash,
            requestHash: built.requestHash,
          }).pipe(
            Result.mapError((cause) => new JevContractError({ message: 'Failed to hash ORB entry binding', cause })),
            Result.map((bindingHash) => ({
              request: built.request,
              requestHash: built.requestHash,
              bindingHash,
            })),
          ),
        ),
      ),
    interpretEntry: (
      answer: VerifiedAnswer<JevRequest, unknown>,
      facts: OpeningRangeEntryFacts,
    ): DispatchedEntryDecision => {
      const judgment = entryRule.interpret(answer, facts)
      return {
        admitted: judgment.decision === 'APPROVE',
        reason: judgment.reason,
        ...(judgment.decision === 'ABSTAIN' ? { detail: judgment.detail } : {}),
        requestHash: judgment.requestHash,
        responseHash: judgment.responseHash,
      }
    },
    evaluateManagementCheckpoint: (
      input: SetupManagementCheckpointInput,
    ): SetupManagementCheckpointResult<OpeningRangeManagementFacts> => {
      const frozenRangeResult = verifyFrozenOpeningRange(input.positionSourceMeta?.['frozenRange'])
      if (Result.isFailure(frozenRangeResult)) {
        return { kind: 'UNAVAILABLE', detail: frozenRangeResult.failure.message }
      }
      const rawStopPriceMicros = input.positionSourceMeta?.['stopPriceMicros']
      const rawStopDistanceBps = input.positionSourceMeta?.['stopDistanceBps']
      const hasValidStopPriceMicros = isPositiveDecimalString(rawStopPriceMicros)
      const checkpoint = evaluateFrozenRangeReentryCheckpoint({
        frozenRange: frozenRangeResult.success,
        direction: input.direction,
        openedAt: input.openedAt,
        fillPriceMicros: input.fillPriceMicros,
        ...(hasValidStopPriceMicros ? { stopPriceMicros: rawStopPriceMicros } : {}),
        ...(hasValidStopPriceMicros && isFiniteNumber(rawStopDistanceBps) && rawStopDistanceBps > 0
          ? { stopDistanceBps: rawStopDistanceBps }
          : {}),
        maximumHoldExitAt: input.maximumHoldExitAt,
        maximumQuoteAgeMs: input.maximumQuoteAgeMs,
        decisionDelaySeconds: input.decisionDelaySeconds,
        observedAt: input.observedAt,
        calendar: input.calendar,
        bars: input.bars,
        quote: input.quote,
      })
      if (checkpoint.kind === 'HOLD_OUTSIDE_RANGE') return { kind: 'HOLD' }
      if (checkpoint.kind === 'UNAVAILABLE') return checkpoint
      const hashed = canonicalHashV1Result(checkpoint.facts)
      if (Result.isFailure(hashed)) {
        return { kind: 'UNAVAILABLE', detail: 'Failed to hash ORB management checkpoint facts' }
      }
      return {
        kind: 'CHECKPOINT',
        checkpointMinuteEndAt: checkpoint.facts.checkpointMinuteEndAt,
        facts: checkpoint.facts,
        factsHash: hashed.success,
      }
    },
    decodeManagementFacts: decodeOrbManagementFacts,
    presentManagementExit: (facts: OpeningRangeManagementFacts) =>
      exitRule.present(facts).pipe(Result.map((built) => ({ request: built.request, requestHash: built.requestHash }))),
    interpretManagementExit: (
      answer: VerifiedAnswer<JevRequest, unknown>,
      facts: OpeningRangeManagementFacts,
    ): DispatchedExitDecision => {
      const judgment = exitRule.interpret(answer, facts)
      return {
        action: judgment.decision,
        reason: judgment.reason,
        ...(judgment.decision === 'HOLD' ? { detail: judgment.detail } : {}),
        requestHash: judgment.requestHash,
        responseHash: judgment.responseHash,
      }
    },
  })

  return freezeEvidence({
    ref,
    builderIdentity: openingRangeBreakoutBuilderIdentity,
    priority: 50,
    schedule,
    inputs: {
      symbols: params.candidateSymbols,
      requiredPriorSessions: 0,
      requiredLookbackMinutes: OPENING_RANGE_FIRST_COMPLETED_MINUTE + 1,
      requiresOpeningHistory: true,
      requiresObservedQuotes: true,
      requiresOrderFlow: false,
    },
    requiresCompletePair: false,
    tags,
    entry: entryRule,
    management: defaultExitAdviceManagementRule,
    exit: exitRule,
    workflow,
  })
}

export const openingRangeBreakoutEntryRule = createOpeningRangeEntryRule(defaultOpeningRangeBreakoutParameters)
export const openingRangeBreakoutExitRule = createOpeningRangeExitRule(defaultOpeningRangeBreakoutParameters)
export const openingRangeBreakoutSetup: OpeningRangeBreakoutSetupDefinition = createOpeningRangeBreakoutSetup()

/** Research-only registration metadata. Serving membership in `incumbentXenonServingPolicy` is unchanged. */
export const openingRangeBreakoutRegistration = freezeEvidence({
  setupId: openingRangeBreakoutSetup.ref.setupId,
  family: openingRangeBreakoutSetup.ref.family,
  version: openingRangeBreakoutSetup.ref.version,
  versionHash: openingRangeBreakoutSetup.ref.versionHash,
  servingStatus: 'RESEARCH_ONLY' as const,
  grantsLiveCapitalAuthority: false as const,
  environment: 'PAPER' as const,
  requiredAuthority: 'QUALIFIED_PAPER' as const,
  requiredAcceptanceVersion: JevAcceptanceVersion.Current,
  operationalReliabilityPolicy,
})

/**
 * Compiles an isolated research policy using the shared `compileServingPolicy`.
 * Never mutates `incumbentXenonServingPolicy`.
 */
export const compileResearchOpeningRangePolicy = (options?: {
  readonly includeIncumbent?: boolean
  readonly setup?: OpeningRangeBreakoutSetupDefinition
}): CompiledServingPolicy<AnySetupDefinition> => {
  const setup = options?.setup ?? openingRangeBreakoutSetup
  if (options?.includeIncumbent === true) {
    return compileServingPolicy<AnySetupDefinition>([...incumbentXenonServingPolicy.setups, setup], {
      requiredTags: [...XENON_ORDER_TAGS, ...setup.tags],
      maxAdmittedGroupsPerBatch: 4,
      maxAdmittedLegsPerBatch: 12,
    })
  }
  return compileServingPolicy<AnySetupDefinition>([setup], {
    requiredTags: setup.tags,
    maxAdmittedGroupsPerBatch: 4,
    maxAdmittedLegsPerBatch: 12,
  })
}
