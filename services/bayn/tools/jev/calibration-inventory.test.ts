import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Effect, Result } from 'effect'

import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { provideTestLayer } from '@/src/effect-test-support'
import { Authority, OrderSide, OrderType, TimeInForce, intentPlanSchemaVersion } from '@/src/execution/contracts'
import { makeExecutionIntentFromDecodedPlan } from '@/src/execution/intents/domain'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { retainedJevProtocolV44Document, jevBehaviorHash } from '@/src/jev/protocol'
import { makePersistenceDocumentFixture } from '@/src/system-assessment/decision-persistence.test-support'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import {
  CalibrationCashFeeStatus,
  CalibrationInventoryStatus,
  CalibrationNativeOutcome,
  CalibrationNativeOutcomeDetail,
  CalibrationV44FailureReason,
  CalibrationVerificationLevel,
  type CalibrationEntryLineageRow,
  type JevCalibrationInventory,
  calibrationInventoryDevelopmentCutoffDate,
  calibrationInventoryDevelopmentCutoffUtc,
  calibrationInventorySchemaVersion,
  calibrationInventorySqlPath,
  decodeJevCalibrationInventory,
  extractParameterizedCalibrationInventorySql,
  parseCalibrationInventoryScope,
  readJevCalibrationInventory,
  verifyCalibrationInventoryDecisions,
} from '@/tools/jev/calibration-inventory'

const scriptText = await Bun.file(calibrationInventorySqlPath).text()
const v44ParameterHash = Result.getOrThrow(canonicalHashV1Result(retainedJevProtocolV44Document))
const v44ProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: v44ParameterHash,
    parameterSchemaVersion: retainedJevProtocolV44Document.schemaVersion,
  }),
)

const makeSqlWitnessInventoryFixture = (overrides: Partial<JevCalibrationInventory> = {}): JevCalibrationInventory => ({
  schemaVersion: calibrationInventorySchemaVersion,
  verificationLevel: CalibrationVerificationLevel.SqlWitnessOnly,
  sessionDate: '2026-11-24',
  accountBindingHash: 'a'.repeat(64),
  sessionStartAtUtc: '2026-11-24T05:00:00.000Z',
  sessionEndAtExclusiveUtc: '2026-11-25T05:00:00.000Z',
  developmentCutoffUtc: calibrationInventoryDevelopmentCutoffUtc,
  runtime: {
    queriedAt: '2026-12-06T23:59:59.000Z',
    inRecovery: true,
    currentUser: 'bayn_audit_ro',
    transactionReadOnly: 'on',
  },
  protocol: {
    strategyName: 'jev',
    schemaVersion: 'bayn.jev.protocol.v44',
    behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
    parameterHash: 'ba1bf25a3c184102bb0243ee2311cd76406a952f48533d7e4bfe1dd04c80e2b3',
    protocolHash: 'a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1',
  },
  marketSessionEvidence: {
    supportedMarketScope: 'EQUITY_NY_SESSION_ONLY',
    equitySessionCycles: 1,
    continuousCryptoCycles: 0,
    unknownCalendarCycles: 0,
    continuousCryptoFilledEntries: 0,
    cryptoSymbolInEquityCycleEntries: 0,
  },
  bounds: {
    maxCandidateCycles: 5000,
    maxFilledEntryRoots: 500,
    cyclesTruncated: false,
    rootsTruncated: false,
    truncated: false,
  },
  status: CalibrationInventoryStatus.UnmeasuredNoFilledEntries,
  stageCounts: {
    sessionCycles: 0,
    sessionJevStrategyCycles: 0,
    sessionExactV44ProtocolCycles: 0,
    observedParentFillEntries: 0,
    observedParentFillCount: 0,
    accountedParentFillEntries: 0,
    openingBeforeFillEntries: 0,
    openingAfterFillViolationEntries: 0,
    exactV44GenerationEntries: 0,
    shadowDecisionsJoined: 0,
    sqlWitnessV44CandidateEntries: 0,
    sqlWitnessNativeTargetEntries: 0,
    sqlWitnessNativeStopEntries: 0,
    sqlWitnessNativeOutcomeUnknownEntries: 0,
    canonicalVerifiedV44Entries: 0,
    exactV44ProofEntries: 0,
    nonV44OrUnprovenEntries: 0,
    v44WithSelectedStructuralSupport: 0,
    v44WithMissingStructuralSupport: 0,
    v44NativeTargetEntries: 0,
    v44NativeStopEntries: 0,
    v44NativeOutcomeUnknownEntries: 0,
    v44UnknownApplicationExitEntries: 0,
    v44UnknownMixedOrPartialEntries: 0,
    v44UnknownNoObservedExitEntries: 0,
    v44UnknownInvalidOrUnverifiedEntries: 0,
    calibrationReadyNativeTargetEntries: 0,
    calibrationReadyNativeStopEntries: 0,
    calibrationReadyNativeOutcomeUnknownEntries: 0,
    v44VerifiedDirectFillFeeEntries: 0,
    v44UnverifiedDirectFillFeeEntries: 0,
    v44WithUnknownCompleteFeeCoverage: 0,
  },
  feeCoverage: {
    sessionCashFeeStatus: CalibrationCashFeeStatus.UnknownNoFeeRows,
    observedCashFeeRows: 0,
    postedCashFeeRows: 0,
    unpostedCashFeeRows: 0,
    postedCashFeeSignedMicros: null,
    observedCryptoFeeActivityRows: 0,
    observedCryptoInventoryDebitRows: 0,
    v44VerifiedDirectParentFeeMicros: null,
    v44VerifiedDirectClosingFeeMicros: null,
    perEntryFeeCoverage: 'UNKNOWN',
    completeSessionFeeCoverage: 'UNKNOWN',
    cryptoFeeCoverage: 'UNKNOWN',
    feeAllocationScope: 'ACCOUNT_LEVEL_DAILY_NON_CRYPTO_CASH_FEES_NOT_FILL_ATTRIBUTED',
    operatingCostCoverage: 'UNKNOWN',
  },
  cohortsByAuthorityGeneration: [],
  entries: [],
  ...overrides,
})

test('accepts development dates strictly before 2026-12-07 and rejects Dec 7-8, invalid dates, and blank accounts', () => {
  for (const sessionDate of ['2026-09-04', '2026-11-01', '2026-11-24', '2026-12-04', '2026-12-06'] as const) {
    expect(Result.getOrThrow(parseCalibrationInventoryScope({ accountId: 'paper-acct', sessionDate }))).toEqual({
      accountId: 'paper-acct',
      sessionDate,
    })
  }

  for (const bad of [
    { accountId: '', sessionDate: '2026-11-24' },
    { accountId: ' paper-acct', sessionDate: '2026-11-24' },
    { accountId: 'paper-acct ', sessionDate: '2026-11-24' },
    { accountId: 'paper-acct', sessionDate: calibrationInventoryDevelopmentCutoffDate },
    { accountId: 'paper-acct', sessionDate: '2026-12-08' },
    { accountId: 'paper-acct', sessionDate: '2026-12-09' },
    { accountId: 'paper-acct', sessionDate: '2026-02-29' },
    { accountId: 'paper-acct', sessionDate: '2026-02-30' },
    { accountId: 'paper-acct', sessionDate: '2026-11-31' },
    { accountId: 'paper-acct', sessionDate: '2026-11-24 ' },
    { accountId: 'paper-acct', sessionDate: 'not-a-date' },
    { accountId: 'paper-acct', sessionDate: '2026-11-24', extra: true },
  ]) {
    const parsed = parseCalibrationInventoryScope(bad)
    expect(Result.isFailure(parsed)).toBe(true)
    if (Result.isFailure(parsed)) {
      expect(parsed.failure._tag).toBe('CalibrationInventoryError')
      expect(parsed.failure.operation).toBe('scope')
    }
  }
})

test('extracts a parameterized WITH query from calibration-inventory.sql and rejects malformed templates', () => {
  const parameterized = Result.getOrThrow(extractParameterizedCalibrationInventorySql(scriptText))
  expect(parameterized.startsWith('WITH ')).toBe(true)
  expect(parameterized).toContain('$1')
  expect(parameterized).toContain('$2')
  expect(parameterized).not.toMatch(/:'[A-Za-z0-9_]+'/)

  expect(Result.isFailure(extractParameterizedCalibrationInventorySql('SELECT 1'))).toBe(true)
  expect(
    Result.isFailure(
      extractParameterizedCalibrationInventorySql(
        "-- BEGIN CALIBRATION_INVENTORY_QUERY\nSELECT :'account_id', :'session_date'\n-- END CALIBRATION_INVENTORY_QUERY",
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      extractParameterizedCalibrationInventorySql(
        "-- BEGIN CALIBRATION_INVENTORY_QUERY\nWITH x AS (SELECT :'account_id', :'extra') SELECT * FROM x\n-- END CALIBRATION_INVENTORY_QUERY",
      ),
    ),
  ).toBe(true)
})

test('verifyCalibrationInventoryDecisions upgrades valid compiled v44 decisions and rejects tampered hash, lineage, or closure evidence', async () => {
  const accountId = 'paper-unit-canonical'
  const doc = await Effect.runPromise(
    makePersistenceDocumentFixture(accountId, 1, false, retainedJevProtocolV44Document),
  )
  const target = doc.targetPlan.intentTargets[0]
  const risk = doc.deltaRisk[0]
  const intentId = doc.orderedIntentIds[0]
  if (
    target === undefined ||
    risk === undefined ||
    intentId === undefined ||
    doc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7'
  ) {
    throw new Error('Compiled fixture did not produce a v7 Jev entry decision')
  }
  const sessionDate = doc.strategyDecision.sessionDate
  const reproducedIntent = Result.getOrThrow(
    makeExecutionIntentFromDecodedPlan(
      {
        schemaVersion: intentPlanSchemaVersion,
        ...target,
        notionalLimitMicros: risk.notionalLimitMicros,
        limitPriceMicros: risk.limitPriceMicros,
        ...(risk.protection === undefined ? {} : { protection: risk.protection }),
      },
      doc.bindings.authorityGenerationHash,
    ),
  )

  const lineageRow: CalibrationEntryLineageRow = {
    intent_id: intentId,
    client_order_id: reproducedIntent.clientOrderId,
    cycle_id: doc.bindings.cycleId,
    account_id: accountId,
    symbol: target.symbol,
    side: target.side,
    order_type: target.orderType as OrderType,
    time_in_force: target.timeInForce as TimeInForce,
    quantity_atoms: target.quantityAtoms,
    notional_limit_micros: risk.notionalLimitMicros,
    limit_price_micros: risk.limitPriceMicros,
    protection: risk.protection ?? null,
    replan_generation_hash: null,
    decision_hash: doc.bindings.strategyDecisionHash,
    policy_hash: doc.bindings.policyHash,
    authority_generation_hash: doc.bindings.authorityGenerationHash,
    intent_created_at: doc.createdAt,
    cycle_qualification_run_id: doc.bindings.qualificationRunId,
    cycle_strategy_protocol_hash: v44ProtocolHash,
    cycle_decision_hash: doc.contentHash,
    cycle_session_date: sessionDate,
    generation_maximum: Authority.Execution,
    generation_qualification_run_id: null,
    generation_research_plan_hash: doc.bindings.qualificationRunId,
    generation_risk_policy_hash: doc.bindings.policyHash,
    generation_protocol_hash: v44ProtocolHash,
    generation_parameter_hash: v44ParameterHash,
    generation_behavior_hash: jevBehaviorHash,
    generation_parameter_schema_version: retainedJevProtocolV44Document.schemaVersion,
    generation_activated_at: '2026-09-04T13:30:00.000Z',
    generation_retired_at: null,
  }

  const sqlWitness = makeSqlWitnessInventoryFixture({
    sessionDate,
    status: CalibrationInventoryStatus.Measured,
    stageCounts: {
      ...makeSqlWitnessInventoryFixture().stageCounts,
      sessionCycles: 1,
      sessionJevStrategyCycles: 1,
      sessionExactV44ProtocolCycles: 1,
      observedParentFillEntries: 1,
      observedParentFillCount: 1,
      accountedParentFillEntries: 1,
      openingBeforeFillEntries: 1,
      exactV44GenerationEntries: 1,
      shadowDecisionsJoined: 1,
      sqlWitnessV44CandidateEntries: 1,
      sqlWitnessNativeTargetEntries: 1,
      nonV44OrUnprovenEntries: 1,
    },
    feeCoverage: {
      ...makeSqlWitnessInventoryFixture().feeCoverage,
      sessionCashFeeStatus: CalibrationCashFeeStatus.PostedAccountLevel,
      observedCashFeeRows: 1,
      postedCashFeeRows: 1,
      postedCashFeeSignedMicros: '-250000',
    },
    entries: [
      {
        cycleId: doc.bindings.cycleId,
        authorityGenerationHash: doc.bindings.authorityGenerationHash,
        entryIntentId: intentId,
        parentBrokerOrderId: 'parent-1',
        entryDecisionHash: doc.contentHash,
        symbol: target.symbol,
        side: OrderSide.Buy,
        setup: null,
        proposalId: null,
        sqlWitnessPassed: true,
        canonicalDecisionVerified: false,
        exactV44Proof: false,
        v44ProofFailureReasons: [CalibrationV44FailureReason.CanonicalDecisionUnverified],
        selectedStructuralSupport: null,
        modeledGainMicros: null,
        modeledLossMicros: null,
        parentOrderObserved: true,
        parentFillCount: 1,
        parentFilledAtoms: target.quantityAtoms,
        parentAccountedWithReceipt: true,
        openingPrecedesFills: true,
        parentPrecedesClosingFills: true,
        nativeOutcome: CalibrationNativeOutcome.NativeTarget,
        nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeTarget,
        closingFillCount: 1,
        rejectedClosingFillCount: 0,
        closingFilledAtoms: target.quantityAtoms,
        closingAccountedWithReceipt: true,
        directFillFeesVerified: false,
        directParentFeeMicros: null,
        directClosingFeeMicros: '15000',
        realizedPnlMicros: '4200000',
        firstParentFillAt: '2026-09-04T15:06:00.000000000Z',
        firstClosingFillAt: '2026-09-04T16:00:00.000000000Z',
      },
    ],
  })

  expect(Result.isSuccess(decodeJevCalibrationInventory(sqlWitness))).toBe(true)

  const verified = verifyCalibrationInventoryDecisions({
    sqlInventory: sqlWitness,
    scope: { accountId, sessionDate },
    lineageRows: [lineageRow],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(Result.isSuccess(decodeJevCalibrationInventory(verified))).toBe(true)
  expect(verified.verificationLevel).toBe(CalibrationVerificationLevel.CanonicalVerified)
  expect(verified.entries[0]).toMatchObject({
    canonicalDecisionVerified: true,
    exactV44Proof: true,
    v44ProofFailureReasons: [],
    directFillFeesVerified: false,
    directParentFeeMicros: null,
    directClosingFeeMicros: '15000',
  })
  expect(verified.entries[0]?.selectedStructuralSupport).not.toBeNull()
  expect(verified.stageCounts.exactV44ProofEntries).toBe(1)
  expect(verified.stageCounts.v44WithUnknownCompleteFeeCoverage).toBe(1)
  expect(verified.feeCoverage.perEntryFeeCoverage).toBe('UNKNOWN')
  expect(verified.feeCoverage.completeSessionFeeCoverage).toBe('UNKNOWN')
  expect(verified.feeCoverage.cryptoFeeCoverage).toBe('UNKNOWN')
  expect(verified.feeCoverage.v44VerifiedDirectParentFeeMicros).toBeNull()
  expect(verified.feeCoverage.v44VerifiedDirectClosingFeeMicros).toBe('15000')

  // Tampered document retaining original contentHash fails canonical hash verification.
  const tamperedDoc = { ...doc, entryLimitSlippageBps: (doc.entryLimitSlippageBps ?? 0) + 1 }
  const rejectedTampered = verifyCalibrationInventoryDecisions({
    sqlInventory: sqlWitness,
    scope: { accountId, sessionDate },
    lineageRows: [lineageRow],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(tamperedDoc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedTampered.entries[0]).toMatchObject({
    canonicalDecisionVerified: false,
    exactV44Proof: false,
    openingPrecedesFills: false,
    nativeOutcome: CalibrationNativeOutcome.Unknown,
    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    closingFillCount: 0,
    rejectedClosingFillCount: 1,
    closingFilledAtoms: '0',
    closingAccountedWithReceipt: false,
    directFillFeesVerified: false,
    directParentFeeMicros: null,
    directClosingFeeMicros: null,
    realizedPnlMicros: null,
    firstClosingFillAt: null,
  })
  expect(rejectedTampered.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.CanonicalDecisionVerificationFailed,
  )
  expect(rejectedTampered.stageCounts.openingBeforeFillEntries).toBe(0)
  expect(rejectedTampered.stageCounts.openingAfterFillViolationEntries).toBe(1)

  // Mismatched risk policy and qualification lineage fail closed and withhold outcome/economics.
  const rejectedLineage = verifyCalibrationInventoryDecisions({
    sqlInventory: sqlWitness,
    scope: { accountId, sessionDate },
    lineageRows: [
      {
        ...lineageRow,
        generation_risk_policy_hash: sha256('wrong-risk-policy'),
        generation_research_plan_hash: sha256('wrong-qualification'),
      },
    ],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedLineage.entries[0]).toMatchObject({
    exactV44Proof: false,
    nativeOutcome: CalibrationNativeOutcome.Unknown,
    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    realizedPnlMicros: null,
    directFillFeesVerified: false,
    directParentFeeMicros: null,
    directClosingFeeMicros: null,
    firstClosingFillAt: null,
  })
  expect(rejectedLineage.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.RiskPolicyLineageMismatch,
  )
  expect(rejectedLineage.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.QualificationLineageMismatch,
  )
  expect(rejectedLineage.stageCounts.exactV44GenerationEntries).toBe(0)

  // Retired authority generation (even via OBSERVE -> PAPER transition) fails closed and withholds economics.
  const rejectedRetiredGen = verifyCalibrationInventoryDecisions({
    sqlInventory: sqlWitness,
    scope: { accountId, sessionDate },
    lineageRows: [
      {
        ...lineageRow,
        generation_retired_at: '2026-09-04T14:00:00.000Z',
      },
    ],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedRetiredGen.entries[0]).toMatchObject({
    exactV44Proof: false,
    nativeOutcome: CalibrationNativeOutcome.Unknown,
    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    realizedPnlMicros: null,
    directFillFeesVerified: false,
    directParentFeeMicros: null,
    directClosingFeeMicros: null,
    firstClosingFillAt: null,
  })
  expect(rejectedRetiredGen.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.GenerationWindowMismatch,
  )
  expect(rejectedRetiredGen.stageCounts.exactV44GenerationEntries).toBe(0)

  // Positive control: generation retired AFTER entry, decision, and parent fill remains valid.
  const validBeforeRetirement = verifyCalibrationInventoryDecisions({
    sqlInventory: sqlWitness,
    scope: { accountId, sessionDate },
    lineageRows: [
      {
        ...lineageRow,
        generation_retired_at: '2026-09-04T20:00:00.000Z',
      },
    ],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(validBeforeRetirement.entries[0]?.exactV44Proof).toBe(true)
  expect(validBeforeRetirement.entries[0]?.nativeOutcome).toBe(CalibrationNativeOutcome.NativeTarget)

  // Sub-millisecond retirement boundaries preserve PostgreSQL microsecond precision (2D positive & negative controls).
  const firstEntry = sqlWitness.entries[0]
  if (firstEntry === undefined) throw new Error('Expected one SQL witness entry')
  const validSubMsBeforeRetirement = verifyCalibrationInventoryDecisions({
    sqlInventory: makeSqlWitnessInventoryFixture({
      ...sqlWitness,
      entries: [{ ...firstEntry, firstParentFillAt: '2026-09-04T15:06:00.123100000Z' }],
    }),
    scope: { accountId, sessionDate },
    lineageRows: [{ ...lineageRow, generation_retired_at: '2026-09-04T15:06:00.123456Z' }],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(validSubMsBeforeRetirement.entries[0]).toMatchObject({
    exactV44Proof: true,
    v44ProofFailureReasons: [],
    nativeOutcome: CalibrationNativeOutcome.NativeTarget,
    realizedPnlMicros: '4200000',
  })
  expect(validSubMsBeforeRetirement.stageCounts.calibrationReadyNativeTargetEntries).toBe(1)

  const rejectedSubMsAtRetirement = verifyCalibrationInventoryDecisions({
    sqlInventory: makeSqlWitnessInventoryFixture({
      ...sqlWitness,
      entries: [{ ...firstEntry, firstParentFillAt: '2026-09-04T15:06:00.123456000Z' }],
    }),
    scope: { accountId, sessionDate },
    lineageRows: [{ ...lineageRow, generation_retired_at: '2026-09-04T15:06:00.123456Z' }],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedSubMsAtRetirement.entries[0]?.exactV44Proof).toBe(false)
  expect(rejectedSubMsAtRetirement.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.GenerationWindowMismatch,
  )

  const rejectedSubMsBeforeActivation = verifyCalibrationInventoryDecisions({
    sqlInventory: sqlWitness,
    scope: { accountId, sessionDate },
    lineageRows: [{ ...lineageRow, generation_activated_at: `${doc.createdAt.slice(0, 23)}456Z` }],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedSubMsBeforeActivation.entries[0]?.exactV44Proof).toBe(false)
  expect(rejectedSubMsBeforeActivation.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.GenerationWindowMismatch,
  )

  const rejectedSubMsDecisionClockSkew = verifyCalibrationInventoryDecisions({
    sqlInventory: sqlWitness,
    scope: { accountId, sessionDate },
    lineageRows: [lineageRow],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: `${doc.createdAt.slice(0, 23)}456Z`,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedSubMsDecisionClockSkew.entries[0]?.exactV44Proof).toBe(false)
  expect(rejectedSubMsDecisionClockSkew.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.ShadowDecisionEnvelopeMismatch,
  )

  // Canonical nanosecond decision clock after fill flips openingPrecedesFills, recomputes stageCounts,
  // and withholds unverified NATIVE_TARGET + realizedPnlMicros + direct fees.
  const earlierFillNs = new Date(Date.parse(doc.createdAt) - 1).toISOString().replace('Z', '999999Z')
  const clockAfterFillWitness = makeSqlWitnessInventoryFixture({
    ...sqlWitness,
    entries: [
      {
        ...firstEntry,
        firstParentFillAt: earlierFillNs,
        directFillFeesVerified: true,
        directParentFeeMicros: '1000',
        directClosingFeeMicros: '15000',
      },
    ],
  })
  const rejectedClockAfterFill = verifyCalibrationInventoryDecisions({
    sqlInventory: clockAfterFillWitness,
    scope: { accountId, sessionDate },
    lineageRows: [lineageRow],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedClockAfterFill.entries[0]).toMatchObject({
    exactV44Proof: false,
    openingPrecedesFills: false,
    nativeOutcome: CalibrationNativeOutcome.Unknown,
    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    closingFillCount: 0,
    rejectedClosingFillCount: 1,
    closingFilledAtoms: '0',
    directFillFeesVerified: false,
    directParentFeeMicros: null,
    directClosingFeeMicros: null,
    realizedPnlMicros: null,
    firstClosingFillAt: null,
  })
  expect(rejectedClockAfterFill.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.DecisionClockAfterFill,
  )
  expect(rejectedClockAfterFill.stageCounts.openingBeforeFillEntries).toBe(0)
  expect(rejectedClockAfterFill.stageCounts.openingAfterFillViolationEntries).toBe(1)

  // Unverified application closure demotes exit and clears closing atoms/PnL/fees/timestamps.
  const appExitWitness = makeSqlWitnessInventoryFixture({
    ...sqlWitness,
    entries: [
      {
        ...firstEntry,
        nativeOutcome: CalibrationNativeOutcome.Unknown,
        nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownApplicationExit,
      },
    ],
  })
  const rejectedClosure = verifyCalibrationInventoryDecisions({
    sqlInventory: appExitWitness,
    scope: { accountId, sessionDate },
    lineageRows: [lineageRow],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [
      {
        cycle_id: doc.bindings.cycleId,
        created_at: '2026-09-04T19:00:00.000Z',
        expires_at: '2026-09-04T20:00:00.000Z',
        document: { schemaVersion: 'bayn.paper-cycle-closure.v1', forged: true },
      },
    ],
    applicationExitIntentRows: [
      {
        cycle_id: doc.bindings.cycleId,
        symbol: target.symbol,
        side: OrderSide.Sell,
        intent_id: sha256('app-close-intent'),
        authority_generation_hash: doc.bindings.authorityGenerationHash,
      },
    ],
  })
  expect(rejectedClosure.entries[0]).toMatchObject({
    nativeOutcome: CalibrationNativeOutcome.Unknown,
    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    closingFillCount: 0,
    rejectedClosingFillCount: 1,
    closingFilledAtoms: '0',
    closingAccountedWithReceipt: false,
    directClosingFeeMicros: null,
    realizedPnlMicros: null,
    firstClosingFillAt: null,
  })

  // SQL-reported PARENT_ORDER_FILL_MISMATCH (e.g., parent fill price worse than immutable opening limit)
  // keeps exactV44Proof = false and withholds outcomes and economics even when the decision itself is valid.
  const parentLimitViolatedWitness = makeSqlWitnessInventoryFixture({
    ...sqlWitness,
    entries: [
      {
        ...firstEntry,
        sqlWitnessPassed: false,
        v44ProofFailureReasons: [
          CalibrationV44FailureReason.ParentOrderFillMismatch,
          CalibrationV44FailureReason.CanonicalDecisionUnverified,
        ],
        nativeOutcome: CalibrationNativeOutcome.Unknown,
        nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
        closingFillCount: 0,
        rejectedClosingFillCount: 1,
        closingFilledAtoms: '0',
        closingAccountedWithReceipt: false,
        directParentFeeMicros: null,
        directClosingFeeMicros: null,
        realizedPnlMicros: null,
        firstClosingFillAt: null,
      },
    ],
  })
  const rejectedParentLimit = verifyCalibrationInventoryDecisions({
    sqlInventory: parentLimitViolatedWitness,
    scope: { accountId, sessionDate },
    lineageRows: [lineageRow],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(doc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedParentLimit.entries[0]).toMatchObject({
    sqlWitnessPassed: false,
    canonicalDecisionVerified: false,
    exactV44Proof: false,
    nativeOutcome: CalibrationNativeOutcome.Unknown,
    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    realizedPnlMicros: null,
    directParentFeeMicros: null,
    directClosingFeeMicros: null,
  })
  expect(rejectedParentLimit.entries[0]?.v44ProofFailureReasons).toEqual([
    CalibrationV44FailureReason.ParentOrderFillMismatch,
  ])
  expect(rejectedParentLimit.stageCounts.calibrationReadyNativeTargetEntries).toBe(0)

  // Invalid nested calendar string (2026-11-31) in strategyDecision.observedAt fails closed without throwing.
  const invalidCalDoc = {
    ...doc,
    strategyDecision: { ...doc.strategyDecision, observedAt: '2026-11-31T15:00:00.000Z' },
  }
  const rejectedInvalidCal = verifyCalibrationInventoryDecisions({
    sqlInventory: makeSqlWitnessInventoryFixture({
      ...sqlWitness,
      entries: [
        {
          ...firstEntry,
          sqlWitnessPassed: false,
          openingPrecedesFills: false,
          v44ProofFailureReasons: [
            CalibrationV44FailureReason.DecisionClockAfterFill,
            CalibrationV44FailureReason.CanonicalDecisionUnverified,
          ],
        },
      ],
    }),
    scope: { accountId, sessionDate },
    lineageRows: [lineageRow],
    decisionRows: [
      {
        cycle_id: doc.bindings.cycleId,
        decision_hash: doc.contentHash,
        document_json: JSON.stringify(invalidCalDoc),
        created_at: doc.createdAt,
      },
    ],
    closureRows: [],
    applicationExitIntentRows: [],
  })
  expect(rejectedInvalidCal.entries[0]).toMatchObject({
    exactV44Proof: false,
    openingPrecedesFills: false,
    nativeOutcome: CalibrationNativeOutcome.Unknown,
    nativeOutcomeDetail: CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
    realizedPnlMicros: null,
  })
  expect(rejectedInvalidCal.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.DecisionClockAfterFill,
  )
  expect(rejectedInvalidCal.entries[0]?.v44ProofFailureReasons).toContain(
    CalibrationV44FailureReason.CanonicalDecisionVerificationFailed,
  )
})

test('readJevCalibrationInventory fails closed before hitting Postgres on Dec 7-8 or malformed dates and sets read-only bounds on valid dates', async () => {
  let called = false
  const forbiddenSql = postgresQueryFixture(
    Object.assign(
      () => {
        called = true
        return Effect.die('Database must not be queried for excluded or malformed dates')
      },
      {
        withTransaction: () => {
          called = true
          return Effect.die('Transaction must not start for excluded or malformed dates')
        },
      },
    ),
  )

  for (const rejectedDate of ['2026-12-07', '2026-12-08', '2026-11-31', '2026-02-29', '2026-02-30'] as const) {
    const failure = await Effect.runPromise(
      provideTestLayer(
        Effect.flip(readJevCalibrationInventory(forbiddenSql, { accountId: 'paper-acct', sessionDate: rejectedDate })),
        NodeServices.layer,
      ),
    )
    expect(failure._tag).toBe('CalibrationInventoryError')
    expect(failure.operation).toBe('scope')
    expect(called).toBe(false)
  }

  for (const malformedDate of ['not-a-date', '2026-11-24 ', ' 2026-11-24', '']) {
    const failure = await Effect.runPromise(
      provideTestLayer(
        Effect.flip(
          readJevCalibrationInventory(forbiddenSql, {
            accountId: 'paper-acct',
            sessionDate: malformedDate as `${number}-${number}-${number}`,
          }),
        ),
        NodeServices.layer,
      ),
    )
    expect(failure._tag).toBe('CalibrationInventoryError')
    expect(failure.operation).toBe('scope')
    expect(called).toBe(false)
  }

  const statements: string[] = []
  const emptyInventory = makeSqlWitnessInventoryFixture()
  expect(Result.isSuccess(decodeJevCalibrationInventory(emptyInventory))).toBe(true)
  expect(Result.isFailure(decodeJevCalibrationInventory({ ...emptyInventory, extra: 1 }))).toBe(true)

  const okSql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) => {
        statements.push(parts.join('?').trim())
        return Effect.succeed([])
      },
      {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        unsafe: (query: string, params?: readonly unknown[]) => {
          statements.push(query.slice(0, 16))
          expect(params).toEqual(['paper-acct', '2026-11-24'])
          return Effect.succeed([{ inventory: emptyInventory }])
        },
      },
    ),
  )

  const result = await Effect.runPromise(
    provideTestLayer(
      readJevCalibrationInventory(okSql, { accountId: 'paper-acct', sessionDate: '2026-11-24' }),
      NodeServices.layer,
    ),
  )
  expect(statements).toEqual([
    'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY',
    "SET LOCAL statement_timeout = '8s'",
    "SET LOCAL lock_timeout = '2s'",
    "SET LOCAL timezone = 'UTC'",
    'WITH params AS M',
  ])
  expect(result.status).toBe(CalibrationInventoryStatus.UnmeasuredNoFilledEntries)
  expect(result.verificationLevel).toBe(CalibrationVerificationLevel.CanonicalVerified)

  // Measured session with an application-exit entry combines exit-intent and closure lookups into one round trip,
  // whereas a native-target entry issues zero application-exit/closure round trips.
  const runMeasuredRoundTripCount = async (detail: CalibrationNativeOutcomeDetail) => {
    let queryRoundTrips = 0
    const cycleId = sha256(`rt-cycle:${detail}`)
    const genHash = sha256(`rt-gen:${detail}`)
    const intentId = sha256(`rt-intent:${detail}`)
    const decHash = sha256(`rt-dec:${detail}`)
    const measuredInventory = makeSqlWitnessInventoryFixture({
      status: CalibrationInventoryStatus.Measured,
      entries: [
        {
          cycleId,
          authorityGenerationHash: genHash,
          entryIntentId: intentId,
          parentBrokerOrderId: 'parent-rt-1',
          entryDecisionHash: decHash,
          symbol: 'AAPL',
          side: OrderSide.Buy,
          setup: null,
          proposalId: null,
          sqlWitnessPassed: true,
          canonicalDecisionVerified: false,
          exactV44Proof: false,
          v44ProofFailureReasons: [CalibrationV44FailureReason.CanonicalDecisionUnverified],
          selectedStructuralSupport: null,
          modeledGainMicros: null,
          modeledLossMicros: null,
          parentOrderObserved: true,
          parentFillCount: 1,
          parentFilledAtoms: '1000000000',
          parentAccountedWithReceipt: true,
          openingPrecedesFills: true,
          parentPrecedesClosingFills: true,
          nativeOutcome:
            detail === CalibrationNativeOutcomeDetail.NativeTarget
              ? CalibrationNativeOutcome.NativeTarget
              : CalibrationNativeOutcome.Unknown,
          nativeOutcomeDetail: detail,
          closingFillCount: 1,
          rejectedClosingFillCount: 0,
          closingFilledAtoms: '1000000000',
          closingAccountedWithReceipt: true,
          directFillFeesVerified: false,
          directParentFeeMicros: '1000',
          directClosingFeeMicros: null,
          realizedPnlMicros: null,
          firstParentFillAt: '2026-11-24T15:06:00.000000000Z',
          firstClosingFillAt: '2026-11-24T19:05:00.000000000Z',
        },
      ],
    })
    const measuredSql = postgresQueryFixture(
      Object.assign(
        (parts: TemplateStringsArray) => {
          const text = parts.join('?').trim()
          return Effect.sync(() => {
            if (!text.startsWith('SET ')) {
              queryRoundTrips++
            }
            if (text.includes('application_exit_intents')) {
              return [{ application_exit_intents: [], closures: [] }]
            }
            return []
          })
        },
        {
          withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
          unsafe: () =>
            Effect.sync(() => {
              queryRoundTrips++
              return [{ inventory: measuredInventory }]
            }),
        },
      ),
    )
    const inv = await Effect.runPromise(
      provideTestLayer(
        readJevCalibrationInventory(measuredSql, { accountId: 'paper-acct', sessionDate: '2026-11-24' }),
        NodeServices.layer,
      ),
    )
    return { queryRoundTrips, inv }
  }

  // NativeTarget: 1 main SQL + 1 lineage + 1 shadow decision batch = 3 queries (0 exit/closure queries).
  const nativeRun = await runMeasuredRoundTripCount(CalibrationNativeOutcomeDetail.NativeTarget)
  expect(nativeRun.queryRoundTrips).toBe(3)

  // UnknownApplicationExit: adds exactly 1 combined exit-intent + closure round trip (= 4 queries total).
  const appExitRun = await runMeasuredRoundTripCount(CalibrationNativeOutcomeDetail.UnknownApplicationExit)
  expect(appExitRun.queryRoundTrips).toBe(4)
  expect(appExitRun.inv.entries[0]?.nativeOutcomeDetail).toBe(
    CalibrationNativeOutcomeDetail.UnknownInvalidClockOrParent,
  )
})
