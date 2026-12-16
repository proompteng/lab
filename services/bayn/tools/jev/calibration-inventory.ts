import { fileURLToPath } from 'node:url'
import type { PgClient } from '@effect/sql-pg'
import { Data, Effect, FileSystem, Result, Schema } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { databaseUtcInstant } from '@/src/db/clock'
import { decodeExecutionCycleClosureResult } from '@/src/db/execution-cycle-closure'
import {
  Authority,
  NativeProtectionSchema,
  OrderSide,
  OrderType,
  TimeInForce,
  intentPlanSchemaVersion,
} from '@/src/execution/contracts'
import { makeExecutionIntentFromDecodedPlan, type IntentPlan } from '@/src/execution/intents/domain'
import { legacyExecutionAuthorityToken } from '@/src/execution/legacy-wire'
import { CycleDecisionJsonRow } from '@/src/forward-performance/postgres/model'
import { verifyPerformanceDecisionJson } from '@/src/forward-performance/postgres/projection'
import { canonicalHashV1Result } from '@/src/hash'
import { retainedJevProtocolV44Document, jevBehaviorHash } from '@/src/jev/protocol'
import { isContinuousMarket } from '@/src/market-hours'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcDatabaseInstantSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import type { ExecutionDecisionDocument, RecordedExecutionDecisionDocument } from '@/src/shadow-decision-contract'

export const calibrationInventorySchemaVersion = 'bayn.jev-calibration-inventory.v1' as const
export const calibrationInventoryDevelopmentCutoffDate = '2026-12-07' as const
export const calibrationInventoryDevelopmentCutoffUtc = '2026-12-07T00:00:00.000Z' as const
export const calibrationInventorySqlPath = fileURLToPath(new URL('./calibration-inventory.sql', import.meta.url))

const expectedParameterHash = Result.getOrThrow(canonicalHashV1Result(retainedJevProtocolV44Document))
const expectedProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: expectedParameterHash,
    parameterSchemaVersion: retainedJevProtocolV44Document.schemaVersion,
  }),
)

const beginMarker = '-- BEGIN CALIBRATION_INVENTORY_QUERY'
const endMarker = '-- END CALIBRATION_INVENTORY_QUERY'
const decisionFetchBatchSize = 4

export enum CalibrationVerificationLevel {
  SqlWitnessOnly = 'SQL_WITNESS_ONLY',
  CanonicalVerified = 'CANONICAL_VERIFIED',
}

export enum CalibrationInventoryStatus {
  Measured = 'MEASURED',
  UnmeasuredNoFilledEntries = 'UNMEASURED_NO_FILLED_ENTRIES',
  UnmeasuredRowLimit = 'UNMEASURED_ROW_LIMIT',
  UnmeasuredUnsupportedMarketSession = 'UNMEASURED_UNSUPPORTED_MARKET_SESSION',
  InvalidScope = 'INVALID_SCOPE',
}

export enum CalibrationNativeOutcome {
  NativeTarget = 'NATIVE_TARGET',
  NativeStop = 'NATIVE_STOP',
  Unknown = 'UNKNOWN',
}

export enum CalibrationNativeOutcomeDetail {
  NativeTarget = 'NATIVE_TARGET',
  NativeStop = 'NATIVE_STOP',
  UnknownApplicationExit = 'UNKNOWN_APPLICATION_EXIT',
  UnknownMixedOrPartialExit = 'UNKNOWN_MIXED_OR_PARTIAL_EXIT',
  UnknownNoObservedExit = 'UNKNOWN_NO_OBSERVED_EXIT',
  UnknownInvalidClockOrParent = 'UNKNOWN_INVALID_CLOCK_OR_PARENT',
}

export enum CalibrationCashFeeStatus {
  PostedAccountLevel = 'POSTED_ACCOUNT_LEVEL',
  PartialUnposted = 'PARTIAL_UNPOSTED',
  UnknownNoFeeRows = 'UNKNOWN_NO_FEE_ROWS',
}

export enum CalibrationV44FailureReason {
  NonV44AuthorityGeneration = 'NON_V44_AUTHORITY_GENERATION',
  QualificationLineageMismatch = 'QUALIFICATION_LINEAGE_MISMATCH',
  RiskPolicyLineageMismatch = 'RISK_POLICY_LINEAGE_MISMATCH',
  GenerationWindowMismatch = 'GENERATION_WINDOW_MISMATCH',
  AmbiguousOrMissingParentOrder = 'AMBIGUOUS_OR_MISSING_PARENT_ORDER',
  ParentOrderFillMismatch = 'PARENT_ORDER_FILL_MISMATCH',
  ParentMutationUnaccepted = 'PARENT_MUTATION_UNACCEPTED',
  ConflictingBracketChildIntent = 'CONFLICTING_BRACKET_CHILD_INTENT',
  UnaccountedParentFill = 'UNACCOUNTED_PARENT_FILL',
  ReconciliationUnproven = 'RECONCILIATION_UNPROVEN',
  ParentFillOutsideSessionWindow = 'PARENT_FILL_OUTSIDE_SESSION_WINDOW',
  OpeningTimeAfterFill = 'OPENING_TIME_AFTER_FILL',
  MissingShadowDecision = 'MISSING_SHADOW_DECISION',
  ShadowDecisionEnvelopeMismatch = 'SHADOW_DECISION_ENVELOPE_MISMATCH',
  ShadowDecisionBindingsMismatch = 'SHADOW_DECISION_BINDINGS_MISMATCH',
  IntentNotBoundInDecision = 'INTENT_NOT_BOUND_IN_DECISION',
  NonV44StrategyDecision = 'NON_V44_STRATEGY_DECISION',
  DecisionClockAfterFill = 'DECISION_CLOCK_AFTER_FILL',
  ExitPlanOrProtectionMismatch = 'EXIT_PLAN_OR_PROTECTION_MISMATCH',
  CanonicalDecisionUnverified = 'CANONICAL_DECISION_UNVERIFIED',
  CanonicalDecisionVerificationFailed = 'CANONICAL_DECISION_VERIFICATION_FAILED',
}

export enum CalibrationSetup {
  SupportRecovery = 'SUPPORT_RECOVERY',
  BaseBreakout = 'BASE_BREAKOUT',
  ResistanceRejection = 'RESISTANCE_REJECTION',
  BaseBreakdown = 'BASE_BREAKDOWN',
}

export class CalibrationInventoryError extends Data.TaggedError('CalibrationInventoryError')<{
  readonly operation: string
  readonly message: string
  readonly cause?: unknown
}> {}

export const CalibrationInventoryScopeSchema = Schema.Struct({
  accountId: StrictNonEmptyStringSchema,
  sessionDate: IsoDateSchema.check(
    Schema.makeFilter((value) => value < calibrationInventoryDevelopmentCutoffDate, {
      expected: `a development sessionDate strictly before ${calibrationInventoryDevelopmentCutoffDate}`,
    }),
  ),
})
export type CalibrationInventoryScope = typeof CalibrationInventoryScopeSchema.Type

export const parseCalibrationInventoryScope = (
  input: unknown,
): Result.Result<CalibrationInventoryScope, CalibrationInventoryError> =>
  Schema.decodeUnknownResult(
    CalibrationInventoryScopeSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(
      (cause) =>
        new CalibrationInventoryError({
          operation: 'scope',
          message: `Calibration inventory requires a non-empty accountId and a valid sessionDate strictly before ${calibrationInventoryDevelopmentCutoffDate}`,
          cause,
        }),
    ),
  )

export const extractParameterizedCalibrationInventorySql = (
  scriptText: string,
): Result.Result<string, CalibrationInventoryError> => {
  const start = scriptText.indexOf(beginMarker)
  const end = scriptText.indexOf(endMarker)
  if (start < 0 || end < 0 || end <= start) {
    return Result.fail(
      new CalibrationInventoryError({
        operation: 'sql',
        message: 'Calibration inventory SQL markers are missing or malformed',
      }),
    )
  }
  const body = scriptText
    .slice(start + beginMarker.length, end)
    .trim()
    .replace(/;\s*$/, '')
  if (!/^WITH\b/i.test(body)) {
    return Result.fail(
      new CalibrationInventoryError({
        operation: 'sql',
        message: 'Calibration inventory SQL body must begin with a read-only WITH query',
      }),
    )
  }
  const parameterized = body.replaceAll(":'account_id'", '$1').replaceAll(":'session_date'", '$2')
  if (!parameterized.includes('$1') || !parameterized.includes('$2')) {
    return Result.fail(
      new CalibrationInventoryError({
        operation: 'sql',
        message: 'Calibration inventory SQL must bind both account_id ($1) and session_date ($2)',
      }),
    )
  }
  if (/:'[A-Za-z0-9_]+'/.test(parameterized)) {
    return Result.fail(
      new CalibrationInventoryError({
        operation: 'sql',
        message: 'Calibration inventory SQL contains an unreplaced psql variable',
      }),
    )
  }
  return Result.succeed(parameterized)
}

export const JevCalibrationInventoryCohortSchema = Schema.Struct({
  authorityGenerationHash: Sha256Schema,
  strategyName: Schema.NullOr(StrictNonEmptyStringSchema),
  protocolSchemaVersion: Schema.NullOr(StrictNonEmptyStringSchema),
  protocolHash: Schema.NullOr(Sha256Schema),
  brokerEnvironment: Schema.NullOr(Schema.Enum(BrokerEnvironment)),
  generationIsExactV44: Schema.Boolean,
  observedParentFillEntries: NonNegativeIntegerSchema,
  sqlWitnessV44CandidateEntries: NonNegativeIntegerSchema,
  exactV44ProofEntries: NonNegativeIntegerSchema,
  selectedStructuralSupportEntries: NonNegativeIntegerSchema,
  nativeTargetEntries: NonNegativeIntegerSchema,
  nativeStopEntries: NonNegativeIntegerSchema,
  nativeOutcomeUnknownEntries: NonNegativeIntegerSchema,
})

export const JevCalibrationInventoryEntrySchema = Schema.Struct({
  cycleId: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  entryIntentId: Sha256Schema,
  parentBrokerOrderId: StrictNonEmptyStringSchema,
  entryDecisionHash: Schema.NullOr(Sha256Schema),
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  setup: Schema.NullOr(Schema.Enum(CalibrationSetup)),
  proposalId: Schema.NullOr(Sha256Schema),
  sqlWitnessPassed: Schema.Boolean,
  canonicalDecisionVerified: Schema.Boolean,
  exactV44Proof: Schema.Boolean,
  v44ProofFailureReasons: Schema.Array(Schema.Enum(CalibrationV44FailureReason)),
  selectedStructuralSupport: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0.7, maximum: 1 }))),
  modeledGainMicros: Schema.NullOr(SignedMicrosSchema),
  modeledLossMicros: Schema.NullOr(SignedMicrosSchema),
  parentOrderObserved: Schema.Boolean,
  parentFillCount: PositiveIntegerSchema,
  parentFilledAtoms: PositiveMicrosSchema,
  parentAccountedWithReceipt: Schema.Boolean,
  openingPrecedesFills: Schema.Boolean,
  parentPrecedesClosingFills: Schema.NullOr(Schema.Boolean),
  nativeOutcome: Schema.Enum(CalibrationNativeOutcome),
  nativeOutcomeDetail: Schema.Enum(CalibrationNativeOutcomeDetail),
  closingFillCount: NonNegativeIntegerSchema,
  rejectedClosingFillCount: NonNegativeIntegerSchema,
  closingFilledAtoms: UnsignedMicrosSchema,
  closingAccountedWithReceipt: Schema.NullOr(Schema.Boolean),
  directFillFeesVerified: Schema.Boolean,
  directParentFeeMicros: Schema.NullOr(PositiveMicrosSchema),
  directClosingFeeMicros: Schema.NullOr(PositiveMicrosSchema),
  realizedPnlMicros: Schema.NullOr(SignedMicrosSchema),
  firstParentFillAt: UtcOrderTimestampSchema,
  firstClosingFillAt: Schema.NullOr(UtcOrderTimestampSchema),
})
export type JevCalibrationInventoryEntry = typeof JevCalibrationInventoryEntrySchema.Type

export const JevCalibrationInventorySchema = Schema.Struct({
  schemaVersion: Schema.Literal(calibrationInventorySchemaVersion),
  verificationLevel: Schema.Enum(CalibrationVerificationLevel),
  sessionDate: IsoDateSchema,
  accountBindingHash: Schema.NullOr(Sha256Schema),
  sessionStartAtUtc: Schema.NullOr(UtcInstantSchema),
  sessionEndAtExclusiveUtc: Schema.NullOr(UtcInstantSchema),
  developmentCutoffUtc: Schema.Literal(calibrationInventoryDevelopmentCutoffUtc),
  runtime: Schema.Struct({
    queriedAt: UtcInstantSchema,
    inRecovery: Schema.Boolean,
    currentUser: StrictNonEmptyStringSchema,
    transactionReadOnly: Schema.Literals(['on', 'off']),
  }),
  protocol: Schema.Struct({
    strategyName: Schema.Literal('jev'),
    schemaVersion: Schema.Literal('bayn.jev.protocol.v44'),
    behaviorHash: Schema.Literal('76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'),
    parameterHash: Schema.Literal('ba1bf25a3c184102bb0243ee2311cd76406a952f48533d7e4bfe1dd04c80e2b3'),
    protocolHash: Schema.Literal('a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1'),
  }),
  marketSessionEvidence: Schema.Struct({
    supportedMarketScope: Schema.Literal('EQUITY_NY_SESSION_ONLY'),
    equitySessionCycles: NonNegativeIntegerSchema,
    continuousCryptoCycles: NonNegativeIntegerSchema,
    unknownCalendarCycles: NonNegativeIntegerSchema,
    continuousCryptoFilledEntries: NonNegativeIntegerSchema,
    cryptoSymbolInEquityCycleEntries: NonNegativeIntegerSchema,
  }),
  bounds: Schema.Struct({
    maxCandidateCycles: PositiveIntegerSchema,
    maxFilledEntryRoots: PositiveIntegerSchema,
    cyclesTruncated: Schema.Boolean,
    rootsTruncated: Schema.Boolean,
    truncated: Schema.Boolean,
  }),
  status: Schema.Enum(CalibrationInventoryStatus),
  stageCounts: Schema.Struct({
    sessionCycles: NonNegativeIntegerSchema,
    sessionJevStrategyCycles: NonNegativeIntegerSchema,
    sessionExactV44ProtocolCycles: NonNegativeIntegerSchema,
    observedParentFillEntries: NonNegativeIntegerSchema,
    observedParentFillCount: NonNegativeIntegerSchema,
    accountedParentFillEntries: NonNegativeIntegerSchema,
    openingBeforeFillEntries: NonNegativeIntegerSchema,
    openingAfterFillViolationEntries: NonNegativeIntegerSchema,
    exactV44GenerationEntries: NonNegativeIntegerSchema,
    shadowDecisionsJoined: NonNegativeIntegerSchema,
    sqlWitnessV44CandidateEntries: NonNegativeIntegerSchema,
    sqlWitnessNativeTargetEntries: NonNegativeIntegerSchema,
    sqlWitnessNativeStopEntries: NonNegativeIntegerSchema,
    sqlWitnessNativeOutcomeUnknownEntries: NonNegativeIntegerSchema,
    canonicalVerifiedV44Entries: NonNegativeIntegerSchema,
    exactV44ProofEntries: NonNegativeIntegerSchema,
    nonV44OrUnprovenEntries: NonNegativeIntegerSchema,
    v44WithSelectedStructuralSupport: NonNegativeIntegerSchema,
    v44WithMissingStructuralSupport: NonNegativeIntegerSchema,
    v44NativeTargetEntries: NonNegativeIntegerSchema,
    v44NativeStopEntries: NonNegativeIntegerSchema,
    v44NativeOutcomeUnknownEntries: NonNegativeIntegerSchema,
    v44UnknownApplicationExitEntries: NonNegativeIntegerSchema,
    v44UnknownMixedOrPartialEntries: NonNegativeIntegerSchema,
    v44UnknownNoObservedExitEntries: NonNegativeIntegerSchema,
    v44UnknownInvalidOrUnverifiedEntries: NonNegativeIntegerSchema,
    calibrationReadyNativeTargetEntries: NonNegativeIntegerSchema,
    calibrationReadyNativeStopEntries: NonNegativeIntegerSchema,
    calibrationReadyNativeOutcomeUnknownEntries: NonNegativeIntegerSchema,
    v44VerifiedDirectFillFeeEntries: NonNegativeIntegerSchema,
    v44UnverifiedDirectFillFeeEntries: NonNegativeIntegerSchema,
    v44WithUnknownCompleteFeeCoverage: NonNegativeIntegerSchema,
  }),
  feeCoverage: Schema.Struct({
    sessionCashFeeStatus: Schema.Enum(CalibrationCashFeeStatus),
    observedCashFeeRows: NonNegativeIntegerSchema,
    postedCashFeeRows: NonNegativeIntegerSchema,
    unpostedCashFeeRows: NonNegativeIntegerSchema,
    postedCashFeeSignedMicros: Schema.NullOr(SignedMicrosSchema),
    observedCryptoFeeActivityRows: NonNegativeIntegerSchema,
    observedCryptoInventoryDebitRows: NonNegativeIntegerSchema,
    v44VerifiedDirectParentFeeMicros: Schema.NullOr(PositiveMicrosSchema),
    v44VerifiedDirectClosingFeeMicros: Schema.NullOr(PositiveMicrosSchema),
    perEntryFeeCoverage: Schema.Literal('UNKNOWN'),
    completeSessionFeeCoverage: Schema.Literal('UNKNOWN'),
    cryptoFeeCoverage: Schema.Literal('UNKNOWN'),
    feeAllocationScope: Schema.Literal('ACCOUNT_LEVEL_DAILY_NON_CRYPTO_CASH_FEES_NOT_FILL_ATTRIBUTED'),
    operatingCostCoverage: Schema.Literal('UNKNOWN'),
  }),
  cohortsByAuthorityGeneration: Schema.Array(JevCalibrationInventoryCohortSchema),
  entries: Schema.Array(JevCalibrationInventoryEntrySchema),
})
export type JevCalibrationInventory = typeof JevCalibrationInventorySchema.Type

const InventoryRowSchema = Schema.Tuple([Schema.Struct({ inventory: JevCalibrationInventorySchema })])

export const CalibrationEntryLineageRowSchema = Schema.Struct({
  intent_id: Sha256Schema,
  client_order_id: StrictNonEmptyStringSchema,
  cycle_id: Sha256Schema,
  account_id: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  order_type: Schema.Enum(OrderType),
  time_in_force: Schema.Enum(TimeInForce),
  quantity_atoms: PositiveMicrosSchema,
  notional_limit_micros: PositiveMicrosSchema,
  limit_price_micros: Schema.NullOr(PositiveMicrosSchema),
  protection: Schema.NullOr(NativeProtectionSchema),
  replan_generation_hash: Schema.NullOr(Sha256Schema),
  decision_hash: Sha256Schema,
  policy_hash: Sha256Schema,
  authority_generation_hash: Sha256Schema,
  intent_created_at: UtcDatabaseInstantSchema,
  cycle_qualification_run_id: Sha256Schema,
  cycle_strategy_protocol_hash: Sha256Schema,
  cycle_decision_hash: Schema.NullOr(Sha256Schema),
  cycle_session_date: IsoDateSchema,
  generation_maximum: Schema.NullOr(Schema.Enum(Authority)),
  generation_qualification_run_id: Schema.NullOr(Sha256Schema),
  generation_research_plan_hash: Schema.NullOr(Sha256Schema),
  generation_risk_policy_hash: Schema.NullOr(Sha256Schema),
  generation_protocol_hash: Schema.NullOr(Sha256Schema),
  generation_parameter_hash: Schema.NullOr(Sha256Schema),
  generation_behavior_hash: Schema.NullOr(Sha256Schema),
  generation_parameter_schema_version: Schema.NullOr(StrictNonEmptyStringSchema),
  generation_activated_at: Schema.NullOr(UtcDatabaseInstantSchema),
  generation_retired_at: Schema.NullOr(UtcDatabaseInstantSchema),
})
export type CalibrationEntryLineageRow = typeof CalibrationEntryLineageRowSchema.Type

export const CalibrationClosureDocumentRowSchema = Schema.Struct({
  cycle_id: Sha256Schema,
  created_at: UtcDatabaseInstantSchema,
  expires_at: UtcDatabaseInstantSchema,
  document: Schema.Unknown,
})
export type CalibrationClosureDocumentRow = typeof CalibrationClosureDocumentRowSchema.Type

export const CalibrationApplicationExitIntentRowSchema = Schema.Struct({
  cycle_id: Sha256Schema,
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  intent_id: Sha256Schema,
  authority_generation_hash: Sha256Schema,
})
export type CalibrationApplicationExitIntentRow = typeof CalibrationApplicationExitIntentRowSchema.Type

export const CalibrationDecisionJsonRowSchema = Schema.Struct({
  ...CycleDecisionJsonRow.fields,
  created_at: UtcDatabaseInstantSchema,
})
export type CalibrationDecisionJsonRow = typeof CalibrationDecisionJsonRowSchema.Type

const ApplicationExitEvidenceRowSchema = Schema.Tuple([
  Schema.Struct({
    application_exit_intents: Schema.Array(CalibrationApplicationExitIntentRowSchema),
    closures: Schema.Array(CalibrationClosureDocumentRowSchema),
  }),
])

export const decodeJevCalibrationInventory = (
  input: unknown,
): Result.Result<JevCalibrationInventory, CalibrationInventoryError> =>
  Schema.decodeUnknownResult(
    JevCalibrationInventorySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(
      (cause) =>
        new CalibrationInventoryError({
          operation: 'decode',
          message: 'Calibration inventory payload does not match its strict contract',
          cause,
        }),
    ),
  )

const toCalibrationSetup = (value: string): CalibrationSetup | null => {
  switch (value) {
    case CalibrationSetup.SupportRecovery:
      return CalibrationSetup.SupportRecovery
    case CalibrationSetup.BaseBreakout:
      return CalibrationSetup.BaseBreakout
    case CalibrationSetup.ResistanceRejection:
      return CalibrationSetup.ResistanceRejection
    case CalibrationSetup.BaseBreakdown:
      return CalibrationSetup.BaseBreakdown
    default:
      return null
  }
}

const extractVerifiedJevEntryDetails = (
  document: ExecutionDecisionDocument,
  symbol: string,
  side: OrderSide,
): {
  readonly setup: CalibrationSetup | null
  readonly proposalId: string | null
  readonly selectedStructuralSupport: number | null
  readonly modeledGainMicros: string | null
  readonly modeledLossMicros: string | null
  readonly exitPlanMatchesSide: boolean
} => {
  const strategyDecision = document.strategyDecision
  if (strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
    return {
      setup: null,
      proposalId: null,
      selectedStructuralSupport: null,
      modeledGainMicros: null,
      modeledLossMicros: null,
      exitPlanMatchesSide: false,
    }
  }
  const plan = strategyDecision.exitPolicy.plans[symbol]
  if (plan === undefined) {
    return {
      setup: null,
      proposalId: null,
      selectedStructuralSupport: null,
      modeledGainMicros: null,
      modeledLossMicros: null,
      exitPlanMatchesSide: false,
    }
  }
  let modeledGainMicros: string | null = null
  let modeledLossMicros: string | null = null
  let exitPlanMatchesSide = false
  if (side === OrderSide.Buy && plan.schemaVersion === 'bayn.jev-funded-exit-plan.v4') {
    exitPlanMatchesSide = true
    modeledGainMicros = (BigInt(plan.estimatedTargetNetMicros) - BigInt(plan.acquisitionCostMicros)).toString()
    modeledLossMicros = (BigInt(plan.acquisitionCostMicros) - BigInt(plan.estimatedStopNetMicros)).toString()
  } else if (
    side === OrderSide.Sell &&
    !symbol.includes('/') &&
    plan.schemaVersion === 'bayn.jev-short-funded-exit-plan.v1'
  ) {
    exitPlanMatchesSide = true
    modeledGainMicros = plan.estimatedTargetPnlMicros
    modeledLossMicros = (-BigInt(plan.estimatedStopPnlMicros)).toString()
  }

  const rawSetup = plan.levels.source.setup
  const setup = toCalibrationSetup(rawSetup)
  const proposalId = plan.levels.proposalId
  if (!exitPlanMatchesSide || setup === null) {
    return {
      setup: null,
      proposalId: null,
      selectedStructuralSupport: null,
      modeledGainMicros: null,
      modeledLossMicros: null,
      exitPlanMatchesSide: false,
    }
  }

  const matchingCandidates = strategyDecision.evidence.batchResult.candidates.filter(
    (candidate) => candidate.symbol === symbol,
  )
  const candidate = matchingCandidates.length === 1 ? matchingCandidates[0] : undefined
  if (
    candidate?.status !== 'RESOLVED' ||
    candidate.receipt?.outcome.status !== 'COMPLETED' ||
    candidate.receipt.outcome.completion.jev.status !== 'RECEIVED'
  ) {
    return {
      setup,
      proposalId,
      selectedStructuralSupport: null,
      modeledGainMicros,
      modeledLossMicros,
      exitPlanMatchesSide: true,
    }
  }

  const answers = candidate.receipt.outcome.completion.jev.inference.response.answers
  const prefix = symbol.includes('/') ? 'crypto' : 'equity'
  const slug = setup.toLowerCase()
  const setupAnswer = answers[`${prefix}_${slug}_confirmed`]
  const stopAnswer = answers[`${prefix}_${slug}_stop_invalidates`]
  const obstructionAnswer = answers[`${prefix}_${slug}_target_obstructed`]

  let selectedStructuralSupport: number | null = null
  if (
    setupAnswer?.type === 'noul' &&
    stopAnswer?.type === 'noul' &&
    obstructionAnswer?.type === 'noul' &&
    Number.isFinite(setupAnswer.noul) &&
    Number.isFinite(stopAnswer.noul) &&
    Number.isFinite(obstructionAnswer.noul) &&
    setupAnswer.noul >= 0.7 &&
    setupAnswer.noul <= 1 &&
    stopAnswer.noul >= 0.7 &&
    stopAnswer.noul <= 1 &&
    obstructionAnswer.noul >= 0 &&
    obstructionAnswer.noul <= 0.3
  ) {
    selectedStructuralSupport = Math.min(setupAnswer.noul, stopAnswer.noul, 1 - obstructionAnswer.noul)
  }

  return {
    setup,
    proposalId,
    selectedStructuralSupport,
    modeledGainMicros,
    modeledLossMicros,
    exitPlanMatchesSide: true,
  }
}

const isExecutionDecision = (document: RecordedExecutionDecisionDocument): document is ExecutionDecisionDocument =>
  document.strategyDecision === undefined ||
  (document.strategyDecision.schemaVersion === 'bayn.jev-entry-target.v7' &&
    document.strategyDecision.evidence.observation.protocol.schemaVersion ===
      retainedJevProtocolV44Document.schemaVersion)

const verifyEntryIntentBinding = (
  document: ExecutionDecisionDocument,
  lineage: CalibrationEntryLineageRow,
): boolean => {
  const index = document.orderedIntentIds.indexOf(lineage.intent_id)
  if (index < 0 || document.orderedIntentIds.indexOf(lineage.intent_id, index + 1) >= 0) return false
  const target = document.targetPlan.intentTargets[index]
  const risk = document.deltaRisk[index]
  if (target === undefined || risk === undefined) return false
  const expectedPlan: IntentPlan = {
    schemaVersion: intentPlanSchemaVersion,
    ...target,
    notionalLimitMicros: risk.notionalLimitMicros,
    limitPriceMicros: risk.limitPriceMicros,
    ...(risk.protection === undefined ? {} : { protection: risk.protection }),
    ...(document.replanGenerationHash === undefined ? {} : { replanGenerationHash: document.replanGenerationHash }),
  }
  const reproduced = makeExecutionIntentFromDecodedPlan(expectedPlan, lineage.authority_generation_hash)
  if (Result.isFailure(reproduced)) return false
  const expectedProtectionHash = canonicalHashV1Result(risk.protection ?? null)
  const storedProtectionHash = canonicalHashV1Result(lineage.protection)
  if (Result.isFailure(expectedProtectionHash) || Result.isFailure(storedProtectionHash)) return false
  return (
    reproduced.success.intentId === lineage.intent_id &&
    reproduced.success.clientOrderId === lineage.client_order_id &&
    target.symbol === lineage.symbol &&
    target.side === lineage.side &&
    target.orderType === lineage.order_type &&
    target.timeInForce === lineage.time_in_force &&
    target.quantityAtoms === lineage.quantity_atoms &&
    expectedPlan.notionalLimitMicros === lineage.notional_limit_micros &&
    expectedPlan.limitPriceMicros === lineage.limit_price_micros &&
    compareUtcTimestamps(expectedPlan.createdAt, lineage.intent_created_at) === 0 &&
    (expectedPlan.replanGenerationHash ?? null) === lineage.replan_generation_hash &&
    expectedProtectionHash.success === storedProtectionHash.success
  )
}

const utcTimestampPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/

const normalizeUtcTimestampNs = (value: string): string | null => {
  const match = utcTimestampPattern.exec(value)
  if (match === null) return null
  const [, secondsPart, fracPart = ''] = match
  if (secondsPart === undefined) return null
  const msIso = `${secondsPart}.${fracPart.padEnd(3, '0').slice(0, 3)}Z`
  const parsedMs = Date.parse(msIso)
  if (Number.isNaN(parsedMs) || new Date(parsedMs).toISOString() !== msIso) return null
  return `${secondsPart}.${fracPart.padEnd(9, '0')}Z`
}

const compareUtcTimestamps = (left: string, right: string): number | null => {
  const normLeft = normalizeUtcTimestampNs(left)
  const normRight = normalizeUtcTimestampNs(right)
  if (normLeft === null || normRight === null) return null
  return normLeft < normRight ? -1 : normLeft > normRight ? 1 : 0
}

const isUtcBefore = (left: string, right: string): boolean => {
  const cmp = compareUtcTimestamps(left, right)
  return cmp !== null && cmp < 0
}

const isUtcAtOrBefore = (left: string, right: string): boolean => {
  const cmp = compareUtcTimestamps(left, right)
  return cmp !== null && cmp <= 0
}

const sumPositiveMicrosIfAllPresent = (values: readonly (string | null)[]): string | null => {
  if (values.length === 0) return null
  let total = 0n
  for (const value of values) {
    if (value === null) return null
    total += BigInt(value)
  }
  return total > 0n ? total.toString() : null
}

/**
 * Pure canonical verification pass over a bounded SQL witness inventory.
 * Reuses Bayn's existing ExecutionDecisionDocumentSchema (verifyPerformanceDecisionJson),
 * makeExecutionIntentFromDecodedPlan, and decodeExecutionCycleClosureResult verifiers.
 */
export const verifyCalibrationInventoryDecisions = (input: {
  readonly sqlInventory: JevCalibrationInventory
  readonly scope: CalibrationInventoryScope
  readonly lineageRows: readonly CalibrationEntryLineageRow[]
  readonly decisionRows: readonly CalibrationDecisionJsonRow[]
  readonly closureRows: readonly CalibrationClosureDocumentRow[]
  readonly applicationExitIntentRows: readonly CalibrationApplicationExitIntentRow[]
}): JevCalibrationInventory => {
  const { sqlInventory, scope, lineageRows, decisionRows, closureRows, applicationExitIntentRows } = input
  if (sqlInventory.status !== CalibrationInventoryStatus.Measured) {
    return {
      ...sqlInventory,
      verificationLevel: CalibrationVerificationLevel.CanonicalVerified,
    }
  }

  const lineageByIntent = new Map(lineageRows.map((row) => [row.intent_id, row]))
  const decisionRowByKey = new Map<string, CalibrationDecisionJsonRow>()
  for (const row of decisionRows) {
    decisionRowByKey.set(`${row.cycle_id}:${row.decision_hash}`, row)
  }

  // Verify each fetched shadow decision exactly once through Bayn's canonical verifier.
  const verifiedDecisionByKey = new Map<
    string,
    { readonly document: ExecutionDecisionDocument; readonly createdAtIso: string } | 'UNVERIFIED'
  >()
  for (const [key, row] of decisionRowByKey) {
    const result = verifyPerformanceDecisionJson({
      cycle_id: row.cycle_id,
      decision_hash: row.decision_hash,
      document_json: row.document_json,
      created_at: new Date(row.created_at),
    })
    const verifiedRow = result.verifiedRows[0]
    if (
      result.unverifiedDecisionHashes.length > 0 ||
      verifiedRow === undefined ||
      verifiedRow.document.mode !== legacyExecutionAuthorityToken ||
      !isExecutionDecision(verifiedRow.document)
    ) {
      verifiedDecisionByKey.set(key, 'UNVERIFIED')
      continue
    }
    verifiedDecisionByKey.set(key, {
      document: verifiedRow.document,
      createdAtIso: row.created_at,
    })
  }

  // Verify fetched paper closure and close-replan documents canonically via decodeExecutionCycleClosureResult.
  const verifiedClosuresByCycle = new Map<
    string,
    Array<ReturnType<typeof decodeExecutionCycleClosureResult> extends Result.Result<infer A, unknown> ? A : never>
  >()
  for (const row of closureRows) {
    if (
      !isUtcBefore(row.created_at, calibrationInventoryDevelopmentCutoffUtc) ||
      !isUtcBefore(row.expires_at, calibrationInventoryDevelopmentCutoffUtc)
    ) {
      continue
    }
    const decoded = decodeExecutionCycleClosureResult(row.document)
    if (Result.isFailure(decoded)) continue
    const closure = decoded.success
    if (
      closure.cycleId !== row.cycle_id ||
      compareUtcTimestamps(closure.createdAt, row.created_at) !== 0 ||
      compareUtcTimestamps(closure.expiresAt, row.expires_at) !== 0 ||
      !isUtcBefore(closure.createdAt, calibrationInventoryDevelopmentCutoffUtc) ||
      !isUtcBefore(closure.expiresAt, calibrationInventoryDevelopmentCutoffUtc) ||
      closure.document.bindings.accountId !== scope.accountId
    ) {
      continue
    }
    const existing = verifiedClosuresByCycle.get(row.cycle_id)
    if (existing === undefined) verifiedClosuresByCycle.set(row.cycle_id, [closure])
    else existing.push(closure)
  }

  const verifiedEntries: JevCalibrationInventoryEntry[] = sqlInventory.entries.map((entry) => {
    const reasons = new Set<CalibrationV44FailureReason>(
      entry.v44ProofFailureReasons.filter(
        (reason) => reason !== CalibrationV44FailureReason.CanonicalDecisionUnverified,
      ),
    )

    let canonicalDecisionVerified = false
    let setup: CalibrationSetup | null = null
    let proposalId: string | null = null
    let selectedStructuralSupport: number | null = null
    let modeledGainMicros: string | null = null
    let modeledLossMicros: string | null = null

    const lineage = lineageByIntent.get(entry.entryIntentId)
    const genActivatedIso = lineage?.generation_activated_at ?? null
    const genRetiredIso = lineage?.generation_retired_at ?? null
    const inGenerationWindow = (tsIso: string): boolean =>
      genActivatedIso !== null &&
      isUtcBefore(genActivatedIso, calibrationInventoryDevelopmentCutoffUtc) &&
      isUtcAtOrBefore(genActivatedIso, tsIso) &&
      (genRetiredIso === null || isUtcBefore(tsIso, genRetiredIso))

    const shouldVerifyDecision =
      !reasons.has(CalibrationV44FailureReason.NonV44AuthorityGeneration) && entry.entryDecisionHash !== null

    if (shouldVerifyDecision) {
      const key = `${entry.cycleId}:${entry.entryDecisionHash}`
      const verifiedRecord = verifiedDecisionByKey.get(key)
      if (lineage === undefined || verifiedRecord === undefined) {
        reasons.add(CalibrationV44FailureReason.MissingShadowDecision)
        reasons.add(CalibrationV44FailureReason.CanonicalDecisionVerificationFailed)
      } else if (verifiedRecord === 'UNVERIFIED') {
        reasons.add(CalibrationV44FailureReason.CanonicalDecisionVerificationFailed)
      } else {
        const { document, createdAtIso } = verifiedRecord
        const effectiveQualificationRunId =
          lineage.generation_qualification_run_id ?? lineage.generation_research_plan_hash
        const bindings = document.bindings
        const strategyDecision = document.strategyDecision

        if (
          lineage.cycle_strategy_protocol_hash !== expectedProtocolHash ||
          lineage.generation_protocol_hash !== expectedProtocolHash ||
          lineage.generation_parameter_hash !== expectedParameterHash ||
          lineage.generation_behavior_hash !== jevBehaviorHash ||
          lineage.generation_parameter_schema_version !== retainedJevProtocolV44Document.schemaVersion
        ) {
          reasons.add(CalibrationV44FailureReason.NonV44AuthorityGeneration)
        }
        if (
          document.contentHash !== entry.entryDecisionHash ||
          compareUtcTimestamps(document.createdAt, createdAtIso) !== 0 ||
          !isUtcBefore(document.createdAt, calibrationInventoryDevelopmentCutoffUtc) ||
          !document.dispatchable
        ) {
          reasons.add(CalibrationV44FailureReason.ShadowDecisionEnvelopeMismatch)
          reasons.add(CalibrationV44FailureReason.CanonicalDecisionVerificationFailed)
        }
        if (
          bindings.accountId !== scope.accountId ||
          bindings.cycleId !== entry.cycleId ||
          bindings.strategyName !== 'jev' ||
          bindings.strategyProtocolHash !== expectedProtocolHash ||
          bindings.strategyDecisionHash !== lineage.decision_hash ||
          bindings.authorityGenerationHash !== entry.authorityGenerationHash
        ) {
          reasons.add(CalibrationV44FailureReason.ShadowDecisionBindingsMismatch)
        }
        if (
          effectiveQualificationRunId === null ||
          effectiveQualificationRunId !== lineage.cycle_qualification_run_id ||
          bindings.qualificationRunId !== lineage.cycle_qualification_run_id
        ) {
          reasons.add(CalibrationV44FailureReason.QualificationLineageMismatch)
        }
        if (
          lineage.generation_risk_policy_hash === null ||
          lineage.generation_risk_policy_hash !== lineage.policy_hash ||
          bindings.policyHash !== lineage.generation_risk_policy_hash ||
          document.riskPolicy === undefined
        ) {
          reasons.add(CalibrationV44FailureReason.RiskPolicyLineageMismatch)
        }
        if (
          lineage.generation_maximum !== Authority.Execution ||
          !inGenerationWindow(lineage.intent_created_at) ||
          !inGenerationWindow(document.createdAt) ||
          !inGenerationWindow(entry.firstParentFillAt)
        ) {
          reasons.add(CalibrationV44FailureReason.GenerationWindowMismatch)
        }
        if (!verifyEntryIntentBinding(document, lineage)) {
          reasons.add(CalibrationV44FailureReason.IntentNotBoundInDecision)
        }
        if (
          strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
          strategyDecision.sessionDate !== scope.sessionDate ||
          strategyDecision.evidence.observation.protocol.schemaVersion !==
            retainedJevProtocolV44Document.schemaVersion ||
          strategyDecision.evidence.batchPlan.protocolHash !== expectedParameterHash ||
          document.executionSession === undefined ||
          isContinuousMarket(document.executionSession.calendar) ||
          document.executionSession.executionSession.date !== scope.sessionDate
        ) {
          reasons.add(CalibrationV44FailureReason.NonV44StrategyDecision)
        } else {
          if (
            !isUtcBefore(strategyDecision.observedAt, calibrationInventoryDevelopmentCutoffUtc) ||
            !isUtcBefore(strategyDecision.decidedAt, calibrationInventoryDevelopmentCutoffUtc) ||
            !isUtcAtOrBefore(strategyDecision.observedAt, strategyDecision.decidedAt) ||
            !isUtcAtOrBefore(strategyDecision.decidedAt, document.createdAt) ||
            !isUtcAtOrBefore(document.createdAt, entry.firstParentFillAt)
          ) {
            reasons.add(CalibrationV44FailureReason.DecisionClockAfterFill)
          }
          const extracted = extractVerifiedJevEntryDetails(document, entry.symbol, entry.side)
          if (!extracted.exitPlanMatchesSide) {
            reasons.add(CalibrationV44FailureReason.ExitPlanOrProtectionMismatch)
          } else {
            setup = extracted.setup
            proposalId = extracted.proposalId
            selectedStructuralSupport = extracted.selectedStructuralSupport
            modeledGainMicros = extracted.modeledGainMicros
            modeledLossMicros = extracted.modeledLossMicros
          }
        }
        canonicalDecisionVerified = reasons.size === 0
      }
    }

    // Re-verify any application closure/replan exits through decodeExecutionCycleClosureResult.
    let openingPrecedesFills = entry.openingPrecedesFills
    if (
      reasons.has(CalibrationV44FailureReason.DecisionClockAfterFill) ||
      reasons.has(CalibrationV44FailureReason.OpeningTimeAfterFill) ||
      reasons.has(CalibrationV44FailureReason.MissingShadowDecision) ||
      reasons.has(CalibrationV44FailureReason.ShadowDecisionEnvelopeMismatch) ||
      reasons.has(CalibrationV44FailureReason.CanonicalDecisionVerificationFailed)
    ) {
      openingPrecedesFills = false
    }

    let nativeOutcome = entry.nativeOutcome
    let nativeOutcomeDetail = entry.nativeOutcomeDetail
    let closingFillCount = entry.closingFillCount
    let rejectedClosingFillCount = entry.rejectedClosingFillCount
    let closingFilledAtoms = entry.closingFilledAtoms
    let closingAccountedWithReceipt = entry.closingAccountedWithReceipt
    let directFillFeesVerified = entry.directFillFeesVerified
    let directParentFeeMicros = entry.directParentFeeMicros
    let directClosingFeeMicros = entry.directClosingFeeMicros
    let realizedPnlMicros = entry.realizedPnlMicros
    let firstClosingFillAt = entry.firstClosingFillAt

    if (
      nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownApplicationExit ||
      nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit
    ) {
      const appExitIntents = applicationExitIntentRows.filter(
        (row) =>
          row.cycle_id === entry.cycleId &&
          row.symbol === entry.symbol &&
          row.side !== entry.side &&
          row.intent_id !== entry.entryIntentId &&
          row.authority_generation_hash === entry.authorityGenerationHash,
      )
      const missingExpectedApplicationIntent =
        nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownApplicationExit && appExitIntents.length === 0
      if (missingExpectedApplicationIntent || appExitIntents.length > 0) {
        const verifiedClosures = verifiedClosuresByCycle.get(entry.cycleId) ?? []
        const allApplicationIntentsVerified =
          !missingExpectedApplicationIntent &&
          lineage !== undefined &&
          appExitIntents.every((exitIntent) =>
            verifiedClosures.some(
              (closure) =>
                closure.entryDecisionHash === entry.entryDecisionHash &&
                closure.document.bindings.accountId === scope.accountId &&
                closure.document.bindings.strategyName === 'jev' &&
                closure.document.bindings.strategyProtocolHash === expectedProtocolHash &&
                closure.document.bindings.authorityGenerationHash === entry.authorityGenerationHash &&
                closure.document.bindings.qualificationRunId === lineage.cycle_qualification_run_id &&
                closure.document.bindings.policyHash === lineage.generation_risk_policy_hash &&
                inGenerationWindow(closure.createdAt) &&
                isUtcAtOrBefore(entry.firstParentFillAt, closure.createdAt) &&
                closure.document.orderedIntentIds.includes(exitIntent.intent_id),
            ),
          )
        if (!allApplicationIntentsVerified) {
          nativeOutcome = CalibrationNativeOutcome.Unknown
          nativeOutcomeDetail = CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent
          rejectedClosingFillCount += closingFillCount
          closingFillCount = 0
          closingFilledAtoms = '0'
          closingAccountedWithReceipt = false
          directFillFeesVerified = false
          directClosingFeeMicros = null
          realizedPnlMicros = null
          firstClosingFillAt = null
        }
      }
    }

    const exactV44Proof = entry.sqlWitnessPassed && canonicalDecisionVerified && reasons.size === 0

    // Withhold all unverified classifications and attributed economics whenever canonical proof fails.
    if (!exactV44Proof) {
      nativeOutcome = CalibrationNativeOutcome.Unknown
      nativeOutcomeDetail = CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent
      if (closingFillCount > 0) {
        rejectedClosingFillCount += closingFillCount
        closingFillCount = 0
        closingFilledAtoms = '0'
        closingAccountedWithReceipt = false
      } else if (rejectedClosingFillCount > 0) {
        closingAccountedWithReceipt = false
      }
      directFillFeesVerified = false
      directParentFeeMicros = null
      directClosingFeeMicros = null
      realizedPnlMicros = null
      firstClosingFillAt = null
    } else if (
      closingFillCount === 0 ||
      rejectedClosingFillCount > 0 ||
      closingFilledAtoms !== entry.parentFilledAtoms
    ) {
      // Keep incomplete closing economics explicitly unknown.
      directFillFeesVerified = false
      directClosingFeeMicros = null
      realizedPnlMicros = null
    }

    return {
      ...entry,
      setup: exactV44Proof ? setup : null,
      proposalId: exactV44Proof ? proposalId : null,
      canonicalDecisionVerified,
      exactV44Proof,
      v44ProofFailureReasons: [...reasons],
      selectedStructuralSupport: exactV44Proof ? selectedStructuralSupport : null,
      modeledGainMicros: exactV44Proof ? modeledGainMicros : null,
      modeledLossMicros: exactV44Proof ? modeledLossMicros : null,
      openingPrecedesFills,
      nativeOutcome,
      nativeOutcomeDetail,
      closingFillCount,
      rejectedClosingFillCount,
      closingFilledAtoms,
      closingAccountedWithReceipt,
      directFillFeesVerified,
      directParentFeeMicros,
      directClosingFeeMicros,
      realizedPnlMicros,
      firstClosingFillAt,
    }
  })

  const hasGenerationLineageFailure = (entry: JevCalibrationInventoryEntry): boolean =>
    entry.v44ProofFailureReasons.includes(CalibrationV44FailureReason.NonV44AuthorityGeneration) ||
    entry.v44ProofFailureReasons.includes(CalibrationV44FailureReason.QualificationLineageMismatch) ||
    entry.v44ProofFailureReasons.includes(CalibrationV44FailureReason.RiskPolicyLineageMismatch) ||
    entry.v44ProofFailureReasons.includes(CalibrationV44FailureReason.GenerationWindowMismatch)

  const exactV44Entries = verifiedEntries.filter((entry) => entry.exactV44Proof)
  const cohortByGeneration = new Map(
    sqlInventory.cohortsByAuthorityGeneration.map((cohort) => [cohort.authorityGenerationHash, cohort]),
  )
  const cohortsByAuthorityGeneration = [...cohortByGeneration.values()]
    .sort((left, right) => left.authorityGenerationHash.localeCompare(right.authorityGenerationHash))
    .map((cohort) => {
      const members = verifiedEntries.filter(
        (entry) => entry.authorityGenerationHash === cohort.authorityGenerationHash,
      )
      const exactMembers = members.filter((entry) => entry.exactV44Proof)
      return {
        ...cohort,
        generationIsExactV44: members.length > 0 && members.every((entry) => !hasGenerationLineageFailure(entry)),
        observedParentFillEntries: members.length,
        sqlWitnessV44CandidateEntries: members.filter((entry) => entry.sqlWitnessPassed).length,
        exactV44ProofEntries: exactMembers.length,
        selectedStructuralSupportEntries: exactMembers.filter((entry) => entry.selectedStructuralSupport !== null)
          .length,
        nativeTargetEntries: exactMembers.filter(
          (entry) => entry.nativeOutcome === CalibrationNativeOutcome.NativeTarget,
        ).length,
        nativeStopEntries: exactMembers.filter((entry) => entry.nativeOutcome === CalibrationNativeOutcome.NativeStop)
          .length,
        nativeOutcomeUnknownEntries: exactMembers.filter(
          (entry) => entry.nativeOutcome === CalibrationNativeOutcome.Unknown,
        ).length,
      }
    })

  const stageCounts = {
    ...sqlInventory.stageCounts,
    accountedParentFillEntries: verifiedEntries.filter((entry) => entry.parentAccountedWithReceipt).length,
    openingBeforeFillEntries: verifiedEntries.filter(
      (entry) => entry.openingPrecedesFills && entry.parentPrecedesClosingFills !== false,
    ).length,
    openingAfterFillViolationEntries: verifiedEntries.filter(
      (entry) => !entry.openingPrecedesFills || entry.parentPrecedesClosingFills === false,
    ).length,
    exactV44GenerationEntries: verifiedEntries.filter((entry) => !hasGenerationLineageFailure(entry)).length,
    canonicalVerifiedV44Entries: verifiedEntries.filter((entry) => entry.canonicalDecisionVerified).length,
    exactV44ProofEntries: exactV44Entries.length,
    nonV44OrUnprovenEntries: verifiedEntries.length - exactV44Entries.length,
    v44WithSelectedStructuralSupport: exactV44Entries.filter((entry) => entry.selectedStructuralSupport !== null)
      .length,
    v44WithMissingStructuralSupport: exactV44Entries.filter((entry) => entry.selectedStructuralSupport === null).length,
    v44NativeTargetEntries: exactV44Entries.filter(
      (entry) => entry.nativeOutcome === CalibrationNativeOutcome.NativeTarget,
    ).length,
    v44NativeStopEntries: exactV44Entries.filter((entry) => entry.nativeOutcome === CalibrationNativeOutcome.NativeStop)
      .length,
    v44NativeOutcomeUnknownEntries: exactV44Entries.filter(
      (entry) => entry.nativeOutcome === CalibrationNativeOutcome.Unknown,
    ).length,
    v44UnknownApplicationExitEntries: exactV44Entries.filter(
      (entry) => entry.nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownApplicationExit,
    ).length,
    v44UnknownMixedOrPartialEntries: exactV44Entries.filter(
      (entry) => entry.nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit,
    ).length,
    v44UnknownNoObservedExitEntries: exactV44Entries.filter(
      (entry) => entry.nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownNoObservedExit,
    ).length,
    v44UnknownInvalidOrUnverifiedEntries: exactV44Entries.filter(
      (entry) => entry.nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    ).length,
    calibrationReadyNativeTargetEntries: exactV44Entries.filter(
      (entry) =>
        entry.selectedStructuralSupport !== null && entry.nativeOutcome === CalibrationNativeOutcome.NativeTarget,
    ).length,
    calibrationReadyNativeStopEntries: exactV44Entries.filter(
      (entry) =>
        entry.selectedStructuralSupport !== null && entry.nativeOutcome === CalibrationNativeOutcome.NativeStop,
    ).length,
    calibrationReadyNativeOutcomeUnknownEntries: exactV44Entries.filter(
      (entry) => entry.selectedStructuralSupport !== null && entry.nativeOutcome === CalibrationNativeOutcome.Unknown,
    ).length,
    v44VerifiedDirectFillFeeEntries: exactV44Entries.filter((entry) => entry.directFillFeesVerified).length,
    v44UnverifiedDirectFillFeeEntries: exactV44Entries.filter((entry) => !entry.directFillFeesVerified).length,
    v44WithUnknownCompleteFeeCoverage: exactV44Entries.length,
  }

  const feeCoverage = {
    ...sqlInventory.feeCoverage,
    v44VerifiedDirectParentFeeMicros: sumPositiveMicrosIfAllPresent(
      exactV44Entries.map((entry) => entry.directParentFeeMicros),
    ),
    v44VerifiedDirectClosingFeeMicros: sumPositiveMicrosIfAllPresent(
      exactV44Entries.map((entry) => entry.directClosingFeeMicros),
    ),
  }

  return {
    ...sqlInventory,
    verificationLevel: CalibrationVerificationLevel.CanonicalVerified,
    stageCounts,
    feeCoverage,
    cohortsByAuthorityGeneration,
    entries: verifiedEntries,
  }
}

export const readCalibrationInventorySql = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const scriptText = yield* fs.readFileString(calibrationInventorySqlPath).pipe(
    Effect.mapError(
      (cause) =>
        new CalibrationInventoryError({
          operation: 'read-sql',
          message: 'Cannot read calibration-inventory.sql',
          cause,
        }),
    ),
  )
  return yield* Effect.fromResult(extractParameterizedCalibrationInventorySql(scriptText))
})

export const readJevCalibrationInventory = (
  sql: PgClient.PgClient,
  scopeInput: CalibrationInventoryScope,
): Effect.Effect<JevCalibrationInventory, CalibrationInventoryError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const scope = yield* Effect.fromResult(parseCalibrationInventoryScope(scopeInput))
    const query = yield* readCalibrationInventorySql
    const verified = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
          yield* sql`SET LOCAL statement_timeout = '8s'`
          yield* sql`SET LOCAL lock_timeout = '2s'`
          yield* sql`SET LOCAL timezone = 'UTC'`
          const rows = yield* sql.unsafe(query, [scope.accountId, scope.sessionDate])
          const [row] = yield* Schema.decodeUnknownEffect(InventoryRowSchema, strictParseOptions)(rows)
          const sqlInventory = row.inventory
          if (sqlInventory.status !== CalibrationInventoryStatus.Measured || sqlInventory.entries.length === 0) {
            return verifyCalibrationInventoryDecisions({
              sqlInventory,
              scope,
              lineageRows: [],
              decisionRows: [],
              closureRows: [],
              applicationExitIntentRows: [],
            })
          }

          const candidateEntries = sqlInventory.entries.filter(
            (entry) =>
              !entry.v44ProofFailureReasons.includes(CalibrationV44FailureReason.NonV44AuthorityGeneration) &&
              entry.entryDecisionHash !== null,
          )
          const candidateIntentIds = [...new Set(candidateEntries.map((entry) => entry.entryIntentId))]
          const lineageRows =
            candidateIntentIds.length === 0
              ? []
              : yield* sql`
                  WITH candidate_intents AS MATERIALIZED (
                    SELECT
                      i.intent_id,
                      i.client_order_id,
                      i.cycle_id,
                      i.account_id,
                      i.symbol,
                      i.side,
                      i.order_type,
                      i.time_in_force,
                      i.quantity_atoms::text AS quantity_atoms,
                      i.notional_limit_micros::text AS notional_limit_micros,
                      i.limit_price_micros::text AS limit_price_micros,
                      i.protection,
                      i.replan_generation_hash,
                      i.decision_hash,
                      i.policy_hash,
                      i.authority_generation_hash,
                      i.created_at AS intent_created_at,
                      c.qualification_run_id AS cycle_qualification_run_id,
                      c.strategy_protocol_hash AS cycle_strategy_protocol_hash,
                      c.decision_hash AS cycle_decision_hash,
                      c.execution_session_date::text AS cycle_session_date
                    FROM public.intents AS i
                    JOIN public.autonomous_cycles AS c
                      ON c.cycle_id = i.cycle_id
                     AND c.account_id = i.account_id
                    WHERE i.account_id = ${scope.accountId}
                      AND i.intent_id = ANY(${candidateIntentIds}::text[])
                      AND i.created_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND i.updated_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND c.execution_session_date = ${scope.sessionDate}::date
                      AND c.execution_session_date < DATE '2026-12-07'
                      AND c.created_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND c.updated_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND c.execution_open_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND c.submission_open_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND c.execution_close_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND c.submission_cutoff_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND (c.terminal_at IS NULL OR c.terminal_at < TIMESTAMPTZ '2026-12-07T00:00:00Z')
                  ),
                  candidate_generations AS MATERIALIZED (
                    SELECT DISTINCT authority_generation_hash
                    FROM candidate_intents
                  ),
                  generation_retirements AS MATERIALIZED (
                    SELECT
                      next_g.previous_generation_hash AS generation_hash,
                      min(next_g.activated_at) AS retired_at
                    FROM public.authority_generations AS next_g
                    JOIN candidate_generations AS cg
                      ON cg.authority_generation_hash = next_g.previous_generation_hash
                    WHERE next_g.activated_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      AND EXISTS (SELECT 1 FROM candidate_generations)
                    GROUP BY next_g.previous_generation_hash
                  )
                  SELECT
                    i.intent_id,
                    i.client_order_id,
                    i.cycle_id,
                    i.account_id,
                    i.symbol,
                    i.side,
                    i.order_type,
                    i.time_in_force,
                    i.quantity_atoms,
                    i.notional_limit_micros,
                    i.limit_price_micros,
                    i.protection,
                    i.replan_generation_hash,
                    i.decision_hash,
                    i.policy_hash,
                    i.authority_generation_hash,
                    ${databaseUtcInstant(sql, sql`i.intent_created_at`)} AS intent_created_at,
                    i.cycle_qualification_run_id,
                    i.cycle_strategy_protocol_hash,
                    i.cycle_decision_hash,
                    i.cycle_session_date,
                    g.maximum AS generation_maximum,
                    g.qualification_run_id AS generation_qualification_run_id,
                    g.research_plan_hash AS generation_research_plan_hash,
                    g.risk_policy_hash AS generation_risk_policy_hash,
                    g.strategy_protocol_hash AS generation_protocol_hash,
                    g.strategy_parameter_hash AS generation_parameter_hash,
                    g.strategy_behavior_hash AS generation_behavior_hash,
                    g.strategy_parameter_schema_version AS generation_parameter_schema_version,
                    ${databaseUtcInstant(sql, sql`g.activated_at`)} AS generation_activated_at,
                    ${databaseUtcInstant(sql, sql`ret.retired_at`)} AS generation_retired_at
                  FROM candidate_intents AS i
                  LEFT JOIN public.authority_generations AS g
                    ON g.generation_hash = i.authority_generation_hash
                   AND g.account_id = i.account_id
                   AND g.activated_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                  LEFT JOIN generation_retirements AS ret
                    ON ret.generation_hash = g.generation_hash
                  ORDER BY i.intent_id COLLATE "C"
                `.pipe(
                  Effect.flatMap(
                    Schema.decodeUnknownEffect(Schema.Array(CalibrationEntryLineageRowSchema), strictParseOptions),
                  ),
                )

          const decisionRefs = [
            ...new Map(
              candidateEntries.flatMap((entry) =>
                entry.entryDecisionHash === null
                  ? []
                  : [
                      [
                        `${entry.cycleId}:${entry.entryDecisionHash}`,
                        { cycleId: entry.cycleId, decisionHash: entry.entryDecisionHash },
                      ] as const,
                    ],
              ),
            ).values(),
          ]
          const decisionRows: CalibrationDecisionJsonRow[] = []
          for (let offset = 0; offset < decisionRefs.length; offset += decisionFetchBatchSize) {
            const batch = decisionRefs.slice(offset, offset + decisionFetchBatchSize)
            const batchCycleIds = [...new Set(batch.map((ref) => ref.cycleId))]
            const expectedKeys = new Set(batch.map((ref) => `${ref.cycleId}:${ref.decisionHash}`))
            const fetched = yield* sql`
              SELECT
                cycle_id,
                decision_hash,
                document::text AS document_json,
                ${databaseUtcInstant(sql, sql`created_at`)} AS created_at
              FROM public.autonomous_cycle_shadow_decisions
              WHERE cycle_id = ANY(${batchCycleIds}::text[])
                AND created_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
              ORDER BY cycle_id COLLATE "C", decision_hash COLLATE "C"
            `.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.Array(CalibrationDecisionJsonRowSchema), strictParseOptions),
              ),
            )
            for (const item of fetched) {
              if (expectedKeys.has(`${item.cycle_id}:${item.decision_hash}`)) decisionRows.push(item)
            }
          }

          const applicationExitRoots = [
            ...new Map(
              sqlInventory.entries
                .filter(
                  (entry) =>
                    entry.nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownApplicationExit ||
                    entry.nativeOutcomeDetail === CalibrationNativeOutcomeDetail.UnknownMixedOrPartialExit,
                )
                .map(
                  (entry) =>
                    [
                      `${entry.cycleId}:${entry.symbol}:${entry.side}:${entry.entryIntentId}:${entry.authorityGenerationHash}`,
                      {
                        cycleId: entry.cycleId,
                        symbol: entry.symbol,
                        side: entry.side,
                        entryIntentId: entry.entryIntentId,
                        authorityGenerationHash: entry.authorityGenerationHash,
                      },
                    ] as const,
                ),
            ).values(),
          ]
          const sessionStartSourceTs = (sqlInventory.sessionStartAtUtc ?? '1970-01-01T00:00:00.000Z').slice(0, 19)

          const { application_exit_intents: applicationExitIntentRows, closures: closureRows } =
            applicationExitRoots.length === 0
              ? { application_exit_intents: [], closures: [] }
              : (yield* sql`
                  WITH exit_roots AS MATERIALIZED (
                    SELECT *
                    FROM unnest(
                      ${applicationExitRoots.map((root) => root.cycleId)}::text[],
                      ${applicationExitRoots.map((root) => root.symbol)}::text[],
                      ${applicationExitRoots.map((root) => root.side)}::text[],
                      ${applicationExitRoots.map((root) => root.entryIntentId)}::text[],
                      ${applicationExitRoots.map((root) => root.authorityGenerationHash)}::text[]
                    ) AS r(cycle_id, symbol, entry_side, entry_intent_id, authority_generation_hash)
                  ),
                  candidate_intents AS MATERIALIZED (
                    SELECT DISTINCT
                      i.account_id,
                      i.cycle_id,
                      i.symbol,
                      i.side,
                      i.intent_id,
                      i.authority_generation_hash
                    FROM exit_roots AS r
                    JOIN public.intents AS i
                      ON i.account_id = ${scope.accountId}
                     AND i.cycle_id = r.cycle_id
                     AND i.symbol = r.symbol
                     AND i.side <> r.entry_side
                     AND i.intent_id <> r.entry_intent_id
                     AND i.authority_generation_hash = r.authority_generation_hash
                     AND i.protection IS NULL
                     AND i.created_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                     AND i.updated_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                  ),
                  candidate_symbols AS MATERIALIZED (
                    SELECT DISTINCT account_id, symbol
                    FROM candidate_intents
                  ),
                  unattributed_fills AS MATERIALIZED (
                    SELECT
                      f.account_id,
                      f.broker_order_id,
                      f.event_id
                    FROM candidate_symbols AS sym
                    JOIN public.fills AS f
                      ON f.account_id = sym.account_id
                     AND f.symbol = sym.symbol
                     AND f.intent_id IS NULL
                     AND f.source_timestamp COLLATE "C" >= ${sessionStartSourceTs} COLLATE "C"
                     AND f.source_timestamp COLLATE "C" < '2026-12-07T00:00:00' COLLATE "C"
                  ),
                  candidate_intent_orders AS MATERIALIZED (
                    SELECT DISTINCT
                      i.account_id,
                      i.intent_id,
                      o.broker_order_id
                    FROM candidate_intents AS i
                    JOIN public.orders AS o
                      ON o.account_id = i.account_id
                     AND o.intent_id = i.intent_id
                     AND o.broker_updated_at COLLATE "C" < '2026-12-07T00:00:00' COLLATE "C"
                    JOIN public.broker_events AS oe
                      ON oe.event_id = o.event_id
                     AND oe.account_id = o.account_id
                     AND oe.event_kind = 'ORDER'
                     AND oe.occurred_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                     AND oe.observed_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                    WHERE EXISTS (SELECT 1 FROM unattributed_fills)
                  ),
                  filled_intent_ids AS MATERIALIZED (
                    SELECT i.intent_id
                    FROM candidate_intents AS i
                    WHERE EXISTS (
                      SELECT 1
                      FROM public.fills AS f
                      JOIN public.broker_events AS e
                        ON e.event_id = f.event_id
                       AND e.account_id = f.account_id
                       AND e.event_kind = 'FILL'
                       AND e.occurred_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                       AND e.observed_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      WHERE f.account_id = i.account_id
                        AND f.intent_id = i.intent_id
                        AND f.source_timestamp COLLATE "C" < '2026-12-07T00:00:00' COLLATE "C"
                    )
                    UNION
                    SELECT cio.intent_id
                    FROM candidate_intent_orders AS cio
                    JOIN unattributed_fills AS f
                      ON f.account_id = cio.account_id
                     AND f.broker_order_id = cio.broker_order_id
                    JOIN public.broker_events AS e
                      ON e.event_id = f.event_id
                     AND e.account_id = f.account_id
                     AND e.event_kind = 'FILL'
                     AND e.occurred_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                     AND e.observed_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                  ),
                  matched_exit_intents AS MATERIALIZED (
                    SELECT
                      i.cycle_id,
                      i.symbol,
                      i.side,
                      i.intent_id,
                      i.authority_generation_hash
                    FROM candidate_intents AS i
                    JOIN filled_intent_ids AS fi
                      ON fi.intent_id = i.intent_id
                    ORDER BY i.cycle_id COLLATE "C", i.intent_id COLLATE "C"
                  ),
                  matched_exit_cycles AS MATERIALIZED (
                    SELECT DISTINCT cycle_id
                    FROM matched_exit_intents
                  )
                  SELECT
                    COALESCE((
                      SELECT jsonb_agg(jsonb_build_object(
                        'cycle_id', i.cycle_id,
                        'symbol', i.symbol,
                        'side', i.side,
                        'intent_id', i.intent_id,
                        'authority_generation_hash', i.authority_generation_hash
                      ) ORDER BY i.cycle_id COLLATE "C", i.intent_id COLLATE "C")
                      FROM matched_exit_intents AS i
                    ), '[]'::jsonb) AS application_exit_intents,
                    COALESCE((
                      SELECT jsonb_agg(jsonb_build_object(
                        'cycle_id', closures.cycle_id,
                        'created_at', ${databaseUtcInstant(sql, sql`closures.created_at`)},
                        'expires_at', ${databaseUtcInstant(sql, sql`closures.expires_at`)},
                        'document', closures.document
                      ) ORDER BY closures.cycle_id COLLATE "C", closures.created_at, closures.expires_at)
                      FROM (
                        SELECT cl.cycle_id, cl.created_at, cl.expires_at, cl.document
                        FROM matched_exit_cycles AS mc
                        JOIN public.autonomous_cycle_paper_closures AS cl
                          ON cl.cycle_id = mc.cycle_id
                         AND cl.created_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                         AND cl.expires_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                        UNION ALL
                        SELECT cr.cycle_id, cr.created_at, cr.expires_at, cr.document
                        FROM matched_exit_cycles AS mc
                        JOIN public.autonomous_cycle_paper_close_replans AS cr
                          ON cr.cycle_id = mc.cycle_id
                         AND cr.created_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                         AND cr.expires_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
                      ) AS closures
                    ), '[]'::jsonb) AS closures
                `.pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(ApplicationExitEvidenceRowSchema, strictParseOptions)),
                ))[0]

          return verifyCalibrationInventoryDecisions({
            sqlInventory,
            scope,
            lineageRows,
            decisionRows,
            closureRows,
            applicationExitIntentRows,
          })
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause instanceof CalibrationInventoryError
            ? cause
            : new CalibrationInventoryError({
                operation: 'query',
                message: `Calibration inventory query failed for ${scope.sessionDate}`,
                cause,
              }),
        ),
      )

    return yield* Effect.fromResult(decodeJevCalibrationInventory(verified))
  })
