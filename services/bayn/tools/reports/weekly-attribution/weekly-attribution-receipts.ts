import { Data, Redacted, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema as Count,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
} from '@/src/schemas'
import { EquityKTrancheShadowReceiptSchema } from '@/tools/equity-ktranche-runner/receipt'
import { jevProgramForHash, jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { Gate } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import {
  AccountId,
  AuditReceipt,
  Micros,
  UnsignedMicros,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

export class WeeklyAttributionError extends Data.TaggedError('WeeklyAttributionError')<{
  readonly message: string
  readonly cause: Redacted.Redacted<unknown>
}> {}

export const attributionError = (message: string, cause: unknown) =>
  new WeeklyAttributionError({ message, cause: Redacted.make(cause) })

export const receiptHash = (value: unknown) =>
  canonicalHashV1Result(value).pipe(
    Result.mapError((cause) => attributionError('Cannot hash attribution evidence', cause)),
  )

const Bool = Schema.Boolean
const Text = StrictNonEmptyStringSchema
const Date = IsoDateSchema
const Money = Schema.NullOr(Micros)
const FiniteOrNull = Schema.NullOr(Schema.Finite)
const Distribution = Schema.Struct({ samples: Count, meanBps: FiniteOrNull, medianBps: FiniteOrNull })

const EquityKTrancheSessionSummary = Schema.Struct({
  experimentId: EquityKTrancheShadowReceiptSchema.fields.experimentId,
  profile: EquityKTrancheShadowReceiptSchema.fields.profile,
  mode: EquityKTrancheShadowReceiptSchema.fields.mode,
  authority: EquityKTrancheShadowReceiptSchema.fields.authority,
  trancheState: EquityKTrancheShadowReceiptSchema.fields.trancheState,
  priorTrancheCount: EquityKTrancheShadowReceiptSchema.fields.priorTrancheCount,
  targetTrancheCount: EquityKTrancheShadowReceiptSchema.fields.targetTrancheCount,
  policyHash: Sha256Schema,
  planSha256: Sha256Schema,
  sessionDate: Date,
  sessionIndex: Schema.NullOr(Count),
  timestamp: EquityKTrancheShadowReceiptSchema.fields.timestamp,
  capitalBudgetCents: EquityKTrancheShadowReceiptSchema.fields.capitalBudgetCents,
  grossNotionalMicros: EquityKTrancheShadowReceiptSchema.fields.grossNotionalMicros,
  netNotionalMicros: EquityKTrancheShadowReceiptSchema.fields.netNotionalMicros,
  longCount: EquityKTrancheShadowReceiptSchema.fields.longCount,
  shortCount: EquityKTrancheShadowReceiptSchema.fields.shortCount,
  targetCount: Count,
  wholeShares: Schema.NullOr(
    Schema.Struct({
      longCount: Count,
      shortCount: Count,
      droppedCount: Count,
      fractionalShortCount: Count,
      grossNotionalMicros: UnsignedMicros,
      netNotionalMicros: Micros,
    }),
  ),
  audit: EquityKTrancheShadowReceiptSchema.fields.audit,
})
const EquityKTrancheScorecardSummary = Schema.Struct({
  freshness: Schema.Literals(['fresh', 'stale', 'missing']),
  freshSessions: Count,
  staleReceipts: Count,
  latestSessionDate: Schema.NullOr(Date),
  latestTimestamp: Schema.NullOr(EquityKTrancheShadowReceiptSchema.fields.timestamp),
  latest: Schema.NullOr(EquityKTrancheSessionSummary),
})
const ExecutionQualityMetrics = {
  fillCount: Count,
  totalNotionalMicros: UnsignedMicros,
  totalFillFeeMicros: Micros,
  limitBenchmarkFillCount: Count,
  avgLimitPriceImprovementBps: FiniteOrNull,
  referenceBenchmarkFillCount: Count,
  avgReferenceSlippageBps: FiniteOrNull,
  avgFillFeeBps: FiniteOrNull,
  orderCount: Count,
  filledOrders: Count,
  canceledOrders: Count,
  expiredOrders: Count,
  rejectedOrders: Count,
  partiallyExecutedOrders: Count,
  intentOrderCount: Count,
  filledIntents: Schema.NullOr(Count),
  cancelRatio: FiniteOrNull,
  partialFillRate: FiniteOrNull,
  ordersPerFilledIntent: FiniteOrNull,
  replaceChurnRatio: FiniteOrNull,
}
const ExecutionQualityScorecardSummary = Schema.Struct({
  windowSessions: Count,
  observedSessions: Count,
  firstSession: Schema.NullOr(Date),
  lastSession: Schema.NullOr(Date),
  summary: Schema.Struct(ExecutionQualityMetrics),
  byStrategySymbol: Schema.Array(
    Schema.Struct({
      strategyName: Schema.NullOr(Text),
      symbol: SymbolSchema,
      sessions: Count,
      ...ExecutionQualityMetrics,
    }),
  ),
})
const LatencyMs = Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
const XenonDiagnosticsStageSummary = Schema.Struct({
  sessions: Count,
  maxP95Ms: LatencyMs,
  meanP95Ms: LatencyMs,
})
const XenonDiagnosticsScorecardSummary = Schema.Struct({
  byTag: Schema.Array(
    Schema.Struct({
      tag: Text,
      sessions: Count,
      entries: Count,
      fills: Count,
      netRealizedMicros: Money,
      tradedNotionalMicros: UnsignedMicros,
      directFeesMicros: UnsignedMicros,
      collarMissRate: FiniteOrNull,
      avgEntryVsSignalMedianBps: FiniteOrNull,
      avgRoundTripMedianBps: FiniteOrNull,
    }),
  ),
  skips: Schema.Struct({
    totalSkipped: Count,
    byReason: Schema.Record(Text, Count),
    byTagAndReason: Schema.Array(
      Schema.Struct({
        tag: Schema.NullOr(Text),
        reason: Text,
        count: Count,
        plannedNotionalMicros: UnsignedMicros,
      }),
    ),
  }),
  latency: Schema.Struct({
    barCloseToDecisionMs: XenonDiagnosticsStageSummary,
    decisionToSubmitMs: XenonDiagnosticsStageSummary,
    submitToAckMs: XenonDiagnosticsStageSummary,
    ackToFirstFillMs: XenonDiagnosticsStageSummary,
    fillToProtectionAckMs: XenonDiagnosticsStageSummary,
    barCloseToFirstFillMs: XenonDiagnosticsStageSummary,
  }),
})
const ShadowChallengerComparisonRowSchema = Schema.Struct({
  challengerId: Text,
  strategyName: Text,
  protocolSchemaVersion: Schema.NullOr(Text),
  matchedSessions: Count,
  incompleteSessions: Count,
  cumulativeLiveNetMicros: Micros,
  cumulativeChallengerNetMicros: Micros,
  cumulativeExcessNetMicros: Micros,
  meanDailyExcessBps: FiniteOrNull,
  entryFillRateDelta: FiniteOrNull,
  entryVsSignalSlippageDeltaBps: FiniteOrNull,
  roundTripSlippageDeltaBps: FiniteOrNull,
  eProcessWealth: UnsignedMicrosSchema,
  eProcessInitialWealth: UnsignedMicrosSchema,
  qualified: Bool,
  decayed: Bool,
  firstSelectionStep: Schema.NullOr(Count),
  status: Schema.Literals(['PROMOTED_SIGNAL', 'DECAYED', 'CONTINUE', 'INSUFFICIENT_DATA']),
})
const ShadowComparisonScorecardSummary = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.prospective-shadow-comparison.v1'),
  mode: Schema.Literal('shadow'),
  grantsLiveCapitalAuthority: Schema.Literal(false),
  cohortId: Text,
  totalLiveSessions: Count,
  challengers: Schema.Array(ShadowChallengerComparisonRowSchema),
  contentHash: Sha256Schema,
})

const KnownJevCohort = Schema.Literals(Object.keys(jevPrograms) as (keyof typeof jevPrograms)[])
const FutureJevCohort = Schema.String.check(Schema.isPattern(/^JEV_V(?:6\d|[7-9]\d|\d{3,})$/))
const JevCohortSlippage = Schema.Struct({
  ...Distribution.fields,
  cohort: Schema.Union([KnownJevCohort, FutureJevCohort]),
  strategyProtocol: Schema.NullOr(Sha256Schema),
}).check(
  Schema.makeFilter(
    (row) => {
      const program = jevPrograms[row.cohort as keyof typeof jevPrograms]
      return (
        program === undefined ||
        row.strategyProtocol === null ||
        jevProgramForHash(row.strategyProtocol)?.cohort === row.cohort
      )
    },
    { expected: 'Jev scorecard cohort must match its pinned strategy protocol hash' },
  ),
)
const B0Slippage = Schema.Struct({
  ...Distribution.fields,
  promotionBps: Schema.Literal(2.5),
  breakevenBps: Schema.Literal(11.2),
  medianBelowBreakeven: Schema.NullOr(Bool),
  meanBelowBreakeven: Schema.NullOr(Bool),
})

export const ScorecardReceipt = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.multi-horizon-scorecard.v1'),
  QUALIFICATION_GATE: Schema.Enum(Gate),
  blockingReasons: Schema.Array(Text),
  qualificationSha256: Schema.NullOr(Sha256Schema),
  registeredSessions: Count,
  cleanPaperSessions: Count,
  observedAuditSessions: Count,
  intraday: Schema.Struct({
    cumulativeNetMicros: Money,
    rolling20NetMicros: Money,
    cumulativeRiskAdjustedNetMicros: Money,
    slippage: Schema.Union([JevCohortSlippage, B0Slippage]),
    gapThroughCount: Count,
    noAdmissibleCutCount: Count,
    eodStrandedCount: Count,
  }),
  equityKTranche: Schema.optionalKey(Schema.NullOr(EquityKTrancheScorecardSummary)),
  executionQuality: Schema.optionalKey(Schema.NullOr(ExecutionQualityScorecardSummary)),
  xenonDiagnostics: Schema.optionalKey(Schema.NullOr(XenonDiagnosticsScorecardSummary)),
  shadowComparison: Schema.optionalKey(Schema.NullOr(ShadowComparisonScorecardSummary)),
  sessions: Schema.Array(
    Schema.Struct({
      date: Date,
      registered: Bool,
      auditSessionSha256: Schema.NullOr(Sha256Schema),
      paperProofSha256: Schema.NullOr(Sha256Schema),
      critical: Schema.Array(Text),
      missing: Schema.Array(Text),
      intradayPeakGrossMicros: Money,
      gapThroughCount: Schema.NullOr(Count),
      noAdmissibleCutCount: Schema.NullOr(Count),
      eodStrandedCount: Schema.NullOr(Count),
      equityKTranche: Schema.optionalKey(Schema.NullOr(EquityKTrancheSessionSummary)),
      sip: Schema.Struct({
        gate: Schema.Enum(Gate),
        blockingChecks: Schema.Array(Text),
        observedSymbols: Schema.optionalKey(Count),
        pooledBarCoverage: Schema.optionalKey(Schema.Finite),
        pooledQuoteIngestP95Ms: Schema.optionalKey(FiniteOrNull),
        medianSpreadCompressionBps: Schema.optionalKey(FiniteOrNull),
      }),
      iexSipDrift: AuditReceipt.fields.sessions.value.fields.marketDrift,
      cumulativeNetMicros: Money,
      rolling20NetMicros: Money,
      netMicros: Money,
      riskAdjustedNetMicros: Money,
      slippage: Distribution,
    }),
  ),
}).check(
  Schema.makeFilter(
    (card) =>
      !('cohort' in card.intraday.slippage) ||
      (card.QUALIFICATION_GATE !== Gate.Pass &&
        card.qualificationSha256 === null &&
        card.registeredSessions === 0 &&
        card.cleanPaperSessions === 0),
    { expected: 'Jev scorecards cannot attest ETF qualification' },
  ),
)

const AccountEvidence = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.weekly-attribution-evidence.v1'),
  intraday: Schema.optionalKey(Schema.Struct({ accountId: AccountId, auditSha256: Sha256Schema })),
})

export const WeeklyAttributionInput = Schema.Struct({
  audit: AuditReceipt,
  scorecard: Schema.optionalKey(ScorecardReceipt),
  accountEvidence: Schema.optionalKey(AccountEvidence),
})
