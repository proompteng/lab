import type { MarketCalendarSession } from '../../broker/alpaca/model'
import { compareCodePoint } from '../../compare'
import type { ObservedP2SelectionExclusion } from '../../strategy/xenon-intraday-core/observed-ranking'
import type { XenonOrderSide } from '../../strategy/xenon-intraday-core/signals'
import {
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  JevEntryExclusion,
  JevSourceExclusion,
  type JevBatchPlan,
  type JevBatchResult,
} from '../batch'
import { JevFailure } from '../contract'
import { JevOutcome, type JevEvaluationReceipt } from '../evidence'
import { JevResolutionStatus } from '../resolution'
import { incumbentFamilyForTag } from './incumbent-metadata'
import type {
  CandidateExclusionCategory,
  CandidateSelectionExclusion,
  CompiledSessionSchedule,
  ScheduledSessionWindow,
  SelectedCandidateOpportunity,
  SetupFamilyId,
  SetupSide,
} from './types'

export interface CandidateAuditBatchCandidate {
  readonly status: JevCandidatePlanStatus
  readonly symbol: string
  readonly reason?: JevSourceExclusion | JevEntryExclusion
  readonly message?: string
}

export interface CandidateAuditResultCandidate {
  readonly status: JevCandidateResultStatus
  readonly symbol: string
  readonly abandoned?: boolean
  readonly notDispatched?: boolean
  readonly inferenceFailed?: boolean
}

export interface CandidateAuditDecisionInput {
  readonly cycleId: string
  readonly rangeEndAt: string
  readonly originatingMinute: number | null
  readonly signalMinute: number | null
  readonly setupFamily: SetupFamilyId | null
  readonly candidates: readonly CandidateAuditBatchCandidate[]
  readonly results?: readonly CandidateAuditResultCandidate[]
  readonly selectionExclusions?: readonly ObservedP2SelectionExclusion[]
  readonly plannedOrdersBySymbol?: ReadonlyMap<string, { readonly side: XenonOrderSide; readonly tag: string }>
  readonly entryPlanRejections?: Readonly<Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'>>
  readonly selectedSymbols?: readonly string[]
  readonly strategySelectedSymbols?: readonly string[]
  readonly targetPlanStatus?: string
  readonly targetPlanReason?: string | null
  readonly verifiedInputsAvailable: boolean
}

export interface RawBatchPlanCounts {
  readonly requested: number
  readonly excludedByReason: Readonly<Record<string, number>>
}

export interface CandidateSelectionAttemptAudit {
  readonly cycleId: string
  readonly rangeEndAt: string
  readonly originatingMinute: number | null
  readonly signalMinute: number | null
  readonly selectedCount: number
  readonly selectedOpportunities: readonly SelectedCandidateOpportunity[]
  readonly verifiedInputsAvailable: boolean
  readonly rawPlanCounts: RawBatchPlanCounts
  readonly exclusions: readonly CandidateSelectionExclusion[]
  readonly totalChecks: number
}

export type RankDisplacementInconclusiveReason =
  | 'NO_OBSERVED_ATTEMPTS'
  | 'UNVERIFIED_REPLAY_INPUTS'
  | 'NO_ELIGIBLE_RANK_DISPLACEMENT'

const mapBatchExclusionCategory = (reason: JevSourceExclusion | JevEntryExclusion): CandidateExclusionCategory => {
  switch (reason) {
    case JevSourceExclusion.NotReady:
      return 'MISSING_DATA'
    case JevSourceExclusion.Freshness:
      return 'FRESHNESS'
    case JevEntryExclusion.ConcurrentPositionOccupied:
      return 'OCCUPIED_SYMBOL'
    case JevEntryExclusion.Spread:
    case JevEntryExclusion.DisplayedSize:
    case JevEntryExclusion.PostStopCooldown:
    case JevEntryExclusion.IncompleteObstructionWindow:
      return 'EXECUTION_CONSTRAINT'
    case JevEntryExclusion.DeterministicSignal:
      return 'UNKNOWN'
  }
}

const sortRecord = (counts: ReadonlyMap<string, number>): Readonly<Record<string, number>> =>
  Object.freeze(Object.fromEntries([...counts.entries()].toSorted(([a], [b]) => compareCodePoint(a, b))))

const compactExclusion = (record: CandidateSelectionExclusion): CandidateSelectionExclusion => {
  if (record.category === 'RANK_DISPLACED') {
    return Object.freeze({
      symbol: record.symbol,
      side: record.side,
      setupFamily: record.setupFamily,
      originatingMinute: record.originatingMinute,
      signalMinute: record.signalMinute,
      category: record.category,
      stage: record.stage,
      detail: record.detail,
      ...(record.cluster === undefined ? {} : { cluster: record.cluster }),
      ...(record.selectedSymbol === undefined ? {} : { selectedSymbol: record.selectedSymbol }),
      ...(record.displacedSymbol === undefined ? {} : { displacedSymbol: record.displacedSymbol }),
    })
  }
  return Object.freeze({
    symbol: record.symbol,
    side: record.side,
    setupFamily: record.setupFamily,
    originatingMinute: record.originatingMinute,
    signalMinute: record.signalMinute,
    category: record.category,
    stage: record.stage,
    detail: record.detail,
  })
}

const safeFamilyForTag = (tag: string | undefined, fallback: SetupFamilyId | null): SetupFamilyId | null => {
  if (tag === undefined) return fallback
  try {
    return incumbentFamilyForTag(tag)
  } catch {
    return fallback
  }
}

/**
 * Produces one first-decisive exclusion record per non-selected candidate in a single attempt.
 * Strictly respects verified cutoff evidence: retired or missing inputs remain `UNKNOWN`.
 */
export const auditCandidateSelectionAttempt = (input: CandidateAuditDecisionInput): CandidateSelectionAttemptAudit => {
  const selectionBySymbol = new Map<string, ObservedP2SelectionExclusion>()
  for (const entry of input.selectionExclusions ?? []) {
    if (!selectionBySymbol.has(entry.symbol)) selectionBySymbol.set(entry.symbol, entry)
  }
  const resultBySymbol = new Map<string, CandidateAuditResultCandidate>()
  for (const res of input.results ?? []) resultBySymbol.set(res.symbol, res)
  const selectedSet = new Set(input.selectedSymbols ?? [])
  const strategySelectedSet = new Set(input.strategySelectedSymbols ?? [])
  const exclusions: CandidateSelectionExclusion[] = []
  const selectedOpportunities: SelectedCandidateOpportunity[] = []
  const excludedByReason = new Map<string, number>()
  let requestedCount = 0
  let selectedCount = 0

  for (const candidate of input.candidates) {
    const { symbol } = candidate
    const planned = input.plannedOrdersBySymbol?.get(symbol)
    const setupFamily = safeFamilyForTag(planned?.tag, input.setupFamily)

    if (candidate.status === JevCandidatePlanStatus.Excluded) {
      const reason = candidate.reason ?? JevEntryExclusion.DeterministicSignal
      excludedByReason.set(reason, (excludedByReason.get(reason) ?? 0) + 1)
    } else {
      requestedCount += 1
    }

    if (
      candidate.status === JevCandidatePlanStatus.Requested &&
      input.targetPlanStatus === 'PLANNED' &&
      selectedSet.has(symbol)
    ) {
      selectedCount += 1
      selectedOpportunities.push(
        Object.freeze({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
        }),
      )
      continue
    }

    if (candidate.status === JevCandidatePlanStatus.Excluded) {
      const reason = candidate.reason ?? JevEntryExclusion.DeterministicSignal
      if (reason === JevEntryExclusion.DeterministicSignal) {
        const finer = input.verifiedInputsAvailable ? selectionBySymbol.get(symbol) : undefined
        if (finer !== undefined) {
          exclusions.push(
            compactExclusion({
              symbol,
              side: finer.side ?? planned?.side ?? null,
              setupFamily,
              originatingMinute: input.originatingMinute,
              signalMinute: input.signalMinute,
              category: finer.category,
              stage: finer.stage,
              detail: finer.detail,
              ...(finer.cluster === undefined ? {} : { cluster: finer.cluster }),
              ...(finer.selectedSymbol === undefined ? {} : { selectedSymbol: finer.selectedSymbol }),
              ...(finer.displacedSymbol === undefined ? {} : { displacedSymbol: finer.displacedSymbol }),
            }),
          )
        } else {
          exclusions.push(
            compactExclusion({
              symbol,
              side: planned?.side ?? null,
              setupFamily,
              originatingMinute: input.originatingMinute,
              signalMinute: input.signalMinute,
              category: 'UNKNOWN',
              stage: input.verifiedInputsAvailable
                ? 'DETERMINISTIC_SIGNAL_UNCLASSIFIED'
                : 'HISTORICAL_INPUT_UNAVAILABLE',
              detail: candidate.message ?? 'No verified finer exclusion reason available at cutoff',
            }),
          )
        }
        continue
      }
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: mapBatchExclusionCategory(reason),
          stage: `BATCH_PLAN_${reason.toUpperCase().replaceAll('-', '_')}`,
          detail: candidate.message ?? `Excluded by batch plan: ${reason}`,
        }),
      )
      continue
    }

    const res = resultBySymbol.get(symbol)
    if (res?.status === JevCandidateResultStatus.Unattempted) {
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'EXPIRY',
          stage: 'BATCH_UNATTEMPTED_EXPIRY',
          detail: 'Request expired or remained unattempted before decision deadline',
        }),
      )
      continue
    }

    if (res?.abandoned === true) {
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'EXPIRY',
          stage: 'BATCH_ABANDONED_EXPIRY',
          detail: 'Request was abandoned before a verified inference receipt resolved',
        }),
      )
      continue
    }

    if (res?.notDispatched === true) {
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'EXPIRY',
          stage: 'JEV_NOT_DISPATCHED_EXPIRY',
          detail: 'Request expired before Jev inference dispatch',
        }),
      )
      continue
    }

    if (res?.inferenceFailed === true) {
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'JEV_INFERENCE_FAILURE',
          stage: 'JEV_INFERENCE_FAILED',
          detail: 'Jev inference failed before returning a usable decision',
        }),
      )
      continue
    }

    const rejection = input.entryPlanRejections?.[symbol]
    if (rejection === 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS') {
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'JEV_REJECTION',
          stage: 'JEV_FILTER',
          detail: 'Rejected or unsupported by Jev judgment or basket veto rule',
        }),
      )
      continue
    }

    if (rejection === 'NO_FUNDED_CANDIDATES' || selectedSet.has(symbol) || strategySelectedSet.has(symbol)) {
      if (input.targetPlanReason === 'SUBMISSION_CUTOFF_REACHED') {
        exclusions.push(
          compactExclusion({
            symbol,
            side: planned?.side ?? null,
            setupFamily,
            originatingMinute: input.originatingMinute,
            signalMinute: input.signalMinute,
            category: 'EXPIRY',
            stage: 'SUBMISSION_CUTOFF_REACHED',
            detail: 'Submission cutoff reached before entry dispatch',
          }),
        )
        continue
      }
      const fallbackStage =
        rejection === 'NO_FUNDED_CANDIDATES'
          ? 'FUNDING_GATE'
          : input.targetPlanStatus === 'BLOCKED'
            ? 'RISK_BLOCK'
            : input.targetPlanStatus === 'PLANNED'
              ? 'TARGET_PLAN_DROPPED'
              : 'FUNDING_GATE'
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'FUNDING_REJECTION',
          stage: input.targetPlanReason ?? fallbackStage,
          detail: input.targetPlanReason ?? 'Candidate could not be funded inside portfolio limits',
        }),
      )
      continue
    }

    exclusions.push(
      compactExclusion({
        symbol,
        side: planned?.side ?? null,
        setupFamily,
        originatingMinute: input.originatingMinute,
        signalMinute: input.signalMinute,
        category: 'UNKNOWN',
        stage: 'UNRESOLVED_ATTEMPT',
        detail: 'Attempt did not emit a terminal selection or exclusion reason',
      }),
    )
  }

  return Object.freeze({
    cycleId: input.cycleId,
    rangeEndAt: input.rangeEndAt,
    originatingMinute: input.originatingMinute,
    signalMinute: input.signalMinute,
    selectedCount,
    selectedOpportunities: Object.freeze(selectedOpportunities),
    verifiedInputsAvailable: input.verifiedInputsAvailable,
    rawPlanCounts: Object.freeze({
      requested: requestedCount,
      excludedByReason: sortRecord(excludedByReason),
    }),
    exclusions: Object.freeze(exclusions),
    totalChecks: input.candidates.length,
  })
}

const ALL_CATEGORIES: readonly CandidateExclusionCategory[] = Object.freeze([
  'MISSING_DATA',
  'FRESHNESS',
  'NO_SIGNAL',
  'WEAK_ECONOMICS',
  'EXECUTION_CONSTRAINT',
  'OCCUPIED_SYMBOL',
  'RANK_DISPLACED',
  'JEV_INFERENCE_FAILURE',
  'JEV_REJECTION',
  'EXPIRY',
  'FUNDING_REJECTION',
  'UNKNOWN',
])

const emptyCategoryCounts = (): Record<CandidateExclusionCategory, number> => ({
  MISSING_DATA: 0,
  FRESHNESS: 0,
  NO_SIGNAL: 0,
  WEAK_ECONOMICS: 0,
  EXECUTION_CONSTRAINT: 0,
  OCCUPIED_SYMBOL: 0,
  RANK_DISPLACED: 0,
  JEV_INFERENCE_FAILURE: 0,
  JEV_REJECTION: 0,
  EXPIRY: 0,
  FUNDING_REJECTION: 0,
  UNKNOWN: 0,
})

const CATEGORY_DEDUPE_PRIORITY: Readonly<Record<CandidateExclusionCategory, number>> = Object.freeze({
  FUNDING_REJECTION: 90,
  JEV_REJECTION: 85,
  JEV_INFERENCE_FAILURE: 78,
  EXPIRY: 75,
  RANK_DISPLACED: 70,
  OCCUPIED_SYMBOL: 60,
  EXECUTION_CONSTRAINT: 50,
  WEAK_ECONOMICS: 40,
  NO_SIGNAL: 30,
  FRESHNESS: 25,
  MISSING_DATA: 20,
  UNKNOWN: 10,
})

const exclusionDedupePriority = (exclusion: Pick<CandidateSelectionExclusion, 'category' | 'stage'>): number =>
  exclusion.stage === 'SUBMISSION_CUTOFF_REACHED' ? 88 : CATEGORY_DEDUPE_PRIORITY[exclusion.category]

const opportunityBaseKey = (
  entry: {
    readonly originatingMinute: number | null
    readonly setupFamily: SetupFamilyId | null
    readonly symbol: string
  },
  rangeEndAt: string,
): string => `${entry.originatingMinute ?? rangeEndAt}|${entry.setupFamily ?? 'NONE'}|${entry.symbol}`

const opportunityKey = (
  entry: {
    readonly originatingMinute: number | null
    readonly setupFamily: SetupFamilyId | null
    readonly symbol: string
    readonly side: SetupSide | null
  },
  rangeEndAt: string,
): string => `${opportunityBaseKey(entry, rangeEndAt)}|${entry.side ?? 'NONE'}`

export interface SessionExclusionAuditSummary {
  readonly sessionDate: string
  readonly scheduledWindows: readonly ScheduledSessionWindow[]
  readonly observedWindows: readonly string[]
  readonly unplannedWindows: readonly ScheduledSessionWindow[]
  readonly totalAttempts: number
  readonly verifiedReplayAttempts: number
  readonly unverifiedReplayAttempts: number
  readonly totalRawCandidateChecks: number
  readonly totalSelectedRawChecks: number
  readonly rawBatchPlanCounts: RawBatchPlanCounts
  readonly rawAttemptCounts: Readonly<Record<CandidateExclusionCategory, number>>
  readonly rawStageCounts: Readonly<Record<string, number>>
  readonly distinctOpportunityCounts: Readonly<Record<CandidateExclusionCategory, number>>
  readonly reconciled: boolean
  readonly rankDisplacementCohort: {
    readonly distinctDisplacedAlternatives: number
    readonly rawDisplacedChecks: number
    readonly byStage: Readonly<Record<string, number>>
    readonly rankingExperimentSupported: boolean
    readonly verdict: 'SUPPORTED' | 'INCONCLUSIVE'
    readonly inconclusiveReason: RankDisplacementInconclusiveReason | null
  }
  readonly prioritizedCauses: readonly {
    readonly category: CandidateExclusionCategory
    readonly distinctOpportunities: number
  }[]
  readonly displacedAlternatives: readonly CandidateSelectionExclusion[]
  readonly exclusions: readonly CandidateSelectionExclusion[]
}

const sessionTotalMinutes = (session: MarketCalendarSession): number | undefined => {
  const raw = (Date.parse(session.closeAt) - Date.parse(session.openAt)) / 60_000
  return Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/**
 * Aggregates attempt audits starting from all scheduled session windows (including unplanned windows).
 * Counts each eligible symbol once per `(originatingMinute, setupFamily, symbol, side)` in
 * `distinctOpportunityCounts`, while preserving every grace/retry observation in `rawAttemptCounts`.
 */
export const auditScheduledSessionExclusions = (input: {
  readonly session: MarketCalendarSession
  readonly decisionDelaySeconds: 1 | 2
  readonly schedule: CompiledSessionSchedule
  readonly attempts: readonly CandidateSelectionAttemptAudit[]
}): SessionExclusionAuditSummary => {
  const scheduledWindows = input.schedule.scheduledWindowsForSession(input.session, input.decisionDelaySeconds)
  const observedRangeEnds = new Set(input.attempts.map((attempt) => attempt.rangeEndAt))
  const openMs = Date.parse(input.session.openAt)
  const totalMinutes = sessionTotalMinutes(input.session)
  const observedOrigins = new Set<number>()
  for (const attempt of input.attempts) {
    if (attempt.originatingMinute !== null) observedOrigins.add(attempt.originatingMinute)
    else {
      const minute = (Date.parse(attempt.rangeEndAt) - openMs) / 60_000 - 1
      const matched = input.schedule.originatingMinuteFor(minute, totalMinutes)
      if (matched !== null) observedOrigins.add(matched.originatingMinute)
    }
  }
  const unplannedWindows = scheduledWindows.filter((window) => !observedOrigins.has(window.originatingMinute))

  const rawAttemptCounts = emptyCategoryCounts()
  const rawStageMap = new Map<string, number>()
  const rawExcludedByReason = new Map<string, number>()
  let rawRequestedCount = 0
  let verifiedReplayAttempts = 0
  let unverifiedReplayAttempts = 0
  let totalRawCandidateChecks = 0
  let totalSelectedRawChecks = 0
  const allExclusions: CandidateSelectionExclusion[] = []
  const distinctByOpportunity = new Map<
    string,
    { readonly exclusion: CandidateSelectionExclusion; readonly rangeEndAt: string }
  >()
  const selectedExactKeys = new Set<string>()
  const selectedAnyBaseKeys = new Set<string>()
  const selectedNullSideBaseKeys = new Set<string>()
  let selectedOpportunitiesMatchCount = true

  for (const attempt of input.attempts) {
    totalRawCandidateChecks += attempt.totalChecks
    totalSelectedRawChecks += attempt.selectedCount
    if (attempt.selectedOpportunities.length !== attempt.selectedCount) {
      selectedOpportunitiesMatchCount = false
    }
    for (const selected of attempt.selectedOpportunities) {
      const baseKey = opportunityBaseKey(selected, attempt.rangeEndAt)
      selectedAnyBaseKeys.add(baseKey)
      selectedExactKeys.add(opportunityKey(selected, attempt.rangeEndAt))
      if (selected.side === null) selectedNullSideBaseKeys.add(baseKey)
    }
    if (attempt.verifiedInputsAvailable) verifiedReplayAttempts += 1
    else unverifiedReplayAttempts += 1
    rawRequestedCount += attempt.rawPlanCounts.requested
    for (const [reason, count] of Object.entries(attempt.rawPlanCounts.excludedByReason)) {
      rawExcludedByReason.set(reason, (rawExcludedByReason.get(reason) ?? 0) + count)
    }
    for (const exclusion of attempt.exclusions) {
      rawAttemptCounts[exclusion.category] += 1
      rawStageMap.set(exclusion.stage, (rawStageMap.get(exclusion.stage) ?? 0) + 1)
      allExclusions.push(exclusion)
      const oppKey = opportunityKey(exclusion, attempt.rangeEndAt)
      const existing = distinctByOpportunity.get(oppKey)
      if (existing === undefined || exclusionDedupePriority(exclusion) > exclusionDedupePriority(existing.exclusion)) {
        distinctByOpportunity.set(oppKey, { exclusion, rangeEndAt: attempt.rangeEndAt })
      }
    }
  }

  const distinctOpportunityCounts = emptyCategoryCounts()
  const displacementByStageMap = new Map<string, number>()
  const displacedAlternatives: CandidateSelectionExclusion[] = []
  let distinctDisplacedAlternatives = 0
  for (const [oppKey, { exclusion, rangeEndAt }] of distinctByOpportunity.entries()) {
    const baseKey = opportunityBaseKey(exclusion, rangeEndAt)
    if (
      selectedExactKeys.has(oppKey) ||
      selectedNullSideBaseKeys.has(baseKey) ||
      (exclusion.side === null && selectedAnyBaseKeys.has(baseKey))
    ) {
      continue
    }
    distinctOpportunityCounts[exclusion.category] += 1
    if (exclusion.category === 'RANK_DISPLACED') {
      distinctDisplacedAlternatives += 1
      displacementByStageMap.set(exclusion.stage, (displacementByStageMap.get(exclusion.stage) ?? 0) + 1)
      displacedAlternatives.push(exclusion)
    }
  }

  displacedAlternatives.sort(
    (a, b) =>
      (a.originatingMinute ?? -1) - (b.originatingMinute ?? -1) ||
      compareCodePoint(a.symbol, b.symbol) ||
      compareCodePoint(a.side ?? '', b.side ?? '') ||
      compareCodePoint(a.stage, b.stage),
  )

  const rawExclusionSum = ALL_CATEGORIES.reduce((sum, category) => sum + rawAttemptCounts[category], 0)
  const planCheckSum = rawRequestedCount + [...rawExcludedByReason.values()].reduce((sum, count) => sum + count, 0)
  const reconciled =
    selectedOpportunitiesMatchCount &&
    totalRawCandidateChecks === rawExclusionSum + totalSelectedRawChecks &&
    totalRawCandidateChecks === planCheckSum

  const prioritizedCauses = ALL_CATEGORIES.map((category) => ({
    category,
    distinctOpportunities: distinctOpportunityCounts[category],
  }))
    .filter((entry) => entry.distinctOpportunities > 0)
    .toSorted((a, b) => b.distinctOpportunities - a.distinctOpportunities)

  const rankingExperimentSupported = distinctDisplacedAlternatives > 0
  const inconclusiveReason: RankDisplacementInconclusiveReason | null = rankingExperimentSupported
    ? null
    : input.attempts.length === 0
      ? 'NO_OBSERVED_ATTEMPTS'
      : unverifiedReplayAttempts > 0
        ? 'UNVERIFIED_REPLAY_INPUTS'
        : 'NO_ELIGIBLE_RANK_DISPLACEMENT'

  return Object.freeze({
    sessionDate: input.session.date,
    scheduledWindows,
    observedWindows: Object.freeze([...observedRangeEnds].toSorted(compareCodePoint)),
    unplannedWindows: Object.freeze(unplannedWindows),
    totalAttempts: input.attempts.length,
    verifiedReplayAttempts,
    unverifiedReplayAttempts,
    totalRawCandidateChecks,
    totalSelectedRawChecks,
    rawBatchPlanCounts: Object.freeze({
      requested: rawRequestedCount,
      excludedByReason: sortRecord(rawExcludedByReason),
    }),
    rawAttemptCounts: Object.freeze(rawAttemptCounts),
    rawStageCounts: sortRecord(rawStageMap),
    distinctOpportunityCounts: Object.freeze(distinctOpportunityCounts),
    reconciled,
    rankDisplacementCohort: Object.freeze({
      distinctDisplacedAlternatives,
      rawDisplacedChecks: rawAttemptCounts.RANK_DISPLACED,
      byStage: sortRecord(displacementByStageMap),
      rankingExperimentSupported,
      verdict: rankingExperimentSupported ? 'SUPPORTED' : 'INCONCLUSIVE',
      inconclusiveReason,
    }),
    prioritizedCauses: Object.freeze(prioritizedCauses),
    displacedAlternatives: Object.freeze(displacedAlternatives),
    exclusions: Object.freeze(allExclusions),
  })
}

export interface SavedJevBatchAuditInput {
  readonly plan: JevBatchPlan
  readonly result?: JevBatchResult | null
  readonly session?: MarketCalendarSession
  readonly rangeEndAt?: string
  readonly schedule?: CompiledSessionSchedule
  readonly setupFamily?: SetupFamilyId | null
  readonly selectionExclusions?: readonly ObservedP2SelectionExclusion[]
  readonly plannedOrdersBySymbol?: ReadonlyMap<string, { readonly side: XenonOrderSide; readonly tag: string }>
  readonly entryPlanRejections?: Readonly<Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'>>
  readonly selectedSymbols?: readonly string[]
  readonly strategySelectedSymbols?: readonly string[]
  readonly targetPlanStatus?: string
  readonly targetPlanReason?: string | null
  readonly verifiedInputsAvailable: boolean
}

const classifyResolvedReceiptOutcome = (
  receipt: JevEvaluationReceipt | null | undefined,
): { readonly notDispatched: boolean; readonly inferenceFailed: boolean } => {
  if (receipt == null) return { notDispatched: false, inferenceFailed: false }
  if (receipt.outcome.status === JevOutcome.Failed) {
    return receipt.outcome.failure === JevFailure.NotDispatched
      ? { notDispatched: true, inferenceFailed: false }
      : { notDispatched: false, inferenceFailed: true }
  }
  const { completion } = receipt.outcome
  if (completion.jev.status === 'NOT_DISPATCHED') {
    return { notDispatched: true, inferenceFailed: false }
  }
  if (completion.jev.status === 'FAILED') {
    return { notDispatched: false, inferenceFailed: true }
  }
  const dispositionStatus = completion.handoff.disposition.status
  if (dispositionStatus === 'VISUAL_FAILED' || dispositionStatus === 'PREPARATION_FAILED') {
    return { notDispatched: false, inferenceFailed: true }
  }
  return { notDispatched: false, inferenceFailed: false }
}

/**
 * Audits a saved `JevBatchPlan` (and optional `JevBatchResult` / decision outcome) directly for
 * reporting and replay without writing extra per-tick records or re-ranking from present-day inputs.
 */
export const auditSavedJevBatchAttempt = (input: SavedJevBatchAuditInput): CandidateSelectionAttemptAudit => {
  const firstRequested = input.plan.candidates.find((c) => c.status === JevCandidatePlanStatus.Requested)
  const inferredRangeEndAt =
    input.rangeEndAt ??
    (firstRequested !== undefined &&
    typeof firstRequested.request.request.numericalState['session'] === 'object' &&
    firstRequested.request.request.numericalState['session'] !== null &&
    'completedBarWindowEndsAt' in firstRequested.request.request.numericalState['session'] &&
    typeof firstRequested.request.request.numericalState['session']['completedBarWindowEndsAt'] === 'string'
      ? firstRequested.request.request.numericalState['session']['completedBarWindowEndsAt']
      : undefined)
  if (inferredRangeEndAt === undefined) {
    throw new Error(
      'auditSavedJevBatchAttempt requires rangeEndAt when no requested candidate carries session.completedBarWindowEndsAt',
    )
  }
  const sessionOpenMs = input.session !== undefined ? Date.parse(input.session.openAt) : undefined
  const totalMinutes = input.session !== undefined ? sessionTotalMinutes(input.session) : undefined
  const signalMinute =
    sessionOpenMs !== undefined ? (Date.parse(inferredRangeEndAt) - sessionOpenMs) / 60_000 - 1 : null
  const originatingMinute =
    signalMinute !== null && input.schedule !== undefined
      ? (input.schedule.originatingMinuteFor(signalMinute, totalMinutes)?.originatingMinute ?? null)
      : signalMinute

  const candidates: CandidateAuditBatchCandidate[] = input.plan.candidates.map((candidate) =>
    candidate.status === JevCandidatePlanStatus.Excluded
      ? {
          status: candidate.status,
          symbol: candidate.symbol,
          reason: candidate.reason,
          message: candidate.message,
        }
      : {
          status: candidate.status,
          symbol: candidate.symbol,
        },
  )

  const results: readonly CandidateAuditResultCandidate[] | undefined =
    input.result == null
      ? undefined
      : input.result.candidates.map((candidate) => {
          if (candidate.status !== JevCandidateResultStatus.Resolved) {
            return {
              status: candidate.status,
              symbol: candidate.symbol,
            }
          }
          const receiptOutcome = classifyResolvedReceiptOutcome(candidate.receipt)
          return {
            status: candidate.status,
            symbol: candidate.symbol,
            abandoned: candidate.resolution?.status === JevResolutionStatus.Abandoned,
            notDispatched: receiptOutcome.notDispatched,
            inferenceFailed: receiptOutcome.inferenceFailed,
          }
        })

  return auditCandidateSelectionAttempt({
    cycleId: input.plan.cycleId,
    rangeEndAt: inferredRangeEndAt,
    originatingMinute,
    signalMinute,
    setupFamily: input.setupFamily ?? null,
    candidates,
    ...(results === undefined ? {} : { results }),
    ...(input.selectionExclusions === undefined ? {} : { selectionExclusions: input.selectionExclusions }),
    ...(input.plannedOrdersBySymbol === undefined ? {} : { plannedOrdersBySymbol: input.plannedOrdersBySymbol }),
    ...(input.entryPlanRejections === undefined ? {} : { entryPlanRejections: input.entryPlanRejections }),
    ...(input.selectedSymbols === undefined ? {} : { selectedSymbols: input.selectedSymbols }),
    ...(input.strategySelectedSymbols === undefined ? {} : { strategySelectedSymbols: input.strategySelectedSymbols }),
    ...(input.targetPlanStatus === undefined ? {} : { targetPlanStatus: input.targetPlanStatus }),
    ...(input.targetPlanReason === undefined ? {} : { targetPlanReason: input.targetPlanReason }),
    verifiedInputsAvailable: input.verifiedInputsAvailable,
  })
}
