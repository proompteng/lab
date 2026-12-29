import { Schema } from 'effect'

import { OrderSide, OrderStatus, TerminalOutcome } from '@/src/execution/contracts'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema as Count,
  Sha256Schema,
  SignalRowSymbolSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcSourceTimestampSchema as At,
} from '@/src/schemas'
import {
  AuditEntrySleeve,
  EntryEvidenceDriftShadowSchema,
  EntrySkipReasonSchema,
  EvidenceDriftShadowCandidateIdSchema,
  FeeSettlementStatusSchema,
  XenonEntryTagSchema,
} from '@/tools/reports/live-profitability/evidence'

export const AccountId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/))
export const Micros = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d{0,39})$/))
export const UnsignedMicros = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,39})$/))
const Decimal = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/))
const Id = StrictNonEmptyStringSchema
const Date = IsoDateSchema
const Finite = Schema.Finite
const Bool = Schema.Boolean
const Weight = Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 + 1e-9 }))
const ids = Schema.Array(Id)
const symbols = Schema.Array(SymbolSchema)
const money = Schema.NullOr(Micros)
const price = Schema.NullOr(UnsignedMicros)
const bps = Schema.NullOr(Finite)
const calendar = { openAt: At, closeAt: At }
export const SessionCalendar = Schema.Struct({ date: Date, ...calendar })

export enum AuditVerdict {
  Pass = 'PASS',
  Fail = 'FAIL',
  Insufficient = 'INSUFFICIENT_EVIDENCE',
}

export enum AuditAlert {
  NoSessionPasses = 'NO_SESSION_CONTROLLER_PASSES',
  NoCut = 'NO_ADMISSIBLE_CUT',
  CloseData = 'CLOSE_MARKET_DATA_UNAVAILABLE',
  CloseExpired = 'CLOSE_WINDOW_EXPIRED',
  Gap = 'STOP_LIMIT_GAP_THROUGH',
  TimedExit = 'MISSED_TIMED_EXIT',
  RegularClose = 'REGULAR_CLOSE_BREACH',
  LateActivity = 'POST_REGULAR_CLOSE_ACTIVITY',
  Stranded = 'NON_FLAT_EOD',
  Reconciliation = 'RECONCILIATION_DISCREPANCY',
  Working = 'WORKING_ORDERS_AT_CUT',
}

const sleeve = Schema.Union([AuditEntrySleeve, Schema.Literal('UNATTRIBUTED')])
const distribution = { samples: Count, meanBps: bps, medianBps: bps }
const Distribution = Schema.Struct(distribution)
const metrics = {
  fills: Count,
  realizedMicros: money,
  eodUnrealizedMicros: money,
  directFeesMicros: UnsignedMicros,
  unallocatedPostedFeesMicros: Micros,
  netRealizedMicros: money,
  tradedNotionalMicros: UnsignedMicros,
  annualizedTurnoverContribution: bps,
  entries: Count,
  entryFillRate: bps,
  entryFullFillRate: bps,
  collarMissRate: bps,
  entryVsSignal: Distribution,
  entryVsReference: Distribution,
  entryVsLimit: Distribution,
  protectiveStops: Count,
  observedStopCrosses: Count,
  stopLimitFillRate: bps,
  gapThroughIncidents: Count,
  timedExitBreaches: Count,
  regularCloseBreaches: Count,
  nonFlatEodPositions: Count,
  roundTrip: Distribution,
  unmeasuredRoundTrips: Count,
}
const Position = Schema.Struct({
  symbol: SymbolSchema,
  sleeve,
  regularCloseSleeve: sleeve,
  openingQuantity: Decimal,
  regularCloseQuantity: Schema.NullOr(Decimal),
  lastLedgerQuantity: Decimal,
  lastBrokerQuantity: Schema.NullOr(Decimal),
  eodUnrealizedMicros: money,
})
const LatencyMs = Schema.NullOr(Finite.check(Schema.isGreaterThanOrEqualTo(0)))
const LatencySummary = Schema.Struct({
  samples: Count,
  medianMs: LatencyMs,
  p95Ms: LatencyMs,
  maxMs: LatencyMs,
})
const EntryLatencies = Schema.Struct({
  barCloseToDecisionMs: LatencyMs,
  decisionToSubmitMs: LatencyMs,
  submitToAckMs: LatencyMs,
  ackToFirstFillMs: LatencyMs,
  fillToProtectionAckMs: LatencyMs,
  barCloseToFirstFillMs: LatencyMs,
})
const ExecutionLatencySummary = Schema.Struct({
  barCloseToDecisionMs: LatencySummary,
  decisionToSubmitMs: LatencySummary,
  submitToAckMs: LatencySummary,
  ackToFirstFillMs: LatencySummary,
  fillToProtectionAckMs: LatencySummary,
  barCloseToFirstFillMs: LatencySummary,
})
const SkipLeg = Schema.Struct({
  id: Id,
  sleeve: AuditEntrySleeve,
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  xenonTag: Schema.NullOr(XenonEntryTagSchema),
  reason: EntrySkipReasonSchema,
  stage: Schema.Literals(['PRE_SUBMIT', 'POST_SUBMIT']),
  plannedNotionalMicros: Schema.NullOr(UnsignedMicros),
  barCloseAt: Schema.NullOr(At),
  decidedAt: Schema.NullOr(At),
  detail: Schema.NullOr(Id),
})
const SkipAttribution = Schema.Struct({
  totalSkipped: Count,
  byReason: Schema.Record(StrictNonEmptyStringSchema, Count),
  byTagAndReason: Schema.Array(
    Schema.Struct({
      tag: Schema.NullOr(XenonEntryTagSchema),
      reason: EntrySkipReasonSchema,
      count: Count,
      plannedNotionalMicros: UnsignedMicros,
    }),
  ),
  legs: Schema.Array(SkipLeg),
})

const XenonPhaseSummary = Schema.Struct({
  entries: Count,
  uniqueSignals: Count,
  filledEntries: Count,
  canceledZeroFillEntries: Count,
  expiredZeroFillEntries: Count,
  rejectedEntries: Count,
  fills: Count,
  grossRealizedMicros: money,
  directFeesMicros: UnsignedMicros,
  tradedNotionalMicros: UnsignedMicros,
})
const XenonOpeningPhaseSummary = Schema.Struct({
  ...XenonPhaseSummary.fields,
  unhedgedOpeningLegs: symbols,
})
const XenonJevFilterSummary = Schema.Struct({
  rawEvaluations: Count,
  uniqueEvaluations: Count,
  byDecisionStatus: Schema.Struct({
    PLANNED: Count,
    BLOCKED: Count,
    NO_TRADE: Count,
  }),
  byPhase: Schema.Struct({
    openingBasket: Count,
    morningOverlay: Count,
    rolling: Count,
  }),
  usableAnswers: Count,
  unusableAnswers: Count,
  activePolicy: Schema.Literals(['VETO_ONLY', 'CONVICTION', 'MIXED']),
  activeAdmitted: Count,
  activeRejected: Count,
  activeRejectionsByReason: Schema.Record(StrictNonEmptyStringSchema, Count),
  counterfactualConvictionAdmitted: Count,
  counterfactualConvictionRejected: Count,
  counterfactualConvictionRejectionsByReason: Schema.Record(StrictNonEmptyStringSchema, Count),
  basketDropped: Count,
  basketDroppedByReason: Schema.Record(StrictNonEmptyStringSchema, Count),
})
const XenonP2SingleLegShadowSummary = Schema.Struct({
  basis: Schema.Literal('ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY'),
  policyHash: Schema.NullOr(Id),
  evaluatedEntries: Count,
  unevaluatedV59Entries: Count,
  retainedEntries: Count,
  droppedEntries: Count,
  revisitedFilledWindowDroppedEntries: Count,
  revisitedFilledWindowEvaluations: Count,
  droppedFilledEntries: Count,
  unattributedDroppedFilledEntries: Count,
  droppedSymbols: symbols,
  actualGrossRealizedMicros: money,
  droppedActualGrossRealizedMicros: money,
  matchedCounterfactualGrossRealizedMicros: money,
  matchedCounterfactualGrossDeltaMicros: money,
  matchedCounterfactualDirectFeesSavedMicros: Schema.NullOr(UnsignedMicros),
})
const XenonRealizedPairArmSummary = Schema.Struct({
  computable: Bool,
  retainedEntries: Count,
  droppedEntries: Count,
  droppedFilledEntries: Count,
  droppedUnfilledEntries: Count,
  unattributedDroppedFilledEntries: Count,
  droppedSymbols: symbols,
  droppedActualGrossRealizedMicros: money,
  avoidedLossGrossMicros: Schema.NullOr(UnsignedMicros),
  foregoneGainGrossMicros: Schema.NullOr(UnsignedMicros),
  counterfactualGrossRealizedMicros: money,
  counterfactualGrossDeltaMicros: money,
  directFeesSavedMicros: Schema.NullOr(UnsignedMicros),
  counterfactualModeledSessionFeesMicros: Schema.NullOr(UnsignedMicros),
  modeledSessionFeesSavedMicros: money,
  counterfactualModeled2027FeesMicros: Schema.NullOr(UnsignedMicros),
  modeled2027FeesSavedMicros: money,
  counterfactualNetHoldingPostedFeesMicros: money,
  counterfactualNetAfterModeledSessionFeesMicros: money,
  counterfactualNetAfterModeled2027FeesMicros: money,
  counterfactualGrossExcludingDominantWinnerMicros: money,
  counterfactualGrossExcludingTopSymbolMicros: money,
})
const XenonRealizedPairDeltas = Schema.Struct({
  p2OverControl: money,
  reentryOverControl: money,
  jointOverControl: money,
  jointOverP2: money,
  jointOverReentry: money,
})
const XenonRealizedPairShadowSummary = Schema.Struct({
  basis: Schema.Literal('ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY'),
  p2PolicyHash: Schema.NullOr(Id),
  reentryPolicyHash: Id,
  evaluatedV59Entries: Count,
  missingDecidedAtEntries: Count,
  unevaluatedP2Entries: Count,
  nonCausalDecisionEntries: Count,
  priorSessionCarryPositions: Count,
  residualOpenPositions: Count,
  unattributedFills: Count,
  roundTripDerivationFailed: Bool,
  preventedReentryUnblockedEntries: Count,
  p2ReentryWindowInteractionEntries: Count,
  reentryRejectionByReason: Schema.Record(StrictNonEmptyStringSchema, Count),
  dominantWinner: Schema.Struct({
    entryId: Schema.NullOr(Id),
    symbol: Schema.NullOr(SymbolSchema),
    grossRealizedMicros: money,
  }),
  actualGrossRealizedMicros: money,
  controlModeledSessionNetMicros: money,
  overlap: Schema.Struct({
    entries: Count,
    filledEntries: Count,
    symbols,
    actualGrossRealizedMicros: money,
  }),
  p2Only: XenonRealizedPairArmSummary,
  reentryOnly: XenonRealizedPairArmSummary,
  joint: XenonRealizedPairArmSummary,
  incrementalGrossDeltaMicros: XenonRealizedPairDeltas,
  incrementalModeledSessionNetDeltaMicros: XenonRealizedPairDeltas,
})
const EvidenceDriftShadowSummary = Schema.Struct({
  basis: Schema.Literal('ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY'),
  candidateId: Schema.NullOr(EvidenceDriftShadowCandidateIdSchema),
  policyHash: Schema.NullOr(Id),
  eligibleEntries: Count,
  evaluatedEntries: Count,
  unevaluatedEligibleEntries: Count,
  matchRate: Schema.NullOr(Finite),
  admittedEntries: Count,
  rejectedEntries: Count,
  rejectedByKind: Schema.Record(StrictNonEmptyStringSchema, Count),
  rejectedFilledEntries: Count,
  rejectedUnfilledEntries: Count,
  admittedUnfilledEntries: Count,
  unattributedRejectedFilledEntries: Count,
  missingAnchorEntries: Count,
  rejectedSymbols: symbols,
  actualGrossRealizedMicros: money,
  rejectedActualGrossRealizedMicros: money,
  matchedCounterfactualGrossRealizedMicros: money,
  matchedCounterfactualGrossDeltaMicros: money,
  matchedCounterfactualDirectFeesSavedMicros: Schema.NullOr(UnsignedMicros),
  unallocatedSessionPostedFeesMicros: Micros,
})
const XenonAttributionSummary = Schema.Struct({
  byPhase: Schema.Struct({
    openingBasket: XenonOpeningPhaseSummary,
    morningOverlay: XenonPhaseSummary,
    rolling: XenonPhaseSummary,
  }),
  concentration: Schema.Struct({
    symbolsWithFills: Count,
    topSymbol: Schema.NullOr(SymbolSchema),
    topSymbolGrossMicros: money,
    topSymbolShareOfGross: bps,
    grossExcludingTopSymbolMicros: money,
    netExcludingTopSymbolMicros: money,
  }),
  fees: Schema.Struct({
    directFeesMicros: UnsignedMicros,
    unallocatedPostedFeesMicros: Micros,
    pendingFees: Count,
    subScopeNetExcludesUnallocatedFees: Bool,
    feeSettlementStatus: FeeSettlementStatusSchema,
    modeledSessionDateFeesMicros: money,
    modeledResumedTaf2027FeesMicros: money,
    grossMinusModeled2027FeesMicros: money,
  }),
  jevFilter: Schema.NullOr(XenonJevFilterSummary),
  // Legacy read-only fields retained so bayn-daily-scorecard.ts --intraday-dir still decodes retained audit receipts.
  p2SingleLegShadow: Schema.optionalKey(XenonP2SingleLegShadowSummary),
  realizedPairShadow: Schema.optionalKey(XenonRealizedPairShadowSummary),
  cancellations: Schema.Struct({
    submittedEntryOrders: Count,
    filledEntryOrders: Count,
    canceledZeroFillEntryOrders: Count,
    expiredZeroFillEntryOrders: Count,
    rejectedEntryOrders: Count,
    bySymbol: Schema.Array(
      Schema.Struct({
        symbol: SymbolSchema,
        submitted: Count,
        filled: Count,
        canceledZeroFill: Count,
        expiredZeroFill: Count,
        rejected: Count,
      }),
    ),
  }),
})

const Entry = Schema.Struct({
  id: Id,
  sleeve: AuditEntrySleeve,
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  quantityAtoms: UnsignedMicros,
  signalMicros: price,
  referenceMicros: price,
  planEntryLimitMicros: Schema.optionalKey(price),
  holdMinutes: Schema.NullOr(Count),
  xenonTag: Schema.optionalKey(XenonEntryTagSchema),
  barCloseAt: Schema.optionalKey(At),
  decidedAt: Schema.optionalKey(At),
  p2SingleLegShadowSelected: Schema.optionalKey(Bool),
  p2SingleLegShadowPolicyHash: Schema.optionalKey(Id),
  p2SingleLegShadowRevisitedFilledWindow: Schema.optionalKey(Bool),
  intentTerminalOutcome: Schema.optionalKey(Schema.NullOr(Schema.Enum(TerminalOutcome))),
  evidenceDriftShadow: Schema.optionalKey(EntryEvidenceDriftShadowSchema),
  skipReason: Schema.optionalKey(EntrySkipReasonSchema),
  riskRemainingAtSubmitStartMs: Schema.optionalKey(Finite),
  latenciesMs: Schema.optionalKey(EntryLatencies),
  orderIds: ids,
  filledQuantityAtoms: UnsignedMicros,
  fullyFilled: Bool,
  collarMissed: Bool,
  versusSignalBps: bps,
  versusReferenceBps: bps,
  versusLimitBps: bps,
})
enum Feed {
  Iex = 'iex',
  Sip = 'sip',
}
enum GapSource {
  Quote = 'QUOTE',
  PositionMark = 'POSITION_MARK',
}
const Stop = Schema.Struct({
  orderId: Id,
  symbol: SymbolSchema,
  sleeve,
  status: Schema.Enum(OrderStatus),
  terminalAt: Schema.NullOr(At),
  stopMicros: price,
  limitMicros: price,
  filledQuantityAtoms: UnsignedMicros,
  fullyFilled: Bool,
  observedQuotes: Count,
  stopCrossed: Bool,
  gapThrough: Schema.NullOr(
    Schema.Union([
      Schema.Struct({
        source: Schema.Enum(GapSource).check(Schema.makeFilter((source) => source === GapSource.Quote)),
        at: At,
        feed: Schema.Enum(Feed),
        oppositePriceMicros: UnsignedMicros,
        firstObservedCrossAlreadyPastLimit: Bool,
      }),
      Schema.Struct({
        source: Schema.Enum(GapSource).check(Schema.makeFilter((source) => source === GapSource.PositionMark)),
        at: At,
        markPriceMicros: UnsignedMicros,
      }),
    ]),
  ),
})
const AuditSession = Schema.Struct({
  date: Date,
  asOf: At,
  calendar: Schema.NullOr(Schema.Struct(calendar)),
  strategyProtocolHashes: Schema.optionalKey(
    Schema.NonEmptyArray(Sha256Schema).check(
      Schema.makeFilter((hashes) => new Set(hashes).size === hashes.length, {
        expected: 'unique strategy protocol hashes',
      }),
    ),
  ),
  verdict: Schema.Enum(AuditVerdict),
  metrics: Schema.Struct(metrics),
  extraCostSensitivity: Schema.Struct({
    breakEvenBpsPerSide: bps,
    netAfterOneBpPerSideMicros: money,
  }),
  sipFillSensitivity: Schema.Struct({
    coveredFills: Count,
    coveredTradedNotionalMicros: UnsignedMicros,
    overdrawnQuoteSides: Count,
    outsideRecordedLimitFills: Count,
    excessNotionalMicros: Schema.NullOr(UnsignedMicros),
    touchSlippageMicros: money,
    repricedNetRealizedMicros: money,
  }),
  decisionPriceSensitivity: Schema.Struct({
    coveredFills: Count,
    coveredTradedNotionalMicros: UnsignedMicros,
    referenceSlippageMicros: money,
    repricedNetRealizedMicros: money,
  }),
  bySleeve: Schema.Array(Schema.Struct({ sleeve, ...metrics })),
  bySymbol: Schema.Array(Schema.Struct({ symbol: SymbolSchema, ...metrics })),
  byTag: Schema.optionalKey(Schema.Array(Schema.Struct({ tag: XenonEntryTagSchema, ...metrics }))),
  skipAttribution: Schema.optionalKey(SkipAttribution),
  executionLatency: Schema.optionalKey(ExecutionLatencySummary),
  xenonAttribution: Schema.optionalKey(XenonAttributionSummary),
  evidenceDriftShadow: Schema.optionalKey(EvidenceDriftShadowSummary),
  slippageGate: Schema.Struct({
    cohort: Schema.Literal('B0 (QQQ+SMH 1.4x)'),
    unmatchedFilledEntries: Count,
    ...distribution,
    roundTripBps: Schema.optionalKey(Schema.Array(Finite.check(Schema.isBetween({ minimum: -1e50, maximum: 1e50 })))),
    unmeasuredRoundTrips: Count,
    promotionBps: Schema.Literal(2.5),
    promotion: Schema.Enum(AuditVerdict),
    fullPeriodBreakevenBps: Schema.Literal(11.2),
    fullPeriodBreakeven: Schema.Enum(AuditVerdict),
    recentBreakevenBps: Schema.Literal(15.6),
    recentBreakeven: Schema.Enum(AuditVerdict),
  }),
  marketDrift: Schema.Array(
    Schema.Struct({
      symbol: SymbolSchema,
      ...distribution,
      absolute: Distribution,
      unmatchedMinutes: Count,
      conflictingMinutes: Count,
    }),
  ),
  alerts: Schema.Array(Schema.Enum(AuditAlert)),
  controller: Schema.Struct({
    passes: Count,
    window: Schema.NullOr(
      Schema.Struct({
        source: Schema.Literals(['REGULAR_SESSION', 'CONTROLLER_SCHEDULE']),
        startAt: At,
        endAt: At,
        passes: Count,
        longestGapMs: Schema.NullOr(Count),
      }),
    ),
    noAdmissibleCut: Count,
    closeMarketDataUnavailable: Count,
    closeWindowExpired: Count,
  }),
  timedExitBreaches: Schema.Array(
    Schema.Struct({ entryId: Id, sleeve, symbol: SymbolSchema, dueAt: At, flatAt: Schema.NullOr(At) }),
  ),
  regularCloseBreaches: Schema.Array(Position),
  eodNonFlat: Schema.Array(Position),
  postCloseOrderIds: ids,
  postCloseFillIds: ids,
  evidence: Schema.Struct({
    openingEquityMicros: price,
    pendingFees: Count,
    feeSettlementStatus: Schema.optionalKey(FeeSettlementStatusSchema),
    modeledSessionDateFeesMicros: Schema.optionalKey(Schema.NullOr(UnsignedMicros)),
    missingFillEvents: Count,
    unresolvedFills: Count,
    unverifiedDecisions: Count,
    unresolvedOrders: Count,
    eodEvidence: Bool,
    positionEvidence: Bool,
    brokerPositionCount: Schema.NullOr(Count),
    reconciliationAt: Schema.NullOr(At),
    positionsAt: Schema.NullOr(At),
    reconciliationExact: Schema.NullOr(Bool),
  }),
  positions: Schema.Array(Position),
  entries: Schema.Array(Entry),
  protectiveStops: Schema.Array(Stop),
})
export const AuditReceipt = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.live-profitability-audit.v4'),
  sessions: Schema.Array(AuditSession),
})
export type AuditSession = typeof AuditSession.Type

export const auditAwaitingFeePosting = (audit: AuditSession): boolean => {
  if (audit.evidence.pendingFees > 0) return false
  if (audit.evidence.feeSettlementStatus !== undefined) return audit.evidence.feeSettlementStatus === 'AWAITING_POSTING'
  const fees = audit.xenonAttribution?.fees
  if (fees?.feeSettlementStatus !== 'SETTLED_NO_POSTED_FEES') return fees?.feeSettlementStatus === 'AWAITING_POSTING'
  // Older Xenon receipts did not distinguish an unposted estimate from a verified zero.
  return (
    audit.metrics.fills > 0 &&
    BigInt(audit.metrics.directFeesMicros) === 0n &&
    BigInt(audit.metrics.unallocatedPostedFeesMicros) === 0n &&
    BigInt(fees.modeledSessionDateFeesMicros ?? '0') > 0n
  )
}

export const auditFeesUnverified = (audit: AuditSession): boolean => {
  const status = audit.evidence.feeSettlementStatus ?? audit.xenonAttribution?.fees.feeSettlementStatus
  return (
    audit.evidence.pendingFees > 0 ||
    status === 'PENDING' ||
    status === 'UNSETTLED_EOD' ||
    auditAwaitingFeePosting(audit)
  )
}

const NullableId = Schema.NullOr(Id)
export const ExecutionQualityFillSlippageRow = Schema.Struct({
  sessionDate: Date,
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  strategyName: NullableId,
  strategyParameterSchemaVersion: NullableId,
  fillCount: Count,
  totalNotionalMicros: UnsignedMicros,
  totalFillFeeMicros: Micros,
  limitBenchmarkFillCount: Count,
  limitPriceImprovementBps: bps,
  limitPriceImprovementMicros: Finite,
  limitBenchmarkNotionalMicros: Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  referenceBenchmarkFillCount: Count,
  referenceSlippageBps: bps,
  referenceSlippageMicros: Finite,
  referenceBenchmarkNotionalMicros: Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  fillFeeBps: bps,
})
export type ExecutionQualityFillSlippageRow = typeof ExecutionQualityFillSlippageRow.Type

export const ExecutionQualityOrderChurnRow = Schema.Struct({
  sessionDate: Date,
  symbol: SymbolSchema,
  strategyName: NullableId,
  strategyParameterSchemaVersion: NullableId,
  orderCount: Count,
  filledOrders: Count,
  canceledOrders: Count,
  expiredOrders: Count,
  rejectedOrders: Count,
  partiallyExecutedOrders: Count,
  intentOrderCount: Count,
  filledIntents: Count,
  cancelRatio: bps,
  partialFillRate: bps,
  ordersPerFilledIntent: bps,
})
export type ExecutionQualityOrderChurnRow = typeof ExecutionQualityOrderChurnRow.Type

export const ExecutionQualityWindowFilledIntentsByGroup = Schema.Struct({
  strategyName: NullableId,
  symbol: SymbolSchema,
  filledIntents: Count,
})
export type ExecutionQualityWindowFilledIntentsByGroup = typeof ExecutionQualityWindowFilledIntentsByGroup.Type

const uniqueStrategySymbols = (rows: readonly { readonly strategyName: string | null; readonly symbol: string }[]) =>
  new Set(rows.map(({ strategyName, symbol }) => `${strategyName === null ? 'null' : `id:${strategyName}`}\0${symbol}`))
    .size === rows.length

export const ExecutionQualityWindowFilledIntents = Schema.Struct({
  overall: Count,
  byStrategySymbol: Schema.Array(ExecutionQualityWindowFilledIntentsByGroup).check(
    Schema.makeFilter(uniqueStrategySymbols, {
      expected: 'unique (strategyName, symbol) window filled-intent counts',
    }),
  ),
})
export type ExecutionQualityWindowFilledIntents = typeof ExecutionQualityWindowFilledIntents.Type

export const ExecutionQualityPostedFeeRow = Schema.Struct({
  sessionDate: Date,
  postedFeeDebitMicros: Micros,
  postedCoinCostMicros: UnsignedMicros,
  pendingFeeCount: Count,
  // An accrual or missing source time leaves the crypto count for a New York execution date unknown.
  cryptoFeeCount: Schema.NullOr(Count),
})
export type ExecutionQualityPostedFeeRow = typeof ExecutionQualityPostedFeeRow.Type

const uniqueSessionDates = (rows: readonly { readonly sessionDate: string }[]) =>
  new Set(rows.map(({ sessionDate }) => sessionDate)).size === rows.length

export const ExecutionQualityInput = Schema.Struct({
  windowSessions: Count,
  fillSlippage: Schema.Array(ExecutionQualityFillSlippageRow),
  orderChurn: Schema.Array(ExecutionQualityOrderChurnRow),
  windowFilledIntents: Schema.optionalKey(ExecutionQualityWindowFilledIntents),
  postedFees: Schema.optionalKey(
    Schema.Array(ExecutionQualityPostedFeeRow).check(
      Schema.makeFilter(uniqueSessionDates, {
        expected: 'unique sessionDate posted fee rows',
      }),
    ),
  ),
})
export type ExecutionQualityInput = typeof ExecutionQualityInput.Type

// Standalone wire contract of the read-only SIP verifier (#16399). No runtime import from the shadow lane.
const Summary = Schema.Struct({ count: Count, median: bps, p75: bps, p95: bps })
const FeedReport = Schema.Struct({
  expectedBars: Count,
  barCount: Count,
  barCoverage: Weight,
  quoteCount: Count,
  spreadBps: Summary,
  crossedQuotes: Count,
  lockedQuotes: Count,
  oneSidedQuotes: Count,
  staleQuotes: Count,
  staleQuoteRate: Schema.NullOr(Weight),
  barIngestLatencyMs: Summary,
  quoteIngestLatencyMs: Summary,
})
const feedReports = { iex: FeedReport, sip: FeedReport, barCloseDivergenceBps: Summary }
export const SipReceipt = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.sip-shadow-parity-report.v1'),
  session: SessionCalendar,
  expectedMinutes: Count,
  universe: Schema.Struct({
    id: Id,
    expectedHash: Sha256Schema,
    observedHash: Sha256Schema,
    observedCount: Count,
    missing: Schema.Array(SignalRowSymbolSchema),
    unexpected: Schema.Array(SignalRowSymbolSchema),
    mismatchedSipRows: Count,
  }),
  gate: Schema.Struct({
    pass: Bool,
    checks: Schema.Array(
      Schema.Struct({ id: Id, pass: Bool, criterion: Id, actual: Schema.NullOr(Schema.Union([Id, Finite])) }),
    ),
  }),
  pooled: Schema.Struct(feedReports),
  commonSymbolSpreads: Schema.Struct({ symbols, iex: Summary, sip: Summary, medianSpreadCompressionBps: bps }),
  bySymbol: Schema.Array(Schema.Struct({ symbol: SymbolSchema, ...feedReports, medianSpreadCompressionBps: bps })),
})
export type SipReceipt = typeof SipReceipt.Type

export const QualificationFile = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.multi-horizon-qualification-evidence.v1'),
  paperAccountSha256: Sha256Schema,
  policy: Schema.Literal('bayn.intraday-alpha-policy.v3'),
  protocolSha256: Sha256Schema,
  calendarSourceSha256: Sha256Schema,
  riskCostPolicySha256: Sha256Schema,
  calendar: Schema.Array(SessionCalendar).check(Schema.isMinLength(1)),
  proofs: Schema.Array(
    Schema.Struct({
      date: Date,
      auditSessionSha256: Sha256Schema,
      sourceSha256: Sha256Schema,
      intradayPeakGrossMicros: UnsignedMicros,
      riskCostMicros: UnsignedMicros,
      stopEvidenceComplete: Bool,
    }),
  ),
})
