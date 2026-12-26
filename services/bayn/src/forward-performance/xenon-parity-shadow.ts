import { Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { compareCodePoint } from '../compare'
import { canonicalHashV1Result } from '../hash'
import { portfolioRiskClusterForSymbol } from '../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import { quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { intradayExecutionModel } from '../strategy/intraday-market'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../strategy/xenon-intraday-core/policy'
import {
  XenonIntradayCorePlanner,
  type XenonHistorySnapshot,
  type XenonOpenPosition,
  type XenonPlannedEnterOrder,
  type XenonSymbolMeta,
} from '../strategy/xenon-intraday-core/signals'

const BPS_SCALE = 10_000n
const PRICE_MICROS_SCALE = 1_000_000n
const GRACE_WINDOW_MINUTES = 2
const MIN_PRIOR_HISTORY_SESSIONS = 6
const DEFAULT_MIN_PAIRED_SESSIONS = 5

export const defaultXenonParitySymbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

export interface XenonMinuteBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

export interface XenonLiveLegObservation {
  readonly entryId: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string | null
  readonly filledShares: number
  readonly entryVwapMicros: string | null
  readonly exitVwapMicros: string | null
  readonly netPnlMicros: string | null
  readonly feesMicros: string
  readonly signalMicros: string | null
  readonly signalMinute?: number | null
}

export interface XenonLiveSkipObservation {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string | null
  readonly reason: string
  readonly signalMinute?: number | null
}

export interface XenonV59JevEvaluationObservation {
  readonly id: string
  readonly decisionStatus: 'PLANNED' | 'BLOCKED' | 'NO_TRADE'
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly admissionMode: 'VETO_ONLY' | 'CONVICTION'
  readonly usable: boolean
  readonly activeAdmitted: boolean
  readonly activeReason: string | null
  readonly convictionAdmitted: boolean
  readonly convictionReason: string | null
  readonly basketDroppedReason: string | null
  readonly signalMinute: number | null
}

export interface XenonLiveEvidenceHealth {
  readonly unverifiedDecisions: number
  readonly noAdmissibleCut: number
  readonly controllerPasses: number
}

export interface XenonParityInput {
  readonly sessionDate: string
  readonly totalMinutes: 210 | 390
  readonly openingEquityMicros: string
  readonly symbols?: readonly XenonSymbolMeta[]
  readonly priorHistory: XenonHistorySnapshot
  readonly prevDayClose?: readonly (number | null)[] | null
  readonly prevDayRangeBps?: readonly (number | null)[] | null
  readonly minuteBarsBySymbol: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>
  /** Adverse slippage applied per side in basis points (e.g. 0 = frictionless, 2 = friction-parity). */
  readonly slippageBps: number
  /** Optional fee rate applied per side in basis points (defaults to 0 for commission-free equities). */
  readonly feeBpsPerSide?: number
  /** Protocol version bound to this session (defaults to v58 for backwards compatibility). */
  readonly protocolSchemaVersion?: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59'
  /** Enable rolling v59 P2_MID checkpoints (m = 45..315 for 390m, 45..165 for 210m). */
  readonly rollingEntries?: boolean
  /** When true and feeBpsPerSide === 0, apply matched-date SEC/TAF/CAT regulatory equity fees. */
  readonly applyRegulatoryFees?: boolean
  readonly liveLegs: readonly XenonLiveLegObservation[]
  readonly liveSkips?: readonly XenonLiveSkipObservation[]
  readonly jevEvaluations?: readonly XenonV59JevEvaluationObservation[]
  readonly liveEvidence?: XenonLiveEvidenceHealth
}

export interface XenonTheoreticalLeg {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly signalMinute: number
  readonly entryMinute: number
  readonly entryPriceSource: 'NEXT_OPEN' | 'SIGNAL_CLOSE_FALLBACK'
  readonly exitMinute: number
  readonly exitReason: 'STOP' | 'MAX_HOLD' | 'F3_W1B_DROP' | 'P2_EXIT' | 'EOD_FLATTEN'
  readonly shares: string
  readonly entryPriceMicros: string
  readonly signalPriceMicros: string | null
  readonly entryVsSignalBps: number | null
  readonly exitPriceMicros: string
  readonly exitBenchmarkMicros: string
  readonly exitVsBenchmarkBps: number | null
  readonly roundTripBps: number | null
  readonly grossPnlMicros: string
  readonly feesMicros: string
  readonly netPnlMicros: string
  readonly notionalMicros: string
}

export type XenonV59CandidateDisposition =
  | 'APPROVED'
  | 'VETOED'
  | 'BASKET_DROPPED'
  | 'JEV_UNAVAILABLE'
  | 'NOT_EVALUATED_PRE_FILTER'
  | 'NOT_EVALUATED_UNATTRIBUTED'

export interface XenonParityLegComparison {
  readonly key: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly signalMinute: number | null
  readonly matchStatus: 'MATCHED' | 'MISSED' | 'EXTRA_LIVE'
  readonly skipReason: string | null
  readonly v59Disposition: XenonV59CandidateDisposition | null
  readonly theoreticalNetPnlMicros: string | null
  readonly liveNetPnlMicros: string | null
  readonly entrySlippageShortfallMicros: string | null
  readonly exitParityShortfallMicros: string | null
}

export interface XenonV59ApprovalParity {
  readonly sessionClassification:
    | 'MEASURED_ACTIVE'
    | 'MEASURED_NO_TRADE_V59_BLOCKED'
    | 'CLEAN_NO_SIGNAL'
    | 'PARTIAL_COVERAGE'
  readonly pairedEvidenceStatus: 'MEASURED' | 'NO_EVALUATED_CANDIDATES' | 'PARTIAL_OR_UNVERIFIED'
  readonly deterministicCandidateCount: number
  readonly evaluatedCandidateCount: number
  readonly usableEvaluatedCount: number
  readonly approvedCount: number
  readonly approvedAndLiveFilledCount: number
  readonly approvedButLiveMissedCount: number
  readonly vetoedCount: number
  readonly basketDroppedCount: number
  readonly jevUnavailableCount: number
  readonly preFilterBlockedCount: number
  readonly unattributedMissedCount: number
  readonly unmatchedJevEvaluationCount: number
  readonly evaluationCoverageRatio: number | null
  readonly usableEvaluationRatio: number | null
  readonly evaluatedDeterministicNetPnlMicros: string
  readonly approvedTheoreticalNetPnlMicros: string
  readonly vetoedTheoreticalNetPnlMicros: string
  readonly basketDroppedTheoreticalNetPnlMicros: string
  readonly jevUnavailableTheoreticalNetPnlMicros: string
  readonly preFilterBlockedTheoreticalNetPnlMicros: string
  readonly unattributedMissedTheoreticalNetPnlMicros: string
  readonly pairedApprovalIncrementalNetPnlMicros: string
  readonly pairedApprovalIncrementalBps: number | null
  readonly approvedExecutionShortfallMicros: string | null
  readonly convictionAdmittedCount: number
  readonly convictionTheoreticalNetPnlMicros: string
  readonly convictionVsDeterministicIncrementalNetPnlMicros: string
  readonly convictionVsActiveIncrementalNetPnlMicros: string
  readonly v59GatedTrajectoryLegCount: number
  readonly v59GatedTrajectoryGrossPnlMicros: string
  readonly v59GatedTrajectoryFeesMicros: string
  readonly v59GatedTrajectoryNetPnlMicros: string
  readonly v59GatedTrajectoryNotionalMicros: string
  readonly v59GatedTrajectoryVsDeterministicNetPnlMicros: string
  readonly v59GatedTrajectoryLegs: readonly XenonTheoreticalLeg[]
}

export interface XenonParityShadowReceipt {
  readonly schemaVersion: 'bayn.xenon-parity-shadow.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly sessionDate: string
  readonly variant: 'v2d_2phase'
  readonly protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59'
  readonly rollingEntries: boolean
  readonly slippageBps: number
  readonly feeBpsPerSide: number
  readonly status: 'MEASURED' | 'NO_FILLS' | 'INCOMPLETE'
  readonly theoreticalLegCount: number
  readonly liveLegCount: number
  readonly matchedLegCount: number
  readonly missedLegCount: number
  readonly extraLiveLegCount: number
  readonly coverageGaps: readonly string[]
  readonly theoreticalGrossPnlMicros: string
  readonly theoreticalFeesMicros: string
  readonly theoreticalNetPnlMicros: string
  readonly theoreticalNotionalMicros: string
  readonly liveNetPnlMicros: string | null
  readonly totalShortfallMicros: string | null
  readonly entrySlippageShortfallMicros: string
  readonly exitParityShortfallMicros: string
  readonly missedLegOpportunityMicros: string
  readonly extraLiveLegPnlMicros: string
  readonly missedByReason: Readonly<Record<string, string>>
  readonly missedByTag: Readonly<Record<string, string>>
  readonly theoreticalLegs: readonly XenonTheoreticalLeg[]
  readonly comparisons: readonly XenonParityLegComparison[]
  readonly v59ApprovalParity: XenonV59ApprovalParity | null
  readonly contentHash: string
}

export interface XenonShadowChallengerReceipt {
  readonly schemaVersion: 'bayn.shadow-challenger-session.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly challengerId: 'xenon-v2d-theoretical-parity' | 'xenon-v59-jev-approved-parity'
  readonly strategyName: 'xenon-intraday-core'
  readonly protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59'
  readonly sessionDate: string
  readonly status: 'MEASURED' | 'NO_FILLS' | 'INCOMPLETE'
  readonly entries: number
  readonly fills: number
  readonly grossPnlMicros: string | null
  readonly feesMicros: string
  readonly netPnlMicros: string | null
  readonly tradedNotionalMicros: string
  readonly entryFillRate: number | null
  readonly entryVsSignalMedianBps: number | null
  readonly entryVsReferenceMedianBps: number | null
  readonly roundTrip: {
    readonly samples: number
    readonly meanBps: number | null
    readonly medianBps: number | null
  }
  readonly contentHash: string
}

export interface XenonV59PairedEvidenceSummary {
  readonly schemaVersion: 'bayn.xenon-v59-paired-evidence.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly minPairedSessions: number
  readonly totalSessions: number
  readonly pairedMeasuredSessions: number
  readonly cleanNoSignalSessions: number
  readonly v59BlockedNoTradeSessions: number
  readonly partialOrIncompleteSessions: number
  readonly positiveIncrementalSessions: number
  readonly negativeIncrementalSessions: number
  readonly flatIncrementalSessions: number
  readonly cumulativeEvaluatedDeterministicNetPnlMicros: string
  readonly cumulativeApprovedTheoreticalNetPnlMicros: string
  readonly cumulativePairedIncrementalNetPnlMicros: string
  readonly cumulativeVetoedTheoreticalNetPnlMicros: string
  readonly cumulativeBasketDroppedTheoreticalNetPnlMicros: string
  readonly cumulativeJevUnavailableTheoreticalNetPnlMicros: string
  readonly cumulativePreFilterBlockedTheoreticalNetPnlMicros: string
  readonly cumulativeUnattributedMissedTheoreticalNetPnlMicros: string
  readonly cumulativeConvictionVsDeterministicIncrementalNetPnlMicros: string
  readonly cumulativeConvictionVsActiveIncrementalNetPnlMicros: string
  readonly cumulativeV59GatedTrajectoryNetPnlMicros: string
  readonly cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros: string
  readonly meanDailyPairedIncrementalBps: number | null
  readonly concentration: {
    readonly distinctContributingSymbols: number
    readonly topSymbol: string | null
    readonly topSymbolIncrementalMicros: string | null
    readonly topSymbolShareOfIncremental: number | null
    readonly incrementalExcludingTopSymbolMicros: string | null
  }
  readonly verdict: 'INSUFFICIENT_PAIRED_EVIDENCE' | 'NEGATIVE_OR_ZERO_INCREMENTAL_EDGE' | 'POSITIVE_INCREMENTAL_EDGE'
  readonly contentHash: string
}

export type XenonParityError = { readonly _tag: 'XenonParityError'; readonly message: string }

const toMicros = (price: number): bigint => BigInt(Math.max(1, Math.round(price * 1_000_000)))

const applyAdverseSlippage = (priceMicros: bigint, buy: boolean, slippageBps: number): bigint => {
  if (slippageBps <= 0) return priceMicros
  const slip = BigInt(Math.round(slippageBps * 100))
  const scale = BPS_SCALE * 100n
  return buy ? (priceMicros * (scale + slip) + scale - 1n) / scale : (priceMicros * (scale - slip)) / scale
}

const computeSideFeeMicros = (notionalMicros: bigint, feeBpsPerSide: number): bigint => {
  if (feeBpsPerSide <= 0 || notionalMicros <= 0n) return 0n
  const feeScaled = BigInt(Math.round(feeBpsPerSide * 100))
  const scale = BPS_SCALE * 100n
  return (notionalMicros * feeScaled + scale - 1n) / scale
}

const legKey = (symbol: string, side: 'LONG' | 'SHORT', tag: string) => `${symbol}|${side}|${tag}`

interface ActiveSimPosition {
  readonly order: XenonPlannedEnterOrder
  readonly signalMinute: number
  readonly entryMinute: number
  readonly entryPriceSource: 'NEXT_OPEN' | 'SIGNAL_CLOSE_FALLBACK'
  readonly shares: bigint
  readonly entryPriceMicros: bigint
  readonly signalPriceMicros: bigint | null
  readonly stopPriceMicros: bigint
  readonly exitDeadlineMinute: number
}

const closeSimPosition = (
  position: ActiveSimPosition,
  exitMinute: number,
  rawExitPriceMicros: bigint,
  exitBenchmarkMicros: bigint,
  exitReason: XenonTheoreticalLeg['exitReason'],
  slippageBps: number,
  feeBpsPerSide: number,
  sessionDateForRegulatoryFees: string | null,
): Result.Result<XenonTheoreticalLeg, XenonParityError> => {
  const isLong = position.order.side === 'LONG'
  const exitPriceMicros = applyAdverseSlippage(rawExitPriceMicros, !isLong, slippageBps)
  const entryNotionalMicros = position.shares * position.entryPriceMicros
  const exitNotionalMicros = position.shares * exitPriceMicros
  const grossPnlMicros = isLong
    ? (exitPriceMicros - position.entryPriceMicros) * position.shares
    : (position.entryPriceMicros - exitPriceMicros) * position.shares

  let feesMicros: bigint
  if (feeBpsPerSide > 0) {
    const entryFeeMicros = computeSideFeeMicros(entryNotionalMicros, feeBpsPerSide)
    const exitFeeMicros = computeSideFeeMicros(exitNotionalMicros, feeBpsPerSide)
    feesMicros = entryFeeMicros + exitFeeMicros
  } else if (sessionDateForRegulatoryFees !== null) {
    const qtyAtoms = position.shares * quantityScale
    const entrySide: 'buy' | 'sell' = isLong ? 'buy' : 'sell'
    const exitSide: 'buy' | 'sell' = isLong ? 'sell' : 'buy'
    const feeResult = calculateSessionFees(
      [
        {
          symbol: position.order.symbol,
          side: entrySide,
          quantityAtoms: qtyAtoms,
          notionalMicros: entryNotionalMicros,
        },
        {
          symbol: position.order.symbol,
          side: exitSide,
          quantityAtoms: qtyAtoms,
          notionalMicros: exitNotionalMicros,
        },
      ],
      intradayExecutionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      sessionDateForRegulatoryFees,
    )
    if (Result.isFailure(feeResult)) {
      return Result.fail({
        _tag: 'XenonParityError',
        message: `Failed to compute regulatory fees for ${position.order.symbol} on ${sessionDateForRegulatoryFees}: ${feeResult.failure._tag}`,
      })
    }
    feesMicros = feeResult.success.totalMicros
  } else {
    feesMicros = 0n
  }

  const netPnlMicros = grossPnlMicros - feesMicros
  const entryVsSignalBpsRaw =
    position.signalPriceMicros !== null && position.signalPriceMicros > 0n
      ? (((isLong ? 1 : -1) * Number(position.entryPriceMicros - position.signalPriceMicros)) /
          Number(position.signalPriceMicros)) *
        10_000
      : null
  const exitVsBenchmarkBpsRaw =
    exitBenchmarkMicros > 0n
      ? (((isLong ? -1 : 1) * Number(exitPriceMicros - exitBenchmarkMicros)) / Number(exitBenchmarkMicros)) * 10_000
      : null
  const roundTripBpsRaw =
    entryVsSignalBpsRaw !== null && exitVsBenchmarkBpsRaw !== null ? entryVsSignalBpsRaw + exitVsBenchmarkBpsRaw : null
  return Result.succeed({
    symbol: position.order.symbol,
    side: position.order.side,
    tag: position.order.tag,
    signalMinute: position.signalMinute,
    entryMinute: position.entryMinute,
    entryPriceSource: position.entryPriceSource,
    exitMinute,
    exitReason,
    shares: position.shares.toString(),
    entryPriceMicros: position.entryPriceMicros.toString(),
    signalPriceMicros: position.signalPriceMicros?.toString() ?? null,
    entryVsSignalBps: entryVsSignalBpsRaw === null ? null : Number(entryVsSignalBpsRaw.toFixed(6)),
    exitPriceMicros: exitPriceMicros.toString(),
    exitBenchmarkMicros: exitBenchmarkMicros.toString(),
    exitVsBenchmarkBps: exitVsBenchmarkBpsRaw === null ? null : Number(exitVsBenchmarkBpsRaw.toFixed(6)),
    roundTripBps: roundTripBpsRaw === null ? null : Number(roundTripBpsRaw.toFixed(6)),
    grossPnlMicros: grossPnlMicros.toString(),
    feesMicros: feesMicros.toString(),
    netPnlMicros: netPnlMicros.toString(),
    notionalMicros: (entryNotionalMicros + exitNotionalMicros).toString(),
  })
}

const toOpenPositions = (
  positions: ReadonlyMap<string, ActiveSimPosition>,
  bars: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>,
  minute: number,
): XenonOpenPosition[] => {
  const result: XenonOpenPosition[] = []
  for (const pos of positions.values()) {
    const bar = bars[pos.order.symbol]?.[minute]
    const markPrice =
      bar !== undefined && bar !== null ? bar.close : Number(pos.entryPriceMicros) / Number(PRICE_MICROS_SCALE)
    result.push({
      symbol: pos.order.symbol,
      side: pos.order.side,
      shares: Number(pos.shares),
      markPrice,
    })
  }
  return result
}

const finitePositive = (value: number | undefined | null): value is number =>
  value !== undefined && value !== null && Number.isFinite(value) && value > 0

const hasValidPriorHistory = (priorHistory: XenonHistorySnapshot, symbols: readonly XenonSymbolMeta[]): boolean => {
  const expectedNames = symbols.map((meta) => meta.symbol)
  if (priorHistory.histCloses.length < MIN_PRIOR_HISTORY_SESSIONS) return false
  if (
    priorHistory.lastSymbols === null ||
    priorHistory.lastSymbols.length !== expectedNames.length ||
    priorHistory.lastSymbols.some((sym, idx) => sym !== expectedNames[idx])
  ) {
    return false
  }
  for (const row of priorHistory.histCloses) {
    if (row.length !== expectedNames.length || row.some((value) => !finitePositive(value))) {
      return false
    }
  }
  return true
}

const withinGraceWindow = (candidateMinute: number | null | undefined, signalMinute: number): boolean =>
  candidateMinute !== null &&
  candidateMinute !== undefined &&
  candidateMinute >= signalMinute &&
  candidateMinute <= signalMinute + GRACE_WINDOW_MINUTES

const matchLiveLeg = (
  bucket: XenonLiveLegObservation[] | undefined,
  signalMinute: number,
): XenonLiveLegObservation | undefined => {
  if (bucket === undefined || bucket.length === 0) return undefined
  let bestTimedIndex = -1
  let bestTimedMinute = Number.MAX_SAFE_INTEGER
  let firstUntimedIndex = -1
  for (let i = 0; i < bucket.length; i += 1) {
    const candidate = bucket[i]!
    const m = candidate.signalMinute
    if (m === null || m === undefined) {
      if (firstUntimedIndex === -1) firstUntimedIndex = i
      continue
    }
    if (withinGraceWindow(m, signalMinute) && m < bestTimedMinute) {
      bestTimedMinute = m
      bestTimedIndex = i
    }
  }
  if (bestTimedIndex !== -1) {
    return bucket.splice(bestTimedIndex, 1)[0]
  }
  if (firstUntimedIndex !== -1) {
    return bucket.splice(firstUntimedIndex, 1)[0]
  }
  return undefined
}

const matchLiveSkipReason = (
  skipsByKey: ReadonlyMap<string, readonly XenonLiveSkipObservation[]>,
  untaggedBySymbolSide: ReadonlyMap<string, readonly XenonLiveSkipObservation[]>,
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: string,
  signalMinute: number,
): string | null => {
  const tagged = skipsByKey.get(legKey(symbol, side, tag)) ?? []
  const timedTagged = tagged.find((skip) => withinGraceWindow(skip.signalMinute, signalMinute))
  if (timedTagged !== undefined) return timedTagged.reason
  const untimedTagged = tagged.find((skip) => skip.signalMinute === null || skip.signalMinute === undefined)
  if (untimedTagged !== undefined) return untimedTagged.reason
  const untagged = untaggedBySymbolSide.get(`${symbol}|${side}`) ?? []
  const timedUntagged = untagged.find((skip) => withinGraceWindow(skip.signalMinute, signalMinute))
  if (timedUntagged !== undefined) return timedUntagged.reason
  const untimedUntagged = untagged.find((skip) => skip.signalMinute === null || skip.signalMinute === undefined)
  return untimedUntagged?.reason ?? null
}

const matchJevEvaluations = (
  evaluationsByKey: ReadonlyMap<string, readonly XenonV59JevEvaluationObservation[]>,
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: string,
  signalMinute: number,
  consumedEvalIds?: Set<string>,
): {
  readonly matched: readonly XenonV59JevEvaluationObservation[]
  readonly terminal: XenonV59JevEvaluationObservation | null
} => {
  const candidates = evaluationsByKey.get(legKey(symbol, side, tag))
  if (candidates === undefined || candidates.length === 0) {
    return { matched: [], terminal: null }
  }
  const matched = candidates
    .filter((ev) => ev.signalMinute === null || withinGraceWindow(ev.signalMinute, signalMinute))
    .toSorted(
      (a, b) =>
        (a.signalMinute ?? Number.MAX_SAFE_INTEGER) - (b.signalMinute ?? Number.MAX_SAFE_INTEGER) ||
        compareCodePoint(a.id, b.id),
    )
  if (matched.length === 0) return { matched: [], terminal: null }
  if (consumedEvalIds !== undefined) {
    for (const ev of matched) consumedEvalIds.add(ev.id)
  }
  return { matched, terminal: matched.at(-1) ?? null }
}

const isV59EvaluationApproved = (ev: XenonV59JevEvaluationObservation | null): boolean =>
  ev !== null && ev.usable && ev.activeAdmitted && ev.basketDroppedReason === null

interface TrajectoryParams {
  readonly input: XenonParityInput
  readonly symbols: readonly XenonSymbolMeta[]
  readonly equityUsd: number
  readonly feeBpsPerSide: number
  readonly rollingEntries: boolean
  readonly sessionDateForRegulatoryFees: string | null
  readonly admitEnterOrder?: (order: XenonPlannedEnterOrder, signalMinute: number) => boolean
}

interface TrajectoryResult {
  readonly legs: readonly XenonTheoreticalLeg[]
  readonly coverageGaps: readonly string[]
}

const runXenonCausalTrajectory = (params: TrajectoryParams): Result.Result<TrajectoryResult, XenonParityError> => {
  const { input, symbols, equityUsd, feeBpsPerSide, rollingEntries, sessionDateForRegulatoryFees, admitEnterOrder } =
    params
  const policy = defaultXenonIntradayCorePolicy
  const flattenMinute = input.totalMinutes - policy.hardFlatBeforeCloseMinutes
  const p2ExitMinute = Math.min(policy.p2MidExitMinute, flattenMinute - 5)
  const p2LatestEntryExclusive = flattenMinute - rollingXenonSchedule.minimumMinutesBeforeFlatten

  const planner = new XenonIntradayCorePlanner(policy)
  planner.importHistory(input.priorHistory)
  planner.onSessionStart({
    date: input.sessionDate,
    equityUsd,
    totalMinutes: input.totalMinutes,
    flattenBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
    symbols,
    hasPrevDay: true,
    prevDay: {
      close: input.prevDayClose ?? input.priorHistory.histCloses.at(-1) ?? null,
      rangeBps: input.prevDayRangeBps ?? input.priorHistory.histRanges.at(-1) ?? null,
    },
  })

  const openPositions = new Map<string, ActiveSimPosition>()
  const theoreticalLegs: XenonTheoreticalLeg[] = []
  const coverageGaps: string[] = []
  const lastKnownClose = new Map<string, number>()
  const closes0to29: (number | null)[][] = symbols.map(() => Array.from({ length: 30 }, () => null))

  const barAt = (symbol: string, minute: number): XenonMinuteBar | null => {
    const row = input.minuteBarsBySymbol[symbol]
    const bar = row !== undefined ? row[minute] : undefined
    return bar !== undefined && bar !== null ? bar : null
  }

  for (let m = 0; m < input.totalMinutes; m += 1) {
    for (let i = 0; i < symbols.length; i += 1) {
      const sym = symbols[i]
      if (sym === undefined) continue
      const bar = barAt(sym.symbol, m)
      if (bar !== null && finitePositive(bar.close)) {
        lastKnownClose.set(sym.symbol, bar.close)
      }
      if (m < 30) {
        const series = closes0to29[i]
        if (series !== undefined) {
          series[m] = lastKnownClose.get(sym.symbol) ?? null
        }
      }
    }

    // 1. Check stop, max-hold, and EOD flatten exits on active positions causally at minute m.
    for (const [symbol, pos] of openPositions.entries()) {
      if (m < pos.entryMinute) continue
      const bar = barAt(symbol, m)
      if (bar === null) {
        coverageGaps.push(`MISSING_ACTIVE_BAR:${symbol}:m${m}`)
        if (m >= flattenMinute) {
          const fallbackClose = lastKnownClose.get(symbol)
          if (fallbackClose !== undefined && finitePositive(fallbackClose)) {
            coverageGaps.push(`MISSING_FLATTEN_BAR:${symbol}:m${m}`)
            const fallbackMicros = toMicros(fallbackClose)
            const closed = closeSimPosition(
              pos,
              m,
              fallbackMicros,
              fallbackMicros,
              'EOD_FLATTEN',
              input.slippageBps,
              feeBpsPerSide,
              sessionDateForRegulatoryFees,
            )
            if (Result.isFailure(closed)) return Result.fail(closed.failure)
            theoreticalLegs.push(closed.success)
            openPositions.delete(symbol)
          }
        }
        continue
      }
      const isLong = pos.order.side === 'LONG'
      const stopMicros = pos.stopPriceMicros
      const barLowMicros = toMicros(bar.low)
      const barHighMicros = toMicros(bar.high)
      const stopHit = isLong ? barLowMicros <= stopMicros : barHighMicros >= stopMicros
      if (stopHit) {
        const barOpenMicros = toMicros(bar.open)
        const fillBase = isLong
          ? barOpenMicros < stopMicros
            ? barOpenMicros
            : stopMicros
          : barOpenMicros > stopMicros
            ? barOpenMicros
            : stopMicros
        const closed = closeSimPosition(
          pos,
          m,
          fillBase,
          stopMicros,
          'STOP',
          input.slippageBps,
          feeBpsPerSide,
          sessionDateForRegulatoryFees,
        )
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        theoreticalLegs.push(closed.success)
        openPositions.delete(symbol)
        continue
      }
      if (m >= flattenMinute) {
        const closeMicros = toMicros(bar.close)
        const closed = closeSimPosition(
          pos,
          m,
          closeMicros,
          closeMicros,
          'EOD_FLATTEN',
          input.slippageBps,
          feeBpsPerSide,
          sessionDateForRegulatoryFees,
        )
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        theoreticalLegs.push(closed.success)
        openPositions.delete(symbol)
        continue
      }
      if (m >= pos.exitDeadlineMinute) {
        const closeMicros = toMicros(bar.close)
        const closed = closeSimPosition(
          pos,
          m,
          closeMicros,
          closeMicros,
          'MAX_HOLD',
          input.slippageBps,
          feeBpsPerSide,
          sessionDateForRegulatoryFees,
        )
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        theoreticalLegs.push(closed.success)
        openPositions.delete(symbol)
      }
    }

    // 2. Run planner at decision minutes (0, 1, 29, scheduled/rolling P2 entries, p2ExitMinute, flattenMinute).
    const isRollingMinute = rollingEntries && isRollingXenonMinute(m, input.totalMinutes)
    const isScheduledP2EntryMinute = m === policy.p2MidEntryMinute && m < p2LatestEntryExclusive
    const isP2EntryMinute = isRollingMinute || isScheduledP2EntryMinute
    const isDecisionMinute =
      m === 0 || m === 1 || m === 29 || isP2EntryMinute || m === p2ExitMinute || m === flattenMinute
    if (!isDecisionMinute) continue

    const lookbackMinute = m - rollingXenonSchedule.lookbackMinutes
    const requiresOpeningCoverage = m === 0 || m === 1 || m === 29
    const requiresP2Coverage =
      isP2EntryMinute && (openPositions.size === 0 || (!rollingEntries && isScheduledP2EntryMinute))
    if (requiresOpeningCoverage || requiresP2Coverage) {
      for (const meta of symbols) {
        if (barAt(meta.symbol, m) === null) {
          coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${m}`)
        }
        if (isP2EntryMinute && lookbackMinute >= 0 && barAt(meta.symbol, lookbackMinute) === null) {
          coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${lookbackMinute}`)
        }
      }
    }

    const o0 = symbols.map((meta) => barAt(meta.symbol, 0)?.open ?? null)
    const c0 = symbols.map((meta) => barAt(meta.symbol, 0)?.close ?? null)
    const val0 = symbols.map((meta) => barAt(meta.symbol, 0) !== null)
    const cm = symbols.map((meta) => barAt(meta.symbol, m)?.close ?? null)
    const vm = symbols.map((meta) => barAt(meta.symbol, m)?.volume ?? 0)
    const valM = symbols.map((meta) => barAt(meta.symbol, m) !== null)
    const c150 = isP2EntryMinute
      ? symbols.map((meta) => (lookbackMinute >= 0 ? (barAt(meta.symbol, lookbackMinute)?.close ?? null) : null))
      : undefined
    const val150 = isP2EntryMinute
      ? symbols.map((meta) => lookbackMinute >= 0 && barAt(meta.symbol, lookbackMinute) !== null)
      : undefined

    const orders = planner.onBar(m, {
      totalMinutes: input.totalMinutes,
      positions: toOpenPositions(openPositions, input.minuteBarsBySymbol, m),
      o0,
      c0,
      val0,
      cm,
      vm,
      valM,
      ...(isRollingMinute ? { rollingEntry: true } : {}),
      ...(m === 29 ? { closes0to29 } : {}),
      ...(c150 === undefined ? {} : { c150 }),
      ...(val150 === undefined ? {} : { val150 }),
    })

    for (const order of orders) {
      if (order.action === 'EXIT') {
        const active = openPositions.get(order.symbol)
        if (active === undefined) continue
        const nextBar = m + 1 < input.totalMinutes ? barAt(order.symbol, m + 1) : null
        const currBar = barAt(order.symbol, m)
        const hasNextOpen = nextBar !== null && finitePositive(nextBar.open)
        const rawExit = hasNextOpen
          ? toMicros(nextBar.open)
          : currBar !== null && finitePositive(currBar.close)
            ? toMicros(currBar.close)
            : null
        if (rawExit === null) {
          coverageGaps.push(`MISSING_EXIT_BAR:${order.symbol}:m${m}`)
          continue
        }
        if (!hasNextOpen) {
          coverageGaps.push(`EXIT_CLOSE_FALLBACK:${order.symbol}:m${m}`)
        }
        const exitBenchmark = currBar !== null && finitePositive(currBar.close) ? toMicros(currBar.close) : rawExit
        const reason = order.tag === 'F3_W1B_DROP' ? 'F3_W1B_DROP' : order.tag === 'P2_EXIT' ? 'P2_EXIT' : 'EOD_FLATTEN'
        const closed = closeSimPosition(
          active,
          hasNextOpen ? m + 1 : m,
          rawExit,
          exitBenchmark,
          reason,
          input.slippageBps,
          feeBpsPerSide,
          sessionDateForRegulatoryFees,
        )
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        theoreticalLegs.push(closed.success)
        openPositions.delete(order.symbol)
        continue
      }

      if (openPositions.has(order.symbol)) continue
      if (admitEnterOrder !== undefined && !admitEnterOrder(order, m)) continue

      const nextBar = m + 1 < input.totalMinutes ? barAt(order.symbol, m + 1) : null
      const currBar = barAt(order.symbol, m)
      const entrySource: 'NEXT_OPEN' | 'SIGNAL_CLOSE_FALLBACK' =
        nextBar !== null && finitePositive(nextBar.open) ? 'NEXT_OPEN' : 'SIGNAL_CLOSE_FALLBACK'
      const rawEntry =
        entrySource === 'NEXT_OPEN' && nextBar !== null
          ? toMicros(nextBar.open)
          : currBar !== null && finitePositive(currBar.close)
            ? toMicros(currBar.close)
            : null
      if (rawEntry === null) {
        coverageGaps.push(`MISSING_ENTRY_BAR:${order.symbol}:m${m}`)
        continue
      }
      if (entrySource === 'SIGNAL_CLOSE_FALLBACK') {
        coverageGaps.push(`ENTRY_CLOSE_FALLBACK:${order.symbol}:m${m}`)
      }
      const isLong = order.side === 'LONG'
      const entryPriceMicros = applyAdverseSlippage(rawEntry, isLong, input.slippageBps)
      const requestedShares = toMicros(order.notionalUsd) / entryPriceMicros
      if (requestedShares <= 0n) continue
      const signalPriceMicros = currBar !== null && finitePositive(currBar.close) ? toMicros(currBar.close) : null
      openPositions.set(order.symbol, {
        order,
        signalMinute: m,
        entryMinute: entrySource === 'NEXT_OPEN' ? m + 1 : m,
        entryPriceSource: entrySource,
        shares: requestedShares,
        entryPriceMicros,
        signalPriceMicros,
        stopPriceMicros: order.bracketMicros.stopPriceMicros,
        exitDeadlineMinute: Math.min(flattenMinute, m + order.maxHoldMinutes),
      })
    }
  }

  // Close any remaining open positions at final available bar.
  for (const [symbol, pos] of openPositions.entries()) {
    const fallbackClose = lastKnownClose.get(symbol)
    if (fallbackClose !== undefined && finitePositive(fallbackClose)) {
      coverageGaps.push(`FORCE_CLOSE_EOD:${symbol}`)
      const fallbackMicros = toMicros(fallbackClose)
      const closed = closeSimPosition(
        pos,
        input.totalMinutes - 1,
        fallbackMicros,
        fallbackMicros,
        'EOD_FLATTEN',
        input.slippageBps,
        feeBpsPerSide,
        sessionDateForRegulatoryFees,
      )
      if (Result.isFailure(closed)) return Result.fail(closed.failure)
      theoreticalLegs.push(closed.success)
    } else {
      coverageGaps.push(`UNCLOSED_POSITION:${symbol}`)
    }
  }

  return Result.succeed({ legs: theoreticalLegs, coverageGaps })
}

export const simulateXenonParityShadow = (
  input: XenonParityInput,
): Result.Result<XenonParityShadowReceipt, XenonParityError> => {
  const openingEquity = BigInt(input.openingEquityMicros)
  if (openingEquity <= 0n) {
    return Result.fail({ _tag: 'XenonParityError', message: 'openingEquityMicros must be strictly positive' })
  }
  if (!Number.isFinite(input.slippageBps) || input.slippageBps < 0) {
    return Result.fail({ _tag: 'XenonParityError', message: 'slippageBps must be finite and non-negative' })
  }
  const feeBpsPerSide = input.feeBpsPerSide ?? 0
  if (!Number.isFinite(feeBpsPerSide) || feeBpsPerSide < 0) {
    return Result.fail({ _tag: 'XenonParityError', message: 'feeBpsPerSide must be finite and non-negative' })
  }

  const symbols = input.symbols ?? defaultXenonParitySymbols
  const equityUsd = Number(openingEquity) / Number(PRICE_MICROS_SCALE)
  const protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59' =
    input.protocolSchemaVersion ??
    ((input.jevEvaluations?.length ?? 0) > 0 ? 'bayn.jev.protocol.v59' : 'bayn.jev.protocol.v58')
  const rollingEntries = input.rollingEntries ?? false
  const sessionDateForRegulatoryFees =
    input.applyRegulatoryFees === true && feeBpsPerSide === 0 ? input.sessionDate : null

  const sim1 = runXenonCausalTrajectory({
    input,
    symbols,
    equityUsd,
    feeBpsPerSide,
    rollingEntries,
    sessionDateForRegulatoryFees,
  })
  if (Result.isFailure(sim1)) return Result.fail(sim1.failure)
  const theoreticalLegs = sim1.success.legs
  const coverageGaps: string[] = [...sim1.success.coverageGaps]

  if (!hasValidPriorHistory(input.priorHistory, symbols)) {
    coverageGaps.push('PARTIAL_PRIOR_HISTORY')
  }
  if (input.liveEvidence !== undefined) {
    if (input.liveEvidence.unverifiedDecisions > 0) coverageGaps.push('LIVE_UNVERIFIED_DECISIONS')
    if (input.liveEvidence.noAdmissibleCut > 0) coverageGaps.push('LIVE_NO_ADMISSIBLE_CUT')
    if (input.liveEvidence.controllerPasses === 0) coverageGaps.push('NO_LIVE_CONTROLLER_PASSES')
  }

  // Pair theoretical vs live legs by (symbol, side, tag, signalMinute in [m, m+2]) deterministically.
  const liveByKey = new Map<string, XenonLiveLegObservation[]>()
  for (const leg of input.liveLegs) {
    const key = legKey(leg.symbol, leg.side, leg.tag ?? 'UNTAGGED')
    const list = liveByKey.get(key)
    if (list === undefined) liveByKey.set(key, [leg])
    else list.push(leg)
  }
  const skipsByKey = new Map<string, XenonLiveSkipObservation[]>()
  const untaggedSkipsBySymbolSide = new Map<string, XenonLiveSkipObservation[]>()
  for (const skip of input.liveSkips ?? []) {
    if (skip.tag !== null) {
      const key = legKey(skip.symbol, skip.side, skip.tag)
      const list = skipsByKey.get(key)
      if (list === undefined) skipsByKey.set(key, [skip])
      else list.push(skip)
    } else {
      const key = `${skip.symbol}|${skip.side}`
      const list = untaggedSkipsBySymbolSide.get(key)
      if (list === undefined) untaggedSkipsBySymbolSide.set(key, [skip])
      else list.push(skip)
    }
  }

  const evaluations = input.jevEvaluations ?? []
  const includeV59Parity = protocolSchemaVersion === 'bayn.jev.protocol.v59' || evaluations.length > 0
  const evaluationsByKey = new Map<string, XenonV59JevEvaluationObservation[]>()
  if (includeV59Parity) {
    for (const ev of evaluations) {
      const key = legKey(ev.symbol, ev.side, ev.tag)
      const list = evaluationsByKey.get(key)
      if (list === undefined) evaluationsByKey.set(key, [ev])
      else list.push(ev)
    }
  }
  const consumedEvalIds = new Set<string>()

  const comparisons: XenonParityLegComparison[] = []
  let matchedLegCount = 0
  let missedLegCount = 0
  let entrySlippageShortfallMicros = 0n
  let exitParityShortfallMicros = 0n
  let missedLegOpportunityMicros = 0n
  const missedByReasonBig = new Map<string, bigint>()
  const missedByTagBig = new Map<string, bigint>()

  let approvedCount = 0
  let approvedAndLiveFilledCount = 0
  let approvedButLiveMissedCount = 0
  let vetoedCount = 0
  let basketDroppedCount = 0
  let jevUnavailableCount = 0
  let preFilterBlockedCount = 0
  let unattributedMissedCount = 0
  let usableEvaluatedCount = 0
  let evaluatedDeterministicNet = 0n
  let approvedTheoreticalNet = 0n
  let vetoedTheoreticalNet = 0n
  let basketDroppedTheoreticalNet = 0n
  let jevUnavailableTheoreticalNet = 0n
  let preFilterBlockedTheoreticalNet = 0n
  let unattributedMissedTheoreticalNet = 0n
  let matchedApprovedLiveNet = 0n
  let approvedLiveNetComplete = true
  let convictionAdmittedCount = 0
  let convictionTheoreticalNet = 0n

  for (const theo of theoreticalLegs) {
    const key = legKey(theo.symbol, theo.side, theo.tag)
    const live = matchLiveLeg(liveByKey.get(key), theo.signalMinute)
    const theoNet = BigInt(theo.netPnlMicros)
    const matchedSkipReason = matchLiveSkipReason(
      skipsByKey,
      untaggedSkipsBySymbolSide,
      theo.symbol,
      theo.side,
      theo.tag,
      theo.signalMinute,
    )

    let v59Disposition: XenonV59CandidateDisposition | null = null
    if (includeV59Parity) {
      const { terminal: ev } = matchJevEvaluations(
        evaluationsByKey,
        theo.symbol,
        theo.side,
        theo.tag,
        theo.signalMinute,
        consumedEvalIds,
      )
      if (ev !== null) {
        if (!ev.usable) {
          v59Disposition = 'JEV_UNAVAILABLE'
          jevUnavailableCount += 1
          jevUnavailableTheoreticalNet += theoNet
        } else {
          usableEvaluatedCount += 1
          evaluatedDeterministicNet += theoNet
          if (ev.convictionAdmitted) {
            convictionAdmittedCount += 1
            convictionTheoreticalNet += theoNet
          }
          if (!ev.activeAdmitted) {
            v59Disposition = 'VETOED'
            vetoedCount += 1
            vetoedTheoreticalNet += theoNet
          } else if (ev.basketDroppedReason !== null) {
            v59Disposition = 'BASKET_DROPPED'
            basketDroppedCount += 1
            basketDroppedTheoreticalNet += theoNet
          } else {
            v59Disposition = 'APPROVED'
            approvedCount += 1
            approvedTheoreticalNet += theoNet
            if (live !== undefined) {
              approvedAndLiveFilledCount += 1
              if (live.netPnlMicros !== null) {
                matchedApprovedLiveNet += BigInt(live.netPnlMicros)
              } else {
                approvedLiveNetComplete = false
              }
            } else {
              approvedButLiveMissedCount += 1
            }
          }
        }
      } else if (matchedSkipReason !== null) {
        v59Disposition = 'NOT_EVALUATED_PRE_FILTER'
        preFilterBlockedCount += 1
        preFilterBlockedTheoreticalNet += theoNet
      } else {
        v59Disposition = 'NOT_EVALUATED_UNATTRIBUTED'
        unattributedMissedCount += 1
        unattributedMissedTheoreticalNet += theoNet
      }
    }

    if (live !== undefined) {
      matchedLegCount += 1
      const sign = theo.side === 'LONG' ? 1n : -1n
      const shares = BigInt(Math.max(0, Math.round(live.filledShares)))
      let entryShortfall: bigint | null = null
      if (live.entryVwapMicros !== null && shares > 0n) {
        entryShortfall = sign * (BigInt(live.entryVwapMicros) - BigInt(theo.entryPriceMicros)) * shares
        entrySlippageShortfallMicros += entryShortfall
      }
      let exitShortfall: bigint | null = null
      if (live.exitVwapMicros !== null && shares > 0n) {
        exitShortfall = sign * (BigInt(theo.exitPriceMicros) - BigInt(live.exitVwapMicros)) * shares
        exitParityShortfallMicros += exitShortfall
      }
      comparisons.push({
        key,
        symbol: theo.symbol,
        side: theo.side,
        tag: theo.tag,
        signalMinute: theo.signalMinute,
        matchStatus: 'MATCHED',
        skipReason: null,
        v59Disposition,
        theoreticalNetPnlMicros: theo.netPnlMicros,
        liveNetPnlMicros: live.netPnlMicros,
        entrySlippageShortfallMicros: entryShortfall?.toString() ?? null,
        exitParityShortfallMicros: exitShortfall?.toString() ?? null,
      })
    } else {
      missedLegCount += 1
      missedLegOpportunityMicros += theoNet
      const reason = matchedSkipReason ?? 'UNATTRIBUTED_SKIP'
      missedByReasonBig.set(reason, (missedByReasonBig.get(reason) ?? 0n) + theoNet)
      missedByTagBig.set(theo.tag, (missedByTagBig.get(theo.tag) ?? 0n) + theoNet)
      comparisons.push({
        key,
        symbol: theo.symbol,
        side: theo.side,
        tag: theo.tag,
        signalMinute: theo.signalMinute,
        matchStatus: 'MISSED',
        skipReason: reason,
        v59Disposition,
        theoreticalNetPnlMicros: theo.netPnlMicros,
        liveNetPnlMicros: null,
        entrySlippageShortfallMicros: null,
        exitParityShortfallMicros: null,
      })
    }
  }

  let extraLiveLegCount = 0
  let extraLiveLegPnlMicros = 0n
  for (const [key, remaining] of [...liveByKey.entries()].toSorted(([a], [b]) => compareCodePoint(a, b))) {
    for (const live of remaining) {
      extraLiveLegCount += 1
      if (live.netPnlMicros !== null) {
        extraLiveLegPnlMicros += BigInt(live.netPnlMicros)
      }
      comparisons.push({
        key,
        symbol: live.symbol,
        side: live.side,
        tag: live.tag ?? 'UNTAGGED',
        signalMinute: live.signalMinute ?? null,
        matchStatus: 'EXTRA_LIVE',
        skipReason: null,
        v59Disposition: null,
        theoreticalNetPnlMicros: null,
        liveNetPnlMicros: live.netPnlMicros,
        entrySlippageShortfallMicros: null,
        exitParityShortfallMicros: null,
      })
    }
  }

  const theoreticalGross = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.grossPnlMicros), 0n)
  const theoreticalFees = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.feesMicros), 0n)
  const theoreticalNet = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros), 0n)
  const theoreticalNotional = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.notionalMicros), 0n)
  const liveNetComplete = input.liveLegs.every((leg) => leg.netPnlMicros !== null)
  const liveNet = liveNetComplete
    ? input.liveLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros ?? '0'), 0n)
    : null
  const totalShortfall = liveNet === null ? null : theoreticalNet - liveNet

  const status: XenonParityShadowReceipt['status'] =
    coverageGaps.length > 0 || liveNet === null
      ? 'INCOMPLETE'
      : theoreticalLegs.length === 0 && input.liveLegs.length === 0
        ? 'NO_FILLS'
        : 'MEASURED'

  let v59ApprovalParity: XenonV59ApprovalParity | null = null
  if (includeV59Parity) {
    const sim2 = runXenonCausalTrajectory({
      input,
      symbols,
      equityUsd,
      feeBpsPerSide,
      rollingEntries,
      sessionDateForRegulatoryFees,
      admitEnterOrder: (order, signalMinute) => {
        const { terminal } = matchJevEvaluations(
          evaluationsByKey,
          order.symbol,
          order.side,
          order.tag,
          signalMinute,
          consumedEvalIds,
        )
        return isV59EvaluationApproved(terminal)
      },
    })
    if (Result.isFailure(sim2)) return Result.fail(sim2.failure)
    const gatedLegs = sim2.success.legs
    const gatedGross = gatedLegs.reduce((sum, leg) => sum + BigInt(leg.grossPnlMicros), 0n)
    const gatedFees = gatedLegs.reduce((sum, leg) => sum + BigInt(leg.feesMicros), 0n)
    const gatedNet = gatedLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros), 0n)
    const gatedNotional = gatedLegs.reduce((sum, leg) => sum + BigInt(leg.notionalMicros), 0n)

    const unconsumed = evaluations
      .filter((ev) => !consumedEvalIds.has(ev.id))
      .toSorted(
        (a, b) =>
          compareCodePoint(a.symbol, b.symbol) ||
          compareCodePoint(a.side, b.side) ||
          compareCodePoint(a.tag, b.tag) ||
          (a.signalMinute ?? Number.MAX_SAFE_INTEGER) - (b.signalMinute ?? Number.MAX_SAFE_INTEGER) ||
          compareCodePoint(a.id, b.id),
      )
    let unmatchedJevEvaluationCount = 0
    let prevKey = ''
    let prevMinute: number | null = null
    for (const ev of unconsumed) {
      const key = legKey(ev.symbol, ev.side, ev.tag)
      const sameBucket =
        key === prevKey &&
        (ev.signalMinute === null && prevMinute === null
          ? true
          : ev.signalMinute !== null && prevMinute !== null && ev.signalMinute - prevMinute <= GRACE_WINDOW_MINUTES)
      if (!sameBucket) {
        unmatchedJevEvaluationCount += 1
        prevKey = key
        prevMinute = ev.signalMinute
      }
    }

    const deterministicCandidateCount = theoreticalLegs.length
    const evaluatedCandidateCount = usableEvaluatedCount + jevUnavailableCount
    const pairedApprovalIncremental = approvedTheoreticalNet - evaluatedDeterministicNet
    const pairedEvidenceStatus: XenonV59ApprovalParity['pairedEvidenceStatus'] =
      status === 'INCOMPLETE' ||
      unattributedMissedCount > 0 ||
      unmatchedJevEvaluationCount > 0 ||
      jevUnavailableCount > 0
        ? 'PARTIAL_OR_UNVERIFIED'
        : usableEvaluatedCount === 0 && deterministicCandidateCount === 0
          ? 'NO_EVALUATED_CANDIDATES'
          : usableEvaluatedCount === 0
            ? 'PARTIAL_OR_UNVERIFIED'
            : 'MEASURED'
    const sessionClassification: XenonV59ApprovalParity['sessionClassification'] =
      pairedEvidenceStatus === 'PARTIAL_OR_UNVERIFIED'
        ? 'PARTIAL_COVERAGE'
        : pairedEvidenceStatus === 'NO_EVALUATED_CANDIDATES'
          ? 'CLEAN_NO_SIGNAL'
          : approvedCount === 0 && gatedLegs.length === 0
            ? 'MEASURED_NO_TRADE_V59_BLOCKED'
            : 'MEASURED_ACTIVE'
    const pairedApprovalIncrementalBps =
      pairedEvidenceStatus === 'MEASURED'
        ? Number(((Number(pairedApprovalIncremental) / Number(openingEquity)) * 10_000).toFixed(6))
        : null

    v59ApprovalParity = {
      sessionClassification,
      pairedEvidenceStatus,
      deterministicCandidateCount,
      evaluatedCandidateCount,
      usableEvaluatedCount,
      approvedCount,
      approvedAndLiveFilledCount,
      approvedButLiveMissedCount,
      vetoedCount,
      basketDroppedCount,
      jevUnavailableCount,
      preFilterBlockedCount,
      unattributedMissedCount,
      unmatchedJevEvaluationCount,
      evaluationCoverageRatio:
        deterministicCandidateCount === 0
          ? null
          : Number((evaluatedCandidateCount / deterministicCandidateCount).toFixed(6)),
      usableEvaluationRatio:
        deterministicCandidateCount === 0
          ? null
          : Number((usableEvaluatedCount / deterministicCandidateCount).toFixed(6)),
      evaluatedDeterministicNetPnlMicros: evaluatedDeterministicNet.toString(),
      approvedTheoreticalNetPnlMicros: approvedTheoreticalNet.toString(),
      vetoedTheoreticalNetPnlMicros: vetoedTheoreticalNet.toString(),
      basketDroppedTheoreticalNetPnlMicros: basketDroppedTheoreticalNet.toString(),
      jevUnavailableTheoreticalNetPnlMicros: jevUnavailableTheoreticalNet.toString(),
      preFilterBlockedTheoreticalNetPnlMicros: preFilterBlockedTheoreticalNet.toString(),
      unattributedMissedTheoreticalNetPnlMicros: unattributedMissedTheoreticalNet.toString(),
      pairedApprovalIncrementalNetPnlMicros: pairedApprovalIncremental.toString(),
      pairedApprovalIncrementalBps,
      approvedExecutionShortfallMicros: approvedLiveNetComplete
        ? (approvedTheoreticalNet - matchedApprovedLiveNet).toString()
        : null,
      convictionAdmittedCount,
      convictionTheoreticalNetPnlMicros: convictionTheoreticalNet.toString(),
      convictionVsDeterministicIncrementalNetPnlMicros: (
        convictionTheoreticalNet - evaluatedDeterministicNet
      ).toString(),
      convictionVsActiveIncrementalNetPnlMicros: (convictionTheoreticalNet - approvedTheoreticalNet).toString(),
      v59GatedTrajectoryLegCount: gatedLegs.length,
      v59GatedTrajectoryGrossPnlMicros: gatedGross.toString(),
      v59GatedTrajectoryFeesMicros: gatedFees.toString(),
      v59GatedTrajectoryNetPnlMicros: gatedNet.toString(),
      v59GatedTrajectoryNotionalMicros: gatedNotional.toString(),
      v59GatedTrajectoryVsDeterministicNetPnlMicros: (gatedNet - theoreticalNet).toString(),
      v59GatedTrajectoryLegs: gatedLegs,
    }
  }

  const material = {
    schemaVersion: 'bayn.xenon-parity-shadow.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    sessionDate: input.sessionDate,
    variant: 'v2d_2phase' as const,
    protocolSchemaVersion,
    rollingEntries,
    slippageBps: input.slippageBps,
    feeBpsPerSide,
    status,
    theoreticalLegCount: theoreticalLegs.length,
    liveLegCount: input.liveLegs.length,
    matchedLegCount,
    missedLegCount,
    extraLiveLegCount,
    coverageGaps: [...new Set(coverageGaps)].sort(),
    theoreticalGrossPnlMicros: theoreticalGross.toString(),
    theoreticalFeesMicros: theoreticalFees.toString(),
    theoreticalNetPnlMicros: theoreticalNet.toString(),
    theoreticalNotionalMicros: theoreticalNotional.toString(),
    liveNetPnlMicros: liveNet?.toString() ?? null,
    totalShortfallMicros: totalShortfall?.toString() ?? null,
    entrySlippageShortfallMicros: entrySlippageShortfallMicros.toString(),
    exitParityShortfallMicros: exitParityShortfallMicros.toString(),
    missedLegOpportunityMicros: missedLegOpportunityMicros.toString(),
    extraLiveLegPnlMicros: extraLiveLegPnlMicros.toString(),
    missedByReason: Object.fromEntries(
      [...missedByReasonBig.entries()]
        .toSorted(([a], [b]) => compareCodePoint(a, b))
        .map(([k, v]) => [k, v.toString()]),
    ),
    missedByTag: Object.fromEntries(
      [...missedByTagBig.entries()].toSorted(([a], [b]) => compareCodePoint(a, b)).map(([k, v]) => [k, v.toString()]),
    ),
    theoreticalLegs,
    comparisons,
    v59ApprovalParity,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash Xenon parity shadow receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

const medianOrNull = (values: readonly number[]): number | null => {
  if (values.length === 0) return null
  const sorted = values.toSorted((a, b) => a - b)
  const lower = sorted[Math.floor((sorted.length - 1) / 2)]
  const upper = sorted[Math.floor(sorted.length / 2)]
  return lower === undefined || upper === undefined ? null : Number(((lower + upper) / 2).toFixed(6))
}

const meanOrNull = (values: readonly number[]): number | null =>
  values.length === 0 ? null : Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(6))

export const xenonParityToShadowChallengerReceipt = (
  receipt: XenonParityShadowReceipt,
): Result.Result<XenonShadowChallengerReceipt, XenonParityError> => {
  const incomplete = receipt.status === 'INCOMPLETE'
  const signalSlippages = incomplete
    ? []
    : receipt.theoreticalLegs.flatMap((leg) => (leg.entryVsSignalBps === null ? [] : [leg.entryVsSignalBps]))
  const roundTripSlippages = incomplete
    ? []
    : receipt.theoreticalLegs.flatMap((leg) => (leg.roundTripBps === null ? [] : [leg.roundTripBps]))
  const material = {
    schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    challengerId: 'xenon-v2d-theoretical-parity' as const,
    strategyName: 'xenon-intraday-core' as const,
    protocolSchemaVersion: receipt.protocolSchemaVersion,
    sessionDate: receipt.sessionDate,
    status: receipt.status,
    entries: receipt.theoreticalLegCount,
    fills: receipt.theoreticalLegCount * 2,
    grossPnlMicros: incomplete ? null : receipt.theoreticalGrossPnlMicros,
    feesMicros: receipt.theoreticalFeesMicros,
    netPnlMicros: incomplete ? null : receipt.theoreticalNetPnlMicros,
    tradedNotionalMicros: receipt.theoreticalNotionalMicros,
    entryFillRate: incomplete || receipt.theoreticalLegCount === 0 ? null : 1,
    entryVsSignalMedianBps: medianOrNull(signalSlippages),
    entryVsReferenceMedianBps: null,
    roundTrip: {
      samples: roundTripSlippages.length,
      meanBps: meanOrNull(roundTripSlippages),
      medianBps: medianOrNull(roundTripSlippages),
    },
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash shadow challenger receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

export const xenonV59ApprovedToShadowChallengerReceipt = (
  receipt: XenonParityShadowReceipt,
): Result.Result<XenonShadowChallengerReceipt, XenonParityError> => {
  const approval = receipt.v59ApprovalParity
  const incomplete =
    receipt.status === 'INCOMPLETE' ||
    approval === null ||
    approval.pairedEvidenceStatus === 'PARTIAL_OR_UNVERIFIED' ||
    approval.preFilterBlockedCount > 0

  if (incomplete || approval === null) {
    const material = {
      schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
      mode: 'shadow' as const,
      grantsLiveCapitalAuthority: false as const,
      challengerId: 'xenon-v59-jev-approved-parity' as const,
      strategyName: 'xenon-intraday-core' as const,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      sessionDate: receipt.sessionDate,
      status: 'INCOMPLETE' as const,
      entries: approval?.v59GatedTrajectoryLegCount ?? 0,
      fills: (approval?.v59GatedTrajectoryLegCount ?? 0) * 2,
      grossPnlMicros: null,
      feesMicros: approval?.v59GatedTrajectoryFeesMicros ?? '0',
      netPnlMicros: null,
      tradedNotionalMicros: approval?.v59GatedTrajectoryNotionalMicros ?? '0',
      entryFillRate: null,
      entryVsSignalMedianBps: null,
      entryVsReferenceMedianBps: null,
      roundTrip: {
        samples: 0,
        meanBps: null,
        medianBps: null,
      },
    }
    const hashed = canonicalHashV1Result(material)
    if (Result.isFailure(hashed)) {
      return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash v59 approved challenger receipt' })
    }
    return Result.succeed({ ...material, contentHash: hashed.success })
  }

  const gatedLegs = approval.v59GatedTrajectoryLegs
  if (gatedLegs.length === 0) {
    const material = {
      schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
      mode: 'shadow' as const,
      grantsLiveCapitalAuthority: false as const,
      challengerId: 'xenon-v59-jev-approved-parity' as const,
      strategyName: 'xenon-intraday-core' as const,
      protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
      sessionDate: receipt.sessionDate,
      status: 'NO_FILLS' as const,
      entries: 0,
      fills: 0,
      grossPnlMicros: '0',
      feesMicros: '0',
      netPnlMicros: '0',
      tradedNotionalMicros: '0',
      entryFillRate: null,
      entryVsSignalMedianBps: null,
      entryVsReferenceMedianBps: null,
      roundTrip: {
        samples: 0,
        meanBps: null,
        medianBps: null,
      },
    }
    const hashed = canonicalHashV1Result(material)
    if (Result.isFailure(hashed)) {
      return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash v59 approved challenger receipt' })
    }
    return Result.succeed({ ...material, contentHash: hashed.success })
  }

  const signalSlippages = gatedLegs.flatMap((leg) => (leg.entryVsSignalBps === null ? [] : [leg.entryVsSignalBps]))
  const roundTripSlippages = gatedLegs.flatMap((leg) => (leg.roundTripBps === null ? [] : [leg.roundTripBps]))
  const material = {
    schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    challengerId: 'xenon-v59-jev-approved-parity' as const,
    strategyName: 'xenon-intraday-core' as const,
    protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
    sessionDate: receipt.sessionDate,
    status: 'MEASURED' as const,
    entries: gatedLegs.length,
    fills: gatedLegs.length * 2,
    grossPnlMicros: approval.v59GatedTrajectoryGrossPnlMicros,
    feesMicros: approval.v59GatedTrajectoryFeesMicros,
    netPnlMicros: approval.v59GatedTrajectoryNetPnlMicros,
    tradedNotionalMicros: approval.v59GatedTrajectoryNotionalMicros,
    entryFillRate: 1,
    entryVsSignalMedianBps: medianOrNull(signalSlippages),
    entryVsReferenceMedianBps: null,
    roundTrip: {
      samples: roundTripSlippages.length,
      meanBps: meanOrNull(roundTripSlippages),
      medianBps: medianOrNull(roundTripSlippages),
    },
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash v59 approved challenger receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

export const summarizeXenonV59PairedEvidence = (
  receipts: readonly XenonParityShadowReceipt[],
  options?: { readonly minPairedSessions?: number },
): Result.Result<XenonV59PairedEvidenceSummary, XenonParityError> => {
  const minPairedSessions = options?.minPairedSessions ?? DEFAULT_MIN_PAIRED_SESSIONS
  if (!Number.isInteger(minPairedSessions) || minPairedSessions < 1) {
    return Result.fail({ _tag: 'XenonParityError', message: 'minPairedSessions must be a positive integer' })
  }
  const v59Receipts = receipts
    .filter(
      (receipt) => receipt.protocolSchemaVersion === 'bayn.jev.protocol.v59' || receipt.v59ApprovalParity !== null,
    )
    .toSorted((a, b) => compareCodePoint(a.sessionDate, b.sessionDate))

  let pairedMeasuredSessions = 0
  let cleanNoSignalSessions = 0
  let v59BlockedNoTradeSessions = 0
  let partialOrIncompleteSessions = 0
  let positiveIncrementalSessions = 0
  let negativeIncrementalSessions = 0
  let flatIncrementalSessions = 0

  let cumulativeEvaluatedDeterministic = 0n
  let cumulativeApprovedTheoretical = 0n
  let cumulativePairedIncremental = 0n
  let cumulativeVetoed = 0n
  let cumulativeBasketDropped = 0n
  let cumulativeJevUnavailable = 0n
  let cumulativePreFilterBlocked = 0n
  let cumulativeUnattributedMissed = 0n
  let cumulativeConvictionVsDet = 0n
  let cumulativeConvictionVsActive = 0n
  let cumulativeGatedNet = 0n
  let cumulativeGatedVsDet = 0n

  const pairedIncrementalBpsValues: number[] = []
  const incrementalBySymbol = new Map<string, bigint>()

  for (const receipt of v59Receipts) {
    const approval = receipt.v59ApprovalParity
    if (
      approval === null ||
      receipt.status === 'INCOMPLETE' ||
      approval.pairedEvidenceStatus === 'PARTIAL_OR_UNVERIFIED'
    ) {
      partialOrIncompleteSessions += 1
      continue
    }
    if (approval.pairedEvidenceStatus === 'NO_EVALUATED_CANDIDATES') {
      cleanNoSignalSessions += 1
      continue
    }
    pairedMeasuredSessions += 1
    if (approval.sessionClassification === 'MEASURED_NO_TRADE_V59_BLOCKED') {
      v59BlockedNoTradeSessions += 1
    }

    const inc = BigInt(approval.pairedApprovalIncrementalNetPnlMicros)
    if (inc > 0n) positiveIncrementalSessions += 1
    else if (inc < 0n) negativeIncrementalSessions += 1
    else flatIncrementalSessions += 1

    cumulativeEvaluatedDeterministic += BigInt(approval.evaluatedDeterministicNetPnlMicros)
    cumulativeApprovedTheoretical += BigInt(approval.approvedTheoreticalNetPnlMicros)
    cumulativePairedIncremental += inc
    cumulativeVetoed += BigInt(approval.vetoedTheoreticalNetPnlMicros)
    cumulativeBasketDropped += BigInt(approval.basketDroppedTheoreticalNetPnlMicros)
    cumulativeJevUnavailable += BigInt(approval.jevUnavailableTheoreticalNetPnlMicros)
    cumulativePreFilterBlocked += BigInt(approval.preFilterBlockedTheoreticalNetPnlMicros)
    cumulativeUnattributedMissed += BigInt(approval.unattributedMissedTheoreticalNetPnlMicros)
    cumulativeConvictionVsDet += BigInt(approval.convictionVsDeterministicIncrementalNetPnlMicros)
    cumulativeConvictionVsActive += BigInt(approval.convictionVsActiveIncrementalNetPnlMicros)
    cumulativeGatedNet += BigInt(approval.v59GatedTrajectoryNetPnlMicros)
    cumulativeGatedVsDet += BigInt(approval.v59GatedTrajectoryVsDeterministicNetPnlMicros)

    if (approval.pairedApprovalIncrementalBps !== null) {
      pairedIncrementalBpsValues.push(approval.pairedApprovalIncrementalBps)
    }

    for (const cmp of receipt.comparisons) {
      if (cmp.v59Disposition !== 'VETOED' && cmp.v59Disposition !== 'BASKET_DROPPED') continue
      if (cmp.theoreticalNetPnlMicros === null) continue
      const contribution = -BigInt(cmp.theoreticalNetPnlMicros)
      incrementalBySymbol.set(cmp.symbol, (incrementalBySymbol.get(cmp.symbol) ?? 0n) + contribution)
    }
  }

  const sortedSymbols = [...incrementalBySymbol.entries()].toSorted((a, b) =>
    a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : compareCodePoint(a[0], b[0]),
  )
  const topEntry = sortedSymbols[0] ?? null
  const incrementalExTop = topEntry !== null ? cumulativePairedIncremental - topEntry[1] : null
  const topSymbolShare =
    topEntry !== null && cumulativePairedIncremental !== 0n
      ? Number((Number(topEntry[1]) / Number(cumulativePairedIncremental)).toFixed(6))
      : null

  const verdict: XenonV59PairedEvidenceSummary['verdict'] =
    pairedMeasuredSessions < minPairedSessions
      ? 'INSUFFICIENT_PAIRED_EVIDENCE'
      : cumulativePairedIncremental <= 0n || (sortedSymbols.length >= 2 && (incrementalExTop ?? 0n) <= 0n)
        ? 'NEGATIVE_OR_ZERO_INCREMENTAL_EDGE'
        : 'POSITIVE_INCREMENTAL_EDGE'

  const material = {
    schemaVersion: 'bayn.xenon-v59-paired-evidence.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    minPairedSessions,
    totalSessions: v59Receipts.length,
    pairedMeasuredSessions,
    cleanNoSignalSessions,
    v59BlockedNoTradeSessions,
    partialOrIncompleteSessions,
    positiveIncrementalSessions,
    negativeIncrementalSessions,
    flatIncrementalSessions,
    cumulativeEvaluatedDeterministicNetPnlMicros: cumulativeEvaluatedDeterministic.toString(),
    cumulativeApprovedTheoreticalNetPnlMicros: cumulativeApprovedTheoretical.toString(),
    cumulativePairedIncrementalNetPnlMicros: cumulativePairedIncremental.toString(),
    cumulativeVetoedTheoreticalNetPnlMicros: cumulativeVetoed.toString(),
    cumulativeBasketDroppedTheoreticalNetPnlMicros: cumulativeBasketDropped.toString(),
    cumulativeJevUnavailableTheoreticalNetPnlMicros: cumulativeJevUnavailable.toString(),
    cumulativePreFilterBlockedTheoreticalNetPnlMicros: cumulativePreFilterBlocked.toString(),
    cumulativeUnattributedMissedTheoreticalNetPnlMicros: cumulativeUnattributedMissed.toString(),
    cumulativeConvictionVsDeterministicIncrementalNetPnlMicros: cumulativeConvictionVsDet.toString(),
    cumulativeConvictionVsActiveIncrementalNetPnlMicros: cumulativeConvictionVsActive.toString(),
    cumulativeV59GatedTrajectoryNetPnlMicros: cumulativeGatedNet.toString(),
    cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros: cumulativeGatedVsDet.toString(),
    meanDailyPairedIncrementalBps: meanOrNull(pairedIncrementalBpsValues),
    concentration: {
      distinctContributingSymbols: sortedSymbols.length,
      topSymbol: topEntry?.[0] ?? null,
      topSymbolIncrementalMicros: topEntry?.[1].toString() ?? null,
      topSymbolShareOfIncremental: topSymbolShare,
      incrementalExcludingTopSymbolMicros: incrementalExTop?.toString() ?? null,
    },
    verdict,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash v59 paired evidence summary' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}
