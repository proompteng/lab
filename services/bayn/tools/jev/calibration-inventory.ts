import { fileURLToPath } from 'node:url'
import type { PgClient } from '@effect/sql-pg'
import { Data, Effect, FileSystem, Result, Schema } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { OrderSide } from '@/src/execution/contracts'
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
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'

export const calibrationInventorySchemaVersion = 'bayn.jev-calibration-inventory.v1' as const
export const calibrationInventoryDevelopmentCutoffDate = '2026-12-07' as const
export const calibrationInventorySqlPath = fileURLToPath(new URL('./calibration-inventory.sql', import.meta.url))

const beginMarker = '-- BEGIN CALIBRATION_INVENTORY_QUERY'
const endMarker = '-- END CALIBRATION_INVENTORY_QUERY'

export enum CalibrationInventoryStatus {
  Measured = 'MEASURED',
  UnmeasuredNoFilledEntries = 'UNMEASURED_NO_FILLED_ENTRIES',
  UnmeasuredRowLimit = 'UNMEASURED_ROW_LIMIT',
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
  AmbiguousOrMissingParentOrder = 'AMBIGUOUS_OR_MISSING_PARENT_ORDER',
  UnaccountedParentFill = 'UNACCOUNTED_PARENT_FILL',
  ParentFillOutsideSessionWindow = 'PARENT_FILL_OUTSIDE_SESSION_WINDOW',
  OpeningTimeAfterFill = 'OPENING_TIME_AFTER_FILL',
  MissingShadowDecision = 'MISSING_SHADOW_DECISION',
  ShadowDecisionEnvelopeMismatch = 'SHADOW_DECISION_ENVELOPE_MISMATCH',
  ShadowDecisionBindingsMismatch = 'SHADOW_DECISION_BINDINGS_MISMATCH',
  IntentNotBoundInDecision = 'INTENT_NOT_BOUND_IN_DECISION',
  NonV44StrategyDecision = 'NON_V44_STRATEGY_DECISION',
  DecisionClockAfterFill = 'DECISION_CLOCK_AFTER_FILL',
  ExitPlanOrProtectionMismatch = 'EXIT_PLAN_OR_PROTECTION_MISMATCH',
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
  parentPrecedesClosingFills: Schema.Boolean,
  nativeOutcome: Schema.Enum(CalibrationNativeOutcome),
  nativeOutcomeDetail: Schema.Enum(CalibrationNativeOutcomeDetail),
  closingFillCount: NonNegativeIntegerSchema,
  closingFilledAtoms: UnsignedMicrosSchema,
  closingAccountedWithReceipt: Schema.Boolean,
  directFillFeesVerified: Schema.Boolean,
  directParentFeeMicros: Schema.NullOr(UnsignedMicrosSchema),
  directClosingFeeMicros: Schema.NullOr(UnsignedMicrosSchema),
  realizedPnlMicros: Schema.NullOr(SignedMicrosSchema),
  firstParentFillAt: UtcOrderTimestampSchema,
  firstClosingFillAt: Schema.NullOr(UtcOrderTimestampSchema),
})

export const JevCalibrationInventorySchema = Schema.Struct({
  schemaVersion: Schema.Literal(calibrationInventorySchemaVersion),
  sessionDate: IsoDateSchema,
  accountBindingHash: Schema.NullOr(Sha256Schema),
  sessionStartAtUtc: Schema.NullOr(UtcInstantSchema),
  sessionEndAtExclusiveUtc: Schema.NullOr(UtcInstantSchema),
  developmentCutoffUtc: Schema.Literal('2026-12-07T00:00:00.000Z'),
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
    v44WithSessionPostedCashFees: NonNegativeIntegerSchema,
    v44WithUnknownOrIncompleteFeeCoverage: NonNegativeIntegerSchema,
  }),
  feeCoverage: Schema.Struct({
    sessionCashFeeStatus: Schema.Enum(CalibrationCashFeeStatus),
    observedCashFeeRows: NonNegativeIntegerSchema,
    postedCashFeeRows: NonNegativeIntegerSchema,
    unpostedCashFeeRows: NonNegativeIntegerSchema,
    postedCashFeeSignedMicros: Schema.NullOr(SignedMicrosSchema),
    v44VerifiedDirectParentFeeMicros: Schema.NullOr(UnsignedMicrosSchema),
    v44VerifiedDirectClosingFeeMicros: Schema.NullOr(UnsignedMicrosSchema),
    feeAllocationScope: Schema.Literal('ACCOUNT_LEVEL_DAILY_CASH_FEES_NOT_FILL_ATTRIBUTED'),
    operatingCostCoverage: Schema.Literal('UNKNOWN'),
  }),
  cohortsByAuthorityGeneration: Schema.Array(JevCalibrationInventoryCohortSchema),
  entries: Schema.Array(JevCalibrationInventoryEntrySchema),
})
export type JevCalibrationInventory = typeof JevCalibrationInventorySchema.Type

const InventoryRowSchema = Schema.Tuple([Schema.Struct({ inventory: JevCalibrationInventorySchema })])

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
    const rows = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
          yield* sql`SET LOCAL statement_timeout = '8s'`
          yield* sql`SET LOCAL lock_timeout = '2s'`
          yield* sql`SET LOCAL timezone = 'UTC'`
          return yield* sql.unsafe(query, [scope.accountId, scope.sessionDate])
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new CalibrationInventoryError({
              operation: 'query',
              message: `Calibration inventory query failed for ${scope.sessionDate}`,
              cause,
            }),
        ),
      )
    const [row] = yield* Schema.decodeUnknownEffect(
      InventoryRowSchema,
      strictParseOptions,
    )(rows).pipe(
      Effect.mapError(
        (cause) =>
          new CalibrationInventoryError({
            operation: 'decode',
            message: `Calibration inventory row for ${scope.sessionDate} does not match its strict contract`,
            cause,
          }),
      ),
    )
    return row.inventory
  })
