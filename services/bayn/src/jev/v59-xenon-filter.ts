import { Result, Schema } from 'effect'

import { IsoDateSchema } from '../schemas'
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
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from './protocol-features'
import { usesXenonCompletedOrderFlow } from './protocol-schema'
import {
  V59_XENON_QUESTION_NAMES,
  decodeV59JevResponse,
  matchesXenonQuestionsForDirection,
  type V59XenonJevRequest,
  type XenonQuestionSetVersion,
} from './v59-xenon-prompt'
import { matchesV62XenonQuestionsForDirection } from './v62-xenon-prompt'
import { ClosingBarsSchema, maximumUnverifiedGap } from './xenon-history'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import { isMarketContextWithBenchmarkTechnical } from './xenon-market-context'
import {
  computeObservedMarketBarContext,
  STANDARD_REGULAR_SESSION_MINUTES,
  type ObservedMarketBarContextInput,
} from './xenon-observed-market'
import { isTapeContextWithOrderFlow } from './xenon-tape-context'
import { requireIncumbentLeg } from './setups/incumbent-metadata'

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

export const evaluateV59XenonJevFilter = (input: {
  readonly protocol?: { readonly schemaVersion: string; readonly equityPolicyHash?: string }
  readonly admission?: V59XenonAdmissionMode
  readonly request: V59XenonJevRequest
  readonly rawResponse: unknown
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
}): V59XenonFilterDecision => {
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

  const isV62 = input.protocol !== undefined && isJevProtocolV62OrNewer(input.protocol)
  const v60 = isPaperXenonV60OrNewerProtocol(input.protocol) || isV62
  const orderFlow = (input.protocol !== undefined && usesXenonCompletedOrderFlow(input.protocol)) || isV62
  if (
    input.protocol !== undefined &&
    !orderFlow &&
    (input.request.state?.candidate?.taSignals !== undefined ||
      (input.request.state?.candidate?.marketContext !== undefined &&
        isMarketContextWithBenchmarkTechnical(input.request.state.candidate.marketContext)))
  ) {
    return failClosed()
  }
  if (v60) {
    const candidate = input.request.state?.candidate
    const expectedQuestionSet: XenonQuestionSetVersion = orderFlow ? 'v60_order_flow' : 'v60'
    const isOpeningPair = requireIncumbentLeg(input.tag).isPairLeg
    const hasCompatibleMarket =
      candidate?.marketContext === undefined ||
      isMarketContextWithBenchmarkTechnical(candidate.marketContext) === orderFlow
    const hasCompatibleTape =
      candidate?.tapeContext === undefined || isTapeContextWithOrderFlow(candidate.tapeContext) === orderFlow
    const hasCompatibleSleeve = orderFlow
      ? candidate?.sleeveFamily !== 'OPENING_MEAN_REVERSION_PAIR' &&
        (!isOpeningPair || candidate?.sleeveFamily === 'OPENING_MOMENTUM_PAIR')
      : candidate?.sleeveFamily !== 'OPENING_MOMENTUM_PAIR'
    const questionsMatch = isV62
      ? matchesV62XenonQuestionsForDirection(input.request, input.side)
      : matchesXenonQuestionsForDirection(input.request, input.side, expectedQuestionSet)
    if (
      input.request.state?.symbol !== input.symbol ||
      candidate?.direction !== input.side ||
      !hasCompatibleMarket ||
      !hasCompatibleTape ||
      !hasCompatibleSleeve ||
      !questionsMatch
    ) {
      return failClosed()
    }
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

  const convMicros = shrinkV59ScoreToMicros(conviction.score, conviction.confidence)
  const corrMicros = shrinkV59ScoreToMicros(corridor.score, corridor.confidence)
  const tapeMicros = shrinkV59ScoreToMicros(tape.score, tape.confidence)
  // Choice always returns a distribution. Without an identifiable subject it contributes neutral quality.
  const regimePresent = chartIdMicros >= v59XenonJevPolicy.regimeIdentifiableAtLeastMicros
  const vwapPresent = vwapIdMicros >= v59XenonJevPolicy.regimeIdentifiableAtLeastMicros
  const regimeQualityMicros = computeV59RegimeQualityMicros(
    v60 && !regimePresent ? 0n : chartIdMicros,
    regime.probabilities,
  )
  const vwapQualityMicros = computeV59VwapQualityMicros(v60 && !vwapPresent ? 0n : vwapIdMicros, vwap.probabilities)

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

  // Under dormant v62, screen `F1_MEGA_HEDGE` strictly on tape and liquidity hygiene
  // (brokenTape, readable chart, and tapeQuality lower tail) — never directional SPY
  // continuation vetoes that kill counter-trend hedges and collapse the F1 basket.
  if (isV62 && input.tag === 'F1_MEGA_HEDGE') {
    const hedgeReject = (rejectionReason: V59RejectionReason): V59XenonFilterDecision => ({
      symbol: input.symbol,
      tag: input.tag,
      side: input.side,
      admitted: false,
      rejectionReason,
      tier: null,
      catalystBand,
      excursionBand,
      redFlagBand: bandForV59NoulMicros(rf3),
      maxRedFlagMicros: rf3,
      maxScoreLowerTailMicros: tapeTail,
      compositeQualityMicros,
    })
    if (rf3 >= v59XenonJevPolicy.redFlagVetoAtLeastMicros) {
      return hedgeReject('RED_FLAG_VETO')
    }
    if (chartIdMicros <= v59XenonJevPolicy.chartUnreadableAtMostMicros) {
      return hedgeReject('UNREADABLE_CHART')
    }
    if (tapeTail >= v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros) {
      return hedgeReject('BIMODAL_SCORE_RISK')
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
      redFlagBand: bandForV59NoulMicros(rf3),
      maxRedFlagMicros: rf3,
      maxScoreLowerTailMicros: tapeTail,
      compositeQualityMicros,
    }
  }

  if (maxRedFlagMicros >= v59XenonJevPolicy.redFlagVetoAtLeastMicros) {
    return reject('RED_FLAG_VETO')
  }
  if (chartIdMicros <= v59XenonJevPolicy.chartUnreadableAtMostMicros) {
    return reject('UNREADABLE_CHART')
  }
  if (v60) {
    // Group answers by economic direction. A split between two adverse labels still counts as adverse.
    const adverseRegime = regimePresent
      ? exhaustRegimeMicros + roundUnitToMicros(regime.probabilities['erratic_whipsaw'] ?? 0)
      : 0n
    const adverseVwap = vwapPresent
      ? roundUnitToMicros(vwap.probabilities['aligned_adverse'] ?? 0) +
        roundUnitToMicros(vwap.probabilities['slicing_whipsaw'] ?? 0)
      : 0n
    if (adverseRegime >= v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros) return reject('REGIME_EXHAUSTION')
    if (adverseVwap >= v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros) return reject('THESIS_UNSUPPORTED')
    if (adverseRegime >= SINGLE_STAGE_HALF_SCALE || adverseVwap >= SINGLE_STAGE_HALF_SCALE)
      return reject('MIDDLE_BAND_UNCERTAIN')
  } else if (regimePresent && exhaustRegimeMicros >= v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros) {
    return reject('REGIME_EXHAUSTION')
  }
  if (v60 || input.admission !== 'VETO_ONLY') {
    if (maxScoreLowerTailMicros >= v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros)
      return reject('BIMODAL_SCORE_RISK')
    if (catalystBand === 'NO' || excursionBand === 'NO') return reject('THESIS_UNSUPPORTED')
  } else if ([conviction, corridor, tape].some((score) => hasOpposingScorePeaks(score.probabilities))) {
    return reject('BIMODAL_SCORE_RISK')
  }
  if (input.admission === 'VETO_ONLY') {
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
    const plannedDir = enters.filter((o) => !requireIncumbentLeg(o.tag).isHedgeLeg)
    const admHedge = rawAdmitted.filter((o) => requireIncumbentLeg(o.tag).isHedgeLeg)
    const admDir = rawAdmitted.filter((o) => !requireIncumbentLeg(o.tag).isHedgeLeg)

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

const isIsoDateString = Schema.is(IsoDateSchema)
const isValidClosingBars = Schema.is(ClosingBarsSchema)

export interface V62MinuteOneWarmupResult {
  readonly warmedFromPriorSession: boolean
  readonly priorTailBarsUsed: number
  readonly barContext: ObservedMarketBarContextInput
}

/**
 * Dormant `bayn.jev.protocol.v62` minute-1 feature warmup from strictly completed prior-session
 * tail bars (`ClosingBarsSchema`), with zero future lookahead:
 * - Under `v61` and earlier: returns the raw un-warmed `computeObservedMarketBarContext` unchanged.
 * - Under `v62` at `signalMinute < 5` (e.g. minute 1 / `09:31 ET`): validates `priorSessionDate < currentSessionDate`,
 *   contiguous prior-session tail bars ending at `minutesBeforeClose = 1`, `< 20%` continuity against current
 *   bar 0, and strictly ignores any current-session bar with minute `> signalMinute`.
 */
export const warmV62MinuteOneFeaturesFromPriorSession = (input: {
  readonly protocol: ProtocolVersionInput
  readonly currentSessionDate: string
  readonly priorSessionDate: string | undefined
  readonly priorSessionClosingBars: readonly (readonly [number, number, number, number, number, number])[] | undefined
  readonly currentBarsByMinute: ReadonlyMap<
    number,
    {
      readonly open?: number
      readonly high: number
      readonly low: number
      readonly close: number
      readonly volume: number
    }
  >
  readonly signalMinute: number
  readonly lookbackStartMinute: number
  readonly totalSessionMinutes: number
  readonly dvol10Usd: number
}): V62MinuteOneWarmupResult => {
  // Strictly truncate current bars to `0..signalMinute` so future bars can never leak into warmup.
  const causalCurrentBars = new Map<
    number,
    {
      readonly open?: number
      readonly high: number
      readonly low: number
      readonly close: number
      readonly volume: number
    }
  >()
  if (Number.isInteger(input.signalMinute) && input.signalMinute >= 0) {
    for (let m = 0; m <= input.signalMinute; m++) {
      const bar = input.currentBarsByMinute.get(m)
      if (bar !== undefined) causalCurrentBars.set(m, bar)
    }
  }
  const baseContext = computeObservedMarketBarContext({
    barsByMinute: causalCurrentBars,
    signalMinute: input.signalMinute,
    lookbackStartMinute: input.lookbackStartMinute,
    totalSessionMinutes: input.totalSessionMinutes,
    dvol10Usd: input.dvol10Usd,
  })
  if (
    !isJevProtocolV62OrNewer(input.protocol) ||
    !Number.isInteger(input.signalMinute) ||
    input.signalMinute < 0 ||
    input.signalMinute >= 5 ||
    input.priorSessionDate === undefined ||
    !isIsoDateString(input.currentSessionDate) ||
    !isIsoDateString(input.priorSessionDate) ||
    input.priorSessionDate >= input.currentSessionDate ||
    input.priorSessionClosingBars === undefined ||
    !isValidClosingBars(input.priorSessionClosingBars)
  ) {
    return {
      warmedFromPriorSession: false,
      priorTailBarsUsed: 0,
      barContext: baseContext,
    }
  }

  const bar0 = causalCurrentBars.get(0)
  const endBar = causalCurrentBars.get(input.signalMinute)
  if (
    bar0 === undefined ||
    endBar === undefined ||
    !Number.isFinite(bar0.close) ||
    bar0.close <= 0 ||
    !Number.isFinite(endBar.close) ||
    endBar.close <= 0
  ) {
    return {
      warmedFromPriorSession: false,
      priorTailBarsUsed: 0,
      barContext: baseContext,
    }
  }

  // Require contiguous current-session bars from 0..signalMinute.
  for (let m = 0; m <= input.signalMinute; m++) {
    const cur = causalCurrentBars.get(m)
    if (
      cur === undefined ||
      !Number.isFinite(cur.high) ||
      !Number.isFinite(cur.low) ||
      !Number.isFinite(cur.close) ||
      !Number.isFinite(cur.volume) ||
      cur.low <= 0 ||
      cur.close <= 0 ||
      cur.high < cur.low ||
      cur.volume < 0
    ) {
      return {
        warmedFromPriorSession: false,
        priorTailBarsUsed: 0,
        barContext: baseContext,
      }
    }
  }

  const lastPriorBar = input.priorSessionClosingBars.at(-1)!
  const lastPriorClose = lastPriorBar[4]
  const bar0Anchor = bar0.open !== undefined && Number.isFinite(bar0.open) && bar0.open > 0 ? bar0.open : bar0.close
  if (Math.abs(bar0Anchor - lastPriorClose) >= maximumUnverifiedGap * lastPriorClose) {
    return {
      warmedFromPriorSession: false,
      priorTailBarsUsed: 0,
      barContext: baseContext,
    }
  }

  // Collect the longest contiguous trailing suffix of prior-session closing bars ending at minutesBeforeClose = 1.
  const contiguousTail: {
    readonly high: number
    readonly low: number
    readonly close: number
    readonly volume: number
  }[] = []
  let expectedMinutesBeforeClose = 1
  for (let i = input.priorSessionClosingBars.length - 1; i >= 0; i--) {
    const row = input.priorSessionClosingBars[i]!
    if (row[0] !== expectedMinutesBeforeClose) break
    contiguousTail.push({ high: row[2], low: row[3], close: row[4], volume: row[5] })
    expectedMinutesBeforeClose += 1
  }
  contiguousTail.reverse()
  if (contiguousTail.length === 0) {
    return {
      warmedFromPriorSession: false,
      priorTailBarsUsed: 0,
      barContext: baseContext,
    }
  }

  const stitched: { readonly high: number; readonly low: number; readonly close: number; readonly volume: number }[] = [
    ...contiguousTail,
  ]
  for (let m = 0; m <= input.signalMinute; m++) {
    stitched.push(causalCurrentBars.get(m)!)
  }
  const lastIdx = stitched.length - 1
  const currentCount = input.signalMinute + 1

  let recentFiveMinuteReturnBps = baseContext.recentFiveMinuteReturnBps
  let recentFiveMinuteReturnStatus = baseContext.recentFiveMinuteReturnStatus
  if (lastIdx >= 5) {
    const refClose = stitched[lastIdx - 5]!.close
    const ret = (endBar.close / refClose - 1) * 10_000
    if (Number.isFinite(ret)) {
      recentFiveMinuteReturnBps = ret
      recentFiveMinuteReturnStatus = 'READY'
    }
  }

  let lookbackPathEfficiency = baseContext.lookbackPathEfficiency
  let lookbackPathEfficiencyStatus = baseContext.lookbackPathEfficiencyStatus
  if (stitched.length >= 3) {
    const effStartIdx = Math.max(0, lastIdx - Math.max(4, currentCount))
    let path = 0
    for (let i = effStartIdx + 1; i <= lastIdx; i++) {
      path += Math.abs(stitched[i]!.close - stitched[i - 1]!.close)
    }
    const netMove = Math.abs(stitched[lastIdx]!.close - stitched[effStartIdx]!.close)
    const rawEff = path > 0 ? netMove / path : 0
    if (Number.isFinite(rawEff)) {
      lookbackPathEfficiency = rawEff
      lookbackPathEfficiencyStatus = 'READY'
    }
  }

  let recentFiveMinuteAvgVolume = baseContext.recentFiveMinuteAvgVolume
  let earlierTodayAvgVolume = baseContext.earlierTodayAvgVolume
  let recentVolumeStatus = baseContext.recentVolumeStatus
  if (stitched.length >= 6) {
    let recentVol = 0
    for (let i = lastIdx - 4; i <= lastIdx; i++) recentVol += stitched[i]!.volume
    let priorVol = 0
    const priorCount = lastIdx - 4
    for (let i = 0; i < priorCount; i++) priorVol += stitched[i]!.volume
    if (Number.isFinite(recentVol) && Number.isFinite(priorVol) && priorCount > 0) {
      recentFiveMinuteAvgVolume = recentVol / 5
      earlierTodayAvgVolume = priorVol / priorCount
      recentVolumeStatus = 'READY'
    }
  }

  let sessionAvgDollarVolumePerMinute = baseContext.sessionAvgDollarVolumePerMinute
  const validClock =
    Number.isFinite(input.totalSessionMinutes) &&
    input.totalSessionMinutes > 0 &&
    input.totalSessionMinutes <= STANDARD_REGULAR_SESSION_MINUTES &&
    input.signalMinute < input.totalSessionMinutes
  if (validClock && stitched.length >= 5) {
    let totalDollarVolume = 0
    for (const bar of stitched) totalDollarVolume += bar.close * bar.volume
    if (Number.isFinite(totalDollarVolume)) {
      sessionAvgDollarVolumePerMinute = totalDollarVolume / stitched.length
    }
  }

  return {
    warmedFromPriorSession: true,
    priorTailBarsUsed: contiguousTail.length,
    barContext: {
      ...baseContext,
      recentFiveMinuteReturnBps,
      recentFiveMinuteReturnStatus,
      lookbackPathEfficiency,
      lookbackPathEfficiencyStatus,
      recentFiveMinuteAvgVolume,
      earlierTodayAvgVolume,
      recentVolumeStatus,
      sessionAvgDollarVolumePerMinute,
    },
  }
}
