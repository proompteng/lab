import { Effect, Result } from 'effect'
import type { HttpClient } from 'effect/http'

import { buildShadowSessionFromScorecard, type LiveSessionBridgeInput } from '@/src/compounding/scorecard-bridge'
import {
  evaluateShadowCompoundingStep,
  initializeShadowCompounding,
  type ShadowAdvisorConfig,
  type ShadowSession,
} from '@/src/compounding/shadow-advisor'
import { OrderSide } from '@/src/execution/contracts'
import {
  buildSelfLearningFeedbackReceipt,
  compareLiveVsShadowChallengers,
  type LiveSessionSummaryForComparison,
  type ProspectiveShadowComparisonReceipt,
  type SelfLearningFeedbackReceipt,
  type ShadowChallengerReceiptLike,
} from '@/src/forward-performance/prospective-shadow-challenger'
import {
  compareXenonSchedules,
  simulateXenonParityShadow,
  simulateXenonV59CausalShadowSuite,
  summarizeXenonV59PairedEvidence,
  xenonParityToShadowChallengerReceipt,
  xenonV59AllocEdgeCashHurdledChallengerId,
  xenonV59AllocEdgePureChallengerId,
  xenonV59ApprovedToShadowChallengerReceipt,
  xenonV59CausalControlChallengerId,
  xenonV59P2SingleLegChallengerId,
  xenonV59P2SingleLegWinnerHoldChallengerId,
  xenonV59ReentryGatedChallengerId,
  xenonV59ReentryGatedToShadowChallengerReceipt,
  xenonV59RetireRollingWinnerProtectChallengerId,
  xenonV59StrongRollingChallengerId,
  xenonV59StrongRollingWinnerProtectChallengerId,
  xenonV59WinnerHoldChallengerId,
  xenonV59WinnerProtectChallengerId,
  type XenonLiveLegObservation,
  type XenonLiveSkipObservation,
  type XenonMinuteBar,
  type XenonParityShadowReceipt,
  type XenonScheduleComparison,
  type XenonShadowChallengerReceipt,
  type XenonV59JevEvaluationObservation,
  type XenonV59PairedEvidenceSummary,
} from '@/src/forward-performance/xenon-parity-shadow'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { quantityScale } from '@/src/quantity'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import type { XenonHistorySnapshot } from '@/src/strategy/xenon-intraday-core/signals'
import { roundUnsignedHalfUp } from '@/src/unsigned-round-half-up'
import type { AuditFill, AuditSession } from '@/tools/reports/live-profitability/evidence'
import type {
  analyzeProfitability,
  ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import {
  jevPrograms,
  rollingXenonProgram,
  xenonStrategyProtocols,
  xenonV59Protocols,
} from '@/tools/reports/scorecard/jev-cohort'

type AnalyzedAuditSession = ReturnType<typeof analyzeProfitability>['sessions'][number]
import {
  xenonParityOneMinBars,
  xenonParityPriorHistory,
  xenonParitySipOneMinBars,
  type ShadowMarketError,
  type ShadowSession as MarketShadowSession,
} from './intraday-shadow/market'

const digest = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))

export const XENON_PARITY_SLIPPAGE_BPS = 2
export const XENON_PARITY_FEE_BPS_PER_SIDE = 0
export const xenonLiveSleeveId = 'xenon-v2d-live' as const
export const xenonParityChallengerId = 'xenon-v2d-theoretical-parity' as const
export const xenonV59ApprovedChallengerId = 'xenon-v59-jev-approved-parity' as const
export {
  xenonV59AllocEdgeCashHurdledChallengerId,
  xenonV59AllocEdgePureChallengerId,
  xenonV59CausalControlChallengerId,
  xenonV59P2SingleLegChallengerId,
  xenonV59P2SingleLegWinnerHoldChallengerId,
  xenonV59ReentryGatedChallengerId,
  xenonV59RetireRollingWinnerProtectChallengerId,
  xenonV59StrongRollingChallengerId,
  xenonV59StrongRollingWinnerProtectChallengerId,
  xenonV59WinnerHoldChallengerId,
  xenonV59WinnerProtectChallengerId,
}

// v7 adds correlation- and cost-aware AllocEdge marginal allocation shadow arms
// while keeping signal bars (IEX 1m) decoupled from execution/mark bars (post-embargo SIP 1m).
export const xenonShadowPolicy = {
  version: 'bayn.xenon.shadow.v7',
  signalBarFeed: 'iex' as const,
  executionBarFeed: 'sip' as const,
  regulatoryFees: intradayExecutionModel.fees,
  paritySlippageBps: XENON_PARITY_SLIPPAGE_BPS,
  parityFeeBpsPerSide: XENON_PARITY_FEE_BPS_PER_SIDE,
  liveSleeveId: xenonLiveSleeveId,
  paritySleeveId: xenonParityChallengerId,
  returnBoundMicros: '50000',
} as const

const policyHash = (controlProtocol: string | null) => digest({ ...xenonShadowPolicy, controlProtocol })
const protocolByPolicy = new Map(xenonStrategyProtocols.map((protocol) => [policyHash(protocol), protocol]))

export const xenonShadowCompoundingConfig: ShadowAdvisorConfig = {
  initialWealthMicros: '100000000000',
  initialPeakMicros: '100000000000',
  maxDrawdownMicros: '150000',
  maxStepLossMicros: '50000',
  maxLeverageMicros: '2000000',
  maxStepCostMicros: '10000000',
  aggregateExperimentCapMicros: '200000',
  shadowMicroCapMicros: '100000',
  floorScoreMicros: '100000',
  learningRateMicros: '500000',
  decay: {
    returnBoundMicros: xenonShadowPolicy.returnBoundMicros,
    betMicros: '4000000',
    thresholdMultiplier: '20',
  },
  sleeves: [
    {
      sleeveId: xenonLiveSleeveId,
      manifestGen: 0,
      initialScoreMicros: '1000000',
      maxWeightMicros: '1000000',
      ownedSymbols: ['QQQ'],
    },
    {
      sleeveId: xenonParityChallengerId,
      manifestGen: 0,
      initialScoreMicros: '1000000',
      maxWeightMicros: '1000000',
      ownedSymbols: ['NVDA'],
    },
  ],
}

export type XenonParityMeasurement =
  | {
      readonly status: 'ok'
      readonly scheduleComparison: XenonScheduleComparison | null
      readonly parity: XenonParityShadowReceipt
      readonly challenger: XenonShadowChallengerReceipt
      readonly v59ApprovedChallenger?: XenonShadowChallengerReceipt
      readonly v59CausalControlChallenger?: XenonShadowChallengerReceipt
      readonly v59P2SingleLegChallenger?: XenonShadowChallengerReceipt
      readonly v59WinnerHoldChallenger?: XenonShadowChallengerReceipt
      readonly v59WinnerProtectChallenger?: XenonShadowChallengerReceipt
      readonly v59P2SingleLegWinnerHoldChallenger?: XenonShadowChallengerReceipt
      readonly v59StrongRollingChallenger?: XenonShadowChallengerReceipt
      readonly v59StrongRollingWinnerProtectChallenger?: XenonShadowChallengerReceipt
      readonly v59RetireRollingWinnerProtectChallenger?: XenonShadowChallengerReceipt
      readonly v59AllocEdgePureChallenger?: XenonShadowChallengerReceipt
      readonly v59AllocEdgeCashHurdledChallenger?: XenonShadowChallengerReceipt
      readonly v59ReentryGatedChallenger?: XenonShadowChallengerReceipt
    }
  | { readonly status: 'unavailable'; readonly reason: string }

const v59CausalSuiteChallengerIds = new Set<string>([
  xenonV59CausalControlChallengerId,
  xenonV59P2SingleLegChallengerId,
  xenonV59WinnerHoldChallengerId,
  xenonV59P2SingleLegWinnerHoldChallengerId,
])

const v59StrongRollingPairChallengerIds = new Set<string>([
  xenonV59StrongRollingChallengerId,
  xenonV59StrongRollingWinnerProtectChallengerId,
])

const v59AllocEdgePairChallengerIds = new Set<string>([
  xenonV59AllocEdgePureChallengerId,
  xenonV59AllocEdgeCashHurdledChallengerId,
])

/**
 * Returns the shadow challengers attached to a measured Xenon session.
 * On v59 sessions, emits only Jev-gated challengers (never a no-Jev baseline).
 */
export const collectXenonShadowChallengers = (
  parity: XenonParityMeasurement | null,
): readonly XenonShadowChallengerReceipt[] => {
  if (parity?.status !== 'ok') return []
  return [
    parity.v59ApprovedChallenger ?? parity.challenger,
    ...(parity.v59CausalControlChallenger !== undefined ? [parity.v59CausalControlChallenger] : []),
    ...(parity.v59P2SingleLegChallenger !== undefined ? [parity.v59P2SingleLegChallenger] : []),
    ...(parity.v59WinnerHoldChallenger !== undefined ? [parity.v59WinnerHoldChallenger] : []),
    ...(parity.v59WinnerProtectChallenger !== undefined ? [parity.v59WinnerProtectChallenger] : []),
    ...(parity.v59P2SingleLegWinnerHoldChallenger !== undefined ? [parity.v59P2SingleLegWinnerHoldChallenger] : []),
    ...(parity.v59StrongRollingChallenger !== undefined ? [parity.v59StrongRollingChallenger] : []),
    ...(parity.v59StrongRollingWinnerProtectChallenger !== undefined
      ? [parity.v59StrongRollingWinnerProtectChallenger]
      : []),
    ...(parity.v59RetireRollingWinnerProtectChallenger !== undefined
      ? [parity.v59RetireRollingWinnerProtectChallenger]
      : []),
    ...(parity.v59AllocEdgePureChallenger !== undefined ? [parity.v59AllocEdgePureChallenger] : []),
    ...(parity.v59AllocEdgeCashHurdledChallenger !== undefined ? [parity.v59AllocEdgeCashHurdledChallenger] : []),
    ...(parity.v59ReentryGatedChallenger !== undefined ? [parity.v59ReentryGatedChallenger] : []),
  ]
}

// Pair the four legacy causal arms separately from the two strong-rolling arms so a
// counterfactual path-divergence gap on strongRolling* cannot void the legacy suite.
const pairGroup = (
  challengers: readonly ShadowChallengerReceiptLike[],
  groupIds: ReadonlySet<string>,
): readonly ShadowChallengerReceiptLike[] => {
  const groupReceipts = challengers.filter((c) => groupIds.has(c.challengerId))
  const idsOnDay = new Set(groupReceipts.map((c) => c.challengerId))
  if (idsOnDay.size < groupIds.size) {
    return challengers.filter((c) => !groupIds.has(c.challengerId))
  }
  const anyIncomplete = groupReceipts.some((c) => c.status === 'INCOMPLETE' || c.netPnlMicros === null)
  const anySettled = groupReceipts.some((c) => c.status !== 'INCOMPLETE' && c.netPnlMicros !== null)
  if (!anyIncomplete || !anySettled) return challengers
  return challengers.map((c) => {
    if (!groupIds.has(c.challengerId) || c.status === 'INCOMPLETE' || c.netPnlMicros === null) {
      return c
    }
    return { ...c, status: 'INCOMPLETE' as const, grossPnlMicros: null, netPnlMicros: null }
  })
}

const filterPairedV59SuiteChallengers = (
  observations: readonly XenonShadowTrackObservation[],
): readonly ShadowChallengerReceiptLike[] =>
  observations.flatMap((obs) =>
    pairGroup(
      pairGroup(pairGroup(obs.challengers, v59CausalSuiteChallengerIds), v59StrongRollingPairChallengerIds),
      v59AllocEdgePairChallengerIds,
    ),
  )

export type XenonShadowSessionOutcome =
  | { readonly status: 'ready'; readonly session: ShadowSession }
  | { readonly status: 'blocked'; readonly reason: string }

export type XenonShadowCompoundingSnapshot = Result.Result.Success<
  ReturnType<typeof evaluateShadowCompoundingStep>
>['receipt']

export type XenonShadowCompoundingOutcome =
  | {
      readonly status: 'evaluated'
      readonly sessions: number
      readonly snapshot: XenonShadowCompoundingSnapshot
    }
  | {
      readonly status: 'blocked'
      readonly reason: string
      readonly sessions: number
      readonly latestSnapshot: XenonShadowCompoundingSnapshot | null
    }

export interface XenonShadowDay {
  readonly schemaVersion: 'bayn.xenon-daily-shadow.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly sessionDate: string
  readonly nextOpen: string | null
  readonly accountHash: string
  readonly policy: string
  readonly liveSession: LiveSessionSummaryForComparison
  readonly liveBridge: LiveSessionBridgeInput
  readonly parity: XenonParityMeasurement
  readonly extraChallengers: readonly ShadowChallengerReceiptLike[]
  readonly shadowComparison: ProspectiveShadowComparisonReceipt | null
  readonly selfLearningFeedback: SelfLearningFeedbackReceipt
  readonly shadowSession: XenonShadowSessionOutcome
  readonly contentHash: string
}

export interface XenonShadowTrackObservation {
  readonly policy: string
  readonly sessionDate: string
  readonly nextOpen: string | null
  readonly liveSession: LiveSessionSummaryForComparison
  readonly parity: XenonParityShadowReceipt | null
  readonly challengers: readonly ShadowChallengerReceiptLike[]
  readonly shadowSession: ShadowSession | null
  readonly contentHash: string
}

export interface XenonShadowTrack {
  readonly policy: string
  readonly accountHash: string
  readonly lastFrozenAt: string
  readonly historyHash: string
  readonly observations: readonly XenonShadowTrackObservation[]
}

export interface XenonShadowReport {
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly session: string
  readonly nextOpen: string | null
  readonly frozenAt: string
  readonly revision: string
  readonly policy: string
  readonly historyHash: string
  readonly sessionsObserved: number
  readonly dayParity: XenonParityMeasurement
  readonly shadowComparison: ProspectiveShadowComparisonReceipt
  readonly v59PairedSummary: XenonV59PairedEvidenceSummary | null
  readonly selfLearningFeedback: SelfLearningFeedbackReceipt
  readonly dayShadowSession: XenonShadowSessionOutcome
  readonly compounding: XenonShadowCompoundingOutcome
}

export interface XenonParityMarketReaders<E = ShadowMarketError, R = HttpClient.HttpClient> {
  readonly readPriorHistory: (sessionDate: string) => Effect.Effect<XenonHistorySnapshot, E, R>
  readonly readOneMinBars: (day: MarketShadowSession) => Effect.Effect<Panel, E, R>
  readonly readExecutionOneMinBars?: (day: MarketShadowSession) => Effect.Effect<Panel | null, E, R>
}

export const defaultXenonParityMarketReaders: XenonParityMarketReaders = {
  readPriorHistory: xenonParityPriorHistory,
  readOneMinBars: xenonParityOneMinBars,
  readExecutionOneMinBars: xenonParitySipOneMinBars,
}

const isXenonAuditSleeve = (sleeve: string): boolean =>
  sleeve === jevPrograms.JEV_V58.cohort || sleeve === jevPrograms.JEV_V59.cohort

export const isXenonV58Session = (
  strategyProtocol: string | null | undefined,
  session: Pick<AuditSession, 'entries' | 'skippedEntries'>,
): boolean =>
  xenonStrategyProtocols.some((hash) => hash === strategyProtocol) ||
  session.entries.some((entry) => isXenonAuditSleeve(entry.sleeve)) ||
  (session.skippedEntries?.some((skip) => isXenonAuditSleeve(skip.sleeve)) ?? false)

const closedMarketDay = (session: AuditSession): MarketShadowSession | null => {
  if (session.calendar === null || Date.parse(session.asOf) < Date.parse(session.calendar.closeAt)) return null
  const openMs = Date.parse(session.calendar.openAt)
  const minutes = (Date.parse(session.calendar.closeAt) - openMs) / 60_000
  return minutes === 390 || minutes === 210 ? { session: session.date, openMs, minutes } : null
}

const fillTotals = (fills: readonly AuditFill[]) => {
  let quantityAtoms = 0n
  let units = 0n
  let feesMicros = 0n
  let realizedMicros = 0n
  let realizedComplete = true
  for (const fill of fills) {
    const qty = BigInt(fill.quantityAtoms)
    quantityAtoms += qty
    units += qty * BigInt(fill.priceAtoms)
    feesMicros += BigInt(fill.feeMicros)
    if (fill.realizedMicros === null) realizedComplete = false
    else realizedMicros += BigInt(fill.realizedMicros)
  }
  return { quantityAtoms, units, feesMicros, realizedMicros, realizedComplete }
}

const vwapMicros = (units: bigint, quantityAtoms: bigint): string | null => {
  if (quantityAtoms <= 0n) return null
  const rounded = roundUnsignedHalfUp(units, quantityAtoms * 1_000n)
  return Result.isSuccess(rounded) ? rounded.success.toString() : null
}

const signalMinuteFromBarClose = (
  barCloseAt: string | undefined,
  calendar: { readonly openMs: number; readonly totalMinutes: 210 | 390 } | null | undefined,
): number | null => {
  if (barCloseAt === undefined || calendar === null || calendar === undefined) return null
  const closeMs = Date.parse(barCloseAt)
  if (!Number.isFinite(closeMs)) return null
  const minute = (closeMs - calendar.openMs) / 60_000 - 1
  return Number.isInteger(minute) && minute >= 0 && minute < calendar.totalMinutes ? minute : null
}

export const extractXenonLiveLegs = (
  analyzed: AnalyzedAuditSession,
  episodes: readonly ClosedEpisode[],
  calendar?: { readonly openMs: number; readonly totalMinutes: 210 | 390 } | null,
): readonly XenonLiveLegObservation[] => {
  const legs: XenonLiveLegObservation[] = []
  const closedEntryIds = new Set<string>()
  for (const episode of episodes) {
    if (!isXenonAuditSleeve(episode.entry.sleeve)) continue
    closedEntryIds.add(episode.entry.id)
    const entered = fillTotals(episode.entered)
    const exited = fillTotals(episode.exited)
    const complete =
      entered.quantityAtoms > 0n &&
      entered.quantityAtoms === exited.quantityAtoms &&
      entered.realizedComplete &&
      exited.realizedComplete
    const totalFees = entered.feesMicros + exited.feesMicros
    const netPnl = complete ? (entered.realizedMicros + exited.realizedMicros - totalFees).toString() : null
    legs.push({
      entryId: episode.entry.id,
      symbol: episode.entry.symbol,
      side: episode.entry.side === OrderSide.Buy ? 'LONG' : 'SHORT',
      tag: episode.entry.xenonTag ?? null,
      filledShares: Number(entered.quantityAtoms) / Number(quantityScale),
      entryVwapMicros: vwapMicros(entered.units, entered.quantityAtoms),
      exitVwapMicros: vwapMicros(exited.units, exited.quantityAtoms),
      netPnlMicros: netPnl,
      feesMicros: totalFees.toString(),
      signalMicros: episode.entry.signalMicros,
      signalMinute: signalMinuteFromBarClose(episode.entry.barCloseAt, calendar),
    })
  }
  // Surface any filled Xenon entry (JEV_V58 / JEV_V59) without a closed flat-to-flat episode so parity fails closed as INCOMPLETE.
  for (const entry of analyzed.entries) {
    if (!isXenonAuditSleeve(entry.sleeve) || closedEntryIds.has(entry.id)) continue
    const filledAtoms = BigInt(entry.filledQuantityAtoms)
    if (filledAtoms <= 0n) continue
    legs.push({
      entryId: entry.id,
      symbol: entry.symbol,
      side: entry.side === OrderSide.Buy ? 'LONG' : 'SHORT',
      tag: entry.xenonTag ?? null,
      filledShares: Number(filledAtoms) / Number(quantityScale),
      entryVwapMicros: null,
      exitVwapMicros: null,
      netPnlMicros: null,
      feesMicros: '0',
      signalMicros: entry.signalMicros,
      signalMinute: signalMinuteFromBarClose(entry.barCloseAt, calendar),
    })
  }
  return legs
}

export const extractXenonLiveSkips = (
  analyzed: AnalyzedAuditSession,
  calendar?: { readonly openMs: number; readonly totalMinutes: 210 | 390 } | null,
): readonly XenonLiveSkipObservation[] =>
  (analyzed.skipAttribution?.legs ?? []).map((leg) => ({
    symbol: leg.symbol,
    side: leg.side === OrderSide.Buy ? 'LONG' : 'SHORT',
    tag: leg.xenonTag,
    reason: leg.reason,
    signalMinute: signalMinuteFromBarClose(leg.barCloseAt ?? undefined, calendar),
  }))

export const extractXenonV59JevEvaluations = (
  session: Pick<AuditSession, 'jevEvaluations'>,
  calendar?: { readonly openMs: number; readonly totalMinutes: 210 | 390 } | null,
): readonly XenonV59JevEvaluationObservation[] =>
  (session.jevEvaluations ?? []).map((ev) => ({
    id: ev.id,
    decisionStatus: ev.decisionStatus,
    symbol: ev.symbol,
    side: ev.side === OrderSide.Buy ? 'LONG' : 'SHORT',
    tag: ev.xenonTag,
    admissionMode: ev.admissionMode,
    usable: ev.usable,
    activeAdmitted: ev.activeAdmitted,
    activeReason: ev.activeReason,
    convictionAdmitted: ev.convictionAdmitted,
    convictionReason: ev.convictionReason,
    basketDroppedReason: ev.basketDroppedReason,
    signalMinute: signalMinuteFromBarClose(ev.barCloseAt, calendar),
    barCloseAt: ev.barCloseAt ?? null,
    decidedAt: ev.decidedAt,
  }))

export const toLiveSessionSummaryForComparison = (analyzed: AnalyzedAuditSession): LiveSessionSummaryForComparison => ({
  date: analyzed.date,
  metrics: {
    netRealizedMicros: analyzed.metrics.netRealizedMicros,
    entryFillRate: analyzed.metrics.entryFillRate,
    collarMissRate: analyzed.metrics.collarMissRate,
    entryVsSignal: analyzed.metrics.entryVsSignal,
    entryVsReference: analyzed.metrics.entryVsReference,
    roundTrip: analyzed.metrics.roundTrip,
    entries: analyzed.metrics.entries,
    fills: analyzed.metrics.fills,
    nonFlatEodPositions: analyzed.metrics.nonFlatEodPositions,
  },
  evidence: {
    openingEquityMicros: analyzed.evidence.openingEquityMicros,
    reconciliationExact: analyzed.evidence.reconciliationExact,
    pendingFees: analyzed.evidence.pendingFees,
    eodEvidence: analyzed.evidence.eodEvidence,
    unresolvedOrders: analyzed.evidence.unresolvedOrders,
    unresolvedFills: analyzed.evidence.unresolvedFills,
    unverifiedDecisions: analyzed.evidence.unverifiedDecisions,
    missingFillEvents: analyzed.evidence.missingFillEvents,
  },
  entries: analyzed.entries.map((entry) => ({ side: entry.side })),
  ...(analyzed.byTag === undefined
    ? {}
    : {
        byTag: analyzed.byTag.map((row) => ({
          tag: row.tag,
          fills: row.fills,
          netRealizedMicros: row.netRealizedMicros,
        })),
      }),
  ...(analyzed.skipAttribution === undefined
    ? {}
    : {
        skipAttribution: {
          totalSkipped: analyzed.skipAttribution.totalSkipped,
          byReason: analyzed.skipAttribution.byReason,
          legs: analyzed.skipAttribution.legs.map((leg) => ({
            side: leg.side,
            reason: leg.reason,
            stage: leg.stage,
            ...(leg.stage === 'PRE_SUBMIT' && analyzed.entries.some((entry) => entry.id === leg.id)
              ? { countedAsEntry: true as const }
              : {}),
          })),
        },
      }),
  ...(analyzed.executionLatency === undefined
    ? {}
    : {
        executionLatency: {
          submitToAckMs: {
            samples: analyzed.executionLatency.submitToAckMs.samples,
            p95Ms: analyzed.executionLatency.submitToAckMs.p95Ms,
          },
          barCloseToFirstFillMs: {
            samples: analyzed.executionLatency.barCloseToFirstFillMs.samples,
            p95Ms: analyzed.executionLatency.barCloseToFirstFillMs.p95Ms,
          },
        },
      }),
})

export const toLiveSessionBridgeInput = (analyzed: AnalyzedAuditSession): LiveSessionBridgeInput => ({
  sessionDate: analyzed.date,
  sleeveId: xenonLiveSleeveId,
  manifestGen: 0,
  openingEquityMicros: analyzed.evidence.openingEquityMicros,
  netRealizedMicros: analyzed.metrics.netRealizedMicros,
  directFeesMicros: analyzed.metrics.directFeesMicros,
  unallocatedPostedFeesMicros: analyzed.metrics.unallocatedPostedFeesMicros,
  reconciliationExact: analyzed.evidence.reconciliationExact,
  pendingFees: analyzed.evidence.pendingFees,
  eodNonFlatCount: analyzed.metrics.nonFlatEodPositions,
})

const sanitizeMarketError = (error: unknown): string => {
  if (error !== null && typeof error === 'object') {
    const record = error as {
      readonly _tag?: unknown
      readonly stage?: unknown
      readonly status?: unknown
      readonly reason?: unknown
    }
    if (record._tag === 'TimeoutError') return 'timeout'
    if (record._tag === 'IntradayShadowMarketError') {
      const stage = typeof record.stage === 'string' ? record.stage : 'market'
      if (stage === 'config') return 'config'
      if (typeof record.status === 'number') return `${stage}:http-${record.status}`
      return `${stage}:${typeof record.reason === 'string' ? record.reason : 'failed'}`
    }
  }
  return 'unavailable'
}

export const measureXenonParity = <E, R>(
  session: AuditSession,
  analyzed: AnalyzedAuditSession,
  episodes: readonly ClosedEpisode[],
  strategyProtocol: string | null | undefined,
  readers: XenonParityMarketReaders<E, R> = defaultXenonParityMarketReaders as unknown as XenonParityMarketReaders<
    E,
    R
  >,
): Effect.Effect<XenonParityMeasurement, never, R> =>
  Effect.gen(function* () {
    const day = closedMarketDay(session)
    if (day === null) return { status: 'unavailable' as const, reason: 'session-not-closed' }
    if (session.openingEquityMicros === null || BigInt(session.openingEquityMicros) <= 0n) {
      return { status: 'unavailable' as const, reason: 'missing-opening-equity' }
    }
    const readExecutionBars = readers.readExecutionOneMinBars
    const [historyResult, barsResult, execBarsResult] = yield* Effect.all(
      [
        readers.readPriorHistory(session.date).pipe(Effect.timeout('30 seconds'), Effect.result),
        readers.readOneMinBars(day).pipe(Effect.timeout('30 seconds'), Effect.result),
        readExecutionBars === undefined
          ? Effect.succeed(Result.succeed(undefined as Panel | null | undefined))
          : readExecutionBars(day).pipe(Effect.timeout('30 seconds'), Effect.result),
      ],
      { concurrency: 3 },
    )
    if (Result.isFailure(historyResult)) {
      return { status: 'unavailable' as const, reason: `history:${sanitizeMarketError(historyResult.failure)}` }
    }
    if (Result.isFailure(barsResult)) {
      return { status: 'unavailable' as const, reason: `bars:${sanitizeMarketError(barsResult.failure)}` }
    }
    if (Result.isFailure(execBarsResult)) {
      return {
        status: 'unavailable' as const,
        reason: `execution-bars:${sanitizeMarketError(execBarsResult.failure)}`,
      }
    }
    if (execBarsResult.success === null) {
      return { status: 'unavailable' as const, reason: 'execution-bars:sip-embargo' }
    }
    const minuteBarsBySymbol: Record<string, readonly (XenonMinuteBar | null)[]> = {}
    for (const [symbol, series] of Object.entries(barsResult.success)) {
      if (series !== undefined) minuteBarsBySymbol[symbol] = series
    }
    let executionMinuteBarsBySymbol: Record<string, readonly (XenonMinuteBar | null)[]> | undefined
    if (execBarsResult.success !== undefined) {
      executionMinuteBarsBySymbol = {}
      for (const [symbol, series] of Object.entries(execBarsResult.success)) {
        if (series !== undefined) executionMinuteBarsBySymbol[symbol] = series
      }
    }
    const calendarWindow = { openMs: day.openMs, totalMinutes: day.minutes }
    const isV59 =
      (strategyProtocol != null && xenonV59Protocols.includes(strategyProtocol)) ||
      session.entries.some((entry) => entry.sleeve === jevPrograms.JEV_V59.cohort) ||
      (session.skippedEntries?.some((skip) => skip.sleeve === jevPrograms.JEV_V59.cohort) ?? false) ||
      (session.jevEvaluations?.length ?? 0) > 0
    const protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59' = isV59
      ? 'bayn.jev.protocol.v59'
      : 'bayn.jev.protocol.v58'
    const rollingEntries = strategyProtocol != null && rollingXenonProgram(strategyProtocol) !== undefined
    const jevEvaluations = extractXenonV59JevEvaluations(session, calendarWindow)

    const parityInput = {
      sessionDate: session.date,
      totalMinutes: day.minutes,
      openingEquityMicros: session.openingEquityMicros,
      sessionOpenAt: session.calendar?.openAt ?? null,
      priorHistory: historyResult.success,
      minuteBarsBySymbol,
      ...(executionMinuteBarsBySymbol === undefined
        ? { signalFeed: 'iex' as const, executionFeed: 'iex' as const }
        : { executionMinuteBarsBySymbol, signalFeed: 'iex' as const, executionFeed: 'sip' as const }),
      slippageBps: XENON_PARITY_SLIPPAGE_BPS,
      feeBpsPerSide: XENON_PARITY_FEE_BPS_PER_SIDE,
      protocolSchemaVersion,
      rollingEntries,
      applyRegulatoryFees: true,
      liveLegs: extractXenonLiveLegs(analyzed, episodes, calendarWindow),
      liveSkips: extractXenonLiveSkips(analyzed, calendarWindow),
      ...(jevEvaluations.length > 0 || isV59 ? { jevEvaluations } : {}),
      liveEvidence: {
        unverifiedDecisions: analyzed.evidence.unverifiedDecisions,
        noAdmissibleCut: analyzed.controller.noAdmissibleCut,
        controllerPasses: analyzed.controller.passes,
      },
    }
    const parityResult = simulateXenonParityShadow(parityInput)
    if (Result.isFailure(parityResult)) {
      return { status: 'unavailable' as const, reason: parityResult.failure.message }
    }
    let scheduleComparison: XenonScheduleComparison | null = null
    if (rollingEntries) {
      const comparisonResult = compareXenonSchedules({ ...parityInput, rollingEntries: false })
      if (Result.isFailure(comparisonResult)) {
        return { status: 'unavailable' as const, reason: comparisonResult.failure.message }
      }
      scheduleComparison = comparisonResult.success.comparison
    }
    const challengerResult = xenonParityToShadowChallengerReceipt(parityResult.success)
    if (Result.isFailure(challengerResult)) {
      return { status: 'unavailable' as const, reason: challengerResult.failure.message }
    }
    if (protocolSchemaVersion === 'bayn.jev.protocol.v59') {
      const v59ChallengerResult = xenonV59ApprovedToShadowChallengerReceipt(parityResult.success)
      if (Result.isFailure(v59ChallengerResult)) {
        return { status: 'unavailable' as const, reason: v59ChallengerResult.failure.message }
      }
      const suiteResult = simulateXenonV59CausalShadowSuite(parityInput, parityResult.success)
      if (Result.isFailure(suiteResult)) {
        return { status: 'unavailable' as const, reason: suiteResult.failure.message }
      }
      const v59ReentryResult = xenonV59ReentryGatedToShadowChallengerReceipt(parityResult.success)
      if (Result.isFailure(v59ReentryResult)) {
        return { status: 'unavailable' as const, reason: v59ReentryResult.failure.message }
      }
      return {
        status: 'ok' as const,
        scheduleComparison,
        parity: parityResult.success,
        challenger: challengerResult.success,
        v59ApprovedChallenger: v59ChallengerResult.success,
        v59CausalControlChallenger: suiteResult.success.matchedControlChallenger,
        v59P2SingleLegChallenger: suiteResult.success.p2SingleLegChallenger,
        v59WinnerHoldChallenger: suiteResult.success.winnerHoldChallenger,
        v59WinnerProtectChallenger: suiteResult.success.winnerProtectChallenger,
        v59P2SingleLegWinnerHoldChallenger: suiteResult.success.p2SingleLegWinnerHoldChallenger,
        v59StrongRollingChallenger: suiteResult.success.strongRollingChallenger,
        v59StrongRollingWinnerProtectChallenger: suiteResult.success.strongRollingWinnerProtectChallenger,
        v59RetireRollingWinnerProtectChallenger: suiteResult.success.retireRollingWinnerProtectChallenger,
        v59AllocEdgePureChallenger: suiteResult.success.allocEdgePureChallenger,
        v59AllocEdgeCashHurdledChallenger: suiteResult.success.allocEdgeCashHurdledChallenger,
        v59ReentryGatedChallenger: v59ReentryResult.success,
      }
    }
    return {
      status: 'ok' as const,
      scheduleComparison,
      parity: parityResult.success,
      challenger: challengerResult.success,
    }
  })

export const buildXenonShadowDay = (input: {
  readonly accountId: string
  readonly strategyProtocol: string | null
  readonly nextOpen: string | null
  readonly analyzed: AnalyzedAuditSession
  readonly parity: XenonParityMeasurement
  readonly shadowComparison: ProspectiveShadowComparisonReceipt | null
  readonly extraChallengers?: readonly ShadowChallengerReceiptLike[]
}): XenonShadowDay => {
  const liveSession = toLiveSessionSummaryForComparison(input.analyzed)
  const liveBridge = toLiveSessionBridgeInput(input.analyzed)
  const extraChallengers = input.extraChallengers ?? []
  const selfLearningResult = buildSelfLearningFeedbackReceipt({
    liveSessions: [liveSession],
    xenonParityReceipts: input.parity.status === 'ok' ? [input.parity.parity] : [],
    ...(input.shadowComparison === null ? {} : { shadowComparison: input.shadowComparison }),
  })
  const selfLearningFeedback = Result.getOrThrow(selfLearningResult)

  let shadowSession: XenonShadowSessionOutcome
  if (input.parity.status === 'unavailable') {
    shadowSession = { status: 'blocked', reason: `Xenon parity unavailable: ${input.parity.reason}` }
  } else {
    // Never feed a no-Jev deterministic baseline into shadow compounding on v59 sessions.
    const activeChallenger = input.parity.v59ApprovedChallenger ?? input.parity.challenger
    const bridgeResult = buildShadowSessionFromScorecard({
      live: liveBridge,
      challengers: [
        {
          sleeveId: xenonParityChallengerId,
          manifestGen: 0,
          status: activeChallenger.status,
          netPnlMicros: activeChallenger.netPnlMicros,
          feesMicros: activeChallenger.feesMicros,
        },
      ],
      returnBoundMicros: xenonShadowPolicy.returnBoundMicros,
    })
    shadowSession = Result.isSuccess(bridgeResult)
      ? { status: 'ready', session: bridgeResult.success }
      : { status: 'blocked', reason: bridgeResult.failure.message }
  }

  const material = {
    schemaVersion: 'bayn.xenon-daily-shadow.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    sessionDate: input.analyzed.date,
    nextOpen: input.nextOpen,
    accountHash: sha256(input.accountId),
    policy: policyHash(input.strategyProtocol),
    liveSession,
    liveBridge,
    parity: input.parity,
    extraChallengers,
    shadowComparison: input.shadowComparison,
    selfLearningFeedback,
    shadowSession,
  }
  return { ...material, contentHash: digest(material) }
}

export const learnXenonShadow = (
  prior: XenonShadowTrack | null,
  day: XenonShadowDay,
  frozenAt: string,
  revision: string,
): { readonly track: XenonShadowTrack; readonly report: XenonShadowReport } | null => {
  const protocol = protocolByPolicy.get(day.policy)
  const { contentHash, ...material } = day
  if (protocol === undefined || day.liveBridge.sessionDate !== day.sessionDate || digest(material) !== contentHash)
    return null
  const isV59 = xenonV59Protocols.includes(protocol)
  const rolling = rollingXenonProgram(protocol) !== undefined
  if (prior !== null) {
    if (
      prior.policy !== day.policy ||
      prior.accountHash !== day.accountHash ||
      prior.lastFrozenAt >= frozenAt ||
      prior.historyHash !== digest(prior.observations)
    ) {
      return null
    }
    const last = prior.observations.at(-1)
    if (last !== undefined && last.sessionDate >= day.sessionDate) return null
  }

  // On v59 sessions, evaluate only Jev-gated challengers (never propose a no-Jev baseline).
  const challengers: readonly ShadowChallengerReceiptLike[] = [
    ...collectXenonShadowChallengers(day.parity),
    ...day.extraChallengers,
  ]
  const observationMaterial = {
    policy: day.policy,
    sessionDate: day.sessionDate,
    nextOpen: day.nextOpen,
    liveSession: day.liveSession,
    parity: day.parity.status === 'ok' ? day.parity.parity : null,
    challengers,
    shadowSession: day.shadowSession.status === 'ready' ? day.shadowSession.session : null,
  }
  const observations: readonly XenonShadowTrackObservation[] = [
    ...(prior?.observations ?? []),
    { ...observationMaterial, contentHash: digest(observationMaterial) },
  ]
  for (const row of observations) {
    if (
      row.policy !== day.policy ||
      row.liveSession.date !== row.sessionDate ||
      (row.shadowSession !== null && row.shadowSession.sessionDate !== row.sessionDate) ||
      row.challengers.some((c) => c.sessionDate !== row.sessionDate)
    )
      return null
    if (
      row.parity !== null &&
      (row.parity.sessionDate !== row.sessionDate ||
        row.parity.protocolSchemaVersion !== (isV59 ? 'bayn.jev.protocol.v59' : 'bayn.jev.protocol.v58') ||
        row.parity.rollingEntries !== rolling)
    )
      return null
  }
  const historyHash = digest(observations)

  const allLiveSessions = observations.map((row) => row.liveSession)
  const allChallengers = filterPairedV59SuiteChallengers(observations)
  const allParityReceipts = observations.flatMap((row) => (row.parity === null ? [] : [row.parity]))
  const comparisonResult = compareLiveVsShadowChallengers(allLiveSessions, allChallengers)
  if (Result.isFailure(comparisonResult)) return null
  let v59PairedSummary: XenonV59PairedEvidenceSummary | null = null
  if (isV59) {
    const unavailableSessionDates: string[] = []
    let unverifiedAfter = ''
    for (const [index, row] of observations.entries()) {
      if (row.parity === null) unavailableSessionDates.push(row.sessionDate)
      const priorDay = observations[index - 1]
      if (priorDay === undefined) continue
      // Failed or skipped settlements have no row. Count only the missed open
      // proven by the previous decision calendar, never guessed weekdays.
      const expected = priorDay.nextOpen?.slice(0, 10)
      if (expected === row.sessionDate) continue
      if (expected !== undefined && priorDay.sessionDate < expected && expected < row.sessionDate) {
        unavailableSessionDates.push(expected)
      } else {
        unverifiedAfter = priorDay.sessionDate
      }
    }
    const summaryResult = summarizeXenonV59PairedEvidence(allParityReceipts, {
      unavailableSessionDates,
      unverifiedAfter,
    })
    if (Result.isFailure(summaryResult)) return null
    v59PairedSummary = summaryResult.success
  }
  const feedbackResult = buildSelfLearningFeedbackReceipt({
    liveSessions: allLiveSessions,
    xenonParityReceipts: allParityReceipts,
    shadowComparison: comparisonResult.success,
  })
  if (Result.isFailure(feedbackResult)) return null

  const init = initializeShadowCompounding(xenonShadowCompoundingConfig)
  if (Result.isFailure(init)) return null
  let state = init.success
  let evaluatedCount = 0
  let latestSnapshot: XenonShadowCompoundingSnapshot | null = null
  for (const row of observations) {
    if (row.shadowSession === null) continue
    // Activate advisory sleeves into AuthorizedMicro on the first evaluated session so weights respond to returns
    // while keeping grantsLiveCapitalAuthority strictly false.
    const sessionToEvaluate: ShadowSession =
      evaluatedCount === 0 && (row.shadowSession.actions === undefined || row.shadowSession.actions.length === 0)
        ? {
            ...row.shadowSession,
            actions: [
              { _tag: 'AuthorizeMicroExperiment', sleeveId: xenonLiveSleeveId, killEpoch: state.killEpoch },
              { _tag: 'AuthorizeMicroExperiment', sleeveId: xenonParityChallengerId, killEpoch: state.killEpoch },
            ],
          }
        : row.shadowSession
    const step = evaluateShadowCompoundingStep(state, sessionToEvaluate)
    if (Result.isFailure(step)) {
      return null
    }
    state = step.success.state
    latestSnapshot = step.success.receipt
    evaluatedCount += 1
  }

  const compounding: XenonShadowCompoundingOutcome =
    day.shadowSession.status === 'ready' && latestSnapshot !== null
      ? { status: 'evaluated', sessions: evaluatedCount, snapshot: latestSnapshot }
      : {
          status: 'blocked',
          reason:
            day.shadowSession.status === 'blocked'
              ? day.shadowSession.reason
              : 'No evaluated shadow compounding snapshot available',
          sessions: evaluatedCount,
          latestSnapshot,
        }

  const track: XenonShadowTrack = {
    policy: day.policy,
    accountHash: day.accountHash,
    lastFrozenAt: frozenAt,
    historyHash,
    observations,
  }
  const report: XenonShadowReport = {
    mode: 'shadow',
    grantsLiveCapitalAuthority: false,
    session: day.sessionDate,
    nextOpen: day.nextOpen,
    frozenAt,
    revision,
    policy: day.policy,
    historyHash,
    sessionsObserved: observations.length,
    dayParity: day.parity,
    shadowComparison: comparisonResult.success,
    v59PairedSummary,
    selfLearningFeedback: feedbackResult.success,
    dayShadowSession: day.shadowSession,
    compounding,
  }
  return { track, report }
}
