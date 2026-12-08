import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result, Schema } from 'effect'

import { orderRequestBody } from '../../broker/alpaca-mutations/decisions'
import { MutationOperation, type MutationEvidence } from '../../broker/alpaca-mutations/model'
import { OrderResponseSchema, type Order as BrokerOrder } from '../../broker/alpaca/model'
import { normalizeOrderResult } from '../../broker/alpaca/normalizers'
import type { ExecutionBuild } from '../../build'
import { PostgresClientLive } from '../../db/postgres-client'
import { postgresMigrations } from '../../db/postgres-migrations'
import { canonicalHashV1Result, sha256 } from '../../hash'
import { readSystemMutationEvidence } from '../../system-assessment/capture-queries'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../../testing/runtime-fixtures'
import { OrderSide, OrderType, TimeInForce } from '../contracts'
import { legacyAuthorityStateSchemaVersion } from '../legacy-wire'
import { WriterFenceLive } from '../writer-fence'
import { makeEventResult, mutationIdResult } from './decisions'
import { MutationEventType, MutationStore } from './model'
import { makeMutationEventPostgres } from './postgres/events'
import { NativeMutationStoreLive } from './program'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

const accountId = `replay-${'b'.repeat(64)}`
const parentGenerationHash = sha256('mutation-build-observe-generation')
const generationHash = sha256('mutation-build-paper-generation')
const policyHash = sha256('mutation-build-policy')
const cycleId = sha256('mutation-build-cycle')
const reconciliationId = sha256('mutation-build-reconciliation')
const assetId = '88888888-8888-4888-8888-888888888888'
const openAt = '2026-12-08T14:30:00.000Z'
const activatedAt = '2026-12-08T14:30:01.000Z'
const approvedAt = '2026-12-08T14:40:00.000Z'
const startedAt = '2026-12-08T14:40:01.000Z'
const acceptedAt = '2026-12-08T14:40:01.350Z'
const unknownAt = '2026-12-08T14:40:02.000Z'
const recoveredAt = '2026-12-08T14:40:05.000Z'
const expiresAt = '2026-12-08T14:41:00.000Z'

// Distinct activation build proves continuation writes record the executing pod build, not activation lineage.
const activationBuild: ExecutionBuild = {
  sourceRevision: '0'.repeat(40),
  imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
  imageDigest: `sha256:${'0'.repeat(64)}`,
}
const buildA: ExecutionBuild = {
  sourceRevision: 'a'.repeat(40),
  imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
  imageDigest: `sha256:${'1'.repeat(64)}`,
}
const buildB: ExecutionBuild = {
  sourceRevision: 'b'.repeat(40),
  imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
  imageDigest: `sha256:${'2'.repeat(64)}`,
}

const makeRuntime = (url: string, executionBuild: ExecutionBuild) =>
  ManagedRuntime.make(
    NativeMutationStoreLive(executionBuild).pipe(
      Layer.provideMerge(WriterFenceLive),
      Layer.provideMerge(
        PostgresClientLive({
          ...fixtureConfig,
          operationTimeoutMs: 10_000,
          postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
  )

const seedApprovedIntent = (label: string, clientSuffix: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const intentId = sha256(`mutation-build-intent:${label}`)
    const riskId = sha256(`mutation-build-risk:${label}`)
    const decisionHash = sha256(`mutation-build-decision:${label}`)
    const clientOrderId = `b1_${clientSuffix.padEnd(43, 'A').slice(0, 43)}`
    const requestBody = Result.getOrThrow(
      orderRequestBody({
        clientOrderId,
        symbol: 'QQQ',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '1000000000',
        notionalLimitMicros: '100000000',
        limitPriceMicros: '100000000',
      }),
    )
    const requestHash = Result.getOrThrow(canonicalHashV1Result(requestBody))
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO intents (
            intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at, cycle_id,
            strategy_name, decision_hash, policy_hash, authority_generation_hash
          ) VALUES (
            ${intentId}, 'bayn.execution-intent.v5', ${accountId}, ${clientOrderId}, 'QQQ', 'BUY', 'LIMIT', 'DAY',
            1000000000, 100000000, 100000000, 'PLANNED', ${activatedAt}, ${activatedAt}, ${cycleId},
            'jev', ${decisionHash}, ${policyHash}, ${generationHash}
          )`
        yield* sql`INSERT INTO risk_decisions (
            decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
          ) VALUES (
            ${riskId}, 'bayn.paper-risk-decision.v1', ${sha256(`risk-input:${label}`)}, ${intentId}, ${policyHash},
            'APPROVED', '{}', ${approvedAt}, ${expiresAt}
          )`
        yield* sql`UPDATE intents
          SET state = 'APPROVED', risk_decision_id = ${riskId}, state_version = state_version + 1, updated_at = ${approvedAt}
          WHERE intent_id = ${intentId}`
      }),
    )
    return { intentId, clientOrderId, requestHash }
  })

const acceptedOrder = (
  brokerOrderId: string,
  clientOrderId: string,
  observedAt = '2026-12-08T14:40:01.300Z',
): BrokerOrder =>
  Result.getOrThrow(
    normalizeOrderResult(
      Schema.decodeUnknownSync(OrderResponseSchema)({
        id: brokerOrderId,
        client_order_id: clientOrderId,
        created_at: '2026-12-08T14:40:01.180000000Z',
        updated_at: '2026-12-08T14:40:01.190000000Z',
        submitted_at: '2026-12-08T14:40:01.180000000Z',
        filled_at: null,
        expired_at: null,
        canceled_at: null,
        failed_at: null,
        replaced_at: null,
        replaced_by: null,
        replaces: null,
        asset_id: assetId,
        symbol: 'QQQ',
        asset_class: 'us_equity',
        notional: null,
        qty: '1',
        filled_qty: '0',
        filled_avg_price: null,
        order_class: 'simple',
        order_type: 'limit',
        type: 'limit',
        side: 'buy',
        time_in_force: 'day',
        limit_price: '100',
        stop_price: null,
        status: 'new',
        extended_hours: false,
        legs: null,
        trail_percent: null,
        trail_price: null,
        hwm: null,
      }),
      accountId,
      observedAt,
    ),
  )

const acceptEvidence = (label: string, observedAt = acceptedAt): MutationEvidence => ({
  requestId: `alpaca-req-${label}`,
  status: 200,
  contentHash: sha256(`alpaca-body-${label}`),
  observedAt,
  routing: {
    startedAt: '2026-12-08T14:40:01.050Z',
    requestDispatchedAt: '2026-12-08T14:40:01.100Z',
    completedAt: observedAt,
  },
})

describePostgres('PostgreSQL mutation_events physical execution build witness', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtimeA: ReturnType<typeof makeRuntime>
  let runtimeB: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const schema = makeRuntime(url, buildA)
      try {
        await schema.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* postgresMigrations
            const hash = sha256('mutation-build-fixture')
            yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
              VALUES (${accountId}, ${sha256('mutation-build-clock')}, ${startedAt})`
            yield* sql`INSERT INTO reconciliations (
                reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash,
                status, discrepancies, reconciled_at
              ) VALUES (
                ${reconciliationId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${hash}, ${hash}, ${hash},
                'EXACT', '[]'::jsonb, ${openAt}
              )`
            yield* sql`INSERT INTO authority_generations (
                generation_hash, schema_version, maximum, authority_version, activated_at
              ) VALUES (
                ${parentGenerationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${openAt}
              )`
            yield* sql`INSERT INTO authority_generations (
                generation_hash, schema_version, activation_schema_version, previous_generation_hash, maximum,
                authority_version, activation_source_revision, activation_image_repository, activation_image_digest,
                strategy_name, strategy_behavior_hash, strategy_parameter_hash, strategy_parameter_schema_version,
                strategy_protocol_hash, account_id, broker_identity_schema_version, broker_identity_hash,
                broker_provider, broker_environment, risk_policy_hash, proof_plan_hash, reconciliation_id,
                reconciliation_content_hash, research_plan_hash, activated_at
              ) VALUES (
                ${generationHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
                ${parentGenerationHash}, 'PAPER', 2, ${activationBuild.sourceRevision},
                ${activationBuild.imageRepository}, ${activationBuild.imageDigest}, 'jev', ${hash}, ${hash},
                'bayn.intraday-alpha-policy.v3', ${hash}, ${accountId}, 'bayn.broker-identity.v2', ${hash},
                'alpaca', 'sandbox', ${policyHash}, ${hash}, ${reconciliationId}, ${hash}, ${hash}, ${activatedAt}
              )`
            yield* sql`INSERT INTO authority_state (
                singleton, schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
              ) VALUES (
                true, ${legacyAuthorityStateSchemaVersion}, ${parentGenerationHash}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${openAt}
              )`
            yield* sql`UPDATE authority_state
              SET generation_hash = ${generationHash}, maximum = 'PAPER', effective = 'PAPER', version = 2,
                updated_at = ${activatedAt}
              WHERE singleton`
            yield* sql`INSERT INTO autonomous_cycles (
                cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
                strategy_protocol_hash, account_id, execution_policy_schema_version, execution_policy_hash,
                strategy_execution_model_hash, submission_window_ms, warmup_after_open_ms,
                submission_cutoff_before_close_ms, window_schema_version, execution_calendar_schema_version,
                execution_calendar_source, execution_calendar_hash, execution_session_date, submission_open_at,
                execution_open_at, execution_close_at, submission_cutoff_at, state, state_version, created_at, updated_at
              ) VALUES (
                ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev', ${hash}, ${hash},
                ${accountId}, 'bayn.autonomous-cycle-execution-policy.v3', ${hash}, ${hash}, 21600000, 600000,
                1200000, 'bayn.autonomous-cycle-window.v3', 'bayn.alpaca-market-calendar-observation.v2',
                'alpaca-v2-calendar', ${hash}, '2026-12-08', ${approvedAt}, ${openAt}, '2026-12-08T21:00:00.000Z',
                '2026-12-08T20:40:00.000Z', 'PENDING', 1, ${openAt}, ${openAt}
              )`
          }),
        )
      } finally {
        await schema.dispose()
      }
    })
  }, 60_000)

  beforeEach(async () => {
    database = await template.clone()
    runtimeA = makeRuntime(database.url, buildA)
    runtimeB = makeRuntime(database.url, buildB)
  })

  afterEach(async () => {
    try {
      await runtimeA?.dispose()
      await runtimeB?.dispose()
    } finally {
      await database?.dispose()
    }
  })

  afterAll(async () => template?.dispose())

  test('binds exact executing build on a native start/accept pair and rolls back atomically on write failure', async () => {
    const seeded = await runtimeA.runPromise(seedApprovedIntent('native-pair', 'native-pair'))
    const brokerOrderId = '11111111-1111-4111-8111-111111111111'
    const order = acceptedOrder(brokerOrderId, seeded.clientOrderId)
    const evidence = acceptEvidence('native-pair')

    const { started, accepted, rows, latest, captured } = await runtimeA.runPromise(
      Effect.gen(function* () {
        const store = yield* MutationStore
        const sql = yield* PgClient.PgClient
        const started = yield* store.beginSubmit(seeded.intentId, seeded.requestHash, 1_000, startedAt)
        const accepted = yield* store.submitAccepted(seeded.intentId, seeded.requestHash, order, evidence)
        const rows = yield* sql<{
          readonly event_id: string
          readonly sequence: number
          readonly event_type: string
          readonly execution_build: ExecutionBuild | null
        }>`SELECT event_id, sequence::integer, event_type, execution_build
          FROM mutation_events WHERE intent_id = ${seeded.intentId} ORDER BY sequence`
        const latest = yield* store.latest(seeded.intentId, MutationOperation.Submit)
        const captured = yield* readSystemMutationEvidence(accountId, generationHash, openAt)
        return { started, accepted, rows, latest, captured }
      }),
    )

    expect(started.started).toBe(true)
    expect(started.event.executionBuild).toEqual(buildA)
    expect(accepted.executionBuild).toEqual(buildA)
    expect(latest).toEqual(accepted)
    expect(rows).toEqual([
      { event_id: started.event.eventId, sequence: 1, event_type: 'SUBMIT_STARTED', execution_build: buildA },
      { event_id: accepted.eventId, sequence: 2, event_type: 'SUBMIT_ACCEPTED', execution_build: buildA },
    ])
    for (const event of [started.event, accepted]) {
      const { eventId, ...material } = event
      expect(eventId).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
    }
    expect(captured.map(({ event }) => event)).toEqual([started.event, accepted])

    // Replaying SUBMIT_ACCEPTED from a newer build B preserves original build A without writing a new row.
    const replayB = await runtimeB.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.submitAccepted(seeded.intentId, seeded.requestHash, order, evidence),
      ),
    )
    expect(replayB).toEqual(accepted)

    // Rollback atomicity: synthetic failure on intents update discards SUBMIT_ACCEPTED and its build witness.
    const rollbackSeed = await runtimeA.runPromise(seedApprovedIntent('rollback-pair', 'rollback-pair'))
    await runtimeA.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* MutationStore
        yield* store.beginSubmit(rollbackSeed.intentId, rollbackSeed.requestHash, 1_000, startedAt)
        yield* sql`CREATE FUNCTION reject_test_ack_transition() RETURNS trigger LANGUAGE plpgsql AS $body$
          BEGIN RAISE EXCEPTION 'synthetic ack transition failure'; END $body$`
        yield* sql`CREATE TRIGGER reject_test_ack_transition BEFORE UPDATE ON intents
          FOR EACH ROW WHEN (NEW.state = 'ACKNOWLEDGED') EXECUTE FUNCTION reject_test_ack_transition()`
        const failed = yield* store
          .submitAccepted(
            rollbackSeed.intentId,
            rollbackSeed.requestHash,
            acceptedOrder('22222222-2222-4222-8222-222222222222', rollbackSeed.clientOrderId),
            acceptEvidence('rollback-pair'),
          )
          .pipe(Effect.result)
        expect(Result.isFailure(failed)).toBe(true)
        expect(
          yield* sql`SELECT event_type, execution_build FROM mutation_events WHERE intent_id = ${rollbackSeed.intentId} ORDER BY sequence`,
        ).toEqual([{ event_type: 'SUBMIT_STARTED', execution_build: buildA }])
        expect(yield* sql`SELECT state FROM intents WHERE intent_id = ${rollbackSeed.intentId}`).toEqual([
          { state: 'IO_STARTED' },
        ])
        expect(
          yield* sql`SELECT count(*)::integer AS count FROM orders WHERE intent_id = ${rollbackSeed.intentId}`,
        ).toEqual([{ count: 0 }])
      }),
    )
  })

  test('distinguishes differing writer and late recovery builds from original submission start', async () => {
    const recoverySeed = await runtimeA.runPromise(seedApprovedIntent('late-recovery', 'late-recovery'))
    const started = await runtimeA.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(recoverySeed.intentId, recoverySeed.requestHash, 1_000, startedAt),
      ),
    )
    expect(started.event.executionBuild).toEqual(buildA)

    // Build B replaying start returns original Build A event unchanged.
    const startReplay = await runtimeB.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(recoverySeed.intentId, recoverySeed.requestHash, 1_000, startedAt),
      ),
    )
    expect(startReplay).toEqual({ event: started.event, started: false })

    // Build B records late recovery outcomes with Build B while SUBMIT_STARTED retains Build A.
    const { unknown, recovered, rows } = await runtimeB.runPromise(
      Effect.gen(function* () {
        const store = yield* MutationStore
        const sql = yield* PgClient.PgClient
        const unknown = yield* store.submitUnknown(recoverySeed.intentId, recoverySeed.requestHash, unknownAt)
        const recovered = yield* store.recoveryFound(
          recoverySeed.intentId,
          MutationOperation.Submit,
          recoverySeed.requestHash,
          '33333333-3333-4333-8333-333333333333',
          {
            requestId: 'alpaca-req-recovery',
            status: 200,
            contentHash: sha256('alpaca-recovery-body'),
            observedAt: recoveredAt,
          },
        )
        const rows = yield* sql`SELECT sequence::integer, event_type, execution_build
          FROM mutation_events WHERE intent_id = ${recoverySeed.intentId} ORDER BY sequence`
        return { unknown, recovered, rows }
      }),
    )
    expect(unknown.executionBuild).toEqual(buildB)
    expect(recovered.executionBuild).toEqual(buildB)
    expect(rows).toEqual([
      { sequence: 1, event_type: 'SUBMIT_STARTED', execution_build: buildA },
      { sequence: 2, event_type: 'SUBMIT_UNKNOWN', execution_build: buildB },
      { sequence: 3, event_type: 'RECOVERY_FOUND', execution_build: buildB },
    ])

    // Separate intent: Build A starts, Build B commits SUBMIT_ACCEPTED -> builds differ across start/accept.
    const splitSeed = await runtimeA.runPromise(seedApprovedIntent('split-writer', 'split-writer'))
    await runtimeA.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(splitSeed.intentId, splitSeed.requestHash, 1_000, startedAt),
      ),
    )
    const splitAccepted = await runtimeB.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.submitAccepted(
          splitSeed.intentId,
          splitSeed.requestHash,
          acceptedOrder('44444444-4444-4444-8444-444444444444', splitSeed.clientOrderId),
          acceptEvidence('split-writer'),
        ),
      ),
    )
    expect(splitAccepted.executionBuild).toEqual(buildB)
    const splitRows = await runtimeA.runPromise(
      Effect.flatMap(
        PgClient.PgClient,
        (sql) =>
          sql`SELECT sequence::integer, event_type, execution_build
            FROM mutation_events WHERE intent_id = ${splitSeed.intentId} ORDER BY sequence`,
      ),
    )
    expect(splitRows).toEqual([
      { sequence: 1, event_type: 'SUBMIT_STARTED', execution_build: buildA },
      { sequence: 2, event_type: 'SUBMIT_ACCEPTED', execution_build: buildB },
    ])
  })

  test('preserves unknown historical rows without backfilling and enforces SQL build contract and immutability', async () => {
    const historicalSeed = await runtimeA.runPromise(seedApprovedIntent('historical-unknown', 'historical-unknown'))
    const historicalStart = Result.getOrThrow(
      makeEventResult('begin-submit', {
        mutationId: Result.getOrThrow(mutationIdResult(historicalSeed.intentId, MutationOperation.Submit)),
        intentId: historicalSeed.intentId,
        sequence: 1,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitStarted,
        requestHash: historicalSeed.requestHash,
        consistencyDelayMs: 1_000,
        occurredAt: startedAt,
      }),
    )

    // Seed a historical SUBMIT_STARTED row with NULL execution_build, then observe it from attributed runtimeA.
    await runtimeA.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* MutationStore
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* makeMutationEventPostgres(sql).appendEvent('begin-submit', historicalStart)
            yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = state_version + 1, updated_at = ${startedAt}
              WHERE intent_id = ${historicalSeed.intentId}`
          }),
        )
        const latestBefore = yield* store.latest(historicalSeed.intentId, MutationOperation.Submit)
        expect(latestBefore).toEqual(historicalStart)
        expect(latestBefore).not.toHaveProperty('executionBuild')

        const replayStart = yield* store.beginSubmit(
          historicalSeed.intentId,
          historicalSeed.requestHash,
          1_000,
          startedAt,
        )
        expect(replayStart).toEqual({ event: historicalStart, started: false })
        expect(replayStart.event).not.toHaveProperty('executionBuild')

        // Appending SUBMIT_ACCEPTED on Build A records Build A on seq 2 while seq 1 remains NULL (unknown).
        const accepted = yield* store.submitAccepted(
          historicalSeed.intentId,
          historicalSeed.requestHash,
          acceptedOrder('55555555-5555-4555-8555-555555555555', historicalSeed.clientOrderId),
          acceptEvidence('historical-unknown'),
        )
        expect(accepted.executionBuild).toEqual(buildA)
        expect(
          yield* sql`SELECT sequence::integer, event_type, execution_build
            FROM mutation_events WHERE intent_id = ${historicalSeed.intentId} ORDER BY sequence`,
        ).toEqual([
          { sequence: 1, event_type: 'SUBMIT_STARTED', execution_build: null },
          { sequence: 2, event_type: 'SUBMIT_ACCEPTED', execution_build: buildA },
        ])
        const captured = yield* readSystemMutationEvidence(accountId, generationHash, openAt)
        expect(captured.map(({ event }) => event)).toEqual([historicalStart, accepted])

        // Append-only trigger rejects attempts to backfill execution_build on historical rows.
        const updateAttempt = yield* sql`UPDATE mutation_events SET execution_build = ${sql.json(buildA)}
          WHERE event_id = ${historicalStart.eventId}`.pipe(Effect.result)
        expect(updateAttempt).toMatchObject({
          _tag: 'Failure',
          failure: { reason: { cause: { code: '55000' } } },
        })

        // CHECK constraint rejects malformed JSONB values including empty objects, JSON null, missing/extra keys, and bad patterns.
        const badPayloads: readonly string[] = [
          '{}',
          'null',
          '[]',
          JSON.stringify({ sourceRevision: buildA.sourceRevision, imageRepository: buildA.imageRepository }),
          JSON.stringify({ ...buildA, sourceRevision: null }),
          JSON.stringify({ ...buildA, extra: 'field' }),
          JSON.stringify({ ...buildA, sourceRevision: `${buildA.sourceRevision}\n` }),
          JSON.stringify({ ...buildA, sourceRevision: 'A'.repeat(40) }),
          JSON.stringify({ ...buildA, imageRepository: 'invalid-repo' }),
          JSON.stringify({ ...buildA, imageDigest: '1'.repeat(64) }),
        ]
        for (const [index, badJson] of badPayloads.entries()) {
          const invalidSeed = yield* seedApprovedIntent(`bad-json-${index}`, `bad${index}`)
          const mutationId = Result.getOrThrow(mutationIdResult(invalidSeed.intentId, MutationOperation.Submit))
          const insertAttempt = yield* sql`INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
              request_hash, consistency_delay_ms, execution_build, occurred_at
            ) VALUES (
              ${sha256(`bad-event-${index}`)}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${invalidSeed.intentId},
              1, 'SUBMIT', 'SUBMIT_STARTED', ${invalidSeed.requestHash}, 1000, ${badJson}::jsonb, ${startedAt}
            )`.pipe(Effect.result)
          expect(insertAttempt).toMatchObject({
            _tag: 'Failure',
            failure: { reason: { cause: { code: '23514' } } },
          })
        }
      }),
    )
  })
})
