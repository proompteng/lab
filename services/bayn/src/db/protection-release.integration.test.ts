import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result, Tracer } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment } from '../broker/identity'
import { sourceTimestamp } from '../broker/observations'
import { CycleStore } from '../cycle/store/model'
import { CycleStoreLive } from '../cycle/store/postgres'
import { DecisionConstruction } from '../decision-construction'
import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import { IntentStore } from '../execution/intents/domain'
import { IntentStoreLive } from '../execution/intents/postgres'
import { MutationStoreLive } from '../execution/mutations/program'
import { readProtectionRelease } from '../execution/protection-release'
import { WriterFenceLive } from '../execution/writer-fence'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { evaluateJevPositionManagement } from '../jev/runtime'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { valkeyFixture } from '../testing/valkey-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { makeBrokerObservationStore } from './broker-observations'
import { CandidateObservationStoreLive } from './candidate-observation-postgres'
import { EntryInferenceJournalLive } from './entry-inference-postgres'
import { ExecutionCycleClosureStoreLive } from './execution-cycle-closure-postgres'
import { JevBatchStoreLive } from './jev-batch-postgres'
import { JevEvaluationStoreLive } from './jev-evaluation-postgres'
import { fixture, nativeInput, replayAccountId, seedManagedPosition } from './jev-native-postgres.test-support'
import { JevPositionStoreLive } from './jev-position-postgres'
import { PostgresClientLive } from './postgres-client'
import { postgresMigrations } from './postgres-migrations'
import {
  readProtectionReleaseBasis,
  recordProtectionReleaseProof,
  withCurrentProtectionReleaseProof,
} from './protection-release'

setDefaultTimeout(30_000)

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55439/bayn_protection_release_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const revision = 'a'.repeat(40)
const claimId = 'claim-protection-release-boundary-1'

const makeTraceCapture = (throwOnRecordAnnotation = false) => {
  const spans: Tracer.NativeSpan[] = []
  let recordAnnotationAttempts = 0
  const tracer = Tracer.make({
    span(options) {
      const span = new (class extends Tracer.NativeSpan {
        override attribute(key: string, value: unknown) {
          if (key.startsWith('bayn.protection_release.record.')) {
            recordAnnotationAttempts += 1
            if (throwOnRecordAnnotation) throw new Error('Synthetic diagnostic sink failure')
          }
          super.attribute(key, value)
        }
      })(options)
      spans.push(span)
      return span
    },
  })
  const reset = () => {
    spans.length = 0
    recordAnnotationAttempts = 0
  }
  const writerFenceRecordAttributes = () => {
    const fence = [...spans].reverse().find((span) => span.name === 'bayn.postgres.writer-fence')
    if (fence === undefined) return {}
    return Object.fromEntries(
      [...fence.attributes.entries()].filter(([key]) => key.startsWith('bayn.protection_release.record.')),
    )
  }
  return {
    tracer,
    spans,
    reset,
    writerFenceRecordAttributes,
    recordAnnotationAttempts: () => recordAnnotationAttempts,
  }
}

const makeRuntime = (url: string, tracer: Tracer.Tracer) =>
  ManagedRuntime.make(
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
    ).pipe(
      Layer.provideMerge(WriterFenceLive),
      Layer.provideMerge(JevEvaluationStoreLive),
      Layer.provideMerge(
        PostgresClientLive({
          operationTimeoutMs: 5000,
          postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
        }),
      ),
      Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)),
      Layer.provideMerge(NodeServices.layer),
    ),
  )

const seedReleaseFixture = (options: { readonly pgTimezone?: string; readonly cancelDelayMs?: number } = {}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    if (options.pgTimezone !== undefined) yield* sql.unsafe(`SET TIME ZONE '${options.pgTimezone}'`)
    const { portfolio, managed } = yield* seedManagedPosition({ nativeProtection: 'strategy' })
    const cycle = yield* (yield* CycleStore).read(nativeInput.cycleId)
    if (cycle._tag !== 'Some') throw new Error('Expected active cycle')
    const intentId = portfolio.entryIntentIds[0]!
    const levels = portfolio.exitPolicy.plans['AAPL']!.levels
    const stopBrokerOrderId = 'protective-stop-child'
    const profitBrokerOrderId = 'protective-tp-child'
    const entryOrder = portfolio.brokerState.orders[0]!
    const parentBrokerOrderId = entryOrder.brokerOrderId
    const position = portfolio.brokerState.positions[0]!
    const reconciledAt = portfolio.brokerState.reconciliation.reconciledAt

    const ordersWithChildren = [
      {
        ...entryOrder,
        quantityAtoms: position.quantityAtoms,
        filledQuantityAtoms: position.quantityAtoms,
        status: OrderStatus.Filled,
      },
      {
        ...entryOrder,
        brokerOrderId: profitBrokerOrderId,
        parentBrokerOrderId,
        clientOrderId: 'tp-client',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        quantityAtoms: position.quantityAtoms,
        filledQuantityAtoms: '0',
        limitPriceMicros: levels.profitLimitPriceMicros,
        status: OrderStatus.Pending,
      },
      {
        ...entryOrder,
        brokerOrderId: stopBrokerOrderId,
        parentBrokerOrderId,
        clientOrderId: 'stop-client',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        quantityAtoms: position.quantityAtoms,
        filledQuantityAtoms: '0',
        limitPriceMicros: levels.stopLimitPriceMicros,
        stopPriceMicros: levels.stopPriceMicros,
        status: OrderStatus.New,
      },
    ]
    const nextHash = Result.getOrThrow(reconciledStateHash({ ...portfolio.brokerState, orders: ordersWithChildren }))
    const reconciliationId = 'f'.repeat(64)
    const stateWithChildren = {
      ...portfolio.brokerState,
      orders: ordersWithChildren,
      reconciliation: {
        ...portfolio.brokerState.reconciliation,
        reconciliationId,
        expectedHash: nextHash,
        observedHash: nextHash,
      },
    }
    yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at)
      VALUES (${reconciliationId}, ${stateWithChildren.reconciliation.schemaVersion}, ${replayAccountId},
        ${nextHash}, ${nextHash}, ${stateWithChildren.reconciliation.contentHash}, 'EXACT', '[]'::jsonb, ${reconciledAt})`

    yield* TestClock.setTime(Date.parse(managed.observation.payload.observedAt))
    const management = yield* evaluateJevPositionManagement({
      cycle: cycle.value,
      entryDecisionHash: portfolio.entryDecisionHash,
      authorityGenerationHash: nativeInput.authorityGenerationHash,
      protocol: fixture.protocol,
      calendar: managed.snapshot.manifest.calendar,
      brokerState: stateWithChildren,
      marketData: {
        check: Effect.void,
        verifyReference: fixtureStreamingReference,
        loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
          Effect.succeed(
            streamingFixtureFromRaw(
              makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: -0.02 }),
              query,
            ).snapshot,
          ),
      },
    })
    if (management._tag !== 'Exit') throw new Error(`Expected Exit, got ${management._tag}`)

    const stopEventId = '7'.repeat(64)
    const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(reconciledAt))
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
          source_event_id,source_sequence,occurred_at,observed_at)
          VALUES(${stopEventId},'bayn.paper-broker-event.v1',${stopEventId},'ORDER','ALPACA',${replayAccountId},
            ${`order:${stopBrokerOrderId}:${providerUpdatedAt}`},100,${reconciledAt},${reconciledAt})`
        yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
          symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
          broker_updated_at)
          VALUES(${stopEventId},${replayAccountId},'bayn.order.v3',${stopBrokerOrderId},'stop-client',${intentId},
            'AAPL','SELL','STOP_LIMIT','DAY',${position.quantityAtoms},0,${levels.stopLimitPriceMicros},${levels.stopPriceMicros},'NEW',
            ${providerUpdatedAt})`
      }),
    )

    const cancelMs = Date.parse(management.target.observedAt) + (options.cancelDelayMs ?? 123)
    const cancelAt = utcInstantFromEpochMillis(cancelMs)
    yield* TestClock.setTime(cancelMs)
    yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${cancelAt} WHERE account_id = ${replayAccountId}`

    const intentStore = yield* IntentStore
    const admitted = yield* intentStore.beginProtectionCancel(
      intentId,
      stopBrokerOrderId,
      management.target.observedAt,
      management.target,
    )
    if (admitted._tag !== 'New') throw new Error(`Expected New cancel admission, got ${admitted._tag}`)

    const acceptMs = cancelMs + 50
    const acceptAt = utcInstantFromEpochMillis(acceptMs)
    const accepted = yield* intentStore.recordProtectionCancelAccepted(admitted.command, {
      brokerOrderId: stopBrokerOrderId,
      requestHash: Result.getOrThrow(
        canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: stopBrokerOrderId }),
      ),
      evidence: {
        requestId: 'cancel-req-1',
        status: 204,
        contentHash: Result.getOrThrow(canonicalHashV1Result(null)),
        observedAt: acceptAt,
      },
    })
    if (accepted._tag !== 'Accepted') throw new Error(`Expected Accepted cancel receipt, got ${accepted._tag}`)

    const obsStore = makeBrokerObservationStore(sql, replayAccountId, revision, 60_000, valkeyFixture().cache)
    yield* obsStore.activate(0)
    yield* sql`UPDATE broker_observations
      SET protection_read_expires_at = clock_timestamp() + interval '60 seconds',
          protection_read_cost_ms = 600
      WHERE account_id = ${replayAccountId}`
    yield* obsStore.invalidate

    const basis = yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)
    if (basis === undefined) throw new Error('Expected valid protection release basis')

    const paidAt = yield* obsStore.reserveProtectionRead(basis.command, claimId, 1_800)
    if (paidAt === undefined) throw new Error('Expected durable protection read reservation')

    const readMs = acceptMs + 424
    const readAt = utcInstantFromEpochMillis(readMs)
    yield* TestClock.setTime(readMs)

    const readEvidence = {
      requestId: 'read-req-1',
      status: 200,
      contentHash: '8'.repeat(64),
      observedAt: readAt,
    }
    const readMock: Pick<BrokerReadShape, 'orderByClientId' | 'orders' | 'positions' | 'account'> = {
      orderByClientId: () =>
        Effect.succeed({
          evidence: readEvidence,
          value: {
            accountId: replayAccountId,
            brokerOrderId: parentBrokerOrderId,
            clientOrderId: basis.protectionIntent.clientOrderId,
            createdAt: reconciledAt,
            assetId: 'asset-aapl',
            symbol: 'AAPL',
            assetClass: AssetClass.UsEquity,
            quantityAtoms: basis.protectionIntent.quantityAtoms,
            filledQuantityAtoms: position.quantityAtoms,
            orderClass: OrderClass.Bracket,
            orderType: BrokerOrderType.Limit,
            side: BrokerOrderSide.Buy,
            timeInForce: BrokerTimeInForce.Day,
            limitPriceMicros: basis.protectionIntent.limitPriceMicros,
            status: BrokerOrderStatus.Filled,
            extendedHours: false,
            observedAt: readAt,
            legs: [
              {
                accountId: replayAccountId,
                brokerOrderId: profitBrokerOrderId,
                parentBrokerOrderId,
                clientOrderId: 'tp-client',
                createdAt: reconciledAt,
                assetId: 'asset-aapl',
                symbol: 'AAPL',
                assetClass: AssetClass.UsEquity,
                quantityAtoms: basis.protectionIntent.quantityAtoms,
                filledQuantityAtoms: '0',
                orderClass: OrderClass.Bracket,
                orderType: BrokerOrderType.Limit,
                side: BrokerOrderSide.Sell,
                timeInForce: BrokerTimeInForce.Day,
                limitPriceMicros: levels.profitLimitPriceMicros,
                status: BrokerOrderStatus.Canceled,
                extendedHours: false,
                observedAt: readAt,
              },
              {
                accountId: replayAccountId,
                brokerOrderId: stopBrokerOrderId,
                parentBrokerOrderId,
                clientOrderId: 'stop-client',
                createdAt: reconciledAt,
                assetId: 'asset-aapl',
                symbol: 'AAPL',
                assetClass: AssetClass.UsEquity,
                quantityAtoms: basis.protectionIntent.quantityAtoms,
                filledQuantityAtoms: '0',
                orderClass: OrderClass.Bracket,
                orderType: BrokerOrderType.StopLimit,
                side: BrokerOrderSide.Sell,
                timeInForce: BrokerTimeInForce.Day,
                limitPriceMicros: levels.stopLimitPriceMicros,
                stopPriceMicros: levels.stopPriceMicros,
                status: BrokerOrderStatus.Canceled,
                extendedHours: false,
                observedAt: readAt,
              },
            ],
          },
        }),
      account: Effect.succeed({
        evidence: readEvidence,
        value: {
          id: replayAccountId,
          status: AccountStatus.Active,
          currency: 'USD' as const,
          cashMicros: portfolio.brokerState.account.cashMicros,
          cashReportingQuantumMicros: '10000' as const,
          equityMicros: portfolio.brokerState.account.equityMicros,
          lastEquityMicros: portfolio.brokerState.account.equityMicros,
          cryptoStatus: null,
          cryptoFeeTier: null,
          nonMarginableBuyingPowerMicros: portfolio.brokerState.account.cashMicros,
          buyingPowerMicros: portfolio.brokerState.account.cashMicros,
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          observedAt: readAt,
        },
      }),
      orders: () => Effect.succeed({ evidence: readEvidence, value: [] }),
      positions: Effect.succeed({
        evidence: readEvidence,
        value: [
          {
            accountId: replayAccountId,
            assetId: 'asset-aapl',
            symbol: 'AAPL',
            exchange: AssetExchange.Nasdaq,
            assetClass: AssetClass.UsEquity,
            side: PositionSide.Long,
            quantityAtoms: position.quantityAtoms,
            averageEntryPriceMicros: position.averageEntryPriceMicros,
            costBasisMicros: position.costBasisMicros,
            marketPriceMicros: position.marketPriceMicros,
            marketValueMicros: position.marketValueMicros,
            unrealizedPnlMicros: position.unrealizedPnlMicros,
            observedAt: readAt,
          },
        ],
      }),
    }

    const proof = yield* readProtectionRelease(readMock, basis, 60_000)
    if (proof._tag !== 'VerifiedProtectionRelease') {
      throw new Error(`Expected VerifiedProtectionRelease, got ${proof._tag}: ${proof.reason}`)
    }
    yield* obsStore.settleProtectionRead(claimId, paidAt)

    return {
      sql,
      obsStore,
      basis,
      proof,
      reconciledAt,
      reconciliationId,
      readMs,
      readAt,
      cancelMs,
      intentId,
      stopBrokerOrderId,
      cycleId: nativeInput.cycleId,
    }
  })

describePostgres('PostgreSQL protection release proof recording boundary', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let trace = makeTraceCapture()
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const schema = makeRuntime(url, makeTraceCapture().tracer)
      try {
        await schema.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* postgresMigrations
            yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
              VALUES (${replayAccountId}, ${'e'.repeat(64)}, ${fixture.draft.window.executionOpenAt})`
            const initial = fixture.observation.payload.observedAt
            yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
              VALUES (${nativeInput.authorityGenerationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${initial})`
            yield* sql`INSERT INTO authority_state (schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at)
              VALUES ('bayn.paper-authority.v1', ${nativeInput.authorityGenerationHash}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${initial})`
            const r = fixture.portfolio.brokerState.reconciliation
            yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
              VALUES (${r.reconciliationId}, ${r.schemaVersion}, ${r.accountId}, ${r.expectedHash}, ${r.observedHash}, ${r.contentHash}, ${r.status}, '[]'::jsonb, ${r.reconciledAt})`
          }),
        )
      } finally {
        await schema.dispose()
      }
    })
  })

  beforeEach(async () => {
    database = await template.clone()
    trace = makeTraceCapture()
    runtime = makeRuntime(database.url, trace.tracer)
  })

  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })

  afterAll(async () => template?.dispose())

  test.each([
    { label: 'UTC millisecond boundary .000Z', pgTimezone: 'UTC', cancelDelayMs: 0 },
    { label: 'America/New_York fractional .010Z', pgTimezone: 'America/New_York', cancelDelayMs: 10 },
    { label: 'America/New_York fractional .999Z', pgTimezone: 'America/New_York', cancelDelayMs: 999 },
  ])(
    'records identical facts without spurious rejection across timezones, timestamps, posted fees, and unrelated account activity ($label)',
    async ({ pgTimezone, cancelDelayMs }) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const seeded = yield* seedReleaseFixture({ pgTimezone, cancelDelayMs })
          const { sql, basis, proof, reconciledAt, cycleId } = seeded
          const feeDate = reconciledAt.slice(0, 10)
          const beforeReconciled = utcInstantFromEpochMillis(Date.parse(reconciledAt) - 1_000)
          const otherAccount = 'unrelated-other-account'

          // Posted fee at reconciledAt and pre-reconciled source event for this account must not block recording.
          yield* sql`INSERT INTO broker_fee_accounting (account_id, activity_id, fee_date, net_amount_micros, data, read_evidence, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at)
            VALUES (${replayAccountId}, 'posted-fee-1', ${feeDate}, -10000,
              ${sql.json({ accountId: replayAccountId, activityId: 'posted-fee-1', date: feeDate, netAmountMicros: '-10000' })},
              '{}'::jsonb, ${'1'.repeat(64)}, ${'1'.repeat(64)}, 1, 1, ${reconciledAt}, ${reconciledAt})`
          yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind)
            VALUES (${replayAccountId}, ${'2'.repeat(64)}, ${revision}, ${beforeReconciled}::timestamptz, ${beforeReconciled}::timestamptz, 'LEGACY_RECEIPT')`

          // Concurrent activity on an unrelated account must not invalidate this account's frontier.
          yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind)
            VALUES (${otherAccount}, ${'3'.repeat(64)}, ${revision}, ${seeded.readAt}::timestamptz, ${seeded.readAt}::timestamptz, 'LEGACY_RECEIPT')`
          yield* sql`INSERT INTO broker_fee_accounting (account_id, activity_id, fee_date, net_amount_micros, data, read_evidence, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at)
            VALUES (${otherAccount}, 'other-unposted-fee', ${feeDate}, -10000,
              ${sql.json({ accountId: otherAccount, activityId: 'other-unposted-fee', date: feeDate, netAmountMicros: '-10000' })},
              '{}'::jsonb, ${'4'.repeat(64)}, ${'4'.repeat(64)}, 1, 1, ${seeded.readAt}, NULL)`

          trace.reset()
          const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
          expect(proofId).toMatch(/^[a-f0-9]{64}$/)
          expect(trace.writerFenceRecordAttributes()).toEqual({
            'bayn.protection_release.record.outcome': 'recorded',
          })
          expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 1 }])

          const reopened = yield* withCurrentProtectionReleaseProof(
            { proofId: proofId!, cycleId, accountId: replayAccountId },
            60_000,
            (evidence) => Effect.succeed(canonicalJsonEqualV1(evidence.frontier, basis.frontier)),
          )
          expect(reopened).toBe(true)

          // Exact idempotent replay returns the same proofId and reports replayed without inserting another row.
          trace.reset()
          expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)).toBe(proofId)
          expect(trace.writerFenceRecordAttributes()).toEqual({
            'bayn.protection_release.record.outcome': 'replayed',
          })
          expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 1 }])
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test.each([
    {
      name: 'trade_updates notification via recordNotification',
      race: ({ obsStore, readAt }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        obsStore
          .recordNotification({
            _tag: 'TradeUpdate',
            schemaVersion: 'bayn.broker-notification.v1',
            eventId: 'c'.repeat(64),
            receivedAt: readAt,
            frameJson: JSON.stringify({ stream: 'trade_updates', data: { event: 'canceled' } }),
            session: {
              identityHash: '1'.repeat(64),
              accountId: replayAccountId,
              environment: BrokerEnvironment.Sandbox,
              credentialHash: '2'.repeat(64),
              sessionId: '00000000-0000-4000-8000-000000000002',
              sourceRevision: revision,
              verifiedAt: readAt,
              authenticatedAt: readAt,
              subscribedAt: readAt,
            },
          })
          .pipe(Effect.asVoid),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'multiple',
        'bayn.protection_release.record.frontier.observation_generation_changed': true,
        'bayn.protection_release.record.frontier.notifications_changed': true,
      } as Readonly<Record<string, string | boolean>>,
    },
    {
      name: 'broker_source_events insert alone',
      race: ({ sql, readAt }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind)
          VALUES (${replayAccountId}, ${'c'.repeat(64)}, ${revision}, ${readAt}::timestamptz, ${readAt}::timestamptz, 'LEGACY_RECEIPT')`.pipe(
          Effect.asVoid,
        ),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'notifications',
        'bayn.protection_release.record.frontier.notifications_changed': true,
      },
    },
    {
      name: 'projected broker_events order update',
      race: ({ sql, readAt, intentId, stopBrokerOrderId }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(readAt))
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${'d'.repeat(64)},'bayn.paper-broker-event.v1',${'d'.repeat(64)},'ORDER','ALPACA',${replayAccountId},
                ${`order:${stopBrokerOrderId}:${providerUpdatedAt}`},101,${readAt},${readAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              SELECT ${'d'.repeat(64)}, account_id, schema_version, broker_order_id, client_order_id, ${intentId},
                symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros, stop_price_micros, 'CANCELED',
                ${providerUpdatedAt}
              FROM orders WHERE broker_order_id = ${stopBrokerOrderId} LIMIT 1`
          }),
        ),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'broker-events',
        'bayn.protection_release.record.frontier.broker_events_changed': true,
      },
    },
    {
      name: 'broker_observations invalidation',
      race: ({ obsStore }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) => obsStore.invalidate,
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'observation-generation',
        'bayn.protection_release.record.frontier.observation_generation_changed': true,
      },
    },
    {
      name: 'newer exact reconciliation',
      race: ({ sql, readAt, basis }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) => {
        const r = basis.trigger.evidence.portfolio.brokerState.reconciliation
        return sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
          content_hash, status, discrepancies, reconciled_at)
          VALUES (${'9'.repeat(64)}, ${r.schemaVersion}, ${replayAccountId}, ${r.expectedHash}, ${r.observedHash},
            ${r.contentHash}, 'EXACT', '[]'::jsonb, ${readAt})`.pipe(Effect.asVoid)
      },
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'reconciliation',
        'bayn.protection_release.record.frontier.reconciliation_changed': true,
      },
    },
    {
      name: 'authority state version bump',
      race: ({ sql, readAt }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        sql`UPDATE authority_state SET kill_state = 'ACTIVE', reason = 'test-kill', version = version + 1, updated_at = ${readAt}
          WHERE singleton`.pipe(Effect.asVoid),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'authority-version',
        'bayn.protection_release.record.frontier.authority_version_changed': true,
      },
    },
    {
      name: 'authority state generation and version change',
      race: ({ sql, readAt }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const nextGeneration = '8'.repeat(64)
            yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, previous_generation_hash, maximum, authority_version, activated_at)
              VALUES (${nextGeneration}, 'bayn.authority-generation-history.v1', ${nativeInput.authorityGenerationHash}, 'OBSERVE', 2, ${readAt})`
            yield* sql`UPDATE authority_state SET generation_hash = ${nextGeneration}, version = version + 1, updated_at = ${readAt}
              WHERE singleton`
          }),
        ),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'multiple',
        'bayn.protection_release.record.frontier.authority_generation_changed': true,
        'bayn.protection_release.record.frontier.authority_version_changed': true,
      },
    },
    {
      name: 'concurrent mutation_events start',
      race: ({ sql, readAt, intentId }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        sql`INSERT INTO mutation_events (event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
          request_hash, consistency_delay_ms, occurred_at)
          VALUES (${'5'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${'6'.repeat(64)}, ${intentId}, 1, 'SUBMIT',
            'SUBMIT_STARTED', ${'8'.repeat(64)}, 1000, ${readAt})`.pipe(Effect.asVoid),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'mutations',
        'bayn.protection_release.record.frontier.mutations_changed': true,
      },
    },
    {
      name: 'concurrent second non-reanchor cancel command',
      race: ({ sql, readAt, intentId, stopBrokerOrderId }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
          VALUES (${intentId}, ${replayAccountId}, ${stopBrokerOrderId}, ${readAt}, false)`.pipe(Effect.asVoid),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'multiple',
        'bayn.protection_release.record.frontier.protection_commands_changed': true,
        'bayn.protection_release.record.frontier.latest_command_changed': true,
      },
    },
    {
      name: 'concurrent reanchor cancel command',
      race: ({ sql, readAt, intentId, stopBrokerOrderId }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) =>
        sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, reanchor)
          VALUES (${intentId}, ${replayAccountId}, ${stopBrokerOrderId}, ${readAt}, true)`.pipe(Effect.asVoid),
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-changed',
        'bayn.protection_release.record.frontier_diff': 'protection-commands',
        'bayn.protection_release.record.frontier.protection_commands_changed': true,
      },
    },
    {
      name: 'unposted broker_fee_accounting violating currentAccountPostingBasis',
      race: ({ sql, readAt, reconciledAt }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) => {
        const feeDate = reconciledAt.slice(0, 10)
        return sql`INSERT INTO broker_fee_accounting (account_id, activity_id, fee_date, net_amount_micros, data, read_evidence, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at)
          VALUES (${replayAccountId}, 'unposted-fee-1', ${feeDate}, -10000,
            ${sql.json({ accountId: replayAccountId, activityId: 'unposted-fee-1', date: feeDate, netAmountMicros: '-10000' })},
            '{}'::jsonb, ${'1'.repeat(64)}, ${'1'.repeat(64)}, 1, 1, ${readAt}, NULL)`.pipe(Effect.asVoid)
      },
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-unavailable',
      },
    },
    {
      name: 'post-reconciled broker_fee_accounting violating currentAccountPostingBasis',
      race: ({ sql, readAt, reconciledAt }: Effect.Success<ReturnType<typeof seedReleaseFixture>>) => {
        const feeDate = reconciledAt.slice(0, 10)
        return sql`INSERT INTO broker_fee_accounting (account_id, activity_id, fee_date, net_amount_micros, data, read_evidence, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at)
          VALUES (${replayAccountId}, 'newer-posted-fee-1', ${feeDate}, -10000,
            ${sql.json({ accountId: replayAccountId, activityId: 'newer-posted-fee-1', date: feeDate, netAmountMicros: '-10000' })},
            '{}'::jsonb, ${'1'.repeat(64)}, ${'1'.repeat(64)}, 1, 1, ${readAt}, ${readAt})`.pipe(Effect.asVoid)
      },
      expectedAttributes: {
        'bayn.protection_release.record.outcome': 'rejected',
        'bayn.protection_release.record.reason': 'frontier-unavailable',
      },
    },
  ])('rejects and distinguishes concurrent race: $name', async ({ name, race, expectedAttributes }) => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const seeded = yield* seedReleaseFixture()
        yield* race(seeded)
        trace.reset()
        const proofId = yield* recordProtectionReleaseProof(seeded.basis, seeded.proof, 60_000, claimId)
        expect(proofId, name).toBeUndefined()
        expect(trace.writerFenceRecordAttributes(), name).toEqual(expectedAttributes)
        expect(yield* seeded.sql`SELECT count(*)::int AS count FROM protection_release_proofs`, name).toEqual([
          { count: 0 },
        ])
        const serialized = JSON.stringify(trace.writerFenceRecordAttributes())
        for (const sensitive of [
          replayAccountId,
          seeded.cycleId,
          seeded.intentId,
          seeded.stopBrokerOrderId,
          seeded.reconciliationId,
          claimId,
        ]) {
          expect(serialized, `${name} must not leak identifiers`).not.toContain(sensitive)
        }
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('rejects and distinguishes stale readback, clock skew, invalid age, mismatched command/acceptedAt, missing claim, and conflicting claim', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const seeded = yield* seedReleaseFixture()
        const { basis, proof, readMs, sql } = seeded

        // Stale readback: age === maximumObservationAgeMs
        yield* TestClock.setTime(readMs + 60_000)
        trace.reset()
        expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)).toBeUndefined()
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'stale-readback',
        })

        // Clock skew: age < 0
        yield* TestClock.setTime(readMs - 1)
        trace.reset()
        expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)).toBeUndefined()
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'clock-skew',
        })

        // Invalid age: unparseable observedAt
        yield* TestClock.setTime(readMs)
        trace.reset()
        expect(
          yield* recordProtectionReleaseProof(
            basis,
            {
              ...proof,
              root: { ...proof.root, evidence: { ...proof.root.evidence, observedAt: 'not-a-timestamp' } },
            },
            60_000,
            claimId,
          ),
        ).toBeUndefined()
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'invalid-age',
        })

        // Command mismatch
        trace.reset()
        expect(
          yield* recordProtectionReleaseProof(
            basis,
            { ...proof, command: { ...proof.command, brokerOrderId: 'different-stop-order' } },
            60_000,
            claimId,
          ),
        ).toBeUndefined()
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'command-mismatch',
        })

        // acceptedAt mismatch
        trace.reset()
        expect(
          yield* recordProtectionReleaseProof(
            basis,
            { ...proof, acceptedAt: utcInstantFromEpochMillis(Date.parse(proof.acceptedAt) + 1) },
            60_000,
            claimId,
          ),
        ).toBeUndefined()
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'accepted-at-mismatch',
        })

        // Missing claim
        trace.reset()
        expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, 'unknown-claim')).toBeUndefined()
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'claim-unavailable',
        })

        expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 0 }])

        // Record once, then attempt a conflicting readback (different checkedAt -> different proofId) under the same claimId
        trace.reset()
        const recorded = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        expect(recorded).toMatch(/^[a-f0-9]{64}$/)
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'recorded',
        })

        trace.reset()
        const conflicting = yield* recordProtectionReleaseProof(
          basis,
          { ...proof, checkedAt: utcInstantFromEpochMillis(readMs + 1) },
          60_000,
          claimId,
        )
        expect(conflicting).toBeUndefined()
        expect(trace.writerFenceRecordAttributes()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'claim-conflict',
        })
        expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 1 }])
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('telemetry sink defects never alter proof recording or rejection semantics', async () => {
    const failingTrace = makeTraceCapture(true)
    const failingRuntime = makeRuntime(database.url, failingTrace.tracer)
    try {
      await failingRuntime.runPromise(
        Effect.gen(function* () {
          const seeded = yield* seedReleaseFixture()

          // Rejected path survives telemetry sink throw.
          failingTrace.reset()
          expect(
            yield* recordProtectionReleaseProof(seeded.basis, seeded.proof, 60_000, 'unknown-claim'),
          ).toBeUndefined()
          expect(failingTrace.recordAnnotationAttempts()).toBeGreaterThan(0)

          // Recorded path survives telemetry sink throw and commits proof durably.
          failingTrace.reset()
          const proofId = yield* recordProtectionReleaseProof(seeded.basis, seeded.proof, 60_000, claimId)
          expect(proofId).toMatch(/^[a-f0-9]{64}$/)
          expect(failingTrace.recordAnnotationAttempts()).toBeGreaterThan(0)
          expect(yield* seeded.sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([
            { count: 1 },
          ])
        }).pipe(Effect.provide(TestClock.layer())),
      )
    } finally {
      await failingRuntime.dispose()
    }
  })
})
