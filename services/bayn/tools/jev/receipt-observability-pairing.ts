import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import {
  jevBehaviorHash,
  jevDocumentsByVersion,
  retainedMorningV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
} from '@/src/jev/protocol'
import {
  morningV59EquityPolicyHash,
  retainedRollingV59EquityPolicyHash,
  retainedVetoV59EquityPolicyHash,
  usesXenonVetoes,
  v59EquityPolicyHash,
} from '@/src/jev/protocol-schema'
import { XenonV59CandidateNumericalContextSchema } from '@/src/jev/v59-xenon-candidate-request'
import {
  evaluateV59XenonJevFilter,
  mapXenonTagToSemantics,
  V59_XENON_ORDER_TAGS,
  V59XenonJevRequestSchema,
  type V59ConvictionTier,
  type V59NoulBand,
  type V59RejectionReason,
  type XenonOrderTag,
} from '@/src/jev/v59-xenon-jev-questions'
import { strictParseOptions } from '@/src/schemas'
import { parseUtcMillis } from '@/src/time'

export type V59PolicyProfile =
  | 'MORNING_CONVICTION'
  | 'ROLLING_CONVICTION'
  | 'ROLLING_VETO_ONLY'
  | 'RECONCILED_BASKET_VETO_ONLY'
  | 'UNKNOWN_V59_POLICY'

export type V59AdmissionMode = 'VETO_ONLY' | 'CONVICTION'

export type ReceiptObservabilityRecordKind = 'EVALUATION_REQUEST' | 'CYCLE_WITHOUT_REQUEST'

export type InferenceUsability = 'USABLE' | 'MISSING_RECEIPT' | 'INFERENCE_UNAVAILABLE'

export type DecisionBindingStatus = 'BOUND' | 'UNBOUND_BATCH' | 'INVALID_DECISION_WINDOW'

export type JevApprovalStatus =
  | 'APPROVED'
  | 'VETOED'
  | 'MISSING_RECEIPT'
  | 'INFERENCE_UNAVAILABLE'
  | 'MISSING_DECISION'
  | 'DECISION_UNAVAILABLE'
  | 'UNBOUND_TO_DECISION'
  | 'OUTSIDE_VALIDITY_WINDOW'
  | 'EXCLUDED_PRE_INFERENCE'
  | 'DETERMINISTIC_NO_INFERENCE'
  | 'LEGACY_UNSCORED'

export type DecisionSelectionStatus =
  | 'SELECTED'
  | 'REJECTED_UNSUPPORTED'
  | 'REJECTED_NO_FUNDED'
  | 'DEFERRED_OR_UNSELECTED'
  | 'UNBOUND_BATCH'
  | 'INVALID_DECISION_WINDOW'
  | 'MISSING_DECISION'
  | 'DECISION_UNAVAILABLE'

export type ExecutionOutcome =
  | 'FILLED'
  | 'PARTIALLY_FILLED'
  | 'UNFILLED_CANCELED'
  | 'UNFILLED_EXPIRED'
  | 'UNFILLED_REJECTED'
  | 'UNFILLED_BLOCKED'
  | 'PENDING_OR_OPEN'
  | 'NO_INTENT'
  | 'EXECUTION_UNAVAILABLE'

export type PairingOutcome =
  | 'MISSING_DECISION'
  | 'MISSING_RECEIPT'
  | 'INFERENCE_UNAVAILABLE'
  | 'EXCLUDED_PRE_INFERENCE'
  | 'UNBOUND_SNAPSHOT'
  | 'INVALID_DECISION_WINDOW'
  | 'VETOED_JEV'
  | 'VETOED_BASKET_OR_POLICY'
  | 'REJECTED_UNFUNDED'
  | 'APPROVED_DEFERRED_OTHER_LEG'
  | 'APPROVED_NOT_PLANNED'
  | 'APPROVED_FILLED'
  | 'APPROVED_UNFILLED'
  | 'APPROVED_EXECUTION_UNAVAILABLE'
  | 'DETERMINISTIC_FILLED'
  | 'DETERMINISTIC_UNFILLED'
  | 'DETERMINISTIC_NOT_PLANNED'
  | 'DETERMINISTIC_EXECUTION_UNAVAILABLE'
  | 'PROPOSED_DECISION_UNAVAILABLE'

export interface CycleContextInput {
  readonly cycleId: string
  readonly sessionDate?: string | null | undefined
  readonly strategyProtocolHash?: string | null | undefined
  readonly state?: string | null | undefined
  readonly terminalReason?: string | null | undefined
  readonly decisionHash?: string | null | undefined
  readonly createdAt?: string | null | undefined
  readonly terminalAt?: string | null | undefined
}

export interface ResolutionContextInput {
  readonly status?: string | null | undefined
  readonly resolutionHash?: string | null | undefined
  readonly receiptHash?: string | null | undefined
  readonly abandonedAt?: string | null | undefined
}

export interface BatchContextInput {
  readonly batchId?: string | null | undefined
  readonly expiresAt?: string | null | undefined
  readonly completedAt?: string | null | undefined
  readonly resultHash?: string | null | undefined
  readonly candidateStatus?: string | null | undefined
  readonly candidateResolutionStatus?: string | null | undefined
  readonly candidateResolutionReceiptHash?: string | null | undefined
  readonly candidateReceiptHash?: string | null | undefined
}

export interface DecisionContextInput {
  readonly schemaVersion?: string | null | undefined
  readonly decisionHash?: string | null | undefined
  readonly strategyDecisionHash?: string | null | undefined
  readonly recordedAt?: string | null | undefined
  readonly observedAt?: string | null | undefined
  readonly decidedAt?: string | null | undefined
  readonly snapshotId?: string | null | undefined
  readonly authorityGenerationHash?: string | null | undefined
  readonly protocolSchemaVersion?: string | null | undefined
  readonly equityPolicyHash?: string | null | undefined
  readonly selectedSymbols?: readonly string[] | null | undefined
  readonly entryPlanRejections?: Readonly<Record<string, string>> | null | undefined
  readonly targetWeights?: Readonly<Record<string, number>> | null | undefined
  readonly exitPolicyPlans?: Readonly<Record<string, unknown>> | null | undefined
  readonly orderedIntentIds?: readonly string[] | null | undefined
  readonly batchRequestIds?: readonly string[] | null | undefined
  readonly targetPlanStatus?: string | null | undefined
  readonly targetPlanReason?: string | null | undefined
  readonly batchId?: string | null | undefined
  readonly batchExpiresAt?: string | null | undefined
  readonly batchCompletedAt?: string | null | undefined
  readonly batchResultHash?: string | null | undefined
}

export interface ExecutionContextInput {
  readonly entryIntentId?: string | null | undefined
  readonly entryIntentDecisionHash?: string | null | undefined
  readonly entryIntentSymbol?: string | null | undefined
  readonly entryIntentSide?: string | null | undefined
  readonly entryIntentState?: string | null | undefined
  readonly entryIntentTerminalOutcome?: string | null | undefined
  readonly entryIntentCreatedAt?: string | null | undefined
  readonly entryIntentUpdatedAt?: string | null | undefined
  readonly entryPlannedQuantityAtoms?: string | null | undefined
  readonly entryFillCount?: number | null | undefined
  readonly entryFilledQuantityAtoms?: string | null | undefined
  readonly entryFillNotionalQtyPriceSum?: string | null | undefined
  readonly entryFillVwapPriceAtoms?: string | null | undefined
  readonly firstFillAt?: string | null | undefined
  readonly lastFillAt?: string | null | undefined
}

export interface V59CandidateAttribution {
  readonly tag: XenonOrderTag | null
  readonly side: 'LONG' | 'SHORT' | null
  readonly sleeveFamily: string | null
  readonly basketRole: string | null
  readonly sessionWindow: string | null
  readonly sectorCluster: string | null
  readonly originatingMinute: number | null
  readonly signalMinute: number | null
  readonly isGraceContinuation: boolean | null
  readonly entryPriceMicros: string | null
  readonly stopPriceMicros: string | null
  readonly stopBps: number | null
  readonly rawSignalValue: number | null
  readonly atr10Bps: number | null
  readonly spreadBps: number | null
  readonly wideRecovered: boolean | null
  readonly hasOpeningHistory: boolean | null
  readonly openingHistoryBarCount: number | null
  readonly chartAssetKey: string | null
}

export interface V59FilterAttribution {
  readonly status: 'EVALUATED' | 'MISSING_RECEIPT' | 'INFERENCE_UNAVAILABLE' | 'INVALID_REQUEST' | 'INVALID_CANDIDATE'
  readonly admissionMode: V59AdmissionMode
  readonly admitted: boolean | null
  readonly rejectionReason: V59RejectionReason | null
  readonly tier: V59ConvictionTier | null
  readonly catalystBand: V59NoulBand | null
  readonly excursionBand: V59NoulBand | null
  readonly redFlagBand: V59NoulBand | null
  readonly maxRedFlagMicros: string | null
  readonly maxScoreLowerTailMicros: string | null
  readonly compositeQualityMicros: string | null
}

export interface PairedDecisionAndExecution {
  readonly cycleState: string | null
  readonly cycleTerminalReason: string | null
  readonly decisionSchemaVersion: string | null
  readonly decisionHash: string | null
  readonly strategyDecisionHash: string | null
  readonly decisionRecordedAt: string | null
  readonly decidedAt: string | null
  readonly decisionPresent: boolean | null
  readonly decisionSelected: boolean | null
  readonly decisionRejectionReason: string | null
  readonly decisionSelectionStatus: DecisionSelectionStatus
  readonly targetPlanStatus: string | null
  readonly targetPlanReason: string | null
  readonly proposalId: string | null
  readonly entryIntentId: string | null
  readonly entryIntentState: string | null
  readonly entryIntentTerminalOutcome: string | null
  readonly entryPlannedQuantityAtoms: string | null
  readonly entryFilledQuantityAtoms: string | null
  readonly entryFillCount: number | null
  readonly entryFillVwapPriceAtoms: string | null
  readonly firstFillAt: string | null
  readonly lastFillAt: string | null
  readonly executionOutcome: ExecutionOutcome
  readonly jevApprovalStatus: JevApprovalStatus
  readonly pairingOutcome: PairingOutcome
}

export interface JevReceiptObservabilityCoverage {
  readonly source: 'POSTGRES_REPEATABLE_READ' | 'FIXTURE' | 'ROWS_ONLY'
  readonly totalRows: number
  readonly requestRowCount: number
  readonly cycleWithoutRequestRowCount: number
  readonly totalCycles: number
  readonly cyclesWithDecision: number
  readonly cyclesWithMissingDecision: number
  readonly cyclesWithRequests: number
  readonly cyclesWithoutRequests: number
  readonly receiptsPresentCount: number
  readonly receiptsMissingCount: number
  readonly protocolVersionCounts: Readonly<Record<string, number>>
  readonly v59PolicyProfileCounts: Readonly<Record<string, number>>
  readonly pairingOutcomeCounts: Readonly<Record<string, number>>
  readonly decisionCoverageComplete: boolean
  readonly executionCoverageComplete: boolean
  readonly privateIdsRedacted: true
}

export interface CoverageRowInput {
  readonly recordKind: ReceiptObservabilityRecordKind
  readonly cycleId: string
  readonly protocolSchemaVersion: string | null
  readonly v59PolicyProfile: V59PolicyProfile | null
  readonly receiptHash: string | null
  readonly jevStatus: string | null
  readonly decisionPresent: boolean | null
  readonly executionOutcome: ExecutionOutcome
  readonly pairingOutcome: PairingOutcome
  readonly jevApprovalStatus: JevApprovalStatus
  readonly hasReceiptPayload: boolean
}

export const PRIVATE_ID_KEY_NAMES: ReadonlySet<string> = new Set([
  'accountId',
  'account_id',
  'clientOrderId',
  'client_order_id',
  'brokerOrderId',
  'broker_order_id',
  'fillId',
  'fill_id',
  'equityShortEligibility',
])

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const asNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

export const asFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export const asBigIntString = (value: unknown): string | null =>
  typeof value === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(value) ? value : null

const asOrderTag = (value: unknown): XenonOrderTag | null => {
  if (typeof value !== 'string') return null
  return (V59_XENON_ORDER_TAGS as readonly string[]).includes(value) ? (value as XenonOrderTag) : null
}

export const expectedOrderSideForCandidate = (side: 'LONG' | 'SHORT' | null | undefined): 'BUY' | 'SELL' | null =>
  side === 'LONG' ? 'BUY' : side === 'SHORT' ? 'SELL' : null

export const expectedOrderSideForTargetWeight = (weight: number | null | undefined): 'BUY' | 'SELL' | null =>
  weight === null || weight === undefined || !Number.isFinite(weight) || weight === 0
    ? null
    : weight > 0
      ? 'BUY'
      : 'SELL'

export const computeAccountBindingHash = (accountId: string): string | null => {
  if (accountId.length === 0) return null
  const hashed = canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId })
  return Result.isSuccess(hashed) ? hashed.success : null
}

export const sanitizeExportValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map((entry) => sanitizeExportValue(entry))
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (PRIVATE_ID_KEY_NAMES.has(key)) continue
      out[key] = sanitizeExportValue(entry)
    }
    return out
  }
  return value
}

export const sanitizeExportRecord = (value: unknown): Record<string, unknown> => {
  const sanitized = sanitizeExportValue(value)
  return isRecord(sanitized) ? sanitized : {}
}

export const computeNonNegativeLagMs = (startAt: string | null, endAt: string | null): number | null => {
  if (startAt === null || endAt === null) return null
  const startMs = parseUtcMillis(startAt)
  const endMs = parseUtcMillis(endAt)
  if (startMs === undefined || endMs === undefined) return null
  if (endMs < startMs) return null
  return endMs - startMs
}

export const classifyV59PolicyProfile = (
  protocolSchemaVersion: string | null,
  equityPolicyHash: string | null,
): V59PolicyProfile | null => {
  if (protocolSchemaVersion !== 'bayn.jev.protocol.v59') return null
  if (equityPolicyHash === morningV59EquityPolicyHash) return 'MORNING_CONVICTION'
  if (equityPolicyHash === retainedRollingV59EquityPolicyHash) return 'ROLLING_CONVICTION'
  if (equityPolicyHash === retainedVetoV59EquityPolicyHash) return 'ROLLING_VETO_ONLY'
  if (equityPolicyHash === v59EquityPolicyHash) return 'RECONCILED_BASKET_VETO_ONLY'
  return 'UNKNOWN_V59_POLICY'
}

export const resolveV59AdmissionMode = (
  protocolSchemaVersion: string | null,
  equityPolicyHash: string | null,
): V59AdmissionMode | null => {
  if (protocolSchemaVersion !== 'bayn.jev.protocol.v59') return null
  const identity =
    equityPolicyHash === null
      ? { schemaVersion: protocolSchemaVersion }
      : { schemaVersion: protocolSchemaVersion, equityPolicyHash }
  return usesXenonVetoes(identity) ? 'VETO_ONLY' : 'CONVICTION'
}

interface CanonicalProtocolEntry {
  readonly protocolSchemaVersion: string
  readonly equityPolicyHash: string | null
}

const protocolIdentityByStrategyHash = ((): ReadonlyMap<string, CanonicalProtocolEntry> => {
  const map = new Map<string, CanonicalProtocolEntry>()
  const documents = [
    ...Object.values(jevDocumentsByVersion),
    retainedMorningV59Document,
    retainedRollingV59Document,
    retainedVetoV59Document,
  ]
  for (const doc of documents) {
    const paramHash = canonicalHashV1Result(doc)
    if (Result.isFailure(paramHash)) continue
    const protocolHash = makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: paramHash.success,
      parameterSchemaVersion: doc.schemaVersion,
    })
    if (Result.isFailure(protocolHash)) continue
    const equityPolicyHash =
      'equityPolicyHash' in doc && typeof doc.equityPolicyHash === 'string' ? doc.equityPolicyHash : null
    map.set(protocolHash.success, { protocolSchemaVersion: doc.schemaVersion, equityPolicyHash })
  }
  return map
})()

export const resolveProtocolIdentity = (input: {
  readonly protocolSchemaVersion?: string | null | undefined
  readonly equityPolicyHash?: string | null | undefined
  readonly strategyProtocolHash?: string | null | undefined
}): {
  readonly protocolSchemaVersion: string | null
  readonly equityPolicyHash: string | null
  readonly v59PolicyProfile: V59PolicyProfile | null
  readonly v59AdmissionMode: V59AdmissionMode | null
} => {
  const lookup =
    input.strategyProtocolHash != null ? protocolIdentityByStrategyHash.get(input.strategyProtocolHash) : undefined
  const protocolSchemaVersion = asNonEmptyString(input.protocolSchemaVersion) ?? lookup?.protocolSchemaVersion ?? null
  const explicitEquityHash = asNonEmptyString(input.equityPolicyHash)
  const equityPolicyHash =
    explicitEquityHash ??
    (lookup !== undefined && lookup.protocolSchemaVersion === protocolSchemaVersion ? lookup.equityPolicyHash : null)
  return {
    protocolSchemaVersion,
    equityPolicyHash,
    v59PolicyProfile: classifyV59PolicyProfile(protocolSchemaVersion, equityPolicyHash),
    v59AdmissionMode: resolveV59AdmissionMode(protocolSchemaVersion, equityPolicyHash),
  }
}

const emptyCandidateAttribution: V59CandidateAttribution = {
  tag: null,
  side: null,
  sleeveFamily: null,
  basketRole: null,
  sessionWindow: null,
  sectorCluster: null,
  originatingMinute: null,
  signalMinute: null,
  isGraceContinuation: null,
  entryPriceMicros: null,
  stopPriceMicros: null,
  stopBps: null,
  rawSignalValue: null,
  atr10Bps: null,
  spreadBps: null,
  wideRecovered: null,
  hasOpeningHistory: null,
  openingHistoryBarCount: null,
  chartAssetKey: null,
}

const decodeXenonCandidate = Schema.decodeUnknownResult(XenonV59CandidateNumericalContextSchema, strictParseOptions)

export const extractV59CandidateAttribution = (
  requestPayload: Record<string, unknown>,
  jevRequest: Record<string, unknown> | null,
): V59CandidateAttribution => {
  const innerReq = isRecord(requestPayload['request']) ? requestPayload['request'] : null
  const numericalState = innerReq !== null && isRecord(innerReq['numericalState']) ? innerReq['numericalState'] : null
  const rawCandidate =
    numericalState !== null && isRecord(numericalState['xenonCandidate']) ? numericalState['xenonCandidate'] : null

  const jevState = jevRequest !== null && isRecord(jevRequest['state']) ? jevRequest['state'] : null
  const jevStateCandidate = jevState !== null && isRecord(jevState['candidate']) ? jevState['candidate'] : null
  const chartAssetKey = jevState !== null ? asNonEmptyString(jevState['chart']) : null

  if (rawCandidate === null && jevStateCandidate === null && chartAssetKey === null) return emptyCandidateAttribution

  const decoded = rawCandidate !== null ? decodeXenonCandidate(rawCandidate) : null
  const valid = decoded !== null && Result.isSuccess(decoded) ? decoded.success : null
  const featureInputs =
    rawCandidate !== null && isRecord(rawCandidate['featureInputs']) ? rawCandidate['featureInputs'] : null

  const tag: XenonOrderTag | null = valid?.tag ?? asOrderTag(rawCandidate?.['tag'] ?? featureInputs?.['tag'])
  const rawSide =
    valid?.side ??
    asNonEmptyString(rawCandidate?.['side'] ?? featureInputs?.['side'] ?? jevStateCandidate?.['direction'])
  const side: 'LONG' | 'SHORT' | null = rawSide === 'LONG' || rawSide === 'SHORT' ? rawSide : null

  const semanticsResult = tag !== null ? mapXenonTagToSemantics(tag) : null
  const semantics = semanticsResult !== null && Result.isSuccess(semanticsResult) ? semanticsResult.success : null

  const originatingMinute = valid?.originatingMinute ?? asFiniteNumber(rawCandidate?.['originatingMinute'])
  const signalMinute = valid?.signalMinute ?? asFiniteNumber(rawCandidate?.['signalMinute'])
  const isGraceContinuation =
    originatingMinute !== null && signalMinute !== null ? signalMinute > originatingMinute : null

  const rawOpeningHistory =
    valid?.openingHistory ??
    (Array.isArray(rawCandidate?.['openingHistory']) ? rawCandidate['openingHistory'] : undefined)

  return {
    tag,
    side,
    sleeveFamily:
      semantics?.sleeveFamily ??
      (jevStateCandidate !== null ? asNonEmptyString(jevStateCandidate['sleeveFamily']) : null),
    basketRole:
      semantics?.basketRole ?? (jevStateCandidate !== null ? asNonEmptyString(jevStateCandidate['basketRole']) : null),
    sessionWindow:
      semantics?.sessionWindow ??
      (jevStateCandidate !== null ? asNonEmptyString(jevStateCandidate['sessionWindow']) : null),
    sectorCluster: jevStateCandidate !== null ? asNonEmptyString(jevStateCandidate['sectorCluster']) : null,
    originatingMinute,
    signalMinute,
    isGraceContinuation,
    entryPriceMicros: valid?.entryPriceMicros ?? asBigIntString(rawCandidate?.['entryPriceMicros']),
    stopPriceMicros: valid?.stopPriceMicros ?? asBigIntString(rawCandidate?.['stopPriceMicros']),
    stopBps: valid?.stopBps ?? asFiniteNumber(rawCandidate?.['stopBps'] ?? featureInputs?.['stopBps']),
    rawSignalValue: valid?.featureInputs.rawSignalValue ?? asFiniteNumber(featureInputs?.['rawSignalValue']),
    atr10Bps: valid?.featureInputs.atr10Bps ?? asFiniteNumber(featureInputs?.['atr10Bps']),
    spreadBps: valid?.featureInputs.spreadBps ?? asFiniteNumber(featureInputs?.['spreadBps']),
    wideRecovered:
      valid?.featureInputs.wideRecovered ??
      (typeof featureInputs?.['wideRecovered'] === 'boolean' ? featureInputs['wideRecovered'] : null),
    hasOpeningHistory: rawCandidate === null ? null : rawOpeningHistory !== undefined,
    openingHistoryBarCount: rawOpeningHistory === undefined ? null : rawOpeningHistory.length,
    chartAssetKey,
  }
}

const isClockOrdered = (
  startAt: string | null | undefined,
  endAt: string | null | undefined,
  strict = false,
): boolean => {
  if (startAt == null || endAt == null) return true
  const startMs = parseUtcMillis(startAt)
  const endMs = parseUtcMillis(endAt)
  if (startMs === undefined || endMs === undefined) return false
  return strict ? startMs < endMs : startMs <= endMs
}

/** Enforces src/jev/evidence.ts, src/jev/resolution.ts, and src/jev/batch.ts usability rules. */
export const assessInferenceUsability = (input: {
  readonly requestId: string
  readonly observedAt: string | null
  readonly requestExpiresAt: string | null
  readonly hasReceiptPayload: boolean
  readonly receiptRequestId: string | null
  readonly receiptHash: string | null
  readonly receiptOutcomeStatus: string | null
  readonly dispositionStatus: string | null
  readonly jevStatus: string | null
  readonly receiptStartedAt: string | null
  readonly receiptCompletedAt: string | null
  readonly completionCompletedAt: string | null
  readonly handoffRecordedAt: string | null
  readonly jevStartedAt: string | null
  readonly jevCompletedAt: string | null
  readonly resolution: ResolutionContextInput | undefined
  readonly batch: BatchContextInput | undefined
}): InferenceUsability => {
  if (!input.hasReceiptPayload) return 'MISSING_RECEIPT'
  if (
    input.receiptOutcomeStatus !== 'COMPLETED' ||
    input.dispositionStatus !== 'READY' ||
    input.jevStatus !== 'RECEIVED'
  ) {
    return 'INFERENCE_UNAVAILABLE'
  }
  if (input.receiptRequestId !== null && input.requestId !== '' && input.receiptRequestId !== input.requestId) {
    return 'INFERENCE_UNAVAILABLE'
  }
  if (
    !isClockOrdered(input.observedAt, input.receiptStartedAt) ||
    !isClockOrdered(input.receiptStartedAt, input.receiptCompletedAt) ||
    !isClockOrdered(input.jevStartedAt, input.jevCompletedAt) ||
    !isClockOrdered(input.completionCompletedAt, input.receiptCompletedAt) ||
    !isClockOrdered(input.receiptStartedAt, input.handoffRecordedAt) ||
    !isClockOrdered(input.receiptCompletedAt, input.requestExpiresAt, true)
  ) {
    return 'INFERENCE_UNAVAILABLE'
  }
  if (input.resolution !== undefined) {
    if (input.resolution.status !== 'RECORDED') return 'INFERENCE_UNAVAILABLE'
    if (
      input.resolution.receiptHash != null &&
      input.receiptHash !== null &&
      input.resolution.receiptHash !== input.receiptHash
    ) {
      return 'INFERENCE_UNAVAILABLE'
    }
  }
  if (input.batch !== undefined) {
    if (input.batch.candidateStatus != null && input.batch.candidateStatus !== 'RESOLVED') {
      return 'INFERENCE_UNAVAILABLE'
    }
    if (input.batch.candidateResolutionStatus != null && input.batch.candidateResolutionStatus !== 'RECORDED') {
      return 'INFERENCE_UNAVAILABLE'
    }
    if (
      input.batch.candidateReceiptHash != null &&
      input.receiptHash !== null &&
      input.batch.candidateReceiptHash !== input.receiptHash
    ) {
      return 'INFERENCE_UNAVAILABLE'
    }
    if (
      input.batch.candidateResolutionReceiptHash != null &&
      input.receiptHash !== null &&
      input.batch.candidateResolutionReceiptHash !== input.receiptHash
    ) {
      return 'INFERENCE_UNAVAILABLE'
    }
    if (input.batch.completedAt != null) {
      if (
        !isClockOrdered(input.observedAt, input.batch.completedAt) ||
        !isClockOrdered(input.receiptCompletedAt, input.batch.completedAt) ||
        !isClockOrdered(input.batch.completedAt, input.batch.expiresAt, true)
      ) {
        return 'INFERENCE_UNAVAILABLE'
      }
    }
  }
  return 'USABLE'
}

/** Enforces src/jev/batch.ts subject, batch, and [completedAt, expiresAt) validity window rules. */
export const assessDecisionBinding = (input: {
  readonly requestId: string
  readonly snapshotId: string | null
  readonly authorityGenerationHash: string | null
  readonly observedAt: string | null
  readonly requestExpiresAt: string | null
  readonly receiptCompletedAt: string | null
  readonly jevCompletedAt: string | null
  readonly batch: BatchContextInput | undefined
  readonly decision: DecisionContextInput
}): DecisionBindingStatus => {
  const { batch, decision } = input
  if (decision.batchId != null || batch?.batchId != null) {
    if (decision.batchId == null || batch?.batchId == null || batch.batchId !== decision.batchId) {
      return 'UNBOUND_BATCH'
    }
  }
  if (
    decision.batchResultHash != null &&
    (batch?.resultHash == null || batch.resultHash !== decision.batchResultHash)
  ) {
    return 'UNBOUND_BATCH'
  }
  if (decision.snapshotId != null && (input.snapshotId === null || input.snapshotId !== decision.snapshotId)) {
    return 'UNBOUND_BATCH'
  }
  if (
    decision.authorityGenerationHash != null &&
    (input.authorityGenerationHash === null || input.authorityGenerationHash !== decision.authorityGenerationHash)
  ) {
    return 'UNBOUND_BATCH'
  }
  if (
    decision.observedAt != null &&
    input.observedAt !== null &&
    input.observedAt !== '' &&
    input.observedAt !== decision.observedAt
  ) {
    return 'UNBOUND_BATCH'
  }
  if (
    decision.batchRequestIds != null &&
    (input.requestId === '' || !decision.batchRequestIds.includes(input.requestId))
  ) {
    return 'UNBOUND_BATCH'
  }

  const decidedAtMs = decision.decidedAt != null ? parseUtcMillis(decision.decidedAt) : undefined
  if (decidedAtMs === undefined) return 'INVALID_DECISION_WINDOW'

  const effectiveBatchCompletedAt = batch?.completedAt ?? decision.batchCompletedAt ?? null
  if (batch?.batchId != null || decision.batchId != null) {
    if (effectiveBatchCompletedAt === null || parseUtcMillis(effectiveBatchCompletedAt) === undefined) {
      return 'INVALID_DECISION_WINDOW'
    }
  }

  if (
    !isClockOrdered(input.observedAt, decision.decidedAt) ||
    !isClockOrdered(input.receiptCompletedAt, decision.decidedAt) ||
    !isClockOrdered(input.jevCompletedAt, decision.decidedAt) ||
    !isClockOrdered(effectiveBatchCompletedAt, decision.decidedAt)
  ) {
    return 'INVALID_DECISION_WINDOW'
  }

  for (const expiresAt of [input.requestExpiresAt, batch?.expiresAt ?? null, decision.batchExpiresAt ?? null]) {
    if (expiresAt === null) continue
    const expiresAtMs = parseUtcMillis(expiresAt)
    if (expiresAtMs === undefined || decidedAtMs >= expiresAtMs) {
      return 'INVALID_DECISION_WINDOW'
    }
  }

  return 'BOUND'
}

const decodeV59JevRequest = Schema.decodeUnknownResult(V59XenonJevRequestSchema, strictParseOptions)

export const evaluateV59FilterAttribution = (input: {
  readonly admissionMode: V59AdmissionMode
  readonly symbol: string
  readonly candidate: V59CandidateAttribution
  readonly inferenceUsability: InferenceUsability
  readonly jevRequest: Record<string, unknown> | null
  readonly jevResponse: unknown
}): V59FilterAttribution => {
  const unavailable = (
    status: 'MISSING_RECEIPT' | 'INFERENCE_UNAVAILABLE' | 'INVALID_REQUEST' | 'INVALID_CANDIDATE',
    admitted: boolean | null,
    rejectionReason: V59RejectionReason | null,
  ): V59FilterAttribution => ({
    status,
    admissionMode: input.admissionMode,
    admitted,
    rejectionReason,
    tier: null,
    catalystBand: null,
    excursionBand: null,
    redFlagBand: null,
    maxRedFlagMicros: null,
    maxScoreLowerTailMicros: null,
    compositeQualityMicros: null,
  })

  if (input.inferenceUsability === 'MISSING_RECEIPT') return unavailable('MISSING_RECEIPT', null, null)
  if (input.inferenceUsability === 'INFERENCE_UNAVAILABLE') return unavailable('INFERENCE_UNAVAILABLE', null, null)
  if (input.candidate.tag === null || input.candidate.side === null || input.symbol.length === 0) {
    return unavailable('INVALID_CANDIDATE', false, 'FAIL_CLOSED_API_ERROR')
  }
  const decodedRequest = input.jevRequest !== null ? decodeV59JevRequest(input.jevRequest) : null
  if (decodedRequest === null || Result.isFailure(decodedRequest)) {
    return unavailable('INVALID_REQUEST', false, 'FAIL_CLOSED_API_ERROR')
  }
  const decision = evaluateV59XenonJevFilter({
    admission: input.admissionMode,
    request: decodedRequest.success,
    rawResponse: input.jevResponse,
    symbol: input.symbol,
    tag: input.candidate.tag,
    side: input.candidate.side,
  })
  return {
    status: 'EVALUATED',
    admissionMode: input.admissionMode,
    admitted: decision.admitted,
    rejectionReason: decision.rejectionReason,
    tier: decision.tier,
    catalystBand: decision.catalystBand,
    excursionBand: decision.excursionBand,
    redFlagBand: decision.redFlagBand,
    maxRedFlagMicros: decision.maxRedFlagMicros.toString(),
    maxScoreLowerTailMicros: decision.maxScoreLowerTailMicros.toString(),
    compositeQualityMicros: decision.compositeQualityMicros.toString(),
  }
}

const extractProposalIdForSymbol = (decision: DecisionContextInput | undefined, symbol: string): string | null => {
  if (decision?.exitPolicyPlans === undefined || decision.exitPolicyPlans === null || symbol.length === 0) return null
  const plan = decision.exitPolicyPlans[symbol]
  if (!isRecord(plan)) return null
  const levels = isRecord(plan['levels']) ? plan['levels'] : null
  return levels !== null ? asNonEmptyString(levels['proposalId']) : null
}

const computeFillVwapPriceAtoms = (
  filledQtyAtoms: string | null,
  notionalQtyPriceSum: string | null,
  precomputedVwap: string | null,
): string | null => {
  if (precomputedVwap !== null && asBigIntString(precomputedVwap) !== null) return precomputedVwap
  if (filledQtyAtoms === null || notionalQtyPriceSum === null) return null
  if (asBigIntString(filledQtyAtoms) === null || asBigIntString(notionalQtyPriceSum) === null) return null
  const qty = BigInt(filledQtyAtoms)
  const sum = BigInt(notionalQtyPriceSum)
  if (qty <= 0n || sum < 0n) return null
  return (sum / qty).toString()
}

const emptyExecutionFields = (executionOutcome: ExecutionOutcome) => ({
  entryIntentId: null as string | null,
  entryIntentState: null as string | null,
  entryIntentTerminalOutcome: null as string | null,
  entryPlannedQuantityAtoms: null as string | null,
  entryFilledQuantityAtoms: null as string | null,
  entryFillCount: null as number | null,
  entryFillVwapPriceAtoms: null as string | null,
  firstFillAt: null as string | null,
  lastFillAt: null as string | null,
  executionOutcome,
})

const classifyExecutionOutcome = (exec: ExecutionContextInput | undefined) => {
  if (exec === undefined) return emptyExecutionFields('EXECUTION_UNAVAILABLE')
  const entryIntentId = exec.entryIntentId ?? null
  if (entryIntentId === null) return emptyExecutionFields('NO_INTENT')

  const entryPlannedQuantityAtoms = exec.entryPlannedQuantityAtoms ?? null
  const entryFilledQuantityAtoms = exec.entryFilledQuantityAtoms ?? null
  const entryFillCount = exec.entryFillCount ?? null
  const plannedQty =
    entryPlannedQuantityAtoms !== null && asBigIntString(entryPlannedQuantityAtoms) !== null
      ? BigInt(entryPlannedQuantityAtoms)
      : 0n
  const filledQty =
    entryFilledQuantityAtoms !== null && asBigIntString(entryFilledQuantityAtoms) !== null
      ? BigInt(entryFilledQuantityAtoms)
      : 0n
  const outcome = exec.entryIntentTerminalOutcome ?? null

  let executionOutcome: ExecutionOutcome
  if (filledQty > 0n || (entryFillCount !== null && entryFillCount > 0)) {
    executionOutcome = plannedQty > 0n && filledQty < plannedQty && outcome !== 'FILLED' ? 'PARTIALLY_FILLED' : 'FILLED'
  } else if (outcome === 'CANCELED') {
    executionOutcome = 'UNFILLED_CANCELED'
  } else if (outcome === 'EXPIRED') {
    executionOutcome = 'UNFILLED_EXPIRED'
  } else if (outcome === 'REJECTED') {
    executionOutcome = 'UNFILLED_REJECTED'
  } else if (outcome === 'BLOCKED') {
    executionOutcome = 'UNFILLED_BLOCKED'
  } else {
    executionOutcome = 'PENDING_OR_OPEN'
  }

  return {
    entryIntentId,
    entryIntentState: exec.entryIntentState ?? null,
    entryIntentTerminalOutcome: outcome,
    entryPlannedQuantityAtoms,
    entryFilledQuantityAtoms,
    entryFillCount,
    entryFillVwapPriceAtoms: computeFillVwapPriceAtoms(
      entryFilledQuantityAtoms,
      exec.entryFillNotionalQtyPriceSum ?? null,
      exec.entryFillVwapPriceAtoms ?? null,
    ),
    firstFillAt: exec.firstFillAt ?? null,
    lastFillAt: exec.lastFillAt ?? null,
    executionOutcome,
  }
}

const isValidEntryExecution = (input: {
  readonly exec: ExecutionContextInput
  readonly symbol: string
  readonly strategyDecisionHash: string | null
  readonly expectedEntrySide: 'BUY' | 'SELL' | null
  readonly orderedIntentIds: readonly string[] | null | undefined
}): boolean => {
  const { exec } = input
  if (exec.entryIntentId == null) return true
  if (input.strategyDecisionHash === null || exec.entryIntentDecisionHash !== input.strategyDecisionHash) return false
  if (exec.entryIntentSymbol != null && exec.entryIntentSymbol !== input.symbol) return false
  if (input.expectedEntrySide !== null && exec.entryIntentSide !== input.expectedEntrySide) return false
  if (input.orderedIntentIds != null && !input.orderedIntentIds.includes(exec.entryIntentId)) return false
  return true
}

const pairSelectedOutcome = (
  executionOutcome: ExecutionOutcome,
  prefix: 'APPROVED' | 'DETERMINISTIC',
): PairingOutcome => {
  if (executionOutcome === 'FILLED' || executionOutcome === 'PARTIALLY_FILLED') return `${prefix}_FILLED`
  if (
    executionOutcome === 'UNFILLED_CANCELED' ||
    executionOutcome === 'UNFILLED_EXPIRED' ||
    executionOutcome === 'UNFILLED_REJECTED' ||
    executionOutcome === 'UNFILLED_BLOCKED' ||
    executionOutcome === 'PENDING_OR_OPEN'
  ) {
    return `${prefix}_UNFILLED`
  }
  if (executionOutcome === 'NO_INTENT') return `${prefix}_NOT_PLANNED`
  return `${prefix}_EXECUTION_UNAVAILABLE`
}

export const derivePairedDecisionAndExecution = (input: {
  readonly requestId?: string | null | undefined
  readonly snapshotId?: string | null | undefined
  readonly authorityGenerationHash?: string | null | undefined
  readonly observedAt?: string | null | undefined
  readonly requestExpiresAt?: string | null | undefined
  readonly receiptCompletedAt?: string | null | undefined
  readonly jevCompletedAt?: string | null | undefined
  readonly symbol: string
  readonly recordKind: ReceiptObservabilityRecordKind
  readonly inferenceUsability: InferenceUsability
  readonly v59CandidateSide?: 'LONG' | 'SHORT' | null | undefined
  readonly v59Filter: V59FilterAttribution | null
  readonly batch?: BatchContextInput | undefined
  readonly cycle: CycleContextInput | undefined
  readonly decision: DecisionContextInput | undefined
  readonly execution: ExecutionContextInput | undefined
}): PairedDecisionAndExecution => {
  const cycleState = input.cycle?.state ?? null
  const cycleTerminalReason = input.cycle?.terminalReason ?? null
  const cycleDecisionHash = input.cycle?.decisionHash ?? null
  const baseDecisionHash = input.decision?.decisionHash ?? cycleDecisionHash
  const baseStrategyDecisionHash = input.decision?.strategyDecisionHash ?? null
  const decisionPresent: boolean | null =
    input.decision !== undefined
      ? baseDecisionHash !== null && baseStrategyDecisionHash !== null
      : input.cycle !== undefined
        ? cycleDecisionHash !== null
        : null

  const candidateOrderSide = expectedOrderSideForCandidate(input.v59CandidateSide)
  const targetWeight =
    input.symbol.length > 0 && input.decision?.targetWeights != null
      ? input.decision.targetWeights[input.symbol]
      : undefined
  const targetWeightOrderSide = expectedOrderSideForTargetWeight(targetWeight)
  const sideMismatch =
    candidateOrderSide !== null && targetWeightOrderSide !== null && candidateOrderSide !== targetWeightOrderSide
  const expectedEntrySide = candidateOrderSide ?? targetWeightOrderSide

  // Base inference approval status before decision/window checks.
  const baseInferenceStatus = ((): JevApprovalStatus => {
    if (input.recordKind === 'CYCLE_WITHOUT_REQUEST') return 'EXCLUDED_PRE_INFERENCE'
    if (input.inferenceUsability === 'MISSING_RECEIPT') return 'MISSING_RECEIPT'
    if (input.inferenceUsability === 'INFERENCE_UNAVAILABLE') return 'INFERENCE_UNAVAILABLE'
    if (input.v59Filter !== null) return input.v59Filter.admitted === true ? 'APPROVED' : 'VETOED'
    return 'LEGACY_UNSCORED'
  })()

  // Handle CYCLE_WITHOUT_REQUEST separately (including v58 deterministic selections).
  if (input.recordKind === 'CYCLE_WITHOUT_REQUEST') {
    const selectedSymbols = input.decision?.selectedSymbols ?? null
    const isDeterministicSelection =
      decisionPresent === true &&
      input.symbol.length > 0 &&
      selectedSymbols !== null &&
      selectedSymbols.includes(input.symbol)

    if (isDeterministicSelection) {
      const execValid =
        input.execution !== undefined &&
        isValidEntryExecution({
          exec: input.execution,
          symbol: input.symbol,
          strategyDecisionHash: baseStrategyDecisionHash,
          expectedEntrySide,
          orderedIntentIds: input.decision?.orderedIntentIds,
        })
      const execFields = classifyExecutionOutcome(execValid ? input.execution : undefined)
      return {
        cycleState,
        cycleTerminalReason,
        decisionSchemaVersion: input.decision?.schemaVersion ?? null,
        decisionHash: baseDecisionHash,
        strategyDecisionHash: baseStrategyDecisionHash,
        decisionRecordedAt: input.decision?.recordedAt ?? null,
        decidedAt: input.decision?.decidedAt ?? null,
        decisionPresent,
        decisionSelected: true,
        decisionRejectionReason: null,
        decisionSelectionStatus: 'SELECTED',
        targetPlanStatus: input.decision?.targetPlanStatus ?? null,
        targetPlanReason: input.decision?.targetPlanReason ?? null,
        proposalId: extractProposalIdForSymbol(input.decision, input.symbol),
        ...execFields,
        jevApprovalStatus: 'DETERMINISTIC_NO_INFERENCE',
        pairingOutcome: pairSelectedOutcome(execFields.executionOutcome, 'DETERMINISTIC'),
      }
    }

    const jevApprovalStatus: JevApprovalStatus =
      decisionPresent === false
        ? 'MISSING_DECISION'
        : decisionPresent === null
          ? 'DECISION_UNAVAILABLE'
          : 'EXCLUDED_PRE_INFERENCE'
    const pairingOutcome: PairingOutcome =
      decisionPresent === false
        ? 'MISSING_DECISION'
        : decisionPresent === null
          ? 'PROPOSED_DECISION_UNAVAILABLE'
          : 'EXCLUDED_PRE_INFERENCE'
    return {
      cycleState,
      cycleTerminalReason,
      decisionSchemaVersion: input.decision?.schemaVersion ?? null,
      decisionHash: baseDecisionHash,
      strategyDecisionHash: baseStrategyDecisionHash,
      decisionRecordedAt: input.decision?.recordedAt ?? null,
      decidedAt: input.decision?.decidedAt ?? null,
      decisionPresent,
      decisionSelected: decisionPresent === true ? false : null,
      decisionRejectionReason: null,
      decisionSelectionStatus:
        decisionPresent === false
          ? 'MISSING_DECISION'
          : decisionPresent === null
            ? 'DECISION_UNAVAILABLE'
            : 'DEFERRED_OR_UNSELECTED',
      targetPlanStatus: input.decision?.targetPlanStatus ?? null,
      targetPlanReason: input.decision?.targetPlanReason ?? null,
      proposalId: null,
      ...emptyExecutionFields(input.execution === undefined ? 'EXECUTION_UNAVAILABLE' : 'NO_INTENT'),
      jevApprovalStatus,
      pairingOutcome,
    }
  }

  // EVALUATION_REQUEST path: enforce binding & validity window when decision is present.
  const binding: DecisionBindingStatus | null =
    decisionPresent === true && input.decision !== undefined
      ? assessDecisionBinding({
          requestId: input.requestId ?? '',
          snapshotId: input.snapshotId ?? null,
          authorityGenerationHash: input.authorityGenerationHash ?? null,
          observedAt: input.observedAt ?? null,
          requestExpiresAt: input.requestExpiresAt ?? null,
          receiptCompletedAt: input.receiptCompletedAt ?? null,
          jevCompletedAt: input.jevCompletedAt ?? null,
          batch: input.batch,
          decision: input.decision,
        })
      : null

  if (binding === 'UNBOUND_BATCH') {
    const jevApprovalStatus: JevApprovalStatus =
      baseInferenceStatus === 'APPROVED' ? 'UNBOUND_TO_DECISION' : baseInferenceStatus
    const pairingOutcome: PairingOutcome =
      baseInferenceStatus === 'MISSING_RECEIPT' || baseInferenceStatus === 'INFERENCE_UNAVAILABLE'
        ? baseInferenceStatus
        : baseInferenceStatus === 'VETOED'
          ? 'VETOED_JEV'
          : 'UNBOUND_SNAPSHOT'
    return {
      cycleState,
      cycleTerminalReason,
      decisionSchemaVersion: null,
      decisionHash: null,
      strategyDecisionHash: null,
      decisionRecordedAt: null,
      decidedAt: null,
      decisionPresent,
      decisionSelected: false,
      decisionRejectionReason: null,
      decisionSelectionStatus: 'UNBOUND_BATCH',
      targetPlanStatus: null,
      targetPlanReason: null,
      proposalId: null,
      ...emptyExecutionFields(
        baseInferenceStatus === 'INFERENCE_UNAVAILABLE' || baseInferenceStatus === 'MISSING_RECEIPT'
          ? 'EXECUTION_UNAVAILABLE'
          : 'NO_INTENT',
      ),
      jevApprovalStatus,
      pairingOutcome,
    }
  }

  if (binding === 'INVALID_DECISION_WINDOW') {
    const jevApprovalStatus: JevApprovalStatus =
      baseInferenceStatus === 'APPROVED' ? 'OUTSIDE_VALIDITY_WINDOW' : baseInferenceStatus
    const pairingOutcome: PairingOutcome =
      baseInferenceStatus === 'MISSING_RECEIPT' || baseInferenceStatus === 'INFERENCE_UNAVAILABLE'
        ? baseInferenceStatus
        : baseInferenceStatus === 'VETOED'
          ? 'VETOED_JEV'
          : 'INVALID_DECISION_WINDOW'
    return {
      cycleState,
      cycleTerminalReason,
      decisionSchemaVersion: input.decision?.schemaVersion ?? null,
      decisionHash: baseDecisionHash,
      strategyDecisionHash: baseStrategyDecisionHash,
      decisionRecordedAt: input.decision?.recordedAt ?? null,
      decidedAt: input.decision?.decidedAt ?? null,
      decisionPresent,
      decisionSelected: false,
      decisionRejectionReason: null,
      decisionSelectionStatus: 'INVALID_DECISION_WINDOW',
      targetPlanStatus: input.decision?.targetPlanStatus ?? null,
      targetPlanReason: input.decision?.targetPlanReason ?? null,
      proposalId: null,
      ...emptyExecutionFields('EXECUTION_UNAVAILABLE'),
      jevApprovalStatus,
      pairingOutcome,
    }
  }

  const selectedSymbols = input.decision?.selectedSymbols ?? null
  const rejections = input.decision?.entryPlanRejections ?? null
  const decisionSelected: boolean | null =
    decisionPresent === true && selectedSymbols !== null
      ? !sideMismatch && selectedSymbols.includes(input.symbol)
      : null
  const rawRejectionReason =
    decisionPresent === true && rejections !== null && Object.hasOwn(rejections, input.symbol)
      ? asNonEmptyString(rejections[input.symbol])
      : null
  // Live retainedVetoV59 edge case (2026-12-23): selectedSymbols takes precedence over provisional rejections.
  const decisionRejectionReason: string | null = decisionSelected === true ? null : rawRejectionReason

  let decisionSelectionStatus: DecisionSelectionStatus
  if (decisionPresent === false) {
    decisionSelectionStatus = 'MISSING_DECISION'
  } else if (decisionPresent === null || decisionSelected === null) {
    decisionSelectionStatus = 'DECISION_UNAVAILABLE'
  } else if (decisionSelected === true) {
    decisionSelectionStatus = 'SELECTED'
  } else if (decisionRejectionReason === 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS') {
    decisionSelectionStatus = 'REJECTED_UNSUPPORTED'
  } else if (decisionRejectionReason === 'NO_FUNDED_CANDIDATES') {
    decisionSelectionStatus = 'REJECTED_NO_FUNDED'
  } else {
    decisionSelectionStatus = 'DEFERRED_OR_UNSELECTED'
  }

  // Only attach execution when inference is usable and this exact candidate was selected by the bound decision.
  const canAttachExecution =
    decisionSelected === true && (baseInferenceStatus === 'APPROVED' || baseInferenceStatus === 'LEGACY_UNSCORED')
  let execFields: ReturnType<typeof classifyExecutionOutcome>
  if (!canAttachExecution) {
    execFields = emptyExecutionFields(
      decisionPresent === false ||
        input.execution === undefined ||
        baseInferenceStatus === 'INFERENCE_UNAVAILABLE' ||
        baseInferenceStatus === 'MISSING_RECEIPT'
        ? 'EXECUTION_UNAVAILABLE'
        : 'NO_INTENT',
    )
  } else {
    const execValid =
      input.execution !== undefined &&
      isValidEntryExecution({
        exec: input.execution,
        symbol: input.symbol,
        strategyDecisionHash: baseStrategyDecisionHash,
        expectedEntrySide,
        orderedIntentIds: input.decision?.orderedIntentIds,
      })
    execFields = classifyExecutionOutcome(execValid ? input.execution : undefined)
  }

  // Never emit APPROVED when the decision is missing or unavailable.
  const jevApprovalStatus: JevApprovalStatus =
    baseInferenceStatus === 'APPROVED' && decisionPresent === false
      ? 'MISSING_DECISION'
      : baseInferenceStatus === 'APPROVED' && decisionPresent === null
        ? 'DECISION_UNAVAILABLE'
        : baseInferenceStatus

  let pairingOutcome: PairingOutcome
  if (jevApprovalStatus === 'MISSING_RECEIPT') {
    pairingOutcome = 'MISSING_RECEIPT'
  } else if (jevApprovalStatus === 'INFERENCE_UNAVAILABLE') {
    pairingOutcome = 'INFERENCE_UNAVAILABLE'
  } else if (jevApprovalStatus === 'VETOED') {
    pairingOutcome = 'VETOED_JEV'
  } else if (decisionSelectionStatus === 'MISSING_DECISION') {
    pairingOutcome = 'MISSING_DECISION'
  } else if (decisionSelectionStatus === 'REJECTED_UNSUPPORTED') {
    pairingOutcome = 'VETOED_BASKET_OR_POLICY'
  } else if (decisionSelectionStatus === 'REJECTED_NO_FUNDED') {
    pairingOutcome = 'REJECTED_UNFUNDED'
  } else if (decisionSelectionStatus === 'DEFERRED_OR_UNSELECTED') {
    pairingOutcome = jevApprovalStatus === 'APPROVED' ? 'APPROVED_DEFERRED_OTHER_LEG' : 'PROPOSED_DECISION_UNAVAILABLE'
  } else if (decisionSelectionStatus === 'DECISION_UNAVAILABLE') {
    pairingOutcome = 'PROPOSED_DECISION_UNAVAILABLE'
  } else {
    pairingOutcome = pairSelectedOutcome(execFields.executionOutcome, 'APPROVED')
  }

  return {
    cycleState,
    cycleTerminalReason,
    decisionSchemaVersion: input.decision?.schemaVersion ?? null,
    decisionHash: baseDecisionHash,
    strategyDecisionHash: baseStrategyDecisionHash,
    decisionRecordedAt: input.decision?.recordedAt ?? null,
    decidedAt: input.decision?.decidedAt ?? null,
    decisionPresent,
    decisionSelected,
    decisionRejectionReason,
    decisionSelectionStatus,
    targetPlanStatus: input.decision?.targetPlanStatus ?? null,
    targetPlanReason: input.decision?.targetPlanReason ?? null,
    proposalId: decisionSelected === true ? extractProposalIdForSymbol(input.decision, input.symbol) : null,
    ...execFields,
    jevApprovalStatus,
    pairingOutcome,
  }
}

const sortedCountMap = (counts: Map<string, number>): Readonly<Record<string, number>> => {
  const out: Record<string, number> = {}
  for (const key of [...counts.keys()].sort()) {
    out[key] = counts.get(key) ?? 0
  }
  return out
}

const increment = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

export const summarizeJevReceiptObservabilityCoverage = (
  source: JevReceiptObservabilityCoverage['source'],
  rows: readonly CoverageRowInput[],
): JevReceiptObservabilityCoverage => {
  const protocolVersionCounts = new Map<string, number>()
  const v59PolicyProfileCounts = new Map<string, number>()
  const pairingOutcomeCounts = new Map<string, number>()
  const allCycles = new Set<string>()
  const cyclesWithRequests = new Set<string>()
  const cyclesWithoutRequests = new Set<string>()
  const cyclesWithDecision = new Set<string>()
  const cyclesWithMissingDecision = new Set<string>()
  let requestRowCount = 0
  let cycleWithoutRequestRowCount = 0
  let receiptsPresentCount = 0
  let receiptsMissingCount = 0
  let unknownDecisionCount = 0
  let unknownExecutionForSelectedCount = 0

  for (const row of rows) {
    if (row.cycleId.length > 0) allCycles.add(row.cycleId)
    if (row.recordKind === 'EVALUATION_REQUEST') {
      requestRowCount += 1
      if (row.cycleId.length > 0) cyclesWithRequests.add(row.cycleId)
      if (row.hasReceiptPayload) receiptsPresentCount += 1
      else receiptsMissingCount += 1
    } else {
      cycleWithoutRequestRowCount += 1
      if (row.cycleId.length > 0) cyclesWithoutRequests.add(row.cycleId)
    }

    increment(protocolVersionCounts, row.protocolSchemaVersion ?? 'UNKNOWN')
    if (row.v59PolicyProfile !== null) increment(v59PolicyProfileCounts, row.v59PolicyProfile)
    increment(pairingOutcomeCounts, row.pairingOutcome)

    if (row.cycleId.length > 0) {
      if (row.decisionPresent === true) cyclesWithDecision.add(row.cycleId)
      else if (row.decisionPresent === false) cyclesWithMissingDecision.add(row.cycleId)
    }
    if (row.decisionPresent === null) unknownDecisionCount += 1
    if (
      row.pairingOutcome === 'APPROVED_EXECUTION_UNAVAILABLE' ||
      row.pairingOutcome === 'DETERMINISTIC_EXECUTION_UNAVAILABLE'
    ) {
      unknownExecutionForSelectedCount += 1
    }
  }

  for (const cycleId of cyclesWithRequests) cyclesWithoutRequests.delete(cycleId)
  for (const cycleId of cyclesWithDecision) cyclesWithMissingDecision.delete(cycleId)

  return {
    source,
    totalRows: rows.length,
    requestRowCount,
    cycleWithoutRequestRowCount,
    totalCycles: allCycles.size,
    cyclesWithDecision: cyclesWithDecision.size,
    cyclesWithMissingDecision: cyclesWithMissingDecision.size,
    cyclesWithRequests: cyclesWithRequests.size,
    cyclesWithoutRequests: cyclesWithoutRequests.size,
    receiptsPresentCount,
    receiptsMissingCount,
    protocolVersionCounts: sortedCountMap(protocolVersionCounts),
    v59PolicyProfileCounts: sortedCountMap(v59PolicyProfileCounts),
    pairingOutcomeCounts: sortedCountMap(pairingOutcomeCounts),
    decisionCoverageComplete: unknownDecisionCount === 0,
    executionCoverageComplete: unknownExecutionForSelectedCount === 0,
    privateIdsRedacted: true,
  }
}
