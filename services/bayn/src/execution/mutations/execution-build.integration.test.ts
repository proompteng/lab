import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, Exit, Layer, ManagedRuntime, Redacted, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { orderRequestBody } from '../../broker/alpaca-mutations/decisions'
import {
  BrokerMutation,
  MutationOperation,
  MutationRoutingSchema,
  type MutationEvidence,
} from '../../broker/alpaca-mutations/model'
import { OrderResponseSchema, type Order as BrokerOrder } from '../../broker/alpaca/model'
import { normalizeOrderResult } from '../../broker/alpaca/normalizers'
import type { ExecutionBuild } from '../../build'
import { PostgresClientLive } from '../../db/postgres-client'
import { postgresMigrations } from '../../db/postgres-migrations'
import { canonicalHashV1Result, canonicalJsonV1Result, sha256 } from '../../hash'
import { Sha256Schema, StrictNonEmptyStringSchema, UtcInstantSchema, strictParseOptions } from '../../schemas'
import { readSystemMutationEvidence } from '../../system-assessment/capture-queries'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../../testing/runtime-fixtures'
import { OrderSide, OrderType, TimeInForce } from '../contracts'
import { submit } from '../coordinator'
import { IntentStoreLive } from '../intents/postgres'
import { legacyAuthorityStateSchemaVersion, legacyMutationEventSchemaVersion } from '../legacy-wire'
import { SubmissionDenialReasonSchema } from '../submission-denial'
import { WriterFence, WriterFenceLive } from '../writer-fence'
import {
  makeEventResult,
  makeMutationExecutionBuildAttributionResult,
  matchedMutationExecutionBuild,
  mutationExecutionBuildDigestResult,
  mutationIdResult,
} from './decisions'
import {
  ConsistencyDelay,
  HttpStatus,
  MutationEventType,
  MutationStore,
  mutationExecutionBuildSchemaVersion,
  Sequence,
} from './model'
import { makeMutationEventPostgres } from './postgres/events'
import { readMutationExecutionBuildWitnesses } from './postgres/execution-build'
import { MutationStoreLive, NativeMutationStoreLive } from './program'
import { decodeStoredEvents } from './rows'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

// Exact pre-PR d8eaaea5b strict MutationEventSchema (rejects excess properties such as executionBuild).
const PrePrStrictMutationEventSchema = Schema.Struct({
  schemaVersion: Schema.Literal(legacyMutationEventSchemaVersion),
  eventId: Sha256Schema,
  mutationId: Sha256Schema,
  intentId: Sha256Schema,
  sequence: Sequence,
  operation: Schema.Enum(MutationOperation),
  eventType: Schema.Enum(MutationEventType),
  requestHash: Sha256Schema,
  consistencyDelayMs: ConsistencyDelay,
  brokerOrderId: Schema.optionalKey(StrictNonEmptyStringSchema),
  requestId: Schema.optionalKey(StrictNonEmptyStringSchema),
  responseStatus: Schema.optionalKey(HttpStatus),
  responseContentHash: Schema.optionalKey(Sha256Schema),
  routing: Schema.optionalKey(MutationRoutingSchema),
  denialReason: Schema.optionalKey(SubmissionDenialReasonSchema),
  occurredAt: UtcInstantSchema,
})

const PrePrStrictSystemMutationsSchema = Schema.Array(
  Schema.Struct({
    authorityGenerationHash: Sha256Schema,
    strategyDecisionHash: Sha256Schema,
    event: PrePrStrictMutationEventSchema,
  }),
)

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
const thirdPartyBuild: ExecutionBuild = {
  sourceRevision: 'c'.repeat(40),
  imageRepository: 'registry.third-party.example/external/bayn',
  imageDigest: `sha256:${'3'.repeat(64)}`,
}

const makeRuntime = (url: string, executionBuild?: ExecutionBuild) =>
  ManagedRuntime.make(
    (executionBuild === undefined ? MutationStoreLive : NativeMutationStoreLive(executionBuild)).pipe(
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

// Exact pre-PR d8eaaea5b readSystemMutationEvidence SQL (omits execution_build and execution_build_digest).
const readPrePrSystemMutationEvidence = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    const rows = yield* sql`
      WITH latest AS MATERIALIZED (
        SELECT DISTINCT ON (event.mutation_id) event.mutation_id, event.event_type, event.occurred_at
        FROM mutation_events AS event JOIN intents AS intent USING (intent_id)
        WHERE intent.account_id = ${accountId} AND intent.authority_generation_hash = ${generationHash}
        ORDER BY event.mutation_id, event.sequence DESC
      )
      SELECT intent.authority_generation_hash AS "authorityGenerationHash", intent.decision_hash AS "strategyDecisionHash", jsonb_strip_nulls(jsonb_build_object(
        'schemaVersion', event.schema_version, 'eventId', event.event_id, 'mutationId', event.mutation_id,
        'intentId', event.intent_id, 'sequence', event.sequence::integer, 'operation', event.operation,
        'eventType', event.event_type, 'requestHash', event.request_hash, 'consistencyDelayMs', event.consistency_delay_ms,
        'brokerOrderId', event.broker_order_id, 'requestId', event.request_id, 'responseStatus', event.response_status,
        'responseContentHash', event.response_content_hash, 'denialReason', event.denial_reason,
        'occurredAt', to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
        || CASE WHEN event.routing IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('routing', event.routing) END AS event
      FROM mutation_events AS event JOIN intents AS intent USING (intent_id) JOIN latest USING (mutation_id)
      WHERE intent.account_id = ${accountId} AND intent.authority_generation_hash = ${generationHash}
        AND (latest.occurred_at >= ${openAt}::timestamptz OR latest.event_type IN (
          'SUBMIT_STARTED', 'CANCEL_STARTED', 'SUBMIT_UNKNOWN', 'CANCEL_UNKNOWN', 'RECOVERY_UNKNOWN'))
      ORDER BY event.mutation_id, event.sequence`
    return yield* Schema.decodeUnknownEffect(PrePrStrictSystemMutationsSchema, strictParseOptions)(rows)
  })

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
    return { intentId, clientOrderId, requestHash, requestBody }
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
  let runtimeThirdParty: ReturnType<typeof makeRuntime>
  let runtimeUnattributed: ReturnType<typeof makeRuntime>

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
    runtimeThirdParty = makeRuntime(database.url, thirdPartyBuild)
    runtimeUnattributed = makeRuntime(database.url)
  })

  afterEach(async () => {
    try {
      await runtimeA?.dispose()
      await runtimeB?.dispose()
      await runtimeThirdParty?.dispose()
      await runtimeUnattributed?.dispose()
    } finally {
      await database?.dispose()
    }
  })

  afterAll(async () => template?.dispose())

  for (const rollback of [false, true]) {
    test(`keeps the submit writer through receipt ${rollback ? 'rollback' : 'commit'}`, async () => {
      const seeded = await runtimeA.runPromise(seedApprovedIntent('submit-lease', 'submit-lease'))
      const order = {
        ...acceptedOrder('11111111-1111-4111-8111-111111111111', seeded.clientOrderId),
        extendedHours: seeded.requestBody.extended_hours,
      }
      const readCommitted = () =>
        runtimeB.runPromise(
          Effect.flatMap(MutationStore, (store) => store.latest(seeded.intentId, MutationOperation.Submit)),
        )
      let transmissions = 0
      let rivalContended = false
      const results = await runtimeA.runPromise(
        Effect.gen(function* () {
          const fence = yield* WriterFence
          const store = yield* MutationStore
          const send = submit(seeded.intentId, 1_000).pipe(
            Effect.provideService(BrokerMutation, {
              submit: () =>
                fence
                  .transaction(
                    Effect.gen(function* () {
                      expect((yield* Effect.promise(readCommitted))?.eventType).toBe(MutationEventType.SubmitStarted)
                      transmissions++
                      return { requestHash: seeded.requestHash, order, evidence: acceptEvidence('submit-lease') }
                    }),
                  )
                  .pipe(Effect.orDie),
              cancel: () => Effect.die('unexpected cancel'),
            }),
            Effect.provideService(MutationStore, {
              ...store,
              submitAccepted: (...args) =>
                Effect.gen(function* () {
                  const rival = yield* Effect.promise(() =>
                    runtimeB.runPromise(Effect.flatMap(WriterFence, (other) => Effect.result(other.check))),
                  )
                  rivalContended = Result.isFailure(rival) && rival.failure.failure === 'busy'
                  const receipt = yield* store.submitAccepted(...args)
                  if (rollback) return yield* Effect.interrupt
                  return receipt
                }),
            }),
          )
          yield* TestClock.setTime(Date.parse(startedAt))
          const first = yield* Effect.exit(send)
          const committed = yield* Effect.promise(readCommitted)
          const replay = yield* send
          return { first, committed, replay }
        }).pipe(Effect.provide(IntentStoreLive), Effect.provide(TestClock.layer())),
      )
      const eventType = rollback ? MutationEventType.SubmitStarted : MutationEventType.SubmitAccepted
      if (rollback) expect(Exit.isFailure(results.first) && Cause.hasInterruptsOnly(results.first.cause)).toBe(true)
      else expect(results.first).toMatchObject({ _tag: 'Success', value: { eventType } })
      expect(results.committed?.eventType).toBe(eventType)
      expect(results.committed).toEqual(results.replay)
      expect(transmissions).toBe(1)
      expect(rivalContended).toBe(true)
      await runtimeB.runPromise(Effect.flatMap(WriterFence, (other) => other.check))
    })
  }

  test('commits native start/accept attribution digest atomically and rolls back cleanly on write failure', async () => {
    const seeded = await runtimeA.runPromise(seedApprovedIntent('native-pair', 'native-pair'))
    const brokerOrderId = '11111111-1111-4111-8111-111111111111'
    const order = acceptedOrder(brokerOrderId, seeded.clientOrderId)
    const evidence = acceptEvidence('native-pair')

    const { started, accepted, rows, latest, captured, witnesses } = await runtimeA.runPromise(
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
          readonly execution_build_digest: string | null
        }>`SELECT event_id, sequence::integer, event_type, execution_build, execution_build_digest
          FROM mutation_events WHERE intent_id = ${seeded.intentId} ORDER BY sequence`
        const latest = yield* store.latest(seeded.intentId, MutationOperation.Submit)
        const captured = yield* readSystemMutationEvidence(accountId, generationHash, openAt)
        const witnesses = yield* readMutationExecutionBuildWitnesses(accountId, generationHash, openAt)
        return { started, accepted, rows, latest, captured, witnesses }
      }),
    )

    expect(started.started).toBe(true)
    expect(started.event).not.toHaveProperty('executionBuild')
    expect(accepted).not.toHaveProperty('executionBuild')
    expect(latest).toEqual(accepted)

    const expectedStartDigest = Result.getOrThrow(mutationExecutionBuildDigestResult(started.event.eventId, buildA))
    const expectedAcceptDigest = Result.getOrThrow(mutationExecutionBuildDigestResult(accepted.eventId, buildA))
    expect(rows).toEqual([
      {
        event_id: started.event.eventId,
        sequence: 1,
        event_type: 'SUBMIT_STARTED',
        execution_build: buildA,
        execution_build_digest: expectedStartDigest,
      },
      {
        event_id: accepted.eventId,
        sequence: 2,
        event_type: 'SUBMIT_ACCEPTED',
        execution_build: buildA,
        execution_build_digest: expectedAcceptDigest,
      },
    ])
    for (const event of [started.event, accepted]) {
      const { eventId, ...material } = event
      expect(eventId).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
    }
    expect(captured.map(({ event }) => event)).toEqual([started.event, accepted])
    expect(witnesses).toHaveLength(2)
    expect(witnesses[0]?.attribution).toEqual({
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId: started.event.eventId,
      executionBuild: buildA,
      digest: expectedStartDigest,
    })
    expect(witnesses[1]?.attribution).toEqual({
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId: accepted.eventId,
      executionBuild: buildA,
      digest: expectedAcceptDigest,
    })
    expect(matchedMutationExecutionBuild(witnesses[0]!, witnesses[1]!)).toEqual(buildA)

    // Replaying SUBMIT_ACCEPTED from a newer build B preserves original build A and digest without writing a new row.
    const replayB = await runtimeB.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.submitAccepted(seeded.intentId, seeded.requestHash, order, evidence),
      ),
    )
    expect(replayB).toEqual(accepted)
    const rowsAfterReplay = await runtimeA.runPromise(
      Effect.flatMap(
        PgClient.PgClient,
        (sql) =>
          sql`SELECT event_id, sequence::integer, event_type, execution_build, execution_build_digest
            FROM mutation_events WHERE intent_id = ${seeded.intentId} ORDER BY sequence`,
      ),
    )
    expect(rowsAfterReplay).toEqual(rows)

    // Rollback atomicity: synthetic failure on intents update discards SUBMIT_ACCEPTED, build, and digest.
    const rollbackSeed = await runtimeA.runPromise(seedApprovedIntent('rollback-pair', 'rollback-pair'))
    await runtimeA.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* MutationStore
        const rollbackStart = yield* store.beginSubmit(
          rollbackSeed.intentId,
          rollbackSeed.requestHash,
          1_000,
          startedAt,
        )
        const rollbackStartDigest = Result.getOrThrow(
          mutationExecutionBuildDigestResult(rollbackStart.event.eventId, buildA),
        )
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
          yield* sql`SELECT event_type, execution_build, execution_build_digest FROM mutation_events WHERE intent_id = ${rollbackSeed.intentId} ORDER BY sequence`,
        ).toEqual([
          { event_type: 'SUBMIT_STARTED', execution_build: buildA, execution_build_digest: rollbackStartDigest },
        ])
        expect(yield* sql`SELECT state FROM intents WHERE intent_id = ${rollbackSeed.intentId}`).toEqual([
          { state: 'IO_STARTED' },
        ])
        expect(
          yield* sql`SELECT count(*)::integer AS count FROM orders WHERE intent_id = ${rollbackSeed.intentId}`,
        ).toEqual([{ count: 0 }])
      }),
    )
  })

  test('durably attributes a third-party build row and distinguishes writer vs outcome actual builds', async () => {
    // 1. Durable row committed by a third-party build (distinct imageRepository, sourceRevision, imageDigest).
    const thirdPartySeed = await runtimeThirdParty.runPromise(seedApprovedIntent('third-party', 'third-party'))
    const thirdPartyOrder = acceptedOrder('66666666-6666-4666-8666-666666666666', thirdPartySeed.clientOrderId)
    const thirdPartyEvidence = acceptEvidence('third-party')
    const { tpStart, tpAccept, tpWitnesses } = await runtimeThirdParty.runPromise(
      Effect.gen(function* () {
        const store = yield* MutationStore
        const tpStart = yield* store.beginSubmit(thirdPartySeed.intentId, thirdPartySeed.requestHash, 1_000, startedAt)
        const tpAccept = yield* store.submitAccepted(
          thirdPartySeed.intentId,
          thirdPartySeed.requestHash,
          thirdPartyOrder,
          thirdPartyEvidence,
        )
        const allWitnesses = yield* readMutationExecutionBuildWitnesses(accountId, generationHash, openAt)
        return {
          tpStart,
          tpAccept,
          tpWitnesses: allWitnesses.filter((row) => row.event.intentId === thirdPartySeed.intentId),
        }
      }),
    )
    expect(tpWitnesses).toHaveLength(2)
    expect(tpWitnesses[0]?.attribution).toEqual({
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId: tpStart.event.eventId,
      executionBuild: thirdPartyBuild,
      digest: Result.getOrThrow(mutationExecutionBuildDigestResult(tpStart.event.eventId, thirdPartyBuild)),
    })
    expect(tpWitnesses[1]?.attribution).toEqual({
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId: tpAccept.eventId,
      executionBuild: thirdPartyBuild,
      digest: Result.getOrThrow(mutationExecutionBuildDigestResult(tpAccept.eventId, thirdPartyBuild)),
    })
    expect(matchedMutationExecutionBuild(tpWitnesses[0]!, tpWitnesses[1]!)).toEqual(thirdPartyBuild)
    expect(matchedMutationExecutionBuild(tpWitnesses[0]!, tpWitnesses[1]!)).not.toEqual(buildA)
    expect(matchedMutationExecutionBuild(tpWitnesses[0]!, tpWitnesses[1]!)).not.toEqual(activationBuild)

    // 2. Late recovery: Build A starts, Build B replays start (retaining Build A) and writes SUBMIT_UNKNOWN + RECOVERY_FOUND.
    const recoverySeed = await runtimeA.runPromise(seedApprovedIntent('late-recovery', 'late-recovery'))
    const started = await runtimeA.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(recoverySeed.intentId, recoverySeed.requestHash, 1_000, startedAt),
      ),
    )
    const startReplay = await runtimeB.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(recoverySeed.intentId, recoverySeed.requestHash, 1_000, startedAt),
      ),
    )
    expect(startReplay).toEqual({ event: started.event, started: false })

    const recoveryWitnesses = await runtimeB.runPromise(
      Effect.gen(function* () {
        const store = yield* MutationStore
        yield* store.submitUnknown(recoverySeed.intentId, recoverySeed.requestHash, unknownAt)
        yield* store.recoveryFound(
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
        return (yield* readMutationExecutionBuildWitnesses(accountId, generationHash, openAt)).filter(
          (row) => row.event.intentId === recoverySeed.intentId,
        )
      }),
    )
    expect(
      recoveryWitnesses.map((w) => ({
        sequence: w.event.sequence,
        eventType: w.event.eventType,
        executionBuild: w.attribution?.executionBuild,
      })),
    ).toEqual([
      { sequence: 1, eventType: MutationEventType.SubmitStarted, executionBuild: buildA },
      { sequence: 2, eventType: MutationEventType.SubmitUnknown, executionBuild: buildB },
      { sequence: 3, eventType: MutationEventType.RecoveryFound, executionBuild: buildB },
    ])
    expect(matchedMutationExecutionBuild(recoveryWitnesses[0]!, recoveryWitnesses[2]!)).toBeNull()

    // 3. Split writer vs outcome: Build A starts, Build B commits SUBMIT_ACCEPTED -> distinct actual builds.
    const splitSeed = await runtimeA.runPromise(seedApprovedIntent('split-writer', 'split-writer'))
    await runtimeA.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(splitSeed.intentId, splitSeed.requestHash, 1_000, startedAt),
      ),
    )
    await runtimeB.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.submitAccepted(
          splitSeed.intentId,
          splitSeed.requestHash,
          acceptedOrder('44444444-4444-4444-8444-444444444444', splitSeed.clientOrderId),
          acceptEvidence('split-writer'),
        ),
      ),
    )
    const splitWitnesses = await runtimeA.runPromise(
      readMutationExecutionBuildWitnesses(accountId, generationHash, openAt).pipe(
        Effect.map((rows) => rows.filter((row) => row.event.intentId === splitSeed.intentId)),
      ),
    )
    expect(
      splitWitnesses.map((w) => ({
        sequence: w.event.sequence,
        eventType: w.event.eventType,
        executionBuild: w.attribution?.executionBuild,
      })),
    ).toEqual([
      { sequence: 1, eventType: MutationEventType.SubmitStarted, executionBuild: buildA },
      { sequence: 2, eventType: MutationEventType.SubmitAccepted, executionBuild: buildB },
    ])
    expect(matchedMutationExecutionBuild(splitWitnesses[0]!, splitWitnesses[1]!)).toBeNull()

    // 4. Split writer vs third-party outcome: Build A starts, thirdPartyBuild commits SUBMIT_ACCEPTED.
    const crossSeed = await runtimeA.runPromise(seedApprovedIntent('split-third-party', 'split-tp'))
    await runtimeA.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(crossSeed.intentId, crossSeed.requestHash, 1_000, startedAt),
      ),
    )
    await runtimeThirdParty.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.submitAccepted(
          crossSeed.intentId,
          crossSeed.requestHash,
          acceptedOrder('77777777-7777-4777-8777-777777777777', crossSeed.clientOrderId),
          acceptEvidence('split-third-party'),
        ),
      ),
    )
    const crossWitnesses = await runtimeA.runPromise(
      readMutationExecutionBuildWitnesses(accountId, generationHash, openAt).pipe(
        Effect.map((rows) => rows.filter((row) => row.event.intentId === crossSeed.intentId)),
      ),
    )
    expect(
      crossWitnesses.map((w) => ({
        sequence: w.event.sequence,
        eventType: w.event.eventType,
        executionBuild: w.attribution?.executionBuild,
      })),
    ).toEqual([
      { sequence: 1, eventType: MutationEventType.SubmitStarted, executionBuild: buildA },
      { sequence: 2, eventType: MutationEventType.SubmitAccepted, executionBuild: thirdPartyBuild },
    ])
    expect(matchedMutationExecutionBuild(crossWitnesses[0]!, crossWitnesses[1]!)).toBeNull()
  })

  test('handles mixed-running-build rollout and rollback reader/writer skew with unchanged old evidence verification', async () => {
    // Direction 1 (Rollout skew): New sync-wave -1 controller writes attributed rows while old wave 2 readers read them.
    const rolloutSeed = await runtimeA.runPromise(seedApprovedIntent('rollout-skew', 'rollout-skew'))
    const rolloutOrder = acceptedOrder('88888888-8888-4888-8888-888888888881', rolloutSeed.clientOrderId)
    const rolloutEvidence = acceptEvidence('rollout-skew')
    await runtimeA.runPromise(
      Effect.gen(function* () {
        const store = yield* MutationStore
        const sql = yield* PgClient.PgClient
        yield* store.beginSubmit(rolloutSeed.intentId, rolloutSeed.requestHash, 1_000, startedAt)
        yield* store.submitAccepted(rolloutSeed.intentId, rolloutSeed.requestHash, rolloutOrder, rolloutEvidence)

        // Exact pre-PR d8eaaea5b readSystemMutationEvidence query omits execution_build & execution_build_digest.
        const legacyCaptured = yield* readPrePrSystemMutationEvidence(sql)
        const currentCaptured = yield* readSystemMutationEvidence(accountId, generationHash, openAt)

        // Byte-for-byte identical cut bytes and hashes between pre-PR reader and current reader.
        expect(Result.getOrThrow(canonicalJsonV1Result(legacyCaptured))).toBe(
          Result.getOrThrow(canonicalJsonV1Result(currentCaptured)),
        )
        expect(Result.getOrThrow(canonicalHashV1Result(legacyCaptured))).toBe(
          Result.getOrThrow(canonicalHashV1Result(currentCaptured)),
        )

        // Exact operational-safety MUTATION_IDENTITY check passes on pre-PR reader output!
        for (const { event } of legacyCaptured) {
          const { eventId, ...content } = event
          expect(eventId).toBe(Result.getOrThrow(canonicalHashV1Result(content)))
        }

        // Exact pre-PR d8eaaea5b Jev study query omits execution_build & execution_build_digest and decodes strictly.
        const legacyJevRows = yield* sql`
          SELECT event.schema_version, event.event_id, event.mutation_id, event.intent_id,
            event.sequence::integer AS sequence, event.operation, event.event_type, event.request_hash,
            event.consistency_delay_ms, event.broker_order_id, event.request_id, event.response_status::integer AS response_status,
            event.response_content_hash, event.routing, event.denial_reason,
            to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
          FROM mutation_events AS event JOIN intents AS intent ON intent.intent_id = event.intent_id
          WHERE intent.cycle_id = ${cycleId}
          ORDER BY event.intent_id COLLATE "C", event.operation, event.sequence`
        const legacyJevEvents = Result.getOrThrow(decodeStoredEvents(legacyJevRows))
        expect(legacyJevEvents).toHaveLength(2)
        for (const event of legacyJevEvents) {
          expect(yield* Schema.decodeUnknownEffect(PrePrStrictMutationEventSchema, strictParseOptions)(event)).toEqual(
            event,
          )
        }

        // Direction 2a (Rollback strict reader): current reader's persisted payload decodes cleanly under pre-PR strict schema.
        expect(
          yield* Schema.decodeUnknownEffect(PrePrStrictSystemMutationsSchema, strictParseOptions)(currentCaptured),
        ).toEqual(legacyCaptured)
      }),
    )

    // Direction 2b (Rollback writer): New buildA writes seq 1; rolled-back pre-PR d8eaaea5b writer reads seq 1 and appends seq 2 with NULL attribution.
    const rollbackWriterSeed = await runtimeA.runPromise(seedApprovedIntent('rollback-writer', 'rollback-wr'))
    const buildAStart = await runtimeA.runPromise(
      Effect.flatMap(MutationStore, (store) =>
        store.beginSubmit(rollbackWriterSeed.intentId, rollbackWriterSeed.requestHash, 1_000, startedAt),
      ),
    )
    const legacyAcceptOrder = acceptedOrder('88888888-8888-4888-8888-888888888882', rollbackWriterSeed.clientOrderId)
    const legacyAcceptEvidence = acceptEvidence('rollback-writer')
    await runtimeUnattributed.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Pre-PR selectLatest (omits execution_build & execution_build_digest) reads buildA's row cleanly.
        const latestPrePr = yield* sql`
          SELECT schema_version, event_id, mutation_id, intent_id, sequence::integer, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status::integer,
            response_content_hash, routing, denial_reason,
            to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
          FROM mutation_events
          WHERE intent_id = ${rollbackWriterSeed.intentId} AND operation = 'SUBMIT'
          ORDER BY sequence DESC LIMIT 1`
        expect(Result.getOrThrow(decodeStoredEvents(latestPrePr))).toEqual([buildAStart.event])

        // Exact pre-PR INSERT omitting execution_build and execution_build_digest appends seq 2 with (NULL, NULL).
        const legacyAccepted = Result.getOrThrow(
          makeEventResult('record-submit', {
            mutationId: buildAStart.event.mutationId,
            intentId: rollbackWriterSeed.intentId,
            sequence: 2,
            operation: MutationOperation.Submit,
            eventType: MutationEventType.SubmitAccepted,
            requestHash: rollbackWriterSeed.requestHash,
            consistencyDelayMs: 1_000,
            brokerOrderId: legacyAcceptOrder.brokerOrderId,
            requestId: legacyAcceptEvidence.requestId,
            responseStatus: legacyAcceptEvidence.status,
            responseContentHash: legacyAcceptEvidence.contentHash,
            ...(legacyAcceptEvidence.routing === undefined ? {} : { routing: legacyAcceptEvidence.routing }),
            occurredAt: acceptedAt,
          }),
        )
        yield* sql`INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, request_body, consistency_delay_ms, broker_order_id, request_id,
            response_status, response_content_hash, routing, denial_reason, occurred_at
          ) VALUES (
            ${legacyAccepted.eventId}, ${legacyAccepted.schemaVersion}, ${legacyAccepted.mutationId},
            ${legacyAccepted.intentId}, ${legacyAccepted.sequence}, ${legacyAccepted.operation},
            ${legacyAccepted.eventType}, ${legacyAccepted.requestHash}, ${sql.json(null)},
            ${legacyAccepted.consistencyDelayMs}, ${legacyAccepted.brokerOrderId ?? null},
            ${legacyAccepted.requestId ?? null}, ${legacyAccepted.responseStatus ?? null},
            ${legacyAccepted.responseContentHash ?? null},
            ${legacyAccepted.routing === undefined ? null : sql.json(legacyAccepted.routing)},
            ${legacyAccepted.denialReason ?? null}, ${legacyAccepted.occurredAt}
          )`
        yield* sql`UPDATE intents SET state = 'ACKNOWLEDGED', state_version = state_version + 1, updated_at = ${acceptedAt}
          WHERE intent_id = ${rollbackWriterSeed.intentId}`

        const witnesses = (yield* readMutationExecutionBuildWitnesses(accountId, generationHash, openAt)).filter(
          (row) => row.event.intentId === rollbackWriterSeed.intentId,
        )
        expect(witnesses).toHaveLength(2)
        expect(witnesses[0]?.attribution?.executionBuild).toEqual(buildA)
        expect(witnesses[1]?.attribution).toBeNull()
        expect(matchedMutationExecutionBuild(witnesses[0]!, witnesses[1]!)).toBeNull()

        // Pre-PR strict reader verifies both seq 1 (buildA) and seq 2 (rolled-back NULL) with exact MUTATION_IDENTITY.
        const legacyAfterRollback = yield* readPrePrSystemMutationEvidence(sql)
        for (const { event } of legacyAfterRollback) {
          const { eventId, ...content } = event
          expect(eventId).toBe(Result.getOrThrow(canonicalHashV1Result(content)))
        }
      }),
    )

    // Direction 3 (Reverse skew: current general reader against pre-0237 schema without execution_build columns).
    const rollbackPre0237 = Symbol('discard pre-0237 temp table')
    const reverseSkew = await runtimeA.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // Temp table shadows public.mutation_events with exact pre-0237 columns (no execution_build / digest).
              yield* sql`CREATE TEMP TABLE mutation_events (
                event_id text PRIMARY KEY, schema_version text NOT NULL, mutation_id text NOT NULL,
                intent_id text NOT NULL, sequence bigint NOT NULL, operation text NOT NULL,
                event_type text NOT NULL, request_hash text NOT NULL, request_body jsonb,
                consistency_delay_ms integer NOT NULL, broker_order_id text, request_id text,
                response_status smallint, response_content_hash text, routing jsonb,
                denial_reason text, occurred_at timestamptz NOT NULL
              ) ON COMMIT DROP`
              yield* sql`INSERT INTO pg_temp.mutation_events
                SELECT event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                  request_hash, request_body, consistency_delay_ms, broker_order_id, request_id,
                  response_status, response_content_hash, routing, denial_reason, occurred_at
                FROM public.mutation_events WHERE intent_id = ${rolloutSeed.intentId}`
              const captured = yield* readSystemMutationEvidence(accountId, generationHash, openAt)
              expect(captured).toHaveLength(2)
              return yield* Effect.fail(rollbackPre0237)
            }),
          )
          .pipe(Effect.result)
      }),
    )
    expect(reverseSkew).toEqual(Result.fail(rollbackPre0237))

    // Direction 4 (Unchanged old evidence): Identical event committed by NativeMutationStoreLive(buildA) vs unattributed MutationStoreLive has identical eventId & cut bytes.
    const sameAttributedSeed = await runtimeA.runPromise(seedApprovedIntent('identical-evidence', 'ident-ev'))
    const attributedStart = await runtimeA.runPromise(
      Effect.gen(function* () {
        const store = yield* MutationStore
        const started = yield* store.beginSubmit(
          sameAttributedSeed.intentId,
          sameAttributedSeed.requestHash,
          1_000,
          startedAt,
        )
        yield* store.submitAccepted(
          sameAttributedSeed.intentId,
          sameAttributedSeed.requestHash,
          acceptedOrder('88888888-8888-4888-8888-888888888883', sameAttributedSeed.clientOrderId),
          acceptEvidence('identical-evidence'),
        )
        return started
      }),
    )
    const expectedUnattributed = Result.getOrThrow(
      makeEventResult('begin-submit', {
        mutationId: Result.getOrThrow(mutationIdResult(sameAttributedSeed.intentId, MutationOperation.Submit)),
        intentId: sameAttributedSeed.intentId,
        sequence: 1,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitStarted,
        requestHash: sameAttributedSeed.requestHash,
        consistencyDelayMs: 1_000,
        occurredAt: startedAt,
      }),
    )
    expect(attributedStart.event).toEqual(expectedUnattributed)
    const unattributedSeed = await runtimeUnattributed.runPromise(seedApprovedIntent('unattributed-live', 'unattr-lv'))
    const unattributedStart = await runtimeUnattributed.runPromise(
      Effect.gen(function* () {
        const store = yield* MutationStore
        const started = yield* store.beginSubmit(
          unattributedSeed.intentId,
          unattributedSeed.requestHash,
          1_000,
          startedAt,
        )
        yield* store.submitAccepted(
          unattributedSeed.intentId,
          unattributedSeed.requestHash,
          acceptedOrder('88888888-8888-4888-8888-888888888884', unattributedSeed.clientOrderId),
          acceptEvidence('unattributed-live'),
        )
        return started
      }),
    )
    const unattributedWitnesses = await runtimeUnattributed.runPromise(
      readMutationExecutionBuildWitnesses(accountId, generationHash, openAt).pipe(
        Effect.map((rows) => rows.filter((row) => row.event.intentId === unattributedSeed.intentId)),
      ),
    )
    expect(unattributedWitnesses).toHaveLength(2)
    expect(unattributedWitnesses[0]?.event).toEqual(unattributedStart.event)
    expect(unattributedWitnesses[0]?.attribution).toBeNull()
    expect(unattributedWitnesses[1]?.attribution).toBeNull()
    expect(matchedMutationExecutionBuild(unattributedWitnesses[0]!, unattributedWitnesses[1]!)).toBeNull()
  })

  test('preserves unknown historical rows without backfilling and enforces SQL digest contract and immutability', async () => {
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

    // Seed a historical SUBMIT_STARTED row with NULL execution_build & NULL execution_build_digest.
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

        const replayStart = yield* store.beginSubmit(
          historicalSeed.intentId,
          historicalSeed.requestHash,
          1_000,
          startedAt,
        )
        expect(replayStart).toEqual({ event: historicalStart, started: false })

        // Appending SUBMIT_ACCEPTED on Build A records Build A + digest on seq 2 while seq 1 stays (NULL, NULL).
        const accepted = yield* store.submitAccepted(
          historicalSeed.intentId,
          historicalSeed.requestHash,
          acceptedOrder('55555555-5555-4555-8555-555555555555', historicalSeed.clientOrderId),
          acceptEvidence('historical-unknown'),
        )
        const expectedAcceptDigest = Result.getOrThrow(mutationExecutionBuildDigestResult(accepted.eventId, buildA))
        expect(
          yield* sql`SELECT sequence::integer, event_type, execution_build, execution_build_digest
            FROM mutation_events WHERE intent_id = ${historicalSeed.intentId} ORDER BY sequence`,
        ).toEqual([
          { sequence: 1, event_type: 'SUBMIT_STARTED', execution_build: null, execution_build_digest: null },
          {
            sequence: 2,
            event_type: 'SUBMIT_ACCEPTED',
            execution_build: buildA,
            execution_build_digest: expectedAcceptDigest,
          },
        ])
        const captured = yield* readSystemMutationEvidence(accountId, generationHash, openAt)
        expect(captured.map(({ event }) => event)).toEqual([historicalStart, accepted])

        const witnesses = yield* readMutationExecutionBuildWitnesses(accountId, generationHash, openAt)
        expect(witnesses).toHaveLength(2)
        expect(witnesses[0]?.attribution).toBeNull()
        expect(witnesses[1]?.attribution?.executionBuild).toEqual(buildA)
        expect(matchedMutationExecutionBuild(witnesses[0]!, witnesses[1]!)).toBeNull()

        // Append-only trigger rejects attempts to backfill execution_build / execution_build_digest on historical rows.
        const backfillDigest = Result.getOrThrow(mutationExecutionBuildDigestResult(historicalStart.eventId, buildA))
        const updateAttempt = yield* sql`UPDATE mutation_events
          SET execution_build = ${sql.json(buildA)}, execution_build_digest = ${backfillDigest}
          WHERE event_id = ${historicalStart.eventId}`.pipe(Effect.result)
        expect(updateAttempt).toMatchObject({
          _tag: 'Failure',
          failure: { reason: { cause: { code: '55000' } } },
        })

        // Defense-in-depth: appendEvent rejects mismatched attribution before touching Postgres.
        const wrongEventAttribution = Result.getOrThrow(
          makeMutationExecutionBuildAttributionResult('begin-submit', sha256('wrong-event-id'), buildA),
        )
        const mismatchSeed = yield* seedApprovedIntent('append-mismatch', 'append-mm')
        const mismatchEvent = Result.getOrThrow(
          makeEventResult('begin-submit', {
            mutationId: Result.getOrThrow(mutationIdResult(mismatchSeed.intentId, MutationOperation.Submit)),
            intentId: mismatchSeed.intentId,
            sequence: 1,
            operation: MutationOperation.Submit,
            eventType: MutationEventType.SubmitStarted,
            requestHash: mismatchSeed.requestHash,
            consistencyDelayMs: 1_000,
            occurredAt: startedAt,
          }),
        )
        const mismatchAttempt = yield* makeMutationEventPostgres(sql)
          .appendEvent('begin-submit', mismatchEvent, false, wrongEventAttribution)
          .pipe(Effect.result)
        expect(mismatchAttempt).toMatchObject({
          _tag: 'Failure',
          failure: { _tag: 'MutationStoreError', failure: 'invariant' },
        })

        // CHECK constraint rejects malformed JSONB values, half-null attribution pairs, and mismatched/tampered digests.
        const badCases: readonly { readonly buildJson: string | null; readonly digest: string | null }[] = [
          { buildJson: '{}', digest: '0'.repeat(64) },
          { buildJson: 'null', digest: '0'.repeat(64) },
          { buildJson: '[]', digest: '0'.repeat(64) },
          {
            buildJson: JSON.stringify({
              sourceRevision: buildA.sourceRevision,
              imageRepository: buildA.imageRepository,
            }),
            digest: '0'.repeat(64),
          },
          { buildJson: JSON.stringify({ ...buildA, sourceRevision: null }), digest: '0'.repeat(64) },
          { buildJson: JSON.stringify({ ...buildA, extra: 'field' }), digest: '0'.repeat(64) },
          {
            buildJson: JSON.stringify({ ...buildA, sourceRevision: `${buildA.sourceRevision}\n` }),
            digest: '0'.repeat(64),
          },
          { buildJson: JSON.stringify({ ...buildA, sourceRevision: 'A'.repeat(40) }), digest: '0'.repeat(64) },
          { buildJson: JSON.stringify({ ...buildA, imageRepository: 'invalid-repo' }), digest: '0'.repeat(64) },
          { buildJson: JSON.stringify({ ...buildA, imageDigest: '1'.repeat(64) }), digest: '0'.repeat(64) },
          // Half-null pairs: build without digest, or digest without build.
          { buildJson: JSON.stringify(buildA), digest: null },
          { buildJson: null, digest: 'a'.repeat(64) },
          // Valid buildA JSON with digest computed for a DIFFERENT eventId or DIFFERENT buildB.
          {
            buildJson: JSON.stringify(buildA),
            digest: Result.getOrThrow(mutationExecutionBuildDigestResult(sha256('other-event'), buildA)),
          },
          {
            buildJson: JSON.stringify(buildA),
            digest: Result.getOrThrow(mutationExecutionBuildDigestResult(sha256('bad-event-13'), buildB)),
          },
          // Valid buildA with trailing newline or uppercase hex on digest.
          {
            buildJson: JSON.stringify(buildA),
            digest: `${Result.getOrThrow(mutationExecutionBuildDigestResult(sha256('bad-event-14'), buildA))}\n`,
          },
          {
            buildJson: JSON.stringify(buildA),
            digest: Result.getOrThrow(mutationExecutionBuildDigestResult(sha256('bad-event-15'), buildA)).toUpperCase(),
          },
        ]
        for (const [index, bad] of badCases.entries()) {
          const invalidSeed = yield* seedApprovedIntent(`bad-json-${index}`, `bad${index}`)
          const mutationId = Result.getOrThrow(mutationIdResult(invalidSeed.intentId, MutationOperation.Submit))
          const eventId = sha256(`bad-event-${index}`)
          const insertAttempt = yield* sql`INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
              request_hash, consistency_delay_ms, execution_build, execution_build_digest, occurred_at
            ) VALUES (
              ${eventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${invalidSeed.intentId},
              1, 'SUBMIT', 'SUBMIT_STARTED', ${invalidSeed.requestHash}, 1000,
              ${bad.buildJson}::jsonb, ${bad.digest}, ${startedAt}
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
