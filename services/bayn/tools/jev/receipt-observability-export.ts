import { parseArgs } from 'node:util'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Data, Effect, FileSystem, Layer, Logger, Result, Schema, Stdio, Stream } from 'effect'

import { PostgresClientLive } from '@/src/db/postgres-client'
import { researchReaderConfig } from '@/src/db/research-reader-config'
import { CompositeGateEvidence } from '@/src/jev/composite-scoring'
import { compareIntradayInstants } from '@/src/market-data/intraday/time'
import { IsoDateSchema, StrictNonEmptyStringSchema, strictParseOptions } from '@/src/schemas'
import {
  asBigIntString,
  asFiniteNumber,
  asNonEmptyString,
  assessInferenceUsability,
  computeAccountBindingHash,
  computeNonNegativeLagMs,
  derivePairedDecisionAndExecution,
  evaluateV59FilterAttribution,
  expectedOrderSideForCandidate,
  expectedOrderSideForTargetWeight,
  extractV59CandidateAttribution,
  isRecord,
  resolveProtocolIdentity,
  sanitizeExportRecord,
  summarizeJevReceiptObservabilityCoverage,
  type BatchContextInput,
  type BatchRequestedCandidate,
  type CycleContextInput,
  type DecisionContextInput,
  type DecisionSelectionStatus,
  type ExecutionContextInput,
  type ExecutionOutcome,
  type JevApprovalStatus,
  type JevReceiptObservabilityCoverage,
  type PairingOutcome,
  type ReceiptObservabilityRecordKind,
  type ResolutionContextInput,
  type V59AdmissionMode,
  type V59CandidateAttribution,
  type V59FilterAttribution,
  type V59PolicyProfile,
} from '@/tools/jev/receipt-observability-pairing'

export { computeAccountBindingHash }

export const jevReceiptObservabilitySchemaVersion = 'bayn.jev-receipt-observability.v2' as const
export const jevReceiptObservabilityExportSchemaVersion = 'bayn.jev-receipt-observability-export.v2' as const

export const legacyReceiptTsvColumns = [
  'request_id',
  'cycle_id',
  'symbol',
  'observed_at',
  'bid_micros',
  'ask_micros',
  'capital_micros',
  'disposition_status',
  'jev_status',
  'jev_model',
  'jev_started_at',
  'jev_completed_at',
  'jev_answers_json',
  'proposals_json',
] as const

export const observabilityTsvColumns = [
  ...legacyReceiptTsvColumns,
  'protocol_version',
  'spread_bps',
  'displayed_bid_quantity_atoms',
  'displayed_bid_shares',
  'displayed_ask_shares',
  'quote_age_ms',
  'quote_feed',
  'trade_anchored_price_micros',
  'composite_evidence_version',
  'proposal_gate_evidence_json',
  'all_stops_beyond_structure',
  'any_stop_touched_since_structure',
  'any_target_obstructed',
  'macro_long_regime',
  'macro_long_multiplier_bps',
  'macro_short_regime',
  'macro_short_multiplier_bps',
  'premarket_feed',
  'premarket_bar_count',
  'premarket_range_bps',
  'premarket_volume',
  'premarket_gap_bps',
  'record_kind',
  'session_date',
  'authority_generation_hash',
  'snapshot_id',
  'batch_id',
  'strategy_protocol_hash',
  'equity_policy_hash',
  'v59_policy_profile',
  'v59_admission_mode',
  'handoff_schema_version',
  'receipt_hash',
  'request_expires_at',
  'handoff_recorded_at',
  'receipt_completed_at',
  'resolution_status',
  'resolution_abandoned_at',
  'batch_completed_at',
  'evidence_available_at',
  'decided_at',
  'decision_recorded_at',
  'inference_latency_ms',
  'availability_lag_ms',
  'decision_lag_ms',
  'v59_tag',
  'v59_side',
  'v59_sleeve_family',
  'v59_basket_role',
  'v59_session_window',
  'v59_originating_minute',
  'v59_signal_minute',
  'v59_is_grace_continuation',
  'v59_entry_price_micros',
  'v59_stop_price_micros',
  'v59_stop_bps',
  'v59_has_opening_history',
  'v59_filter_status',
  'v59_filter_admitted',
  'v59_filter_rejection_reason',
  'v59_filter_tier',
  'v59_catalyst_band',
  'v59_excursion_band',
  'v59_red_flag_band',
  'v59_composite_quality_micros',
  'jev_approval_status',
  'cycle_state',
  'cycle_terminal_reason',
  'decision_schema_version',
  'decision_hash',
  'strategy_decision_hash',
  'decision_present',
  'decision_selected',
  'decision_rejection_reason',
  'decision_selection_status',
  'target_plan_status',
  'proposal_id',
  'entry_intent_id',
  'entry_intent_state',
  'entry_intent_terminal_outcome',
  'entry_planned_quantity_atoms',
  'entry_filled_quantity_atoms',
  'entry_fill_count',
  'entry_fill_vwap_price_atoms',
  'first_fill_at',
  'last_fill_at',
  'execution_outcome',
  'pairing_outcome',
] as const

type ObservabilityTsvColumn = (typeof observabilityTsvColumns)[number]

export class ReceiptObservabilityError extends Data.TaggedError('ReceiptObservabilityError')<{
  readonly message: string
}> {}

export interface ObservationQuoteInput {
  readonly symbol: string
  readonly feed?: string | null
  readonly event_at: string
  readonly bid_price?: number | string | null
  readonly ask_price?: number | string | null
  readonly bid_size?: number | string | null
  readonly ask_size?: number | string | null
}

export interface PreMarketBarInput {
  readonly symbol: string
  readonly feed?: string | null
  readonly market_session?: string | null
  readonly is_final?: number | boolean | null
  readonly event_at: string
  readonly open?: number | string | null
  readonly high?: number | string | null
  readonly low?: number | string | null
  readonly close?: number | string | null
  readonly volume?: number | string | null
}

export interface ProposalGateEvidenceRow {
  readonly proposalId: string
  readonly setup: string | null
  readonly positionSide: 'LONG' | 'SHORT' | null
  readonly stopBeyondStructure: boolean
  readonly stopTouchedSinceStructure: boolean
  readonly deterministicTargetObstruction: 'PRESENT' | 'ABSENT' | 'UNKNOWN'
}

export interface PreMarketContextSummary {
  readonly feed: string | null
  readonly barCount: number
  readonly openMicros: string | null
  readonly highMicros: string | null
  readonly lowMicros: string | null
  readonly lastCloseMicros: string | null
  readonly rangeBps: number | null
  readonly volume: number | null
  readonly gapFromPriorCloseBps: number | null
}

export interface JevReceiptObservabilityRow {
  readonly schemaVersion: typeof jevReceiptObservabilitySchemaVersion
  readonly recordKind: ReceiptObservabilityRecordKind
  readonly requestId: string
  readonly cycleId: string
  readonly symbol: string
  readonly observedAt: string
  readonly bidMicros: string | null
  readonly askMicros: string | null
  readonly capitalMicros: string | null
  readonly dispositionStatus: string | null
  readonly jevStatus: string | null
  readonly jevModel: string | null
  readonly jevStartedAt: string | null
  readonly jevCompletedAt: string | null
  readonly jevAnswers: Record<string, unknown>
  readonly proposals: readonly Record<string, unknown>[]
  readonly protocolSchemaVersion: string | null
  readonly spreadBps: number | null
  readonly displayedBidQuantityAtoms: string | null
  readonly displayedBidShares: number | null
  readonly displayedAskShares: number | null
  readonly quoteAgeMs: number | null
  readonly quoteFeed: string | null
  readonly tradeAnchoredPriceMicros: string | null
  readonly compositeEvidenceVersion: 'bayn.jev-proposal-evidence.v3' | null
  readonly proposalGateEvidence: readonly ProposalGateEvidenceRow[]
  readonly allProposalsStopBeyondStructure: boolean | null
  readonly anyProposalStopTouchedSinceStructure: boolean | null
  readonly anyProposalDeterministicTargetObstructed: boolean | null
  readonly macroLongRegime: string | null
  readonly macroLongMultiplierBps: number | null
  readonly macroShortRegime: string | null
  readonly macroShortMultiplierBps: number | null
  readonly preMarket: PreMarketContextSummary
  readonly sessionDate: string | null
  readonly authorityGenerationHash: string | null
  readonly snapshotId: string | null
  readonly batchId: string | null
  readonly strategyProtocolHash: string | null
  readonly equityPolicyHash: string | null
  readonly v59PolicyProfile: V59PolicyProfile | null
  readonly v59AdmissionMode: V59AdmissionMode | null
  readonly handoffSchemaVersion: string | null
  readonly receiptHash: string | null
  readonly hasReceiptPayload: boolean
  readonly requestExpiresAt: string | null
  readonly handoffRecordedAt: string | null
  readonly receiptCompletedAt: string | null
  readonly resolutionStatus: string | null
  readonly resolutionHash: string | null
  readonly resolutionAbandonedAt: string | null
  readonly batchCompletedAt: string | null
  readonly batchResultHash: string | null
  readonly evidenceAvailableAt: string | null
  readonly decidedAt: string | null
  readonly decisionRecordedAt: string | null
  readonly inferenceLatencyMs: number | null
  readonly availabilityLagMs: number | null
  readonly decisionLagMs: number | null
  readonly v59Candidate: V59CandidateAttribution | null
  readonly v59Filter: V59FilterAttribution | null
  readonly jevApprovalStatus: JevApprovalStatus
  readonly cycleState: string | null
  readonly cycleTerminalReason: string | null
  readonly decisionSchemaVersion: string | null
  readonly decisionHash: string | null
  readonly strategyDecisionHash: string | null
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
  readonly pairingOutcome: PairingOutcome
}

export interface JevReceiptObservabilityExport {
  readonly schemaVersion: typeof jevReceiptObservabilityExportSchemaVersion
  readonly sessionDate: string | null
  readonly accountBindingHash: string | null
  readonly rowCount: number
  readonly coverage: JevReceiptObservabilityCoverage
  readonly rows: readonly JevReceiptObservabilityRow[]
}

export interface ExtractJevReceiptObservabilityInput {
  readonly requestPayload: Record<string, unknown>
  readonly receiptPayload: Record<string, unknown> | null
  readonly receiptHash?: string | null | undefined
  readonly observationQuotes?: readonly ObservationQuoteInput[] | undefined
  readonly preMarketBars?: readonly PreMarketBarInput[] | undefined
  readonly priorRegularCloseMicros?: string | null | undefined
  readonly regularOpenAt?: string | null | undefined
  readonly cycle?: CycleContextInput | undefined
  readonly resolution?: ResolutionContextInput | undefined
  readonly batch?: BatchContextInput | undefined
  readonly decision?: DecisionContextInput | undefined
  readonly execution?: ExecutionContextInput | undefined
}

const asStringArray = (value: unknown): readonly string[] | null =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null

const asStringRecord = (value: unknown): Readonly<Record<string, string>> | null => {
  if (!isRecord(value)) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

const asNumberRecord = (value: unknown): Readonly<Record<string, number>> | null => {
  if (!isRecord(value)) return null
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(value)) {
    const parsed = asFiniteNumber(v)
    if (parsed !== null) out[k] = parsed
  }
  return out
}

const round6 = (value: number) => Math.round(value * 1_000_000) / 1_000_000

const computeSpreadBps = (bidMicros: string | null, askMicros: string | null): number | null => {
  if (bidMicros === null || askMicros === null) return null
  const bid = BigInt(bidMicros)
  const ask = BigInt(askMicros)
  if (bid <= 0n || ask <= 0n || bid > ask) return null
  const mid = (Number(bid) + Number(ask)) / 2
  if (!Number.isFinite(mid) || mid <= 0) return null
  return round6(((Number(ask) - Number(bid)) / mid) * 10_000)
}

const priceToMicros = (value: number | string | null | undefined): bigint | null => {
  const num = asFiniteNumber(value)
  if (num === null || num <= 0) return null
  const scaled = Math.round(num * 1_000_000)
  return Number.isSafeInteger(scaled) && scaled > 0 ? BigInt(scaled) : null
}

const sharesToAtoms = (value: number | string | null | undefined): string | null => {
  const num = asFiniteNumber(value)
  if (num === null || num < 0) return null
  const scaled = Math.round(num * 1_000_000_000)
  return Number.isSafeInteger(scaled) && scaled >= 0 ? BigInt(scaled).toString() : null
}

const decodeCompositeEvidence = Schema.decodeUnknownResult(CompositeGateEvidence)

const emptyPreMarket: PreMarketContextSummary = {
  feed: null,
  barCount: 0,
  openMicros: null,
  highMicros: null,
  lowMicros: null,
  lastCloseMicros: null,
  rangeBps: null,
  volume: null,
  gapFromPriorCloseBps: null,
}

const selectCausalQuote = (
  quotes: readonly ObservationQuoteInput[] | undefined,
  symbol: string,
  observedAt: string,
): ObservationQuoteInput | null => {
  if (quotes === undefined || quotes.length === 0 || observedAt === '') return null
  let best: ObservationQuoteInput | null = null
  for (const quote of quotes) {
    if (quote.symbol !== symbol) continue
    if (compareIntradayInstants(quote.event_at, observedAt) > 0) continue
    if (best === null || compareIntradayInstants(quote.event_at, best.event_at) >= 0) best = quote
  }
  return best
}

const summarizePreMarketBars = (
  bars: readonly PreMarketBarInput[] | undefined,
  symbol: string,
  observedAt: string,
  regularOpenAt: string | null | undefined,
  priorRegularCloseMicros: string | null | undefined,
): PreMarketContextSummary => {
  if (bars === undefined || bars.length === 0 || observedAt === '') return emptyPreMarket
  const eligible = bars
    .filter((bar) => {
      if (bar.symbol !== symbol) return false
      if (bar.market_session !== 'pre') return false
      if (bar.is_final === 0 || bar.is_final === false) return false
      if (compareIntradayInstants(bar.event_at, observedAt) > 0) return false
      if (
        regularOpenAt !== null &&
        regularOpenAt !== undefined &&
        compareIntradayInstants(bar.event_at, regularOpenAt) >= 0
      )
        return false
      return true
    })
    .toSorted((a, b) => compareIntradayInstants(a.event_at, b.event_at))
  if (eligible.length === 0) return emptyPreMarket

  let openMicros: bigint | null = null
  let highMicros: bigint | null = null
  let lowMicros: bigint | null = null
  let lastCloseMicros: bigint | null = null
  let volume = 0
  let hasVolume = false
  let feed: string | null = null
  for (const bar of eligible) {
    const o = priceToMicros(bar.open)
    const h = priceToMicros(bar.high)
    const l = priceToMicros(bar.low)
    const c = priceToMicros(bar.close)
    if (openMicros === null && o !== null) openMicros = o
    if (h !== null && (highMicros === null || h > highMicros)) highMicros = h
    if (l !== null && (lowMicros === null || l < lowMicros)) lowMicros = l
    if (c !== null) lastCloseMicros = c
    const v = asFiniteNumber(bar.volume)
    if (v !== null && v >= 0) {
      volume += v
      hasVolume = true
    }
    if (feed === null && typeof bar.feed === 'string' && bar.feed.length > 0) feed = bar.feed
  }

  const rangeBps =
    highMicros !== null && lowMicros !== null && lastCloseMicros !== null && lastCloseMicros > 0n
      ? round6(((Number(highMicros) - Number(lowMicros)) / Number(lastCloseMicros)) * 10_000)
      : null
  const priorClose = asBigIntString(priorRegularCloseMicros)
  const gapFromPriorCloseBps =
    priorClose !== null && BigInt(priorClose) > 0n && lastCloseMicros !== null
      ? round6(((Number(lastCloseMicros) - Number(BigInt(priorClose))) / Number(BigInt(priorClose))) * 10_000)
      : null

  return {
    feed,
    barCount: eligible.length,
    openMicros: openMicros?.toString() ?? null,
    highMicros: highMicros?.toString() ?? null,
    lowMicros: lowMicros?.toString() ?? null,
    lastCloseMicros: lastCloseMicros?.toString() ?? null,
    rangeBps,
    volume: hasVolume ? volume : null,
    gapFromPriorCloseBps,
  }
}

export const extractJevReceiptObservabilityRow = (
  input: ExtractJevReceiptObservabilityInput,
): JevReceiptObservabilityRow => {
  const req = input.requestPayload
  const rec = input.receiptPayload
  const hasReceiptPayload = rec !== null
  const requestId = asNonEmptyString(req['requestId']) ?? ''
  const cycleId = asNonEmptyString(req['cycleId']) ?? input.cycle?.cycleId ?? ''
  const symbol = asNonEmptyString(req['symbol']) ?? ''
  const observedAt = asNonEmptyString(req['observedAt']) ?? ''

  const innerReq = isRecord(req['request']) ? req['request'] : null
  const funding = innerReq !== null && isRecord(innerReq['funding']) ? innerReq['funding'] : null
  const protocol = innerReq !== null && isRecord(innerReq['protocol']) ? innerReq['protocol'] : null
  const numericalState = innerReq !== null && isRecord(innerReq['numericalState']) ? innerReq['numericalState'] : null
  const sessionState = numericalState !== null && isRecord(numericalState['session']) ? numericalState['session'] : null
  const candidateState =
    numericalState !== null && isRecord(numericalState['candidate']) ? numericalState['candidate'] : null
  const quoteState = candidateState !== null && isRecord(candidateState['quote']) ? candidateState['quote'] : null
  const macroState = numericalState !== null && isRecord(numericalState['macro']) ? numericalState['macro'] : null
  const macroLong = macroState !== null && isRecord(macroState['long']) ? macroState['long'] : null
  const macroShort = macroState !== null && isRecord(macroState['short']) ? macroState['short'] : null
  const tradeAnchored =
    funding !== null && isRecord(funding['tradeAnchoredContext']) ? funding['tradeAnchoredContext'] : null
  const freshTrade =
    tradeAnchored !== null && isRecord(tradeAnchored['freshTrade']) ? tradeAnchored['freshTrade'] : null

  const bidMicros = funding !== null ? asBigIntString(funding['bidMicros']) : null
  const askMicros = funding !== null ? asBigIntString(funding['askMicros']) : null
  const capitalMicros = funding !== null ? asBigIntString(funding['capitalMicros']) : null
  const strategyProtocolHash = input.cycle?.strategyProtocolHash ?? null
  const protocolIdentity = resolveProtocolIdentity({
    protocolSchemaVersion: protocol !== null ? asNonEmptyString(protocol['schemaVersion']) : null,
    equityPolicyHash: protocol !== null ? asNonEmptyString(protocol['equityPolicyHash']) : null,
    strategyProtocolHash,
    decisionProtocolSchemaVersion: input.decision?.protocolSchemaVersion ?? null,
    decisionEquityPolicyHash: input.decision?.equityPolicyHash ?? null,
  })
  const authorityGenerationHash = asNonEmptyString(req['authorityGenerationHash'])
  const snapshotId = asNonEmptyString(req['snapshotId'])
  const batchId = input.batch?.batchId ?? null
  const sessionDate = input.cycle?.sessionDate ?? (observedAt.length >= 10 ? observedAt.slice(0, 10) : null)

  const outcome = rec !== null && isRecord(rec['outcome']) ? rec['outcome'] : null
  const receiptOutcomeStatus = outcome !== null ? asNonEmptyString(outcome['status']) : null
  const completion = outcome !== null && isRecord(outcome['completion']) ? outcome['completion'] : null
  const handoff = completion !== null && isRecord(completion['handoff']) ? completion['handoff'] : null
  const handoffSchemaVersion = handoff !== null ? asNonEmptyString(handoff['schemaVersion']) : null
  const handoffRecordedAt = handoff !== null ? asNonEmptyString(handoff['recordedAt']) : null
  const disposition = handoff !== null && isRecord(handoff['disposition']) ? handoff['disposition'] : null
  const evaluation = disposition !== null && isRecord(disposition['evaluation']) ? disposition['evaluation'] : null
  const jev = completion !== null && isRecord(completion['jev']) ? completion['jev'] : null
  const inference = jev !== null && isRecord(jev['inference']) ? jev['inference'] : null
  const response = inference !== null && isRecord(inference['response']) ? inference['response'] : null
  const jevRequest = disposition !== null && isRecord(disposition['jevRequest']) ? disposition['jevRequest'] : null

  const dispositionStatus = disposition !== null ? asNonEmptyString(disposition['status']) : null
  const jevStatus = jev !== null ? asNonEmptyString(jev['status']) : null
  const jevModel = response !== null ? asNonEmptyString(response['model']) : null
  const receiptStartedAt = rec !== null ? asNonEmptyString(rec['startedAt']) : null
  const jevStartedAt = (inference !== null ? asNonEmptyString(inference['startedAt']) : null) ?? receiptStartedAt
  const completionCompletedAt = completion !== null ? asNonEmptyString(completion['completedAt']) : null
  const jevCompletedAt =
    (inference !== null ? asNonEmptyString(inference['completedAt']) : null) ??
    completionCompletedAt ??
    (rec !== null ? asNonEmptyString(rec['completedAt']) : null)
  const receiptCompletedAt = (rec !== null ? asNonEmptyString(rec['completedAt']) : null) ?? completionCompletedAt
  const receiptRequestId = rec !== null ? asNonEmptyString(rec['requestId']) : null
  const receiptHash = input.receiptHash ?? (rec !== null ? asNonEmptyString(rec['receiptHash']) : null)
  const batchCompletedAt = input.batch?.completedAt ?? null
  const batchResultHash = input.batch?.resultHash ?? null
  const requestExpiresAt = asNonEmptyString(req['expiresAt']) ?? input.batch?.expiresAt ?? null
  const evidenceAvailableAt = batchCompletedAt ?? receiptCompletedAt ?? jevCompletedAt ?? handoffRecordedAt ?? null

  const jevAnswers = response !== null && isRecord(response['answers']) ? sanitizeExportRecord(response['answers']) : {}
  const proposals: readonly Record<string, unknown>[] =
    evaluation !== null && Array.isArray(evaluation['proposals'])
      ? evaluation['proposals']
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item) => sanitizeExportRecord(item))
      : []

  const causalQuote = selectCausalQuote(input.observationQuotes, symbol, observedAt)
  const fundingBidAtoms = funding !== null ? asBigIntString(funding['displayedBidQuantityAtoms']) : null
  const obsBidAtoms = causalQuote !== null ? sharesToAtoms(causalQuote.bid_size) : null
  const displayedBidQuantityAtoms = fundingBidAtoms ?? obsBidAtoms
  const displayedBidShares =
    displayedBidQuantityAtoms !== null ? round6(Number(BigInt(displayedBidQuantityAtoms)) / 1_000_000_000) : null
  const obsAskSize = causalQuote !== null ? asFiniteNumber(causalQuote.ask_size) : null
  const displayedAskShares = obsAskSize !== null && obsAskSize >= 0 ? obsAskSize : null
  const quoteAgeMs = quoteState !== null ? asFiniteNumber(quoteState['ageMs']) : null
  const quoteFeed =
    (tradeAnchored !== null ? asNonEmptyString(tradeAnchored['feed']) : null) ??
    (sessionState !== null ? asNonEmptyString(sessionState['feed']) : null) ??
    (causalQuote !== null ? asNonEmptyString(causalQuote.feed) : null)
  const tradeAnchoredPriceMicros = freshTrade !== null ? asBigIntString(freshTrade['priceMicros']) : null

  const compositeDecoded =
    jevRequest !== null && isRecord(jevRequest['state']) ? decodeCompositeEvidence(jevRequest['state']) : null
  const compositeEvidence =
    compositeDecoded !== null && Result.isSuccess(compositeDecoded) ? compositeDecoded.success : null

  const proposalGateEvidence: ProposalGateEvidenceRow[] = []
  if (compositeEvidence !== null) {
    for (const proposal of proposals) {
      const proposalId = asNonEmptyString(proposal['proposalId'])
      if (proposalId === null) continue
      const gate = compositeEvidence.proposals[proposalId]
      if (gate === undefined) continue
      const source = isRecord(proposal['source']) ? proposal['source'] : null
      const rawSide = asNonEmptyString(proposal['positionSide'])
      const positionSide = rawSide === 'SHORT' ? 'SHORT' : rawSide === 'LONG' ? 'LONG' : 'LONG'
      proposalGateEvidence.push({
        proposalId,
        setup: source !== null ? asNonEmptyString(source['setup']) : null,
        positionSide,
        stopBeyondStructure: gate.stopBeyondStructure,
        stopTouchedSinceStructure: gate.stopTouchedSinceStructure,
        deterministicTargetObstruction: gate.deterministicTargetObstruction,
      })
    }
  }

  const inferenceUsability = assessInferenceUsability({
    requestId,
    observedAt: observedAt === '' ? null : observedAt,
    requestExpiresAt,
    hasReceiptPayload,
    receiptRequestId,
    receiptHash,
    receiptOutcomeStatus,
    dispositionStatus,
    handoffSchemaVersion,
    jevStatus,
    receiptStartedAt,
    receiptCompletedAt,
    completionCompletedAt,
    handoffRecordedAt,
    jevStartedAt,
    jevCompletedAt,
    resolution: input.resolution,
    batch: input.batch,
    requireBatch: input.decision !== undefined,
  })

  const v59Candidate =
    protocolIdentity.policyIdentityKnown && protocolIdentity.v59AdmissionMode !== null
      ? extractV59CandidateAttribution(req, jevRequest)
      : null
  const v59Filter =
    protocolIdentity.policyIdentityKnown && protocolIdentity.v59AdmissionMode !== null && v59Candidate !== null
      ? evaluateV59FilterAttribution({
          admissionMode: protocolIdentity.v59AdmissionMode,
          symbol,
          candidate: v59Candidate,
          inferenceUsability,
          jevRequest,
          jevResponse: response,
        })
      : null

  const paired = derivePairedDecisionAndExecution({
    requestId,
    snapshotId,
    authorityGenerationHash,
    observedAt: observedAt === '' ? null : observedAt,
    requestExpiresAt,
    receiptCompletedAt,
    jevCompletedAt,
    protocolSchemaVersion: protocolIdentity.protocolSchemaVersion,
    policyIdentityKnown: protocolIdentity.policyIdentityKnown,
    symbol,
    recordKind: 'EVALUATION_REQUEST',
    inferenceUsability,
    v59CandidateSide: v59Candidate?.side ?? null,
    v59Filter,
    batch: input.batch,
    cycle: input.cycle,
    decision: input.decision,
    execution: input.execution,
  })

  const decisionLagMs =
    paired.decisionSelectionStatus === 'INVALID_DECISION_WINDOW' || paired.decisionSelectionStatus === 'UNBOUND_BATCH'
      ? null
      : computeNonNegativeLagMs(observedAt, paired.decidedAt)

  return {
    schemaVersion: jevReceiptObservabilitySchemaVersion,
    recordKind: 'EVALUATION_REQUEST',
    requestId,
    cycleId,
    symbol,
    observedAt,
    bidMicros,
    askMicros,
    capitalMicros,
    dispositionStatus,
    jevStatus,
    jevModel,
    jevStartedAt,
    jevCompletedAt,
    jevAnswers,
    proposals,
    protocolSchemaVersion: protocolIdentity.protocolSchemaVersion,
    spreadBps: computeSpreadBps(bidMicros, askMicros),
    displayedBidQuantityAtoms,
    displayedBidShares,
    displayedAskShares,
    quoteAgeMs,
    quoteFeed,
    tradeAnchoredPriceMicros,
    compositeEvidenceVersion: compositeEvidence?.schemaVersion ?? null,
    proposalGateEvidence,
    allProposalsStopBeyondStructure:
      proposalGateEvidence.length === 0 ? null : proposalGateEvidence.every((entry) => entry.stopBeyondStructure),
    anyProposalStopTouchedSinceStructure:
      proposalGateEvidence.length === 0 ? null : proposalGateEvidence.some((entry) => entry.stopTouchedSinceStructure),
    anyProposalDeterministicTargetObstructed:
      proposalGateEvidence.length === 0
        ? null
        : proposalGateEvidence.some((entry) => entry.deterministicTargetObstruction === 'PRESENT'),
    macroLongRegime: macroLong !== null ? asNonEmptyString(macroLong['regime']) : null,
    macroLongMultiplierBps: macroLong !== null ? asFiniteNumber(macroLong['multiplierBps']) : null,
    macroShortRegime: macroShort !== null ? asNonEmptyString(macroShort['regime']) : null,
    macroShortMultiplierBps: macroShort !== null ? asFiniteNumber(macroShort['multiplierBps']) : null,
    preMarket: summarizePreMarketBars(
      input.preMarketBars,
      symbol,
      observedAt,
      input.regularOpenAt,
      input.priorRegularCloseMicros,
    ),
    sessionDate,
    authorityGenerationHash,
    snapshotId,
    batchId,
    strategyProtocolHash,
    equityPolicyHash: protocolIdentity.equityPolicyHash,
    v59PolicyProfile: protocolIdentity.v59PolicyProfile,
    v59AdmissionMode: protocolIdentity.v59AdmissionMode,
    handoffSchemaVersion,
    receiptHash,
    hasReceiptPayload,
    requestExpiresAt,
    handoffRecordedAt,
    receiptCompletedAt,
    resolutionStatus: input.resolution?.status ?? null,
    resolutionHash: input.resolution?.resolutionHash ?? null,
    resolutionAbandonedAt: input.resolution?.abandonedAt ?? null,
    batchCompletedAt,
    batchResultHash,
    evidenceAvailableAt,
    decidedAt: paired.decidedAt,
    decisionRecordedAt: paired.decisionRecordedAt,
    inferenceLatencyMs: computeNonNegativeLagMs(jevStartedAt, jevCompletedAt),
    availabilityLagMs: computeNonNegativeLagMs(observedAt, evidenceAvailableAt),
    decisionLagMs,
    v59Candidate,
    v59Filter,
    jevApprovalStatus: paired.jevApprovalStatus,
    cycleState: paired.cycleState,
    cycleTerminalReason: paired.cycleTerminalReason,
    decisionSchemaVersion: paired.decisionSchemaVersion,
    decisionHash: paired.decisionHash,
    strategyDecisionHash: paired.strategyDecisionHash,
    decisionPresent: paired.decisionPresent,
    decisionSelected: paired.decisionSelected,
    decisionRejectionReason: paired.decisionRejectionReason,
    decisionSelectionStatus: paired.decisionSelectionStatus,
    targetPlanStatus: paired.targetPlanStatus,
    targetPlanReason: paired.targetPlanReason,
    proposalId: paired.proposalId,
    entryIntentId: paired.entryIntentId,
    entryIntentState: paired.entryIntentState,
    entryIntentTerminalOutcome: paired.entryIntentTerminalOutcome,
    entryPlannedQuantityAtoms: paired.entryPlannedQuantityAtoms,
    entryFilledQuantityAtoms: paired.entryFilledQuantityAtoms,
    entryFillCount: paired.entryFillCount,
    entryFillVwapPriceAtoms: paired.entryFillVwapPriceAtoms,
    firstFillAt: paired.firstFillAt,
    lastFillAt: paired.lastFillAt,
    executionOutcome: paired.executionOutcome,
    pairingOutcome: paired.pairingOutcome,
  }
}

const buildCycleWithoutRequestRow = (input: {
  readonly cycle: CycleContextInput
  readonly decision?: DecisionContextInput | undefined
  readonly execution?: ExecutionContextInput | undefined
  readonly symbol: string
  readonly requestId?: string | undefined
}): JevReceiptObservabilityRow => {
  const observedAt = input.decision?.observedAt ?? input.cycle.createdAt ?? ''
  const protocolIdentity = resolveProtocolIdentity({
    protocolSchemaVersion: input.decision?.protocolSchemaVersion ?? null,
    equityPolicyHash: input.decision?.equityPolicyHash ?? null,
    strategyProtocolHash: input.cycle.strategyProtocolHash ?? null,
  })
  const paired = derivePairedDecisionAndExecution({
    requestId: input.requestId,
    protocolSchemaVersion: protocolIdentity.protocolSchemaVersion,
    policyIdentityKnown: protocolIdentity.policyIdentityKnown,
    symbol: input.symbol,
    recordKind: 'CYCLE_WITHOUT_REQUEST',
    inferenceUsability: 'MISSING_RECEIPT',
    v59Filter: null,
    cycle: input.cycle,
    decision: input.decision,
    execution: input.execution,
  })
  return {
    schemaVersion: jevReceiptObservabilitySchemaVersion,
    recordKind: 'CYCLE_WITHOUT_REQUEST',
    requestId: input.requestId ?? '',
    cycleId: input.cycle.cycleId,
    symbol: input.symbol,
    observedAt,
    bidMicros: null,
    askMicros: null,
    capitalMicros: null,
    dispositionStatus: null,
    jevStatus: null,
    jevModel: null,
    jevStartedAt: null,
    jevCompletedAt: null,
    jevAnswers: {},
    proposals: [],
    protocolSchemaVersion: protocolIdentity.protocolSchemaVersion,
    spreadBps: null,
    displayedBidQuantityAtoms: null,
    displayedBidShares: null,
    displayedAskShares: null,
    quoteAgeMs: null,
    quoteFeed: null,
    tradeAnchoredPriceMicros: null,
    compositeEvidenceVersion: null,
    proposalGateEvidence: [],
    allProposalsStopBeyondStructure: null,
    anyProposalStopTouchedSinceStructure: null,
    anyProposalDeterministicTargetObstructed: null,
    macroLongRegime: null,
    macroLongMultiplierBps: null,
    macroShortRegime: null,
    macroShortMultiplierBps: null,
    preMarket: emptyPreMarket,
    sessionDate: input.cycle.sessionDate ?? (observedAt.length >= 10 ? observedAt.slice(0, 10) : null),
    authorityGenerationHash: input.decision?.authorityGenerationHash ?? null,
    snapshotId: input.decision?.snapshotId ?? null,
    batchId: input.decision?.batchId ?? null,
    strategyProtocolHash: input.cycle.strategyProtocolHash ?? null,
    equityPolicyHash: protocolIdentity.equityPolicyHash,
    v59PolicyProfile: protocolIdentity.v59PolicyProfile,
    v59AdmissionMode: protocolIdentity.v59AdmissionMode,
    handoffSchemaVersion: null,
    receiptHash: null,
    hasReceiptPayload: false,
    requestExpiresAt: input.decision?.batchExpiresAt ?? null,
    handoffRecordedAt: null,
    receiptCompletedAt: null,
    resolutionStatus: null,
    resolutionHash: null,
    resolutionAbandonedAt: null,
    batchCompletedAt: input.decision?.batchCompletedAt ?? null,
    batchResultHash: input.decision?.batchResultHash ?? null,
    evidenceAvailableAt: input.decision?.batchCompletedAt ?? null,
    decidedAt: paired.decidedAt,
    decisionRecordedAt: paired.decisionRecordedAt,
    inferenceLatencyMs: null,
    availabilityLagMs: computeNonNegativeLagMs(observedAt, input.decision?.batchCompletedAt ?? null),
    decisionLagMs: computeNonNegativeLagMs(observedAt, paired.decidedAt),
    v59Candidate: null,
    v59Filter: null,
    jevApprovalStatus: paired.jevApprovalStatus,
    cycleState: paired.cycleState,
    cycleTerminalReason: paired.cycleTerminalReason,
    decisionSchemaVersion: paired.decisionSchemaVersion,
    decisionHash: paired.decisionHash,
    strategyDecisionHash: paired.strategyDecisionHash,
    decisionPresent: paired.decisionPresent,
    decisionSelected: paired.decisionSelected,
    decisionRejectionReason: paired.decisionRejectionReason,
    decisionSelectionStatus: paired.decisionSelectionStatus,
    targetPlanStatus: paired.targetPlanStatus,
    targetPlanReason: paired.targetPlanReason,
    proposalId: paired.proposalId,
    entryIntentId: paired.entryIntentId,
    entryIntentState: paired.entryIntentState,
    entryIntentTerminalOutcome: paired.entryIntentTerminalOutcome,
    entryPlannedQuantityAtoms: paired.entryPlannedQuantityAtoms,
    entryFilledQuantityAtoms: paired.entryFilledQuantityAtoms,
    entryFillCount: paired.entryFillCount,
    entryFillVwapPriceAtoms: paired.entryFillVwapPriceAtoms,
    firstFillAt: paired.firstFillAt,
    lastFillAt: paired.lastFillAt,
    executionOutcome: paired.executionOutcome,
    pairingOutcome: paired.pairingOutcome,
  }
}

export const extractCycleWithoutRequestRows = (input: {
  readonly cycle: CycleContextInput
  readonly decision?: DecisionContextInput | undefined
  readonly execution?: ExecutionContextInput | undefined
  readonly resolveExecution?: ((symbol: string) => ExecutionContextInput | undefined) | undefined
  readonly omittedRequests?: readonly BatchRequestedCandidate[] | undefined
}): readonly JevReceiptObservabilityRow[] => {
  const decisionPresent =
    input.decision !== undefined
      ? (input.decision.decisionHash ?? input.cycle.decisionHash ?? null) !== null &&
        (input.decision.strategyDecisionHash ?? null) !== null
      : false
  const rows: JevReceiptObservabilityRow[] = []
  const coveredSymbols = new Set<string>()
  for (const omitted of input.omittedRequests ?? []) {
    coveredSymbols.add(omitted.symbol)
    rows.push(
      buildCycleWithoutRequestRow({
        cycle: input.cycle,
        decision: input.decision,
        execution: undefined,
        symbol: omitted.symbol,
        requestId: omitted.requestId,
      }),
    )
  }
  const selectedSymbols = decisionPresent ? (input.decision?.selectedSymbols ?? []) : []
  for (const symbol of selectedSymbols) {
    if (coveredSymbols.has(symbol)) continue
    rows.push(
      buildCycleWithoutRequestRow({
        cycle: input.cycle,
        decision: input.decision,
        execution: input.resolveExecution !== undefined ? input.resolveExecution(symbol) : input.execution,
        symbol,
      }),
    )
  }
  if (rows.length > 0) return rows
  return [
    buildCycleWithoutRequestRow({
      cycle: input.cycle,
      decision: input.decision,
      execution: input.execution,
      symbol: '',
    }),
  ]
}

export const extractCycleWithoutRequestRow = (input: {
  readonly cycle: CycleContextInput
  readonly decision?: DecisionContextInput | undefined
  readonly execution?: ExecutionContextInput | undefined
}): JevReceiptObservabilityRow => extractCycleWithoutRequestRows(input)[0]!

export const buildJevReceiptObservabilityExport = (input: {
  readonly source: JevReceiptObservabilityCoverage['source']
  readonly sessionDate: string | null
  readonly accountBindingHash: string | null
  readonly rows: readonly JevReceiptObservabilityRow[]
}): JevReceiptObservabilityExport => ({
  schemaVersion: jevReceiptObservabilityExportSchemaVersion,
  sessionDate: input.sessionDate,
  accountBindingHash: input.accountBindingHash,
  rowCount: input.rows.length,
  coverage: summarizeJevReceiptObservabilityCoverage(input.source, input.rows),
  rows: input.rows,
})

const escapeTsvCell = (value: string | number | boolean | null): string => {
  if (value === null) return ''
  return String(value).replaceAll('\t', ' ').replaceAll('\r', ' ').replaceAll('\n', ' ')
}

const tsvColumnGetters: Readonly<
  Record<ObservabilityTsvColumn, (row: JevReceiptObservabilityRow) => string | number | boolean | null>
> = {
  request_id: (row) => row.requestId,
  cycle_id: (row) => row.cycleId,
  symbol: (row) => row.symbol,
  observed_at: (row) => row.observedAt,
  bid_micros: (row) => row.bidMicros,
  ask_micros: (row) => row.askMicros,
  capital_micros: (row) => row.capitalMicros,
  disposition_status: (row) => row.dispositionStatus,
  jev_status: (row) => row.jevStatus,
  jev_model: (row) => row.jevModel,
  jev_started_at: (row) => row.jevStartedAt,
  jev_completed_at: (row) => row.jevCompletedAt,
  jev_answers_json: (row) => JSON.stringify(row.jevAnswers),
  proposals_json: (row) => JSON.stringify(row.proposals),
  protocol_version: (row) => row.protocolSchemaVersion,
  spread_bps: (row) => row.spreadBps,
  displayed_bid_quantity_atoms: (row) => row.displayedBidQuantityAtoms,
  displayed_bid_shares: (row) => row.displayedBidShares,
  displayed_ask_shares: (row) => row.displayedAskShares,
  quote_age_ms: (row) => row.quoteAgeMs,
  quote_feed: (row) => row.quoteFeed,
  trade_anchored_price_micros: (row) => row.tradeAnchoredPriceMicros,
  composite_evidence_version: (row) => row.compositeEvidenceVersion,
  proposal_gate_evidence_json: (row) => JSON.stringify(row.proposalGateEvidence),
  all_stops_beyond_structure: (row) => row.allProposalsStopBeyondStructure,
  any_stop_touched_since_structure: (row) => row.anyProposalStopTouchedSinceStructure,
  any_target_obstructed: (row) => row.anyProposalDeterministicTargetObstructed,
  macro_long_regime: (row) => row.macroLongRegime,
  macro_long_multiplier_bps: (row) => row.macroLongMultiplierBps,
  macro_short_regime: (row) => row.macroShortRegime,
  macro_short_multiplier_bps: (row) => row.macroShortMultiplierBps,
  premarket_feed: (row) => row.preMarket.feed,
  premarket_bar_count: (row) => row.preMarket.barCount,
  premarket_range_bps: (row) => row.preMarket.rangeBps,
  premarket_volume: (row) => row.preMarket.volume,
  premarket_gap_bps: (row) => row.preMarket.gapFromPriorCloseBps,
  record_kind: (row) => row.recordKind,
  session_date: (row) => row.sessionDate,
  authority_generation_hash: (row) => row.authorityGenerationHash,
  snapshot_id: (row) => row.snapshotId,
  batch_id: (row) => row.batchId,
  strategy_protocol_hash: (row) => row.strategyProtocolHash,
  equity_policy_hash: (row) => row.equityPolicyHash,
  v59_policy_profile: (row) => row.v59PolicyProfile,
  v59_admission_mode: (row) => row.v59AdmissionMode,
  handoff_schema_version: (row) => row.handoffSchemaVersion,
  receipt_hash: (row) => row.receiptHash,
  request_expires_at: (row) => row.requestExpiresAt,
  handoff_recorded_at: (row) => row.handoffRecordedAt,
  receipt_completed_at: (row) => row.receiptCompletedAt,
  resolution_status: (row) => row.resolutionStatus,
  resolution_abandoned_at: (row) => row.resolutionAbandonedAt,
  batch_completed_at: (row) => row.batchCompletedAt,
  evidence_available_at: (row) => row.evidenceAvailableAt,
  decided_at: (row) => row.decidedAt,
  decision_recorded_at: (row) => row.decisionRecordedAt,
  inference_latency_ms: (row) => row.inferenceLatencyMs,
  availability_lag_ms: (row) => row.availabilityLagMs,
  decision_lag_ms: (row) => row.decisionLagMs,
  v59_tag: (row) => row.v59Candidate?.tag ?? null,
  v59_side: (row) => row.v59Candidate?.side ?? null,
  v59_sleeve_family: (row) => row.v59Candidate?.sleeveFamily ?? null,
  v59_basket_role: (row) => row.v59Candidate?.basketRole ?? null,
  v59_session_window: (row) => row.v59Candidate?.sessionWindow ?? null,
  v59_originating_minute: (row) => row.v59Candidate?.originatingMinute ?? null,
  v59_signal_minute: (row) => row.v59Candidate?.signalMinute ?? null,
  v59_is_grace_continuation: (row) => row.v59Candidate?.isGraceContinuation ?? null,
  v59_entry_price_micros: (row) => row.v59Candidate?.entryPriceMicros ?? null,
  v59_stop_price_micros: (row) => row.v59Candidate?.stopPriceMicros ?? null,
  v59_stop_bps: (row) => row.v59Candidate?.stopBps ?? null,
  v59_has_opening_history: (row) => row.v59Candidate?.hasOpeningHistory ?? null,
  v59_filter_status: (row) => row.v59Filter?.status ?? null,
  v59_filter_admitted: (row) => row.v59Filter?.admitted ?? null,
  v59_filter_rejection_reason: (row) => row.v59Filter?.rejectionReason ?? null,
  v59_filter_tier: (row) => row.v59Filter?.tier ?? null,
  v59_catalyst_band: (row) => row.v59Filter?.catalystBand ?? null,
  v59_excursion_band: (row) => row.v59Filter?.excursionBand ?? null,
  v59_red_flag_band: (row) => row.v59Filter?.redFlagBand ?? null,
  v59_composite_quality_micros: (row) => row.v59Filter?.compositeQualityMicros ?? null,
  jev_approval_status: (row) => row.jevApprovalStatus,
  cycle_state: (row) => row.cycleState,
  cycle_terminal_reason: (row) => row.cycleTerminalReason,
  decision_schema_version: (row) => row.decisionSchemaVersion,
  decision_hash: (row) => row.decisionHash,
  strategy_decision_hash: (row) => row.strategyDecisionHash,
  decision_present: (row) => row.decisionPresent,
  decision_selected: (row) => row.decisionSelected,
  decision_rejection_reason: (row) => row.decisionRejectionReason,
  decision_selection_status: (row) => row.decisionSelectionStatus,
  target_plan_status: (row) => row.targetPlanStatus,
  proposal_id: (row) => row.proposalId,
  entry_intent_id: (row) => row.entryIntentId,
  entry_intent_state: (row) => row.entryIntentState,
  entry_intent_terminal_outcome: (row) => row.entryIntentTerminalOutcome,
  entry_planned_quantity_atoms: (row) => row.entryPlannedQuantityAtoms,
  entry_filled_quantity_atoms: (row) => row.entryFilledQuantityAtoms,
  entry_fill_count: (row) => row.entryFillCount,
  entry_fill_vwap_price_atoms: (row) => row.entryFillVwapPriceAtoms,
  first_fill_at: (row) => row.firstFillAt,
  last_fill_at: (row) => row.lastFillAt,
  execution_outcome: (row) => row.executionOutcome,
  pairing_outcome: (row) => row.pairingOutcome,
}

export const renderJevReceiptObservabilityTsv = (rows: readonly JevReceiptObservabilityRow[]): string => {
  const lines = [observabilityTsvColumns.join('\t')]
  for (const row of rows) {
    lines.push(observabilityTsvColumns.map((column) => escapeTsvCell(tsvColumnGetters[column](row))).join('\t'))
  }
  return lines.join('\n')
}

export const renderJevReceiptObservabilityJson = (
  input: readonly JevReceiptObservabilityRow[] | JevReceiptObservabilityExport,
): string => {
  const payload = Array.isArray(input)
    ? buildJevReceiptObservabilityExport({
        source: 'ROWS_ONLY',
        sessionDate: null,
        accountBindingHash: null,
        rows: input,
      })
    : input
  return JSON.stringify(payload, null, 2)
}

const DbReceiptRowSchema = Schema.Struct({
  requestPayload: Schema.Unknown,
  receiptPayload: Schema.NullOr(Schema.Unknown),
  receiptHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  resolutionStatus: Schema.optionalKey(Schema.NullOr(Schema.String)),
  resolutionHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  resolutionReceiptHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  resolutionAbandonedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchExpiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchCompletedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchResultHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchCandidateStatus: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchCandidateResolutionStatus: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchCandidateResolutionReceiptHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchCandidateReceiptHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  observationQuotes: Schema.NullOr(Schema.Array(Schema.Unknown)),
  preMarketBars: Schema.NullOr(Schema.Array(Schema.Unknown)),
})

const asBatchRequestedCandidates = (value: unknown): readonly BatchRequestedCandidate[] | null => {
  if (!Array.isArray(value)) return null
  const out: BatchRequestedCandidate[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const symbol = asNonEmptyString(item['symbol'])
    const requestId = asNonEmptyString(item['requestId'])
    if (symbol !== null && requestId !== null) out.push({ symbol, requestId })
  }
  return out
}

const DbCycleDecisionRowSchema = Schema.Struct({
  cycleId: Schema.String,
  sessionDate: Schema.NullOr(Schema.String),
  strategyProtocolHash: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  terminalReason: Schema.NullOr(Schema.String),
  cycleDecisionHash: Schema.NullOr(Schema.String),
  createdAt: Schema.NullOr(Schema.String),
  terminalAt: Schema.NullOr(Schema.String),
  decisionSchemaVersion: Schema.NullOr(Schema.String),
  decisionHash: Schema.NullOr(Schema.String),
  strategyDecisionHash: Schema.NullOr(Schema.String),
  decisionRecordedAt: Schema.NullOr(Schema.String),
  observedAt: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Schema.String),
  snapshotId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  authorityGenerationHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  protocolSchemaVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  equityPolicyHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  selectedSymbols: Schema.NullOr(Schema.Unknown),
  entryPlanRejections: Schema.NullOr(Schema.Unknown),
  targetWeights: Schema.NullOr(Schema.Unknown),
  exitPolicyPlans: Schema.NullOr(Schema.Unknown),
  orderedIntentIds: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  batchRequestIds: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  batchRequestedCandidates: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  targetPlanStatus: Schema.NullOr(Schema.String),
  targetPlanReason: Schema.NullOr(Schema.String),
  batchId: Schema.NullOr(Schema.String),
  batchExpiresAt: Schema.NullOr(Schema.String),
  batchCompletedAt: Schema.NullOr(Schema.String),
  batchResultHash: Schema.NullOr(Schema.String),
})

const DbIntentExecutionRowSchema = Schema.Struct({
  cycleId: Schema.String,
  intentId: Schema.String,
  decisionHash: Schema.String,
  symbol: Schema.String,
  side: Schema.NullOr(Schema.String),
  plannedQuantityAtoms: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  terminalOutcome: Schema.NullOr(Schema.String),
  createdAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
  fillCount: Schema.NullOr(Schema.Finite),
  brokerEventFillCount: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  filledQuantityAtoms: Schema.NullOr(Schema.String),
  fillNotionalQtyPriceSum: Schema.NullOr(Schema.String),
  firstFillAt: Schema.NullOr(Schema.String),
  lastFillAt: Schema.NullOr(Schema.String),
})

type DbIntentExecutionRow = typeof DbIntentExecutionRowSchema.Type

const selectEntryExecution = (
  candidates: readonly DbIntentExecutionRow[] | undefined,
  opts: {
    readonly symbol: string
    readonly expectedSide: 'BUY' | 'SELL' | null
    readonly orderedIntentIds: readonly string[] | null | undefined
  },
): ExecutionContextInput | undefined => {
  if (!Array.isArray(opts.orderedIntentIds)) return undefined
  if (candidates === undefined || opts.symbol.length === 0) return {}
  const matches = candidates.filter(
    (row) =>
      row.symbol === opts.symbol &&
      opts.orderedIntentIds!.includes(row.intentId) &&
      (opts.expectedSide === null || row.side === opts.expectedSide),
  )
  if (matches.length > 1) return { ambiguousExecution: true }
  const match = matches[0]
  if (match === undefined) return {}
  return {
    entryIntentId: match.intentId,
    entryIntentDecisionHash: match.decisionHash,
    entryIntentSymbol: match.symbol,
    entryIntentSide: match.side,
    entryIntentState: match.state,
    entryIntentTerminalOutcome: match.terminalOutcome,
    entryIntentCreatedAt: match.createdAt,
    entryIntentUpdatedAt: match.updatedAt,
    entryPlannedQuantityAtoms: match.plannedQuantityAtoms,
    entryFillCount: match.fillCount,
    entryBrokerEventFillCount: match.brokerEventFillCount ?? null,
    entryFilledQuantityAtoms: match.filledQuantityAtoms,
    entryFillNotionalQtyPriceSum: match.fillNotionalQtyPriceSum,
    firstFillAt: match.firstFillAt,
    lastFillAt: match.lastFillAt,
  }
}

export const readJevReceiptObservabilityExport = (sql: PgClient.PgClient, accountId: string, sessionDate: string) =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
      yield* sql`SET LOCAL statement_timeout = '25s'`
      yield* sql`SET LOCAL lock_timeout = '2s'`
      const rawRows = yield* sql`
        SELECT
          req.payload AS "requestPayload",
          rec.payload AS "receiptPayload",
          rec.receipt_hash AS "receiptHash",
          res.payload->>'status' AS "resolutionStatus",
          res.resolution_hash AS "resolutionHash",
          res.payload->>'receiptHash' AS "resolutionReceiptHash",
          res.payload->>'abandonedAt' AS "resolutionAbandonedAt",
          bp.batch_id AS "batchId",
          bp.payload->>'expiresAt' AS "batchExpiresAt",
          br.payload->>'completedAt' AS "batchCompletedAt",
          br.result_hash AS "batchResultHash",
          brc."batchCandidateStatus",
          brc."batchCandidateResolutionStatus",
          brc."batchCandidateResolutionReceiptHash",
          brc."batchCandidateReceiptHash",
          (
            SELECT jsonb_agg(q)
            FROM intraday_candidate_observations obs
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(obs.payload #> '{rows,quotes}', '[]'::jsonb)) q
            WHERE obs.cycle_id = req.cycle_id
              AND obs.observed_at = (req.payload->>'observedAt')::timestamptz
              AND obs.payload->>'authorityGenerationHash' = req.authority_generation_hash
              AND obs.payload->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'snapshotId' = req.snapshot_id
              AND obs.payload->'manifest'->'candidateSymbols' ? req.symbol
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(obs.payload->'manifest'->'candidateExclusions', '[]'::jsonb)) AS excluded
                WHERE excluded->>'symbol' = req.symbol
              )
              AND q->>'symbol' = req.symbol
              AND (q->>'event_at')::timestamptz <= (req.payload->>'observedAt')::timestamptz
          ) AS "observationQuotes",
          (
            SELECT jsonb_agg(b)
            FROM intraday_candidate_observations obs
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(obs.payload #> '{rows,bars}', '[]'::jsonb)) b
            WHERE obs.cycle_id = req.cycle_id
              AND obs.observed_at = (req.payload->>'observedAt')::timestamptz
              AND obs.payload->>'authorityGenerationHash' = req.authority_generation_hash
              AND obs.payload->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'snapshotId' = req.snapshot_id
              AND obs.payload->'manifest'->'candidateSymbols' ? req.symbol
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(obs.payload->'manifest'->'candidateExclusions', '[]'::jsonb)) AS excluded
                WHERE excluded->>'symbol' = req.symbol
              )
              AND b->>'symbol' = req.symbol
              AND b->>'market_session' = 'pre'
              AND (b->>'event_at')::timestamptz <= (req.payload->>'observedAt')::timestamptz
          ) AS "preMarketBars"
        FROM autonomous_cycles c
        JOIN jev_evaluation_requests req ON req.cycle_id = c.cycle_id
        LEFT JOIN jev_evaluation_receipts rec ON rec.request_id = req.request_id
        LEFT JOIN jev_evaluation_resolutions res ON res.request_id = req.request_id
        LEFT JOIN jev_batch_plans bp
          ON bp.cycle_id = req.cycle_id
          AND bp.authority_generation_hash = req.authority_generation_hash
          AND bp.snapshot_id = req.snapshot_id
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(bp.payload->'candidates', '[]'::jsonb)) AS cand
            WHERE cand->>'status' = 'REQUESTED'
              AND cand->>'symbol' = req.symbol
              AND cand->'request'->>'requestId' = req.request_id
          )
        LEFT JOIN jev_batch_results br ON br.batch_id = bp.batch_id
        LEFT JOIN LATERAL (
          SELECT
            cand->>'status' AS "batchCandidateStatus",
            cand->'resolution'->>'status' AS "batchCandidateResolutionStatus",
            cand->'resolution'->>'receiptHash' AS "batchCandidateResolutionReceiptHash",
            cand->'receipt'->>'receiptHash' AS "batchCandidateReceiptHash"
          FROM jsonb_array_elements(COALESCE(br.payload->'candidates', '[]'::jsonb)) AS cand
          WHERE cand->>'symbol' = req.symbol
            AND (cand->>'requestId' = req.request_id OR cand->>'status' = 'EXCLUDED')
          LIMIT 1
        ) brc ON br.batch_id IS NOT NULL
        WHERE c.account_id = ${accountId}
          AND c.execution_session_date = ${sessionDate}::date
          AND c.strategy_name = 'jev'
        ORDER BY (req.payload->>'observedAt')::timestamptz, req.symbol, req.request_id
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DbReceiptRowSchema))))

      const cycleDecisionRows = yield* sql`
        SELECT
          c.cycle_id AS "cycleId",
          c.execution_session_date::text AS "sessionDate",
          c.strategy_protocol_hash AS "strategyProtocolHash",
          c.state AS "state",
          c.terminal_reason AS "terminalReason",
          c.decision_hash AS "cycleDecisionHash",
          to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
          to_char(c.terminal_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "terminalAt",
          dec.schema_version AS "decisionSchemaVersion",
          dec.decision_hash AS "decisionHash",
          dec.document #>> '{bindings,strategyDecisionHash}' AS "strategyDecisionHash",
          to_char(dec.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "decisionRecordedAt",
          dec.document #>> '{strategyDecision,observedAt}' AS "observedAt",
          dec.document #>> '{strategyDecision,decidedAt}' AS "decidedAt",
          dec.document #>> '{strategyDecision,snapshotId}' AS "snapshotId",
          dec.document #>> '{strategyDecision,evidence,batchPlan,authorityGenerationHash}' AS "authorityGenerationHash",
          dec.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' AS "protocolSchemaVersion",
          dec.document #>> '{strategyDecision,evidence,observation,protocol,equityPolicyHash}' AS "equityPolicyHash",
          dec.document #> '{strategyDecision,selectedSymbols}' AS "selectedSymbols",
          dec.document #> '{strategyDecision,entryPlanRejections}' AS "entryPlanRejections",
          dec.document #> '{strategyDecision,targetWeights}' AS "targetWeights",
          (
            SELECT jsonb_object_agg(
              entry.key,
              jsonb_build_object('levels', jsonb_build_object('proposalId', entry.value #>> '{levels,proposalId}'))
            )
            FROM jsonb_each(COALESCE(dec.document #> '{strategyDecision,exitPolicy,plans}', '{}'::jsonb)) AS entry
          ) AS "exitPolicyPlans",
          dec.document #> '{orderedIntentIds}' AS "orderedIntentIds",
          CASE
            WHEN jsonb_typeof(dec.document #> '{strategyDecision,evidence,batchPlan,candidates}') = 'array' THEN COALESCE(
              (
                SELECT jsonb_agg(cand->'request'->>'requestId')
                FROM jsonb_array_elements(dec.document #> '{strategyDecision,evidence,batchPlan,candidates}') AS cand
                WHERE cand->>'status' = 'REQUESTED'
              ),
              '[]'::jsonb
            )
            ELSE NULL
          END AS "batchRequestIds",
          CASE
            WHEN jsonb_typeof(dec.document #> '{strategyDecision,evidence,batchPlan,candidates}') = 'array' THEN COALESCE(
              (
                SELECT jsonb_agg(jsonb_build_object('symbol', cand->>'symbol', 'requestId', cand->'request'->>'requestId'))
                FROM jsonb_array_elements(dec.document #> '{strategyDecision,evidence,batchPlan,candidates}') AS cand
                WHERE cand->>'status' = 'REQUESTED'
              ),
              '[]'::jsonb
            )
            ELSE NULL
          END AS "batchRequestedCandidates",
          dec.document #>> '{targetPlan,status}' AS "targetPlanStatus",
          dec.document #>> '{targetPlan,reason}' AS "targetPlanReason",
          dec.document #>> '{strategyDecision,evidence,batchPlan,batchId}' AS "batchId",
          dec.document #>> '{strategyDecision,evidence,batchPlan,expiresAt}' AS "batchExpiresAt",
          dec.document #>> '{strategyDecision,evidence,batchResult,completedAt}' AS "batchCompletedAt",
          dec.document #>> '{strategyDecision,evidence,batchResult,resultHash}' AS "batchResultHash"
        FROM autonomous_cycles c
        LEFT JOIN autonomous_cycle_shadow_decisions dec
          ON dec.cycle_id = c.cycle_id AND dec.decision_hash = c.decision_hash
        WHERE c.account_id = ${accountId}
          AND c.execution_session_date = ${sessionDate}::date
          AND c.strategy_name = 'jev'
        ORDER BY c.created_at, c.cycle_id
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DbCycleDecisionRowSchema))))

      const intentExecutionRows = yield* sql`
        SELECT
          i.cycle_id AS "cycleId",
          i.intent_id AS "intentId",
          i.decision_hash AS "decisionHash",
          i.symbol AS "symbol",
          i.side AS "side",
          i.quantity_atoms::text AS "plannedQuantityAtoms",
          i.state AS "state",
          i.terminal_outcome AS "terminalOutcome",
          to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
          to_char(i.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
          COUNT(f.event_id)::integer AS "fillCount",
          COUNT(be.event_id)::integer AS "brokerEventFillCount",
          COALESCE(SUM(f.quantity_atoms), 0)::text AS "filledQuantityAtoms",
          COALESCE(SUM(f.quantity_atoms * f.price_atoms), 0)::text AS "fillNotionalQtyPriceSum",
          to_char(MIN(be.occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "firstFillAt",
          to_char(MAX(be.occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastFillAt"
        FROM autonomous_cycles c
        JOIN intents i
          ON i.cycle_id = c.cycle_id
          AND i.account_id = c.account_id
        LEFT JOIN fills f
          ON f.intent_id = i.intent_id
          AND f.account_id = i.account_id
          AND f.symbol = i.symbol
          AND f.side = i.side
          AND f.client_order_id = i.client_order_id
        LEFT JOIN broker_events be
          ON be.event_id = f.event_id
          AND be.account_id = f.account_id
        WHERE c.account_id = ${accountId}
          AND c.execution_session_date = ${sessionDate}::date
          AND c.strategy_name = 'jev'
        GROUP BY
          i.cycle_id,
          i.intent_id,
          i.decision_hash,
          i.symbol,
          i.side,
          i.quantity_atoms,
          i.state,
          i.terminal_outcome,
          i.created_at,
          i.updated_at
        ORDER BY i.created_at, i.intent_id
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DbIntentExecutionRowSchema))))

      const cycleById = new Map<string, CycleContextInput>()
      const decisionByCycleId = new Map<string, DecisionContextInput>()
      for (const row of cycleDecisionRows) {
        cycleById.set(row.cycleId, {
          cycleId: row.cycleId,
          sessionDate: row.sessionDate,
          strategyProtocolHash: row.strategyProtocolHash,
          state: row.state,
          terminalReason: row.terminalReason,
          decisionHash: row.cycleDecisionHash,
          createdAt: row.createdAt,
          terminalAt: row.terminalAt,
        })
        decisionByCycleId.set(row.cycleId, {
          schemaVersion: row.decisionSchemaVersion,
          decisionHash: row.decisionHash,
          strategyDecisionHash: row.strategyDecisionHash,
          recordedAt: row.decisionRecordedAt,
          observedAt: row.observedAt,
          decidedAt: row.decidedAt,
          snapshotId: row.snapshotId ?? null,
          authorityGenerationHash: row.authorityGenerationHash ?? null,
          protocolSchemaVersion: row.protocolSchemaVersion ?? null,
          equityPolicyHash: row.equityPolicyHash ?? null,
          selectedSymbols: asStringArray(row.selectedSymbols),
          entryPlanRejections: asStringRecord(row.entryPlanRejections),
          targetWeights: asNumberRecord(row.targetWeights),
          exitPolicyPlans: isRecord(row.exitPolicyPlans) ? row.exitPolicyPlans : null,
          orderedIntentIds: asStringArray(row.orderedIntentIds),
          batchRequestIds: asStringArray(row.batchRequestIds),
          batchRequestedCandidates: asBatchRequestedCandidates(row.batchRequestedCandidates),
          targetPlanStatus: row.targetPlanStatus,
          targetPlanReason: row.targetPlanReason,
          batchId: row.batchId,
          batchExpiresAt: row.batchExpiresAt,
          batchCompletedAt: row.batchCompletedAt,
          batchResultHash: row.batchResultHash,
        })
      }

      const intentsByCycleAndDecision = new Map<string, DbIntentExecutionRow[]>()
      for (const row of intentExecutionRows) {
        const key = `${row.cycleId}\u0000${row.decisionHash}`
        const existing = intentsByCycleAndDecision.get(key)
        if (existing === undefined) {
          intentsByCycleAndDecision.set(key, [row])
        } else {
          existing.push(row)
        }
      }

      const seenRequestCycles = new Set<string>()
      const seenRequestIds = new Set<string>()
      const seenRequestCycleSymbols = new Set<string>()
      const requestRows: JevReceiptObservabilityRow[] = rawRows.map((row) => {
        const requestPayload = isRecord(row.requestPayload) ? row.requestPayload : {}
        const cycleId = asNonEmptyString(requestPayload['cycleId']) ?? ''
        const requestId = asNonEmptyString(requestPayload['requestId']) ?? ''
        const symbol = asNonEmptyString(requestPayload['symbol']) ?? ''
        if (cycleId.length > 0) seenRequestCycles.add(cycleId)
        if (requestId.length > 0) seenRequestIds.add(requestId)
        if (cycleId.length > 0 && symbol.length > 0) seenRequestCycleSymbols.add(`${cycleId}\u0000${symbol}`)
        const cycle = cycleById.get(cycleId)
        const decision = decisionByCycleId.get(cycleId)
        const strategyDecisionHash = decision?.strategyDecisionHash ?? null
        const candidateSide = extractV59CandidateAttribution(requestPayload, null).side
        const expectedSide =
          expectedOrderSideForCandidate(candidateSide) ??
          expectedOrderSideForTargetWeight(decision?.targetWeights?.[symbol])
        const matchedExecution =
          cycleId.length > 0 && strategyDecisionHash !== null && symbol.length > 0
            ? selectEntryExecution(intentsByCycleAndDecision.get(`${cycleId}\u0000${strategyDecisionHash}`), {
                symbol,
                expectedSide,
                orderedIntentIds: decision?.orderedIntentIds,
              })
            : {}
        const extracted = extractJevReceiptObservabilityRow({
          requestPayload,
          receiptPayload: isRecord(row.receiptPayload) ? row.receiptPayload : null,
          receiptHash: row.receiptHash ?? null,
          resolution: {
            status: row.resolutionStatus ?? null,
            resolutionHash: row.resolutionHash ?? null,
            receiptHash: row.resolutionReceiptHash ?? null,
            abandonedAt: row.resolutionAbandonedAt ?? null,
          },
          batch: {
            batchId: row.batchId ?? null,
            expiresAt: row.batchExpiresAt ?? null,
            completedAt: row.batchCompletedAt ?? null,
            resultHash: row.batchResultHash ?? null,
            candidateStatus: row.batchCandidateStatus ?? null,
            candidateResolutionStatus: row.batchCandidateResolutionStatus ?? null,
            candidateResolutionReceiptHash: row.batchCandidateResolutionReceiptHash ?? null,
            candidateReceiptHash: row.batchCandidateReceiptHash ?? null,
          },
          cycle,
          decision,
          execution: matchedExecution,
          observationQuotes: (row.observationQuotes ?? []).filter(
            (q): q is ObservationQuoteInput =>
              isRecord(q) && typeof q['symbol'] === 'string' && typeof q['event_at'] === 'string',
          ),
          preMarketBars: (row.preMarketBars ?? []).filter(
            (b): b is PreMarketBarInput =>
              isRecord(b) && typeof b['symbol'] === 'string' && typeof b['event_at'] === 'string',
          ),
        })
        return extracted
      })

      const noRequestCycleRows: JevReceiptObservabilityRow[] = []
      for (const row of cycleDecisionRows) {
        const cycle = cycleById.get(row.cycleId)
        if (cycle === undefined) continue
        const decision = decisionByCycleId.get(row.cycleId)
        const omittedRequests = (decision?.batchRequestedCandidates ?? []).filter(
          (candidate) => !seenRequestIds.has(candidate.requestId),
        )
        const strategyDecisionHash = decision?.strategyDecisionHash ?? null
        const cycleIntents =
          strategyDecisionHash !== null
            ? intentsByCycleAndDecision.get(`${row.cycleId}\u0000${strategyDecisionHash}`)
            : undefined
        if (!seenRequestCycles.has(row.cycleId)) {
          noRequestCycleRows.push(
            ...extractCycleWithoutRequestRows({
              cycle,
              decision,
              omittedRequests,
              resolveExecution: (symbol) =>
                selectEntryExecution(cycleIntents, {
                  symbol,
                  expectedSide: expectedOrderSideForTargetWeight(decision?.targetWeights?.[symbol]),
                  orderedIntentIds: decision?.orderedIntentIds,
                }),
            }),
          )
          continue
        }
        if (decision === undefined) continue
        const emittedOmittedSymbols = new Set<string>()
        for (const omitted of omittedRequests) {
          emittedOmittedSymbols.add(omitted.symbol)
          noRequestCycleRows.push(
            buildCycleWithoutRequestRow({
              cycle,
              decision,
              execution: undefined,
              symbol: omitted.symbol,
              requestId: omitted.requestId,
            }),
          )
        }
        const identity = resolveProtocolIdentity({
          protocolSchemaVersion: decision.protocolSchemaVersion ?? null,
          equityPolicyHash: decision.equityPolicyHash ?? null,
          strategyProtocolHash: cycle.strategyProtocolHash ?? null,
        })
        const isDeterministicV58 =
          identity.protocolSchemaVersion === 'bayn.jev.protocol.v58' &&
          Array.isArray(decision.batchRequestIds) &&
          decision.batchRequestIds.length === 0
        if (!isDeterministicV58) {
          for (const symbol of decision.selectedSymbols ?? []) {
            if (seenRequestCycleSymbols.has(`${row.cycleId}\u0000${symbol}`) || emittedOmittedSymbols.has(symbol)) {
              continue
            }
            noRequestCycleRows.push(
              buildCycleWithoutRequestRow({
                cycle,
                decision,
                execution: undefined,
                symbol,
              }),
            )
          }
        }
      }

      return buildJevReceiptObservabilityExport({
        source: 'POSTGRES_REPEATABLE_READ',
        sessionDate,
        accountBindingHash: computeAccountBindingHash(accountId),
        rows: [...requestRows, ...noRequestCycleRows],
      })
    }),
  )

export const readJevReceiptObservability = (sql: PgClient.PgClient, accountId: string, sessionDate: string) =>
  readJevReceiptObservabilityExport(sql, accountId, sessionDate).pipe(Effect.map((result) => result.rows))

const usage =
  'Usage: bun services/bayn/tools/jev/receipt-observability-export.ts (--fixture PATH | --session YYYY-MM-DD --account ID) [--format json|tsv]'

const FixtureSchema = Schema.Struct({
  sessionDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  accountBindingHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rows: Schema.Array(Schema.Unknown),
  cycles: Schema.optionalKey(Schema.Array(Schema.Unknown)),
})

const parseCycleContext = (value: unknown): CycleContextInput | undefined => {
  if (!isRecord(value)) return undefined
  const cycleId = asNonEmptyString(value['cycleId'])
  if (cycleId === null) return undefined
  return {
    cycleId,
    sessionDate: asNonEmptyString(value['sessionDate']),
    strategyProtocolHash: asNonEmptyString(value['strategyProtocolHash']),
    state: asNonEmptyString(value['state']),
    terminalReason: asNonEmptyString(value['terminalReason']),
    decisionHash: asNonEmptyString(value['decisionHash']),
    createdAt: asNonEmptyString(value['createdAt']),
    terminalAt: asNonEmptyString(value['terminalAt']),
  }
}

const parseResolutionContext = (value: unknown): ResolutionContextInput | undefined => {
  if (!isRecord(value)) return undefined
  return {
    status: asNonEmptyString(value['status']),
    resolutionHash: asNonEmptyString(value['resolutionHash']),
    receiptHash: asNonEmptyString(value['receiptHash']),
    abandonedAt: asNonEmptyString(value['abandonedAt']),
  }
}

const parseBatchContext = (value: unknown): BatchContextInput | undefined => {
  if (!isRecord(value)) return undefined
  return {
    batchId: asNonEmptyString(value['batchId']),
    expiresAt: asNonEmptyString(value['expiresAt']),
    completedAt: asNonEmptyString(value['completedAt']),
    resultHash: asNonEmptyString(value['resultHash']),
    candidateStatus: asNonEmptyString(value['candidateStatus']),
    candidateResolutionStatus: asNonEmptyString(value['candidateResolutionStatus']),
    candidateResolutionReceiptHash: asNonEmptyString(value['candidateResolutionReceiptHash']),
    candidateReceiptHash: asNonEmptyString(value['candidateReceiptHash']),
  }
}

const parseDecisionContext = (value: unknown): DecisionContextInput | undefined => {
  if (!isRecord(value)) return undefined
  return {
    schemaVersion: asNonEmptyString(value['schemaVersion']),
    decisionHash: asNonEmptyString(value['decisionHash']),
    strategyDecisionHash: asNonEmptyString(value['strategyDecisionHash']),
    recordedAt: asNonEmptyString(value['recordedAt']),
    observedAt: asNonEmptyString(value['observedAt']),
    decidedAt: asNonEmptyString(value['decidedAt']),
    snapshotId: asNonEmptyString(value['snapshotId']),
    authorityGenerationHash: asNonEmptyString(value['authorityGenerationHash']),
    protocolSchemaVersion: asNonEmptyString(value['protocolSchemaVersion']),
    equityPolicyHash: asNonEmptyString(value['equityPolicyHash']),
    selectedSymbols: asStringArray(value['selectedSymbols']),
    entryPlanRejections: asStringRecord(value['entryPlanRejections']),
    targetWeights: asNumberRecord(value['targetWeights']),
    exitPolicyPlans: isRecord(value['exitPolicyPlans']) ? value['exitPolicyPlans'] : null,
    orderedIntentIds: asStringArray(value['orderedIntentIds']),
    batchRequestIds: asStringArray(value['batchRequestIds']),
    targetPlanStatus: asNonEmptyString(value['targetPlanStatus']),
    targetPlanReason: asNonEmptyString(value['targetPlanReason']),
    batchId: asNonEmptyString(value['batchId']),
    batchExpiresAt: asNonEmptyString(value['batchExpiresAt']),
    batchCompletedAt: asNonEmptyString(value['batchCompletedAt']),
    batchResultHash: asNonEmptyString(value['batchResultHash']),
  }
}

const parseExecutionContext = (value: unknown): ExecutionContextInput | undefined => {
  if (!isRecord(value)) return undefined
  return {
    entryIntentId: asNonEmptyString(value['entryIntentId']),
    entryIntentDecisionHash: asNonEmptyString(value['entryIntentDecisionHash']),
    entryIntentSymbol: asNonEmptyString(value['entryIntentSymbol']),
    entryIntentSide: asNonEmptyString(value['entryIntentSide']),
    entryIntentState: asNonEmptyString(value['entryIntentState']),
    entryIntentTerminalOutcome: asNonEmptyString(value['entryIntentTerminalOutcome']),
    entryIntentCreatedAt: asNonEmptyString(value['entryIntentCreatedAt']),
    entryIntentUpdatedAt: asNonEmptyString(value['entryIntentUpdatedAt']),
    entryPlannedQuantityAtoms: asBigIntString(value['entryPlannedQuantityAtoms']),
    entryFillCount: asFiniteNumber(value['entryFillCount']),
    entryFilledQuantityAtoms: asBigIntString(value['entryFilledQuantityAtoms']),
    entryFillNotionalQtyPriceSum: asBigIntString(value['entryFillNotionalQtyPriceSum']),
    entryFillVwapPriceAtoms: asBigIntString(value['entryFillVwapPriceAtoms']),
    firstFillAt: asNonEmptyString(value['firstFillAt']),
    lastFillAt: asNonEmptyString(value['lastFillAt']),
  }
}

export const runJevReceiptObservabilityExport = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const print = (text: string) => Stream.run(Stream.make(`${text}\n`), stdio.stdout())
    if (argv.length === 1 && argv[0] === '--help') return yield* print(usage)
    const parsed = yield* Effect.try({
      try: () =>
        parseArgs({
          args: [...argv],
          options: {
            fixture: { type: 'string' },
            session: { type: 'string' },
            account: { type: 'string' },
            format: { type: 'string' },
          },
        }),
      catch: () => new ReceiptObservabilityError({ message: usage }),
    })
    const { fixture, session, account, format } = parsed.values
    const outputFormat = format ?? 'json'
    if (outputFormat !== 'json' && outputFormat !== 'tsv')
      return yield* new ReceiptObservabilityError({ message: usage })
    let exported: JevReceiptObservabilityExport
    if (fixture !== undefined) {
      if (session !== undefined || account !== undefined)
        return yield* new ReceiptObservabilityError({ message: usage })
      const fs = yield* FileSystem.FileSystem
      const text = yield* fs.readFileString(fixture)
      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(FixtureSchema),
        strictParseOptions,
      )(text).pipe(Effect.mapError(() => new ReceiptObservabilityError({ message: 'Invalid fixture JSON' })))
      const seenCycles = new Set<string>()
      const requestRows = decoded.rows
        .filter((entry): entry is Record<string, unknown> => isRecord(entry) && isRecord(entry['requestPayload']))
        .map((entry) => {
          const reqPayload = entry['requestPayload'] as Record<string, unknown>
          const cycle = parseCycleContext(entry['cycle'])
          const reqCycleId = asNonEmptyString(reqPayload['cycleId']) ?? cycle?.cycleId ?? ''
          if (reqCycleId.length > 0) seenCycles.add(reqCycleId)
          return extractJevReceiptObservabilityRow({
            requestPayload: reqPayload,
            receiptPayload: isRecord(entry['receiptPayload']) ? entry['receiptPayload'] : null,
            receiptHash: asNonEmptyString(entry['receiptHash']),
            cycle,
            resolution: parseResolutionContext(entry['resolution']),
            batch: parseBatchContext(entry['batch']),
            decision: parseDecisionContext(entry['decision']),
            execution: parseExecutionContext(entry['execution']),
            observationQuotes: Array.isArray(entry['observationQuotes'])
              ? (entry['observationQuotes'].filter(
                  (q): q is ObservationQuoteInput =>
                    isRecord(q) && typeof q['symbol'] === 'string' && typeof q['event_at'] === 'string',
                ) as ObservationQuoteInput[])
              : undefined,
            preMarketBars: Array.isArray(entry['preMarketBars'])
              ? (entry['preMarketBars'].filter(
                  (b): b is PreMarketBarInput =>
                    isRecord(b) && typeof b['symbol'] === 'string' && typeof b['event_at'] === 'string',
                ) as PreMarketBarInput[])
              : undefined,
            priorRegularCloseMicros: asBigIntString(entry['priorRegularCloseMicros']),
            regularOpenAt: asNonEmptyString(entry['regularOpenAt']),
          })
        })
      const cycleRows: JevReceiptObservabilityRow[] = []
      for (const entry of decoded.cycles ?? []) {
        if (!isRecord(entry)) continue
        const cycle = parseCycleContext(entry['cycle'] ?? entry)
        if (cycle === undefined || seenCycles.has(cycle.cycleId)) continue
        cycleRows.push(
          ...extractCycleWithoutRequestRows({
            cycle,
            decision: parseDecisionContext(entry['decision']),
            execution: parseExecutionContext(entry['execution']),
          }),
        )
      }
      exported = buildJevReceiptObservabilityExport({
        source: 'FIXTURE',
        sessionDate: decoded.sessionDate ?? null,
        accountBindingHash: decoded.accountBindingHash ?? null,
        rows: [...requestRows, ...cycleRows],
      })
    } else {
      if (
        session === undefined ||
        account === undefined ||
        !Schema.is(IsoDateSchema)(session) ||
        !Schema.is(StrictNonEmptyStringSchema)(account)
      )
        return yield* new ReceiptObservabilityError({ message: usage })
      const config = yield* researchReaderConfig
      exported = yield* Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* readJevReceiptObservabilityExport(sql, account, session)
      }).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- CLI owns read-only DB pool
        Effect.provide(PostgresClientLive({ operationTimeoutMs: 30_000, postgres: config })),
      )
    }
    yield* print(
      outputFormat === 'tsv'
        ? renderJevReceiptObservabilityTsv(exported.rows)
        : renderJevReceiptObservabilityJson(exported),
    )
  })

if (import.meta.main)
  NodeRuntime.runMain(
    runJevReceiptObservabilityExport(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError(cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI owns filesystem and stdout resources
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )
