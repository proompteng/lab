import { recordDecisionSources } from '../testing/decision-sources.test-support'
import { legacyReconciliationSchemaVersion } from '../execution/legacy-wire'
import { readRegisteredFinancialIdentity } from './capital-identity'
import { registerPairedSystemQualification } from './paired-admission'
import { requirePairedIncumbentWitness } from './paired-witness'
import { captureOperationalSafetySource } from './operational-safety-source'
import { ValkeyCache } from '../valkey-cache'
import { operationalRegistrationFixture } from './operational-period.test-support'
import { makeOperationalSafetyAudit, verifyStoredOperationalAssessment } from './operational-assessment'
import { registeredSchedule } from './schedule'
import { ObligationClass } from './reliability'
import {
  registerOperationalPeriod,
  readAssessmentRegistration,
  assessAndPersistOperational,
  readPersistedOperationalAssessment,
} from './postgres'
import { historicalRegistrationFixture } from './historical-registration.test-support'
import { strategyBoundRegistrationFixture } from './strategy-registration.test-support'
import { preparedAlphaRegistrationFixture } from './prepared-alpha-registration.test-support'
import { ResearchStrategyEngine } from './strategy-binding'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { executionOrderPlans } from './execution-plans'
import { readSystemExecutionOrders } from './execution-capture'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Redacted, Result, Schema } from 'effect'

import { PostgresClientLive } from '../db/postgres-client'
import { postgresMigrations } from '../db/postgres-migrations'
import { canonicalJsonV1Result, sha256 } from '../hash'
import { IsoDateSchema, UtcInstantSchema } from '../schemas'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import {
  activeEvaluationSessions,
  assessmentFixture,
  nativeRegistrationFixture,
  registrationFixture,
  testHash,
  withRegistrationCommitments,
  knownPayoffAssessmentFixture,
} from './fixtures.test-support'
import {
  assessAndPersistSystem,
  initializeQualificationHistory,
  readPersistedSystemAssessment,
  readSystemRegistration,
  registerSystemQualification,
  verifyNativeCashLedgerSources,
} from './postgres'
import {
  persistSystemSourceCut,
  readSystemSourceCut,
  RetainedSystemSourceCutSchema,
  SystemSourceCutSchema,
} from './source-cut'
import { EdgeStatus, QualificationVerdict, evaluateSystemAssessment } from './assessment'
import {
  readSystemCashObservations,
  readSystemFeeSettlementAnchors,
  readSystemControllerPasses,
  readSystemDurableObservations,
  readSystemDecisionAdmissions,
  readSystemMutationEvidence,
} from './capture-queries'
import { makePersistenceDocumentFixture } from './decision-persistence.test-support'
import { OrderSide, OrderStatus, Authority, makeResearchCapitalGrantGenerationResult } from '../execution/contracts'
import { cashSettlementLedgerPlan, prepareAccounting } from '../accounting/domain'
import { prepareCashSettlement } from '../accounting/cash-settlement'
import { planAccountingReceipt } from '../execution/store-decisions'
import { hashLedgerPlanResult } from '../ledger-plan'
import {
  makeResearchCapitalActivationRequest,
  makeResearchCapitalPlanHash,
  researchCapitalGrantProof,
} from '../execution/configuration'
import { config } from '../testing/runtime-fixtures'
import { bracketEvidenceFixture } from './bracket-evidence.test-support'
import { bindExecutionEvidence, captureExecutionOrders } from './execution-evidence'
import { makePostgresMutationStore } from '../execution/mutations/program'
import { WriterFenceLive } from '../execution/writer-fence'
import { formalModelExecutable, runFormalModel } from './formal-model.test-support'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { sourceTimestamp } from '../broker/observations'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import {
  defaultJevProtocolDocument,
  retainedJevProtocolV40Document,
  retainedJevProtocolV44Document,
  retainedJevProtocolV45Document,
} from '../jev/protocol'
import { qualificationDeadlines } from './configuration'
import { ExecutionControllerOutcome, ExecutionControllerStatusStore } from '../execution/controller-status'
import { ExecutionControllerStatusStoreLive } from '../db/execution-controller-status-postgres'
import { JevResearchPolicy, JevAcceptanceVersion } from '../jev/acceptance'
import { currentEntryMarkets } from '../execution/trading-scope'
import { makeJevObservation } from '../jev/observation'
import { makeCycleStore } from '../cycle/store/postgres'
import { makeCandidateObservationStore } from '../db/candidate-observation-postgres'
import {
  readReplayExecutionReceipt,
  replayExecutionAssumptions,
  ReplayExecutionReceiptSchema,
} from './replay-execution'

import { validateSystemRegistration, type SystemRegistration } from './policy'
import { emptySourceCutFixture } from './source-cut.test-support'
import {
  OperationalSourceCutSchema,
  persistOperationalSourceCut,
  readOperationalAssessmentSourceCut,
} from './operational-source-cut'
import {
  makeSystemSourceRecord,
  persistSystemSourceRecord,
  readSystemSourceRecord,
  SystemSourceRecordKind,
} from './source-records'
import {
  migratePostgresSchemaWhere,
  resetAndMigratePostgresSchema,
  resetAndMigratePostgresSchemaWhere,
} from '../testing/postgres-schema.test-support'

const postgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const history = {
  schemaVersion: 'bayn.system-qualification-history.v1',
  program: 'BAYN_SYSTEM_QUALIFICATION',
  historySourceHash: sha256('independent complete history audit'),
  auditedAt: '2026-10-01T00:00:00.000Z',
  attempts: [],
}
const databaseNow = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ now: UtcInstantSchema })))(
    yield* sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
  )
  const row = rows[0]
  if (row === undefined) throw new Error('Database clock is missing')
  return row.now
})
const fixtureSources = (value: SystemRegistration) =>
  new Set([
    value.calendar.sourceHash,
    ...value.costAllocationPlans.map((plan) => plan.basisSourceHash),
    ...('statisticalPlan' in value ? value.statisticalPlan.supports.map((s) => s.sourceHash) : []),
  ])
const registerFixture = (value: SystemRegistration) => registerSystemQualification(value, fixtureSources(value))

const seedOperationalAuthority = (base: ReturnType<typeof operationalRegistrationFixture>) =>
  Effect.gen(function* () {
    const binding = base.policies[0].capitalAuthorization
    if (binding === undefined) throw new Error('Missing existing capital fixture')
    const { generation, request } = binding
    const sql = yield* PgClient.PgClient
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
      VALUES (${generation.previousGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',1,clock_timestamp())`
    yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
      VALUES (${generation.reconciliationId},${legacyReconciliationSchemaVersion},${request.broker.accountId},${testHash('expected')},${testHash('expected')},${generation.reconciliationContentHash},'EXACT','[]'::jsonb,clock_timestamp())`
    yield* sql`INSERT INTO authority_generations
      (generation_hash,schema_version,maximum,authority_version,previous_generation_hash,activation_schema_version,
      account_id,broker_identity_schema_version,broker_identity_hash,broker_provider,broker_environment,risk_policy_hash,
      activated_at,activation_source_revision,activation_image_repository,activation_image_digest,strategy_name,
      strategy_behavior_hash,strategy_parameter_hash,strategy_parameter_schema_version,strategy_protocol_hash,
      proof_plan_hash,reconciliation_id,reconciliation_content_hash,research_plan_hash)
      VALUES (${generation.generationHash},'bayn.authority-generation-history.v1','PAPER',2,${generation.previousGenerationHash},
      'bayn.paper-authority-generation.v3',${request.broker.accountId},'bayn.broker-identity.v2',${request.broker.identityHash},'alpaca','sandbox',
      ${request.riskPolicyHash},clock_timestamp(),${request.activation.sourceRevision},${request.activation.imageRepository},${request.activation.imageDigest},
      'jev',${request.strategy.behaviorHash},${request.strategy.parameterHash},${request.strategy.parameterSchemaVersion},${request.strategy.protocolHash},
      ${request.grant.planHash},${generation.reconciliationId},${generation.reconciliationContentHash},${request.grant.planHash})`
  })

const insertFixtureLedgerPrefix = (
  sql: PgClient.PgClient,
  accountId: string,
  entries: readonly Result.Result.Success<ReturnType<typeof prepareAccounting>>[],
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      for (const [index, prepared] of entries.entries()) {
        const transaction = prepared.transaction
        yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
      source_event_id,source_sequence,occurred_at,observed_at)
    VALUES(${transaction.brokerEventId},'bayn.paper-broker-event.v1',${transaction.brokerEventId},'FILL','ALPACA',
      ${accountId},${`native-cash-fill-${index}`},${index + 1},${transaction.occurredAt},${transaction.occurredAt})`
        yield* sql`INSERT INTO fills(event_id,account_id,schema_version,fill_id,broker_order_id,client_order_id,
      symbol,side,quantity_atoms,price_atoms,fee_micros,source_timestamp,intent_id)
    VALUES(${transaction.brokerEventId},${accountId},'bayn.fill.v2',${`native-cash-fill-${index}`},
      ${`native-cash-order-${index}`},${`native-cash-client-${index}`},${transaction.symbol},${transaction.side},
      ${transaction.quantityAtoms},${transaction.priceAtoms},${transaction.feeMicros},
      ${transaction.occurredAt.replace('Z', '000000Z')},NULL)`
        yield* sql`INSERT INTO accounting_transactions(transaction_id,schema_version,broker_event_id,intent_id,account_id,
      symbol,side,quantity_atoms,price_atoms,notional_micros,fee_micros,cost_basis_micros,realized_pnl_micros,
      quantity_delta_atoms,cost_basis_delta_micros,cash_delta_micros,ledger_plan_hash,content_hash,occurred_at)
    VALUES(${transaction.transactionId},${transaction.schemaVersion},${transaction.brokerEventId},NULL,${accountId},
      ${transaction.symbol},${transaction.side},${transaction.quantityAtoms},${transaction.priceAtoms},
      ${transaction.notionalMicros},${transaction.feeMicros},${transaction.costBasisMicros},
      ${transaction.realizedPnlMicros},${transaction.quantityDeltaAtoms},${transaction.costBasisDeltaMicros},
      ${transaction.cashDeltaMicros},${transaction.ledgerPlanHash},${transaction.contentHash},${transaction.occurredAt})`
        const receipt = Result.getOrThrow(planAccountingReceipt(prepared, '2001', 7001))
        yield* sql`INSERT INTO accounting_receipts(receipt_id,schema_version,intent_id,broker_event_id,
      tigerbeetle_cluster_id,tigerbeetle_ledger,account_ids,transfer_ids,debit_micros,credit_micros,content_hash,recorded_at)
    VALUES(${receipt.receiptId},${receipt.schemaVersion},NULL,${receipt.brokerEventId},
      ${receipt.tigerBeetleClusterId},${receipt.tigerBeetleLedger},${receipt.accountIds}::numeric[],
      ${receipt.transferIds}::numeric[],${receipt.debitMicros},${receipt.creditMicros},${receipt.contentHash},
      ${transaction.occurredAt})`
      }
    }),
  )

const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    PostgresClientLive({
      operationTimeoutMs: 10000,
      postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
    }).pipe(Layer.provideMerge(NodeServices.layer)),
  )

postgres('PostgreSQL prospective system qualification', () => {
  const testUrl = baynTestPostgresUrl ?? ''
  const role = `bayn_assessment_test_app_${crypto.randomUUID().replaceAll('-', '')}`
  let roleCreated = false
  let template: PostgresTestTemplate
  let admissionTemplate: PostgresTestTemplate
  let database: PostgresTestDatabase | undefined
  let runtime: ReturnType<typeof makeRuntime>
  let databaseObservedAt: string | undefined
  const retainedRegistration = (
    sessionCount = 20,
    version = JevAcceptanceVersion.Current,
    protocolDocument: unknown = defaultJevProtocolDocument,
  ) => {
    if (databaseObservedAt === undefined) throw new Error('Database clock must precede fixture construction')
    return {
      ...registrationFixture(
        new Date(Date.parse(databaseObservedAt) - 1000).toISOString(),
        sessionCount,
        version,
        protocolDocument,
      ),
      priorAttemptHash: testHash(history),
    }
  }
  const registration = (sessionCount = 20) =>
    preparedAlphaRegistrationFixture(nativeRegistrationFixture(retainedRegistration(sessionCount)), {
      candidate: ResearchStrategyEngine.Jev,
      incumbent: ResearchStrategyEngine.Jev,
    })
  const closeDatabase = async () => {
    if (database === undefined) return
    const current = database
    database = undefined
    databaseObservedAt = undefined
    try {
      await runtime.dispose()
    } finally {
      await current.dispose()
    }
  }
  const openDatabase = async (source: PostgresTestTemplate) => {
    await closeDatabase()
    database = await source.clone()
    runtime = makeRuntime(database.url)
  }
  const grantApplicationAccess = Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* sql`GRANT USAGE ON SCHEMA public TO ${sql(role)}`
    yield* sql`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO ${sql(role)}`
    yield* sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${sql(role)}`
  })
  // The earliest registration schema predates application grants and all database-specific grants.
  const admissionPrefix = 156
  const restorePriorAdmission = async (lastMigration: number, access: 'application' | 'owner' = 'application') => {
    if (lastMigration < admissionPrefix) throw new Error('Admission predecessor predates the shared migration prefix')
    await openDatabase(admissionTemplate)
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* migratePostgresSchemaWhere((id) => id <= lastMigration)
        if (access === 'application') yield* grantApplicationAccess
        yield* initializeQualificationHistory(history, new Set([history.historySourceHash]))
        databaseObservedAt = yield* databaseNow
      }),
    )
  }
  beforeAll(async () => {
    admissionTemplate = await prepareClonedPostgres(testUrl, async (url) => {
      const schema = makeRuntime(url)
      try {
        await schema.runPromise(resetAndMigratePostgresSchemaWhere((id) => id <= admissionPrefix))
      } finally {
        await schema.dispose()
      }
    })
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const schema = makeRuntime(url)
      try {
        await schema.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* postgresMigrations
            yield* sql`CREATE ROLE ${sql(role)} NOLOGIN`
            roleCreated = true
            yield* grantApplicationAccess
          }),
        )
      } finally {
        await schema.dispose()
      }
    })
  }, 30000)
  beforeEach(async () => {
    await openDatabase(template)
    databaseObservedAt = await runtime.runPromise(
      initializeQualificationHistory(history, new Set([history.historySourceHash])).pipe(Effect.andThen(databaseNow)),
    )
  }, 30000)
  afterEach(closeDatabase)
  afterAll(async () => {
    try {
      try {
        await template?.dispose()
      } finally {
        await admissionTemplate?.dispose()
      }
    } finally {
      if (roleCreated) {
        const admin = makeRuntime(testUrl)
        try {
          await admin.runPromise(Effect.flatMap(PgClient.PgClient, (sql) => sql`DROP ROLE ${sql(role)}`))
        } finally {
          await admin.dispose()
        }
      }
    }
  })
  const asApplication = <A, E>(program: Effect.Effect<A, E, PgClient.PgClient>) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SET LOCAL ROLE ${sql(role)}`
          return yield* program
        }),
      )
    })

  test('retains source records once across concurrent archive writes and rejects every history mutation', async () => {
    const payload = { schemaVersion: 'synthetic-retained-source.v1', evidence: 'complete source bytes '.repeat(1000) }
    const record = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Decision, payload))
    const stored = await runtime.runPromise(
      Effect.all([asApplication(persistSystemSourceRecord(record)), asApplication(persistSystemSourceRecord(record))], {
        concurrency: 2,
      }),
    )
    expect(stored).toEqual([
      { recordHash: record.recordHash, kind: record.kind, payload },
      { recordHash: record.recordHash, kind: record.kind, payload },
    ])
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        expect(yield* sql`SELECT count(*)::integer AS count FROM system_source_records`).toEqual([{ count: 1 }])
        for (const mutation of [
          sql`UPDATE system_source_records SET payload_text='{}' WHERE record_hash=${record.recordHash}`,
          sql`DELETE FROM system_source_records WHERE record_hash=${record.recordHash}`,
          sql`TRUNCATE system_source_records`,
        ])
          expect(Exit.isFailure(yield* asApplication(mutation).pipe(Effect.exit))).toBe(true)
        expect(yield* readSystemSourceRecord(record.recordHash)).toEqual(stored[0])
      }),
    )
  })

  test('archive replay rejects missing, substituted and noncanonical records', async () => {
    const record = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Controller, { correct: false }))
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        expect(Exit.isFailure(yield* readSystemSourceRecord(record.recordHash).pipe(Effect.exit))).toBe(true)
        for (const substituted of [
          { ...record, recordHash: sha256('substituted source') },
          { ...record, kind: SystemSourceRecordKind.Decision },
          { ...record, payloadText: '{ "correct": false }' },
        ])
          expect(Exit.isFailure(yield* asApplication(persistSystemSourceRecord(substituted)).pipe(Effect.exit))).toBe(
            true,
          )
        expect(yield* sql`SELECT count(*)::integer AS count FROM system_source_records`).toEqual([{ count: 0 }])
        expect(yield* asApplication(persistSystemSourceRecord(record))).toEqual({
          recordHash: record.recordHash,
          kind: record.kind,
          payload: { correct: false },
        })
      }),
    )
  })

  test('native authority journals commit and roll back with the original state, including concurrent changes', async () => {
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
        VALUES (${sha256('native authority journal')},'bayn.authority-generation-history.v1','OBSERVE',1,clock_timestamp())`
          yield* sql`INSERT INTO authority_state(schema_version,generation_hash,maximum,effective,kill_state,version,updated_at)
        SELECT 'bayn.paper-authority.v1',generation_hash,'OBSERVE','OBSERVE','CLEAR',1,activated_at FROM authority_generations`
        }),
      ),
    )
    const update = Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      yield* sql`UPDATE authority_state SET kill_state='ACTIVE',reason='operator hold',version=version+1,
        updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE singleton`
    })
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(asApplication(update.pipe(Effect.andThen(Effect.fail('rollback hold'))))),
      ),
    ).toBe(true)
    const history = Effect.gen(function* () {
      return yield* (yield* PgClient.PgClient)`SELECT authority_version::integer AS version, previous_state AS previous, authority_state AS state FROM operational_safety_authority_transitions ORDER BY authority_version`
    })
    expect((await runtime.runPromise(history)).map((row) => row['version'])).toEqual([1])
    await runtime.runPromise(Effect.all([asApplication(update), asApplication(update)], { concurrency: 2 }))
    const journal = await runtime.runPromise(history)
    expect(journal.map((row) => row['version'])).toEqual([1, 2, 3])
    expect(journal[1]?.['previous']).toEqual(journal[0]?.['state'])
    expect(journal[2]?.['previous']).toEqual(journal[1]?.['state'])
    expect(
      await runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* PgClient.PgClient)`SELECT to_jsonb(a) AS state FROM authority_state a`
        }),
      ),
    ).toEqual([{ state: journal[2]?.['state'] }])
    for (const table of ['operational_safety_authority_transitions', 'operational_safety_mutation_admissions']) {
      for (const action of [
        `UPDATE ${table} SET captured_at=clock_timestamp()`,
        `DELETE FROM ${table}`,
        `TRUNCATE ${table}`,
      ]) {
        // An empty table still rejects TRUNCATE; row-level guards apply when rows exist.
        const result = await runtime.runPromiseExit(
          asApplication(
            Effect.gen(function* () {
              yield* (yield* PgClient.PgClient).unsafe(action)
            }),
          ),
        )
        if (table === 'operational_safety_authority_transitions' || action.startsWith('TRUNCATE'))
          expect(Exit.isFailure(result)).toBe(true)
      }
    }
  })

  test('operational registration preserves capital, has its own retained history and cannot certify economics', async () => {
    await restorePriorAdmission(223)
    const observedAt = await runtime.runPromise(databaseNow)
    const base = operationalRegistrationFixture(
      registrationFixture(undefined, undefined, JevAcceptanceVersion.Current, retainedJevProtocolV44Document),
      observedAt,
    )
    const definition = base.policies[0]
    const operationalHistory = {
      ...history,
      program: 'BAYN_OPERATIONAL_RELIABILITY',
      historySourceHash: base.retainedIncidentSources[0]!,
    }
    const prospective = { ...base, priorAttemptHash: testHash(operationalHistory) }
    const sources = new Set([
      prospective.calendar.sourceHash,
      ...prospective.retainedIncidentSources,
      operationalHistory.historySourceHash,
    ])
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* seedOperationalAuthority(base)
        yield* initializeQualificationHistory(operationalHistory, sources)
      }),
    )
    const authorityBefore = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* (yield* PgClient.PgClient)`SELECT * FROM authority_generations ORDER BY authority_version`
      }),
    )
    for (const configuration of [
      ...[null, sha256('bayn.execution-controller-plan.v3'), testHash('unregistered controller plan')].map(
        (controllerPlanHash) => ({ ...prospective.obligations.configuration, controllerPlanHash }),
      ),
      {
        ...registration().obligations.configuration,
        controllerPlanHash: prospective.obligations.configuration.controllerPlanHash,
        entryMarkets: currentEntryMarkets,
      },
    ]) {
      const unbound = {
        ...prospective,
        obligations: {
          ...prospective.obligations,
          ...Result.getOrThrow(qualificationDeadlines(configuration)),
          configuration,
        },
      }
      expect(
        Exit.isFailure(await runtime.runPromiseExit(asApplication(registerOperationalPeriod(unbound, sources)))),
      ).toBe(true)
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                const sql = yield* PgClient.PgClient
                yield* sql`INSERT INTO system_qualification_registrations
          (registration_hash,program,attempt_index,prior_attempt_hash,registered_at,first_open_at,last_close_at,payload_text)
          VALUES (${testHash(unbound)},${unbound.program},${unbound.attemptIndex},${unbound.priorAttemptHash},
            ${unbound.registeredAt},${unbound.calendar.sessions[0]!.openAt},${unbound.calendar.sessions[0]!.closeAt},
            ${Result.getOrThrow(canonicalJsonV1Result(unbound))})`
              }),
            ),
          ),
        ),
      ).toBe(true)
    }
    const saved = await runtime.runPromise(asApplication(registerOperationalPeriod(prospective, sources)))
    const baseline = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* (yield* PgClient.PgClient)`SELECT registration_hash, authority_state FROM operational_safety_baselines`
      }),
    )
    expect(baseline).toEqual([{ registration_hash: saved.registrationHash, authority_state: null }])

    for (const statement of [
      `INSERT INTO operational_safety_baselines(registration_hash,authority_state) VALUES ('${saved.registrationHash}',null)`,
      `INSERT INTO operational_safety_authority_transitions(authority_version,authority_state) VALUES (100,'{}')`,
      `INSERT INTO operational_safety_mutation_admissions(event_id,authority_state) VALUES ('${sha256('invented admission')}',null)`,
    ])
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                yield* (yield* PgClient.PgClient).unsafe(statement)
              }),
            ),
          ),
        ),
      ).toBe(true)

    const nativeSafety = await runtime.runPromise(
      captureOperationalSafetySource(
        config,
        saved.registrationHash,
        definition.riskPolicy.accountId,
        await runtime.runPromise(databaseNow),
      ).pipe(
        Effect.provideService(ValkeyCache, {
          get: () => Effect.die('No broker observation is published'),
          getVersioned: () => Effect.die('No broker observation is published'),
          existsAll: () => Effect.die('No broker observation is published'),
          put: () => Effect.die('read only'),
          putAll: () => Effect.die('read only'),
          remove: () => Effect.die('read only'),
        }),
      ),
    )
    expect(nativeSafety.baseline?.authority).toBeNull()
    expect(nativeSafety.authority).toBeNull()
    expect(nativeSafety.broker.status).toBe('UNAVAILABLE')
    for (const statement of [
      'UPDATE operational_safety_baselines SET captured_at=clock_timestamp()',
      'DELETE FROM operational_safety_baselines',
      'TRUNCATE operational_safety_baselines',
    ]) {
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                yield* (yield* PgClient.PgClient).unsafe(statement)
              }),
            ),
          ),
        ),
      ).toBe(true)
    }
    expect(await runtime.runPromise(readAssessmentRegistration(saved.registrationHash))).toEqual(prospective)
    expect(Exit.isFailure(await runtime.runPromiseExit(readSystemRegistration(saved.registrationHash)))).toBe(true)
    expect(
      await runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* PgClient.PgClient)`SELECT * FROM authority_generations ORDER BY authority_version`
        }),
      ),
    ).toEqual(authorityBefore)
    const { cut } = emptySourceCutFixture()
    const asOf = await runtime.runPromise(databaseNow)
    const savedCut = await runtime.runPromise(
      persistSystemSourceCut({
        ...cut,
        registrationHash: saved.registrationHash,
        asOf,
        runtimeConfigurationHash: prospective.obligations.runtimeConfigurationHash,
        financial: [],
        inference: [],
      }),
    )
    const safety = Result.getOrThrow(
      makeOperationalSafetyAudit({
        schemaVersion: 'bayn.operational-safety-audit.v1',
        coverage: 'COMPLETE',
        auditEvidenceHash: testHash('source-bound safety scan'),
        registrationHash: saved.registrationHash,
        asOf,
        violations: [],
      }),
    )
    sources.add(safety.sourceHash)
    sources.add(safety.auditEvidenceHash)
    const input = {
      schemaVersion: 'bayn.operational-assessment-input.v3',
      registration: prospective,
      sourceCutHash: savedCut.sourceCutHash,
    }
    const result = await runtime.runPromise(asApplication(assessAndPersistOperational(input, sources)))
    expect(result.verdict).toBe('INCONCLUSIVE')
    expect(result.economicQualification).toBe('NOT_ASSESSED')
    expect(result.evaluationPolicy).toBe('bayn.operational-native-safety.v1')
    const assertLegacyReadback = async (
      sourceCutHash: string,
      currentAssessmentHash: string,
      version: 'bayn.operational-assessment-input.v1' | 'bayn.operational-assessment-input.v2',
    ) => {
      const legacyInput = { ...input, safety, sourceCutHash, schemaVersion: version }
      const evidence = await runtime.runPromise(
        readOperationalAssessmentSourceCut(
          sourceCutHash,
          prospective,
          version === 'bayn.operational-assessment-input.v1' ? 'RETAINED_OPERATIONAL_V1' : 'CURRENT',
        ),
      )
      const legacy = {
        ...Result.getOrThrow(verifyStoredOperationalAssessment(legacyInput, evidence, sources)),
        verifiedSourceHashes: [...sources].sort(),
      }
      const legacyHash = testHash(legacy)
      const legacyText = Result.getOrThrow(canonicalJsonV1Result(legacy))
      const legacyInputText = Result.getOrThrow(canonicalJsonV1Result(legacyInput))
      // Seed the immutable row as the old application wrote it; current admission must not accept its contract.
      await runtime.runPromise(
        asApplication(
          Effect.gen(function* () {
            yield* (yield* PgClient.PgClient)`INSERT INTO operational_assessment_receipts
            (assessment_hash, registration_hash, source_cut_hash, as_of, verdict, input_text, assessment_text)
            VALUES (${legacyHash}, ${legacy.registrationHash}, ${legacy.sourceCutHash}, ${legacy.asOf},
              ${legacy.verdict}, ${legacyInputText}, ${legacyText})`
          }),
        ),
      )
      expect(await runtime.runPromise(readPersistedOperationalAssessment(legacyHash))).toEqual({
        ...legacy,
        assessmentHash: legacyHash,
      })
      expect(legacyHash).not.toBe(currentAssessmentHash)
      expect(
        Exit.isFailure(await runtime.runPromiseExit(asApplication(assessAndPersistOperational(legacyInput, sources)))),
      ).toBe(true)
    }
    for (const version of ['bayn.operational-assessment-input.v1', 'bayn.operational-assessment-input.v2'] as const)
      await assertLegacyReadback(savedCut.sourceCutHash, result.assessmentHash, version)
    const compact = Schema.decodeUnknownSync(OperationalSourceCutSchema)({
      ...savedCut.cut,
      schemaVersion: 'bayn.operational-source-cut.v1',
      records: [],
    })
    const missing = {
      kind: SystemSourceRecordKind.Controller,
      sourceId: testHash('missing pass'),
      recordHash: testHash('missing archive'),
    }
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(asApplication(persistOperationalSourceCut({ ...compact, records: [missing] }))),
      ),
    ).toBe(true)
    const record = Result.getOrThrow(
      makeSystemSourceRecord(SystemSourceRecordKind.Controller, { retained: 'database scope check' }),
    )
    await runtime.runPromise(asApplication(persistSystemSourceRecord(record)))
    const reference = { ...missing, recordHash: record.recordHash }
    for (const records of [[{ ...reference, kind: SystemSourceRecordKind.Decision }], [reference, reference]])
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(asApplication(persistOperationalSourceCut({ ...compact, records }))),
        ),
      ).toBe(true)
    const storedCompact = await runtime.runPromise(asApplication(persistOperationalSourceCut(compact)))
    const retainedOperationalHistory = Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      return {
        registrations: yield* sql`SELECT * FROM system_qualification_registrations ORDER BY registration_hash`,
        cuts: yield* sql`SELECT * FROM system_evidence_cuts ORDER BY source_cut_hash`,
        receipts: yield* sql`SELECT * FROM system_assessment_receipts ORDER BY assessment_hash`,
        sources: yield* sql`SELECT * FROM system_source_records ORDER BY record_hash`,
      }
    })
    const beforeEngineMigration = await runtime.runPromise(retainedOperationalHistory)
    await runtime.runPromise(postgresMigrations)
    expect(await runtime.runPromise(retainedOperationalHistory)).toEqual({
      ...beforeEngineMigration,
      registrations: beforeEngineMigration.registrations.map((row) => ({
        ...row,
        controller_plan_hash: prospective.obligations.configuration.controllerPlanHash,
      })),
    })
    const postMigrationCompact = { ...compact, asOf: await runtime.runPromise(databaseNow) }
    const postMigrationStored = await runtime.runPromise(
      asApplication(persistOperationalSourceCut(postMigrationCompact)),
    )
    const postMigrationReplayed = await runtime.runPromise(
      readOperationalAssessmentSourceCut(postMigrationStored.sourceCutHash, prospective),
    )
    expect('cut' in postMigrationReplayed && postMigrationReplayed.cut).toEqual(postMigrationCompact)
    expect(await runtime.runPromise(readSystemSourceCut(savedCut.sourceCutHash))).toEqual(savedCut.cut)
    expect(Exit.isFailure(await runtime.runPromiseExit(readSystemSourceCut(storedCompact.sourceCutHash)))).toBe(true)
    const replayed = await runtime.runPromise(
      readOperationalAssessmentSourceCut(storedCompact.sourceCutHash, prospective),
    )
    expect('cut' in replayed && replayed.cut).toEqual(compact)
    const compactResult = await runtime.runPromise(
      asApplication(assessAndPersistOperational({ ...input, sourceCutHash: storedCompact.sourceCutHash }, sources)),
    )
    expect(compactResult.verdict).toBe('INCONCLUSIVE')
    expect(compactResult.economicQualification).toBe('NOT_ASSESSED')
    const unboundObservation = {
      result: 'SUCCESS',
      outcome: 'WINDOW_CLOSED',
      executionIssuedAt: asOf,
      observedAt: asOf,
    }
    const unboundPass = {
      controllerKey: prospective.policies[0].capitalAuthorization!.request.broker.identityHash,
      planHash: prospective.obligations.configuration.controllerPlanHash,
      epoch: 1,
      sequence: 1,
      receiptHash: testHash(unboundObservation),
      completedAt: asOf,
      observation: unboundObservation,
    }
    const unboundRecord = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Controller, unboundPass))
    await runtime.runPromise(asApplication(persistSystemSourceRecord(unboundRecord)))
    const unboundCut = await runtime.runPromise(
      asApplication(
        persistOperationalSourceCut({
          ...compact,
          records: [
            { kind: unboundRecord.kind, sourceId: unboundPass.receiptHash, recordHash: unboundRecord.recordHash },
          ],
        }),
      ),
    )
    const unboundInput = { ...input, sourceCutHash: unboundCut.sourceCutHash }
    const unboundResult = await runtime.runPromise(asApplication(assessAndPersistOperational(unboundInput, sources)))
    expect(unboundResult.missing).toContain(`UNBOUND_CONTROLLER_BUILD:${unboundPass.receiptHash}`)
    const retainedArchiveInput = { ...unboundInput, safety, schemaVersion: 'bayn.operational-assessment-input.v1' }
    const retainedArchive = await runtime.runPromise(
      readOperationalAssessmentSourceCut(unboundCut.sourceCutHash, prospective, 'RETAINED_OPERATIONAL_V1'),
    )
    const retainedArchiveMaterial = {
      ...Result.getOrThrow(verifyStoredOperationalAssessment(retainedArchiveInput, retainedArchive, sources)),
      verifiedSourceHashes: [...sources].sort(),
    }
    expect(retainedArchiveMaterial.missing).not.toContain(`UNBOUND_CONTROLLER_BUILD:${unboundPass.receiptHash}`)
    const retainedArchiveHash = testHash(retainedArchiveMaterial)
    const retainedArchiveInputText = Result.getOrThrow(canonicalJsonV1Result(retainedArchiveInput))
    const retainedArchiveText = Result.getOrThrow(canonicalJsonV1Result(retainedArchiveMaterial))
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          yield* (yield* PgClient.PgClient)`INSERT INTO operational_assessment_receipts
        (assessment_hash, registration_hash, source_cut_hash, as_of, verdict, input_text, assessment_text)
        VALUES (${retainedArchiveHash}, ${retainedArchiveMaterial.registrationHash}, ${retainedArchiveMaterial.sourceCutHash},
          ${retainedArchiveMaterial.asOf}, ${retainedArchiveMaterial.verdict}, ${retainedArchiveInputText}, ${retainedArchiveText})`
        }),
      ),
    )
    expect(await runtime.runPromise(readPersistedOperationalAssessment(retainedArchiveHash))).toEqual({
      ...retainedArchiveMaterial,
      assessmentHash: retainedArchiveHash,
    })
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(asApplication(assessAndPersistOperational(retainedArchiveInput, sources))),
      ),
    ).toBe(true)
    expect(await runtime.runPromise(readPersistedOperationalAssessment(unboundResult.assessmentHash))).toEqual(
      unboundResult,
    )
    expect(await runtime.runPromise(readPersistedOperationalAssessment(result.assessmentHash))).toEqual(result)
    expect(await runtime.runPromise(readPersistedOperationalAssessment(compactResult.assessmentHash))).toEqual(
      compactResult,
    )
    for (const version of ['bayn.operational-assessment-input.v1', 'bayn.operational-assessment-input.v2'] as const)
      await assertLegacyReadback(storedCompact.sourceCutHash, compactResult.assessmentHash, version)
    const financialRegistration = await runtime.runPromise(asApplication(registerFixture(registration())))
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(
          asApplication(
            persistOperationalSourceCut({ ...compact, registrationHash: financialRegistration.registrationHash }),
          ),
        ),
      ),
    ).toBe(true)
    for (const action of [
      'UPDATE operational_assessment_receipts SET verdict=verdict',
      'DELETE FROM operational_assessment_receipts',
      'TRUNCATE operational_assessment_receipts',
    ])
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                yield* (yield* PgClient.PgClient).unsafe(action)
              }),
            ),
          ),
        ),
      ).toBe(true)
  })

  test('the streaming controller migration preserves retained polling registrations and their exact history', async () => {
    await restorePriorAdmission(195, 'owner')
    const financial = await runtime.runPromise(
      insertPriorRegistration(retainedRegistration(1, JevAcceptanceVersion.Current, retainedJevProtocolV40Document)),
    )
    expect(financial.registration.obligations.configuration.schemaVersion).toBe('bayn.qualification-runtime.v1')
    const observedAt = await runtime.runPromise(databaseNow)
    const base = operationalRegistrationFixture(financial.registration, observedAt)
    const operationalHistory = {
      ...history,
      program: 'BAYN_OPERATIONAL_RELIABILITY',
      historySourceHash: base.retainedIncidentSources[0]!,
    }
    const configuration = {
      ...financial.registration.obligations.configuration,
      controllerPlanHash: sha256('bayn.execution-controller-plan.v3'),
      entryMarkets: currentEntryMarkets,
    }
    const material = {
      ...base,
      priorAttemptHash: testHash(operationalHistory),
      obligations: {
        ...base.obligations,
        ...Result.getOrThrow(qualificationDeadlines(configuration)),
        configuration,
      },
    }
    const schedule = Result.getOrThrow(registeredSchedule(material))
    const retained = {
      ...material,
      obligations: {
        ...material.obligations,
        decisionScheduleHash: schedule.find((row) => row.class === ObligationClass.Decision)!.scheduleEvidenceHash,
        reconciliationScheduleHash: schedule.find((row) => row.class === ObligationClass.Reconciliation)!
          .scheduleEvidenceHash,
      },
    }
    const retainedHash = testHash(retained)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedOperationalAuthority(base)
        yield* initializeQualificationHistory(operationalHistory, new Set([operationalHistory.historySourceHash]))
        yield* sql`INSERT INTO system_qualification_registrations
          (registration_hash,program,attempt_index,prior_attempt_hash,registered_at,first_open_at,last_close_at,payload_text)
          VALUES (${retainedHash},${retained.program},${retained.attemptIndex},${retained.priorAttemptHash},
            ${retained.registeredAt},${retained.calendar.sessions[0]?.openAt},${retained.calendar.sessions[0]?.closeAt},
            ${Result.getOrThrow(canonicalJsonV1Result(retained))})`
        const before = yield* sql`SELECT registration_hash,payload_text,attempt_index,prior_attempt_hash,created_at
          FROM system_qualification_registrations ORDER BY program,attempt_index`
        const origins = yield* sql`SELECT * FROM system_qualification_origin ORDER BY program`
        yield* postgresMigrations
        expect(
          yield* sql`SELECT registration_hash,payload_text,attempt_index,prior_attempt_hash,created_at
          FROM system_qualification_registrations ORDER BY program,attempt_index`,
        ).toEqual(before)
        expect(yield* sql`SELECT * FROM system_qualification_origin ORDER BY program`).toEqual(origins)
        expect(yield* readSystemRegistration(financial.registrationHash)).toEqual(financial.registration)
        expect(yield* readAssessmentRegistration(retainedHash)).toEqual(retained)
      }),
    )
  })

  test('persists and reproduces an equity-only financial registration with its explicit native entry scope', async () => {
    const base = registration(1)
    const value = withRegistrationCommitments({
      ...base,
      calendar: { ...base.calendar, tradingMarkets: [...currentEntryMarkets] },
      obligations: {
        ...base.obligations,
        configuration: { ...base.obligations.configuration, entryMarkets: [...currentEntryMarkets] },
      },
    })
    const saved = await runtime.runPromise(asApplication(registerFixture(value)))
    expect(await runtime.runPromise(readSystemRegistration(saved.registrationHash))).toEqual(value)
    expect(saved.registration.calendar.tradingMarkets).toEqual(currentEntryMarkets)
  })

  test.each([1, 3, 21])('persists a %i-session registration with its actual closing boundary', async (sessionCount) => {
    const first = registration(sessionCount)
    const saved = await runtime.runPromise(asApplication(registerFixture(first)))
    expect(await runtime.runPromise(readSystemRegistration(saved.registrationHash))).toEqual(first)
    const next = withRegistrationCommitments({ ...first, attemptIndex: 2, priorAttemptHash: saved.registrationHash })
    const payload = Result.getOrThrow(canonicalJsonV1Result(next))
    const opening = next.calendar.sessions[0]
    const closing = next.calendar.sessions.at(-1)
    if (opening === undefined || closing === undefined) throw Error('Missing registered boundaries')
    const rejected = await runtime.runPromiseExit(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO system_qualification_registrations
        (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
        VALUES (${testHash(next)}, ${next.program}, ${next.attemptIndex}, ${next.priorAttemptHash}, ${next.registeredAt},
          ${opening.openAt}, ${new Date(Date.parse(closing.closeAt) + 1).toISOString()}, ${payload})`
        }),
      ),
    )
    expect(Exit.isFailure(rejected)).toBe(true)
    const accepted = await runtime.runPromise(asApplication(registerFixture(next)))
    expect(accepted.registration.attemptIndex).toBe(2)
    expect(accepted.registration.calendar.sessions).toHaveLength(sessionCount)
  })

  test('new economic admission verifies the native calendar artifact and rejects substituted windows at both boundaries', async () => {
    const input = registration(2)
    const sources = new Set([
      ...input.costAllocationPlans.map((plan) => plan.basisSourceHash),
      ...input.statisticalPlan.supports.map((support) => support.sourceHash),
    ])
    const missingCalendar = await runtime.runPromiseExit(asApplication(registerSystemQualification(input, sources)))
    expect(Exit.isFailure(missingCalendar)).toBe(true)
    sources.add(input.calendar.sourceHash)
    const [first, ...following] = input.calendar.sessions
    if (first === undefined) throw new Error('Missing calendar fixture')
    const shortClose = new Date(Date.parse(first.closeAt) - 1000).toISOString()
    const calendar = {
      ...input.calendar,
      sessions: [{ ...first, closeAt: shortClose }, ...following],
      marketCalendar: {
        ...input.calendar.marketCalendar,
        sessions: input.calendar.marketCalendar.sessions.map((row, index) =>
          index === 0 ? { ...row, closeAt: shortClose } : row,
        ),
      },
    }
    const last = input.calendar.sessions.at(-1)
    if (last === undefined) throw new Error('Missing final calendar session')
    const alteredProvider = {
      ...input,
      calendar: {
        ...input.calendar,
        marketCalendar: {
          ...input.calendar.marketCalendar,
          providerSessions: input.calendar.marketCalendar.providerSessions.map((row) =>
            row.date === last.sessionDate
              ? { ...row, regularOpenAt: new Date(Date.parse(row.regularOpenAt) + 1000).toISOString() }
              : row,
          ),
        },
      },
    }
    const marketCalendar = {
      ...input.calendar.marketCalendar,
      normalizedResponseHash: testHash('incorrect normalized calendar response'),
    }
    const alteredResponseHash = {
      ...input,
      calendar: { ...input.calendar, marketCalendar, sourceHash: testHash(marketCalendar) },
    }
    sources.add(alteredResponseHash.calendar.sourceHash)
    for (const invalid of [{ ...input, calendar }, alteredProvider, alteredResponseHash, retainedRegistration(2)]) {
      expect(
        Exit.isFailure(await runtime.runPromiseExit(asApplication(registerSystemQualification(invalid, sources)))),
      ).toBe(true)
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                const sql = yield* PgClient.PgClient
                const payload = yield* Effect.fromResult(canonicalJsonV1Result(invalid))
                yield* sql`INSERT INTO system_qualification_registrations
                  (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
                  VALUES (${sha256(payload)}, ${invalid.program}, ${invalid.attemptIndex}, ${invalid.priorAttemptHash},
                    ${invalid.registeredAt}, ${invalid.calendar.sessions[0]!.openAt}, ${invalid.calendar.sessions.at(-1)!.closeAt}, ${payload})`
              }),
            ),
          ),
        ),
      ).toBe(true)
    }
    const persisted = await runtime.runPromise(asApplication(registerSystemQualification(input, sources)))
    expect(await runtime.runPromise(readSystemRegistration(persisted.registrationHash))).toEqual(input)
  })

  test('assessment binds retained cash to immutable accounting in one database snapshot', async () => {
    const registered = await runtime.runPromise(asApplication(registerFixture(registration(2))))
    const candidate = registered.registration.policies.find((policy) => policy.policy === JevResearchPolicy.Candidate)
    if (candidate === undefined) throw new Error('Missing candidate definition')
    const accountId = candidate.riskPolicy.accountId
    const identity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        accountId,
        environment: BrokerEnvironment.Sandbox,
        provider: BrokerProvider.Alpaca,
      }),
    )
    const observedAt = await runtime.runPromise(databaseNow)
    const buyAt = new Date(Date.parse(observedAt) - 120_000).toISOString()
    const sellAt = new Date(Date.parse(observedAt) - 60_000).toISOString()
    const lateAt = new Date(Date.parse(observedAt) - 45_000).toISOString()
    const events = [testHash('native cash buy'), testHash('native cash sell'), testHash('native cash late buy')]
    const preparePair = (buyPriceAtoms: string, sellPriceAtoms: string) => [
      Result.getOrThrow(
        prepareAccounting(
          events[0]!,
          {
            schemaVersion: 'bayn.fill.v2',
            accountId,
            fillId: 'native-cash-fill-0',
            brokerOrderId: 'native-cash-order-0',
            clientOrderId: 'native-cash-client-0',
            symbol: 'AAPL',
            side: OrderSide.Buy,
            quantityAtoms: '1000000000',
            priceAtoms: buyPriceAtoms,
            feeMicros: '0',
            occurredAt: buyAt,
          },
          { quantityAtoms: '0', costMicros: '0' },
          7001,
        ),
      ),
      Result.getOrThrow(
        prepareAccounting(
          events[1]!,
          {
            schemaVersion: 'bayn.fill.v2',
            accountId,
            fillId: 'native-cash-fill-1',
            brokerOrderId: 'native-cash-order-1',
            clientOrderId: 'native-cash-client-1',
            symbol: 'AAPL',
            side: OrderSide.Sell,
            quantityAtoms: '1000000000',
            priceAtoms: sellPriceAtoms,
            feeMicros: '0',
            occurredAt: sellAt,
          },
          { quantityAtoms: '1000000000', costMicros: (BigInt(buyPriceAtoms) / 1000n).toString() },
          7001,
        ),
      ),
    ]
    const original = preparePair('100000001000', '107000001000')
    const rehashed = preparePair('96000001000', '103000001000')
    const late = Result.getOrThrow(
      prepareAccounting(
        events[2]!,
        {
          schemaVersion: 'bayn.fill.v2',
          accountId,
          fillId: 'native-cash-fill-2',
          brokerOrderId: 'native-cash-order-2',
          clientOrderId: 'native-cash-client-2',
          symbol: 'AAPL',
          side: OrderSide.Buy,
          quantityAtoms: '1000000000',
          priceAtoms: '50000000000',
          feeMicros: '0',
          occurredAt: lateAt,
        },
        { quantityAtoms: '0', costMicros: '0' },
        7001,
      ),
    )
    expect(rehashed.map(({ transaction }) => transaction.transactionId)).toEqual(
      original.map(({ transaction }) => transaction.transactionId),
    )
    await runtime.runPromise(
      Effect.flatMap(PgClient.PgClient, (sql) => insertFixtureLedgerPrefix(sql, accountId, original)),
    )
    const precisionAccountEventId = testHash('native cash precision event')
    const authenticSettlement = Result.getOrThrow(
      prepareCashSettlement(
        {
          schemaVersion: 'bayn.broker-cash-settlement.v1',
          accountId,
          transactionId: original[0]!.transaction.transactionId,
          transactionContentHash: original[0]!.transaction.contentHash,
          brokerEventId: original[0]!.transaction.brokerEventId,
          cashDeltaMicros: original[0]!.transaction.cashDeltaMicros,
          cashReportingQuantumMicros: '10000',
          precisionAccountEventId,
          observedAt: original[0]!.transaction.occurredAt,
          occurredAt: original[0]!.transaction.occurredAt,
        },
        7001,
      ),
    )
    const authenticSettlementRecord = {
      settlement_id: authenticSettlement.settlementId,
      data: authenticSettlement.data,
      rounding_delta_micros: authenticSettlement.roundingDeltaMicros,
      content_hash: authenticSettlement.contentHash,
      ledger_plan_hash: Result.getOrThrow(hashLedgerPlanResult(authenticSettlement.plan)),
      tigerbeetle_cluster_id: '2001',
      tigerbeetle_ledger: 7001,
      posted: true,
    }
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
            VALUES(${precisionAccountEventId},'bayn.paper-broker-event.v1',${precisionAccountEventId},'ACCOUNT',
              'ALPACA',${accountId},'native-cash-precision',100,${buyAt},${buyAt})`
            yield* sql`INSERT INTO account_snapshots(event_id,account_id,schema_version,status,currency,cash_micros,
              equity_micros,buying_power_micros)
            VALUES(${precisionAccountEventId},${accountId},'bayn.paper-account-snapshot.v2','ACTIVE','USD',
              1000000000,1000000000,1000000000)`
            yield* sql`INSERT INTO account_cash_reporting(account_event_id,quantum_micros)
              VALUES(${precisionAccountEventId},10000)`
            yield* sql`INSERT INTO broker_cash_settlements(settlement_id,transaction_id,account_id,
              precision_account_event_id,rounding_delta_micros,data,content_hash,ledger_plan_hash,
              tigerbeetle_cluster_id,tigerbeetle_ledger)
            VALUES(${authenticSettlement.settlementId},${authenticSettlement.data.transactionId},${accountId},
              ${precisionAccountEventId},${authenticSettlement.roundingDeltaMicros},
              ${sql.json(authenticSettlement.data)},${authenticSettlement.contentHash},
              ${authenticSettlementRecord.ledger_plan_hash},'2001',7001)`
          }),
        )
      }),
    )
    const beforePostingAsOf = await runtime.runPromise(databaseNow)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`UPDATE broker_cash_settlements SET posted_at=clock_timestamp()
          WHERE settlement_id=${authenticSettlement.settlementId}`
      }),
    )
    await runtime.runPromise(Effect.sleep('5 millis'))
    const reconciledAt = await runtime.runPromise(databaseNow)
    const asOf = await runtime.runPromise(databaseNow)
    const forgedRoundingMicros = '4000000'
    const forgedSettlement = {
      settlement_id: authenticSettlement.settlementId,
      data: authenticSettlement.data,
      rounding_delta_micros: forgedRoundingMicros,
      content_hash: authenticSettlement.contentHash,
      ledger_plan_hash: Result.getOrThrow(
        hashLedgerPlanResult(
          cashSettlementLedgerPlan(accountId, authenticSettlement.settlementId, forgedRoundingMicros, 7001),
        ),
      ),
      tigerbeetle_cluster_id: '2001',
      tigerbeetle_ledger: 7001,
      posted: true,
    }
    const fixture = assessmentFixture(registered.registration)
    const financial = registered.registration.policies.map((definition) => {
      const policy = fixture.input.policies.find((row) => row.policy === definition.policy)
      if (policy === undefined) throw new Error('Missing assessment policy')
      return {
        policy: definition.policy,
        sourceHash: testHash(['native accounting source', definition.policy]),
        accountBindingHash: definition.accountBindingHash,
        definitionHash: testHash(definition),
        cashHistory: null,
        sessions: policy.sessions.map((session) => ({
          sessionDate: session.sessionDate,
          evidenceHash: testHash(session),
          facts: null,
        })),
      }
    })
    const sourceMaterial = (
      transactions: typeof original,
      accountCashSettlements: readonly (typeof forgedSettlement)[] = [authenticSettlementRecord],
      positionReconciledAt = reconciledAt,
    ) => ({
      accounts: [
        {
          policy: JevResearchPolicy.Candidate,
          identity,
          forward: {
            account: { accountId },
            accountTransactions: transactions.map(({ transaction }) => transaction),
            accountPositionCounts: { reconciledAt: positionReconciledAt, exact: true },
            accountCashSettlements,
            accountFeeAccruals: [],
            accountBrokerFees: [],
            accountingReceiptsExact: true,
            ledgerExact: true,
            missingLedgerAccountCount: 0,
            unresolvedMutationCount: 0,
          },
        },
      ],
    })
    const makeCut = (
      transactions: typeof original,
      accountCashSettlements: readonly (typeof forgedSettlement)[] = [authenticSettlementRecord],
      cutAsOf = asOf,
      positionReconciledAt = reconciledAt,
    ) => {
      const retained = sourceMaterial(transactions, accountCashSettlements, positionReconciledAt)
      return Schema.decodeUnknownSync(SystemSourceCutSchema)({
        schemaVersion: 'bayn.system-source-cut.v6',
        alphaObservations: [],
        alphaBaselinePreparations: [],
        protectionIntents: [],
        decisionAdmissions: [],
        orders: [],
        registrationHash: registered.registrationHash,
        asOf: cutAsOf,
        runtimeConfigurationHash: registered.registration.obligations.runtimeConfigurationHash,
        financial,
        inference: [],
        inferenceLedgerEvidenceHash: testHash('native accounting inference ledger'),
        decisions: [],
        batches: [],
        mutations: [],
        fills: [],
        accountMarks: [],
        controllerPasses: [],
        durableObservations: [],
        sourceMaterial: retained,
        sourceMaterialHash: testHash(retained),
      })
    }
    const assessmentInput = (sourceCutHash: string, cutAsOf = asOf) => ({
      ...fixture.input,
      asOf: cutAsOf,
      registration: registered.registration,
      registrationReceiptHash: registered.registrationHash,
      sourceCutHash,
      policies: fixture.input.policies.map((policy) => ({
        ...policy,
        sessions: policy.sessions.map((session) => ({ ...session, financial: null, marks: [] })),
      })),
      realism: { expectedDecisionIds: [], expectedFillIds: [], decisions: [], fills: [], unsupportedAssumptions: [] },
      reliability: { ...fixture.input.reliability, asOf: cutAsOf, completions: [] },
      safety: {
        ...fixture.input.safety,
        coverage: 'INCOMPLETE' as const,
        registrationHash: registered.registrationHash,
        asOf: cutAsOf,
      },
    })
    const futurePostingCut = await runtime.runPromise(
      asApplication(
        persistSystemSourceCut(makeCut(original, [authenticSettlementRecord], beforePostingAsOf, reconciledAt)),
      ),
    )
    const futurePostingRejected = await runtime.runPromiseExit(
      assessAndPersistSystem(
        assessmentInput(futurePostingCut.sourceCutHash, beforePostingAsOf),
        fixture.verifiedSources,
      ),
    )
    expect(Exit.isFailure(futurePostingRejected)).toBe(true)
    if (Exit.isFailure(futurePostingRejected))
      expect(Cause.pretty(futurePostingRejected.cause)).toContain(
        'Native cash reconciliation occurs after its immutable source cut',
      )
    const originalCut = await runtime.runPromise(asApplication(persistSystemSourceCut(makeCut(original))))
    const accepted = await runtime.runPromiseExit(
      assessAndPersistSystem(assessmentInput(originalCut.sourceCutHash), fixture.verifiedSources),
    )
    if (Exit.isFailure(accepted)) throw new Error(Cause.pretty(accepted.cause))
    expect(Exit.isSuccess(accepted)).toBe(true)
    const reassigned = {
      accounts: sourceMaterial(original).accounts.map((account) => ({
        ...account,
        policy: JevResearchPolicy.Incumbent,
      })),
    }
    const reassignedCut = await runtime.runPromise(
      asApplication(
        persistSystemSourceCut({
          ...originalCut.cut,
          sourceMaterial: reassigned,
          sourceMaterialHash: testHash(reassigned),
        }),
      ),
    )
    const reassignmentRejected = await runtime.runPromiseExit(
      assessAndPersistSystem(assessmentInput(reassignedCut.sourceCutHash), fixture.verifiedSources),
    )
    if (Exit.isSuccess(reassignmentRejected)) throw new Error('An incumbent cannot borrow the candidate ledger')
    expect(Cause.pretty(reassignmentRejected.cause)).toContain(
      'Native cash witnesses belong to a different registered account',
    )
    const rehashedCut = await runtime.runPromise(asApplication(persistSystemSourceCut(makeCut(rehashed))))
    const rejected = await runtime.runPromiseExit(
      assessAndPersistSystem(assessmentInput(rehashedCut.sourceCutHash), fixture.verifiedSources),
    )
    expect(Exit.isFailure(rejected)).toBe(true)
    if (Exit.isFailure(rejected))
      expect(Cause.pretty(rejected.cause)).toContain('Native cash ledger witness differs from immutable accounting')
    const forgedSettlementCut = await runtime.runPromise(
      asApplication(persistSystemSourceCut(makeCut(original, [forgedSettlement]))),
    )
    const settlementRejected = await runtime.runPromiseExit(
      assessAndPersistSystem(assessmentInput(forgedSettlementCut.sourceCutHash), fixture.verifiedSources),
    )
    expect(Exit.isFailure(settlementRejected)).toBe(true)
    if (Exit.isFailure(settlementRejected))
      expect(Cause.pretty(settlementRejected.cause)).toContain(
        'Native cash ledger witness differs from immutable accounting',
      )

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const transaction = late.transaction
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
          source_event_id,source_sequence,occurred_at,observed_at)
        VALUES(${transaction.brokerEventId},'bayn.paper-broker-event.v1',${transaction.brokerEventId},'FILL','ALPACA',
          ${accountId},'native-cash-fill-2',3,${transaction.occurredAt},${transaction.occurredAt})`
            yield* sql`INSERT INTO fills(event_id,account_id,schema_version,fill_id,broker_order_id,client_order_id,
          symbol,side,quantity_atoms,price_atoms,fee_micros,source_timestamp,intent_id)
        VALUES(${transaction.brokerEventId},${accountId},'bayn.fill.v2','native-cash-fill-2','native-cash-order-2',
          'native-cash-client-2',${transaction.symbol},${transaction.side},${transaction.quantityAtoms},
          ${transaction.priceAtoms},${transaction.feeMicros},${transaction.occurredAt.replace('Z', '000000Z')},NULL)`
            yield* sql`INSERT INTO accounting_transactions(transaction_id,schema_version,broker_event_id,intent_id,account_id,
          symbol,side,quantity_atoms,price_atoms,notional_micros,fee_micros,cost_basis_micros,realized_pnl_micros,
          quantity_delta_atoms,cost_basis_delta_micros,cash_delta_micros,ledger_plan_hash,content_hash,occurred_at)
        VALUES(${transaction.transactionId},${transaction.schemaVersion},${transaction.brokerEventId},NULL,${accountId},
          ${transaction.symbol},${transaction.side},${transaction.quantityAtoms},${transaction.priceAtoms},
          ${transaction.notionalMicros},${transaction.feeMicros},${transaction.costBasisMicros},
          ${transaction.realizedPnlMicros},${transaction.quantityDeltaAtoms},${transaction.costBasisDeltaMicros},
          ${transaction.cashDeltaMicros},${transaction.ledgerPlanHash},${transaction.contentHash},${transaction.occurredAt})`
          }),
        )
      }),
    )
    const lateReceipt = Result.getOrThrow(planAccountingReceipt(late, '2001', 7001))
    const mixedCut = await runtime.runPromise(asApplication(persistSystemSourceCut(makeCut([...original, late]))))
    const { blocked, result: mixedRead } = await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const locked = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const writer = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`LOCK TABLE accounting_receipts IN ACCESS EXCLUSIVE MODE`
                yield* Deferred.succeed(locked, undefined)
                yield* Deferred.await(release)
                yield* sql`INSERT INTO accounting_receipts(receipt_id,schema_version,intent_id,broker_event_id,
                  tigerbeetle_cluster_id,tigerbeetle_ledger,account_ids,transfer_ids,debit_micros,credit_micros,
                  content_hash,recorded_at)
                VALUES(${lateReceipt.receiptId},${lateReceipt.schemaVersion},NULL,${lateReceipt.brokerEventId},
                  ${lateReceipt.tigerBeetleClusterId},${lateReceipt.tigerBeetleLedger},
                  ${lateReceipt.accountIds}::numeric[],${lateReceipt.transferIds}::numeric[],
                  ${lateReceipt.debitMicros},${lateReceipt.creditMicros},${lateReceipt.contentHash},${lateAt})`
              }),
            )
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(locked)
          const assessment = yield* assessAndPersistSystem(
            assessmentInput(mixedCut.sourceCutHash),
            fixture.verifiedSources,
          ).pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }))
          let blocked = false
          for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
            const rows = yield* sql<{ waiting: boolean }>`SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
                AND wait_event_type='Lock' AND query LIKE ${'%FROM accounting_receipts AS receipt%'}
                AND pid<>pg_backend_pid()
            ) AS waiting`
            blocked = rows[0]?.waiting === true
            if (!blocked) yield* Effect.sleep('5 millis')
          }
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(writer)
          return { blocked, result: yield* Fiber.join(assessment) }
        }),
      ),
    )
    expect(blocked).toBe(true)
    expect(Exit.isFailure(mixedRead)).toBe(true)
    if (Exit.isFailure(mixedRead))
      expect(Cause.pretty(mixedRead.cause)).toContain('Native cash ledger witness differs from immutable accounting')
  })

  test('the window migration preserves existing registration bytes, hashes and attempt order', async () => {
    await restorePriorAdmission(167, 'owner')
    const retained = withRegistrationCommitments({
      ...historicalRegistrationFixture(new Date(Date.parse(databaseObservedAt ?? '') - 1000).toISOString()),
      priorAttemptHash: testHash(history),
      policyHash: '7e465b71f52ae99a7f5a5254f04fde8b6432091f63ff51ef42bd1de02f92f90b',
      acceptanceProtocolHash: '33be41cdb552c926fdf003dd9320d570db4cd0012ae15227bc8338fd5f571375',
    })
    const retainedHash = testHash(retained)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const payload = Result.getOrThrow(canonicalJsonV1Result(retained))
        yield* sql`INSERT INTO system_qualification_registrations
        (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
        VALUES (${retainedHash}, ${retained.program}, ${retained.attemptIndex}, ${retained.priorAttemptHash}, ${retained.registeredAt},
          ${retained.calendar.sessions[0]?.openAt}, ${retained.calendar.sessions.at(-1)?.closeAt}, ${payload})`
      }),
    )
    const original = { registrationHash: retainedHash, registration: retained }
    expect(Exit.isFailure(await runtime.runPromiseExit(registerFixture(retained)))).toBe(true)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const before = yield* sql`SELECT registration_hash, payload_text, attempt_index, prior_attempt_hash, created_at
        FROM system_qualification_registrations`
        yield* postgresMigrations
        expect(
          yield* sql`SELECT registration_hash, payload_text, attempt_index, prior_attempt_hash, created_at
        FROM system_qualification_registrations`,
        ).toEqual(before)
      }),
    )
    const next = withRegistrationCommitments({
      ...registration(3),
      attemptIndex: 2,
      priorAttemptHash: original.registrationHash,
    })
    const saved = await runtime.runPromise(registerFixture(next))
    expect(saved.registration.attemptIndex).toBe(2)
    expect(saved.registration.calendar.sessions).toHaveLength(3)
    expect(await runtime.runPromise(readSystemRegistration(original.registrationHash))).toEqual(original.registration)
    const { input, verifiedSources } = assessmentFixture(retained)
    const asOf = await runtime.runPromise(databaseNow)
    const template = emptySourceCutFixture().cut
    const cut = {
      ...template,
      registrationHash: retainedHash,
      asOf,
      runtimeConfigurationHash: retained.obligations.runtimeConfigurationHash,
    }
    const savedCut = await runtime.runPromise(persistSystemSourceCut(cut))
    verifiedSources.add(savedCut.sourceCutHash)
    const historicalInput = {
      ...input,
      asOf,
      sourceCutHash: savedCut.sourceCutHash,
      reliability: { ...input.reliability, asOf, completions: [] },
      safety: { ...input.safety, asOf },
    }
    const historical = Result.getOrThrow(
      evaluateSystemAssessment(historicalInput, verifiedSources, JevAcceptanceVersion.RetainedV2),
    )
    expect(historical.verdict).not.toBe(QualificationVerdict.Qualified)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { assessmentHash, ...material } = historical
        yield* sql`INSERT INTO system_assessment_receipts
        (assessment_hash, registration_hash, source_cut_hash, as_of, verdict, input_text, assessment_text)
        VALUES (${assessmentHash}, ${retainedHash}, ${savedCut.sourceCutHash}, ${asOf}, ${historical.verdict},
          ${Result.getOrThrow(canonicalJsonV1Result(historicalInput))}, ${Result.getOrThrow(canonicalJsonV1Result(material))})`
      }),
    )
    expect(await runtime.runPromise(readPersistedSystemAssessment(historical.assessmentHash))).toEqual(historical)
  })

  test.each([
    [JevAcceptanceVersion.RetainedV2, 167, 20, retainedJevProtocolV40Document],
    [JevAcceptanceVersion.RetainedV3, 168, 20, retainedJevProtocolV40Document],
    [JevAcceptanceVersion.RetainedV4, 169, 4, retainedJevProtocolV44Document],
    [JevAcceptanceVersion.RetainedV5, 181, 4, retainedJevProtocolV44Document],
  ] as const)(
    'readPersistedSystemAssessment preserves immutable %s receipt with inference cut 1ms before close',
    async (version, priorMigration, sessionCount, protocolDocument) => {
      await restorePriorAdmission(priorMigration)
      const base = retainedRegistration(sessionCount, version, protocolDocument)
      const oldFirst = base.calendar.sessions[0]
      if (oldFirst === undefined) throw new Error('Missing first session')
      const nowMs = Date.parse(databaseObservedAt ?? '')
      const startMs =
        new Date(nowMs + 400).toISOString().slice(0, 10) !== new Date(nowMs + 500).toISOString().slice(0, 10)
          ? nowMs + 1500
          : nowMs + 400
      const openAt = new Date(startMs).toISOString()
      const closeAt = new Date(startMs + 100).toISOString()
      const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)(openAt.slice(0, 10))
      const retained = withRegistrationCommitments({
        ...base,
        costAllocationPlans: base.costAllocationPlans.map((plan) => ({
          ...plan,
          serviceStartDate: plan.serviceStartDate === oldFirst.sessionDate ? sessionDate : plan.serviceStartDate,
          serviceEndDateExclusive:
            plan.serviceEndDateExclusive === oldFirst.sessionDate ? sessionDate : plan.serviceEndDateExclusive,
          weights: plan.weights.map((entry) =>
            entry.sessionDate === oldFirst.sessionDate ? { ...entry, sessionDate } : entry,
          ),
        })),
        calendar: {
          ...base.calendar,
          sessions: base.calendar.sessions.map((s, i) => (i === 0 ? { sessionDate, openAt, closeAt } : s)),
        },
      })
      const retainedHash = testHash(retained)
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO system_qualification_registrations
          (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
          VALUES (${retainedHash}, ${retained.program}, 1, ${retained.priorAttemptHash}, ${retained.registeredAt},
            ${retained.calendar.sessions[0]?.openAt}, ${retained.calendar.sessions.at(-1)?.closeAt},
            ${Result.getOrThrow(canonicalJsonV1Result(retained))})`
        }),
      )
      await Bun.sleep(Math.max(0, Date.parse(closeAt) - Date.now() + 100))
      const asOf = await runtime.runPromise(databaseNow)
      const savedCut = await runtime.runPromise(
        persistSystemSourceCut({
          ...emptySourceCutFixture().cut,
          registrationHash: retainedHash,
          asOf,
          runtimeConfigurationHash: retained.obligations.runtimeConfigurationHash,
        }),
      )
      const f = assessmentFixture(retained)
      f.verifiedSources.add(savedCut.sourceCutHash)
      const firstSession = f.input.policies.find((p) => p.policy === JevResearchPolicy.Candidate)?.sessions[0]
      if (firstSession === undefined) throw new Error('Missing retained session')
      const preClose = new Date(Date.parse(closeAt) - 1).toISOString()
      const inferenceEvidence = { ...(firstSession.inferenceEvidence as Record<string, unknown>), asOf: preClose }
      f.verifiedSources.add(testHash(inferenceEvidence))
      const historicalInput = {
        ...f.input,
        asOf,
        sourceCutHash: savedCut.sourceCutHash,
        policies: f.input.policies.map((p) =>
          p.policy !== JevResearchPolicy.Candidate
            ? p
            : { ...p, sessions: p.sessions.map((s, i) => (i === 0 ? { ...s, inferenceEvidence } : s)) },
        ),
        reliability: { ...f.input.reliability, asOf, completions: [] },
        safety: { ...f.input.safety, asOf },
      }
      const original = Result.getOrThrow(evaluateSystemAssessment(historicalInput, f.verifiedSources, version))
      expect(original.verdict).toBe(QualificationVerdict.Rejected)
      expect(
        original.policies.find((p) => p.policy === JevResearchPolicy.Candidate)?.sessions[0]?.missing,
      ).not.toContain('SESSION_NOT_CLOSED')
      expect(original.violations).not.toContain(
        `${JevResearchPolicy.Candidate}:${sessionDate}:INFERENCE_SCOPE_MISMATCH`,
      )
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { assessmentHash, ...material } = original
          yield* sql`INSERT INTO system_assessment_receipts
          (assessment_hash, registration_hash, source_cut_hash, as_of, verdict, input_text, assessment_text)
          VALUES (${assessmentHash}, ${retainedHash}, ${savedCut.sourceCutHash}, ${asOf}, ${original.verdict},
            ${Result.getOrThrow(canonicalJsonV1Result(historicalInput))},
            ${Result.getOrThrow(canonicalJsonV1Result(material))})`
        }),
      )
      await runtime.runPromise(postgresMigrations)
      expect(await runtime.runPromise(readPersistedSystemAssessment(original.assessmentHash))).toEqual(original)
    },
  )

  test.each(['REGULAR_SESSION', 'NATIVE'] as const)(
    'the PostgreSQL qualification predicate checks the %s report and rejects substituted claims',
    async (hours) => {
      const f = knownPayoffAssessmentFixture(hours)
      const report = Result.getOrThrow(evaluateSystemAssessment(f.input, f.verifiedSources))
      expect(report.verdict).toBe(QualificationVerdict.Qualified)
      const numerical = report.numerical
      if (
        numerical === null ||
        !('confidence' in numerical) ||
        numerical.confidence === undefined ||
        !('profit' in numerical.confidence)
      )
        throw new Error('Missing conditional report')
      const confidence = numerical.confidence
      if (hours === 'NATIVE') {
        expect(confidence.paired.find((bound) => bound.control === JevResearchPolicy.Incumbent)).toMatchObject({
          lowerSumMicros: '900000000',
        })
      }
      const cases = [
        { evidence: report, valid: true },
        {
          evidence: {
            ...report,
            verdict: QualificationVerdict.Rejected,
            numerical: {
              ...numerical,
              confidence: { ...confidence, profit: { ...confidence.profit, lowerSumMicros: '-1' } },
            },
          },
          valid: true,
        },
        ...[
          { ...confidence, method: 'BOOTSTRAP' },
          { ...confidence, alpha: { numerator: '1', denominator: '1' } },
          { ...confidence, attemptIndex: 2 },
          { ...confidence, meanModel: 'UNSPECIFIED' },
          { ...confidence, meanModel: undefined },
          { ...confidence, supports: [] },
          { ...confidence, profit: { ...confidence.profit, count: '0' } },
          { ...confidence, profit: { ...confidence.profit, lowerSumMicros: '0' } },
          { ...confidence, paired: confidence.paired.slice(1) },
          { ...confidence, paired: confidence.paired.map(() => confidence.paired[0]) },
          { ...confidence, paired: confidence.paired.map((row) => ({ ...row, control: JevResearchPolicy.Candidate })) },
        ].map((confidence) => ({ evidence: { ...report, numerical: { ...numerical, confidence } }, valid: false })),
      ]
      for (const c of cases) {
        const rows = await runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            return yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ valid: Schema.Boolean })))(
              yield* sql`SELECT system_conditional_qualification_evidence_valid(${sql.json(f.input.registration)},${sql.json(c.evidence)}) AS valid`,
            )
          }),
        )
        expect(rows).toEqual([{ valid: c.valid }])
      }
    },
  )

  test.each([
    ['conditional confidence', 181, JevAcceptanceVersion.RetainedV5, 'bayn.system-registration.v3'],
    ['native calendar', 206, JevAcceptanceVersion.Current, 'bayn.system-registration.v4'],
    ['explicit engine binding', 223, JevAcceptanceVersion.Current, 'bayn.system-registration.v5'],
    ['prepared baseline', 224, JevAcceptanceVersion.Current, 'bayn.system-registration.v6'],
  ] as const)(
    '%s migration preserves the previous registration, receipt and attempt chain',
    async (_, prior, version, schema) => {
      await restorePriorAdmission(prior)
      const base = retainedRegistration(
        4,
        version,
        prior < 240
          ? retainedJevProtocolV44Document
          : prior < 241
            ? retainedJevProtocolV45Document
            : defaultJevProtocolDocument,
      )
      const retained =
        schema === 'bayn.system-registration.v6'
          ? strategyBoundRegistrationFixture(nativeRegistrationFixture(base), {
              candidate: ResearchStrategyEngine.Jev,
              incumbent: ResearchStrategyEngine.Jev,
            })
          : schema === 'bayn.system-registration.v5'
            ? nativeRegistrationFixture(base)
            : base
      expect(retained.schemaVersion).toBe(schema)
      const hash = testHash(retained)
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO system_qualification_registrations
        (registration_hash,program,attempt_index,prior_attempt_hash,registered_at,first_open_at,last_close_at,payload_text)
        VALUES (${hash},${retained.program},1,${retained.priorAttemptHash},${retained.registeredAt},
          ${retained.calendar.sessions[0]?.openAt},${retained.calendar.sessions.at(-1)?.closeAt},${Result.getOrThrow(canonicalJsonV1Result(retained))})`
        }),
      )
      const asOf = await runtime.runPromise(databaseNow)
      const cut = await runtime.runPromise(
        persistSystemSourceCut({
          ...emptySourceCutFixture().cut,
          ...(retained.schemaVersion === 'bayn.system-registration.v6'
            ? { schemaVersion: 'bayn.system-source-cut.v5' as const, alphaObservations: [] }
            : {}),
          registrationHash: hash,
          asOf,
          runtimeConfigurationHash: retained.obligations.runtimeConfigurationHash,
        }),
      )
      const f = assessmentFixture(retained)
      f.verifiedSources.add(cut.sourceCutHash)
      const input = {
        ...f.input,
        asOf,
        sourceCutHash: cut.sourceCutHash,
        reliability: { ...f.input.reliability, asOf, completions: [] },
        safety: { ...f.input.safety, asOf },
      }
      const original = Result.getOrThrow(evaluateSystemAssessment(input, f.verifiedSources, version))
      if (version === JevAcceptanceVersion.RetainedV5)
        expect(original.missing).toContain('STATISTICAL_COVERAGE_NOT_ESTABLISHED')
      expect(original.verdict).not.toBe(QualificationVerdict.Qualified)
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { assessmentHash, ...material } = original
          yield* sql`INSERT INTO system_assessment_receipts
        (assessment_hash,registration_hash,source_cut_hash,as_of,verdict,input_text,assessment_text)
        VALUES (${assessmentHash},${hash},${cut.sourceCutHash},${asOf},${original.verdict},
          ${Result.getOrThrow(canonicalJsonV1Result(input))},${Result.getOrThrow(canonicalJsonV1Result(material))})`
        }),
      )
      const snapshot = Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return {
          registrations: yield* sql`SELECT * FROM system_qualification_registrations ORDER BY attempt_index`,
          receipts: yield* sql`SELECT * FROM system_assessment_receipts ORDER BY assessment_hash`,
          cuts: yield* sql`SELECT * FROM system_evidence_cuts ORDER BY source_cut_hash`,
          authority: yield* sql`SELECT * FROM authority_generations ORDER BY authority_version`,
        }
      })
      const before = await runtime.runPromise(snapshot)
      await runtime.runPromise(postgresMigrations)
      expect(await runtime.runPromise(snapshot)).toEqual({
        ...before,
        registrations: before.registrations.map((row) => ({
          ...row,
          controller_plan_hash: retained.obligations.configuration.controllerPlanHash,
        })),
      })
      expect(await runtime.runPromise(readSystemRegistration(hash))).toEqual(retained)
      expect(await runtime.runPromise(readPersistedSystemAssessment(original.assessmentHash))).toEqual(original)
      expect(Result.getOrThrow(evaluateSystemAssessment(input, f.verifiedSources, version))).toEqual(original)
      expect(Exit.isFailure(await runtime.runPromiseExit(registerFixture(retained)))).toBe(true)
      const next = withRegistrationCommitments({ ...registration(1), attemptIndex: 2, priorAttemptHash: hash })
      const saved = await runtime.runPromise(registerFixture(next))
      expect(saved.registration.attemptIndex).toBe(2)
      expect(saved.registration.priorAttemptHash).toBe(hash)
      expect(await runtime.runPromise(readPersistedSystemAssessment(original.assessmentHash))).toEqual(original)
    },
  )

  test('current registration permits a selected control, approved PAPER limits and contracted discounts without issuing authority', async () => {
    const base = registration(4)
    const policies = base.policies
      .filter((p) => p.policy === JevResearchPolicy.Candidate || p.policy === JevResearchPolicy.Incumbent)
      .map((p) => {
        const riskPolicy = Result.getOrThrow(
          makeExecutionRiskPolicy(p.riskPolicy.accountId, p.riskPolicy.allowedSymbols, BrokerEnvironment.Sandbox),
        )
        return {
          ...p,
          riskPolicy,
          riskPolicyHash: testHash(riskPolicy),
          inferenceRateCard: {
            ...p.inferenceRateCard,
            rates: p.inferenceRateCard.rates.map((rate) =>
              rate.provider !== 'typesafe' ? rate : { ...rate, inputMicrosPerMillionTokens: '1' },
            ),
          },
        }
      })
    const proposal = withRegistrationCommitments({ ...base, policies, costAllocationPlans: [] })
    const saved = await runtime.runPromise(asApplication(registerFixture(proposal)))
    expect(saved.registration.policies).toHaveLength(2)
    expect(saved.registration.policies.some((p) => p.policy === JevResearchPolicy.Deployed)).toBe(false)
    expect(await runtime.runPromise(readSystemRegistration(saved.registrationHash))).toEqual(proposal)
    const rows = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql`SELECT count(*)::integer AS count FROM authority_generations`
      }),
    )
    expect(rows).toEqual([{ count: 0 }])
  })

  test('native admission requires a distinct serving Jev comparator with matched risk', async () => {
    const input = registration(4)
    const candidate = input.policies.find((p) => p.policy === JevResearchPolicy.Candidate)
    const incumbent = input.policies.find((p) => p.policy === JevResearchPolicy.Incumbent)
    if (candidate === undefined || incumbent === undefined) throw new Error('Missing native comparison')
    const changedRisk = { ...incumbent.riskPolicy, maxDailyLossMicros: '4999999999' }
    for (const invalid of [
      undefined,
      { ...incumbent, accountBindingHash: candidate.accountBindingHash },
      { ...incumbent, authorityGenerationHash: candidate.authorityGenerationHash },
      { ...incumbent, riskPolicy: changedRisk, riskPolicyHash: testHash(changedRisk) },
    ]) {
      const policies = input.policies.filter((p) => p !== incumbent)
      if (invalid !== undefined) policies.push(invalid)
      const proposal = withRegistrationCommitments({ ...input, policies })
      expect(Result.isFailure(validateSystemRegistration(proposal))).toBe(true)
      const payload = Result.getOrThrow(canonicalJsonV1Result(proposal))
      const direct = await runtime.runPromiseExit(
        asApplication(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* sql`INSERT INTO system_qualification_registrations
              (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
              VALUES (${sha256(payload)}, ${proposal.program}, 1, ${proposal.priorAttemptHash}, ${proposal.registeredAt},
                ${proposal.calendar.sessions[0]?.openAt}, ${proposal.calendar.sessions.at(-1)?.closeAt}, ${payload})`
          }),
        ),
      )
      expect(Exit.isFailure(direct)).toBe(true)
    }
    const proposal = withRegistrationCommitments({ ...input, policies: [candidate, incumbent] })
    const saved = await runtime.runPromise(asApplication(registerFixture(proposal)))
    expect(saved.registration.policies.map(({ policy }) => policy)).toEqual([
      JevResearchPolicy.Candidate,
      JevResearchPolicy.Incumbent,
    ])
  })

  test('direct SQL rejects incomplete, substituted and unordered statistical support without accepting a bootstrap substitute', async () => {
    const input = registration(4)
    for (const changes of [
      { statisticalPlan: null },
      { statisticalPlan: { ...input.statisticalPlan, supports: [] } },
      {
        statisticalPlan: {
          ...input.statisticalPlan,
          supports: input.statisticalPlan.supports.map((row) => ({ ...row, lowerMicros: '2', upperMicros: '1' })),
        },
      },
      {
        statisticalPlan: {
          ...input.statisticalPlan,
          supports: input.statisticalPlan.supports.map((row) => ({ ...row, lowerMicros: '1.5' })),
        },
      },
      {
        statisticalPlan: {
          ...input.statisticalPlan,
          supports: input.statisticalPlan.supports.map((row) => ({ ...row, sourceHash: null })),
        },
      },
      {
        statisticalPlan: {
          ...input.statisticalPlan,
          supports: input.statisticalPlan.supports.map(() => input.statisticalPlan.supports[0]),
        },
      },
      { bootstrap: { blockLengthSessions: 1, replicates: 1, seed: 1 } },
      { policyHash: testHash('retired policy') },
      { allocationMicros: '100000000001' },
    ]) {
      const payload = Result.getOrThrow(canonicalJsonV1Result({ ...input, ...changes }))
      const exit = await runtime.runPromiseExit(
        asApplication(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* sql`INSERT INTO system_qualification_registrations
              (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
              VALUES (${sha256(payload)}, ${input.program}, 1, ${input.priorAttemptHash}, ${input.registeredAt},
                ${input.calendar.sessions[0]?.openAt}, ${input.calendar.sessions.at(-1)?.closeAt}, ${payload})`
          }),
        ),
      )
      expect(Exit.isFailure(exit)).toBe(true)
    }
    expect((await runtime.runPromise(asApplication(registerFixture(input)))).registration.attemptIndex).toBe(1)
  })

  test('prospective attempt order continues beyond twelve without a bootstrap work quota', async () => {
    const base = registration(4)
    let priorAttemptHash = base.priorAttemptHash
    for (let attemptIndex = 1; attemptIndex <= 13; attemptIndex += 1) {
      const proposal = withRegistrationCommitments({
        ...base,
        attemptIndex,
        priorAttemptHash,
      })
      const saved = await runtime.runPromise(asApplication(registerFixture(proposal)))
      expect(saved.registration.attemptIndex).toBe(attemptIndex)
      priorAttemptHash = saved.registrationHash
    }
  }, 15000)

  test('registers and replays exact content, while preserving failed attempts and rejecting resets', async () => {
    const first = registration()
    const result = await runtime.runPromise(asApplication(registerFixture(first)))
    expect(await runtime.runPromise(asApplication(registerFixture(first)))).toEqual(result)
    expect(await runtime.runPromise(readSystemRegistration(result.registrationHash))).toEqual(first)
    expect(
      Exit.isFailure(await runtime.runPromiseExit(asApplication(registerFixture({ ...first, attemptIndex: 3 })))),
    ).toBe(true)
    const second = await runtime.runPromise(
      asApplication(
        registerFixture(
          withRegistrationCommitments({ ...first, attemptIndex: 2, priorAttemptHash: result.registrationHash }),
        ),
      ),
    )
    expect(second.registration.attemptIndex).toBe(2)
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(
          asApplication(registerFixture({ ...first, latencyStressProtocolHash: sha256('retuned') })),
        ),
      ),
    ).toBe(true)
  })

  test('history initialization rejects future audits and database columns that contradict the evidence', async () => {
    await runtime.runPromise(resetAndMigratePostgresSchema)
    const future = { ...history, auditedAt: '2999-01-01T00:00:00.000Z' }
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(initializeQualificationHistory(future, new Set([future.historySourceHash]))),
      ),
    ).toBe(true)
    for (const [count, hash] of [
      [1, testHash(history)],
      [0, sha256('wrong predecessor')],
    ] as const) {
      const exit = await runtime.runPromiseExit(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const text = Result.getOrThrow(canonicalJsonV1Result(history))
          yield* sql`INSERT INTO system_qualification_origin(program, prior_attempt_count, prior_attempt_hash, history_evidence_text, history_evidence_hash)
          VALUES (${history.program}, ${count}, ${hash}, ${text}, ${testHash(history)})`
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
    }
    expect(
      (await runtime.runPromise(initializeQualificationHistory(history, new Set([history.historySourceHash]))))
        .priorAttemptCount,
    ).toBe(0)
  })

  test('concurrent different candidates cannot acquire the same attempt index', async () => {
    const first = registration()
    const candidates = [
      first,
      withRegistrationCommitments({
        ...first,
        policies: first.policies.map((policy) => ({
          ...policy,
          sourceRevision: policy.policy === 'JEV' ? 'b'.repeat(40) : policy.sourceRevision,
        })),
      }),
    ]
    expect(testHash(candidates[0])).not.toBe(testHash(candidates[1]))
    for (const candidate of candidates) expect(Result.isSuccess(validateSystemRegistration(candidate))).toBe(true)
    const exits = await Promise.all(
      candidates.map((input) => runtime.runPromiseExit(asApplication(registerFixture(input)))),
    )
    expect(exits.filter(Exit.isSuccess)).toHaveLength(1)
    expect(exits.filter(Exit.isFailure)).toHaveLength(1)
  })

  test('cost allocation artifacts are required before admission and stored weights cannot be replaced', async () => {
    const first = registration()
    const sources = new Set([
      first.calendar.sourceHash,
      ...first.costAllocationPlans.map((plan) => plan.basisSourceHash),
      ...first.statisticalPlan.supports.map((row) => row.sourceHash),
    ])
    const plan = first.costAllocationPlans[0]
    if (plan === undefined) throw new Error('Missing cost plan')
    sources.delete(plan.basisSourceHash)
    expect(
      Exit.isFailure(await runtime.runPromiseExit(asApplication(registerSystemQualification(first, sources)))),
    ).toBe(true)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        expect(yield* sql`SELECT registration_hash FROM system_qualification_registrations`).toHaveLength(0)
      }),
    )
    sources.add(plan.basisSourceHash)
    const accepted = await runtime.runPromise(asApplication(registerSystemQualification(first, sources)))
    const changed = {
      ...first,
      costAllocationPlans: first.costAllocationPlans.map((value) => ({
        ...value,
        weights: value.weights.map((weight) => ({ ...weight, weight: '2' })),
      })),
    }
    expect(
      Exit.isFailure(await runtime.runPromiseExit(asApplication(registerSystemQualification(changed, sources)))),
    ).toBe(true)
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(
          asApplication(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const payload = yield* Effect.fromResult(canonicalJsonV1Result(changed))
              yield* sql`UPDATE system_qualification_registrations SET payload_text = ${payload} WHERE registration_hash = ${accepted.registrationHash}`
            }),
          ),
        ),
      ),
    ).toBe(true)
    expect((await runtime.runPromise(readSystemRegistration(accepted.registrationHash))).costAllocationPlans).toEqual(
      first.costAllocationPlans,
    )
  })

  test('application and direct database admission reject substituted or ambiguous deployed controls', async () => {
    const input = registration()
    for (const field of [
      'strategyHash',
      'parametersHash',
      'protocolHash',
      'executionModelHash',
      'promptsHash',
      'continuationAndExitsHash',
    ] as const) {
      const changed = {
        ...input,
        policies: input.policies.map((policy) =>
          policy.policy === 'DEPLOYED_BAYN' ? { ...policy, [field]: testHash(`substituted ${field}`) } : policy,
        ),
      }
      expect(Exit.isFailure(await runtime.runPromiseExit(asApplication(registerFixture(changed))))).toBe(true)
    }
    const invalidPolicies = [
      ...(
        [
          'strategyHash',
          'parametersHash',
          'protocolHash',
          'executionModelHash',
          'promptsHash',
          'continuationAndExitsHash',
        ] as const
      ).map((field) =>
        input.policies.map((policy) =>
          policy.policy === 'DEPLOYED_BAYN' ? { ...policy, [field]: testHash(`direct substituted ${field}`) } : policy,
        ),
      ),
      input.policies.map((policy) =>
        policy.policy === 'DEPLOYED_BAYN' ? { ...policy, policy: 'JEV_ABLATION' } : policy,
      ),
      input.policies.map((policy) =>
        policy.policy === 'JEV_ABLATION' ? { ...policy, policy: 'DEPLOYED_BAYN' } : policy,
      ),
    ]
    for (const policies of invalidPolicies) {
      const payload = Result.getOrThrow(canonicalJsonV1Result({ ...input, policies }))
      const exit = await runtime.runPromiseExit(
        asApplication(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* sql`INSERT INTO system_qualification_registrations
          (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
          VALUES (${sha256(payload)}, ${input.program}, 1, ${input.priorAttemptHash}, ${input.registeredAt},
            ${input.calendar.sessions[0]?.openAt}, ${input.calendar.sessions.at(-1)?.closeAt}, ${payload})`
          }),
        ),
      )
      expect(Exit.isFailure(exit)).toBe(true)
    }
    expect(
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          return yield* sql`SELECT registration_hash FROM system_qualification_registrations`
        }),
      ),
    ).toEqual([])
    expect((await runtime.runPromise(asApplication(registerFixture(input)))).registration.attemptIndex).toBe(1)
  })

  test('prospective registration accepts explicit uncapped sandbox turnover and retains its policy bytes', async () => {
    const input = registration()
    const policies = input.policies.map((definition) => {
      const riskPolicy = Result.getOrThrow(
        makeExecutionRiskPolicy(
          definition.riskPolicy.accountId,
          definition.riskPolicy.allowedSymbols,
          BrokerEnvironment.Sandbox,
        ),
      )
      return { ...definition, riskPolicy, riskPolicyHash: testHash(riskPolicy) }
    })
    const accepted = await runtime.runPromise(
      asApplication(registerFixture(withRegistrationCommitments({ ...input, policies }))),
    )
    const retained = await runtime.runPromise(readSystemRegistration(accepted.registrationHash))
    expect(retained.policies.map((definition) => definition.riskPolicy)).toEqual(
      policies.map((definition) => definition.riskPolicy),
    )
    expect(retained.policies.every((definition) => definition.riskPolicy.maxDailyTradedNotionalMicros === null)).toBe(
      true,
    )
  })

  test('risk expansion and missing material are rejected before a prospective attempt is admitted', async () => {
    const input = registration()
    const candidate = input.policies.find((policy) => policy.policy === 'JEV')
    if (candidate === undefined) throw new Error('Missing candidate')
    const risk = candidate.riskPolicy
    const invalid = [
      ...(
        [
          'maxOrderNotionalMicros',
          'maxSymbolExposureMicros',
          'maxGrossExposureMicros',
          'maxNetExposureMicros',
          'maxDailyTradedNotionalMicros',
        ] as const
      ).map((key) => {
        const limit = risk[key]
        if (limit === null) throw new Error('Expected bounded fixture policy')
        return { ...risk, [key]: (BigInt(limit) + 1n).toString() }
      }),
      { ...risk, maxGrossExposureMicros: null },
      { ...risk, maxDailyTradedNotionalMicros: null },
      { ...risk, schemaVersion: 'bayn.execution-risk-policy.v5', maxDailyTradedNotionalMicros: null },
      { ...risk, schemaVersion: 'bayn.execution-risk-policy.v5', maxDrawdownMicros: '10000000000' },
      null,
    ]
    for (const riskPolicy of invalid) {
      const changed = {
        ...input,
        policies: input.policies.map((policy) =>
          policy.policy === 'JEV' ? { ...policy, riskPolicy, riskPolicyHash: testHash(riskPolicy) } : policy,
        ),
      }
      expect(
        Exit.isFailure(await runtime.runPromiseExit(asApplication(registerSystemQualification(changed, new Set())))),
      ).toBe(true)
      const payload = Result.getOrThrow(canonicalJsonV1Result(changed))
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                const sql = yield* PgClient.PgClient
                yield* sql`INSERT INTO system_qualification_registrations
                (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
                VALUES (${sha256(payload)}, ${input.program}, 1, ${input.priorAttemptHash}, ${input.registeredAt},
                  ${input.calendar.sessions[0]?.openAt}, ${input.calendar.sessions.at(-1)?.closeAt}, ${payload})`
              }),
            ),
          ),
        ),
      ).toBe(true)
    }
    const accepted = await runtime.runPromise(asApplication(registerFixture(input)))
    expect(accepted.registration.attemptIndex).toBe(1)
    const retained = await runtime.runPromise(readSystemRegistration(accepted.registrationHash))
    expect(retained.policies.map((policy) => policy.riskPolicy)).toEqual(
      input.policies.map((policy) => policy.riskPolicy),
    )
  })

  test('an underpriced registered tariff is rejected before any prospective row is written', async () => {
    const input = registration()
    const tariff = replayRateCardFixture({
      jev: { inputMicrosPerMillionTokens: '41999', outputMicrosPerMillionTokens: '0' },
      chart: {
        inputMicrosPerMillionTokens: '1',
        outputMicrosPerMillionTokens: '0',
        cachedInputMicrosPerMillionTokens: '0',
        cacheWriteInputMicrosPerMillionTokens: '0',
      },
    })
    const lastClose = input.calendar.sessions.at(-1)?.closeAt
    if (lastClose === undefined) throw new Error('Missing last session')
    const inferenceRateCard = {
      ...tariff,
      rates: tariff.rates.map((rate) => ({
        ...rate,
        effectiveFrom: input.registeredAt,
        effectiveUntil: new Date(Date.parse(lastClose) + 1).toISOString(),
      })),
    }
    expect(
      Result.isSuccess(
        validateSystemRegistration(
          withRegistrationCommitments({
            ...input,
            policies: input.policies.map((policy) => ({
              ...policy,
              inferenceRateCard: {
                ...inferenceRateCard,
                rates: inferenceRateCard.rates.map((rate) =>
                  rate.provider === 'typesafe' ? { ...rate, inputMicrosPerMillionTokens: '42000' } : rate,
                ),
              },
            })),
          }),
        ),
      ),
    ).toBe(true)
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(
          asApplication(
            registerFixture({
              ...input,
              policies: input.policies.map((policy) => ({ ...policy, inferenceRateCard })),
            }),
          ),
        ),
      ),
    ).toBe(true)
    const rows = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql`SELECT registration_hash FROM system_qualification_registrations`
      }),
    )
    expect(rows).toEqual([])
    expect((await runtime.runPromise(asApplication(registerFixture(input)))).registration).toEqual(input)
  })

  test('application role cannot update, remove, truncate, or reinitialize the history', async () => {
    await runtime.runPromise(asApplication(registerFixture(registration())))
    for (const table of ['system_qualification_origin', 'system_qualification_registrations']) {
      for (const query of [
        `DELETE FROM ${table}`,
        `TRUNCATE ${table} CASCADE`,
        table === 'system_qualification_origin'
          ? `UPDATE ${table} SET prior_attempt_count = 0`
          : `UPDATE ${table} SET attempt_index = 1`,
      ]) {
        const exit = await runtime.runPromiseExit(
          asApplication(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              yield* sql.unsafe(query)
            }),
          ),
        )
        expect(Exit.isFailure(exit)).toBe(true)
      }
    }
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(
          asApplication(initializeQualificationHistory(history, new Set([history.historySourceHash]))),
        ),
      ),
    ).toBe(true)
  })

  test('the deferred deadline rejects a transaction that crosses the first market open', async () => {
    await restorePriorAdmission(206)
    const first = retainedRegistration()
    const databaseTime = await runtime.runPromise(databaseNow)
    const now = Date.parse(databaseTime)
    const openAt = new Date(now + 2000).toISOString()
    const closeAt = new Date(now + 3000).toISOString()
    const input = {
      ...first,
      calendar: {
        ...first.calendar,
        sessions: first.calendar.sessions.map((s, i) =>
          i === 0 ? { sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(openAt.slice(0, 10)), openAt, closeAt } : s,
        ),
      },
    }
    // Only this disposable database has a controllable clock, and only the test transaction resolves it first.
    await runtime.runPromise(
      Effect.flatMap(
        PgClient.PgClient,
        (sql) => sql`CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
          RETURN current_setting('bayn_test.now')::timestamptz`,
      ),
    )
    const exit = await runtime.runPromiseExit(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`SET LOCAL search_path = public, pg_catalog`
          yield* sql`SELECT set_config('bayn_test.now', ${databaseTime}, true)`
          yield* insertPriorRegistration(withRegistrationCommitments(input))
          expect(yield* sql`SELECT count(*)::integer AS count FROM system_qualification_registrations`).toEqual([
            { count: 1 },
          ])
          yield* sql`SELECT set_config('bayn_test.now', ${openAt}, true)`
        }),
      ),
    )
    if (!Exit.isFailure(exit)) throw new Error('The late registration committed')
    expect(Cause.pretty(exit.cause)).toContain('registration committed after the first open')
    const count = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql`SELECT count(*)::integer AS count FROM system_qualification_registrations`
      }),
    )
    expect(count).toEqual([{ count: 0 }])
  })

  test('database identity checks reject a missing field even when the supplied hash matches', async () => {
    const input = registration()
    const { environment: _environment, ...invalid } = input
    const payload = Result.getOrThrow(canonicalJsonV1Result(invalid))
    const exit = await runtime.runPromiseExit(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO system_qualification_registrations
        (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
        VALUES (${sha256(payload)}, ${input.program}, 1, ${input.priorAttemptHash}, ${input.registeredAt},
          ${input.calendar.sessions[0]?.openAt}, ${input.calendar.sessions.at(-1)?.closeAt}, ${payload})`
        }),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
  })

  test('financial capture resolves each exact registered account and rejects scope substitution', async () => {
    await restorePriorAdmission(296)
    const proposal = registration()
    const definitions = proposal.policies.toReversed()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        for (const [index, baseDefinition] of definitions.entries()) {
          let definition = baseDefinition
          const identity = yield* Effect.fromResult(
            makeBrokerIdentity({
              schemaVersion: 'bayn.broker-identity.v2',
              provider: BrokerProvider.Alpaca,
              environment: BrokerEnvironment.Sandbox,
              accountId: definition.riskPolicy.accountId,
            }),
          )
          const previous = testHash({ previous: definition.policy })
          const reconciliation = {
            ...nativeJevFixture(JevPurpose.Entry, undefined, identity.accountId).portfolio.brokerState.reconciliation,
            reconciliationId: testHash({ financialReconciliation: identity.accountId }),
          }
          const mandateMaterial = {
            activation: {
              sourceRevision: definition.sourceRevision,
              imageRepository: 'registry.example.test/lab/bayn',
              imageDigest: `sha256:${definition.imageDigest}`,
            },
            strategy: {
              name: 'jev',
              behaviorHash: definition.strategyHash,
              parameterHash: definition.parametersHash,
              parameterSchemaVersion: defaultJevProtocolDocument.schemaVersion,
              protocolHash: definition.protocolHash,
            },
            broker: {
              environment: identity.environment,
              accountId: identity.accountId,
              identityHash: identity.identityHash,
            },
            riskPolicyHash: definition.riskPolicyHash,
            limits: { maxOpenOrders: 0, maxPositions: 0 },
          } as const
          const planHash = Result.getOrThrow(
            makeResearchCapitalPlanHash({ schemaVersion: 'bayn.research-execution-plan.v1', ...mandateMaterial }),
          )
          const request = Result.getOrThrow(
            makeResearchCapitalActivationRequest({
              schemaVersion: 'bayn.research-execution-mandate.v1',
              grant: { _tag: 'Research', planHash },
              ...mandateMaterial,
            }),
          )
          const { schemaVersion: _proofSchema, ...proof } = researchCapitalGrantProof(request)
          const generation = Result.getOrThrow(
            makeResearchCapitalGrantGenerationResult({
              ...proof,
              schemaVersion: 'bayn.paper-authority-generation.v3',
              maximum: Authority.Execution,
              previousGenerationHash: previous,
              reconciliationId: reconciliation.reconciliationId,
              reconciliationContentHash: reconciliation.contentHash,
            }),
          )
          definition = { ...definition, authorityGenerationHash: generation.generationHash }
          const registered = {
            ...definition,
            accountBindingHash: testHash({
              schemaVersion: 'bayn.inference-cost-account.v1',
              accountId: identity.accountId,
            }),
          }
          expect(yield* readRegisteredFinancialIdentity(registered)).toBeNull()
          yield* sql`INSERT INTO authority_generations(generation_hash, schema_version, maximum, authority_version, activated_at)
          VALUES (${previous}, 'bayn.authority-generation-history.v1', 'OBSERVE', ${index * 2 + 1}, clock_timestamp())`
          yield* sql`INSERT INTO reconciliations
          (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
          VALUES (${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${identity.accountId},
            ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash}, 'EXACT',
            '[]'::jsonb, ${reconciliation.reconciledAt})`
          yield* sql`INSERT INTO authority_generations
          (generation_hash, schema_version, maximum, authority_version, previous_generation_hash, activation_schema_version,
           account_id, broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
           risk_policy_hash, activated_at, activation_source_revision, activation_image_repository, activation_image_digest,
           strategy_name, strategy_behavior_hash, strategy_parameter_hash, strategy_parameter_schema_version,
           strategy_protocol_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash, research_plan_hash)
          VALUES (${definition.authorityGenerationHash}, 'bayn.authority-generation-history.v1', 'PAPER', ${index * 2 + 2},
            ${previous}, 'bayn.paper-authority-generation.v3',
            ${identity.accountId}, ${identity.schemaVersion}, ${identity.identityHash}, ${identity.provider},
            ${identity.environment}, ${definition.riskPolicyHash}, clock_timestamp(),
            ${definition.sourceRevision}, 'registry.example.test/lab/bayn', ${`sha256:${definition.imageDigest}`},
            'jev', ${definition.strategyHash}, ${definition.parametersHash}, ${defaultJevProtocolDocument.schemaVersion},
            ${definition.protocolHash}, ${planHash}, ${reconciliation.reconciliationId},
            ${reconciliation.contentHash}, ${planHash})`
          let registrationHash: string | undefined
          if (definition.policy === JevResearchPolicy.Incumbent) {
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO authority_state
                  (schema_version, generation_hash, maximum, effective, kill_state, version, updated_at)
                  SELECT 'bayn.paper-authority.v1', generation_hash, 'OBSERVE', 'OBSERVE', 'CLEAR', 1, activated_at
                  FROM authority_generations WHERE generation_hash=${previous}`
                yield* sql`UPDATE authority_state AS s SET generation_hash=g.generation_hash, maximum='PAPER',
                  effective='PAPER', version=2, updated_at=g.activated_at
                  FROM authority_generations AS g WHERE s.singleton AND g.generation_hash=${generation.generationHash}`
              }),
            )
            const input = withRegistrationCommitments({
              ...proposal,
              policies: proposal.policies.map((policy) =>
                policy.policy === JevResearchPolicy.Incumbent ? registered : policy,
              ),
            })
            yield* Effect.scoped(
              Effect.gen(function* () {
                const peer = yield* Effect.acquireRelease(
                  Effect.tryPromise(() => admissionTemplate.clone()),
                  (peer) => Effect.promise(() => peer.dispose()),
                )
                const paired = registerPairedSystemQualification(input, fixtureSources(input), sql)
                yield* Effect.gen(function* () {
                  const candidate = yield* PgClient.PgClient
                  yield* migratePostgresSchemaWhere((id) => id <= 296)
                  yield* initializeQualificationHistory(history, new Set([history.historySourceHash]))
                  const saved = yield* paired
                  expect(yield* paired).toEqual(saved)
                  expect(yield* candidate`SELECT count(*)::integer AS count FROM qualification_pair_seals`).toEqual([
                    { count: 1 },
                  ])
                  expect(
                    yield* sql`SELECT count(*)::integer AS count FROM qualification_incumbent_witnesses
                      WHERE registration_hash=${saved.registrationHash} AND authority_version = 2`,
                  ).toEqual([{ count: 1 }])

                  const at = yield* databaseNow
                  const occurredAt = new Date(Date.parse(at) - 120_000).toISOString()
                  const entry = Result.getOrThrow(
                    prepareAccounting(
                      testHash('independent incumbent fill'),
                      {
                        schemaVersion: 'bayn.fill.v2',
                        accountId: identity.accountId,
                        fillId: 'native-cash-fill-0',
                        brokerOrderId: 'native-cash-order-0',
                        clientOrderId: 'native-cash-client-0',
                        symbol: 'AAPL',
                        side: OrderSide.Buy,
                        quantityAtoms: '1000000000',
                        priceAtoms: '100000000000',
                        feeMicros: '0',
                        occurredAt,
                      },
                      { quantityAtoms: '0', costMicros: '0' },
                      7001,
                    ),
                  )
                  yield* insertFixtureLedgerPrefix(sql, identity.accountId, [entry])
                  const base = emptySourceCutFixture().cut
                  const incumbentWitness = yield* requirePairedIncumbentWitness(
                    candidate,
                    sql,
                    saved.registrationHash,
                    generation.generationHash,
                  )
                  const cut = (transactions: readonly (typeof entry.transaction)[], capturedAt = at) => {
                    const sourceMaterial = {
                      incumbentWitness,
                      accounts: [
                        {
                          policy: JevResearchPolicy.Incumbent,
                          identity,
                          capturedAt,
                          forward: {
                            account: { accountId: identity.accountId },
                            accountTransactions: transactions,
                            accountCashSettlements: [],
                            accountPositionCounts: { reconciledAt: at, exact: true },
                            accountingReceiptsExact: true,
                            ledgerExact: true,
                            missingLedgerAccountCount: 0,
                            unresolvedMutationCount: 0,
                          },
                        },
                      ],
                    }
                    return {
                      ...base,
                      registrationHash: saved.registrationHash,
                      asOf: at,
                      sourceMaterial,
                      sourceMaterialHash: testHash(sourceMaterial),
                    }
                  }
                  yield* verifyNativeCashLedgerSources(saved.registration, cut([entry.transaction]), sql)
                  const wrongStore = yield* verifyNativeCashLedgerSources(
                    saved.registration,
                    cut([entry.transaction]),
                    candidate,
                  ).pipe(Effect.exit)
                  if (Exit.isSuccess(wrongStore)) throw new Error('Assessment used the candidate store as incumbent')
                  expect(Cause.pretty(wrongStore.cause)).toContain(
                    'Paired registration seal differs from the incumbent witness',
                  )
                  const omission = yield* verifyNativeCashLedgerSources(saved.registration, cut([]), sql).pipe(
                    Effect.exit,
                  )
                  if (Exit.isSuccess(omission)) throw new Error('Assessment accepted an omitted incumbent ledger entry')
                  expect(Cause.pretty(omission.cause)).toContain(
                    'Native cash ledger witness differs from immutable accounting',
                  )
                  const late = yield* verifyNativeCashLedgerSources(
                    saved.registration,
                    cut([entry.transaction], occurredAt),
                    sql,
                  ).pipe(Effect.exit)
                  if (Exit.isSuccess(late))
                    throw new Error('Assessment used the global cut to admit future incumbent evidence')
                  expect(Cause.pretty(late.cause)).toContain(
                    'Native cash reconciliation occurs after its immutable source cut',
                  )

                  const second = withRegistrationCommitments({
                    ...input,
                    attemptIndex: 2,
                    priorAttemptHash: saved.registrationHash,
                  })
                  const incomplete = yield* registerFixture(second)
                  const retry = yield* registerPairedSystemQualification(second, fixtureSources(second), sql).pipe(
                    Effect.exit,
                  )
                  if (Exit.isSuccess(retry)) throw new Error('Retry fabricated an incumbent witness')
                  expect(Cause.pretty(retry.cause)).toContain('no exact committed incumbent witness')
                  expect(
                    yield* sql`SELECT 1 FROM qualification_incumbent_witnesses
                    WHERE registration_hash=${incomplete.registrationHash}`,
                  ).toEqual([])
                }).pipe(
                  Effect.provide(
                    PostgresClientLive({
                      operationTimeoutMs: 10000,
                      postgres: { url: Redacted.make(peer.url), tls: false, caPath: '/unused' },
                    }),
                  ),
                )
              }),
            )
            const pause = sql`UPDATE authority_state SET effective='OBSERVE', kill_state='ACTIVE', reason='test pause',
              version=version+1, updated_at=greatest(clock_timestamp(), updated_at+interval '1 millisecond') WHERE singleton`
            const admitted = yield* Effect.scoped(
              Effect.gen(function* () {
                const inserted = yield* Deferred.make<void>()
                const commit = yield* Deferred.make<void>()
                const admission = yield* asApplication(
                  registerFixture(input).pipe(
                    Effect.tap(() => Deferred.succeed(inserted, undefined)),
                    Effect.tap(() => Deferred.await(commit)),
                  ),
                ).pipe(Effect.forkScoped({ startImmediately: true }))
                yield* Deferred.await(inserted).pipe(Effect.timeout('2 seconds'))
                const pendingPause = yield* asApplication(
                  sql`SET LOCAL lock_timeout='100ms'`.pipe(Effect.andThen(pause)),
                ).pipe(Effect.exit)
                yield* Deferred.succeed(commit, undefined)
                const saved = yield* Fiber.join(admission)
                if (Exit.isSuccess(pendingPause)) throw new Error('A pause crossed the uncommitted admission witness')
                expect(Cause.pretty(pendingPause.cause)).toContain('lock timeout')
                return saved
              }),
            )
            yield* pause
            registrationHash = admitted.registrationHash
            const paused = yield* registerFixture(
              withRegistrationCommitments({ ...input, attemptIndex: 2, priorAttemptHash: registrationHash }),
            )
            expect(
              Exit.isFailure(yield* Effect.exit(readRegisteredFinancialIdentity(registered, paused.registrationHash))),
            ).toBe(true)
          }
          expect(yield* readRegisteredFinancialIdentity(registered, registrationHash)).toEqual(identity)
          if (definition.policy === JevResearchPolicy.Candidate) {
            const build = {
              ...config.build,
              sourceRevision: 'c'.repeat(40),
              imageRepository: request.activation.imageRepository,
              imageDigest: `sha256:${testHash('current physical worker')}`,
            }
            const current = {
              ...registered,
              sourceRevision: build.sourceRevision,
              imageDigest: build.imageDigest.slice(7),
            }
            const lineage = {
              schemaVersion: 'bayn.research-capital-build-lineage.v1' as const,
              requestHash: request.requestHash,
              authoredActivation: request.activation,
              activation: {
                sourceRevision: build.sourceRevision,
                imageRepository: build.imageRepository,
                imageDigest: build.imageDigest,
              },
            }
            const authorized = { ...current, capitalAuthorization: { request, buildLineage: lineage, generation } }
            expect(yield* readRegisteredFinancialIdentity(authorized)).toEqual(identity)
            for (const invalid of [
              current,
              { ...authorized, sourceRevision: 'd'.repeat(40) },
              {
                ...authorized,
                capitalAuthorization: {
                  request,
                  generation,
                  buildLineage: { ...lineage, requestHash: testHash('wrong mandate') },
                },
              },
              {
                ...authorized,
                capitalAuthorization: {
                  request,
                  generation,
                  buildLineage: {
                    ...lineage,
                    activation: { ...lineage.activation, imageRepository: 'registry.example.test/foreign/bayn' },
                  },
                },
              },
            ])
              expect(Exit.isFailure(yield* Effect.exit(readRegisteredFinancialIdentity(invalid)))).toBe(true)
            expect(yield* readRegisteredFinancialIdentity(registered)).toEqual(identity)
          }
          for (const changed of [
            { ...registered, accountBindingHash: testHash('other account') },
            { ...registered, riskPolicyHash: testHash('other risk policy') },
            { ...registered, sourceRevision: 'b'.repeat(40) },
            { ...registered, imageDigest: testHash('other image') },
            { ...registered, strategyHash: testHash('other strategy') },
            { ...registered, parametersHash: testHash('other parameters') },
            { ...registered, protocolHash: testHash('other protocol') },
          ])
            expect(Exit.isFailure(yield* Effect.exit(readRegisteredFinancialIdentity(changed, registrationHash)))).toBe(
              true,
            )
        }
      }),
    )
  })

  test('cash capture reads the registered account and actual observation cut, preserving signed cash and intraminute observations', async () => {
    const at = (second: number) => new Date(Date.UTC(2026, 10, 2, 14, 30, second)).toISOString()
    const accountId = 'cash-projection-fixture'
    const scope = { accountBindingHash: testHash(accountId), openAt: at(0), closeAt: at(120), asOf: at(130) }
    const rows = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const [i, row] of [
              { accountId, occurred: -1, observed: -1, cash: '99' },
              { accountId, occurred: 0, observed: 1, cash: '1000' },
              { accountId, occurred: 30, observed: 31, cash: '-50' },
              { accountId, occurred: 30, observed: 31, cash: '-55' },
              { accountId, occurred: 60, observed: 131, cash: '1000000000' },
              { accountId: 'foreign-cash-account', occurred: 90, observed: 90, cash: '9999999999' },
              { accountId, occurred: 120, observed: 130, cash: '1005' },
              { accountId, occurred: 121, observed: 121, cash: '999' },
              { accountId, occurred: 150, observed: 151, cash: '990' },
              { accountId, occurred: 151, observed: 151, cash: '987' },
            ].entries()) {
              const id = testHash({ cashEvent: i })
              yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
          source_event_id,source_sequence,occurred_at,observed_at)
          VALUES(${id},'bayn.paper-broker-event.v1',${id},'ACCOUNT','ALPACA',${row.accountId},${String(i)},${i},${at(row.occurred)},${at(row.observed)})`
              yield* sql`INSERT INTO account_snapshots(event_id,account_id,schema_version,status,currency,cash_micros,equity_micros,buying_power_micros)
          VALUES(${id},${row.accountId},'bayn.paper-account-snapshot.v2','ACTIVE','USD',${row.cash},999999999999,999999999999)`
            }
            for (const [second, count] of [
              [119, 1],
              [125, 0],
              [151, 0],
              [152, 1],
            ] as const) {
              const id = testHash({ inventoryObservation: second })
              yield* sql`INSERT INTO position_snapshots(snapshot_id,schema_version,account_id,source_hash,observed_at,position_count,content_hash)
              VALUES(${id},'bayn.paper-position-snapshot.v1',${accountId},${id},${at(second)},${count},${id})`
            }
            for (const second of [145, 151, 152]) {
              const id = testHash({ cashReconciliation: second })
              yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,
                observed_hash,content_hash,status,discrepancies,reconciled_at,account_event_id,position_snapshot_id)
              VALUES(${id},${legacyReconciliationSchemaVersion},${accountId},${id},${id},${id},'EXACT','[]'::jsonb,
                ${at(second)},${second === 152 ? testHash({ cashEvent: 8 }) : null},
                ${second === 152 ? testHash({ inventoryObservation: 151 }) : null})`
            }
            return yield* readSystemCashObservations(accountId, scope)
          }),
        )
      }),
    )
    expect(rows.map((row) => [row.at, row.availableAt, row.cashMicros])).toEqual([
      [at(0), at(1), '1000'],
      [at(30), at(31), '-50'],
      [at(30), at(31), '-55'],
      [at(120), at(130), '1005'],
    ])
    expect(rows.every((row) => row.accountBindingHash === scope.accountBindingHash)).toBe(true)
    expect(rows.map((row) => row.sourceHash)).toEqual([1, 2, 3, 6].map((cashEvent) => testHash({ cashEvent })))
    const later = await runtime.runPromise(readSystemCashObservations(accountId, { ...scope, asOf: at(131) }))
    expect(later).toHaveLength(5)
    expect(later[3]?.cashMicros).toBe('1000000000')
    const settlement = [{ sessionDate: '2026-11-02', openAt: at(0), closeAt: at(120), recoveryCloseAt: at(140) }]
    const before = await runtime.runPromise(readSystemFeeSettlementAnchors(accountId, settlement, at(151)))
    expect(before.find((row) => row.phase === 'RECONCILED')).toMatchObject({
      cutAt: null,
      observation: null,
      reconciliationHash: null,
    })
    const complete = await runtime.runPromise(readSystemFeeSettlementAnchors(accountId, settlement, at(153)))
    expect(complete.map((row) => [row.phase, row.observation?.at, row.observation?.cashMicros])).toEqual([
      ['OPENING', at(-1), '99'],
      ['RECOVERY', at(120), '1005'],
      ['RECONCILED', at(150), '990'],
    ])
    expect(complete.find((row) => row.phase === 'RECONCILED')).toMatchObject({
      cutAt: at(152),
      reconciliationHash: testHash({ cashReconciliation: 152 }),
      observation: {
        sourceHash: testHash({ cashEvent: 8 }),
        positions: { sourceHash: testHash({ inventoryObservation: 151 }), at: at(151), count: 0 },
      },
      fees: [],
    })
    expect(complete.find((row) => row.phase === 'RECOVERY')?.observation?.positions).toMatchObject({
      at: at(119),
      count: 1,
    })
  })

  test('native order capture retains parent and resized protective legs at the exact account, generation and evidence cut', async () => {
    const account = `replay-${testHash('native-order-capture')}`
    const document = await Effect.runPromise(makePersistenceDocumentFixture(account))
    const f = bracketEvidenceFixture(document)
    const native = nativeJevFixture(JevPurpose.Entry, undefined, account)
    const intentId = document.orderedIntentIds[0]
    const sessionDate = document.executionSession?.executionSession.date
    const risk = document.deltaRisk[0]
    if (intentId === undefined || sessionDate === undefined || risk === undefined)
      throw new Error('Missing native order source')
    const scope = {
      accountId: account,
      generationHash: document.bindings.authorityGenerationHash,
      openAt: `${sessionDate}T00:00:00.000Z`,
      firstSession: sessionDate,
      lastSession: sessionDate,
      asOf: f.cut.asOf,
    }
    const rows = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const observedAt = native.portfolio.brokerState.reconciliation.reconciledAt
        yield* sql`INSERT INTO simulated_execution_clocks(account_id, source_manifest_hash, observed_at)
        VALUES (${account}, ${testHash('native-order-capture-clock')}, ${observedAt})`
        yield* sql`INSERT INTO authority_generations(generation_hash, schema_version, maximum, authority_version, activated_at)
          VALUES (${scope.generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${observedAt})`
        const cycles = yield* makeCycleStore({ now: sql`${observedAt}::timestamptz` })
        yield* cycles.acquire(native.draft, observedAt)
        yield* cycles.activate(native.draft.identity.cycleId, observedAt)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${document.createdAt} WHERE account_id = ${account}`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* recordDecisionSources(sql, document)
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id, schema_version, document, created_at)
            VALUES (${document.bindings.cycleId}, ${document.schemaVersion}, ${sql.json(document)}, ${document.createdAt})`
            yield* sql`UPDATE autonomous_cycles SET snapshot_id = ${document.bindings.snapshotId},
            decision_hash = ${document.contentHash}, state_version = state_version + 1, updated_at = ${document.createdAt}
            WHERE cycle_id = ${document.bindings.cycleId}`
          }),
        )
        yield* sql`INSERT INTO intents(intent_id, schema_version, account_id, client_order_id, symbol, side,
        order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at,
        updated_at, cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection)
        VALUES (${intentId}, 'bayn.execution-intent.v5', ${account}, ${f.parent.clientOrderId}, ${f.parent.symbol}, 'BUY',
          'LIMIT', 'DAY', ${f.parent.quantityAtoms}, ${risk.notionalLimitMicros}, ${risk.limitPriceMicros}, 'PLANNED',
          ${document.createdAt}, ${document.createdAt}, ${document.bindings.cycleId}, 'jev',
          ${document.bindings.strategyDecisionHash}, ${document.bindings.policyHash}, ${scope.generationHash}, ${sql.json(f.terms)})`
        const stop = f.cut.orders[2]
        const parent = f.cut.orders[0]
        if (stop === undefined || parent === undefined) throw new Error('Missing native parent/stop observation')
        const observations = [
          {
            ...stop,
            eventId: testHash('older stop observation'),
            occurredAt: f.at(500),
            order: {
              ...stop.order,
              quantityAtoms: f.parent.quantityAtoms,
              filledQuantityAtoms: '0',
              status: OrderStatus.Pending,
              observedAt: f.at(600),
            },
          },
          ...f.cut.orders,
          {
            ...parent,
            eventId: testHash('future parent observation'),
            occurredAt: f.at(11000),
            order: { ...parent.order, observedAt: f.at(12000) },
          },
        ]
        for (const [sequence, row] of observations.entries()) {
          const order = row.order
          const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(row.occurredAt))
          const sourceEventId = `order:${order.brokerOrderId}:${providerUpdatedAt}`
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
          source_event_id,source_sequence,occurred_at,observed_at)
          VALUES(${row.eventId},'bayn.paper-broker-event.v1',${row.eventId},'ORDER','ALPACA',${account},
            ${sourceEventId},${sequence},${row.occurredAt},${order.observedAt})`
              yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
          symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,
          parent_broker_order_id,status,broker_updated_at)
          VALUES(${row.eventId},${account},${order.schemaVersion},${order.brokerOrderId},${order.clientOrderId},${intentId},
            ${order.symbol},${order.side},${order.orderType},${order.timeInForce},${order.quantityAtoms},${order.filledQuantityAtoms},
            ${order.limitPriceMicros},${order.stopPriceMicros ?? null},${order.parentBrokerOrderId ?? null},${order.status},
            ${providerUpdatedAt})`
            }),
          )
        }
        return yield* readSystemExecutionOrders(scope)
      }),
    )
    expect(rows.map((row) => row.order.brokerOrderId)).toEqual(['native-parent', 'native-profit', 'native-stop'])
    const captured = Result.getOrThrow(
      captureExecutionOrders(
        Result.getOrThrow(executionOrderPlans(f.cut.decisions, f.cut.protectionIntents)),
        rows,
        account,
        scope.generationHash,
      ),
    )
    expect(captured).toEqual(f.cut.orders)
    expect(
      Result.getOrThrow(bindExecutionEvidence(f.supplied, { ...f.cut, orders: captured }, scope.generationHash))
        .missing,
    ).toEqual([])
    for (const changed of [
      { ...scope, accountId: 'foreign-account' },
      { ...scope, generationHash: testHash('foreign-generation') },
      { ...scope, firstSession: '2026-09-08', lastSession: '2026-09-08' },
      { ...scope, asOf: document.createdAt },
    ])
      expect(await runtime.runPromise(readSystemExecutionOrders(changed))).toEqual([])
    const later = await runtime.runPromise(readSystemExecutionOrders({ ...scope, asOf: f.at(12000) }))
    expect(later.find((row) => row.order.brokerOrderId === 'native-parent')?.eventId).toBe(
      testHash('future parent observation'),
    )
  }, 30000)

  test('later evidence appends a new assessment receipt and neither source cuts nor receipts can be rewritten', async () => {
    const registered = await runtime.runPromise(asApplication(registerFixture(registration())))
    const { input, verifiedSources } = assessmentFixture(registered.registration)
    const definition = registered.registration.policies.find((p) => p.policy === 'JEV')
    const policy = input.policies.find((p) => p.policy === 'JEV')
    if (definition === undefined || policy === undefined) throw new Error('Missing candidate')
    const hashes: string[] = []
    const cuts: string[] = []
    for (const version of [1, 2]) {
      await runtime.runPromise(Effect.sleep('10 millis'))
      const asOf = new Date().toISOString()
      const cut = Schema.decodeUnknownSync(SystemSourceCutSchema)({
        schemaVersion: 'bayn.system-source-cut.v6',
        alphaObservations: [],
        alphaBaselinePreparations: [],
        protectionIntents: [],
        decisionAdmissions: [],
        orders: [],
        registrationHash: registered.registrationHash,
        asOf,
        runtimeConfigurationHash: registered.registration.obligations.runtimeConfigurationHash,
        financial: [
          {
            policy: 'JEV',
            sourceHash: testHash({ financial: version }),
            accountBindingHash: definition.accountBindingHash,
            definitionHash: testHash(definition),
            cashHistory: null,
            sessions: policy.sessions.map((s) => ({
              sessionDate: s.sessionDate,
              evidenceHash: testHash(s),
              facts: null,
            })),
          },
        ],
        inference: policy.sessions.map((s) => ({
          ...Schema.decodeUnknownSync(RetainedSystemSourceCutSchema.fields.inference.value)(s.inferenceEvidence),
          asOf,
        })),
        inferenceLedgerEvidenceHash: testHash({ inference: version }),
        decisions: [],
        batches: [],
        mutations: [],
        fills: [],
        accountMarks: [],
        controllerPasses: [],
        durableObservations: [],
        sourceMaterial: { version },
        sourceMaterialHash: testHash({ version }),
      })
      const saved = await runtime.runPromise(asApplication(persistSystemSourceCut(cut)))
      cuts.push(saved.sourceCutHash)
      expect(await runtime.runPromise(readSystemSourceCut(saved.sourceCutHash))).toEqual(cut)
      const assessmentInput = {
        ...input,
        registration: registered.registration,
        asOf,
        registrationReceiptHash: registered.registrationHash,
        sourceCutHash: saved.sourceCutHash,
        policies: input.policies.map((p) => ({
          ...p,
          sessions: p.sessions.map((s) => ({ ...s, financial: null, marks: [] })),
        })),
        realism: { expectedDecisionIds: [], expectedFillIds: [], decisions: [], fills: [], unsupportedAssumptions: [] },
        reliability: { ...input.reliability, asOf, completions: [] },
        safety: { ...input.safety, coverage: 'INCOMPLETE', registrationHash: registered.registrationHash, asOf },
      }
      const assessment = await runtime.runPromise(
        asApplication(assessAndPersistSystem(assessmentInput, verifiedSources)),
      )
      hashes.push(assessment.assessmentHash)
      expect(assessment.verdict).toBe(QualificationVerdict.Inconclusive)
      expect(await runtime.runPromise(readPersistedSystemAssessment(assessment.assessmentHash))).toEqual(assessment)
      const { assessmentHash: originalHash, ...material } = assessment
      const promoted = { ...material, edge: { ...material.edge, status: EdgeStatus.Established } }
      const promotion = await runtime.runPromiseExit(
        asApplication(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* sql`INSERT INTO system_assessment_receipts
          (assessment_hash, registration_hash, source_cut_hash, as_of, verdict, input_text, assessment_text)
          SELECT ${testHash(promoted)}, registration_hash, source_cut_hash, as_of, verdict, input_text,
            ${Result.getOrThrow(canonicalJsonV1Result(promoted))}
          FROM system_assessment_receipts WHERE assessment_hash = ${originalHash}`
          }),
        ),
      )
      expect(Exit.isFailure(promotion)).toBe(true)
      const retainedStress = await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          return yield* sql<{ count: number }>`
          SELECT count(*)::int AS count FROM system_assessment_receipts AS receipt,
          jsonb_array_elements(receipt.input_text::jsonb->'policies') AS policy,
          jsonb_array_elements(policy->'sessions') AS session
          WHERE receipt.assessment_hash = ${assessment.assessmentHash}
            AND session->'p95LatencyStress' <> 'null'::jsonb
        `
        }),
      )
      expect(retainedStress).toEqual([{ count: 0 }])
    }
    expect(new Set(hashes).size).toBe(2)
    for (const statement of [
      'UPDATE system_evidence_cuts SET as_of = clock_timestamp()',
      'DELETE FROM system_evidence_cuts',
      'TRUNCATE system_evidence_cuts CASCADE',
      "UPDATE system_assessment_receipts SET verdict = 'QUALIFIED_PAPER'",
      'DELETE FROM system_assessment_receipts',
      'TRUNCATE system_assessment_receipts',
    ])
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                const sql = yield* PgClient.PgClient
                yield* sql.unsafe(statement)
              }),
            ),
          ),
        ),
      ).toBe(true)
    expect((await runtime.runPromise(readSystemSourceCut(cuts[0] ?? ''))).sourceMaterial).toEqual({ version: 1 })
  })

  test.each([
    JevResearchPolicy.Candidate,
    JevResearchPolicy.Incumbent,
    JevResearchPolicy.Deployed,
    JevResearchPolicy.Ablation,
  ])(
    'replay observer receipts for %s bind their registered image, cuts and times and remain append-only',
    async (selectedPolicy) => {
      await runtime.runPromise(
        asApplication(
          Effect.gen(function* () {
            const base = registration()
            const registered = yield* registerFixture(
              withRegistrationCommitments({
                ...base,
                policies: base.policies.map((p) => ({
                  ...p,
                  imageDigest: testHash({ image: p.policy }),
                  sourceRevision: testHash({ source: p.policy }).slice(0, 40),
                })),
              }),
            )
            const definition = registered.registration.policies.find((p) => p.policy === selectedPolicy)
            if (definition === undefined) throw new Error('Missing selected policy')
            const asOf = yield* databaseNow
            const cut = yield* persistSystemSourceCut({
              schemaVersion: 'bayn.system-source-cut.v6',
              alphaObservations: [],
              alphaBaselinePreparations: [],
              protectionIntents: [],
              decisionAdmissions: [],
              orders: [],
              registrationHash: registered.registrationHash,
              asOf,
              runtimeConfigurationHash: registered.registration.obligations.runtimeConfigurationHash,
              financial: [
                {
                  policy: selectedPolicy,
                  sourceHash: testHash('financial'),
                  accountBindingHash: definition.accountBindingHash,
                  definitionHash: testHash(definition),
                  cashHistory: null,
                  sessions: [],
                },
              ],
              inference: [],
              inferenceLedgerEvidenceHash: testHash('inference'),
              decisions: [],
              batches: [],
              mutations: [],
              fills: [],
              accountMarks: [],
              controllerPasses: [],
              durableObservations: [],
              sourceMaterial: {},
              sourceMaterialHash: testHash({}),
            })
            yield* Effect.sleep('2 millis')
            const at = yield* databaseNow
            const receipt = yield* Schema.decodeUnknownEffect(ReplayExecutionReceiptSchema)({
              schemaVersion: 'bayn.replay-execution-receipt.v1',
              registrationHash: registered.registrationHash,
              sourceCutHash: cut.sourceCutHash,
              policyDefinitionHash: testHash(definition),
              containerId: testHash('container'),
              daemonIdentityHash: testHash('daemon'),
              inspectionHash: testHash('inspection'),
              capturedAt: at,
              startedAt: at,
              finishedAt: at,
              runId: testHash('run'),
              inputFileHash: testHash('input'),
              captureFileHash: testHash('capture'),
              arrivalsFileHash: testHash('arrivals'),
              reportFileHash: testHash('report bytes'),
              reportHash: testHash('report'),
              passLogFileHash: testHash('passes'),
              image: {
                schemaVersion: 'bayn.replay-image-membership.v1',
                repository: 'registry.example.com/bayn',
                imageDigest: `sha256:${definition.imageDigest}`,
                platform: 'linux/amd64',
                manifestDigest: `sha256:${testHash('manifest')}`,
                configDigest: `sha256:${testHash('config')}`,
                sourceRevision: definition.sourceRevision,
                executableSha256: testHash('executable'),
                dependencyReceiptSha256: testHash('dependencies'),
                policyDefinitionHash: testHash(definition),
                assurance: 'REGISTERED_IMAGE_MEMBERSHIP',
                runnerAuthentication: 'NOT_ESTABLISHED_BY_IMAGE_MEMBERSHIP',
              },
              assurance: 'TRUSTED_CONTAINER_DAEMON_OBSERVATION',
              assumptions: replayExecutionAssumptions,
            })
            const sql = yield* PgClient.PgClient
            const insert = (value: typeof receipt) =>
              Effect.gen(function* () {
                const payload = Result.getOrThrow(canonicalJsonV1Result(value))
                yield* sql`INSERT INTO system_replay_execution_receipts(receipt_hash, registration_hash, source_cut_hash, container_id, report_file_hash, payload_text)
          VALUES (${testHash(value)}, ${value.registrationHash}, ${value.sourceCutHash}, ${value.containerId}, ${value.reportFileHash}, ${payload})`
              })
            yield* insert(receipt)
            expect(yield* readReplayExecutionReceipt(testHash(receipt))).toEqual(receipt)
            for (const invalid of [
              { ...receipt, sourceCutHash: testHash('unknown cut') },
              { ...receipt, registrationHash: testHash('unknown registration') },
              { ...receipt, startedAt: registered.registration.registeredAt },
              { ...receipt, finishedAt: registered.registration.registeredAt },
              { ...receipt, capturedAt: registered.registration.calendar.sessions[0]?.openAt ?? '' },
              { ...receipt, policyDefinitionHash: testHash('another policy') },
              {
                ...receipt,
                policyDefinitionHash: testHash('unknown definition'),
                image: { ...receipt.image, policyDefinitionHash: testHash('unknown definition') },
              },
              { ...receipt, image: { ...receipt.image, imageDigest: `sha256:${testHash('another image')}` } },
              { ...receipt, image: { ...receipt.image, sourceRevision: 'b'.repeat(40) } },
            ])
              expect(Exit.isFailure(yield* Effect.exit(sql.withTransaction(insert(invalid))))).toBe(true)
            for (const query of [
              "UPDATE system_replay_execution_receipts SET report_file_hash = repeat('a', 64)",
              'DELETE FROM system_replay_execution_receipts',
              'TRUNCATE system_replay_execution_receipts',
            ])
              expect(Exit.isFailure(yield* Effect.exit(sql.withTransaction(sql.unsafe(query))))).toBe(true)
            expect(yield* readReplayExecutionReceipt(testHash(receipt))).toEqual(receipt)
          }),
        ),
      )
    },
  )

  test('controller evidence keeps exact distinct observations and original window and identity filters', async () => {
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const controllerKey = sha256('controller evidence identity')
          const planHash = sha256('controller evidence plan')
          const open = '2026-11-04T14:30:00.000Z'
          const close = '2026-11-04T14:31:00.000Z'
          const asOf = '2026-11-04T14:32:00.000Z'
          const observation = { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: open } as const
          const base = {
            controller_key: controllerKey,
            plan_hash: planHash,
            active: true,
            epoch: 3,
            last_sequence: 7,
            last_receipt_hash: sha256('original controller receipt'),
            completed_at: open,
            last_pass: observation,
          }
          const conflict = { ...base, last_pass: { ...observation, outcome: 'ALREADY_ACQUIRED' } }
          const tail = {
            ...base,
            last_receipt_hash: sha256('controller original deadline tail'),
            completed_at: asOf,
            last_pass: { ...observation, observedAt: asOf, executionIssuedAt: close },
          }
          for (const status of [
            base,
            base,
            conflict,
            tail,
            { ...base, active: false },
            { ...base, plan_hash: sha256('foreign plan'), epoch: 'malformed excluded counter' },
            { ...base, controller_key: sha256('foreign controller') },
            { ...base, last_receipt_hash: null },
            { ...base, last_pass: null },
            { ...base, completed_at: '2026-11-04T14:29:59.999Z' },
            { ...tail, completed_at: '2026-11-04T14:32:00.001Z' },
          ])
            yield* sql`INSERT INTO execution_controller_observations(controller_key, status)
              VALUES (${status.controller_key}, ${JSON.stringify(status)}::jsonb)`
          const passes = yield* readSystemControllerPasses(controllerKey, planHash, open, close, asOf)
          expect(passes).toHaveLength(3)
          expect(
            passes.filter((pass) => pass.receiptHash === base.last_receipt_hash).map((pass) => pass.observation),
          ).toEqual(expect.arrayContaining([observation, conflict.last_pass]))
          expect(passes.find((pass) => pass.receiptHash === tail.last_receipt_hash)).toEqual({
            controllerKey,
            planHash,
            epoch: base.epoch,
            sequence: base.last_sequence,
            receiptHash: tail.last_receipt_hash,
            completedAt: asOf,
            observation: tail.last_pass,
          })
          expect(passes.map((pass) => pass.receiptHash)).toEqual(passes.map((pass) => pass.receiptHash).toSorted())
        }),
      ),
    )
  })

  test('controller observations survive projection updates and are immutable', async () => {
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const controllerKey = sha256('controller identity')
          const planHash = sha256('controller plan')
          yield* sql`INSERT INTO execution_controller_status(controller_key, plan_hash, active, epoch, next_sequence)
        VALUES (${controllerKey}, ${planHash}, true, 1, 0)`
          yield* sql`UPDATE execution_controller_status SET epoch = 2 WHERE controller_key = ${controllerKey}`
          expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
            { count: 0 },
          ])
          const at = new Date().toISOString()
          const executionBuild = {
            sourceRevision: config.build.sourceRevision,
            imageRepository: config.build.imageRepository,
            imageDigest: config.build.imageDigest,
          }
          yield* sql`UPDATE execution_controller_status SET next_sequence = 1, last_sequence = 0, last_outcome = 'Waiting',
            last_receipt_hash = ${sha256('receipt')}, completed_at = ${at},
            last_pass = jsonb_build_object('result', 'SUCCESS', 'outcome', 'WINDOW_CLOSED', 'observedAt', ${at}::text, 'executionBuild', ${JSON.stringify(executionBuild)}::jsonb)
            WHERE controller_key = ${controllerKey}`
          for (let epoch = 3; epoch < 23; epoch++)
            yield* sql`UPDATE execution_controller_status SET epoch = ${epoch} WHERE controller_key = ${controllerKey}`
          expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
            { count: 1 },
          ])
          yield* sql`UPDATE execution_controller_status SET epoch = 23,
            last_pass = jsonb_set(last_pass, '{outcome}', '"ALREADY_ACQUIRED"'::jsonb)
            WHERE controller_key = ${controllerKey}`
          const retained = yield* readSystemControllerPasses(controllerKey, planHash, at, at, at)
          expect(retained).toHaveLength(2)
          expect(yield* readSystemControllerPasses(controllerKey, null, at, at, at)).toEqual([])
          expect(new Set(retained.map((pass) => pass.receiptHash)).size).toBe(1)
          expect(retained.map((pass) => pass.observation.executionBuild)).toEqual([executionBuild, executionBuild])
          expect(
            new Set(
              retained.map((pass) => (pass.observation.result === 'SUCCESS' ? pass.observation.outcome : 'FAILURE')),
            ).size,
          ).toBe(2)
        }),
      ),
    )
    expect(
      Exit.isFailure(
        await runtime.runPromiseExit(
          asApplication(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              yield* sql`DELETE FROM execution_controller_observations`
            }),
          ),
        ),
      ),
    ).toBe(true)
  })

  const insertPriorRegistration = (value: ReturnType<typeof registrationFixture>) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const payload = Result.getOrThrow(canonicalJsonV1Result(value))
      const registrationHash = testHash(value)
      yield* sql`INSERT INTO system_qualification_registrations
      (registration_hash, program, attempt_index, prior_attempt_hash, registered_at, first_open_at, last_close_at, payload_text)
      VALUES (${registrationHash}, ${value.program}, ${value.attemptIndex}, ${value.priorAttemptHash}, ${value.registeredAt},
        ${value.calendar.sessions[0]?.openAt}, ${value.calendar.sessions.at(-1)?.closeAt}, ${payload})`
      return { registrationHash, registration: value }
    })

  const activeEvaluation = async (schema: 'current' | 'retained' | 'beforeQueueUpgrade' = 'current') => {
    const retained = schema === 'retained'
    if (!retained) await restorePriorAdmission(206)
    const base = retainedRegistration(20, retained ? JevAcceptanceVersion.RetainedV3 : JevAcceptanceVersion.Current)
    const { opens, sessions } = activeEvaluationSessions(Date.parse(await runtime.runPromise(databaseNow)))
    const value = withRegistrationCommitments({ ...base, calendar: { ...base.calendar, sessions } })
    const registered = await runtime.runPromise(
      Effect.gen(function* () {
        const saved = yield* insertPriorRegistration(value)
        if (!retained) {
          const sql = yield* PgClient.PgClient
          if (schema === 'beforeQueueUpgrade') yield* migratePostgresSchemaWhere((id) => id <= 267)
          else yield* postgresMigrations
          yield* sql`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO ${sql(role)}`
          yield* sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${sql(role)}`
        }
        return saved
      }),
    )
    const definition = registered.registration.policies.find((p) => p.policy === 'JEV')
    if (definition === undefined) throw new Error('Missing candidate')
    const account = `replay-${sha256('system-observation-account')}`
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`INSERT INTO authority_generations
        (generation_hash, schema_version, maximum, authority_version, account_id, broker_identity_schema_version,
         broker_identity_hash, broker_provider, broker_environment, activated_at)
        VALUES (${definition.authorityGenerationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1,
          ${account}, 'bayn.broker-identity.v2', ${sha256('identity')}, 'alpaca', 'sandbox', clock_timestamp())`
        // The evidence trigger compares PostgreSQL timestamps to the registered window.
        yield* sql`SELECT pg_sleep_until(${new Date(opens).toISOString()}::timestamptz)`
      }),
    )
    return { registered, definition, account, opens }
  }

  const controllerCompletion = (planHash: string, at: string) => ({
    schemaVersion: 1 as const,
    controllerKey: sha256('identity'),
    planHash,
    active: true,
    epoch: 1,
    nextSequence: 1,
    lastSequence: 0,
    lastOutcome: ExecutionControllerOutcome.Waiting,
    lastReceiptHash: sha256('independently witnessed completion'),
    completedAt: at,
    nextDueAt: new Date(Date.parse(at) + 30_000).toISOString(),
    lastPass: { result: 'SUCCESS' as const, outcome: 'WINDOW_CLOSED' as const, observedAt: at },
  })

  test('a queued stale generation cannot witness the winning commit and duplicate retries witness it once', async () => {
    const { registered } = await activeEvaluation()
    const planHash = registered.registration.obligations.configuration.controllerPlanHash
    if (planHash === null) throw new Error('Missing controller plan')
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ExecutionControllerStatusStore
        const sql = yield* PgClient.PgClient
        const status = { ...controllerCompletion(planHash, yield* databaseNow), epoch: 2 }
        const entered = yield* Deferred.make<number>()
        const release = yield* Deferred.make<void>()
        const writer = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [row] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`
              expect((yield* store.project(status))._tag).toBe('Applied')
              yield* Deferred.succeed(entered, row!.pid)
              yield* Deferred.await(release)
            }),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }))
        const writerPid = yield* Deferred.await(entered).pipe(Effect.timeout('5 seconds'))
        const stale = yield* store
          .project({ ...status, epoch: 1, lastReceiptHash: sha256('retired completion') })
          .pipe(Effect.forkScoped({ startImmediately: true }))
        let blocked = false
        for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
          const [row] = yield* sql<{ waiting: boolean }>`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND ${writerPid}::integer = ANY(pg_blocking_pids(pid))
          ) AS waiting`
          blocked = row?.waiting === true
          if (!blocked) yield* Effect.sleep('5 millis')
        }
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(writer)
        expect(blocked).toBe(true)
        expect((yield* Fiber.join(stale))._tag).toBe('Stale')
        const pending = sql`SELECT source_hash FROM system_pending_evidence`
        expect(yield* pending).toEqual([{ source_hash: status.lastReceiptHash }])
        expect(yield* readSystemDurableObservations(registered.registrationHash)).toEqual([])

        const retries = yield* Effect.all(
          [asApplication(store.project(status)), asApplication(store.project(status))],
          { concurrency: 2 },
        )
        expect(retries.map((retry) => retry._tag)).toEqual(['Replayed', 'Replayed'])
        expect(yield* pending).toEqual([])
        expect(yield* readSystemDurableObservations(registered.registrationHash)).toEqual([
          expect.objectContaining({ kind: 'CONTROLLER', sourceHash: status.lastReceiptHash }),
        ])
        const tuple = sql`SELECT ctid::text, xmin::text FROM execution_controller_status`
        const beforeRetry = yield* tuple
        expect((yield* store.project(status))._tag).toBe('Replayed')
        expect(yield* tuple).toEqual(beforeRetry)
        expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
          { count: 1 },
        ])
      }).pipe(Effect.scoped, Effect.provide(ExecutionControllerStatusStoreLive)),
    )
  }, 15_000)

  test('projection witnesses its committed completion without waiting for the next controller tick', async () => {
    const { registered } = await activeEvaluation()
    const planHash = registered.registration.obligations.configuration.controllerPlanHash
    if (planHash === null) throw new Error('Missing controller plan')
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ExecutionControllerStatusStore
        const sql = yield* PgClient.PgClient
        const at = yield* databaseNow
        const status = controllerCompletion(planHash, at)
        expect((yield* store.project(status))._tag).toBe('Applied')
        const first = yield* readSystemDurableObservations(registered.registrationHash)
        const witness = first.find((row) => row.kind === 'CONTROLLER' && row.sourceHash === status.lastReceiptHash)
        expect(witness).toBeDefined()
        expect(witness?.sourceAt).toBe(at)
        expect(Date.parse(witness?.witnessedAt ?? at)).toBeLessThanOrEqual(
          Date.parse(at) + registered.registration.obligations.decisionWindowMs,
        )
        expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
          { count: 1 },
        ])
        expect((yield* store.project(status))._tag).toBe('Replayed')
        expect(yield* readSystemDurableObservations(registered.registrationHash)).toEqual(first)
        expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
          { count: 1 },
        ])
        expect(yield* store.read(status.controllerKey)).toEqual(status)
        expect(
          (yield* readSystemControllerPasses(status.controllerKey, planHash, at, at, yield* databaseNow)).map(
            (pass) => pass.receiptHash,
          ),
        ).toEqual([status.lastReceiptHash])
        const next = { ...status, nextSequence: 2, lastSequence: 1, lastReceiptHash: sha256('rolled back completion') }
        const rolledBack = yield* Effect.exit(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* store.project(next)
              expect(
                (yield* readSystemDurableObservations(registered.registrationHash)).some(
                  (row) => row.sourceHash === next.lastReceiptHash,
                ),
              ).toBe(false)
              return yield* Effect.fail('rollback')
            }),
          ),
        )
        expect(Exit.isFailure(rolledBack)).toBe(true)
        expect(yield* store.read(status.controllerKey)).toEqual(status)
        expect(yield* readSystemDurableObservations(registered.registrationHash)).toEqual(first)
        expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
          { count: 1 },
        ])

        expect((yield* sql.withTransaction(store.project(next)))._tag).toBe('Applied')
        expect(yield* readSystemDurableObservations(registered.registrationHash)).toEqual(first)
        expect((yield* store.project(next))._tag).toBe('Replayed')
        expect(yield* readSystemDurableObservations(registered.registrationHash)).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: 'CONTROLLER', sourceHash: next.lastReceiptHash })]),
        )
        expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
          { count: 2 },
        ])
      }).pipe(Effect.provide(ExecutionControllerStatusStoreLive)),
    )
  })

  test('an active evaluation witnesses only committed account evidence and retains the first durable observation', async () => {
    const { registered, definition, account, opens } = await activeEvaluation()
    const source = sha256('committed reconciliation')
    const controllerReceipt = sha256('committed controller pass')
    const batch = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Entry, undefined, account)
        const observation = yield* Effect.fromResult(
          makeJevObservation({ ...native.input, authorityGenerationHash: definition.authorityGenerationHash }),
        )
        yield* sql`INSERT INTO simulated_execution_clocks(account_id, source_manifest_hash, observed_at)
          VALUES (${account}, ${sha256('witness-storage-fixture')}, ${observation.payload.observedAt})`
        yield* (yield* makeCycleStore({ now: sql`${observation.payload.observedAt}::timestamptz` })).acquire(
          native.draft,
          observation.payload.observedAt,
        )
        const reconciliation = native.portfolio.brokerState.reconciliation
        yield* sql`INSERT INTO reconciliations
          (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
          VALUES (${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${account},
            ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash}, 'EXACT',
            '[]'::jsonb, ${reconciliation.reconciledAt})`
        yield* (yield* makeCandidateObservationStore).record(observation)
        const evidence = nativeJevDecisionEvidence({ protocol: native.protocol, observation })
        // Exercise storage visibility independently of market hours. Semantic calibration rejects this changed plan.
        const plan = { ...evidence.batchPlan, observedAt: yield* databaseNow }
        yield* sql`INSERT INTO jev_batch_plans(batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
        VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})`
        yield* sql`SELECT pg_sleep_until(${evidence.batchResult.completedAt}::timestamptz)`
        return evidence.batchResult
      }),
    )
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`SAVEPOINT source_writes`
          yield* sql`INSERT INTO jev_batch_results(batch_id, result_hash, payload)
            VALUES (${batch.batchId}, ${batch.resultHash}, ${sql.json(batch)})`
          for (const [accountId, hash] of [
            [account, source],
            ['foreign-account', sha256('foreign reconciliation')],
          ]) {
            yield* sql`INSERT INTO reconciliations
          (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
          VALUES (${hash}, 'bayn.paper-reconciliation.v1', ${accountId}, ${hash}, ${hash}, ${hash}, 'EXACT', '[]'::jsonb, clock_timestamp())`
          }
          yield* sql`INSERT INTO execution_controller_status
            (controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome, last_receipt_hash, completed_at, last_pass)
            VALUES (${sha256('identity')}, ${sha256('controller plan')}, true, 1, 1, 0, 'Completed',
              ${controllerReceipt}, clock_timestamp(), jsonb_build_object('result', 'SUCCESS', 'outcome', 'ACQUIRED',
                'observedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`
          expect(yield* sql`SELECT count(*)::integer AS count FROM system_durable_observations`).toEqual([{ count: 0 }])
          yield* sql`RELEASE SAVEPOINT source_writes`
          yield* sql`UPDATE execution_controller_status SET epoch = 2 WHERE controller_key = ${sha256('identity')}`
          expect(yield* sql`SELECT count(*)::integer AS count FROM system_durable_observations`).toEqual([{ count: 0 }])
        }),
      ),
    )
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO execution_controller_status(controller_key, plan_hash, active, epoch, next_sequence)
        VALUES (${sha256('foreign identity')}, ${sha256('controller plan')}, true, 1, 0)`
          expect(yield* sql`SELECT count(*)::integer AS count FROM system_durable_observations`).toEqual([{ count: 0 }])
        }),
      ),
    )
    const observed = await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`UPDATE execution_controller_status SET epoch = 3 WHERE controller_key = ${sha256('identity')}`
          return yield* sql`SELECT registration_hash, kind, source_hash, correct,
        witnessed_at::text, witnessed_at >= source_at AS after_source FROM system_durable_observations ORDER BY kind`
        }),
      ),
    )
    expect(observed).toHaveLength(3)
    expect(observed.find((item) => item['kind'] === 'BATCH')).toMatchObject({
      registration_hash: registered.registrationHash,
      kind: 'BATCH',
      source_hash: batch.resultHash,
      correct: true,
      after_source: true,
    })
    expect(observed.find((item) => item['kind'] === 'CONTROLLER')).toMatchObject({
      registration_hash: registered.registrationHash,
      kind: 'CONTROLLER',
      source_hash: controllerReceipt,
      correct: true,
      after_source: true,
    })
    expect(observed.find((item) => item['kind'] === 'RECONCILIATION')).toMatchObject({
      registration_hash: registered.registrationHash,
      kind: 'RECONCILIATION',
      source_hash: source,
      correct: true,
      after_source: true,
    })
    const repeated = await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`UPDATE execution_controller_status SET epoch = 4 WHERE controller_key = ${sha256('identity')}`
          return yield* sql`SELECT registration_hash, kind, source_hash, correct,
        witnessed_at::text, witnessed_at >= source_at AS after_source FROM system_durable_observations ORDER BY kind`
        }),
      ),
    )
    expect(repeated).toEqual(observed)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Seed 1,000 repeated controller observations in one atomic transaction using bounded statements
        // so per-row evidence triggers stay well below statement_timeout without weakening trigger coverage.
        const burstRows = 1000
        const burstBatchSize = 50
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Transaction counters isolate this connection from the other suites on the shard.
            const registrationReads = sql`SELECT coalesce(idx_scan, 0) + seq_scan AS reads
              FROM pg_stat_xact_all_tables WHERE relid = (SELECT reltoastrelid FROM pg_class
                WHERE oid = 'public.system_qualification_registrations'::regclass)`
            const before = yield* registrationReads
            for (let seeded = 0; seeded < burstRows; seeded += burstBatchSize) {
              const batchSize = Math.min(burstBatchSize, burstRows - seeded)
              yield* sql`INSERT INTO execution_controller_observations(controller_key, status)
                SELECT controller_key, to_jsonb(status)
                FROM execution_controller_status status, generate_series(1, ${batchSize}::integer)
                WHERE controller_key = ${sha256('identity')}`
            }
            expect(yield* registrationReads).toEqual(before)
            // Positive control proves the registration actually has out-of-line storage.
            yield* sql`SELECT payload_text::jsonb->'policies' FROM system_qualification_registrations`
            expect(yield* registrationReads).not.toEqual(before)
          }),
        )
        expect(
          yield* sql`SELECT count(*)::integer AS count, count(DISTINCT xmin::text)::integer AS transactions
            FROM execution_controller_observations WHERE controller_key = ${sha256('identity')}`,
        ).toEqual([{ count: 1001, transactions: 2 }])
        const definitions = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ definition: Schema.String })),
        )(yield* sql`SELECT pg_get_functiondef('system_evidence_source_committed(xid)'::regprocedure) AS definition`)
        const definition = definitions[0]?.definition
        if (definition === undefined) throw new Error('Missing commit visibility function')
        yield* sql.unsafe(
          definition.replace('public.system_evidence_source_committed(', 'public.original_evidence_source_committed('),
        )
        yield* sql`CREATE TABLE witness_commit_checks (source_xid xid NOT NULL)`
        yield* sql`CREATE OR REPLACE FUNCTION system_evidence_source_committed(source_xid xid)
          RETURNS boolean LANGUAGE plpgsql AS $function$ BEGIN
          INSERT INTO witness_commit_checks VALUES (source_xid);
          RETURN original_evidence_source_committed(source_xid);
          END $function$`
        yield* sql`UPDATE execution_controller_status SET epoch = 5 WHERE controller_key = ${sha256('identity')}`
        expect(yield* sql`SELECT count(*)::integer AS count FROM witness_commit_checks`).toEqual([{ count: 0 }])
        expect(yield* sql`SELECT * FROM system_pending_evidence`).toEqual([])
        expect(
          yield* sql`SELECT registration_hash, kind, source_hash, correct,
          witnessed_at::text, witnessed_at >= source_at AS after_source FROM system_durable_observations ORDER BY kind`,
        ).toEqual(observed)
      }),
    )
    const exactAt = new Date(opens + 50).toISOString()
    const precisionHash = sha256('fractional witness')
    const precision = await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO system_durable_observations
        (registration_hash, kind, source_hash, source_at, witnessed_at, correct)
        VALUES (${registered.registrationHash}, 'RECONCILIATION', ${precisionHash}, ${exactAt},
          ${exactAt}::timestamptz + interval '0.5 milliseconds', true)`
          return yield* readSystemDurableObservations(registered.registrationHash)
        }),
      ),
    )
    expect(precision.find((w) => w.sourceHash === precisionHash)).toMatchObject({
      sourceAt: exactAt,
      witnessedAt: new Date(Date.parse(exactAt) + 1).toISOString(),
    })
  }, 15_000)

  test('submission evidence certifies only previously committed owned decisions and rolls back with admission', async () => {
    const { account, definition } = await activeEvaluation()
    const native = nativeJevFixture(JevPurpose.Entry, undefined, account)
    const cycleId = native.draft.identity.cycleId
    const observedAt = native.portfolio.brokerState.reconciliation.reconciledAt
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`INSERT INTO simulated_execution_clocks(account_id, source_manifest_hash, observed_at)
        VALUES (${account}, ${sha256('admission-proof-clock')}, ${observedAt})`
        yield* (yield* makeCycleStore({ now: sql`${observedAt}::timestamptz` })).acquire(native.draft, observedAt)
      }),
    )
    const targets = new Map<string, { readonly strategyDecisionHash: string; readonly symbol: string }>()
    const source = (label: string, owners: readonly string[], foreign = false) =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const at = yield* databaseNow
        const expiry = new Date(Date.parse(at) + 60_000).toISOString()
        const strategyDecisionHash = sha256(`${label}-strategy`)
        for (const [index, owner] of owners.entries())
          targets.set(owner, { strategyDecisionHash, symbol: index === 0 ? 'SPY' : 'AAPL' })
        // Storage visibility is independent of semantic decoding; native document coverage runs in the Jev suite.
        const document = {
          contentHash: sha256(label),
          cycleId,
          createdAt: at,
          expiresAt: expiry,
          schemaVersion: 'bayn.paper-cycle-closure.v1',
          document: {
            schemaVersion: 'bayn.paper-cycle-decision.v2',
            contentHash: sha256(`${label}-decision`),
            mode: 'PAPER',
            createdAt: at,
            expiresAt: expiry,
            submissionCutoffAt: expiry,
            orderedIntentIds: owners.map(sha256),
            bindings: {
              cycleId,
              accountId: foreign ? 'foreign-account' : account,
              authorityGenerationHash: definition.authorityGenerationHash,
              strategyDecisionHash,
              policyHash: sha256('admission-policy'),
            },
          },
        }
        yield* sql`INSERT INTO autonomous_cycle_paper_close_replans(content_hash, cycle_id, document, created_at, expires_at)
        VALUES (${document.contentHash}, ${cycleId}, ${sql.json(document)}, ${at}, ${expiry})`
        return document.document.contentHash
      })
    const admit = (label: string) =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const id = sha256(label)
        const target = targets.get(label)
        if (target === undefined) throw new Error('Missing admission strategy fixture')
        yield* sql`INSERT INTO intents(intent_id, schema_version, account_id, client_order_id, symbol, side,
        order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at,
        updated_at, cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash)
        VALUES (${id}, 'bayn.execution-intent.v5', ${account}, ${label}, ${target.symbol}, 'SELL', 'LIMIT', 'DAY',
          1000000000, 1000000, 1000000, 'PLANNED', statement_timestamp(), statement_timestamp(), ${cycleId}, 'jev',
          ${target.strategyDecisionHash}, ${sha256('admission-policy')}, ${definition.authorityGenerationHash})`
        yield* sql`INSERT INTO mutation_events(event_id, schema_version, mutation_id, intent_id, sequence,
        operation, event_type, request_hash, consistency_delay_ms, occurred_at)
        VALUES (${id}, 'bayn.paper-mutation-event.v1', ${id}, ${id}, 1,
          'SUBMIT', 'SUBMIT_STARTED', ${sha256('admission-request')}, 1000, clock_timestamp())`
      })
    const decisionId = await runtime.runPromise(
      asApplication(source('owned close', ['committed-admission', 'rolled-back-admission'])),
    )
    await runtime.runPromise(asApplication(admit('committed-admission')))
    const safetyAdmission = Effect.gen(function* () {
      return yield* (yield* PgClient.PgClient)`SELECT event_id,authority_state FROM operational_safety_mutation_admissions ORDER BY event_id`
    })
    expect(await runtime.runPromise(safetyAdmission)).toEqual([
      { event_id: sha256('committed-admission'), authority_state: null },
    ])

    const sessionDate = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const rows =
          yield* sql`SELECT execution_session_date::text AS date FROM autonomous_cycles WHERE cycle_id = ${cycleId}`
        return yield* Schema.decodeUnknownEffect(IsoDateSchema)(rows[0]?.['date'])
      }),
    )
    const scope = {
      accountId: account,
      generationHash: definition.authorityGenerationHash,
      openAt: `${sessionDate}T00:00:00.000Z`,
      firstSession: sessionDate,
      lastSession: sessionDate,
      asOf: new Date(Date.now() + 1000).toISOString(),
    }
    const captured = await runtime.runPromise(readSystemDecisionAdmissions(scope))
    const carryBoundary = await runtime.runPromise(databaseNow)
    const carried = await runtime.runPromise(
      readSystemMutationEvidence(account, definition.authorityGenerationHash, carryBoundary),
    )
    expect(carried.map(({ event }) => event.mutationId)).toContain(sha256('committed-admission'))
    expect(carried.find(({ event }) => event.mutationId === sha256('committed-admission'))?.event.sequence).toBe(1)
    const previousDate = new Date(Date.parse(`${sessionDate}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10)
    expect(
      await runtime.runPromise(
        readSystemDecisionAdmissions({ ...scope, firstSession: previousDate, lastSession: previousDate }),
      ),
    ).toEqual([])
    expect(captured).toHaveLength(1)
    expect(captured[0]).toMatchObject({ eventId: sha256('committed-admission'), decisionId })
    const admissionObservedAt = captured[0]?.observedAt
    if (admissionObservedAt === undefined) throw new Error('Missing committed admission observation')
    expect(
      await runtime.runPromise(
        readSystemDecisionAdmissions({
          ...scope,
          openAt: new Date(Date.parse(admissionObservedAt) + 1).toISOString(),
        }),
      ),
    ).toEqual([])
    if (formalModelExecutable !== undefined)
      expect(
        runFormalModel([{ operation: 'decisionAdmissionEligible', sourceCommitted: true, sourceMatches: true }]),
      ).toEqual([captured.length === 1])
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`SAVEPOINT decision_write`
          yield* source('uncommitted close', ['before-savepoint-release', 'after-savepoint-release'])
          yield* admit('before-savepoint-release')
          yield* sql`RELEASE SAVEPOINT decision_write`
          yield* admit('after-savepoint-release')
          if (formalModelExecutable !== undefined) {
            const facts = yield* sql`SELECT event_id FROM execution_decision_admissions WHERE event_id IN
              (${sha256('before-savepoint-release')}, ${sha256('after-savepoint-release')})`
            expect(
              runFormalModel([
                { operation: 'decisionAdmissionEligible', sourceCommitted: false, sourceMatches: true },
                { operation: 'decisionAdmissionEligible', sourceCommitted: false, sourceMatches: true },
              ]),
            ).toEqual(
              ['before-savepoint-release', 'after-savepoint-release'].map((key) =>
                facts.some((row) => row['event_id'] === sha256(key)),
              ),
            )
          }
          expect(yield* sql`SELECT count(*)::integer AS count FROM execution_decision_admissions`).toEqual([
            { count: 1 },
          ])
        }),
      ),
    )
    await runtime.runPromise(asApplication(source('foreign close', ['foreign-admission'], true)))
    await runtime.runPromise(asApplication(admit('foreign-admission')))
    if (formalModelExecutable !== undefined) {
      const facts = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* PgClient.PgClient)`SELECT event_id FROM execution_decision_admissions WHERE event_id = ${sha256('foreign-admission')}`
        }),
      )
      expect(
        runFormalModel([{ operation: 'decisionAdmissionEligible', sourceCommitted: true, sourceMatches: false }]),
      ).toEqual([facts.length !== 0])
    }
    const rollback = await runtime.runPromiseExit(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* admit('rolled-back-admission')
          expect(yield* sql`SELECT count(*)::integer AS count FROM execution_decision_admissions`).toEqual([
            { count: 2 },
          ])
          return yield* Effect.fail('rollback the admitted mutation and its receipt')
        }),
      ),
    )
    expect(Exit.isFailure(rollback)).toBe(true)
    expect(
      (await runtime.runPromise(safetyAdmission)).some((row) => row['event_id'] === sha256('rolled-back-admission')),
    ).toBe(false)
    for (const action of [
      'UPDATE operational_safety_mutation_admissions SET captured_at=clock_timestamp()',
      'DELETE FROM operational_safety_mutation_admissions',
      'TRUNCATE operational_safety_mutation_admissions',
    ]) {
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                yield* (yield* PgClient.PgClient).unsafe(action)
              }),
            ),
          ),
        ),
      ).toBe(true)
    }

    for (const action of [
      'UPDATE execution_decision_admissions SET observed_at = clock_timestamp()',
      'DELETE FROM execution_decision_admissions',
      'TRUNCATE execution_decision_admissions',
      `INSERT INTO execution_decision_admissions(event_id, decision_id) VALUES ('${sha256('foreign-admission')}', '${sha256('invented decision')}')`,
    ])
      expect(
        Exit.isFailure(
          await runtime.runPromiseExit(
            asApplication(
              Effect.gen(function* () {
                yield* (yield* PgClient.PgClient).unsafe(action)
              }),
            ),
          ),
        ),
      ).toBe(true)
    expect(
      await runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* PgClient.PgClient)`SELECT count(*)::integer AS count FROM execution_decision_admissions`
        }),
      ),
    ).toEqual([{ count: 1 }])
    const entry = await Effect.runPromise(makePersistenceDocumentFixture(account))
    const strategy = entry.strategyDecision
    if (strategy === undefined || !('exitPolicy' in strategy)) throw new Error('Expected protected native entry')
    const symbol = entry.targetPlan.intentTargets[0]!.symbol
    const levels = strategy.exitPolicy.plans[symbol]!.levels
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
        SELECT ${entry.bindings.authorityGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',
          coalesce(max(authority_version),0)+1,${observedAt}::timestamptz FROM authority_generations`
        yield* (yield* makeCycleStore({ now: sql`${observedAt}::timestamptz` })).activate(cycleId, observedAt)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at=${entry.createdAt} WHERE account_id=${account}`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* recordDecisionSources(sql, entry)
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id,schema_version,document,created_at)
          VALUES (${cycleId},${entry.schemaVersion},${sql.json(entry)},${entry.createdAt})`
            yield* sql`UPDATE autonomous_cycles SET snapshot_id=${entry.bindings.snapshotId},decision_hash=${entry.contentHash},
          state_version=state_version+1,updated_at=${entry.createdAt} WHERE cycle_id=${cycleId}`
          }),
        )
      }),
    )
    for (const scenario of ['committed-risk', 'same-transaction-risk', 'expired-risk', 'missing-risk'] as const) {
      const label = `replacement-${scenario}`
      const entryDecisionHash = entry.contentHash
      const intentId = sha256(label)
      const policyHash = entry.bindings.policyHash
      const decidedAt = await runtime.runPromise(databaseNow)
      const expiresAt = new Date(Date.parse(decidedAt) + 60_000).toISOString()
      const admittedAt =
        scenario === 'expired-risk'
          ? new Date(Date.parse(expiresAt) + 1).toISOString()
          : new Date(Date.parse(decidedAt) + 2).toISOString()
      const riskId = sha256(`${label}-risk`)
      const prepare = Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`INSERT INTO intents(intent_id, schema_version, account_id, client_order_id, symbol, side,
          order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at,
          updated_at, cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash, protection, replan_generation_hash)
          VALUES (${intentId}, 'bayn.execution-intent.v5', ${account}, ${label}, ${symbol}, 'SELL', 'STOP_LIMIT', 'DAY',
          1000000000, ${levels.stopLimitPriceMicros}, ${levels.stopLimitPriceMicros}, 'PLANNED', ${decidedAt}, ${decidedAt}, ${cycleId}, 'jev',
          ${entry.bindings.strategyDecisionHash}, ${policyHash}, ${entry.bindings.authorityGenerationHash},
          ${sql.json({ _tag: 'StopLimit', stopPriceMicros: levels.stopPriceMicros, entryDecisionHash })}, ${sha256(`${label}-replan`)})`
        if (scenario === 'missing-risk') return
        yield* sql`INSERT INTO risk_decisions(decision_id,schema_version,intent_id,policy_hash,input_hash,outcome,reason_codes,decided_at,expires_at)
          VALUES (${riskId},'bayn.paper-risk-decision.v1',${intentId},${policyHash},${sha256(`${label}-input`)},'APPROVED','{}'::text[],${decidedAt},${expiresAt})`
        const approvedAt = new Date(Date.parse(decidedAt) + 1).toISOString()
        yield* sql`UPDATE simulated_execution_clocks SET observed_at=${approvedAt} WHERE account_id=${account}`
        yield* sql`UPDATE intents SET state='APPROVED',risk_decision_id=${riskId},state_version=state_version+1,
          updated_at=${approvedAt} WHERE intent_id=${intentId}`
      })
      const submit = Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`INSERT INTO mutation_events(event_id,schema_version,mutation_id,intent_id,sequence,
          operation,event_type,request_hash,consistency_delay_ms,occurred_at)
          VALUES (${intentId},'bayn.paper-mutation-event.v1',${intentId},${intentId},1,
          'SUBMIT','SUBMIT_STARTED',${sha256(`${label}-request`)},1000,${admittedAt})`
        return yield* sql`SELECT event_id FROM execution_decision_admissions WHERE event_id=${intentId}`
      })
      let rows
      if (scenario === 'same-transaction-risk')
        rows = await runtime.runPromise(asApplication(prepare.pipe(Effect.andThen(submit))))
      else {
        await runtime.runPromise(asApplication(prepare))
        rows = await runtime.runPromise(asApplication(submit))
      }
      const expected = scenario === 'committed-risk'
      expect(rows.length > 0).toBe(expected)
      if (formalModelExecutable !== undefined)
        expect(
          runFormalModel([
            {
              operation: 'protectionAdmission',
              sourceCommitted: true,
              sourceMatches: true,
              riskCommitted: scenario !== 'same-transaction-risk' && scenario !== 'missing-risk',
              outcome: scenario === 'missing-risk' ? 'MISSING' : 'APPROVED',
              decided: String(Date.parse(decidedAt)),
              admitted: String(Date.parse(admittedAt)),
              expires: String(Date.parse(expiresAt)),
            },
          ]),
        ).toEqual([rows.length > 0])
    }
  }, 30_000)

  test('mutation admission rejects ambient transactions before any broker-capable state transition', async () => {
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const store = yield* makePostgresMutationStore
          for (const attempt of [
            store.beginSubmit(sha256('ambient submit'), sha256('request'), 1000, new Date().toISOString(), undefined),
            store.beginCancel(
              sha256('ambient cancel'),
              sha256('request'),
              'broker-order',
              1000,
              new Date().toISOString(),
            ),
          ]) {
            const result = yield* attempt.pipe(Effect.result)
            if (formalModelExecutable !== undefined)
              expect(runFormalModel([{ operation: 'mutationAdmissionIndependent', ambient: true }])).toEqual([
                Result.isSuccess(result),
              ])
            expect(Result.isFailure(result)).toBe(true)
            if (Result.isFailure(result)) expect(result.failure.message).toContain('must commit independently')
          }
          expect(yield* (yield* PgClient.PgClient)`SELECT count(*)::integer AS count FROM mutation_events`).toEqual([
            { count: 0 },
          ])
        }).pipe(Effect.provide(WriterFenceLive)),
      ),
    )
  })

  test('a later admitted mutation does not invalidate an exact preflight reconciliation', async () => {
    const { account, definition, registered } = await activeEvaluation()
    const reconciliationHash = sha256('exact preflight before routing')
    const native = nativeJevFixture(JevPurpose.Entry, undefined, account)
    const observedAt = native.portfolio.brokerState.reconciliation.reconciledAt
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`INSERT INTO simulated_execution_clocks(account_id, source_manifest_hash, observed_at)
            VALUES (${account}, ${sha256('preflight-witness-clock')}, ${observedAt})`
          yield* (yield* makeCycleStore({ now: sql`${observedAt}::timestamptz` })).acquire(native.draft, observedAt)
          yield* sql`INSERT INTO reconciliations
        (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
        VALUES (${reconciliationHash}, 'bayn.paper-reconciliation.v1', ${account}, ${reconciliationHash},
          ${reconciliationHash}, ${reconciliationHash}, 'EXACT', '[]'::jsonb, clock_timestamp())`
        }),
      ),
    )
    const mutationId = sha256('mutation after exact preflight')
    await runtime.runPromise(
      asApplication(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const intentId = sha256('intent after exact preflight')
          yield* sql`INSERT INTO intents(intent_id, schema_version, account_id, client_order_id, symbol, side,
        order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at,
        updated_at, cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash)
        VALUES (${intentId}, 'bayn.execution-intent.v5', ${account}, 'preflight-witness-test', 'SPY', 'BUY',
          'LIMIT', 'DAY', 1000000000, 1000000, 1000000, 'PLANNED', statement_timestamp(), statement_timestamp(),
          ${native.draft.identity.cycleId}, 'jev', ${sha256('preflight-decision')}, ${sha256('preflight-policy')},
          ${definition.authorityGenerationHash})`
          yield* sql`INSERT INTO mutation_events(event_id, schema_version, mutation_id, intent_id, sequence,
        operation, event_type, request_hash, consistency_delay_ms, occurred_at)
        VALUES (${mutationId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${intentId}, 1,
          'SUBMIT', 'SUBMIT_STARTED', ${sha256('preflight-request')}, 1000, clock_timestamp())`
          yield* sql`INSERT INTO execution_controller_status(controller_key, plan_hash, active, epoch, next_sequence)
        VALUES (${sha256('identity')}, ${sha256('controller plan')}, true, 1, 0)`
        }),
      ),
    )
    const witnesses = await runtime.runPromise(readSystemDurableObservations(registered.registrationHash))
    expect(witnesses.find((w) => w.sourceHash === reconciliationHash)).toMatchObject({
      kind: 'RECONCILIATION',
      correct: true,
    })
    expect(witnesses.some((w) => w.sourceHash === mutationId)).toBe(false)
  }, 15_000)

  test('migration queues existing active evaluation sources without inventing historical witness times', async () => {
    await restorePriorAdmission(156, 'owner')
    const { account, opens, registered } = await activeEvaluation('retained')
    const source = sha256('evidence retained before migration 157')
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const reconciledAt = yield* databaseNow
        for (const [accountId, hash, at] of [
          [account, source, reconciledAt],
          [account, sha256('pre-window source'), new Date(opens - 1).toISOString()],
          ['foreign-account', sha256('foreign source before migration'), reconciledAt],
        ] as const) {
          yield* sql`INSERT INTO reconciliations
          (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
          VALUES (${hash}, 'bayn.paper-reconciliation.v1', ${accountId}, ${hash}, ${hash}, ${hash}, 'EXACT', '[]'::jsonb, ${at})`
        }
        const beforeMigration = yield* databaseNow
        yield* postgresMigrations
        expect(yield* sql`SELECT source_hash FROM system_pending_evidence`).toEqual([{ source_hash: source }])
        expect(yield* sql`SELECT count(*)::integer AS count FROM system_durable_observations`).toEqual([{ count: 0 }])
        yield* sql`INSERT INTO execution_controller_status(controller_key, plan_hash, active, epoch, next_sequence)
        VALUES (${sha256('identity')}, ${sha256('controller plan')}, true, 1, 0)`
        const witnesses = yield* readSystemDurableObservations(registered.registrationHash)
        expect(witnesses).toHaveLength(1)
        expect(witnesses[0]?.sourceHash).toBe(source)
        expect(Date.parse(witnesses[0]?.witnessedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(beforeMigration))
        expect(yield* sql`SELECT count(*)::integer AS count FROM system_pending_evidence`).toEqual([{ count: 0 }])
      }),
    )
  }, 15_000)

  test('pending witnesses retain out-of-order commits across upgrade and discard rolled-back or deferred-rejected sources', async () => {
    const { account } = await activeEvaluation('beforeQueueUpgrade')
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`INSERT INTO execution_controller_status(controller_key, plan_hash, active, epoch, next_sequence)
          VALUES (${sha256('identity')}, ${sha256('controller plan')}, true, 1, 0)`
        const insertReconciliation = (source: string) => sql`INSERT INTO reconciliations
          (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
          VALUES (${source}, 'bayn.paper-reconciliation.v1', ${account}, ${source}, ${source}, ${source}, 'EXACT', '[]'::jsonb, clock_timestamp())`
        const observe = asApplication(
          Effect.gen(function* () {
            yield* sql`UPDATE execution_controller_status SET epoch = epoch + 1 WHERE controller_key = ${sha256('identity')}`
            return yield* sql`SELECT source_hash FROM system_durable_observations ORDER BY source_hash`
          }),
        )
        const earlier = sha256('transaction that commits second')
        const later = sha256('transaction that commits first')
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const slowTransaction = yield* asApplication(
          Effect.gen(function* () {
            yield* insertReconciliation(earlier)
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(entered).pipe(Effect.timeout('5 seconds'))
        yield* asApplication(insertReconciliation(later))
        expect(yield* sql`SELECT source_hash FROM system_pending_evidence`).toEqual([{ source_hash: later }])
        const pending = yield* sql`SELECT * FROM system_pending_evidence`
        // Upgrade the witness function while one writer is in flight. The strategy
        // cutover takes an exclusive reconciliation lock and must wait for that writer.
        yield* migratePostgresSchemaWhere((id) => id <= 268)
        expect(yield* sql`SELECT * FROM system_pending_evidence`).toEqual(pending)
        for (const query of [
          sql`DELETE FROM system_pending_evidence`,
          sql`UPDATE system_pending_evidence SET correct = false`,
        ]) {
          expect(Exit.isFailure(yield* asApplication(query).pipe(Effect.exit))).toBe(true)
        }
        expect(yield* observe).toEqual([{ source_hash: later }])
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(slowTransaction)
        yield* postgresMigrations
        const both = [earlier, later].sort().map((source_hash) => ({ source_hash }))
        expect(yield* observe).toEqual(both)
        expect(yield* sql`SELECT count(*)::integer AS count FROM system_pending_evidence`).toEqual([{ count: 0 }])

        const rolledBack = sha256('rolled-back witness')
        const rollback = yield* asApplication(
          Effect.gen(function* () {
            yield* insertReconciliation(rolledBack)
            expect(yield* sql`SELECT count(*)::integer AS count FROM system_pending_evidence`).toEqual([{ count: 1 }])
            return yield* Effect.fail('rollback source and queue together')
          }),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(rollback)).toBe(true)
        expect(yield* observe).toEqual(both)

        yield* sql`CREATE FUNCTION reject_test_source_at_commit() RETURNS trigger LANGUAGE plpgsql AS $function$
          BEGIN RAISE EXCEPTION 'deferred source rejection' USING ERRCODE = '23514'; END $function$`
        yield* sql`CREATE CONSTRAINT TRIGGER reject_test_source_at_commit AFTER INSERT ON reconciliations
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_test_source_at_commit()`
        const rejected = yield* asApplication(
          Effect.gen(function* () {
            yield* insertReconciliation(sha256('deferred-rejected source'))
            yield* sql`UPDATE execution_controller_status SET epoch = epoch + 1 WHERE controller_key = ${sha256('identity')}`
            expect(yield* sql`SELECT count(*)::integer AS count FROM system_pending_evidence`).toEqual([{ count: 1 }])
            expect(yield* sql`SELECT source_hash FROM system_durable_observations ORDER BY source_hash`).toEqual(both)
          }),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(rejected)).toBe(true)
        expect(yield* observe).toEqual(both)
        expect(yield* sql`SELECT count(*)::integer AS count FROM system_pending_evidence`).toEqual([{ count: 0 }])

        for (const query of [
          sql`INSERT INTO system_pending_evidence SELECT registration_hash, kind, source_hash, source_at, correct
            FROM system_durable_observations LIMIT 1`,
          sql`TRUNCATE system_pending_evidence`,
        ]) {
          expect(Exit.isFailure(yield* asApplication(query).pipe(Effect.exit))).toBe(true)
        }
      }).pipe(Effect.scoped),
    )
  }, 15_000)
})
