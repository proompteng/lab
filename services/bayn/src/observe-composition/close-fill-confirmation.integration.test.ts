import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import {
  AssetClass,
  OrderClass,
  OrderSide as AlpacaOrderSide,
  OrderStatus as AlpacaOrderStatus,
  OrderType as AlpacaOrderType,
  TimeInForce as AlpacaTimeInForce,
  type Order as AlpacaOrder,
} from '../broker/alpaca/model'
import { fillObservation, orderObservation } from '../broker/observations'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import type { RuntimeConfig } from '../config/model'
import { CycleState } from '../cycle/model'
import { CycleStore } from '../cycle/store/model'
import { CycleStoreLive } from '../cycle/store/postgres'
import { CandidateObservationStoreLive } from '../db/candidate-observation-postgres'
import { EntryInferenceJournalLive } from '../db/entry-inference-postgres'
import { ExecutionCycleClosureStoreLive } from '../db/execution-cycle-closure-postgres'
import { ExecutionStoreLive } from '../db/execution-store'
import { BrokerEventStore, FillAccountingStore } from '../db/execution-store/contract'
import { JevBatchStoreLive } from '../db/jev-batch-postgres'
import { JevEvaluationStoreLive } from '../db/jev-evaluation-postgres'
import {
  atObservation,
  fixture,
  nativeInput,
  replayAccountId,
  seedManagedPosition,
} from '../db/jev-native-postgres.test-support'
import { JevPositionStoreLive } from '../db/jev-position-postgres'
import { PostgresClientLive } from '../db/postgres-client'
import { postgresMigrations } from '../db/postgres-migrations'
import { buildReleaseEntry, withReleaseProviders } from '../db/protection-release-dispatch.test-support'
import { DecisionConstruction } from '../decision-construction'
import { BrokerAccess, noCapitalAuthority } from '../execution/authority'
import { Authority, KillState, OrderSide, OrderType, TimeInForce } from '../execution/contracts'
import { planExecutionIntent } from '../execution/intents/domain'
import { IntentStoreLive } from '../execution/intents/postgres'
import { MutationStoreLive } from '../execution/mutations/program'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFenceLive } from '../execution/writer-fence'
import { canonicalHashV1Result, sha256 } from '../hash'
import { makeStrategyProtocolHashResult } from '../contracts'
import { jevBehaviorHash, type JevProtocol } from '../jev/protocol'
import { Journal, type JournalService } from '../ledger'
import type { LedgerPlan } from '../ledger-plan'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'

setDefaultTimeout(30_000)

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const testUrl = baynTestPostgresUrl ?? 'postgresql://postgres@127.0.0.1:55432/bayn_test'
const brokerIdentity = Result.getOrThrow(
  makeBrokerIdentity({
    schemaVersion: 'bayn.broker-identity.v2',
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    accountId: replayAccountId,
  }),
)

const makeConfig = (url: string): RuntimeConfig => ({
  ...fixtureConfig,
  operationTimeoutMs: 5_000,
  execution: {
    brokerIdentity,
    brokerAccess: BrokerAccess.ReadOnly,
    capitalAuthority: noCapitalAuthority,
  },
  postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
})

interface PostedPlanRecord {
  readonly transferIds: readonly string[]
}

const makeJournalRecorder = () => {
  const postedPlans: PostedPlanRecord[] = []
  const service: JournalService = {
    post: (plan: LedgerPlan) =>
      Effect.sync(() => {
        postedPlans.push({
          transferIds: plan.transfers.map((transfer) => transfer.id.toString()),
        })
      }),
    verifyAccount: () => Effect.succeed(true),
    journalAndReconcile: () => Effect.die(new Error('unexpected simulation journal call')),
    check: Effect.void,
    checkRun: () => Effect.void,
  }
  return { postedPlans, service }
}

const makeRuntime = (url: string, journal: JournalService) => {
  const cfg = makeConfig(url)
  return ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
      EntryInferenceJournalLive,
      CycleStoreLive,
      CandidateObservationStoreLive,
      JevBatchStoreLive,
      JevPositionStoreLive,
      ExecutionCycleClosureStoreLive,
      IntentStoreLive,
      MutationStoreLive,
      ExecutionStoreLive(cfg),
    ).pipe(
      Layer.provideMerge(WriterFenceLive),
      Layer.provideMerge(JevEvaluationStoreLive),
      Layer.provideMerge(Layer.succeed(Journal, journal)),
      Layer.provideMerge(PostgresClientLive(cfg)),
      Layer.provideMerge(NodeServices.layer),
    ),
  )
}

const strategyFor = (protocol: JevProtocol) => ({
  name: 'jev' as const,
  behaviorHash: jevBehaviorHash,
  parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
  parameterSchemaVersion: protocol.schemaVersion,
})

const seedEntryAndCloseRecovery = Effect.gen(function* () {
  const { entryDocument } = yield* withReleaseProviders(atObservation(buildReleaseEntry))
  const entrySettledAt = new Date(Date.parse(entryDocument.createdAt) + 3 * 60_000 + 2_000).toISOString()
  const { portfolio } = yield* seedManagedPosition({
    nativeProtection: 'strategy',
    entryDocument,
    completeNativeEntry: true,
    settleEntry: true,
    observedAt: entrySettledAt,
  })
  const sql = yield* PgClient.PgClient
  const cycleStore = yield* CycleStore
  const brokerEvents = yield* BrokerEventStore
  const accounting = yield* FillAccountingStore

  const [entryCycle] = yield* sql<{ readonly cycle_id: string; readonly decision_hash: string }>`
    SELECT cycle_id, decision_hash FROM autonomous_cycles WHERE decision_hash IS NOT NULL LIMIT 1
  `
  const [entryIntentRow] = yield* sql<{
    readonly intent_id: string
    readonly account_id: string
    readonly strategy_name: string
    readonly policy_hash: string
    readonly authority_generation_hash: string
    readonly risk_decision_id: string
    readonly symbol: string
    readonly quantity_atoms: string
    readonly side: OrderSide
  }>`
    SELECT intent_id, account_id, strategy_name, policy_hash, authority_generation_hash,
           risk_decision_id, symbol, quantity_atoms::text, side
    FROM intents
    WHERE risk_decision_id IS NOT NULL
    LIMIT 1
  `
  if (entryCycle === undefined || entryIntentRow === undefined) {
    throw new Error('Expected seeded bound cycle and entry intent')
  }
  const [baseRisk] = yield* sql<{ readonly schema_version: string }>`
    SELECT schema_version FROM risk_decisions WHERE decision_id = ${entryIntentRow.risk_decision_id} LIMIT 1
  `
  if (baseRisk === undefined) throw new Error('Expected seeded risk decision')

  const baseMs = Date.parse(portfolio.brokerState.reconciliation.reconciledAt)
  const at = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString()
  const closeCreatedAt = at(10_000)
  const closeAcceptedAt = at(10_050)
  const closeObservedAt = at(10_200)
  const reconciledAt = at(10_500)
  const closeRecoveredAt = at(11_700)
  const completionObservedAt = at(11_750)
  const laterReconciledAt = at(27_000)
  const closeSide = entryIntentRow.side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy
  const entryFill = portfolio.entryFills[0]
  if (entryFill === undefined) throw new Error('Expected seeded entry fill')

  const closeIntent = yield* planExecutionIntent(
    {
      schemaVersion: 'bayn.intent-plan.v3',
      strategyName: 'jev',
      cycleId: entryCycle.cycle_id,
      decisionHash: sha256('close-strategy-decision-0301'),
      policyHash: entryIntentRow.policy_hash,
      accountId: entryIntentRow.account_id,
      symbol: entryIntentRow.symbol,
      quantityAtoms: entryIntentRow.quantity_atoms,
      timeInForce: TimeInForce.Day,
      side: closeSide,
      orderType: OrderType.Limit,
      limitPriceMicros: '101000000',
      notionalLimitMicros: String((BigInt(entryIntentRow.quantity_atoms) * 101_000_000n) / 1_000_000_000n),
      createdAt: closeCreatedAt,
    },
    {
      authority: {
        schemaVersion: 'bayn.paper-authority.v1',
        generationHash: entryIntentRow.authority_generation_hash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 2,
        updatedAt: at(0),
      },
    },
  )
  const closeRiskDecisionId = sha256('close-risk-decision-0301')
  const closeBody = Result.getOrThrow(orderRequestBody(closeIntent))
  const closeReqHash = Result.getOrThrow(canonicalHashV1Result(closeBody))

  // Ensure close intent's risk approval, IO start, and SUBMIT_ACCEPTED all commit before reconciledAt.
  yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${closeCreatedAt} WHERE account_id = ${replayAccountId}`
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO intents (
          intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
          created_at, updated_at, cycle_id, strategy_name, decision_hash, policy_hash,
          authority_generation_hash
        ) VALUES (
          ${closeIntent.intentId}, 'bayn.execution-intent.v5', ${closeIntent.accountId},
          ${closeIntent.clientOrderId}, ${closeIntent.symbol}, ${closeIntent.side},
          ${closeIntent.orderType}, ${closeIntent.timeInForce}, ${closeIntent.quantityAtoms},
          ${closeIntent.notionalLimitMicros}, ${closeIntent.limitPriceMicros}, 'PLANNED',
          ${closeCreatedAt}, ${closeCreatedAt}, ${entryCycle.cycle_id}, 'jev',
          ${closeIntent.decisionHash}, ${closeIntent.policyHash}, ${closeIntent.authorityGenerationHash}
        )
      `
      yield* sql`
        INSERT INTO risk_decisions (
          decision_id, schema_version, input_hash, intent_id, policy_hash,
          outcome, reason_codes, decided_at, expires_at
        ) VALUES (
          ${closeRiskDecisionId}, ${baseRisk.schema_version}, ${sha256('close-risk-input-0301')},
          ${closeIntent.intentId}, ${closeIntent.policyHash}, 'APPROVED', ARRAY[]::text[],
          ${closeCreatedAt}, ${at(60_000)}
        )
      `
      yield* sql`
        UPDATE intents
        SET state = 'APPROVED', risk_decision_id = ${closeRiskDecisionId},
            state_version = state_version + 1, updated_at = ${at(10_010)}
        WHERE intent_id = ${closeIntent.intentId}
      `
    }),
  )
  yield* sql`
    UPDATE intents
    SET state = 'IO_STARTED', state_version = state_version + 1, updated_at = ${at(10_020)}
    WHERE intent_id = ${closeIntent.intentId}
  `
  yield* sql`
    INSERT INTO mutation_events (
      event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
      request_hash, request_body, consistency_delay_ms, occurred_at
    ) VALUES (
      ${sha256('close-submit-started-0301')}, 'bayn.paper-mutation-event.v1', ${sha256('close-mut-0301')},
      ${closeIntent.intentId}, 1, 'SUBMIT', 'SUBMIT_STARTED', ${closeReqHash}, ${sql.json(closeBody)}, 1000, ${at(10_020)}
    )
  `
  yield* sql`
    INSERT INTO mutation_events (
      event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
      request_hash, broker_order_id, request_id, response_status, response_content_hash, consistency_delay_ms, occurred_at
    ) VALUES (
      ${sha256('close-submit-accepted-0301')}, 'bayn.paper-mutation-event.v1', ${sha256('close-mut-0301')},
      ${closeIntent.intentId}, 2, 'SUBMIT', 'SUBMIT_ACCEPTED', ${closeReqHash}, 'close-broker-order-0301',
      'req-close-0301', 200, ${sha256('resp-close-0301')}, 1000, ${closeAcceptedAt}
    )
  `
  yield* sql`
    UPDATE intents
    SET state = 'ACKNOWLEDGED', state_version = state_version + 1, updated_at = ${closeAcceptedAt}
    WHERE intent_id = ${closeIntent.intentId}
  `

  // Ingest durable close order + fill and account it through FillAccountingStore (posting to Journal recorder).
  const closeAlpacaSide = closeSide === OrderSide.Buy ? AlpacaOrderSide.Buy : AlpacaOrderSide.Sell
  const closeAlpacaOrder: AlpacaOrder = {
    accountId: closeIntent.accountId,
    brokerOrderId: 'close-broker-order-0301',
    clientOrderId: closeIntent.clientOrderId,
    createdAt: closeCreatedAt,
    updatedAt: closeObservedAt,
    assetId: 'asset-close-0301',
    assetClass: AssetClass.UsEquity,
    symbol: closeIntent.symbol,
    quantityAtoms: closeIntent.quantityAtoms,
    filledQuantityAtoms: closeIntent.quantityAtoms,
    orderClass: OrderClass.Simple,
    orderType: AlpacaOrderType.Limit,
    side: closeAlpacaSide,
    timeInForce: AlpacaTimeInForce.Day,
    limitPriceMicros: closeIntent.limitPriceMicros,
    status: AlpacaOrderStatus.Filled,
    extendedHours: false,
    observedAt: closeObservedAt,
  }
  const closeEvidence = {
    requestId: 'req-close-obs-0301',
    status: 200,
    contentHash: sha256('close-obs-evidence-0301'),
    observedAt: closeObservedAt,
  }
  const closeOrderEvent = Result.getOrThrow(orderObservation(closeAlpacaOrder, closeEvidence, closeIntent.intentId))
  const closeFillEvent = Result.getOrThrow(
    fillObservation(
      {
        accountId: closeIntent.accountId,
        activityId: 'close-fill-0301',
        brokerOrderId: 'close-broker-order-0301',
        symbol: closeIntent.symbol,
        side: closeAlpacaSide,
        transactionTime: closeObservedAt.replace('Z', '000000Z'),
        quantityAtoms: closeIntent.quantityAtoms,
        priceAtoms: '101000000000',
      },
      closeAlpacaOrder,
      closeEvidence,
      { intentId: closeIntent.intentId, feeMicros: '0' },
    ),
  )
  yield* brokerEvents.ingest(closeOrderEvent)
  yield* brokerEvents.ingest(closeFillEvent)
  yield* accounting.accountMany([closeFillEvent])

  // Record exact flat reconciliation strictly after closeObservedAt and strictly before closeRecoveredAt.
  const r = portfolio.brokerState.reconciliation
  yield* sql`
    INSERT INTO reconciliations (
      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at
    ) VALUES (
      ${sha256('rec-close-0301')}, ${r.schemaVersion}, ${r.accountId}, ${r.expectedHash}, ${r.expectedHash},
      ${sha256('rec-content-close-0301')}, 'EXACT', '[]'::jsonb, ${reconciledAt}
    )
  `

  // Simulate RECOVER_SUBMIT committing RECOVERY_FOUND + TERMINAL / FILLED after reconciledAt.
  yield* sql`
    INSERT INTO mutation_events (
      event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
      request_hash, broker_order_id, request_id, response_status, response_content_hash, consistency_delay_ms, occurred_at
    ) VALUES (
      ${sha256('close-recovery-found-0301')}, 'bayn.paper-mutation-event.v1', ${sha256('close-mut-0301')},
      ${closeIntent.intentId}, 3, 'SUBMIT', 'RECOVERY_FOUND', ${closeReqHash}, 'close-broker-order-0301',
      'req-close-recover-0301', 200, ${sha256('resp-close-recover-0301')}, 1000, ${closeRecoveredAt}
    )
  `
  yield* sql`
    UPDATE intents
    SET state = 'TERMINAL', terminal_outcome = 'FILLED', state_version = state_version + 1, updated_at = ${closeRecoveredAt}
    WHERE intent_id = ${closeIntent.intentId}
  `
  yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${closeRecoveredAt} WHERE account_id = ${replayAccountId}`

  return {
    cycleId: entryCycle.cycle_id,
    decisionHash: entryCycle.decision_hash,
    closeIntentId: closeIntent.intentId,
    closeReqHash,
    closeFillEvent,
    reconciliationSchemaVersion: r.schemaVersion,
    exactHash: r.expectedHash,
    reconciledAt,
    closeRecoveredAt,
    completionObservedAt,
    laterReconciledAt,
    entryFillId: entryFill.fillId,
    cycleStore,
    brokerEvents,
    accounting,
  }
})

describePostgres('PostgreSQL close full-fill recovery completion evidence (migration 0301)', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  let recorder: ReturnType<typeof makeJournalRecorder>

  beforeAll(async () => {
    recorder = makeJournalRecorder()
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const schema = makeRuntime(url, recorder.service)
      try {
        await schema.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* postgresMigrations
            yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
              VALUES (${replayAccountId}, ${'e'.repeat(64)}, ${fixture.draft.window.executionOpenAt})`
            const initial = new Date(Date.parse(fixture.observation.payload.observedAt) - 1).toISOString()
            const previous = '7'.repeat(64)
            yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
              VALUES (${previous}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${initial})`
            const r = fixture.portfolio.brokerState.reconciliation
            yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
              VALUES (${r.reconciliationId}, ${r.schemaVersion}, ${r.accountId}, ${r.expectedHash}, ${r.observedHash}, ${r.contentHash}, ${r.status}, '[]'::jsonb, ${r.reconciledAt})`
            const generation = nativeInput.authorityGenerationHash
            const at = fixture.observation.payload.observedAt
            const strategy = strategyFor(fixture.protocol)
            const protocolHash = Result.getOrThrow(makeStrategyProtocolHashResult(strategy))
            const riskPolicy = Result.getOrThrow(makeExecutionRiskPolicy(replayAccountId, fixture.protocol.universe))
            const riskPolicyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))
            yield* sql`INSERT INTO authority_generations (
              generation_hash, schema_version, activation_schema_version, previous_generation_hash,
              maximum, authority_version, activation_source_revision, activation_image_repository,
              activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
              strategy_parameter_schema_version, strategy_protocol_hash, account_id,
              broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
              risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
              research_plan_hash, activated_at
            ) VALUES (
              ${generation}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
              ${previous}, 'PAPER', 2, ${'3'.repeat(40)}, 'registry.example.test/lab/bayn',
              ${'sha256:' + '4'.repeat(64)}, 'jev', ${strategy.behaviorHash}, ${strategy.parameterHash},
              ${strategy.parameterSchemaVersion}, ${protocolHash}, ${replayAccountId},
              'bayn.broker-identity.v2', ${'8'.repeat(64)}, 'alpaca', 'sandbox', ${riskPolicyHash},
              ${'9'.repeat(64)}, ${r.reconciliationId}, ${r.contentHash}, ${'a'.repeat(64)}, ${at}
            )`
            yield* sql`INSERT INTO authority_state (schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at)
              VALUES ('bayn.paper-authority.v1', ${previous}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${initial})`
            yield* sql`UPDATE authority_state SET generation_hash = ${generation}, maximum = 'PAPER', effective = 'PAPER',
              version = 2, updated_at = ${at} WHERE singleton`
          }),
        )
      } finally {
        await schema.dispose()
      }
    })
  })

  beforeEach(async () => {
    recorder = makeJournalRecorder()
    database = await template.clone()
    runtime = makeRuntime(database.url, recorder.service)
  })

  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })

  afterAll(async () => {
    await template?.dispose()
  })

  test('completes cycle after RECOVER_SUBMIT on existing exact flat cut, preserves idempotent transfer IDs on replay, and survives crash/restart', async () => {
    const setup = await runtime.runPromise(seedEntryAndCloseRecovery)
    const initialPosts = recorder.postedPlans.length
    expect(initialPosts).toBe(1)

    const receiptsBefore = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const [match] = yield* sql<{ readonly matches: boolean }>`
          SELECT paper_cycle_completion_evidence_matches(
            ${setup.cycleId},
            ${setup.decisionHash},
            ${setup.completionObservedAt}::timestamptz
          ) AS matches
        `
        expect(match?.matches).toBe(true)
        return yield* sql<{ readonly fill_id: string | null; readonly transfer_ids: readonly string[] }>`
          SELECT b.source_event_id AS fill_id, r.transfer_ids::text[] AS transfer_ids
          FROM accounting_receipts r
          JOIN broker_events b ON b.event_id = r.broker_event_id
          ORDER BY b.source_event_id
        `
      }),
    )
    expect(receiptsBefore.map((r) => r.fill_id)).toContain('close-fill-0301')

    const finished = await runtime.runPromise(
      setup.cycleStore.finish(setup.cycleId, CycleState.Completed, setup.completionObservedAt),
    )
    expect(finished.changed).toBe(true)
    expect(finished.cycle.state).toBe(CycleState.Completed)

    // Duplicate fill ingestion + accountMany + finish replay preserve exact deterministic transfer IDs and zero duplicate receipts.
    const replayed = await runtime.runPromise(
      Effect.gen(function* () {
        yield* setup.brokerEvents.ingest(setup.closeFillEvent)
        yield* setup.accounting.accountMany([setup.closeFillEvent])
        const repeatFinish = yield* setup.cycleStore.finish(
          setup.cycleId,
          CycleState.Completed,
          setup.completionObservedAt,
        )
        const sql = yield* PgClient.PgClient
        const receiptsAfter = yield* sql<{ readonly fill_id: string | null; readonly transfer_ids: readonly string[] }>`
          SELECT b.source_event_id AS fill_id, r.transfer_ids::text[] AS transfer_ids
          FROM accounting_receipts r
          JOIN broker_events b ON b.event_id = r.broker_event_id
          ORDER BY b.source_event_id
        `
        return { repeatFinish, receiptsAfter }
      }),
    )
    expect(recorder.postedPlans.length).toBe(2)
    expect(recorder.postedPlans[1]?.transferIds).toEqual(recorder.postedPlans[0]?.transferIds)
    expect(replayed.receiptsAfter).toEqual(receiptsBefore)
    expect(replayed.repeatFinish.changed).toBe(false)
    expect(replayed.repeatFinish.cycle.state).toBe(CycleState.Completed)

    // Restart a fresh ManagedRuntime and verify Stage 5b still holds deterministically after crash/restart.
    const restarted = makeRuntime(database.url, recorder.service)
    try {
      const checkAfterRestart = await restarted.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const [match] = yield* sql<{ readonly matches: boolean }>`
            SELECT paper_cycle_completion_evidence_matches(
              ${setup.cycleId},
              ${setup.decisionHash},
              ${setup.completionObservedAt}::timestamptz
            ) AS matches
          `
          return match?.matches
        }),
      )
      expect(checkAfterRestart).toBe(true)
    } finally {
      await restarted.dispose()
    }
  })

  test('Stage 5b fails closed across every invalid mutation, order, reconciliation, and protection scenario', async () => {
    const setup = await runtime.runPromise(seedEntryAndCloseRecovery)
    const cases = [
      'partial-fill',
      'canceled-outcome',
      'missing-submit-accepted',
      'cancel-after-reconciled',
      'mismatched-intent-updated-at',
      'later-discrepancy-reconciliation',
      'newer-broker-event',
      'unknown-order',
      'unresolved-mutation',
      'bracket-entry-recovered-after-reconciled',
    ] as const

    for (const scenario of cases) {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const check = (observedAt = setup.completionObservedAt) =>
                  sql<{ readonly matches: boolean }>`
                    SELECT paper_cycle_completion_evidence_matches(
                      ${setup.cycleId},
                      ${setup.decisionHash},
                      ${observedAt}::timestamptz
                    ) AS matches
                  `.pipe(Effect.map(([row]) => row?.matches))

                expect(yield* check(), `${scenario} baseline`).toBe(true)

                // Shadow append-only tables with trigger-free pg_temp copies inside this rolled-back
                // transaction so every single Stage 5b guard is tested against the migrated SQL function.
                yield* sql`CREATE TEMP TABLE orders (LIKE public.orders) ON COMMIT DROP`
                yield* sql`INSERT INTO pg_temp.orders SELECT * FROM public.orders`
                yield* sql`CREATE TEMP TABLE broker_events (LIKE public.broker_events) ON COMMIT DROP`
                yield* sql`INSERT INTO pg_temp.broker_events SELECT * FROM public.broker_events`
                yield* sql`CREATE TEMP TABLE mutation_events (LIKE public.mutation_events) ON COMMIT DROP`
                yield* sql`INSERT INTO pg_temp.mutation_events SELECT * FROM public.mutation_events`
                yield* sql`CREATE TEMP TABLE intents (LIKE public.intents) ON COMMIT DROP`
                yield* sql`INSERT INTO pg_temp.intents SELECT * FROM public.intents`
                yield* sql`CREATE TEMP TABLE reconciliations (LIKE public.reconciliations) ON COMMIT DROP`
                yield* sql`INSERT INTO pg_temp.reconciliations SELECT * FROM public.reconciliations`

                switch (scenario) {
                  case 'partial-fill':
                    yield* sql`UPDATE pg_temp.orders SET filled_quantity_atoms = 1000 WHERE intent_id = ${setup.closeIntentId}`
                    break
                  case 'canceled-outcome':
                    yield* sql`UPDATE pg_temp.intents SET terminal_outcome = 'CANCELED' WHERE intent_id = ${setup.closeIntentId}`
                    break
                  case 'missing-submit-accepted':
                    yield* sql`DELETE FROM pg_temp.mutation_events WHERE intent_id = ${setup.closeIntentId} AND event_type = 'SUBMIT_ACCEPTED'`
                    break
                  case 'cancel-after-reconciled':
                    yield* sql`
                      INSERT INTO pg_temp.mutation_events (
                        event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                        request_hash, broker_order_id, request_id, response_status, response_content_hash, consistency_delay_ms, occurred_at
                      ) VALUES (
                        ${sha256('close-cancel-after-rec')}, 'bayn.paper-mutation-event.v1', ${sha256('close-cancel-mut')},
                        ${setup.closeIntentId}, 4, 'CANCEL', 'CANCEL_ACCEPTED', ${setup.closeReqHash}, 'close-broker-order-0301',
                        'req-close-cancel', 200, ${sha256('resp-close-cancel')}, 1000, ${new Date(Date.parse(setup.closeRecoveredAt) + 10).toISOString()}
                      )
                    `
                    break
                  case 'mismatched-intent-updated-at':
                    yield* sql`
                      UPDATE pg_temp.intents SET updated_at = ${new Date(Date.parse(setup.closeRecoveredAt) + 5).toISOString()}
                      WHERE intent_id = ${setup.closeIntentId}
                    `
                    break
                  case 'later-discrepancy-reconciliation':
                    yield* sql`
                      INSERT INTO pg_temp.reconciliations (
                        reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                        content_hash, status, discrepancies, reconciled_at
                      ) VALUES (
                        ${sha256('rec-discrepancy-after')}, ${setup.reconciliationSchemaVersion}, ${replayAccountId},
                        ${setup.exactHash}, ${sha256('other-state')}, ${sha256('rec-disc-content')},
                        'DISCREPANCY', '["cash-mismatch"]'::jsonb, ${new Date(Date.parse(setup.reconciledAt) + 10).toISOString()}
                      )
                    `
                    break
                  case 'newer-broker-event':
                    yield* sql`
                      UPDATE pg_temp.broker_events SET observed_at = ${new Date(Date.parse(setup.reconciledAt) + 10).toISOString()}
                      WHERE event_id IN (SELECT event_id FROM pg_temp.orders WHERE intent_id = ${setup.closeIntentId})
                    `
                    break
                  case 'unknown-order':
                    yield* sql`UPDATE pg_temp.orders SET intent_id = NULL WHERE intent_id = ${setup.closeIntentId}`
                    break
                  case 'unresolved-mutation':
                    yield* sql`
                      INSERT INTO pg_temp.mutation_events (
                        event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                        request_hash, consistency_delay_ms, occurred_at
                      ) VALUES (
                        ${sha256('unresolved-unknown')}, 'bayn.paper-mutation-event.v1', ${sha256('unresolved-mut')},
                        ${setup.closeIntentId}, 4, 'SUBMIT', 'SUBMIT_UNKNOWN', ${setup.closeReqHash}, 1000,
                        ${setup.reconciledAt}
                      )
                    `
                    break
                  case 'bracket-entry-recovered-after-reconciled':
                    yield* sql`
                      UPDATE pg_temp.intents SET protection = ${sql.json({
                        _tag: 'Bracket',
                        stopPriceMicros: '95000000',
                        stopLimitPriceMicros: '94000000',
                        profitLimitPriceMicros: '110000000',
                      })}::jsonb
                      WHERE intent_id = ${setup.closeIntentId}
                    `
                    break
                }

                expect(yield* check(), `${scenario} must return false`).toBe(false)
                return yield* Effect.fail('rollback')
              }),
            )
            .pipe(Effect.catch((e) => (e === 'rollback' ? Effect.void : Effect.fail(e))))
        }),
      )
    }

    // Normal post-recovery reconciliation (Stage 5a) still passes when reconciled_at > closeRecoveredAt.
    const stage5a = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`
          INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at
          ) VALUES (
            ${sha256('rec-stage5a')}, ${setup.reconciliationSchemaVersion}, ${replayAccountId},
            ${setup.exactHash}, ${setup.exactHash}, ${sha256('rec-stage5a-content')},
            'EXACT', '[]'::jsonb, ${setup.laterReconciledAt}
          )
        `
        const [row] = yield* sql<{ readonly matches: boolean }>`
          SELECT paper_cycle_completion_evidence_matches(
            ${setup.cycleId},
            ${setup.decisionHash},
            ${setup.laterReconciledAt}::timestamptz
          ) AS matches
        `
        return row?.matches
      }),
    )
    expect(stage5a).toBe(true)
  })
})
