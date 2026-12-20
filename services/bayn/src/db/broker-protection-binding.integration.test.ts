import net from 'node:net'
import { expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import type { ObjectContext, RunOptions } from '@restatedev/restate-sdk'
import { Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import type { ApplicationPlan } from '../app'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { OrderResponseSchema, type Order as BrokerOrder } from '../broker/alpaca/model'
import { normalizeOrderResult } from '../broker/alpaca/normalizers'
import { MutationOperation, type MutationEvidence } from '../broker/alpaca-mutations/model'
import { orderObservation } from '../broker/observations'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import type { BrokerNotification } from '../broker/notifications'
import { BrokerStreamReconciliationReason } from '../broker/trade-update-projection'
import { acquireBrokerObservationRuntime } from '../composition/broker-observation-runtime'
import { encodeOrder } from '../execution/coordinator-decisions'
import { IntentStore } from '../execution/intents/domain'
import { makeEventResult, mutationIdResult } from '../execution/mutations/decisions'
import { MutationEventType, MutationStore } from '../execution/mutations/model'
import { makeMutationEventPostgres } from '../execution/mutations/postgres/events'
import { WriterFence } from '../execution/writer-fence'
import { sha256 } from '../hash'
import { makeBaynBrokerSourceProjector } from '../restate/restate-broker-observations'
import { valkeyFixture } from '../testing/valkey-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { ValkeyCache } from '../valkey-cache'
import { BrokerObservationClaimStatus, makeBrokerObservationStore } from './broker-observations'
import { makeBrokerEventInterpreter } from './execution-store/broker-events'
import {
  atObservation,
  describeNativeJevPostgres,
  replayAccountId,
  seedManagedPosition,
} from './jev-native-postgres.test-support'

const revision = 'a'.repeat(40)
const parentId = '11111111-1111-4111-8111-111111111111'
const childId = '22222222-2222-4222-8222-222222222222'
const takeProfitChildId = '33333333-3333-4333-8333-333333333333'
const bracketGroupId = '44444444-4444-4444-8444-444444444444'
const entryExecutionId = '55555555-5555-4555-8555-555555555555'
const assetId = '88888888-8888-4888-8888-888888888888'
const childClientId = 'broker-generated-stop-child'
const takeProfitClientId = 'broker-generated-tp-child'
// Match jev-native-postgres.test-support.ts (5_000ms -> 2_500ms PG connect/statement timeout).
// 250ms shrinks PgConnection connectTimeout to 125ms and races real PostgreSQL startup under shard load.
const brokerRuntimeOperationTimeoutMs = 5_000

const formatScaledDecimal = (raw: string, scale: number): string => {
  const digits = raw.padStart(scale + 1, '0')
  const whole = digits.slice(0, -scale)
  const fraction = digits.slice(-scale).replace(/0+$/, '')
  return fraction === '' ? whole : `${whole}.${fraction}`
}
type ProtectionIdentityConflict =
  | 'parent intent'
  | 'parent client'
  | 'nested parent'
  | 'parent symbol'
  | 'parent side'
  | 'parent quantity'
  | 'parent limit'
  | 'child intent'
  | 'child side'
  | 'child stop'
  | 'child limit'
  | 'child quantity'
  | 'child symbol'
  | 'child duration'

const seedProtectionIntent = Effect.gen(function* () {
  // Reuse the real native fixture: its cycle, immutable pre-entry plan and protected intent must pass every
  // production admission guard. Only the append-only broker observations below are varied by each adversary.
  const { portfolio } = yield* seedManagedPosition({ nativeProtection: 'strategy' })
  const intentId = portfolio.entryIntentIds[0]
  if (intentId === undefined) throw new Error('Expected a native protected entry intent')
  const sql = yield* PgClient.PgClient
  const [intent] = yield* sql<{
    client_order_id: string
    quantity_atoms: string
    limit_price_micros: string
    protection: { stopPriceMicros: string; stopLimitPriceMicros: string; profitLimitPriceMicros: string }
  }>`SELECT client_order_id,quantity_atoms::text,limit_price_micros::text,protection
      FROM intents WHERE intent_id = ${intentId} AND account_id = ${replayAccountId}`
  if (intent === undefined) throw new Error('Expected retained immutable protection terms')
  return { intentId, intent }
})

const seedStartedProtectionIntent = Effect.gen(function* () {
  const seeded = yield* seedProtectionIntent
  const sql = yield* PgClient.PgClient
  const planned = yield* (yield* IntentStore).read(seeded.intentId)
  if (Option.isNone(planned)) throw new Error('Expected the retained protected intent')
  const { intent } = planned.value
  const { requestHash } = Result.getOrThrow(encodeOrder(MutationOperation.Submit, intent))
  const startedAt = '2026-12-07T14:50:08.098Z'
  const riskId = sha256('accepted-order-identity-risk')
  // Model an already admitted submission with the actual migrated state/risk constraints intact.
  // The test begins after admission and exercises only response persistence and stream projection.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${startedAt} WHERE account_id = ${replayAccountId}`
      yield* sql`INSERT INTO risk_decisions (
        decision_id,schema_version,input_hash,intent_id,policy_hash,outcome,reason_codes,decided_at,expires_at
      ) VALUES (${riskId},'bayn.paper-risk-decision.v1',${sha256('accepted-order-risk-input')},${seeded.intentId},
        ${intent.policyHash},'APPROVED','{}','2026-12-07T14:50:08.000Z','2026-12-07T14:51:08.000Z')`
      yield* sql`UPDATE intents SET state='APPROVED',risk_decision_id=${riskId},state_version=state_version+1,
        updated_at='2026-12-07T14:50:08.001Z' WHERE intent_id=${seeded.intentId}`
      yield* sql`UPDATE intents SET state='IO_STARTED',state_version=state_version+1,updated_at=${startedAt}
        WHERE intent_id=${seeded.intentId}`
      yield* makeMutationEventPostgres(sql).appendEvent(
        'begin-submit',
        Result.getOrThrow(
          makeEventResult('begin-submit', {
            mutationId: Result.getOrThrow(mutationIdResult(seeded.intentId, MutationOperation.Submit)),
            intentId: seeded.intentId,
            sequence: 1,
            operation: MutationOperation.Submit,
            eventType: MutationEventType.SubmitStarted,
            requestHash,
            consistencyDelayMs: 1_000,
            occurredAt: startedAt,
          }),
        ),
      )
    }),
  )
  return { ...seeded, requestHash }
})

const acceptedOrder = (
  seeded: Effect.Success<typeof seedProtectionIntent>,
  observedAt = '2026-12-07T14:50:08.362Z',
): BrokerOrder => {
  const base = {
    created_at: '2026-12-07T14:50:08.328013431Z',
    updated_at: '2026-12-07T14:50:08.328667362Z',
    submitted_at: '2026-12-07T14:50:08.328013431Z',
    filled_at: null,
    expired_at: null,
    canceled_at: null,
    failed_at: null,
    replaced_at: null,
    replaced_by: null,
    replaces: null,
    asset_id: assetId,
    symbol: 'AAPL',
    asset_class: 'us_equity',
    notional: null,
    qty: formatScaledDecimal(seeded.intent.quantity_atoms, 9),
    filled_qty: '0',
    filled_avg_price: null,
    order_class: 'bracket',
    time_in_force: 'day',
    extended_hours: false,
    legs: null,
    trail_percent: null,
    trail_price: null,
    hwm: null,
  }
  return Result.getOrThrow(
    normalizeOrderResult(
      Schema.decodeUnknownSync(OrderResponseSchema)({
        ...base,
        id: parentId,
        client_order_id: seeded.intent.client_order_id,
        side: 'buy',
        type: 'limit',
        order_type: 'limit',
        limit_price: formatScaledDecimal(seeded.intent.limit_price_micros, 6),
        stop_price: null,
        status: 'accepted',
        legs: [
          {
            ...base,
            id: takeProfitChildId,
            client_order_id: takeProfitClientId,
            side: 'sell',
            type: 'limit',
            order_type: 'limit',
            limit_price: formatScaledDecimal(seeded.intent.protection.profitLimitPriceMicros, 6),
            stop_price: null,
            status: 'held',
          },
          {
            ...base,
            id: childId,
            client_order_id: childClientId,
            side: 'sell',
            type: 'stop_limit',
            order_type: 'stop_limit',
            limit_price: formatScaledDecimal(seeded.intent.protection.stopLimitPriceMicros, 6),
            stop_price: formatScaledDecimal(seeded.intent.protection.stopPriceMicros, 6),
            status: 'held',
          },
        ],
      }),
      replayAccountId,
      observedAt,
    ),
  )
}

const acceptedEvidence = (observedAt = '2026-12-07T14:50:08.362Z'): MutationEvidence => ({
  requestId: 'accepted-protected-parent',
  status: 200,
  contentHash: sha256('accepted-protected-parent-response'),
  observedAt,
})

const retainProtectionIdentity = (
  { intentId, intent }: Effect.Success<typeof seedProtectionIntent>,
  observedAt: string,
  conflict?: ProtectionIdentityConflict,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const foreignIntentId = sha256('unrelated-protection-binding-intent')
    if (conflict === 'parent intent' || conflict === 'child intent')
      yield* sql`INSERT INTO intents (
        intent_id,schema_version,authority_generation_hash,strategy_name,cycle_id,decision_hash,policy_hash,
        account_id,client_order_id,symbol,side,order_type,time_in_force,quantity_atoms,notional_limit_micros,
        limit_price_micros,state,created_at,updated_at
      ) SELECT ${foreignIntentId},schema_version,authority_generation_hash,strategy_name,cycle_id,${foreignIntentId},policy_hash,
        account_id,'unrelated-client',symbol,side,order_type,time_in_force,quantity_atoms,notional_limit_micros,
        limit_price_micros,'PLANNED',created_at,created_at FROM intents WHERE intent_id = ${intentId}`
    const rows = [
      {
        id: parentId,
        client: conflict === 'parent client' ? 'unrelated-parent-client' : intent.client_order_id,
        intent: conflict === 'parent intent' ? foreignIntentId : intentId,
        parent: conflict === 'nested parent' ? 'another-parent' : null,
        symbol: conflict === 'parent symbol' ? 'MSFT' : 'AAPL',
        side: conflict === 'parent side' ? 'SELL' : 'BUY',
        type: 'LIMIT',
        duration: 'DAY',
        quantity:
          conflict === 'parent quantity' ? (BigInt(intent.quantity_atoms) - 1n).toString() : intent.quantity_atoms,
        limit:
          conflict === 'parent limit' ? (BigInt(intent.limit_price_micros) + 1n).toString() : intent.limit_price_micros,
        stop: null,
      },
      {
        id: childId,
        client: childClientId,
        intent: conflict === 'child intent' ? foreignIntentId : intentId,
        parent: parentId,
        symbol: conflict === 'child symbol' ? 'MSFT' : 'AAPL',
        side: conflict === 'child side' ? 'BUY' : 'SELL',
        type: 'STOP_LIMIT',
        duration: conflict === 'child duration' ? 'GTC' : 'DAY',
        quantity:
          conflict === 'child quantity' ? (BigInt(intent.quantity_atoms) + 1n).toString() : intent.quantity_atoms,
        limit:
          conflict === 'child limit'
            ? (BigInt(intent.protection.stopLimitPriceMicros) + 1n).toString()
            : intent.protection.stopLimitPriceMicros,
        stop:
          conflict === 'child stop'
            ? (BigInt(intent.protection.stopPriceMicros) + 1n).toString()
            : intent.protection.stopPriceMicros,
      },
      ...(conflict === undefined
        ? [
            {
              id: takeProfitChildId,
              client: takeProfitClientId,
              intent: intentId,
              parent: parentId,
              symbol: 'AAPL',
              side: 'SELL',
              type: 'LIMIT',
              duration: 'DAY',
              quantity: intent.quantity_atoms,
              limit: intent.protection.profitLimitPriceMicros,
              stop: null,
            },
          ]
        : []),
    ]
    const [sequenceStart] = yield* sql<{ nextSequence: string }>`
      SELECT (COALESCE(MAX(source_sequence), -1) + 1)::text AS "nextSequence"
      FROM broker_events WHERE broker = 'ALPACA' AND account_id = ${replayAccountId}`
    if (sequenceStart === undefined) throw new Error('Expected an account source sequence')
    // The deferred payload constraint requires each broker event and its typed order to commit together.
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const [sequence, row] of rows.entries()) {
          const eventId = sha256(`${row.id}:${observedAt}`)
          yield* sql`INSERT INTO broker_events (
        event_id,schema_version,content_hash,event_kind,broker,account_id,source_event_id,source_sequence,occurred_at,observed_at
      ) VALUES (
        ${eventId},'bayn.paper-broker-event.v1',${eventId},'ORDER','ALPACA',${replayAccountId},
        ${`order:${row.id}:${observedAt}`},${(BigInt(sequenceStart.nextSequence) + BigInt(sequence)).toString()},
        ${observedAt}::timestamptz,${observedAt}::timestamptz
      )`
          yield* sql`INSERT INTO orders (
        event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,symbol,side,order_type,time_in_force,
        quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,parent_broker_order_id,status
      ) VALUES (
        ${eventId},${replayAccountId},'bayn.order.v3',${row.id},${row.client},${row.intent},${row.symbol},${row.side},
        ${row.type},${row.duration},${row.quantity},0,${row.limit},${row.stop},${row.parent},'PENDING'
      )`
        }
      }),
    )
    return { intentId, protection: intent.protection }
  })

const openGatedPostgresProxy = async (targetUrl: string) => {
  const target = new URL(targetUrl)
  const targetHost = target.hostname.replace(/^\[|\]$/g, '') || '127.0.0.1'
  const targetPort = Number(target.port || '5432')
  let opened = false
  let connected = false
  const firstConnection = Promise.withResolvers<void>()
  const sockets = new Set<net.Socket>()
  const pending: net.Socket[] = []
  const forward = (client: net.Socket) => {
    if (client.destroyed) return
    const upstream = net.connect(targetPort, targetHost)
    sockets.add(upstream)
    upstream.on('close', () => sockets.delete(upstream))
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
    client.pipe(upstream)
    upstream.pipe(client)
  }
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    if (!connected) {
      connected = true
      firstConnection.resolve()
    }
    if (opened) forward(client)
    else pending.push(client)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('Expected a TCP listener address for the gated PostgreSQL proxy')
  }
  const proxied = new URL(targetUrl)
  proxied.hostname = '127.0.0.1'
  proxied.port = String(address.port)
  return {
    url: proxied.toString(),
    firstConnection: firstConnection.promise,
    open: () => {
      if (opened) return
      opened = true
      for (const client of pending.splice(0)) forward(client)
    },
    close: () =>
      new Promise<void>((resolve) => {
        pending.length = 0
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

const seedProtectionIdentity = (observedAt: string, conflict?: ProtectionIdentityConflict) =>
  Effect.flatMap(seedProtectionIntent, (binding) => retainProtectionIdentity(binding, observedAt, conflict))

describeNativeJevPostgres((postgres) => {
  test.each(['mismatched-child', 'conflicting-child-version'] as const)(
    'rolls back accepted state and every newly retained order when %s prevents exact identity retention',
    async (failure) =>
      postgres.runtime.runPromise(
        atObservation(
          Effect.gen(function* () {
            const seeded = yield* seedStartedProtectionIntent
            const sql = yield* PgClient.PgClient
            const mutations = yield* MutationStore
            const accepted = acceptedOrder(seeded)
            const stop = accepted.legs?.[1]
            if (stop === undefined) throw new Error('Expected the accepted stop child')
            if (failure === 'conflicting-child-version') {
              const conflicting = { ...stop, limitPriceMicros: (BigInt(stop.limitPriceMicros ?? '0') + 1n).toString() }
              const events = makeBrokerEventInterpreter(sql, yield* WriterFence)
              yield* events.ingest(
                Result.getOrThrow(orderObservation(conflicting, acceptedEvidence(), seeded.intentId)),
              )
            }
            const before = yield* sql`SELECT
              (SELECT count(*)::int FROM orders WHERE account_id=${replayAccountId}) AS orders,
              (SELECT count(*)::int FROM fills WHERE account_id=${replayAccountId}) AS fills,
              (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${replayAccountId}) AS transactions`
            const candidate =
              failure === 'mismatched-child'
                ? {
                    ...accepted,
                    legs: (accepted.legs ?? []).map((leg) => ({ ...leg, parentBrokerOrderId: 'foreign-parent' })),
                  }
                : accepted
            expect(
              yield* mutations
                .submitAccepted(seeded.intentId, seeded.requestHash, candidate, acceptedEvidence())
                .pipe(Effect.result),
            ).toMatchObject({ _tag: 'Failure' })
            expect((yield* mutations.latest(seeded.intentId, MutationOperation.Submit))?.eventType).toBe(
              MutationEventType.SubmitStarted,
            )
            expect(yield* sql`SELECT state FROM intents WHERE intent_id=${seeded.intentId}`).toEqual([
              { state: 'IO_STARTED' },
            ])
            expect(
              yield* sql`SELECT
                (SELECT count(*)::int FROM orders WHERE account_id=${replayAccountId}) AS orders,
                (SELECT count(*)::int FROM fills WHERE account_id=${replayAccountId}) AS fills,
                (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${replayAccountId}) AS transactions`,
            ).toEqual(before)
            expect(
              yield* sql`SELECT broker_order_id FROM orders WHERE account_id=${replayAccountId}
              AND broker_order_id IN (${parentId},${takeProfitChildId})`,
            ).toEqual([])
          }),
        ),
      ),
  )

  test('lookup recovery after a runtime restart retains the exact accepted group once without manufacturing fills', async () => {
    const seeded = await postgres.runtime.runPromise(atObservation(seedStartedProtectionIntent))
    await postgres.restartRuntime()
    await postgres.runtime.runPromise(
      atObservation(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const mutations = yield* MutationStore
          const originalClock = '2026-12-07T14:50:09.362Z'
          // Recovery marks an interrupted submit unknown before looking up its broker outcome.
          const interrupted = yield* mutations.submitUnknown(
            seeded.intentId,
            seeded.requestHash,
            '2026-12-07T14:50:09.361Z',
          )
          expect(interrupted.eventType).toBe(MutationEventType.SubmitUnknown)
          const order = acceptedOrder(seeded, originalClock)
          const evidence = acceptedEvidence('2026-12-07T14:50:09.363Z')
          const before = yield* sql`SELECT
            (SELECT count(*)::int FROM fills WHERE account_id=${replayAccountId}) AS fills,
            (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${replayAccountId}) AS transactions`
          const found = yield* mutations.recoveryFound(
            seeded.intentId,
            MutationOperation.Submit,
            seeded.requestHash,
            parentId,
            evidence,
            undefined,
            order,
          )
          expect(found.eventType).toBe(MutationEventType.RecoveryFound)
          expect(
            yield* mutations.recoveryFound(
              seeded.intentId,
              MutationOperation.Submit,
              seeded.requestHash,
              parentId,
              evidence,
              undefined,
              order,
            ),
          ).toEqual(found)
          expect(
            yield* sql`SELECT broker_order_id FROM orders WHERE account_id=${replayAccountId} ORDER BY broker_order_id`,
          ).toEqual([
            { broker_order_id: parentId },
            { broker_order_id: childId },
            { broker_order_id: takeProfitChildId },
          ])
          expect(yield* sql`SELECT state FROM intents WHERE intent_id=${seeded.intentId}`).toEqual([
            { state: 'ACKNOWLEDGED' },
          ])
          expect(
            yield* sql`SELECT
              (SELECT count(*)::int FROM fills WHERE account_id=${replayAccountId}) AS fills,
              (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${replayAccountId}) AS transactions`,
          ).toEqual(before)
        }),
      ),
    )
  })

  test.each(['parent', 'child'] as const)(
    'keeps the acknowledgement durable when the %s has no provider version',
    async (missing) =>
      postgres.runtime.runPromise(
        atObservation(
          Effect.gen(function* () {
            const seeded = yield* seedStartedProtectionIntent
            const sql = yield* PgClient.PgClient
            const mutations = yield* MutationStore
            const complete = acceptedOrder(seeded)
            const withoutVersion = ({ updatedAt: _updatedAt, ...order }: BrokerOrder): BrokerOrder => order
            const order =
              missing === 'parent'
                ? withoutVersion(complete)
                : { ...complete, legs: (complete.legs ?? []).map(withoutVersion) }
            const accepted = yield* mutations.submitAccepted(
              seeded.intentId,
              seeded.requestHash,
              order,
              acceptedEvidence(),
            )
            expect(accepted.eventType).toBe(MutationEventType.SubmitAccepted)
            expect(yield* sql`SELECT state FROM intents WHERE intent_id=${seeded.intentId}`).toEqual([
              { state: 'ACKNOWLEDGED' },
            ])
            expect(yield* sql`SELECT broker_order_id FROM orders WHERE account_id=${replayAccountId}`).toEqual([])
          }),
        ),
      ),
  )

  test('a child discovered after the latest capture claim proves identity without advancing the financial boundary', async () =>
    postgres.runtime.runPromise(
      atObservation(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const binding = yield* seedProtectionIntent
          const store = makeBrokerObservationStore(sql, replayAccountId, revision, 60000, valkeyFixture().cache)
          yield* store.activate(0)
          const boundary: BrokerNotification = {
            _tag: 'SessionReady',
            schemaVersion: 'bayn.broker-notification.v1',
            eventId: '3'.repeat(64),
            receivedAt: '2026-11-01T00:00:00.000Z',
            session: {
              identityHash: '1'.repeat(64),
              accountId: replayAccountId,
              environment: BrokerEnvironment.Sandbox,
              credentialHash: '2'.repeat(64),
              sessionId: 'child-binding-session',
              sourceRevision: revision,
              verifiedAt: '2026-11-01T00:00:00.000Z',
              authenticatedAt: '2026-11-01T00:00:00.000Z',
              subscribedAt: '2026-11-01T00:00:00.000Z',
            },
          }
          yield* store.recordNotification(boundary)
          const claim = yield* store.begin('child-binding-capture', 0)
          if (claim.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Expected a new capture')
          const ticket = claim.ticket
          const observedAt = utcInstantFromEpochMillis(Date.parse(ticket.startedAt) + 10)
          yield* TestClock.setTime(Date.parse(observedAt))
          expect(
            yield* store.publish(ticket, observedBrokerSnapshotFixture(replayAccountId, ticket.startedAt), 0),
          ).toBeDefined()
          // Canonical ingestion follows publication. A later provider order observation proves immutable identity,
          // while the capture's notification cutoff still precedes it and financial completion remains separate.
          const { intentId, protection } = yield* retainProtectionIdentity(binding, observedAt)
          const [{ notificationFence }] = yield* sql`SELECT notification_fence_at::text AS "notificationFence"
        FROM broker_observations WHERE account_id = ${replayAccountId}`
          expect(Date.parse(String(notificationFence))).toBeLessThan(Date.parse(observedAt))
          expect(yield* store.readProtectionOrder(childId, childClientId)).toMatchObject({
            accountId: replayAccountId,
            brokerOrderId: childId,
            clientOrderId: childClientId,
            intentId,
            parentBrokerOrderId: parentId,
            side: 'SELL',
            stopPriceMicros: protection.stopPriceMicros,
            limitPriceMicros: protection.stopLimitPriceMicros,
            observedAt,
          })
          expect(yield* store.readProtectionOrder(childId, 'unrelated-client')).toBeUndefined()
          expect(yield* store.readProtectionOrder('unrelated-order', childClientId)).toBeUndefined()
          expect(yield* store.isSessionBoundaryCovered(boundary.session.sessionId)).toBe(false)
          expect(yield* store.readSourceProjection(boundary.eventId)).toBeUndefined()
        }),
      ),
    ))

  test('an exact canonical child identity cannot be reused by a foreign-account store', async () =>
    postgres.runtime.runPromise(
      atObservation(
        Effect.gen(function* () {
          yield* seedProtectionIdentity('2026-11-01T00:00:00.000Z')
          const sql = yield* PgClient.PgClient
          const cache = valkeyFixture().cache
          const own = makeBrokerObservationStore(sql, replayAccountId, revision, 60000, cache)
          const foreign = makeBrokerObservationStore(sql, 'foreign-account', revision, 60000, cache)
          expect(yield* own.readProtectionOrder(childId, childClientId)).toBeDefined()
          expect(yield* foreign.readProtectionOrder(childId, childClientId)).toBeUndefined()
        }),
      ),
    ))

  test.each<ProtectionIdentityConflict>([
    'parent intent',
    'parent client',
    'nested parent',
    'parent symbol',
    'parent side',
    'parent quantity',
    'parent limit',
    'child intent',
    'child side',
    'child stop',
    'child limit',
    'child quantity',
    'child symbol',
    'child duration',
  ])('a conflicting %s cannot supply a protective child binding', async (conflict) =>
    postgres.runtime.runPromise(
      atObservation(
        Effect.gen(function* () {
          yield* seedProtectionIdentity('2026-11-01T00:00:00.000Z', conflict)
          const sql = yield* PgClient.PgClient
          const store = makeBrokerObservationStore(sql, replayAccountId, revision, 60000, valkeyFixture().cache)
          expect(yield* store.readProtectionOrder(childId, childClientId)).toBeUndefined()
        }),
      ),
    ),
  )

  test.each(['ack-first', 'held-first'] as const)('projects protected fills (%s)', async (ackTiming) =>
    postgres.runtime.runPromise(
      atObservation(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const seeded = yield* seedStartedProtectionIntent
            const cache = valkeyFixture().cache
            const store = makeBrokerObservationStore(sql, replayAccountId, revision, 60_000, cache)
            yield* store.activate(0)

            const identity = Result.getOrThrow(
              makeBrokerIdentity({
                schemaVersion: 'bayn.broker-identity.v2',
                provider: BrokerProvider.Alpaca,
                environment: BrokerEnvironment.Sandbox,
                accountId: replayAccountId,
              }),
            )
            const sessionId = 'held-before-parent-session'
            const baseMs = Date.parse('2026-12-07T14:50:08.000Z')
            yield* TestClock.setTime(baseMs)
            const atMs = (offsetMs: number) => utcInstantFromEpochMillis(baseMs + offsetMs)
            const session = {
              identityHash: identity.identityHash,
              accountId: replayAccountId,
              environment: BrokerEnvironment.Sandbox as const,
              credentialHash: '2'.repeat(64),
              sessionId,
              sourceRevision: revision,
              verifiedAt: atMs(0),
              authenticatedAt: atMs(1),
              subscribedAt: atMs(2),
            }
            const boundary: BrokerNotification = {
              _tag: 'SessionReady',
              schemaVersion: 'bayn.broker-notification.v1',
              eventId: sha256(`${identity.identityHash}\n${sessionId}\nready`),
              receivedAt: atMs(5),
              session,
            }
            yield* store.recordNotification(boundary)
            const initialClaim = yield* store.begin('initial-session-boundary', 0)
            if (initialClaim.status !== BrokerObservationClaimStatus.Reserved)
              throw new Error('Expected initial capture claim')
            const initialObservedMs = Date.parse(initialClaim.ticket.startedAt) + 10
            yield* TestClock.setTime(initialObservedMs)
            expect(
              yield* store.publish(
                initialClaim.ticket,
                observedBrokerSnapshotFixture(replayAccountId, initialClaim.ticket.startedAt),
                0,
              ),
            ).toBeDefined()
            yield* (yield* store.readForReconciliation).complete
            expect(yield* store.isSessionBoundaryCovered(sessionId)).toBe(true)

            const { runtime } = yield* acquireBrokerObservationRuntime({
              config: {
                operationTimeoutMs: brokerRuntimeOperationTimeoutMs,
                alpaca: {
                  expectedAccountId: replayAccountId,
                  environment: BrokerEnvironment.Sandbox,
                  baseUrl: 'https://paper-api.alpaca.markets',
                  key: Redacted.make('test-key'),
                  secret: Redacted.make('test-secret'),
                  identity,
                  retryAttempts: 0,
                  timeoutMs: 250,
                },
                postgres: { url: Redacted.make(postgres.url), tls: false, caPath: '/unused' },
                build: { sourceRevision: revision },
              },
            } as unknown as ApplicationPlan).pipe(Effect.provide(Layer.succeed(ValkeyCache, cache)))

            const projector = makeBaynBrokerSourceProjector(
              {
                controllerKey: identity.identityHash,
                sourceRevision: revision,
                maxAgeMs: 60_000,
                freshnessLeadMs: 30_000,
                operationTimeoutMs: brokerRuntimeOperationTimeoutMs,
              },
              runtime,
            )
            const projectHandler = (
              projector as unknown as {
                object: { project: (ctx: ObjectContext, input: unknown) => Promise<unknown> }
              }
            ).object.project

            const qty = formatScaledDecimal(seeded.intent.quantity_atoms, 9)
            const entryLimit = formatScaledDecimal(seeded.intent.limit_price_micros, 6)
            const profitLimit = formatScaledDecimal(seeded.intent.protection.profitLimitPriceMicros, 6)
            const stopPrice = formatScaledDecimal(seeded.intent.protection.stopPriceMicros, 6)
            const stopLimit = formatScaledDecimal(seeded.intent.protection.stopLimitPriceMicros, 6)
            expect(bracketGroupId).not.toBe(parentId)

            const baseOrder = {
              created_at: atMs(360),
              submitted_at: atMs(362),
              filled_at: null,
              expired_at: null,
              canceled_at: null,
              failed_at: null,
              replaced_at: null,
              replaced_by: null,
              replaces: null,
              asset_id: assetId,
              symbol: 'AAPL',
              asset_class: 'us_equity',
              notional: null,
              qty,
              filled_qty: '0',
              filled_avg_price: null,
              order_class: 'bracket',
              time_in_force: 'day',
              extended_hours: false,
              legs: null,
              trail_percent: null,
              trail_price: null,
              hwm: null,
              group_id: bracketGroupId,
            }
            const makeTradeNotification = (
              receivedOffsetMs: number,
              data: Record<string, unknown>,
            ): BrokerNotification => {
              const frameJson = JSON.stringify({ stream: 'trade_updates', data })
              return {
                _tag: 'TradeUpdate',
                schemaVersion: 'bayn.broker-notification.v1',
                eventId: sha256(`${identity.identityHash}\n${frameJson}`),
                session,
                receivedAt: atMs(receivedOffsetMs),
                frameJson,
              }
            }

            const testClock = yield* TestClock.testClockWith(Effect.succeed)
            const runWithContext = Effect.runPromiseWith(yield* Effect.context<never>())
            const runProject = (event: BrokerNotification) =>
              Effect.gen(function* () {
                const sleeps: number[] = []
                const deliveries: { service: string; method: string; parameter: unknown }[] = []
                let restateNow = Date.parse(event.receivedAt)
                yield* testClock.setTime(restateNow)
                const controller = new AbortController()
                const ctx = {
                  key: identity.identityHash,
                  request: () => ({
                    id: `req-${event.eventId.slice(0, 8)}`,
                    attemptCompletedSignal: controller.signal,
                  }),
                  date: { now: async () => restateNow },
                  sleep: async (duration: { milliseconds: number }) => {
                    sleeps.push(duration.milliseconds)
                    restateNow += duration.milliseconds
                    await runWithContext(testClock.setTime(restateNow))
                  },
                  run: async <A>(_name: string, fn: () => Promise<A>, _options?: RunOptions<A>) => fn(),
                  genericSend: (send: { service: string; method: string; parameter: unknown }) => {
                    deliveries.push({ service: send.service, method: send.method, parameter: send.parameter })
                  },
                } as unknown as ObjectContext
                const receipt = yield* Effect.promise(() => projectHandler(ctx, { eventId: event.eventId }))
                return { receipt, sleeps, deliveries }
              })

            // 1. Take-profit child held (zero-fill) arrives BEFORE parent pending_new
            const tpHeld = makeTradeNotification(367, {
              event: 'held',
              timestamp: atMs(367),
              order: {
                ...baseOrder,
                id: takeProfitChildId,
                client_order_id: takeProfitClientId,
                updated_at: '2026-12-07T14:50:08.367000111Z',
                side: 'sell',
                type: 'limit',
                order_type: 'limit',
                limit_price: profitLimit,
                stop_price: null,
                status: 'held',
                group_role: 'take_profit',
              },
            })
            // 2. Stop-loss child held (zero-fill)
            const stopHeld = makeTradeNotification(466, {
              event: 'held',
              timestamp: atMs(466),
              order: {
                ...baseOrder,
                id: childId,
                client_order_id: childClientId,
                updated_at: '2026-12-07T14:50:08.466000222Z',
                side: 'sell',
                type: 'stop_limit',
                order_type: 'stop_limit',
                limit_price: stopLimit,
                stop_price: stopPrice,
                status: 'held',
                group_role: 'stop_loss',
              },
            })
            // 3. Parent pending_new
            const parentPending = makeTradeNotification(552, {
              event: 'pending_new',
              timestamp: atMs(552),
              order: {
                ...baseOrder,
                id: parentId,
                client_order_id: seeded.intent.client_order_id,
                updated_at: '2026-12-07T14:50:08.552000333Z',
                side: 'buy',
                type: 'limit',
                order_type: 'limit',
                limit_price: entryLimit,
                stop_price: null,
                status: 'pending_new',
                group_role: 'entry',
              },
            })
            // 4. Parent new
            const parentNew = makeTradeNotification(652, {
              event: 'new',
              timestamp: atMs(652),
              order: {
                ...baseOrder,
                id: parentId,
                client_order_id: seeded.intent.client_order_id,
                updated_at: '2026-12-07T14:50:08.652000444Z',
                side: 'buy',
                type: 'limit',
                order_type: 'limit',
                limit_price: entryLimit,
                stop_price: null,
                status: 'new',
                group_role: 'entry',
              },
            })
            // 5. Parent entry fill
            const parentFill = makeTradeNotification(2_971, {
              event: 'fill',
              timestamp: atMs(2_810),
              execution_id: entryExecutionId,
              price: entryLimit,
              qty,
              order: {
                ...baseOrder,
                id: parentId,
                client_order_id: seeded.intent.client_order_id,
                updated_at: '2026-12-07T14:50:10.810476555Z',
                filled_at: '2026-12-07T14:50:10.810476555Z',
                filled_qty: qty,
                filled_avg_price: entryLimit,
                side: 'buy',
                type: 'limit',
                order_type: 'limit',
                limit_price: entryLimit,
                stop_price: null,
                status: 'filled',
                group_role: 'entry',
              },
            })
            // 6a. Take-profit child accepted (zero-fill, still no canonical child order)
            const tpAccepted = makeTradeNotification(2_975, {
              event: 'accepted',
              timestamp: atMs(2_975),
              order: {
                ...baseOrder,
                id: takeProfitChildId,
                client_order_id: takeProfitClientId,
                updated_at: '2026-12-07T14:50:10.975000666Z',
                side: 'sell',
                type: 'limit',
                order_type: 'limit',
                limit_price: profitLimit,
                stop_price: null,
                status: 'accepted',
                group_role: 'take_profit',
              },
            })

            for (const event of [tpHeld, stopHeld, parentPending, parentNew, parentFill, tpAccepted])
              yield* store.recordNotification(event)

            const mutations = yield* MutationStore
            const order = acceptedOrder(seeded)
            const evidence = acceptedEvidence('2026-12-07T14:50:08.363Z')
            const accountCounts = yield* sql`SELECT
              (SELECT count(*)::int FROM fills WHERE account_id=${replayAccountId}) AS fills,
              (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${replayAccountId}) AS transactions`
            if (ackTiming === 'ack-first')
              yield* mutations.submitAccepted(seeded.intentId, seeded.requestHash, order, evidence)
            const tpHeldResult = yield* runProject(tpHeld)
            expect(tpHeldResult.sleeps).toEqual([])
            if (ackTiming === 'held-first') {
              expect(tpHeldResult.receipt).toEqual({
                _tag: 'ReconcileRequired',
                eventId: tpHeld.eventId,
                observedAt: tpHeld.receivedAt,
                reason: BrokerStreamReconciliationReason.ProtectionBindingPending,
              })
              expect(tpHeldResult.deliveries.map((d) => d.method)).toEqual(['reconcile'])
              yield* mutations.submitAccepted(seeded.intentId, seeded.requestHash, order, evidence)
            } else expect(tpHeldResult.receipt).toMatchObject({ _tag: 'Projected', eventId: tpHeld.eventId })
            expect(
              yield* sql`SELECT
                (SELECT count(*)::int FROM fills WHERE account_id=${replayAccountId}) AS fills,
                (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${replayAccountId}) AS transactions`,
            ).toEqual(accountCounts)
            expect(yield* store.hasSessionProjectionGap(sessionId)).toBe(false)

            const stopHeldResult = yield* runProject(stopHeld)
            expect(stopHeldResult.sleeps).toEqual([])
            expect(stopHeldResult.receipt).toMatchObject({
              _tag: 'Projected',
              eventId: stopHeld.eventId,
            })
            expect(yield* store.hasSessionProjectionGap(sessionId)).toBe(false)

            const parentPendingResult = yield* runProject(parentPending)
            expect(parentPendingResult.receipt).toMatchObject({ _tag: 'Projected', eventId: parentPending.eventId })
            const parentNewResult = yield* runProject(parentNew)
            expect(parentNewResult.receipt).toMatchObject({ _tag: 'Projected', eventId: parentNew.eventId })
            const parentFillResult = yield* runProject(parentFill)
            expect(parentFillResult.receipt).toMatchObject({
              _tag: 'Projected',
              eventId: parentFill.eventId,
              fillEventId: expect.any(String),
            })

            // The stream fill owns fill evidence; the accepted response only supplied exact nested order identity.
            const projectedFills = yield* sql<{
              broker_order_id: string
              intent_id: string
              quantity_atoms: string
            }>`SELECT broker_order_id, intent_id, quantity_atoms::text FROM fills WHERE account_id = ${replayAccountId}`
            expect(projectedFills).toContainEqual({
              broker_order_id: parentId,
              intent_id: seeded.intentId,
              quantity_atoms: seeded.intent.quantity_atoms,
            })
            expect(yield* store.readProtectionOrder(takeProfitChildId, takeProfitClientId)).toMatchObject({
              intentId: seeded.intentId,
              parentBrokerOrderId: parentId,
            })

            const tpAcceptedResult = yield* runProject(tpAccepted)
            expect(tpAcceptedResult.sleeps).toEqual([])
            expect(tpAcceptedResult.receipt).toMatchObject({
              _tag: 'Projected',
              eventId: tpAccepted.eventId,
            })
            expect(yield* store.hasSessionProjectionGap(sessionId)).toBe(false)

            // The incident's active child arrived three seconds after submit, but its first full canonical
            // reconciliation arrived at 14:55:57.048. No synthetic capture or child identity is installed here.
            const tpNewAfterCanonical = makeTradeNotification(3_100, {
              event: 'new',
              timestamp: atMs(3_100),
              order: {
                ...baseOrder,
                id: takeProfitChildId,
                client_order_id: takeProfitClientId,
                updated_at: '2026-12-07T14:50:11.100000777Z',
                side: 'sell',
                type: 'limit',
                order_type: 'limit',
                limit_price: profitLimit,
                stop_price: null,
                status: 'new',
                group_role: 'take_profit',
              },
            })
            yield* store.recordNotification(tpNewAfterCanonical)
            const tpNewResult = yield* runProject(tpNewAfterCanonical)
            expect(tpNewResult.receipt).toMatchObject({ _tag: 'Projected', eventId: tpNewAfterCanonical.eventId })
            expect(yield* store.isNotificationCovered(tpNewAfterCanonical.eventId)).toBe(false)
            expect(yield* store.hasSessionProjectionGap(sessionId)).toBe(false)
            yield* TestClock.setTime(baseMs + 348_048)
            expect(yield* store.isNotificationCovered(tpNewAfterCanonical.eventId)).toBe(false)
            expect(yield* store.hasSessionProjectionGap(sessionId)).toBe(false)
            const canonicalChildRows = yield* sql<{
              broker_order_id: string
              parent_broker_order_id: string | null
              intent_id: string | null
              status: string
            }>`SELECT broker_order_id, parent_broker_order_id, intent_id, status FROM orders
              WHERE account_id = ${replayAccountId} AND broker_order_id = ${takeProfitChildId}
              ORDER BY broker_updated_at COLLATE "C" DESC LIMIT 1`
            expect(canonicalChildRows).toEqual([
              {
                broker_order_id: takeProfitChildId,
                parent_broker_order_id: parentId,
                intent_id: seeded.intentId,
                status: 'NEW',
              },
            ])

            // Replays retain exact first immutable receipts
            expect((yield* runProject(tpHeld)).receipt).toEqual(tpHeldResult.receipt)
            expect((yield* runProject(tpAccepted)).receipt).toEqual(tpAcceptedResult.receipt)
          }),
        ),
      ),
    ),
  )

  test.each([
    {
      name: 'fill-bearing held child',
      event: 'held',
      expectedReason: BrokerStreamReconciliationReason.InvalidOrder,
      orderOverrides: (qty: string, profitLimit: string): Record<string, unknown> => ({
        filled_qty: qty,
        filled_avg_price: profitLimit,
        filled_at: '2026-12-07T14:50:08.500Z',
      }),
      dataOverrides: (): Record<string, unknown> => ({}),
    },
    {
      name: 'unsupported event',
      event: 'future_event',
      expectedReason: BrokerStreamReconciliationReason.UnsupportedEvent,
      orderOverrides: (): Record<string, unknown> => ({}),
      dataOverrides: (): Record<string, unknown> => ({}),
    },
    {
      name: 'foreign held child with mismatched price',
      event: 'held',
      expectedReason: BrokerStreamReconciliationReason.MissingIntent,
      orderOverrides: (): Record<string, unknown> => ({
        id: '99999999-9999-4999-8999-999999999999',
        client_order_id: 'foreign-child',
        limit_price: '1',
      }),
      dataOverrides: (): Record<string, unknown> => ({}),
    },
    {
      name: 'unbound live child new before canonical parent proof',
      event: 'new',
      expectedReason: BrokerStreamReconciliationReason.MissingIntent,
      orderOverrides: (): Record<string, unknown> => ({ status: 'new' }),
      dataOverrides: (): Record<string, unknown> => ({}),
    },
    {
      name: 'unbound nonzero child fill before canonical parent proof',
      event: 'fill',
      expectedReason: BrokerStreamReconciliationReason.MissingIntent,
      orderOverrides: (qty: string, profitLimit: string): Record<string, unknown> => ({
        status: 'filled',
        filled_qty: qty,
        filled_avg_price: profitLimit,
        filled_at: '2026-12-07T14:50:09.000Z',
      }),
      dataOverrides: (qty: string, profitLimit: string): Record<string, unknown> => ({
        execution_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        price: profitLimit,
        qty,
      }),
    },
  ])(
    'keeps session permanently fenced for $name even after canonical coverage',
    async ({ event, expectedReason, orderOverrides, dataOverrides }) =>
      postgres.runtime.runPromise(
        atObservation(
          Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const seeded = yield* seedProtectionIntent
              const cache = valkeyFixture().cache
              const store = makeBrokerObservationStore(sql, replayAccountId, revision, 60_000, cache)
              yield* store.activate(0)

              const identity = Result.getOrThrow(
                makeBrokerIdentity({
                  schemaVersion: 'bayn.broker-identity.v2',
                  provider: BrokerProvider.Alpaca,
                  environment: BrokerEnvironment.Sandbox,
                  accountId: replayAccountId,
                }),
              )
              const sessionId = `adversarial-${event}-${expectedReason.toLowerCase()}`
              const baseMs = Date.parse('2026-12-07T14:50:08.000Z')
              yield* TestClock.setTime(baseMs)
              const atMs = (offsetMs: number) => utcInstantFromEpochMillis(baseMs + offsetMs)
              const session = {
                identityHash: identity.identityHash,
                accountId: replayAccountId,
                environment: BrokerEnvironment.Sandbox as const,
                credentialHash: '2'.repeat(64),
                sessionId,
                sourceRevision: revision,
                verifiedAt: atMs(0),
                authenticatedAt: atMs(1),
                subscribedAt: atMs(2),
              }
              yield* store.recordNotification({
                _tag: 'SessionReady',
                schemaVersion: 'bayn.broker-notification.v1',
                eventId: sha256(`${identity.identityHash}\n${sessionId}\nready`),
                receivedAt: atMs(5),
                session,
              })
              const initialClaim = yield* store.begin(`initial-${sessionId}`, 0)
              if (initialClaim.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Expected claim')
              yield* TestClock.setTime(Date.parse(initialClaim.ticket.startedAt) + 10)
              expect(
                yield* store.publish(
                  initialClaim.ticket,
                  observedBrokerSnapshotFixture(replayAccountId, initialClaim.ticket.startedAt),
                  0,
                ),
              ).toBeDefined()
              yield* (yield* store.readForReconciliation).complete

              const { runtime } = yield* acquireBrokerObservationRuntime({
                config: {
                  operationTimeoutMs: brokerRuntimeOperationTimeoutMs,
                  alpaca: {
                    expectedAccountId: replayAccountId,
                    environment: BrokerEnvironment.Sandbox,
                    baseUrl: 'https://paper-api.alpaca.markets',
                    key: Redacted.make('test-key'),
                    secret: Redacted.make('test-secret'),
                    identity,
                    retryAttempts: 0,
                    timeoutMs: 250,
                  },
                  postgres: { url: Redacted.make(postgres.url), tls: false, caPath: '/unused' },
                  build: { sourceRevision: revision },
                },
              } as unknown as ApplicationPlan).pipe(Effect.provide(Layer.succeed(ValkeyCache, cache)))

              const qty = formatScaledDecimal(seeded.intent.quantity_atoms, 9)
              const profitLimit = formatScaledDecimal(seeded.intent.protection.profitLimitPriceMicros, 6)
              const frameJson = JSON.stringify({
                stream: 'trade_updates',
                data: {
                  event,
                  timestamp: atMs(400),
                  ...dataOverrides(qty, profitLimit),
                  order: {
                    id: takeProfitChildId,
                    client_order_id: takeProfitClientId,
                    created_at: atMs(360),
                    updated_at: '2026-12-07T14:50:08.400000000Z',
                    submitted_at: atMs(362),
                    filled_at: null,
                    expired_at: null,
                    canceled_at: null,
                    failed_at: null,
                    replaced_at: null,
                    replaced_by: null,
                    replaces: null,
                    asset_id: assetId,
                    symbol: 'AAPL',
                    asset_class: 'us_equity',
                    notional: null,
                    qty,
                    filled_qty: '0',
                    filled_avg_price: null,
                    order_class: 'bracket',
                    order_type: 'limit',
                    type: 'limit',
                    side: 'sell',
                    time_in_force: 'day',
                    limit_price: profitLimit,
                    stop_price: null,
                    status: 'held',
                    extended_hours: false,
                    legs: null,
                    trail_percent: null,
                    trail_price: null,
                    hwm: null,
                    group_id: bracketGroupId,
                    group_role: 'take_profit',
                    ...orderOverrides(qty, profitLimit),
                  },
                },
              })
              const adversarial: BrokerNotification = {
                _tag: 'TradeUpdate',
                schemaVersion: 'bayn.broker-notification.v1',
                eventId: sha256(`${identity.identityHash}\n${frameJson}`),
                session,
                receivedAt: atMs(400),
                frameJson,
              }
              yield* store.recordNotification(adversarial)
              const controller = new AbortController()
              const receipt = yield* Effect.promise(() => runtime.project(controller.signal, adversarial.eventId))
              expect(receipt).toEqual({
                _tag: 'ReconcileRequired',
                eventId: adversarial.eventId,
                observedAt: adversarial.receivedAt,
                reason: expectedReason,
              })
              expect(yield* store.hasSessionProjectionGap(sessionId)).toBe(true)
              expect(
                yield* sql`SELECT event_id FROM fills WHERE account_id = ${replayAccountId} AND broker_order_id = ${takeProfitChildId}`,
              ).toEqual([])

              // Subsequent valid parent update in the same session receives UNRESOLVED_GAP
              const followupFrame = JSON.stringify({
                stream: 'trade_updates',
                data: {
                  event: 'new',
                  timestamp: atMs(500),
                  order: {
                    id: parentId,
                    client_order_id: seeded.intent.client_order_id,
                    created_at: atMs(360),
                    updated_at: '2026-12-07T14:50:08.500000000Z',
                    submitted_at: atMs(362),
                    filled_at: null,
                    expired_at: null,
                    canceled_at: null,
                    failed_at: null,
                    replaced_at: null,
                    replaced_by: null,
                    replaces: null,
                    asset_id: assetId,
                    symbol: 'AAPL',
                    asset_class: 'us_equity',
                    notional: null,
                    qty,
                    filled_qty: '0',
                    filled_avg_price: null,
                    order_class: 'bracket',
                    order_type: 'limit',
                    type: 'limit',
                    side: 'buy',
                    time_in_force: 'day',
                    limit_price: formatScaledDecimal(seeded.intent.limit_price_micros, 6),
                    stop_price: null,
                    status: 'new',
                    extended_hours: false,
                    legs: null,
                    trail_percent: null,
                    trail_price: null,
                    hwm: null,
                    group_id: bracketGroupId,
                    group_role: 'entry',
                  },
                },
              })
              const followup: BrokerNotification = {
                _tag: 'TradeUpdate',
                schemaVersion: 'bayn.broker-notification.v1',
                eventId: sha256(`${identity.identityHash}\n${followupFrame}`),
                session,
                receivedAt: atMs(500),
                frameJson: followupFrame,
              }
              yield* store.recordNotification(followup)
              expect(yield* Effect.promise(() => runtime.project(controller.signal, followup.eventId))).toEqual({
                _tag: 'ReconcileRequired',
                eventId: followup.eventId,
                observedAt: followup.receivedAt,
                reason: BrokerStreamReconciliationReason.UnresolvedGap,
              })

              // Even after canonical snapshot publication, canonical child/parent orders, and financial
              // reconciliation completion, the poisoned session remains permanently fenced; only a fresh
              // broker session or source revision opens a clean boundary.
              const recoveryClaim = yield* store.begin(`recover-${sessionId}`, 0)
              if (recoveryClaim.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Expected recovery')
              yield* TestClock.setTime(Date.parse(recoveryClaim.ticket.startedAt) + 10)
              expect(
                yield* store.publish(
                  recoveryClaim.ticket,
                  observedBrokerSnapshotFixture(replayAccountId, recoveryClaim.ticket.startedAt),
                  0,
                ),
              ).toBeDefined()
              const reconciliation = yield* store.readForReconciliation
              yield* retainProtectionIdentity(seeded, '2026-12-07T14:55:57.048000000Z')
              yield* reconciliation.complete
              expect(yield* store.hasSessionProjectionGap(sessionId)).toBe(true)
              expect(yield* store.hasSessionProjectionGap('replacement-session')).toBe(false)
            }),
          ),
        ),
      ),
  )

  test(
    'proves 125ms connectTimeout fails under delayed PG handshake while 5000ms succeeds across TestClock jumps',
    async () => {
    const setup = await postgres.runtime.runPromise(
      atObservation(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const seeded = yield* seedProtectionIntent
          const cache = valkeyFixture().cache
          const store = makeBrokerObservationStore(sql, replayAccountId, revision, 60_000, cache)
          yield* store.activate(0)
          const identity = Result.getOrThrow(
            makeBrokerIdentity({
              schemaVersion: 'bayn.broker-identity.v2',
              provider: BrokerProvider.Alpaca,
              environment: BrokerEnvironment.Sandbox,
              accountId: replayAccountId,
            }),
          )
          const sessionId = 'delayed-handshake-regression-session'
          const baseMs = Date.parse('2026-12-07T14:50:08.000Z')
          const atMs = (offsetMs: number) => utcInstantFromEpochMillis(baseMs + offsetMs)
          const session = {
            identityHash: identity.identityHash,
            accountId: replayAccountId,
            environment: BrokerEnvironment.Sandbox as const,
            credentialHash: '2'.repeat(64),
            sessionId,
            sourceRevision: revision,
            verifiedAt: atMs(0),
            authenticatedAt: atMs(1),
            subscribedAt: atMs(2),
          }
          yield* store.recordNotification({
            _tag: 'SessionReady',
            schemaVersion: 'bayn.broker-notification.v1',
            eventId: sha256(`${identity.identityHash}\n${sessionId}\nready`),
            receivedAt: atMs(5),
            session,
          })
          const initialClaim = yield* store.begin(`initial-${sessionId}`, 0)
          if (initialClaim.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Expected claim')
          yield* TestClock.setTime(Date.parse(initialClaim.ticket.startedAt) + 10)
          expect(
            yield* store.publish(
              initialClaim.ticket,
              observedBrokerSnapshotFixture(replayAccountId, initialClaim.ticket.startedAt),
              0,
            ),
          ).toBeDefined()
          yield* (yield* store.readForReconciliation).complete

          const qty = formatScaledDecimal(seeded.intent.quantity_atoms, 9)
          const profitLimit = formatScaledDecimal(seeded.intent.protection.profitLimitPriceMicros, 6)
          const frameJson = JSON.stringify({
            stream: 'trade_updates',
            data: {
              event: 'new',
              timestamp: atMs(400),
              order: {
                id: takeProfitChildId,
                client_order_id: takeProfitClientId,
                created_at: atMs(360),
                updated_at: '2026-12-07T14:50:08.400000000Z',
                submitted_at: atMs(362),
                filled_at: null,
                expired_at: null,
                canceled_at: null,
                failed_at: null,
                replaced_at: null,
                replaced_by: null,
                replaces: null,
                asset_id: assetId,
                symbol: 'AAPL',
                asset_class: 'us_equity',
                notional: null,
                qty,
                filled_qty: '0',
                filled_avg_price: null,
                order_class: 'bracket',
                order_type: 'limit',
                type: 'limit',
                side: 'sell',
                time_in_force: 'day',
                limit_price: profitLimit,
                stop_price: null,
                status: 'new',
                extended_hours: false,
                legs: null,
                trail_percent: null,
                trail_price: null,
                hwm: null,
                group_id: bracketGroupId,
                group_role: 'take_profit',
              },
            },
          })
          const adversarial: BrokerNotification = {
            _tag: 'TradeUpdate',
            schemaVersion: 'bayn.broker-notification.v1',
            eventId: sha256(`${identity.identityHash}\n${frameJson}`),
            session,
            receivedAt: atMs(400),
            frameJson,
          }
          yield* store.recordNotification(adversarial)
          return { cache, identity, adversarial, startedAtMs: Date.parse(initialClaim.ticket.startedAt) + 10 }
        }),
      ),
    )

    const makePlan = (url: string, operationTimeoutMs: number) =>
      ({
        config: {
          operationTimeoutMs,
          alpaca: {
            expectedAccountId: replayAccountId,
            environment: BrokerEnvironment.Sandbox,
            baseUrl: 'https://paper-api.alpaca.markets',
            key: Redacted.make('test-key'),
            secret: Redacted.make('test-secret'),
            identity: setup.identity,
            retryAttempts: 0,
            timeoutMs: 250,
          },
          postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
          build: { sourceRevision: revision },
        },
      }) as unknown as ApplicationPlan

    // 1. Reproduce the CI failure deterministically with operationTimeoutMs: 250 (125ms PG connectTimeout).
    const timeoutProxy = await openGatedPostgresProxy(postgres.url)
    try {
      const backlogWarnings: string[] = []
      const backlogFailed = Promise.withResolvers<void>()
      const captureLogger = Logger.make(({ message, cause }) => {
        const text = Array.isArray(message) ? message.map(String).join(' ') : String(message)
        const rendered = `${text} | ${String(cause)}`
        if (rendered.includes('Broker source projection backlog observation failed')) {
          backlogWarnings.push(rendered)
          if (rendered.includes('PgConnection: Connection timed out')) backlogFailed.resolve()
        }
      })
      const failure = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* TestClock.setTime(setup.startedAtMs)
            const { runtime } = yield* acquireBrokerObservationRuntime(makePlan(timeoutProxy.url, 250)).pipe(
              Effect.provide(Layer.succeed(ValkeyCache, setup.cache)),
            )
            const controller = new AbortController()
            const projectResult = yield* Effect.tryPromise(() =>
              runtime.project(controller.signal, setup.adversarial.eventId),
            ).pipe(Effect.result)
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              yield* Effect.promise(() =>
                Promise.race([
                  backlogFailed.promise,
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 2_000)
                  }),
                ]),
              )
            } finally {
              if (timer !== undefined) clearTimeout(timer)
            }
            return projectResult
          }),
        ).pipe(
          Effect.provide(TestClock.layer()),
          Effect.provideService(Logger.CurrentLoggers, new Set([captureLogger])),
        ),
      )
      expect(Result.isFailure(failure)).toBe(true)
      if (Result.isFailure(failure)) {
        expect(failure.failure.cause).toMatchObject({
          _tag: 'DatabaseError',
          failure: 'unavailable',
          persistenceFailure: 'connectivity',
          operation: 'connect',
        })
        expect(String(failure.failure.cause)).toContain('PgConnection: Connection timed out')
      }
      expect(backlogWarnings.some((entry) => entry.includes('PgConnection: Connection timed out'))).toBe(true)
    } finally {
      await timeoutProxy.close()
    }

    // 2. Verify brokerRuntimeOperationTimeoutMs (5_000ms -> 2_500ms connectTimeout) survives both a >125ms
    //    real handshake stall and a +60_000ms virtual TestClock jump without timing out.
    const liveProxy = await openGatedPostgresProxy(postgres.url)
    try {
      const receipt = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* TestClock.setTime(setup.startedAtMs)
            const { runtime } = yield* acquireBrokerObservationRuntime(
              makePlan(liveProxy.url, brokerRuntimeOperationTimeoutMs),
            ).pipe(Effect.provide(Layer.succeed(ValkeyCache, setup.cache)))
            const controller = new AbortController()
            const pending = runtime.project(controller.signal, setup.adversarial.eventId)
            try {
              yield* Effect.promise(() => liveProxy.firstConnection)
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 200)))
              yield* TestClock.adjust(60_000)
            } finally {
              liveProxy.open()
            }
            return yield* Effect.promise(() => pending)
          }),
        ).pipe(Effect.provide(TestClock.layer())),
      )
      expect(receipt).toEqual({
        _tag: 'ReconcileRequired',
        eventId: setup.adversarial.eventId,
        observedAt: setup.adversarial.receivedAt,
        reason: BrokerStreamReconciliationReason.MissingIntent,
      })
    } finally {
      await liveProxy.close()
    }
  })
})
