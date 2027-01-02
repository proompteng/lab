import type { MarketCalendarSession } from '../../broker/alpaca/model'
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
import { incumbentFamilyForTag } from './incumbent-metadata'
import type {
  CandidateExclusionCategory,
  CandidateSelectionExclusion,
  CompiledSessionSchedule,
  ScheduledSessionWindow,
  SetupFamilyId,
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
  readonly targetPlanStatus?: string
  readonly targetPlanReason?: string | null
  readonly verifiedInputsAvailable: boolean
}

export interface CandidateSelectionAttemptAudit {
  readonly cycleId: string
  readonly rangeEndAt: string
  readonly originatingMinute: number | null
  readonly signalMinute: number | null
  readonly selectedCount: number
  readonly exclusions: readonly CandidateSelectionExclusion[]
  readonly totalChecks: number
}

const mapBatchExclusionCategory = (reason: JevSourceExclusion | JevEntryExclusion): CandidateExclusionCategory => {
  switch (reason) {
    case JevSourceExclusion.NotReady:
      return 'MISSING_DATA'
    case JevSourceExclusion.Freshness:
      return 'EXECUTION_CONSTRAINT'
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
  const exclusions: CandidateSelectionExclusion[] = []
  let selectedCount = 0

  for (const candidate of input.candidates) {
    const { symbol } = candidate
    const planned = input.plannedOrdersBySymbol?.get(symbol)
    const setupFamily = safeFamilyForTag(planned?.tag, input.setupFamily)

    if (input.targetPlanStatus === 'PLANNED' && selectedSet.has(symbol)) {
      selectedCount += 1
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

    if (rejection === 'NO_FUNDED_CANDIDATES' || selectedSet.has(symbol)) {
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
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'FUNDING_REJECTION',
          stage: input.targetPlanReason ?? 'FUNDING_GATE',
          detail: input.targetPlanReason ?? 'Candidate could not be funded inside portfolio limits',
        }),
      )
      continue
    }

    if (input.targetPlanStatus === 'PLANNED') {
      exclusions.push(
        compactExclusion({
          symbol,
          side: planned?.side ?? null,
          setupFamily,
          originatingMinute: input.originatingMinute,
          signalMinute: input.signalMinute,
          category: 'RANK_DISPLACED',
          stage: 'BASKET_SELECTION',
          detail: 'Deferred after another candidate won the single-entry slot',
          ...(input.selectedSymbols?.[0] === undefined ? {} : { selectedSymbol: input.selectedSymbols[0] }),
          displacedSymbol: symbol,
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
    exclusions: Object.freeze(exclusions),
    totalChecks: input.candidates.length,
  })
}

const ALL_CATEGORIES: readonly CandidateExclusionCategory[] = Object.freeze([
  'MISSING_DATA',
  'NO_SIGNAL',
  'WEAK_ECONOMICS',
  'EXECUTION_CONSTRAINT',
  'OCCUPIED_SYMBOL',
  'RANK_DISPLACED',
  'JEV_REJECTION',
  'EXPIRY',
  'FUNDING_REJECTION',
  'UNKNOWN',
])

const emptyCategoryCounts = (): Record<CandidateExclusionCategory, number> => ({
  MISSING_DATA: 0,
  NO_SIGNAL: 0,
  WEAK_ECONOMICS: 0,
  EXECUTION_CONSTRAINT: 0,
  OCCUPIED_SYMBOL: 0,
  RANK_DISPLACED: 0,
  JEV_REJECTION: 0,
  EXPIRY: 0,
  FUNDING_REJECTION: 0,
  UNKNOWN: 0,
})

const CATEGORY_DEDUPE_PRIORITY: Readonly<Record<CandidateExclusionCategory, number>> = Object.freeze({
  FUNDING_REJECTION: 90,
  EXPIRY: 85,
  JEV_REJECTION: 80,
  RANK_DISPLACED: 70,
  OCCUPIED_SYMBOL: 60,
  EXECUTION_CONSTRAINT: 50,
  WEAK_ECONOMICS: 40,
  NO_SIGNAL: 30,
  MISSING_DATA: 20,
  UNKNOWN: 10,
})

export interface SessionExclusionAuditSummary {
  readonly sessionDate: string
  readonly scheduledWindows: readonly ScheduledSessionWindow[]
  readonly observedWindows: readonly string[]
  readonly unplannedWindows: readonly ScheduledSessionWindow[]
  readonly totalAttempts: number
  readonly totalRawCandidateChecks: number
  readonly totalSelectedRawChecks: number
  readonly rawAttemptCounts: Readonly<Record<CandidateExclusionCategory, number>>
  readonly distinctOpportunityCounts: Readonly<Record<CandidateExclusionCategory, number>>
  readonly reconciled: boolean
  readonly rankDisplacementCohort: {
    readonly distinctDisplacedAlternatives: number
    readonly byStage: Readonly<Record<string, number>>
    readonly rankingExperimentSupported: boolean
  }
  readonly prioritizedCauses: readonly {
    readonly category: CandidateExclusionCategory
    readonly distinctOpportunities: number
  }[]
  readonly exclusions: readonly CandidateSelectionExclusion[]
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
  const observedOrigins = new Set<number>()
  for (const attempt of input.attempts) {
    if (attempt.originatingMinute !== null) observedOrigins.add(attempt.originatingMinute)
    else {
      const minute = (Date.parse(attempt.rangeEndAt) - openMs) / 60_000 - 1
      const matched = input.schedule.originatingMinuteFor(minute)
      if (matched !== null) observedOrigins.add(matched.originatingMinute)
    }
  }
  const unplannedWindows = scheduledWindows.filter((window) => !observedOrigins.has(window.originatingMinute))

  const rawAttemptCounts = emptyCategoryCounts()
  let totalRawCandidateChecks = 0
  let totalSelectedRawChecks = 0
  const allExclusions: CandidateSelectionExclusion[] = []
  const distinctByOpportunity = new Map<string, CandidateSelectionExclusion>()

  for (const attempt of input.attempts) {
    totalRawCandidateChecks += attempt.totalChecks
    totalSelectedRawChecks += attempt.selectedCount
    for (const exclusion of attempt.exclusions) {
      rawAttemptCounts[exclusion.category] += 1
      allExclusions.push(exclusion)
      const oppKey = `${exclusion.originatingMinute ?? attempt.rangeEndAt}|${exclusion.setupFamily ?? 'NONE'}|${exclusion.symbol}|${exclusion.side ?? 'NONE'}`
      const existing = distinctByOpportunity.get(oppKey)
      if (
        existing === undefined ||
        CATEGORY_DEDUPE_PRIORITY[exclusion.category] > CATEGORY_DEDUPE_PRIORITY[existing.category]
      ) {
        distinctByOpportunity.set(oppKey, exclusion)
      }
    }
  }

  const distinctOpportunityCounts = emptyCategoryCounts()
  const displacementByStage: Record<string, number> = {}
  let distinctDisplacedAlternatives = 0
  for (const exclusion of distinctByOpportunity.values()) {
    distinctOpportunityCounts[exclusion.category] += 1
    if (exclusion.category === 'RANK_DISPLACED') {
      distinctDisplacedAlternatives += 1
      displacementByStage[exclusion.stage] = (displacementByStage[exclusion.stage] ?? 0) + 1
    }
  }

  const rawExclusionSum = ALL_CATEGORIES.reduce((sum, category) => sum + rawAttemptCounts[category], 0)
  const reconciled = totalRawCandidateChecks === rawExclusionSum + totalSelectedRawChecks

  const prioritizedCauses = ALL_CATEGORIES.map((category) => ({
    category,
    distinctOpportunities: distinctOpportunityCounts[category],
  }))
    .filter((entry) => entry.distinctOpportunities > 0)
    .toSorted((a, b) => b.distinctOpportunities - a.distinctOpportunities)

  return Object.freeze({
    sessionDate: input.session.date,
    scheduledWindows,
    observedWindows: Object.freeze([...observedRangeEnds].toSorted()),
    unplannedWindows: Object.freeze(unplannedWindows),
    totalAttempts: input.attempts.length,
    totalRawCandidateChecks,
    totalSelectedRawChecks,
    rawAttemptCounts: Object.freeze(rawAttemptCounts),
    distinctOpportunityCounts: Object.freeze(distinctOpportunityCounts),
    reconciled,
    rankDisplacementCohort: Object.freeze({
      distinctDisplacedAlternatives,
      byStage: Object.freeze(displacementByStage),
      rankingExperimentSupported: distinctDisplacedAlternatives > 0,
    }),
    prioritizedCauses: Object.freeze(prioritizedCauses),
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
  readonly targetPlanStatus?: string
  readonly targetPlanReason?: string | null
  readonly verifiedInputsAvailable: boolean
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
  const rawTotalMinutes =
    input.session !== undefined && sessionOpenMs !== undefined
      ? (Date.parse(input.session.closeAt) - sessionOpenMs) / 60_000
      : undefined
  const totalMinutes =
    rawTotalMinutes !== undefined && Number.isInteger(rawTotalMinutes) && rawTotalMinutes > 0
      ? rawTotalMinutes
      : undefined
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
      : input.result.candidates.map((candidate) => ({
          status: candidate.status,
          symbol: candidate.symbol,
        }))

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
    ...(input.targetPlanStatus === undefined ? {} : { targetPlanStatus: input.targetPlanStatus }),
    ...(input.targetPlanReason === undefined ? {} : { targetPlanReason: input.targetPlanReason }),
    verifiedInputsAvailable: input.verifiedInputsAvailable,
  })
}
