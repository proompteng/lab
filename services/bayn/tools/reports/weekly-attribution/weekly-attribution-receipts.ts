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
  summary: Schema.Struct({
    ...ExecutionQualityMetrics,
    postedFeeDebitMicros: Schema.optionalKey(Money),
    postedCoinCostMicros: Schema.optionalKey(Money),
    pendingPostedFeeCount: Schema.optionalKey(Schema.NullOr(Count)),
    unverifiedFeeDateCount: Schema.optionalKey(Schema.NullOr(Count)),
    observedFeeMicros: Schema.optionalKey(Money),
    cryptoCashAccrualsUnverified: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    totalFeeMicros: Schema.optionalKey(Money),
    avgTotalFeeBps: Schema.optionalKey(FiniteOrNull),
  }),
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
  attribution: Schema.optionalKey(
    Schema.Struct({
      sessions: Count,
      phaseGrossMicros: Schema.Struct({
        openingBasket: Money,
        morningOverlay: Money,
        rolling: Money,
      }),
      unhedgedOpeningLegCount: Count,
      concentration: Schema.Struct({
        topSymbol: Schema.NullOr(SymbolSchema),
        topSymbolGrossMicros: Money,
        topSymbolShareOfGross: FiniteOrNull,
        grossExcludingTopSymbolMicros: Money,
      }),
      cancellations: Schema.Struct({
        submittedEntryOrders: Count,
        filledEntryOrders: Count,
        canceledZeroFillEntryOrders: Count,
        expiredZeroFillEntryOrders: Count,
        rejectedEntryOrders: Count,
      }),
      modeledResumedTaf2027FeesMicros: Money,
      jevFilter: Schema.NullOr(
        Schema.Struct({
          rawEvaluations: Count,
          uniqueEvaluations: Count,
          usableAnswers: Count,
          unusableAnswers: Count,
          activeAdmitted: Count,
          activeRejected: Count,
          counterfactualConvictionAdmitted: Count,
          counterfactualConvictionRejected: Count,
          basketDropped: Count,
        }),
      ),
    }),
  ),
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
  netExcludingBestThreeMicros: Money,
  excessExcludingBestThreeMicros: Money,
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
  schemaVersion: Schema.Literal('bayn.prospective-shadow-comparison.v2'),
  mode: Schema.Literal('shadow'),
  grantsLiveCapitalAuthority: Schema.Literal(false),
  cohortId: Text,
  totalLiveSessions: Count,
  challengers: Schema.Array(ShadowChallengerComparisonRowSchema),
  contentHash: Sha256Schema,
})

const KnownJevCohort = Schema.Literals(Object.keys(jevPrograms) as (keyof typeof jevPrograms)[])
const FutureJevCohort = Schema.String.check(Schema.isPattern(/^JEV_V(?:6\d|[7-9]\d|\d{3,})$/))
const JevCohortId = Schema.Union([KnownJevCohort, FutureJevCohort])
const ProtocolCohortSummary = Schema.Struct({
  cohort: JevCohortId,
  strategyProtocol: Schema.NullOr(Sha256Schema),
  strategyProtocolHashes: Schema.Array(Sha256Schema),
  dates: Schema.Array(Date),
  sessions: Count,
  zeroFillSessions: Count,
  settledSessions: Count,
  fills: Count,
  grossRealizedMicros: Money,
  feesMicros: Money,
  netRealizedMicros: Money,
  tradedNotionalMicros: UnsignedMicros,
  slippage: Distribution,
})
const JevCohortSlippage = Schema.Struct({
  ...Distribution.fields,
  cohort: JevCohortId,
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
  executionQuality: Schema.optionalKey(Schema.NullOr(ExecutionQualityScorecardSummary)),
  xenonDiagnostics: Schema.optionalKey(Schema.NullOr(XenonDiagnosticsScorecardSummary)),
  protocolCohorts: Schema.optionalKey(Schema.Array(ProtocolCohortSummary)),
  // Legacy read-only field retained so bayn-weekly-attribution-report.ts still decodes older scorecards.
  shadowComparison: Schema.optionalKey(Schema.NullOr(ShadowComparisonScorecardSummary)),
  sessions: Schema.Array(
    Schema.Struct({
      date: Date,
      registered: Bool,
      auditSessionSha256: Schema.NullOr(Sha256Schema),
      paperProofSha256: Schema.NullOr(Sha256Schema),
      strategyProtocolHashes: Schema.optionalKey(Schema.Array(Sha256Schema)),
      critical: Schema.Array(Text),
      missing: Schema.Array(Text),
      intradayPeakGrossMicros: Money,
      gapThroughCount: Schema.NullOr(Count),
      noAdmissibleCutCount: Schema.NullOr(Count),
      eodStrandedCount: Schema.NullOr(Count),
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
