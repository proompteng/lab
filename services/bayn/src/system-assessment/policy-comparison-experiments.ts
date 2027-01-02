import { Result, Schema } from 'effect'

import { compareCodePoint } from '../compare'
import { canonicalHashV1Result } from '../hash'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { SystemAssessmentError } from './economics'

export enum ExclusionDisposition {
  NoXenonProposal = 'NO_XENON_PROPOSAL',
  FreshnessFailure = 'FRESHNESS_FAILURE',
  InputsUnavailable = 'INPUTS_UNAVAILABLE',
  AlreadyOccupied = 'ALREADY_OCCUPIED',
  ReachedJev = 'REACHED_JEV',
}

export enum NoXenonProposalReason {
  NoSignal = 'NO_SIGNAL',
  OutsideDecisionWindow = 'OUTSIDE_DECISION_WINDOW',
  RegimeFilter = 'REGIME_FILTER',
  SpreadOrLiquidity = 'SPREAD_OR_LIQUIDITY',
  BorrowUnavailable = 'BORROW_UNAVAILABLE',
  RiskOrClusterCap = 'RISK_OR_CLUSTER_CAP',
  SessionReentryBlocked = 'SESSION_REENTRY_BLOCKED',
  Cooldown = 'COOLDOWN',
  OccupiedSlot = 'OCCUPIED_SLOT',
  UnclassifiedLegacy = 'UNCLASSIFIED_LEGACY',
}

export const SymbolCheckRecordSchema = Schema.Struct({
  planId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  disposition: Schema.Enum(ExclusionDisposition),
  noProposalReason: Schema.optionalKey(Schema.Enum(NoXenonProposalReason)),
  message: StrictNonEmptyStringSchema,
}).check(
  Schema.makeFilter((record) =>
    record.disposition === ExclusionDisposition.NoXenonProposal
      ? record.noProposalReason !== undefined
      : record.noProposalReason === undefined,
  ),
)
export type SymbolCheckRecord = typeof SymbolCheckRecordSchema.Type

export interface ExclusionBucket {
  readonly checkCount: number
  readonly distinctSymbolCount: number
  readonly planCount: number
  readonly symbols: readonly string[]
}

export interface ExclusionBreakdown {
  readonly totalChecks: number
  readonly distinctSymbols: number
  readonly distinctPlans: number
  readonly byDisposition: Readonly<Record<ExclusionDisposition, ExclusionBucket>>
  readonly noProposalBreakdown: Readonly<Record<NoXenonProposalReason, ExclusionBucket>>
}

const makeEmptyBucket = (): ExclusionBucket => ({
  checkCount: 0,
  distinctSymbolCount: 0,
  planCount: 0,
  symbols: [],
})

const buildBucket = (rows: readonly SymbolCheckRecord[]): ExclusionBucket => {
  if (rows.length === 0) return makeEmptyBucket()
  const symbols = [...new Set(rows.map((row) => row.symbol))].toSorted(compareCodePoint)
  const plans = new Set(rows.map((row) => row.planId))
  return {
    checkCount: rows.length,
    distinctSymbolCount: symbols.length,
    planCount: plans.size,
    symbols,
  }
}

/** Deduplicate identical `(planId, symbol)` checks and fail closed on conflicting duplicates. */
export const summarizeExclusionBreakdown = (
  rawRecords: readonly unknown[],
): Result.Result<ExclusionBreakdown, SystemAssessmentError> =>
  Result.gen(function* () {
    const records = yield* Schema.decodeUnknownResult(
      Schema.Array(SymbolCheckRecordSchema),
      strictParseOptions,
    )(rawRecords).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid symbol check record', cause })),
    )
    const unique = new Map<string, { readonly record: SymbolCheckRecord; readonly digest: string }>()
    for (const record of records) {
      const key = `${record.planId}:${record.symbol}`
      const digest = yield* canonicalHashV1Result(record).pipe(
        Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash symbol check record', cause })),
      )
      const existing = unique.get(key)
      if (existing !== undefined) {
        if (existing.digest !== digest) {
          return yield* Result.fail(
            new SystemAssessmentError({
              message: `Conflicting duplicate symbol check at ${key}`,
            }),
          )
        }
        continue
      }
      unique.set(key, { record, digest })
    }
    const deduplicated = [...unique.values()].map((entry) => entry.record)
    const allSymbols = new Set(deduplicated.map((row) => row.symbol))
    const allPlans = new Set(deduplicated.map((row) => row.planId))

    const byDisposition = {} as Record<ExclusionDisposition, ExclusionBucket>
    for (const disposition of Object.values(ExclusionDisposition)) {
      byDisposition[disposition] = buildBucket(deduplicated.filter((row) => row.disposition === disposition))
    }

    const noProposalRows = deduplicated.filter((row) => row.disposition === ExclusionDisposition.NoXenonProposal)
    const noProposalBreakdown = {} as Record<NoXenonProposalReason, ExclusionBucket>
    for (const reason of Object.values(NoXenonProposalReason)) {
      noProposalBreakdown[reason] = buildBucket(noProposalRows.filter((row) => row.noProposalReason === reason))
    }

    return {
      totalChecks: deduplicated.length,
      distinctSymbols: allSymbols.size,
      distinctPlans: allPlans.size,
      byDisposition,
      noProposalBreakdown,
    }
  })

export const RollingSideSchema = Schema.Literals(['LONG', 'SHORT'])

export const RollingCoreLegSchema = Schema.Struct({
  symbol: SymbolSchema,
  cluster: StrictNonEmptyStringSchema,
  side: RollingSideSchema,
  pinned: Schema.Boolean,
  priorityRank: NonNegativeIntegerSchema,
})
export type RollingCoreLeg = typeof RollingCoreLegSchema.Type

export const RollingPoolCandidateSchema = Schema.Struct({
  symbol: SymbolSchema,
  cluster: StrictNonEmptyStringSchema,
  side: RollingSideSchema,
  clockValid: Schema.Boolean,
  inputsAvailable: Schema.Boolean,
  economicsPass: Schema.Boolean,
  borrowEligible: Schema.Boolean,
  liquidityPass: Schema.Boolean,
  riskPass: Schema.Boolean,
  companionPass: Schema.Boolean,
  unoccupied: Schema.Boolean,
})
export type RollingPoolCandidate = typeof RollingPoolCandidateSchema.Type

export const RollingSlotAlternativeInputSchema = Schema.Struct({
  eligibleRollingWindow: Schema.Boolean,
  servingAccountId: StrictNonEmptyStringSchema,
  researchAccountId: StrictNonEmptyStringSchema,
  questionPolicyHash: Sha256Schema,
  maxPaidRequestsPerOpportunity: PositiveIntegerSchema,
  controlLegs: Schema.Array(RollingCoreLegSchema),
  rankedPool: Schema.Array(RollingPoolCandidateSchema),
})
export type RollingSlotAlternativeInput = typeof RollingSlotAlternativeInputSchema.Type

export const RollingSlotAlternativeResultSchema = Schema.Struct({
  status: Schema.Literals(['REPLACED_SLOT', 'UNCHANGED']),
  reason: Schema.Literals([
    'LOWEST_PRIORITY_UNPINNED_REPLACED',
    'NOT_ELIGIBLE_ROLLING_WINDOW',
    'ALL_CORE_LEGS_PINNED',
    'NO_VALID_ALTERNATIVE',
  ]),
  selectedLegs: Schema.Array(RollingCoreLegSchema),
  replacedLeg: Schema.NullOr(RollingCoreLegSchema),
  alternativeLeg: Schema.NullOr(RollingCoreLegSchema),
  paidRequestCount: NonNegativeIntegerSchema,
  questionPolicyHash: Sha256Schema,
})
export type RollingSlotAlternativeResult = typeof RollingSlotAlternativeResultSchema.Type

const candidatePassesAllChecks = (candidate: RollingPoolCandidate): boolean =>
  candidate.clockValid &&
  candidate.inputsAvailable &&
  candidate.economicsPass &&
  candidate.borrowEligible &&
  candidate.liquidityPass &&
  candidate.riskPass &&
  candidate.companionPass &&
  candidate.unoccupied

/**
 * Experiment 1: replace only the lowest-priority unpinned core leg with the next eligible
 * same-cluster, same-side candidate while preserving slots, question policy, and request budget.
 */
export const selectRollingSlotAlternative = (
  raw: unknown,
): Result.Result<RollingSlotAlternativeResult, SystemAssessmentError> =>
  Result.gen(function* () {
    const input = yield* Schema.decodeUnknownResult(
      RollingSlotAlternativeInputSchema,
      strictParseOptions,
    )(raw).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid rolling slot selection input', cause })),
    )
    if (input.researchAccountId === input.servingAccountId) {
      return yield* Result.fail(
        new SystemAssessmentError({
          message: 'Research portfolio cannot submit to or share the serving account',
        }),
      )
    }
    if (input.controlLegs.length > input.maxPaidRequestsPerOpportunity) {
      return yield* Result.fail(
        new SystemAssessmentError({
          message: 'Control slot count exceeds maximum paid requests per opportunity',
        }),
      )
    }
    const controlSymbols = new Set<string>()
    for (const leg of input.controlLegs) {
      if (controlSymbols.has(leg.symbol)) {
        return yield* Result.fail(
          new SystemAssessmentError({ message: `Duplicate symbol ${leg.symbol} in control core legs` }),
        )
      }
      controlSymbols.add(leg.symbol)
    }
    const unchanged = (
      reason: 'NOT_ELIGIBLE_ROLLING_WINDOW' | 'ALL_CORE_LEGS_PINNED' | 'NO_VALID_ALTERNATIVE',
    ): RollingSlotAlternativeResult => ({
      status: 'UNCHANGED',
      reason,
      selectedLegs: input.controlLegs,
      replacedLeg: null,
      alternativeLeg: null,
      paidRequestCount: input.controlLegs.length,
      questionPolicyHash: input.questionPolicyHash,
    })

    if (!input.eligibleRollingWindow) return unchanged('NOT_ELIGIBLE_ROLLING_WINDOW')

    let targetIndex = -1
    let targetLeg: RollingCoreLeg | undefined
    for (let index = 0; index < input.controlLegs.length; index++) {
      const leg = input.controlLegs[index]
      if (leg === undefined || leg.pinned) continue
      if (targetLeg === undefined || leg.priorityRank >= targetLeg.priorityRank) {
        targetIndex = index
        targetLeg = leg
      }
    }
    if (targetIndex < 0 || targetLeg === undefined) return unchanged('ALL_CORE_LEGS_PINNED')

    const replacement = input.rankedPool.find(
      (candidate) =>
        !controlSymbols.has(candidate.symbol) &&
        candidate.cluster === targetLeg.cluster &&
        candidate.side === targetLeg.side &&
        candidatePassesAllChecks(candidate),
    )
    if (replacement === undefined) return unchanged('NO_VALID_ALTERNATIVE')

    const alternativeLeg: RollingCoreLeg = {
      symbol: replacement.symbol,
      cluster: replacement.cluster,
      side: replacement.side,
      pinned: false,
      priorityRank: targetLeg.priorityRank,
    }
    const selectedLegs = input.controlLegs.map((leg, index) => (index === targetIndex ? alternativeLeg : leg))
    return {
      status: 'REPLACED_SLOT',
      reason: 'LOWEST_PRIORITY_UNPINNED_REPLACED',
      selectedLegs,
      replacedLeg: targetLeg,
      alternativeLeg,
      paidRequestCount: selectedLegs.length,
      questionPolicyHash: input.questionPolicyHash,
    }
  })

export const OpeningRangeBarSchema = Schema.Struct({
  eventAt: UtcInstantSchema,
  final: Schema.Boolean,
  highMicros: PositiveMicrosSchema,
  lowMicros: PositiveMicrosSchema,
  ingestedAt: UtcInstantSchema,
  correctedAt: Schema.optionalKey(UtcInstantSchema),
}).check(Schema.makeFilter((bar) => BigInt(bar.highMicros) >= BigInt(bar.lowMicros)))
export type OpeningRangeBar = typeof OpeningRangeBarSchema.Type

export const OpeningRangeInputSchema = Schema.Struct({
  sessionOpenAt: UtcInstantSchema,
  decisionCutoffAt: UtcInstantSchema,
  isEarlyEntry: Schema.Boolean,
  lastCloseMicros: PositiveMicrosSchema,
  bars1m: Schema.Array(OpeningRangeBarSchema),
})
export type OpeningRangeInput = typeof OpeningRangeInputSchema.Type

export const OpeningRangePositionSchema = Schema.Literals(['INSIDE', 'ABOVE', 'BELOW'])
export type OpeningRangePosition = typeof OpeningRangePositionSchema.Type

export const OpeningRangeResultSchema = Schema.Struct({
  status: Schema.Literals(['AVAILABLE', 'UNAVAILABLE', 'NOT_APPLICABLE_EARLY_ENTRY']),
  reason: Schema.optionalKey(Schema.Literal('OPENING_RANGE_INCOMPLETE_AT_CUTOFF')),
  position: Schema.NullOr(OpeningRangePositionSchema),
  openingHighMicros: Schema.NullOr(PositiveMicrosSchema),
  openingLowMicros: Schema.NullOr(PositiveMicrosSchema),
  availableOpeningMinutes: NonNegativeIntegerSchema,
  missingMinutes: Schema.Array(NonNegativeIntegerSchema),
})
export type OpeningRangeResult = typeof OpeningRangeResultSchema.Type

const OPENING_RANGE_MINUTES = 15
const MINUTE_MS = 60_000

/**
 * Experiment 2: causally classify the last close relative to the first 15 completed regular minutes.
 * Bars that are unfinalized, ingested after cutoff, or corrected after cutoff cannot enter the range.
 */
export const classifyOpeningRangePosition = (raw: unknown): Result.Result<OpeningRangeResult, SystemAssessmentError> =>
  Result.gen(function* () {
    const input = yield* Schema.decodeUnknownResult(
      OpeningRangeInputSchema,
      strictParseOptions,
    )(raw).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid opening-range input', cause })),
    )
    const openMs = Date.parse(input.sessionOpenAt)
    const cutoffMs = Date.parse(input.decisionCutoffAt)
    if (!Number.isSafeInteger(openMs) || !Number.isSafeInteger(cutoffMs) || cutoffMs < openMs) {
      return yield* Result.fail(
        new SystemAssessmentError({
          message: 'Opening-range decision cutoff must be a valid instant at or after session open',
        }),
      )
    }
    if (input.isEarlyEntry || cutoffMs < openMs + OPENING_RANGE_MINUTES * MINUTE_MS) {
      return {
        status: 'NOT_APPLICABLE_EARLY_ENTRY',
        position: null,
        openingHighMicros: null,
        openingLowMicros: null,
        availableOpeningMinutes: 0,
        missingMinutes: [],
      }
    }

    const admittedByMinute = new Map<number, { readonly bar: OpeningRangeBar; readonly digest: string }>()
    for (const bar of input.bars1m) {
      const eventMs = Date.parse(bar.eventAt)
      const offsetMs = eventMs - openMs
      if (offsetMs < 0 || offsetMs % MINUTE_MS !== 0) continue
      const minute = offsetMs / MINUTE_MS
      if (minute < 0 || minute >= OPENING_RANGE_MINUTES) continue
      const ingestedMs = Date.parse(bar.ingestedAt)
      const correctedMs = bar.correctedAt === undefined ? undefined : Date.parse(bar.correctedAt)
      if (!bar.final || ingestedMs > cutoffMs || (correctedMs !== undefined && correctedMs > cutoffMs)) continue

      const digest = yield* canonicalHashV1Result({
        eventAt: bar.eventAt,
        highMicros: bar.highMicros,
        lowMicros: bar.lowMicros,
      }).pipe(
        Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash opening-range bar', cause })),
      )
      const existing = admittedByMinute.get(minute)
      if (existing !== undefined) {
        if (existing.digest !== digest) {
          return yield* Result.fail(
            new SystemAssessmentError({
              message: `Conflicting duplicate opening-range bar for minute ${minute}`,
            }),
          )
        }
        continue
      }
      admittedByMinute.set(minute, { bar, digest })
    }

    const missingMinutes: number[] = []
    for (let minute = 0; minute < OPENING_RANGE_MINUTES; minute++) {
      if (!admittedByMinute.has(minute)) missingMinutes.push(minute)
    }
    if (missingMinutes.length > 0) {
      return {
        status: 'UNAVAILABLE',
        reason: 'OPENING_RANGE_INCOMPLETE_AT_CUTOFF',
        position: null,
        openingHighMicros: null,
        openingLowMicros: null,
        availableOpeningMinutes: OPENING_RANGE_MINUTES - missingMinutes.length,
        missingMinutes,
      }
    }

    let openingHigh: bigint | undefined
    let openingLow: bigint | undefined
    for (let minute = 0; minute < OPENING_RANGE_MINUTES; minute++) {
      const bar = admittedByMinute.get(minute)?.bar
      if (bar === undefined) continue
      const high = BigInt(bar.highMicros)
      const low = BigInt(bar.lowMicros)
      openingHigh = openingHigh === undefined || high > openingHigh ? high : openingHigh
      openingLow = openingLow === undefined || low < openingLow ? low : openingLow
    }
    if (openingHigh === undefined || openingLow === undefined) {
      return {
        status: 'UNAVAILABLE',
        reason: 'OPENING_RANGE_INCOMPLETE_AT_CUTOFF',
        position: null,
        openingHighMicros: null,
        openingLowMicros: null,
        availableOpeningMinutes: 0,
        missingMinutes: Array.from({ length: OPENING_RANGE_MINUTES }, (_, index) => index),
      }
    }

    const lastClose = BigInt(input.lastCloseMicros)
    const position: OpeningRangePosition =
      lastClose > openingHigh ? 'ABOVE' : lastClose < openingLow ? 'BELOW' : 'INSIDE'
    return {
      status: 'AVAILABLE',
      position,
      openingHighMicros: openingHigh.toString(),
      openingLowMicros: openingLow.toString(),
      availableOpeningMinutes: OPENING_RANGE_MINUTES,
      missingMinutes: [],
    }
  })

export const ExitConsultationStatusSchema = Schema.Literals([
  'USABLE_ADVICE',
  'REJECTED_MALFORMED_HTTP',
  'REJECTED_INVALID_RESPONSE',
  'TIMEOUT_OR_UNAVAILABLE',
])

export const ExitConsultationRecordSchema = Schema.Struct({
  consultationId: StrictNonEmptyStringSchema,
  status: ExitConsultationStatusSchema,
  replayedAsControl: Schema.optionalKey(Schema.Boolean),
  recommendedAction: Schema.NullOr(Schema.Literals(['HOLD', 'EXIT'])),
  accepted: Schema.Boolean,
  protectionTriggeredAt: Schema.NullOr(UtcInstantSchema),
  protectionActionAt: Schema.NullOr(UtcInstantSchema),
  lostValidDecision: Schema.Boolean,
})
export type ExitConsultationRecord = typeof ExitConsultationRecordSchema.Type

export const ExitEvaluationPositionSchema = Schema.Struct({
  positionId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: RollingSideSchema,
  quantityAtoms: PositiveMicrosSchema,
  entryPriceMicros: PositiveMicrosSchema,
  referenceExitPriceMicros: Schema.NullOr(PositiveMicrosSchema),
  managementExitPriceMicros: Schema.NullOr(PositiveMicrosSchema),
  referenceExitAt: Schema.NullOr(UtcInstantSchema),
  managementExitAt: Schema.NullOr(UtcInstantSchema),
  mandatoryExitMatched: Schema.Boolean,
  incrementalExitCostMicros: SignedMicrosSchema,
  divergentPricingGapAt: Schema.NullOr(UtcInstantSchema),
  consultations: Schema.Array(ExitConsultationRecordSchema),
})
export type ExitEvaluationPosition = typeof ExitEvaluationPositionSchema.Type

export const ExitEvaluationInputSchema = Schema.Struct({
  mandatoryExitsMatch: Schema.Boolean,
  positions: Schema.Array(ExitEvaluationPositionSchema),
})
export type ExitEvaluationInput = typeof ExitEvaluationInputSchema.Type

export interface ProtectionActionTimingSummary {
  readonly count: number
  readonly minMs: number | null
  readonly medianMs: number | null
  readonly p95Ms: number | null
  readonly maxMs: number | null
}

export interface ExitEvaluationReport {
  readonly status: 'COMPLETE' | 'INCOMPLETE_DIVERGENT_PRICING_GAP'
  readonly stoppedAtEvidenceGapAt: string | null
  readonly positionCount: number
  readonly usableAdviceCount: number
  readonly rejectedMalformedCount: number
  readonly acceptedExitCount: number
  readonly lostValidDecisionCount: number
  readonly timeToProtectionActionMs: ProtectionActionTimingSummary
  readonly givebackAvoidedMicros: string | null
  readonly gainsMissedByEarlyExitMicros: string | null
  readonly totalIncrementalExitCostMicros: string | null
  readonly netEarlyExitEffectMicros: string | null
}

const QUANTITY_ATOMS_PER_SHARE = 1_000_000_000n

const nearestRank = (sorted: readonly number[], numerator: number, denominator: number): number => {
  const rank = Math.ceil((sorted.length * numerator) / denominator)
  const index = Math.max(0, Math.min(sorted.length - 1, rank - 1))
  return sorted[index] ?? 0
}

const summarizeLatencies = (samples: readonly number[]): ProtectionActionTimingSummary => {
  if (samples.length === 0) return { count: 0, minMs: null, medianMs: null, p95Ms: null, maxMs: null }
  const sorted = [...samples].toSorted((a, b) => a - b)
  return {
    count: sorted.length,
    minMs: sorted[0] ?? 0,
    medianMs: nearestRank(sorted, 1, 2),
    p95Ms: nearestRank(sorted, 95, 100),
    maxMs: sorted.at(-1) ?? 0,
  }
}

/**
 * Experiment 3: evaluate exit-management advice separately from entry selection.
 * Rejects replaying malformed HTTP requests as controls and stops economic claims at pricing gaps.
 */
export const evaluateExitPolicyComparison = (
  raw: unknown,
  options?: { readonly asOf?: string; readonly sessionOpenAt?: string; readonly sessionCloseAt?: string },
): Result.Result<ExitEvaluationReport, SystemAssessmentError> =>
  Result.gen(function* () {
    const asOf = options?.asOf
    const sessionOpenAt = options?.sessionOpenAt
    const sessionCloseAt = options?.sessionCloseAt
    const checkTimestampBounds = (label: string, at: string | null) => {
      if (at === null) return Result.void
      if (asOf !== undefined && at > asOf) {
        return Result.fail(
          new SystemAssessmentError({
            message: `Future ${label} exceeds reporting cutoff: ${at} > ${asOf}`,
          }),
        )
      }
      if (sessionOpenAt !== undefined && at < sessionOpenAt) {
        return Result.fail(
          new SystemAssessmentError({
            message: `${label} precedes session open: ${at} < ${sessionOpenAt}`,
          }),
        )
      }
      if (sessionCloseAt !== undefined && at > sessionCloseAt) {
        return Result.fail(
          new SystemAssessmentError({
            message: `${label} exceeds session close: ${at} > ${sessionCloseAt}`,
          }),
        )
      }
      return Result.void
    }
    const input = yield* Schema.decodeUnknownResult(
      ExitEvaluationInputSchema,
      strictParseOptions,
    )(raw).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid exit evaluation input', cause })),
    )
    if (!input.mandatoryExitsMatch) {
      return yield* Result.fail(
        new SystemAssessmentError({
          message: 'Exit evaluation requires matching mandatory exits between management and reference policies',
        }),
      )
    }

    const seenPositions = new Map<string, string>()
    const seenConsultations = new Map<string, string>()
    let usableAdviceCount = 0
    let rejectedMalformedCount = 0
    let acceptedExitCount = 0
    let lostValidDecisionCount = 0
    const protectionLatencies: number[] = []
    let earliestGapAt: string | null = null
    let hasIncompletePricing = false
    let givebackAvoided = 0n
    let gainsMissed = 0n
    let totalIncrementalCost = 0n

    const recordGap = (at: string | null) => {
      hasIncompletePricing = true
      if (at !== null && (earliestGapAt === null || at < earliestGapAt)) {
        earliestGapAt = at
      }
    }

    for (const position of input.positions) {
      if (!position.mandatoryExitMatched) {
        return yield* Result.fail(
          new SystemAssessmentError({
            message: `Position ${position.positionId} violated mandatory exit parity`,
          }),
        )
      }
      yield* checkTimestampBounds(`referenceExitAt for position ${position.positionId}`, position.referenceExitAt)
      yield* checkTimestampBounds(`managementExitAt for position ${position.positionId}`, position.managementExitAt)
      yield* checkTimestampBounds(
        `divergentPricingGapAt for position ${position.positionId}`,
        position.divergentPricingGapAt,
      )
      const positionDigest = yield* canonicalHashV1Result(position).pipe(
        Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash exit position', cause })),
      )
      const existingPosition = seenPositions.get(position.positionId)
      if (existingPosition !== undefined) {
        if (existingPosition !== positionDigest) {
          return yield* Result.fail(
            new SystemAssessmentError({
              message: `Conflicting duplicate exit evaluation position ${position.positionId}`,
            }),
          )
        }
        continue
      }
      seenPositions.set(position.positionId, positionDigest)

      let hasAcceptedEarlyExit = false
      for (const consultation of position.consultations) {
        if (consultation.status === 'REJECTED_MALFORMED_HTTP' && consultation.replayedAsControl === true) {
          return yield* Result.fail(
            new SystemAssessmentError({
              message: `Malformed HTTP exit consultation ${consultation.consultationId} cannot be replayed as a control`,
            }),
          )
        }
        yield* checkTimestampBounds(
          `protectionTriggeredAt for consultation ${consultation.consultationId}`,
          consultation.protectionTriggeredAt,
        )
        yield* checkTimestampBounds(
          `protectionActionAt for consultation ${consultation.consultationId}`,
          consultation.protectionActionAt,
        )
        const consultationDigest = yield* canonicalHashV1Result(consultation).pipe(
          Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash exit consultation', cause })),
        )
        const existingConsultation = seenConsultations.get(consultation.consultationId)
        if (existingConsultation !== undefined) {
          if (existingConsultation !== consultationDigest) {
            return yield* Result.fail(
              new SystemAssessmentError({
                message: `Conflicting duplicate exit consultation ${consultation.consultationId}`,
              }),
            )
          }
          if (consultation.accepted && consultation.recommendedAction === 'EXIT') {
            hasAcceptedEarlyExit = true
          }
          continue
        }
        seenConsultations.set(consultation.consultationId, consultationDigest)

        if (consultation.status === 'USABLE_ADVICE') usableAdviceCount++
        if (consultation.status === 'REJECTED_MALFORMED_HTTP') rejectedMalformedCount++
        if (consultation.lostValidDecision) lostValidDecisionCount++
        if (consultation.accepted && consultation.recommendedAction === 'EXIT') {
          acceptedExitCount++
          hasAcceptedEarlyExit = true
        }
        if (consultation.protectionTriggeredAt !== null && consultation.protectionActionAt !== null) {
          const triggeredMs = Date.parse(consultation.protectionTriggeredAt)
          const actionMs = Date.parse(consultation.protectionActionAt)
          if (actionMs < triggeredMs) {
            return yield* Result.fail(
              new SystemAssessmentError({
                message: `Protection action precedes trigger for consultation ${consultation.consultationId}`,
              }),
            )
          }
          protectionLatencies.push(actionMs - triggeredMs)
        }
      }

      if (position.divergentPricingGapAt !== null) {
        recordGap(position.divergentPricingGapAt)
        continue
      }
      totalIncrementalCost += BigInt(position.incrementalExitCostMicros)
      if (
        position.referenceExitPriceMicros === null ||
        position.managementExitPriceMicros === null ||
        position.referenceExitAt === null ||
        position.managementExitAt === null
      ) {
        if (
          hasAcceptedEarlyExit ||
          position.referenceExitPriceMicros !== null ||
          position.managementExitPriceMicros !== null ||
          position.referenceExitAt !== null ||
          position.managementExitAt !== null
        ) {
          recordGap(position.managementExitAt ?? position.referenceExitAt)
        }
        continue
      }

      const qty = BigInt(position.quantityAtoms)
      const refPrice = BigInt(position.referenceExitPriceMicros)
      const mgmtPrice = BigInt(position.managementExitPriceMicros)
      const signedPriceDelta = position.side === 'LONG' ? mgmtPrice - refPrice : refPrice - mgmtPrice
      const pnlDelta = (qty * signedPriceDelta) / QUANTITY_ATOMS_PER_SHARE
      if (pnlDelta > 0n) givebackAvoided += pnlDelta
      else if (pnlDelta < 0n) gainsMissed += -pnlDelta
    }

    if (hasIncompletePricing) {
      return {
        status: 'INCOMPLETE_DIVERGENT_PRICING_GAP',
        stoppedAtEvidenceGapAt: earliestGapAt,
        positionCount: seenPositions.size,
        usableAdviceCount,
        rejectedMalformedCount,
        acceptedExitCount,
        lostValidDecisionCount,
        timeToProtectionActionMs: summarizeLatencies(protectionLatencies),
        givebackAvoidedMicros: null,
        gainsMissedByEarlyExitMicros: null,
        totalIncrementalExitCostMicros: null,
        netEarlyExitEffectMicros: null,
      }
    }

    return {
      status: 'COMPLETE',
      stoppedAtEvidenceGapAt: null,
      positionCount: seenPositions.size,
      usableAdviceCount,
      rejectedMalformedCount,
      acceptedExitCount,
      lostValidDecisionCount,
      timeToProtectionActionMs: summarizeLatencies(protectionLatencies),
      givebackAvoidedMicros: givebackAvoided.toString(),
      gainsMissedByEarlyExitMicros: gainsMissed.toString(),
      totalIncrementalExitCostMicros: totalIncrementalCost.toString(),
      netEarlyExitEffectMicros: (givebackAvoided - gainsMissed - totalIncrementalCost).toString(),
    }
  })
