import { Result, Schema } from 'effect'

import type { MarketCalendarSession } from '@/src/broker/alpaca/model'
import { recordedEntryFeatureFlagsToSnapshot } from '@/src/feature-flags/catalog'
import { canonicalHashV1Result } from '@/src/hash'
import {
  decodeJevBatchPlan,
  decodeJevBatchResult,
  JevCandidatePlanStatus,
  type JevBatchPlan,
  type JevBatchResult,
} from '@/src/jev/batch'
import { JevPurpose } from '@/src/jev/portfolio'
import {
  auditSavedJevBatchAttempt,
  auditScheduledSessionExclusions,
  type CandidateSelectionAttemptAudit,
  type RawBatchPlanCounts,
} from '@/src/jev/setups/exclusion-audit'
import { incumbentXenonServingPolicy } from '@/src/jev/setups/incumbent'
import { incumbentFamilyForTag } from '@/src/jev/setups/incumbent-metadata'
import { compileSetupSchedule } from '@/src/jev/setups/schedule'
import type { CompiledSessionSchedule, SetupFamilyId, SetupProtocolIdentity } from '@/src/jev/setups/types'
import {
  pickJevTradingSignalOptions,
  recordedJevBatchPlanSignalOptions,
  reproduceJevTradingSignalBatchEvidence,
  selectionExclusionsForPreparedBatch,
} from '@/src/jev/trading-signals'
import { isContinuousMarket, regularEquitySessions } from '@/src/market-hours'
import { UtcInstantSchema, strictParseOptions } from '@/src/schemas'
import type { XenonOrderSide } from '@/src/strategy/xenon-intraday-core/signals'
import { jevProgramForHash, xenonStrategyProtocols } from '@/tools/reports/scorecard/jev-cohort'
import {
  SavedJevBatchRecordSchema,
  type AuditedJevBatchAttempt,
  type BatchReplayStatus,
  type CandidateSelectionEvidence,
  type SavedJevBatchRecord,
  type SessionSelectionExclusionsReport,
} from '@/tools/reports/live-profitability/selection-exclusions-schema'

export {
  AuditedJevBatchAttemptSchema,
  BatchAuditIntegritySchema,
  BatchDecisionOutcomeSchema,
  BatchReplayStatusSchema,
  CandidateExclusionCategorySchema,
  CandidateSelectionEvidenceSchema,
  CandidateSelectionExclusionSchema,
  RawBatchPlanCountsSchema,
  SavedJevBatchRecordSchema,
  SelectedCandidateOpportunitySchema,
  SessionSelectionExclusionsReportSchema,
  type AuditedJevBatchAttempt,
  type BatchAuditIntegrity,
  type BatchDecisionOutcome,
  type BatchReplayStatus,
  type CandidateSelectionEvidence,
  type SavedJevBatchRecord,
  type SelectedCandidateOpportunity,
  type SelectionUnavailableReason,
  type SessionSelectionExclusionsReport,
} from '@/tools/reports/live-profitability/selection-exclusions-schema'

export const emptyBatchAuditIntegrity = (): {
  invalidPlanBatches: number
  invalidResultBatches: number
  observationHashMismatchBatches: number
  missingRangeEndBatches: number
  missingObservationBatches: number
  replayUnavailableBatches: number
} => ({
  invalidPlanBatches: 0,
  invalidResultBatches: 0,
  observationHashMismatchBatches: 0,
  missingRangeEndBatches: 0,
  missingObservationBatches: 0,
  replayUnavailableBatches: 0,
})

export type SavedJevBatchAuditFailure =
  | 'INVALID_PLAN'
  | 'INVALID_RESULT'
  | 'OBSERVATION_HASH_MISMATCH'
  | 'MISSING_RANGE_END_AT'

export type SavedJevBatchAuditOutcome =
  | {
      readonly ok: true
      readonly skippedNonEntry: true
    }
  | {
      readonly ok: true
      readonly skippedNonEntry: false
      readonly attempt: AuditedJevBatchAttempt
      readonly protocol?: SetupProtocolIdentity
      readonly resolvedSession?: MarketCalendarSession
    }
  | {
      readonly ok: false
      readonly failure: SavedJevBatchAuditFailure
    }

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isUtcInstant = Schema.is(UtcInstantSchema)
const decodeSavedBatchResult = Schema.decodeUnknownResult(SavedJevBatchRecordSchema, strictParseOptions)

const observationManifestRangeEndAt = (observation: unknown): string | undefined => {
  if (!isRecord(observation)) return undefined
  const manifest = observation['manifest']
  if (!isRecord(manifest)) return undefined
  const rangeEndAt = manifest['rangeEndAt']
  return typeof rangeEndAt === 'string' && isUtcInstant(rangeEndAt) ? rangeEndAt : undefined
}

const requestedCandidateRangeEndAt = (plan: JevBatchPlan): string | undefined => {
  for (const candidate of plan.candidates) {
    if (candidate.status !== JevCandidatePlanStatus.Requested) continue
    const session = candidate.request.request.numericalState['session']
    if (isRecord(session) && typeof session['completedBarWindowEndsAt'] === 'string') {
      const value = session['completedBarWindowEndsAt']
      if (isUtcInstant(value)) return value
    }
  }
  return undefined
}

const extractPlannedOrdersBySymbol = (
  plan: JevBatchPlan,
): ReadonlyMap<string, { readonly side: XenonOrderSide; readonly tag: string }> => {
  const map = new Map<string, { readonly side: XenonOrderSide; readonly tag: string }>()
  for (const candidate of plan.candidates) {
    if (candidate.status !== JevCandidatePlanStatus.Requested) continue
    const xenon = candidate.request.request.numericalState['xenonCandidate']
    if (!isRecord(xenon)) continue
    const side = xenon['side']
    const tag = xenon['tag']
    if ((side === 'LONG' || side === 'SHORT') && typeof tag === 'string' && tag.length > 0) {
      map.set(candidate.symbol, { side, tag })
    }
  }
  return map
}

const safeFamilyForTag = (tag: string): SetupFamilyId | null => {
  try {
    return incumbentFamilyForTag(tag)
  } catch {
    return null
  }
}

const inferSetupFamily = (input: {
  readonly session?: MarketCalendarSession
  readonly schedule?: CompiledSessionSchedule
  readonly rangeEndAt: string
  readonly plannedOrdersBySymbol: ReadonlyMap<string, { readonly side: XenonOrderSide; readonly tag: string }>
}): SetupFamilyId | null => {
  if (input.session !== undefined && input.schedule !== undefined) {
    const openMs = Date.parse(input.session.openAt)
    const rawTotalMinutes = (Date.parse(input.session.closeAt) - openMs) / 60_000
    const totalMinutes = Number.isInteger(rawTotalMinutes) && rawTotalMinutes > 0 ? rawTotalMinutes : undefined
    const signalMinute = (Date.parse(input.rangeEndAt) - openMs) / 60_000 - 1
    if (Number.isInteger(signalMinute) && signalMinute >= 0) {
      const matched = input.schedule.originatingMinuteFor(signalMinute, totalMinutes)
      if (matched !== null && matched.dueSetupIds.length > 0) {
        const families = new Set<string>()
        for (const setupId of matched.dueSetupIds) {
          const setup = incumbentXenonServingPolicy.setupById.get(setupId)
          if (setup !== undefined) families.add(setup.ref.family)
        }
        if (families.size === 1) return [...families][0]!
      }
    }
  }
  const orderFamilies = new Set<string>()
  for (const order of input.plannedOrdersBySymbol.values()) {
    const family = safeFamilyForTag(order.tag)
    if (family !== null) orderFamilies.add(family)
  }
  return orderFamilies.size === 1 ? [...orderFamilies][0]! : null
}

/**
 * Verifies and audits a single saved Jev batch record using the existing public replay reader
 * (`reproduceJevTradingSignalBatchEvidence`) without mutating plan hashes or forking snapshot decoding.
 * Fails closed on invalid plan/result envelopes, observation hash mismatch, or missing `rangeEndAt`.
 */
export const auditSavedJevBatchRecord = (input: {
  readonly record: SavedJevBatchRecord
  readonly session?: MarketCalendarSession
  readonly schedule?: CompiledSessionSchedule
}): SavedJevBatchAuditOutcome => {
  const { record } = input
  const decodedPlan = decodeJevBatchPlan(record.plan)
  if (Result.isFailure(decodedPlan)) return { ok: false, failure: 'INVALID_PLAN' }
  const plan = decodedPlan.success
  if (
    plan.batchId !== record.batchId ||
    plan.cycleId !== record.cycleId ||
    plan.observationHash !== record.observationHash
  ) {
    return { ok: false, failure: 'INVALID_PLAN' }
  }

  let verifiedResult: JevBatchResult | null = null
  if (record.result != null) {
    const decodedResult = decodeJevBatchResult(plan, record.result)
    if (Result.isFailure(decodedResult)) return { ok: false, failure: 'INVALID_RESULT' }
    verifiedResult = decodedResult.success
  }

  let replayStatus: BatchReplayStatus = 'MISSING_OBSERVATION'
  let verifiedInputsAvailable = false
  let selectionExclusions: ReturnType<typeof selectionExclusionsForPreparedBatch> | undefined
  let replayedRangeEndAt: string | undefined
  let resolvedSession: MarketCalendarSession | undefined
  let protocol: SetupProtocolIdentity | undefined

  if (record.observation != null) {
    const observedHash = canonicalHashV1Result(record.observation)
    if (Result.isFailure(observedHash) || observedHash.success !== plan.observationHash) {
      return { ok: false, failure: 'OBSERVATION_HASH_MISMATCH' }
    }
    const decisionFlags =
      record.decision?.featureFlags === undefined
        ? undefined
        : recordedEntryFeatureFlagsToSnapshot(record.decision.featureFlags)
    const baseOptions = recordedJevBatchPlanSignalOptions(plan, decisionFlags)
    const signalOptions =
      plan.sessionReentry === undefined && record.decision?.sessionClosedRoundTrips !== undefined
        ? pickJevTradingSignalOptions({
            ...baseOptions,
            sessionClosedRoundTrips: record.decision.sessionClosedRoundTrips,
          })
        : baseOptions
    const reproduced = reproduceJevTradingSignalBatchEvidence(record.observation, plan, signalOptions)
    if (Result.isSuccess(reproduced)) {
      const { observation, plan: replayedPlan, preparedPlan } = reproduced.success
      if (observation.contentHash !== plan.observationHash || replayedPlan.batchId !== plan.batchId) {
        return { ok: false, failure: 'OBSERVATION_HASH_MISMATCH' }
      }
      if (observation.portfolio.purpose !== JevPurpose.Entry) {
        return { ok: true, skippedNonEntry: true }
      }
      selectionExclusions = selectionExclusionsForPreparedBatch(preparedPlan)
      replayedRangeEndAt = observation.snapshot.manifest.rangeEndAt
      protocol = observation.protocol
      if (!isContinuousMarket(observation.snapshot.manifest.calendar)) {
        resolvedSession = regularEquitySessions(observation.snapshot.manifest.calendar).find(
          (entry) => entry.date === observation.snapshot.manifest.sessionDate,
        )
      }
      replayStatus = 'VERIFIED'
      verifiedInputsAvailable = true
    } else {
      replayStatus = 'REPLAY_UNAVAILABLE'
      verifiedInputsAvailable = false
    }
  }

  const effectiveRangeEndAt =
    replayedRangeEndAt ??
    record.rangeEndAt ??
    observationManifestRangeEndAt(record.observation) ??
    requestedCandidateRangeEndAt(plan)
  if (effectiveRangeEndAt === undefined) {
    return { ok: false, failure: 'MISSING_RANGE_END_AT' }
  }

  const effectiveSession = input.session ?? resolvedSession
  const effectiveSchedule =
    input.schedule ?? (protocol !== undefined ? compileSetupSchedule(incumbentXenonServingPolicy, protocol) : undefined)
  const plannedOrdersBySymbol = extractPlannedOrdersBySymbol(plan)
  const setupFamily = inferSetupFamily({
    ...(effectiveSession === undefined ? {} : { session: effectiveSession }),
    ...(effectiveSchedule === undefined ? {} : { schedule: effectiveSchedule }),
    rangeEndAt: effectiveRangeEndAt,
    plannedOrdersBySymbol,
  })

  const decision = record.decision ?? undefined
  const attemptAudit = auditSavedJevBatchAttempt({
    plan,
    result: verifiedResult,
    ...(effectiveSession === undefined ? {} : { session: effectiveSession }),
    rangeEndAt: effectiveRangeEndAt,
    ...(effectiveSchedule === undefined ? {} : { schedule: effectiveSchedule }),
    setupFamily,
    ...(selectionExclusions === undefined ? {} : { selectionExclusions }),
    ...(plannedOrdersBySymbol.size === 0 ? {} : { plannedOrdersBySymbol }),
    ...(decision === undefined
      ? {}
      : {
          targetPlanStatus: decision.targetPlanStatus,
          targetPlanReason: decision.targetPlanReason,
          selectedSymbols: decision.selectedSymbols,
          ...(decision.strategySelectedSymbols === undefined
            ? {}
            : { strategySelectedSymbols: decision.strategySelectedSymbols }),
          entryPlanRejections: decision.entryPlanRejections,
        }),
    verifiedInputsAvailable,
  })

  return {
    ok: true,
    skippedNonEntry: false,
    attempt: {
      ...attemptAudit,
      batchId: plan.batchId,
      replayStatus,
    },
    ...(protocol === undefined ? {} : { protocol }),
    ...(resolvedSession === undefined ? {} : { resolvedSession }),
  }
}

export const recordBatchAuditFailure = (
  integrity: ReturnType<typeof emptyBatchAuditIntegrity>,
  failure: SavedJevBatchAuditFailure,
): void => {
  switch (failure) {
    case 'INVALID_PLAN':
      integrity.invalidPlanBatches += 1
      break
    case 'INVALID_RESULT':
      integrity.invalidResultBatches += 1
      break
    case 'OBSERVATION_HASH_MISMATCH':
      integrity.observationHashMismatchBatches += 1
      break
    case 'MISSING_RANGE_END_AT':
      integrity.missingRangeEndBatches += 1
      break
  }
}

export const recordBatchReplayGap = (
  integrity: ReturnType<typeof emptyBatchAuditIntegrity>,
  replayStatus: BatchReplayStatus,
): void => {
  if (replayStatus === 'MISSING_OBSERVATION') integrity.missingObservationBatches += 1
  else if (replayStatus === 'REPLAY_UNAVAILABLE') integrity.replayUnavailableBatches += 1
}

export const resolveAuditProtocolForHashes = (
  explicitHash: string | undefined,
  sessionHashes: readonly string[] | undefined,
): { readonly strategyProtocolHash: string | undefined; readonly protocol: SetupProtocolIdentity | undefined } => {
  const candidateHash =
    explicitHash ?? sessionHashes?.find((hash) => xenonStrategyProtocols.includes(hash)) ?? undefined
  const program = candidateHash === undefined ? undefined : jevProgramForHash(candidateHash)
  return {
    strategyProtocolHash: program?.strategyProtocol ?? candidateHash,
    protocol: program?.protocol,
  }
}

const normalizeDecisionDelay = (value: number | undefined): 1 | 2 => (value === 1 ? 1 : 2)

export const summarizeSessionSelectionExclusions = (
  session: {
    readonly date: string
    readonly calendar: { readonly openAt: string; readonly closeAt: string } | null
    readonly strategyProtocolHashes?: readonly string[]
  },
  candidateSelection: CandidateSelectionEvidence,
): SessionSelectionExclusionsReport => {
  if (candidateSelection.status === 'UNAVAILABLE') {
    return candidateSelection
  }

  const baseSession: MarketCalendarSession | undefined =
    session.calendar === null
      ? undefined
      : { date: session.date, openAt: session.calendar.openAt, closeAt: session.calendar.closeAt }

  const { protocol: initialProtocol } = resolveAuditProtocolForHashes(
    candidateSelection.strategyProtocolHash,
    session.strategyProtocolHashes,
  )
  let resolvedProtocol: SetupProtocolIdentity | undefined = initialProtocol
  let resolvedSession: MarketCalendarSession | undefined = baseSession
  const initialSchedule =
    initialProtocol !== undefined ? compileSetupSchedule(incumbentXenonServingPolicy, initialProtocol) : undefined

  const attempts: CandidateSelectionAttemptAudit[] = []
  const integrity = emptyBatchAuditIntegrity()

  if (candidateSelection.status === 'AUDITED_ATTEMPTS') {
    attempts.push(...candidateSelection.attempts)
    Object.assign(integrity, candidateSelection.integrity)
  } else {
    for (const rawRecord of candidateSelection.batches) {
      const decodedRecord = decodeSavedBatchResult(rawRecord)
      if (Result.isFailure(decodedRecord)) {
        integrity.invalidPlanBatches += 1
        continue
      }
      const record = decodedRecord.success
      const recordProtocol =
        record.strategyProtocolHash === undefined ? undefined : jevProgramForHash(record.strategyProtocolHash)?.protocol
      const effectiveSchedule =
        recordProtocol !== undefined
          ? compileSetupSchedule(incumbentXenonServingPolicy, recordProtocol)
          : initialSchedule
      const outcome = auditSavedJevBatchRecord({
        record,
        ...(baseSession === undefined ? {} : { session: baseSession }),
        ...(effectiveSchedule === undefined ? {} : { schedule: effectiveSchedule }),
      })
      if (!outcome.ok) {
        recordBatchAuditFailure(integrity, outcome.failure)
        continue
      }
      if (outcome.skippedNonEntry) continue
      recordBatchReplayGap(integrity, outcome.attempt.replayStatus)
      attempts.push(outcome.attempt)
      if (resolvedProtocol === undefined && outcome.protocol !== undefined) resolvedProtocol = outcome.protocol
      if (resolvedSession === undefined && outcome.resolvedSession !== undefined) {
        resolvedSession = outcome.resolvedSession
      }
    }
  }

  if (resolvedSession === undefined) {
    return { status: 'UNAVAILABLE', reason: 'MISSING_SESSION_CALENDAR' }
  }

  const schedule = compileSetupSchedule(incumbentXenonServingPolicy, resolvedProtocol)
  const decisionDelaySeconds = normalizeDecisionDelay(
    candidateSelection.decisionDelaySeconds ?? resolvedProtocol?.decisionDelaySeconds,
  )
  const summary = auditScheduledSessionExclusions({
    session: resolvedSession,
    decisionDelaySeconds,
    schedule,
    attempts,
  })

  const integrityFailureCount =
    integrity.invalidPlanBatches +
    integrity.invalidResultBatches +
    integrity.observationHashMismatchBatches +
    integrity.missingRangeEndBatches

  const reconciled = summary.reconciled && integrityFailureCount === 0
  const rankDisplacementCohort =
    integrityFailureCount > 0
      ? {
          ...summary.rankDisplacementCohort,
          rankingExperimentSupported: false,
          verdict: 'INCONCLUSIVE' as const,
          inconclusiveReason: 'INTEGRITY_FAILURE' as const,
        }
      : summary.rankDisplacementCohort

  const { exclusions: _exclusions, ...report } = summary
  return {
    status: 'AVAILABLE',
    ...report,
    reconciled,
    integrity,
    rankDisplacementCohort,
  }
}

export type { RawBatchPlanCounts }
