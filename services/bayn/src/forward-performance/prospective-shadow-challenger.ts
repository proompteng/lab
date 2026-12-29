import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  defaultSequentialEProcessConfig,
  floorDiv,
  runCohortSequentialEBh,
  type SequentialEProcessConfig,
} from '../stats/sequential-confidence'
import type { XenonParityShadowReceipt } from './xenon-parity-shadow'
import { compareCodePoint } from '../compare'

const RETURN_SCALE = 1_000_000n

export interface ShadowChallengerReceiptLike {
  readonly schemaVersion: 'bayn.shadow-challenger-session.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly challengerId: string
  readonly strategyName: string
  readonly protocolSchemaVersion: string | null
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

export interface LiveSessionSummaryForComparison {
  readonly date: string
  readonly metrics: {
    readonly netRealizedMicros: string | null
    readonly entryFillRate: number | null
    readonly collarMissRate: number | null
    readonly entryVsSignal: {
      readonly samples: number
      readonly meanBps: number | null
      readonly medianBps: number | null
    }
    readonly entryVsReference: {
      readonly samples: number
      readonly meanBps: number | null
      readonly medianBps: number | null
    }
    readonly roundTrip: { readonly samples: number; readonly meanBps: number | null; readonly medianBps: number | null }
    readonly entries: number
    readonly fills: number
    readonly nonFlatEodPositions?: number
  }
  readonly evidence: {
    readonly openingEquityMicros: string | null
    readonly reconciliationExact: boolean | null
    readonly pendingFees: number
    readonly eodEvidence: boolean
    readonly unresolvedOrders: number
    readonly unresolvedFills: number
    readonly unverifiedDecisions: number
    readonly missingFillEvents: number
  }
  readonly entries?: readonly { readonly side: 'BUY' | 'SELL' }[]
  readonly byTag?: readonly {
    readonly tag: string
    readonly fills: number
    readonly netRealizedMicros: string | null
  }[]
  readonly skipAttribution?: {
    readonly totalSkipped: number
    readonly byReason: Readonly<Record<string, number>>
    readonly legs: readonly {
      readonly side: 'BUY' | 'SELL'
      readonly reason: string
      readonly stage?: 'PRE_SUBMIT' | 'POST_SUBMIT'
      readonly countedAsEntry?: true
    }[]
  }
  readonly executionLatency?: {
    readonly submitToAckMs: { readonly samples: number; readonly p95Ms: number | null }
    readonly barCloseToFirstFillMs: { readonly samples: number; readonly p95Ms: number | null }
  }
}

export interface ShadowChallengerComparisonRow {
  readonly challengerId: string
  readonly strategyName: string
  readonly protocolSchemaVersion: string | null
  readonly matchedSessions: number
  readonly incompleteSessions: number
  readonly cumulativeLiveNetMicros: string
  readonly cumulativeChallengerNetMicros: string
  readonly cumulativeExcessNetMicros: string
  readonly netExcludingBestThreeMicros: string | null
  readonly excessExcludingBestThreeMicros: string | null
  readonly meanDailyExcessBps: number | null
  readonly entryFillRateDelta: number | null
  readonly entryVsSignalSlippageDeltaBps: number | null
  readonly roundTripSlippageDeltaBps: number | null
  readonly eProcessWealth: string
  readonly eProcessInitialWealth: string
  readonly qualified: boolean
  readonly decayed: boolean
  readonly firstSelectionStep: number | null
  readonly status: 'PROMOTED_SIGNAL' | 'DECAYED' | 'CONTINUE' | 'INSUFFICIENT_DATA'
}

export interface ProspectiveShadowComparisonReceipt {
  readonly schemaVersion: 'bayn.prospective-shadow-comparison.v2'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly cohortId: string
  readonly totalLiveSessions: number
  readonly challengers: readonly ShadowChallengerComparisonRow[]
  readonly contentHash: string
}

export type SelfLearningSeverity = 'INFO' | 'WATCH' | 'ACTION_REQUIRED'

export interface SelfLearningSignal {
  readonly code:
    | 'HIGH_COLLAR_MISS_RATE'
    | 'SHORT_BID_DEPTH_STARVATION'
    | 'IMPLEMENTATION_SHORTFALL_DRIFT'
    | 'LATENCY_BUDGET_BREACH'
    | 'TAG_NEGATIVE_EXPECTANCY_WATCH'
    | 'XENON_REPLAY_DIVERGENCE'
    | 'XENON_COVERAGE_BOTTLENECK'
    | 'CHALLENGER_CONCENTRATION'
    | 'CHALLENGER_OUTPERFORMANCE_SIGNAL'
  readonly severity: SelfLearningSeverity
  readonly subject: string
  readonly observedValue: number
  readonly threshold: number
  readonly recommendation: string
}

export interface SelfLearningFeedbackReceipt {
  readonly schemaVersion: 'bayn.self-learning-feedback.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly sessionDates: readonly string[]
  readonly signalCount: number
  readonly signals: readonly SelfLearningSignal[]
  readonly contentHash: string
}

const clampBigInt = (value: bigint, min: bigint, max: bigint): bigint => (value < min ? min : value > max ? max : value)

const meanOrNull = (values: readonly number[]): number | null =>
  values.length === 0 ? null : Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(6))

// Stress each series independently. The largest paired gains can occur on losing days.
const excludingBestThree = (values: readonly bigint[]): bigint | null =>
  values.length <= 3
    ? null
    : values
        .toSorted((a, b) => (a > b ? -1 : a < b ? 1 : 0))
        .slice(3)
        .reduce((sum, value) => sum + value, 0n)

export const compareLiveVsShadowChallengers = (
  liveSessions: readonly LiveSessionSummaryForComparison[],
  challengerReceipts: readonly ShadowChallengerReceiptLike[],
  options?: {
    readonly cohortId?: string
    readonly alphaNumerator?: number
    readonly alphaDenominator?: number
    readonly eProcessConfig?: SequentialEProcessConfig
  },
): Result.Result<
  ProspectiveShadowComparisonReceipt,
  { readonly _tag: 'ShadowComparisonError'; readonly message: string }
> => {
  const sortedLive = liveSessions.toSorted((a, b) => compareCodePoint(a.date, b.date))
  const duplicate = sortedLive.find((session, i) => session.date === sortedLive[i - 1]?.date)
  if (duplicate !== undefined) {
    return Result.fail({ _tag: 'ShadowComparisonError', message: `Repeated live session on ${duplicate.date}` })
  }
  const byChallenger = new Map<string, Map<string, ShadowChallengerReceiptLike>>()
  const metaByChallenger = new Map<string, { strategyName: string; protocolSchemaVersion: string | null }>()
  for (const receipt of challengerReceipts) {
    let byDate = byChallenger.get(receipt.challengerId)
    if (byDate === undefined) {
      byDate = new Map()
      byChallenger.set(receipt.challengerId, byDate)
      metaByChallenger.set(receipt.challengerId, {
        strategyName: receipt.strategyName,
        protocolSchemaVersion: receipt.protocolSchemaVersion,
      })
    }
    const existingReceipt = byDate.get(receipt.sessionDate)
    if (existingReceipt !== undefined) {
      if (existingReceipt.contentHash !== receipt.contentHash) {
        return Result.fail({
          _tag: 'ShadowComparisonError',
          message: `Conflicting shadow receipts for ${receipt.challengerId} on ${receipt.sessionDate}`,
        })
      }
      continue
    }
    byDate.set(receipt.sessionDate, receipt)
  }

  const challengerIds = [...byChallenger.keys()].sort()
  if (challengerIds.length === 0) {
    const material = {
      schemaVersion: 'bayn.prospective-shadow-comparison.v2' as const,
      mode: 'shadow' as const,
      grantsLiveCapitalAuthority: false as const,
      cohortId: options?.cohortId ?? 'bayn.prospective-shadow-cohort.v1',
      totalLiveSessions: sortedLive.length,
      challengers: [] as const,
    }
    const hashed = canonicalHashV1Result(material)
    if (Result.isFailure(hashed)) {
      return Result.fail({ _tag: 'ShadowComparisonError', message: 'Failed to hash empty shadow comparison' })
    }
    return Result.succeed({ ...material, contentHash: hashed.success })
  }

  const config = options?.eProcessConfig ?? defaultSequentialEProcessConfig
  const returnBound = BigInt(config.returnBoundMicros)
  const cohortId = options?.cohortId ?? 'bayn.prospective-shadow-cohort.v1'
  const memberSeriesByStrategyId: Record<
    string,
    { readonly promotionDiffMicros: bigint; readonly decayDiffMicros: bigint }[]
  > = {}
  const statsByChallenger = new Map<
    string,
    {
      matchedSessions: number
      incompleteSessions: number
      cumulativeLiveNetMicros: bigint
      cumulativeChallengerNetMicros: bigint
      dailyNet: bigint[]
      dailyExcess: bigint[]
      excessBps: number[]
      fillRateDeltas: number[]
      entrySlipDeltas: number[]
      rtSlipDeltas: number[]
    }
  >()

  for (const id of challengerIds) {
    memberSeriesByStrategyId[id] = []
    statsByChallenger.set(id, {
      matchedSessions: 0,
      incompleteSessions: 0,
      cumulativeLiveNetMicros: 0n,
      cumulativeChallengerNetMicros: 0n,
      dailyNet: [],
      dailyExcess: [],
      excessBps: [],
      fillRateDeltas: [],
      entrySlipDeltas: [],
      rtSlipDeltas: [],
    })
  }

  for (const live of sortedLive) {
    const liveEquity = live.evidence.openingEquityMicros !== null ? BigInt(live.evidence.openingEquityMicros) : 0n
    const liveSettled =
      live.metrics.netRealizedMicros !== null &&
      live.evidence.eodEvidence &&
      live.evidence.reconciliationExact === true &&
      live.evidence.pendingFees === 0 &&
      live.evidence.unresolvedOrders === 0 &&
      live.evidence.unresolvedFills === 0 &&
      live.evidence.unverifiedDecisions === 0 &&
      live.evidence.missingFillEvents === 0 &&
      (live.metrics.nonFlatEodPositions ?? 0) === 0 &&
      liveEquity > 0n
    const liveNet = liveSettled ? BigInt(live.metrics.netRealizedMicros ?? '0') : null

    for (const id of challengerIds) {
      const receipt = byChallenger.get(id)?.get(live.date)
      const stat = statsByChallenger.get(id)!
      const series = memberSeriesByStrategyId[id]!
      const challengerSettled =
        receipt !== undefined && receipt.status !== 'INCOMPLETE' && receipt.netPnlMicros !== null

      if (!liveSettled || !challengerSettled || liveNet === null || receipt === undefined) {
        stat.incompleteSessions += 1
        // Fail-closed worst test score without fabricating booked P&L.
        series.push({ promotionDiffMicros: -returnBound, decayDiffMicros: -returnBound })
        continue
      }

      const challengerNet = BigInt(receipt.netPnlMicros!)
      const excessNet = challengerNet - liveNet
      const excessReturnMicros = clampBigInt(floorDiv(excessNet * RETURN_SCALE, liveEquity), -returnBound, returnBound)
      stat.matchedSessions += 1
      stat.cumulativeLiveNetMicros += liveNet
      stat.cumulativeChallengerNetMicros += challengerNet
      stat.dailyNet.push(challengerNet)
      stat.dailyExcess.push(excessNet)
      stat.excessBps.push((Number(excessNet) / Number(liveEquity)) * 10_000)
      series.push({ promotionDiffMicros: excessReturnMicros, decayDiffMicros: excessReturnMicros })

      if (receipt.entryFillRate !== null && live.metrics.entryFillRate !== null) {
        stat.fillRateDeltas.push(receipt.entryFillRate - live.metrics.entryFillRate)
      }
      if (receipt.entryVsSignalMedianBps !== null && live.metrics.entryVsSignal.medianBps !== null) {
        stat.entrySlipDeltas.push(receipt.entryVsSignalMedianBps - live.metrics.entryVsSignal.medianBps)
      }
      if (receipt.roundTrip.medianBps !== null && live.metrics.roundTrip.medianBps !== null) {
        stat.rtSlipDeltas.push(receipt.roundTrip.medianBps - live.metrics.roundTrip.medianBps)
      }
    }
  }

  const cohortOutcome = runCohortSequentialEBh({
    cohort: {
      cohortId,
      memberIds: challengerIds,
      alphaNumerator: options?.alphaNumerator ?? 1,
      alphaDenominator: options?.alphaDenominator ?? 20,
    },
    config,
    memberSeriesByStrategyId,
  })
  if (Result.isFailure(cohortOutcome)) {
    return Result.fail({ _tag: 'ShadowComparisonError', message: cohortOutcome.failure.message })
  }

  const outcomeById = new Map(cohortOutcome.success.members.map((m) => [m.strategyId, m]))
  const challengers: ShadowChallengerComparisonRow[] = challengerIds.map((id) => {
    const meta = metaByChallenger.get(id)!
    const stat = statsByChallenger.get(id)!
    const ebh = outcomeById.get(id)!
    const net = excludingBestThree(stat.dailyNet)
    const excess = excludingBestThree(stat.dailyExcess)
    const resilient = net !== null && net > 0n && excess !== null && excess > 0n
    const status: ShadowChallengerComparisonRow['status'] = ebh.decayed
      ? 'DECAYED'
      : ebh.qualified && resilient
        ? 'PROMOTED_SIGNAL'
        : stat.matchedSessions === 0
          ? 'INSUFFICIENT_DATA'
          : 'CONTINUE'
    return {
      challengerId: id,
      strategyName: meta.strategyName,
      protocolSchemaVersion: meta.protocolSchemaVersion,
      matchedSessions: stat.matchedSessions,
      incompleteSessions: stat.incompleteSessions,
      cumulativeLiveNetMicros: stat.cumulativeLiveNetMicros.toString(),
      cumulativeChallengerNetMicros: stat.cumulativeChallengerNetMicros.toString(),
      cumulativeExcessNetMicros: (stat.cumulativeChallengerNetMicros - stat.cumulativeLiveNetMicros).toString(),
      netExcludingBestThreeMicros: net?.toString() ?? null,
      excessExcludingBestThreeMicros: excess?.toString() ?? null,
      meanDailyExcessBps: meanOrNull(stat.excessBps),
      entryFillRateDelta: meanOrNull(stat.fillRateDeltas),
      entryVsSignalSlippageDeltaBps: meanOrNull(stat.entrySlipDeltas),
      roundTripSlippageDeltaBps: meanOrNull(stat.rtSlipDeltas),
      eProcessWealth: ebh.selectorEValue.wealth,
      eProcessInitialWealth: ebh.selectorEValue.initialWealth,
      qualified: ebh.qualified,
      decayed: ebh.decayed,
      firstSelectionStep: ebh.firstSelectionStep,
      status,
    }
  })

  const material = {
    schemaVersion: 'bayn.prospective-shadow-comparison.v2' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    cohortId,
    totalLiveSessions: sortedLive.length,
    challengers,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'ShadowComparisonError', message: 'Failed to hash shadow comparison receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

export const buildSelfLearningFeedbackReceipt = (input: {
  readonly liveSessions: readonly LiveSessionSummaryForComparison[]
  readonly xenonParityReceipts?: readonly XenonParityShadowReceipt[]
  readonly shadowComparison?: ProspectiveShadowComparisonReceipt
}): Result.Result<SelfLearningFeedbackReceipt, { readonly _tag: 'SelfLearningError'; readonly message: string }> => {
  const signals: SelfLearningSignal[] = []
  const sessionDates = input.liveSessions.map((s) => s.date).toSorted((a, b) => compareCodePoint(a, b))

  let totalEntries = 0
  let collarMissedWeighted = 0
  let shortBidDepthSkips = 0
  let totalShortSkipsAndEntries = 0
  const entryVsSignalMedians: number[] = []
  const rtMedians: number[] = []
  const tagStats = new Map<string, { fills: number; netMicros: bigint }>()

  for (const session of input.liveSessions) {
    totalEntries += session.metrics.entries
    if (session.metrics.collarMissRate !== null) {
      collarMissedWeighted += session.metrics.collarMissRate * session.metrics.entries
    }
    if (session.metrics.entryVsSignal.medianBps !== null) {
      entryVsSignalMedians.push(session.metrics.entryVsSignal.medianBps)
    }
    if (session.metrics.roundTrip.medianBps !== null) {
      rtMedians.push(session.metrics.roundTrip.medianBps)
    }
    totalShortSkipsAndEntries += session.entries?.filter((entry) => entry.side === 'SELL').length ?? 0
    if (session.skipAttribution !== undefined) {
      shortBidDepthSkips += session.skipAttribution.byReason['SHORT_BID_DEPTH'] ?? 0
      // A terminal intent with no broker order can be both an entry and a pre-submit skip.
      totalShortSkipsAndEntries += session.skipAttribution.legs.filter(
        (leg) =>
          leg.side === 'SELL' &&
          (session.entries === undefined || (leg.stage === 'PRE_SUBMIT' && leg.countedAsEntry !== true)),
      ).length
    }
    if (session.executionLatency !== undefined) {
      const submitAck = session.executionLatency.submitToAckMs
      if (submitAck.samples > 0 && submitAck.p95Ms !== null && submitAck.p95Ms > 1_500) {
        signals.push({
          code: 'LATENCY_BUDGET_BREACH',
          severity: 'WATCH',
          subject: `${session.date}:submitToAckMs`,
          observedValue: submitAck.p95Ms,
          threshold: 1_500,
          recommendation: 'Inspect broker REST submission latency and network path before widening entry collars.',
        })
      }
      const barToFill = session.executionLatency.barCloseToFirstFillMs
      if (barToFill.samples > 0 && barToFill.p95Ms !== null && barToFill.p95Ms > 5_000) {
        signals.push({
          code: 'LATENCY_BUDGET_BREACH',
          severity: 'ACTION_REQUIRED',
          subject: `${session.date}:barCloseToFirstFillMs`,
          observedValue: barToFill.p95Ms,
          threshold: 5_000,
          recommendation: 'Profile bar-close ingestion, decision worker, and order dispatch hot path.',
        })
      }
    }
    for (const tagRow of session.byTag ?? []) {
      const prev = tagStats.get(tagRow.tag) ?? { fills: 0, netMicros: 0n }
      prev.fills += tagRow.fills
      if (tagRow.netRealizedMicros !== null) {
        prev.netMicros += BigInt(tagRow.netRealizedMicros)
      }
      tagStats.set(tagRow.tag, prev)
    }
  }

  if (totalEntries >= 3) {
    const rate = collarMissedWeighted / totalEntries
    if (rate >= 0.15) {
      signals.push({
        code: 'HIGH_COLLAR_MISS_RATE',
        severity: 'ACTION_REQUIRED',
        subject: 'portfolio:entryCollar',
        observedValue: Number(rate.toFixed(4)),
        threshold: 0.15,
        recommendation: 'Evaluate trade-anchored entry collar adjustment in prospective shadow research.',
      })
    }
  }

  if (totalShortSkipsAndEntries > 0) {
    const shortSkipRate = shortBidDepthSkips / totalShortSkipsAndEntries
    if (shortSkipRate >= 0.2) {
      signals.push({
        code: 'SHORT_BID_DEPTH_STARVATION',
        severity: 'ACTION_REQUIRED',
        subject: 'portfolio:shortBidDepth',
        observedValue: Number(shortSkipRate.toFixed(4)),
        threshold: 0.2,
        recommendation:
          'Compare ShortLiquidityGatePolicyV2 (v57) against live v58 IEX displayed-bid-depth gate on identical tapes.',
      })
    }
  }

  const avgEntrySlip = meanOrNull(entryVsSignalMedians)
  if (avgEntrySlip !== null && avgEntrySlip > 5) {
    signals.push({
      code: 'IMPLEMENTATION_SHORTFALL_DRIFT',
      severity: 'WATCH',
      subject: 'portfolio:entryVsSignalBps',
      observedValue: avgEntrySlip,
      threshold: 5,
      recommendation: 'Audit arrival-quote slippage and bar-close-to-fill latency decomposition.',
    })
  }
  const avgRtSlip = meanOrNull(rtMedians)
  if (avgRtSlip !== null && avgRtSlip > 8) {
    signals.push({
      code: 'IMPLEMENTATION_SHORTFALL_DRIFT',
      severity: 'ACTION_REQUIRED',
      subject: 'portfolio:roundTripBps',
      observedValue: avgRtSlip,
      threshold: 8,
      recommendation: 'Investigate stop-limit/exit slippage drift vs 2bp/side replay assumption.',
    })
  }

  for (const [tag, stat] of [...tagStats.entries()].toSorted(([a], [b]) => compareCodePoint(a, b))) {
    if (stat.fills >= 3 && stat.netMicros < 0n) {
      signals.push({
        code: 'TAG_NEGATIVE_EXPECTANCY_WATCH',
        severity: 'WATCH',
        subject: `tag:${tag}`,
        observedValue: Number(stat.netMicros) / 1_000_000,
        threshold: 0,
        recommendation: `Queue prospective OOS review for Xenon tag ${tag}; do not mutate live parameters mid-window.`,
      })
    }
  }

  for (const parity of input.xenonParityReceipts ?? []) {
    if (parity.status === 'INCOMPLETE' && parity.coverageGaps.length > 0) {
      const attr = parity.gapAttribution
      const topSymbolText =
        attr.topSymbols.length === 0
          ? ''
          : ` Top symbols: ${attr.topSymbols.map((s) => `${s.symbol}(${s.count})`).join(', ')}.`
      const severity: SelfLearningSeverity =
        attr.primaryBottleneck === 'LIVE_EVIDENCE' || attr.primaryBottleneck === 'PRIOR_HISTORY'
          ? 'ACTION_REQUIRED'
          : 'WATCH'
      signals.push({
        code: 'XENON_COVERAGE_BOTTLENECK',
        severity,
        subject: `${parity.sessionDate}:${attr.primaryBottleneck}`,
        observedValue: parity.coverageGaps.length,
        threshold: 0,
        recommendation: `Parity INCOMPLETE (${parity.marketDataCoverage.signal.feed}->${parity.marketDataCoverage.execution.feed} feeds); primary bottleneck ${attr.primaryBottleneck}.${topSymbolText}`,
      })
    }
    const missedRatio = parity.theoreticalLegCount > 0 ? parity.missedLegCount / parity.theoreticalLegCount : 0
    if (parity.extraLiveLegCount > 0 || missedRatio >= 0.25) {
      signals.push({
        code: 'XENON_REPLAY_DIVERGENCE',
        severity: parity.extraLiveLegCount > 0 ? 'ACTION_REQUIRED' : 'WATCH',
        subject: `${parity.sessionDate}:xenonParity`,
        observedValue: parity.extraLiveLegCount > 0 ? parity.extraLiveLegCount : Number(missedRatio.toFixed(4)),
        threshold: parity.extraLiveLegCount > 0 ? 0 : 0.25,
        recommendation:
          'Inspect Xenon parity comparisons for extra live legs or missed theoretical entries before scaling capital.',
      })
    }
  }

  for (const challenger of input.shadowComparison?.challengers ?? []) {
    for (const [metric, total, retained] of [
      ['net', challenger.cumulativeChallengerNetMicros, challenger.netExcludingBestThreeMicros],
      ['excess', challenger.cumulativeExcessNetMicros, challenger.excessExcludingBestThreeMicros],
    ] as const) {
      if (retained !== null && BigInt(total) > 0n && BigInt(retained) <= 0n) {
        signals.push({
          code: 'CHALLENGER_CONCENTRATION',
          severity: 'WATCH',
          subject: `challenger:${challenger.challengerId}:${metric}`,
          observedValue: Number(retained) / 1_000_000,
          threshold: 0,
          recommendation: `Cumulative ${metric} turns nonpositive without its three best dates. Verify on fresh sessions.`,
        })
      }
    }
    if (challenger.status === 'PROMOTED_SIGNAL') {
      signals.push({
        code: 'CHALLENGER_OUTPERFORMANCE_SIGNAL',
        severity: 'INFO',
        subject: `challenger:${challenger.challengerId}`,
        observedValue: challenger.meanDailyExcessBps ?? 0,
        threshold: 0,
        recommendation: `Sequential e-BH selected ${challenger.challengerId}; prepare formal forward system assessment.`,
      })
    }
  }

  const material = {
    schemaVersion: 'bayn.self-learning-feedback.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    sessionDates,
    signalCount: signals.length,
    signals,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'SelfLearningError', message: 'Failed to hash self-learning feedback receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}
