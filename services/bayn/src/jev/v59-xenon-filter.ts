import { Result } from 'effect'

import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import {
  notionalMicrosToUsd,
  scaleNotionalMicrosFloorToCents,
  scaleNotionalMicrosHalfToEvenToCents,
  usdToNotionalMicros,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
} from '../strategy/xenon-intraday-core/signals'
import {
  SINGLE_STAGE_HALF_SCALE,
  SINGLE_STAGE_MAX_SCORE_LEVEL,
  SINGLE_STAGE_SCALE,
  divRoundSigned,
  roundUnitToMicros,
  sameKeySet,
  shrinkScoreToMicros,
} from './single-stage-kernel'
import {
  v59XenonJevPolicy,
  type V59BasketHedgeMode,
  type V59ConvictionTier,
  type V59NoulBand,
  type V59RejectionReason,
  type XenonDirection,
  type XenonOrderTag,
} from './v59-xenon-features'
import { V59_XENON_QUESTION_NAMES, decodeV59JevResponse, type V59XenonJevRequest } from './v59-xenon-prompt'

export const bandForV59NoulMicros = (valueMicros: bigint): V59NoulBand =>
  valueMicros <= v59XenonJevPolicy.noulNoAtMostMicros
    ? 'NO'
    : valueMicros >= v59XenonJevPolicy.noulYesAtLeastMicros
      ? 'YES'
      : 'UNCERTAIN'

/**
 * Pure confidence-shrunk Score normalization in exact BigInt micros (`0n..1_000_000n`):
 *   s_tilde = 0.5 + c * (s / 4 - 0.5)
 */
export const shrinkV59ScoreToMicros = (
  score: number,
  confidence: number,
  maxLevel: number = SINGLE_STAGE_MAX_SCORE_LEVEL,
): bigint => shrinkScoreToMicros(score, confidence, maxLevel)

/**
 * Companion-Noul-gated tape regime quality score in exact BigInt micros (`0n..1_000_000n`):
 *   r_raw   = min(1, P(orderly_directional) + P(tight_compression) + 0.35 * P(erratic_whipsaw))
 *   r_tilde = 0.5 + r_id * (r_raw - 0.5)
 */
export const computeV59RegimeQualityMicros = (
  identifiableMicros: bigint,
  probabilities: Readonly<Record<string, number>>,
): bigint => {
  const pOrderly = roundUnitToMicros(probabilities['orderly_directional'] ?? 0)
  const pCompression = roundUnitToMicros(probabilities['tight_compression'] ?? 0)
  const pWhipsaw = roundUnitToMicros(probabilities['erratic_whipsaw'] ?? 0)
  const rawUncapped =
    pOrderly +
    pCompression +
    divRoundSigned(pWhipsaw * v59XenonJevPolicy.erraticWhipsawRegimeWeightMicros, SINGLE_STAGE_SCALE)
  const rRaw = rawUncapped > SINGLE_STAGE_SCALE ? SINGLE_STAGE_SCALE : rawUncapped
  const shrunk =
    SINGLE_STAGE_HALF_SCALE + divRoundSigned(identifiableMicros * (rRaw - SINGLE_STAGE_HALF_SCALE), SINGLE_STAGE_SCALE)
  return shrunk < 0n ? 0n : shrunk > SINGLE_STAGE_SCALE ? SINGLE_STAGE_SCALE : shrunk
}

/**
 * Companion-Noul-gated VWAP posture quality score in exact BigInt micros (`0n..1_000_000n`):
 *   v_raw   = min(1, P(aligned_favorable) + 0.50 * P(pinned_neutral))
 *   v_tilde = 0.5 + v_id * (v_raw - 0.5)
 */
export const computeV59VwapQualityMicros = (
  identifiableMicros: bigint,
  probabilities: Readonly<Record<string, number>>,
): bigint => {
  const pFavorable = roundUnitToMicros(probabilities['aligned_favorable'] ?? 0)
  const pNeutral = roundUnitToMicros(probabilities['pinned_neutral'] ?? 0)
  const rawUncapped =
    pFavorable + divRoundSigned(pNeutral * v59XenonJevPolicy.pinnedNeutralVwapWeightMicros, SINGLE_STAGE_SCALE)
  const vRaw = rawUncapped > SINGLE_STAGE_SCALE ? SINGLE_STAGE_SCALE : rawUncapped
  const shrunk =
    SINGLE_STAGE_HALF_SCALE + divRoundSigned(identifiableMicros * (vRaw - SINGLE_STAGE_HALF_SCALE), SINGLE_STAGE_SCALE)
  return shrunk < 0n ? 0n : shrunk > SINGLE_STAGE_SCALE ? SINGLE_STAGE_SCALE : shrunk
}

export interface V59XenonFilterDecision {
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
  readonly admitted: boolean
  readonly rejectionReason: V59RejectionReason | null
  readonly tier: V59ConvictionTier | null
  readonly catalystBand: V59NoulBand | null
  readonly excursionBand: V59NoulBand | null
  readonly redFlagBand: V59NoulBand | null
  readonly maxRedFlagMicros: bigint
  readonly maxScoreLowerTailMicros: bigint
  readonly compositeQualityMicros: bigint
}

const REQUIRED_REGIME_OPTIONS = Object.freeze({
  orderly_directional: true,
  tight_compression: true,
  erratic_whipsaw: true,
  climactic_exhaustion: true,
})

const REQUIRED_VWAP_OPTIONS = Object.freeze({
  aligned_favorable: true,
  aligned_adverse: true,
  pinned_neutral: true,
  slicing_whipsaw: true,
})

export const hasOpposingScorePeaks = (probabilities: Readonly<Record<string, number>>): boolean => {
  const mass = (level: string) => roundUnitToMicros(probabilities[level] ?? 0)
  const [a, b, middle, c, d] = [mass('0'), mass('1'), mass('2'), mass('3'), mass('4')] as const
  const limit = v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros
  return a + b >= limit && c + d >= limit && middle < (a > b ? a : b) && middle < (c > d ? c : d)
}

export type V59XenonAdmissionMode = 'VETO_ONLY' | 'CONVICTION'
export type V59XenonFilterInterpretation = 'V59_LEGACY' | 'V60_OBSERVED'

const SCORE_UNIFORM_MAD_MICROS = 1_200_000n
const CONFIDENCE_ROUTING_FLOOR_MICROS = SINGLE_STAGE_HALF_SCALE
const ADVERSE_CHOICE_REJECT_AT_LEAST_MICROS = v59XenonJevPolicy.noulYesAtLeastMicros
const FAVORABLE_CHOICE_GROUP_AT_LEAST_MICROS = v59XenonJevPolicy.noulYesAtLeastMicros
const ADVERSE_CHOICE_TIE_OR_MAJORITY_AT_LEAST_MICROS = SINGLE_STAGE_HALF_SCALE

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)

const clampUnitMicros = (value: bigint): bigint =>
  value < 0n ? 0n : value > SINGLE_STAGE_SCALE ? SINGLE_STAGE_SCALE : value

export const computeNoulConfidenceMicros = (noulMicros: bigint): bigint => {
  const delta = 2n * noulMicros - SINGLE_STAGE_SCALE
  return clampUnitMicros(delta < 0n ? -delta : delta)
}

export const computeChoiceConfidenceMicros = (probabilities: Readonly<Record<string, number>>): bigint => {
  const values = Object.values(probabilities).map(roundUnitToMicros)
  if (values.length === 0) return 0n
  if (values.length === 1) return SINGLE_STAGE_SCALE
  const n = BigInt(values.length)
  const maxProb = values.reduce((best, value) => (value > best ? value : best), 0n)
  return clampUnitMicros(divRoundSigned(n * maxProb - SINGLE_STAGE_SCALE, n - 1n))
}

export const hasTiedChoiceTopProbabilities = (probabilities: Readonly<Record<string, number>>): boolean => {
  const values = Object.values(probabilities).map(roundUnitToMicros)
  if (values.length < 2) return false
  let top = -1n
  let second = -1n
  for (const value of values) {
    if (value >= top) {
      second = top
      top = value
    } else if (value > second) {
      second = value
    }
  }
  return top === second
}

export const computeScoreConfidenceMicros = (probabilities: Readonly<Record<string, number>>): bigint => {
  const probs = [0, 1, 2, 3, 4].map((level) => roundUnitToMicros(probabilities[String(level)] ?? 0))
  const maxProb = probs.reduce((best, value) => (value > best ? value : best), 0n)
  let minConfidence = SINGLE_STAGE_SCALE
  for (let mode = 0; mode < probs.length; mode++) {
    if (probs[mode] !== maxProb) continue
    let spread = 0n
    for (let level = 0; level < probs.length; level++) {
      spread += probs[level]! * BigInt(Math.abs(level - mode))
    }
    const conf = clampUnitMicros(
      SINGLE_STAGE_SCALE - divRoundSigned(spread * SINGLE_STAGE_SCALE, SCORE_UNIFORM_MAD_MICROS),
    )
    if (conf < minConfidence) minConfidence = conf
  }
  return minConfidence
}

const shrinkScoreByConfidenceMicros = (
  score: number,
  confidenceMicros: bigint,
  maxLevel: number = SINGLE_STAGE_MAX_SCORE_LEVEL,
): bigint => {
  const normMicros = roundUnitToMicros(score / maxLevel)
  return clampUnitMicros(
    SINGLE_STAGE_HALF_SCALE +
      divRoundSigned(confidenceMicros * (normMicros - SINGLE_STAGE_HALF_SCALE), SINGLE_STAGE_SCALE),
  )
}

export const evaluateV59XenonJevFilter = (input: {
  readonly admission?: V59XenonAdmissionMode
  readonly interpretation?: V59XenonFilterInterpretation
  readonly request: V59XenonJevRequest
  readonly rawResponse: unknown
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
}): V59XenonFilterDecision => {
  const interpretation: V59XenonFilterInterpretation = input.interpretation ?? 'V59_LEGACY'
  const failClosed = (): V59XenonFilterDecision => ({
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
    admitted: false,
    rejectionReason: 'FAIL_CLOSED_API_ERROR',
    tier: null,
    catalystBand: null,
    excursionBand: null,
    redFlagBand: null,
    maxRedFlagMicros: SINGLE_STAGE_SCALE,
    maxScoreLowerTailMicros: SINGLE_STAGE_SCALE,
    compositeQualityMicros: 0n,
  })

  const decoded = decodeV59JevResponse(input.request, input.rawResponse)
  if (Result.isFailure(decoded)) {
    return failClosed()
  }

  const { answers } = decoded.success
  const catalyst = answers[V59_XENON_QUESTION_NAMES.catalystConfirmed]
  const excursion = answers[V59_XENON_QUESTION_NAMES.favorableExcursion]
  const exhaustionChase = answers[V59_XENON_QUESTION_NAMES.exhaustionChase]
  const adverseReversal = answers[V59_XENON_QUESTION_NAMES.adverseReversal]
  const brokenTape = answers[V59_XENON_QUESTION_NAMES.brokenTape]
  const chartId = answers[V59_XENON_QUESTION_NAMES.chartIdentifiable]
  const vwapId = answers[V59_XENON_QUESTION_NAMES.vwapIdentifiable]
  const regime = answers[V59_XENON_QUESTION_NAMES.tapeRegime]
  const vwap = answers[V59_XENON_QUESTION_NAMES.vwapPosture]
  const conviction = answers[V59_XENON_QUESTION_NAMES.directionalConviction]
  const corridor = answers[V59_XENON_QUESTION_NAMES.corridorClarity]
  const tape = answers[V59_XENON_QUESTION_NAMES.tapeQuality]

  if (
    catalyst?.type !== 'noul' ||
    excursion?.type !== 'noul' ||
    exhaustionChase?.type !== 'noul' ||
    adverseReversal?.type !== 'noul' ||
    brokenTape?.type !== 'noul' ||
    chartId?.type !== 'noul' ||
    vwapId?.type !== 'noul' ||
    regime?.type !== 'choice' ||
    vwap?.type !== 'choice' ||
    conviction?.type !== 'score' ||
    corridor?.type !== 'score' ||
    tape?.type !== 'score' ||
    !sameKeySet(REQUIRED_REGIME_OPTIONS, regime.probabilities) ||
    !sameKeySet(REQUIRED_VWAP_OPTIONS, vwap.probabilities)
  ) {
    return failClosed()
  }

  const catMicros = roundUnitToMicros(catalyst.noul)
  const excMicros = roundUnitToMicros(excursion.noul)
  const rf1 = roundUnitToMicros(exhaustionChase.noul)
  const rf2 = roundUnitToMicros(adverseReversal.noul)
  const rf3 = roundUnitToMicros(brokenTape.noul)
  // Red flags combine with exact max — NEVER average away a severe flag.
  const maxRedFlagMicros = rf1 >= rf2 ? (rf1 >= rf3 ? rf1 : rf3) : rf2 >= rf3 ? rf2 : rf3

  const chartIdMicros = roundUnitToMicros(chartId.noul)
  const vwapIdMicros = roundUnitToMicros(vwapId.noul)
  const exhaustRegimeMicros = roundUnitToMicros(regime.probabilities['climactic_exhaustion'] ?? 0)

  const convTail =
    roundUnitToMicros(conviction.probabilities['0'] ?? 0) + roundUnitToMicros(conviction.probabilities['1'] ?? 0)
  const corrTail =
    roundUnitToMicros(corridor.probabilities['0'] ?? 0) + roundUnitToMicros(corridor.probabilities['1'] ?? 0)
  const tapeTail = roundUnitToMicros(tape.probabilities['0'] ?? 0) + roundUnitToMicros(tape.probabilities['1'] ?? 0)
  const maxScoreLowerTailMicros =
    convTail >= corrTail ? (convTail >= tapeTail ? convTail : tapeTail) : corrTail >= tapeTail ? corrTail : tapeTail

  const isV60Observed = interpretation === 'V60_OBSERVED'
  const convEffConfMicros = isV60Observed
    ? minBigInt(roundUnitToMicros(conviction.confidence), computeScoreConfidenceMicros(conviction.probabilities))
    : 0n
  const corrEffConfMicros = isV60Observed
    ? minBigInt(roundUnitToMicros(corridor.confidence), computeScoreConfidenceMicros(corridor.probabilities))
    : 0n
  const tapeEffConfMicros = isV60Observed
    ? minBigInt(roundUnitToMicros(tape.confidence), computeScoreConfidenceMicros(tape.probabilities))
    : 0n
  const minEffectiveScoreConfMicros = minBigInt(convEffConfMicros, minBigInt(corrEffConfMicros, tapeEffConfMicros))

  const regimePresent = chartIdMicros >= v59XenonJevPolicy.regimeIdentifiableAtLeastMicros
  const whipsawRegimeMicros = roundUnitToMicros(regime.probabilities['erratic_whipsaw'] ?? 0)
  const adverseRegimeMicros = exhaustRegimeMicros + whipsawRegimeMicros
  const favorableRegimeMicros =
    roundUnitToMicros(regime.probabilities['orderly_directional'] ?? 0) +
    roundUnitToMicros(regime.probabilities['tight_compression'] ?? 0)
  const reportedRegimeConfMicros = roundUnitToMicros(regime.confidence)
  const derivedRegimeConfMicros = isV60Observed ? computeChoiceConfidenceMicros(regime.probabilities) : 0n
  const effectiveRegimeConfMicros = minBigInt(reportedRegimeConfMicros, derivedRegimeConfMicros)
  const regimeTied = isV60Observed && regimePresent ? hasTiedChoiceTopProbabilities(regime.probabilities) : false

  const vwapPresent = vwapIdMicros >= v59XenonJevPolicy.noulYesAtLeastMicros
  const adverseVwapMicros =
    roundUnitToMicros(vwap.probabilities['aligned_adverse'] ?? 0) +
    roundUnitToMicros(vwap.probabilities['slicing_whipsaw'] ?? 0)
  const nonAdverseVwapMicros =
    roundUnitToMicros(vwap.probabilities['aligned_favorable'] ?? 0) +
    roundUnitToMicros(vwap.probabilities['pinned_neutral'] ?? 0)
  const reportedVwapConfMicros = roundUnitToMicros(vwap.confidence)
  const derivedVwapConfMicros = isV60Observed ? computeChoiceConfidenceMicros(vwap.probabilities) : 0n
  const effectiveVwapConfMicros = minBigInt(reportedVwapConfMicros, derivedVwapConfMicros)
  const vwapTied = isV60Observed && vwapPresent ? hasTiedChoiceTopProbabilities(vwap.probabilities) : false

  const convMicros = isV60Observed
    ? shrinkScoreByConfidenceMicros(conviction.score, convEffConfMicros)
    : shrinkV59ScoreToMicros(conviction.score, conviction.confidence)
  const corrMicros = isV60Observed
    ? shrinkScoreByConfidenceMicros(corridor.score, corrEffConfMicros)
    : shrinkV59ScoreToMicros(corridor.score, corridor.confidence)
  const tapeMicros = isV60Observed
    ? shrinkScoreByConfidenceMicros(tape.score, tapeEffConfMicros)
    : shrinkV59ScoreToMicros(tape.score, tape.confidence)
  const regimeQualityMicros = isV60Observed
    ? regimePresent
      ? computeV59RegimeQualityMicros(minBigInt(chartIdMicros, effectiveRegimeConfMicros), regime.probabilities)
      : SINGLE_STAGE_HALF_SCALE
    : computeV59RegimeQualityMicros(chartIdMicros, regime.probabilities)
  const vwapQualityMicros = isV60Observed
    ? vwapPresent
      ? computeV59VwapQualityMicros(minBigInt(vwapIdMicros, effectiveVwapConfMicros), vwap.probabilities)
      : SINGLE_STAGE_HALF_SCALE
    : computeV59VwapQualityMicros(vwapIdMicros, vwap.probabilities)

  const w = v59XenonJevPolicy.weights
  const compositeQualityMicros =
    (w.catalystConfirmed * catMicros +
      w.favorableExcursion * excMicros +
      w.directionalConviction * convMicros +
      w.corridorClarity * corrMicros +
      w.tapeQuality * tapeMicros +
      w.regimeQuality * regimeQualityMicros +
      w.vwapQuality * vwapQualityMicros) /
    100n

  const catalystBand = bandForV59NoulMicros(catMicros)
  const excursionBand = bandForV59NoulMicros(excMicros)
  const redFlagBand = bandForV59NoulMicros(maxRedFlagMicros)

  const reject = (rejectionReason: V59RejectionReason): V59XenonFilterDecision => ({
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
    admitted: false,
    rejectionReason,
    tier: null,
    catalystBand,
    excursionBand,
    redFlagBand,
    maxRedFlagMicros,
    maxScoreLowerTailMicros,
    compositeQualityMicros,
  })

  if (maxRedFlagMicros >= v59XenonJevPolicy.redFlagVetoAtLeastMicros) {
    return reject('RED_FLAG_VETO')
  }
  if (chartIdMicros <= v59XenonJevPolicy.chartUnreadableAtMostMicros) {
    return reject('UNREADABLE_CHART')
  }
  if (isV60Observed) {
    if (
      regimePresent &&
      (exhaustRegimeMicros >= v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros ||
        adverseRegimeMicros >= ADVERSE_CHOICE_REJECT_AT_LEAST_MICROS)
    ) {
      return reject('REGIME_EXHAUSTION')
    }
    if (vwapPresent && adverseVwapMicros >= ADVERSE_CHOICE_REJECT_AT_LEAST_MICROS) {
      return reject('THESIS_UNSUPPORTED')
    }
    if (
      maxScoreLowerTailMicros >= v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros ||
      minEffectiveScoreConfMicros === 0n
    ) {
      return reject('BIMODAL_SCORE_RISK')
    }
    if (catalystBand === 'NO' || excursionBand === 'NO') {
      return reject('THESIS_UNSUPPORTED')
    }
    if (input.admission === 'VETO_ONLY') {
      if ((regimePresent && effectiveRegimeConfMicros === 0n) || (vwapPresent && effectiveVwapConfMicros === 0n)) {
        return reject('MIDDLE_BAND_UNCERTAIN')
      }
      return {
        symbol: input.symbol,
        tag: input.tag,
        side: input.side,
        admitted: true,
        rejectionReason: null,
        tier: null,
        catalystBand,
        excursionBand,
        redFlagBand,
        maxRedFlagMicros,
        maxScoreLowerTailMicros,
        compositeQualityMicros,
      }
    }
    if (catalystBand === 'UNCERTAIN' && excursionBand === 'UNCERTAIN') {
      return reject('BOTH_CORE_UNCERTAIN')
    }
    if (!regimePresent || minEffectiveScoreConfMicros < CONFIDENCE_ROUTING_FLOOR_MICROS) {
      return reject('MIDDLE_BAND_UNCERTAIN')
    }
    if (
      adverseRegimeMicros >= ADVERSE_CHOICE_TIE_OR_MAJORITY_AT_LEAST_MICROS ||
      (effectiveRegimeConfMicros < CONFIDENCE_ROUTING_FLOOR_MICROS &&
        favorableRegimeMicros < FAVORABLE_CHOICE_GROUP_AT_LEAST_MICROS) ||
      (reportedRegimeConfMicros < CONFIDENCE_ROUTING_FLOOR_MICROS &&
        derivedRegimeConfMicros >= CONFIDENCE_ROUTING_FLOOR_MICROS) ||
      (regimeTied && favorableRegimeMicros < FAVORABLE_CHOICE_GROUP_AT_LEAST_MICROS)
    ) {
      return reject('MIDDLE_BAND_UNCERTAIN')
    }
    if (
      vwapPresent &&
      (adverseVwapMicros >= ADVERSE_CHOICE_TIE_OR_MAJORITY_AT_LEAST_MICROS ||
        (effectiveVwapConfMicros < CONFIDENCE_ROUTING_FLOOR_MICROS &&
          nonAdverseVwapMicros < FAVORABLE_CHOICE_GROUP_AT_LEAST_MICROS) ||
        (reportedVwapConfMicros < CONFIDENCE_ROUTING_FLOOR_MICROS &&
          derivedVwapConfMicros >= CONFIDENCE_ROUTING_FLOOR_MICROS) ||
        (vwapTied && nonAdverseVwapMicros < FAVORABLE_CHOICE_GROUP_AT_LEAST_MICROS))
    ) {
      return reject('MIDDLE_BAND_UNCERTAIN')
    }
  } else {
    if (regimePresent && exhaustRegimeMicros >= v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros) {
      return reject('REGIME_EXHAUSTION')
    }
    if (input.admission === 'VETO_ONLY') {
      if ([conviction, corridor, tape].some((score) => hasOpposingScorePeaks(score.probabilities))) {
        return reject('BIMODAL_SCORE_RISK')
      }
      return {
        symbol: input.symbol,
        tag: input.tag,
        side: input.side,
        admitted: true,
        rejectionReason: null,
        tier: null,
        catalystBand,
        excursionBand,
        redFlagBand,
        maxRedFlagMicros,
        maxScoreLowerTailMicros,
        compositeQualityMicros,
      }
    }
    if (maxScoreLowerTailMicros >= v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros) {
      return reject('BIMODAL_SCORE_RISK')
    }
    if (catalystBand === 'NO' || excursionBand === 'NO') {
      return reject('THESIS_UNSUPPORTED')
    }
    if (catalystBand === 'UNCERTAIN' && excursionBand === 'UNCERTAIN') {
      return reject('BOTH_CORE_UNCERTAIN')
    }
  }

  let tier: V59ConvictionTier
  if (catalystBand === 'YES' && excursionBand === 'YES' && redFlagBand === 'NO') {
    if (compositeQualityMicros < v59XenonJevPolicy.compositeHighConvictionAtLeastMicros) {
      return reject('COMPOSITE_BELOW_FLOOR')
    }
    tier = 'HIGH_CONVICTION'
  } else if (catalystBand === 'YES' && excursionBand === 'YES' && redFlagBand === 'UNCERTAIN') {
    if (compositeQualityMicros < v59XenonJevPolicy.compositeCautiousStandardAtLeastMicros) {
      return reject('MIDDLE_BAND_UNCERTAIN')
    }
    tier = 'CAUTIOUS_STANDARD'
  } else if (
    (catalystBand === 'YES' && excursionBand === 'UNCERTAIN' && redFlagBand === 'NO') ||
    (catalystBand === 'UNCERTAIN' && excursionBand === 'YES' && redFlagBand === 'NO')
  ) {
    if (compositeQualityMicros < v59XenonJevPolicy.compositeStandardAtLeastMicros) {
      return reject('MIDDLE_BAND_UNCERTAIN')
    }
    tier = 'STANDARD_CONVICTION'
  } else {
    return reject('MIDDLE_BAND_UNCERTAIN')
  }

  return {
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
    admitted: true,
    rejectionReason: null,
    tier,
    catalystBand,
    excursionBand,
    redFlagBand,
    maxRedFlagMicros,
    maxScoreLowerTailMicros,
    compositeQualityMicros,
  }
}

export interface V59BasketFilterResult {
  readonly admittedOrders: readonly XenonPlannedEnterOrder[]
  readonly droppedReasons: Readonly<Record<string, string>>
  readonly orphanHedgeDropped: boolean
  readonly unhedgedEmitted: boolean
}

type BasketLegDecision = Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>

const compareF3LegPriority = (
  left: XenonPlannedEnterOrder,
  right: XenonPlannedEnterOrder,
  decisionsBySymbol: Readonly<Record<string, BasketLegDecision>>,
  reconciledFills?: ReadonlySet<string>,
): number => {
  const leftHeld = reconciledFills?.has(left.symbol) === true
  const rightHeld = reconciledFills?.has(right.symbol) === true
  if (leftHeld !== rightHeld) return leftHeld ? -1 : 1
  const leftQ = decisionsBySymbol[left.symbol]?.compositeQualityMicros ?? 0n
  const rightQ = decisionsBySymbol[right.symbol]?.compositeQualityMicros ?? 0n
  if (leftQ !== rightQ) return leftQ > rightQ ? -1 : 1
  return left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0
}

const withScaledNotional = (order: XenonPlannedEnterOrder, notionalMicros: bigint): XenonPlannedEnterOrder => ({
  ...order,
  notionalMicros,
  notionalUsd: notionalMicrosToUsd(notionalMicros),
})

const NET_CAPPED_UNHEDGED_F1_FRACTION_MICROS = roundUnitToMicros(v59XenonJevPolicy.netCappedUnhedgedF1MaxEquityFraction)

/**
 * Applies the deterministic basket-hedge policy after per-candidate Jev decisions using exact
 * `bigint` micros arithmetic (zero IEEE-754 rescaling or rounding drift).
 * Strict mode requires a paired plan. Each order still needs a separate broker fill.
 */
export const applyV59BasketHedgePolicy = (input: {
  readonly orders: readonly XenonPlannedOrder[]
  readonly decisionsBySymbol: Readonly<Record<string, BasketLegDecision>>
  readonly reconciledFills?: ReadonlySet<string>
  readonly mode?: V59BasketHedgeMode
  readonly plannedF1DirNotionalMicros?: bigint
  readonly equityMicros?: bigint
  readonly equityUsd?: number
  readonly minOrderNotionalMicros?: bigint
  readonly minOrderNotionalUsd?: number
}): V59BasketFilterResult => {
  const mode: V59BasketHedgeMode = input.mode ?? 'STRICT_HEDGE_PRESERVING'
  const equityMicros =
    input.equityMicros !== undefined
      ? input.equityMicros > 0n
        ? input.equityMicros
        : 0n
      : usdToNotionalMicros(input.equityUsd ?? 0)
  const minOrderNotionalMicros =
    input.minOrderNotionalMicros !== undefined
      ? input.minOrderNotionalMicros > 0n
        ? input.minOrderNotionalMicros
        : 0n
      : usdToNotionalMicros(input.minOrderNotionalUsd ?? defaultXenonIntradayCorePolicy.minOrderNotionalUsd)
  const enters = input.orders.filter((order): order is XenonPlannedEnterOrder => order.action === 'ENTER')
  if (enters.length === 0) {
    return {
      admittedOrders: [],
      droppedReasons: {},
      orphanHedgeDropped: false,
      unhedgedEmitted: false,
    }
  }

  const isF1 = enters.some((order) => order.tag.startsWith('F1_'))
  const isF3W1a = enters.some((order) => order.tag.startsWith('F3_W1A_'))

  const droppedReasons: Record<string, string> = {}
  const rawAdmitted: XenonPlannedEnterOrder[] = []
  for (const order of enters) {
    if (input.reconciledFills?.has(order.symbol) === true) {
      rawAdmitted.push(order)
      continue
    }
    const decision = input.decisionsBySymbol[order.symbol]
    if (decision === undefined) {
      droppedReasons[order.symbol] = 'FAIL_CLOSED_MISSING_DECISION'
    } else if (!decision.admitted) {
      droppedReasons[order.symbol] = decision.rejectionReason ?? 'JEV_REJECTED'
    } else {
      rawAdmitted.push(order)
    }
  }

  if (mode === 'INDEPENDENT_PER_LEG') {
    const plannedL = enters.filter((o) => o.side === 'LONG').length
    const plannedS = enters.filter((o) => o.side === 'SHORT').length
    const admL = rawAdmitted.filter((o) => o.side === 'LONG').length
    const admS = rawAdmitted.filter((o) => o.side === 'SHORT').length
    const unhedgedEmitted = plannedL > 0 && plannedS > 0 && rawAdmitted.length > 0 && (admL === 0 || admS === 0)
    return {
      admittedOrders: rawAdmitted,
      droppedReasons,
      orphanHedgeDropped: false,
      unhedgedEmitted,
    }
  }

  if (isF1) {
    const plannedDir = enters.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const admHedge = rawAdmitted.filter((o) => o.tag === 'F1_MEGA_HEDGE')
    const admDir = rawAdmitted.filter((o) => o.tag !== 'F1_MEGA_HEDGE')

    if (admDir.length === 0) {
      for (const ho of admHedge) {
        droppedReasons[ho.symbol] = 'VETO_ORPHAN_HEDGE'
      }
      return {
        admittedOrders: [],
        droppedReasons,
        orphanHedgeDropped: admHedge.length > 0,
        unhedgedEmitted: false,
      }
    }

    const capUnhedgedF1DirectionalOrders = (): V59BasketFilterResult => {
      // NET_CAPPED_HEDGE_PRESERVING: allow directional legs capped at floor(0.50 * equityMicros)
      // in exact bigint micros so the aggregate sum strictly satisfies `2 * sum <= equityMicros`.
      const capMicros = (equityMicros * NET_CAPPED_UNHEDGED_F1_FRACTION_MICROS) / SINGLE_STAGE_SCALE
      const dirSumMicros = admDir.reduce((sum, o) => sum + o.notionalMicros, 0n)
      if (dirSumMicros > capMicros && dirSumMicros > 0n) {
        const scaled: XenonPlannedEnterOrder[] = []
        for (const dirOrder of admDir) {
          const scaledMicros = scaleNotionalMicrosFloorToCents(dirOrder.notionalMicros, capMicros, dirSumMicros)
          if (scaledMicros >= minOrderNotionalMicros) {
            scaled.push(withScaledNotional(dirOrder, scaledMicros))
          } else {
            droppedReasons[dirOrder.symbol] = 'DIR_SCALED_BELOW_MIN_NOTIONAL'
          }
        }
        return {
          admittedOrders: scaled,
          droppedReasons,
          orphanHedgeDropped: false,
          unhedgedEmitted: scaled.length > 0,
        }
      }
      return {
        admittedOrders: admDir,
        droppedReasons,
        orphanHedgeDropped: false,
        unhedgedEmitted: true,
      }
    }

    const hedge = admHedge[0]
    if (
      hedge !== undefined &&
      (admHedge.length !== 1 || admDir.some((dir) => dir.side === hedge.side || dir.symbol === hedge.symbol))
    ) {
      for (const order of rawAdmitted) droppedReasons[order.symbol] = 'VETO_INVALID_HEDGE'
      return { admittedOrders: [], droppedReasons, orphanHedgeDropped: false, unhedgedEmitted: false }
    }

    if (admHedge.length === 0) {
      if (mode === 'STRICT_HEDGE_PRESERVING') {
        for (const dirOrder of admDir) {
          droppedReasons[dirOrder.symbol] = 'VETO_MISSING_HEDGE'
        }
        return {
          admittedOrders: [],
          droppedReasons,
          orphanHedgeDropped: false,
          unhedgedEmitted: false,
        }
      }
      return capUnhedgedF1DirectionalOrders()
    }

    const out: XenonPlannedEnterOrder[] = []
    if (admHedge.length > 0) {
      const filteredDirMicros = plannedDir.reduce((sum, o) => sum + o.notionalMicros, 0n)
      const suppliedDirMicros =
        input.plannedF1DirNotionalMicros !== undefined && input.plannedF1DirNotionalMicros > 0n
          ? input.plannedF1DirNotionalMicros
          : 0n
      const origDirMicros = suppliedDirMicros > filteredDirMicros ? suppliedDirMicros : filteredDirMicros
      const admDirMicros = admDir.reduce((sum, o) => sum + o.notionalMicros, 0n)
      const ratioNum = admDirMicros < origDirMicros ? admDirMicros : origDirMicros
      for (const ho of admHedge) {
        if (input.reconciledFills?.has(ho.symbol) === true) {
          out.push(ho)
          continue
        }
        const scaledMicros =
          origDirMicros > 0n ? scaleNotionalMicrosHalfToEvenToCents(ho.notionalMicros, ratioNum, origDirMicros) : 0n
        const cappedMicros = scaledMicros > ho.notionalMicros ? ho.notionalMicros : scaledMicros
        if (cappedMicros >= minOrderNotionalMicros) {
          out.push(withScaledNotional(ho, cappedMicros))
        } else {
          droppedReasons[ho.symbol] = 'HEDGE_SCALED_BELOW_MIN_NOTIONAL'
        }
      }
    }
    if (out.length === 0) {
      if (mode === 'STRICT_HEDGE_PRESERVING') {
        for (const dirOrder of admDir) {
          droppedReasons[dirOrder.symbol] = 'VETO_MISSING_HEDGE'
        }
        return {
          admittedOrders: [],
          droppedReasons,
          orphanHedgeDropped: false,
          unhedgedEmitted: false,
        }
      }
      return capUnhedgedF1DirectionalOrders()
    }
    out.push(...admDir)
    const plannedL = enters.filter((o) => o.side === 'LONG').length
    const plannedS = enters.filter((o) => o.side === 'SHORT').length
    const admL = out.filter((o) => o.side === 'LONG').length
    const admS = out.filter((o) => o.side === 'SHORT').length
    const unhedgedEmitted = plannedL > 0 && plannedS > 0 && out.length > 0 && (admL === 0 || admS === 0)
    return {
      admittedOrders: out,
      droppedReasons,
      orphanHedgeDropped: false,
      unhedgedEmitted,
    }
  }

  if (isF3W1a) {
    const compare = (a: XenonPlannedEnterOrder, b: XenonPlannedEnterOrder) =>
      compareF3LegPriority(a, b, input.decisionsBySymbol, input.reconciledFills)
    const admLongs = rawAdmitted.filter((o) => o.side === 'LONG').toSorted(compare)
    const admShorts = rawAdmitted.filter((o) => o.side === 'SHORT').toSorted(compare)
    const k = Math.min(admLongs.length, admShorts.length)
    if (k === 0) {
      for (const order of rawAdmitted) {
        droppedReasons[order.symbol] = 'VETO_UNPAIRED_F3_BASKET'
      }
      return {
        admittedOrders: [],
        droppedReasons,
        orphanHedgeDropped: false,
        unhedgedEmitted: false,
      }
    }
    for (const extraLong of admLongs.slice(k)) {
      droppedReasons[extraLong.symbol] = 'VETO_UNPAIRED_F3_EXCESS_LONG'
    }
    for (const extraShort of admShorts.slice(k)) {
      droppedReasons[extraShort.symbol] = 'VETO_UNPAIRED_F3_EXCESS_SHORT'
    }
    // Execution submits one order per decision. Finish the current pair before starting the next.
    const admittedOrders =
      input.reconciledFills === undefined
        ? [...admLongs.slice(0, k), ...admShorts.slice(0, k)]
        : admLongs.slice(0, k).flatMap((long, index) => [long, admShorts[index]!])
    return {
      admittedOrders,
      droppedReasons,
      orphanHedgeDropped: false,
      unhedgedEmitted: false,
    }
  }

  return {
    admittedOrders: rawAdmitted,
    droppedReasons,
    orphanHedgeDropped: false,
    unhedgedEmitted: false,
  }
}
