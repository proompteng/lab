import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Effect, Result } from 'effect'

import { provideTestLayer } from '@/src/effect-test-support'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import {
  CalibrationCashFeeStatus,
  CalibrationInventoryStatus,
  CalibrationNativeOutcome,
  CalibrationNativeOutcomeDetail,
  CalibrationSetup,
  calibrationInventoryDevelopmentCutoffDate,
  calibrationInventorySchemaVersion,
  calibrationInventorySqlPath,
  decodeJevCalibrationInventory,
  extractParameterizedCalibrationInventorySql,
  parseCalibrationInventoryScope,
  readJevCalibrationInventory,
} from '@/tools/jev/calibration-inventory'

const scriptText = await Bun.file(calibrationInventorySqlPath).text()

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
    { accountId: 'paper-acct', sessionDate: '2026-02-30' },
    { accountId: 'paper-acct', sessionDate: '2026-11-31' },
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

test('extracts one parameterized read-only SQL query from calibration-inventory.sql with no leftover psql variables', () => {
  const parameterized = Result.getOrThrow(extractParameterizedCalibrationInventorySql(scriptText))
  expect(parameterized.startsWith('WITH ')).toBe(true)
  expect(parameterized).toContain('$1::text')
  expect(parameterized).toContain('$2::date')
  expect(parameterized).toContain("DATE '2026-12-07'")
  expect(parameterized).toContain("TIMESTAMPTZ '2026-12-07T00:00:00Z'")
  expect(parameterized).not.toMatch(/:'[A-Za-z0-9_]+'/)
  expect(parameterized).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i)
  // Guard against repeated TOAST decompression of multi-MB autonomous_cycle_shadow_decisions.document blobs.
  expect(parameterized.match(/\bd\.document\b/g)).toHaveLength(1)

  expect(Result.isFailure(extractParameterizedCalibrationInventorySql('SELECT 1'))).toBe(true)
  expect(
    Result.isFailure(
      extractParameterizedCalibrationInventorySql(
        "-- BEGIN CALIBRATION_INVENTORY_QUERY\nWITH x AS (SELECT :'account_id', :'extra') SELECT * FROM x\n-- END CALIBRATION_INVENTORY_QUERY",
      ),
    ),
  ).toBe(true)
})

test('readJevCalibrationInventory fails closed before hitting Postgres on Dec 7-8 dates and sets read-only bounds on valid dates', async () => {
  let called = false
  const forbiddenSql = postgresQueryFixture(
    Object.assign(
      () => {
        called = true
        return Effect.die('Database must not be queried for excluded dates')
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )

  for (const excluded of ['2026-12-07', '2026-12-08'] as const) {
    const failure = await Effect.runPromise(
      provideTestLayer(
        Effect.flip(readJevCalibrationInventory(forbiddenSql, { accountId: 'paper-acct', sessionDate: excluded })),
        NodeServices.layer,
      ),
    )
    expect(failure._tag).toBe('CalibrationInventoryError')
    expect(failure.operation).toBe('scope')
    expect(called).toBe(false)
  }

  const statements: string[] = []
  const fixtureInventory = {
    schemaVersion: calibrationInventorySchemaVersion,
    sessionDate: '2026-11-24',
    accountBindingHash: 'a'.repeat(64),
    sessionStartAtUtc: '2026-11-24T05:00:00.000Z',
    sessionEndAtExclusiveUtc: '2026-11-25T05:00:00.000Z',
    developmentCutoffUtc: '2026-12-07T00:00:00.000Z',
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
    bounds: {
      maxCandidateCycles: 5000,
      maxFilledEntryRoots: 500,
      cyclesTruncated: false,
      rootsTruncated: false,
      truncated: false,
    },
    status: CalibrationInventoryStatus.Measured,
    stageCounts: {
      sessionCycles: 1,
      sessionJevStrategyCycles: 1,
      sessionExactV44ProtocolCycles: 1,
      observedParentFillEntries: 1,
      observedParentFillCount: 1,
      accountedParentFillEntries: 1,
      openingBeforeFillEntries: 1,
      openingAfterFillViolationEntries: 0,
      exactV44GenerationEntries: 1,
      shadowDecisionsJoined: 1,
      exactV44ProofEntries: 1,
      nonV44OrUnprovenEntries: 0,
      v44WithSelectedStructuralSupport: 1,
      v44WithMissingStructuralSupport: 0,
      v44NativeTargetEntries: 1,
      v44NativeStopEntries: 0,
      v44NativeOutcomeUnknownEntries: 0,
      v44UnknownApplicationExitEntries: 0,
      v44UnknownMixedOrPartialEntries: 0,
      v44UnknownNoObservedExitEntries: 0,
      v44UnknownInvalidOrUnverifiedEntries: 0,
      calibrationReadyNativeTargetEntries: 1,
      calibrationReadyNativeStopEntries: 0,
      calibrationReadyNativeOutcomeUnknownEntries: 0,
      v44VerifiedDirectFillFeeEntries: 1,
      v44UnverifiedDirectFillFeeEntries: 0,
      v44WithSessionPostedCashFees: 0,
      v44WithUnknownOrIncompleteFeeCoverage: 1,
    },
    feeCoverage: {
      sessionCashFeeStatus: CalibrationCashFeeStatus.UnknownNoFeeRows,
      observedCashFeeRows: 0,
      postedCashFeeRows: 0,
      unpostedCashFeeRows: 0,
      postedCashFeeSignedMicros: null,
      v44VerifiedDirectParentFeeMicros: '0',
      v44VerifiedDirectClosingFeeMicros: '0',
      feeAllocationScope: 'ACCOUNT_LEVEL_DAILY_CASH_FEES_NOT_FILL_ATTRIBUTED',
      operatingCostCoverage: 'UNKNOWN',
    },
    cohortsByAuthorityGeneration: [],
    entries: [
      {
        cycleId: 'b'.repeat(64),
        authorityGenerationHash: 'c'.repeat(64),
        entryIntentId: 'd'.repeat(64),
        parentBrokerOrderId: 'parent-1',
        entryDecisionHash: 'e'.repeat(64),
        symbol: 'NVDA',
        side: 'BUY',
        setup: CalibrationSetup.BaseBreakout,
        proposalId: 'f'.repeat(64),
        exactV44Proof: true,
        v44ProofFailureReasons: [],
        selectedStructuralSupport: 0.78,
        modeledGainMicros: '25000000',
        modeledLossMicros: '12000000',
        parentOrderObserved: true,
        parentFillCount: 1,
        parentFilledAtoms: '10000000000',
        parentAccountedWithReceipt: true,
        openingPrecedesFills: true,
        parentPrecedesClosingFills: true,
        nativeOutcome: CalibrationNativeOutcome.NativeTarget,
        nativeOutcomeDetail: CalibrationNativeOutcomeDetail.NativeTarget,
        closingFillCount: 1,
        closingFilledAtoms: '10000000000',
        closingAccountedWithReceipt: true,
        directFillFeesVerified: true,
        directParentFeeMicros: '0',
        directClosingFeeMicros: '0',
        realizedPnlMicros: '25000000',
        firstParentFillAt: '2026-11-24T15:01:00.000000000Z',
        firstClosingFillAt: '2026-11-24T15:08:00.000000000Z',
      },
    ],
  }

  expect(Result.isSuccess(decodeJevCalibrationInventory(fixtureInventory))).toBe(true)
  expect(Result.isFailure(decodeJevCalibrationInventory({ ...fixtureInventory, extra: 1 }))).toBe(true)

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
          return Effect.succeed([{ inventory: fixtureInventory }])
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
  expect(result.status).toBe(CalibrationInventoryStatus.Measured)
  expect(result.stageCounts.v44NativeTargetEntries).toBe(1)
})
