import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Deferred, Effect, Fiber, Layer, Redacted, Result } from 'effect'
import { SqlClient } from 'effect/sql'

import v60ProtocolObserveSettlement from '../../migrations/0299_v60_protocol_observe_settlement'
import { recoverTerminalGenerationToObserve } from '../blocked-generation-recovery'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { sourceTimestamp } from '../broker/observations'
import { validateObserveActivationAuthority } from '../composition/native-activation-preflight'
import { makeCycleStore } from '../cycle/store/postgres'
import { Authority, KillState } from '../execution/contracts'
import { OperationalError, operationalError } from '../errors'
import { BlockedCycleIntentStore } from '../execution/intents/blocked-cycle'
import { BlockedCycleIntentStoreLive } from '../execution/intents/blocked-cycle-postgres'
import { strategyProtocolCutoverRestrictionReason } from '../execution/mandate'
import { WriterFence, WriterFenceError, WriterFenceLive, retryWriterAcquisition } from '../execution/writer-fence'
import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { nativeJevCycleDraft } from '../jev/native.test-support'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  jevBehaviorHash,
} from '../jev/protocol'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { migratePostgresSchemaWhere, resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'
import { prepareClonedPostgres, type PostgresTestTemplate } from '../testing/postgres-template.test-support'
import { makeAuthorityPostgres } from './execution-store/authority-shared'
import { ExecutionStoreError } from './execution-store/contract'
import { makeObserveAuthorityInterpreter, readAuthorityState } from './execution-store/observe-authority'
import { MigrationError } from 'effect/sql/Migrator'
import { LockTimeoutError, SqlError } from 'effect/sql/SqlError'
import { databaseError } from './database-error'
import { classifyMigrationFailure } from './migration-deadline'
import { migrationLoader } from './migrations'
import { runStartupMigrations } from './postgres-migrations'

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe
const url = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'

const h = (label: string) => Result.getOrThrow(canonicalHashV1Result({ label }))

const pinnedIncumbentGenerationHash = 'ef3d045821960d7db599b6e30aba8751ec56cdb13b00960f7245976a802a57a0'
const pinnedIncumbentAuthorityVersion = 2116

const incumbentParamHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV60OrderFlowDocument))
const incumbentProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: incumbentParamHash,
    parameterSchemaVersion: candidateJevProtocolV60OrderFlowDocument.schemaVersion,
  }),
)

const preOrderFlowV60ParamHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV60Document))
const preOrderFlowV60ProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: preOrderFlowV60ParamHash,
    parameterSchemaVersion: candidateJevProtocolV60Document.schemaVersion,
  }),
)

const v59ParamHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV59Document))
const v59ProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: v59ParamHash,
    parameterSchemaVersion: candidateJevProtocolV59Document.schemaVersion,
  }),
)

const makePostgresLayer = (databaseUrl: string, maxConnections = 1) =>
  PgClient.layer({ url: Redacted.make(databaseUrl), maxConnections }).pipe(Layer.provideMerge(NodeServices.layer))

const makeFullLayer = (databaseUrl: string, maxConnections = 1) => {
  const pg = makePostgresLayer(databaseUrl, maxConnections)
  return Layer.mergeAll(
    pg,
    WriterFenceLive.pipe(Layer.provide(pg)),
    BlockedCycleIntentStoreLive.pipe(Layer.provide(pg)),
  )
}

const unsettledMessage =
  'v60 protocol OBSERVE settlement requires terminal cycles, flat inventory, zero cost basis, settled orders and protection, no unknown mutations, complete accounting, verified flat positions, fresh exact reconciliation and no unexpired inference'
const badAuthorityMessage =
  'v60 protocol OBSERVE settlement requires clear OBSERVE authority, cutover-blocked incumbent OBSERVE authority, or an exact clear v60 order-flow sandbox PAPER generation'

interface SeededIncumbent {
  readonly broker: ReturnType<typeof makeBrokerIdentity> extends Result.Result<infer A, unknown> ? A : never
  readonly rootGenerationHash: string
  readonly incumbentGenerationHash: string
  readonly cycleId: string
  readonly intentId: string
  readonly sessionDate: string
  readonly mutationId: string
  readonly orderId: string
  readonly fillEventId: string
  readonly reconId: string
  readonly riskPolicyHash: string
  readonly proofPlanHash: string
  readonly researchPlanHash: string
}

const insertPendingOrActiveCycle = (accountId: string, tag: string, state: 'PENDING' | 'ACTIVE') =>
  Effect.gen(function* () {
    const { calendar } = streamingFixtureRequest()
    const draft = nativeJevCycleDraft(candidateJevProtocolV59Document, calendar, accountId, h(`cycle-binding-${tag}`))
    const cycleStore = yield* makeCycleStore()
    const acquired = yield* cycleStore.acquire(draft, draft.window.executionOpenAt)
    if (state === 'ACTIVE') {
      yield* cycleStore.activate(acquired.cycle.identity.cycleId, draft.window.executionOpenAt)
    }
    return acquired.cycle.identity.cycleId
  })

const insertFreshTerminalIntent = (sql: PgClient.PgClient, s: SeededIncumbent, tag: string) => {
  const id = h(`fresh-term-${tag}`)
  const riskId = h(`fresh-term-risk-${tag}`)
  const createdAt = new Date(Date.now() - 8_000).toISOString()
  return sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
          quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
          cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash
        ) VALUES (
          ${id}, 'bayn.execution-intent.v5', ${s.broker.accountId}, ${`cli-${id.slice(0, 16)}`}, 'NVDA',
          'BUY', 'LIMIT', 'DAY', 1000000000, 100000000, 100000000,
          'PLANNED', ${createdAt}::timestamptz, ${createdAt}::timestamptz,
          ${s.cycleId}, 'jev', ${h(`fresh-term-dec-${tag}`)}, ${s.riskPolicyHash}, ${s.incumbentGenerationHash}
        )`
        yield* sql`INSERT INTO risk_decisions (
          decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
        ) VALUES (
          ${riskId}, 'bayn.paper-risk-decision.v1', ${h(`fresh-term-rin-${tag}`)}, ${id},
          ${s.riskPolicyHash}, 'APPROVED', ARRAY[]::text[], ${createdAt}::timestamptz, '2099-01-01T00:00:00Z'::timestamptz
        )`
        yield* sql`UPDATE intents SET risk_decision_id = ${riskId}, state = 'APPROVED', state_version = 2, updated_at = ${createdAt}::timestamptz + interval '1 millisecond' WHERE intent_id = ${id}`
        yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = 3, updated_at = ${createdAt}::timestamptz + interval '2 milliseconds' WHERE intent_id = ${id}`
        yield* sql`UPDATE intents SET state = 'ACKNOWLEDGED', state_version = 4, updated_at = ${createdAt}::timestamptz + interval '3 milliseconds' WHERE intent_id = ${id}`
        yield* sql`UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'FILLED', state_version = 5, updated_at = ${createdAt}::timestamptz + interval '4 milliseconds' WHERE intent_id = ${id}`
      }),
    )
    .pipe(Effect.as(id))
}

const sqlStateOf = (
  cause: unknown,
): { readonly code?: string; readonly detail?: string; readonly message?: string } => {
  const candidate = cause as {
    readonly code?: string
    readonly detail?: string
    readonly message?: string
    readonly reason?: {
      readonly cause?: { readonly code?: string; readonly detail?: string; readonly message?: string }
    }
  }
  return candidate.reason?.cause ?? candidate
}

const seedSettledIncumbent = (
  sql: PgClient.PgClient,
  accountId = 'v60-settle-acct',
  options: {
    readonly brokerEnvironment?: BrokerEnvironment
    readonly schemaVersion?: string
    readonly parameterHash?: string
    readonly protocolHash?: string
    readonly generationHash?: string
    readonly generationAuthorityVersion?: number
    readonly stateVersion?: number
    readonly reconciliationAgeSeconds?: number
    readonly withFinancialChain?: boolean
  } = {},
) =>
  Effect.gen(function* () {
    const broker = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: options.brokerEnvironment ?? BrokerEnvironment.Sandbox,
        accountId,
      }),
    )
    const rootGenerationHash = h(`${accountId}-root`)
    const incumbentGenerationHash = options.generationHash ?? pinnedIncumbentGenerationHash
    const generationAuthorityVersion = options.generationAuthorityVersion ?? pinnedIncumbentAuthorityVersion
    const stateVersion = options.stateVersion ?? generationAuthorityVersion
    const reconId = h(`${accountId}-initial-recon`)
    const riskPolicyHash = h(`${accountId}-risk-policy`)
    const proofPlanHash = h(`${accountId}-proof-plan`)
    const researchPlanHash = h(`${accountId}-research-plan`)
    const posSnapId = h(`${accountId}-pos-snap`)
    const reconAge = options.reconciliationAgeSeconds ?? 1
    const shiftMs = Math.max(0, reconAge - 1) * 1_000
    const now = Date.now()
    const baseAt = new Date(now - shiftMs - 10_000).toISOString()
    const incumbentAt = new Date(now - shiftMs - 9_500).toISOString()
    const feeAt = new Date(now - shiftMs - 9_000).toISOString()
    const feePostedAt = new Date(now - shiftMs - 8_500).toISOString()
    const fillBuyAt = new Date(now - shiftMs - 8_000).toISOString()
    const fillSellAt = new Date(now - shiftMs - 7_000).toISOString()
    const mutAt = new Date(now - shiftMs - 6_000).toISOString()
    const posAt = new Date(now - shiftMs - 4_000).toISOString()
    const reconAt = new Date(now - reconAge * 1_000).toISOString()

    // 1. Root OBSERVE generation (authority_version = 1)
    yield* sql`INSERT INTO authority_generations (
      generation_hash, schema_version, previous_generation_hash, maximum,
      authority_version, account_id,
      broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
      activated_at
    ) VALUES (
      ${rootGenerationHash}, 'bayn.authority-generation-history.v1', NULL,
      'OBSERVE', 1, ${accountId},
      ${broker.schemaVersion}, ${broker.identityHash}, ${broker.provider}, ${broker.environment},
      ${baseAt}::timestamptz
    )`

    // 2. Initial reconciliation for incumbent PAPER generation history
    yield* sql`INSERT INTO reconciliations (
      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at
    ) VALUES (
      ${reconId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${reconId}, ${reconId},
      ${reconId}, 'EXACT', '[]'::jsonb, ${reconAt}::timestamptz
    )`

    const schemaVersion = options.schemaVersion ?? candidateJevProtocolV60OrderFlowDocument.schemaVersion
    const parameterHash = options.parameterHash ?? incumbentParamHash
    const protocolHash = options.protocolHash ?? incumbentProtocolHash

    // 3. Incumbent v60 order-flow PAPER generation (default pinned authority_version = 2116)
    yield* sql`INSERT INTO authority_generations (
      generation_hash, schema_version, activation_schema_version,
      previous_generation_hash, maximum, authority_version,
      broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
      activation_source_revision, activation_image_repository, activation_image_digest,
      strategy_name, strategy_behavior_hash, strategy_parameter_hash,
      strategy_parameter_schema_version, account_id, risk_policy_hash, proof_plan_hash,
      reconciliation_id, reconciliation_content_hash, research_plan_hash, strategy_protocol_hash, activated_at
    ) VALUES (
      ${incumbentGenerationHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
      ${rootGenerationHash}, 'PAPER', ${generationAuthorityVersion},
      ${broker.schemaVersion}, ${broker.identityHash}, ${broker.provider}, ${broker.environment},
      ${'a'.repeat(40)}, 'registry.ide-newton.ts.net/lab/bayn', ${`sha256:${'b'.repeat(64)}`},
      'jev', ${jevBehaviorHash}, ${parameterHash},
      ${schemaVersion}, ${accountId}, ${riskPolicyHash}, ${proofPlanHash},
      ${reconId}, ${reconId}, ${researchPlanHash}, ${protocolHash}, ${incumbentAt}::timestamptz
    )`

    // Seed authority_state directly at the incumbent version so 0299 and recovery run with triggers enabled.
    yield* sql`ALTER TABLE authority_state DISABLE TRIGGER USER`
    yield* sql`INSERT INTO authority_state (
      schema_version, generation_hash, maximum, effective, kill_state,
      reason, version, updated_at
    ) VALUES (
      'bayn.paper-authority.v1', ${incumbentGenerationHash}, 'PAPER',
      'PAPER', 'CLEAR', NULL, ${stateVersion}, ${incumbentAt}::timestamptz
    )`
    yield* sql`ALTER TABLE authority_state ENABLE TRIGGER USER`

    // 4. Trusted flat position snapshot observed after latest mutation and before reconciliation
    yield* sql`INSERT INTO position_snapshots (
      snapshot_id, schema_version, account_id, source_hash, content_hash, position_count, observed_at, ingestion_order_trusted
    ) VALUES (
      ${posSnapId}, 'bayn.paper-position-snapshot.v1', ${accountId}, ${posSnapId}, ${posSnapId},
      0, ${posAt}::timestamptz, true
    )`

    // 5. Completed autonomous cycle
    const { calendar } = streamingFixtureRequest()
    const cycleDraft = nativeJevCycleDraft(
      candidateJevProtocolV59Document,
      calendar,
      accountId,
      h(`${accountId}-cycle-binding`),
    )
    const cycleStore = yield* makeCycleStore()
    yield* cycleStore.acquire(cycleDraft, cycleDraft.window.executionOpenAt)
    const cycleId = cycleDraft.identity.cycleId
    const sessionDate = cycleDraft.window.executionSessionDate
    yield* sql`UPDATE autonomous_cycles
      SET state = 'BLOCKED', terminal_reason = 'BLOCKED_AUTHORITY', state_version = state_version + 1,
          updated_at = ${mutAt}::timestamptz, terminal_at = ${mutAt}::timestamptz
      WHERE cycle_id = ${cycleId}`

    const intentId = h(`${accountId}-intent`)
    const mutationId = h(`${accountId}-mut-submit`)
    const orderId = 'broker-ord-1'
    const fillEventId = h(`${accountId}-fill-buy-ev`)

    if (options.withFinancialChain !== false) {
      const riskDecisionId = h(`${accountId}-risk-dec`)
      const sellIntentId = h(`${accountId}-intent-sell`)
      const sellRiskDecisionId = h(`${accountId}-risk-dec-sell`)

      // Seed terminal BUY and SELL intents (with valid approved risk decisions)
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO intents (
            intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
            cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash
          ) VALUES (
            ${intentId}, 'bayn.execution-intent.v5', ${accountId}, ${`cli-${intentId.slice(0, 16)}`}, 'NVDA',
            'BUY', 'LIMIT', 'DAY', 1000000000, 100000000, 100000000,
            'PLANNED', ${fillBuyAt}::timestamptz, ${fillBuyAt}::timestamptz,
            ${cycleId}, 'jev', ${h(`${accountId}-dec`)}, ${riskPolicyHash}, ${incumbentGenerationHash}
          )`
          yield* sql`INSERT INTO risk_decisions (
            decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
          ) VALUES (
            ${riskDecisionId}, 'bayn.paper-risk-decision.v1', ${h(`${accountId}-rin`)}, ${intentId},
            ${riskPolicyHash}, 'APPROVED', ARRAY[]::text[], ${fillBuyAt}::timestamptz, '2099-01-01T00:00:00Z'::timestamptz
          )`
          yield* sql`UPDATE intents SET risk_decision_id = ${riskDecisionId}, state = 'APPROVED', state_version = 2, updated_at = ${fillBuyAt}::timestamptz + interval '1 millisecond' WHERE intent_id = ${intentId}`
          yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = 3, updated_at = ${fillBuyAt}::timestamptz + interval '2 milliseconds' WHERE intent_id = ${intentId}`
          yield* sql`UPDATE intents SET state = 'ACKNOWLEDGED', state_version = 4, updated_at = ${fillBuyAt}::timestamptz + interval '3 milliseconds' WHERE intent_id = ${intentId}`
          yield* sql`UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'FILLED', state_version = 5, updated_at = ${mutAt}::timestamptz WHERE intent_id = ${intentId}`

          yield* sql`INSERT INTO intents (
            intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
            cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash
          ) VALUES (
            ${sellIntentId}, 'bayn.execution-intent.v5', ${accountId}, ${`cli-${sellIntentId.slice(0, 16)}`}, 'NVDA',
            'SELL', 'LIMIT', 'DAY', 1000000000, 100000000, 100000000,
            'PLANNED', ${fillSellAt}::timestamptz, ${fillSellAt}::timestamptz,
            ${cycleId}, 'jev', ${h(`${accountId}-dec-sell`)}, ${riskPolicyHash}, ${incumbentGenerationHash}
          )`
          yield* sql`INSERT INTO risk_decisions (
            decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
          ) VALUES (
            ${sellRiskDecisionId}, 'bayn.paper-risk-decision.v1', ${h(`${accountId}-rin-sell`)}, ${sellIntentId},
            ${riskPolicyHash}, 'APPROVED', ARRAY[]::text[], ${fillSellAt}::timestamptz, '2099-01-01T00:00:00Z'::timestamptz
          )`
          yield* sql`UPDATE intents SET risk_decision_id = ${sellRiskDecisionId}, state = 'APPROVED', state_version = 2, updated_at = ${fillSellAt}::timestamptz + interval '1 millisecond' WHERE intent_id = ${sellIntentId}`
          yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = 3, updated_at = ${fillSellAt}::timestamptz + interval '2 milliseconds' WHERE intent_id = ${sellIntentId}`
          yield* sql`UPDATE intents SET state = 'ACKNOWLEDGED', state_version = 4, updated_at = ${fillSellAt}::timestamptz + interval '3 milliseconds' WHERE intent_id = ${sellIntentId}`
          yield* sql`UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'FILLED', state_version = 5, updated_at = ${mutAt}::timestamptz WHERE intent_id = ${sellIntentId}`
        }),
      )

      // Resolved submit mutation (SUBMIT_STARTED -> SUBMIT_ACCEPTED -> RECOVERY_FOUND)
      yield* sql`INSERT INTO mutation_events (
        event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
        request_hash, consistency_delay_ms, broker_order_id, request_id, response_status, response_content_hash, occurred_at
      ) VALUES
        (${h(`${accountId}-m1`)}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${intentId}, 1, 'SUBMIT', 'SUBMIT_STARTED',
          ${h(`${accountId}-mreq`)}, 1000, NULL, NULL, NULL, NULL, ${fillBuyAt}::timestamptz),
        (${h(`${accountId}-m2`)}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${intentId}, 2, 'SUBMIT', 'SUBMIT_ACCEPTED',
          ${h(`${accountId}-mreq`)}, 1000, ${orderId}, 'req-2', 200, ${h(`${accountId}-mres2`)}, ${mutAt}::timestamptz)`

      // Settled FILLED orders + round-trip BUY/SELL fills (each broker_events row must commit with its typed payload)
      const ordEv1 = h(`${accountId}-ord-ev-1`)
      const ordEv2 = h(`${accountId}-ord-ev-2`)
      const sellFillEventId = h(`${accountId}-fill-sell-ev`)
      const buyFillId = `${accountId}-fill-buy`
      const sellFillId = `${accountId}-fill-sell`
      const ordBuyTs = Result.getOrThrow(sourceTimestamp(fillBuyAt))
      const ordSellTs = Result.getOrThrow(sourceTimestamp(fillSellAt))
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO broker_events (
            event_id, schema_version, content_hash, event_kind, broker, account_id,
            source_event_id, source_sequence, occurred_at, observed_at
          ) VALUES
            (${ordEv1}, 'bayn.paper-broker-event.v1', ${ordEv1}, 'ORDER', 'ALPACA', ${accountId},
              ${`order:${orderId}:${ordBuyTs}`}, 1, ${fillBuyAt}::timestamptz, ${fillBuyAt}::timestamptz),
            (${ordEv2}, 'bayn.paper-broker-event.v1', ${ordEv2}, 'ORDER', 'ALPACA', ${accountId},
              ${`order:broker-ord-replaced:${ordSellTs}`}, 2, ${fillSellAt}::timestamptz, ${fillSellAt}::timestamptz),
            (${fillEventId}, 'bayn.paper-broker-event.v1', ${fillEventId}, 'FILL', 'ALPACA', ${accountId},
              ${`fill:${buyFillId}`}, 3, ${fillBuyAt}::timestamptz, ${fillBuyAt}::timestamptz),
            (${sellFillEventId}, 'bayn.paper-broker-event.v1', ${sellFillEventId}, 'FILL', 'ALPACA', ${accountId},
              ${`fill:${sellFillId}`}, 4, ${fillSellAt}::timestamptz, ${fillSellAt}::timestamptz)`
          yield* sql`INSERT INTO orders (
            event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
            symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
            limit_price_micros, stop_price_micros, status, parent_broker_order_id, broker_updated_at
          ) VALUES
            (${ordEv1}, ${accountId}, 'bayn.order.v3', ${orderId}, ${`cli-${intentId.slice(0, 16)}`}, ${intentId},
              'NVDA', 'BUY', 'LIMIT', 'DAY', 1000000000, 1000000000, 100000000, NULL, 'FILLED', NULL, ${ordBuyTs}),
            (${ordEv2}, ${accountId}, 'bayn.order.v3', 'broker-ord-replaced', ${`cli-${sellIntentId.slice(0, 16)}`}, ${sellIntentId},
              'NVDA', 'SELL', 'LIMIT', 'DAY', 1000000000, 1000000000, 100000000, NULL, 'FILLED', NULL, ${ordSellTs})`
          yield* sql`INSERT INTO fills (
            event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
            symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
          ) VALUES
            (${fillEventId}, ${accountId}, 'bayn.fill.v2', ${buyFillId}, ${orderId},
              ${`cli-${intentId.slice(0, 16)}`}, ${intentId}, 'NVDA', 'BUY', 1000000000, 100000000000, 0, ${ordBuyTs}),
            (${sellFillEventId}, ${accountId}, 'bayn.fill.v2', ${sellFillId}, 'broker-ord-replaced',
              ${`cli-${sellIntentId.slice(0, 16)}`}, ${sellIntentId}, 'NVDA', 'SELL', 1000000000, 100000000000, 0, ${ordSellTs})`
        }),
      )
      yield* sql`INSERT INTO accounting_transactions (
        transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol, side,
        quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros,
        realized_pnl_micros, quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros,
        ledger_plan_hash, content_hash, occurred_at
      ) VALUES
        (${h(`${accountId}-tx-buy`)}, 'bayn.accounting-transaction.v2', ${fillEventId}, ${intentId}, ${accountId}, 'NVDA', 'BUY',
          1000000000, 100000000000, 100000000, 0, 100000000,
          0, 1000000000, 100000000, -100000000,
          ${h(`${accountId}-lp1`)}, ${h(`${accountId}-tc1`)}, ${fillBuyAt}::timestamptz),
        (${h(`${accountId}-tx-sell`)}, 'bayn.accounting-transaction.v2', ${sellFillEventId}, ${sellIntentId}, ${accountId}, 'NVDA', 'SELL',
          1000000000, 100000000000, 100000000, 0, 100000000,
          0, -1000000000, -100000000, 100000000,
          ${h(`${accountId}-lp2`)}, ${h(`${accountId}-tc2`)}, ${fillSellAt}::timestamptz)`
      yield* sql`INSERT INTO accounting_receipts (
        receipt_id, schema_version, intent_id, broker_event_id, tigerbeetle_cluster_id, tigerbeetle_ledger,
        account_ids, transfer_ids, debit_micros, credit_micros, content_hash, recorded_at
      ) VALUES
        (${h(`${accountId}-rc-buy`)}, 'bayn.paper-accounting-receipt.v1', ${intentId}, ${fillEventId}, 1, 7001,
          ARRAY[1, 2]::numeric[], ARRAY[10]::numeric[], 100000000, 100000000, ${h(`${accountId}-rcc1`)}, ${fillBuyAt}::timestamptz),
        (${h(`${accountId}-rc-sell`)}, 'bayn.paper-accounting-receipt.v1', ${sellIntentId}, ${sellFillEventId}, 1, 7001,
          ARRAY[1, 2]::numeric[], ARRAY[11]::numeric[], 100000000, 100000000, ${h(`${accountId}-rcc2`)}, ${fillSellAt}::timestamptz)`

      // Posted broker fee accounting
      const feeActivityId = `${accountId}-fee-1`
      const feeData = {
        accountId,
        activityId: feeActivityId,
        date: sessionDate,
        netAmountMicros: '-10000',
      }
      yield* sql`INSERT INTO broker_fee_accounting (
        account_id, activity_id, fee_date, net_amount_micros, data, read_evidence,
        content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger,
        first_observed_at, posted_at
      ) VALUES (
        ${accountId}, ${feeActivityId}, ${sessionDate}::date, -10000,
        ${sql.json(feeData)}, ${sql.json({ observedAt: feeAt })},
        ${h(`${accountId}-fee-ch`)}, ${h(`${accountId}-fee-lp`)}, 1, 7001,
        ${feeAt}::timestamptz, ${feePostedAt}::timestamptz
      )`

      // Receipted native protection cancel command
      yield* sql`INSERT INTO native_protection_cancel_commands (
        intent_id, account_id, broker_order_id, requested_at, reanchor
      ) VALUES (
        ${intentId}, ${accountId}, ${orderId}, ${fillBuyAt}::timestamptz, false
      )`
      yield* sql`INSERT INTO native_protection_cancel_receipts (
        intent_id, account_id, broker_order_id, requested_at, request_hash, request_id,
        response_status, response_content_hash, observed_at
      ) VALUES (
        ${intentId}, ${accountId}, ${orderId}, ${fillBuyAt}::timestamptz, ${h(`${accountId}-pcr-req`)}, 'pcr-1',
        204, ${h(`${accountId}-pcr-res`)}, ${fillSellAt}::timestamptz
      )`
    }

    return {
      broker,
      rootGenerationHash,
      incumbentGenerationHash,
      cycleId,
      intentId,
      sessionDate,
      mutationId,
      orderId,
      fillEventId,
      reconId,
      riskPolicyHash,
      proofPlanHash,
      researchPlanHash,
    } satisfies SeededIncumbent
  })

integration('v60 protocol OBSERVE settlement migration 0299', () => {
  let template: PostgresTestTemplate

  beforeAll(async () => {
    const parsed = new URL(url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test')) {
      throw new Error('v60 OBSERVE settlement tests require an isolated local _test database')
    }
    template = await prepareClonedPostgres(url, (databaseUrl) =>
      Effect.runPromise(
        resetAndMigratePostgresSchemaWhere((id) => id < 299).pipe(Effect.provide(makePostgresLayer(databaseUrl))),
      ),
    )
  }, 60_000)

  afterAll(async () => {
    await template?.dispose()
  })

  const withClonedDb = async <A, E>(
    body: (databaseUrl: string) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeFullLayer>>>,
    maxConnections = 1,
  ): Promise<A> => {
    const database = await template.clone()
    try {
      return await Effect.runPromise(
        migratePostgresSchemaWhere((id) => id < 299).pipe(
          Effect.andThen(body(database.url)),
          Effect.provide(makeFullLayer(database.url, maxConnections)),
        ),
      )
    } finally {
      await database.dispose()
    }
  }

  test('is a clean no-op on an empty database and on clear OBSERVE authority', async () => {
    await withClonedDb(() =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Empty database
        yield* sql.withTransaction(v60ProtocolObserveSettlement)
        expect(yield* sql`SELECT count(*)::int AS n FROM authority_state`).toEqual([{ n: 0 }])

        // Clear OBSERVE authority
        const broker = Result.getOrThrow(
          makeBrokerIdentity({
            schemaVersion: 'bayn.broker-identity.v2',
            provider: BrokerProvider.Alpaca,
            environment: BrokerEnvironment.Sandbox,
            accountId: 'clear-observe-acct',
          }),
        )
        const authority = makeAuthorityPostgres(sql)
        const { ensureAuthorityGeneration } = makeObserveAuthorityInterpreter(sql, authority, broker)
        yield* ensureAuthorityGeneration({ generationHash: h('clear-observe-root'), maximum: Authority.Observe })
        const before =
          yield* sql`SELECT generation_hash, maximum, effective, kill_state, reason, version::text, updated_at FROM authority_state`
        yield* sql.withTransaction(v60ProtocolObserveSettlement)
        const after =
          yield* sql`SELECT generation_hash, maximum, effective, kill_state, reason, version::text, updated_at FROM authority_state`
        expect(after).toEqual(before)
      }),
    )
  }, 30_000)

  test('restricts settled incumbent, satisfies OBSERVE preflight, is idempotent, and recovers to clear OBSERVE', async () => {
    await withClonedDb(() =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const seeded = yield* seedSettledIncumbent(sql, 'happy-acct')

        // Before migration 0299: OBSERVE deployment preflight rejects clear PAPER.
        const beforeAuthority = yield* readAuthorityState(sql)
        expect(Result.isFailure(validateObserveActivationAuthority(beforeAuthority))).toBe(true)

        const beforeOrders = yield* sql`SELECT to_jsonb(o)::text AS row FROM orders o ORDER BY event_id`
        const beforeFills = yield* sql`SELECT to_jsonb(f)::text AS row FROM fills f ORDER BY event_id`
        const beforeTx =
          yield* sql`SELECT to_jsonb(t)::text AS row FROM accounting_transactions t ORDER BY transaction_id`
        const beforeReceipts =
          yield* sql`SELECT to_jsonb(r)::text AS row FROM accounting_receipts r ORDER BY receipt_id`
        const beforeGens =
          yield* sql`SELECT to_jsonb(g)::text AS row FROM authority_generations g ORDER BY authority_version`

        // Run migration 0299
        yield* sql.withTransaction(v60ProtocolObserveSettlement)

        const restricted = yield* readAuthorityState(sql)
        expect(restricted).toMatchObject({
          generationHash: seeded.incumbentGenerationHash,
          maximum: Authority.Execution,
          effective: Authority.Observe,
          kill: KillState.Active,
          reason: strategyProtocolCutoverRestrictionReason,
          version: pinnedIncumbentAuthorityVersion + 1,
        })
        expect(
          yield* sql`SELECT ${restricted.updatedAt}::timestamptz > ${beforeAuthority.updatedAt}::timestamptz AS advanced`,
        ).toEqual([{ advanced: true }])

        // Financial evidence and generation history remain untouched.
        expect(yield* sql`SELECT to_jsonb(o)::text AS row FROM orders o ORDER BY event_id`).toEqual(beforeOrders)
        expect(yield* sql`SELECT to_jsonb(f)::text AS row FROM fills f ORDER BY event_id`).toEqual(beforeFills)
        expect(
          yield* sql`SELECT to_jsonb(t)::text AS row FROM accounting_transactions t ORDER BY transaction_id`,
        ).toEqual(beforeTx)
        expect(yield* sql`SELECT to_jsonb(r)::text AS row FROM accounting_receipts r ORDER BY receipt_id`).toEqual(
          beforeReceipts,
        )
        expect(
          yield* sql`SELECT to_jsonb(g)::text AS row FROM authority_generations g ORDER BY authority_version`,
        ).toEqual(beforeGens)

        // Idempotent replay does not increment version or advance updated_at.
        yield* sql.withTransaction(v60ProtocolObserveSettlement)
        expect(yield* readAuthorityState(sql)).toEqual(restricted)

        // After migration 0299: OBSERVE deployment preflight admits the restricted generation.
        expect(Result.isSuccess(validateObserveActivationAuthority(restricted))).toBe(true)

        // Blocked-generation recovery fails before fresh post-restriction reconciliation,
        // then clears into a fresh OBSERVE generation once reconciled.
        const authorityStore = makeObserveAuthorityInterpreter(sql, makeAuthorityPostgres(sql), seeded.broker)
        const blockedIntents = yield* BlockedCycleIntentStore
        const writerFence = yield* WriterFence

        expect(
          yield* sql`SELECT reconciled_at < ${restricted.updatedAt}::timestamptz AS predates_restriction
            FROM reconciliations
            WHERE reconciliation_id = ${seeded.reconId}`,
        ).toEqual([{ predates_restriction: true }])

        const premature = yield* recoverTerminalGenerationToObserve({
          accountId: seeded.broker.accountId,
          blockedIntents,
          authorityStore,
          writerFence,
          reconcileAfterSettlement: Effect.void,
        }).pipe(Effect.result)
        expect(Result.isFailure(premature)).toBe(true)
        if (Result.isFailure(premature)) {
          expect(premature.failure).toBeInstanceOf(OperationalError)
          expect(premature.failure).toMatchObject({
            component: 'strategy',
            operation: 'terminal-generation-recovery',
            message: 'terminal generation OBSERVE rollover failed',
          })
          expect(premature.failure.cause).toBeInstanceOf(ExecutionStoreError)
          expect(premature.failure.cause).toMatchObject({
            operation: 'authority',
            failure: 'invariant',
            message: 'authority generation was not rotated',
          })
        }
        expect(yield* readAuthorityState(sql)).toEqual(restricted)
        expect(
          yield* sql`SELECT to_jsonb(g)::text AS row FROM authority_generations g ORDER BY authority_version`,
        ).toEqual(beforeGens)

        const postPosId = h('happy-post-pos')
        const postReconId = h('happy-post-recon')
        const recoveryReceipt = yield* recoverTerminalGenerationToObserve({
          accountId: seeded.broker.accountId,
          blockedIntents,
          authorityStore,
          writerFence,
          reconcileAfterSettlement: Effect.gen(function* () {
            yield* sql`INSERT INTO position_snapshots (
              snapshot_id, schema_version, account_id, source_hash, content_hash,
              position_count, observed_at, ingestion_order_trusted
            ) VALUES (
              ${postPosId}, 'bayn.paper-position-snapshot.v1', ${seeded.broker.accountId},
              ${postPosId}, ${postPosId}, 0, clock_timestamp(), true
            )`
            yield* sql`INSERT INTO reconciliations (
              reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
              content_hash, status, discrepancies, reconciled_at
            ) VALUES (
              ${postReconId}, 'bayn.paper-reconciliation.v1', ${seeded.broker.accountId},
              ${postReconId}, ${postReconId}, ${postReconId}, 'EXACT', '[]'::jsonb,
              clock_timestamp()
            )`
          }).pipe(
            Effect.mapError((cause) =>
              operationalError({
                component: 'strategy',
                operation: 'terminal-generation-recovery',
                message: 'test post-settlement reconciliation failed',
                cause,
              }),
            ),
          ),
        })
        expect(recoveryReceipt._tag).toBe('RolledOver')
        const cleared = yield* readAuthorityState(sql)
        expect(cleared).toMatchObject({
          maximum: Authority.Observe,
          effective: Authority.Observe,
          kill: KillState.Clear,
          version: pinnedIncumbentAuthorityVersion + 2,
        })
        expect(cleared.reason).toBeUndefined()
        expect(cleared.generationHash).not.toBe(seeded.incumbentGenerationHash)

        expect(
          yield* sql`SELECT
            ${restricted.updatedAt}::timestamptz < p.observed_at AS snapshot_after_restriction,
            p.observed_at <= r.reconciled_at AS snapshot_not_after_reconciliation,
            r.reconciled_at < g.activated_at AS reconciliation_before_activation,
            g.activated_at = s.updated_at AS activation_matches_state,
            g.previous_generation_hash = ${seeded.incumbentGenerationHash} AS chained_to_incumbent,
            g.authority_version = ${pinnedIncumbentAuthorityVersion + 2} AS next_authority_version
          FROM position_snapshots p
          JOIN reconciliations r ON r.reconciliation_id = ${postReconId}
          JOIN authority_state s ON s.singleton
          JOIN authority_generations g ON g.generation_hash = s.generation_hash
          WHERE p.snapshot_id = ${postPosId}`,
        ).toEqual([
          {
            snapshot_after_restriction: true,
            snapshot_not_after_reconciliation: true,
            reconciliation_before_activation: true,
            activation_matches_state: true,
            chained_to_incumbent: true,
            next_authority_version: true,
          },
        ])

        // Post-rollover idempotence for both recovery and migration 0299 replay.
        const secondRecovery = yield* recoverTerminalGenerationToObserve({
          accountId: seeded.broker.accountId,
          blockedIntents,
          authorityStore,
          writerFence,
          reconcileAfterSettlement: Effect.void,
        })
        expect(secondRecovery).toEqual({ _tag: 'NotRequired' })
        expect(yield* readAuthorityState(sql)).toEqual(cleared)
        yield* sql.withTransaction(v60ProtocolObserveSettlement)
        expect(yield* readAuthorityState(sql)).toEqual(cleared)
      }),
    )
  }, 30_000)

  test('serializes against a real competing WriterFenceLive writer at (1111578958, 1) and bounds lock waits', async () => {
    await withClonedDb(
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const writerFence = yield* WriterFence
          const seeded = yield* seedSettledIncumbent(sql, 'fence-acct')

          // Case A: Real WriterFenceLive holds (1111578958, 1), inserts an ACTIVE cycle, and commits.
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const competingWriter = yield* writerFence
            .transaction(
              Effect.gen(function* () {
                yield* Deferred.succeed(held, undefined)
                yield* Deferred.await(release)
                yield* insertPendingOrActiveCycle(seeded.broker.accountId, 'fence-active', 'ACTIVE')
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }))

          yield* Deferred.await(held)
          // Start 0299 while writer holds (1111578958, 1); release writer after 250ms.
          const migrationFiber = yield* sql
            .withTransaction(v60ProtocolObserveSettlement)
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
          yield* Effect.sleep('250 millis')
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(competingWriter)

          const outcomeA = yield* Fiber.join(migrationFiber)
          expect(Result.isFailure(outcomeA)).toBe(true)
          if (Result.isFailure(outcomeA)) {
            expect(sqlStateOf(outcomeA.failure)).toMatchObject({ code: '55000', message: unsettledMessage })
          }
          expect((yield* readAuthorityState(sql)).effective).toBe(Authority.Execution)

          // Case B: While a transaction holding (1111578958, 1) is open, WriterFenceLive reports busy.
          const lockHeld = yield* Deferred.make<void>()
          const unlock = yield* Deferred.make<void>()
          const lockHolder = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`SELECT pg_advisory_xact_lock(1111578958, 1)`
                yield* Deferred.succeed(lockHeld, undefined)
                yield* Deferred.await(unlock)
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(lockHeld)

          const busyAttempt = yield* writerFence.transaction(Effect.void).pipe(Effect.result)
          expect(Result.isFailure(busyAttempt)).toBe(true)
          if (Result.isFailure(busyAttempt)) {
            expect(busyAttempt.failure).toBeInstanceOf(WriterFenceError)
            expect((busyAttempt.failure as WriterFenceError).failure).toBe('busy')
          }

          // Case C: Holding (1111578958, 1) past lock_timeout aborts 0299 promptly with 55P03.
          const timeoutOutcome = yield* sql.withTransaction(v60ProtocolObserveSettlement).pipe(Effect.result)
          yield* Deferred.succeed(unlock, undefined)
          yield* Fiber.join(lockHolder)
          expect(Result.isFailure(timeoutOutcome)).toBe(true)
          if (Result.isFailure(timeoutOutcome)) {
            expect(sqlStateOf(timeoutOutcome.failure)).toMatchObject({ code: '55P03' })
          }
        }),
      4,
    )
  }, 30_000)

  test('serializes against authority-change lock bayn.paper-authority-generation.v1', async () => {
    await withClonedDb(
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* seedSettledIncumbent(sql, 'auth-lock-acct')

          const authLocked = yield* Deferred.make<void>()
          const releaseAuth = yield* Deferred.make<void>()
          const authorityHolder = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('bayn.paper-authority-generation.v1', 0))`
                yield* sql`LOCK TABLE authority_generations IN SHARE ROW EXCLUSIVE MODE`
                yield* Deferred.succeed(authLocked, undefined)
                yield* Deferred.await(releaseAuth)
                yield* sql`UPDATE authority_state
                  SET effective = 'OBSERVE', kill_state = 'ACTIVE', reason = 'OPERATOR_HOLD',
                      version = version + 1,
                      updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
                  WHERE singleton`
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }))

          yield* Deferred.await(authLocked)
          const migrationFiber = yield* sql
            .withTransaction(v60ProtocolObserveSettlement)
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
          yield* Effect.sleep('250 millis')
          yield* Deferred.succeed(releaseAuth, undefined)
          yield* Fiber.join(authorityHolder)

          const outcome = yield* Fiber.join(migrationFiber)
          expect(Result.isFailure(outcome)).toBe(true)
          if (Result.isFailure(outcome)) {
            expect(sqlStateOf(outcome.failure)).toMatchObject({ code: '55000', message: badAuthorityMessage })
          }
          expect((yield* readAuthorityState(sql)).reason).toBe('OPERATOR_HOLD')
        }),
      3,
    )
  }, 30_000)

  test('acquires SHARE ROW EXCLUSIVE locks on all checked tables, blocking concurrent writers without blocking readers', async () => {
    const expectedLockedTables = [
      'authority_generations',
      'authority_state',
      'intents',
      'mutation_events',
      'autonomous_cycles',
      'broker_events',
      'fills',
      'orders',
      'position_snapshots',
      'accounting_transactions',
      'accounting_receipts',
      'broker_fee_accounting',
      'broker_fee_accruals',
      'broker_fee_accrual_matches',
      'broker_fee_posting_acknowledgements',
      'reconciliations',
      'native_protection_cancel_commands',
      'native_protection_cancel_receipts',
      'jev_evaluation_requests',
      'jev_evaluation_receipts',
      'jev_inference_handoffs',
      'jev_evaluation_resolutions',
      'jev_chart_dispatch_claims',
      'jev_chart_terminal_receipts',
      'jev_staged_dispatch_claims',
      'jev_staged_terminal_receipts',
      'jev_staged_skip_receipts',
      'jev_batch_plans',
      'jev_batch_results',
      'jev_inference_work',
      'jev_exit_advice_claims',
      'jev_exit_advice_evaluations',
      'jev_be30_commands',
      'inference_expense_quotes',
    ] as const

    await withClonedDb(
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* seedSettledIncumbent(sql, 'table-lock-acct')

          const locksHeld = yield* Deferred.make<{
            readonly accessExclusive: ReadonlyArray<string>
            readonly shareRowExclusive: ReadonlyArray<string>
          }>()
          const releaseLocks = yield* Deferred.make<void>()

          const settlementFiber = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const txSql = yield* SqlClient.SqlClient
                yield* v60ProtocolObserveSettlement
                const held = yield* txSql<{ readonly relname: string; readonly mode: string }>`
                  SELECT c.relname, l.mode
                  FROM pg_locks l
                  JOIN pg_class c ON c.oid = l.relation
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE l.pid = pg_backend_pid()
                    AND l.granted
                    AND l.locktype = 'relation'
                    AND n.nspname = 'public'
                    AND l.mode IN ('AccessExclusiveLock', 'ShareRowExclusiveLock')
                `
                yield* Deferred.succeed(locksHeld, {
                  accessExclusive: held.filter((r) => r.mode === 'AccessExclusiveLock').map((r) => r.relname),
                  shareRowExclusive: held.filter((r) => r.mode === 'ShareRowExclusiveLock').map((r) => r.relname),
                })
                yield* Deferred.await(releaseLocks)
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }))

          const observed = yield* Deferred.await(locksHeld)
          expect(observed.accessExclusive).toEqual([])
          const sreSet = new Set(observed.shareRowExclusive)
          const missingTables = expectedLockedTables.filter((name) => !sreSet.has(name))
          expect(missingTables).toEqual([])

          // Concurrent read-only observers are not blocked by SHARE ROW EXCLUSIVE.
          const readAuth = yield* sql`SELECT version::text AS version FROM authority_state WHERE singleton`
          const readIntents = yield* sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM intents`
          expect(readAuth.length).toBe(1)
          expect(readIntents[0]?.n).toBeGreaterThanOrEqual(0)

          // Concurrent non-fenced writer is blocked by SHARE ROW EXCLUSIVE.
          const writerAttempt = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const txSql = yield* SqlClient.SqlClient
                yield* txSql`SET LOCAL lock_timeout = '150ms'`
                yield* txSql`LOCK TABLE intents IN ROW EXCLUSIVE MODE`
              }),
            )
            .pipe(Effect.result)
          expect(Result.isFailure(writerAttempt)).toBe(true)
          if (Result.isFailure(writerAttempt)) {
            expect(sqlStateOf(writerAttempt.failure)).toMatchObject({ code: '55P03' })
          }

          yield* Deferred.succeed(releaseLocks, undefined)
          yield* Fiber.join(settlementFiber)
          expect(yield* readAuthorityState(sql)).toMatchObject({
            effective: Authority.Observe,
            kill: KillState.Active,
            reason: strategyProtocolCutoverRestrictionReason,
            version: pinnedIncumbentAuthorityVersion + 1,
          })
        }),
      4,
    )
  }, 30_000)

  test('serializes at LOCK TABLE against a concurrent non-fenced ROW EXCLUSIVE writer and fails closed', async () => {
    await withClonedDb(
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const seeded = yield* seedSettledIncumbent(sql, 'table-race-acct')

          const writerLocked = yield* Deferred.make<void>()
          const releaseWriter = yield* Deferred.make<void>()

          const writerFiber = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const txSql = yield* SqlClient.SqlClient
                const at = new Date(Date.now() - 5_000).toISOString()
                yield* txSql`INSERT INTO intents (
                  intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
                  quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
                  cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash
                ) VALUES (
                  ${h('table-race-planned')}, 'bayn.execution-intent.v5', ${seeded.broker.accountId},
                  'cli-table-race', 'AAPL', 'BUY', 'LIMIT', 'DAY', 1000000000, 100000000, 100000000,
                  'PLANNED', ${at}::timestamptz, ${at}::timestamptz,
                  ${seeded.cycleId}, 'jev', ${h('table-race-dec')}, ${seeded.riskPolicyHash}, ${seeded.incumbentGenerationHash}
                )`
                yield* Deferred.succeed(writerLocked, undefined)
                yield* Deferred.await(releaseWriter)
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }))

          yield* Deferred.await(writerLocked)
          const migrationFiber = yield* sql
            .withTransaction(v60ProtocolObserveSettlement)
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))

          // Wait until 0299 is actually waiting on the ungranted ShareRowExclusiveLock on intents.
          let waitingObserved = false
          for (let i = 0; i < 100; i += 1) {
            const waiting = yield* sql<{ readonly n: number }>`
              SELECT count(*)::int AS n
              FROM pg_locks l
              JOIN pg_class c ON c.oid = l.relation
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE l.locktype = 'relation'
                AND n.nspname = 'public'
                AND c.relname = 'intents'
                AND l.mode = 'ShareRowExclusiveLock'
                AND NOT l.granted
            `
            if ((waiting[0]?.n ?? 0) > 0) {
              waitingObserved = true
              break
            }
            yield* Effect.sleep('20 millis')
          }
          expect(waitingObserved).toBe(true)

          yield* Deferred.succeed(releaseWriter, undefined)
          yield* Fiber.join(writerFiber)

          const outcome = yield* Fiber.join(migrationFiber)
          expect(Result.isFailure(outcome)).toBe(true)
          if (Result.isFailure(outcome)) {
            expect(sqlStateOf(outcome.failure)).toMatchObject({ code: '55000', message: unsettledMessage })
          }
          expect((yield* readAuthorityState(sql)).effective).toBe(Authority.Execution)
        }),
      4,
    )
  }, 30_000)

  test('serializes concurrent 0299 settlement races idempotently at a single authority version', async () => {
    await withClonedDb(
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const seeded = yield* seedSettledIncumbent(sql, 'race-acct')

          const start = yield* Deferred.make<void>()
          const attempt = Effect.gen(function* () {
            yield* Deferred.await(start)
            return yield* sql.withTransaction(v60ProtocolObserveSettlement)
          })

          const raceFiber = yield* Effect.all([attempt, attempt, attempt], { concurrency: 'unbounded' }).pipe(
            Effect.forkChild({ startImmediately: true }),
          )
          yield* Effect.sleep('20 millis')
          yield* Deferred.succeed(start, undefined)
          yield* Fiber.join(raceFiber)

          const afterRace = yield* readAuthorityState(sql)
          expect(afterRace).toMatchObject({
            generationHash: seeded.incumbentGenerationHash,
            maximum: Authority.Execution,
            effective: Authority.Observe,
            kill: KillState.Active,
            reason: strategyProtocolCutoverRestrictionReason,
            version: pinnedIncumbentAuthorityVersion + 1,
          })

          // Subsequent replay remains a strict no-op (including updatedAt).
          yield* sql.withTransaction(v60ProtocolObserveSettlement)
          expect(yield* readAuthorityState(sql)).toEqual(afterRace)
        }),
      4,
    )
  }, 30_000)

  test('rolls back stale reconciliation releasing locks, retries after refresh, and rechecks blockers', async () => {
    await withClonedDb(
      (databaseUrl) =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const writerFence = yield* WriterFence
          const seeded = yield* seedSettledIncumbent(sql, 'stale-acct', { reconciliationAgeSeconds: 61 })

          const config = { postgres: { url: Redacted.make(databaseUrl), tls: false, caPath: '/unused' } }
          let attempts = 0
          const firstRolledBack = yield* Deferred.make<void>()
          const loader = migrationLoader.pipe(
            Effect.map((rows) =>
              rows.map(([id, name, load]) =>
                id === 299
                  ? ([
                      id,
                      name,
                      load.pipe(
                        Effect.map((migration) =>
                          Effect.suspend(() => {
                            attempts += 1
                            return (migration as Effect.Effect<void, unknown, SqlClient.SqlClient>).pipe(
                              Effect.tapError(() =>
                                attempts === 1 ? Deferred.succeed(firstRolledBack, undefined) : Effect.void,
                              ),
                            )
                          }),
                        ),
                      ),
                    ] as const)
                  : ([id, name, load] as const),
              ),
            ),
          )

          const refreshFiber = yield* Effect.gen(function* () {
            yield* Deferred.await(firstRolledBack)
            // Locks must be released immediately on rollback so a real WriterFenceLive can write.
            yield* retryWriterAcquisition(
              writerFence,
              Effect.gen(function* () {
                const txSql = yield* SqlClient.SqlClient
                const freshReconId = h('stale-fresh-recon')
                yield* txSql`INSERT INTO reconciliations (
                  reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                  content_hash, status, discrepancies, reconciled_at
                ) VALUES (
                  ${freshReconId}, 'bayn.paper-reconciliation.v1', ${seeded.broker.accountId},
                  ${freshReconId}, ${freshReconId}, ${freshReconId}, 'EXACT', '[]'::jsonb,
                  clock_timestamp()
                )`
              }),
              {
                stage: 'test.stale-refresh',
                acquisitionDelaysMs: [25, 50, 100, 200, 400],
                mapFenceError: (error) => error,
              },
            )
          }).pipe(Effect.forkChild({ startImmediately: true }))

          yield* runStartupMigrations(config, {
            loader,
            operationTimeoutMs: 15_000,
            lockWaitChunkMs: 100,
            retryPolicy: { reconciliationRetryDelayMs: 500 },
          })
          yield* Fiber.join(refreshFiber)
          expect(attempts).toBe(2)
          expect(yield* readAuthorityState(sql)).toMatchObject({
            generationHash: seeded.incumbentGenerationHash,
            maximum: Authority.Execution,
            effective: Authority.Observe,
            kill: KillState.Active,
            reason: strategyProtocolCutoverRestrictionReason,
            version: pinnedIncumbentAuthorityVersion + 1,
          })

          // Verify classifyMigrationFailure recognizes 55P03 as retryable transaction-conflict.
          expect(
            classifyMigrationFailure(
              databaseError({
                failure: 'migration',
                operation: 'migrate',
                message: 'lock timeout',
                cause: new MigrationError({
                  kind: 'Failed',
                  message: 'Migration "299_v60_protocol_observe_settlement" failed',
                  cause: new SqlError({
                    reason: new LockTimeoutError({ cause: { code: '55P03' }, message: 'lock timeout' }),
                  }),
                }),
              }),
            ),
          ).toMatchObject({ kind: 'transaction-conflict', reason: 'LockTimeoutError', sqlState: '55P03' })
        }),
      4,
    )
  }, 30_000)

  test('rechecks blockers after stale reconciliation rollback and fails closed when an active cycle opens', async () => {
    await withClonedDb(
      (databaseUrl) =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const writerFence = yield* WriterFence
          const seeded = yield* seedSettledIncumbent(sql, 'stale-blocker-acct', { reconciliationAgeSeconds: 61 })
          const config = { postgres: { url: Redacted.make(databaseUrl), tls: false, caPath: '/unused' } }

          let attempts = 0
          const firstRolledBack = yield* Deferred.make<void>()
          const loader = migrationLoader.pipe(
            Effect.map((rows) =>
              rows.map(([id, name, load]) =>
                id === 299
                  ? ([
                      id,
                      name,
                      load.pipe(
                        Effect.map((migration) =>
                          Effect.suspend(() => {
                            attempts += 1
                            return (migration as Effect.Effect<void, unknown, SqlClient.SqlClient>).pipe(
                              Effect.tapError(() =>
                                attempts === 1 ? Deferred.succeed(firstRolledBack, undefined) : Effect.void,
                              ),
                            )
                          }),
                        ),
                      ),
                    ] as const)
                  : ([id, name, load] as const),
              ),
            ),
          )

          const blockerFiber = yield* Effect.gen(function* () {
            yield* Deferred.await(firstRolledBack)
            yield* retryWriterAcquisition(
              writerFence,
              Effect.gen(function* () {
                const txSql = yield* SqlClient.SqlClient
                const freshReconId = h('stale-blocker-fresh-recon')
                yield* txSql`INSERT INTO reconciliations (
                  reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                  content_hash, status, discrepancies, reconciled_at
                ) VALUES (
                  ${freshReconId}, 'bayn.paper-reconciliation.v1', ${seeded.broker.accountId},
                  ${freshReconId}, ${freshReconId}, ${freshReconId}, 'EXACT', '[]'::jsonb,
                  clock_timestamp()
                )`
                yield* insertPendingOrActiveCycle(seeded.broker.accountId, 'stale-blocker', 'ACTIVE')
              }),
              {
                stage: 'test.stale-blocker',
                acquisitionDelaysMs: [25, 50, 100, 200, 400],
                mapFenceError: (error) => error,
              },
            )
          }).pipe(Effect.forkChild({ startImmediately: true }))

          const result = yield* runStartupMigrations(config, {
            loader,
            operationTimeoutMs: 15_000,
            lockWaitChunkMs: 100,
            retryPolicy: { reconciliationRetryDelayMs: 500 },
          }).pipe(Effect.result)
          yield* Fiber.join(blockerFiber)

          expect(Result.isFailure(result)).toBe(true)
          expect(attempts).toBe(2)
          expect((yield* readAuthorityState(sql)).effective).toBe(Authority.Execution)
        }),
      4,
    )
  }, 30_000)

  test.each([
    {
      name: 'nonterminal intent (PLANNED)',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) => {
        const at = new Date(Date.now() - 5_000).toISOString()
        return sql`INSERT INTO intents (
          intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
          quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
          cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash
        ) VALUES (
          ${h('blk-planned')}, 'bayn.execution-intent.v5', ${s.broker.accountId}, 'cli-planned', 'AAPL',
          'BUY', 'LIMIT', 'DAY', 1000000000, 100000000, 100000000, 'PLANNED',
          ${at}::timestamptz, ${at}::timestamptz,
          ${s.cycleId}, 'jev', ${h('blk-planned-dec')}, ${s.riskPolicyHash}, ${s.incumbentGenerationHash}
        )`
      },
    },
    {
      name: 'PENDING autonomous cycle',
      inject: (_sql: PgClient.PgClient, s: SeededIncumbent) =>
        insertPendingOrActiveCycle(s.broker.accountId, 'blk-pending', 'PENDING'),
    },
    {
      name: 'ACTIVE autonomous cycle',
      inject: (_sql: PgClient.PgClient, s: SeededIncumbent) =>
        insertPendingOrActiveCycle(s.broker.accountId, 'blk-active', 'ACTIVE'),
    },
    {
      name: 'non-flat accounting quantity per symbol',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const ev = h('blk-qty-ev')
            const ts = Result.getOrThrow(sourceTimestamp(new Date(Date.now() - 5000).toISOString()))
            yield* sql`INSERT INTO broker_events (event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at)
              VALUES (${ev},'bayn.paper-broker-event.v1',${ev},'FILL','ALPACA',${s.broker.accountId},'fill:blkqty',99,clock_timestamp()-interval '5 seconds',clock_timestamp()-interval '5 seconds')`
            yield* sql`INSERT INTO fills (event_id,account_id,schema_version,fill_id,broker_order_id,client_order_id,intent_id,symbol,side,quantity_atoms,price_atoms,fee_micros,source_timestamp)
              VALUES (${ev},${s.broker.accountId},'bayn.fill.v2','blkqty','broker-ord-qty','cli-qty',${s.intentId},'AAPL','BUY',1000000000,100000000000,0,${ts})`
            yield* sql`INSERT INTO accounting_transactions (transaction_id,schema_version,broker_event_id,intent_id,account_id,symbol,side,quantity_atoms,price_atoms,notional_micros,fee_micros,cost_basis_micros,realized_pnl_micros,quantity_delta_atoms,cost_basis_delta_micros,cash_delta_micros,ledger_plan_hash,content_hash,occurred_at)
              VALUES (${h('blk-qty-tx')},'bayn.accounting-transaction.v2',${ev},${s.intentId},${s.broker.accountId},'AAPL','BUY',1000000000,100000000000,100000000,0,100000000,0,1000000000,100000000,-100000000,${h('blk-qty-lp')},${h('blk-qty-tc')},clock_timestamp()-interval '5 seconds')`
            yield* sql`INSERT INTO accounting_receipts (receipt_id,schema_version,intent_id,broker_event_id,tigerbeetle_cluster_id,tigerbeetle_ledger,account_ids,transfer_ids,debit_micros,credit_micros,content_hash,recorded_at)
              VALUES (${h('blk-qty-rc')},'bayn.paper-accounting-receipt.v1',${s.intentId},${ev},1,7001,ARRAY[1,2]::numeric[],ARRAY[99]::numeric[],100000000,100000000,${h('blk-qty-rcc')},clock_timestamp()-interval '5 seconds')`
          }),
        ),
    },
    {
      name: 'zero quantity with non-zero cost basis per symbol',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const ev1 = h('blk-cost-ev1')
            const ev2 = h('blk-cost-ev2')
            const ts = Result.getOrThrow(sourceTimestamp(new Date(Date.now() - 5000).toISOString()))
            yield* sql`INSERT INTO broker_events (event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at) VALUES
              (${ev1},'bayn.paper-broker-event.v1',${ev1},'FILL','ALPACA',${s.broker.accountId},'fill:cost1',90,clock_timestamp()-interval '5 seconds',clock_timestamp()-interval '5 seconds'),
              (${ev2},'bayn.paper-broker-event.v1',${ev2},'FILL','ALPACA',${s.broker.accountId},'fill:cost2',91,clock_timestamp()-interval '5 seconds',clock_timestamp()-interval '5 seconds')`
            yield* sql`INSERT INTO fills (event_id,account_id,schema_version,fill_id,broker_order_id,client_order_id,intent_id,symbol,side,quantity_atoms,price_atoms,fee_micros,source_timestamp) VALUES
              (${ev1},${s.broker.accountId},'bayn.fill.v2','cost1','ord-c1','cli-c1',${s.intentId},'MSFT','BUY',1000000000,100000000000,0,${ts}),
              (${ev2},${s.broker.accountId},'bayn.fill.v2','cost2','ord-c2','cli-c2',${s.intentId},'MSFT','SELL',1000000000,100000000000,0,${ts})`
            yield* sql`INSERT INTO accounting_transactions (transaction_id,schema_version,broker_event_id,intent_id,account_id,symbol,side,quantity_atoms,price_atoms,notional_micros,fee_micros,cost_basis_micros,realized_pnl_micros,quantity_delta_atoms,cost_basis_delta_micros,cash_delta_micros,ledger_plan_hash,content_hash,occurred_at) VALUES
              (${h('blk-cost-tx1')},'bayn.accounting-transaction.v2',${ev1},${s.intentId},${s.broker.accountId},'MSFT','BUY',1000000000,100000000000,100000000,0,100000000,0,1000000000,100000000,-100000000,${h('blk-c-lp1')},${h('blk-c-tc1')},clock_timestamp()-interval '5 seconds'),
              (${h('blk-cost-tx2')},'bayn.accounting-transaction.v2',${ev2},${s.intentId},${s.broker.accountId},'MSFT','SELL',1000000000,100000000000,100000000,0,99000000,1000000,-1000000000,-99000000,100000000,${h('blk-c-lp2')},${h('blk-c-tc2')},clock_timestamp()-interval '5 seconds')`
            yield* sql`INSERT INTO accounting_receipts (receipt_id,schema_version,intent_id,broker_event_id,tigerbeetle_cluster_id,tigerbeetle_ledger,account_ids,transfer_ids,debit_micros,credit_micros,content_hash,recorded_at) VALUES
              (${h('blk-cost-rc1')},'bayn.paper-accounting-receipt.v1',${s.intentId},${ev1},1,7001,ARRAY[1,2]::numeric[],ARRAY[90]::numeric[],100000000,100000000,${h('blk-c-rcc1')},clock_timestamp()-interval '5 seconds'),
              (${h('blk-cost-rc2')},'bayn.paper-accounting-receipt.v1',${s.intentId},${ev2},1,7001,ARRAY[1,2]::numeric[],ARRAY[91]::numeric[],100000000,100000000,${h('blk-c-rcc2')},clock_timestamp()-interval '5 seconds')`
          }),
        ),
    },
    {
      name: 'posted broker_inventory_debits leaving non-zero net inventory',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) => {
        const activityId = 'blk-coin-debit'
        return sql`INSERT INTO broker_fee_accounting (
          account_id, activity_id, fee_date, net_amount_micros, coin_cost_basis_micros,
          data, read_evidence, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger,
          first_observed_at, posted_at
        ) VALUES (
          ${s.broker.accountId}, ${activityId}, ${s.sessionDate}::date, 0, 50000,
          ${sql.json({
            accountId: s.broker.accountId,
            activityId,
            date: s.sessionDate,
            netAmountMicros: '0',
            coinDebit: { symbol: 'BTC/USD', quantityAtoms: '1000' },
          })},
          ${sql.json({ observedAt: new Date(Date.now() - 8000).toISOString() })},
          ${h('blk-cd-ch')}, ${h('blk-cd-lp')}, 1, 7001,
          clock_timestamp() - interval '8 seconds', clock_timestamp() - interval '7 seconds'
        )`
      },
    },
    {
      name: 'non-flat latest position snapshot',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql`INSERT INTO position_snapshots (snapshot_id,schema_version,account_id,source_hash,content_hash,position_count,observed_at,ingestion_order_trusted)
          VALUES (${h('blk-pos-nz')},'bayn.paper-position-snapshot.v1',${s.broker.accountId},${h('blk-pos-nz')},${h('blk-pos-nz')},1,clock_timestamp()-interval '2 seconds',true)`,
    },
    {
      name: 'untrusted latest position snapshot',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql`INSERT INTO position_snapshots (snapshot_id,schema_version,account_id,source_hash,content_hash,position_count,observed_at,ingestion_order_trusted)
          VALUES (${h('blk-pos-untrusted')},'bayn.paper-position-snapshot.v1',${s.broker.accountId},${h('blk-pos-untrusted')},${h('blk-pos-untrusted')},0,clock_timestamp()-interval '2 seconds',false)`,
    },
    {
      name: 'unreceipted accounting transaction',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const ev = h('blk-unrc-ev')
            const ts = Result.getOrThrow(sourceTimestamp(new Date(Date.now() - 5000).toISOString()))
            yield* sql`INSERT INTO broker_events (event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at)
              VALUES (${ev},'bayn.paper-broker-event.v1',${ev},'FILL','ALPACA',${s.broker.accountId},'fill:unrc',98,clock_timestamp()-interval '5 seconds',clock_timestamp()-interval '5 seconds')`
            yield* sql`INSERT INTO fills (event_id,account_id,schema_version,fill_id,broker_order_id,client_order_id,intent_id,symbol,side,quantity_atoms,price_atoms,fee_micros,source_timestamp)
              VALUES (${ev},${s.broker.accountId},'bayn.fill.v2','unrc','ord-u','cli-u',${s.intentId},'AAPL','BUY',1000000000,100000000000,0,${ts})`
            yield* sql`INSERT INTO accounting_transactions (transaction_id,schema_version,broker_event_id,intent_id,account_id,symbol,side,quantity_atoms,price_atoms,notional_micros,fee_micros,cost_basis_micros,realized_pnl_micros,quantity_delta_atoms,cost_basis_delta_micros,cash_delta_micros,ledger_plan_hash,content_hash,occurred_at)
              VALUES (${h('blk-unrc-tx')},'bayn.accounting-transaction.v2',${ev},${s.intentId},${s.broker.accountId},'AAPL','BUY',1000000000,100000000000,100000000,0,100000000,0,1000000000,100000000,-100000000,${h('blk-unrc-lp')},${h('blk-unrc-tc')},clock_timestamp()-interval '5 seconds')`
          }),
        ),
    },
    {
      name: 'unaccounted fill',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const ev = h('blk-fill-ev')
            const ts = Result.getOrThrow(sourceTimestamp(new Date(Date.now() - 5000).toISOString()))
            yield* sql`INSERT INTO broker_events (event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at)
              VALUES (${ev},'bayn.paper-broker-event.v1',${ev},'FILL','ALPACA',${s.broker.accountId},'fill:unacc',97,clock_timestamp()-interval '5 seconds',clock_timestamp()-interval '5 seconds')`
            yield* sql`INSERT INTO fills (event_id,account_id,schema_version,fill_id,broker_order_id,client_order_id,intent_id,symbol,side,quantity_atoms,price_atoms,fee_micros,source_timestamp)
              VALUES (${ev},${s.broker.accountId},'bayn.fill.v2','unacc','ord-f','cli-f',${s.intentId},'AAPL','BUY',1000000000,100000000000,0,${ts})`
          }),
        ),
    },
    {
      name: 'unposted broker fee accounting',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) => {
        const activityId = 'blk-unposted-fee'
        return sql`INSERT INTO broker_fee_accounting (
          account_id, activity_id, fee_date, net_amount_micros, data, read_evidence,
          content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at
        ) VALUES (
          ${s.broker.accountId}, ${activityId}, ${s.sessionDate}::date, -5000,
          ${sql.json({ accountId: s.broker.accountId, activityId, date: s.sessionDate, netAmountMicros: '-5000' })},
          ${sql.json({ observedAt: new Date(Date.now() - 5000).toISOString() })},
          ${h('blk-uf-ch')}, ${h('blk-uf-lp')}, 1, 7001, clock_timestamp() - interval '5 seconds', NULL
        )`
      },
    },
    {
      name: 'broker fee observed after latest reconciliation',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) => {
        const activityId = 'blk-late-fee'
        return sql`INSERT INTO broker_fee_accounting (
          account_id, activity_id, fee_date, net_amount_micros, data, read_evidence,
          content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at
        ) VALUES (
          ${s.broker.accountId}, ${activityId}, ${s.sessionDate}::date, -5000,
          ${sql.json({ accountId: s.broker.accountId, activityId, date: s.sessionDate, netAmountMicros: '-5000' })},
          ${sql.json({ observedAt: new Date(Date.now() + 1000).toISOString() })},
          ${h('blk-lf-ch')}, ${h('blk-lf-lp')}, 1, 7001, clock_timestamp(), clock_timestamp()
        )`
      },
    },
    ...(['NEW', 'PENDING', 'PARTIALLY_FILLED'] as const).map((status) => ({
      name: `unsettled working order (${status})`,
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const ev = h(`blk-ord-${status}`)
            const updatedAt = new Date(Date.now() - 5000).toISOString()
            const brokerTs = Result.getOrThrow(sourceTimestamp(updatedAt))
            const brokerOrdId = `ord-blk-${status}`
            yield* sql`INSERT INTO broker_events (event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at)
              VALUES (${ev},'bayn.paper-broker-event.v1',${ev},'ORDER','ALPACA',${s.broker.accountId},${`order:${brokerOrdId}:${brokerTs}`},80,${updatedAt}::timestamptz,${updatedAt}::timestamptz)`
            yield* sql`INSERT INTO orders (event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,parent_broker_order_id,broker_updated_at)
              VALUES (${ev},${s.broker.accountId},'bayn.order.v3',${brokerOrdId},${`cli-blk-${status}`},${s.intentId},'NVDA','BUY','LIMIT','DAY',1000000000,${status === 'PARTIALLY_FILLED' ? 500000000 : 0},100000000,NULL,${status},NULL,${brokerTs})`
          }),
        ),
    })),
    {
      name: 'unknown order (intent_id IS NULL)',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const ev = h('blk-ord-null-intent')
            const updatedAt = new Date(Date.now() - 5000).toISOString()
            const brokerTs = Result.getOrThrow(sourceTimestamp(updatedAt))
            yield* sql`INSERT INTO broker_events (event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at)
              VALUES (${ev},'bayn.paper-broker-event.v1',${ev},'ORDER','ALPACA',${s.broker.accountId},${`order:ord-blk-null:${brokerTs}`},81,${updatedAt}::timestamptz,${updatedAt}::timestamptz)`
            yield* sql`INSERT INTO orders (event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,parent_broker_order_id,broker_updated_at)
              VALUES (${ev},${s.broker.accountId},'bayn.order.v3','ord-blk-null','cli-blk-null',NULL,'NVDA','BUY','LIMIT','DAY',1000000000,1000000000,100000000,NULL,'FILLED',NULL,${brokerTs})`
          }),
        ),
    },
    {
      name: 'unsettled native protection cancel command',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
          VALUES (${s.intentId}, ${s.broker.accountId}, 'ord-unreceipted-stop', clock_timestamp() - interval '5 seconds', false)`,
    },
    ...(
      [
        { label: 'SUBMIT_STARTED', op: 'SUBMIT', seqs: ['SUBMIT_STARTED'] },
        { label: 'SUBMIT_UNKNOWN', op: 'SUBMIT', seqs: ['SUBMIT_STARTED', 'SUBMIT_UNKNOWN'] },
        { label: 'RECOVERY_NOT_FOUND', op: 'SUBMIT', seqs: ['SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'RECOVERY_NOT_FOUND'] },
        { label: 'RECOVERY_UNKNOWN', op: 'SUBMIT', seqs: ['SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'RECOVERY_UNKNOWN'] },
        { label: 'CANCEL_STARTED', op: 'CANCEL', seqs: ['CANCEL_STARTED'] },
        { label: 'CANCEL_ACCEPTED', op: 'CANCEL', seqs: ['CANCEL_STARTED', 'CANCEL_ACCEPTED'] },
        { label: 'CANCEL_UNKNOWN', op: 'CANCEL', seqs: ['CANCEL_STARTED', 'CANCEL_UNKNOWN'] },
      ] as const
    ).map(({ label, op, seqs }) => ({
      name: `unresolved mutation (${label}) on TERMINAL intent`,
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        Effect.gen(function* () {
          const targetIntentId = op === 'SUBMIT' ? yield* insertFreshTerminalIntent(sql, s, label) : s.intentId
          const mid = h(`blk-mut-${label}`)
          for (const [idx, eventType] of seqs.entries()) {
            const isCancel = op === 'CANCEL'
            const brokerOrderId = isCancel ? s.orderId : null
            const status = eventType === 'CANCEL_ACCEPTED' ? 204 : eventType === 'RECOVERY_NOT_FOUND' ? 404 : null
            const requestId = status === null ? null : `req-${label}-${idx}`
            const responseHash = status === null ? null : h(`blk-res-${label}-${idx}`)
            yield* sql`INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
              request_hash, consistency_delay_ms, broker_order_id, request_id, response_status, response_content_hash, occurred_at
            ) VALUES (
              ${h(`blk-mev-${label}-${idx}`)}, 'bayn.paper-mutation-event.v1', ${mid}, ${targetIntentId}, ${idx + 1},
              ${op}, ${eventType}, ${h(`blk-mreq-${label}`)}, 1000, ${brokerOrderId},
              ${requestId}, ${status}, ${responseHash}, clock_timestamp() - interval '6 seconds'
            )`
          }
        }),
    })),
    {
      name: 'DISCREPANCY latest reconciliation',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) => {
        const rid = h('blk-recon-disc')
        return sql`INSERT INTO reconciliations (reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
          VALUES (${rid},'bayn.paper-reconciliation.v1',${s.broker.accountId},${h('blk-e')},${h('blk-o')},${rid},'DISCREPANCY','[{"kind":"CASH"}]'::jsonb,clock_timestamp())`
      },
    },
    {
      name: 'future reconciliation',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) => {
        const rid = h('blk-recon-future')
        return sql`INSERT INTO reconciliations (reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
          VALUES (${rid},'bayn.paper-reconciliation.v1',${s.broker.accountId},${rid},${rid},${rid},'EXACT','[]'::jsonb,clock_timestamp()+interval '1 hour')`
      },
    },
    {
      name: 'reconciliation before latest mutation',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        Effect.gen(function* () {
          const targetIntentId = yield* insertFreshTerminalIntent(sql, s, 'late-mut')
          const mid = h('blk-late-mut')
          yield* sql`INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status, response_content_hash, occurred_at
          ) VALUES
            (${h('blk-lm-1')}, 'bayn.paper-mutation-event.v1', ${mid}, ${targetIntentId}, 1, 'SUBMIT', 'SUBMIT_STARTED',
              ${h('blk-lm-req')}, 1000, NULL, NULL, NULL, NULL, clock_timestamp() - interval '1 millisecond'),
            (${h('blk-lm-2')}, 'bayn.paper-mutation-event.v1', ${mid}, ${targetIntentId}, 2, 'SUBMIT', 'SUBMIT_ACCEPTED',
              ${h('blk-lm-req')}, 1000, ${s.orderId}, 'req-lm', 200, ${h('blk-lm-res')}, clock_timestamp() + interval '10 milliseconds')`
        }),
    },
    {
      name: 'unresolved unexpired jev_evaluation_requests',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) => {
        const reqId = h('blk-jev-req')
        const observedAt = new Date(Date.now() - 1000).toISOString()
        const expiresAt = new Date(Date.now() + 300_000).toISOString()
        return sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          VALUES (${reqId}, ${s.cycleId}, ${s.incumbentGenerationHash}, ${sql.json({
            schemaVersion: 'bayn.jev-evaluation-request.v3',
            requestId: reqId,
            cycleId: s.cycleId,
            authorityGenerationHash: s.incumbentGenerationHash,
            snapshotId: h('blk-jev-snap'),
            symbol: 'NVDA',
            requestHash: h('blk-jev-rh'),
            observedAt,
            expiresAt,
            request: {
              schemaVersion: 'bayn.entry-inference-input.v8',
              chartSource: { symbol: 'NVDA' },
              protocol: candidateJevProtocolV60OrderFlowDocument,
              numericalState: {
                schemaVersion: 'bayn.jev-entry-state.v24',
                webullContext: null,
                entryEconomics: { maximumEntryQuoteDriftBps: 10, maximumEntryLimitSlippageBps: 10 },
              },
            },
          })})`
      },
    },
    {
      name: 'unresolved unexpired jev_inference_work',
      inject: (sql: PgClient.PgClient, s: SeededIncumbent) =>
        Effect.gen(function* () {
          const obsHash = h('blk-work-obs')
          const batchId = h('blk-work-batch')
          const observedAt = new Date(Date.now() - 1000).toISOString()
          const expiresAt = new Date(Date.now() + 300_000).toISOString()
          yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
            VALUES (${obsHash}, ${s.cycleId}, ${observedAt}::timestamptz, ${sql.json({
              schemaVersion: 'bayn.intraday-candidate-observation.v2',
              cycleId: s.cycleId,
              observedAt,
            })})`
          yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
            VALUES (${batchId}, ${s.cycleId}, ${s.incumbentGenerationHash}, ${obsHash}, ${sql.json({
              schemaVersion: 'bayn.jev-batch-plan.v8',
              batchId,
              cycleId: s.cycleId,
              authorityGenerationHash: s.incumbentGenerationHash,
              observationHash: obsHash,
              snapshotId: h('blk-work-snap'),
              expiresAt,
            })})`
          yield* sql`INSERT INTO jev_inference_work (batch_id, dispatches)
            VALUES (${batchId}, ${sql.json([{ requestId: h('blk-work-r') }])})`
        }),
    },
  ])(
    'rejects settlement blocker: $name without mutating authority',
    async ({ inject }) => {
      await withClonedDb(() =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const seeded = yield* seedSettledIncumbent(sql, 'blocker-acct')
          yield* inject(sql, seeded)
          const before = yield* readAuthorityState(sql)
          const outcome = yield* sql.withTransaction(v60ProtocolObserveSettlement).pipe(Effect.result)
          expect(Result.isFailure(outcome)).toBe(true)
          if (Result.isFailure(outcome)) {
            const state = sqlStateOf(outcome.failure)
            expect(state.code).toBe('55000')
            expect(state.message).toBe(unsettledMessage)
            expect(state.detail).toBeUndefined()
          }
          expect(yield* readAuthorityState(sql)).toEqual(before)
        }),
      )
    },
    30_000,
  )

  test.each([
    {
      name: 'pre-order-flow v60 parameter hash',
      seed: {
        schemaVersion: candidateJevProtocolV60Document.schemaVersion,
        parameterHash: preOrderFlowV60ParamHash,
        protocolHash: preOrderFlowV60ProtocolHash,
      },
      mutate: undefined,
    },
    {
      name: 'v59 predecessor generation',
      seed: {
        schemaVersion: candidateJevProtocolV59Document.schemaVersion,
        parameterHash: v59ParamHash,
        protocolHash: v59ProtocolHash,
      },
      mutate: undefined,
    },
    {
      name: 'wrong strategy protocol hash',
      seed: { protocolHash: h('wrong-protocol-hash') },
      mutate: undefined,
    },
    {
      name: 'OPERATOR_HOLD restriction',
      seed: {},
      mutate: (sql: PgClient.PgClient) =>
        sql`UPDATE authority_state SET effective='OBSERVE', kill_state='ACTIVE', reason='OPERATOR_HOLD',
          version=version+1, updated_at=greatest(clock_timestamp(), updated_at + interval '1 millisecond') WHERE singleton`,
    },
    {
      name: 'reconciliation discrepancy restriction',
      seed: {},
      mutate: (sql: PgClient.PgClient) =>
        sql`UPDATE authority_state SET effective='OBSERVE', kill_state='ACTIVE',
          reason=${`reconciliation discrepancy ${'a'.repeat(64)}`},
          version=version+1, updated_at=greatest(clock_timestamp(), updated_at + interval '1 millisecond') WHERE singleton`,
    },
    {
      name: 'cycle failure restriction',
      seed: {},
      mutate: (sql: PgClient.PgClient) =>
        sql`UPDATE authority_state SET effective='OBSERVE', kill_state='ACTIVE',
          reason='execution cycle loop restricted effective authority: timeout',
          version=version+1, updated_at=greatest(clock_timestamp(), updated_at + interval '1 millisecond') WHERE singleton`,
    },
    {
      name: 'wrong incumbent generation hash at pinned version 2116',
      seed: { generationHash: h('unpinned-incumbent-generation-hash') },
      mutate: undefined,
    },
    {
      name: 'wrong incumbent authority version (2) with pinned generation hash',
      seed: { generationAuthorityVersion: 2 },
      mutate: undefined,
    },
    {
      name: 'wrong incumbent authority version (2115) with pinned generation hash',
      seed: { generationAuthorityVersion: 2115 },
      mutate: undefined,
    },
    {
      name: 'wrong incumbent authority version (2117) with pinned generation hash',
      seed: { generationAuthorityVersion: 2117 },
      mutate: undefined,
    },
    {
      name: 'mismatched authority_state version (2115) vs pinned generation version (2116)',
      seed: { generationAuthorityVersion: 2116, stateVersion: 2115 },
      mutate: undefined,
    },
    {
      name: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER on unpinned generation hash',
      seed: { generationHash: h('unpinned-blocked-generation-hash') },
      mutate: (sql: PgClient.PgClient) =>
        sql`UPDATE authority_state SET effective='OBSERVE', kill_state='ACTIVE',
          reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          version=version+1, updated_at=greatest(clock_timestamp(), updated_at + interval '1 millisecond') WHERE singleton`,
    },
    {
      name: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER on unpinned authority version',
      seed: { generationAuthorityVersion: 2 },
      mutate: (sql: PgClient.PgClient) =>
        sql`UPDATE authority_state SET effective='OBSERVE', kill_state='ACTIVE',
          reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          version=version+1, updated_at=greatest(clock_timestamp(), updated_at + interval '1 millisecond') WHERE singleton`,
    },
    {
      name: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER on wrong predecessor generation',
      seed: {
        schemaVersion: candidateJevProtocolV59Document.schemaVersion,
        parameterHash: v59ParamHash,
        protocolHash: v59ProtocolHash,
      },
      mutate: (sql: PgClient.PgClient) =>
        sql`UPDATE authority_state SET effective='OBSERVE', kill_state='ACTIVE',
          reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          version=version+1, updated_at=greatest(clock_timestamp(), updated_at + interval '1 millisecond') WHERE singleton`,
    },
  ])(
    'rejects invalid authority precondition: $name',
    async ({ seed, mutate }) => {
      await withClonedDb(() =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* seedSettledIncumbent(sql, 'auth-precond-acct', { ...seed, withFinancialChain: false })
          if (mutate !== undefined) yield* mutate(sql)
          const before = yield* readAuthorityState(sql)
          const outcome = yield* sql.withTransaction(v60ProtocolObserveSettlement).pipe(Effect.result)
          expect(Result.isFailure(outcome)).toBe(true)
          if (Result.isFailure(outcome)) {
            expect(sqlStateOf(outcome.failure)).toMatchObject({ code: '55000', message: badAuthorityMessage })
          }
          expect(yield* readAuthorityState(sql)).toEqual(before)
        }),
      )
    },
    30_000,
  )
})
