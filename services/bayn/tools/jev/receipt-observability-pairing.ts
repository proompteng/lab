import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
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

export type JevApprovalStatus =
  | 'APPROVED'
  | 'VETOED'
  | 'MISSING_RECEIPT'
  | 'INFERENCE_UNAVAILABLE'
  | 'EXCLUDED_PRE_INFERENCE'
  | 'LEGACY_UNSCORED'

export type DecisionSelectionStatus =
  | 'SELECTED'
  | 'REJECTED_UNSUPPORTED'
  | 'REJECTED_NO_FUNDED'
  | 'DEFERRED_OR_UNSELECTED'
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
  | 'VETOED_JEV'
  | 'VETOED_BASKET_OR_POLICY'
  | 'REJECTED_UNFUNDED'
  | 'APPROVED_DEFERRED_OTHER_LEG'
  | 'APPROVED_NOT_PLANNED'
  | 'APPROVED_FILLED'
  | 'APPROVED_UNFILLED'
  | 'APPROVED_EXECUTION_UNAVAILABLE'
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
}

export interface DecisionContextInput {
  readonly schemaVersion?: string | null | undefined
  readonly decisionHash?: string | null | undefined
  readonly strategyDecisionHash?: string | null | undefined
  readonly recordedAt?: string | null | undefined
  readonly observedAt?: string | null | undefined
  readonly decidedAt?: string | null | undefined
  readonly selectedSymbols?: readonly string[] | null | undefined
  readonly entryPlanRejections?: Readonly<Record<string, string>> | null | undefined
  readonly targetWeights?: Readonly<Record<string, number>> | null | undefined
  readonly exitPolicyPlans?: Readonly<Record<string, unknown>> | null | undefined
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const asFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const asBigIntString = (value: unknown): string | null =>
  typeof value === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(value) ? value : null

const asOrderTag = (value: unknown): XenonOrderTag | null => {
  if (typeof value !== 'string') return null
  return (V59_XENON_ORDER_TAGS as readonly string[]).includes(value) ? (value as XenonOrderTag) : null
}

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
  const featureInputs =
    rawCandidate !== null && isRecord(rawCandidate['featureInputs']) ? rawCandidate['featureInputs'] : null

  const tag: XenonOrderTag | null =
    decoded !== null && Result.isSuccess(decoded)
      ? decoded.success.tag
      : asOrderTag(rawCandidate?.['tag'] ?? featureInputs?.['tag'])
  const rawSide =
    decoded !== null && Result.isSuccess(decoded)
      ? decoded.success.side
      : asNonEmptyString(rawCandidate?.['side'] ?? featureInputs?.['side'] ?? jevStateCandidate?.['direction'])
  const side: 'LONG' | 'SHORT' | null = rawSide === 'LONG' || rawSide === 'SHORT' ? rawSide : null

  const semanticsResult = tag !== null ? mapXenonTagToSemantics(tag) : null
  const semantics = semanticsResult !== null && Result.isSuccess(semanticsResult) ? semanticsResult.success : null

  const originatingMinute =
    decoded !== null && Result.isSuccess(decoded)
      ? decoded.success.originatingMinute
      : asFiniteNumber(rawCandidate?.['originatingMinute'])
  const signalMinute =
    decoded !== null && Result.isSuccess(decoded)
      ? decoded.success.signalMinute
      : asFiniteNumber(rawCandidate?.['signalMinute'])
  const isGraceContinuation =
    originatingMinute !== null && signalMinute !== null ? signalMinute > originatingMinute : null

  const rawOpeningHistory =
    decoded !== null && Result.isSuccess(decoded)
      ? decoded.success.openingHistory
      : Array.isArray(rawCandidate?.['openingHistory'])
        ? rawCandidate['openingHistory']
        : undefined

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
    entryPriceMicros:
      decoded !== null && Result.isSuccess(decoded)
        ? decoded.success.entryPriceMicros
        : asBigIntString(rawCandidate?.['entryPriceMicros']),
    stopPriceMicros:
      decoded !== null && Result.isSuccess(decoded)
        ? decoded.success.stopPriceMicros
        : asBigIntString(rawCandidate?.['stopPriceMicros']),
    stopBps:
      decoded !== null && Result.isSuccess(decoded)
        ? decoded.success.stopBps
        : asFiniteNumber(rawCandidate?.['stopBps'] ?? featureInputs?.['stopBps']),
    rawSignalValue:
      decoded !== null && Result.isSuccess(decoded)
        ? decoded.success.featureInputs.rawSignalValue
        : asFiniteNumber(featureInputs?.['rawSignalValue']),
    atr10Bps:
      decoded !== null && Result.isSuccess(decoded)
        ? decoded.success.featureInputs.atr10Bps
        : asFiniteNumber(featureInputs?.['atr10Bps']),
    spreadBps:
      decoded !== null && Result.isSuccess(decoded)
        ? decoded.success.featureInputs.spreadBps
        : asFiniteNumber(featureInputs?.['spreadBps']),
    wideRecovered:
      decoded !== null && Result.isSuccess(decoded)
        ? decoded.success.featureInputs.wideRecovered
        : typeof featureInputs?.['wideRecovered'] === 'boolean'
          ? featureInputs['wideRecovered']
          : null,
    hasOpeningHistory: rawCandidate === null ? null : rawOpeningHistory !== undefined,
    openingHistoryBarCount: rawOpeningHistory === undefined ? null : rawOpeningHistory.length,
    chartAssetKey,
  }
}

const decodeV59JevRequest = Schema.decodeUnknownResult(V59XenonJevRequestSchema, strictParseOptions)

export const evaluateV59FilterAttribution = (input: {
  readonly admissionMode: V59AdmissionMode
  readonly symbol: string
  readonly candidate: V59CandidateAttribution
  readonly hasReceiptPayload: boolean
  readonly receiptOutcomeStatus: string | null
  readonly dispositionStatus: string | null
  readonly jevStatus: string | null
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

  if (!input.hasReceiptPayload) return unavailable('MISSING_RECEIPT', null, null)
  if (
    input.receiptOutcomeStatus !== 'COMPLETED' ||
    input.dispositionStatus !== 'READY' ||
    input.jevStatus !== 'RECEIVED'
  ) {
    return unavailable('INFERENCE_UNAVAILABLE', null, null)
  }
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

export const derivePairedDecisionAndExecution = (input: {
  readonly symbol: string
  readonly recordKind: ReceiptObservabilityRecordKind
  readonly hasReceiptPayload: boolean
  readonly jevStatus: string | null
  readonly v59Filter: V59FilterAttribution | null
  readonly cycle: CycleContextInput | undefined
  readonly decision: DecisionContextInput | undefined
  readonly execution: ExecutionContextInput | undefined
}): PairedDecisionAndExecution => {
  const cycleState = input.cycle?.state ?? null
  const cycleTerminalReason = input.cycle?.terminalReason ?? null
  const cycleDecisionHash = input.cycle?.decisionHash ?? null
  const decisionHash = input.decision?.decisionHash ?? cycleDecisionHash
  const strategyDecisionHash = input.decision?.strategyDecisionHash ?? null
  const decisionSchemaVersion = input.decision?.schemaVersion ?? null
  const decisionRecordedAt = input.decision?.recordedAt ?? null
  const decidedAt = input.decision?.decidedAt ?? null
  const targetPlanStatus = input.decision?.targetPlanStatus ?? null
  const targetPlanReason = input.decision?.targetPlanReason ?? null
  const proposalId = extractProposalIdForSymbol(input.decision, input.symbol)

  const hasDecisionContext = input.decision !== undefined
  const decisionPresent: boolean | null = hasDecisionContext
    ? decisionHash !== null && strategyDecisionHash !== null
    : input.cycle !== undefined
      ? cycleDecisionHash !== null
      : null

  const selectedSymbols = input.decision?.selectedSymbols ?? null
  const rejections = input.decision?.entryPlanRejections ?? null
  const decisionSelected: boolean | null =
    input.recordKind === 'CYCLE_WITHOUT_REQUEST'
      ? decisionPresent === true
        ? false
        : null
      : decisionPresent === true && selectedSymbols !== null
        ? selectedSymbols.includes(input.symbol)
        : null
  const rawRejectionReason =
    decisionPresent === true && rejections !== null && Object.hasOwn(rejections, input.symbol)
      ? asNonEmptyString(rejections[input.symbol])
      : null
  // Live retainedVetoV59 edge case (2026-12-23 fd9981b9...): selectedSymbols takes precedence over provisional rejections.
  const decisionRejectionReason: string | null = decisionSelected === true ? null : rawRejectionReason

  let decisionSelectionStatus: DecisionSelectionStatus
  if (decisionPresent === false) {
    decisionSelectionStatus = 'MISSING_DECISION'
  } else if (decisionPresent === null || (input.recordKind === 'EVALUATION_REQUEST' && decisionSelected === null)) {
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

  // Isolate entry intent: never misattribute a closure/exit intent whose decisionHash differs from strategyDecisionHash.
  const rawExecution = input.execution
  const isMismatchedIntent =
    rawExecution !== undefined &&
    rawExecution.entryIntentId !== null &&
    rawExecution.entryIntentId !== undefined &&
    rawExecution.entryIntentDecisionHash !== null &&
    rawExecution.entryIntentDecisionHash !== undefined &&
    strategyDecisionHash !== null &&
    rawExecution.entryIntentDecisionHash !== strategyDecisionHash

  const effectiveExec = isMismatchedIntent ? undefined : rawExecution
  const entryIntentId = effectiveExec?.entryIntentId ?? null
  const entryIntentState = effectiveExec?.entryIntentState ?? null
  const entryIntentTerminalOutcome = effectiveExec?.entryIntentTerminalOutcome ?? null
  const entryPlannedQuantityAtoms = effectiveExec?.entryPlannedQuantityAtoms ?? null
  const entryFilledQuantityAtoms = effectiveExec?.entryFilledQuantityAtoms ?? null
  const entryFillCount = effectiveExec?.entryFillCount ?? null
  const entryFillVwapPriceAtoms = computeFillVwapPriceAtoms(
    entryFilledQuantityAtoms,
    effectiveExec?.entryFillNotionalQtyPriceSum ?? null,
    effectiveExec?.entryFillVwapPriceAtoms ?? null,
  )
  const firstFillAt = effectiveExec?.firstFillAt ?? null
  const lastFillAt = effectiveExec?.lastFillAt ?? null

  let executionOutcome: ExecutionOutcome
  if (effectiveExec === undefined) {
    executionOutcome = 'EXECUTION_UNAVAILABLE'
  } else if (entryIntentId === null) {
    executionOutcome = 'NO_INTENT'
  } else {
    const plannedQty =
      entryPlannedQuantityAtoms !== null && asBigIntString(entryPlannedQuantityAtoms) !== null
        ? BigInt(entryPlannedQuantityAtoms)
        : 0n
    const filledQty =
      entryFilledQuantityAtoms !== null && asBigIntString(entryFilledQuantityAtoms) !== null
        ? BigInt(entryFilledQuantityAtoms)
        : 0n
    if (filledQty > 0n || (entryFillCount !== null && entryFillCount > 0)) {
      if (plannedQty > 0n && filledQty < plannedQty && entryIntentTerminalOutcome !== 'FILLED') {
        executionOutcome = 'PARTIALLY_FILLED'
      } else {
        executionOutcome = 'FILLED'
      }
    } else if (entryIntentTerminalOutcome === 'CANCELED') {
      executionOutcome = 'UNFILLED_CANCELED'
    } else if (entryIntentTerminalOutcome === 'EXPIRED') {
      executionOutcome = 'UNFILLED_EXPIRED'
    } else if (entryIntentTerminalOutcome === 'REJECTED') {
      executionOutcome = 'UNFILLED_REJECTED'
    } else if (entryIntentTerminalOutcome === 'BLOCKED') {
      executionOutcome = 'UNFILLED_BLOCKED'
    } else {
      executionOutcome = 'PENDING_OR_OPEN'
    }
  }

  let jevApprovalStatus: JevApprovalStatus
  if (input.recordKind === 'CYCLE_WITHOUT_REQUEST') {
    jevApprovalStatus = 'EXCLUDED_PRE_INFERENCE'
  } else if (input.v59Filter !== null) {
    if (input.v59Filter.status === 'MISSING_RECEIPT') {
      jevApprovalStatus = 'MISSING_RECEIPT'
    } else if (input.v59Filter.status === 'INFERENCE_UNAVAILABLE') {
      jevApprovalStatus = 'INFERENCE_UNAVAILABLE'
    } else if (input.v59Filter.admitted === true) {
      jevApprovalStatus = 'APPROVED'
    } else {
      jevApprovalStatus = 'VETOED'
    }
  } else if (!input.hasReceiptPayload) {
    jevApprovalStatus = 'MISSING_RECEIPT'
  } else if (input.jevStatus !== 'RECEIVED') {
    jevApprovalStatus = 'INFERENCE_UNAVAILABLE'
  } else {
    jevApprovalStatus = 'LEGACY_UNSCORED'
  }

  let pairingOutcome: PairingOutcome
  if (input.recordKind === 'CYCLE_WITHOUT_REQUEST') {
    pairingOutcome = decisionPresent === false ? 'MISSING_DECISION' : 'EXCLUDED_PRE_INFERENCE'
  } else if (jevApprovalStatus === 'MISSING_RECEIPT') {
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
  } else if (executionOutcome === 'FILLED' || executionOutcome === 'PARTIALLY_FILLED') {
    pairingOutcome = 'APPROVED_FILLED'
  } else if (
    executionOutcome === 'UNFILLED_CANCELED' ||
    executionOutcome === 'UNFILLED_EXPIRED' ||
    executionOutcome === 'UNFILLED_REJECTED' ||
    executionOutcome === 'UNFILLED_BLOCKED' ||
    executionOutcome === 'PENDING_OR_OPEN'
  ) {
    pairingOutcome = 'APPROVED_UNFILLED'
  } else if (executionOutcome === 'NO_INTENT') {
    pairingOutcome = 'APPROVED_NOT_PLANNED'
  } else {
    pairingOutcome = 'APPROVED_EXECUTION_UNAVAILABLE'
  }

  return {
    cycleState,
    cycleTerminalReason,
    decisionSchemaVersion,
    decisionHash,
    strategyDecisionHash,
    decisionRecordedAt,
    decidedAt,
    decisionPresent,
    decisionSelected,
    decisionRejectionReason,
    decisionSelectionStatus,
    targetPlanStatus,
    targetPlanReason,
    proposalId,
    entryIntentId,
    entryIntentState,
    entryIntentTerminalOutcome,
    entryPlannedQuantityAtoms,
    entryFilledQuantityAtoms,
    entryFillCount,
    entryFillVwapPriceAtoms,
    firstFillAt,
    lastFillAt,
    executionOutcome,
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
    if (row.pairingOutcome === 'APPROVED_EXECUTION_UNAVAILABLE') unknownExecutionForSelectedCount += 1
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
