import { Result, Schema } from 'effect'

import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import { canonicalHashV1Result } from '@/src/hash'
import { computeXenonBoundedExcursionPrice } from '@/src/jev/annotated-chart-renderer'
import { decodeJevBatchResult, JevCandidateResultStatus } from '@/src/jev/batch'
import { JevFailure, probabilitiesMatchUnitMass, scoreMatchesProbabilities } from '@/src/jev/contract'
import { JevOutcome } from '@/src/jev/evidence'
import { JevResolutionStatus } from '@/src/jev/resolution'
import { isContinuousMarket, regularEquitySessions } from '@/src/market-hours'
import { evaluateV59ShadowChoiceOrderInvariance, decodeV59ShadowResponse } from '@/src/jev/v59-shadow-context'
import type { SingleStageChoiceOrderInvarianceReport, SingleStageJevResponse } from '@/src/jev/single-stage-kernel'
import { hasOpposingScorePeaks } from '@/src/jev/v59-xenon-filter'
import {
  applyV59BasketHedgePolicy,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  V59_XENON_QUESTION_NAMES,
  v59XenonJevPolicy,
  type V59NoulBand,
  type V59RejectionReason,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
  type XenonDirection,
  type XenonOrderTag,
} from '@/src/jev/v59-xenon-jev-questions'
import { quantityScale } from '@/src/quantity'
import { IsoDateSchema, Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '@/src/schemas'
import { calculateSessionFees, type FeeInput } from '@/src/strategy/execution-model/fees'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import { defaultXenonIntradayCorePolicy } from '@/src/strategy/xenon-intraday-core/policy'
import { usdToMicros, type XenonPlannedEnterOrder } from '@/src/strategy/xenon-intraday-core/signals'
import { chartPairSessionReader, type PreparedChartPairBatch, type PreparedChartPairItem } from './chart-pairs'

const RESUMED_TAF_FEE_DATE = '2027-01-04' as const
const SCORE_LEVEL_KEYS = ['0', '1', '2', '3', '4'] as const
const POLICY_SCALE = Number(v59XenonJevPolicy.scale)
const LOG_LOSS_EPS = 1e-12
const LOWER_TAIL_LIMIT_MICROS = Number(v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros)

const PositiveFiniteSchema = Schema.Finite.check(Schema.isGreaterThan(0))
const NonNegativeFiniteSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const HttpStatusSchema = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))

export const ShadowChartReceiptSchema = Schema.Union([
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.jev-shadow-chart-receipt.v1'),
    requestId: Sha256Schema,
    requestHash: Sha256Schema,
    wireOrderHash: Sha256Schema,
    startedAt: UtcInstantSchema,
    completedAt: UtcInstantSchema,
    status: Schema.Literal('COMPLETED'),
    responseHash: Sha256Schema,
    response: Schema.Unknown,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.jev-shadow-chart-receipt.v1'),
    requestId: Sha256Schema,
    requestHash: Sha256Schema,
    wireOrderHash: Sha256Schema,
    startedAt: UtcInstantSchema,
    completedAt: UtcInstantSchema,
    status: Schema.Literal('FAILED'),
    failure: Schema.Enum(JevFailure),
    httpStatus: Schema.NullOr(HttpStatusSchema),
    responseHash: Schema.NullOr(Sha256Schema),
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.jev-shadow-chart-receipt.v1'),
    requestId: Sha256Schema,
    requestHash: Sha256Schema,
    wireOrderHash: Sha256Schema,
    startedAt: UtcInstantSchema,
    completedAt: UtcInstantSchema,
    status: Schema.Literal('NO_RETAINED_RECEIPT'),
    responseHash: Schema.Null,
  }),
])
export type ShadowChartReceipt = typeof ShadowChartReceiptSchema.Type

export const ShadowStudyBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  eventAt: UtcInstantSchema,
  open: PositiveFiniteSchema,
  high: PositiveFiniteSchema,
  low: PositiveFiniteSchema,
  close: PositiveFiniteSchema,
  volume: NonNegativeFiniteSchema,
  final: Schema.optionalKey(Schema.Boolean),
})
export type ShadowStudyBar = typeof ShadowStudyBarSchema.Type

export type ExcursionLabel = 'FAVORABLE_FIRST' | 'ADVERSE_FIRST' | 'AMBIGUOUS' | 'NEITHER' | 'UNOBSERVED'

export type TradeUnpricedReason =
  | 'MISSING_ENTRY_BAR'
  | 'ENTRY_PAST_STOP'
  | 'MISSING_BAR'
  | 'INVALID_BAR'
  | 'STOP_LIMIT_GAP_THROUGH'
  | 'AMBIGUOUS_BAR'

export type AnswerSlotStatus =
  | 'COMPLETED'
  | 'FAILED'
  | 'INVALID_RESPONSE'
  | 'UNATTEMPTED'
  | 'NO_RETAINED_RECEIPT'
  | 'MISSING_RECEIPT'

export type InvalidResponseReason =
  | 'SCORE_EXPECTATION_MISMATCH'
  | 'UNIT_MASS_VIOLATION'
  | 'CHOICE_ARGMAX_MISMATCH'
  | 'MODEL_MISMATCH'
  | 'QUESTION_KEYS_MISMATCH'
  | 'CONTRACT_VIOLATION'

export type StudyStatus = 'COMPLETE' | 'PARTIAL' | 'UNPUBLISHED'

type ArmResponse = SingleStageJevResponse

interface RawUsageTokens {
  readonly inputTokens: number
  readonly outputTokens: number
}

type DecodedAnswerSlot =
  | { readonly status: 'COMPLETED'; readonly response: ArmResponse }
  | { readonly status: 'FAILED'; readonly failure: JevFailure; readonly httpStatus: number | null }
  | {
      readonly status: 'INVALID_RESPONSE'
      readonly reason: InvalidResponseReason
      readonly detail: string
      readonly usage: RawUsageTokens
    }
  | { readonly status: 'UNATTEMPTED'; readonly detail: string }
  | { readonly status: 'NO_RETAINED_RECEIPT' }
  | { readonly status: 'MISSING_RECEIPT' }

type ShadowReceiptEntry =
  | { readonly status: 'COMPLETED'; readonly response: SingleStageJevResponse }
  | { readonly status: 'FAILED'; readonly failure: JevFailure; readonly httpStatus: number | null }
  | {
      readonly status: 'INVALID_RESPONSE'
      readonly reason: InvalidResponseReason
      readonly detail: string
      readonly usage: RawUsageTokens
    }
  | { readonly status: 'NO_RETAINED_RECEIPT' }

interface IndexedMinuteBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

type TradeLegMark =
  | {
      readonly ok: true
      readonly entryMinute: number
      readonly exitMinute: number
      readonly entryUsd: number
      readonly netUsd: number
      readonly netBps: number
      readonly sixBpsNetUsd: number
      readonly resumedTaf2027NetUsd: number
      readonly stopped: boolean
    }
  | {
      readonly ok: false
      readonly reason: TradeUnpricedReason
      readonly gapOpenMarkUsd: number | null
    }

interface ScoreQuestionSummary {
  readonly score: number
  readonly confidence: number
  readonly lowerTail: number
  readonly blocked: boolean
  readonly twoPeaks: boolean
}

interface ChoiceQuestionSummary {
  readonly choice: string
  readonly confidence: number
  readonly probabilities: Readonly<Record<string, number>>
}

export interface SerializableV59FilterDecision {
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
  readonly admitted: boolean
  readonly rejectionReason: V59RejectionReason | null
  readonly tier: V59XenonFilterDecision['tier']
  readonly catalystBand: V59NoulBand | null
  readonly excursionBand: V59NoulBand | null
  readonly redFlagBand: V59NoulBand | null
  readonly maxRedFlagMicros: string
  readonly maxScoreLowerTailMicros: string
  readonly compositeQualityMicros: string
}

const serializeFilterDecision = (decision: V59XenonFilterDecision): SerializableV59FilterDecision => ({
  symbol: decision.symbol,
  tag: decision.tag,
  side: decision.side,
  admitted: decision.admitted,
  rejectionReason: decision.rejectionReason,
  tier: decision.tier,
  catalystBand: decision.catalystBand,
  excursionBand: decision.excursionBand,
  redFlagBand: decision.redFlagBand,
  maxRedFlagMicros: decision.maxRedFlagMicros.toString(),
  maxScoreLowerTailMicros: decision.maxScoreLowerTailMicros.toString(),
  compositeQualityMicros: decision.compositeQualityMicros.toString(),
})

const deserializeFilterDecision = (decision: SerializableV59FilterDecision): V59XenonFilterDecision => ({
  symbol: decision.symbol,
  tag: decision.tag,
  side: decision.side,
  admitted: decision.admitted,
  rejectionReason: decision.rejectionReason,
  tier: decision.tier,
  catalystBand: decision.catalystBand,
  excursionBand: decision.excursionBand,
  redFlagBand: decision.redFlagBand,
  maxRedFlagMicros: BigInt(decision.maxRedFlagMicros),
  maxScoreLowerTailMicros: BigInt(decision.maxScoreLowerTailMicros),
  compositeQualityMicros: BigInt(decision.compositeQualityMicros),
})

interface EvaluatedArmDetails {
  readonly status: AnswerSlotStatus
  readonly failure: JevFailure | null
  readonly invalidReason: InvalidResponseReason | null
  readonly httpStatus: number | null
  readonly convictionDecision: SerializableV59FilterDecision | null
  readonly vetoOnlyDecision: SerializableV59FilterDecision | null
  readonly chartIdentifiable: number | null
  readonly vwapIdentifiable: number | null
  readonly catalystConfirmed: number | null
  readonly favorableExcursion: number | null
  readonly maxRedFlag: number | null
  readonly compositeQuality: number | null
  readonly tapeRegime: ChoiceQuestionSummary | null
  readonly vwapPosture: ChoiceQuestionSummary | null
  readonly directionalConviction: ScoreQuestionSummary | null
  readonly corridorClarity: ScoreQuestionSummary | null
  readonly tapeQuality: ScoreQuestionSummary | null
  readonly anyTwoPeaks: boolean
  readonly inputTokens: number
  readonly outputTokens: number
}

export interface BinaryCalibrationMetrics {
  readonly count: number
  readonly positives: number
  readonly baseRate: number | null
  readonly meanPredicted: number | null
  readonly calibrationBias: number | null
  readonly brierScore: number | null
  readonly climatologyBrier: number | null
  readonly brierSkillScore: number | null
  readonly logLoss: number | null
  readonly climatologyLogLoss: number | null
  readonly rocAuc: number | null
}

export interface NoulBandBreakdown {
  readonly band: V59NoulBand
  readonly count: number
  readonly favorableCount: number
  readonly adverseCount: number
  readonly observedOutcomeCount: number
  readonly favorableRate: number | null
  readonly meanPredicted: number | null
  readonly pricedTradeCount: number
  readonly meanNetBps: number | null
  readonly totalNetUsd: number | null
}

export interface ArmCalibrationSummary {
  readonly allResolvedExcursions: BinaryCalibrationMetrics
  readonly decisiveTouchOnly: BinaryCalibrationMetrics
  readonly tradeProfitFavorableExcursion: BinaryCalibrationMetrics
  readonly tradeProfitCompositeQuality: BinaryCalibrationMetrics
  readonly byFavorableBand: readonly NoulBandBreakdown[]
}

export interface ArmCoverageSummary {
  readonly totalCandidates: number
  readonly completed: number
  readonly failed: number
  readonly failedByReason: Readonly<Record<string, number>>
  readonly invalidResponse: number
  readonly invalidByReason: Readonly<Record<string, number>>
  readonly unattempted: number
  readonly noRetainedReceipt: number
  readonly missingReceipt: number
  readonly admittedConviction: number
  readonly admittedVetoOnly: number
  readonly validAbstentionsConviction: number
  readonly validAbstentionsVetoOnly: number
}

export interface ScoreDiagnosticSummary {
  readonly count: number
  readonly meanScore: number | null
  readonly meanConfidence: number | null
  readonly meanLowerTail: number | null
  readonly lowerTailVetoCount: number
  readonly twoPeaksCount: number
}

export interface ChoiceOptionOutcomeRow {
  readonly option: string
  readonly count: number
  readonly identifiableCount: number
  readonly unidentifiableCount: number
  readonly favorableCount: number
  readonly adverseCount: number
  readonly favorableRate: number | null
  readonly pricedTradeCount: number
  readonly meanNetBps: number | null
  readonly totalNetUsd: number | null
}

export interface ArmDiagnosticsSummary {
  readonly completedCount: number
  readonly meanChartIdentifiable: number | null
  readonly meanVwapIdentifiable: number | null
  readonly unreadableCount: number
  readonly rejectionCountsConviction: Readonly<Record<string, number>>
  readonly rejectionCountsVetoOnly: Readonly<Record<string, number>>
  readonly directionalConviction: ScoreDiagnosticSummary
  readonly corridorClarity: ScoreDiagnosticSummary
  readonly tapeQuality: ScoreDiagnosticSummary
  readonly anyTwoPeaksCount: number
  readonly tapeRegimeByOption: readonly ChoiceOptionOutcomeRow[]
  readonly vwapPostureByOption: readonly ChoiceOptionOutcomeRow[]
}

export interface ChoiceQuestionInvarianceSummary {
  readonly questionName: string
  readonly evaluatedPairs: number
  readonly agreedPairs: number
  readonly agreementRate: number | null
  readonly passedPairs: number
  readonly passRate: number | null
  readonly meanMaxAbsDrift: number | null
  readonly worstMaxAbsDrift: number | null
}

export interface ChoiceOrderInvarianceSummary {
  readonly evaluatedPairs: number
  readonly incompletePairs: number
  readonly failedOrInvalidPairs: number
  readonly missingReceiptPairs: number
  readonly passedPairs: number
  readonly failedPairs: number
  readonly passRate: number | null
  readonly meanMaxAbsDrift: number | null
  readonly worstMaxAbsDrift: number | null
  readonly admissionAgreementConviction: number | null
  readonly admissionAgreementVetoOnly: number | null
  readonly perQuestion: readonly ChoiceQuestionInvarianceSummary[]
}

export type ArmName = 'controlConviction' | 'controlVetoOnly' | 'shadowConviction' | 'shadowVetoOnly' | 'unfiltered'

export interface BatchEconomicRecord {
  readonly batchId: string
  readonly observedAt: string
  readonly status: 'PRICED' | 'IDLE_FILTERED' | 'INCOMPLETE_MISSING_RECEIPT' | 'UNPRICED'
  readonly netUsd: number | null
  readonly sixBpsNetUsd: number | null
  readonly resumedTaf2027NetUsd: number | null
  readonly admittedSymbols: readonly string[]
  readonly skippedCoexistingSymbols: readonly string[]
  readonly droppedReasons: Readonly<Record<string, string>>
  readonly unpricedReasons: Readonly<Record<string, TradeUnpricedReason>>
  readonly gapThroughOpenMarkUsd: number | null
}

export interface ArmEconomicSummary {
  readonly arm: ArmName
  readonly batchesTotal: number
  readonly batchesPriced: number
  readonly batchesIdleFiltered: number
  readonly batchesMissingReceipt: number
  readonly batchesUnpriced: number
  readonly netUsd: number | null
  readonly markedNetUsd: number
  readonly sixBpsNetUsd: number | null
  readonly resumedTaf2027NetUsd: number | null
  readonly maxDrawdownUsd: number
  readonly topSymbol: string | null
  readonly topSymbolNetUsd: number | null
  readonly netExcludingTopSymbolUsd: number | null
  readonly admittedLegs: number
  readonly rejectedLegs: number
  readonly failedLegs: number
  readonly missingLegs: number
  readonly skippedCoexistingLegs: number
  readonly rejectedWinnerUsd: number
  readonly admittedLoserUsd: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly batches: readonly BatchEconomicRecord[]
}

export interface PairedDollarDelta {
  readonly matchedBatches: number
  readonly leftNetUsd: number | null
  readonly rightNetUsd: number | null
  readonly deltaUsd: number | null
  readonly meanDeltaUsd: number | null
}

export interface CalibrationDeltaSummary {
  readonly matchedCount: number
  readonly allResolvedBrierDelta: number | null
  readonly allResolvedBssDelta: number | null
  readonly allResolvedLogLossDelta: number | null
  readonly allResolvedRocAucDelta: number | null
  readonly decisiveTouchBrierDelta: number | null
  readonly decisiveTouchBssDelta: number | null
  readonly decisiveTouchLogLossDelta: number | null
  readonly decisiveTouchRocAucDelta: number | null
  readonly tradeProfitFavorableRocAucDelta: number | null
  readonly tradeProfitCompositeRocAucDelta: number | null
}

interface CalibrationSample {
  readonly predicted: number
  readonly label: 0 | 1
}

export interface EvaluatedCandidateRecord {
  readonly batchId: string
  readonly cycleId: string
  readonly requestId: string
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
  readonly observedAt: string
  readonly originatingMinute: number
  readonly signalMinute: number
  readonly controlExcursion30m: ExcursionLabel
  readonly shadowExcursion30m: ExcursionLabel
  readonly tradeMark: TradeLegMark
  readonly control: EvaluatedArmDetails
  readonly shadowForward: EvaluatedArmDetails
  readonly shadowReversedStatus: AnswerSlotStatus
  readonly invarianceReport: SingleStageChoiceOrderInvarianceReport | null
  readonly invarianceAdmissionAgreementConviction: boolean | null
  readonly invarianceAdmissionAgreementVetoOnly: boolean | null
}

export interface ChartPairSessionReport {
  readonly sessionDate: string
  readonly accountBindingHash: string
  readonly studyStatus: StudyStatus
  readonly grantsLiveCapitalAuthority: false
  readonly totalBatches: number
  readonly totalCandidates: number
  readonly pairedCompleteCount: number
  readonly invariancePairedCount: number
  readonly coverage: {
    readonly control: ArmCoverageSummary
    readonly shadowForward: ArmCoverageSummary
    readonly shadowReversed: ArmCoverageSummary
  }
  readonly calibration: {
    readonly control: ArmCalibrationSummary
    readonly shadowForward: ArmCalibrationSummary
    readonly pairedDelta: CalibrationDeltaSummary
  }
  readonly diagnostics: {
    readonly control: ArmDiagnosticsSummary
    readonly shadowForward: ArmDiagnosticsSummary
  }
  readonly choiceOrderInvariance: ChoiceOrderInvarianceSummary
  readonly economics: {
    readonly arms: Readonly<Record<ArmName, ArmEconomicSummary>>
    readonly pairedDeltas: {
      readonly shadowConvictionVsControlConviction: PairedDollarDelta
      readonly shadowVetoOnlyVsControlVetoOnly: PairedDollarDelta
      readonly shadowConvictionVsUnfiltered: PairedDollarDelta
      readonly shadowVetoOnlyVsUnfiltered: PairedDollarDelta
    }
  }
  readonly candidates: readonly EvaluatedCandidateRecord[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isValidTradingBar = (bar: IndexedMinuteBar): boolean =>
  Number.isFinite(bar.open) &&
  Number.isFinite(bar.high) &&
  Number.isFinite(bar.low) &&
  Number.isFinite(bar.close) &&
  Number.isFinite(bar.volume) &&
  bar.volume > 0 &&
  bar.low > 0 &&
  bar.low <= Math.min(bar.open, bar.close) &&
  bar.high >= Math.max(bar.open, bar.close)

const mean = (values: readonly number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, x) => sum + x, 0) / values.length

const roundNumber = (value: number): number => (Object.is(value, -0) ? 0 : value)

const clampProbability = (p: number): number => Math.min(1 - LOG_LOSS_EPS, Math.max(LOG_LOSS_EPS, p))

const binaryLogLoss = (p: number, y: 0 | 1): number => {
  const c = clampProbability(p)
  return -(y * Math.log(c) + (1 - y) * Math.log(1 - c))
}

const computeRocAuc = (samples: readonly CalibrationSample[]): number | null => {
  const positives: number[] = []
  const negatives: number[] = []
  for (const s of samples) {
    if (s.label === 1) positives.push(s.predicted)
    else negatives.push(s.predicted)
  }
  if (positives.length === 0 || negatives.length === 0) return null
  let wins = 0
  for (const pos of positives) {
    for (const neg of negatives) {
      if (pos > neg) wins += 1
      else if (pos === neg) wins += 0.5
    }
  }
  return wins / (positives.length * negatives.length)
}

export const summarizeBinaryCalibration = (samples: readonly CalibrationSample[]): BinaryCalibrationMetrics => {
  const count = samples.length
  if (count === 0) {
    return {
      count: 0,
      positives: 0,
      baseRate: null,
      meanPredicted: null,
      calibrationBias: null,
      brierScore: null,
      climatologyBrier: null,
      brierSkillScore: null,
      logLoss: null,
      climatologyLogLoss: null,
      rocAuc: null,
    }
  }
  const positives = samples.reduce((sum, s) => sum + s.label, 0)
  const baseRate = positives / count
  const meanPredicted = samples.reduce((sum, s) => sum + s.predicted, 0) / count
  const brierScore = samples.reduce((sum, s) => sum + (s.predicted - s.label) ** 2, 0) / count
  const climatologyBrier = baseRate * (1 - baseRate)
  const brierSkillScore = climatologyBrier > 0 ? 1 - brierScore / climatologyBrier : null
  const logLoss = samples.reduce((sum, s) => sum + binaryLogLoss(s.predicted, s.label), 0) / count
  const climatologyLogLoss = binaryLogLoss(baseRate, 1) * baseRate + binaryLogLoss(baseRate, 0) * (1 - baseRate)
  return {
    count,
    positives,
    baseRate: roundNumber(baseRate),
    meanPredicted: roundNumber(meanPredicted),
    calibrationBias: roundNumber(meanPredicted - baseRate),
    brierScore: roundNumber(brierScore),
    climatologyBrier: roundNumber(climatologyBrier),
    brierSkillScore: brierSkillScore === null ? null : roundNumber(brierSkillScore),
    logLoss: roundNumber(logLoss),
    climatologyLogLoss: roundNumber(climatologyLogLoss),
    rocAuc: computeRocAuc(samples),
  }
}

export const evaluateExcursion30m = (
  side: XenonDirection,
  favorablePrice: number,
  adversePrice: number,
  startMinute: number,
  minutes: ReadonlyMap<number, IndexedMinuteBar> | undefined,
): ExcursionLabel => {
  if (
    minutes === undefined ||
    !Number.isFinite(favorablePrice) ||
    favorablePrice <= 0 ||
    !Number.isFinite(adversePrice) ||
    adversePrice <= 0
  ) {
    return 'UNOBSERVED'
  }
  const long = side === 'LONG'
  if (long ? favorablePrice <= adversePrice : favorablePrice >= adversePrice) return 'UNOBSERVED'
  for (let m = startMinute; m < startMinute + 30; m++) {
    const bar = minutes.get(m)
    if (bar === undefined || !isValidTradingBar(bar)) return 'UNOBSERVED'
    if (long ? bar.open >= favorablePrice : bar.open <= favorablePrice) return 'FAVORABLE_FIRST'
    if (long ? bar.open <= adversePrice : bar.open >= adversePrice) return 'ADVERSE_FIRST'
    const favorable = long ? bar.high >= favorablePrice : bar.low <= favorablePrice
    const adverse = long ? bar.low <= adversePrice : bar.high >= adversePrice
    if (favorable && adverse) return 'AMBIGUOUS'
    if (favorable) return 'FAVORABLE_FIRST'
    if (adverse) return 'ADVERSE_FIRST'
  }
  return 'NEITHER'
}

const afterCosts = (fills: readonly FeeInput[], feeDate: string, costBps: 3 | 6): number => {
  const fees = Result.getOrThrow(
    calculateSessionFees(fills, intradayExecutionModel, 1_000_000n, cryptoMaximumTakerFeeBps, feeDate),
  )
  const costPerSide = costBps / 10_000
  const proceeds = fills.reduce((net, fill) => {
    const notional = Number(fill.notionalMicros) / 1e6
    return net + (fill.side === 'buy' ? -notional : notional) - notional * costPerSide
  }, 0)
  return roundNumber(proceeds - Number(fees.totalMicros) / 1e6)
}

const horizonForOrder = (order: XenonPlannedEnterOrder, entryMinute: number, flattenMinute: number): number => {
  if (order.tag.startsWith('F3_W1A_')) return Math.min(flattenMinute, 29)
  if (order.tag.startsWith('P2_MID_')) {
    return Math.min(
      Math.min(defaultXenonIntradayCorePolicy.p2MidExitMinute, flattenMinute - 5),
      entryMinute + order.maxHoldMinutes - 1,
    )
  }
  return Math.min(flattenMinute, entryMinute + order.maxHoldMinutes - 1)
}

export const evaluateTradeLegMark = (
  order: XenonPlannedEnterOrder,
  signalMinute: number,
  minutes: ReadonlyMap<number, IndexedMinuteBar> | undefined,
  sessionDate: string,
  flattenMinute: number,
): TradeLegMark => {
  const entryMinute = signalMinute + 2
  const first = minutes?.get(entryMinute)
  if (first === undefined) return { ok: false, reason: 'MISSING_ENTRY_BAR', gapOpenMarkUsd: null }
  if (!isValidTradingBar(first)) return { ok: false, reason: 'INVALID_BAR', gapOpenMarkUsd: null }
  const entry = first.open
  const long = order.side === 'LONG'
  const stop = Number(order.bracketMicros.stopPriceMicros) / 1e6
  const limit = Number(order.bracketMicros.stopLimitPriceMicros) / 1e6
  const target =
    order.bracketMicros.safetyTakeProfitPriceMicros === null
      ? null
      : Number(order.bracketMicros.safetyTakeProfitPriceMicros) / 1e6
  const shares = Math.floor(order.notionalUsd / entry)
  if (shares < 1 || !Number.isFinite(stop) || stop <= 0 || (long ? entry <= stop : entry >= stop)) {
    return { ok: false, reason: 'ENTRY_PAST_STOP', gapOpenMarkUsd: null }
  }
  const quantityAtoms = BigInt(shares) * quantityScale
  const toFills = (exit: number): readonly [FeeInput, FeeInput] => [
    { symbol: order.symbol, side: 'buy', quantityAtoms, notionalMicros: usdToMicros((long ? entry : exit) * shares) },
    { symbol: order.symbol, side: 'sell', quantityAtoms, notionalMicros: usdToMicros((long ? exit : entry) * shares) },
  ]
  const horizon = horizonForOrder(order, entryMinute, flattenMinute)
  if (horizon < entryMinute) return { ok: false, reason: 'MISSING_BAR', gapOpenMarkUsd: null }
  for (let m = entryMinute; m <= horizon; m++) {
    const bar = minutes?.get(m)
    if (bar === undefined) return { ok: false, reason: 'MISSING_BAR', gapOpenMarkUsd: null }
    if (!isValidTradingBar(bar)) return { ok: false, reason: 'INVALID_BAR', gapOpenMarkUsd: null }
    const stopped = long ? bar.low <= stop : bar.high >= stop
    const profit = target !== null && (long ? bar.high >= target : bar.low <= target)
    if (stopped && profit) return { ok: false, reason: 'AMBIGUOUS_BAR', gapOpenMarkUsd: null }
    if (!stopped && !profit && m < horizon) continue
    if (stopped && (long ? bar.open < limit : bar.open > limit)) {
      return {
        ok: false,
        reason: 'STOP_LIMIT_GAP_THROUGH',
        gapOpenMarkUsd:
          Number.isFinite(bar.open) && bar.open > 0 ? afterCosts(toFills(bar.open), sessionDate, 3) : null,
      }
    }
    const exit = stopped
      ? long
        ? Math.min(stop, bar.open)
        : Math.max(stop, bar.open)
      : profit && target !== null
        ? long
          ? Math.max(target, bar.open)
          : Math.min(target, bar.open)
        : bar.close
    const fills = toFills(exit)
    const entryUsd = Number(fills[long ? 0 : 1].notionalMicros) / 1e6
    const netUsd = afterCosts(fills, sessionDate, 3)
    return {
      ok: true,
      entryMinute,
      exitMinute: m,
      entryUsd,
      netUsd,
      netBps: roundNumber((netUsd * 10_000) / entryUsd),
      sixBpsNetUsd: afterCosts(fills, sessionDate, 6),
      resumedTaf2027NetUsd: afterCosts(fills, RESUMED_TAF_FEE_DATE, 3),
      stopped,
    }
  }
  return { ok: false, reason: 'MISSING_BAR', gapOpenMarkUsd: null }
}

const canonicalEqual = (left: unknown, right: unknown): boolean => {
  const l = canonicalHashV1Result(left)
  const r = canonicalHashV1Result(right)
  return Result.isSuccess(l) && Result.isSuccess(r) && l.success === r.success
}

const extractRawUsageTokens = (rawResponse: unknown): RawUsageTokens => {
  if (!isRecord(rawResponse)) return { inputTokens: 0, outputTokens: 0 }
  const usage = rawResponse['usage']
  if (!isRecord(usage)) return { inputTokens: 0, outputTokens: 0 }
  const inputTokens = usage['input_tokens']
  const outputTokens = usage['output_tokens']
  return {
    inputTokens:
      typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? inputTokens : 0,
    outputTokens:
      typeof outputTokens === 'number' && Number.isSafeInteger(outputTokens) && outputTokens >= 0 ? outputTokens : 0,
  }
}

const readUnitProbabilities = (raw: unknown): Record<string, number> | null => {
  if (!isRecord(raw)) return null
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return null
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : null
}

const classifyInvalidResponseReason = (
  request: {
    readonly model: string
    readonly questions: Readonly<Record<string, { readonly type: string }>>
  },
  rawResponse: unknown,
): InvalidResponseReason => {
  if (!isRecord(rawResponse)) return 'CONTRACT_VIOLATION'
  if (rawResponse['model'] !== request.model) return 'MODEL_MISMATCH'
  const answers = rawResponse['answers']
  if (!isRecord(answers)) return 'CONTRACT_VIOLATION'
  const reqKeys = Object.keys(request.questions).toSorted()
  const ansKeys = Object.keys(answers).toSorted()
  if (reqKeys.length !== ansKeys.length || reqKeys.some((k, idx) => k !== ansKeys[idx])) {
    return 'QUESTION_KEYS_MISMATCH'
  }
  for (const [name, question] of Object.entries(request.questions)) {
    const answer = answers[name]
    if (!isRecord(answer)) continue
    if (question.type === 'score' && answer['type'] === 'score') {
      const probs = readUnitProbabilities(answer['probabilities'])
      if (probs === null) continue
      const keys = Object.keys(probs).toSorted()
      if (keys.length !== SCORE_LEVEL_KEYS.length || keys.some((k, idx) => k !== SCORE_LEVEL_KEYS[idx])) continue
      if (!probabilitiesMatchUnitMass(Object.values(probs))) return 'UNIT_MASS_VIOLATION'
      const score = answer['score']
      if (typeof score === 'number' && Number.isFinite(score) && !scoreMatchesProbabilities(score, probs)) {
        return 'SCORE_EXPECTATION_MISMATCH'
      }
    } else if (question.type === 'choice' && answer['type'] === 'choice') {
      const probs = readUnitProbabilities(answer['probabilities'])
      if (probs === null) continue
      const values = Object.values(probs)
      if (!probabilitiesMatchUnitMass(values)) return 'UNIT_MASS_VIOLATION'
      const choice = answer['choice']
      if (typeof choice === 'string') {
        const selected = probs[choice]
        const maximum = Math.max(...values)
        if (selected === undefined || maximum - selected > Number.EPSILON * maximum) {
          return 'CHOICE_ARGMAX_MISMATCH'
        }
      }
    }
  }
  return 'CONTRACT_VIOLATION'
}

const assertShadowScoreLegendsMatchRequest = (
  request: { readonly questions: Readonly<Record<string, { readonly type: string; readonly criteria?: unknown }>> },
  response: unknown,
): void => {
  if (!isRecord(response)) return
  const answers = response['answers']
  if (!isRecord(answers)) return
  for (const [name, question] of Object.entries(request.questions)) {
    if (question.type !== 'score' || !Array.isArray(question.criteria)) continue
    const answer = answers[name]
    if (!isRecord(answer)) continue
    const legend = answer['legend']
    if (!isRecord(legend)) continue
    const keys = Object.keys(legend).toSorted()
    if (keys.length !== SCORE_LEVEL_KEYS.length || keys.some((k, idx) => k !== SCORE_LEVEL_KEYS[idx])) continue
    for (let i = 0; i < SCORE_LEVEL_KEYS.length; i++) {
      const level = SCORE_LEVEL_KEYS[i]!
      if (!canonicalEqual(legend[level], question.criteria[i])) {
        throw new Error(`Shadow receipt score legend disagrees with request for ${name}`)
      }
    }
  }
}

const asFilterRequest = (
  item: PreparedChartPairItem,
  oriented: PreparedChartPairItem['candidate'] | PreparedChartPairItem['reversed'],
): V59XenonJevRequest => ({
  model: oriented.request.model,
  state: item.control.request.state,
  questions: oriented.request.questions,
  assets: oriented.request.assets,
})

const extractScoreSummary = (
  probabilities: Readonly<Record<string, number>>,
  score: number,
  confidence: number,
): ScoreQuestionSummary => {
  const p0 = Math.round((probabilities['0'] ?? 0) * POLICY_SCALE)
  const p1 = Math.round((probabilities['1'] ?? 0) * POLICY_SCALE)
  const tailMicros = p0 + p1
  return {
    score,
    confidence,
    lowerTail: tailMicros / POLICY_SCALE,
    blocked: tailMicros >= LOWER_TAIL_LIMIT_MICROS,
    twoPeaks: hasOpposingScorePeaks(probabilities),
  }
}

const emptyArmDetails = (
  status: AnswerSlotStatus,
  failure: JevFailure | null = null,
  httpStatus: number | null = null,
  invalidReason: InvalidResponseReason | null = null,
  usage: RawUsageTokens = { inputTokens: 0, outputTokens: 0 },
): EvaluatedArmDetails => ({
  status,
  failure,
  invalidReason,
  httpStatus,
  convictionDecision: null,
  vetoOnlyDecision: null,
  chartIdentifiable: null,
  vwapIdentifiable: null,
  catalystConfirmed: null,
  favorableExcursion: null,
  maxRedFlag: null,
  compositeQuality: null,
  tapeRegime: null,
  vwapPosture: null,
  directionalConviction: null,
  corridorClarity: null,
  tapeQuality: null,
  anyTwoPeaks: false,
  inputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
})

const evaluateDecodedArm = (
  symbol: string,
  tag: XenonOrderTag,
  side: XenonDirection,
  filterRequest: V59XenonJevRequest,
  slot: DecodedAnswerSlot,
): EvaluatedArmDetails => {
  if (slot.status === 'FAILED') return emptyArmDetails('FAILED', slot.failure, slot.httpStatus)
  if (slot.status === 'INVALID_RESPONSE') {
    return emptyArmDetails('INVALID_RESPONSE', null, null, slot.reason, slot.usage)
  }
  if (slot.status === 'UNATTEMPTED') return emptyArmDetails('UNATTEMPTED')
  if (slot.status === 'NO_RETAINED_RECEIPT') return emptyArmDetails('NO_RETAINED_RECEIPT')
  if (slot.status === 'MISSING_RECEIPT') return emptyArmDetails('MISSING_RECEIPT')

  const { response } = slot
  const convictionDecision = evaluateV59XenonJevFilter({
    admission: 'CONVICTION',
    request: filterRequest,
    rawResponse: response,
    symbol,
    tag,
    side,
  })
  const vetoOnlyDecision = evaluateV59XenonJevFilter({
    admission: 'VETO_ONLY',
    request: filterRequest,
    rawResponse: response,
    symbol,
    tag,
    side,
  })
  if (convictionDecision.rejectionReason === 'FAIL_CLOSED_API_ERROR') {
    return emptyArmDetails(
      'INVALID_RESPONSE',
      null,
      null,
      classifyInvalidResponseReason(filterRequest, response),
      extractRawUsageTokens(response),
    )
  }

  const getNoul = (name: string): number | null => {
    const a = response.answers[name]
    return a?.type === 'noul' ? a.noul : null
  }
  const getChoice = (name: string): ChoiceQuestionSummary | null => {
    const a = response.answers[name]
    return a?.type === 'choice' ? { choice: a.choice, confidence: a.confidence, probabilities: a.probabilities } : null
  }
  const getScore = (name: string): ScoreQuestionSummary | null => {
    const a = response.answers[name]
    return a?.type === 'score' ? extractScoreSummary(a.probabilities, a.score, a.confidence) : null
  }

  const rf1 = getNoul(V59_XENON_QUESTION_NAMES.exhaustionChase)
  const rf2 = getNoul(V59_XENON_QUESTION_NAMES.adverseReversal)
  const rf3 = getNoul(V59_XENON_QUESTION_NAMES.brokenTape)
  const maxRedFlag = rf1 !== null && rf2 !== null && rf3 !== null ? Math.max(rf1, rf2, rf3) : null
  const directionalConviction = getScore(V59_XENON_QUESTION_NAMES.directionalConviction)
  const corridorClarity = getScore(V59_XENON_QUESTION_NAMES.corridorClarity)
  const tapeQuality = getScore(V59_XENON_QUESTION_NAMES.tapeQuality)

  return {
    status: 'COMPLETED',
    failure: null,
    invalidReason: null,
    httpStatus: null,
    convictionDecision: serializeFilterDecision(convictionDecision),
    vetoOnlyDecision: serializeFilterDecision(vetoOnlyDecision),
    chartIdentifiable: getNoul(V59_XENON_QUESTION_NAMES.chartIdentifiable),
    vwapIdentifiable: getNoul(V59_XENON_QUESTION_NAMES.vwapIdentifiable),
    catalystConfirmed: getNoul(V59_XENON_QUESTION_NAMES.catalystConfirmed),
    favorableExcursion: getNoul(V59_XENON_QUESTION_NAMES.favorableExcursion),
    maxRedFlag,
    compositeQuality: Number(convictionDecision.compositeQualityMicros) / POLICY_SCALE,
    tapeRegime: getChoice(V59_XENON_QUESTION_NAMES.tapeRegime),
    vwapPosture: getChoice(V59_XENON_QUESTION_NAMES.vwapPosture),
    directionalConviction,
    corridorClarity,
    tapeQuality,
    anyTwoPeaks: Boolean(
      directionalConviction?.twoPeaks === true || corridorClarity?.twoPeaks === true || tapeQuality?.twoPeaks === true,
    ),
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  }
}

const bandForProbability = (value: number): V59NoulBand => {
  const micros = Math.round(value * POLICY_SCALE)
  if (micros <= Number(v59XenonJevPolicy.noulNoAtMostMicros)) return 'NO'
  if (micros >= Number(v59XenonJevPolicy.noulYesAtLeastMicros)) return 'YES'
  return 'UNCERTAIN'
}

const resolveControlSlot = (
  item: PreparedChartPairItem,
  decodedResult: ReturnType<typeof decodeJevBatchResult> extends Result.Result<infer T, unknown> ? T | null : never,
): DecodedAnswerSlot => {
  if (decodedResult === null) return { status: 'MISSING_RECEIPT' }
  const candidateResult = decodedResult.candidates.find((c) => c.symbol === item.symbol)
  if (candidateResult === undefined || candidateResult.status === JevCandidateResultStatus.Excluded) {
    return { status: 'MISSING_RECEIPT' }
  }
  if (candidateResult.status === JevCandidateResultStatus.Unattempted) {
    return { status: 'UNATTEMPTED', detail: 'Batch candidate unattempted' }
  }
  const receipt = candidateResult.receipt
  if (receipt === null) {
    return candidateResult.resolution.status === JevResolutionStatus.Abandoned
      ? { status: 'NO_RETAINED_RECEIPT' }
      : { status: 'MISSING_RECEIPT' }
  }
  if (receipt.outcome.status === JevOutcome.Failed) {
    return { status: 'FAILED', failure: receipt.outcome.failure, httpStatus: null }
  }
  const { handoff, jev } = receipt.outcome.completion
  if (handoff.schemaVersion !== 'bayn.entry-handoff.v6') {
    throw new Error(`Expected bayn.entry-handoff.v6 for control candidate ${item.symbol}`)
  }
  if (handoff.disposition.status === 'READY' && handoff.disposition.jevRequestHash !== item.control.requestHash) {
    throw new Error(`Control handoff jevRequestHash differs from reproduced request for ${item.symbol}`)
  }
  if (jev.status === 'FAILED') {
    return { status: 'FAILED', failure: jev.failure, httpStatus: jev.httpStatus }
  }
  if (jev.status !== 'RECEIVED') {
    return { status: 'UNATTEMPTED', detail: jev.status }
  }
  if (jev.inference.requestHash !== item.control.requestHash) {
    throw new Error(`Control inference requestHash differs from reproduced request for ${item.symbol}`)
  }
  const respHash = Result.getOrThrow(canonicalHashV1Result(jev.inference.response))
  if (respHash !== jev.inference.responseHash) {
    throw new Error(`Control inference responseHash mismatch for ${item.symbol}`)
  }
  const decoded = decodeV59JevResponse(item.control.request, jev.inference.response)
  if (Result.isFailure(decoded)) {
    return {
      status: 'INVALID_RESPONSE',
      reason: classifyInvalidResponseReason(item.control.request, jev.inference.response),
      detail: decoded.failure.message,
      usage: extractRawUsageTokens(jev.inference.response),
    }
  }
  return { status: 'COMPLETED', response: decoded.success }
}

const buildCoverageSummary = (arms: readonly EvaluatedArmDetails[]): ArmCoverageSummary => {
  const failedByReason: Record<string, number> = {}
  const invalidByReason: Record<string, number> = {}
  let completed = 0
  let failed = 0
  let invalidResponse = 0
  let unattempted = 0
  let noRetainedReceipt = 0
  let missingReceipt = 0
  let admittedConviction = 0
  let admittedVetoOnly = 0
  let validAbstentionsConviction = 0
  let validAbstentionsVetoOnly = 0

  for (const arm of arms) {
    if (arm.status === 'COMPLETED') {
      completed += 1
      if (arm.convictionDecision?.admitted === true) admittedConviction += 1
      else validAbstentionsConviction += 1
      if (arm.vetoOnlyDecision?.admitted === true) admittedVetoOnly += 1
      else validAbstentionsVetoOnly += 1
    } else if (arm.status === 'FAILED') {
      failed += 1
      const key = arm.failure ?? 'UNKNOWN'
      failedByReason[key] = (failedByReason[key] ?? 0) + 1
    } else if (arm.status === 'INVALID_RESPONSE') {
      invalidResponse += 1
      const key = arm.invalidReason ?? 'CONTRACT_VIOLATION'
      invalidByReason[key] = (invalidByReason[key] ?? 0) + 1
    } else if (arm.status === 'UNATTEMPTED') {
      unattempted += 1
    } else if (arm.status === 'NO_RETAINED_RECEIPT') {
      noRetainedReceipt += 1
    } else {
      missingReceipt += 1
    }
  }

  return {
    totalCandidates: arms.length,
    completed,
    failed,
    failedByReason,
    invalidResponse,
    invalidByReason,
    unattempted,
    noRetainedReceipt,
    missingReceipt,
    admittedConviction,
    admittedVetoOnly,
    validAbstentionsConviction,
    validAbstentionsVetoOnly,
  }
}

const buildCalibrationSummary = (
  rows: readonly {
    readonly arm: EvaluatedArmDetails
    readonly excursion: ExcursionLabel
    readonly tradeMark: TradeLegMark
  }[],
): ArmCalibrationSummary => {
  const allResolved: CalibrationSample[] = []
  const decisiveOnly: CalibrationSample[] = []
  const profitFavorable: CalibrationSample[] = []
  const profitComposite: CalibrationSample[] = []
  const bandRows: Record<V59NoulBand, (typeof rows)[number][]> = { NO: [], UNCERTAIN: [], YES: [] }

  for (const row of rows) {
    if (row.arm.status !== 'COMPLETED' || row.arm.favorableExcursion === null) continue
    const p = row.arm.favorableExcursion
    if (row.excursion === 'FAVORABLE_FIRST' || row.excursion === 'ADVERSE_FIRST' || row.excursion === 'NEITHER') {
      allResolved.push({ predicted: p, label: row.excursion === 'FAVORABLE_FIRST' ? 1 : 0 })
    }
    if (row.excursion === 'FAVORABLE_FIRST' || row.excursion === 'ADVERSE_FIRST') {
      decisiveOnly.push({ predicted: p, label: row.excursion === 'FAVORABLE_FIRST' ? 1 : 0 })
    }
    if (row.tradeMark.ok) {
      const label: 0 | 1 = row.tradeMark.netUsd > 0 ? 1 : 0
      profitFavorable.push({ predicted: p, label })
      if (row.arm.compositeQuality !== null) {
        profitComposite.push({ predicted: row.arm.compositeQuality, label })
      }
    }
    bandRows[bandForProbability(p)].push(row)
  }

  const byFavorableBand: NoulBandBreakdown[] = (['NO', 'UNCERTAIN', 'YES'] as const).map((band) => {
    const members = bandRows[band]
    const observed = members.filter(
      (r) => r.excursion === 'FAVORABLE_FIRST' || r.excursion === 'ADVERSE_FIRST' || r.excursion === 'NEITHER',
    )
    const favorableCount = observed.filter((r) => r.excursion === 'FAVORABLE_FIRST').length
    const adverseCount = observed.filter((r) => r.excursion === 'ADVERSE_FIRST').length
    const priced = members.filter((r) => r.tradeMark.ok)
    const preds = members.flatMap((r) => (r.arm.favorableExcursion === null ? [] : [r.arm.favorableExcursion]))
    const netBpsList = priced.flatMap((r) => (r.tradeMark.ok ? [r.tradeMark.netBps] : []))
    const totalNetUsd =
      priced.length === 0
        ? null
        : roundNumber(priced.reduce((sum, r) => sum + (r.tradeMark.ok ? r.tradeMark.netUsd : 0), 0))
    return {
      band,
      count: members.length,
      favorableCount,
      adverseCount,
      observedOutcomeCount: observed.length,
      favorableRate: observed.length === 0 ? null : roundNumber(favorableCount / observed.length),
      meanPredicted: mean(preds),
      pricedTradeCount: priced.length,
      meanNetBps: mean(netBpsList),
      totalNetUsd,
    }
  })

  return {
    allResolvedExcursions: summarizeBinaryCalibration(allResolved),
    decisiveTouchOnly: summarizeBinaryCalibration(decisiveOnly),
    tradeProfitFavorableExcursion: summarizeBinaryCalibration(profitFavorable),
    tradeProfitCompositeQuality: summarizeBinaryCalibration(profitComposite),
    byFavorableBand,
  }
}

const summarizeScoreDiag = (scores: readonly ScoreQuestionSummary[]): ScoreDiagnosticSummary => ({
  count: scores.length,
  meanScore: mean(scores.map((s) => s.score)),
  meanConfidence: mean(scores.map((s) => s.confidence)),
  meanLowerTail: mean(scores.map((s) => s.lowerTail)),
  lowerTailVetoCount: scores.filter((s) => s.blocked).length,
  twoPeaksCount: scores.filter((s) => s.twoPeaks).length,
})

const buildChoiceOptionBreakdown = (
  rows: readonly {
    readonly choice: ChoiceQuestionSummary | null
    readonly identifiable: number | null
    readonly excursion: ExcursionLabel
    readonly tradeMark: TradeLegMark
  }[],
): readonly ChoiceOptionOutcomeRow[] => {
  const grouped = new Map<string, (typeof rows)[number][]>()
  for (const row of rows) {
    if (row.choice === null) continue
    const list = grouped.get(row.choice.choice) ?? []
    list.push(row)
    grouped.set(row.choice.choice, list)
  }
  const idThreshold = Number(v59XenonJevPolicy.regimeIdentifiableAtLeastMicros) / POLICY_SCALE
  return [...grouped.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([option, members]) => {
      const observed = members.filter(
        (r) => r.excursion === 'FAVORABLE_FIRST' || r.excursion === 'ADVERSE_FIRST' || r.excursion === 'NEITHER',
      )
      const favorableCount = observed.filter((r) => r.excursion === 'FAVORABLE_FIRST').length
      const adverseCount = observed.filter((r) => r.excursion === 'ADVERSE_FIRST').length
      const priced = members.filter((r) => r.tradeMark.ok)
      const netBpsList = priced.flatMap((r) => (r.tradeMark.ok ? [r.tradeMark.netBps] : []))
      const identifiableCount = members.filter((r) => r.identifiable !== null && r.identifiable >= idThreshold).length
      return {
        option,
        count: members.length,
        identifiableCount,
        unidentifiableCount: members.length - identifiableCount,
        favorableCount,
        adverseCount,
        favorableRate: observed.length === 0 ? null : roundNumber(favorableCount / observed.length),
        pricedTradeCount: priced.length,
        meanNetBps: mean(netBpsList),
        totalNetUsd:
          priced.length === 0
            ? null
            : roundNumber(priced.reduce((sum, r) => sum + (r.tradeMark.ok ? r.tradeMark.netUsd : 0), 0)),
      }
    })
}

const buildDiagnosticsSummary = (
  rows: readonly {
    readonly arm: EvaluatedArmDetails
    readonly excursion: ExcursionLabel
    readonly tradeMark: TradeLegMark
  }[],
): ArmDiagnosticsSummary => {
  const completed = rows.filter((r) => r.arm.status === 'COMPLETED')
  const rejectionCountsConviction: Record<string, number> = {}
  const rejectionCountsVetoOnly: Record<string, number> = {}
  let unreadableCount = 0
  let anyTwoPeaksCount = 0
  for (const r of completed) {
    const convRej: V59RejectionReason | null = r.arm.convictionDecision?.rejectionReason ?? null
    if (convRej !== null) {
      rejectionCountsConviction[convRej] = (rejectionCountsConviction[convRej] ?? 0) + 1
    }
    const vetoRej: V59RejectionReason | null = r.arm.vetoOnlyDecision?.rejectionReason ?? null
    if (vetoRej !== null) {
      rejectionCountsVetoOnly[vetoRej] = (rejectionCountsVetoOnly[vetoRej] ?? 0) + 1
    }
    if (
      r.arm.chartIdentifiable !== null &&
      Math.round(r.arm.chartIdentifiable * POLICY_SCALE) <= Number(v59XenonJevPolicy.chartUnreadableAtMostMicros)
    ) {
      unreadableCount += 1
    }
    if (r.arm.anyTwoPeaks) anyTwoPeaksCount += 1
  }
  return {
    completedCount: completed.length,
    meanChartIdentifiable: mean(
      completed.flatMap((r) => (r.arm.chartIdentifiable === null ? [] : [r.arm.chartIdentifiable])),
    ),
    meanVwapIdentifiable: mean(
      completed.flatMap((r) => (r.arm.vwapIdentifiable === null ? [] : [r.arm.vwapIdentifiable])),
    ),
    unreadableCount,
    rejectionCountsConviction,
    rejectionCountsVetoOnly,
    directionalConviction: summarizeScoreDiag(
      completed.flatMap((r) => (r.arm.directionalConviction === null ? [] : [r.arm.directionalConviction])),
    ),
    corridorClarity: summarizeScoreDiag(
      completed.flatMap((r) => (r.arm.corridorClarity === null ? [] : [r.arm.corridorClarity])),
    ),
    tapeQuality: summarizeScoreDiag(completed.flatMap((r) => (r.arm.tapeQuality === null ? [] : [r.arm.tapeQuality]))),
    anyTwoPeaksCount,
    tapeRegimeByOption: buildChoiceOptionBreakdown(
      completed.map((r) => ({
        choice: r.arm.tapeRegime,
        identifiable: r.arm.chartIdentifiable,
        excursion: r.excursion,
        tradeMark: r.tradeMark,
      })),
    ),
    vwapPostureByOption: buildChoiceOptionBreakdown(
      completed.map((r) => ({
        choice: r.arm.vwapPosture,
        identifiable: r.arm.vwapIdentifiable,
        excursion: r.excursion,
        tradeMark: r.tradeMark,
      })),
    ),
  }
}

const buildInvarianceSummary = (records: readonly EvaluatedCandidateRecord[]): ChoiceOrderInvarianceSummary => {
  const paired = records.filter((r) => r.invarianceReport !== null)
  const incomplete = records.filter((r) => r.invarianceReport === null)
  const missingReceiptPairs = incomplete.filter(
    (r) => r.shadowForward.status === 'MISSING_RECEIPT' || r.shadowReversedStatus === 'MISSING_RECEIPT',
  ).length
  const failedOrInvalidPairs = incomplete.length - missingReceiptPairs
  if (paired.length === 0) {
    return {
      evaluatedPairs: 0,
      incompletePairs: incomplete.length,
      failedOrInvalidPairs,
      missingReceiptPairs,
      passedPairs: 0,
      failedPairs: 0,
      passRate: null,
      meanMaxAbsDrift: null,
      worstMaxAbsDrift: null,
      admissionAgreementConviction: null,
      admissionAgreementVetoOnly: null,
      perQuestion: [],
    }
  }
  const passedPairs = paired.filter((r) => r.invarianceReport?.allPassed === true).length
  const maxDrifts = paired.map((r) => r.invarianceReport!.maxAbsDrift)
  const convAgreed = paired.filter((r) => r.invarianceAdmissionAgreementConviction === true).length
  const vetoAgreed = paired.filter((r) => r.invarianceAdmissionAgreementVetoOnly === true).length
  const byQ = new Map<string, { total: number; agreed: number; passed: number; drifts: number[] }>()
  for (const rec of paired) {
    for (const q of rec.invarianceReport!.perQuestion) {
      const entry = byQ.get(q.questionName) ?? { total: 0, agreed: 0, passed: 0, drifts: [] }
      entry.total += 1
      if (q.choiceAgreed) entry.agreed += 1
      if (q.passed) entry.passed += 1
      entry.drifts.push(q.maxAbsDrift)
      byQ.set(q.questionName, entry)
    }
  }
  const perQuestion: ChoiceQuestionInvarianceSummary[] = [...byQ.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([questionName, stat]) => ({
      questionName,
      evaluatedPairs: stat.total,
      agreedPairs: stat.agreed,
      agreementRate: roundNumber(stat.agreed / stat.total),
      passedPairs: stat.passed,
      passRate: roundNumber(stat.passed / stat.total),
      meanMaxAbsDrift: mean(stat.drifts),
      worstMaxAbsDrift: Math.max(...stat.drifts),
    }))
  return {
    evaluatedPairs: paired.length,
    incompletePairs: incomplete.length,
    failedOrInvalidPairs,
    missingReceiptPairs,
    passedPairs,
    failedPairs: paired.length - passedPairs,
    passRate: roundNumber(passedPairs / paired.length),
    meanMaxAbsDrift: mean(maxDrifts),
    worstMaxAbsDrift: Math.max(...maxDrifts),
    admissionAgreementConviction: roundNumber(convAgreed / paired.length),
    admissionAgreementVetoOnly: roundNumber(vetoAgreed / paired.length),
    perQuestion,
  }
}

const subOrNull = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : roundNumber(a - b)

const computeMaxDrawdown = (marks: readonly number[]): number => {
  let equity = 0
  let peak = 0
  let maxDd = 0
  for (const m of marks) {
    equity += m
    if (equity > peak) peak = equity
    const dd = peak - equity
    if (dd > maxDd) maxDd = dd
  }
  return roundNumber(maxDd)
}

const summarizeConcentration = (bySymbol: ReadonlyMap<string, number>) => {
  if (bySymbol.size === 0) {
    return { topSymbol: null, topSymbolNetUsd: null, netExcludingTopSymbolUsd: null }
  }
  const ranked = [...bySymbol.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const [topSymbol, topSymbolNetUsd] = ranked[0]!
  const total = ranked.reduce((sum, [, v]) => sum + v, 0)
  return {
    topSymbol,
    topSymbolNetUsd: roundNumber(topSymbolNetUsd),
    netExcludingTopSymbolUsd: roundNumber(total - topSymbolNetUsd),
  }
}

const computePairedDollarDelta = (left: ArmEconomicSummary, right: ArmEconomicSummary): PairedDollarDelta => {
  const rightByBatch = new Map(right.batches.map((b) => [b.batchId, b]))
  let matchedBatches = 0
  let leftSum = 0
  let rightSum = 0
  for (const lb of left.batches) {
    const rb = rightByBatch.get(lb.batchId)
    if (rb === undefined) continue
    if (lb.netUsd === null || rb.netUsd === null) continue
    matchedBatches += 1
    leftSum += lb.netUsd
    rightSum += rb.netUsd
  }
  if (matchedBatches === 0) {
    return { matchedBatches: 0, leftNetUsd: null, rightNetUsd: null, deltaUsd: null, meanDeltaUsd: null }
  }
  const deltaUsd = roundNumber(leftSum - rightSum)
  return {
    matchedBatches,
    leftNetUsd: roundNumber(leftSum),
    rightNetUsd: roundNumber(rightSum),
    deltaUsd,
    meanDeltaUsd: roundNumber(deltaUsd / matchedBatches),
  }
}

const simulateArmEconomics = (
  arm: ArmName,
  orderedBatches: readonly {
    readonly batch: PreparedChartPairBatch
    readonly candidates: readonly {
      readonly item: PreparedChartPairItem
      readonly record: EvaluatedCandidateRecord
    }[]
  }[],
): ArmEconomicSummary => {
  const openUntilBySymbol = new Map<string, number>()
  const enteredOriginatingWindows = new Set<string>()
  const symbolNetUsd = new Map<string, number>()
  const pricedMarks: number[] = []
  const batchRecords: BatchEconomicRecord[] = []

  let batchesPriced = 0
  let batchesIdleFiltered = 0
  let batchesMissingReceipt = 0
  let batchesUnpriced = 0
  let markedNetUsd = 0
  let sixBpsSum = 0
  let resumedTafSum = 0
  let admittedLegs = 0
  let rejectedLegs = 0
  let failedLegs = 0
  let missingLegs = 0
  let skippedCoexistingLegs = 0
  let rejectedWinnerUsd = 0
  let admittedLoserUsd = 0
  let inputTokens = 0
  let outputTokens = 0

  for (const { batch, candidates } of orderedBatches) {
    const equityMicros = BigInt(batch.observation.portfolio.brokerState.account.equityMicros)
    const decisionsBySymbol: Record<string, V59XenonFilterDecision> = {}
    const skippedCoexistingSymbols: string[] = []
    let batchHasMissing = false

    const availableCandidates: (typeof candidates)[number][] = []
    for (const c of candidates) {
      const slot =
        arm === 'controlConviction' || arm === 'controlVetoOnly'
          ? c.record.control
          : arm === 'shadowConviction' || arm === 'shadowVetoOnly'
            ? c.record.shadowForward
            : null

      if (slot !== null) {
        inputTokens += slot.inputTokens
        outputTokens += slot.outputTokens
        if (slot.status === 'MISSING_RECEIPT') {
          batchHasMissing = true
          missingLegs += 1
          continue
        }
        if (
          slot.status === 'FAILED' ||
          slot.status === 'INVALID_RESPONSE' ||
          slot.status === 'UNATTEMPTED' ||
          slot.status === 'NO_RETAINED_RECEIPT'
        ) {
          failedLegs += 1
        }
      }

      const openUntil = openUntilBySymbol.get(c.item.symbol)
      const windowKey = `${c.item.ctx.originatingMinute}:${c.item.symbol}`
      if (
        (openUntil !== undefined && c.item.ctx.signalMinute <= openUntil) ||
        enteredOriginatingWindows.has(windowKey)
      ) {
        skippedCoexistingSymbols.push(c.item.symbol)
        skippedCoexistingLegs += 1
        continue
      }
      availableCandidates.push(c)
    }

    if (batchHasMissing) {
      batchesMissingReceipt += 1
      batchRecords.push({
        batchId: batch.batchId,
        observedAt: batch.observedAt,
        status: 'INCOMPLETE_MISSING_RECEIPT',
        netUsd: null,
        sixBpsNetUsd: null,
        resumedTaf2027NetUsd: null,
        admittedSymbols: [],
        skippedCoexistingSymbols,
        droppedReasons: {},
        unpricedReasons: {},
        gapThroughOpenMarkUsd: null,
      })
      continue
    }

    for (const c of availableCandidates) {
      let decision: V59XenonFilterDecision
      if (arm === 'unfiltered') {
        decision = {
          symbol: c.item.symbol,
          tag: c.item.ctx.order.tag,
          side: c.item.ctx.order.side,
          admitted: true,
          rejectionReason: null,
          tier: null,
          catalystBand: null,
          excursionBand: null,
          redFlagBand: null,
          maxRedFlagMicros: 0n,
          maxScoreLowerTailMicros: 0n,
          compositeQualityMicros: 1_000_000n,
        }
      } else {
        const slot =
          arm === 'controlConviction' || arm === 'controlVetoOnly' ? c.record.control : c.record.shadowForward
        const isVetoOnly = arm === 'controlVetoOnly' || arm === 'shadowVetoOnly'
        const maybe = isVetoOnly ? slot.vetoOnlyDecision : slot.convictionDecision
        decision =
          maybe === null
            ? {
                symbol: c.item.symbol,
                tag: c.item.ctx.order.tag,
                side: c.item.ctx.order.side,
                admitted: false,
                rejectionReason: 'FAIL_CLOSED_API_ERROR',
                tier: null,
                catalystBand: null,
                excursionBand: null,
                redFlagBand: null,
                maxRedFlagMicros: v59XenonJevPolicy.scale,
                maxScoreLowerTailMicros: v59XenonJevPolicy.scale,
                compositeQualityMicros: 0n,
              }
            : deserializeFilterDecision(maybe)
      }
      decisionsBySymbol[c.item.symbol] = decision
    }

    const orders = availableCandidates.map((c) => c.item.ctx.order)
    const basket = applyV59BasketHedgePolicy({
      orders,
      decisionsBySymbol,
      mode: 'STRICT_HEDGE_PRESERVING',
      equityMicros,
    })
    const admittedSet = new Set(basket.admittedOrders.map((o) => o.symbol))
    const unpricedReasons: Record<string, TradeUnpricedReason> = {}
    let batchNetUsd = 0
    let batchSixBps = 0
    let batchTaf = 0
    let batchUnpriced = false
    let allUnpricedGapThrough = true
    let gapMarkSum = 0

    for (const c of availableCandidates) {
      const tm = c.record.tradeMark
      if (admittedSet.has(c.item.symbol)) {
        admittedLegs += 1
        if (tm.ok) {
          batchNetUsd += tm.netUsd
          batchSixBps += tm.sixBpsNetUsd
          batchTaf += tm.resumedTaf2027NetUsd
          symbolNetUsd.set(c.item.symbol, (symbolNetUsd.get(c.item.symbol) ?? 0) + tm.netUsd)
          if (tm.netUsd < 0) admittedLoserUsd += tm.netUsd
          openUntilBySymbol.set(c.item.symbol, tm.exitMinute)
          enteredOriginatingWindows.add(`${c.item.ctx.originatingMinute}:${c.item.symbol}`)
        } else {
          batchUnpriced = true
          unpricedReasons[c.item.symbol] = tm.reason
          if (tm.reason === 'STOP_LIMIT_GAP_THROUGH' && tm.gapOpenMarkUsd !== null) {
            gapMarkSum += tm.gapOpenMarkUsd
          } else {
            allUnpricedGapThrough = false
          }
          enteredOriginatingWindows.add(`${c.item.ctx.originatingMinute}:${c.item.symbol}`)
        }
      } else {
        rejectedLegs += 1
        if (tm.ok && tm.netUsd > 0) rejectedWinnerUsd += tm.netUsd
      }
    }

    if (basket.admittedOrders.length === 0) {
      batchesIdleFiltered += 1
      pricedMarks.push(0)
      batchRecords.push({
        batchId: batch.batchId,
        observedAt: batch.observedAt,
        status: 'IDLE_FILTERED',
        netUsd: 0,
        sixBpsNetUsd: 0,
        resumedTaf2027NetUsd: 0,
        admittedSymbols: [],
        skippedCoexistingSymbols,
        droppedReasons: basket.droppedReasons,
        unpricedReasons: {},
        gapThroughOpenMarkUsd: null,
      })
    } else if (batchUnpriced) {
      batchesUnpriced += 1
      batchRecords.push({
        batchId: batch.batchId,
        observedAt: batch.observedAt,
        status: 'UNPRICED',
        netUsd: null,
        sixBpsNetUsd: null,
        resumedTaf2027NetUsd: null,
        admittedSymbols: basket.admittedOrders.map((o) => o.symbol),
        skippedCoexistingSymbols,
        droppedReasons: basket.droppedReasons,
        unpricedReasons,
        gapThroughOpenMarkUsd: allUnpricedGapThrough ? roundNumber(batchNetUsd + gapMarkSum) : null,
      })
    } else {
      const rNet = roundNumber(batchNetUsd)
      const rSix = roundNumber(batchSixBps)
      const rTaf = roundNumber(batchTaf)
      batchesPriced += 1
      markedNetUsd += rNet
      sixBpsSum += rSix
      resumedTafSum += rTaf
      pricedMarks.push(rNet)
      batchRecords.push({
        batchId: batch.batchId,
        observedAt: batch.observedAt,
        status: 'PRICED',
        netUsd: rNet,
        sixBpsNetUsd: rSix,
        resumedTaf2027NetUsd: rTaf,
        admittedSymbols: basket.admittedOrders.map((o) => o.symbol),
        skippedCoexistingSymbols,
        droppedReasons: basket.droppedReasons,
        unpricedReasons: {},
        gapThroughOpenMarkUsd: null,
      })
    }
  }

  const batchesTotal = orderedBatches.length
  const complete = batchesTotal > 0 && batchesMissingReceipt === 0 && batchesUnpriced === 0
  const concentration = summarizeConcentration(symbolNetUsd)

  return {
    arm,
    batchesTotal,
    batchesPriced,
    batchesIdleFiltered,
    batchesMissingReceipt,
    batchesUnpriced,
    netUsd: complete ? roundNumber(markedNetUsd) : null,
    markedNetUsd: roundNumber(markedNetUsd),
    sixBpsNetUsd: complete ? roundNumber(sixBpsSum) : null,
    resumedTaf2027NetUsd: complete ? roundNumber(resumedTafSum) : null,
    maxDrawdownUsd: computeMaxDrawdown(pricedMarks),
    ...concentration,
    admittedLegs,
    rejectedLegs,
    failedLegs,
    missingLegs,
    skippedCoexistingLegs,
    rejectedWinnerUsd: roundNumber(rejectedWinnerUsd),
    admittedLoserUsd: roundNumber(admittedLoserUsd),
    inputTokens,
    outputTokens,
    batches: batchRecords,
  }
}

export const indexSessionBars = (
  rawBars: readonly unknown[],
  sessionDate: string,
  regularOpenAt: string,
  regularCloseAt: string,
): {
  readonly barsBySymbol: ReadonlyMap<string, ReadonlyMap<number, IndexedMinuteBar>>
  readonly flattenMinute: number
} => {
  const openMs = Date.parse(regularOpenAt)
  const closeMs = Date.parse(regularCloseAt)
  if (!Number.isFinite(openMs) || !Number.isFinite(closeMs) || closeMs <= openMs) {
    throw new Error(`Invalid regular session bounds for ${sessionDate}`)
  }
  const barsBySymbol = new Map<string, Map<number, IndexedMinuteBar>>()
  for (const raw of rawBars) {
    const bar = Schema.decodeUnknownSync(ShadowStudyBarSchema, strictParseOptions)(raw)
    if (bar.final === false) continue
    if (bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)) {
      throw new Error(`Malformed OHLC bar for ${bar.symbol} at ${bar.eventAt}`)
    }
    const eventMs = Date.parse(bar.eventAt)
    if (eventMs < openMs || eventMs >= closeMs) {
      throw new Error(`Bar outside regular session window for ${bar.symbol} at ${bar.eventAt}`)
    }
    const offsetMs = eventMs - openMs
    if (offsetMs % 60_000 !== 0) {
      throw new Error(`Misaligned minute bar for ${bar.symbol} at ${bar.eventAt}`)
    }
    const minute = offsetMs / 60_000
    let symMap = barsBySymbol.get(bar.symbol)
    if (symMap === undefined) {
      symMap = new Map<number, IndexedMinuteBar>()
      barsBySymbol.set(bar.symbol, symMap)
    }
    if (symMap.has(minute)) {
      throw new Error(`Duplicate bar for ${bar.symbol} at minute ${minute}`)
    }
    symMap.set(minute, {
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    })
  }
  const flattenMinute = (closeMs - openMs) / 60_000 - defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes
  return { barsBySymbol, flattenMinute }
}

export const scoreChartPairSession = (input: {
  readonly header: unknown
  readonly batches: readonly unknown[]
  readonly receipts: readonly unknown[]
  readonly bars: readonly unknown[]
}): ChartPairSessionReport => {
  const { scope, readBatch } = chartPairSessionReader(input.header)
  const preparedBatches: PreparedChartPairBatch[] = []
  const itemsByRequestId = new Map<
    string,
    { readonly batch: PreparedChartPairBatch; readonly item: PreparedChartPairItem }
  >()

  for (const rawBatch of input.batches) {
    const prepared = readBatch(rawBatch)
    if (prepared === null) continue
    preparedBatches.push(prepared)
    for (const item of prepared.items) {
      if (itemsByRequestId.has(item.requestId)) {
        throw new Error(`Duplicate requestId ${item.requestId} across batches`)
      }
      itemsByRequestId.set(item.requestId, { batch: prepared, item })
    }
  }

  preparedBatches.sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.batchId.localeCompare(b.batchId))

  const calendarSample = preparedBatches[0]?.observation.snapshot.manifest.calendar
  let regularOpenAt: string | undefined
  let regularCloseAt: string | undefined
  if (calendarSample !== undefined && !isContinuousMarket(calendarSample)) {
    const session = regularEquitySessions(calendarSample).find((s) => s.date === scope.sessionDate)
    regularOpenAt = session?.openAt
    regularCloseAt = session?.closeAt
  }
  if (preparedBatches.length > 0 && (regularOpenAt === undefined || regularCloseAt === undefined)) {
    throw new Error(`Missing regular equity session hours for ${scope.sessionDate}`)
  }

  const { barsBySymbol, flattenMinute } =
    regularOpenAt !== undefined && regularCloseAt !== undefined
      ? indexSessionBars(input.bars, scope.sessionDate, regularOpenAt, regularCloseAt)
      : { barsBySymbol: new Map<string, ReadonlyMap<number, IndexedMinuteBar>>(), flattenMinute: 0 }

  // Parse and strictly bind every shadow receipt against its exact prepared wire pair.
  const shadowReceipts = new Map<string, ShadowReceiptEntry>()
  for (const rawReceipt of input.receipts) {
    const receipt = Schema.decodeUnknownSync(ShadowChartReceiptSchema, strictParseOptions)(rawReceipt)
    if (Date.parse(receipt.completedAt) < Date.parse(receipt.startedAt)) {
      throw new Error(`Shadow receipt clock regression for ${receipt.requestId}`)
    }
    const target = itemsByRequestId.get(receipt.requestId)
    if (target === undefined) {
      throw new Error(`Unknown requestId in shadow receipts: ${receipt.requestId}`)
    }
    const { item } = target
    if (receipt.requestHash === item.diagnostics.controlRequestHash) {
      throw new Error(`Reused control requestHash on shadow receipt for ${item.requestId}`)
    }
    if (receipt.requestHash !== item.diagnostics.shadowRequestHash) {
      throw new Error(`Stale or changed shadow requestHash for ${item.requestId}`)
    }
    const orientation =
      receipt.wireOrderHash === item.candidate.wireOrderHash
        ? 'forward'
        : receipt.wireOrderHash === item.reversed.wireOrderHash
          ? 'reversed'
          : null
    if (orientation === null) {
      throw new Error(`Unrecognized wireOrderHash on shadow receipt for ${item.requestId}`)
    }
    const key = `${receipt.requestId}:${orientation}`
    if (shadowReceipts.has(key)) {
      throw new Error(`Duplicate shadow receipt for ${item.requestId} (${orientation})`)
    }
    if (receipt.status === 'FAILED') {
      shadowReceipts.set(key, { status: 'FAILED', failure: receipt.failure, httpStatus: receipt.httpStatus })
      continue
    }
    if (receipt.status === 'NO_RETAINED_RECEIPT') {
      shadowReceipts.set(key, { status: 'NO_RETAINED_RECEIPT' })
      continue
    }
    const responseHash = Result.getOrThrow(canonicalHashV1Result(receipt.response))
    if (responseHash !== receipt.responseHash) {
      throw new Error(`Shadow receipt responseHash mismatch for ${item.requestId} (${orientation})`)
    }
    const orientedRequest = orientation === 'forward' ? item.candidate.request : item.reversed.request
    assertShadowScoreLegendsMatchRequest(orientedRequest, receipt.response)
    const decoded = decodeV59ShadowResponse(orientedRequest, receipt.response)
    if (Result.isFailure(decoded)) {
      shadowReceipts.set(key, {
        status: 'INVALID_RESPONSE',
        reason: classifyInvalidResponseReason(orientedRequest, receipt.response),
        detail: decoded.failure.message,
        usage: extractRawUsageTokens(receipt.response),
      })
      continue
    }
    shadowReceipts.set(key, { status: 'COMPLETED', response: decoded.success })
  }

  const orderedBatches: {
    readonly batch: PreparedChartPairBatch
    readonly candidates: readonly { readonly item: PreparedChartPairItem; readonly record: EvaluatedCandidateRecord }[]
  }[] = []
  const candidates: EvaluatedCandidateRecord[] = []
  const shadowReversedDetails: EvaluatedArmDetails[] = []
  let pairedCompleteCount = 0
  let invariancePairedCount = 0

  for (const batch of preparedBatches) {
    const decodedBatchResult =
      batch.rawResult === null ? null : Result.getOrThrow(decodeJevBatchResult(batch.plan, batch.rawResult))
    const batchCandidates: { readonly item: PreparedChartPairItem; readonly record: EvaluatedCandidateRecord }[] = []

    for (const item of batch.items) {
      const symbolBars = barsBySymbol.get(item.symbol)
      const controlRef = Number(item.ctx.originatingBarCloseMicros) / 1e6
      const controlStop = Number(item.ctx.order.bracketMicros.stopPriceMicros) / 1e6
      const controlFavorable = computeXenonBoundedExcursionPrice(controlRef, item.ctx.order.side, item.ctx.stopBps, 1)
      const shadowRef = item.diagnostics.shadowReferencePrice
      const shadowFavorable = computeXenonBoundedExcursionPrice(
        shadowRef,
        item.ctx.order.side,
        item.diagnostics.shadowExcursionBps,
        1,
      )
      const shadowAdverse = computeXenonBoundedExcursionPrice(
        shadowRef,
        item.ctx.order.side === 'LONG' ? 'SHORT' : 'LONG',
        item.diagnostics.shadowExcursionBps,
        1,
      )
      const excursionStartMinute = item.ctx.signalMinute + 1
      const controlExcursion30m = evaluateExcursion30m(
        item.ctx.order.side,
        controlFavorable,
        controlStop,
        excursionStartMinute,
        symbolBars,
      )
      const shadowExcursion30m = evaluateExcursion30m(
        item.ctx.order.side,
        shadowFavorable,
        shadowAdverse,
        excursionStartMinute,
        symbolBars,
      )
      const tradeMark = evaluateTradeLegMark(
        item.ctx.order,
        item.ctx.signalMinute,
        symbolBars,
        scope.sessionDate,
        flattenMinute,
      )

      const controlSlot = resolveControlSlot(item, decodedBatchResult)
      const controlDetails = evaluateDecodedArm(
        item.symbol,
        item.ctx.order.tag,
        item.ctx.order.side,
        item.control.request,
        controlSlot,
      )

      const fwdEntry = shadowReceipts.get(`${item.requestId}:forward`)
      const fwdSlot: DecodedAnswerSlot = fwdEntry ?? { status: 'MISSING_RECEIPT' }
      const fwdFilterReq = asFilterRequest(item, item.candidate)
      const shadowForward = evaluateDecodedArm(
        item.symbol,
        item.ctx.order.tag,
        item.ctx.order.side,
        fwdFilterReq,
        fwdSlot,
      )

      const revEntry = shadowReceipts.get(`${item.requestId}:reversed`)
      const revSlot: DecodedAnswerSlot = revEntry ?? { status: 'MISSING_RECEIPT' }
      const revFilterReq = asFilterRequest(item, item.reversed)
      const shadowReversed = evaluateDecodedArm(
        item.symbol,
        item.ctx.order.tag,
        item.ctx.order.side,
        revFilterReq,
        revSlot,
      )

      let invarianceReport: SingleStageChoiceOrderInvarianceReport | null = null
      let invarianceAdmissionAgreementConviction: boolean | null = null
      let invarianceAdmissionAgreementVetoOnly: boolean | null = null
      if (fwdEntry?.status === 'COMPLETED' && revEntry?.status === 'COMPLETED') {
        invarianceReport = Result.getOrThrow(
          evaluateV59ShadowChoiceOrderInvariance(item.candidate.request, fwdEntry.response, revEntry.response),
        )
        invarianceAdmissionAgreementConviction =
          shadowForward.convictionDecision !== null && shadowReversed.convictionDecision !== null
            ? shadowForward.convictionDecision.admitted === shadowReversed.convictionDecision.admitted
            : null
        invarianceAdmissionAgreementVetoOnly =
          shadowForward.vetoOnlyDecision !== null && shadowReversed.vetoOnlyDecision !== null
            ? shadowForward.vetoOnlyDecision.admitted === shadowReversed.vetoOnlyDecision.admitted
            : null
        invariancePairedCount += 1
      }

      if (controlDetails.status === 'COMPLETED' && shadowForward.status === 'COMPLETED') {
        pairedCompleteCount += 1
      }

      const record: EvaluatedCandidateRecord = {
        batchId: batch.batchId,
        cycleId: batch.cycleId,
        requestId: item.requestId,
        symbol: item.symbol,
        tag: item.ctx.order.tag,
        side: item.ctx.order.side,
        observedAt: item.observedAt,
        originatingMinute: item.ctx.originatingMinute,
        signalMinute: item.ctx.signalMinute,
        controlExcursion30m,
        shadowExcursion30m,
        tradeMark,
        control: controlDetails,
        shadowForward,
        shadowReversedStatus: shadowReversed.status,
        invarianceReport,
        invarianceAdmissionAgreementConviction,
        invarianceAdmissionAgreementVetoOnly,
      }
      candidates.push(record)
      shadowReversedDetails.push(shadowReversed)
      batchCandidates.push({ item, record })
    }
    orderedBatches.push({ batch, candidates: batchCandidates })
  }

  const controlCoverage = buildCoverageSummary(candidates.map((c) => c.control))
  const shadowForwardCoverage = buildCoverageSummary(candidates.map((c) => c.shadowForward))
  const shadowReversedCoverage = buildCoverageSummary(shadowReversedDetails)

  const studyStatus: StudyStatus =
    shadowForwardCoverage.completed === 0 && candidates.length > 0
      ? 'UNPUBLISHED'
      : shadowForwardCoverage.missingReceipt === 0 &&
          controlCoverage.missingReceipt === 0 &&
          shadowReversedCoverage.missingReceipt === 0 &&
          shadowForwardCoverage.noRetainedReceipt === 0 &&
          controlCoverage.noRetainedReceipt === 0 &&
          shadowReversedCoverage.noRetainedReceipt === 0 &&
          shadowForwardCoverage.failed === 0 &&
          shadowForwardCoverage.invalidResponse === 0 &&
          shadowForwardCoverage.unattempted === 0 &&
          shadowReversedCoverage.failed === 0 &&
          shadowReversedCoverage.invalidResponse === 0 &&
          shadowReversedCoverage.unattempted === 0 &&
          controlCoverage.failed === 0 &&
          controlCoverage.invalidResponse === 0 &&
          controlCoverage.unattempted === 0
        ? 'COMPLETE'
        : 'PARTIAL'

  const controlCalibration = buildCalibrationSummary(
    candidates.map((c) => ({ arm: c.control, excursion: c.controlExcursion30m, tradeMark: c.tradeMark })),
  )
  const shadowCalibration = buildCalibrationSummary(
    candidates.map((c) => ({ arm: c.shadowForward, excursion: c.shadowExcursion30m, tradeMark: c.tradeMark })),
  )

  const matched = candidates.filter((c) => c.control.status === 'COMPLETED' && c.shadowForward.status === 'COMPLETED')
  const matchedControlCal = buildCalibrationSummary(
    matched.map((c) => ({ arm: c.control, excursion: c.controlExcursion30m, tradeMark: c.tradeMark })),
  )
  const matchedShadowCal = buildCalibrationSummary(
    matched.map((c) => ({ arm: c.shadowForward, excursion: c.shadowExcursion30m, tradeMark: c.tradeMark })),
  )
  const pairedDelta: CalibrationDeltaSummary = {
    matchedCount: matched.length,
    allResolvedBrierDelta: subOrNull(
      matchedShadowCal.allResolvedExcursions.brierScore,
      matchedControlCal.allResolvedExcursions.brierScore,
    ),
    allResolvedBssDelta: subOrNull(
      matchedShadowCal.allResolvedExcursions.brierSkillScore,
      matchedControlCal.allResolvedExcursions.brierSkillScore,
    ),
    allResolvedLogLossDelta: subOrNull(
      matchedShadowCal.allResolvedExcursions.logLoss,
      matchedControlCal.allResolvedExcursions.logLoss,
    ),
    allResolvedRocAucDelta: subOrNull(
      matchedShadowCal.allResolvedExcursions.rocAuc,
      matchedControlCal.allResolvedExcursions.rocAuc,
    ),
    decisiveTouchBrierDelta: subOrNull(
      matchedShadowCal.decisiveTouchOnly.brierScore,
      matchedControlCal.decisiveTouchOnly.brierScore,
    ),
    decisiveTouchBssDelta: subOrNull(
      matchedShadowCal.decisiveTouchOnly.brierSkillScore,
      matchedControlCal.decisiveTouchOnly.brierSkillScore,
    ),
    decisiveTouchLogLossDelta: subOrNull(
      matchedShadowCal.decisiveTouchOnly.logLoss,
      matchedControlCal.decisiveTouchOnly.logLoss,
    ),
    decisiveTouchRocAucDelta: subOrNull(
      matchedShadowCal.decisiveTouchOnly.rocAuc,
      matchedControlCal.decisiveTouchOnly.rocAuc,
    ),
    tradeProfitFavorableRocAucDelta: subOrNull(
      matchedShadowCal.tradeProfitFavorableExcursion.rocAuc,
      matchedControlCal.tradeProfitFavorableExcursion.rocAuc,
    ),
    tradeProfitCompositeRocAucDelta: subOrNull(
      matchedShadowCal.tradeProfitCompositeQuality.rocAuc,
      matchedControlCal.tradeProfitCompositeQuality.rocAuc,
    ),
  }

  const arms: Record<ArmName, ArmEconomicSummary> = {
    controlConviction: simulateArmEconomics('controlConviction', orderedBatches),
    controlVetoOnly: simulateArmEconomics('controlVetoOnly', orderedBatches),
    shadowConviction: simulateArmEconomics('shadowConviction', orderedBatches),
    shadowVetoOnly: simulateArmEconomics('shadowVetoOnly', orderedBatches),
    unfiltered: simulateArmEconomics('unfiltered', orderedBatches),
  }

  return {
    sessionDate: scope.sessionDate,
    accountBindingHash: scope.accountBindingHash,
    studyStatus,
    grantsLiveCapitalAuthority: false,
    totalBatches: preparedBatches.length,
    totalCandidates: candidates.length,
    pairedCompleteCount,
    invariancePairedCount,
    coverage: {
      control: controlCoverage,
      shadowForward: shadowForwardCoverage,
      shadowReversed: shadowReversedCoverage,
    },
    calibration: {
      control: controlCalibration,
      shadowForward: shadowCalibration,
      pairedDelta,
    },
    diagnostics: {
      control: buildDiagnosticsSummary(
        candidates.map((c) => ({ arm: c.control, excursion: c.controlExcursion30m, tradeMark: c.tradeMark })),
      ),
      shadowForward: buildDiagnosticsSummary(
        candidates.map((c) => ({ arm: c.shadowForward, excursion: c.shadowExcursion30m, tradeMark: c.tradeMark })),
      ),
    },
    choiceOrderInvariance: buildInvarianceSummary(candidates),
    economics: {
      arms,
      pairedDeltas: {
        shadowConvictionVsControlConviction: computePairedDollarDelta(arms.shadowConviction, arms.controlConviction),
        shadowVetoOnlyVsControlVetoOnly: computePairedDollarDelta(arms.shadowVetoOnly, arms.controlVetoOnly),
        shadowConvictionVsUnfiltered: computePairedDollarDelta(arms.shadowConviction, arms.unfiltered),
        shadowVetoOnlyVsUnfiltered: computePairedDollarDelta(arms.shadowVetoOnly, arms.unfiltered),
      },
    },
    candidates,
  }
}

export interface MultiSessionArmRollup {
  readonly arm: ArmName
  readonly sessionCount: number
  readonly idleSessionCount: number
  readonly incompleteOrUnpricedSessionCount: number
  readonly netUsd: number | null
  readonly markedNetUsd: number
  readonly meanMarkedNetPerSessionUsd: number | null
  readonly sixBpsMarkedNetUsd: number
  readonly resumedTaf2027MarkedNetUsd: number
  readonly maxDrawdownUsd: number
  readonly topSymbol: string | null
  readonly topSymbolNetUsd: number | null
  readonly netExcludingTopSymbolUsd: number | null
}

export interface MultiSessionRollup {
  readonly schemaVersion: 'bayn.jev-chart-pair-multi-session.v1'
  readonly grantsLiveCapitalAuthority: false
  readonly sessionCount: number
  readonly sessionDates: readonly string[]
  readonly idleSessionCount: number
  readonly unpublishedSessionCount: number
  readonly partialSessionCount: number
  readonly completeSessionCount: number
  readonly totalCandidates: number
  readonly pairedCompleteCount: number
  readonly pooledCalibration: {
    readonly control: ArmCalibrationSummary
    readonly shadowForward: ArmCalibrationSummary
  }
  readonly pooledChoiceOrderInvariance: ChoiceOrderInvarianceSummary
  readonly arms: Readonly<Record<ArmName, MultiSessionArmRollup>>
  readonly pairedSessionDeltas: {
    readonly shadowConvictionVsControlConviction: PairedDollarDelta
    readonly shadowVetoOnlyVsControlVetoOnly: PairedDollarDelta
    readonly shadowConvictionVsUnfiltered: PairedDollarDelta
    readonly shadowVetoOnlyVsUnfiltered: PairedDollarDelta
  }
}

const rollupPairedSessions = (
  reports: readonly ChartPairSessionReport[],
  left: ArmName,
  right: ArmName,
): PairedDollarDelta => {
  let matchedBatches = 0
  let leftSum = 0
  let rightSum = 0
  for (const r of reports) {
    const lNet = r.economics.arms[left].netUsd
    const rNet = r.economics.arms[right].netUsd
    if (lNet === null || rNet === null) continue
    matchedBatches += 1
    leftSum += lNet
    rightSum += rNet
  }
  if (matchedBatches === 0) {
    return { matchedBatches: 0, leftNetUsd: null, rightNetUsd: null, deltaUsd: null, meanDeltaUsd: null }
  }
  const deltaUsd = roundNumber(leftSum - rightSum)
  return {
    matchedBatches,
    leftNetUsd: roundNumber(leftSum),
    rightNetUsd: roundNumber(rightSum),
    deltaUsd,
    meanDeltaUsd: roundNumber(deltaUsd / matchedBatches),
  }
}

export const summarizeChartPairSessions = (reports: readonly ChartPairSessionReport[]): MultiSessionRollup => {
  const seenDates = new Set<string>()
  for (const r of reports) {
    Schema.decodeUnknownSync(IsoDateSchema, strictParseOptions)(r.sessionDate)
    if (seenDates.has(r.sessionDate)) {
      throw new Error(`Duplicate sessionDate in multi-session rollup: ${r.sessionDate}`)
    }
    seenDates.add(r.sessionDate)
  }
  const ordered = [...reports].toSorted((a, b) => a.sessionDate.localeCompare(b.sessionDate))
  const allCandidates = ordered.flatMap((r) => r.candidates)
  const armNames: readonly ArmName[] = [
    'controlConviction',
    'controlVetoOnly',
    'shadowConviction',
    'shadowVetoOnly',
    'unfiltered',
  ]
  const arms = Object.fromEntries(
    armNames.map((arm) => {
      const symbolTotals = new Map<string, number>()
      const dailyMarks: number[] = []
      let idleSessionCount = 0
      let incompleteOrUnpricedSessionCount = 0
      let allComplete = ordered.length > 0
      let markedNetUsd = 0
      let sixBpsMarkedNetUsd = 0
      let resumedTaf2027MarkedNetUsd = 0
      for (const r of ordered) {
        const summary = r.economics.arms[arm]
        if (summary.batchesTotal === 0) idleSessionCount += 1
        if (summary.netUsd === null) {
          allComplete = false
          incompleteOrUnpricedSessionCount += 1
        }
        markedNetUsd += summary.markedNetUsd
        for (const b of summary.batches) {
          if (b.status === 'PRICED') {
            sixBpsMarkedNetUsd += b.sixBpsNetUsd ?? 0
            resumedTaf2027MarkedNetUsd += b.resumedTaf2027NetUsd ?? 0
          }
        }
        dailyMarks.push(summary.markedNetUsd)
      }
      // Compute exact per-symbol net contribution from priced candidate records admitted by this arm.
      for (const r of ordered) {
        const batchById = new Map(r.economics.arms[arm].batches.map((b) => [b.batchId, b]))
        for (const c of r.candidates) {
          const b = batchById.get(c.batchId)
          if (b === undefined || b.status !== 'PRICED' || !b.admittedSymbols.includes(c.symbol)) continue
          if (c.tradeMark.ok) {
            symbolTotals.set(c.symbol, (symbolTotals.get(c.symbol) ?? 0) + c.tradeMark.netUsd)
          }
        }
      }
      const concentration = summarizeConcentration(symbolTotals)
      const rollup: MultiSessionArmRollup = {
        arm,
        sessionCount: ordered.length,
        idleSessionCount,
        incompleteOrUnpricedSessionCount,
        netUsd: allComplete ? roundNumber(markedNetUsd) : null,
        markedNetUsd: roundNumber(markedNetUsd),
        meanMarkedNetPerSessionUsd: ordered.length === 0 ? null : roundNumber(markedNetUsd / ordered.length),
        sixBpsMarkedNetUsd: roundNumber(sixBpsMarkedNetUsd),
        resumedTaf2027MarkedNetUsd: roundNumber(resumedTaf2027MarkedNetUsd),
        maxDrawdownUsd: computeMaxDrawdown(dailyMarks),
        ...concentration,
      }
      return [arm, rollup]
    }),
  ) as Record<ArmName, MultiSessionArmRollup>

  return {
    schemaVersion: 'bayn.jev-chart-pair-multi-session.v1',
    grantsLiveCapitalAuthority: false,
    sessionCount: ordered.length,
    sessionDates: ordered.map((r) => r.sessionDate),
    idleSessionCount: ordered.filter((r) => r.totalBatches === 0).length,
    unpublishedSessionCount: ordered.filter((r) => r.studyStatus === 'UNPUBLISHED').length,
    partialSessionCount: ordered.filter((r) => r.studyStatus === 'PARTIAL').length,
    completeSessionCount: ordered.filter((r) => r.studyStatus === 'COMPLETE').length,
    totalCandidates: allCandidates.length,
    pairedCompleteCount: ordered.reduce((s, r) => s + r.pairedCompleteCount, 0),
    pooledCalibration: {
      control: buildCalibrationSummary(
        allCandidates.map((c) => ({ arm: c.control, excursion: c.controlExcursion30m, tradeMark: c.tradeMark })),
      ),
      shadowForward: buildCalibrationSummary(
        allCandidates.map((c) => ({ arm: c.shadowForward, excursion: c.shadowExcursion30m, tradeMark: c.tradeMark })),
      ),
    },
    pooledChoiceOrderInvariance: buildInvarianceSummary(allCandidates),
    arms,
    pairedSessionDeltas: {
      shadowConvictionVsControlConviction: rollupPairedSessions(ordered, 'shadowConviction', 'controlConviction'),
      shadowVetoOnlyVsControlVetoOnly: rollupPairedSessions(ordered, 'shadowVetoOnly', 'controlVetoOnly'),
      shadowConvictionVsUnfiltered: rollupPairedSessions(ordered, 'shadowConviction', 'unfiltered'),
      shadowVetoOnlyVsUnfiltered: rollupPairedSessions(ordered, 'shadowVetoOnly', 'unfiltered'),
    },
  }
}
