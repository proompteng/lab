import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../src/hash'
import {
  JevBatchPlanVersion,
  JevBatchResultSchema,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  decodeJevBatchResult,
  usablePreparedJevBatchInferences,
} from '../../src/jev/batch'
import { entryInferenceAvailableAt } from '../../src/jev/evidence'
import { usesReconciledXenonBaskets } from '../../src/jev/protocol-schema'
import { JevResolutionStatus } from '../../src/jev/resolution'
import {
  SINGLE_STAGE_HALF_SCALE,
  SINGLE_STAGE_SCALE,
  divRoundSigned,
  roundUnitToMicros,
} from '../../src/jev/single-stage-kernel'
import { reproduceJevTradingSignalBatchEvidence } from '../../src/jev/trading-signals'
import { XenonV59CandidateNumericalContextSchema } from '../../src/jev/v59-xenon-candidate-request'
import {
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  applyV59BasketHedgePolicy,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  mapXenonTagToSemantics,
  v59XenonJevPolicy,
  v59XenonJevPolicyHash,
  type V59BasketFilterResult,
  type V59RejectionReason,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
  type XenonBasketRole,
  type XenonDirection,
  type XenonOrderTag,
} from '../../src/jev/v59-xenon-jev-questions'
import { evaluateXenonPlanWithFullBasket } from '../../src/jev/xenon-signals'
import { strictParseOptions } from '../../src/schemas'
import type { XenonPlannedEnterOrder } from '../../src/strategy/xenon-intraday-core/signals'

export const V59_SHADOW_ADMISSION_POLICY_ID = 'DISTRIBUTION_GUARD' as const

export const v59ShadowAdmissionPolicy = Object.freeze({
  schemaVersion: 'bayn.v59-shadow-admission.v1' as const,
  policyId: V59_SHADOW_ADMISSION_POLICY_ID,
  mode: 'SHADOW_ONLY' as const,
  grantsLiveCapitalAuthority: false as const,
  protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
  model: V59_XENON_JEV_MODEL,
  basePolicyHash: v59XenonJevPolicyHash,
  scale: SINGLE_STAGE_SCALE,
  noulNoAtMostMicros: v59XenonJevPolicy.noulNoAtMostMicros,
  noulYesAtLeastMicros: v59XenonJevPolicy.noulYesAtLeastMicros,
  redFlagUnionRejectAtLeastMicros: v59XenonJevPolicy.redFlagVetoAtLeastMicros,
  choiceIdentifiableAtLeastMicros: v59XenonJevPolicy.regimeIdentifiableAtLeastMicros,
  choiceHostileMassRejectAtLeastMicros: v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros,
  scoreLevel0FloorRejectAtLeastMicros: v59XenonJevPolicy.noulNoAtMostMicros,
  scorePoorMajorityRejectAtLeastMicros: SINGLE_STAGE_HALF_SCALE,
  scoreAdverseSkewLowerTailAtLeastMicros: v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros,
  minAdverselySkewedScoresToReject: 2,
})

const serializeCanonicalValue = (value: unknown): unknown => {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(serializeCanonicalValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = serializeCanonicalValue(v)
    return Object.freeze(out)
  }
  return value
}

const computedShadowPolicyHash = canonicalHashV1Result(serializeCanonicalValue(v59ShadowAdmissionPolicy))
if (Result.isFailure(computedShadowPolicyHash)) {
  throw new Error('Failed to compute canonical v59 shadow admission policy hash')
}
export const v59ShadowAdmissionPolicyHash: string = computedShadowPolicyHash.success

export type V59ShadowRejectionReason =
  | V59RejectionReason
  | 'COMPOUND_RED_FLAG_RISK'
  | 'HOSTILE_TAPE_REGIME'
  | 'HOSTILE_VWAP_POSTURE'
  | 'SEVERE_SCORE_FLOOR'
  | 'POOR_SCORE_MAJORITY'
  | 'CORROBORATED_SCORE_WEAKNESS'

export interface V59ShadowAdmissionDiagnostics {
  readonly elevatedRedFlagCount: number
  readonly elevatedRedFlagUnionMicros: bigint
  readonly chartIdentifiableMicros: bigint
  readonly vwapIdentifiableMicros: bigint
  readonly hostileTapeRegimeMicros: bigint
  readonly hostileVwapPostureMicros: bigint
  readonly maxScoreLevel0Micros: bigint
  readonly poorScoreMajorityMicros: bigint
  readonly adverselySkewedScoreCount: number
}

export interface V59ShadowAdmissionJsonDiagnostics {
  readonly elevatedRedFlagCount: number
  readonly elevatedRedFlagUnionMicros: string
  readonly chartIdentifiableMicros: string
  readonly vwapIdentifiableMicros: string
  readonly hostileTapeRegimeMicros: string
  readonly hostileVwapPostureMicros: string
  readonly maxScoreLevel0Micros: string
  readonly poorScoreMajorityMicros: string
  readonly adverselySkewedScoreCount: number
}

export interface V59ShadowAdmissionDecision extends Omit<V59XenonFilterDecision, 'rejectionReason'> {
  readonly rejectionReason: V59ShadowRejectionReason | null
  readonly policyId: typeof V59_SHADOW_ADMISSION_POLICY_ID
  readonly policyHash: string
  readonly basketRole: XenonBasketRole | null
  readonly vetoOnlyAdmitted: boolean
  readonly vetoOnlyRejectionReason: V59RejectionReason | null
  readonly diagnostics: V59ShadowAdmissionDiagnostics | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const computeNoisyOrMicros = (elevated: readonly bigint[]): bigint => {
  const scale = SINGLE_STAGE_SCALE
  if (elevated.length === 0) return 0n
  if (elevated.length === 1) return elevated[0]!
  if (elevated.length === 2) {
    const comp = divRoundSigned((scale - elevated[0]!) * (scale - elevated[1]!), scale)
    return scale - comp
  }
  const comp = divRoundSigned((scale - elevated[0]!) * (scale - elevated[1]!) * (scale - elevated[2]!), scale * scale)
  return scale - comp
}

const analyzeScore = (probabilities: Readonly<Record<string, number>>) => {
  const p0 = roundUnitToMicros(probabilities['0'] ?? 0)
  const p1 = roundUnitToMicros(probabilities['1'] ?? 0)
  const p3 = roundUnitToMicros(probabilities['3'] ?? 0)
  const p4 = roundUnitToMicros(probabilities['4'] ?? 0)
  const lower = p0 + p1
  const upper = p3 + p4
  const adverselySkewed = lower >= v59ShadowAdmissionPolicy.scoreAdverseSkewLowerTailAtLeastMicros && lower > upper
  return { p0, lower, upper, adverselySkewed }
}

const maxBigInt = (values: readonly bigint[]): bigint => values.reduce((best, cur) => (cur > best ? cur : best), 0n)

const failClosedShadowDecision = (
  input: {
    readonly symbol: string
    readonly tag: XenonOrderTag
    readonly side: XenonDirection
  },
  basketRole: XenonBasketRole | null = null,
  vetoOnlyRejectionReason: V59RejectionReason = 'FAIL_CLOSED_API_ERROR',
): V59ShadowAdmissionDecision => ({
  symbol: input.symbol,
  tag: input.tag,
  side: input.side,
  admitted: false,
  rejectionReason: vetoOnlyRejectionReason,
  tier: null,
  catalystBand: null,
  excursionBand: null,
  redFlagBand: null,
  maxRedFlagMicros: SINGLE_STAGE_SCALE,
  maxScoreLowerTailMicros: SINGLE_STAGE_SCALE,
  compositeQualityMicros: 0n,
  policyId: V59_SHADOW_ADMISSION_POLICY_ID,
  policyHash: v59ShadowAdmissionPolicyHash,
  basketRole,
  vetoOnlyAdmitted: false,
  vetoOnlyRejectionReason,
  diagnostics: null,
})

const diagnosticsToJson = (
  diagnostics: V59ShadowAdmissionDiagnostics | null,
): V59ShadowAdmissionJsonDiagnostics | null =>
  diagnostics === null
    ? null
    : {
        elevatedRedFlagCount: diagnostics.elevatedRedFlagCount,
        elevatedRedFlagUnionMicros: diagnostics.elevatedRedFlagUnionMicros.toString(),
        chartIdentifiableMicros: diagnostics.chartIdentifiableMicros.toString(),
        vwapIdentifiableMicros: diagnostics.vwapIdentifiableMicros.toString(),
        hostileTapeRegimeMicros: diagnostics.hostileTapeRegimeMicros.toString(),
        hostileVwapPostureMicros: diagnostics.hostileVwapPostureMicros.toString(),
        maxScoreLevel0Micros: diagnostics.maxScoreLevel0Micros.toString(),
        poorScoreMajorityMicros: diagnostics.poorScoreMajorityMicros.toString(),
        adverselySkewedScoreCount: diagnostics.adverselySkewedScoreCount,
      }

/**
 * Evaluates the shadow-only `DISTRIBUTION_GUARD` admission policy for a single `bayn.jev.protocol.v59`
 * candidate using exact `bigint` micros arithmetic on existing System One answer distributions.
 *
 * Preserves every production `VETO_ONLY` hard veto and fail-closed rule verbatim; adds zero new models
 * and never alters live decision behavior.
 */
export const evaluateV59ShadowAdmission = (input: {
  readonly request: V59XenonJevRequest
  readonly rawResponse: unknown
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
}): V59ShadowAdmissionDecision => {
  const semantics = mapXenonTagToSemantics(input.tag)
  if (Result.isFailure(semantics)) {
    return failClosedShadowDecision(input)
  }
  const { sleeveFamily, basketRole, sessionWindow } = semantics.success
  const state = input.request.state
  if (
    state.symbol !== input.symbol ||
    state.candidate.direction !== input.side ||
    state.candidate.sleeveFamily !== sleeveFamily ||
    state.candidate.basketRole !== basketRole ||
    state.candidate.sessionWindow !== sessionWindow
  ) {
    return failClosedShadowDecision(input, basketRole)
  }

  const vetoOnly = evaluateV59XenonJevFilter({ ...input, admission: 'VETO_ONLY' })
  if (!vetoOnly.admitted) {
    return {
      ...vetoOnly,
      policyId: V59_SHADOW_ADMISSION_POLICY_ID,
      policyHash: v59ShadowAdmissionPolicyHash,
      basketRole,
      vetoOnlyAdmitted: false,
      vetoOnlyRejectionReason: vetoOnly.rejectionReason,
      diagnostics: null,
    }
  }

  const decoded = decodeV59JevResponse(input.request, input.rawResponse)
  if (Result.isFailure(decoded)) {
    return failClosedShadowDecision(input, basketRole)
  }

  const { answers } = decoded.success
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
    exhaustionChase?.type !== 'noul' ||
    adverseReversal?.type !== 'noul' ||
    brokenTape?.type !== 'noul' ||
    chartId?.type !== 'noul' ||
    vwapId?.type !== 'noul' ||
    regime?.type !== 'choice' ||
    vwap?.type !== 'choice' ||
    conviction?.type !== 'score' ||
    corridor?.type !== 'score' ||
    tape?.type !== 'score'
  ) {
    return failClosedShadowDecision(input, basketRole)
  }

  const rf1 = roundUnitToMicros(exhaustionChase.noul)
  const rf2 = roundUnitToMicros(adverseReversal.noul)
  const rf3 = roundUnitToMicros(brokenTape.noul)
  const elevated = [rf1, rf2, rf3].filter((r) => r > v59ShadowAdmissionPolicy.noulNoAtMostMicros)
  const elevatedRedFlagUnionMicros = computeNoisyOrMicros(elevated)

  const chartIdentifiableMicros = roundUnitToMicros(chartId.noul)
  const vwapIdentifiableMicros = roundUnitToMicros(vwapId.noul)

  const hostileTapeRegimeMicros =
    roundUnitToMicros(regime.probabilities['erratic_whipsaw'] ?? 0) +
    roundUnitToMicros(regime.probabilities['climactic_exhaustion'] ?? 0)

  const pAdverse = roundUnitToMicros(vwap.probabilities['aligned_adverse'] ?? 0)
  const pSlicing = roundUnitToMicros(vwap.probabilities['slicing_whipsaw'] ?? 0)
  const isDirectionalRole = basketRole === 'DIRECTIONAL_CORE' || basketRole === 'INDEX_ANCHOR'
  const hostileVwapPostureMicros = isDirectionalRole ? pAdverse + pSlicing : pSlicing

  const convStats = analyzeScore(conviction.probabilities)
  const corrStats = analyzeScore(corridor.probabilities)
  const tapeStats = analyzeScore(tape.probabilities)
  const maxScoreLevel0Micros = maxBigInt([convStats.p0, corrStats.p0, tapeStats.p0])
  const roleScores = isDirectionalRole ? [convStats, corrStats, tapeStats] : [corrStats, tapeStats]
  const poorScoreMajorityMicros = maxBigInt(roleScores.map((s) => s.lower))
  const adverselySkewedScoreCount = roleScores.filter((s) => s.adverselySkewed).length

  const diagnostics: V59ShadowAdmissionDiagnostics = {
    elevatedRedFlagCount: elevated.length,
    elevatedRedFlagUnionMicros,
    chartIdentifiableMicros,
    vwapIdentifiableMicros,
    hostileTapeRegimeMicros,
    hostileVwapPostureMicros,
    maxScoreLevel0Micros,
    poorScoreMajorityMicros,
    adverselySkewedScoreCount,
  }

  let rejectionReason: V59ShadowRejectionReason | null = null
  if (elevated.length >= 2 && elevatedRedFlagUnionMicros >= v59ShadowAdmissionPolicy.redFlagUnionRejectAtLeastMicros) {
    rejectionReason = 'COMPOUND_RED_FLAG_RISK'
  } else if (
    chartIdentifiableMicros >= v59ShadowAdmissionPolicy.choiceIdentifiableAtLeastMicros &&
    hostileTapeRegimeMicros >= v59ShadowAdmissionPolicy.choiceHostileMassRejectAtLeastMicros
  ) {
    rejectionReason = 'HOSTILE_TAPE_REGIME'
  } else if (
    vwapIdentifiableMicros >= v59ShadowAdmissionPolicy.choiceIdentifiableAtLeastMicros &&
    hostileVwapPostureMicros >= v59ShadowAdmissionPolicy.choiceHostileMassRejectAtLeastMicros
  ) {
    rejectionReason = 'HOSTILE_VWAP_POSTURE'
  } else if (vetoOnly.excursionBand === 'NO' || (basketRole !== 'COUNTER_HEDGE' && vetoOnly.catalystBand === 'NO')) {
    rejectionReason = 'THESIS_UNSUPPORTED'
  } else if (maxScoreLevel0Micros >= v59ShadowAdmissionPolicy.scoreLevel0FloorRejectAtLeastMicros) {
    rejectionReason = 'SEVERE_SCORE_FLOOR'
  } else if (poorScoreMajorityMicros >= v59ShadowAdmissionPolicy.scorePoorMajorityRejectAtLeastMicros) {
    rejectionReason = 'POOR_SCORE_MAJORITY'
  } else if (adverselySkewedScoreCount >= v59ShadowAdmissionPolicy.minAdverselySkewedScoresToReject) {
    rejectionReason = 'CORROBORATED_SCORE_WEAKNESS'
  }

  return {
    ...vetoOnly,
    admitted: rejectionReason === null,
    rejectionReason,
    tier: null,
    policyId: V59_SHADOW_ADMISSION_POLICY_ID,
    policyHash: v59ShadowAdmissionPolicyHash,
    basketRole,
    vetoOnlyAdmitted: true,
    vetoOnlyRejectionReason: null,
    diagnostics,
  }
}

export type V59ShadowReplayRecord =
  | {
      readonly kind: 'evaluation_receipt'
      readonly id?: string
      readonly requestPayload: unknown
      readonly receiptPayload: unknown
      readonly basketId?: string
      readonly order?: XenonPlannedEnterOrder
      readonly equityMicros?: bigint
      readonly reconciledFilled?: boolean
    }
  | {
      readonly kind: 'decision_batch'
      readonly id?: string
      readonly cycleId: string
      readonly decisionHash?: string
      readonly decidedAt: string
      readonly observation: unknown
      readonly batchPlan: unknown
      readonly batchResult?: unknown
    }
  | {
      readonly kind: 'candidate'
      readonly id?: string
      readonly cycleId?: string
      readonly requestHash?: string
      readonly protocol: { readonly schemaVersion: string; readonly equityPolicyHash?: string }
      readonly symbol: string
      readonly tag: XenonOrderTag
      readonly side: XenonDirection
      readonly request: V59XenonJevRequest | null
      readonly rawResponse: unknown
      readonly basketId?: string
      readonly order?: XenonPlannedEnterOrder
      readonly equityMicros?: bigint
      readonly reconciledFilled?: boolean
    }

export interface V59ShadowReplayOptions {
  readonly expectedEquityPolicyHash?: string
  readonly expectedStrategyProtocolHash?: string
}

export type V59ShadowReplayItemStatus = 'USABLE' | 'PROTOCOL_MISMATCH' | 'MISSING_OR_UNUSABLE' | 'FAIL_CLOSED'

export interface V59ShadowReplayPolicySummary {
  readonly admitted: number
  readonly rejected: number
  readonly rejectionsByReason: Readonly<Record<string, number>>
  readonly coverageRate: number | null
  readonly basketAdmittedLegs: number
  readonly basketDroppedLegs: number
  readonly basketDroppedByReason: Readonly<Record<string, number>>
  readonly unhedgedBasketsEmitted: number
  readonly orphanHedgesDropped: number
}

export interface V59ShadowReplayGroupSummary {
  readonly total: number
  readonly usable: number
  readonly missingOrFailed: number
  readonly vetoOnlyAdmitted: number
  readonly shadowAdmitted: number
  readonly convictionAdmitted: number
}

export interface V59ShadowReplayItem {
  readonly id: string | null
  readonly basketId: string | null
  readonly symbol: string | null
  readonly tag: XenonOrderTag | null
  readonly side: XenonDirection | null
  readonly basketRole: XenonBasketRole | null
  readonly status: V59ShadowReplayItemStatus
  readonly vetoOnlyAdmitted: boolean
  readonly vetoOnlyReason: string | null
  readonly shadowAdmitted: boolean
  readonly shadowReason: string | null
  readonly convictionAdmitted: boolean
  readonly convictionReason: string | null
  readonly vetoOnlyBasketDroppedReason: string | null
  readonly shadowBasketDroppedReason: string | null
  readonly convictionBasketDroppedReason: string | null
  readonly diagnostics: V59ShadowAdmissionJsonDiagnostics | null
}

export interface V59ShadowReplaySummary {
  readonly schemaVersion: 'bayn.v59-shadow-replay.v1'
  readonly mode: 'SHADOW_ONLY'
  readonly grantsLiveCapitalAuthority: false
  readonly policyId: typeof V59_SHADOW_ADMISSION_POLICY_ID
  readonly policyHash: string
  readonly basePolicyHash: string
  readonly totalRecords: number
  readonly protocolMismatchCount: number
  readonly usableCount: number
  readonly missingOrFailedCount: number
  readonly basketsEvaluated: number
  readonly policies: {
    readonly vetoOnly: V59ShadowReplayPolicySummary
    readonly distributionGuard: V59ShadowReplayPolicySummary
    readonly conviction: V59ShadowReplayPolicySummary
  }
  readonly pairedComparison: {
    readonly vetoOnlyAdmittedRejectedByShadow: number
    readonly vetoOnlyRejectedAdmittedByShadow: number
    readonly shadowAdmittedRejectedByConviction: number
    readonly convictionAdmittedRejectedByShadow: number
  }
  readonly byTag: Readonly<Record<string, V59ShadowReplayGroupSummary>>
  readonly byBasketRole: Readonly<Record<string, V59ShadowReplayGroupSummary>>
  readonly items: readonly V59ShadowReplayItem[]
}

const decodeXenonContext = Schema.decodeUnknownResult(XenonV59CandidateNumericalContextSchema, strictParseOptions)

interface MutableBasketEntry {
  readonly order: XenonPlannedEnterOrder
  readonly equityMicros: bigint
  readonly reconciledFilled: boolean
  readonly itemIndex: number
}

interface MutableBasket {
  readonly entries: MutableBasketEntry[]
  readonly equityMicros: bigint
  reconciledFills: Set<string> | undefined
}

const increment = (map: Map<string, number>, key: string) => {
  map.set(key, (map.get(key) ?? 0) + 1)
}

const sortedRecord = (map: Map<string, number>): Record<string, number> =>
  Object.fromEntries([...map.entries()].toSorted(([a], [b]) => byCodePoint(a, b)))

const matchesExpectedProtocol = (
  protocol: { readonly schemaVersion?: unknown; readonly equityPolicyHash?: unknown },
  options?: V59ShadowReplayOptions,
  strategyProtocolHash?: string,
): boolean => {
  if (protocol.schemaVersion !== v59ShadowAdmissionPolicy.protocolSchemaVersion) return false
  if (
    options?.expectedEquityPolicyHash !== undefined &&
    protocol.equityPolicyHash !== options.expectedEquityPolicyHash
  ) {
    return false
  }
  if (
    options?.expectedStrategyProtocolHash !== undefined &&
    strategyProtocolHash !== options.expectedStrategyProtocolHash
  ) {
    return false
  }
  return true
}

const createPolicyAccumulator = () => ({
  admitted: 0,
  rejected: 0,
  rejectionsByReason: new Map<string, number>(),
  basketAdmittedLegs: 0,
  basketDroppedLegs: 0,
  basketDroppedByReason: new Map<string, number>(),
  unhedgedBasketsEmitted: 0,
  orphanHedgesDropped: 0,
})

type PolicyAccumulator = ReturnType<typeof createPolicyAccumulator>

const finalizePolicySummary = (acc: PolicyAccumulator, evaluatedTotal: number): V59ShadowReplayPolicySummary => ({
  admitted: acc.admitted,
  rejected: acc.rejected,
  rejectionsByReason: sortedRecord(acc.rejectionsByReason),
  coverageRate: evaluatedTotal > 0 ? acc.admitted / evaluatedTotal : null,
  basketAdmittedLegs: acc.basketAdmittedLegs,
  basketDroppedLegs: acc.basketDroppedLegs,
  basketDroppedByReason: sortedRecord(acc.basketDroppedByReason),
  unhedgedBasketsEmitted: acc.unhedgedBasketsEmitted,
  orphanHedgesDropped: acc.orphanHedgesDropped,
})

const recordBasketResult = (
  acc: PolicyAccumulator,
  result: V59BasketFilterResult,
  orders: readonly XenonPlannedEnterOrder[],
  items: MutableReplayItem[],
  orderToItemIndex: ReadonlyMap<string, number>,
  field: 'vetoOnlyBasketDroppedReason' | 'shadowBasketDroppedReason' | 'convictionBasketDroppedReason',
) => {
  const admittedSymbols = new Set(result.admittedOrders.map((order) => order.symbol))
  acc.basketAdmittedLegs += result.admittedOrders.length
  if (result.unhedgedEmitted) acc.unhedgedBasketsEmitted += 1
  if (result.orphanHedgeDropped) acc.orphanHedgesDropped += 1
  for (const order of orders) {
    const droppedReason = result.droppedReasons[order.symbol]
    if (droppedReason !== undefined && !admittedSymbols.has(order.symbol)) {
      acc.basketDroppedLegs += 1
      increment(acc.basketDroppedByReason, droppedReason)
      const idx = orderToItemIndex.get(order.symbol)
      if (idx !== undefined) {
        items[idx]![field] = droppedReason
      }
    }
  }
}

interface MutableReplayItem {
  id: string | null
  basketId: string | null
  symbol: string | null
  tag: XenonOrderTag | null
  side: XenonDirection | null
  basketRole: XenonBasketRole | null
  status: V59ShadowReplayItemStatus
  vetoOnlyAdmitted: boolean
  vetoOnlyReason: string | null
  shadowAdmitted: boolean
  shadowReason: string | null
  convictionAdmitted: boolean
  convictionReason: string | null
  vetoOnlyBasketDroppedReason: string | null
  shadowBasketDroppedReason: string | null
  convictionBasketDroppedReason: string | null
  diagnostics: V59ShadowAdmissionJsonDiagnostics | null
  vetoOnlyDecision?: Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
  shadowDecision?: Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
  convictionDecision?: Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
}

const makeEmptyItem = (partial: {
  readonly id?: string | null
  readonly basketId?: string | null
  readonly symbol?: string | null
  readonly tag?: XenonOrderTag | null
  readonly side?: XenonDirection | null
  readonly basketRole?: XenonBasketRole | null
  readonly status: V59ShadowReplayItemStatus
  readonly reason: string | null
}): MutableReplayItem => ({
  id: partial.id ?? null,
  basketId: partial.basketId ?? null,
  symbol: partial.symbol ?? null,
  tag: partial.tag ?? null,
  side: partial.side ?? null,
  basketRole: partial.basketRole ?? null,
  status: partial.status,
  vetoOnlyAdmitted: false,
  vetoOnlyReason: partial.reason,
  shadowAdmitted: false,
  shadowReason: partial.reason,
  convictionAdmitted: false,
  convictionReason: partial.reason,
  vetoOnlyBasketDroppedReason: null,
  shadowBasketDroppedReason: null,
  convictionBasketDroppedReason: null,
  diagnostics: null,
})

const evaluateTriple = (input: {
  readonly id: string | null
  readonly basketId: string | null
  readonly request: V59XenonJevRequest
  readonly rawResponse: unknown
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
}): MutableReplayItem => {
  const semantics = mapXenonTagToSemantics(input.tag)
  const basketRole = Result.isSuccess(semantics) ? semantics.success.basketRole : null
  const vetoOnly = evaluateV59XenonJevFilter({
    admission: 'VETO_ONLY',
    request: input.request,
    rawResponse: input.rawResponse,
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
  })
  const shadow = evaluateV59ShadowAdmission({
    request: input.request,
    rawResponse: input.rawResponse,
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
  })
  const conviction = evaluateV59XenonJevFilter({
    admission: 'CONVICTION',
    request: input.request,
    rawResponse: input.rawResponse,
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
  })
  const isFailClosed =
    vetoOnly.rejectionReason === 'FAIL_CLOSED_API_ERROR' ||
    shadow.rejectionReason === 'FAIL_CLOSED_API_ERROR' ||
    conviction.rejectionReason === 'FAIL_CLOSED_API_ERROR'
  return {
    id: input.id,
    basketId: input.basketId,
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
    basketRole: shadow.basketRole ?? basketRole,
    status: isFailClosed ? 'FAIL_CLOSED' : 'USABLE',
    vetoOnlyAdmitted: vetoOnly.admitted,
    vetoOnlyReason: vetoOnly.rejectionReason,
    shadowAdmitted: shadow.admitted,
    shadowReason: shadow.rejectionReason,
    convictionAdmitted: conviction.admitted,
    convictionReason: conviction.rejectionReason,
    vetoOnlyBasketDroppedReason: null,
    shadowBasketDroppedReason: null,
    convictionBasketDroppedReason: null,
    diagnostics: diagnosticsToJson(shadow.diagnostics),
    vetoOnlyDecision: vetoOnly,
    shadowDecision: {
      admitted: shadow.admitted,
      rejectionReason: shadow.rejectionReason as V59RejectionReason | null,
      compositeQualityMicros: shadow.compositeQualityMicros,
    },
    convictionDecision: conviction,
  }
}

const basketDecisionFallback = (
  item: MutableReplayItem,
  policy: 'vetoOnly' | 'shadow' | 'conviction',
): Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'> => {
  if (policy === 'vetoOnly' && item.vetoOnlyDecision !== undefined) return item.vetoOnlyDecision
  if (policy === 'shadow' && item.shadowDecision !== undefined) return item.shadowDecision
  if (policy === 'conviction' && item.convictionDecision !== undefined) return item.convictionDecision
  return {
    admitted: false,
    rejectionReason: 'FAIL_CLOSED_API_ERROR',
    compositeQualityMicros: 0n,
  }
}

const addGroupCount = (map: Map<string, V59ShadowReplayGroupSummary>, key: string, item: MutableReplayItem) => {
  const prev = map.get(key) ?? {
    total: 0,
    usable: 0,
    missingOrFailed: 0,
    vetoOnlyAdmitted: 0,
    shadowAdmitted: 0,
    convictionAdmitted: 0,
  }
  map.set(key, {
    total: prev.total + 1,
    usable: prev.usable + (item.status === 'USABLE' ? 1 : 0),
    missingOrFailed: prev.missingOrFailed + (item.status === 'MISSING_OR_UNUSABLE' ? 1 : 0),
    vetoOnlyAdmitted: prev.vetoOnlyAdmitted + (item.vetoOnlyAdmitted ? 1 : 0),
    shadowAdmitted: prev.shadowAdmitted + (item.shadowAdmitted ? 1 : 0),
    convictionAdmitted: prev.convictionAdmitted + (item.convictionAdmitted ? 1 : 0),
  })
}

const sortedGroupRecord = (
  map: Map<string, V59ShadowReplayGroupSummary>,
): Record<string, V59ShadowReplayGroupSummary> =>
  Object.fromEntries([...map.entries()].toSorted(([a], [b]) => byCodePoint(a, b)))

/**
 * Replays an independent stream of real v59 Jev receipts, decision batches, or candidate pairs
 * comparing `VETO_ONLY`, `DISTRIBUTION_GUARD` (shadow-only), and `CONVICTION` side by side with
 * strict protocol matching, preserved missing/failed calls, and `STRICT_HEDGE_PRESERVING` basket checks.
 */
export const replayV59ShadowReceiptStream = (
  records: Iterable<V59ShadowReplayRecord>,
  options?: V59ShadowReplayOptions,
): V59ShadowReplaySummary => {
  const items: MutableReplayItem[] = []
  const baskets = new Map<string, MutableBasket>()
  let totalRecords = 0
  let protocolMismatchCount = 0
  let usableCount = 0
  let missingOrFailedCount = 0
  let basketsEvaluated = 0

  const vetoAcc = createPolicyAccumulator()
  const shadowAcc = createPolicyAccumulator()
  const convAcc = createPolicyAccumulator()

  let vetoOnlyAdmittedRejectedByShadow = 0
  let vetoOnlyRejectedAdmittedByShadow = 0
  let shadowAdmittedRejectedByConviction = 0
  let convictionAdmittedRejectedByShadow = 0

  const byTagMap = new Map<string, V59ShadowReplayGroupSummary>()
  const byRoleMap = new Map<string, V59ShadowReplayGroupSummary>()

  const pushItem = (item: MutableReplayItem): number => {
    const idx = items.length
    items.push(item)
    if (item.status === 'PROTOCOL_MISMATCH') {
      protocolMismatchCount += 1
      return idx
    }
    if (item.status === 'USABLE') usableCount += 1
    if (item.status === 'MISSING_OR_UNUSABLE') missingOrFailedCount += 1

    if (item.vetoOnlyAdmitted) vetoAcc.admitted += 1
    else {
      vetoAcc.rejected += 1
      increment(vetoAcc.rejectionsByReason, item.vetoOnlyReason ?? 'UNKNOWN')
    }

    if (item.shadowAdmitted) shadowAcc.admitted += 1
    else {
      shadowAcc.rejected += 1
      increment(shadowAcc.rejectionsByReason, item.shadowReason ?? 'UNKNOWN')
    }

    if (item.convictionAdmitted) convAcc.admitted += 1
    else {
      convAcc.rejected += 1
      increment(convAcc.rejectionsByReason, item.convictionReason ?? 'UNKNOWN')
    }

    if (item.vetoOnlyAdmitted && !item.shadowAdmitted) vetoOnlyAdmittedRejectedByShadow += 1
    if (!item.vetoOnlyAdmitted && item.shadowAdmitted) vetoOnlyRejectedAdmittedByShadow += 1
    if (item.shadowAdmitted && !item.convictionAdmitted) shadowAdmittedRejectedByConviction += 1
    if (item.convictionAdmitted && !item.shadowAdmitted) convictionAdmittedRejectedByShadow += 1

    if (item.tag !== null) addGroupCount(byTagMap, item.tag, item)
    if (item.basketRole !== null) addGroupCount(byRoleMap, item.basketRole, item)
    return idx
  }

  const enqueueBasketEntry = (
    basketId: string | undefined,
    order: XenonPlannedEnterOrder | undefined,
    equityMicros: bigint | undefined,
    reconciledFilled: boolean | undefined,
    itemIndex: number,
  ) => {
    if (basketId === undefined || order === undefined) return
    const existing = baskets.get(basketId)
    const entryEquity = equityMicros ?? existing?.equityMicros ?? 0n
    const entryReconciled = reconciledFilled === true
    if (existing === undefined) {
      baskets.set(basketId, {
        entries: [{ order, equityMicros: entryEquity, reconciledFilled: entryReconciled, itemIndex }],
        equityMicros: entryEquity,
        reconciledFills: entryReconciled ? new Set([order.symbol]) : undefined,
      })
      return
    }
    existing.entries.push({ order, equityMicros: entryEquity, reconciledFilled: entryReconciled, itemIndex })
    if (entryReconciled) {
      if (existing.reconciledFills === undefined) {
        existing.reconciledFills = new Set([order.symbol])
      } else {
        existing.reconciledFills.add(order.symbol)
      }
    }
  }

  for (const record of records) {
    totalRecords += 1
    if (record.kind === 'candidate') {
      const semantics = mapXenonTagToSemantics(record.tag)
      const basketRole = Result.isSuccess(semantics) ? semantics.success.basketRole : null
      const id = record.id ?? record.requestHash ?? record.cycleId ?? null
      if (!matchesExpectedProtocol(record.protocol, options)) {
        pushItem(
          makeEmptyItem({
            id,
            basketId: record.basketId ?? null,
            symbol: record.symbol,
            tag: record.tag,
            side: record.side,
            basketRole,
            status: 'PROTOCOL_MISMATCH',
            reason: 'PROTOCOL_MISMATCH',
          }),
        )
        continue
      }
      if (record.request === null || record.rawResponse === null || record.rawResponse === undefined) {
        const idx = pushItem(
          makeEmptyItem({
            id,
            basketId: record.basketId ?? null,
            symbol: record.symbol,
            tag: record.tag,
            side: record.side,
            basketRole,
            status: 'MISSING_OR_UNUSABLE',
            reason: 'MISSING_OR_UNUSABLE_RECEIPT',
          }),
        )
        enqueueBasketEntry(record.basketId, record.order, record.equityMicros, record.reconciledFilled, idx)
        continue
      }
      const idx = pushItem(
        evaluateTriple({
          id,
          basketId: record.basketId ?? null,
          request: record.request,
          rawResponse: record.rawResponse,
          symbol: record.symbol,
          tag: record.tag,
          side: record.side,
        }),
      )
      enqueueBasketEntry(record.basketId, record.order, record.equityMicros, record.reconciledFilled, idx)
      continue
    }

    if (record.kind === 'evaluation_receipt') {
      const req = isRecord(record.requestPayload) ? record.requestPayload : null
      const id = record.id ?? (req !== null ? asString(req['requestId']) : null)
      const innerReq = req !== null && isRecord(req['request']) ? req['request'] : null
      const protocol = innerReq !== null && isRecord(innerReq['protocol']) ? innerReq['protocol'] : null
      if (protocol === null || !matchesExpectedProtocol(protocol, options)) {
        pushItem(
          makeEmptyItem({
            id,
            basketId: record.basketId ?? null,
            symbol: req !== null ? asString(req['symbol']) : null,
            status: 'PROTOCOL_MISMATCH',
            reason: 'PROTOCOL_MISMATCH',
          }),
        )
        continue
      }
      const numericalState =
        innerReq !== null && isRecord(innerReq['numericalState']) ? innerReq['numericalState'] : null
      const decodedCtx = numericalState !== null ? decodeXenonContext(numericalState['xenonCandidate']) : null
      if (decodedCtx === null || Result.isFailure(decodedCtx)) {
        const idx = pushItem(
          makeEmptyItem({
            id,
            basketId: record.basketId ?? null,
            symbol: req !== null ? asString(req['symbol']) : null,
            status: 'FAIL_CLOSED',
            reason: 'FAIL_CLOSED_API_ERROR',
          }),
        )
        enqueueBasketEntry(record.basketId, record.order, record.equityMicros, record.reconciledFilled, idx)
        continue
      }
      const ctx = decodedCtx.success
      const semantics = mapXenonTagToSemantics(ctx.tag)
      const basketRole = Result.isSuccess(semantics) ? semantics.success.basketRole : null
      const symbol = asString(req?.['symbol']) ?? ctx.featureInputs.symbol
      const rec = isRecord(record.receiptPayload) ? record.receiptPayload : null
      const outcome = rec !== null && isRecord(rec['outcome']) ? rec['outcome'] : null
      const completion = outcome !== null && isRecord(outcome['completion']) ? outcome['completion'] : null
      const handoff = completion !== null && isRecord(completion['handoff']) ? completion['handoff'] : null
      const disposition = handoff !== null && isRecord(handoff['disposition']) ? handoff['disposition'] : null
      const jev = completion !== null && isRecord(completion['jev']) ? completion['jev'] : null
      const inference = jev !== null && isRecord(jev['inference']) ? jev['inference'] : null

      if (
        rec === null ||
        outcome?.['status'] !== 'COMPLETED' ||
        disposition?.['status'] !== 'READY' ||
        jev?.['status'] !== 'RECEIVED' ||
        inference === null
      ) {
        const idx = pushItem(
          makeEmptyItem({
            id,
            basketId: record.basketId ?? null,
            symbol,
            tag: ctx.tag,
            side: ctx.side,
            basketRole,
            status: 'MISSING_OR_UNUSABLE',
            reason: 'MISSING_OR_UNUSABLE_RECEIPT',
          }),
        )
        enqueueBasketEntry(record.basketId, record.order, record.equityMicros, record.reconciledFilled, idx)
        continue
      }

      const jevRequest = disposition['jevRequest']
      const jevRequestHash = asString(disposition['jevRequestHash'])
      const response = inference['response']
      const responseHash = asString(inference['responseHash'])
      const reqHashCheck = canonicalHashV1Result(jevRequest)
      const respHashCheck = canonicalHashV1Result(response)
      if (
        !isRecord(jevRequest) ||
        jevRequestHash === null ||
        responseHash === null ||
        Result.isFailure(reqHashCheck) ||
        reqHashCheck.success !== jevRequestHash ||
        Result.isFailure(respHashCheck) ||
        respHashCheck.success !== responseHash
      ) {
        const idx = pushItem(
          makeEmptyItem({
            id,
            basketId: record.basketId ?? null,
            symbol,
            tag: ctx.tag,
            side: ctx.side,
            basketRole,
            status: 'FAIL_CLOSED',
            reason: 'FAIL_CLOSED_API_ERROR',
          }),
        )
        enqueueBasketEntry(record.basketId, record.order, record.equityMicros, record.reconciledFilled, idx)
        continue
      }

      const idx = pushItem(
        evaluateTriple({
          id,
          basketId: record.basketId ?? null,
          request: jevRequest as unknown as V59XenonJevRequest,
          rawResponse: response,
          symbol,
          tag: ctx.tag,
          side: ctx.side,
        }),
      )
      enqueueBasketEntry(record.basketId, record.order, record.equityMicros, record.reconciledFilled, idx)
      continue
    }

    // kind === 'decision_batch'
    const basketId = record.id ?? record.decisionHash ?? record.cycleId
    const reproduced = reproduceJevTradingSignalBatchEvidence(record.observation, record.batchPlan)
    if (Result.isFailure(reproduced)) {
      pushItem(
        makeEmptyItem({
          id: basketId,
          basketId,
          status: 'FAIL_CLOSED',
          reason: 'FAIL_CLOSED_API_ERROR',
        }),
      )
      continue
    }
    const { observation, plan, preparedPlan } = reproduced.success
    if (!matchesExpectedProtocol(observation.protocol, options, plan.protocolHash)) {
      pushItem(
        makeEmptyItem({
          id: basketId,
          basketId,
          status: 'PROTOCOL_MISMATCH',
          reason: 'PROTOCOL_MISMATCH',
        }),
      )
      continue
    }
    const evaluatedPlan = evaluateXenonPlanWithFullBasket(observation, { graceMinutes: 2 })
    if (Result.isFailure(evaluatedPlan)) {
      pushItem(
        makeEmptyItem({
          id: basketId,
          basketId,
          status: 'FAIL_CLOSED',
          reason: 'FAIL_CLOSED_API_ERROR',
        }),
      )
      continue
    }
    const fullOrders = evaluatedPlan.success.fullOriginatingOrders.filter(
      (order): order is XenonPlannedEnterOrder => order.action === 'ENTER',
    )
    const featureContextBySymbol = new Map(evaluatedPlan.success.featureContexts.map((ctx) => [ctx.order.symbol, ctx]))
    const reconciled = usesReconciledXenonBaskets(observation.protocol)
    const filledSet = new Set(observation.xenonFilledSymbols ?? [])
    const heldDirectionBySymbol = new Map<string, 'LONG' | 'SHORT'>()
    for (const position of observation.portfolio?.brokerState.positions ?? []) {
      const qty = BigInt(position.quantityAtoms)
      if (qty !== 0n) heldDirectionBySymbol.set(position.symbol, qty > 0n ? 'LONG' : 'SHORT')
    }
    const ordersForBasket = reconciled
      ? fullOrders.filter((order) => filledSet.has(order.symbol) || featureContextBySymbol.has(order.symbol))
      : fullOrders

    const decodedResult =
      record.batchResult === undefined
        ? null
        : Schema.decodeUnknownResult(JevBatchResultSchema, strictParseOptions)(record.batchResult)
    const usableInferences =
      decodedResult !== null && Result.isSuccess(decodedResult)
        ? usablePreparedJevBatchInferences(
            preparedPlan,
            decodedResult.success,
            Date.parse(record.decidedAt),
            JevBatchPlanVersion.V8,
          )
        : null
    const inferenceBySymbol = new Map<string, Result.Result.Success<ReturnType<typeof entryInferenceAvailableAt>>>()
    if (usableInferences !== null && Result.isSuccess(usableInferences)) {
      for (const entry of usableInferences.success) {
        inferenceBySymbol.set(entry.symbol, entry.inference)
      }
    } else if (decodedResult !== null && Result.isSuccess(decodedResult)) {
      const verifiedBatch = decodeJevBatchResult(plan, decodedResult.success)
      if (Result.isSuccess(verifiedBatch)) {
        const decidedAtMs = Date.parse(record.decidedAt)
        for (const [index, candidate] of verifiedBatch.success.candidates.entries()) {
          const planned = plan.candidates[index]
          if (
            planned?.status !== JevCandidatePlanStatus.Requested ||
            candidate.status !== JevCandidateResultStatus.Resolved ||
            candidate.resolution.status !== JevResolutionStatus.Recorded ||
            candidate.receipt === null
          ) {
            continue
          }
          const inf = entryInferenceAvailableAt(
            planned.request,
            candidate.receipt,
            decidedAtMs,
            'bayn.entry-inference-input.v8',
          )
          if (Result.isSuccess(inf)) inferenceBySymbol.set(candidate.symbol, inf.success)
        }
      }
    }

    const requestHashBySymbol = new Map<string, string>()
    for (const candidate of preparedPlan.requests) {
      if (candidate === undefined) continue
      requestHashBySymbol.set(candidate.request.symbol, candidate.input.requestHash)
    }

    const vetoDecisions: Record<
      string,
      Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
    > = {}
    const shadowDecisions: Record<
      string,
      Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
    > = {}
    const convDecisions: Record<
      string,
      Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
    > = {}
    const orderToItemIndex = new Map<string, number>()

    for (const order of ordersForBasket) {
      const held = heldDirectionBySymbol.get(order.symbol)
      if (reconciled) {
        if (held !== undefined || filledSet.has(order.symbol)) continue
      } else if (filledSet.has(order.symbol) || held === order.side) {
        const perfect = { admitted: true, rejectionReason: null, compositeQualityMicros: 1_000_000n }
        vetoDecisions[order.symbol] = perfect
        shadowDecisions[order.symbol] = perfect
        convDecisions[order.symbol] = perfect
        continue
      }
      const plannedCandidate = plan.candidates.find((c) => c.symbol === order.symbol)
      if (plannedCandidate?.status === JevCandidatePlanStatus.Excluded) continue
      const itemId = `${basketId}:${order.symbol}:${order.tag}:${requestHashBySymbol.get(order.symbol) ?? ''}`
      const inf = inferenceBySymbol.get(order.symbol)
      if (inf === undefined || inf.handoff.disposition.status !== 'READY' || inf.jev.status !== 'RECEIVED') {
        const semantics = mapXenonTagToSemantics(order.tag)
        const idx = pushItem(
          makeEmptyItem({
            id: itemId,
            basketId,
            symbol: order.symbol,
            tag: order.tag,
            side: order.side,
            basketRole: Result.isSuccess(semantics) ? semantics.success.basketRole : null,
            status: 'MISSING_OR_UNUSABLE',
            reason: 'MISSING_OR_UNUSABLE_RECEIPT',
          }),
        )
        orderToItemIndex.set(order.symbol, idx)
        continue
      }
      const evaluated = evaluateTriple({
        id: itemId,
        basketId,
        request: inf.handoff.disposition.jevRequest as V59XenonJevRequest,
        rawResponse: inf.jev.inference.response,
        symbol: order.symbol,
        tag: order.tag,
        side: order.side,
      })
      const idx = pushItem(evaluated)
      orderToItemIndex.set(order.symbol, idx)
      vetoDecisions[order.symbol] = basketDecisionFallback(evaluated, 'vetoOnly')
      shadowDecisions[order.symbol] = basketDecisionFallback(evaluated, 'shadow')
      convDecisions[order.symbol] = basketDecisionFallback(evaluated, 'conviction')
    }

    const equityMicros =
      observation.portfolio !== undefined ? BigInt(observation.portfolio.brokerState.account.equityMicros) : 0n
    const basketMode = 'STRICT_HEDGE_PRESERVING' as const
    const reconciledArg = reconciled ? { reconciledFills: filledSet } : {}
    basketsEvaluated += 1
    recordBasketResult(
      vetoAcc,
      applyV59BasketHedgePolicy({
        orders: ordersForBasket,
        decisionsBySymbol: vetoDecisions,
        mode: basketMode,
        equityMicros,
        ...reconciledArg,
      }),
      ordersForBasket,
      items,
      orderToItemIndex,
      'vetoOnlyBasketDroppedReason',
    )
    recordBasketResult(
      shadowAcc,
      applyV59BasketHedgePolicy({
        orders: ordersForBasket,
        decisionsBySymbol: shadowDecisions,
        mode: basketMode,
        equityMicros,
        ...reconciledArg,
      }),
      ordersForBasket,
      items,
      orderToItemIndex,
      'shadowBasketDroppedReason',
    )
    recordBasketResult(
      convAcc,
      applyV59BasketHedgePolicy({
        orders: ordersForBasket,
        decisionsBySymbol: convDecisions,
        mode: basketMode,
        equityMicros,
        ...reconciledArg,
      }),
      ordersForBasket,
      items,
      orderToItemIndex,
      'convictionBasketDroppedReason',
    )
  }

  for (const basket of baskets.values()) {
    const orders = basket.entries.map((e) => e.order)
    const orderToItemIndex = new Map<string, number>()
    const vetoDecisions: Record<
      string,
      Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
    > = {}
    const shadowDecisions: Record<
      string,
      Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
    > = {}
    const convDecisions: Record<
      string,
      Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
    > = {}
    for (const entry of basket.entries) {
      orderToItemIndex.set(entry.order.symbol, entry.itemIndex)
      const item = items[entry.itemIndex]!
      vetoDecisions[entry.order.symbol] = basketDecisionFallback(item, 'vetoOnly')
      shadowDecisions[entry.order.symbol] = basketDecisionFallback(item, 'shadow')
      convDecisions[entry.order.symbol] = basketDecisionFallback(item, 'conviction')
    }
    const reconciledArg = basket.reconciledFills !== undefined ? { reconciledFills: basket.reconciledFills } : {}
    basketsEvaluated += 1
    recordBasketResult(
      vetoAcc,
      applyV59BasketHedgePolicy({
        orders,
        decisionsBySymbol: vetoDecisions,
        mode: 'STRICT_HEDGE_PRESERVING',
        equityMicros: basket.equityMicros,
        ...reconciledArg,
      }),
      orders,
      items,
      orderToItemIndex,
      'vetoOnlyBasketDroppedReason',
    )
    recordBasketResult(
      shadowAcc,
      applyV59BasketHedgePolicy({
        orders,
        decisionsBySymbol: shadowDecisions,
        mode: 'STRICT_HEDGE_PRESERVING',
        equityMicros: basket.equityMicros,
        ...reconciledArg,
      }),
      orders,
      items,
      orderToItemIndex,
      'shadowBasketDroppedReason',
    )
    recordBasketResult(
      convAcc,
      applyV59BasketHedgePolicy({
        orders,
        decisionsBySymbol: convDecisions,
        mode: 'STRICT_HEDGE_PRESERVING',
        equityMicros: basket.equityMicros,
        ...reconciledArg,
      }),
      orders,
      items,
      orderToItemIndex,
      'convictionBasketDroppedReason',
    )
  }

  const evaluatedTotal = vetoAcc.admitted + vetoAcc.rejected
  const publicItems: V59ShadowReplayItem[] = items.map(
    ({ vetoOnlyDecision: _v, shadowDecision: _s, convictionDecision: _c, ...rest }) => rest,
  )

  return {
    schemaVersion: 'bayn.v59-shadow-replay.v1',
    mode: 'SHADOW_ONLY',
    grantsLiveCapitalAuthority: false,
    policyId: V59_SHADOW_ADMISSION_POLICY_ID,
    policyHash: v59ShadowAdmissionPolicyHash,
    basePolicyHash: v59XenonJevPolicyHash,
    totalRecords,
    protocolMismatchCount,
    usableCount,
    missingOrFailedCount,
    basketsEvaluated,
    policies: {
      vetoOnly: finalizePolicySummary(vetoAcc, evaluatedTotal),
      distributionGuard: finalizePolicySummary(shadowAcc, evaluatedTotal),
      conviction: finalizePolicySummary(convAcc, evaluatedTotal),
    },
    pairedComparison: {
      vetoOnlyAdmittedRejectedByShadow,
      vetoOnlyRejectedAdmittedByShadow,
      shadowAdmittedRejectedByConviction,
      convictionAdmittedRejectedByShadow,
    },
    byTag: sortedGroupRecord(byTagMap),
    byBasketRole: sortedGroupRecord(byRoleMap),
    items: publicItems,
  }
}
