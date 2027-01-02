import { canonicalHashV1Result, sha256 } from '../hash'
import { ValkeyCacheError } from '../valkey-cache'
import { valkeyFixture } from '../testing/valkey-fixture'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import type { ObjectContext, ObjectSharedContext } from '@restatedev/restate-sdk'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Redacted,
  Ref,
  Result,
  Schedule,
  Schema,
  Tracer,
} from 'effect'
import { TestClock } from 'effect/testing'
import { CurrentTransformer, type Statement } from 'effect/sql/Statement'

import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import {
  BrokerObservations,
  observedBrokerState,
  type BrokerObservationTicket,
} from '../broker/alpaca/observed-snapshot'
import {
  AssetClass,
  decodeOrder,
  OrderClass,
  OrderCollection,
  OrderSide as BrokerSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
  type BrokerReadShape,
  type FeeActivity,
  type Order,
} from '../broker/alpaca/model'
import { normalizeOrderResult } from '../broker/alpaca/normalizers'
import { filledOrderResponse } from '../broker/alpaca/order-response.fixture'
import { makeBrokerObservationCapture, makeProjectedBrokerRead } from '../broker/alpaca/snapshot-cache'
import { CycleState } from '../cycle/model'
import { CycleOperationsCondition, CycleOperationsReason } from '../cycle/observability'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { checkHealth } from '../health/program'
import {
  readinessResponseDecision,
  runtimeHealthFreshnessLeaseMs,
  statusFacts,
  statusReadinessResponseDecision,
} from '../http'
import { IsoDateSchema } from '../schemas'
import { initialState, type RuntimeState } from '../runtime-state'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { config as runtimeConfig, provenance as runtimeProvenance } from '../testing/runtime-fixtures'
import { BrokerPollFailureReason, BrokerReadErrorKind, type BrokerReadError } from '../broker/alpaca/failures'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  Authority,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
} from '../execution/contracts'
import { WriterFenceLive } from '../execution/writer-fence'
import { makeMutationEventPostgres } from '../execution/mutations/postgres/events'
import { makeMutationOutcomePostgres } from '../execution/mutations/postgres/outcome'
import { mutationIdResult } from '../execution/mutations/decisions'
import { makeBrokerEventInterpreter } from './execution-store/broker-events'
import { orderObservation } from '../broker/observations'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { readOnlyTerminalSubmitRecovery } from './broker-observations/shared'
import { Journal } from '../ledger'
import { persistStableSnapshot } from '../reconciliation/broker-persistence'
import { makeExecutionPersistence } from './execution-store/postgres'
import type { BrokerNotification } from '../broker/notifications'
import {
  brokerActivityVersion,
  brokerActivityCompletionHash,
  brokerActivityPrefixEvidence,
  brokerActivityRangeRequestHash,
  brokerActivitySessionEvidence,
  projectBrokerActivity,
  type BrokerActivityCatchupComplete,
  type BrokerActivityCursorState,
  type BrokerActivityEvent,
  type BrokerActivityHeartbeat,
  type BrokerActivityHeartbeatReceipt,
  type BrokerActivityReceipt,
} from '../broker/activities'
import { BrokerStreamReconciliationReason } from '../broker/trade-update-projection'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { BrokerObservationClaimStatus, makeBrokerObservationStore } from './broker-observations'
import { postgresHealthCheck, PostgresClientLive } from './postgres-client'
import { postgresMigrations } from './postgres-migrations'
import { makeAuthorityPostgres } from './execution-store/authority-shared'
import { makeObserveAuthorityInterpreter } from './execution-store/observe-authority'
import { restrictAuthority } from './reconciliation'
import { makeBaynBrokerActivities } from '../restate/restate-broker-activities'
import { makeBaynBrokerObservations, makeBaynBrokerSourceProjector } from '../restate/restate-broker-observations'
import { captureBrokerObservationWithActivity } from '../composition/broker-observation-runtime'
import { migratePostgresSchemaWhere, resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'

let cacheFixture = valkeyFixture()
const accountId = 'broker-observations-test-account'
const revision = 'a'.repeat(40)
const generationHash = 'b'.repeat(64)
const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55449/bayn_broker_observations_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    PostgresClientLive({
      operationTimeoutMs: 5000,
      postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
    }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
const observationStore = (
  sql: PgClient.PgClient,
  overrides: { account?: string; revision?: string; cache?: typeof cacheFixture.cache } = {},
) =>
  makeBrokerObservationStore(
    sql,
    overrides.account ?? accountId,
    overrides.revision ?? revision,
    60_000,
    overrides.cache ?? cacheFixture.cache,
  )

const cacheReadFixture = (sql: PgClient.PgClient) => {
  let reads = 0
  const cache = cacheFixture.cache
  const store = observationStore(sql, {
    cache: {
      ...cache,
      getVersioned: (key, version) => Effect.sync(() => reads++).pipe(Effect.andThen(cache.getVersioned(key, version))),
    },
  })
  return { store, reads: () => reads }
}

const expectCacheNotReadAfterExpiry = (
  readEffects: readonly Effect.Effect<unknown, BrokerReadError>[],
  ticket: BrokerObservationTicket,
  reads: () => number,
) =>
  Effect.gen(function* () {
    const hitsBeforeExpiry = reads()
    // These are read-only adapters. Reuse the same cut at the exact and over-age boundaries.
    for (const ageMs of [60_000, 60_001]) {
      yield* advanceToTicket(ticket, ageMs)
      for (const read of readEffects) {
        const failure = yield* Effect.flip(read)
        expect(failure.kind, `age=${ageMs}`).toBe(BrokerReadErrorKind.Timeout)
        expect(failure.retryable).toBe(true)
        expect(failure.observationFailure).toBeUndefined()
      }
      expect(reads()).toBe(hitsBeforeExpiry)
    }
  })

const futureQuotaDeadline = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{ deadline: number }>`
      SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision + 180000 AS deadline
    `
    if (row === undefined) throw new Error('Missing database clock')
    return Math.ceil(row.deadline)
  })

const claim = (store: ReturnType<typeof makeBrokerObservationStore>, captureId: string = randomUUID()) =>
  store
    .begin(captureId, 0)
    .pipe(
      Effect.flatMap((claim) =>
        claim.status === BrokerObservationClaimStatus.Reserved
          ? Effect.succeed(claim.ticket)
          : Effect.die('Expected a new capture claim'),
      ),
    )
const snapshot = (ticket: BrokerObservationTicket) => observedBrokerSnapshotFixture(accountId, ticket.startedAt)
const sourceEvent = (
  eventId: string,
  receivedAt: string,
  sessionId = `test-${eventId.slice(0, 8)}`,
): BrokerNotification => ({
  _tag: 'SessionReady',
  schemaVersion: 'bayn.broker-notification.v1',
  eventId,
  receivedAt,
  session: {
    identityHash: '1'.repeat(64),
    accountId,
    environment: BrokerEnvironment.Sandbox,
    credentialHash: '2'.repeat(64),
    sessionId,
    sourceRevision: revision,
    verifiedAt: receivedAt,
    authenticatedAt: receivedAt,
    subscribedAt: receivedAt,
  },
})
const tradeSourceEvent = (eventId: string, receivedAt: string, sessionId: string): BrokerNotification => ({
  ...sourceEvent(eventId, receivedAt, sessionId),
  _tag: 'TradeUpdate',
  frameJson: '{"stream":"trade_updates","data":{}}',
})
const activityRef = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`
const activityCursor = (value: number) => value.toString().padStart(26, '0')
const activitySession = {
  identityHash: '1'.repeat(64),
  accountId,
  environment: BrokerEnvironment.Sandbox,
  credentialHash: '2'.repeat(64),
  sessionId: 'durable-activity-session',
  sourceRevision: revision,
  verifiedAt: '2026-11-21T16:00:00.000Z',
  connectedAt: '2026-11-21T16:00:00.000Z',
  requestId: 'durable-activity-request',
} as const
const activityTransportId = (identity: string, cursor: string, contentHash: string) =>
  sha256(`${identity}\nactivity\n${cursor}\n${contentHash}`)
const activityReceivedAt = (sequence: number) => `2026-11-21T16:00:0${sequence}.500Z`

const activityFixture = (
  sequence: number,
  reference: number,
  activityType: string,
  fields: Readonly<Record<string, unknown>>,
  previous?: number,
): BrokerActivityEvent => {
  const sourceEventId = activityCursor(sequence)
  const refId = activityRef(reference)
  const previousRefId = previous === undefined ? undefined : activityRef(previous)
  const activityJson = JSON.stringify({
    activity_type: activityType,
    event_id: sourceEventId,
    ref_id: refId,
    ...(previousRefId === undefined ? {} : { previous_id: previousRefId }),
    ...fields,
  })
  const contentHash = sha256(activityJson)
  return {
    _tag: 'Event',
    schemaVersion: brokerActivityVersion,
    eventId: activityTransportId(activitySession.identityHash, sourceEventId, contentHash),
    session: activitySession,
    receivedAt: activityReceivedAt(sequence),
    sourceEventId,
    contentHash,
    refId,
    ...(previousRefId === undefined ? {} : { previousRefId }),
    activityType,
    activityJson,
  }
}

const activityEvent = (
  sequence: number,
  reference: number,
  executionType: 'fill' | 'trade_correct' | 'trade_bust',
  previous?: number,
  orderReference = 99,
) =>
  activityFixture(
    sequence,
    reference,
    'TRD',
    {
      executed_at: `2026-11-21T16:00:0${sequence}.123456789Z`,
      price: String(100 + sequence),
      qty: '1',
      details: {
        order_id: activityRef(orderReference),
        cum_qty: '1',
        leaves_qty: '0',
        symbol: 'AAPL',
        side: 'buy',
        execution_type: executionType,
        order_status: 'filled',
      },
    },
    previous,
  )

const canonicalActivityEvent = (sequence: number, reference: number, netAmount = '100.00') =>
  activityFixture(sequence, reference, 'JNLC', {
    account_id: accountId,
    status: 'executed',
    executed_at: `2026-11-21T16:00:0${sequence}.123456789Z`,
    settle_date: '2026-11-21',
    currency: 'USD',
    net_amount: netAmount,
    details: { system_date: '2026-11-21' },
  })

const nonTradeActivityEvent = (sequence: number, reference: number, activityType: 'FEE' | 'FUTURE_TYPE') =>
  activityFixture(sequence, reference, activityType, {
    account_id: accountId,
    status: 'executed',
    currency: 'USD',
    net_amount: '-0.02',
    details: { system_date: '2026-11-21' },
  })

const activityWithJson = (event: BrokerActivityEvent, activityJson: string): BrokerActivityEvent => {
  const contentHash = sha256(activityJson)
  return {
    ...event,
    activityJson,
    contentHash,
    eventId: activityTransportId(event.session.identityHash, event.sourceEventId, contentHash),
  }
}
const redeliveredActivity = (event: BrokerActivityEvent, sequence: number) => {
  const sourceEventId = activityCursor(sequence)
  return activityWithJson(
    { ...event, sourceEventId, receivedAt: activityReceivedAt(sequence) },
    JSON.stringify({ ...(JSON.parse(event.activityJson) as object), event_id: sourceEventId }),
  )
}
const conflictingSourceActivity = (event: BrokerActivityEvent) =>
  activityWithJson(
    { ...event, receivedAt: activityReceivedAt(8) },
    JSON.stringify({ ...(JSON.parse(event.activityJson) as object), price: '999.99' }),
  )

// Reproduce the old byte-only admission's durable state without altering any retained source witness.
const retainLegacyActivityConflict = (
  sql: PgClient.PgClient,
  original: BrokerActivityEvent,
  replay: BrokerActivityEvent,
) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO broker_activity_source_conflicts(
      account_id,source_event_id,retained_source_event_hash,conflicting_source_event_hash,
      transport_event_id,source_revision,session_id,request_id,received_at,activity_json
    ) VALUES (
      ${accountId},${original.sourceEventId},${original.contentHash},${replay.contentHash},
      ${replay.eventId},${revision},${replay.session.sessionId},${replay.session.requestId},
      ${replay.receivedAt}::timestamptz,${replay.activityJson}
    )`
    yield* sql`UPDATE broker_activity_cursors SET fill_fee_complete = false,
      session_id = NULL, request_id = NULL, heartbeat_at = NULL WHERE account_id = ${accountId}`
    yield* sql`UPDATE broker_observations SET generation = generation + 1, available = false
      WHERE account_id = ${accountId}`
  })
const activityCatchup = (
  events: readonly BrokerActivityEvent[],
  replayUntilId = events.at(-1)?.sourceEventId ?? activityCursor(0),
): BrokerActivityCatchupComplete => {
  const cursor = events.at(-1)?.sourceEventId ?? null
  const replayFromId = activityCursor(0)
  const evidence = brokerActivityPrefixEvidence(
    events.map(({ sourceEventId, contentHash: sourceEventHash }) => ({ sourceEventId, sourceEventHash })),
  )
  const rangeRequestHash = brokerActivityRangeRequestHash({
    identityHash: activitySession.identityHash,
    sessionId: activitySession.sessionId,
    requestId: activitySession.requestId,
    replayFromId,
    replayUntilId,
  })
  const completionHash = brokerActivityCompletionHash({ rangeRequestHash, cursor, ...evidence })
  const receivedAt = '2026-11-21T16:00:09.000Z'
  return {
    _tag: 'CatchupComplete',
    schemaVersion: brokerActivityVersion,
    eventId: sha256(
      `${activitySession.identityHash}\nactivity-catchup\n${activitySession.sessionId}\n${cursor ?? 'empty'}\n${replayFromId}\n${replayUntilId}\n${evidence.eventCount}\n${evidence.prefixHash}\n${rangeRequestHash}\n${completionHash}\n${receivedAt}`,
    ),
    session: activitySession,
    receivedAt,
    cursor,
    replayFromId,
    replayUntilId,
    ...evidence,
    rangeRequestHash,
    completionHash,
  }
}
const accepted = <A>(result: unknown): A => {
  if (
    typeof result !== 'object' ||
    result === null ||
    !('_tag' in result) ||
    result._tag !== 'Accepted' ||
    !('receipt' in result)
  )
    throw new Error('Expected accepted broker activity persistence')
  return result.receipt as A
}
const activityHeartbeat = (cursor: string | null): BrokerActivityHeartbeat => {
  const receivedAt = new Date().toISOString()
  return {
    _tag: 'Heartbeat',
    schemaVersion: brokerActivityVersion,
    eventId: sha256(
      `${activitySession.identityHash}\nactivity-heartbeat\n${activitySession.sessionId}\n${cursor ?? 'empty'}\n${receivedAt}`,
    ),
    session: activitySession,
    receivedAt,
    cursor,
  }
}
const advanceToTicket = (ticket: BrokerObservationTicket, delta = 0) =>
  TestClock.setTime(Date.parse(ticket.startedAt) + delta)

const publishFresh = (store: ReturnType<typeof makeBrokerObservationStore>) =>
  Effect.gen(function* () {
    const ticket = yield* claim(store)
    yield* advanceToTicket(ticket)
    const value = snapshot(ticket)
    yield* store.publish(ticket, value, 0)
    return { ticket, value }
  })

const readWithPendingFences = <A, E>(read: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const result = yield* read.pipe(Effect.result, Effect.provideService(Tracer.Tracer, tracer))
    const fence = spans.find((span) => span.name === 'bayn.broker.observation.fence')
    const attributes = Object.fromEntries(
      [...(fence?.attributes ?? [])].filter(([key]) => key.startsWith('bayn.broker.observation.pending.')),
    )
    return { result, attributes }
  })

// Exercise the production projection, health pass and both HTTP readiness decisions.
// Ledger/cycle/controller probes are healthy fixtures; no broker or ledger I/O is permitted.
const rolloutReadiness = (sql: PgClient.PgClient, store: ReturnType<typeof makeBrokerObservationStore>) =>
  Effect.gen(function* () {
    const unexpected = () => Effect.die('Rollout readiness must not perform direct broker I/O')
    let directBrokerCalls = 0
    const directBroker = () => Effect.sync(() => directBrokerCalls++).pipe(Effect.andThen(unexpected()))
    const read = yield* makeProjectedBrokerRead({
      account: directBroker(),
      accountConfiguration: directBroker(),
      positions: directBroker(),
      orders: directBroker,
      orderById: directBroker,
      orderByClientId: directBroker,
      assetBySymbol: directBroker,
      feeActivities: directBroker,
      fillActivities: directBroker,
      marketCalendar: directBroker,
    }).pipe(Effect.provideService(BrokerObservations, store))
    const broker = {
      read,
      expectedAccountId: accountId,
      executionEligible: false,
      executionDisabledReason: 'READ_ONLY',
    }
    const controller = { controllerKey: 'a'.repeat(64), planHash: 'c'.repeat(64) }
    const state = yield* Ref.make(
      initialState({
        broker,
        autonomousCycleLoopConfigured: true,
        autonomousCycleLoopOwner: 'Restate',
        executionController: controller,
      }),
    )
    const at = yield* currentUtcInstant
    yield* checkHealth(
      runtimeConfig,
      state,
      {
        postgresql: postgresHealthCheck(sql),
        journal: {
          check: Effect.void,
          post: unexpected,
          verifyAccount: unexpected,
          journalAndReconcile: unexpected,
          checkRun: unexpected,
        },
        cycleObservability: {
          read: () =>
            Effect.succeed({
              current: null,
              last: null,
              unfinishedCycleCount: 0,
              authority: null,
              reconciliation: null,
              mutations: {
                eventCount: 0,
                recoveryFoundCount: 0,
                approvedIntentCount: 0,
                acknowledgedIntentCount: 0,
                unresolvedCount: 0,
                oldestUnresolvedAt: null,
                latestOccurredAt: null,
              },
            }),
        },
      },
      broker,
      undefined,
      { _tag: 'Exact', bindingId: generationHash },
      {
        controllerKey: controller.controllerKey,
        read: () =>
          Effect.succeed({
            operational: {
              schemaVersion: 'bayn.execution-controller-health.v1',
              ...controller,
              sourceRevision: runtimeConfig.build.sourceRevision,
              active: true,
              epoch: 1,
              nextSequence: 2,
              nextDueAt: utcInstantFromEpochMillis(Date.parse(at) + 30_000),
            },
            status: {
              schemaVersion: 1,
              ...controller,
              active: true,
              epoch: 1,
              nextSequence: 2,
              lastSequence: 1,
              lastOutcome: ExecutionControllerOutcome.Waiting,
              lastReceiptHash: 'd'.repeat(64),
              completedAt: at,
              nextDueAt: utcInstantFromEpochMillis(Date.parse(at) + 30_000),
              lastPass: { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: at },
            },
          }),
      },
    )
    expect(directBrokerCalls).toBe(0)
    const current = yield* Ref.get(state)
    const freshness = { nowMs: yield* Clock.currentTimeMillis, leaseMs: runtimeHealthFreshnessLeaseMs(runtimeConfig) }
    return {
      current,
      status: statusReadinessResponseDecision(current, freshness),
      trading: readinessResponseDecision(current, freshness),
      freshness,
    }
  })
const reserve = (sql: PgClient.PgClient, id: string, at: string, occurredAt = at) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
    VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${at}) ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO intents (intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id, decision_hash, policy_hash,
    account_id, client_order_id, symbol, side, order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at)
    VALUES (${id}, 'bayn.execution-intent.v5', ${generationHash}, 'intraday-momentum', ${'c'.repeat(64)}, ${id}, ${'e'.repeat(64)},
      ${accountId}, ${id.slice(0, 32)}, 'AAPL', 'BUY', 'LIMIT', 'DAY', 1000000, 1000000000, 1000000000000, 'PLANNED', ${at}, ${at})`
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO risk_decisions (decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at)
      VALUES (${id}, 'bayn.paper-risk-decision.v1', ${'f'.repeat(64)}, ${id}, ${'e'.repeat(64)}, 'APPROVED', ARRAY[]::text[], ${at}, '2099-01-01T00:00:00Z')`
        yield* sql`UPDATE intents SET risk_decision_id = ${id}, state = 'APPROVED', state_version = 2, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${id}`
      }),
    )
    yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = 3, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${id}`
    yield* sql`INSERT INTO mutation_events (event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type, request_hash, consistency_delay_ms, occurred_at)
    VALUES (${id}, 'bayn.paper-mutation-event.v1', ${id}, ${id}, 1, 'SUBMIT', 'SUBMIT_STARTED', ${'f'.repeat(64)}, 1000, ${occurredAt})`
  })

describePostgres('Durable per-account broker observations', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const schema = makeRuntime(url)
      try {
        await schema.runPromise(postgresMigrations)
      } finally {
        await schema.dispose()
      }
    })
  })
  beforeEach(async () => {
    cacheFixture = valkeyFixture()
    database = await template.clone()
    runtime = makeRuntime(database.url)
  })
  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })
  afterAll(async () => template?.dispose())
  const run = <A>(
    exercise: (
      sql: PgClient.PgClient,
      store: ReturnType<typeof makeBrokerObservationStore>,
    ) => Effect.gen.Return<A, unknown>,
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* exercise(sql, observationStore(sql))
      }).pipe(Effect.provide(TestClock.layer())),
    )

  test('a notification after the final history read fences publication and the prior ready cut before owner delivery', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const first = yield* claim(store)
      yield* advanceToTicket(first)
      expect(yield* store.publish(first, snapshot(first), 0)).toBeDefined()
      expect(yield* store.readState).toEqual(observedBrokerState(snapshot(first)))

      // The complete provider history has already been read; ingress arrives before its SQL publication.
      const second = yield* claim(store)
      yield* advanceToTicket(second)
      const capturedBeforeNotification = snapshot(second)
      const receipt = sourceEvent('d'.repeat(64), utcInstantFromEpochMillis(Date.parse(first.startedAt) - 10_000))
      expect(yield* store.recordNotification(receipt)).toEqual({ covered: false })
      expect(yield* store.isSessionBoundaryCovered(receipt.session.sessionId)).toBe(false)
      expect(yield* store.publish(second, capturedBeforeNotification, 0)).toBeUndefined()
      expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      yield* store.failed(second, 0)

      const next = yield* claim(store)
      yield* advanceToTicket(next)
      expect(yield* store.publish(next, snapshot(next), 0)).toBeDefined()
      expect(yield* store.isSessionBoundaryCovered(receipt.session.sessionId)).toBe(false)
      yield* (yield* store.readForReconciliation).complete
      expect(yield* store.isSessionBoundaryCovered(receipt.session.sessionId)).toBe(true)
      expect(yield* store.readState).toEqual(observedBrokerState(snapshot(next)))
      expect(yield* store.recordNotification({ ...receipt, receivedAt: next.startedAt })).toEqual({ covered: true })
      const retained = yield* sql`SELECT event_id, source_revision,
          to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "receivedAt",
          recorded_at > ${second.startedAt}::timestamptz AS "arrivedDuringCapture"
          FROM broker_source_events WHERE account_id = ${accountId}`
      expect(retained).toEqual([
        {
          event_id: receipt.eventId,
          source_revision: revision,
          receivedAt: receipt.receivedAt,
          arrivedDuringCapture: true,
        },
      ])
    }))

  test('concurrent republication retains one receipt and a foreign account cannot revoke a canonical cut', async () =>
    run(function* (sql, store) {
      const receipt = sourceEvent('e'.repeat(64), '2026-11-01T00:00:00.000Z')
      const records = yield* Effect.all([store.recordNotification(receipt), store.recordNotification(receipt)], {
        concurrency: 2,
      })
      expect(records).toEqual([{ covered: false }, { covered: false }])
      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      const foreign = observationStore(sql, { account: 'another-account' })
      expect(yield* foreign.recordNotification(receipt)).toEqual({ covered: false })
      expect(yield* store.readState).toEqual(observedBrokerState(snapshot(ticket)))
      expect(yield* store.recordNotification(receipt)).toEqual({ covered: true })
      expect(
        yield* sql`SELECT account_id, COUNT(*)::integer AS count FROM broker_source_events GROUP BY account_id ORDER BY account_id`,
      ).toEqual([
        { account_id: 'another-account', count: 1 },
        { account_id: accountId, count: 1 },
      ])
    }))

  test('financial reconciliation, not snapshot publication, opens a replacement stream session', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      const firstBoundary = sourceEvent('1'.repeat(64), '2026-11-21T00:00:00.000Z', 'first-session')
      expect(yield* store.recordNotification(firstBoundary)).toEqual({ covered: false })
      const first = yield* claim(store)
      yield* advanceToTicket(first)
      expect(yield* store.publish(first, snapshot(first), 0)).toBeDefined()

      const firstRead = yield* store.readForReconciliation
      const staleCompletion = firstRead.complete
      expect(yield* store.isSessionBoundaryCovered(firstBoundary.session.sessionId)).toBe(false)
      yield* firstRead.complete
      expect(yield* store.isSessionBoundaryCovered(firstBoundary.session.sessionId)).toBe(true)

      const replacementBoundary = sourceEvent('2'.repeat(64), '2026-11-21T00:00:01.000Z', 'replacement-session')
      expect(yield* store.recordNotification(replacementBoundary)).toEqual({ covered: false })
      yield* staleCompletion
      expect(yield* store.isSessionBoundaryCovered(replacementBoundary.session.sessionId)).toBe(false)

      const replacement = yield* claim(store)
      yield* advanceToTicket(replacement)
      expect(yield* store.publish(replacement, snapshot(replacement), 0)).toBeDefined()
      const replacementRead = yield* store.readForReconciliation
      expect(yield* store.isSessionBoundaryCovered(replacementBoundary.session.sessionId)).toBe(false)
      yield* replacementRead.complete
      expect(yield* store.isSessionBoundaryCovered(replacementBoundary.session.sessionId)).toBe(true)
    }))

  test('new-revision ingress revokes the predecessor cut before Restate ownership handoff', async () =>
    run(function* (sql, predecessor) {
      yield* predecessor.activate(0)
      const published = yield* claim(predecessor)
      yield* advanceToTicket(published)
      expect(yield* predecessor.publish(published, snapshot(published), 0)).toBeDefined()

      const stale = yield* claim(predecessor)
      yield* advanceToTicket(stale)
      const successorRevision = 'b'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const notification = sourceEvent('5'.repeat(64), stale.startedAt)
      const successorNotification = {
        ...notification,
        session: { ...notification.session, sourceRevision: successorRevision },
      }
      expect(yield* successor.recordNotification(successorNotification)).toEqual({ covered: false })
      expect(
        yield* sql`SELECT source_revision,available,generation FROM broker_observations
            WHERE account_id = ${accountId}`,
      ).toEqual([{ source_revision: revision, available: false, generation: stale.generation + 1 }])
      expect(Result.isFailure(yield* predecessor.readState.pipe(Effect.result))).toBe(true)
      expect(yield* predecessor.publish(stale, snapshot(stale), 0)).toBeUndefined()

      yield* successor.activate(0)
      const recovered = yield* claim(successor)
      yield* advanceToTicket(recovered)
      expect(yield* successor.publish(recovered, snapshot(recovered), 0)).toBeDefined()
      expect(yield* successor.isNotificationCovered(successorNotification.eventId)).toBe(true)
      expect(yield* successor.readState).toEqual(observedBrokerState(snapshot(recovered)))
    }))

  test('new-revision ingress fences an unavailable predecessor capture exactly once', async () =>
    run(function* (sql, predecessor) {
      yield* predecessor.activate(0)
      const inFlight = yield* claim(predecessor)
      yield* advanceToTicket(inFlight)
      const successorRevision = 'b'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const notification = sourceEvent('6'.repeat(64), inFlight.startedAt)
      const successorNotification = {
        ...notification,
        session: { ...notification.session, sourceRevision: successorRevision },
      }

      expect(yield* successor.recordNotification(successorNotification)).toEqual({ covered: false })
      const [{ generation }] = yield* sql`SELECT generation FROM broker_observations WHERE account_id = ${accountId}`
      expect(generation).toBe(inFlight.generation + 1)
      expect(yield* predecessor.publish(inFlight, snapshot(inFlight), 0)).toBeUndefined()
      expect(yield* successor.recordNotification(successorNotification)).toEqual({ covered: false })
      expect(yield* sql`SELECT generation FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation },
      ])
    }))

  test('replays the first immutable source projection receipt instead of recomputing it', async () =>
    run(function* (sql, store) {
      const event = sourceEvent('6'.repeat(64), '2026-11-01T00:00:00.000Z')
      yield* store.recordNotification(event)
      expect(yield* store.readNotification(event.eventId)).toEqual(event)
      expect(yield* store.readProjectionBacklog).toMatchObject({ pending: 1 })
      expect(yield* observationStore(sql, { revision: 'b'.repeat(40) }).readProjectionBacklog).toMatchObject({
        pending: 1,
      })

      const first = {
        _tag: 'Projected',
        eventId: event.eventId,
        observedAt: event.receivedAt,
        orderEventId: '3'.repeat(64),
        fillEventId: '4'.repeat(64),
      } as const
      const retained = yield* store.recordProjection(first)
      expect(retained).toEqual(first)
      expect(yield* store.readSourceProjection(event.eventId)).toEqual(retained)
      expect(yield* store.readProjectionBacklog).toEqual({ pending: 0, oldestPendingSeconds: 0 })

      expect(
        yield* store.recordProjection({
          _tag: 'ReconcileRequired',
          eventId: event.eventId,
          observedAt: event.receivedAt,
          reason: BrokerStreamReconciliationReason.ProjectionConflict,
        }),
      ).toEqual(retained)
      expect(
        Result.isFailure(
          yield* sql`UPDATE broker_source_event_projections SET reason = 'INVALID_FRAME'
              WHERE account_id = ${accountId} AND event_id = ${event.eventId}`.pipe(Effect.result),
        ),
      ).toBe(true)
    }))

  test('durably resumes the activity prefix and applies correction and bust reversal without replica history', async () =>
    run(function* (sql, store) {
      const original = activityEvent(1, 1, 'fill')
      const originalReceipt = accepted<BrokerActivityReceipt>(
        yield* store.recordActivity(original, projectBrokerActivity(original)),
      )
      expect(originalReceipt).toMatchObject({ cursor: original.sourceEventId, replayed: false, projection: 'Fill' })
      expect(
        accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([original]))),
      ).toEqual({
        cursor: original.sourceEventId,
        caughtUp: true,
        replayFromId: activityCursor(0),
        replayUntilId: original.sourceEventId,
        completionHash: activityCatchup([original]).completionHash,
        fillFeeComplete: true,
        sourceRevision: revision,
      })
      expect(
        accepted<BrokerActivityHeartbeatReceipt>(
          yield* store.recordActivityHeartbeat(activityHeartbeat(original.sourceEventId)),
        ),
      ).toEqual({
        cursor: original.sourceEventId,
        caughtUp: true,
        replayFromId: activityCursor(0),
        replayUntilId: original.sourceEventId,
        completionHash: activityCatchup([original]).completionHash,
        fillFeeComplete: true,
        sourceRevision: revision,
        activated: true,
      })
      expect((yield* store.readAccountActivity).fills.map(({ value }) => value.priceAtoms)).toEqual(['101000000000'])
      yield* sql`UPDATE broker_activity_cursors SET heartbeat_at = clock_timestamp() - interval '2 minutes'
          WHERE account_id = ${accountId}`
      expect(Result.isFailure(yield* store.readAccountActivity.pipe(Effect.result))).toBe(true)
      expect(
        accepted<BrokerActivityHeartbeatReceipt>(
          yield* store.recordActivityHeartbeat(activityHeartbeat(original.sourceEventId)),
        ),
      ).toMatchObject({ activated: false })
      expect((yield* store.readAccountActivity).fills).toHaveLength(1)

      const correction = activityEvent(2, 2, 'trade_correct', 1)
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(correction, projectBrokerActivity(correction))),
      ).toMatchObject({
        cursor: correction.sourceEventId,
        projection: 'Fill',
      })
      const corrected = yield* store.readAccountActivity
      expect(corrected.fills.map(({ value }) => [value.activityId, value.priceAtoms])).toEqual([
        [`20261121110002123::${activityRef(2)}`, '102000000000'],
      ])

      const bust = activityEvent(3, 3, 'trade_bust', 2)
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(bust, projectBrokerActivity(bust))),
      ).toMatchObject({
        cursor: bust.sourceEventId,
        projection: 'Bust',
      })
      expect((yield* store.readAccountActivity).fills).toEqual([])
      expect(accepted<BrokerActivityCursorState>(yield* store.readActivityCursor)).toEqual({
        cursor: bust.sourceEventId,
        caughtUp: true,
        replayFromId: activityCursor(0),
        replayUntilId: original.sourceEventId,
        completionHash: activityCatchup([original]).completionHash,
        fillFeeComplete: true,
        sourceRevision: revision,
      })

      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(bust, projectBrokerActivity(bust))),
      ).toMatchObject({
        cursor: bust.sourceEventId,
        replayed: true,
        projection: 'Bust',
      })
      expect(
        yield* sql`SELECT source_event_id,outcome,ref_id::text AS ref_id,previous_ref_id::text AS previous_ref_id
            FROM broker_activity_event_projections WHERE account_id = ${accountId}
            ORDER BY source_event_id COLLATE "C"`,
      ).toEqual([
        { source_event_id: activityCursor(1), outcome: 'FILL', ref_id: activityRef(1), previous_ref_id: null },
        {
          source_event_id: activityCursor(2),
          outcome: 'FILL',
          ref_id: activityRef(2),
          previous_ref_id: activityRef(1),
        },
        {
          source_event_id: activityCursor(3),
          outcome: 'BUST',
          ref_id: activityRef(3),
          previous_ref_id: activityRef(2),
        },
      ])
      expect(
        Result.isFailure(
          yield* sql`UPDATE broker_activity_events SET activity_json = activity_json
              WHERE account_id = ${accountId} AND source_event_id = ${original.sourceEventId}`.pipe(Effect.result),
        ),
      ).toBe(true)
      expect(
        yield* sql`SELECT activity_json AS "activityJson" FROM broker_activity_events
            WHERE account_id = ${accountId} AND source_event_id = ${original.sourceEventId}`,
      ).toEqual([{ activityJson: original.activityJson }])
    }))

  test('each fresh financial activity atomically revokes the observation generation while exact replay is inert', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const published = yield* claim(store)
      yield* advanceToTicket(published)
      expect(yield* store.publish(published, snapshot(published), 0)).toBeDefined()

      const inFlight = yield* claim(store)
      yield* advanceToTicket(inFlight)
      const staleReconciliation = yield* store.readForReconciliation
      const original = activityEvent(1, 1, 'fill')
      const events = [
        original,
        redeliveredActivity(original, 2),
        nonTradeActivityEvent(3, 4, 'FEE'),
        activityEvent(4, 2, 'trade_correct', 1),
        activityEvent(5, 3, 'trade_bust', 2),
        canonicalActivityEvent(6, 5),
        activityEvent(7, 1, 'fill'),
        nonTradeActivityEvent(8, 6, 'FUTURE_TYPE'),
      ]

      for (const event of events) {
        const [before] = yield* sql<{ generation: number }>`SELECT generation FROM broker_observations
            WHERE account_id = ${accountId}`
        if (before === undefined) throw new Error('Missing broker observation owner')
        const first = accepted<BrokerActivityReceipt>(yield* store.recordActivity(event, projectBrokerActivity(event)))
        expect(first.replayed).toBe(false)
        const [revoked] = yield* sql<{ generation: number; available: boolean }>`SELECT generation,available
            FROM broker_observations WHERE account_id = ${accountId}`
        expect(revoked).toEqual({ generation: before.generation + 1, available: false })
        expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)

        expect(
          accepted<BrokerActivityReceipt>(yield* store.recordActivity(event, projectBrokerActivity(event))),
        ).toMatchObject({ replayed: true })
        const [replayed] = yield* sql<{ generation: number; available: boolean }>`SELECT generation,available
            FROM broker_observations WHERE account_id = ${accountId}`
        expect(replayed).toEqual(revoked)
      }

      expect(yield* store.publish(inFlight, snapshot(inFlight), 0)).toBeUndefined()
      yield* staleReconciliation.complete
      const [final] = yield* sql<{ reconciled: boolean }>`SELECT
          financial_reconciliation_fence_at IS NOT NULL AS reconciled
          FROM broker_observations WHERE account_id = ${accountId}`
      expect(final).toEqual({ reconciled: false })
    }))

  test.each(['whitespace', 'key order', 'string escape', 'exact decimal spelling'] as const)(
    'accepts a full-content-equivalent live replay with %s and preserves the original bytes',
    async (representation) =>
      run(function* (sql, store) {
        yield* store.activate(0)
        const base = activityEvent(1, 1, 'fill')
        const original =
          representation === 'exact decimal spelling'
            ? activityWithJson(base, `${base.activityJson.slice(0, -1)},"exact":9007199254740992.1234567890123456789}`)
            : base
        const replayJson =
          representation === 'whitespace'
            ? JSON.stringify(JSON.parse(original.activityJson), null, 2)
            : representation === 'key order'
              ? JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(original.activityJson)).reverse()))
              : representation === 'string escape'
                ? original.activityJson.replace('AAPL', '\\u0041APL')
                : original.activityJson.replace(
                    '9007199254740992.1234567890123456789',
                    '9007199254740992.123456789012345678900',
                  )
        const replay = activityWithJson(original, replayJson)
        expect(replay.contentHash).not.toBe(original.contentHash)
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
        accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([original])))
        const before = yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`
        expect(
          accepted<BrokerActivityReceipt>(yield* store.recordActivity(replay, projectBrokerActivity(replay))),
        ).toMatchObject({ replayed: true, projection: 'Fill', fillFeeComplete: true })
        expect(
          yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`,
        ).toEqual(before)
        expect(
          yield* sql`SELECT source_event_hash,activity_json FROM broker_activity_events WHERE account_id = ${accountId}`,
        ).toEqual([{ source_event_hash: original.contentHash, activity_json: original.activityJson }])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM broker_activity_event_projections WHERE account_id = ${accountId}`,
        ).toEqual([{ count: 1 }])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM broker_activity_source_conflicts WHERE account_id = ${accountId}`,
        ).toEqual([{ count: 0 }])
      }),
  )

  test.each([
    ['nested unknown field', '{"nested":{"code":"A"}}', '{"nested":{"code":"B"}}'],
    ['large integer', '9007199254740992', '9007199254740993'],
    ['precise decimal', '9007199254740992.1234567890123456789', '9007199254740992.1234567890123456790'],
    ['JSON value type', '1', '"1"'],
    ['null versus missing', 'null', undefined],
    ['array order', '[1,2]', '[2,1]'],
  ] as const)('rejects changed complete source content: %s', async (_name, first, changed) =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const base = activityEvent(1, 1, 'fill')
      const original = activityWithJson(base, `${base.activityJson.slice(0, -1)},"unprojected":${first}}`)
      const conflict = activityWithJson(
        original,
        changed === undefined ? base.activityJson : `${base.activityJson.slice(0, -1)},"unprojected":${changed}}`,
      )
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
      expect(yield* store.recordActivity(conflict, projectBrokerActivity(conflict))).toEqual({
        _tag: 'SourceConflict',
        eventId: conflict.eventId,
      })
      expect(
        yield* sql`SELECT source_event_hash,activity_json FROM broker_activity_events WHERE account_id = ${accountId}`,
      ).toEqual([{ source_event_hash: original.contentHash, activity_json: original.activityJson }])
      expect(accepted<BrokerActivityCursorState>(yield* store.readActivityCursor).fillFeeComplete).toBe(false)
    }),
  )

  test('a fresh heartbeat repairs only historical equivalent conflicts once without changing raw or coverage evidence', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const original = activityEvent(1, 1, 'fill')
      const fee = nonTradeActivityEvent(2, 2, 'FEE')
      for (const event of [original, fee])
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(event, projectBrokerActivity(event)))
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([original, fee])))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* store.recordActivityHeartbeat(activityHeartbeat(fee.sourceEventId)),
      )
      const replay = activityWithJson(original, JSON.stringify(JSON.parse(original.activityJson), null, 2))
      yield* retainLegacyActivityConflict(sql, original, replay)
      const sourceRows =
        yield* sql`SELECT * FROM broker_activity_events WHERE account_id = ${accountId} ORDER BY source_event_id`
      const projectionRows =
        yield* sql`SELECT * FROM broker_activity_event_projections WHERE account_id = ${accountId} ORDER BY source_event_id`
      const conflicts = yield* sql`SELECT * FROM broker_activity_source_conflicts WHERE account_id = ${accountId}`
      const coverage = yield* sql`SELECT * FROM broker_activity_coverage_receipts WHERE account_id = ${accountId}`
      const cursorProof =
        yield* sql`SELECT last_source_event_id,last_source_event_hash,coverage_status,replay_from_id,replay_until_id,
          bootstrap_event_count,bootstrap_prefix_hash,range_request_hash,completion_hash FROM broker_activity_cursors WHERE account_id = ${accountId}`
      const [before] = yield* sql<{
        generation: number
      }>`SELECT generation FROM broker_observations WHERE account_id = ${accountId}`
      if (before === undefined) throw new Error('Missing broker observation owner')
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(replay, projectBrokerActivity(replay))),
      ).toMatchObject({
        replayed: true,
        fillFeeComplete: false,
      })
      const heartbeat = activityHeartbeat(fee.sourceEventId)
      expect(accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(heartbeat))).toMatchObject({
        activated: true,
        fillFeeComplete: true,
        caughtUp: true,
        cursor: fee.sourceEventId,
      })
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])
      expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)
      expect(accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(heartbeat))).toMatchObject({
        activated: false,
        fillFeeComplete: true,
      })
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])
      const cut = yield* store.readAccountActivity
      expect(cut.fills).toHaveLength(1)
      expect([...cut.feeCounts.values()]).toEqual([1])
      expect(
        yield* sql`SELECT * FROM broker_activity_events WHERE account_id = ${accountId} ORDER BY source_event_id`,
      ).toEqual(sourceRows)
      expect(
        yield* sql`SELECT * FROM broker_activity_event_projections WHERE account_id = ${accountId} ORDER BY source_event_id`,
      ).toEqual(projectionRows)
      expect(yield* sql`SELECT * FROM broker_activity_source_conflicts WHERE account_id = ${accountId}`).toEqual(
        conflicts,
      )
      expect(yield* sql`SELECT * FROM broker_activity_coverage_receipts WHERE account_id = ${accountId}`).toEqual(
        coverage,
      )
      expect(
        yield* sql`SELECT last_source_event_id,last_source_event_hash,coverage_status,replay_from_id,replay_until_id,
          bootstrap_event_count,bootstrap_prefix_hash,range_request_hash,completion_hash FROM broker_activity_cursors WHERE account_id = ${accountId}`,
      ).toEqual(cursorProof)
      expect(
        Result.isFailure(
          yield* sql`UPDATE broker_activity_source_conflicts SET activity_json = activity_json
          WHERE account_id = ${accountId}`.pipe(Effect.result),
        ),
      ).toBe(true)
    }))

  test('repair from an old authenticated heartbeat cannot make the activity view readable', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const original = activityEvent(1, 1, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([original])))
      const replay = activityWithJson(original, JSON.stringify(JSON.parse(original.activityJson), null, 2))
      yield* retainLegacyActivityConflict(sql, original, replay)
      const heartbeat = activityHeartbeat(original.sourceEventId)
      const receivedAt = new Date(Date.parse(heartbeat.receivedAt) - 120_000).toISOString()
      const old = {
        ...heartbeat,
        receivedAt,
        eventId: sha256(
          `${heartbeat.session.identityHash}\nactivity-heartbeat\n${heartbeat.session.sessionId}\n${heartbeat.cursor}\n${receivedAt}`,
        ),
      }
      expect(accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(old)).fillFeeComplete).toBe(
        true,
      )
      expect(Result.isFailure(yield* store.readAccountActivity.pipe(Effect.result))).toBe(true)
      expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)
      accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(heartbeat))
      expect((yield* store.readAccountActivity).fills).toHaveLength(1)
      expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)
    }))

  test.each([
    'genuine conflict',
    'unsupported projection',
    'poisoned coverage',
    'retired revision',
    'cursor mismatch',
  ] as const)('equivalent historical conflicts cannot repair %s', async (blocker) =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const original = activityEvent(1, 1, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
      const boundary = activityCatchup([original])
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(boundary))
      const replay = activityWithJson(original, JSON.stringify(JSON.parse(original.activityJson), null, 2))
      yield* retainLegacyActivityConflict(sql, original, replay)
      let cursor = original.sourceEventId
      if (blocker === 'genuine conflict') {
        const changed = conflictingSourceActivity(original)
        expect((yield* store.recordActivity(changed, projectBrokerActivity(changed)))._tag).toBe('SourceConflict')
      }
      if (blocker === 'unsupported projection') {
        const unsupported = nonTradeActivityEvent(2, 2, 'FUTURE_TYPE')
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(unsupported, projectBrokerActivity(unsupported)))
        cursor = unsupported.sourceEventId
      }
      if (blocker === 'poisoned coverage') {
        expect(
          (yield* store.recordActivityCatchup({ ...boundary, eventId: 'f'.repeat(64), prefixHash: 'f'.repeat(64) }))
            ._tag,
        ).toBe('CoverageConflict')
        accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(boundary))
      }
      const heartbeat = activityHeartbeat(cursor)
      if (blocker === 'retired revision') {
        const retiredRevision = 'b'.repeat(40)
        const retired = observationStore(sql, { revision: retiredRevision })
        expect(
          yield* retired.recordActivityHeartbeat({
            ...heartbeat,
            session: { ...heartbeat.session, sourceRevision: retiredRevision },
          }),
        ).toEqual({
          _tag: 'RetiredRevision',
          activeSourceRevision: revision,
        })
      } else if (blocker === 'cursor mismatch') {
        const mismatch = activityHeartbeat(activityCursor(9))
        expect(yield* store.recordActivityHeartbeat(mismatch)).toEqual({
          _tag: 'HeartbeatConflict',
          eventId: mismatch.eventId,
        })
      } else {
        expect(
          accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(heartbeat)).fillFeeComplete,
        ).toBe(false)
      }
      expect(accepted<BrokerActivityCursorState>(yield* store.readActivityCursor).fillFeeComplete).toBe(false)
      expect(Result.isFailure(yield* store.readAccountActivity.pipe(Effect.result))).toBe(true)
    }),
  )

  test('rejects pre-catchup, stale, and poisoned heartbeats terminally without retrying or mutating healthy state and recovers after restart', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const identityHash = activitySession.identityHash
      const invokeHeartbeat = (heartbeat: BrokerActivityHeartbeat) => {
        let attempts = 0
        const deliveries: unknown[] = []
        const obj = makeBaynBrokerActivities(
          {
            controllerKey: identityHash,
            sourceRevision: revision,
            maxAgeMs: 60_000,
            freshnessLeadMs: 30_000,
            operationTimeoutMs: 30_000,
          },
          {
            verify: (candidate) => Result.succeed(candidate as BrokerActivityHeartbeat),
            cursor: () => runtime.runPromise(store.readActivityCursor),
            record: () => Promise.reject(new Error('unexpected record')),
            completeCatchup: () => Promise.reject(new Error('unexpected catchup')),
            heartbeat: (_signal, ev) => runtime.runPromise(store.recordActivityHeartbeat(ev)),
          },
        )
        const handlers = (
          obj as unknown as {
            object: { heartbeat: (ctx: ObjectContext, candidate: unknown) => Promise<unknown> }
          }
        ).object
        const ctx = {
          key: identityHash,
          request: () => ({ attemptCompletedSignal: new AbortController().signal }),
          run: async (name: string, action: () => Promise<unknown>) => {
            if (name === 'retain broker activity heartbeat') attempts += 1
            return action()
          },
          genericSend: (delivery: unknown) => deliveries.push(delivery),
        } as unknown as ObjectContext
        return Effect.tryPromise(() => handlers.heartbeat(ctx, heartbeat)).pipe(
          Effect.result,
          Effect.map((outcome) => ({ outcome, attempts, deliveries })),
        )
      }
      const heartbeatFor = (cursor: string | null, sessionId: string, requestId: string): BrokerActivityHeartbeat => {
        const base = activityHeartbeat(cursor)
        return {
          ...base,
          session: { ...base.session, sessionId, requestId },
          eventId: sha256(
            `${base.session.identityHash}\nactivity-heartbeat\n${sessionId}\n${cursor ?? 'empty'}\n${base.receivedAt}`,
          ),
        }
      }

      // Case A1: absent cursor row
      const absentHb = heartbeatFor(null, 'session-0', 'request-0')
      const absent = yield* invokeHeartbeat(absentHb)
      expect(absent.attempts).toBe(1)
      expect(absent.deliveries).toEqual([])
      expect(Result.isFailure(absent.outcome)).toBe(true)
      if (Result.isFailure(absent.outcome)) {
        expect(absent.outcome.failure.cause).toMatchObject({
          code: 409,
          message: 'broker activity heartbeat does not cover a caught-up durable cursor',
        })
      }
      expect(
        yield* sql`SELECT count(*)::integer AS count FROM broker_activity_cursors WHERE account_id = ${accountId}`,
      ).toEqual([{ count: 0 }])

      // Case A2: UNPROVEN after first activity before catchup
      const e1 = activityEvent(1, 1, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(e1, projectBrokerActivity(e1)))
      const unprovenHb = heartbeatFor(e1.sourceEventId, 'session-1', 'request-1')
      const unproven = yield* invokeHeartbeat(unprovenHb)
      expect(unproven.attempts).toBe(1)
      expect(unproven.deliveries).toEqual([])
      expect(Result.isFailure(unproven.outcome)).toBe(true)
      if (Result.isFailure(unproven.outcome)) {
        expect(unproven.outcome.failure.cause).toMatchObject({
          code: 409,
          message: 'broker activity heartbeat does not cover a caught-up durable cursor',
        })
      }
      expect(
        yield* sql`SELECT coverage_status, session_id, request_id, heartbeat_at FROM broker_activity_cursors WHERE account_id = ${accountId}`,
      ).toEqual([{ coverage_status: 'UNPROVEN', session_id: null, request_id: null, heartbeat_at: null }])

      // Catchup E1, activate S1, advance to E2 on S2, publish broker observation cut
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([e1])))
      const s1Hb = heartbeatFor(e1.sourceEventId, 'session-1', 'request-1')
      expect(accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(s1Hb)).activated).toBe(true)

      const e2 = activityEvent(2, 2, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(e2, projectBrokerActivity(e2)))
      const s2Hb = heartbeatFor(e2.sourceEventId, 'session-2', 'request-2')
      expect(accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(s2Hb)).activated).toBe(true)

      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      const [obsBefore] = yield* sql<{ generation: number; available: boolean }>`
        SELECT generation, available FROM broker_observations WHERE account_id = ${accountId}`
      const [cursorBefore] = yield* sql`
        SELECT last_source_event_id, session_id, request_id, heartbeat_at, fill_fee_complete, coverage_status
        FROM broker_activity_cursors WHERE account_id = ${accountId}`

      // Case B: delayed stale heartbeat (S1, E1) does not disturb S2 or broker observations
      const stale = yield* invokeHeartbeat(heartbeatFor(e1.sourceEventId, 'session-1', 'request-1'))
      expect(stale.attempts).toBe(1)
      expect(stale.deliveries).toEqual([])
      expect(Result.isFailure(stale.outcome)).toBe(true)
      if (Result.isFailure(stale.outcome)) {
        expect(stale.outcome.failure.cause).toMatchObject({
          code: 409,
          message: 'broker activity heartbeat does not cover a caught-up durable cursor',
        })
      }
      expect(yield* sql`SELECT generation, available FROM broker_observations WHERE account_id = ${accountId}`).toEqual(
        [obsBefore],
      )
      expect(
        yield* sql`SELECT last_source_event_id, session_id, request_id, heartbeat_at, fill_fee_complete, coverage_status
          FROM broker_activity_cursors WHERE account_id = ${accountId}`,
      ).toEqual([cursorBefore])
      expect((yield* store.readAccountActivity).fills).toHaveLength(2)

      // Case C: poisoned coverage rejects queued heartbeat terminally, then restart recovery restores readiness
      const validCatchup = activityCatchup([e1, e2])
      expect(
        (yield* store.recordActivityCatchup({ ...validCatchup, eventId: 'f'.repeat(64), prefixHash: 'f'.repeat(64) }))
          ._tag,
      ).toBe('CoverageConflict')
      const poisoned = yield* invokeHeartbeat(heartbeatFor(e2.sourceEventId, 'session-2', 'request-2'))
      expect(poisoned.attempts).toBe(1)
      expect(poisoned.deliveries).toEqual([])
      expect(Result.isFailure(poisoned.outcome)).toBe(true)
      if (Result.isFailure(poisoned.outcome)) {
        expect(poisoned.outcome.failure.cause).toMatchObject({
          code: 409,
          message: 'broker activity heartbeat does not cover a caught-up durable cursor',
        })
      }

      const recoveryCursor = accepted<BrokerActivityCursorState>(yield* store.readActivityCursor)
      expect(recoveryCursor.caughtUp).toBe(false)
      expect(recoveryCursor.cursor).toBe(e2.sourceEventId)
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(validCatchup))
      const s3Hb = heartbeatFor(e2.sourceEventId, 'session-3', 'request-3')
      expect(accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(s3Hb)).activated).toBe(true)
      expect((yield* store.readAccountActivity).fills).toHaveLength(2)
    }))

  test('retains authenticated source equivocation, poisons readiness once and preserves the original event', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const original = activityEvent(1, 1, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([original])))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* store.recordActivityHeartbeat(activityHeartbeat(original.sourceEventId)),
      )
      const published = yield* claim(store)
      yield* advanceToTicket(published)
      expect(yield* store.publish(published, snapshot(published), 0)).toBeDefined()

      const [before] = yield* sql<{ generation: number }>`SELECT generation FROM broker_observations
          WHERE account_id = ${accountId}`
      if (before === undefined) throw new Error('Missing broker observation owner')
      const conflict = conflictingSourceActivity(original)
      expect(yield* store.recordActivity(conflict, projectBrokerActivity(conflict))).toEqual({
        _tag: 'SourceConflict',
        eventId: conflict.eventId,
      })
      expect(
        yield* sql`SELECT retained_source_event_hash,conflicting_source_event_hash,transport_event_id
            FROM broker_activity_source_conflicts WHERE account_id = ${accountId}`,
      ).toEqual([
        {
          retained_source_event_hash: original.contentHash,
          conflicting_source_event_hash: conflict.contentHash,
          transport_event_id: conflict.eventId,
        },
      ])
      expect(
        yield* sql`SELECT source_event_hash,activity_json FROM broker_activity_events
            WHERE account_id = ${accountId} AND source_event_id = ${original.sourceEventId}`,
      ).toEqual([{ source_event_hash: original.contentHash, activity_json: original.activityJson }])
      expect(
        yield* sql`SELECT coverage_status,fill_fee_complete,session_id,request_id,heartbeat_at
            FROM broker_activity_cursors WHERE account_id = ${accountId}`,
      ).toEqual([
        {
          coverage_status: 'COMPLETE',
          fill_fee_complete: false,
          session_id: null,
          request_id: null,
          heartbeat_at: null,
        },
      ])
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])

      expect(yield* store.recordActivity(conflict, projectBrokerActivity(conflict))).toEqual({
        _tag: 'SourceConflict',
        eventId: conflict.eventId,
      })
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])
    }))

  test('retains independently recomputed coverage evidence and poisons a false completion idempotently', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const original = activityEvent(1, 1, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
      const published = yield* claim(store)
      yield* advanceToTicket(published)
      expect(yield* store.publish(published, snapshot(published), 0)).toBeDefined()
      const [before] = yield* sql<{ generation: number }>`SELECT generation FROM broker_observations
          WHERE account_id = ${accountId}`
      if (before === undefined) throw new Error('Missing broker observation owner')

      const valid = activityCatchup([original])
      const prefixHash = 'f'.repeat(64)
      const completionHash = brokerActivityCompletionHash({
        rangeRequestHash: valid.rangeRequestHash,
        cursor: valid.cursor,
        eventCount: valid.eventCount,
        prefixHash,
      })
      const poisoned = {
        ...valid,
        prefixHash,
        completionHash,
        eventId: sha256(
          `${valid.session.identityHash}\nactivity-catchup\n${valid.session.sessionId}\n${valid.cursor ?? 'empty'}\n${valid.replayFromId}\n${valid.replayUntilId}\n${valid.eventCount}\n${prefixHash}\n${valid.rangeRequestHash}\n${completionHash}\n${valid.receivedAt}`,
        ),
      }
      expect(yield* store.recordActivityCatchup(poisoned)).toEqual({
        _tag: 'CoverageConflict',
        eventId: poisoned.eventId,
      })
      expect(
        yield* sql`SELECT status,reason,cursor,replay_from_id,replay_until_id,event_count,prefix_hash,
              observed_cursor,observed_event_count,observed_prefix_hash,
              range_request_hash,observed_range_request_hash,completion_hash,observed_completion_hash
            FROM broker_activity_coverage_receipts WHERE account_id = ${accountId}`,
      ).toEqual([
        {
          status: 'POISONED',
          reason: 'CATCHUP_BOUNDARY_CONFLICT',
          cursor: original.sourceEventId,
          replay_from_id: poisoned.replayFromId,
          replay_until_id: poisoned.replayUntilId,
          event_count: 1n,
          prefix_hash: prefixHash,
          observed_cursor: original.sourceEventId,
          observed_event_count: 1n,
          observed_prefix_hash: valid.prefixHash,
          range_request_hash: valid.rangeRequestHash,
          observed_range_request_hash: valid.rangeRequestHash,
          completion_hash: completionHash,
          observed_completion_hash: valid.completionHash,
        },
      ])
      expect(
        yield* sql`SELECT coverage_status,fill_fee_complete,session_id,heartbeat_at
            FROM broker_activity_cursors WHERE account_id = ${accountId}`,
      ).toEqual([{ coverage_status: 'POISONED', fill_fee_complete: true, session_id: null, heartbeat_at: null }])
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])

      expect(yield* store.recordActivityCatchup(poisoned)).toEqual({
        _tag: 'CoverageConflict',
        eventId: poisoned.eventId,
      })
      expect(yield* sql`SELECT count(*)::integer AS count FROM broker_activity_coverage_receipts`).toEqual([
        { count: 1 },
      ])
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])
      expect(Result.isFailure(yield* store.readAccountActivity.pipe(Effect.result))).toBe(true)
    }))

  test('retains a late publication and poisons the finite range it contradicts idempotently', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const original = activityEvent(1, 1, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
      const boundary = activityCatchup([original], activityCursor(3))
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(boundary))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* store.recordActivityHeartbeat(activityHeartbeat(original.sourceEventId)),
      )
      const published = yield* claim(store)
      yield* advanceToTicket(published)
      expect(yield* store.publish(published, snapshot(published), 0)).toBeDefined()
      const [before] = yield* sql<{ generation: number }>`SELECT generation FROM broker_observations
          WHERE account_id = ${accountId}`
      if (before === undefined) throw new Error('Missing broker observation owner')

      const late = activityEvent(2, 2, 'fill')
      expect(yield* store.recordActivity(late, projectBrokerActivity(late))).toEqual({
        _tag: 'CoverageConflict',
        eventId: late.eventId,
      })
      const observedEvidence = brokerActivityPrefixEvidence(
        [original, late].map(({ sourceEventId, contentHash: sourceEventHash }) => ({
          sourceEventId,
          sourceEventHash,
        })),
      )
      const observedCompletionHash = brokerActivityCompletionHash({
        rangeRequestHash: boundary.rangeRequestHash,
        cursor: late.sourceEventId,
        ...observedEvidence,
      })
      expect(
        yield* sql`SELECT status,reason,cursor,replay_from_id,replay_until_id,event_count,prefix_hash,
              observed_cursor,observed_event_count,observed_prefix_hash,
              range_request_hash,observed_range_request_hash,completion_hash,observed_completion_hash
            FROM broker_activity_coverage_receipts
            WHERE account_id = ${accountId} AND status = 'POISONED'`,
      ).toEqual([
        {
          status: 'POISONED',
          reason: 'LATE_PUBLICATION',
          cursor: original.sourceEventId,
          replay_from_id: boundary.replayFromId,
          replay_until_id: boundary.replayUntilId,
          event_count: 1n,
          prefix_hash: boundary.prefixHash,
          observed_cursor: late.sourceEventId,
          observed_event_count: 2n,
          observed_prefix_hash: observedEvidence.prefixHash,
          range_request_hash: boundary.rangeRequestHash,
          observed_range_request_hash: boundary.rangeRequestHash,
          completion_hash: boundary.completionHash,
          observed_completion_hash: observedCompletionHash,
        },
      ])
      expect(
        yield* sql`SELECT last_source_event_id,coverage_status,fill_fee_complete,session_id,request_id,heartbeat_at
            FROM broker_activity_cursors WHERE account_id = ${accountId}`,
      ).toEqual([
        {
          last_source_event_id: late.sourceEventId,
          coverage_status: 'POISONED',
          fill_fee_complete: true,
          session_id: null,
          request_id: null,
          heartbeat_at: null,
        },
      ])
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])
      expect(yield* store.recordActivity(late, projectBrokerActivity(late))).toEqual({
        _tag: 'CoverageConflict',
        eventId: late.eventId,
      })
      expect(yield* sql`SELECT count(*)::integer AS count FROM broker_activity_coverage_receipts`).toEqual([
        { count: 2 },
      ])
      expect(yield* sql`SELECT generation,available FROM broker_observations WHERE account_id = ${accountId}`).toEqual([
        { generation: before.generation + 1, available: false },
      ])
      expect(Result.isFailure(yield* store.readAccountActivity.pipe(Effect.result))).toBe(true)
    }))

  test('fences retired revision activity before it can create durable evidence', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const retiredRevision = 'b'.repeat(40)
      const retired = observationStore(sql, { revision: retiredRevision })
      const current = activityEvent(1, 1, 'fill')
      const event = { ...current, session: { ...current.session, sourceRevision: retiredRevision } }
      expect(yield* retired.readActivityCursor).toEqual({
        _tag: 'RetiredRevision',
        activeSourceRevision: revision,
      })
      expect(yield* retired.recordActivity(event, projectBrokerActivity(event))).toEqual({
        _tag: 'RetiredRevision',
        activeSourceRevision: revision,
      })
      expect(yield* sql`SELECT count(*)::integer AS count FROM broker_activity_events`).toEqual([{ count: 0 }])
      expect(yield* sql`SELECT count(*)::integer AS count FROM broker_activity_cursors`).toEqual([{ count: 0 }])
    }))

  test('fences successor cursor read before owner activation and admits cursor, ingest, and heartbeat immediately after', async () =>
    run(function* (sql, predecessor) {
      const successorRevision = 'c'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const controllerKey = 'a'.repeat(64)
      const [clockRow] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ nowIso: Schema.String })]))(
        yield* sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "nowIso"`,
      )
      const nowIso = clockRow.nowIso

      // Predecessor owns broker_observations with a caught-up Activity SSE cursor.
      yield* predecessor.activate(0)
      const original = activityEvent(1, 1, 'fill')
      const liveEvent: BrokerActivityEvent = {
        ...original,
        receivedAt: nowIso,
        session: { ...original.session, verifiedAt: nowIso, connectedAt: nowIso },
      }
      accepted<BrokerActivityReceipt>(yield* predecessor.recordActivity(liveEvent, projectBrokerActivity(liveEvent)))
      const catchup = {
        ...activityCatchup([liveEvent]),
        receivedAt: nowIso,
        session: liveEvent.session,
      }
      accepted<BrokerActivityCursorState>(yield* predecessor.recordActivityCatchup(catchup))
      const oldHeartbeat: BrokerActivityHeartbeat = {
        ...activityHeartbeat(liveEvent.sourceEventId),
        receivedAt: nowIso,
        session: liveEvent.session,
      }
      accepted<BrokerActivityHeartbeatReceipt>(yield* predecessor.recordActivityHeartbeat(oldHeartbeat))

      const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
      const makeCtx = () =>
        ({
          key: controllerKey,
          request: () => ({ attemptCompletedSignal: new AbortController().signal }),
          run: async (_name: string, fn: () => Promise<unknown>) => fn(),
          genericSend: () => undefined,
        }) as unknown as ObjectContext
      const successorActivities = (
        makeBaynBrokerActivities(
          {
            controllerKey,
            sourceRevision: successorRevision,
            maxAgeMs: 60_000,
            freshnessLeadMs: 30_000,
            operationTimeoutMs: 30_000,
          },
          {
            verify: (candidate) =>
              Result.succeed(
                candidate as BrokerActivityEvent | BrokerActivityCatchupComplete | BrokerActivityHeartbeat,
              ),
            cursor: () => runEffect(successor.readActivityCursor),
            record: (_signal, ev) => runEffect(successor.recordActivity(ev, projectBrokerActivity(ev))),
            completeCatchup: (_signal, ev) => runEffect(successor.recordActivityCatchup(ev)),
            heartbeat: (_signal, hb) => runEffect(successor.recordActivityHeartbeat(hb)),
          },
        ) as unknown as {
          object: {
            cursor: (ctx: ObjectSharedContext, input: unknown) => Promise<unknown>
            ingest: (ctx: ObjectContext, input: unknown) => Promise<unknown>
            heartbeat: (ctx: ObjectContext, input: unknown) => Promise<unknown>
          }
        }
      ).object

      // Before successor.activate(0), Restate pins BaynBrokerActivities to successor while predecessor still owns
      // broker_observations. Cursor read must reject with 409 so Dorvud never opens SSE or calls ingest prematurely.
      expect(yield* successor.readActivityCursor).toEqual({
        _tag: 'RetiredRevision',
        activeSourceRevision: revision,
      })
      const preActivationError = yield* Effect.promise(() =>
        successorActivities.cursor(makeCtx() as unknown as ObjectSharedContext, {}).catch((error: unknown) => error),
      )
      expect(preActivationError).toMatchObject({
        code: 409,
        message: 'broker activity owner revision is retired',
      })

      // Direct ingest before owner activation remains independently fenced with 409.
      const successorEvent: BrokerActivityEvent = {
        ...liveEvent,
        session: {
          ...liveEvent.session,
          sourceRevision: successorRevision,
          sessionId: 'successor-session-1',
          requestId: 'successor-request-1',
        },
      }
      const preActivationIngestError = yield* Effect.promise(() =>
        successorActivities.ingest(makeCtx(), successorEvent).catch((error: unknown) => error),
      )
      expect(preActivationIngestError).toMatchObject({
        code: 409,
        message: 'broker activity owner revision is retired',
      })

      // Owner activation flips broker_observations.source_revision to successor without waiting on the feed.
      yield* successor.activate(0)
      expect(yield* successor.activityHandoffStatus).toBe('AwaitReconnect')

      // Immediately after owner activation, successor cursor succeeds, inclusive ingest replays cleanly, and
      // heartbeat completes handoff while predecessor cursor and writes fail closed with RetiredRevision.
      const cursorReceipt = yield* Effect.promise(() =>
        successorActivities.cursor(makeCtx() as unknown as ObjectSharedContext, {}),
      )
      expect(cursorReceipt).toMatchObject({
        cursor: liveEvent.sourceEventId,
        caughtUp: true,
        fillFeeComplete: true,
        sourceRevision: successorRevision,
      })
      const ingestReceipt = yield* Effect.promise(() => successorActivities.ingest(makeCtx(), successorEvent))
      expect(ingestReceipt).toMatchObject({
        accepted: true,
        eventId: successorEvent.eventId,
        cursor: liveEvent.sourceEventId,
        replayed: true,
        sourceRevision: successorRevision,
      })
      const successorHeartbeat: BrokerActivityHeartbeat = {
        ...oldHeartbeat,
        eventId: sha256(
          `${controllerKey}\nactivity-heartbeat\nsuccessor-session-1\n${liveEvent.sourceEventId}\n${nowIso}`,
        ),
        session: successorEvent.session,
      }
      yield* Effect.promise(() => successorActivities.heartbeat(makeCtx(), successorHeartbeat))
      expect(yield* successor.activityHandoffStatus).toBe('Ready')
      expect(yield* predecessor.readActivityCursor).toEqual({
        _tag: 'RetiredRevision',
        activeSourceRevision: successorRevision,
      })
      expect(yield* predecessor.recordActivity(liveEvent, projectBrokerActivity(liveEvent))).toEqual({
        _tag: 'RetiredRevision',
        activeSourceRevision: successorRevision,
      })
    }))

  test('serializes activity append behind the same writer fence as final order authorization', async () =>
    run(function* (sql, store) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* store.activate(0)
          const blocker = yield* sql.reserve
          yield* blocker.executeUnprepared('BEGIN', [], undefined)
          yield* Effect.addFinalizer(() => blocker.executeUnprepared('ROLLBACK', [], undefined).pipe(Effect.ignore))
          yield* blocker.executeValues('SELECT pg_advisory_xact_lock($1::integer,$2::integer)', [1_111_578_958, 1])
          const event = activityEvent(1, 1, 'fill')
          const append = yield* store
            .recordActivity(event, projectBrokerActivity(event))
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.yieldNow
          expect(append.pollUnsafe()).toBeUndefined()
          yield* blocker.executeUnprepared('COMMIT', [], undefined)
          expect(accepted<BrokerActivityReceipt>(yield* Fiber.join(append))).toMatchObject({
            eventId: event.eventId,
            cursor: event.sourceEventId,
          })
        }),
      )
    }))

  test('deduplicates only an economically identical activity reference and closes on a conflict', async () =>
    run(function* (_sql, store) {
      const original = activityEvent(1, 1, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(original, projectBrokerActivity(original)))
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([original])))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* store.recordActivityHeartbeat(activityHeartbeat(original.sourceEventId)),
      )

      const duplicate = redeliveredActivity(original, 2)
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(duplicate, projectBrokerActivity(duplicate))),
      ).toMatchObject({
        projection: 'Duplicate',
        fillFeeComplete: true,
      })
      expect((yield* store.readAccountActivity).fills).toHaveLength(1)

      const conflict = activityEvent(3, 1, 'fill')
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(conflict, projectBrokerActivity(conflict))),
      ).toMatchObject({
        projection: 'ReconcileRequired',
        fillFeeComplete: false,
      })
      expect(Result.isFailure(yield* store.readAccountActivity.pipe(Effect.result))).toBe(true)
    }))

  test('keeps the fill and fee cut complete across an equivalent cash journal republication', async () =>
    run(function* (sql, store) {
      const journal = canonicalActivityEvent(1, 1)
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(journal, projectBrokerActivity(journal))),
      ).toMatchObject({
        cursor: journal.sourceEventId,
        projection: 'CanonicalOnly',
        fillFeeComplete: true,
      })
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([journal])))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* store.recordActivityHeartbeat(activityHeartbeat(journal.sourceEventId)),
      )
      const duplicate = redeliveredActivity(journal, 2)
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(duplicate, projectBrokerActivity(duplicate))),
      ).toMatchObject({
        cursor: duplicate.sourceEventId,
        projection: 'Duplicate',
        fillFeeComplete: true,
      })
      const cut = yield* store.readAccountActivity
      expect(cut.fills).toEqual([])
      expect([...cut.feeCounts]).toEqual([])
      expect(
        yield* sql`SELECT outcome,reason FROM broker_activity_event_projections
            WHERE account_id = ${accountId} AND source_event_id = ${journal.sourceEventId}`,
      ).toEqual([{ outcome: 'CANONICAL_ONLY', reason: 'OUTSIDE_FILL_FEE_VIEW' }])

      const conflict = redeliveredActivity(canonicalActivityEvent(1, 1, '101.00'), 3)
      expect(
        accepted<BrokerActivityReceipt>(yield* store.recordActivity(conflict, projectBrokerActivity(conflict))),
      ).toMatchObject({
        cursor: conflict.sourceEventId,
        projection: 'ReconcileRequired',
        fillFeeComplete: false,
      })
      expect(Result.isFailure(yield* store.readAccountActivity.pipe(Effect.result))).toBe(true)
    }))

  test('retains active un-reversed fee witnesses across revision rollover, heartbeat expiry, and incomplete coverage', async () =>
    run(function* (sql, predecessor) {
      const feeOne = nonTradeActivityEvent(1, 1, 'FEE')
      const feeTwo = nonTradeActivityEvent(2, 2, 'FEE')
      const feeCorrection = activityFixture(
        3,
        3,
        'FEE',
        {
          account_id: accountId,
          status: 'executed',
          currency: 'USD',
          net_amount: '-0.05',
          details: { system_date: '2026-11-21' },
        },
        1,
      )
      accepted<BrokerActivityReceipt>(yield* predecessor.recordActivity(feeOne, projectBrokerActivity(feeOne)))
      accepted<BrokerActivityReceipt>(yield* predecessor.recordActivity(feeTwo, projectBrokerActivity(feeTwo)))
      accepted<BrokerActivityReceipt>(
        yield* predecessor.recordActivity(feeCorrection, projectBrokerActivity(feeCorrection)),
      )
      accepted<BrokerActivityCursorState>(
        yield* predecessor.recordActivityCatchup(activityCatchup([feeOne, feeTwo, feeCorrection])),
      )
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* predecessor.recordActivityHeartbeat(activityHeartbeat(feeCorrection.sourceEventId)),
      )

      const successorRevision = 'c'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      yield* successor.activate(0)

      // Before Wave 1 broker-feed sends a heartbeat for the successor revision, full activity cut is unavailable,
      // but retained active fee witnesses still preserve feeTwo (-0.02) and feeCorrection (-0.05), excluding reversed feeOne.
      expect(Result.isFailure(yield* successor.readAccountActivity.pipe(Effect.result))).toBe(true)
      expect(yield* successor.activityHandoffStatus).toBe('AwaitReconnect')
      const rolloverState = yield* successor.readAccountActivityState
      expect(rolloverState._tag).toBe('RetainedFeesOnly')
      if (rolloverState._tag !== 'RetainedFeesOnly') throw new Error('expected RetainedFeesOnly during rollover')
      expect([...rolloverState.witnesses.feeCounts]).toEqual([
        ['["FEE","2026-11-21","-20000","0"]', 1],
        ['["FEE","2026-11-21","-50000","0"]', 1],
      ])
      expect(yield* successor.readRetainedFeeWitnesses).toEqual(rolloverState.witnesses)

      // Once successor receives its heartbeat, readAccountActivityState transitions to Ready with the same fee version.
      const successorHeartbeat = {
        ...activityHeartbeat(feeCorrection.sourceEventId),
        session: {
          ...activitySession,
          sourceRevision: successorRevision,
          sessionId: 'successor-activity-session',
          requestId: 'successor-activity-request',
        },
      }
      accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(successorHeartbeat))
      expect(yield* successor.activityHandoffStatus).toBe('Ready')
      const readyState = yield* successor.readAccountActivityState
      expect(readyState._tag).toBe('Ready')
      if (readyState._tag !== 'Ready') throw new Error('expected Ready after successor heartbeat')
      expect(readyState.cut.feeVersion).toBe(rolloverState.witnesses.feeVersion)
      expect([...readyState.cut.feeCounts]).toEqual([...rolloverState.witnesses.feeCounts])

      // Expiring the heartbeat returns to RetainedFeesOnly without losing any active fee witnesses.
      yield* sql`UPDATE broker_activity_cursors
        SET heartbeat_at = clock_timestamp() - interval '60 seconds'
        WHERE account_id = ${accountId}`
      expect(yield* successor.activityHandoffStatus).toBe('AwaitHeartbeat')
      const staleState = yield* successor.readAccountActivityState
      expect(staleState).toEqual(rolloverState)
    }))

  test('omits sessionEvidence when a second PostgreSQL session changes heartbeat during cold REPEATABLE READ materialization', async () =>
    run(function* (sql, store) {
      const fill = activityEvent(1, 1, 'fill')
      const fee = nonTradeActivityEvent(2, 2, 'FEE')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(fill, projectBrokerActivity(fill)))
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(fee, projectBrokerActivity(fee)))
      const catchup = activityCatchup([fill, fee])
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(catchup))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* store.recordActivityHeartbeat(activityHeartbeat(fee.sourceEventId)),
      )

      const fillReadCompleted = yield* Deferred.make<void>()
      const releaseTx = yield* Deferred.make<void>()
      let intercepted = false
      const interceptedSql = new Proxy(sql, {
        apply: (target, thisArg, args: readonly unknown[]) => {
          const strings = args[0] as TemplateStringsArray
          const query = strings.join('')
          const result = Reflect.apply(target, thisArg, args) as Effect.Effect<readonly unknown[], unknown>
          if (!intercepted && query.includes("projection.outcome = 'FILL'")) {
            intercepted = true
            return result.pipe(
              Effect.tap(() =>
                Deferred.succeed(fillReadCompleted, undefined).pipe(Effect.andThen(Deferred.await(releaseTx))),
              ),
            )
          }
          return result
        },
      })
      const reader = observationStore(interceptedSql)
      const secondRuntime = makeRuntime(database.url)
      try {
        const readFiber = yield* reader.readAccountActivity.pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(fillReadCompleted)

        const reconnectedSession = {
          ...activitySession,
          sessionId: 'reconnected-activity-session',
          requestId: 'reconnected-activity-request',
        }
        const receivedAt = new Date().toISOString()
        const reconnectedHeartbeat: BrokerActivityHeartbeat = {
          _tag: 'Heartbeat',
          schemaVersion: brokerActivityVersion,
          eventId: sha256(
            `${reconnectedSession.identityHash}\nactivity-heartbeat\n${reconnectedSession.sessionId}\n${fee.sourceEventId}\n${receivedAt}`,
          ),
          session: reconnectedSession,
          receivedAt,
          cursor: fee.sourceEventId,
        }
        yield* Effect.promise(() =>
          secondRuntime.runPromise(
            Effect.gen(function* () {
              const otherSql = yield* PgClient.PgClient
              accepted<BrokerActivityHeartbeatReceipt>(
                yield* observationStore(otherSql).recordActivityHeartbeat(reconnectedHeartbeat),
              )
            }),
          ),
        )
        yield* Deferred.succeed(releaseTx, undefined)

        const cold = yield* Fiber.join(readFiber)
        expect(intercepted).toBe(true)
        expect(cold.fills).toHaveLength(1)
        expect([...cold.feeCounts]).toEqual([['["FEE","2026-11-21","-20000","0"]', 1]])
        expect(cold.sessionEvidence).toBeUndefined()

        const warm = yield* reader.readAccountActivity
        expect(warm.version).toBe(cold.version)
        expect(warm.sessionEvidence).toBe(
          brokerActivitySessionEvidence({
            sourceRevision: revision,
            cursor: fee.sourceEventId,
            completionHash: catchup.completionHash,
            sessionId: reconnectedSession.sessionId,
            requestId: reconnectedSession.requestId,
          }),
        )
      } finally {
        yield* Effect.promise(() => secondRuntime.dispose())
      }
    }))

  test('rejects cold REPEATABLE READ materialization with SnapshotRejected when a second PostgreSQL session advances the cursor', async () =>
    run(function* (sql, store) {
      const firstFill = activityEvent(1, 1, 'fill')
      const secondFill = activityEvent(2, 2, 'fill')
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(firstFill, projectBrokerActivity(firstFill)))
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(activityCatchup([firstFill])))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* store.recordActivityHeartbeat(activityHeartbeat(firstFill.sourceEventId)),
      )

      const fillReadCompleted = yield* Deferred.make<void>()
      const releaseTx = yield* Deferred.make<void>()
      let intercepted = false
      const interceptedSql = new Proxy(sql, {
        apply: (target, thisArg, args: readonly unknown[]) => {
          const strings = args[0] as TemplateStringsArray
          const query = strings.join('')
          const result = Reflect.apply(target, thisArg, args) as Effect.Effect<readonly unknown[], unknown>
          if (!intercepted && query.includes("projection.outcome = 'FILL'")) {
            intercepted = true
            return result.pipe(
              Effect.tap(() =>
                Deferred.succeed(fillReadCompleted, undefined).pipe(Effect.andThen(Deferred.await(releaseTx))),
              ),
            )
          }
          return result
        },
      })
      const reader = observationStore(interceptedSql)
      const secondRuntime = makeRuntime(database.url)
      try {
        const readFiber = yield* reader.readAccountActivity.pipe(
          Effect.result,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(fillReadCompleted)

        yield* Effect.promise(() =>
          secondRuntime.runPromise(
            Effect.gen(function* () {
              const otherSql = yield* PgClient.PgClient
              accepted<BrokerActivityReceipt>(
                yield* observationStore(otherSql).recordActivity(secondFill, projectBrokerActivity(secondFill)),
              )
            }),
          ),
        )
        yield* Deferred.succeed(releaseTx, undefined)

        const coldResult = yield* Fiber.join(readFiber)
        expect(intercepted).toBe(true)
        expect(Result.isFailure(coldResult)).toBe(true)
        if (Result.isFailure(coldResult)) {
          expect(coldResult.failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
        }

        const recovered = yield* reader.readAccountActivity
        expect(recovered.fills).toHaveLength(2)
      } finally {
        yield* Effect.promise(() => secondRuntime.dispose())
      }
    }))

  test('anchors startup sequence 1-3 across Wave 0 rollover, Wave 1 feed invalidation, and valid preopen', async () =>
    run(function* (sql, predecessor) {
      const successorRevision = 'c'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const controller = { controllerKey: 'a'.repeat(64), planHash: 'c'.repeat(64) }
      const capture = yield* makeBrokerObservationCapture()

      const [clockRow] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ nowIso: Schema.String })]))(
        yield* sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "nowIso"`,
      )
      const nowMs = Date.parse(clockRow.nowIso)
      const feeDate = utcInstantFromEpochMillis(nowMs - 86_400_000).slice(0, 10)
      const todayDate = yield* Schema.decodeUnknownEffect(IsoDateSchema)(clockRow.nowIso.slice(0, 10))
      const preopenOpenAt = utcInstantFromEpochMillis(nowMs + 6 * 3_600_000)
      const preopenFirstObservationAt = utcInstantFromEpochMillis(nowMs + 6 * 3_600_000 + 62_000)
      const preopenCutoffAt = utcInstantFromEpochMillis(nowMs + 12 * 3_600_000)

      const makeYesterdayFee = (sequence: number, reference: number) =>
        activityFixture(sequence, reference, 'FEE', {
          account_id: accountId,
          status: 'executed',
          currency: 'USD',
          net_amount: '-0.02',
          details: { system_date: feeDate },
        })
      const feeOne = makeYesterdayFee(1, 1)
      const feeTwo = makeYesterdayFee(2, 2)
      accepted<BrokerActivityReceipt>(yield* predecessor.recordActivity(feeOne, projectBrokerActivity(feeOne)))
      accepted<BrokerActivityReceipt>(yield* predecessor.recordActivity(feeTwo, projectBrokerActivity(feeTwo)))
      accepted<BrokerActivityCursorState>(yield* predecessor.recordActivityCatchup(activityCatchup([feeOne, feeTwo])))
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* predecessor.recordActivityHeartbeat(activityHeartbeat(feeTwo.sourceEventId)),
      )

      const restFees: FeeActivity[] = []
      const evidence = (requestId: string, at: string) => ({
        requestId,
        status: 200,
        contentHash: '0'.repeat(64),
        observedAt: at,
      })
      const makeSourceRead = (at: string): BrokerReadShape => {
        const template = observedBrokerSnapshotFixture(accountId, at, at)
        return {
          account: Effect.succeed(template.snapshot.account),
          accountConfiguration: Effect.succeed(template.configuration),
          assetBySymbol: () => Effect.die('unexpected assetBySymbol'),
          positions: Effect.succeed({ value: [], evidence: evidence('positions', at) }),
          orders: () => Effect.succeed({ value: [], evidence: evidence('orders', at) }),
          orderById: () => Effect.die('unexpected orderById'),
          orderByClientId: () => Effect.die('unexpected orderByClientId'),
          fillActivities: () => Effect.succeed({ value: { items: [] }, evidence: evidence('fills', at) }),
          feeActivities: () => Effect.succeed({ value: { items: [...restFees] }, evidence: evidence('fees', at) }),
          marketCalendar: () => Effect.die('unexpected marketCalendar'),
        }
      }
      const captureAndPublish = (quotaDeadlineMs = 0) =>
        Effect.gen(function* () {
          const ticket = yield* claim(successor)
          yield* advanceToTicket(ticket)
          const activityState = yield* successor.readAccountActivityState
          const sourceRead = makeSourceRead(ticket.startedAt)
          const captured = yield* capture(
            activityState._tag === 'Ready'
              ? { ...sourceRead, accountActivity: successor.readAccountActivity }
              : { ...sourceRead, retainedFeeWitnesses: successor.readRetainedFeeWitnesses },
            ticket,
            15_000,
          )
          expect(yield* successor.publish(ticket, captured, quotaDeadlineMs)).toBeDefined()
          return { ticket, activityState, captured }
        })

      // Wave 0 activation runs before Wave 1 broker-feed refreshes the successor Activity SSE cursor.
      yield* successor.activate(0)
      const wave0QuotaDeadline = yield* futureQuotaDeadline(sql)
      const wave0 = yield* captureAndPublish(wave0QuotaDeadline)
      expect(wave0.activityState._tag).toBe('RetainedFeesOnly')
      expect(wave0.captured.pendingCashFeeCount).toBe(2)
      expect(yield* Effect.flip(successor.readForReconciliation)).toMatchObject({
        kind: BrokerReadErrorKind.ObservationPending,
        observationFailure: 'CASH_FEES_PENDING',
      })

      const unexpected = () => Effect.die('Status readiness must not perform direct broker or ledger I/O')
      const projectedRead = yield* makeProjectedBrokerRead({
        account: unexpected(),
        accountConfiguration: unexpected(),
        positions: unexpected(),
        orders: unexpected,
        orderById: unexpected,
        orderByClientId: unexpected,
        assetBySymbol: unexpected,
        feeActivities: unexpected,
        fillActivities: unexpected,
        marketCalendar: unexpected,
      }).pipe(Effect.provideService(BrokerObservations, successor))
      const broker = {
        read: projectedRead,
        expectedAccountId: accountId,
        executionEligible: true,
        executionDisabledReason: null,
      }
      const statusConfig = {
        ...runtimeConfig,
        healthIntervalMs: 30_000,
        operationTimeoutMs: 10_000,
        build: { ...runtimeConfig.build, sourceRevision: successorRevision },
      }
      const statusProvenance = { ...runtimeProvenance, sourceRevision: successorRevision }
      const stateRef = yield* Ref.make<RuntimeState>({
        ...initialState({
          broker,
          autonomousCycleLoopConfigured: true,
          autonomousCycleLoopOwner: 'Restate',
          executionController: controller,
        }),
        capitalActivation: {
          _tag: 'Realized' as const,
          requestHash: 'e'.repeat(64),
          generationHash,
          grant: 'Research' as const,
          scope: 'Standing' as const,
        },
      })
      const priorNoTradeCycle = {
        cycleId: '9'.repeat(64),
        accountId,
        signalSessionDate: feeDate,
        executionSessionDate: feeDate,
        executionCalendarSchemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
        phase: CycleState.NoTrade,
        snapshotId: null,
        decisionHash: null,
        terminalReason: null,
        publicationDeadlineAt: null,
        submissionOpenAt: utcInstantFromEpochMillis(nowMs - 86_400_000),
        submissionCutoffAt: utcInstantFromEpochMillis(nowMs - 82_800_000),
        executionOpenAt: utcInstantFromEpochMillis(nowMs - 86_400_000),
        executionCloseAt: utcInstantFromEpochMillis(nowMs - 79_200_000),
        createdAt: utcInstantFromEpochMillis(nowMs - 86_400_000),
        updatedAt: utcInstantFromEpochMillis(nowMs - 82_800_000),
        terminalAt: utcInstantFromEpochMillis(nowMs - 82_800_000),
      }
      const probe = (
        reconciledAt: string,
        outcome: ExecutionControllerOutcome,
        waitReason: 'BROKER_OBSERVATION_PENDING' | undefined,
      ) =>
        Effect.gen(function* () {
          const at = yield* currentUtcInstant
          yield* checkHealth(
            statusConfig,
            stateRef,
            {
              postgresql: postgresHealthCheck(sql),
              journal: {
                check: Effect.void,
                post: unexpected,
                verifyAccount: unexpected,
                journalAndReconcile: unexpected,
                checkRun: unexpected,
              },
              cycleObservability: {
                read: () =>
                  Effect.succeed({
                    current: null,
                    last: priorNoTradeCycle,
                    unfinishedCycleCount: 0,
                    authority: {
                      generationHash,
                      maximum: Authority.Execution,
                      effective: Authority.Execution,
                      kill: KillState.Clear,
                      reason: null,
                      updatedAt: reconciledAt,
                    },
                    reconciliation: {
                      accountId,
                      reconciliationId: 'd'.repeat(64),
                      status: ReconciliationStatus.Exact,
                      discrepancyCount: 0,
                      reconciledAt,
                      coversLatestMutation: true,
                    },
                    mutations: {
                      eventCount: 0,
                      recoveryFoundCount: 0,
                      approvedIntentCount: 0,
                      acknowledgedIntentCount: 0,
                      unresolvedCount: 0,
                      oldestUnresolvedAt: null,
                      latestOccurredAt: null,
                    },
                  }),
              },
            },
            broker,
            undefined,
            { _tag: 'Exact', bindingId: generationHash },
            {
              controllerKey: controller.controllerKey,
              read: () =>
                Effect.succeed({
                  operational: {
                    schemaVersion: 'bayn.execution-controller-health.v1',
                    ...controller,
                    sourceRevision: successorRevision,
                    active: true,
                    epoch: 658,
                    nextSequence: 2,
                    nextDueAt: preopenFirstObservationAt,
                  },
                  status: {
                    schemaVersion: 1,
                    ...controller,
                    active: true,
                    epoch: 658,
                    nextSequence: 2,
                    lastSequence: 1,
                    lastOutcome: outcome,
                    lastReceiptHash: 'f'.repeat(64),
                    completedAt: at,
                    nextDueAt: preopenFirstObservationAt,
                    expectedSession: {
                      date: todayDate,
                      submissionOpenAt: preopenOpenAt,
                      firstObservationAt: preopenFirstObservationAt,
                      submissionCutoffAt: preopenCutoffAt,
                    },
                    lastPass:
                      waitReason === undefined
                        ? { result: 'SUCCESS', outcome: 'WINDOW_CLOSED', observedAt: at }
                        : { result: 'SUCCESS', outcome: 'WAITING', waitReason, observedAt: at },
                  },
                }),
            },
          )
          const current = yield* Ref.get(stateRef)
          const freshness = {
            nowMs: yield* Clock.currentTimeMillis,
            leaseMs: runtimeHealthFreshnessLeaseMs(statusConfig),
          }
          return {
            current,
            status: statusReadinessResponseDecision(current, freshness),
            trading: readinessResponseDecision(current, freshness),
            facts: statusFacts(current, statusConfig.execution, statusProvenance, 'embedded'),
          }
        })

      // Sequence 1: post-Wave-0 status replica fails closed on retained cash fees (no false 200 READY).
      const seq1 = yield* probe(
        wave0.ticket.startedAt,
        ExecutionControllerOutcome.Waiting,
        'BROKER_OBSERVATION_PENDING',
      )
      expect(seq1.current.health.sequence).toBe(1)
      expect(seq1.status.status).toBe(200)
      expect(seq1.trading.status).toBe(503)
      expect(seq1.facts.broker.accountBound).toBe(true)
      expect(seq1.facts.broker.readAvailable).toBe(false)
      expect(seq1.facts.broker.reasonCode).toBe('BROKER_CASH_FEES_PENDING')
      expect(seq1.facts.cycle.condition).toBe(CycleOperationsCondition.Waiting)
      expect(seq1.facts.cycle.reason).toBe(CycleOperationsReason.CashFeesPending)
      expect(seq1.facts.executionSession).toMatchObject({ condition: 'BLOCKED', ready: false })

      // Between Sequence 1 and Sequence 2: Wave 1 broker-feed emits SessionReady and Activity SSE heartbeat on the
      // successor revision, rotating generation/available=false while replacement capture waits behind Wave 0 quota.
      const wave1SessionReady = {
        ...sourceEvent('9'.repeat(64), wave0.ticket.startedAt, 'wave1-session-ready'),
        session: {
          ...sourceEvent('9'.repeat(64), wave0.ticket.startedAt, 'wave1-session-ready').session,
          sourceRevision: successorRevision,
        },
      }
      expect(yield* successor.recordNotification(wave1SessionReady)).toEqual({ covered: false })
      const successorHeartbeat = {
        ...activityHeartbeat(feeTwo.sourceEventId),
        session: {
          ...activitySession,
          sourceRevision: successorRevision,
          sessionId: 'wave1-activity-session',
          requestId: 'wave1-activity-request',
        },
      }
      expect(
        accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(successorHeartbeat))
          .activated,
      ).toBe(true)
      yield* successor.invalidate
      expect((yield* successor.begin(randomUUID(), wave0QuotaDeadline + 60_000)).status).toBe(
        BrokerObservationClaimStatus.QuotaWait,
      )

      // Sequence 2: without an admissible cut during the generation transition, status reports BROKER_READ_UNAVAILABLE
      // with sandbox authority, exact accounting, UNAVAILABLE session, and LAST_CYCLE_NO_TRADE (never masking as fee wait).
      const seq2 = yield* probe(
        wave0.ticket.startedAt,
        ExecutionControllerOutcome.Waiting,
        'BROKER_OBSERVATION_PENDING',
      )
      expect(seq2.current.health.sequence).toBe(2)
      expect(seq2.status.status).toBe(200)
      expect(seq2.trading.status).toBe(503)
      expect(seq2.facts.broker.accountBound).toBe(false)
      expect(seq2.facts.broker.reasonCode).toBe('BROKER_READ_UNAVAILABLE')
      expect(seq2.facts.cycle).toMatchObject({
        condition: CycleOperationsCondition.Waiting,
        reason: CycleOperationsReason.LastCycleNoTrade,
        authority: { effective: Authority.Execution },
      })
      expect(seq2.facts.accounting.status).toBe('EXACT')
      expect(seq2.facts.executionSession).toMatchObject({ condition: 'UNAVAILABLE', ready: false })

      // Sequence 3: once quota elapses, replacement capture runs on the ready successor Activity SSE cursor.
      yield* sql`UPDATE broker_observations SET next_poll_not_before = to_timestamp(0) WHERE account_id = ${accountId}`
      const wave1 = yield* captureAndPublish(0)
      expect(wave1.activityState._tag).toBe('Ready')
      expect(wave1.captured.pendingCashFeeCount).toBe(2)
      const seq3 = yield* probe(
        wave0.ticket.startedAt,
        ExecutionControllerOutcome.Waiting,
        'BROKER_OBSERVATION_PENDING',
      )
      expect(seq3.current.health.sequence).toBe(3)
      expect(seq3.status.status).toBe(200)
      expect(seq3.trading.status).toBe(503)
      expect(seq3.facts.broker.accountBound).toBe(true)
      expect(seq3.facts.broker.readAvailable).toBe(false)
      expect(seq3.facts.broker.reasonCode).toBe('BROKER_CASH_FEES_PENDING')
      expect(seq3.facts.cycle.condition).toBe(CycleOperationsCondition.Waiting)
      expect(seq3.facts.cycle.reason).toBe(CycleOperationsReason.CashFeesPending)
      expect(seq3.facts.executionSession).toMatchObject({ condition: 'BLOCKED', ready: false })

      // Valid preopen: once REST settles both cash fees, reconciliation is admitted and readiness returns 200 READY/PREOPEN.
      restFees.push(
        { accountId, activityId: '20261209083000000::fee-1', date: feeDate, netAmountMicros: '-20000' },
        { accountId, activityId: '20261209083000001::fee-2', date: feeDate, netAmountMicros: '-20000' },
      )
      yield* successor.invalidate
      yield* successor.activate(0)
      const settled = yield* captureAndPublish(0)
      expect(settled.captured.pendingCashFeeCount).toBe(0)
      expect(Result.isSuccess(yield* successor.readForReconciliation.pipe(Effect.result))).toBe(true)
      const preopen = yield* probe(settled.ticket.startedAt, ExecutionControllerOutcome.Completed, undefined)
      expect(preopen.status.status).toBe(200)
      expect(preopen.trading.status).toBe(200)
      expect(preopen.current.status).toBe('READY')
      expect(preopen.facts.broker.accountBound).toBe(true)
      expect(preopen.facts.broker.readAvailable).toBe(true)
      expect(preopen.facts.broker.reasonCode).toBeNull()
      expect(preopen.facts.cycle.condition).toBe(CycleOperationsCondition.Waiting)
      expect(preopen.facts.cycle.reason).toBe(CycleOperationsReason.LastCycleNoTrade)
      expect(preopen.facts.executionSession).toMatchObject({ condition: 'PREOPEN', ready: true })
    }))

  test('migrates legacy receipts and fences predecessor order writes before any payload redelivery', async () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id < 206)
        const event = sourceEvent('5'.repeat(64), '2026-11-01T00:00:00.000Z')
        yield* sql`INSERT INTO broker_notification_receipts(account_id,event_id,source_revision,received_at)
          VALUES (${accountId},${event.eventId},${revision},${event.receivedAt}::timestamptz)`
        const legacyOrderEventId = '6'.repeat(64)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(
              event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,
              occurred_at,observed_at
            ) VALUES (
              ${legacyOrderEventId},'bayn.paper-broker-event.v1',${'7'.repeat(64)},'ORDER','ALPACA',${accountId},
              'order:legacy-order:2026-11-01T00:00:00.000900Z',0,
              ${event.receivedAt}::timestamptz,${event.receivedAt}::timestamptz
            )`
            yield* sql`INSERT INTO orders(
              event_id,account_id,schema_version,broker_order_id,client_order_id,symbol,side,order_type,time_in_force,
              quantity_atoms,filled_quantity_atoms,status
            ) VALUES (
              ${legacyOrderEventId},${accountId},'bayn.order.v3','legacy-order','legacy-client','AAPL','BUY','MARKET','DAY',
              1000000000,0,'NEW'
            )`
          }),
        )
        const [{ receiptTableOid }] =
          yield* sql`SELECT 'broker_notification_receipts'::regclass::oid::integer AS "receiptTableOid"`

        yield* Effect.scoped(
          Effect.gen(function* () {
            const predecessor = yield* sql.reserve
            yield* predecessor.executeUnprepared(
              `PREPARE predecessor_order_insert(text,text,text,text,text,text,text,text,text,numeric,numeric,text) AS
                INSERT INTO orders(
                  event_id,account_id,schema_version,broker_order_id,client_order_id,symbol,side,order_type,
                  time_in_force,quantity_atoms,filled_quantity_atoms,status
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
              [],
              undefined,
            )
            yield* migratePostgresSchemaWhere((id) => id <= 206)

            const predecessorInsert = (
              eventId: string,
              contentHash: string,
              updatedAt: string,
              status: 'PENDING' | 'CANCELED',
            ) =>
              Effect.gen(function* () {
                yield* predecessor.executeValues('BEGIN', [])
                const result = yield* Effect.gen(function* () {
                  yield* predecessor.executeValues(
                    `INSERT INTO broker_events(
                      event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,
                      source_sequence,occurred_at,observed_at
                    ) VALUES ($1,'bayn.paper-broker-event.v1',$2,'ORDER','ALPACA',$3,$4,1,$5::timestamptz,$5::timestamptz)`,
                    [eventId, contentHash, accountId, `order:legacy-order:${updatedAt}`, event.receivedAt],
                  )
                  yield* predecessor.executeUnprepared(
                    `EXECUTE predecessor_order_insert(
                      '${eventId}','broker-observations-test-account','bayn.order.v3','legacy-order',
                      'legacy-client-${status.toLowerCase()}','AAPL','BUY','MARKET','DAY',1000000000,0,'${status}'
                    )`,
                    [],
                    undefined,
                  )
                }).pipe(Effect.result)
                yield* predecessor.executeValues(Result.isSuccess(result) ? 'COMMIT' : 'ROLLBACK', [])
                return result
              })

            expect(
              Result.isFailure(
                yield* predecessorInsert('8'.repeat(64), '9'.repeat(64), '2026-11-01T00:00:00.000100Z', 'PENDING'),
              ),
            ).toBe(true)
            const successor = yield* predecessorInsert(
              'a'.repeat(64),
              'b'.repeat(64),
              '2026-11-01T00:00:00.001Z',
              'CANCELED',
            )
            expect(Result.isSuccess(successor)).toBe(true)
          }),
        )

        const store = makeBrokerObservationStore(sql, accountId, revision, 60_000, cacheFixture.cache)
        expect(yield* sql`SELECT 'broker_notification_receipts'::regclass::oid::integer AS "receiptTableOid"`).toEqual([
          { receiptTableOid },
        ])
        expect(yield* sql`SELECT broker_updated_at FROM orders WHERE event_id = ${legacyOrderEventId}`).toEqual([
          { broker_updated_at: '2026-11-01T00:00:00.000900000Z' },
        ])
        expect(
          yield* sql`SELECT status,broker_updated_at FROM orders
            WHERE account_id = ${accountId} AND broker_order_id = 'legacy-order'
            ORDER BY broker_updated_at COLLATE "C"`,
        ).toEqual([
          { status: 'NEW', broker_updated_at: '2026-11-01T00:00:00.000900000Z' },
          { status: 'CANCELED', broker_updated_at: '2026-11-01T00:00:00.001000000Z' },
        ])
        const drainingEventId = '3'.repeat(64)
        yield* sql`INSERT INTO broker_notification_receipts(account_id,event_id,source_revision,received_at)
          VALUES (${accountId},${drainingEventId},${revision},${event.receivedAt}::timestamptz)`
        expect(
          yield* sql`SELECT event_id FROM broker_notification_receipts
            WHERE account_id = ${accountId} AND event_id = ${drainingEventId}`,
        ).toEqual([{ event_id: drainingEventId }])
        expect(
          Result.isFailure(
            yield* sql`UPDATE broker_notification_receipts SET received_at = received_at
              WHERE account_id = ${accountId} AND event_id = ${drainingEventId}`.pipe(Effect.result),
          ),
        ).toBe(true)
        yield* postgresMigrations
        expect(yield* store.recordNotification(event)).toEqual({ covered: false })
        expect(yield* store.readSourceProjection(event.eventId)).toEqual({
          _tag: 'ReconcileRequired',
          eventId: event.eventId,
          observedAt: event.receivedAt,
          reason: BrokerStreamReconciliationReason.LegacyReceipt,
        })
        expect(Result.isFailure(yield* store.readNotification(event.eventId).pipe(Effect.result))).toBe(true)
        expect(
          Result.isFailure(
            yield* sql`INSERT INTO broker_source_events(
              account_id,event_id,source_revision,received_at,event_kind,session_id,notification
            ) VALUES (
              ${accountId},${'4'.repeat(64)},${revision},${event.receivedAt}::timestamptz,
              'TradeUpdate','invalid-null-payload',NULL
            )`.pipe(Effect.result),
          ),
        ).toBe(true)
        expect(
          yield* sql`SELECT event_kind, notification, outcome, reason
            FROM broker_source_events JOIN broker_source_event_projections USING (account_id,event_id)
            WHERE account_id = ${accountId} AND event_id = ${event.eventId}`,
        ).toEqual([
          {
            event_kind: 'LEGACY_RECEIPT',
            notification: null,
            outcome: 'RECONCILE_REQUIRED',
            reason: 'LEGACY_RECEIPT',
          },
        ])
      }),
    ))

  test('a failed trade projection poisons only its broker session while canonical coverage is an explicit no-op', async () =>
    run(function* (_sql, store) {
      const receivedAt = '2026-11-01T00:00:00.000Z'
      const cleanSession = 'clean-session'
      const boundary = sourceEvent('7'.repeat(64), receivedAt, cleanSession)
      const covered = tradeSourceEvent('8'.repeat(64), receivedAt, cleanSession)
      yield* store.recordNotification(boundary)
      yield* store.recordNotification(covered)
      yield* store.recordProjection({
        _tag: 'ReconcileRequired',
        eventId: boundary.eventId,
        observedAt: boundary.receivedAt,
        reason: BrokerStreamReconciliationReason.SessionBoundary,
      })
      expect(yield* store.hasSessionProjectionGap(cleanSession)).toBe(false)

      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      expect(yield* store.isNotificationCovered(covered.eventId)).toBe(true)
      const coveredReceipt = {
        _tag: 'CanonicallyCovered',
        eventId: covered.eventId,
        observedAt: covered.receivedAt,
      } as const
      expect(yield* store.recordProjection(coveredReceipt)).toEqual(coveredReceipt)
      expect(yield* store.readSourceProjection(covered.eventId)).toEqual(coveredReceipt)
      expect(yield* store.hasSessionProjectionGap(cleanSession)).toBe(false)

      const poisonedSession = 'poisoned-session'
      const invalid = tradeSourceEvent('9'.repeat(64), receivedAt, poisonedSession)
      yield* store.recordNotification(invalid)
      yield* store.recordProjection({
        _tag: 'ReconcileRequired',
        eventId: invalid.eventId,
        observedAt: invalid.receivedAt,
        reason: BrokerStreamReconciliationReason.InvalidFill,
      })
      expect(yield* store.hasSessionProjectionGap(poisonedSession)).toBe(true)

      const recovery = yield* claim(store)
      yield* advanceToTicket(recovery)
      expect(yield* store.publish(recovery, snapshot(recovery), 0)).toBeDefined()
      expect(yield* store.isNotificationCovered(invalid.eventId)).toBe(true)
      expect(yield* store.hasSessionProjectionGap(poisonedSession)).toBe(true)
      yield* (yield* store.readForReconciliation).complete
      expect(yield* store.hasSessionProjectionGap(poisonedSession)).toBe(true)

      const cascaded = tradeSourceEvent('a'.repeat(64), receivedAt, poisonedSession)
      yield* store.recordNotification(cascaded)
      yield* store.recordProjection({
        _tag: 'ReconcileRequired',
        eventId: cascaded.eventId,
        observedAt: cascaded.receivedAt,
        reason: BrokerStreamReconciliationReason.UnresolvedGap,
      })
      const secondRecovery = yield* claim(store)
      yield* advanceToTicket(secondRecovery)
      expect(yield* store.publish(secondRecovery, snapshot(secondRecovery), 0)).toBeDefined()
      yield* (yield* store.readForReconciliation).complete
      expect(yield* store.hasSessionProjectionGap(poisonedSession)).toBe(true)
      expect(yield* store.hasSessionProjectionGap('replacement-session')).toBe(false)
    }))

  test('only PROTECTION_BINDING_PENDING on TradeUpdate avoids session poisoning while historic gap reasons stay fenced', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      const receivedAt = '2026-11-01T00:00:00.000Z'
      const pendingSession = 'protection-pending-session'
      const pending = tradeSourceEvent('1'.repeat(64), receivedAt, pendingSession)
      yield* store.recordNotification(pending)
      yield* store.recordProjection({
        _tag: 'ReconcileRequired',
        eventId: pending.eventId,
        observedAt: pending.receivedAt,
        reason: BrokerStreamReconciliationReason.ProtectionBindingPending,
      })
      expect(yield* store.hasSessionProjectionGap(pendingSession)).toBe(false)

      const missingSession = 'missing-intent-session'
      const missing = tradeSourceEvent('2'.repeat(64), receivedAt, missingSession)
      yield* store.recordNotification(missing)
      yield* store.recordProjection({
        _tag: 'ReconcileRequired',
        eventId: missing.eventId,
        observedAt: missing.receivedAt,
        reason: BrokerStreamReconciliationReason.MissingIntent,
      })
      expect(yield* store.hasSessionProjectionGap(missingSession)).toBe(true)

      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      yield* (yield* store.readForReconciliation).complete
      expect(yield* store.hasSessionProjectionGap(missingSession)).toBe(true)
      expect(yield* store.hasSessionProjectionGap('replacement-session')).toBe(false)
    }))

  test('consecutive poll tickets share a generation boundary until a durable invalidation', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      const { ticket: first } = yield* publishFresh(store)
      const second = yield* claim(store)
      expect(second.generation).toBe(first.generation + 1)
      yield* advanceToTicket(second)
      yield* store.publish(second, snapshot(second), 0)
      yield* store.invalidate
      const next = yield* claim(store)
      expect(next.generation).toBeGreaterThan(second.generation + 1)
    }))

  test('hard migration removes the database payload and compact reads retain the exact parent snapshot', async () =>
    run(function* (sql, store) {
      const columns = yield* sql`SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'broker_observations' AND column_name = 'payload'`
      expect(columns).toEqual([])
      yield* store.activate(0)
      const { value } = yield* publishFresh(store)
      expect(yield* store.readState).toEqual(observedBrokerState(value))
      yield* sql`UPDATE broker_observations SET snapshot_hash = ${'0'.repeat(64)} WHERE account_id = ${accountId}`
      expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)
    }))

  test('available broker metadata expires at 60 seconds without another snapshot or state cache read', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket, value } = yield* publishFresh(store)
      const measured = cacheReadFixture(sql)
      yield* advanceToTicket(ticket, 59_999)
      expect(yield* measured.store.read).toEqual(value)
      expect(yield* measured.store.readState).toEqual(observedBrokerState(value))
      expect(measured.reads()).toBe(2)
      yield* expectCacheNotReadAfterExpiry([measured.store.read, measured.store.readState], ticket, measured.reads)
    }))

  test('available submission metadata expires at 60 seconds without another cache read', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket, value } = yield* publishFresh(store)
      const intentId = 'd'.repeat(64)
      yield* reserve(sql, intentId, utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 1))
      const measured = cacheReadFixture(sql)
      const read = measured.store.readForSubmit(intentId)
      yield* advanceToTicket(ticket, 59_999)
      expect(yield* read).toEqual(observedBrokerState(value))
      expect(measured.reads()).toBe(1)
      yield* expectCacheNotReadAfterExpiry([read], ticket, measured.reads)
    }))

  test('missing or corrupt Valkey bytes fail without a database payload fallback', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      const { ticket } = yield* publishFresh(store)
      cacheFixture.values.clear()
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)
      yield* store.publish(ticket, snapshot(ticket), 0)
      for (const [key, value] of cacheFixture.values)
        if (key.startsWith('bayn:broker:state:')) cacheFixture.values.set(key, { ...value, value: 'invalid-json' })
      expect(Result.isFailure(yield* store.readState.pipe(Effect.result))).toBe(true)
    }))

  test('failed cache publication cannot expose availability or settle a capture claim', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      const failed = makeBrokerObservationStore(sql, accountId, revision, 60_000, {
        ...cacheFixture.cache,
        putAll: () => Effect.fail(new ValkeyCacheError({ operation: 'put', message: 'replica unavailable' })),
      })
      expect(Result.isFailure(yield* failed.publish(ticket, snapshot(ticket), 0).pipe(Effect.result))).toBe(true)
      const rows =
        yield* sql`SELECT available, snapshot_hash, state_hash FROM broker_observations WHERE account_id = ${accountId}`
      expect(rows).toEqual([{ available: false, snapshot_hash: null, state_hash: null }])
      const captures = yield* sql`SELECT settled FROM broker_observation_captures WHERE account_id = ${accountId}`
      expect(captures).toEqual([{ settled: false }])
    }))

  test('a capture is claimed only once across restarts, later captures and source rotation', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const captureId = randomUUID()
      expect(yield* store.begin(captureId, 0)).toBeDefined()
      expect((yield* store.begin(captureId, 0)).status).toBe(BrokerObservationClaimStatus.AlreadyClaimed)
      yield* claim(store)
      const restarted = observationStore(sql)
      expect((yield* restarted.begin(captureId, 0)).status).toBe(BrokerObservationClaimStatus.AlreadyClaimed)
      const rotated = observationStore(sql, { revision: 'f'.repeat(40) })
      yield* rotated.activate(0)
      expect(Result.isFailure(yield* restarted.begin(randomUUID(), 0).pipe(Effect.result))).toBe(true)
      expect((yield* rotated.begin(captureId, 0)).status).toBe(BrokerObservationClaimStatus.AlreadyClaimed)
      expect(yield* rotated.begin(randomUUID(), 0)).toBeDefined()
    }))

  test('activation adopts the legacy deadline and source rotation cannot shorten it', async () =>
    run(function* (sql, store) {
      const reservedUntil = yield* futureQuotaDeadline(sql)
      yield* store.activate(reservedUntil)
      expect(yield* store.begin(randomUUID(), reservedUntil + 1)).toEqual({
        status: BrokerObservationClaimStatus.QuotaWait,
        nextPollNotBeforeMs: reservedUntil,
      })
      const rotated = observationStore(sql, { revision: 'f'.repeat(40) })
      yield* rotated.activate(0)
      expect(yield* rotated.begin(randomUUID(), reservedUntil + 1)).toEqual({
        status: BrokerObservationClaimStatus.QuotaWait,
        nextPollNotBeforeMs: reservedUntil,
      })
      const rows = yield* sql`SELECT capture_id FROM broker_observation_captures WHERE account_id = ${accountId}`
      expect(rows).toHaveLength(0)
    }))

  test('concurrent captures share one durable quota reservation across worker restarts', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const reservedUntil = yield* futureQuotaDeadline(sql)
      const results = yield* Effect.all(
        [store.begin(randomUUID(), reservedUntil), store.begin(randomUUID(), reservedUntil)],
        { concurrency: 2 },
      )
      expect(results.filter((r) => r.status === BrokerObservationClaimStatus.Reserved)).toHaveLength(1)
      expect(results.filter((r) => r.status === BrokerObservationClaimStatus.QuotaWait)).toHaveLength(1)
      const restarted = observationStore(sql)
      expect(yield* restarted.begin(randomUUID(), reservedUntil)).toEqual({
        status: BrokerObservationClaimStatus.QuotaWait,
        nextPollNotBeforeMs: reservedUntil,
      })
      expect(
        yield* sql`SELECT capture_id FROM broker_observation_captures WHERE account_id = ${accountId}`,
      ).toHaveLength(1)
    }))

  test('an early notification cannot start HTTP before the original mutation deadline while the account turn is held', async () =>
    run(function* (sql, store) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* store.activate(0)
          const [timing] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([
              Schema.Struct({
                occurredAt: Schema.String,
                deadlineMs: Schema.Number,
              }),
            ]),
          )(
            yield* sql`WITH timing AS (SELECT clock_timestamp() AS occurred_at)
          SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
            ceil(EXTRACT(EPOCH FROM occurred_at + interval '1 second') * 1000)::double precision AS "deadlineMs"
          FROM timing`,
          )
          yield* reserve(sql, '1'.repeat(64), timing.occurredAt)
          const released = yield* Deferred.make<void>()
          let accountCompleted = false
          const accountTurn = yield* Deferred.await(released).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                accountCompleted = true
              }),
            ),
            Effect.forkScoped,
          )
          const until = (afterMs: number) => sql`SELECT pg_sleep(GREATEST(0,
          EXTRACT(EPOCH FROM ${timing.occurredAt}::timestamptz + ${afterMs} * interval '1 millisecond' - clock_timestamp())))`
          yield* until(50)
          yield* store.recordNotification(
            sourceEvent('2'.repeat(64), new Date(Date.parse(timing.occurredAt) + 50).toISOString()),
          )
          yield* until(150)
          const captureId = randomUUID()
          expect(yield* store.begin(captureId, timing.deadlineMs + 180_000)).toEqual({
            status: BrokerObservationClaimStatus.QuotaWait,
            nextPollNotBeforeMs: timing.deadlineMs,
          })
          yield* until(250)
          expect(yield* store.begin(captureId, timing.deadlineMs + 180_000)).toEqual({
            status: BrokerObservationClaimStatus.QuotaWait,
            nextPollNotBeforeMs: timing.deadlineMs,
          })
          expect(accountCompleted).toBe(false)
          expect(
            yield* sql`SELECT capture_id FROM broker_observation_captures WHERE account_id = ${accountId}`,
          ).toEqual([])
          yield* until(1000)
          const admitted = yield* store.begin(captureId, timing.deadlineMs + 180_000)
          if (admitted.status !== BrokerObservationClaimStatus.Reserved)
            throw new Error('Original mutation deadline did not admit its capture')
          yield* advanceToTicket(admitted.ticket)
          expect(yield* store.publish(admitted.ticket, snapshot(admitted.ticket), 0)).toBeDefined()
          expect(yield* store.readState).toEqual(observedBrokerState(snapshot(admitted.ticket)))
          expect(
            yield* sql`SELECT capture_id FROM broker_observation_captures WHERE account_id = ${accountId}`,
          ).toEqual([{ capture_id: captureId }])
          expect(accountCompleted).toBe(false)
          yield* Deferred.succeed(released, undefined)
          yield* Fiber.join(accountTurn)
          expect(accountCompleted).toBe(true)
        }),
      )
    }))

  test.each(['quota', 'mutation'] as const)(
    'capture admission retains the later %s deadline and ignores another account',
    async (later) =>
      run(function* (sql, store) {
        const [timing] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              occurredAt: Schema.String,
              mutationDeadlineMs: Schema.Number,
            }),
          ]),
        )(
          yield* sql`WITH timing AS (SELECT clock_timestamp() AS occurred_at)
        SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
          ceil(EXTRACT(EPOCH FROM occurred_at + interval '1 second') * 1000)::double precision AS "mutationDeadlineMs"
        FROM timing`,
        )
        const quotaDeadline = timing.mutationDeadlineMs + (later === 'quota' ? 5_000 : -500)
        yield* store.activate(quotaDeadline)
        yield* reserve(sql, '1'.repeat(64), timing.occurredAt)
        expect(yield* store.begin(randomUUID(), timing.mutationDeadlineMs + 180_000)).toEqual({
          status: BrokerObservationClaimStatus.QuotaWait,
          nextPollNotBeforeMs: Math.max(quotaDeadline, timing.mutationDeadlineMs),
        })
        expect(yield* sql`SELECT capture_id FROM broker_observation_captures WHERE account_id = ${accountId}`).toEqual(
          [],
        )
        const unrelated = observationStore(sql, { account: 'unrelated-account' })
        yield* unrelated.activate(0)
        expect((yield* unrelated.begin(randomUUID(), 0)).status).toBe(BrokerObservationClaimStatus.Reserved)
      }),
  )

  test('a raced invalidation settles only its own quota after completed HTTP', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const reservedUntil = yield* futureQuotaDeadline(sql)
      const captured = yield* store.begin(randomUUID(), reservedUntil)
      if (captured.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Missing capture')
      yield* advanceToTicket(captured.ticket)
      yield* store.invalidate
      expect(yield* store.publish(captured.ticket, snapshot(captured.ticket), 0)).toBeUndefined()
      yield* store.failed(captured.ticket, 0)
      const successor = yield* store.begin(randomUUID(), reservedUntil)
      expect(successor.status).toBe(BrokerObservationClaimStatus.Reserved)
      yield* store.failed(captured.ticket, 0)
      expect(yield* store.begin(randomUUID(), reservedUntil)).toEqual({
        status: BrokerObservationClaimStatus.QuotaWait,
        nextPollNotBeforeMs: reservedUntil,
      })
    }))

  test('publication retains measured HTTP debt instead of the lost-worker reservation', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const reservedUntil = yield* futureQuotaDeadline(sql)
      const captureId = randomUUID()
      const captured = yield* store.begin(captureId, reservedUntil)
      if (captured.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Missing capture')
      yield* advanceToTicket(captured.ticket)
      const measuredUntil = reservedUntil - 120000
      expect(yield* store.publish(captured.ticket, snapshot(captured.ticket), measuredUntil)).toBeDefined()
      expect(yield* store.begin(captureId, reservedUntil)).toEqual({
        status: BrokerObservationClaimStatus.AlreadyClaimed,
        nextPollNotBeforeMs: measuredUntil,
      })
      expect(yield* store.begin(randomUUID(), reservedUntil)).toEqual({
        status: BrokerObservationClaimStatus.QuotaWait,
        nextPollNotBeforeMs: measuredUntil,
      })
      expect(yield* store.read).toEqual(snapshot(captured.ticket))
    }))

  test('starts unavailable, publishes a complete cut and survives a reader restart', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      const restarted = observationStore(sql)
      expect(yield* restarted.read).toEqual(snapshot(ticket))
      expect(Result.getOrThrow(canonicalHashV1Result(yield* restarted.read))).toBe(
        Result.getOrThrow(canonicalHashV1Result(snapshot(ticket))),
      )
      yield* advanceToTicket(ticket, 60_000)
      expect(Result.isFailure(yield* restarted.read.pipe(Effect.result))).toBe(true)
    }))
  test('publishes current broker state during fee settlement and fences reconciliation and normal submission', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const held = yield* claim(store)
      yield* advanceToTicket(held)
      const pending = { ...snapshot(held), pendingCashFeeCount: 2 }
      expect(yield* store.publish(held, pending, 0)).toBeDefined()
      const restarted = observationStore(sql)
      expect(yield* restarted.readState).toEqual(observedBrokerState(pending))
      const readiness = yield* rolloutReadiness(sql, restarted)
      expect(readiness.status.status).toBe(200)
      expect(readiness.trading.status).toBe(503)
      expect(readiness.current.broker?.accountBound).toBe(true)
      expect(readiness.current.broker?.readAvailable).toBe(false)
      expect(yield* Effect.flip(restarted.read)).toMatchObject({
        kind: BrokerReadErrorKind.ObservationPending,
        observationFailure: 'CASH_FEES_PENDING',
      })

      const intentId = 'd'.repeat(64)
      yield* reserve(sql, intentId, utcInstantFromEpochMillis(Date.parse(held.startedAt) + 1))
      yield* advanceToTicket(held, 2)
      expect(yield* Effect.flip(restarted.readForSubmit(intentId))).toMatchObject({
        kind: BrokerReadErrorKind.ObservationPending,
        observationFailure: 'CASH_FEES_PENDING',
      })
    }))

  test.each(['submit', 'settle', 'foreign-snapshot'])(
    'posted fees fence readiness without blocking the next reconciliation: %s',
    async (action) =>
      run(function* (sql, store) {
        yield* store.activate(0)
        const ticket = yield* claim(store)
        yield* advanceToTicket(ticket)
        const persistence = yield* makeExecutionPersistence(runtimeConfig).pipe(
          Effect.provideService(Journal, {
            post: () => Effect.void,
            verifyAccount: () => Effect.succeed(true),
            check: Effect.void,
            checkRun: () => Effect.void,
            journalAndReconcile: () => Effect.die('unexpected simulation journal call'),
          }),
          Effect.provide(WriterFenceLive),
          Effect.provideService(PgClient.PgClient, sql),
        )
        const before = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) - 1000)
        const baseline = observedBrokerSnapshotFixture(accountId, before)
        yield* persistStableSnapshot(persistence, baseline.snapshot, Effect.succeed(before))
        const captured = snapshot(ticket)
        const fee = {
          value: { accountId, activityId: 'posted', date: ticket.startedAt.slice(0, 10), netAmountMicros: '-40000' },
          evidence: captured.snapshot.account.evidence,
        }
        const cut = {
          ...captured,
          snapshot: { ...captured.snapshot, history: { ...captured.snapshot.history, fees: [fee] } },
        }
        expect(yield* store.publish(ticket, cut, 0)).toBeDefined()
        const read = yield* store.readForReconciliation
        const pending = yield* Effect.flip(
          persistStableSnapshot(persistence, read.observation.snapshot, Effect.succeed(ticket.startedAt)),
        )
        expect(pending).toMatchObject({ observationFailure: 'CASH_FEES_PENDING' })
        const restarted = observationStore(sql)
        expect((yield* restarted.readForReconciliation).observation).toEqual(cut)
        expect(yield* restarted.readState).toEqual({ ...observedBrokerState(cut), pendingCashFeeCount: 1 })
        const readiness = yield* rolloutReadiness(sql, restarted)
        expect(readiness.trading.status).toBe(503)
        expect(readiness.current.broker?.accountBound).toBe(true)
        expect(readiness.current.broker?.readAvailable).toBe(false)
        expect(readiness.current.broker?.observationFailure).toBe('CASH_FEES_PENDING')
        const intentId = 'd'.repeat(64)
        if (action === 'foreign-snapshot') {
          // The account-event foreign key only binds the event ID. A foreign snapshot
          // cannot establish this account's cash baseline or revive an older exact cut.
          const other = observedBrokerSnapshotFixture('other-account', before)
          yield* persistStableSnapshot(persistence, other.snapshot, Effect.succeed(before))
          const inserted = yield* sql`INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash,
            status, discrepancies, reconciled_at, account_event_id, position_snapshot_id
          )
          SELECT ${sha256('foreign-snapshot')}, r.schema_version, r.account_id, r.expected_hash, r.observed_hash,
            r.content_hash, r.status, r.discrepancies, r.reconciled_at + interval '1 millisecond',
            a.event_id, r.position_snapshot_id
          FROM reconciliations r CROSS JOIN account_snapshots a
          WHERE r.account_id = ${accountId} AND a.account_id = 'other-account' RETURNING reconciliation_id`
          expect(inserted).toHaveLength(1)
          expect((yield* restarted.readState).pendingCashFeeCount).toBe(0)
          return
        }
        if (action === 'submit') {
          yield* reserve(sql, intentId, utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 1))
          yield* advanceToTicket(ticket, 2)
          expect(yield* Effect.flip(restarted.readForSubmit(intentId))).toMatchObject({
            kind: BrokerReadErrorKind.ObservationPending,
            observationFailure: 'CASH_FEES_PENDING',
          })
          return
        }

        const next = yield* claim(store)
        yield* advanceToTicket(next)
        const fresh = snapshot(next)
        const cashMicros = (
          BigInt(fresh.snapshot.account.value.cashMicros) + BigInt(fee.value.netAmountMicros)
        ).toString()
        const value = {
          ...fresh.snapshot.account.value,
          cashMicros,
          equityMicros: cashMicros,
          buyingPowerMicros: cashMicros,
        }
        const settled = {
          ...fresh,
          snapshot: {
            ...fresh.snapshot,
            account: {
              value,
              evidence: { ...fresh.snapshot.account.evidence, contentHash: sha256(JSON.stringify(value)) },
            },
            history: { ...fresh.snapshot.history, fees: [fee] },
          },
        }
        expect(yield* store.publish(next, settled, 0)).toBeDefined()
        expect((yield* restarted.readState).pendingCashFeeCount).toBe(1)
        const current = yield* restarted.readForReconciliation
        const result = yield* persistStableSnapshot(
          persistence,
          current.observation.snapshot,
          Effect.succeed(next.startedAt),
        )
        expect(result.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
        yield* current.complete
        expect(yield* restarted.readState).toEqual(observedBrokerState(settled))
        yield* reserve(sql, intentId, utcInstantFromEpochMillis(Date.parse(next.startedAt) + 1))
        yield* advanceToTicket(next, 2)
        expect(yield* restarted.readForSubmit(intentId)).toEqual(observedBrokerState(settled))
      }),
  )

  test('source-wait reuse requires the same reconciled observation and current durable broker facts', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      const read = yield* store.readForReconciliation
      yield* read.complete
      const { store: reader, reads } = cacheReadFixture(sql)
      const version = {
        reconciliationId: sha256('source-wait exact reconciliation'),
        reconciledAt: ticket.startedAt,
        authorityGenerationHash: generationHash,
        authorityVersion: 1,
      }
      const stateHash = sha256('source-wait exact state')
      const identity = Result.getOrThrow(
        makeBrokerIdentity({
          schemaVersion: 'bayn.broker-identity.v2',
          provider: BrokerProvider.Alpaca,
          environment: BrokerEnvironment.Sandbox,
          accountId,
        }),
      )
      yield* makeObserveAuthorityInterpreter(
        sql,
        makeAuthorityPostgres(sql),
        identity,
      ).readOrInitializeObserveAuthority({
        generationHash,
        maximum: Authority.Observe,
      })
      yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at)
        VALUES (${version.reconciliationId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${stateHash}, ${stateHash},
          ${stateHash}, 'EXACT', '[]'::jsonb, ${version.reconciledAt})`
      expect(yield* reader.isReconciliationCurrent(read.cut, version)).toBe(true)
      expect(yield* reader.isReconciliationCurrent(read.cut, { ...version, authorityVersion: 2 })).toBe(false)
      expect(yield* reader.isReconciliationCurrent(read.cut, { ...version, reconciliationId: 'e'.repeat(64) })).toBe(
        false,
      )

      yield* advanceToTicket(ticket, 2)
      const arrivedAt = yield* currentUtcInstant
      yield* store.recordNotification(sourceEvent('f'.repeat(64), arrivedAt))
      expect(yield* reader.isReconciliationCurrent(read.cut, version)).toBe(false)
      const replacement = yield* claim(store)
      yield* advanceToTicket(replacement)
      expect(yield* store.publish(replacement, { ...snapshot(replacement), pendingCashFeeCount: 1 }, 0)).toBeDefined()
      expect(yield* reader.isReconciliationCurrent(read.cut, version)).toBe(false)
      expect(reads()).toBe(0)
    }))

  test('source-wait reuse rejects missing notification fences and authority restrictions or rotations', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      const read = yield* store.readForReconciliation
      yield* read.complete
      const { store: reader, reads } = cacheReadFixture(sql)
      const version = {
        reconciliationId: sha256('source-wait fence-and-authority reconciliation'),
        reconciledAt: ticket.startedAt,
        authorityGenerationHash: generationHash,
        authorityVersion: 1,
      }
      const stateHash = sha256('source-wait fence-and-authority state')
      const identity = Result.getOrThrow(
        makeBrokerIdentity({
          schemaVersion: 'bayn.broker-identity.v2',
          provider: BrokerProvider.Alpaca,
          environment: BrokerEnvironment.Sandbox,
          accountId,
        }),
      )
      const authority = makeObserveAuthorityInterpreter(sql, makeAuthorityPostgres(sql), identity)
      yield* authority.readOrInitializeObserveAuthority({
        generationHash,
        maximum: Authority.Observe,
      })
      yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at)
        VALUES (${version.reconciliationId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${stateHash}, ${stateHash},
          ${stateHash}, 'EXACT', '[]'::jsonb, ${version.reconciledAt})`
      expect(yield* reader.isReconciliationCurrent(read.cut, version)).toBe(true)

      // Durable authority restriction bumps authority_state.version and invalidates reuse.
      yield* restrictAuthority(sql, 'operator emergency stop', ticket.startedAt)
      expect(yield* reader.isReconciliationCurrent(read.cut, version)).toBe(false)

      // Authority generation rotation invalidates both the prior generation and prior version.
      yield* sql`SELECT pg_sleep(0.01)`
      const rotatedGeneration = 'c'.repeat(64)
      const rotated = yield* authority.ensureAuthorityGeneration({
        generationHash: rotatedGeneration,
        maximum: Authority.Observe,
      })
      expect(yield* reader.isReconciliationCurrent(read.cut, { ...version, authorityVersion: rotated.version })).toBe(
        false,
      )
      const rotatedVersion = {
        ...version,
        authorityGenerationHash: rotatedGeneration,
        authorityVersion: rotated.version,
      }
      expect(yield* reader.isReconciliationCurrent(read.cut, rotatedVersion)).toBe(true)

      // Missing notification_fence_at must never pass reuse even when financial_reconciliation_fence_at is also NULL.
      yield* sql`UPDATE broker_observations
        SET notification_fence_at = NULL, financial_reconciliation_fence_at = NULL
        WHERE account_id = ${accountId}`
      const uncoveredAt = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 200)
      yield* sql`INSERT INTO broker_source_events
        (account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification)
        VALUES (${accountId}, ${'9'.repeat(64)}, ${revision}, ${uncoveredAt}::timestamptz,
          ${uncoveredAt}::timestamptz, 'TradeUpdate', 'session-null-fence', '{}'::jsonb)`
      expect(yield* reader.isReconciliationCurrent(read.cut, rotatedVersion)).toBe(false)
      expect(reads()).toBe(0)
    }))
  test('persists source precision and hashes across a reader restart', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      const value = observedBrokerSnapshotFixture(accountId, ticket.startedAt, '2026-09-29T17:15:20.123456Z')
      expect(yield* store.publish(ticket, value, 0)).toBeDefined()
      const restarted = observationStore(sql)
      const read = yield* restarted.read
      expect(read).toEqual(value)
      expect(read.snapshot.history.orders.rows[0]?.value.createdAt).toBe('2026-09-29T17:15:20.123456Z')
      expect(read.recentFills.value.items[0]?.transactionTime).toBe('2026-09-29T17:15:20.123456Z')
      expect(Result.getOrThrow(canonicalHashV1Result(read))).toBe(Result.getOrThrow(canonicalHashV1Result(value)))
    }))
  test('rejects an undecodable cut before publishing availability or payload', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      const malformed = observedBrokerSnapshotFixture(accountId, ticket.startedAt, '2026-02-30T17:15:20.123456Z')
      expect(Result.isFailure(yield* store.publish(ticket, malformed, 0).pipe(Effect.result))).toBe(true)
      const rows =
        yield* sql`SELECT available, state_hash, snapshot_hash FROM broker_observations WHERE account_id = ${accountId}`
      expect(rows).toEqual([{ available: false, state_hash: null, snapshot_hash: null }])
    }))
  test.each(['invalidate', 'failed', 'new-ticket', 'revision'] as const)(
    'rejects late publication after %s',
    async (change) =>
      run(function* (sql, store) {
        yield* store.activate(0)
        const ticket = yield* claim(store)
        yield* advanceToTicket(ticket)
        if (change === 'invalidate') yield* store.invalidate
        if (change === 'failed') {
          const next = yield* claim(store)
          yield* store.failed(next, 0)
        }
        if (change === 'new-ticket') yield* claim(store)
        if (change === 'revision') yield* observationStore(sql, { revision: 'b'.repeat(40) }).activate(0)
        expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeUndefined()
        expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      }),
  )

  test('replaying an unfinished capture invalidates the old cut and fences its late publication', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      const previous = yield* claim(store)
      yield* advanceToTicket(previous)
      expect(yield* store.publish(previous, snapshot(previous), 0)).toBeDefined()
      const captureId = randomUUID()
      const unfinished = yield* claim(store, captureId)
      yield* advanceToTicket(unfinished)
      expect(Result.isSuccess(yield* store.read.pipe(Effect.result))).toBe(true)
      expect((yield* store.begin(captureId, 0)).status).toBe(BrokerObservationClaimStatus.AlreadyClaimed)
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      expect(yield* store.publish(unfinished, snapshot(unfinished), 0)).toBeUndefined()
    }))

  test('replay preserves a published lost result and cannot invalidate a newer cut', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      const captureId = randomUUID()
      const published = yield* claim(store, captureId)
      yield* advanceToTicket(published)
      expect(yield* store.publish(published, snapshot(published), 0)).toBeDefined()
      expect((yield* store.begin(captureId, 0)).status).toBe(BrokerObservationClaimStatus.AlreadyClaimed)
      expect(yield* store.read).toEqual(snapshot(published))
      const oldPending = randomUUID()
      yield* store.begin(oldPending, 0)
      const current = yield* claim(store)
      yield* advanceToTicket(current)
      expect(yield* store.publish(current, snapshot(current), 0)).toBeDefined()
      expect((yield* store.begin(oldPending, 0)).status).toBe(BrokerObservationClaimStatus.AlreadyClaimed)
      expect(yield* store.read).toEqual(snapshot(current))
    }))

  test('interrupting the owned unfinished capture fences its old cut without releasing unknown HTTP debt', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const previous = yield* claim(store)
      yield* advanceToTicket(previous)
      expect(yield* store.publish(previous, snapshot(previous), 0)).toBeDefined()
      const reservedUntil = yield* futureQuotaDeadline(sql)
      const captureId = randomUUID()
      const captured = yield* store.begin(captureId, reservedUntil)
      if (captured.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Missing capture')
      yield* advanceToTicket(captured.ticket)
      expect(yield* store.read).toEqual(snapshot(previous))
      yield* store.interrupt(captureId)
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      expect(yield* store.publish(captured.ticket, snapshot(captured.ticket), 0)).toBeUndefined()
      expect(yield* store.begin(randomUUID(), reservedUntil)).toEqual({
        status: BrokerObservationClaimStatus.QuotaWait,
        nextPollNotBeforeMs: reservedUntil,
      })
    }))

  test.each(['newer-capture', 'newer-revision', 'published', 'unclaimed'] as const)(
    'an interrupted poll preserves the successful %s observation',
    async (change) =>
      run(function* (sql, store) {
        yield* store.activate(0)
        const captureId = randomUUID()
        const predecessor = yield* claim(store, captureId)
        let currentStore = store
        let current = predecessor
        if (change === 'newer-revision') {
          currentStore = observationStore(sql, { revision: 'f'.repeat(40) })
          yield* currentStore.activate(0)
        }
        if (change === 'newer-capture' || change === 'newer-revision') current = yield* claim(currentStore)
        yield* advanceToTicket(current)
        expect(yield* currentStore.publish(current, snapshot(current), 0)).toBeDefined()
        yield* store.interrupt(change === 'unclaimed' ? randomUUID() : captureId)
        expect(yield* currentStore.read).toEqual(snapshot(current))
        expect(yield* currentStore.readState).toEqual(observedBrokerState(snapshot(current)))
      }),
  )

  test('latest poll failure closes a previously fresh projection and cannot overwrite a newer poll', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      yield* publishFresh(store)
      const second = yield* claim(store)
      yield* store.failed(second, 0)
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      const { ticket: third } = yield* publishFresh(store)
      yield* store.failed(second, 0)
      expect(yield* store.read).toEqual(snapshot(third))
    }))
  const pendingFixture = (
    sql: PgClient.PgClient,
    store: ReturnType<typeof makeBrokerObservationStore>,
    mask: number,
    offsetMs = 1,
  ) =>
    Effect.gen(function* () {
      yield* store.activate(0)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
      // Give all three fixture boundaries the same exact millisecond. Production
      // publication continues to use its own independently recorded timestamps.
      yield* sql`UPDATE broker_observations SET completed_at = ${ticket.startedAt}::timestamptz,
        notification_fence_at = ${ticket.startedAt}::timestamptz WHERE account_id = ${accountId}`
      const at = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + offsetMs)
      if ((mask & 1) !== 0) yield* reserve(sql, '9'.repeat(64), at)
      if ((mask & 2) !== 0)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
              source_event_id, source_sequence, occurred_at, observed_at) VALUES (${'7'.repeat(64)}, 'bayn.paper-broker-event.v1',
              ${'7'.repeat(64)}, 'FILL', 'ALPACA', ${accountId}, 'pending-fill', 1, ${at}, ${at})`
            yield* sql`INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
              symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
              VALUES (${'7'.repeat(64)}, ${accountId}, 'bayn.fill.v2', 'pending-fill', 'pending-order', 'pending-client',
              'AAPL', 'BUY', '1000000000', '100000000000', '0', ${at.replace('Z', '000000Z')})`
          }),
        )
      if ((mask & 4) !== 0)
        yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind)
          VALUES (${accountId}, ${'8'.repeat(64)}, ${revision}, ${at}::timestamptz, ${at}::timestamptz, 'LEGACY_RECEIPT')`
      yield* advanceToTicket(ticket, 1000)
      return ticket
    })

  test.each([1, 2, 3, 4, 5, 6, 7])(
    'projects the selected pending cut fence mask %s without admitting it',
    async (mask) =>
      run(function* (sql, store) {
        yield* pendingFixture(sql, store, mask)
        const { result, attributes } = yield* readWithPendingFences(store.readState)
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure.kind).toBe(BrokerReadErrorKind.ObservationPending)
          expect(result.failure.retryable).toBe(true)
        }
        expect(attributes).toEqual({
          'bayn.broker.observation.pending.newer_mutation': (mask & 1) !== 0,
          'bayn.broker.observation.pending.newer_broker_event': (mask & 2) !== 0,
          'bayn.broker.observation.pending.newer_notification': (mask & 4) !== 0,
        })
      }),
  )

  test.each([
    [1, -1, false],
    [1, 0, true],
    [1, 1, true],
    [2, -1, false],
    [2, 0, false],
    [2, 1, true],
    [4, -1, false],
    [4, 0, false],
    [4, 1, true],
  ] as const)('retains fence %s boundary %s semantics', async (mask, offsetMs, pending) =>
    run(function* (sql, store) {
      yield* pendingFixture(sql, store, mask, offsetMs)
      const { result, attributes } = yield* readWithPendingFences(store.readState)
      expect(Result.isFailure(result)).toBe(pending)
      if (Result.isFailure(result)) expect(result.failure.kind).toBe(BrokerReadErrorKind.ObservationPending)
      expect(attributes).toEqual(
        pending
          ? {
              'bayn.broker.observation.pending.newer_mutation': mask === 1,
              'bayn.broker.observation.pending.newer_broker_event': mask === 2,
              'bayn.broker.observation.pending.newer_notification': mask === 4,
            }
          : {},
      )
    }),
  )

  test.each(['future-completion', 'inverted-poll', 'expired', 'foreign-revision'] as const)(
    'does not label an excluded %s cut with pending fences',
    async (condition) =>
      run(function* (sql, store) {
        const ticket = yield* pendingFixture(sql, store, 7)
        if (condition === 'future-completion')
          yield* sql`UPDATE broker_observations SET completed_at = ${ticket.startedAt}::timestamptz + interval '2 seconds' WHERE account_id = ${accountId}`
        if (condition === 'inverted-poll')
          yield* sql`UPDATE broker_observations SET completed_at = ${ticket.startedAt}::timestamptz - interval '1 millisecond' WHERE account_id = ${accountId}`
        if (condition === 'expired') yield* advanceToTicket(ticket, 60_000)
        const reader = condition === 'foreign-revision' ? observationStore(sql, { revision: 'b'.repeat(40) }) : store
        const { result, attributes } = yield* readWithPendingFences(reader.readState)
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure.kind).toBe(BrokerReadErrorKind.Timeout)
          expect(result.failure.observationFailure).toBe('NO_ADMISSIBLE_CUT')
          expect(result.failure.message).toContain(
            condition === 'foreign-revision'
              ? 'source revision differs'
              : condition === 'expired'
                ? 'expired'
                : 'invalid-clock',
          )
        }
        expect(attributes).toEqual({})
      }),
  )

  test.each([1, 4])(
    'bounds diagnostic query work against the same pending cut with retained history: %s',
    async (mask) =>
      run(function* (sql, store) {
        const ticket = yield* pendingFixture(sql, store, mask)
        if (mask === 4)
          yield* reserve(sql, '9'.repeat(64), utcInstantFromEpochMillis(Date.parse(ticket.startedAt) - 60_000))
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Migrated indexes and column constraints, isolated from other fixtures.
            // These tables contain synthetic read-path history, not financial postings.
            yield* sql`CREATE TEMP TABLE mutation_events (LIKE public.mutation_events INCLUDING ALL) ON COMMIT DROP`
            yield* sql`INSERT INTO mutation_events SELECT * FROM public.mutation_events`
            yield* sql`INSERT INTO mutation_events
              (event_id,schema_version,mutation_id,intent_id,sequence,operation,event_type,request_hash,consistency_delay_ms,occurred_at)
              SELECT md5('mutation-' || n) || md5(n::text), 'bayn.paper-mutation-event.v1',
                ${'9'.repeat(64)}, ${'9'.repeat(64)}, n + 1, 'SUBMIT', 'RECOVERY_UNKNOWN', ${'f'.repeat(64)}, 1000,
                ${ticket.startedAt}::timestamptz - interval '60 seconds'
              FROM generate_series(1,8192) AS n`
            yield* sql`CREATE TEMP TABLE broker_events (LIKE public.broker_events INCLUDING ALL) ON COMMIT DROP`
            yield* sql`CREATE TRIGGER broker_event_projection_hash BEFORE INSERT ON pg_temp.broker_events
              FOR EACH ROW EXECUTE FUNCTION initialize_broker_event_projection_hash()`
            yield* sql`INSERT INTO broker_events
              (event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at)
              SELECT md5('event-' || n) || md5(n::text), 'bayn.paper-broker-event.v1', md5(n::text) || md5('content-' || n),
                'ACCOUNT', 'ALPACA', CASE WHEN n <= 4096 THEN ${accountId} ELSE 'foreign-account' END,
                'history-' || n, n, ${ticket.startedAt}::timestamptz - interval '60 seconds',
                ${ticket.startedAt}::timestamptz + CASE WHEN n <= 4096 THEN interval '-60 seconds' ELSE interval '60 seconds' END
              FROM generate_series(1,8192) AS n`
            yield* sql`CREATE TEMP TABLE broker_source_events (LIKE public.broker_source_events INCLUDING ALL) ON COMMIT DROP`
            yield* sql`INSERT INTO broker_source_events SELECT * FROM public.broker_source_events`
            yield* sql`INSERT INTO broker_source_events(account_id,event_id,source_revision,received_at,recorded_at,event_kind)
              SELECT CASE WHEN n <= 4096 THEN ${accountId} ELSE 'foreign-account' END,
                md5('receipt-' || n) || md5(n::text), ${revision},
                ${ticket.startedAt}::timestamptz - interval '60 seconds',
                ${ticket.startedAt}::timestamptz + CASE WHEN n <= 4096 THEN interval '-60 seconds' ELSE interval '60 seconds' END,
                'LEGACY_RECEIPT'
              FROM generate_series(1,8192) AS n`
            yield* sql`ANALYZE mutation_events`
            yield* sql`ANALYZE broker_events`
            yield* sql`ANALYZE broker_source_events`
            yield* sql`ANALYZE intents`
            yield* sql`ANALYZE broker_observations`
            const reads: Statement<unknown>[] = []
            const { result, attributes } = yield* readWithPendingFences(observationStore(sql).readState).pipe(
              Effect.provideService(CurrentTransformer, (statement) =>
                Effect.sync(() => {
                  reads.push(statement)
                  return statement
                }),
              ),
            )
            expect(Result.isFailure(result)).toBe(true)
            if (Result.isFailure(result)) expect(result.failure.kind).toBe(BrokerReadErrorKind.ObservationPending)
            expect(attributes).toEqual({
              'bayn.broker.observation.pending.newer_mutation': mask === 1,
              'bayn.broker.observation.pending.newer_broker_event': false,
              'bayn.broker.observation.pending.newer_notification': mask === 4,
            })
            expect(reads).toHaveLength(2)
            const [admission, pending] = reads
            if (admission === undefined || pending === undefined)
              throw new Error('Expected admission and pending queries')
            const [query, parameters] = pending.compile()
            // PostgreSQL prunes the three unused diagnostic projections here;
            // the parameters, predicates, selected row and snapshot stay identical.
            const baselineQuery = `SELECT snapshot_hash,state_hash,"observedAt" FROM (${query}) AS pending`
            const decodeCut = Schema.decodeUnknownEffect(
              Schema.Array(
                Schema.Struct({
                  snapshot_hash: Schema.String,
                  state_hash: Schema.String,
                  observedAt: Schema.String,
                }),
              ),
            )
            const baselineRows = yield* sql.unsafe(baselineQuery, parameters).pipe(Effect.flatMap(decodeCut))
            const diagnosticRows = yield* sql.unsafe(query, parameters).pipe(Effect.flatMap(decodeCut))
            expect(diagnosticRows).toEqual(baselineRows)
            const explain = (statement: string, args = parameters, expectedRows = 1) =>
              sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`, args).pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(
                    Schema.Array(
                      Schema.Struct({
                        'QUERY PLAN': Schema.Array(
                          Schema.Struct({
                            Plan: Schema.Record(Schema.String, Schema.Unknown),
                            'Execution Time': Schema.Number,
                          }),
                        ),
                      }),
                    ),
                  ),
                ),
                Effect.map((rows) => {
                  const plan = rows[0]?.['QUERY PLAN'][0]
                  if (plan === undefined) throw new Error('Missing pending-cut query plan')
                  const blocks = [
                    'Shared Hit Blocks',
                    'Shared Read Blocks',
                    'Local Hit Blocks',
                    'Local Read Blocks',
                  ].reduce((sum, key) => sum + Number(plan.Plan[key] ?? 0), 0)
                  expect(plan.Plan['Actual Rows']).toBe(expectedRows)
                  return { blocks, executionMs: plan['Execution Time'], plan: plan.Plan }
                }),
              )
            const [admissionQuery, admissionArgs] = admission.compile()
            const rejected = yield* explain(admissionQuery, admissionArgs, 0)
            yield* Effect.logInfo('Broker admission with retained history', {
              mask,
              blocks: rejected.blocks,
              executionMs: rejected.executionMs,
            })
            expect(rejected.blocks).toBeLessThanOrEqual(64)
            for (const reversed of [false, true, false]) {
              const first = yield* explain(reversed ? query : baselineQuery)
              const second = yield* explain(reversed ? baselineQuery : query)
              const baseline = reversed ? second : first
              const diagnostic = reversed ? first : second
              yield* Effect.logInfo('Pending-cut diagnostic query plan sample', {
                mask,
                historyRowsPerTable: 8192,
                diagnosticFirst: reversed,
                baselineBlocks: baseline.blocks,
                diagnosticBlocks: diagnostic.blocks,
                baselineExecutionMs: baseline.executionMs,
                diagnosticExecutionMs: diagnostic.executionMs,
                plans: JSON.stringify({ baseline: baseline.plan, diagnostic: diagnostic.plan }),
              })
              // The extra projection probes are not free. Bound their logical
              // read amplification without asserting timing on a shared CI host.
              expect(diagnostic.blocks).toBeLessThanOrEqual(baseline.blocks * 3 + 64)
            }
          }),
        )
      }),
  )

  test('waits for a post-mutation cut only within the lifetime of a successful observation', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: first } = yield* publishFresh(store)
      yield* reserve(sql, '9'.repeat(64), utcInstantFromEpochMillis(Date.parse(first.startedAt) + 1))
      yield* advanceToTicket(first, 1000)
      expect((yield* Effect.flip(store.read)).kind).toBe(BrokerReadErrorKind.ObservationPending)
      yield* store.invalidate
      expect((yield* Effect.flip(store.read)).kind).toBe(BrokerReadErrorKind.ObservationPending)
      yield* advanceToTicket(first, 60_000)
      const expired = yield* Effect.flip(store.read)
      expect(expired.kind).toBe(BrokerReadErrorKind.Timeout)
      expect(expired.observationFailure).toBe('NO_ADMISSIBLE_CUT')
    }))
  test('does not classify a failed poll, foreign revision or corrupt invalidated cut as an expected wait', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: first } = yield* publishFresh(store)
      yield* reserve(sql, '9'.repeat(64), utcInstantFromEpochMillis(Date.parse(first.startedAt) + 1))
      yield* advanceToTicket(first, 1000)
      const foreign = observationStore(sql, { revision: 'b'.repeat(40) })
      expect((yield* Effect.flip(foreign.read)).kind).toBe(BrokerReadErrorKind.Timeout)
      yield* sql`UPDATE broker_observations SET snapshot_hash = ${'0'.repeat(64)} WHERE account_id = ${accountId}`
      const corrupt = yield* Effect.flip(store.read)
      expect(corrupt.kind).toBe(BrokerReadErrorKind.Timeout)
      expect(corrupt.observationFailure).toBeUndefined()
      yield* sql`UPDATE broker_observations SET snapshot_hash = ${Result.getOrThrow(canonicalHashV1Result(snapshot(first)))} WHERE account_id = ${accountId}`
      yield* sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
          ${first.startedAt}::timestamptz + interval '1001 milliseconds' - clock_timestamp())))`
      const second = yield* claim(store)
      yield* store.failed(second, 0)
      const failed = yield* Effect.flip(store.read)
      expect(failed.kind).toBe(BrokerReadErrorKind.Timeout)
      expect(failed.message).toContain('incomplete')
    }))
  test.each(['failed', 'interrupted'] as const)(
    'status routing stays independent of exact-revision trading readiness through a %s handoff poll',
    async (failure) =>
      run(function* (sql, store) {
        yield* store.activate(0)
        const { ticket: first } = yield* publishFresh(store)
        yield* sql`INSERT INTO authority_generations
          (generation_hash, schema_version, maximum, authority_version, activated_at)
          VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${first.startedAt})`
        const authorityBefore = yield* sql`SELECT * FROM authority_generations ORDER BY generation_hash`
        const successor = observationStore(sql, { revision: 'b'.repeat(40) })
        const assertReadiness = (reader: typeof store, tradingStatus: 200 | 503) =>
          Effect.gen(function* () {
            const health = yield* rolloutReadiness(sql, reader)
            expect(health.status).toMatchObject({ status: 200, body: { ready: true } })
            expect(health.trading).toMatchObject({ status: tradingStatus, body: { ready: tradingStatus === 200 } })
            if (tradingStatus === 503) expect(health.current.broker?.readAvailable).toBe(false)
            return health
          })

        // A prepared status API may route before ownership moves, but cannot read a foreign cut.
        yield* assertReadiness(store, 200)
        yield* assertReadiness(successor, 503)
        expect(yield* store.readState).toEqual(observedBrokerState(snapshot(first)))

        yield* successor.activate(0)
        const captureId = randomUUID()
        const pending = yield* claim(successor, captureId)
        yield* advanceToTicket(pending)
        if (failure === 'failed') yield* successor.failed(pending, 0)
        else yield* successor.interrupt(captureId)
        yield* assertReadiness(store, 503)
        yield* assertReadiness(successor, 503)
        expect(yield* store.publish(first, snapshot(first), 0)).toBeUndefined()

        const next = yield* claim(successor)
        yield* advanceToTicket(next)
        yield* successor.publish(next, snapshot(next), 0)
        yield* assertReadiness(successor, 200)
        yield* assertReadiness(store, 503)

        yield* advanceToTicket(next, 60_000)
        const stale = yield* assertReadiness(successor, 503)
        expect(stale.current.broker?.error).toContain('stale-observation')
        yield* assertReadiness(store, 503)
        expect(
          statusReadinessResponseDecision(stale.current, {
            ...stale.freshness,
            nowMs: stale.freshness.nowMs + stale.freshness.leaseMs,
          }),
        ).toMatchObject({ status: 503, body: { ready: false } })
        expect(yield* sql`SELECT * FROM authority_generations ORDER BY generation_hash`).toEqual(authorityBefore)
      }),
  )

  test('revision handoff blocks both readers until fresh publication and never admits the predecessor again', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: first, value: previous } = yield* publishFresh(store)
      expect(yield* store.readState).toEqual(observedBrokerState(previous))
      yield* sql`INSERT INTO authority_generations
          (generation_hash, schema_version, maximum, authority_version, activated_at)
          VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${first.startedAt})`
      const authorityBefore = yield* sql`SELECT * FROM authority_generations ORDER BY generation_hash`

      const successor = observationStore(sql, { revision: 'b'.repeat(40) })
      yield* successor.activate(0)
      for (const reader of [store, successor]) {
        const unavailable = yield* Effect.flip(reader.readState)
        expect(unavailable.kind).toBe(BrokerReadErrorKind.Timeout)
        expect(unavailable.observationFailure).toBe('NO_ADMISSIBLE_CUT')
      }

      const next = yield* claim(successor)
      yield* advanceToTicket(next)
      const current = snapshot(next)
      yield* successor.publish(next, current, 0)
      expect(yield* successor.readState).toEqual(observedBrokerState(current))
      const predecessor = yield* Effect.flip(store.readState)
      expect(predecessor.kind).toBe(BrokerReadErrorKind.Timeout)
      expect(predecessor.observationFailure).toBe('NO_ADMISSIBLE_CUT')
      expect(yield* store.publish(first, previous, 0)).toBeUndefined()
      expect(yield* successor.readState).toEqual(observedBrokerState(current))

      yield* advanceToTicket(next, 60_000)
      expect((yield* Effect.flip(successor.readState)).message).toContain('stale-observation')
      expect(yield* sql`SELECT * FROM authority_generations ORDER BY generation_hash`).toEqual(authorityBefore)
    }))

  test.each([
    ['absent', 'absent'],
    ['same-revision', 'unpublished'],
    ['foreign-revision', 'source revision differs from this runtime'],
  ] as const)('identifies the latest rejected broker projection: %s', async (state, reason) =>
    run(function* (sql, store) {
      if (state === 'same-revision') yield* store.activate(0)
      if (state === 'foreign-revision') yield* observationStore(sql, { revision: 'b'.repeat(40) }).activate(0)
      const reads: Statement<unknown>[] = []
      const unavailable = yield* Effect.flip(store.readState).pipe(
        Effect.provideService(CurrentTransformer, (statement) =>
          Effect.sync(() => {
            reads.push(statement)
            return statement
          }),
        ),
      )
      expect(reads).toHaveLength(2)
      expect(unavailable.kind).toBe(BrokerReadErrorKind.Timeout)
      expect(unavailable.retryable).toBe(true)
      expect(unavailable.observationFailure).toBe('NO_ADMISSIBLE_CUT')
      expect(unavailable.message).toContain(reason)
      expect(unavailable.message).not.toContain(accountId)
      expect(unavailable.message).not.toContain(revision)
    }),
  )

  test('a rejected read distinguishes an invalidated snapshot from expiry and an incomplete capture', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket } = yield* publishFresh(store)
      yield* store.invalidate
      const assertRejected = (state: string) =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(store.readState)
          expect(failure.kind).toBe(BrokerReadErrorKind.Timeout)
          expect(failure.observationFailure).toBe('NO_ADMISSIBLE_CUT')
          expect(failure.message).toBe(`Broker observation rejected (latest projection: ${state})`)
        })
      yield* assertRejected('invalidated')
      yield* advanceToTicket(ticket, 60_000)
      yield* assertRejected('expired')
      yield* sql`UPDATE broker_observations SET completed_at = poll_started_at - interval '1 millisecond'
        WHERE account_id = ${accountId}`
      yield* assertRejected('invalid-clock')
      yield* sql`UPDATE broker_observations SET completed_at = NULL WHERE account_id = ${accountId}`
      yield* assertRejected('incomplete')
    }))

  test('activation cannot classify a predecessor revision cut as a successful current-revision wait', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: first } = yield* publishFresh(store)
      yield* reserve(sql, '9'.repeat(64), utcInstantFromEpochMillis(Date.parse(first.startedAt) + 1))
      yield* advanceToTicket(first, 1000)
      const successor = observationStore(sql, { revision: 'b'.repeat(40) })
      yield* successor.activate(0)
      expect((yield* Effect.flip(successor.read)).kind).toBe(BrokerReadErrorKind.Timeout)
    }))
  test('a failed poll at the previous completion timestamp remains a failure after a mutation', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: first } = yield* publishFresh(store)
      yield* reserve(sql, '9'.repeat(64), utcInstantFromEpochMillis(Date.parse(first.startedAt) + 1))
      yield* advanceToTicket(first, 1000)
      yield* sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
          ${first.startedAt}::timestamptz + interval '1001 milliseconds' - clock_timestamp())))`
      const second = { ...(yield* claim(store)), startedAt: first.startedAt }
      yield* store.failed(second, 0)
      expect((yield* Effect.flip(store.read)).kind).toBe(BrokerReadErrorKind.Timeout)
    }))
  test('permits only the currently reserved intent start and denies concurrent starts', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket } = yield* publishFresh(store)
      const at = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 1)
      const firstId = '1'.repeat(64)
      const secondId = '2'.repeat(64)
      yield* reserve(sql, firstId, at)
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      expect(yield* store.readForSubmit(firstId)).toEqual(observedBrokerState(snapshot(ticket)))
      expect(Result.isFailure(yield* store.readForSubmit(secondId).pipe(Effect.result))).toBe(true)
      yield* reserve(sql, secondId, at)
      expect(Result.isFailure(yield* store.readForSubmit(firstId).pipe(Effect.result))).toBe(true)
      expect(Result.isFailure(yield* store.readForSubmit(secondId).pipe(Effect.result))).toBe(true)
    }))
  test('rejects mixed, corrupt and foreign-account persisted bytes', async () =>
    run(function* (_sql, store) {
      yield* store.activate(0)
      const { ticket } = yield* publishFresh(store)
      yield* Effect.sync(() => {
        for (const [key, entry] of cacheFixture.values)
          if (key.startsWith('bayn:broker:snapshot:')) {
            const changed = JSON.parse(entry.value)
            changed.snapshot.account.value.cashMicros = '0'
            cacheFixture.values.set(key, { ...entry, value: JSON.stringify(changed) })
          }
      })
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      const foreign = observedBrokerSnapshotFixture('other-account', ticket.startedAt)
      expect(Result.isFailure(yield* store.publish(ticket, foreign, 0).pipe(Effect.result))).toBe(true)
    }))
  test.each(['SUBMIT_STARTED', 'SUBMIT_UNKNOWN'] as const)(
    'retains reconciliation evidence while an old unresolved %s blocks submission',
    async (eventType) =>
      run(function* (sql, store) {
        yield* store.activate(0)
        const ticket = yield* claim(store)
        yield* advanceToTicket(ticket)
        const id = '3'.repeat(64)
        const at = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) - 10_000)
        yield* reserve(sql, id, at)
        if (eventType === 'SUBMIT_UNKNOWN')
          yield* sql`INSERT INTO mutation_events
        (event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type, request_hash, consistency_delay_ms, occurred_at)
        VALUES (${'4'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${id}, ${id}, 2, 'SUBMIT', ${eventType}, ${'f'.repeat(64)}, 1000, ${at})`
        expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
        expect(yield* store.read).toEqual(snapshot(ticket))
        const candidate = '8'.repeat(64)
        yield* reserve(sql, candidate, utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 1))
        expect(Result.isFailure(yield* store.readForSubmit(candidate).pipe(Effect.result))).toBe(true)
      }),
  )
  test.each([500, 2000])(
    'requires a settled mutation to precede the poll by the consistency delay: %s ms',
    async (ageMs) =>
      run(function* (sql, store) {
        yield* store.activate(0)
        const ticket = yield* claim(store)
        yield* advanceToTicket(ticket)
        const id = '5'.repeat(64)
        const at = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) - ageMs)
        yield* reserve(sql, id, at)
        yield* sql`INSERT INTO mutation_events
        (event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type, request_hash, consistency_delay_ms, occurred_at)
        VALUES (${'6'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${id}, ${id}, 2, 'SUBMIT', 'SUBMIT_REJECTED', ${'f'.repeat(64)}, 1000, ${at})`
        const hash = yield* store.publish(ticket, snapshot(ticket), 0)
        expect(hash !== undefined).toBe(ageMs > 1000)
      }),
  )
  test('a retained fill invalidates the published cut and rejects a late poll', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket } = yield* publishFresh(store)
      const at = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 1)
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
          source_event_id, source_sequence, occurred_at, observed_at) VALUES (${'7'.repeat(64)}, 'bayn.paper-broker-event.v1',
          ${'7'.repeat(64)}, 'FILL', 'ALPACA', ${accountId}, 'new-fill', 1, ${at}, ${at})`
          yield* sql`INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
          symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
          VALUES (${'7'.repeat(64)}, ${accountId}, 'bayn.fill.v2', 'new-fill', 'new-order', 'new-client',
          'AAPL', 'BUY', '1000000000', '100000000000', '0', ${at.replace('Z', '000000Z')})`
        }),
      )
      expect(Result.isFailure(yield* store.read.pipe(Effect.result))).toBe(true)
      expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeUndefined()
    }))

  const seedReadyActivity = (store: ReturnType<typeof makeBrokerObservationStore>, event: BrokerActivityEvent) =>
    Effect.gen(function* () {
      yield* store.activate(0)
      accepted<BrokerActivityReceipt>(yield* store.recordActivity(event, projectBrokerActivity(event)))
      const boundary = activityCatchup([event])
      accepted<BrokerActivityCursorState>(yield* store.recordActivityCatchup(boundary))
      const hb = activityHeartbeat(event.sourceEventId)
      const receipt = accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(hb))
      return { boundary, hb, receipt }
    })

  test('a fresh heartbeat renewal leaves the execution writer available through commit', async () =>
    run(function* (sql, store) {
      const { hb, receipt } = yield* seedReadyActivity(store, activityEvent(1, 1, 'fill'))
      const peer = yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* sql.reserve
          const executionAvailable = connection.executeValues(
            'SELECT pg_try_advisory_xact_lock($1::integer,$2::integer)',
            [1_111_578_958, 1],
          )
          const test = (heartbeat: BrokerActivityHeartbeat, activated: boolean) =>
            sql.withTransaction(
              Effect.gen(function* () {
                const observed = accepted<BrokerActivityHeartbeatReceipt>(
                  yield* store.recordActivityHeartbeat(heartbeat),
                )
                expect(observed).toEqual({ ...receipt, activated })
                return yield* executionAvailable
              }),
            )
          const fresh = activityHeartbeat(hb.cursor)
          expect(yield* test(fresh, false)).toEqual([[true]])
          expect(yield* test(hb, false)).toEqual([[true]])
          expect(
            yield* sql`SELECT heartbeat_at=${fresh.receivedAt}::timestamptz AS retained FROM broker_activity_cursors WHERE account_id=${accountId}`,
          ).toEqual([{ retained: true }])
          yield* sql`UPDATE broker_activity_cursors SET heartbeat_at=clock_timestamp()-interval '60 seconds' WHERE account_id=${accountId}`
          expect(yield* test(fresh, false)).toEqual([[false]])
          const reconnect = { ...fresh, session: { ...fresh.session, requestId: 'new-request' } }
          expect(yield* test(reconnect, true)).toEqual([[false]])
          yield* sql`UPDATE broker_activity_cursors SET fill_fee_complete=false WHERE account_id=${accountId}`
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const observed = accepted<BrokerActivityHeartbeatReceipt>(yield* store.recordActivityHeartbeat(reconnect))
              expect(observed.fillFeeComplete).toBe(false)
              return yield* executionAvailable
            }),
          )
        }),
      )
      expect(peer).toEqual([[false]])
    }))

  test('a renewal racing a handover rechecks ownership and cannot advance the retired cursor', async () =>
    run(function* (sql, store) {
      const { hb } = yield* seedReadyActivity(store, activityEvent(1, 1, 'fill'))
      const successorRevision = 'b'.repeat(40)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const owner = yield* sql.reserve
          yield* owner.executeUnprepared('BEGIN', [], undefined)
          yield* Effect.addFinalizer(() => owner.executeUnprepared('ROLLBACK', [], undefined).pipe(Effect.ignore))
          yield* owner.executeValues('SELECT pg_advisory_xact_lock($1::integer,$2::integer)', [1_111_578_958, 1])
          yield* owner.executeValues('UPDATE broker_observations SET source_revision=$1 WHERE account_id=$2', [
            successorRevision,
            accountId,
          ])
          const renewal = yield* store
            .recordActivityHeartbeat(activityHeartbeat(hb.cursor))
            .pipe(Effect.forkChild({ startImmediately: true }))
          const waiting = yield* owner
            .executeValues(
              "SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted AND classid=$1 AND objid=$2 AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))",
              [1_111_578_958, 1],
            )
            .pipe(
              // Let the other connection reach PostgreSQL while the test's domain clock stays frozen.
              Effect.repeat({
                until: (rows) => rows[0]?.[0] === true,
                times: 100,
                schedule: Schedule.spaced('5 millis'),
              }),
              TestClock.withLive,
            )
          expect(waiting).toEqual([[true]])
          yield* owner.executeUnprepared('COMMIT', [], undefined)
          expect(yield* Fiber.join(renewal)).toEqual({
            _tag: 'RetiredRevision',
            activeSourceRevision: successorRevision,
          })
          expect(
            yield* sql`SELECT heartbeat_at=${hb.receivedAt}::timestamptz AS retained FROM broker_activity_cursors WHERE account_id=${accountId}`,
          ).toEqual([{ retained: true }])
        }),
      )
    }))

  const publishCut = (store: ReturnType<typeof makeBrokerObservationStore>) =>
    Effect.gen(function* () {
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      const hash = yield* store.publish(ticket, snapshot(ticket), 0)
      if (hash === undefined) throw new Error('Expected publish to succeed')
      return { ticket, hash }
    })

  const evidenceFor = (
    targetRevision: string,
    cursor: string | null,
    completionHash: string | null,
    hb: BrokerActivityHeartbeat,
  ) =>
    brokerActivitySessionEvidence({
      sourceRevision: targetRevision,
      cursor,
      completionHash: completionHash!,
      sessionId: hb.session.sessionId,
      requestId: hb.session.requestId,
    })

  const runActivityHandoverScenario = (
    sql: PgClient.PgClient,
    predecessor: ReturnType<typeof makeBrokerObservationStore>,
    mode: 'ready-handoff' | 'rest-fallback-mid-capture',
    queuedNotifications: readonly BrokerNotification[] = [],
  ) =>
    Effect.gen(function* () {
      const successorRevision = 'c'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const controllerKey = activitySession.identityHash
      const capture = yield* makeBrokerObservationCapture()
      const initial = canonicalActivityEvent(1, 1)
      yield* seedReadyActivity(predecessor, initial)

      const nowIso = new Date().toISOString()
      const successorHeartbeat: BrokerActivityHeartbeat = {
        ...activityHeartbeat(initial.sourceEventId),
        session: {
          ...activitySession,
          sourceRevision: successorRevision,
          sessionId: `${mode}-session`,
          requestId: `${mode}-request`,
        },
      }
      const queuedDeliveries: Array<{ service: string; method: string; parameter: unknown; idempotencyKey: string }> =
        []
      const ownerConfig = {
        controllerKey,
        sourceRevision: successorRevision,
        maxAgeMs: 60_000,
        freshnessLeadMs: 30_000,
        operationTimeoutMs: 30_000,
      }
      const makeCtx = (durable: Map<string, unknown>, id: string): ObjectContext =>
        ({
          key: controllerKey,
          date: { now: async () => Date.now() },
          console: { warn: () => undefined },
          request: () => ({ id, attemptCompletedSignal: new AbortController().signal }),
          get: async (k: string) => durable.get(k) ?? null,
          set: (k: string, v: unknown) => durable.set(k, v),
          clear: (k: string) => durable.delete(k),
          run: async (_name: string, fn: () => Promise<unknown>) => fn(),
          sleep: async () => undefined,
          genericSend: (delivery: { service: string; method: string; parameter: unknown; idempotencyKey: string }) =>
            queuedDeliveries.push(delivery),
        }) as unknown as ObjectContext

      const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
      const activityHandlers = (
        makeBaynBrokerActivities(ownerConfig, {
          verify: (candidate) => Result.succeed(candidate as BrokerActivityEvent | BrokerActivityHeartbeat),
          cursor: () => runEffect(successor.readActivityCursor),
          record: (_signal, ev) => runEffect(successor.recordActivity(ev, projectBrokerActivity(ev))),
          completeCatchup: () => Promise.reject(new Error('unexpected catchup')),
          heartbeat: (_signal, hb) => runEffect(successor.recordActivityHeartbeat(hb)),
        }) as unknown as {
          object: {
            ingest: (ctx: ObjectContext, candidate: unknown) => Promise<unknown>
            heartbeat: (ctx: ObjectContext, candidate: unknown) => Promise<unknown>
          }
        }
      ).object

      let invalidations = 0
      let heartbeatSent = false
      let closedOrders: readonly Order[] = []
      const sendHeartbeatOnce = () =>
        Effect.promise(async () => {
          if (heartbeatSent) return
          heartbeatSent = true
          await activityHandlers.heartbeat(makeCtx(new Map(), `hb-${mode}`), successorHeartbeat)
        })
      const obsDurable = new Map<string, unknown>([
        [
          'observation',
          {
            sourceRevision: revision,
            epoch: 1,
            sequence: 1,
            captureScheduled: false,
            nextCaptureNotBeforeMs: 0,
            lastSnapshotHash: '1'.repeat(64),
            lastObservedAt: nowIso,
          },
        ],
      ])
      const runtimeObj = {
        verifyNotification: (candidate: unknown) => Result.succeed(candidate as BrokerNotification),
        activate: (_signal: AbortSignal, nextPollNotBeforeMs: number) =>
          runEffect(successor.activate(nextPollNotBeforeMs)),
        recordNotification: (_signal: AbortSignal, notification: BrokerNotification) =>
          runEffect(successor.recordNotification(notification)),
        isNotificationCovered: (_signal: AbortSignal, eventId: string) =>
          runEffect(successor.isNotificationCovered(eventId)),
        isSourceNotificationCovered: (_signal: AbortSignal, snapshotHash: string, eventId: string) =>
          runEffect(successor.isSourceNotificationCovered(snapshotHash, eventId)),
        isActivityEventCovered: (
          _signal: AbortSignal,
          snapshotHash: string,
          eventId: string,
          activityEvidence: string,
        ) => runEffect(successor.isActivityEventCovered(snapshotHash, eventId, activityEvidence)),
        isActivityHeartbeatCovered: (_signal: AbortSignal, snapshotHash: string, activityEvidence: string) =>
          runEffect(successor.isActivityHeartbeatCovered(snapshotHash, activityEvidence)),
        project: async (_signal: AbortSignal, eventId: string) =>
          runEffect(
            successor.recordProjection({
              _tag: 'ReconcileRequired',
              eventId,
              observedAt: nowIso,
              reason: BrokerStreamReconciliationReason.SessionBoundary,
            }),
          ),
        invalidate: async () => {
          invalidations += 1
          await runEffect(successor.invalidate)
        },
        probeProtection: async () => undefined,
        poll: async (_signal: AbortSignal, reservation: { readonly captureId: string; readonly handoff?: boolean }) => {
          if (reservation.handoff === true) {
            expect(await runEffect(successor.activityHandoffStatus)).toBe('AwaitReconnect')
            for (const notif of queuedNotifications) {
              await obsHandlers.notify(
                makeCtx(obsDurable, `notify-${notif.eventId.slice(0, 4)}`) as unknown as ObjectSharedContext,
                notif,
              )
              await projectorHandlers.project(makeCtx(new Map(), `proj-${notif.eventId.slice(0, 4)}`), {
                eventId: notif.eventId,
              })
            }
            if (mode === 'ready-handoff') {
              await runEffect(sendHeartbeatOnce())
              expect(await runEffect(successor.activityHandoffStatus)).toBe('Ready')
            }
          }
          const startedAtMs = Date.now()
          const ticket = await runEffect(claim(successor, reservation.captureId))
          await runEffect(advanceToTicket(ticket))
          const at = ticket.startedAt
          const template = observedBrokerSnapshotFixture(accountId, at, at)
          const ev = (requestId: string) => ({ requestId, status: 200, contentHash: '0'.repeat(64), observedAt: at })
          const sourceRead: BrokerReadShape = {
            account: Effect.succeed(template.snapshot.account),
            accountConfiguration: Effect.succeed(template.configuration),
            assetBySymbol: () => Effect.die('unexpected assetBySymbol'),
            positions: Effect.succeed({ value: [], evidence: ev('positions') }),
            orders: (query) =>
              Effect.succeed({
                value:
                  query?.status === OrderCollection.Open
                    ? []
                    : closedOrders.map((order) => ({ ...order, observedAt: at })),
                evidence: ev('orders'),
              }),
            orderById: () => Effect.die('unexpected orderById'),
            orderByClientId: () => Effect.die('unexpected orderByClientId'),
            fillActivities: () =>
              mode === 'ready-handoff'
                ? Effect.die('handoff capture must reuse ready Activity SSE')
                : sendHeartbeatOnce().pipe(
                    Effect.andThen(advanceToTicket(ticket, 500)),
                    Effect.as({ value: { items: [] }, evidence: ev('fills') }),
                  ),
            feeActivities: () => Effect.succeed({ value: { items: [] }, evidence: ev('fees') }),
            marketCalendar: () => Effect.die('unexpected marketCalendar'),
          }
          const { snapshot: captured, activityEvidence } = await runEffect(
            captureBrokerObservationWithActivity(capture, sourceRead, ticket, 15_000, {
              state: successor.readAccountActivityState,
              ready: successor.readAccountActivity,
              retainedFeeWitnesses: successor.readRetainedFeeWitnesses,
            }),
          )
          if (reservation.handoff === true) expect(activityEvidence !== undefined).toBe(mode === 'ready-handoff')
          const snapshotHash = await runEffect(successor.publish(ticket, captured, Date.now() + 14_000))
          if (snapshotHash === undefined) throw new Error('Expected activation publish to succeed')
          return {
            poll: {
              _tag: 'Published' as const,
              snapshotHash,
              observedAt: captured.observedAt,
              ...(activityEvidence === undefined ? {} : { activityEvidence }),
              nextPollNotBeforeMs: Date.now() + 14_000,
            },
            startedAtMs,
            completedAtMs: Date.now(),
          }
        },
      }
      const obsHandlers = (
        makeBaynBrokerObservations(ownerConfig, runtimeObj) as unknown as {
          object: {
            activate: (ctx: ObjectContext, candidate: unknown) => Promise<{ lastSnapshotHash?: string }>
            notify: (ctx: ObjectSharedContext, candidate: unknown) => Promise<unknown>
            reconcile: (ctx: ObjectContext, candidate: unknown) => Promise<void>
            capture: (ctx: ObjectContext, candidate: unknown) => Promise<void>
          }
        }
      ).object
      const projectorHandlers = (
        makeBaynBrokerSourceProjector(ownerConfig, runtimeObj) as unknown as {
          object: { project: (ctx: ObjectContext, candidate: unknown) => Promise<unknown> }
        }
      ).object

      const activated = yield* Effect.promise(() =>
        obsHandlers.activate(makeCtx(obsDurable, `act-${mode}`), { sourceRevision: successorRevision }),
      )
      expect(activated.lastSnapshotHash).toBeDefined()

      const reconciles = queuedDeliveries.filter(
        (delivery) => delivery.service === 'BaynBrokerObservations' && delivery.method === 'reconcile',
      )
      expect(reconciles).toHaveLength(1 + queuedNotifications.length)
      for (const [idx, delivery] of reconciles.entries()) {
        yield* Effect.promise(() =>
          obsHandlers.reconcile(makeCtx(obsDurable, `rec-${mode}-${idx}`), delivery.parameter),
        )
      }
      const drainSingleReconcile = (tag: string, trigger: () => Promise<void>) =>
        Effect.gen(function* () {
          queuedDeliveries.length = 0
          yield* Effect.promise(trigger)
          const rec = queuedDeliveries.find((d) => d.method === 'reconcile')
          expect(rec).toBeDefined()
          yield* Effect.promise(() => obsHandlers.reconcile(makeCtx(obsDurable, `rec-${tag}`), rec!.parameter))
          return queuedDeliveries.find((d) => d.method === 'capture')
        })
      const completeCapture = (captureDelivery: { parameter: unknown }, tag: string, filled: readonly Order[] = []) =>
        Effect.gen(function* () {
          closedOrders = filled
          yield* sql`UPDATE broker_observations SET next_poll_not_before = to_timestamp(0) WHERE account_id = ${accountId}`
          queuedDeliveries.length = 0
          yield* Effect.promise(() => obsHandlers.capture(makeCtx(obsDurable, `cap-${tag}`), captureDelivery.parameter))
        })
      return {
        successor,
        successorHeartbeat,
        invalidations: () => invalidations,
        extraCaptures: queuedDeliveries.filter(
          (delivery) => delivery.service === 'BaynBrokerObservations' && delivery.method === 'capture',
        ).length,
        deliverNotification: (notif: BrokerNotification, tag: string) =>
          drainSingleReconcile(tag, async () => {
            await obsHandlers.notify(makeCtx(obsDurable, `notify-${tag}`) as unknown as ObjectSharedContext, notif)
            await projectorHandlers.project(makeCtx(new Map(), `proj-${tag}`), { eventId: notif.eventId })
          }),
        deliverActivity: (ev: BrokerActivityEvent, tag: string) =>
          drainSingleReconcile(tag, async () => {
            await activityHandlers.ingest(makeCtx(new Map(), `act-${tag}`), ev)
          }),
        drainReconcile: (parameter: unknown, tag: string) =>
          Effect.gen(function* () {
            queuedDeliveries.length = 0
            yield* Effect.promise(() => obsHandlers.reconcile(makeCtx(obsDurable, `rec-${tag}`), parameter))
            return queuedDeliveries.find((d) => d.method === 'capture')
          }),
        completeCapture,
      }
    })

  test('queued successor heartbeat preserves cut and readiness after ready handoff but invalidates after mid-capture REST fallback', async () =>
    run(function* (sql, predecessor) {
      const ready = yield* runActivityHandoverScenario(sql, predecessor, 'ready-handoff')
      const reconciliationRead = yield* Effect.result(ready.successor.readForReconciliation)
      const readiness = yield* rolloutReadiness(sql, ready.successor)
      expect({
        invalidations: ready.invalidations(),
        extraCaptures: ready.extraCaptures,
        reconciliationRead: Result.isSuccess(reconciliationRead) ? 'SUCCESS' : reconciliationRead.failure.message,
        tradingStatus: readiness.trading.status,
      }).toEqual({
        invalidations: 0,
        extraCaptures: 0,
        reconciliationRead: 'SUCCESS',
        tradingStatus: 200,
      })
    }))

  test('a heartbeat arriving mid-REST-fallback capture (earlier timestamp than completion) is never treated as covered', async () =>
    run(function* (sql, predecessor) {
      const fallback = yield* runActivityHandoverScenario(sql, predecessor, 'rest-fallback-mid-capture')
      expect({ invalidations: fallback.invalidations(), extraCaptures: fallback.extraCaptures }).toEqual({
        invalidations: 1,
        extraCaptures: 1,
      })
    }))

  test('queued source notifications and activation heartbeat preserve cut and readiness while reconnect, late event, and activity ingest invalidate', async () =>
    run(function* (sql, predecessor) {
      const successorRevision = 'c'.repeat(40)
      const nowIso = new Date().toISOString()
      const successorNotif = (notif: BrokerNotification): BrokerNotification => ({
        ...notif,
        session: { ...notif.session, sourceRevision: successorRevision },
      })
      const sessionReady = successorNotif(sourceEvent('1'.repeat(64), nowIso, 'succ-trade-session-1'))
      const tradeUpdate = successorNotif(tradeSourceEvent('2'.repeat(64), nowIso, 'succ-trade-session-1'))
      const reconnectReady = successorNotif(sourceEvent('3'.repeat(64), nowIso, 'succ-trade-session-2'))
      const lateTrade = successorNotif(tradeSourceEvent('4'.repeat(64), nowIso, 'succ-trade-session-2'))

      const scenario = yield* runActivityHandoverScenario(sql, predecessor, 'ready-handoff', [
        sessionReady,
        tradeUpdate,
      ])
      const firstRead = yield* Effect.result(scenario.successor.readForReconciliation)
      expect(Result.isSuccess(firstRead)).toBe(true)
      if (Result.isSuccess(firstRead)) yield* firstRead.success.complete
      const readiness = yield* rolloutReadiness(sql, scenario.successor)
      expect({
        invalidations: scenario.invalidations(),
        extraCaptures: scenario.extraCaptures,
        sessionBoundaryCovered: yield* scenario.successor.isSessionBoundaryCovered('succ-trade-session-1'),
        tradingStatus: readiness.trading.status,
      }).toEqual({
        invalidations: 0,
        extraCaptures: 0,
        sessionBoundaryCovered: true,
        tradingStatus: 200,
      })

      // Reconnect (new SessionReady), late TradeUpdate, and live activity Event (lacking broker_source_events) each invalidate once.
      const reconnectCapture = yield* scenario.deliverNotification(reconnectReady, 'reconn')
      expect({ invalidations: scenario.invalidations(), hasCapture: reconnectCapture !== undefined }).toEqual({
        invalidations: 1,
        hasCapture: true,
      })
      yield* scenario.completeCapture(reconnectCapture!, 'reconn')

      const lateCapture = yield* scenario.deliverNotification(lateTrade, 'late')
      expect({ invalidations: scenario.invalidations(), hasCapture: lateCapture !== undefined }).toEqual({
        invalidations: 2,
        hasCapture: true,
      })
      yield* scenario.completeCapture(lateCapture!, 'late')

      const liveActivity: BrokerActivityEvent = {
        ...canonicalActivityEvent(2, 2),
        session: { ...scenario.successorHeartbeat.session },
      }
      const activityCapture = yield* scenario.deliverActivity(liveActivity, 'act')
      expect({ invalidations: scenario.invalidations(), hasCapture: activityCapture !== undefined }).toEqual({
        invalidations: 3,
        hasCapture: true,
      })
    }))

  test('activity heartbeat coverage fails closed on mismatch, expiry, reconnect, notifications, later events, and source conflict', async () =>
    run(function* (sql, predecessor) {
      const successorRevision = 'c'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const first = activityEvent(1, 1, 'fill')
      yield* seedReadyActivity(predecessor, first)
      yield* successor.activate(0)

      const makeSuccessorHb = (cursor: string, sessionId: string, requestId: string): BrokerActivityHeartbeat => ({
        ...activityHeartbeat(cursor),
        session: { ...activitySession, sourceRevision: successorRevision, sessionId, requestId },
      })
      const hb1 = makeSuccessorHb(first.sourceEventId, 'succ-session-1', 'succ-request-1')
      const hb1Receipt = accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(hb1))
      const evidence1 = evidenceFor(successorRevision, hb1Receipt.cursor, hb1Receipt.completionHash, hb1)

      const { ticket, hash } = yield* publishCut(successor)
      expect(yield* successor.isActivityHeartbeatCovered(hash, evidence1)).toBe(true)
      expect(yield* successor.isActivityHeartbeatCovered('f'.repeat(64), evidence1)).toBe(false)
      expect(yield* successor.isActivityHeartbeatCovered(hash, 'f'.repeat(64))).toBe(false)

      // Snapshot expiry (age >= 60_000ms) and stale activity heartbeat (> 45s) each fail closed independently.
      yield* advanceToTicket(ticket, 60_000)
      expect(yield* successor.isActivityHeartbeatCovered(hash, evidence1)).toBe(false)
      yield* advanceToTicket(ticket, 0)
      expect(yield* successor.isActivityHeartbeatCovered(hash, evidence1)).toBe(true)

      yield* sql`UPDATE broker_activity_cursors SET heartbeat_at = clock_timestamp() - interval '60 seconds'
        WHERE account_id = ${accountId}`
      expect(yield* successor.isActivityHeartbeatCovered(hash, evidence1)).toBe(false)
      accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(hb1))
      expect(yield* successor.isActivityHeartbeatCovered(hash, evidence1)).toBe(true)

      // Reconnect invalidates prior session evidence; republishing under hb2 restores coverage.
      const hb2 = makeSuccessorHb(first.sourceEventId, 'succ-session-2', 'succ-request-2')
      accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(hb2))
      expect(yield* successor.isActivityHeartbeatCovered(hash, evidence1)).toBe(false)
      const evidence2 = evidenceFor(successorRevision, hb1Receipt.cursor, hb1Receipt.completionHash, hb2)
      const { ticket: ticket2, hash: hash2 } = yield* publishCut(successor)
      expect(yield* successor.isActivityHeartbeatCovered(hash2, evidence2)).toBe(true)

      // Concurrent trade_updates notification fails closed.
      const notif = sourceEvent('7'.repeat(64), ticket2.startedAt)
      yield* successor.recordNotification({
        ...notif,
        session: { ...notif.session, sourceRevision: successorRevision },
      })
      expect(yield* successor.isActivityHeartbeatCovered(hash2, evidence2)).toBe(false)

      // Genuine later activity event advances cursor and fails closed.
      const { hash: hash3 } = yield* publishCut(successor)
      expect(yield* successor.isActivityHeartbeatCovered(hash3, evidence2)).toBe(true)
      const laterEvent: BrokerActivityEvent = { ...canonicalActivityEvent(2, 2), session: { ...hb2.session } }
      accepted<BrokerActivityReceipt>(yield* successor.recordActivity(laterEvent, projectBrokerActivity(laterEvent)))
      expect(yield* successor.isActivityHeartbeatCovered(hash3, evidence2)).toBe(false)

      // SourceConflict independently fails closed even after advancing heartbeat to the later cursor.
      const hb3: BrokerActivityHeartbeat = {
        ...activityHeartbeat(laterEvent.sourceEventId),
        session: { ...hb2.session },
      }
      accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(hb3))
      const evidence3 = evidenceFor(successorRevision, laterEvent.sourceEventId, hb1Receipt.completionHash, hb3)
      const { hash: hash4 } = yield* publishCut(successor)
      expect(yield* successor.isActivityHeartbeatCovered(hash4, evidence3)).toBe(true)
      const conflict = { ...conflictingSourceActivity(first), session: { ...hb2.session } }
      expect(yield* successor.recordActivity(conflict, projectBrokerActivity(conflict))).toEqual({
        _tag: 'SourceConflict',
        eventId: conflict.eventId,
      })
      expect(yield* successor.isActivityHeartbeatCovered(hash4, evidence3)).toBe(false)
    }))

  test.each(['mutation', 'broker-event', 'coverage-conflict'] as const)(
    'activity heartbeat and source notification coverage fail closed after concurrent %s',
    async (fence) =>
      run(function* (sql, store) {
        const { boundary, hb, receipt } = yield* seedReadyActivity(store, activityEvent(1, 1, 'fill'))
        const evidence = evidenceFor(revision, receipt.cursor, receipt.completionHash, hb)
        const notif = sourceEvent('6'.repeat(64), '2026-11-21T16:00:00.000Z', 'fence-session')
        yield* store.recordNotification(notif)
        const { ticket, hash } = yield* publishCut(store)
        expect(yield* store.isActivityHeartbeatCovered(hash, evidence)).toBe(true)
        expect(yield* store.isSourceNotificationCovered(hash, notif.eventId)).toBe(true)

        const at = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 1)
        if (fence === 'mutation') {
          yield* reserve(sql, '8'.repeat(64), at)
        } else if (fence === 'broker-event') {
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
                source_event_id, source_sequence, occurred_at, observed_at) VALUES (${'7'.repeat(64)}, 'bayn.paper-broker-event.v1',
                ${'7'.repeat(64)}, 'FILL', 'ALPACA', ${accountId}, 'new-fill', 1, ${at}, ${at})`
              yield* sql`INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
                symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
                VALUES (${'7'.repeat(64)}, ${accountId}, 'bayn.fill.v2', 'new-fill', 'new-order', 'new-client',
                'AAPL', 'BUY', '1000000000', '100000000000', '0', ${at.replace('Z', '000000Z')})`
            }),
          )
        } else {
          expect(
            (yield* store.recordActivityCatchup({ ...boundary, eventId: 'f'.repeat(64), prefixHash: 'f'.repeat(64) }))
              ._tag,
          ).toBe('CoverageConflict')
        }
        expect(yield* store.isActivityHeartbeatCovered(hash, evidence)).toBe(false)
        expect(yield* store.isSourceNotificationCovered(hash, notif.eventId)).toBe(false)
      }),
  )

  test('source notification coverage enforces exact fence, snapshot hash, revision, freshness, missing rows, and late events', async () =>
    run(function* (sql, predecessor) {
      const successorRevision = 'c'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const nowIso = '2026-11-21T16:00:00.000Z'
      const forSuccessor = (notif: BrokerNotification): BrokerNotification => ({
        ...notif,
        session: { ...notif.session, sourceRevision: successorRevision },
      })
      const predNotif = sourceEvent('1'.repeat(64), nowIso, 'pred-session')
      const succSessionReady = forSuccessor(sourceEvent('2'.repeat(64), nowIso, 'succ-session-1'))
      const succTrade = forSuccessor(tradeSourceEvent('3'.repeat(64), nowIso, 'succ-session-1'))

      yield* predecessor.activate(0)
      yield* predecessor.recordNotification(predNotif)
      yield* successor.activate(0)
      yield* successor.recordNotification(succSessionReady)
      yield* successor.recordNotification(succTrade)

      const { ticket, hash } = yield* publishCut(successor)
      expect(yield* successor.isSourceNotificationCovered(hash, succSessionReady.eventId)).toBe(true)
      expect(yield* successor.isSourceNotificationCovered(hash, succTrade.eventId)).toBe(true)
      expect(yield* successor.isSourceNotificationCovered(hash, predNotif.eventId)).toBe(true)

      // Missing row (activity event or old delivery), wrong snapshot hash, and foreign revision fail closed.
      expect(yield* successor.isSourceNotificationCovered(hash, '9'.repeat(64))).toBe(false)
      expect(yield* successor.isSourceNotificationCovered('f'.repeat(64), succSessionReady.eventId)).toBe(false)
      expect(yield* predecessor.isSourceNotificationCovered(hash, succSessionReady.eventId)).toBe(false)

      // Exact equality (notification_fence_at = event.recorded_at) is covered; NULL fence fails closed.
      const [{ recordedAt }] = yield* sql<{ recordedAt: string }>`
        SELECT recorded_at::text AS "recordedAt" FROM broker_source_events
        WHERE account_id = ${accountId} AND event_id = ${succTrade.eventId}`
      yield* sql`UPDATE broker_observations SET notification_fence_at = ${recordedAt}::timestamptz
        WHERE account_id = ${accountId}`
      expect(yield* successor.isSourceNotificationCovered(hash, succTrade.eventId)).toBe(true)
      yield* sql`UPDATE broker_observations SET notification_fence_at = NULL WHERE account_id = ${accountId}`
      expect(yield* successor.isSourceNotificationCovered(hash, succTrade.eventId)).toBe(false)
      yield* sql`UPDATE broker_observations SET notification_fence_at = ${recordedAt}::timestamptz
        WHERE account_id = ${accountId}`

      // Expiry (age >= 60_000ms) and future observed_at (> now) fail closed; invalidate fails closed.
      for (const delta of [60_000, 60_001, -1]) {
        yield* advanceToTicket(ticket, delta)
        expect(yield* successor.isSourceNotificationCovered(hash, succSessionReady.eventId), `delta=${delta}`).toBe(
          false,
        )
      }
      yield* advanceToTicket(ticket, 0)
      expect(yield* successor.isSourceNotificationCovered(hash, succSessionReady.eventId)).toBe(true)
      yield* successor.invalidate
      expect(yield* successor.isSourceNotificationCovered(hash, succSessionReady.eventId)).toBe(false)

      // Late reconnect and newer broker_source_events (even if available stays true) fail closed for both events.
      const { hash: hash2 } = yield* publishCut(successor)
      const reconnect = forSuccessor(sourceEvent('4'.repeat(64), nowIso, 'succ-session-2'))
      yield* successor.recordNotification(reconnect)
      expect(yield* successor.isSourceNotificationCovered(hash2, reconnect.eventId)).toBe(false)
      expect(yield* successor.isSourceNotificationCovered(hash2, succSessionReady.eventId)).toBe(false)

      const { hash: hash3 } = yield* publishCut(successor)
      expect(yield* successor.isSourceNotificationCovered(hash3, reconnect.eventId)).toBe(true)
      yield* sql`INSERT INTO broker_source_events (
        account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification
      ) VALUES (
        ${accountId}, ${'5'.repeat(64)}, ${successorRevision}, ${nowIso}::timestamptz,
        (SELECT notification_fence_at + interval '1 millisecond' FROM broker_observations WHERE account_id = ${accountId}),
        'SessionReady', 'succ-session-3', ${JSON.stringify(reconnect)}::jsonb
      )`
      expect(yield* successor.isSourceNotificationCovered(hash3, '5'.repeat(64))).toBe(false)
      expect(yield* successor.isSourceNotificationCovered(hash3, reconnect.eventId)).toBe(false)
    }))

  test('activity event coverage proves covered fill/fee bursts and fails closed on canonical-only, unsupported, conflicts, expiry, and concurrent fences', async () =>
    run(function* (sql, predecessor) {
      const successorRevision = 'c'.repeat(40)
      const successor = observationStore(sql, { revision: successorRevision })
      const fill1 = activityEvent(1, 1, 'fill')
      yield* seedReadyActivity(predecessor, fill1)
      yield* successor.activate(0)

      const makeSession = (sessionId: string, requestId: string) => ({
        ...activitySession,
        sourceRevision: successorRevision,
        sessionId,
        requestId,
      })
      const session1 = makeSession('act-cov-session-1', 'act-cov-request-1')
      const hb1: BrokerActivityHeartbeat = { ...activityHeartbeat(fill1.sourceEventId), session: session1 }
      const hb1Receipt = accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(hb1))

      // Append a burst (fill2 + fee3) on the active session before publishing a single covering cut.
      const fill2: BrokerActivityEvent = { ...activityEvent(2, 2, 'fill'), session: session1 }
      const fee3: BrokerActivityEvent = { ...nonTradeActivityEvent(3, 3, 'FEE'), session: session1 }
      accepted<BrokerActivityReceipt>(yield* successor.recordActivity(fill2, projectBrokerActivity(fill2)))
      accepted<BrokerActivityReceipt>(yield* successor.recordActivity(fee3, projectBrokerActivity(fee3)))
      const evidenceBurst = evidenceFor(successorRevision, fee3.sourceEventId, hb1Receipt.completionHash, hb1)
      const { ticket, hash } = yield* publishCut(successor)

      expect(yield* successor.isActivityEventCovered(hash, fill1.eventId, evidenceBurst)).toBe(true)
      expect(yield* successor.isActivityEventCovered(hash, fill2.eventId, evidenceBurst)).toBe(true)
      expect(yield* successor.isActivityEventCovered(hash, fee3.eventId, evidenceBurst)).toBe(true)

      // Missing row, wrong snapshot hash, wrong evidence, and foreign revision fail closed.
      expect(yield* successor.isActivityEventCovered(hash, '9'.repeat(64), evidenceBurst)).toBe(false)
      expect(yield* successor.isActivityEventCovered('f'.repeat(64), fill2.eventId, evidenceBurst)).toBe(false)
      expect(yield* successor.isActivityEventCovered(hash, fill2.eventId, 'f'.repeat(64))).toBe(false)
      expect(yield* predecessor.isActivityEventCovered(hash, fill2.eventId, evidenceBurst)).toBe(false)

      // Exact equality (notification_fence_at = event.recorded_at) is covered; NULL fence fails closed.
      const [{ recordedAt }] = yield* sql<{ recordedAt: string }>`
        SELECT recorded_at::text AS "recordedAt" FROM broker_activity_events
        WHERE account_id = ${accountId} AND transport_event_id = ${fee3.eventId}`
      yield* sql`UPDATE broker_observations SET notification_fence_at = ${recordedAt}::timestamptz
        WHERE account_id = ${accountId}`
      expect(yield* successor.isActivityEventCovered(hash, fee3.eventId, evidenceBurst)).toBe(true)
      yield* sql`UPDATE broker_observations SET notification_fence_at = NULL WHERE account_id = ${accountId}`
      expect(yield* successor.isActivityEventCovered(hash, fee3.eventId, evidenceBurst)).toBe(false)
      yield* sql`UPDATE broker_observations SET notification_fence_at = ${recordedAt}::timestamptz
        WHERE account_id = ${accountId}`

      // Expiry (age >= 60_000ms), future observed_at (-1ms), stale heartbeat, and invalidation all fail closed.
      for (const delta of [60_000, 60_001, -1]) {
        yield* advanceToTicket(ticket, delta)
        expect(yield* successor.isActivityEventCovered(hash, fill2.eventId, evidenceBurst), `delta=${delta}`).toBe(
          false,
        )
      }
      yield* advanceToTicket(ticket, 0)
      yield* sql`UPDATE broker_activity_cursors SET heartbeat_at = clock_timestamp() - interval '60 seconds'
        WHERE account_id = ${accountId}`
      expect(yield* successor.isActivityEventCovered(hash, fill2.eventId, evidenceBurst)).toBe(false)
      accepted<BrokerActivityHeartbeatReceipt>(
        yield* successor.recordActivityHeartbeat({ ...activityHeartbeat(fee3.sourceEventId), session: session1 }),
      )
      expect(yield* successor.isActivityEventCovered(hash, fill2.eventId, evidenceBurst)).toBe(true)

      // Reconnect invalidates prior session evidence; republishing under session2 restores coverage.
      const session2 = makeSession('act-cov-session-2', 'act-cov-request-2')
      const hb2: BrokerActivityHeartbeat = { ...activityHeartbeat(fee3.sourceEventId), session: session2 }
      accepted<BrokerActivityHeartbeatReceipt>(yield* successor.recordActivityHeartbeat(hb2))
      expect(yield* successor.isActivityEventCovered(hash, fill2.eventId, evidenceBurst)).toBe(false)
      const evidence2 = evidenceFor(successorRevision, fee3.sourceEventId, hb1Receipt.completionHash, hb2)
      const { ticket: ticket2, hash: hash2 } = yield* publishCut(successor)
      expect(yield* successor.isActivityEventCovered(hash2, fill2.eventId, evidence2)).toBe(true)

      // CanonicalOnly (outside fill/fee view) never satisfies isActivityEventCovered even when captured.
      const canonical4: BrokerActivityEvent = { ...canonicalActivityEvent(4, 4), session: session2 }
      accepted<BrokerActivityReceipt>(yield* successor.recordActivity(canonical4, projectBrokerActivity(canonical4)))
      const evidence4 = evidenceFor(successorRevision, canonical4.sourceEventId, hb1Receipt.completionHash, hb2)
      const { ticket: ticket4, hash: hash4 } = yield* publishCut(successor)
      expect(yield* successor.isActivityEventCovered(hash4, canonical4.eventId, evidence4)).toBe(false)
      expect(yield* successor.isActivityEventCovered(hash4, fill2.eventId, evidence4)).toBe(true)

      // Concurrent trade_updates notification, mutation, and later activity each fail closed.
      const notif = sourceEvent('7'.repeat(64), ticket4.startedAt)
      yield* successor.recordNotification({
        ...notif,
        session: { ...notif.session, sourceRevision: successorRevision },
      })
      expect(yield* successor.isActivityEventCovered(hash4, fill2.eventId, evidence4)).toBe(false)

      const { ticket: ticket5, hash: hash5 } = yield* publishCut(successor)
      expect(yield* successor.isActivityEventCovered(hash5, fill2.eventId, evidence4)).toBe(true)

      const conflict = { ...conflictingSourceActivity(fill1), session: session2 }
      expect(yield* successor.recordActivity(conflict, projectBrokerActivity(conflict))).toEqual({
        _tag: 'SourceConflict',
        eventId: conflict.eventId,
      })
      expect(yield* successor.isActivityEventCovered(hash5, fill2.eventId, evidence4)).toBe(false)

      const unsupported5: BrokerActivityEvent = { ...nonTradeActivityEvent(5, 5, 'FUTURE_TYPE'), session: session2 }
      accepted<BrokerActivityReceipt>(
        yield* successor.recordActivity(unsupported5, projectBrokerActivity(unsupported5)),
      )
      const { hash: hash6 } = yield* publishCut(successor)
      expect(yield* successor.isActivityEventCovered(hash6, unsupported5.eventId, evidence4)).toBe(false)

      // Restore ready cursor to verify concurrent mutation independently fails closed.
      const { ticket: ticket7, hash: hash7 } = yield* publishCut(successor)
      yield* sql`UPDATE broker_activity_cursors SET fill_fee_complete = true, session_id = ${session2.sessionId},
        request_id = ${session2.requestId}, heartbeat_at = clock_timestamp() WHERE account_id = ${accountId}`
      const evidence5 = evidenceFor(successorRevision, unsupported5.sourceEventId, hb1Receipt.completionHash, hb2)
      expect(yield* successor.isActivityEventCovered(hash7, fill2.eventId, evidence5)).toBe(true)
      yield* reserve(sql, '8'.repeat(64), utcInstantFromEpochMillis(Date.parse(ticket7.startedAt) + 1))
      expect(yield* successor.isActivityEventCovered(hash7, fill2.eventId, evidence5)).toBe(false)
      expect(ticket2.startedAt).toBeDefined()
      expect(ticket5.startedAt).toBeDefined()
    }))

  test('queued live activity fill/fee burst before capture preserves the published cut while a later activity invalidates', async () =>
    run(function* (sql, predecessor) {
      const scenario = yield* runActivityHandoverScenario(sql, predecessor, 'ready-handoff')
      const session = scenario.successorHeartbeat.session
      const fill2: BrokerActivityEvent = { ...activityEvent(2, 2, 'fill', undefined, 102), session }
      const fill3: BrokerActivityEvent = { ...activityEvent(3, 3, 'fill', undefined, 103), session }

      // Ingest fill2 + fill3 while a capture is already pending (without draining fill3's reconcile yet).
      const captureForFill = yield* scenario.deliverActivity(fill2, 'fill2')
      expect({ invalidations: scenario.invalidations(), hasCapture: captureForFill !== undefined }).toEqual({
        invalidations: 1,
        hasCapture: true,
      })
      // Queue fill3 directly into PostgreSQL + capture covers both fill2 and fill3 before fill3's reconcile runs.
      const fill3ReconcileDeliveries: unknown[] = []
      const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
      const actObj = (
        makeBaynBrokerActivities(
          {
            controllerKey: session.identityHash,
            sourceRevision: session.sourceRevision,
            maxAgeMs: 60_000,
            freshnessLeadMs: 30_000,
            operationTimeoutMs: 30_000,
          },
          {
            verify: (candidate) => Result.succeed(candidate as BrokerActivityEvent),
            cursor: () => runEffect(scenario.successor.readActivityCursor),
            record: (_signal, ev) => runEffect(scenario.successor.recordActivity(ev, projectBrokerActivity(ev))),
            completeCatchup: () => Promise.reject(new Error('unexpected catchup')),
            heartbeat: () => Promise.reject(new Error('unexpected heartbeat')),
          },
        ) as unknown as { object: { ingest: (ctx: ObjectContext, candidate: unknown) => Promise<unknown> } }
      ).object
      yield* Effect.promise(() =>
        actObj.ingest(
          {
            key: session.identityHash,
            request: () => ({ id: 'act-fill3', attemptCompletedSignal: new AbortController().signal }),
            run: async (_name: string, fn: () => Promise<unknown>) => fn(),
            genericSend: (delivery: { parameter: unknown }) => fill3ReconcileDeliveries.push(delivery.parameter),
          } as unknown as ObjectContext,
          fill3,
        ),
      )
      expect(fill3ReconcileDeliveries).toEqual([{ eventId: fill3.eventId, activityEvent: true }])
      // Complete capture AFTER both fill2 and fill3 committed, then verify PostgreSQL proves both covered.
      const orders = [3, 2].map((sequence) => {
        const filledAt = `2026-11-21T16:00:0${sequence}.123456789Z`
        const raw = Result.getOrThrow(
          decodeOrder(filledOrderResponse(activityRef(100 + sequence), 'buy', '1', filledAt, String(100 + sequence))),
        )
        return Result.getOrThrow(normalizeOrderResult(raw, accountId, filledAt))
      })
      yield* scenario.completeCapture(captureForFill!, 'burst', orders)
      const [cursorRow] = yield* sql<{
        cursor: string | null
        completionHash: string | null
        sourceRevision: string
      }>`SELECT last_source_event_id AS cursor, completion_hash AS "completionHash", source_revision AS "sourceRevision"
        FROM broker_activity_cursors WHERE account_id = ${accountId}`
      const [obsRow] = yield* sql<{ snapshotHash: string }>`
        SELECT snapshot_hash AS "snapshotHash" FROM broker_observations WHERE account_id = ${accountId}`
      const evidence = evidenceFor(
        cursorRow!.sourceRevision,
        cursorRow!.cursor,
        cursorRow!.completionHash,
        scenario.successorHeartbeat,
      )
      expect(yield* scenario.successor.isActivityEventCovered(obsRow!.snapshotHash, fill2.eventId, evidence)).toBe(true)
      expect(yield* scenario.successor.isActivityEventCovered(obsRow!.snapshotHash, fill3.eventId, evidence)).toBe(true)

      // Draining the queued fill3 reconcile through BaynBrokerObservations.reconcile preserves the cut and readiness.
      const redundantCapture = yield* scenario.drainReconcile(fill3ReconcileDeliveries[0], 'queued-fill3')
      const postDrainRead = yield* Effect.result(scenario.successor.readForReconciliation)
      const postDrainReadiness = yield* rolloutReadiness(sql, scenario.successor)
      expect({
        redundantCapture,
        invalidations: scenario.invalidations(),
        readOk: Result.isSuccess(postDrainRead),
        tradingStatus: postDrainReadiness.trading.status,
      }).toEqual({
        redundantCapture: undefined,
        invalidations: 1,
        readOk: true,
        tradingStatus: 200,
      })

      // A genuinely later activity arriving AFTER publication still invalidates once.
      const lateFill: BrokerActivityEvent = { ...activityEvent(4, 4, 'fill'), session }
      const lateCapture = yield* scenario.deliverActivity(lateFill, 'late-fill')
      expect({ invalidations: scenario.invalidations(), hasCapture: lateCapture !== undefined }).toEqual({
        invalidations: 2,
        hasCapture: true,
      })
    }))

  test('representation-equivalent activity replay reconciles under original transport_event_id and preserves cut while invalid/poisoned/expired/foreign cuts fail closed', async () =>
    run(function* (sql, predecessor) {
      const scenario = yield* runActivityHandoverScenario(sql, predecessor, 'ready-handoff')
      const session = scenario.successorHeartbeat.session
      const original: BrokerActivityEvent = { ...activityEvent(2, 2, 'fill', undefined, 102), session }
      const captureForFill = yield* scenario.deliverActivity(original, 'fill2-orig')
      expect({ invalidations: scenario.invalidations(), hasCapture: captureForFill !== undefined }).toEqual({
        invalidations: 1,
        hasCapture: true,
      })
      const filledAt = '2026-11-21T16:00:02.123456789Z'
      const rawOrder = Result.getOrThrow(
        decodeOrder(filledOrderResponse(activityRef(102), 'buy', '1', filledAt, '102')),
      )
      yield* scenario.completeCapture(captureForFill!, 'fill2-cut', [
        Result.getOrThrow(normalizeOrderResult(rawOrder, accountId, filledAt)),
      ])
      const replayedJson = JSON.stringify(
        Object.fromEntries(Object.entries(JSON.parse(original.activityJson) as Record<string, unknown>).reverse()),
      )
      const replay: BrokerActivityEvent = { ...activityWithJson(original, replayedJson), session }
      expect(replay.eventId).not.toBe(original.eventId)
      expect(replay.contentHash).not.toBe(original.contentHash)

      const reconcileDeliveries: Array<{ idempotencyKey: string; parameter: unknown }> = []
      const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
      const actObj = (
        makeBaynBrokerActivities(
          {
            controllerKey: session.identityHash,
            sourceRevision: session.sourceRevision,
            maxAgeMs: 60_000,
            freshnessLeadMs: 30_000,
            operationTimeoutMs: 30_000,
          },
          {
            verify: (candidate) => Result.succeed(candidate as BrokerActivityEvent),
            cursor: () => runEffect(scenario.successor.readActivityCursor),
            record: (_signal, ev) => runEffect(scenario.successor.recordActivity(ev, projectBrokerActivity(ev))),
            completeCatchup: () => Promise.reject(new Error('unexpected catchup')),
            heartbeat: () => Promise.reject(new Error('unexpected heartbeat')),
          },
        ) as unknown as { object: { ingest: (ctx: ObjectContext, candidate: unknown) => Promise<{ eventId: string }> } }
      ).object
      const ingestReceipt = yield* Effect.promise(() =>
        actObj.ingest(
          {
            key: session.identityHash,
            request: () => ({ id: 'act-replay-dec30', attemptCompletedSignal: new AbortController().signal }),
            run: async (_name: string, fn: () => Promise<unknown>) => fn(),
            genericSend: (delivery: { idempotencyKey: string; parameter: unknown }) =>
              reconcileDeliveries.push(delivery),
          } as unknown as ObjectContext,
          replay,
        ),
      )
      expect(ingestReceipt.eventId).toBe(replay.eventId)
      expect(reconcileDeliveries).toEqual([
        expect.objectContaining({
          idempotencyKey: `broker-activity-reconcile:${original.eventId}`,
          parameter: { eventId: original.eventId, activityEvent: true },
        }),
      ])

      const redundantCapture = yield* scenario.drainReconcile(reconcileDeliveries[0]!.parameter, 'queued-replay')
      const [obsRow] = yield* sql<{ snapshotHash: string }>`
        SELECT snapshot_hash AS "snapshotHash" FROM broker_observations WHERE account_id = ${accountId}`
      expect({
        redundantCapture,
        invalidations: scenario.invalidations(),
        available: yield* scenario.successor.isSnapshotAvailable(obsRow!.snapshotHash),
        readOk: Result.isSuccess(yield* Effect.result(scenario.successor.readForReconciliation)),
        foreignAvailable: yield* predecessor.isSnapshotAvailable(obsRow!.snapshotHash),
      }).toEqual({
        redundantCapture: undefined,
        invalidations: 1,
        available: true,
        readOk: true,
        foreignAvailable: false,
      })

      // Poisoned receipt referencing the original delivery fails closed on replay.
      yield* sql`INSERT INTO broker_activity_coverage_receipts(
        account_id,transport_event_id,source_revision,session_id,request_id,received_at,cursor,
        replay_from_id,replay_until_id,event_count,prefix_hash,range_request_hash,completion_hash,
        observed_cursor,observed_event_count,observed_prefix_hash,observed_range_request_hash,
        observed_completion_hash,status,reason
      ) VALUES (
        ${accountId},${original.eventId},${session.sourceRevision},${session.sessionId},${session.requestId},
        ${original.receivedAt}::timestamptz,${original.sourceEventId},'00000000000000000000000000',
        ${original.sourceEventId},1,${'1'.repeat(64)},${'2'.repeat(64)},${'3'.repeat(64)},
        ${original.sourceEventId},1,${'1'.repeat(64)},${'2'.repeat(64)},${'3'.repeat(64)},
        'POISONED','LATE_PUBLICATION'
      )`
      expect(yield* scenario.successor.recordActivity(replay, projectBrokerActivity(replay))).toEqual({
        _tag: 'CoverageConflict',
        eventId: replay.eventId,
      })

      // Expired cut and genuinely new post-publish activity both fail closed.
      const [{ observedAt: originalObservedAt }] = yield* sql<{ observedAt: string }>`
        SELECT observed_at::text AS "observedAt" FROM broker_observations WHERE account_id = ${accountId}`
      yield* sql`UPDATE broker_observations SET observed_at = clock_timestamp() - interval '61 seconds'
        WHERE account_id = ${accountId}`
      expect(yield* scenario.successor.isSnapshotAvailable(obsRow!.snapshotHash)).toBe(false)
      yield* sql`UPDATE broker_observations SET observed_at = ${originalObservedAt}::timestamptz
        WHERE account_id = ${accountId}`
      expect(yield* scenario.successor.isSnapshotAvailable(obsRow!.snapshotHash)).toBe(true)
      const newFill: BrokerActivityEvent = { ...activityEvent(3, 3, 'fill', undefined, 103), session }
      const newCapture = yield* scenario.deliverActivity(newFill, 'new-fill-after-replay')
      expect({
        invalidations: scenario.invalidations(),
        hasCapture: newCapture !== undefined,
        available: yield* scenario.successor.isSnapshotAvailable(obsRow!.snapshotHash),
      }).toEqual({
        invalidations: 2,
        hasCapture: true,
        available: false,
      })
    }))

  test('protection-probe quota reservation propagates through refresh into first-attempt capture without QuotaWait', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const ticket0 = yield* claim(store)
      yield* advanceToTicket(ticket0)
      const allowanceExpiresAtMs = Date.now() + 60_000
      yield* store.publish(ticket0, snapshot(ticket0), 0, { expiresAtMs: allowanceExpiresAtMs, requestCostMs: 600 })

      const controllerKey = activitySession.identityHash
      const cycleId = '2'.repeat(64)
      const intentId = '1'.repeat(64)
      const reqAt = utcInstantFromEpochMillis(Date.parse(ticket0.startedAt) - 10)
      yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${'7'.repeat(64)}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${reqAt})`
      yield* sql`INSERT INTO intents (
        intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
        decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
        time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
        created_at, updated_at
      ) VALUES (
        ${intentId}, 'bayn.execution-intent.v5', ${'7'.repeat(64)}, 'jev', ${cycleId},
        ${'3'.repeat(64)}, ${'4'.repeat(64)}, ${accountId}, 'client-stop-1', 'NVDA', 'BUY', 'LIMIT',
        'DAY', 10000000000, 1000000000, 100000000, 'PLANNED', ${reqAt}::timestamptz, ${reqAt}::timestamptz
      )`
      yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
        VALUES (${intentId}, ${accountId}, 'stop-order-1', ${reqAt}::timestamptz, false)`
      yield* sql`INSERT INTO native_protection_cancel_receipts (
        intent_id, account_id, broker_order_id, requested_at,
        request_hash, request_id, response_status, response_content_hash, observed_at
      ) VALUES (
        ${intentId}, ${accountId}, 'stop-order-1', ${reqAt}::timestamptz,
        ${'5'.repeat(64)}, 'cancel-req-1', 204, ${'6'.repeat(64)}, ${reqAt}::timestamptz
      )`
      const command = {
        intentId,
        accountId,
        brokerOrderId: 'stop-order-1',
        requestedAt: reqAt,
      }
      let quotaWaits = 0
      let reservedClaims = 0
      let observedPaidAtMs: number | undefined
      const deliveries: Array<{
        service: string
        method: string
        parameter: unknown
        delay?: { milliseconds: number }
      }> = []
      const durable = new Map<string, unknown>([
        [
          'observation',
          {
            sourceRevision: revision,
            epoch: 1,
            sequence: 1,
            captureScheduled: false,
            nextCaptureNotBeforeMs: 0,
            lastSnapshotHash: '1'.repeat(64),
            lastObservedAt: ticket0.startedAt,
          },
        ],
      ])
      const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
      const obsHandlers = (
        makeBaynBrokerObservations(
          {
            controllerKey,
            sourceRevision: revision,
            maxAgeMs: 60_000,
            freshnessLeadMs: 30_000,
            operationTimeoutMs: 30_000,
          },
          {
            verifyNotification: () => {
              throw new Error('unexpected verifyNotification')
            },
            activate: () => Promise.reject(new Error('unexpected activate')),
            recordNotification: () => Promise.reject(new Error('unexpected recordNotification')),
            isNotificationCovered: async () => false,
            isSourceNotificationCovered: async () => false,
            isActivityEventCovered: async () => false,
            isActivityHeartbeatCovered: async () => false,
            project: () => Promise.reject(new Error('unexpected project')),
            invalidate: () => runEffect(store.invalidate),
            probeProtection: async (_signal, _cycleId, claimId) => {
              const paidAtMs = await runEffect(store.reserveProtectionRead(command, claimId, 1_800, 0))
              if (paidAtMs === undefined) return undefined
              observedPaidAtMs = paidAtMs
              await runEffect(store.settleProtectionRead(claimId, paidAtMs))
              return { nextPollNotBeforeMs: paidAtMs }
            },
            poll: async (_signal, reservation) => {
              const startedAtMs = Date.now()
              const claimResult = await runEffect(store.begin(reservation.captureId, startedAtMs + 60_000))
              if (claimResult.status === BrokerObservationClaimStatus.QuotaWait) {
                quotaWaits += 1
                return {
                  poll: { _tag: 'QuotaWait', nextPollNotBeforeMs: claimResult.nextPollNotBeforeMs },
                  startedAtMs,
                  completedAtMs: Date.now(),
                }
              }
              if (claimResult.status !== BrokerObservationClaimStatus.Reserved)
                throw new Error(`unexpected claim status: ${claimResult.status}`)
              reservedClaims += 1
              await runEffect(advanceToTicket(claimResult.ticket))
              const hash = await runEffect(store.publish(claimResult.ticket, snapshot(claimResult.ticket), 0))
              if (hash === undefined) throw new Error('expected publish')
              return {
                poll: {
                  _tag: 'Published',
                  snapshotHash: hash,
                  observedAt: claimResult.ticket.startedAt,
                  nextPollNotBeforeMs: 0,
                },
                startedAtMs,
                completedAtMs: Date.now(),
              }
            },
          },
        ) as unknown as {
          object: {
            refresh: (ctx: ObjectContext, candidate: unknown) => Promise<void>
            capture: (ctx: ObjectContext, candidate: unknown) => Promise<void>
          }
        }
      ).object

      const makeCtx = (id: string): ObjectContext =>
        ({
          key: controllerKey,
          date: { now: async () => Date.now() },
          console: { warn: () => undefined },
          request: () => ({ id, attemptCompletedSignal: new AbortController().signal }),
          get: async (k: string) => durable.get(k) ?? null,
          set: (k: string, v: unknown) => durable.set(k, v),
          clear: (k: string) => durable.delete(k),
          run: async (_name: string, fn: () => Promise<unknown>) => fn(),
          sleep: async () => undefined,
          genericSend: (delivery: {
            service: string
            method: string
            parameter: unknown
            delay?: { milliseconds: number }
          }) => deliveries.push(delivery),
        }) as unknown as ObjectContext

      yield* Effect.promise(() =>
        obsHandlers.refresh(makeCtx('refresh-probe-1'), { sourceRevision: revision, cycleId }),
      )
      if (observedPaidAtMs === undefined) throw new Error('expected protection read reservation')
      const stateAfterRefresh = durable.get('observation') as { nextCaptureNotBeforeMs: number }
      expect(stateAfterRefresh.nextCaptureNotBeforeMs).toBe(observedPaidAtMs)
      const captureDelivery = deliveries.find((d) => d.method === 'capture')
      expect(captureDelivery?.delay?.milliseconds).toBeGreaterThan(1_000)

      // Wait until PG clock passes next_poll_not_before, then deliver that single scheduled capture.
      yield* sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
        to_timestamp(${observedPaidAtMs}::double precision / 1000.0) + interval '5 milliseconds' - clock_timestamp())))`
      yield* Effect.promise(() => obsHandlers.capture(makeCtx('capture-probe-1'), captureDelivery!.parameter))
      expect({ quotaWaits, reservedClaims }).toEqual({ quotaWaits: 0, reservedClaims: 1 })
    }))

  test('BE30 stop ratchets and native protection cancels fence pre-mutation cuts as pending observations instead of NO_ADMISSIBLE_CUT', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: first } = yield* publishFresh(store)
      const reqAt = utcInstantFromEpochMillis(Date.parse(first.startedAt) + 1)
      const validUntil = utcInstantFromEpochMillis(Date.parse(reqAt) + 5_000)
      const generationHash = '8'.repeat(64)
      const cycleId = '2'.repeat(64)
      const be30IntentId = 'a'.repeat(64)
      const cancelIntentId = 'b'.repeat(64)
      yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${reqAt})`
      for (const [intentId, clientOrderId] of [
        [be30IntentId, 'be30-client-1'],
        [cancelIntentId, 'cancel-client-1'],
      ] as const) {
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
          decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
          created_at, updated_at
        ) VALUES (
          ${intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'jev', ${cycleId},
          ${intentId}, ${'4'.repeat(64)}, ${accountId}, ${clientOrderId}, 'NVDA', 'BUY', 'LIMIT',
          'DAY', 10000000000, 1000000000, 100000000, 'PLANNED', ${reqAt}::timestamptz, ${reqAt}::timestamptz
        )`
      }
      const be30Command = {
        schemaVersion: 'bayn.jev-be30.v1',
        intentId: be30IntentId,
        accountId,
        requestHash: 'c'.repeat(64),
        replacementClientOrderId: 'be30-replace-1',
        stopPriceMicros: '100050000',
        stopLimitPriceMicros: '100000000',
        validUntil,
        snapshot: { protection: { identity: { brokerOrderId: 'be30-stop-order-1' } } },
      }
      yield* sql`INSERT INTO jev_be30_commands (intent_id, account_id, command_hash, command, admitted_at)
        VALUES (${be30IntentId}, ${accountId}, ${'d'.repeat(64)}, ${sql.json(be30Command)}, ${reqAt}::timestamptz)`

      const beforeInvalidate = yield* Effect.flip(store.readState)
      expect(beforeInvalidate.kind).toBe(BrokerReadErrorKind.ObservationPending)
      expect(beforeInvalidate.observationFailure).toBeUndefined()

      yield* store.invalidate
      const afterInvalidate = yield* Effect.flip(store.readState)
      expect(afterInvalidate.kind).toBe(BrokerReadErrorKind.ObservationPending)
      expect(afterInvalidate.observationFailure).toBeUndefined()

      yield* advanceToTicket(first, 2_000)
      yield* sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
        ${reqAt}::timestamptz + interval '1010 milliseconds' - clock_timestamp())))`
      const { ticket: second } = yield* publishFresh(store)
      expect(yield* store.readState).toEqual(observedBrokerState(snapshot(second)))

      const cancelAt = utcInstantFromEpochMillis(Date.parse(second.startedAt) + 1)
      yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
        VALUES (${cancelIntentId}, ${accountId}, 'cancel-stop-order-1', ${cancelAt}::timestamptz, false)`
      yield* store.invalidate
      const afterCancelInvalidate = yield* Effect.flip(store.readState)
      expect(afterCancelInvalidate.kind).toBe(BrokerReadErrorKind.ObservationPending)
      expect(afterCancelInvalidate.observationFailure).toBeUndefined()
    }))

  test('BE30 and native cancel enforce mutationConsistencyDelayMs in begin/publish and activity events fence publish/availableProjection', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const generationHash = '8'.repeat(64)
      const cycleId = '2'.repeat(64)
      const be30IntentId = 'a'.repeat(64)
      const cancelIntentId = 'b'.repeat(64)
      const setupAt = utcInstantFromEpochMillis(Date.now())
      yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${setupAt})`
      for (const [intentId, clientOrderId] of [
        [be30IntentId, 'be30-delay-client'],
        [cancelIntentId, 'cancel-delay-client'],
      ] as const) {
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
          decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
          created_at, updated_at
        ) VALUES (
          ${intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'jev', ${cycleId},
          ${intentId}, ${'4'.repeat(64)}, ${accountId}, ${clientOrderId}, 'NVDA', 'BUY', 'LIMIT',
          'DAY', 10000000000, 1000000000, 100000000, 'PLANNED', ${setupAt}::timestamptz, ${setupAt}::timestamptz
        )`
      }

      // 1. In-flight capture claimed before a BE30 command cannot publish, and begin() waits mutationConsistencyDelayMs.
      const beforeBe30 = yield* claim(store)
      yield* advanceToTicket(beforeBe30)
      const be30At = utcInstantFromEpochMillis(Date.parse(beforeBe30.startedAt) + 10)
      const be30ValidUntil = utcInstantFromEpochMillis(Date.parse(be30At) + 5_000)
      const be30Command = {
        schemaVersion: 'bayn.jev-be30.v1',
        intentId: be30IntentId,
        accountId,
        requestHash: 'c'.repeat(64),
        replacementClientOrderId: 'be30-delay-replace',
        stopPriceMicros: '100050000',
        stopLimitPriceMicros: '100000000',
        validUntil: be30ValidUntil,
        snapshot: { protection: { identity: { brokerOrderId: 'be30-delay-stop-1' } } },
      }
      yield* sql`INSERT INTO jev_be30_commands (intent_id, account_id, command_hash, command, admitted_at)
        VALUES (${be30IntentId}, ${accountId}, ${'d'.repeat(64)}, ${sql.json(be30Command)}, ${be30At}::timestamptz)`
      expect(yield* store.publish(beforeBe30, snapshot(beforeBe30), 0)).toBeUndefined()

      const be30Begin = yield* store.begin(`be30-delay-${randomUUID()}`, 0)
      expect(be30Begin.status).toBe(BrokerObservationClaimStatus.QuotaWait)
      if (be30Begin.status === BrokerObservationClaimStatus.QuotaWait) {
        expect(be30Begin.nextPollNotBeforeMs).toBeGreaterThanOrEqual(Date.parse(be30At) + 1_000)
      }

      yield* sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
        ${be30At}::timestamptz + interval '1020 milliseconds' - clock_timestamp())))`

      // 2. In-flight capture claimed before a native protection cancel cannot publish, and begin() waits mutationConsistencyDelayMs.
      const beforeCancel = yield* claim(store)
      yield* advanceToTicket(beforeCancel)
      const cancelAt = utcInstantFromEpochMillis(Date.parse(beforeCancel.startedAt) + 10)
      yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
        VALUES (${cancelIntentId}, ${accountId}, 'cancel-delay-stop-1', ${cancelAt}::timestamptz, false)`
      expect(yield* store.publish(beforeCancel, snapshot(beforeCancel), 0)).toBeUndefined()

      const cancelBegin = yield* store.begin(`cancel-delay-${randomUUID()}`, 0)
      expect(cancelBegin.status).toBe(BrokerObservationClaimStatus.QuotaWait)
      if (cancelBegin.status === BrokerObservationClaimStatus.QuotaWait) {
        expect(cancelBegin.nextPollNotBeforeMs).toBeGreaterThanOrEqual(Date.parse(cancelAt) + 1_000)
      }

      yield* sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
        ${cancelAt}::timestamptz + interval '1020 milliseconds' - clock_timestamp())))`

      // 3. In-flight capture claimed before broker_activity_events cannot publish.
      const beforeActivity = yield* claim(store)
      yield* advanceToTicket(beforeActivity)
      const act1 = activityEvent(10, 10, 'fill')
      yield* sql`INSERT INTO broker_activity_events (
        account_id, source_event_id, transport_event_id, source_event_hash, source_revision,
        ref_id, previous_ref_id, activity_type, session_id, request_id, received_at, recorded_at, activity_json
      ) VALUES (
        ${accountId}, ${act1.sourceEventId}, ${act1.eventId}, ${act1.contentHash}, ${revision},
        ${act1.refId}, NULL, ${act1.activityType}, ${act1.session.sessionId}, ${act1.session.requestId},
        ${act1.receivedAt}::timestamptz, clock_timestamp() + interval '5 milliseconds', ${act1.activityJson}
      )`
      expect(yield* store.publish(beforeActivity, snapshot(beforeActivity), 0)).toBeUndefined()

      // 4. Newer broker_activity_events row with available = true is rejected by availableProjection as ObservationPending.
      yield* sql`SELECT pg_sleep(0.02)`
      const { ticket: published } = yield* publishFresh(store)
      expect(yield* store.readState).toEqual(observedBrokerState(snapshot(published)))
      const act2 = activityEvent(11, 11, 'fill')
      yield* sql`INSERT INTO broker_activity_events (
        account_id, source_event_id, transport_event_id, source_event_hash, source_revision,
        ref_id, previous_ref_id, activity_type, session_id, request_id, received_at, recorded_at, activity_json
      ) VALUES (
        ${accountId}, ${act2.sourceEventId}, ${act2.eventId}, ${act2.contentHash}, ${revision},
        ${act2.refId}, NULL, ${act2.activityType}, ${act2.session.sessionId}, ${act2.session.requestId},
        ${act2.receivedAt}::timestamptz, clock_timestamp() + interval '5 milliseconds', ${act2.activityJson}
      )`
      yield* sql`SELECT pg_sleep(0.01)`
      const afterActivity = yield* Effect.flip(store.readState)
      expect(afterActivity.kind).toBe(BrokerReadErrorKind.ObservationPending)
      expect(afterActivity.observationFailure).toBeUndefined()
    }))

  test('rejects an in-flight publication blocked behind a committed owner handoff', async () =>
    run(function* (sql, predecessor) {
      yield* predecessor.activate(0)
      const ticket = yield* claim(predecessor)
      yield* advanceToTicket(ticket)
      expect(yield* predecessor.isTicketUnfenced(ticket)).toBe(true)

      const successor = observationStore(sql, { revision: 'b'.repeat(40) })
      const publish = yield* Deferred.make<void>()
      // Fork outside the handoff transaction so the stale publisher uses another connection.
      const stale = yield* Deferred.await(publish).pipe(
        Effect.andThen(predecessor.publish(ticket, snapshot(ticket), 0)),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* successor.activate(0)
          yield* Deferred.succeed(publish, undefined)
          const blocked = yield* sql`SELECT EXISTS (
            SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS waiting`.pipe(
            Effect.repeat({
              until: (rows) => rows[0]?.['waiting'] === true,
              times: 100,
              schedule: Schedule.spaced('5 millis'),
            }),
            TestClock.withLive,
          )
          expect(blocked).toEqual([{ waiting: true }])
        }),
      )
      expect(yield* Fiber.join(stale)).toBeUndefined()
      expect(yield* predecessor.isTicketUnfenced(ticket)).toBe(false)
      const { value } = yield* publishFresh(successor)
      yield* predecessor.failed(ticket, 0)
      expect(yield* successor.read).toEqual(value)
    }))

  test('bounds ticket checks and publication against old account mutations and notifications', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const at = utcInstantFromEpochMillis(Date.now() - 60_000)
      const id = '9'.repeat(64)
      yield* reserve(sql, id, at)
      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TEMP TABLE mutation_events (LIKE public.mutation_events INCLUDING ALL) ON COMMIT DROP`
          yield* sql`INSERT INTO mutation_events SELECT * FROM public.mutation_events`
          yield* sql`INSERT INTO mutation_events
            (event_id,schema_version,mutation_id,intent_id,sequence,operation,event_type,request_hash,consistency_delay_ms,occurred_at)
            SELECT md5('mutation-' || n) || md5(n::text), 'bayn.paper-mutation-event.v1',
              ${id}, ${id}, n + 1, 'SUBMIT', 'RECOVERY_UNKNOWN', ${'f'.repeat(64)}, 1000,
              ${at}::timestamptz + n * interval '1 millisecond'
            FROM generate_series(1,4096) AS n`
          yield* sql`CREATE TEMP TABLE broker_source_events (LIKE public.broker_source_events INCLUDING ALL) ON COMMIT DROP`
          yield* sql`INSERT INTO broker_source_events (account_id,event_id,source_revision,received_at,recorded_at,event_kind)
            SELECT ${accountId}, event_id, ${revision}, occurred_at, occurred_at, 'LEGACY_RECEIPT' FROM mutation_events`
          yield* sql`ANALYZE mutation_events`
          yield* sql`ANALYZE broker_source_events`
          yield* sql`ANALYZE intents`
          const statements: Statement<unknown>[] = []
          yield* sql`SAVEPOINT before_publication`
          yield* Effect.gen(function* () {
            expect(yield* store.isTicketUnfenced(ticket)).toBe(true)
            expect(yield* store.publish(ticket, snapshot(ticket), 0)).toBeDefined()
          }).pipe(
            Effect.provideService(CurrentTransformer, (statement) =>
              Effect.sync(() => {
                statements.push(statement)
                return statement
              }),
            ),
          )
          // EXPLAIN ANALYZE executes each statement. Restore the original unsettled claim first.
          yield* sql`ROLLBACK TO SAVEPOINT before_publication`
          expect(statements).toHaveLength(2)
          for (const statement of statements) {
            const [query, parameters] = statement.compile()
            const result = yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
            const [row] = yield* Schema.decodeUnknownEffect(
              Schema.Tuple([
                Schema.Struct({
                  'QUERY PLAN': Schema.Tuple([Schema.Struct({ Plan: Schema.Record(Schema.String, Schema.Unknown) })]),
                }),
              ]),
            )(result)
            const plan = row['QUERY PLAN'][0].Plan
            expect(plan['Actual Rows']).toBe(1)
            const blocks = ['Shared Hit Blocks', 'Shared Read Blocks', 'Local Hit Blocks', 'Local Read Blocks'].reduce(
              (sum, key) => sum + Number(plan[key] ?? 0),
              0,
            )
            expect(blocks).toBeLessThanOrEqual(64)
          }
        }),
      )
    }))

  test.each([
    'invalidate',
    'mutation_events',
    'jev_be30_commands',
    'native_protection_cancel_commands',
    'broker_events',
    'broker_source_events',
    'broker_activity_events',
  ] as const)('isTicketUnfenced matches publish fence condition: %s', async (scenario) =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const cycleId = '2'.repeat(64)
      const be30IntentId = 'a'.repeat(64)
      const cancelIntentId = 'b'.repeat(64)
      const setupAt = utcInstantFromEpochMillis(Date.now() - 10_000)
      yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${setupAt}) ON CONFLICT DO NOTHING`
      for (const [intentId, clientOrderId] of [
        [be30IntentId, 'unfenced-be30-client'],
        [cancelIntentId, 'unfenced-cancel-client'],
      ] as const) {
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
          decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
          created_at, updated_at
        ) VALUES (
          ${intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'jev', ${cycleId},
          ${intentId}, ${'4'.repeat(64)}, ${accountId}, ${clientOrderId}, 'NVDA', 'BUY', 'LIMIT',
          'DAY', 10000000000, 1000000000, 100000000, 'PLANNED', ${setupAt}::timestamptz, ${setupAt}::timestamptz
        )`
      }

      const ticket = yield* claim(store)
      yield* advanceToTicket(ticket)
      expect(yield* store.isTicketUnfenced(ticket), `${scenario}: initially unfenced`).toBe(true)

      const at = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 10)
      if (scenario === 'invalidate') {
        yield* store.invalidate
      } else if (scenario === 'mutation_events') {
        yield* reserve(sql, '9'.repeat(64), setupAt, at)
      } else if (scenario === 'jev_be30_commands') {
        const command = {
          schemaVersion: 'bayn.jev-be30.v1',
          intentId: be30IntentId,
          accountId,
          requestHash: 'e'.repeat(64),
          replacementClientOrderId: 'unfenced-be30',
          stopPriceMicros: '100050000',
          stopLimitPriceMicros: '100000000',
          validUntil: utcInstantFromEpochMillis(Date.parse(at) + 5_000),
          snapshot: { protection: { identity: { brokerOrderId: 'unfenced-stop-1' } } },
        }
        yield* sql`INSERT INTO jev_be30_commands (intent_id, account_id, command_hash, command, admitted_at)
          VALUES (${be30IntentId}, ${accountId}, ${'f'.repeat(64)}, ${sql.json(command)}, ${at}::timestamptz)`
      } else if (scenario === 'native_protection_cancel_commands') {
        yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
          VALUES (${cancelIntentId}, ${accountId}, 'unfenced-cancel-stop', ${ticket.startedAt}::timestamptz + interval '10 milliseconds', false)`
      } else if (scenario === 'broker_events') {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
              source_event_id, source_sequence, occurred_at, observed_at)
              VALUES (${'7'.repeat(64)}, 'bayn.paper-broker-event.v1', ${'7'.repeat(64)}, 'FILL', 'ALPACA',
              ${accountId}, 'unfenced-fill', 1, ${at}, ${at})`
            yield* sql`INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
              symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
              VALUES (${'7'.repeat(64)}, ${accountId}, 'bayn.fill.v2', 'unfenced-fill', 'unfenced-order', 'unfenced-client',
              'NVDA', 'BUY', '1000000000', '100000000000', '0', ${at.replace('Z', '000000Z')})`
          }),
        )
      } else if (scenario === 'broker_source_events') {
        yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind)
          VALUES (${accountId}, ${'8'.repeat(64)}, ${revision}, ${at}::timestamptz, clock_timestamp() + interval '10 milliseconds', 'LEGACY_RECEIPT')`
      } else {
        const act = activityEvent(19, 19, 'fill')
        yield* sql`INSERT INTO broker_activity_events (
          account_id, source_event_id, transport_event_id, source_event_hash, source_revision,
          ref_id, previous_ref_id, activity_type, session_id, request_id, received_at, recorded_at, activity_json
        ) VALUES (
          ${accountId}, ${act.sourceEventId}, ${act.eventId}, ${act.contentHash}, ${revision},
          ${act.refId}, NULL, ${act.activityType}, ${act.session.sessionId}, ${act.session.requestId},
          ${act.receivedAt}::timestamptz, clock_timestamp() + interval '10 milliseconds', ${act.activityJson}
        )`
      }

      expect(yield* store.isTicketUnfenced(ticket), `${scenario}: fenced after event`).toBe(false)
      expect(yield* store.publish(ticket, snapshot(ticket), 0), `${scenario}: publish rejected`).toBeUndefined()
      yield* store.failed(ticket, 0)
    }),
  )

  test.each([
    'terminal-submit-accepted',
    'exempt-recovery-plus-non-exempt-mutation',
    'partial-fill-and-recovery-during-poll',
    'missing-updated-at-on-partially-filled-cut',
    'clock-skew-new-fill-on-partially-filled-cut',
    'unreconciled-cut',
    'non-terminal-intent',
    'submit-unknown',
    'late-submit-accepted',
    'newer-broker-event',
    'bracket-missing-child',
  ] as const)('readOnlyTerminalSubmitRecovery enforces Steering #2 fence: %s', async (scenario) =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const setupAt = utcInstantFromEpochMillis(Date.now() - 10_000)
      const intentId = '1'.repeat(64)
      const clientOrderId = intentId.slice(0, 32)
      const brokerOrderId = 'ro-order'
      const requestHash = Result.getOrThrow(
        canonicalHashV1Result(
          Result.getOrThrow(
            orderRequestBody({
              clientOrderId,
              symbol: 'AAPL',
              side: OrderSide.Buy,
              orderType: OrderType.Limit,
              timeInForce: TimeInForce.Day,
              quantityAtoms: '1000000',
              notionalLimitMicros: '1000000000',
              limitPriceMicros: '1000000000000',
            }),
          ),
        ),
      )
      const isUnknown = scenario === 'submit-unknown'
      const isTerminal = scenario !== 'non-terminal-intent'
      const usesOutcomeStore =
        scenario === 'terminal-submit-accepted' ||
        scenario === 'exempt-recovery-plus-non-exempt-mutation' ||
        scenario === 'missing-updated-at-on-partially-filled-cut' ||
        scenario === 'clock-skew-new-fill-on-partially-filled-cut'
      const isBracket = scenario === 'bracket-missing-child'
      const submitMutationId = usesOutcomeStore
        ? Result.getOrThrow(mutationIdResult(intentId, MutationOperation.Submit))
        : intentId
      const startedHash = usesOutcomeStore ? requestHash : 'f'.repeat(64)
      if (isBracket) {
        const bracketAt = utcInstantFromEpochMillis(Date.now() - 10_000)
        const pollStarted = utcInstantFromEpochMillis(Date.parse(bracketAt) + 1_000)
        const orderAt = utcInstantFromEpochMillis(Date.parse(bracketAt) + 500)
        const completed = utcInstantFromEpochMillis(Date.parse(bracketAt) + 2_000)
        const recoveryAt = utcInstantFromEpochMillis(Date.parse(bracketAt) + 3_000)
        const probe = (protectionTag: 'Bracket' | 'Oco', childCount: 0 | 1 | 2) =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`CREATE TEMP TABLE mutation_events (
                intent_id text, operation text, event_type text, broker_order_id text, occurred_at timestamptz
              ) ON COMMIT DROP`
              yield* sql`CREATE TEMP TABLE orders (
                event_id text, account_id text, broker_order_id text, client_order_id text,
                parent_broker_order_id text, status text
              ) ON COMMIT DROP`
              yield* sql`CREATE TEMP TABLE broker_events (event_id text, observed_at timestamptz) ON COMMIT DROP`
              yield* sql`SET LOCAL search_path = pg_temp, public`
              yield* sql`INSERT INTO mutation_events VALUES
                (${intentId}, 'SUBMIT', 'SUBMIT_ACCEPTED', ${brokerOrderId}, ${bracketAt}),
                (${intentId}, 'SUBMIT', 'RECOVERY_FOUND', ${brokerOrderId}, ${recoveryAt})`
              yield* sql`INSERT INTO broker_events VALUES ('ev-parent', ${orderAt})`
              yield* sql`INSERT INTO orders VALUES ('ev-parent', ${accountId}, ${brokerOrderId}, ${clientOrderId}, NULL, 'FILLED')`
              for (let idx = 1; idx <= childCount; idx += 1) {
                yield* sql`INSERT INTO broker_events VALUES (${`ev-child-${idx}`}, ${orderAt})`
                yield* sql`INSERT INTO orders VALUES (${`ev-child-${idx}`}, ${accountId}, ${`ro-child-${idx}`}, ${`${clientOrderId}-c${idx}`}, ${brokerOrderId}, 'NEW')`
              }
              const [row] = yield* sql<{ allowed: boolean }>`
                SELECT ${readOnlyTerminalSubmitRecovery(sql)} AS allowed
                FROM (
                  SELECT ${pollStarted}::timestamptz AS poll_started_at,
                    ${completed}::timestamptz AS completed_at,
                    ${pollStarted}::timestamptz AS notification_fence_at,
                    ${pollStarted}::timestamptz AS financial_reconciliation_fence_at
                ) AS obs
                CROSS JOIN (SELECT * FROM mutation_events WHERE event_type = 'RECOVERY_FOUND') AS mutation
                CROSS JOIN (
                  SELECT ${intentId}::text AS intent_id, ${accountId}::text AS account_id,
                    ${clientOrderId}::text AS client_order_id, 'TERMINAL'::text AS state,
                    'FILLED'::text AS terminal_outcome, ${sql.json({ _tag: protectionTag })}::jsonb AS protection
                ) AS intent
              `
              return row?.allowed
            }),
          )
        expect(yield* probe('Bracket', 0)).toBe(false)
        expect(yield* probe('Bracket', 1)).toBe(false)
        expect(yield* probe('Bracket', 2)).toBe(true)
        expect(yield* probe('Oco', 0)).toBe(false)
        expect(yield* probe('Oco', 1)).toBe(true)
        return
      }
      if (!usesOutcomeStore) {
        yield* reserve(sql, intentId, setupAt)
      } else {
        yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
          VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${setupAt}) ON CONFLICT DO NOTHING`
        yield* sql`INSERT INTO intents (intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id, decision_hash, policy_hash,
          account_id, client_order_id, symbol, side, order_type, time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros,
          protection, state, created_at, updated_at)
          VALUES (${intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'intraday-momentum', ${'c'.repeat(64)}, ${intentId}, ${'e'.repeat(64)},
            ${accountId}, ${clientOrderId}, 'AAPL', 'BUY', 'LIMIT', 'DAY', 1000000, 1000000000, 1000000000000,
            NULL, 'PLANNED', ${setupAt}, ${setupAt})`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO risk_decisions (decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at)
              VALUES (${intentId}, 'bayn.paper-risk-decision.v1', ${'f'.repeat(64)}, ${intentId}, ${'e'.repeat(64)}, 'APPROVED', ARRAY[]::text[], ${setupAt}, '2099-01-01T00:00:00Z')`
            yield* sql`UPDATE intents SET risk_decision_id = ${intentId}, state = 'APPROVED', state_version = 2, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
          }),
        )
        yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = 3, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
        yield* sql`INSERT INTO mutation_events (event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type, request_hash, consistency_delay_ms, occurred_at)
          VALUES (${intentId}, 'bayn.paper-mutation-event.v1', ${submitMutationId}, ${intentId}, 1, 'SUBMIT', 'SUBMIT_STARTED', ${startedHash}, 1000, ${setupAt})`
      }
      const insertOrderRow = (
        eventId: string,
        sourceSeq: number,
        status: 'PARTIALLY_FILLED' | 'FILLED',
        filledAtoms: string,
        observedAt: string,
        orderIdOverride: string = brokerOrderId,
        parentBrokerOrderId: string | null = null,
      ) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const canonicalUpdatedAt = observedAt.replace(/\.(\d{3})Z$/, '.$1000000Z')
            yield* sql`INSERT INTO broker_events (
              event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker,
              account_id, source_event_id, source_sequence, occurred_at, observed_at
            ) VALUES (
              ${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, ${eventId},
              'ORDER', 'ALPACA', ${accountId}, ${`order:${orderIdOverride}:${observedAt}`}, ${sourceSeq},
              ${observedAt}::timestamptz, ${observedAt}::timestamptz
            )`
            yield* sql`INSERT INTO orders (
              event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id, symbol, side,
              order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros,
              parent_broker_order_id, status, broker_updated_at
            ) VALUES (
              ${eventId}, ${accountId}, 'bayn.order.v3', ${orderIdOverride},
              ${parentBrokerOrderId === null ? clientOrderId : `${clientOrderId}-c`},
              ${intentId}, 'AAPL', 'BUY', 'LIMIT', 'DAY', ${isBracket ? '1000000000' : '1000000'},
              ${isBracket && status === 'FILLED' ? '1000000000' : filledAtoms}, 1000000000000,
              ${parentBrokerOrderId}, ${status}, ${canonicalUpdatedAt}
            )`
          }),
        )

      const insertMutation = (
        eventId: string,
        sequence: number,
        eventType: string,
        occurredAt: string,
        orderIdValue: string | null,
      ) =>
        sql`INSERT INTO mutation_events (
          event_id, schema_version, intent_id, mutation_id, sequence, operation, event_type,
          request_hash, consistency_delay_ms, broker_order_id, occurred_at
        ) VALUES (
          ${eventId}, 'bayn.paper-mutation-event.v1', ${intentId}, ${submitMutationId}, ${sequence}, 'SUBMIT', ${eventType},
          ${startedHash}, 1000, ${orderIdValue}, ${occurredAt}::timestamptz
        )`

      const orderObservedAt = utcInstantFromEpochMillis(Date.parse(setupAt) + 500)
      const makeNormalizedOrder = (at: string) =>
        Result.getOrThrow(
          normalizeOrderResult(
            {
              ...filledOrderResponse(brokerOrderId, 'buy', '0.001', at, '1000000'),
              client_order_id: clientOrderId,
              asset_class: AssetClass.UsEquity,
              order_class: OrderClass.Simple,
              side: BrokerSide.Buy,
              time_in_force: BrokerTimeInForce.Day,
              type: BrokerOrderType.Limit,
              order_type: BrokerOrderType.Limit,
              status: BrokerOrderStatus.Filled,
              limit_price: '1000000',
              created_at: setupAt,
              submitted_at: setupAt,
              filled_at: orderObservedAt,
            },
            accountId,
            at,
          ),
        )
      if (!usesOutcomeStore) {
        yield* sql`UPDATE intents SET state = ${isUnknown ? 'UNKNOWN' : 'ACKNOWLEDGED'},
          state_version = 4, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
        if (isUnknown) {
          yield* sql`UPDATE intents SET state = 'RECOVERED',
            state_version = 5, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
        }
        if (isTerminal) {
          yield* sql`UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'FILLED',
            state_version = ${isUnknown ? 6 : 5}, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
        }
      } else {
        yield* sql`UPDATE intents SET state = 'ACKNOWLEDGED',
          state_version = 4, updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
        yield* insertMutation('1'.padStart(64, 'a'), 2, 'SUBMIT_ACCEPTED', setupAt, brokerOrderId)
      }

      if (
        scenario === 'partial-fill-and-recovery-during-poll' ||
        scenario === 'missing-updated-at-on-partially-filled-cut' ||
        scenario === 'clock-skew-new-fill-on-partially-filled-cut'
      ) {
        yield* insertOrderRow('3'.padStart(64, 'e'), 1, 'PARTIALLY_FILLED', '500000', orderObservedAt)
      } else if (scenario === 'terminal-submit-accepted' || scenario === 'exempt-recovery-plus-non-exempt-mutation') {
        const fence = {
          check: Effect.void,
          transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            sql.withTransaction(effect).pipe(Effect.catchTag('SqlError', (cause) => Effect.die(cause))),
        }
        const initialEvent = Result.getOrThrow(
          orderObservation(
            makeNormalizedOrder(orderObservedAt),
            { requestId: 'ro-seed', status: 200, contentHash: 'a'.repeat(64), observedAt: orderObservedAt },
            intentId,
          ),
        )
        yield* makeBrokerEventInterpreter(sql, fence).ingest(initialEvent)
      } else if (scenario !== 'submit-unknown') {
        yield* insertOrderRow('3'.padStart(64, 'e'), 1, 'FILLED', '1000000', orderObservedAt)
      }

      const { ticket: published } = yield* publishFresh(store)
      if (scenario !== 'unreconciled-cut') {
        const { complete } = yield* store.readForReconciliation
        yield* complete
      }
      const afterPoll = utcInstantFromEpochMillis(Date.parse(published.startedAt) + 10)
      const [obsMeta] = yield* sql<{ completedAt: string }>`
        SELECT to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt"
        FROM broker_observations WHERE account_id = ${accountId}
      `
      const afterCompleted = utcInstantFromEpochMillis(Date.parse(obsMeta?.completedAt ?? afterPoll) + 50)
      const recoveryAt = scenario === 'partial-fill-and-recovery-during-poll' ? afterPoll : afterCompleted

      if (usesOutcomeStore) {
        const fence = {
          check: Effect.void,
          transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            sql.withTransaction(effect).pipe(Effect.catchTag('SqlError', (cause) => Effect.die(cause))),
        }
        const outcomes = makeMutationOutcomePostgres(sql, fence, makeMutationEventPostgres(sql))
        const recoveryOrderTime =
          scenario === 'clock-skew-new-fill-on-partially-filled-cut'
            ? utcInstantFromEpochMillis(Date.parse(orderObservedAt) + 1)
            : orderObservedAt
        const baseOrder = makeNormalizedOrder(recoveryOrderTime)
        const orderForRecovery: Order =
          scenario === 'missing-updated-at-on-partially-filled-cut'
            ? (({ updatedAt: _drop, ...rest }) => rest)(baseOrder)
            : baseOrder
        yield* outcomes.appendOutcome(
          { _tag: 'RecoveryFound', operation: MutationOperation.Submit, terminalOutcome: TerminalOutcome.Filled },
          intentId,
          requestHash,
          recoveryAt,
          { requestId: 'ro-req-1', status: 200, contentHash: 'a'.repeat(64), observedAt: recoveryAt },
          brokerOrderId,
          undefined,
          orderForRecovery,
        )
      } else {
        if (isUnknown) {
          yield* insertMutation('1'.padStart(64, 'a'), 2, 'SUBMIT_UNKNOWN', setupAt, null)
        } else {
          yield* insertMutation(
            '1'.padStart(64, 'a'),
            2,
            'SUBMIT_ACCEPTED',
            scenario === 'late-submit-accepted' ? afterPoll : setupAt,
            brokerOrderId,
          )
        }
        yield* insertMutation('2'.padStart(64, 'a'), 3, 'RECOVERY_FOUND', recoveryAt, brokerOrderId)
      }

      if (scenario === 'newer-broker-event') {
        const afterCompleteEvent = utcInstantFromEpochMillis(Date.parse(afterCompleted) + 1_000)
        yield* insertOrderRow('9'.padStart(64, 'c'), 2, 'FILLED', '1000000', afterCompleteEvent)
      }
      if (scenario === 'exempt-recovery-plus-non-exempt-mutation') {
        // Place a non-exempt mutation BETWEEN poll_started_at and the exempt terminal RECOVERY_FOUND
        // so the ordered DESC LIMIT 1 probe must skip the exempt newest row and still reject.
        const otherIntentId = '9'.repeat(64)
        // Only the mutation belongs after the poll. Its risk decision must already be valid on the database clock.
        yield* reserve(sql, otherIntentId, setupAt, afterPoll)
      }

      const [obsAfter] = yield* sql<{ available: boolean }>`
        SELECT available FROM broker_observations WHERE account_id = ${accountId}
      `
      if (scenario === 'terminal-submit-accepted') {
        expect(obsAfter?.available).toBe(true)
        expect(yield* store.readState).toEqual(observedBrokerState(snapshot(published)))
        return
      }
      if (
        scenario === 'missing-updated-at-on-partially-filled-cut' ||
        scenario === 'clock-skew-new-fill-on-partially-filled-cut'
      ) {
        // Atomic commit-time invalidation already flipped available = false inside outcomeTransaction.
        expect(obsAfter?.available).toBe(false)
        const err = yield* Effect.flip(store.readState)
        if (scenario === 'clock-skew-new-fill-on-partially-filled-cut') {
          expect(err.kind).toBe(BrokerReadErrorKind.Timeout)
          expect(err.observationFailure).toBe('NO_ADMISSIBLE_CUT')
          return
        }
        expect(err.kind).toBe(BrokerReadErrorKind.ObservationPending)
        // Defense-in-depth: even if a mixed-version writer left available = true, availableProjection MUST reject!
        yield* sql`UPDATE broker_observations SET available = true WHERE account_id = ${accountId}`
        const defenseErr = yield* Effect.flip(store.readState)
        expect(defenseErr.kind).toBe(BrokerReadErrorKind.ObservationPending)
        return
      }
      const err = yield* Effect.flip(store.readState)
      expect(err.kind).toBe(BrokerReadErrorKind.ObservationPending)
    }),
  )

  test('Dec 29 race: queued refresh and source reconciles preserve a fresh covering cut behind quota wait', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const generationHash = '8'.repeat(64)
      const cycleId = '2'.repeat(64)
      const intentId = 'a'.repeat(64)
      const oldSnapshotHash = 'b'.repeat(64)
      const setupAt = utcInstantFromEpochMillis(Date.now() - 10_000)
      const cancelAt = utcInstantFromEpochMillis(Date.now() - 3_000)
      const receiptAt = utcInstantFromEpochMillis(Date.now() - 1_500)
      yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${setupAt}::timestamptz)`
      yield* sql`INSERT INTO intents (
        intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
        decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
        time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
        created_at, updated_at
      ) VALUES (
        ${intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'jev', ${cycleId},
        ${intentId}, ${'4'.repeat(64)}, ${accountId}, 'dec29-smh-cancel', 'SMH', 'SELL', 'LIMIT',
        'DAY', 10000000000, 1000000000, 100000000, 'PLANNED', ${setupAt}::timestamptz, ${setupAt}::timestamptz
      )`
      yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
        VALUES (${intentId}, ${accountId}, 'dec29-stop-order', ${cancelAt}::timestamptz, false)`
      yield* sql`INSERT INTO native_protection_cancel_receipts (
        intent_id, account_id, broker_order_id, requested_at,
        request_hash, request_id, response_status, response_content_hash, observed_at
      ) VALUES (
        ${intentId}, ${accountId}, 'dec29-stop-order', ${cancelAt}::timestamptz,
        ${'5'.repeat(64)}, 'dec29-cancel-req', 204, ${'6'.repeat(64)}, ${receiptAt}::timestamptz
      )`
      const notif1 = { eventId: '1'.repeat(64), receivedAt: cancelAt }
      const notif2 = { eventId: '2'.repeat(64), receivedAt: receiptAt }
      for (const notif of [notif1, notif2]) {
        yield* sql`INSERT INTO broker_source_events (
          account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification
        ) VALUES (
          ${accountId}, ${notif.eventId}, ${revision}, ${notif.receivedAt}::timestamptz,
          ${notif.receivedAt}::timestamptz, 'TradeUpdate', 'dec29-session', '{}'::jsonb
        )`
      }

      const futureQuotaMs = Date.now() + 17_000
      const freshTicket = yield* claim(store)
      yield* advanceToTicket(freshTicket)
      const freshValue = snapshot(freshTicket)
      const freshHash = yield* store.publish(freshTicket, freshValue, futureQuotaMs)
      expect(freshHash).toBeDefined()
      if (freshHash === undefined) throw new Error('expected fresh publication')
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(true)

      const controllerKey = activitySession.identityHash
      const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
      let invalidations = 0
      const deliveries: Array<{ service: string; method: string }> = []
      const durable = new Map<string, unknown>([
        [
          'observation',
          {
            sourceRevision: revision,
            epoch: 1,
            sequence: 1,
            captureScheduled: false,
            nextCaptureNotBeforeMs: futureQuotaMs,
            lastSnapshotHash: freshHash,
            lastObservedAt: freshTicket.startedAt,
          },
        ],
      ])
      const obsHandlers = (
        makeBaynBrokerObservations(
          {
            controllerKey,
            sourceRevision: revision,
            maxAgeMs: 60_000,
            freshnessLeadMs: 30_000,
            operationTimeoutMs: 30_000,
          },
          {
            verifyNotification: () => {
              throw new Error('unexpected verifyNotification')
            },
            activate: () => Promise.reject(new Error('unexpected activate')),
            recordNotification: () => Promise.reject(new Error('unexpected recordNotification')),
            isNotificationCovered: (signal, eventId) =>
              runEffect(store.isNotificationCovered(eventId)).then((v) => {
                void signal
                return v
              }),
            isSourceNotificationCovered: (_signal, snapshotHash, eventId) =>
              runEffect(store.isSourceNotificationCovered(snapshotHash, eventId)),
            isMutationRefreshCovered: (_signal, snapshotHash) =>
              runEffect(store.isMutationRefreshCovered(snapshotHash)),
            isActivityHeartbeatCovered: async () => false,
            project: () => Promise.reject(new Error('unexpected project')),
            invalidate: () => {
              invalidations += 1
              return runEffect(store.invalidate)
            },
            probeProtection: async () => undefined,
            poll: () => Promise.reject(new Error('unexpected poll')),
          },
        ) as unknown as {
          object: {
            refresh: (ctx: unknown, input: unknown) => Promise<void>
            reconcile: (ctx: unknown, input: unknown) => Promise<void>
          }
        }
      ).object
      let req = 0
      const ctx = {
        key: controllerKey,
        date: { now: async () => Date.now() },
        console: { warn: () => undefined },
        request: () => ({ id: `dec29-req-${++req}`, attemptCompletedSignal: new AbortController().signal }),
        get: async (key: string) => durable.get(key) ?? null,
        set: (key: string, value: unknown) => durable.set(key, value),
        clear: (key: string) => durable.delete(key),
        run: async (_name: string, action: () => Promise<unknown>) => action(),
        sleep: async () => undefined,
        genericSend: (delivery: { service: string; method: string }) => deliveries.push(delivery),
      }

      yield* Effect.promise(() =>
        obsHandlers.refresh(ctx, { sourceRevision: revision, cycleId, supersededSnapshotHash: oldSnapshotHash }),
      )
      yield* Effect.promise(() => obsHandlers.reconcile(ctx, { eventId: notif1.eventId }))
      yield* Effect.promise(() => obsHandlers.reconcile(ctx, { eventId: notif2.eventId }))

      expect(invalidations).toBe(0)
      expect(deliveries).toEqual([])
      expect(yield* store.readState).toEqual(observedBrokerState(snapshot(freshTicket)))
      const rec = yield* store.readForReconciliation
      expect(rec.cut.snapshotHash).toBe(freshHash)
    }))

  test('isMutationRefreshCovered checks hash, availability, revision, expiry, and admits readOnlyTerminalSubmitRecovery', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: freshTicket, value: freshValue } = yield* publishFresh(store)
      const freshHash = Result.getOrThrow(canonicalHashV1Result(freshValue))
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(true)
      expect(yield* store.isMutationRefreshCovered('f'.repeat(64))).toBe(false)

      // available = false
      yield* sql`UPDATE broker_observations SET available = false WHERE account_id = ${accountId}`
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(false)
      yield* sql`UPDATE broker_observations SET available = true WHERE account_id = ${accountId}`
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(true)

      // foreign sourceRevision
      const foreignStore = makeBrokerObservationStore(sql, accountId, 'f'.repeat(40), 60_000, valkeyFixture().cache)
      expect(yield* foreignStore.isMutationRefreshCovered(freshHash)).toBe(false)

      // expired cut
      yield* sql`UPDATE broker_observations SET observed_at = clock_timestamp() - interval '61 seconds'
        WHERE account_id = ${accountId}`
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(false)
      yield* sql`UPDATE broker_observations SET observed_at = ${freshTicket.startedAt}::timestamptz
        WHERE account_id = ${accountId}`
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(true)

      // Exempt readOnlyTerminalSubmitRecovery RECOVERY_FOUND mutation keeps isMutationRefreshCovered = true.
      const [obsFence] = yield* sql<{ notification_fence_at: Date }>`
        SELECT notification_fence_at FROM broker_observations WHERE account_id = ${accountId}
      `
      const wellBefore = utcInstantFromEpochMillis(obsFence!.notification_fence_at.getTime() - 5_000)
      const orderObservedAt = utcInstantFromEpochMillis(obsFence!.notification_fence_at.getTime() - 2_000)
      const afterComplete = utcInstantFromEpochMillis(Date.parse(freshTicket.startedAt) + 5_000)
      const intentId = 'a'.repeat(64)
      yield* reserve(sql, intentId, wellBefore, wellBefore)
      yield* sql`UPDATE intents SET state = 'ACKNOWLEDGED', state_version = 4,
        updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
      yield* sql`UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'FILLED', state_version = 5,
        updated_at = updated_at + interval '1 millisecond' WHERE intent_id = ${intentId}`
      yield* sql`INSERT INTO mutation_events (
        event_id, schema_version, intent_id, mutation_id, sequence, operation, event_type,
        request_hash, consistency_delay_ms, broker_order_id, occurred_at
      ) VALUES (
        ${'4'.padStart(64, 'a')}, 'bayn.paper-mutation-event.v1', ${intentId}, ${intentId}, 2, 'SUBMIT', 'SUBMIT_ACCEPTED',
        ${'f'.repeat(64)}, 1000, 'cov-order-1', ${wellBefore}::timestamptz
      )`
      const orderEventId = 'b'.padStart(64, 'c')
      const canonicalOrderUpdatedAt = orderObservedAt.replace(/\.(\d{3})Z$/, '.$1000000Z')
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO broker_events (
            event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker,
            account_id, source_event_id, source_sequence, occurred_at, observed_at
          ) VALUES (
            ${orderEventId}, 'bayn.paper-broker-event.v1', ${orderEventId}, ${orderEventId},
            'ORDER', 'ALPACA', ${accountId}, ${`order:cov-order-1:${orderObservedAt}`}, 100,
            ${orderObservedAt}::timestamptz, ${orderObservedAt}::timestamptz
          )`
          yield* sql`INSERT INTO orders (
            event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id, symbol, side,
            order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros,
            parent_broker_order_id, status, broker_updated_at
          ) VALUES (
            ${orderEventId}, ${accountId}, 'bayn.order.v3', 'cov-order-1', ${intentId.slice(0, 32)}, ${intentId},
            'AAPL', 'BUY', 'LIMIT', 'DAY', 1000000, 1000000, 1000000000000, NULL, 'FILLED', ${canonicalOrderUpdatedAt}
          )`
        }),
      )
      yield* sql`UPDATE broker_observations SET financial_reconciliation_fence_at = notification_fence_at
        WHERE account_id = ${accountId}`
      yield* sql`INSERT INTO mutation_events (
        event_id, schema_version, intent_id, mutation_id, sequence, operation, event_type,
        request_hash, consistency_delay_ms, broker_order_id, occurred_at
      ) VALUES (
        ${'c'.padStart(64, 'd')}, 'bayn.paper-mutation-event.v1', ${intentId}, ${intentId}, 3, 'SUBMIT', 'RECOVERY_FOUND',
        ${'f'.repeat(64)}, 1000, 'cov-order-1', ${afterComplete}::timestamptz
      )`
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(true)
    }))

  test.each([
    'near-mutation',
    'near-be30',
    'near-cancel-command',
    'near-cancel-receipt',
    'newer-broker-event',
    'newer-source-event',
    'newer-activity-event',
  ] as const)('isMutationRefreshCovered rejects uncovered cut when %s exists', async (scenario) =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const { ticket: freshTicket, value: freshValue } = yield* publishFresh(store)
      const freshHash = Result.getOrThrow(canonicalHashV1Result(freshValue))
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(true)

      const [obsFence] = yield* sql<{ notification_fence_at: Date }>`
        SELECT notification_fence_at FROM broker_observations WHERE account_id = ${accountId}
      `
      const nearFenceAt = utcInstantFromEpochMillis(obsFence!.notification_fence_at.getTime() - 500)
      const wellBefore = utcInstantFromEpochMillis(obsFence!.notification_fence_at.getTime() - 5_000)
      const afterComplete = utcInstantFromEpochMillis(Date.parse(freshTicket.startedAt) + 5_000)
      const intentId = 'a'.repeat(64)

      if (scenario === 'near-mutation') {
        yield* reserve(sql, intentId, wellBefore, nearFenceAt)
      } else if (scenario === 'near-be30') {
        yield* reserve(sql, intentId, wellBefore, wellBefore)
        const be30Command = {
          schemaVersion: 'bayn.jev-be30.v1',
          intentId,
          accountId,
          requestHash: 'c'.repeat(64),
          replacementClientOrderId: 'cov-be30-replace',
          stopPriceMicros: '100050000',
          stopLimitPriceMicros: '100000000',
          validUntil: utcInstantFromEpochMillis(Date.parse(nearFenceAt) + 5_000),
          snapshot: { protection: { identity: { brokerOrderId: 'cov-be30-stop-1' } } },
        }
        yield* sql`INSERT INTO jev_be30_commands (intent_id, account_id, command_hash, command, admitted_at)
          VALUES (${intentId}, ${accountId}, ${'6'.repeat(64)}, ${sql.json(be30Command)}, ${nearFenceAt}::timestamptz)`
      } else if (scenario === 'near-cancel-command') {
        yield* reserve(sql, intentId, wellBefore, wellBefore)
        yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
          VALUES (${intentId}, ${accountId}, 'cov-stop-1', ${nearFenceAt}::timestamptz, false)`
      } else if (scenario === 'near-cancel-receipt') {
        yield* reserve(sql, intentId, wellBefore, wellBefore)
        yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
          VALUES (${intentId}, ${accountId}, 'cov-stop-1', ${wellBefore}::timestamptz, false)`
        yield* sql`INSERT INTO native_protection_cancel_receipts (
          intent_id, account_id, broker_order_id, requested_at,
          request_hash, request_id, response_status, response_content_hash, observed_at
        ) VALUES (
          ${intentId}, ${accountId}, 'cov-stop-1', ${wellBefore}::timestamptz,
          ${'7'.repeat(64)}, 'cov-cancel-req', 204, ${'8'.repeat(64)}, ${nearFenceAt}::timestamptz
        )`
      } else if (scenario === 'newer-broker-event') {
        yield* reserve(sql, intentId, wellBefore, wellBefore)
        const newerEventId = '9'.padStart(64, 'a')
        const canonicalNewerUpdatedAt = afterComplete.replace(/\.(\d{3})Z$/, '.$1000000Z')
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events (
              event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker,
              account_id, source_event_id, source_sequence, occurred_at, observed_at
            ) VALUES (
              ${newerEventId}, 'bayn.paper-broker-event.v1', ${newerEventId}, ${newerEventId},
              'ORDER', 'ALPACA', ${accountId}, ${`order:cov-newer-order:${afterComplete}`}, 99, ${afterComplete}::timestamptz, ${afterComplete}::timestamptz
            )`
            yield* sql`INSERT INTO orders (
              event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id, symbol, side,
              order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros,
              parent_broker_order_id, status, broker_updated_at
            ) VALUES (
              ${newerEventId}, ${accountId}, 'bayn.order.v3', 'cov-newer-order', ${intentId.slice(0, 32)}, ${intentId},
              'AAPL', 'BUY', 'LIMIT', 'DAY', 1000000, 0, 1000000000000, NULL, 'NEW', ${canonicalNewerUpdatedAt}
            )`
          }),
        )
      } else if (scenario === 'newer-source-event') {
        yield* sql`INSERT INTO broker_source_events (
          account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification
        ) VALUES (
          ${accountId}, ${'a'.padStart(64, 'b')}, ${revision}, ${afterComplete}::timestamptz,
          ${afterComplete}::timestamptz, 'TradeUpdate', 'cov-session', '{}'::jsonb
        )`
      } else {
        const act = activityEvent(7, 7, 'fill')
        yield* sql`INSERT INTO broker_activity_events (
          account_id, source_event_id, transport_event_id, source_event_hash, source_revision,
          ref_id, previous_ref_id, activity_type, session_id, request_id, received_at, recorded_at, activity_json
        ) VALUES (
          ${accountId}, ${act.sourceEventId}, ${act.eventId}, ${act.contentHash}, ${revision},
          ${act.refId}, NULL, ${act.activityType}, ${act.session.sessionId}, ${act.session.requestId},
          ${act.receivedAt}::timestamptz, ${afterComplete}::timestamptz, ${act.activityJson}
        )`
      }

      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(false)
    }),
  )

  test('native_protection_cancel_receipts.observed_at fences begin, publish, availableProjection, and isMutationRefreshCovered', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const generationHash = '8'.repeat(64)
      const cycleId = '2'.repeat(64)
      const intentId = 'a'.repeat(64)
      const oldCmdAt = utcInstantFromEpochMillis(Date.now() - 5_000)
      yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${oldCmdAt}::timestamptz)`
      yield* sql`INSERT INTO intents (
        intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
        decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
        time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
        created_at, updated_at
      ) VALUES (
        ${intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'jev', ${cycleId},
        ${intentId}, ${'4'.repeat(64)}, ${accountId}, 'rcpt-fence-client', 'SMH', 'SELL', 'LIMIT',
        'DAY', 10000000000, 1000000000, 100000000, 'PLANNED', ${oldCmdAt}::timestamptz, ${oldCmdAt}::timestamptz
      )`
      yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
        VALUES (${intentId}, ${accountId}, 'rcpt-stop-1', ${oldCmdAt}::timestamptz, false)`

      const inFlight = yield* claim(store)
      yield* advanceToTicket(inFlight)
      const receiptAt = utcInstantFromEpochMillis(Date.parse(inFlight.startedAt) + 10)
      yield* sql`INSERT INTO native_protection_cancel_receipts (
        intent_id, account_id, broker_order_id, requested_at,
        request_hash, request_id, response_status, response_content_hash, observed_at
      ) VALUES (
        ${intentId}, ${accountId}, 'rcpt-stop-1', ${oldCmdAt}::timestamptz,
        ${'5'.repeat(64)}, 'rcpt-fence-req', 204, ${'6'.repeat(64)}, ${receiptAt}::timestamptz
      )`

      // In-flight capture claimed before receipt observed_at cannot publish.
      expect(yield* store.publish(inFlight, snapshot(inFlight), 0)).toBeUndefined()

      // begin() must wait until receipt.observed_at + mutationConsistencyDelayMs even though requested_at is 5s old.
      const waitingBegin = yield* store.begin(`rcpt-wait-${randomUUID()}`, 0)
      expect(waitingBegin.status).toBe(BrokerObservationClaimStatus.QuotaWait)
      if (waitingBegin.status === BrokerObservationClaimStatus.QuotaWait) {
        expect(waitingBegin.nextPollNotBeforeMs).toBeGreaterThanOrEqual(Date.parse(receiptAt) + 1_000)
      }

      // Wait past receipt.observed_at + mutationConsistencyDelayMs, then publish a cut whose
      // poll_started_at <= receipt.observed_at; it must be rejected as ObservationPending and
      // isMutationRefreshCovered must return false.
      yield* sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
        ${receiptAt}::timestamptz + interval '1020 milliseconds' - clock_timestamp())))`
      const { ticket: freshTicket, value: freshValue } = yield* publishFresh(store)
      const freshHash = Result.getOrThrow(canonicalHashV1Result(freshValue))
      void freshTicket
      yield* sql`UPDATE broker_observations
        SET poll_started_at = ${receiptAt}::timestamptz - interval '5 milliseconds'
        WHERE account_id = ${accountId}`
      const stateErr = yield* Effect.flip(store.readState)
      expect(stateErr.kind).toBe(BrokerReadErrorKind.ObservationPending)
      const recErr = yield* Effect.flip(store.readForReconciliation)
      expect(recErr.kind).toBe(BrokerReadErrorKind.ObservationPending)
      expect(yield* store.isMutationRefreshCovered(freshHash)).toBe(false)
    }))

  test('failed restores attested protection allowance across invalidation while keeping single-use and generation guards', async () =>
    run(function* (sql, store) {
      yield* store.activate(0)
      const expiresAtMs = Date.now() + 60_000
      const allowance = { expiresAtMs, requestCostMs: 600 }
      const generationHash = '8'.repeat(64)
      const cycleId = '2'.repeat(64)
      const command = {
        intentId: 'a'.repeat(64),
        accountId,
        brokerOrderId: 'stop-restore-1',
        requestedAt: utcInstantFromEpochMillis(Date.now() - 1_000),
      }
      yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${generationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${command.requestedAt}::timestamptz)`
      yield* sql`INSERT INTO intents (
        intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
        decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
        time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
        created_at, updated_at
      ) VALUES (
        ${command.intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'jev', ${cycleId},
        ${command.intentId}, ${'4'.repeat(64)}, ${accountId}, 'restore-allowance-client', 'SMH', 'SELL', 'LIMIT',
        'DAY', 10000000000, 1000000000, 100000000, 'PLANNED', ${command.requestedAt}::timestamptz, ${command.requestedAt}::timestamptz
      )`
      yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
        VALUES (${command.intentId}, ${accountId}, ${command.brokerOrderId}, ${command.requestedAt}::timestamptz, false)`
      yield* sql`INSERT INTO native_protection_cancel_receipts (
        intent_id, account_id, broker_order_id, requested_at,
        request_hash, request_id, response_status, response_content_hash, observed_at
      ) VALUES (
        ${command.intentId}, ${accountId}, ${command.brokerOrderId}, ${command.requestedAt}::timestamptz,
        ${'5'.repeat(64)}, 'restore-allowance-req', 204, ${'6'.repeat(64)}, ${command.requestedAt}::timestamptz
      )`

      // 1. Concurrent invalidation bumps generation while leaving quota_generation equal to the failed ticket.
      const invalidatedTicket = yield* claim(store)
      yield* store.invalidate
      yield* store.failed(invalidatedTicket, Date.now() + 18_000, allowance)
      const [restoredRow] = yield* sql<{ readonly expires_at: Date | null; readonly cost_ms: number | null }>`
        SELECT protection_read_expires_at AS expires_at, protection_read_cost_ms AS cost_ms
        FROM broker_observations WHERE account_id = ${accountId}
      `
      expect(restoredRow?.expires_at?.getTime()).toBe(expiresAtMs)
      expect(restoredRow?.cost_ms).toBe(600)

      // Single-use claim succeeds once and rejects a duplicate claim.
      const firstPaidAt = yield* store.reserveProtectionRead(command, 'restore-claim-1', 1_800, 0)
      expect(firstPaidAt).toBeDefined()
      expect(yield* store.reserveProtectionRead(command, 'restore-claim-2', 1_800, 0)).toBeUndefined()

      // 2. While protection_read_claim_id is held, failed() never overwrites the allowance fields.
      yield* store.failed(invalidatedTicket, Date.now() + 19_000, {
        expiresAtMs: expiresAtMs + 5_000,
        requestCostMs: 700,
      })
      const [heldRow] = yield* sql<{ readonly expires_at: Date | null; readonly claim_id: string | null }>`
        SELECT protection_read_expires_at AS expires_at, protection_read_claim_id AS claim_id
        FROM broker_observations WHERE account_id = ${accountId}
      `
      expect(heldRow?.expires_at).toBeNull()
      expect(heldRow?.claim_id).toBe('restore-claim-1')
      yield* store.settleProtectionRead('restore-claim-1', Date.now() + 19_000)

      // 3. Omitting protectionAllowance leaves allowance NULL (fails closed).
      yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
        WHERE account_id = ${accountId}`
      const secondTicket = yield* claim(store)
      yield* store.failed(secondTicket, Date.now() + 20_000)
      const [clearedRow] = yield* sql<{ readonly expires_at: Date | null }>`
        SELECT protection_read_expires_at AS expires_at FROM broker_observations WHERE account_id = ${accountId}
      `
      expect(clearedRow?.expires_at).toBeNull()

      // 4. Stale quota_generation from an older ticket cannot restore allowance after a newer capture begins.
      yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
        WHERE account_id = ${accountId}`
      const newerTicket = yield* claim(store)
      expect(newerTicket.generation).toBeGreaterThan(secondTicket.generation)
      yield* store.failed(secondTicket, Date.now() + 21_000, allowance)
      const [staleRow] = yield* sql<{ readonly expires_at: Date | null }>`
        SELECT protection_read_expires_at AS expires_at FROM broker_observations WHERE account_id = ${accountId}
      `
      expect(staleRow?.expires_at).toBeNull()
    }))
})
