import { cycleEvidenceReaders } from '../../migrations/0295_cycle_evidence_references'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Context, Effect, FileSystem, Layer, Path, Redacted, Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { formatRecordedEntryFeatureFlags, type BaynFeatureFlags } from '../feature-flags/catalog'
import { JevBatchPlanVersion, makeJevBatchPlan } from '../jev/batch'
import {
  nativeJevCycleDraft,
  nativeJevDecisionEvidence,
  nativeJevFixture,
  nativeJevMarketInputs,
  xenonOpeningPortfolioAt,
} from '../jev/native.test-support'
import { makeJevObservation, ownJevObservation } from '../jev/observation'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60Document, defaultJevProtocolDocument } from '../jev/protocol'
import { reproduceJevStudyBatchEvidence } from '../jev/study-evidence'
import { exportJevStudySession } from '../jev/study-export'
import { prepareJevTradingSignalBatch } from '../jev/trading-signals'
import { v59SessionFixture } from '../jev/v59-xenon-cutover.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from '../jev/xenon-signals'
import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { readJevStudyProtectionIntents } from '../jev/study-opportunities-postgres'
import { JevStudyIntentSchema } from '../jev/study-opportunities'
import { verifyJevStudyInventory } from '../jev/study-inventory'
import { matchedCommittedDecisionFixture } from '../intraday-replay/matched-entry.test-support'
import { expenseRateFixture, expenseSourceFixture } from '../inference-expense.test-support'
import { makeInferenceExpenseQuotes } from '../inference-expense'
import { persistenceDocumentFixture } from '../system-assessment/decision-persistence.test-support'
import { replacementProtectionFixture } from '../system-assessment/protection-evidence.test-support'
import { executionOrderPlans } from '../system-assessment/execution-plans'
import { PostgresClientLive } from './postgres-client'

const testUrl = process.env['BAYN_TEST_POSTGRES_URL']
const postgresTest = testUrl === undefined ? test.skip : test

const createStudyExportTables = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    yield* cycleEvidenceReaders
    yield* sql`CREATE TABLE autonomous_cycles (
      cycle_id text PRIMARY KEY, account_id text, execution_session_date date, strategy_name text,
      strategy_protocol_hash text, state text, decision_hash text
    )`
    yield* sql`CREATE TABLE jev_batch_plans (
      batch_id text PRIMARY KEY, cycle_id text, observation_hash text, payload jsonb
    )`
    yield* sql`CREATE TABLE jev_batch_results (batch_id text PRIMARY KEY, payload jsonb)`
    yield* sql`CREATE TABLE intraday_candidate_observations (content_hash text PRIMARY KEY, payload jsonb)`
    yield* sql`CREATE TABLE autonomous_cycle_shadow_decisions (
      cycle_id text, decision_hash text, document jsonb, created_at timestamptz, schema_version text, batch_id text
    )`
    yield* sql`CREATE TABLE autonomous_cycle_paper_closures (cycle_id text, document jsonb)`
    yield* sql`CREATE TABLE autonomous_cycle_paper_close_replans (cycle_id text, document jsonb)`
    yield* sql`CREATE TABLE intents (
      intent_id text PRIMARY KEY, account_id text, client_order_id text, cycle_id text, decision_hash text,
      symbol text, side text, quantity_atoms numeric, notional_limit_micros numeric,
      replan_generation_hash text, terminal_outcome text, created_at timestamptz, updated_at timestamptz,
      authority_generation_hash text, state text, protection jsonb, risk_decision_id text
    )`
    yield* sql`CREATE TABLE broker_events (
      event_id text PRIMARY KEY, source_sequence bigint, occurred_at timestamptz, observed_at timestamptz
    )`
    yield* sql`CREATE TABLE orders (
      event_id text PRIMARY KEY, schema_version text, parent_broker_order_id text, order_type text,
      time_in_force text, limit_price_micros numeric, stop_price_micros numeric,
      broker_order_id text, client_order_id text, intent_id text, account_id text, symbol text, side text,
      quantity_atoms numeric, notional_micros numeric, filled_quantity_atoms numeric, status text
    )`
    yield* sql`CREATE TABLE fills (
      event_id text PRIMARY KEY, fill_id text, broker_order_id text, client_order_id text, intent_id text,
      account_id text, symbol text, side text, quantity_atoms numeric, price_atoms numeric, fee_micros numeric,
      source_timestamp text
    )`
    yield* sql`CREATE TABLE mutation_events (
      schema_version text, event_id text, mutation_id text, intent_id text, sequence bigint, operation text,
      event_type text, request_hash text, consistency_delay_ms integer, broker_order_id text,
      request_id text, response_status integer, response_content_hash text, routing jsonb, denial_reason text,
      occurred_at timestamptz
    )`
    yield* sql`CREATE TABLE accounting_transactions (
      schema_version text, transaction_id text, broker_event_id text, intent_id text, account_id text,
      symbol text, side text, quantity_atoms numeric, price_atoms numeric, notional_micros numeric,
      fee_micros numeric, cost_basis_micros numeric, realized_pnl_micros numeric,
      quantity_delta_atoms numeric, cost_basis_delta_micros numeric, cash_delta_micros numeric,
      ledger_plan_hash text, content_hash text, occurred_at timestamptz
    )`
    yield* sql`CREATE TABLE jev_evaluation_requests (
      request_id text PRIMARY KEY, cycle_id text, authority_generation_hash text, payload jsonb, schema_version text
    )`
    yield* sql`CREATE TABLE jev_evaluation_receipts (request_id text PRIMARY KEY, payload jsonb)`
    yield* sql`CREATE TABLE jev_evaluation_resolutions (request_id text PRIMARY KEY, payload jsonb)`
    yield* sql`CREATE TABLE jev_inference_handoffs (request_id text PRIMARY KEY, payload jsonb)`
    yield* sql`CREATE TABLE jev_chart_dispatch_claims (request_id text PRIMARY KEY, payload jsonb)`
    yield* sql`CREATE TABLE jev_chart_terminal_receipts (request_id text PRIMARY KEY, payload jsonb)`
    yield* sql`CREATE TABLE jev_staged_dispatch_claims (request_id text, stage text, payload jsonb)`
    yield* sql`CREATE TABLE jev_staged_terminal_receipts (request_id text, stage text, payload jsonb)`
    yield* sql`CREATE TABLE jev_staged_skip_receipts (request_id text, stage text, payload jsonb)`
    yield* sql`CREATE TABLE inference_expense_quotes (
      quote_hash text PRIMARY KEY, account_id text, session_date date, payload jsonb, verified_at timestamptz
    )`
  })

postgresTest(
  'exports a complete read-only cut with pending batches and rejects overwrite or corrupt source',
  async () => {
    if (testUrl === undefined) throw new Error('PostgreSQL test URL is unavailable')
    const url = new URL(testUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Study export tests require a local _test database')
    const schema = `study_export_${randomUUID().replaceAll('-', '')}`
    url.searchParams.set('options', `-c search_path=${schema}`)
    const protocol = defaultJevProtocolDocument
    const native = nativeJevFixture(JevPurpose.Entry, undefined, 'jev-native-test', protocol)
    const evidence = nativeJevDecisionEvidence(native)
    const laterEntry = nativeJevDecisionEvidence(
      nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:31:02.000Z', 'jev-native-test', protocol),
      false,
    )
    const plan = evidence.batchPlan
    const accountId = evidence.observation.portfolio.brokerState.account.accountId
    const sessionDate = evidence.observation.manifest.sessionDate
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const fs = yield* FileSystem.FileSystem
          const paths = yield* Path.Path
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-study-export-' })
          yield* sql.unsafe(`CREATE SCHEMA ${schema}`)
          yield* Effect.addFinalizer(() => sql.unsafe(`DROP SCHEMA ${schema} CASCADE`).pipe(Effect.orDie))
          yield* createStudyExportTables(sql)
          yield* sql`INSERT INTO autonomous_cycles VALUES (${plan.cycleId}, ${accountId}, ${sessionDate}::date,
          'jev', ${native.draft.identity.strategyProtocolHash}, 'COMPLETED', NULL)`
          // A no-batch cycle must remain in the session denominator; a foreign account must not enter it.
          yield* sql`INSERT INTO autonomous_cycles VALUES (${'b'.repeat(64)}, ${accountId}, ${sessionDate}::date,
          'jev', ${'a'.repeat(64)}, 'BLOCKED', NULL), (${'c'.repeat(64)}, 'foreign', ${sessionDate}::date,
          'jev', ${'a'.repeat(64)}, 'COMPLETED', NULL)`
          for (const batch of [evidence, laterEntry]) {
            const batchPlan = batch.batchPlan
            yield* sql`INSERT INTO jev_batch_plans VALUES (${batchPlan.batchId}, ${batchPlan.cycleId}, ${batchPlan.observationHash}, ${sql.json(batchPlan)})`
            yield* sql`INSERT INTO intraday_candidate_observations VALUES (${batchPlan.observationHash}, ${sql.json(batch.observation)})`
          }
          const pendingPath = paths.join(directory, 'pending')
          const pending = yield* exportJevStudySession(sql, accountId, sessionDate, pendingPath)
          expect(pending).toMatchObject({
            cycleCount: 2,
            batchCount: 2,
            entryBatchCount: 2,
            managementBatchCount: 0,
            pendingResultCount: 2,
            qualification: 'UNQUALIFIED',
            controllerCoverage: 'UNKNOWN',
          })
          const data = yield* fs.readFileString(paths.join(pendingPath, 'batches.ndjson'))
          expect(sha256(data)).toBe(pending.dataSha256)
          expect(new TextEncoder().encode(data).byteLength).toBe(pending.bytes)
          const lines = data
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
          expect(lines).toHaveLength(3)
          expect(lines[0].cycles).toHaveLength(2)
          expect(lines.slice(1).map((line) => line.batchId)).toEqual(
            [plan.batchId, laterEntry.batchPlan.batchId].sort(),
          )
          expect(lines.slice(1).every((line) => line.result === null)).toBe(true)
          const inventory = yield* Effect.fromResult(
            verifyJevStudyInventory(
              yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
                yield* fs.readFileString(paths.join(pendingPath, 'inventory.json')),
              ),
            ),
          )
          expect(inventory.receipt).toEqual(pending)
          expect(inventory.cycles).toEqual(lines[0].cycles)
          expect(inventory.batches).toEqual(
            lines.slice(1).map((line) => ({
              batchId: line.batchId,
              cycleId: line.cycleId,
              observationHash: line.observationHash,
              purpose: line.purpose,
              resultHash: null,
            })),
          )
          expect((yield* fs.stat(paths.join(pendingPath, 'inventory.json'))).mode & 0o777).toBe(0o600)
          expect((yield* fs.stat(paths.join(pendingPath, 'batches.ndjson'))).mode & 0o777).toBe(0o600)
          expect((yield* fs.stat(pendingPath)).mode & 0o777).toBe(0o700)
          const opportunityText = yield* fs.readFileString(paths.join(pendingPath, 'opportunities.ndjson'))
          const opportunityReceipt = JSON.parse(
            yield* fs.readFileString(paths.join(pendingPath, 'opportunities.receipt.json')),
          )
          const { receiptHash: opportunityReceiptHash, ...opportunityMaterial } = opportunityReceipt
          expect(opportunityReceiptHash).toBe(Result.getOrThrow(canonicalHashV1Result(opportunityMaterial)))
          expect(opportunityReceipt).toMatchObject({
            schemaVersion: 'bayn.jev-study-opportunity-export.v2',
            batchReceiptHash: pending.receiptHash,
            dataSha256: sha256(opportunityText),
            asOf: pending.asOf,
            bytes: new TextEncoder().encode(opportunityText).byteLength,
            cycleCount: 2,
            protectionIntentCount: 0,
            fillCount: 0,
            inferenceRequestCount: 0,
            estimatedTotalInferenceCostMicros: null,
          })
          const opportunityLines = opportunityText
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
          expect(opportunityLines[0].schemaVersion).toBe('bayn.jev-study-opportunities.v2')
          expect(
            opportunityLines.filter((line) => line.recordType === 'CYCLE').map((line) => line.protectionIntents),
          ).toEqual([[], []])
          expect(pending.schemaVersion).toBe('bayn.jev-study-export.v1')
          expect(inventory.schemaVersion).toBe('bayn.jev-study-inventory.v1')
          expect(opportunityReceipt.unclaimedCandidateRequestIds.length).toBeGreaterThan(0)
          expect((yield* fs.stat(paths.join(pendingPath, 'opportunities.ndjson'))).mode & 0o777).toBe(0o600)
          expect((yield* fs.stat(paths.join(pendingPath, 'opportunities.receipt.json'))).mode & 0o777).toBe(0o600)
          expect((yield* Effect.result(exportJevStudySession(sql, accountId, sessionDate, pendingPath)))._tag).toBe(
            'Failure',
          )
          expect(yield* fs.readFileString(paths.join(pendingPath, 'batches.ndjson'))).toBe(data)

          // This isolated export schema has no historical order source. Even a reproducible
          // batch with a valid compact state must fail before the exporter signs a receipt.
          const state = native.portfolio.brokerState
          const settledOrderTail = {
            tailHash: sha256('unavailable-tail'),
            orderCount: 1,
            latestObservedAt: state.ordersObservedAt,
          }
          const digest = Result.getOrThrow(reconciledStateHash({ ...state, settledOrderTail }))
          const brokerState = {
            ...state,
            settledOrderTail,
            reconciliation: { ...state.reconciliation, expectedHash: digest, observedHash: digest },
          }
          const unresolvable = nativeJevDecisionEvidence({
            protocol: native.protocol,
            observation: Result.getOrThrow(
              makeJevObservation({
                ...native.input,
                portfolio: { ...native.portfolio, brokerState },
              }),
            ),
          })
          const missing = unresolvable.batchPlan
          yield* sql`INSERT INTO jev_batch_plans VALUES (${missing.batchId}, ${missing.cycleId}, ${missing.observationHash}, ${sql.json(missing)})`
          yield* sql`INSERT INTO intraday_candidate_observations VALUES (${missing.observationHash}, ${sql.json(unresolvable.observation)})`
          const missingPath = paths.join(directory, 'missing-order-history')
          expect(yield* Effect.flip(exportJevStudySession(sql, accountId, sessionDate, missingPath))).toMatchObject({
            _tag: 'ReconciliationStoreError',
            operation: 'reconcile',
          })
          expect(yield* fs.exists(paths.join(missingPath, 'receipt.json'))).toBe(false)
          yield* sql`DELETE FROM jev_batch_plans WHERE batch_id = ${missing.batchId}`
          yield* sql`DELETE FROM intraday_candidate_observations WHERE content_hash = ${missing.observationHash}`

          for (const batch of [evidence, laterEntry])
            yield* sql`INSERT INTO jev_batch_results VALUES (${batch.batchPlan.batchId}, ${sql.json(batch.batchResult)})`
          const completed = yield* exportJevStudySession(
            sql,
            accountId,
            sessionDate,
            paths.join(directory, 'completed'),
          )
          expect(completed.pendingResultCount).toBe(0)
          expect(completed.dataSha256).not.toBe(pending.dataSha256)
          // Zero executed trades must not erase costs for blocked or outside-inventory requests.
          const zeroAllocation = yield* matchedCommittedDecisionFixture(
            nativeJevFixture(JevPurpose.Entry, undefined, 'jev-native-test', protocol),
            evidence,
          )
          yield* sql`UPDATE autonomous_cycles SET state = 'NO_TRADE', decision_hash = ${zeroAllocation.contentHash}
            WHERE cycle_id = ${plan.cycleId}`
          yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
            ${plan.cycleId}, ${zeroAllocation.contentHash}, ${sql.json(zeroAllocation)},
            ${zeroAllocation.createdAt}::timestamptz, ${zeroAllocation.schemaVersion}
          )`
          yield* sql`INSERT INTO autonomous_cycles VALUES
            (${'d'.repeat(64)}, ${accountId}, ${sessionDate}::date, 'another-strategy', ${plan.protocolHash}, 'BLOCKED', NULL),
            (${'f'.repeat(64)}, ${accountId}, ${sessionDate}::date, 'jev', ${plan.protocolHash}, 'BLOCKED', NULL)`
          const rates = {
            ...expenseRateFixture,
            rates: expenseRateFixture.rates.map((rate) => ({
              ...rate,
              effectiveUntil: '9999-12-31T23:59:59.999Z',
            })),
          }
          for (const key of ['b', 'd', 'f']) {
            const source = {
              ...expenseSourceFixture({
                key,
                accountId,
                observedAt: `${sessionDate}T15:00:00.000Z`,
                notDispatched: key === 'b',
              }),
              sessionDate,
            }
            yield* sql`INSERT INTO jev_evaluation_requests VALUES (
              ${source.requestId}, ${source.cycleId}, ${source.authorityGenerationHash},
              ${sql.json(source.request)}, ${source.request.schemaVersion}
            )`
            yield* sql`INSERT INTO jev_evaluation_receipts VALUES (${source.requestId}, ${sql.json(source.receipt)})`
            yield* sql`INSERT INTO jev_evaluation_resolutions VALUES (${source.requestId}, ${sql.json(source.resolution)})`
            for (const quote of Result.getOrThrow(makeInferenceExpenseQuotes(source, rates)))
              yield* sql`INSERT INTO inference_expense_quotes VALUES (
                ${quote.quoteHash}, ${accountId}, ${sessionDate}::date, ${sql.json(quote)}, ${source.asOf}::timestamptz
              )`
          }
          const noTradesPath = paths.join(directory, 'no-trades')
          yield* exportJevStudySession(sql, accountId, sessionDate, noTradesPath)
          const noTrades = JSON.parse(yield* fs.readFileString(paths.join(noTradesPath, 'opportunities.receipt.json')))
          expect(noTrades).toMatchObject({
            cycleCount: 3,
            fillCount: 0,
            intentCount: 0,
            inferenceRequestCount: 3,
            stageObligationCount: 3,
            meteredStageCount: 2,
            notDispatchedStageCount: 1,
            providerCallCount: null,
            outsideCycleInferenceRequestCount: 1,
            knownEstimatedInferenceCostPicoUsd: '84000',
            knownEstimatedInferenceCostMicros: '1',
            outsideCycleKnownEstimatedInferenceCostPicoUsd: '42000',
            dispositions: { SELECTED_ZERO_ALLOCATION: 1, NO_RECORDED_DECISION: 2 },
            invoiceReconciled: false,
            allInProfitMicros: null,
          })
          // Failure in the new companion stage cannot publish either completion receipt.
          yield* sql`UPDATE autonomous_cycle_shadow_decisions
            SET document = ${sql.json({ ...zeroAllocation, contentHash: 'f'.repeat(64) })}
            WHERE cycle_id = ${plan.cycleId}`
          const opportunityFailurePath = paths.join(directory, 'opportunity-failure')
          expect(
            (yield* Effect.result(exportJevStudySession(sql, accountId, sessionDate, opportunityFailurePath)))._tag,
          ).toBe('Failure')
          expect(
            (yield* fs.readFileString(paths.join(opportunityFailurePath, 'batches.ndjson'))).trim().split('\n'),
          ).toHaveLength(3)
          expect(yield* fs.exists(paths.join(opportunityFailurePath, 'receipt.json'))).toBe(false)
          expect(yield* fs.exists(paths.join(opportunityFailurePath, 'opportunities.receipt.json'))).toBe(false)
          expect(
            (yield* Effect.result(exportJevStudySession(sql, accountId, sessionDate, opportunityFailurePath)))._tag,
          ).toBe('Failure')
          // This write also proves the new failure path released its read-only transaction.
          yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document = ${sql.json(zeroAllocation)}
            WHERE cycle_id = ${plan.cycleId}`
          yield* sql`UPDATE intraday_candidate_observations SET payload = ${sql.json({ ...evidence.observation, observedAt: '2026-09-18T15:31:02.000Z' })}`
          const corruptPath = paths.join(directory, 'corrupt')
          expect((yield* Effect.result(exportJevStudySession(sql, accountId, sessionDate, corruptPath)))._tag).toBe(
            'Failure',
          )
          expect(yield* fs.exists(paths.join(corruptPath, 'receipt.json'))).toBe(false)
          expect(yield* fs.exists(paths.join(corruptPath, 'opportunities.receipt.json'))).toBe(false)
          // The export cannot leave its pooled connection in a read-only transaction after failure.
          yield* sql`UPDATE autonomous_cycles SET state = 'BLOCKED' WHERE cycle_id = ${plan.cycleId}`
        }),
      ).pipe(
        Effect.provide(
          PostgresClientLive({
            operationTimeoutMs: 30_000,
            postgres: { url: Redacted.make(url.toString()), tls: false, caPath: '/unused' },
          }).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    )
  },
  30_000,
)

postgresTest(
  'captures only original bounded protection authority and preserves missing versus contradictory evidence',
  async () => {
    if (testUrl === undefined) throw new Error('PostgreSQL test URL is unavailable')
    const url = new URL(testUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Protection capture tests require a local _test database')
    const schema = `study_protection_${randomUUID().replaceAll('-', '')}`
    url.searchParams.set('options', `-c search_path=${schema}`)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const document = yield* persistenceDocumentFixture
          const fixture = replacementProtectionFixture(document)
          const proof = fixture.evidence
          const plan = proof.plan
          const risk = proof.riskDecision
          const reconciliation = proof.reconciliation
          const scope = { accountId: plan.accountId, asOf: fixture.at(10_000) }
          const decisions = [
            {
              cycle_id: plan.cycleId,
              decision_hash: document.contentHash,
              document,
              created_at: new Date(document.createdAt),
            },
          ]
          const intent = yield* Schema.decodeUnknownEffect(JevStudyIntentSchema)({
            intent_id: proof.intentId,
            account_id: plan.accountId,
            client_order_id: proof.clientOrderId,
            cycle_id: plan.cycleId,
            decision_hash: plan.decisionHash,
            symbol: plan.symbol,
            side: plan.side,
            quantity_atoms: plan.quantityAtoms,
            notional_limit_micros: plan.notionalLimitMicros,
            replan_generation_hash: plan.replanGenerationHash,
            terminal_outcome: 'CANCELED',
            created_at: new Date(plan.createdAt),
            updated_at: new Date(fixture.at(9000)),
            authority_generation_hash: proof.authorityGenerationHash,
            state: 'TERMINAL',
            protection: plan.protection,
            risk_decision_id: risk.decisionId,
          })
          yield* sql.unsafe(`CREATE SCHEMA ${schema}`)
          yield* Effect.addFinalizer(() => sql.unsafe(`DROP SCHEMA ${schema} CASCADE`).pipe(Effect.orDie))
          yield* sql`CREATE TABLE intents (
      intent_id text PRIMARY KEY, client_order_id text, authority_generation_hash text, risk_decision_id text,
      strategy_name text, cycle_id text, decision_hash text, policy_hash text, account_id text,
      symbol text, side text, order_type text, time_in_force text, quantity_atoms numeric,
      notional_limit_micros numeric, limit_price_micros numeric, protection jsonb,
      replan_generation_hash text, created_at timestamptz
    )`
          yield* sql`CREATE TABLE risk_decisions (
      schema_version text, decision_id text PRIMARY KEY, input_hash text, intent_id text,
      policy_hash text, outcome text, reason_codes jsonb, decided_at timestamptz, expires_at timestamptz
    )`
          yield* sql`CREATE TABLE reconciliations (
      schema_version text, reconciliation_id text PRIMARY KEY, account_id text, expected_hash text,
      observed_hash text, content_hash text, status text, discrepancies jsonb, reconciled_at timestamptz
    )`
          yield* sql`INSERT INTO intents VALUES (
      ${proof.intentId}, ${proof.clientOrderId}, ${proof.authorityGenerationHash}, ${risk.decisionId},
      ${plan.strategyName}, ${plan.cycleId}, ${plan.decisionHash}, ${plan.policyHash}, ${plan.accountId},
      ${plan.symbol}, ${plan.side}, ${plan.orderType}, ${plan.timeInForce}, ${plan.quantityAtoms},
      ${plan.notionalLimitMicros}, ${plan.limitPriceMicros ?? null}, ${sql.json(plan.protection ?? null)},
      ${plan.replanGenerationHash ?? null}, ${plan.createdAt}::timestamptz
    )`
          const insertRisk = sql`INSERT INTO risk_decisions VALUES (
      ${risk.schemaVersion}, ${risk.decisionId}, ${risk.inputHash}, ${risk.intentId}, ${risk.policyHash},
      ${risk.outcome}, ${sql.json(risk.reasonCodes)}, ${risk.decidedAt}::timestamptz, ${risk.expiresAt}::timestamptz
    )`
          const insertReconciliation = sql`INSERT INTO reconciliations VALUES (
      ${reconciliation.schemaVersion}, ${reconciliation.reconciliationId}, ${reconciliation.accountId},
      ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash},
      ${reconciliation.status}, ${sql.json(reconciliation.discrepancies)}, ${reconciliation.reconciledAt}::timestamptz
    )`
          yield* insertRisk
          yield* insertReconciliation
          const capture = (cut = scope.asOf) =>
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
                yield* sql`SET LOCAL statement_timeout = '5s'`
                const captured = yield* readJevStudyProtectionIntents(sql, { ...scope, asOf: cut }, decisions, [intent])
                yield* Effect.fromResult(executionOrderPlans([{ document }], captured))
                return captured
              }),
            )
          expect(yield* capture()).toEqual([proof])
          expect(proof.plan.createdAt).not.toBe(proof.riskDecision.decidedAt)

          yield* sql`DELETE FROM risk_decisions`
          expect(yield* capture()).toEqual([])
          yield* insertRisk
          yield* sql`DELETE FROM reconciliations`
          expect(yield* capture()).toEqual([])
          yield* insertReconciliation

          yield* sql`UPDATE risk_decisions SET intent_id = ${'f'.repeat(64)}`
          expect(Result.isFailure(yield* Effect.result(capture()))).toBe(true)
          yield* sql`UPDATE risk_decisions SET intent_id = ${risk.intentId}`
          yield* sql`UPDATE risk_decisions SET outcome = 'REJECTED'`
          expect(Result.isFailure(yield* Effect.result(capture()))).toBe(true)
          yield* sql`UPDATE risk_decisions SET outcome = ${risk.outcome}`
          yield* sql`UPDATE intents SET account_id = 'foreign-account'`
          expect(Result.isFailure(yield* Effect.result(capture()))).toBe(true)
          yield* sql`UPDATE intents SET account_id = ${plan.accountId}`
          expect(Result.isFailure(yield* Effect.result(capture(plan.createdAt)))).toBe(true)
          yield* sql`UPDATE reconciliations SET content_hash = ${'f'.repeat(64)}`
          expect(Result.isFailure(yield* Effect.result(capture()))).toBe(true)
          yield* sql`UPDATE reconciliations SET content_hash = ${reconciliation.contentHash}`

          // Malformed payloads would fail decoding if retrieved; the admission failure must occur first.
          yield* sql`INSERT INTO reconciliations
      SELECT 'oversized-inventory', repeat(md5(index::text), 2), ${plan.accountId}, ${reconciliation.expectedHash},
        ${reconciliation.observedHash}, ${reconciliation.contentHash}, 'EXACT', '[]'::jsonb,
        ${reconciliation.reconciledAt}::timestamptz
      FROM generate_series(1, 128) AS index`
          expect(yield* Effect.result(capture())).toMatchObject({
            _tag: 'Failure',
            failure: { message: 'Protection reconciliations exceed their preflight row bound' },
          })
          yield* sql`DELETE FROM reconciliations WHERE reconciliation_id <> ${reconciliation.reconciliationId}`
          yield* sql`UPDATE reconciliations SET discrepancies = jsonb_build_array(repeat('x', 16 * 1024 * 1024))`
          expect(yield* Effect.result(capture())).toMatchObject({
            _tag: 'Failure',
            failure: { message: 'Cycle protection source exceeds its preflight byte bound' },
          })
          yield* sql`UPDATE reconciliations SET discrepancies = ${sql.json(reconciliation.discrepancies)}`
          yield* sql`UPDATE risk_decisions SET reason_codes = jsonb_build_array(repeat('x', 16 * 1024 * 1024))`
          expect(yield* Effect.result(capture())).toMatchObject({
            _tag: 'Failure',
            failure: { message: 'Cycle protection source exceeds its preflight byte bound' },
          })
          // Successful writes after every failure prove each read-only snapshot released its connection.
          yield* sql`UPDATE risk_decisions SET reason_codes = ${sql.json(risk.reasonCodes)}`
          expect(yield* capture()).toEqual([proof])
        }),
      ).pipe(
        Effect.provide(
          PostgresClientLive({
            operationTimeoutMs: 30_000,
            postgres: { url: Redacted.make(url.toString()), tls: false, caPath: '/unused' },
          }).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    )
  },
  30_000,
)

postgresTest(
  'attests the repeatable-read snapshot bound after pre-snapshot commits and excludes post-snapshot commits',
  async () => {
    if (testUrl === undefined) throw new Error('PostgreSQL test URL is unavailable')
    const url = new URL(testUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Study export tests require a local _test database')
    const schema = `study_snapshot_clock_${randomUUID().replaceAll('-', '')}`
    url.searchParams.set('options', `-c search_path=${schema}`)
    const postgres = { url: Redacted.make(url.toString()), tls: false, caPath: '/unused' }
    const accountId = 'snapshot-clock-account'
    const sessionDate = '2026-09-04' as const
    const protocolHash = 'a'.repeat(64)
    const postSnapshotCycleId = 'e'.repeat(64)
    const rates = {
      ...expenseRateFixture,
      rates: expenseRateFixture.rates.map((rate) => ({ ...rate, effectiveUntil: '9999-12-31T23:59:59.999Z' })),
    }
    const source = {
      ...expenseSourceFixture({
        key: 'a',
        accountId,
        observedAt: `${sessionDate}T15:00:00.000Z`,
        notDispatched: false,
      }),
      sessionDate,
    }
    const [quote] = Result.getOrThrow(makeInferenceExpenseQuotes(source, rates))
    if (quote === undefined) throw new Error('Expected one inference expense quote')
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* PgClient.PgClient
          const reader = Context.get(
            yield* Layer.build(
              PostgresClientLive(
                { operationTimeoutMs: 30_000, postgres },
                { maxConnections: 1, applicationName: `bayn-study-reader-${schema}`, readOnly: true },
              ),
            ),
            PgClient.PgClient,
          )
          const fs = yield* FileSystem.FileSystem
          const paths = yield* Path.Path
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-study-snapshot-clock-' })
          const PidRow = Schema.Tuple([Schema.Struct({ pid: Schema.Int })])
          const [writerBackend] = yield* Schema.decodeUnknownEffect(PidRow)(
            yield* writer`SELECT pg_backend_pid() AS pid`,
          )
          const [readerBackend] = yield* Schema.decodeUnknownEffect(PidRow)(
            yield* reader`SELECT pg_backend_pid() AS pid`,
          )
          expect(readerBackend.pid).not.toBe(writerBackend.pid)

          yield* writer.unsafe(`CREATE SCHEMA ${schema}`)
          yield* Effect.addFinalizer(() => writer.unsafe(`DROP SCHEMA ${schema} CASCADE`).pipe(Effect.orDie))
          yield* createStudyExportTables(writer)
          yield* writer`INSERT INTO autonomous_cycles VALUES (
            ${source.cycleId}, ${accountId}, ${sessionDate}::date, 'jev', ${protocolHash}, 'BLOCKED', NULL
          )`
          yield* writer`INSERT INTO jev_evaluation_requests VALUES (
            ${source.requestId}, ${source.cycleId}, ${source.authorityGenerationHash},
            ${writer.json(source.request)}, ${source.request.schemaVersion}
          )`
          yield* writer`INSERT INTO jev_evaluation_receipts VALUES (${source.requestId}, ${writer.json(source.receipt)})`
          yield* writer`INSERT INTO jev_evaluation_resolutions VALUES (${source.requestId}, ${writer.json(source.resolution)})`
          yield* writer`INSERT INTO inference_expense_quotes VALUES (
            ${quote.quoteHash}, ${accountId}, ${sessionDate}::date, ${writer.json(quote)}, NULL
          )`

          const waitUntilClockAfter = (boundary: string) =>
            Effect.gen(function* () {
              for (let attempt = 0; attempt < 2_000; attempt++) {
                const [status] = yield* Schema.decodeUnknownEffect(
                  Schema.Tuple([Schema.Struct({ ready: Schema.Boolean })]),
                )(
                  yield* writer`
                    SELECT date_trunc('milliseconds', clock_timestamp()) > date_trunc('milliseconds', ${boundary}::timestamptz) AS ready
                  `,
                )
                if (status.ready) return
              }
              throw new Error('PostgreSQL clock did not advance past the target millisecond')
            })

          let txStartMs = ''
          let preSnapshotVerifiedAt = ''
          let preSnapshotVerifiedAtUs = ''
          let postSnapshotVerifiedAt = ''
          let hooks = 0

          const commitPreSnapshot = Effect.gen(function* () {
            const [activity] = yield* Schema.decodeUnknownEffect(
              Schema.Tuple([
                Schema.Struct({ state: Schema.String, xactStart: Schema.String, txStartMs: Schema.String }),
              ]),
            )(
              yield* writer`
                SELECT state, xact_start::text AS "xactStart",
                  to_char(xact_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "txStartMs"
                FROM pg_stat_activity WHERE pid = ${readerBackend.pid}
              `,
            )
            expect(activity.state).toBe('idle in transaction')
            txStartMs = activity.txStartMs
            // Commit a real verified cost row strictly between BEGIN and snapshot acquisition.
            yield* waitUntilClockAfter(activity.xactStart)
            const [updated] = yield* Schema.decodeUnknownEffect(
              Schema.Tuple([Schema.Struct({ verifiedAt: Schema.String, verifiedAtUs: Schema.String })]),
            )(
              yield* writer`
                UPDATE inference_expense_quotes SET verified_at = transaction_timestamp()
                WHERE quote_hash = ${quote.quoteHash}
                RETURNING to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt",
                  to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "verifiedAtUs"
              `,
            )
            preSnapshotVerifiedAt = updated.verifiedAt
            preSnapshotVerifiedAtUs = updated.verifiedAtUs
            hooks += 1
          })

          const commitPostSnapshot = (observedAsOf: string) =>
            Effect.gen(function* () {
              // Commit a new cycle and newer verification strictly after the snapshot cut query.
              yield* waitUntilClockAfter(observedAsOf)
              const [updated] = yield* writer.withTransaction(
                Effect.gen(function* () {
                  yield* writer`INSERT INTO autonomous_cycles VALUES (
                    ${postSnapshotCycleId}, ${accountId}, ${sessionDate}::date, 'jev', ${protocolHash}, 'BLOCKED', NULL
                  )`
                  return yield* Schema.decodeUnknownEffect(
                    Schema.Tuple([Schema.Struct({ verifiedAt: Schema.String })]),
                  )(
                    yield* writer`
                      UPDATE inference_expense_quotes SET verified_at = transaction_timestamp()
                      WHERE quote_hash = ${quote.quoteHash}
                      RETURNING to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt"
                    `,
                  )
                }),
              )
              postSnapshotVerifiedAt = updated.verifiedAt
              hooks += 1
            })

          const observedReader = new Proxy(reader, {
            apply(target, thisArg, args: readonly unknown[]) {
              const result: unknown = Reflect.apply(target, thisArg, args)
              const first = args[0]
              if (!Array.isArray(first) || !Effect.isEffect(result)) return result
              const text = first.join('')
              if (text.includes('SET LOCAL statement_timeout')) return result.pipe(Effect.tap(() => commitPreSnapshot))
              if (text.includes('AS "asOf"'))
                return result.pipe(
                  Effect.tap((rows) =>
                    Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ asOf: Schema.String })]))(rows).pipe(
                      Effect.flatMap(([cut]) => commitPostSnapshot(cut.asOf)),
                    ),
                  ),
                )
              return result
            },
          })

          const concurrentPath = paths.join(directory, 'concurrent')
          const report = yield* exportJevStudySession(observedReader, accountId, sessionDate, concurrentPath)
          expect(hooks).toBe(2)
          expect(txStartMs < preSnapshotVerifiedAt).toBe(true)
          expect(preSnapshotVerifiedAt <= report.asOf).toBe(true)
          expect(preSnapshotVerifiedAtUs <= `${report.asOf.slice(0, -1)}000Z`).toBe(true)
          expect(report.asOf < postSnapshotVerifiedAt).toBe(true)
          expect(report.cycleCount).toBe(1)

          const opportunityLines = (yield* fs.readFileString(paths.join(concurrentPath, 'opportunities.ndjson')))
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
          const requestRecord = opportunityLines.find((line) => line.recordType === 'INFERENCE_REQUEST')
          expect(requestRecord?.frozenQuotes.map((item: { readonly verifiedAt: string }) => item.verifiedAt)).toEqual([
            preSnapshotVerifiedAt,
          ])

          // Confirm the post-snapshot commit landed in PostgreSQL despite being invisible to the export.
          expect(
            yield* writer`
              SELECT count(*)::int AS cycles FROM autonomous_cycles
              WHERE account_id = ${accountId} AND execution_session_date = ${sessionDate}::date AND strategy_name = 'jev'
            `,
          ).toEqual([{ cycles: 2 }])
          expect(
            yield* writer`
              SELECT to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt"
              FROM inference_expense_quotes WHERE quote_hash = ${quote.quoteHash}
            `,
          ).toEqual([{ verifiedAt: postSnapshotVerifiedAt }])

          // Preserve verified cutoff gates: a source timestamp genuinely newer than the snapshot cut must fail closed.
          yield* writer`
            UPDATE inference_expense_quotes SET verified_at = clock_timestamp() + interval '1 minute'
            WHERE quote_hash = ${quote.quoteHash}
          `
          const futureCutPath = paths.join(directory, 'future-cut')
          expect(
            yield* Effect.result(exportJevStudySession(reader, accountId, sessionDate, futureCutPath)),
          ).toMatchObject({
            _tag: 'Failure',
            failure: { message: 'Frozen quote account or verification cut differs' },
          })
          expect(yield* fs.exists(paths.join(futureCutPath, 'receipt.json'))).toBe(false)
          expect(yield* fs.exists(paths.join(futureCutPath, 'opportunities.receipt.json'))).toBe(false)
        }),
      ).pipe(
        Effect.provide(
          PostgresClientLive(
            {
              operationTimeoutMs: 30_000,
              postgres,
            },
            { maxConnections: 1, applicationName: `bayn-study-writer-${schema}` },
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    )
  },
  30_000,
)

postgresTest(
  'exports V60 plans with plan.featureFlags and historical pre-PR plans bound to committed shadow decisions without cross-batch leak',
  async () => {
    if (testUrl === undefined) throw new Error('PostgreSQL test URL is unavailable')
    const url = new URL(testUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Study export tests require a local _test database')
    const schema = `study_v60_flags_${randomUUID().replaceAll('-', '')}`
    url.searchParams.set('options', `-c search_path=${schema}`)
    const minute = 90
    const document = candidateJevProtocolV60Document
    const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
    const { calendar, sessionDate } = streamingFixtureRequest()
    const openMs = Date.parse(regularEquitySessions(calendar).find((e) => e.date === sessionDate)!.openAt)
    const observedAt = new Date(openMs + (minute + 1) * 60_000 + 2_000).toISOString()
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const accountId = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 1_000),
    )
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        bars: raw.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
        })),
      },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      accountId,
      observedAt,
      openMs,
      true,
      true,
    )
    const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(observation.payload))
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((o) => o.action === 'ENTER')!
    const closedAt = new Date(Date.parse(snapshot.manifest.rangeEndAt) - 5 * 60_000).toISOString()
    const flags: BaynFeatureFlags = { xenonTripleRisk: true, xenonObservedRanking: true }
    const recordedFlags = formatRecordedEntryFeatureFlags(flags)
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()

    const newBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: flags,
        sessionClosedRoundTrips: [
          { symbol: enterOrder.symbol, side: enterOrder.side, netPnlMicros: '-1000000', closedAt },
        ],
      }),
    )
    const { batchId: _id, featureFlags: _omit, ...legacyMaterial } = newBatch.plan
    const legacyPlan = Result.getOrThrow(makeJevBatchPlan(legacyMaterial))
    const decisionHash = 'd'.repeat(64)
    const legacyCycleId = legacyPlan.cycleId
    const otherCycleId = 'e'.repeat(64)
    const otherObs = Result.getOrThrow(
      makeJevObservation({
        cycleId: otherCycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
      }),
    )
    const otherOwned = Result.getOrThrow(ownJevObservation(otherObs.payload))
    const otherNewBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(otherOwned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: flags,
        sessionClosedRoundTrips: [
          { symbol: enterOrder.symbol, side: enterOrder.side, netPnlMicros: '-1000000', closedAt },
        ],
      }),
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const fs = yield* FileSystem.FileSystem
          const paths = yield* Path.Path
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-study-v60-' })
          yield* sql.unsafe(`CREATE SCHEMA ${schema}`)
          yield* Effect.addFinalizer(() => sql.unsafe(`DROP SCHEMA ${schema} CASCADE`).pipe(Effect.orDie))
          yield* createStudyExportTables(sql)
          yield* sql`INSERT INTO intraday_candidate_observations VALUES
            (${observation.contentHash}, ${sql.json(observation.payload)}),
            (${otherObs.contentHash}, ${sql.json(otherObs.payload)})`
          yield* sql`INSERT INTO autonomous_cycles VALUES
            (${legacyCycleId}, ${accountId}, ${sessionDate}::date, 'jev', ${draft.identity.strategyProtocolHash}, 'BLOCKED', ${decisionHash}),
            (${otherCycleId}, ${accountId}, ${sessionDate}::date, 'jev', ${draft.identity.strategyProtocolHash}, 'BLOCKED', NULL)`
          yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
            ${legacyCycleId}, ${decisionHash},
            ${sql.json({
              strategyDecision: {
                schemaVersion: 'bayn.jev-entry-target.v7',
                featureFlags: recordedFlags,
                evidence: { batchPlan: { batchId: legacyPlan.batchId } },
              },
            })},
            ${observedAt}::timestamptz, 'bayn.paper-cycle-decision.v2'
          )`
          yield* sql`INSERT INTO jev_batch_plans VALUES
            (${legacyPlan.batchId}, ${legacyCycleId}, ${legacyPlan.observationHash}, ${sql.json(legacyPlan)}),
            (${otherNewBatch.plan.batchId}, ${otherCycleId}, ${otherNewBatch.plan.observationHash}, ${sql.json(otherNewBatch.plan)})`
          // Exported batches.ndjson must verify both legacy (decision-bound) and new (plan-bound) V60 batches.
          // Companion opportunity export rejects the minimal synthetic shadow doc, which proves batches.ndjson lines were verified & written first.
          const outDir = paths.join(directory, 'v60')
          yield* Effect.result(exportJevStudySession(sql, accountId, sessionDate, outDir))
          const lines = (yield* fs.readFileString(paths.join(outDir, 'batches.ndjson')))
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
          expect(lines).toHaveLength(3)
          for (const exportedRow of lines.slice(1)) {
            expect(exportedRow.featureFlags).toEqual(recordedFlags)
            const reproduced = Result.getOrThrow(
              reproduceJevStudyBatchEvidence(exportedRow.observation, exportedRow.plan, {
                featureFlags: exportedRow.featureFlags,
              }),
            )
            expect(reproduced.plan.batchId).toBe(exportedRow.batchId)
          }

          // Cross-batch isolation: a different legacy batch in the same cycle must NOT inherit decision.featureFlags.
          yield* sql`DELETE FROM jev_batch_plans WHERE batch_id = ${otherNewBatch.plan.batchId}`
          yield* sql`DELETE FROM autonomous_cycles WHERE cycle_id = ${otherCycleId}`
          const crossObs = Result.getOrThrow(
            makeJevObservation({
              cycleId: legacyCycleId,
              authorityGenerationHash: 'c'.repeat(64),
              portfolio,
              protocol,
              snapshot,
              xenonHistory,
              equityShortEligibility,
            }),
          )
          const crossOwned = Result.getOrThrow(ownJevObservation(crossObs.payload))
          const crossBatch = Result.getOrThrow(
            prepareJevTradingSignalBatch(crossOwned, expiresAt, JevBatchPlanVersion.V8, {
              featureFlags: flags,
              sessionClosedRoundTrips: [
                { symbol: enterOrder.symbol, side: enterOrder.side, netPnlMicros: '-1000000', closedAt },
              ],
            }),
          )
          const { batchId: _cb, featureFlags: _cf, ...crossMaterial } = crossBatch.plan
          const otherLegacy = Result.getOrThrow(makeJevBatchPlan(crossMaterial))
          expect(otherLegacy.batchId).not.toBe(legacyPlan.batchId)
          yield* sql`INSERT INTO intraday_candidate_observations VALUES (${crossObs.contentHash}, ${sql.json(crossObs.payload)})`
          yield* sql`INSERT INTO jev_batch_plans VALUES
            (${otherLegacy.batchId}, ${legacyCycleId}, ${otherLegacy.observationHash}, ${sql.json(otherLegacy)})`
          const crossDir = paths.join(directory, 'v60-cross')
          expect(
            Result.isFailure(yield* Effect.result(exportJevStudySession(sql, accountId, sessionDate, crossDir))),
          ).toBe(true)
          expect(yield* fs.exists(paths.join(crossDir, 'receipt.json'))).toBe(false)
        }),
      ).pipe(
        Effect.provide(
          PostgresClientLive(
            {
              operationTimeoutMs: 30_000,
              postgres: { url: Redacted.make(url.toString()), tls: false, caPath: '/unused' },
            },
            { maxConnections: 1, applicationName: `bayn-study-v60-${schema}` },
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    )
  },
  30_000,
)
