import { Data, Redacted, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema as Count,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
} from '@/src/schemas'
import { EquityKTrancheShadowReceiptSchema } from '@/tools/equity-ktranche-runner/receipt'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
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
const ScorecardReceipt = Schema.Struct({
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
    slippage: Schema.Union([
      Schema.Struct({
        ...Distribution.fields,
        cohort: Schema.Literal('JEV_V49'),
        strategyProtocol: Schema.NullOr(Schema.Literal(jevPrograms.JEV_V49.strategyProtocol)),
      }),
      Schema.Struct({
        ...Distribution.fields,
        cohort: Schema.Literal('JEV_V50'),
        strategyProtocol: Schema.NullOr(Schema.Literal(jevPrograms.JEV_V50.strategyProtocol)),
      }),
      Schema.Struct({
        ...Distribution.fields,
        cohort: Schema.Literal('JEV_V51'),
        strategyProtocol: Schema.NullOr(Schema.Literal(jevPrograms.JEV_V51.strategyProtocol)),
      }),
      Schema.Struct({
        ...Distribution.fields,
        cohort: Schema.Literal('JEV_V52'),
        strategyProtocol: Schema.NullOr(Schema.Literal(jevPrograms.JEV_V52.strategyProtocol)),
      }),
      Schema.Struct({
        ...Distribution.fields,
        cohort: Schema.Literal('JEV_V53'),
        strategyProtocol: Schema.NullOr(Schema.Literal(jevPrograms.JEV_V53.strategyProtocol)),
      }),
      Schema.Struct({
        ...Distribution.fields,
        cohort: Schema.Literal('JEV_V54'),
        strategyProtocol: Schema.NullOr(Schema.Literal(jevPrograms.JEV_V54.strategyProtocol)),
      }),
      Schema.Struct({
        ...Distribution.fields,
        cohort: Schema.Literal('JEV_V55'),
        strategyProtocol: Schema.NullOr(Schema.Literal(jevPrograms.JEV_V55.strategyProtocol)),
      }),
      Schema.Struct({
        ...Distribution.fields,
        promotionBps: Schema.Literal(2.5),
        breakevenBps: Schema.Literal(11.2),
        medianBelowBreakeven: Schema.NullOr(Bool),
        meanBelowBreakeven: Schema.NullOr(Bool),
      }),
    ]),
    gapThroughCount: Count,
    noAdmissibleCutCount: Count,
    eodStrandedCount: Count,
  }),
  equityKTranche: Schema.optionalKey(Schema.NullOr(EquityKTrancheScorecardSummary)),
  executionQuality: Schema.optionalKey(Schema.NullOr(ExecutionQualityScorecardSummary)),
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
