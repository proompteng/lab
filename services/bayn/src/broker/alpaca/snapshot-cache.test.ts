import { ValkeyCache } from '../../valkey-cache'
import { observedBrokerState } from './observed-snapshot'
import { describe, expect, test } from 'bun:test'
import type { PgClient } from '@effect/sql-pg'
import { Cause, Clock, ConfigProvider, Deferred, Effect, Fiber, Logger, Ref, Result, Exit, Redacted } from 'effect'
import {
  BrokerObservations,
  decodeObservedBrokerSnapshot,
  requireSettledCashFees,
  validateObservedBrokerSnapshot,
  type ObservedBrokerSnapshot,
} from './observed-snapshot'
import { TestClock } from 'effect/testing'
import { observedBrokerSnapshotFixture } from './observed-snapshot.fixture'

import { canonicalHashV1Result } from '../../hash'
import { quantityScale } from '../../quantity'
import { brokerPollFailureAnnotations } from '../../composition/broker-observation-runtime'
import { OrderStatus as ExecutionOrderStatus } from '../../execution/contracts'
import { checkHealth } from '../../health/program'
import { makeBrokerObservationStore } from '../../db/broker-observations'
import { config as runtimeConfig, provenance, readyState } from '../../testing/runtime-fixtures'
import { statusFacts } from '../../http'
import { readStableBrokerSnapshot } from '../../reconciliation/broker-history'
import { normalizeSnapshot } from '../../reconciliation/broker-normalization'
import { currentUtcInstant } from '../../time'
import { brokerAssetFixture } from '../../execution/broker-state-cache.fixture'
import { unusedAssetBySymbol, unusedMarketCalendar } from '../alpaca-test-support'
import { decodeFeeActivityWitness } from './activity-fees'
import { BrokerPollFailureReason, BrokerReadError, BrokerReadErrorKind } from './failures'
import {
  AccountStatus,
  AssetReadPurpose,
  OrderClass,
  OrderCollection,
  OrderSide,
  OrderStatus,
  OrderType,
  SortDirection,
  TimeInForce,
  TradeActivityType,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  type Account,
  type BrokerReadShape,
  type FeeActivity,
  type FillActivity,
  type Order,
  type Position,
  type ReadResult,
} from './model'
import { BrokerEnvironment, BrokerProvider } from '../identity'
import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../connection'
import { ordersUrl } from './requests'
import {
  brokerSnapshotCacheConfig,
  makeBrokerObservationCapture,
  makeBrokerPageHints,
  makeProjectedBrokerRead,
} from './snapshot-cache'

const config = { maxAgeMs: 60_000 }
const accountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const forReconciliation = <E, R>(read: Effect.Effect<ObservedBrokerSnapshot, E, R>) =>
  read.pipe(Effect.map((observation) => ({ observation, complete: Effect.void })))

const fixture = (
  history: {
    readonly positions?: readonly Position[]
    readonly orders?: readonly Order[]
    readonly openOrders?: readonly Order[]
    readonly orderById?: (id: string) => Order
    readonly fills?: readonly FillActivity[]
    readonly fees?: readonly FeeActivity[]
  } = {},
) => {
  const calls: string[] = []
  let equityMicros = '1000000000'
  let pendingEquity: { readonly value: string; readonly visibleAtMs: number } | undefined
  let accountFailure: BrokerReadError | undefined
  let accountBarrier: Effect.Effect<void> = Effect.void
  const observe = <A>(operation: string, value: (at: string) => A): Effect.Effect<ReadResult<A>> =>
    Effect.gen(function* () {
      calls.push(operation)
      const at = yield* currentUtcInstant
      const observed = value(at)
      return {
        value: observed,
        evidence: {
          requestId: `request-${operation}-${calls.length}`,
          status: 200,
          contentHash: Result.getOrThrow(canonicalHashV1Result(observed)),
          observedAt: at,
        },
      }
    })
  const account: BrokerReadShape['account'] = Effect.suspend(() =>
    accountBarrier.pipe(
      Effect.andThen(
        Effect.suspend(() =>
          accountFailure === undefined
            ? observe('account', (observedAt): Account => {
                const equity =
                  pendingEquity !== undefined && Date.parse(observedAt) >= pendingEquity.visibleAtMs
                    ? pendingEquity.value
                    : equityMicros
                return {
                  cryptoStatus: null,
                  cryptoFeeTier: null,
                  cashReportingQuantumMicros: '1' as const,
                  nonMarginableBuyingPowerMicros: null,

                  id: accountId,
                  status: AccountStatus.Active,
                  currency: 'USD',
                  cashMicros: equity,
                  equityMicros: equity,
                  lastEquityMicros: equity,
                  buyingPowerMicros: equity,
                  accountBlocked: false,
                  tradingBlocked: false,
                  tradeSuspendedByUser: false,
                  observedAt,
                }
              })
            : Effect.fail(accountFailure),
        ),
      ),
    ),
  )
  const read: BrokerReadShape = {
    account,
    positions: observe('positions', () => history.positions ?? []),
    accountConfiguration: observe('configuration', (observedAt) => ({
      schemaVersion: accountConfigurationObservationSchemaVersion,
      source: accountConfigurationObservationSource,
      requestHash: 'a'.repeat(64),
      fractionalTrading: true,
      normalizedResponseHash: 'b'.repeat(64),
      observedAt,
    })),
    orders: (query) =>
      observe(`orders:${JSON.stringify(query)}`, () => {
        const orders = history.orders ?? []
        return query?.status === OrderCollection.Open
          ? (history.openOrders ?? orders.filter((order) => order.status === OrderStatus.Accepted))
          : orders
      }),
    fillActivities: (query) => observe(`fills:${JSON.stringify(query)}`, () => ({ items: history.fills ?? [] })),
    feeActivities: () => observe('fees', () => ({ items: history.fees ?? [] })),
    orderById: (id) => {
      const lookup = history.orderById
      return lookup === undefined
        ? Effect.die(new Error('unexpected order lookup'))
        : observe(`order:${id}`, () => lookup(id))
    },
    orderByClientId: () => Effect.die(new Error('unexpected client order lookup')),
    assetBySymbol: unusedAssetBySymbol,
    marketCalendar: unusedMarketCalendar,
  }
  return {
    read,
    calls,
    setEquity: (value: string) => {
      equityMicros = value
      pendingEquity = undefined
    },
    setDelayedEquity: (value: string, visibleAtMs: number) => {
      pendingEquity = { value, visibleAtMs }
    },
    failAccount: (error: BrokerReadError | undefined) => {
      accountFailure = error
    },
    blockAccount: (barrier: Effect.Effect<void>) => {
      accountBarrier = barrier
    },
  }
}

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(TestClock.layer()), Effect.provideService(Logger.CurrentLoggers, new Set())),
  )

const healthPass = (read: BrokerReadShape, timeoutMs = 1000) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(readyState())
    yield* checkHealth(
      { ...runtimeConfig, operationTimeoutMs: timeoutMs },
      state,
      {
        postgresql: Effect.void,
        journal: {
          check: Effect.void,
          post: () => Effect.die('unexpected ledger write'),
          verifyAccount: () => Effect.die('unexpected ledger verification'),
          journalAndReconcile: () => Effect.die('unexpected ledger mutation'),
          checkRun: () => Effect.die('unexpected ledger result check'),
        },
        cycleObservability: { read: () => Effect.die('unexpected unbound cycle read') },
      },
      { read, expectedAccountId: accountId, executionEligible: true, executionDisabledReason: null },
    )
    return (yield* Ref.get(state)).broker
  })

describe('durable broker observations', () => {
  test('status only identifies a cash fee wait with verified broker permissions', async () => {
    const source = fixture()
    const settled = observedBrokerSnapshotFixture(accountId, '1970-01-01T00:00:00.000Z')
    const pending = { ...settled, pendingCashFeeCount: 2 }
    let snapshot = pending
    let failure: Cause.Cause<BrokerReadError> | undefined
    const observed = Effect.suspend(() =>
      failure === undefined ? Effect.succeed(snapshot) : Effect.failCause(failure),
    )
    await run(
      Effect.gen(function* () {
        const projected = yield* makeProjectedBrokerRead(source.read).pipe(
          Effect.provideService(BrokerObservations, {
            read: observed,
            readForReconciliation: forReconciliation(observed),
            readState: observed,
            readForSubmit: () => observed,
            invalidate: Effect.void,
          }),
        )
        const facts = () =>
          healthPass(projected).pipe(
            Effect.map((broker) => ({
              broker,
              status: statusFacts(
                { ...readyState(), broker },
                runtimeConfig.execution,
                provenance,
                runtimeConfig.build.verification,
              ),
            })),
          )
        expect((yield* facts()).status).toMatchObject({
          operational: { ready: false },
          broker: {
            accountBound: true,
            readAvailable: false,
            reasonCode: 'BROKER_CASH_FEES_PENDING',
            error: 'BROKER_CASH_FEES_PENDING',
          },
        })
        const driftedAccount = pending.snapshot.account
        snapshot = Result.getOrThrow(
          decodeObservedBrokerSnapshot({
            ...pending,
            snapshot: {
              ...pending.snapshot,
              account: {
                ...driftedAccount,
                value: { ...driftedAccount.value, id: '00000000-0000-4000-8000-000000000099' },
              },
            },
          }),
        )
        {
          const { broker, status } = yield* facts()
          expect(broker).toMatchObject({
            accountBound: false,
            readAvailable: true,
            error: 'Alpaca account identity drift detected',
          })
          expect(broker).not.toHaveProperty('observationFailure')
          expect(status).toMatchObject({
            operational: { ready: false },
            broker: {
              accountBound: false,
              readAvailable: true,
              reasonCode: 'BROKER_ACCOUNT_IDENTITY_MISMATCH',
              error: 'BROKER_ACCOUNT_IDENTITY_MISMATCH',
            },
          })
        }
        for (const [restriction, message] of [
          [{ tradingBlocked: true }, 'trading is blocked'],
          [{ accountBlocked: true }, 'account is blocked'],
          [{ status: AccountStatus.Inactive }, 'account status is INACTIVE, expected ACTIVE'],
          [{ transfersBlocked: true }, 'transfers are blocked'],
        ] as const) {
          const { account } = pending.snapshot
          snapshot = Result.getOrThrow(
            decodeObservedBrokerSnapshot({
              ...pending,
              snapshot: { ...pending.snapshot, account: { ...account, value: { ...account.value, ...restriction } } },
            }),
          )
          const { broker, status } = yield* facts()
          expect(broker).toMatchObject({
            accountBound: true,
            readAvailable: false,
            error: `Alpaca account permission drift detected: ${message}`,
          })
          expect(broker).not.toHaveProperty('observationFailure')
          expect(status).toMatchObject({
            operational: { ready: false },
            broker: {
              accountBound: true,
              readAvailable: false,
              reasonCode: 'BROKER_ACCOUNT_PERMISSION_DRIFT',
              error: 'BROKER_ACCOUNT_PERMISSION_DRIFT',
            },
          })
        }
        snapshot = settled
        expect((yield* facts()).status).toMatchObject({
          operational: { ready: true },
          broker: { accountBound: true, readAvailable: true, reasonCode: null, error: null },
        })
        const timeout = Cause.fail(
          new BrokerReadError({
            operation: 'preflight',
            kind: BrokerReadErrorKind.Timeout,
            retryable: true,
            message: 'Broker observation is awaiting authoritative cash fee records',
          }),
        )
        failure = timeout
        expect((yield* facts()).status).toMatchObject({
          operational: { ready: false },
          broker: { readAvailable: false, reasonCode: 'BROKER_READ_UNAVAILABLE' },
        })
        const feeWait = yield* Effect.flip(requireSettledCashFees({ pendingCashFeeCount: 1 }))
        failure = Cause.fail(feeWait)
        expect((yield* facts()).status).toMatchObject({
          operational: { ready: false },
          broker: { readAvailable: false, reasonCode: 'BROKER_READ_UNAVAILABLE' },
        })
        failure = Cause.combine(Cause.fail(feeWait), timeout)
        expect((yield* facts()).status).toMatchObject({
          operational: { ready: false },
          broker: { readAvailable: false, reasonCode: 'BROKER_READ_UNAVAILABLE' },
        })
        expect(source.calls).toEqual([])
      }),
    )
  })

  test('rejects identical incomplete order cuts and recovers when the missing fill order arrives', async () => {
    const checkedAt = '2026-12-10T16:30:00.000Z'
    const history = observedBrokerSnapshotFixture(accountId, checkedAt, '2026-12-10T15:30:00.28267Z').snapshot.history
    const orders = history.orders.rows.map((row) => row.value)
    const fills = history.fills.map((row) => row.value)
    expect(fills.length).toBeGreaterThan(0)
    const stale = fixture({ orders: [], fills })
    const fresh = fixture({ orders, fills })
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        const rejected = yield* capture(stale.read, { generation: 1, startedAt: checkedAt }, 15_000).pipe(Effect.result)
        expect(Result.isFailure(rejected)).toBe(true)
        if (Result.isFailure(rejected)) {
          expect(brokerPollFailureAnnotations(rejected.failure)).toEqual({
            'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
            'broker.snapshot_failure_reason': 'FillOrderMissing',
          })
        }
        const recovered = yield* capture(fresh.read, { generation: 2, startedAt: checkedAt }, 15_000)
        expect(recovered.snapshot.history.fills.map((f) => f.value)).toEqual(fills)
        expect(recovered.snapshot.history.orders.rows.map((o) => o.value)).toEqual(orders)
      }),
    )
  })

  test('requires a new poll cut after history changes instead of retrying the original ticket', async () => {
    const source = fixture()
    let scans = 0
    const changing: BrokerReadShape = {
      ...source.read,
      feeActivities: (query) =>
        source.read.feeActivities(query).pipe(
          Effect.map((result) => ({
            ...result,
            value: {
              items:
                ++scans === 1 ? [] : [{ accountId, activityId: 'fee-1', date: '1970-01-01', netAmountMicros: '-1' }],
            },
          })),
        ),
    }
    await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        const pending = yield* captureBrokerObservation(
          changing,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        ).pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(1_000)
        const result = yield* Fiber.join(pending)
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure.cause).toMatchObject({ failure: { _tag: 'Snapshot', reason: 'HistoryChanged' } })
          expect(result.failure).toMatchObject({ pollFailureReason: 'SNAPSHOT_REJECTED' })
          expect(brokerPollFailureAnnotations(result.failure)).toEqual({
            'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
            'broker.snapshot_failure_reason': 'HistoryChanged',
          })
        }
        expect(scans).toBe(2)
        const fresh = yield* captureBrokerObservation(
          changing,
          { generation: 2, startedAt: yield* currentUtcInstant },
          15_000,
        )
        expect(fresh.startedAt).toBe('1970-01-01T00:00:01.000Z')
        expect(fresh.snapshot.history.fees).toHaveLength(1)
        expect(scans).toBe(4)
        scans = 0
        const direct = yield* readStableBrokerSnapshot(changing, currentUtcInstant).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(1_000)
        expect((yield* Fiber.join(direct)).history.fees).toHaveLength(1)
        expect(scans).toBe(4)
      }),
    )
  })
  test('cancels broker acquisition at the polling deadline without producing a partial cut', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        const started = yield* Deferred.make<void>()
        let cancelled = 0
        source.blockAccount(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                cancelled += 1
              }),
            ),
          ),
        )
        const pending = yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          1000,
        ).pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(started)
        yield* TestClock.adjust(1000)
        const result = yield* Fiber.join(pending)
        expect(Result.isFailure(result)).toBe(true)
        expect(cancelled).toBe(1)
        if (Result.isFailure(result)) expect(result.failure).toMatchObject({ pollFailureReason: 'POLL_DEADLINE' })
      }),
    )
  })
  test('independent history endpoints complete in one wave per stability scan', async () => {
    const source = fixture()
    const delayed: BrokerReadShape = {
      ...source.read,
      account: Effect.sleep(100).pipe(Effect.andThen(source.read.account)),
      positions: Effect.sleep(100).pipe(Effect.andThen(source.read.positions)),
      orders: (query) => Effect.sleep(100).pipe(Effect.andThen(source.read.orders(query))),
      fillActivities: (query) => Effect.sleep(100).pipe(Effect.andThen(source.read.fillActivities(query))),
      feeActivities: (query) => Effect.sleep(100).pipe(Effect.andThen(source.read.feeActivities(query))),
    }
    const elapsed = await run(
      Effect.gen(function* () {
        const start = yield* Clock.currentTimeMillis
        const task = yield* readStableBrokerSnapshot(delayed, currentUtcInstant).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.forkChild({ startImmediately: true }),
        )
        for (let step = 0; step < 6; step++) yield* TestClock.adjust(100)
        return (yield* Fiber.join(task)) - start
      }),
    )
    expect(elapsed).toBe(300)
    expect(source.calls.filter((call) => call === 'fees')).toHaveLength(2)
    expect(source.calls.filter((call) => call.startsWith('fills:'))).toHaveLength(2)
  })

  test('captures complete stable history with its original poll start and validates durable bytes', async () => {
    const source = fixture()
    const value = await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        return yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        )
      }),
    )
    expect(Result.isSuccess(decodeObservedBrokerSnapshot(value))).toBe(true)
    expect(value.observedAt).toBe(value.startedAt)
    expect(value.snapshot.account.value.id).toBe(accountId)
    expect(source.calls.length).toBeGreaterThan(3)
  })
  test('each health pass reads one fresh complete broker cut instead of six copies', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        const value = yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        )
        const directCalls = source.calls.length
        let reads = 0
        const projected = yield* makeProjectedBrokerRead(source.read).pipe(
          Effect.provideService(BrokerObservations, {
            read: Effect.sync(() => {
              reads += 1
              return value
            }),
            readForReconciliation: forReconciliation(Effect.succeed(value)),
            readState: Effect.sync(() => {
              reads += 1
              return value
            }),
            readForSubmit: () => Effect.die('unexpected submit read'),
            invalidate: Effect.void,
          }),
        )
        expect((yield* healthPass(projected))?.readAvailable).toBe(true)
        expect(reads).toBe(1)
        expect((yield* healthPass(projected))?.readAvailable).toBe(true)
        expect(reads).toBe(2)
        expect(source.calls.length).toBe(directCalls)
      }),
    )
  })

  test('health reads the compact Valkey materialization and rejects corrupted or stale state', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        const value = yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        )
        let payload: unknown = {
          snapshotHash: Result.getOrThrow(canonicalHashV1Result(value)),
          state: observedBrokerState(value),
        }
        let snapshotHash = Result.getOrThrow(canonicalHashV1Result(payload))
        let queries = 0
        const sql = (() =>
          Effect.sync(() => {
            queries += 1
            return [
              {
                generation: 1,
                state_hash: snapshotHash,
                snapshot_hash: Result.getOrThrow(canonicalHashV1Result(value)),
                observedAt: value.observedAt,
                postedCashFeeCount: 0,
              },
            ]
          })) as unknown as PgClient.PgClient
        const store = makeBrokerObservationStore(
          sql,
          accountId,
          'a'.repeat(40),
          60_000,
          ValkeyCache.of({
            get: () => Effect.die('unexpected raw read'),
            getVersioned: (key) => {
              expect(key.startsWith('bayn:broker:state:')).toBe(true)
              return Effect.succeed({ _tag: 'Value', value: JSON.stringify(payload), version: Symbol() })
            },
            existsAll: () => Effect.die('unexpected existsAll'),
            put: () => Effect.die('read-only probe'),
            putAll: () => Effect.die('read-only probe'),
            remove: () => Effect.die('read-only probe'),
          }),
        )
        const projected = yield* makeProjectedBrokerRead(source.read).pipe(
          Effect.provideService(BrokerObservations, store),
        )
        expect((yield* healthPass(projected))?.readAvailable).toBe(true)
        expect(queries).toBe(1)
        snapshotHash = 'b'.repeat(64)
        const changed = yield* healthPass(projected)
        expect(changed?.readAvailable).toBe(false)
        expect(changed?.error).toContain('content hash changed')
        expect(queries).toBe(2)
        payload = {
          snapshotHash: Result.getOrThrow(canonicalHashV1Result(value)),
          state: { snapshot: { account: {} } },
        }
        snapshotHash = Result.getOrThrow(canonicalHashV1Result(payload))
        expect((yield* healthPass(projected))?.readAvailable).toBe(false)
        expect(queries).toBe(3)
        payload = { snapshotHash: Result.getOrThrow(canonicalHashV1Result(value)), state: observedBrokerState(value) }
        snapshotHash = Result.getOrThrow(canonicalHashV1Result(payload))
        expect((yield* healthPass(projected))?.readAvailable).toBe(true)
        yield* TestClock.adjust(60_001)
        const expired = yield* healthPass(projected)
        expect(expired?.readAvailable).toBe(false)
        expect(expired?.error).toContain('stale-observation')
        expect(queries).toBe(5)
      }),
    )
  })

  test('a failed first health cut is not cached and account/configuration permission drift remains visible', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        const value = yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        )
        let unavailable = true
        let reads = 0
        let current = value
        const projected = yield* makeProjectedBrokerRead(source.read).pipe(
          Effect.provideService(BrokerObservations, {
            read: Effect.suspend(() => {
              reads += 1
              return unavailable
                ? Effect.fail(
                    new BrokerReadError({
                      operation: 'preflight',
                      kind: BrokerReadErrorKind.ObservationPending,
                      retryable: true,
                      message: 'post-mutation cut pending',
                    }),
                  )
                : Effect.succeed(current)
            }),
            readForReconciliation: forReconciliation(Effect.succeed(value)),
            readState: Effect.suspend(() => {
              reads += 1
              return unavailable
                ? Effect.fail(
                    new BrokerReadError({
                      operation: 'preflight',
                      kind: BrokerReadErrorKind.ObservationPending,
                      retryable: true,
                      message: 'post-mutation cut pending',
                    }),
                  )
                : Effect.succeed(current)
            }),
            readForSubmit: () => Effect.die('unexpected submit read'),
            invalidate: Effect.sync(() => {
              unavailable = true
            }),
          }),
        )
        const failed = yield* healthPass(projected)
        expect(failed?.readAvailable).toBe(false)
        for (const name of [
          'account read',
          'account configuration read',
          'positions read',
          'open orders read',
          'recent orders read',
          'recent fills read',
        ])
          expect(failed?.error).toContain(`Alpaca ${name} unavailable: post-mutation cut pending`)
        expect(reads).toBe(1)
        unavailable = false
        expect((yield* healthPass(projected))?.readAvailable).toBe(true)
        current = {
          ...value,
          configuration: { ...value.configuration, value: { ...value.configuration.value, fractionalTrading: false } },
        }
        expect((yield* healthPass(projected))?.error).toContain('fractional trading is disabled')
        current = {
          ...value,
          snapshot: {
            ...value.snapshot,
            account: { ...value.snapshot.account, value: { ...value.snapshot.account.value, tradingBlocked: true } },
          },
        }
        expect((yield* healthPass(projected))?.error).toContain('trading is blocked')
        yield* projected.projection?.invalidate ?? Effect.die('missing projection')
        expect((yield* healthPass(projected))?.readAvailable).toBe(false)
        expect(reads).toBe(5)
      }),
    )
  })

  test('health timeout and caller interruption cancel the single read exactly once', async () => {
    for (const interrupt of [false, true]) {
      const source = fixture()
      await run(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>()
          let reads = 0
          let finalized = 0
          const projected = yield* makeProjectedBrokerRead(source.read).pipe(
            Effect.provideService(BrokerObservations, {
              read: Effect.sync(() => {
                reads += 1
              }).pipe(
                Effect.andThen(Deferred.succeed(started, undefined)),
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    finalized += 1
                  }),
                ),
              ),
              readForReconciliation: Effect.die('unexpected reconciliation read'),
              readState: Effect.sync(() => {
                reads += 1
              }).pipe(
                Effect.andThen(Deferred.succeed(started, undefined)),
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    finalized += 1
                  }),
                ),
              ),
              readForSubmit: () => Effect.die('unexpected submit read'),
              invalidate: Effect.void,
            }),
          )
          const fiber = yield* healthPass(projected, 1000).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(started)
          if (interrupt) {
            yield* Fiber.interrupt(fiber)
            expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true)
          } else {
            yield* TestClock.adjust(1000)
            const result = yield* Fiber.join(fiber)
            expect(result?.readAvailable).toBe(false)
            for (const name of [
              'account read',
              'account configuration read',
              'positions read',
              'open orders read',
              'recent orders read',
              'recent fills read',
            ])
              expect(result?.error).toContain(`Alpaca ${name} timed out after 1000ms`)
          }
          expect(reads).toBe(1)
          expect(finalized).toBe(1)
        }),
      )
    }
  })

  test('unprojected health retains all six independent broker reads', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        expect((yield* healthPass(source.read))?.readAvailable).toBe(true)
        expect(source.calls).toHaveLength(6)
        expect(source.calls).toContain('account')
        expect(source.calls).toContain('configuration')
        expect(source.calls).toContain('positions')
        source.failAccount(
          new BrokerReadError({
            operation: 'account',
            kind: BrokerReadErrorKind.Timeout,
            retryable: true,
            message: 'account failed',
          }),
        )
        expect((yield* healthPass(source.read))?.error).toContain('Alpaca account read unavailable: account failed')
      }),
    )
  })

  test('routine and final submit reads never invoke the direct source', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        const value = yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        )
        const initial = source.calls.length
        const projected = yield* makeProjectedBrokerRead(source.read).pipe(
          Effect.provideService(BrokerObservations, {
            read: Effect.succeed(value),
            readForReconciliation: forReconciliation(Effect.succeed(value)),
            readState: Effect.succeed(value),
            readForSubmit: () => Effect.succeed(value),
            invalidate: Effect.void,
          }),
        )
        yield* Effect.all([
          projected.account,
          projected.positions,
          projected.orders({ status: OrderCollection.Open, limit: 10 }),
          projected.accountConfiguration,
        ])
        expect(source.calls.length).toBe(initial)
        expect(projected.projection?.fresh).toBe(source.read)
      }),
    )
  })
  test('invalidates before mutation and on interruption without triggering inline polling', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        const value = yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        )
        let invalidations = 0
        const projected = yield* makeProjectedBrokerRead(source.read).pipe(
          Effect.provideService(BrokerObservations, {
            read: Effect.succeed(value),
            readForReconciliation: forReconciliation(Effect.succeed(value)),
            readState: Effect.succeed(value),
            readForSubmit: () => Effect.succeed(value),
            invalidate: Effect.sync(() => {
              invalidations += 1
            }),
          }),
        )
        const wrap = projected.projection?.withMutation
        if (wrap === undefined) throw new Error('missing projection')
        yield* wrap(Effect.sync(() => expect(invalidations).toBe(1)))
        expect(invalidations).toBe(2)
        const started = yield* Deferred.make<void>()
        const pending = yield* wrap(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(started)
        expect(invalidations).toBe(3)
        yield* Fiber.interrupt(pending)
        expect(invalidations).toBe(4)
      }),
    )
  })
  test('rejects stale, future, foreign-account and falsely refreshed observations', async () => {
    const source = fixture()
    const value = await run(
      Effect.gen(function* () {
        const captureBrokerObservation = yield* makeBrokerObservationCapture()
        return yield* captureBrokerObservation(
          source.read,
          { generation: 1, startedAt: yield* currentUtcInstant },
          15_000,
        )
      }),
    )
    for (const [candidate, identity, now] of [
      [value, accountId, '1970-01-01T00:01:00.000Z'],
      [value, 'other-account', value.completedAt],
      [{ ...value, startedAt: '1970-01-01T00:00:01.000Z' }, accountId, value.completedAt],
      [{ ...value, observedAt: '1970-01-01T00:00:00.001Z' }, accountId, '1970-01-01T00:00:01.000Z'],
    ] as const) {
      const result = await run(
        validateObservedBrokerSnapshot(candidate, identity, now, config.maxAgeMs).pipe(Effect.result),
      )
      expect(Result.isFailure(result)).toBe(true)
    }
  })
  test('fails closed when the durable projection is unavailable', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const projected = yield* makeProjectedBrokerRead(source.read).pipe(
          Effect.provideService(BrokerObservations, {
            read: Effect.fail(
              new BrokerReadError({
                operation: 'preflight',
                kind: BrokerReadErrorKind.Timeout,
                retryable: true,
                message: 'unavailable',
              }),
            ),
            readForReconciliation: Effect.die('unexpected reconciliation read'),
            readState: Effect.fail(
              new BrokerReadError({
                operation: 'preflight',
                kind: BrokerReadErrorKind.Timeout,
                retryable: true,
                message: 'unavailable',
              }),
            ),
            readForSubmit: () => Effect.die('unavailable submit'),
            invalidate: Effect.void,
          }),
        )
        expect(Result.isFailure(yield* projected.account.pipe(Effect.result))).toBe(true)
        expect(source.calls).toHaveLength(0)
      }),
    )
  })
  test.each([0, 999, 60_001])('rejects an invalid maximum cache age %s', async (maxAgeMs) => {
    const result = await Effect.runPromise(
      brokerSnapshotCacheConfig.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ BAYN_BROKER_CACHE_MAX_AGE_MS: maxAgeMs }),
        ),
        Effect.result,
      ),
    )
    expect(Result.isFailure(result)).toBe(true)
  })
})

describe('complete open broker order capture', () => {
  const at = '2026-11-13T18:00:00.000Z'
  const protectionFixture = (stopStatus = OrderStatus.New) => {
    const template = observedBrokerSnapshotFixture(accountId, at, '2026-11-13T17:59:00.000Z')
    const original = template.snapshot.history.orders.rows[0]?.value
    if (original === undefined) throw new Error('Missing parent order fixture')
    const { filledAt: _filledAt, filledAveragePriceMicros: _filledPrice, ...base } = original
    const profit: Order = {
      ...base,
      brokerOrderId: 'profit',
      parentBrokerOrderId: original.brokerOrderId,
      clientOrderId: 'broker-profit',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Simple,
      side: OrderSide.Sell,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.New,
      limitPriceMicros: '202000000',
    }
    const stop: Order = {
      ...profit,
      brokerOrderId: 'stop',
      clientOrderId: 'broker-stop',
      orderType: OrderType.StopLimit,
      status: stopStatus,
      stopPriceMicros: '198000000',
      limitPriceMicros: '197900000',
    }
    const parent: Order = {
      ...original,
      orderClass: OrderClass.Bracket,
      timeInForce: TimeInForce.Day,
      legs: [profit, stop],
    }
    const pending: Order = {
      ...base,
      brokerOrderId: 'unrelated',
      clientOrderId: 'unrelated-client',
      symbol: 'MSFT',
      filledQuantityAtoms: '0',
      status: OrderStatus.Accepted,
      limitPriceMicros: '300000000',
    }
    const source = fixture({
      orders: [parent, pending],
      fills: template.snapshot.history.fills.map(({ value }) => value),
    })
    const standalone = ({ parentBrokerOrderId: _parent, ...order }: Order): Order => order
    let openRows: readonly Order[] = [standalone(profit), standalone(stop), pending]
    let openFailure: BrokerReadError | undefined
    const read: BrokerReadShape = {
      ...source.read,
      orders: (query) =>
        source.read.orders(query).pipe(
          Effect.flatMap((result) =>
            query?.status !== OrderCollection.Open
              ? Effect.succeed(result)
              : openFailure !== undefined
                ? Effect.fail(openFailure)
                : Effect.succeed({
                    value: openRows,
                    evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
                  }),
          ),
        ),
    }
    return {
      source,
      read,
      parent,
      profit,
      stop,
      pending,
      standalone,
      setOpen: (rows: readonly Order[]) => {
        openRows = rows
      },
      failOpen: (error: BrokerReadError | undefined) => {
        openFailure = error
      },
    }
  }

  const partialBracket = (symbol: string, shares: number, filled: number, side = OrderSide.Buy) => {
    const f = protectionFixture(OrderStatus.Held)
    const fill = observedBrokerSnapshotFixture(accountId, at, '2026-11-13T17:59:00.000Z').snapshot.history.fills[0]
      ?.value
    if (fill === undefined) throw new Error('Missing partial entry fill')
    const { filledAt: _filledAt, legs: _legs, ...base } = f.parent
    const quantityAtoms = (BigInt(shares) * quantityScale).toString()
    const filledQuantityAtoms = (BigInt(filled) * quantityScale).toString()
    const short = side === OrderSide.Sell
    const protection = {
      _tag: short ? 'EquityShortBracket' : 'Bracket',
      profitLimitPriceMicros: short ? '198000000' : '202000000',
      stopPriceMicros: short ? '202000000' : '198000000',
      stopLimitPriceMicros: short ? '202100000' : '197900000',
    } as const
    const parent = {
      ...base,
      symbol,
      side,
      quantityAtoms,
      filledQuantityAtoms,
      status: OrderStatus.PartiallyFilled,
      limitPriceMicros: '200000000',
    }
    const exit = { symbol, quantityAtoms, side: short ? OrderSide.Buy : OrderSide.Sell }
    const profit = {
      ...f.profit,
      ...exit,
      status: OrderStatus.Held,
      limitPriceMicros: protection.profitLimitPriceMicros,
    }
    const stop = {
      ...f.stop,
      ...exit,
      stopPriceMicros: protection.stopPriceMicros,
      limitPriceMicros: protection.stopLimitPriceMicros,
    }
    const source = (open: readonly Order[], legs: readonly Order[], direct = legs, entry: Order = parent) =>
      fixture({
        orders: [{ ...entry, legs }],
        openOrders: open.map(f.standalone),
        orderById: (id) => {
          const response = direct.find((leg) => leg.brokerOrderId === id)
          if (response === undefined) throw new Error('Unexpected partial bracket lookup')
          return f.standalone(response)
        },
        fills: [
          {
            ...fill,
            symbol,
            side,
            quantityAtoms: filledQuantityAtoms,
            cumulativeQuantityAtoms: filledQuantityAtoms,
            leavesQuantityAtoms: (BigInt(shares - filled) * quantityScale).toString(),
            orderStatus: OrderStatus.PartiallyFilled,
            type: TradeActivityType.PartialFill,
          },
        ],
      })
    return { source, parent, profit, stop, protection }
  }

  test.each([
    ['MU', 23, 15, OrderSide.Buy, ['profit', 'stop']],
    ['INTC', 318, 13, OrderSide.Buy, ['stop']],
    ['INTC', 318, 13, OrderSide.Buy, ['profit']],
    ['MU', 23, 15, OrderSide.Buy, []],
    ['MU', 23, 15, OrderSide.Sell, ['profit', 'stop']],
  ] as const)(
    'retains a partial %s entry (%i shares, %i filled, %s) and confirms only omitted held legs %j',
    async (symbol, shares, filled, side, omitted) => {
      const { source, parent, profit, stop, protection } = partialBracket(symbol, shares, filled, side)
      const legs = [profit, stop]
      const open = [parent, ...legs.filter((leg) => !omitted.some((id) => id === leg.brokerOrderId))]
      const { read, calls } = source(open, legs)
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          const capture = yield* makeBrokerObservationCapture()
          const cut = yield* capture(read, { generation: 1, startedAt: at }, 15_000)
          yield* validateObservedBrokerSnapshot(cut, accountId, at, config.maxAgeMs)
          expect(calls.filter((call) => call.startsWith('order:')).sort()).toEqual(omitted.map((id) => `order:${id}`))
          expect(cut.openOrders.value).toHaveLength(3)
          expect(cut.openOrders.value).toEqual(expect.arrayContaining([parent, profit, stop]))
          expect(cut.snapshot.history.orders.rows[0]?.value).toEqual({ ...parent, legs })
          const { orderEvents } = yield* Effect.fromResult(
            normalizeSnapshot(cut.snapshot, [
              {
                intentId: '1'.repeat(64),
                clientOrderId: parent.clientOrderId,
                symbol,
                quantityAtoms: parent.quantityAtoms,
                protection,
              },
            ]),
          )
          expect(orderEvents.map(({ order }) => order.status)).toEqual([
            ExecutionOrderStatus.PartiallyFilled,
            ExecutionOrderStatus.Pending,
            ExecutionOrderStatus.Pending,
          ])
        }),
      )
    },
  )

  test.each(['canceledAt', 'expiredAt', 'failedAt', 'replacedAt', 'filledAt'] as const)(
    'rejects partial bracket evidence with %s even when the detail matches history',
    async (field) => {
      const { source, parent, profit, stop } = partialBracket('MU', 23, 15)
      const terminal = { ...parent, [field]: at }
      for (const { read } of [
        source([terminal], [profit, stop], [profit, stop], terminal),
        source([parent], [{ ...profit, [field]: at }, stop]),
        source([parent], [profit, { ...stop, [field]: at }]),
      ]) {
        await run(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(at))
            const capture = yield* makeBrokerObservationCapture()
            const error = yield* capture(read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.flip)
            expect(error.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          }),
        )
      }
    },
  )

  test('rejects an unproven partial bracket even if the broker returns the requested order', async () => {
    const { source, parent, profit, stop } = partialBracket('MU', 23, 15)
    const legs = [profit, stop]
    const active = { ...profit, status: OrderStatus.New }
    const { updatedAt: _version, ...unversioned } = profit
    for (const { read } of [
      source([], legs),
      source([{ ...parent, filledQuantityAtoms: '14000000000' }], legs),
      source([parent], [active, stop]),
      source([parent, active], [active, stop]),
      source([parent], [unversioned, stop]),
      source([parent], [{ ...profit, side: OrderSide.Buy }, stop]),
      source([parent], [{ ...profit, limitPriceMicros: '197000000' }, stop]),
      source([parent], [{ ...profit, quantityAtoms: '15000000000' }, stop]),
      source([parent], [{ ...profit, symbol: 'INTC' }, stop]),
      source([parent], legs, [active, stop]),
      source([parent], legs, [{ ...profit, limitPriceMicros: '203000000' }, stop]),
      source([parent], legs, [profit, { ...stop, filledQuantityAtoms: '1' }]),
    ]) {
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
        }),
      )
    }
  })

  test.each([
    ['MU', 23, 15, 18, OrderSide.Buy, ['profit', 'stop']],
    ['INTC', 318, 13, 19, OrderSide.Buy, ['stop']],
    ['MU', 23, 15, 18, OrderSide.Sell, ['profit', 'stop']],
    ['MU', 23, 15, 18, OrderSide.Sell, ['profit']],
  ] as const)(
    'accepts in-flight PendingCancel on a partial %s entry (%i shares, %i->%i filled, %s) with omitted held legs %j',
    async (symbol, shares, initialFilled, finalFilled, side, omitted) => {
      const { source, parent, profit, stop } = partialBracket(symbol, shares, initialFilled, side)
      const legs = [profit, stop]
      const pendingParent: Order = {
        ...parent,
        status: OrderStatus.PendingCancel,
        filledQuantityAtoms: (BigInt(finalFilled) * quantityScale).toString(),
      }
      const open = [pendingParent, ...legs.filter((leg) => !omitted.some((id) => id === leg.brokerOrderId))]
      const { read, calls } = source(open, legs, legs, pendingParent)
      const pendingRead: BrokerReadShape = {
        ...read,
        fillActivities: (query) =>
          read.fillActivities(query).pipe(
            Effect.map((response) => ({
              ...response,
              value: {
                items: response.value.items.map((item) => ({
                  ...item,
                  quantityAtoms: pendingParent.filledQuantityAtoms,
                  cumulativeQuantityAtoms: pendingParent.filledQuantityAtoms,
                  leavesQuantityAtoms: (BigInt(shares - finalFilled) * quantityScale).toString(),
                  orderStatus: OrderStatus.PendingCancel,
                })),
              },
            })),
          ),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          const capture = yield* makeBrokerObservationCapture()
          const cut = yield* capture(pendingRead, { generation: 1, startedAt: at }, 15_000)
          yield* validateObservedBrokerSnapshot(cut, accountId, at, config.maxAgeMs)
          expect(calls.filter((call) => call.startsWith('order:')).sort()).toEqual(omitted.map((id) => `order:${id}`))
          expect(cut.openOrders.value).toHaveLength(3)
          expect(cut.openOrders.value).toEqual(expect.arrayContaining([pendingParent, profit, stop]))
          expect(cut.snapshot.history.orders.rows[0]?.value).toEqual({ ...pendingParent, legs })
        }),
      )
    },
  )

  test.each([
    [
      'zero-fill PendingCancel parent',
      (p: Order, profit: Order, stop: Order) => ({
        open: [{ ...p, status: OrderStatus.PendingCancel, filledQuantityAtoms: '0' }],
        entry: { ...p, status: OrderStatus.PendingCancel, filledQuantityAtoms: '0' },
        legs: [profit, stop],
      }),
      'Partial bracket parent fill quantity is not strictly between zero and order quantity',
    ],
    [
      'PendingCancel parent with canceledAt timestamp',
      (p: Order, profit: Order, stop: Order) => ({
        open: [{ ...p, status: OrderStatus.PendingCancel, canceledAt: at }],
        entry: { ...p, status: OrderStatus.PendingCancel, canceledAt: at },
        legs: [profit, stop],
      }),
      'Partial bracket parent carries terminal timestamps',
    ],
    [
      'partial bracket missing parent from open orders',
      (_p: Order, profit: Order, stop: Order) => ({
        open: [],
        entry: undefined,
        legs: [profit, stop],
      }),
      'Partial bracket parent is missing from open broker orders',
    ],
    [
      'partial bracket missing one dormant sibling in history',
      (p: Order, profit: Order) => ({
        open: [p],
        entry: undefined,
        legs: [profit],
      }),
      'Partial bracket is missing one of its two dormant protection children',
    ],
    [
      'partial bracket with canceled sibling in history',
      (p: Order, profit: Order, stop: Order) => ({
        open: [p],
        entry: undefined,
        legs: [profit, { ...stop, status: OrderStatus.Canceled }],
      }),
      'Partial bracket protection child is not held',
    ],
    [
      'partial bracket with terminal timestamp on dormant leg',
      (p: Order, profit: Order, stop: Order) => ({
        open: [p],
        entry: undefined,
        legs: [{ ...profit, canceledAt: at }, stop],
      }),
      'Partial bracket protection child carries terminal timestamps',
    ],
    [
      'partial bracket with unversioned dormant leg',
      (p: Order, profit: Order, stop: Order) => {
        const { updatedAt: _u, ...unversioned } = profit
        return { open: [p], entry: undefined, legs: [unversioned, stop] }
      },
      'Partial bracket protection child is missing updatedAt',
    ],
    [
      'partial bracket with invalid inverted short prices',
      (p: Order, profit: Order, stop: Order) => ({
        open: [{ ...p, side: OrderSide.Sell }],
        entry: { ...p, side: OrderSide.Sell },
        legs: [
          { ...profit, side: OrderSide.Buy, limitPriceMicros: '202000000' },
          { ...stop, side: OrderSide.Buy, stopPriceMicros: '198000000', limitPriceMicros: '197900000' },
        ],
      }),
      'Partial bracket dormant protection prices are invalid or crossed',
    ],
    [
      'partial bracket with mismatched child quantity',
      (p: Order, profit: Order, stop: Order) => ({
        open: [p],
        entry: undefined,
        legs: [{ ...profit, quantityAtoms: '15000000000' }, stop],
      }),
      'Partial bracket protection child terms do not match parent',
    ],
  ] as const)(
    'rejects %s with SnapshotRejected and precise diagnostic message',
    async (_label, build, expectedMessage) => {
      const { source, parent, profit, stop } = partialBracket('MU', 23, 15)
      const scenario = build(parent, profit, stop)
      const { read: baseRead } = source(scenario.open, scenario.legs, scenario.legs, scenario.entry ?? parent)
      const read: BrokerReadShape =
        (scenario.entry ?? parent).filledQuantityAtoms === '0'
          ? {
              ...baseRead,
              fillActivities: () =>
                Effect.sync(() => ({
                  value: { items: [] },
                  evidence: {
                    requestId: 'empty-fills',
                    status: 200,
                    contentHash: Result.getOrThrow(canonicalHashV1Result({ items: [] })),
                    observedAt: at,
                  },
                })),
            }
          : baseRead
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(failure.message).toBe(expectedMessage)
        }),
      )
    },
  )

  test.each([
    ['profit', 'take-profit'],
    ['stop', 'stop'],
  ] as const)(
    'converts HTTP 404 NotFound for disappeared held %s leg into retryable SnapshotRejected',
    async (missingId, legRole) => {
      const { source, parent, profit, stop } = partialBracket('MU', 23, 15)
      const legs = [profit, stop]
      const { read } = source([parent, ...legs.filter((leg) => leg.brokerOrderId !== missingId)], legs)
      const disappearingRead: BrokerReadShape = {
        ...read,
        orderById: (id) =>
          id === missingId
            ? Effect.fail(
                new BrokerReadError({
                  operation: 'order-by-id',
                  kind: BrokerReadErrorKind.NotFound,
                  message: `order ${id} not found`,
                  retryable: false,
                  status: 404,
                }),
              )
            : read.orderById(id),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(disappearingRead, { generation: 1, startedAt: at }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(failure.retryable).toBe(true)
          expect(failure.message).toBe(`Held broker ${legRole} disappeared before individual readback`)
        }),
      )
    },
  )

  test.each([
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, status: OrderStatus.New })],
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, status: OrderStatus.Canceled, canceledAt: at })],
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, limitPriceMicros: '203000000' })],
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, quantityAtoms: '15000000000' })],
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, side: OrderSide.Buy })],
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, clientOrderId: 'contradictory-client' })],
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, parentBrokerOrderId: 'contradictory-parent' })],
    ['profit', 'take-profit', (leg: Order) => ({ ...leg, legs: [leg] })],
    ['stop', 'stop', (leg: Order) => ({ ...leg, status: OrderStatus.New })],
    ['stop', 'stop', (leg: Order) => ({ ...leg, status: OrderStatus.Canceled, canceledAt: at })],
    ['stop', 'stop', (leg: Order) => ({ ...leg, stopPriceMicros: '197000000' })],
    ['stop', 'stop', (leg: Order) => ({ ...leg, filledQuantityAtoms: '1000000000' })],
    ['stop', 'stop', (leg: Order) => ({ ...leg, parentBrokerOrderId: 'contradictory-parent' })],
  ] as const)(
    'rejects directly-read contradictory held %s child with exact role message (%#)',
    async (legId, legRole, mutate) => {
      const { source, parent, profit, stop } = partialBracket('MU', 23, 15)
      const legs = [profit, stop]
      const mutated = mutate(legs.find((leg) => leg.brokerOrderId === legId)!)
      const direct = legs.map((leg) => (leg.brokerOrderId === legId ? mutated : leg))
      const { read: baseRead } = source([parent, ...legs.filter((leg) => leg.brokerOrderId !== legId)], legs, direct)
      const read: BrokerReadShape =
        mutated.parentBrokerOrderId === 'contradictory-parent'
          ? {
              ...baseRead,
              orderById: () =>
                Effect.sync(() => ({
                  value: mutated,
                  evidence: {
                    requestId: 'contradictory-parent-readback',
                    status: 200,
                    contentHash: Result.getOrThrow(canonicalHashV1Result(mutated)),
                    observedAt: at,
                  },
                })),
            }
          : baseRead
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(failure.message).toBe(`Held broker ${legRole} differs from the complete broker history`)
        }),
      )
    },
  )

  test('Black Friday: a filled GOOGL short bracket does not hide either live DAY child', async () => {
    const checkedAt = '2026-11-27T16:28:02.379Z'
    const fillAt = '2026-11-27T15:02:09.000Z'
    const template = observedBrokerSnapshotFixture(accountId, checkedAt, fillAt)
    const parent = template.snapshot.history.orders.rows[0]?.value
    const fill = template.snapshot.history.fills[0]?.value
    if (parent === undefined || fill === undefined) throw new Error('Expected broker fill fixture')
    const positionQuantity = '103000000000'
    const f = protectionFixture()
    const profit: Order = {
      ...f.profit,
      symbol: 'GOOGL',
      side: OrderSide.Buy,
      quantityAtoms: positionQuantity,
      limitPriceMicros: '261810000',
      createdAt: fillAt,
      submittedAt: fillAt,
      updatedAt: fillAt,
      observedAt: checkedAt,
    }
    const stop: Order = {
      ...profit,
      brokerOrderId: f.stop.brokerOrderId,
      clientOrderId: f.stop.clientOrderId,
      orderType: OrderType.StopLimit,
      stopPriceMicros: '275310000',
      limitPriceMicros: '275580000',
    }
    const bracket: Order = {
      ...parent,
      symbol: 'GOOGL',
      side: OrderSide.Sell,
      quantityAtoms: positionQuantity,
      filledQuantityAtoms: positionQuantity,
      filledAveragePriceMicros: '271025500',
      limitPriceMicros: '270810000',
      orderClass: OrderClass.Bracket,
      timeInForce: TimeInForce.Day,
      legs: [profit, stop],
    }
    const source = fixture({
      orders: [bracket],
      fills: [
        {
          ...fill,
          symbol: 'GOOGL',
          side: OrderSide.Sell,
          quantityAtoms: positionQuantity,
          cumulativeQuantityAtoms: positionQuantity,
          priceAtoms: '271025500000',
        },
      ],
    })
    const connection = Result.getOrThrow(
      decodeBrokerConnection({
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        baseUrl: alpacaSandboxBaseUrl,
        expectedAccountId: accountId,
        key: Redacted.make('key'),
        secret: Redacted.make('secret'),
        proxyUrl: 'http://proxy.test:3128',
        operationTimeoutMs: 15_000,
        retryAttempts: 2,
      }),
    )
    const read: BrokerReadShape = {
      ...source.read,
      orders: (query) =>
        source.read.orders(query).pipe(
          Effect.map((response) =>
            query?.status !== OrderCollection.Open
              ? response
              : {
                  ...response,
                  value:
                    ordersUrl(connection, query).searchParams.get('nested') === 'false'
                      ? [f.standalone(profit), f.standalone(stop)]
                      : [],
                },
          ),
        ),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        const snapshot = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
        expect(snapshot.openOrders.value).toEqual([profit, stop])
        expect(snapshot.snapshot.history.orders.rows[0]?.value).toEqual(bracket)
      }),
    )
  })

  test('retains both protective children and every unrelated open order without another broker request', async () => {
    const f = protectionFixture()
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const value = yield* capture(f.read, { generation: 1, startedAt: at }, 15_000)
        expect(value.openOrders.value).toEqual([f.profit, f.stop, f.pending])
        expect(value.snapshot.history.orders.rows.map(({ value }) => value)).toEqual([f.parent, f.pending])
        expect(f.source.calls.filter((call) => call.startsWith('orders:') && call.includes('"status":"open"'))).toEqual(
          ['orders:{"status":"open","limit":500}'],
        )
        const requests = f.source.calls.length
        const projected = yield* makeProjectedBrokerRead(f.read).pipe(
          Effect.provideService(BrokerObservations, {
            read: Effect.succeed(value),
            readState: Effect.succeed(value),
            readForSubmit: () => Effect.succeed(value),
            readForReconciliation: forReconciliation(Effect.succeed(value)),
            invalidate: Effect.void,
          }),
        )
        const projection = projected.projection
        if (projection === undefined) throw new Error('Missing broker projection')
        expect((yield* projection.submissionSnapshot('candidate')).openOrders).toEqual(value.openOrders)
        expect((yield* projected.orders({ status: OrderCollection.Open, limit: 1 })).value).toEqual([f.profit])
        expect((yield* projected.orders({ status: OrderCollection.Open, limit: 10 })).value).toEqual([
          f.profit,
          f.stop,
          f.pending,
        ])
        expect(f.source.calls.length).toBe(requests)
      }),
    )
  })

  test('retains both working brackets when a flat profit order has nanosecond precision', async () => {
    const f = protectionFixture(OrderStatus.Held)
    const observedAt = at
    const nested = {
      createdAt: '2026-11-13T15:33:13.903082Z',
      updatedAt: '2026-11-13T15:33:14.316345Z',
      submittedAt: '2026-11-13T15:33:14.315825Z',
    }
    const precise = {
      createdAt: '2026-11-13T15:33:13.903082453Z',
      updatedAt: '2026-11-13T15:33:14.316344546Z',
      submittedAt: '2026-11-13T15:33:14.315825334Z',
    }
    const template = observedBrokerSnapshotFixture(accountId, observedAt, nested.createdAt).snapshot.history
    const parents = ['QQQ', 'SMH'].map((symbol) => ({
      ...f.parent,
      symbol,
      assetId: symbol,
      observedAt,
      brokerOrderId: symbol,
      clientOrderId: symbol,
      createdAt: nested.createdAt,
      submittedAt: nested.createdAt,
      updatedAt: nested.submittedAt,
      filledAt: nested.submittedAt,
      legs: [f.profit, f.stop].map((leg) => ({
        ...leg,
        ...nested,
        symbol,
        assetId: symbol,
        observedAt,
        brokerOrderId: symbol + leg.brokerOrderId,
        clientOrderId: symbol + leg.clientOrderId,
        parentBrokerOrderId: symbol,
      })),
    }))
    const legs = parents.flatMap((parent) => parent.legs)
    const poll = (qqq: Partial<Order>) => {
      const source = fixture({
        orders: parents,
        fills: parents.map(({ symbol }) => ({
          ...template.fills[0]!.value,
          symbol,
          brokerOrderId: symbol,
          activityId: symbol,
          transactionTime: nested.submittedAt,
        })),
        openOrders: parents.map(({ symbol, legs }) => ({
          ...f.standalone(legs[0]!),
          ...(symbol === 'QQQ' ? qqq : {}),
        })),
        orderById: (id) => f.standalone(legs.find((leg) => leg.brokerOrderId === id)!),
      })
      return run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(observedAt))
          const capture = yield* makeBrokerObservationCapture()
          return yield* capture(source.read, { generation: 1, startedAt: observedAt }, 15_000).pipe(Effect.result)
        }),
      )
    }
    const value = Result.getOrThrow(await poll(precise))
    expect(value.snapshot.history.orders.rows.map(({ value }) => value)).toEqual(parents)
    expect(value.openOrders.value).toEqual([
      { ...parents[0]!.legs[0]!, ...precise },
      parents[1]!.legs[0]!,
      parents[0]!.legs[1]!,
      parents[1]!.legs[1]!,
    ])
    expect(Result.isSuccess(decodeObservedBrokerSnapshot(value))).toBe(true)
    for (const change of [
      { updatedAt: '2026-11-13T15:33:14.316344499Z' },
      { parentBrokerOrderId: 'SMH' },
      { limitPriceMicros: '202010000' },
      { status: OrderStatus.Canceled },
      { filledQuantityAtoms: '1' },
    ]) {
      const result = await poll({ ...precise, ...change })
      if (Result.isSuccess(result)) throw new Error('Accepted conflicting protection evidence')
      expect(result.failure).toMatchObject({
        operation: 'preflight',
        kind: BrokerReadErrorKind.Timeout,
        retryable: true,
      })
      expect(brokerPollFailureAnnotations(result.failure)).toEqual({
        'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
        'broker.snapshot_failure_reason':
          'updatedAt' in change ? 'OpenProtectionChildTimeMismatch' : 'OpenProtectionChildConflict',
      })
    }
  })

  test('requires exact timestamps on unrelated orders, nested legs and duplicate aliases', async () => {
    const f = protectionFixture()
    const updatedAt = '2026-11-13T17:59:00.000000123Z'
    const flatProfit = { ...f.standalone(f.profit), updatedAt }
    for (const [orders, reason] of [
      [[f.parent, { ...f.pending, updatedAt }], 'OpenOrderHistoryRejected'],
      [[{ ...f.parent, legs: [{ ...f.profit, updatedAt }, f.stop] }, f.pending], 'OpenProtectionChildTimeMismatch'],
      [[f.parent, flatProfit, f.pending], 'OpenOrderHistoryRejected'],
    ] as const) {
      f.setOpen(orders)
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(f.read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.flip)
          expect(brokerPollFailureAnnotations(failure)).toEqual({
            'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
            'broker.snapshot_failure_reason': reason,
          })
        }),
      )
    }
  })

  test('retains a held bracket stop omitted from the open list only after an exact individual readback', async () => {
    const f = protectionFixture(OrderStatus.Held)
    f.setOpen([f.standalone(f.profit), f.pending])
    const confirmedAt = '2026-11-13T18:00:00.001Z'
    const individual = { ...f.standalone(f.stop), observedAt: confirmedAt }
    const requested: string[] = []
    const read: BrokerReadShape = {
      ...f.read,
      orderById: (id) =>
        Effect.gen(function* () {
          requested.push(id)
          yield* TestClock.setTime(Date.parse(confirmedAt))
          return {
            value: individual,
            evidence: {
              requestId: 'confirmed-held-stop',
              status: 200,
              observedAt: confirmedAt,
              contentHash: Result.getOrThrow(canonicalHashV1Result(individual)),
            },
          }
        }),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const value = yield* capture(read, { generation: 1, startedAt: at }, 15_000)
        expect(requested).toEqual([f.stop.brokerOrderId])
        expect(value.completedAt).toBe(confirmedAt)
        expect(value.openOrders.value).toEqual([f.profit, f.pending, { ...f.stop, observedAt: confirmedAt }])
      }),
    )
  })

  test.each([
    {
      label: 'observed INTC nested microsecond versus direct nanosecond representations',
      // Derived from the post-terminal 2026-12-07 15:48Z provider read of the same INTC stop
      // replayed as its held zero-fill lifecycle (historical raw held timestamps were not retained).
      nested: {
        createdAt: '2026-12-07T15:25:09.28267Z',
        submittedAt: '2026-12-07T15:25:09.319038Z',
        updatedAt: '2026-12-07T15:25:12.894626Z',
      },
      direct: {
        createdAt: '2026-12-07T15:25:09.28267039Z',
        submittedAt: '2026-12-07T15:25:09.319038113Z',
        updatedAt: '2026-12-07T15:25:12.894626027Z',
      },
    },
    {
      label: 'half-up microsecond rounding and second rollover on direct nanosecond timestamps',
      nested: {
        createdAt: '2026-12-07T15:25:10Z',
        submittedAt: '2026-12-07T15:25:09.893403Z',
        updatedAt: '2026-12-07T15:25:12.893403Z',
      },
      direct: {
        createdAt: '2026-12-07T15:25:09.9999995Z',
        submittedAt: '2026-12-07T15:25:09.89340256Z',
        updatedAt: '2026-12-07T15:25:12.893402500Z',
      },
    },
    {
      label: 'trimmed coarse trailing zeros matching padded direct representation',
      nested: {
        createdAt: '2026-12-07T15:25:09.28267Z',
        submittedAt: '2026-12-07T15:25:09Z',
        updatedAt: '2026-12-07T15:25:12.894620Z',
      },
      direct: {
        createdAt: '2026-12-07T15:25:09.282670Z',
        submittedAt: '2026-12-07T15:25:09.000000Z',
        updatedAt: '2026-12-07T15:25:12.89462Z',
      },
    },
  ])(
    'reconciles a filled 4-partial INTC bracket held stop across verified timestamp precision differences ($label)',
    async ({ nested, direct }) => {
      const checkedAt = '2026-12-07T15:25:15.000Z'
      const confirmedAt = '2026-12-07T15:25:15.001Z'
      const template = observedBrokerSnapshotFixture(accountId, checkedAt, nested.createdAt)
      const baseParent = template.snapshot.history.orders.rows[0]?.value
      const baseFill = template.snapshot.history.fills[0]?.value
      if (baseParent === undefined || baseFill === undefined) throw new Error('Expected broker fill fixture')
      const { filledAt: _filledAt, filledAveragePriceMicros: _filledPrice, ...base } = baseParent
      const quantityAtoms = '329000000000'
      const profit: Order = {
        ...base,
        brokerOrderId: 'intc-profit',
        parentBrokerOrderId: 'intc-parent',
        clientOrderId: 'intc-profit-client',
        symbol: 'INTC',
        side: OrderSide.Sell,
        quantityAtoms,
        filledQuantityAtoms: '0',
        orderClass: OrderClass.Bracket,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        status: OrderStatus.New,
        limitPriceMicros: '21500000',
        ...nested,
      }
      const stop: Order = {
        ...profit,
        brokerOrderId: 'intc-stop',
        clientOrderId: 'intc-stop-client',
        orderType: OrderType.StopLimit,
        status: OrderStatus.Held,
        stopPriceMicros: '20500000',
        limitPriceMicros: '20480000',
      }
      const parent: Order = {
        ...baseParent,
        brokerOrderId: 'intc-parent',
        clientOrderId: 'intc-parent-client',
        symbol: 'INTC',
        side: OrderSide.Buy,
        quantityAtoms,
        filledQuantityAtoms: quantityAtoms,
        filledAveragePriceMicros: '21000000',
        limitPriceMicros: '21050000',
        orderClass: OrderClass.Bracket,
        timeInForce: TimeInForce.Day,
        createdAt: '2026-12-07T15:25:09.28267Z',
        submittedAt: '2026-12-07T15:25:09.319038Z',
        updatedAt: '2026-12-07T15:25:12.894626Z',
        filledAt: '2026-12-07T15:25:12.894626Z',
        legs: [profit, stop],
      }
      const partials: readonly FillActivity[] = [
        {
          ...baseFill,
          activityId: '20261207102509100::intc-1',
          brokerOrderId: parent.brokerOrderId,
          symbol: 'INTC',
          side: OrderSide.Buy,
          quantityAtoms: '100000000000',
          cumulativeQuantityAtoms: '100000000000',
          leavesQuantityAtoms: '229000000000',
          priceAtoms: '21000000000',
          transactionTime: '2026-12-07T15:25:09.100000Z',
        },
        {
          ...baseFill,
          activityId: '20261207102510200::intc-2',
          brokerOrderId: parent.brokerOrderId,
          symbol: 'INTC',
          side: OrderSide.Buy,
          quantityAtoms: '100000000000',
          cumulativeQuantityAtoms: '200000000000',
          leavesQuantityAtoms: '129000000000',
          priceAtoms: '21000000000',
          transactionTime: '2026-12-07T15:25:10.200000Z',
        },
        {
          ...baseFill,
          activityId: '20261207102511300::intc-3',
          brokerOrderId: parent.brokerOrderId,
          symbol: 'INTC',
          side: OrderSide.Buy,
          quantityAtoms: '100000000000',
          cumulativeQuantityAtoms: '300000000000',
          leavesQuantityAtoms: '29000000000',
          priceAtoms: '21000000000',
          transactionTime: '2026-12-07T15:25:11.300000Z',
        },
        {
          ...baseFill,
          activityId: '20261207102512894::intc-4',
          brokerOrderId: parent.brokerOrderId,
          symbol: 'INTC',
          side: OrderSide.Buy,
          quantityAtoms: '29000000000',
          cumulativeQuantityAtoms: quantityAtoms,
          leavesQuantityAtoms: '0',
          priceAtoms: '21000000000',
          transactionTime: '2026-12-07T15:25:12.894626Z',
        },
      ]
      const { parentBrokerOrderId: _profitParent, ...flatProfit } = profit
      const { parentBrokerOrderId: _stopParent, ...directStopBase } = stop
      const directStop: Order = { ...directStopBase, ...direct, observedAt: confirmedAt }
      const source = fixture({ orders: [parent], fills: partials })
      const requested: string[] = []
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          source.read.orders(query).pipe(
            Effect.map((response) =>
              query?.status !== OrderCollection.Open
                ? response
                : {
                    value: [flatProfit],
                    evidence: {
                      ...response.evidence,
                      contentHash: Result.getOrThrow(canonicalHashV1Result([flatProfit])),
                    },
                  },
            ),
          ),
        orderById: (id) =>
          Effect.gen(function* () {
            requested.push(id)
            yield* TestClock.setTime(Date.parse(confirmedAt))
            return {
              value: directStop,
              evidence: {
                requestId: 'confirmed-intc-held-stop',
                status: 200,
                observedAt: confirmedAt,
                contentHash: Result.getOrThrow(canonicalHashV1Result(directStop)),
              },
            }
          }),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkedAt))
          const capture = yield* makeBrokerObservationCapture()
          const value = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
          expect(requested).toEqual([stop.brokerOrderId])
          expect(value.completedAt).toBe(confirmedAt)
          expect(value.openOrders.value).toEqual([profit, { ...directStop, parentBrokerOrderId: parent.brokerOrderId }])
          expect(Result.isSuccess(decodeObservedBrokerSnapshot(value))).toBe(true)
          expect(
            Result.isSuccess(
              yield* validateObservedBrokerSnapshot(value, accountId, confirmedAt, config.maxAgeMs).pipe(Effect.result),
            ),
          ).toBe(true)
        }),
      )
    },
  )

  test.each([
    ['status changed', { status: OrderStatus.New }],
    ['limit price changed', { limitPriceMicros: '197800000' }],
    ['stop price changed', { stopPriceMicros: '198100000' }],
    ['parent lineage changed', { parentBrokerOrderId: 'different-parent' }],
    ['broker order ID changed', { brokerOrderId: 'different-stop' }],
    ['client order ID changed', { clientOrderId: 'different-client' }],
    ['order class changed', { orderClass: OrderClass.OneCancelsOther }],
    ['order type changed', { orderType: OrderType.Limit }],
    ['side changed', { side: OrderSide.Buy }],
    ['quantity changed', { quantityAtoms: '900000000' }],
    ['filled quantity changed', { filledQuantityAtoms: '100000000' }],
    ['time in force changed', { timeInForce: TimeInForce.GoodUntilCanceled }],
    ['extended hours changed', { extendedHours: true }],
    ['updatedAt rounds to next microsecond (+500ns)', { updatedAt: '2026-11-13T17:59:00.000000500Z' }],
    ['updatedAt rounds to prior microsecond (-501ns)', { updatedAt: '2026-11-13T17:58:59.999999499Z' }],
    ['updatedAt newer by 1us with nanoseconds', { updatedAt: '2026-11-13T17:59:00.000001027Z' }],
    ['updatedAt newer by 1us coarse', { updatedAt: '2026-11-13T17:59:00.000001Z' }],
    ['updatedAt stale by 1us coarse', { updatedAt: '2026-11-13T17:58:59.999999Z' }],
    ['createdAt rounds to different microsecond', { createdAt: '2026-11-13T17:59:00.000000500Z' }],
    ['submittedAt changed by 1us', { submittedAt: '2026-11-13T17:59:00.000001Z' }],
    ['updatedAt absent on direct readback', { updatedAt: undefined }],
    ['submittedAt absent on direct readback', { submittedAt: undefined }],
    ['newly present filledAt on direct readback', { filledAt: '2026-11-13T17:59:00.000000027Z' }],
    ['newly present canceledAt on direct readback', { canceledAt: '2026-11-13T17:59:00.000000027Z' }],
    ['malformed calendar updatedAt', { updatedAt: '2026-02-30T17:59:00Z' }],
  ] as const)('rejects a changed held stop readback (%s)', async (_label, change) => {
    const f = protectionFixture(OrderStatus.Held)
    f.setOpen([f.standalone(f.profit), f.pending])
    const base = f.standalone(f.stop)
    const individual = Object.fromEntries(
      Object.entries({ ...base, ...change }).filter(([, fieldValue]) => fieldValue !== undefined),
    ) as unknown as Order
    const read: BrokerReadShape = {
      ...f.read,
      orderById: () =>
        Effect.succeed({
          value: individual,
          evidence: {
            requestId: 'changed-held-stop',
            status: 200,
            observedAt: at,
            contentHash: Result.getOrThrow(canonicalHashV1Result(individual)),
          },
        }),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const result = yield* capture(read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.result)
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(result.failure.message).toBe('Held broker stop differs from the complete broker history')
        }
      }),
    )
  })

  test('rejects two unequal full-precision nanosecond timestamps on a held stop readback', async () => {
    const f = protectionFixture(OrderStatus.Held)
    const fineStop: Order = { ...f.stop, updatedAt: '2026-11-13T17:59:00.894626027Z' }
    const parentWithFineStop: Order = { ...f.parent, legs: [f.profit, fineStop] }
    const source = fixture({
      orders: [parentWithFineStop, f.pending],
      fills: observedBrokerSnapshotFixture(accountId, at, '2026-11-13T17:59:00.000Z').snapshot.history.fills.map(
        ({ value }) => value,
      ),
    })
    const openRows = [f.standalone(f.profit), f.pending]
    const directStop: Order = { ...f.standalone(fineStop), updatedAt: '2026-11-13T17:59:00.894626028Z' }
    const read: BrokerReadShape = {
      ...source.read,
      orders: (query) =>
        source.read.orders(query).pipe(
          Effect.map((result) =>
            query?.status !== OrderCollection.Open
              ? result
              : {
                  value: openRows,
                  evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
                },
          ),
        ),
      orderById: () =>
        Effect.succeed({
          value: directStop,
          evidence: {
            requestId: 'unequal-nanos-held-stop',
            status: 200,
            observedAt: at,
            contentHash: Result.getOrThrow(canonicalHashV1Result(directStop)),
          },
        }),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const result = yield* capture(read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.result)
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(result.failure.message).toBe('Held broker stop differs from the complete broker history')
        }
      }),
    )
  })

  test('rejects a held stop without a provider version before invoking orderById', async () => {
    const f = protectionFixture(OrderStatus.Held)
    const { updatedAt: _missingVersion, ...versionlessStop } = f.stop
    const parentWithoutStopVersion: Order = { ...f.parent, legs: [f.profit, versionlessStop] }
    const source = fixture({
      orders: [parentWithoutStopVersion, f.pending],
      fills: observedBrokerSnapshotFixture(accountId, at, '2026-11-13T17:59:00.000Z').snapshot.history.fills.map(
        ({ value }) => value,
      ),
    })
    let lookups = 0
    const openRows = [f.standalone(f.profit), f.pending]
    const read: BrokerReadShape = {
      ...source.read,
      orders: (query) =>
        source.read.orders(query).pipe(
          Effect.map((result) =>
            query?.status !== OrderCollection.Open
              ? result
              : {
                  value: openRows,
                  evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
                },
          ),
        ),
      orderById: () =>
        Effect.sync(() => {
          lookups += 1
        }).pipe(Effect.andThen(Effect.die('unexpected versionless held stop lookup'))),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const result = yield* capture(read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.result)
        expect(Result.isFailure(result) && result.failure.pollFailureReason).toBe(
          BrokerPollFailureReason.SnapshotRejected,
        )
        expect(lookups).toBe(0)
      }),
    )
  })

  test('does not read a held stop individually when its sibling is also missing', async () => {
    const f = protectionFixture(OrderStatus.Held)
    f.setOpen([f.pending])
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const result = yield* capture(f.read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.result)
        expect(Result.isFailure(result) && result.failure.pollFailureReason).toBe(
          BrokerPollFailureReason.SnapshotRejected,
        )
      }),
    )
  })

  test('preserves nested lineage and collapses only an identical standalone child alias', async () => {
    const f = protectionFixture()
    f.setOpen([f.parent, f.standalone(f.profit), f.pending])
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const value = yield* capture(f.read, { generation: 1, startedAt: at }, 15_000)
        expect(value.openOrders.value).toEqual([f.profit, f.stop, f.pending])
        expect(value.openOrders.value.every((order) => order.legs === undefined)).toBe(true)
        expect(value.snapshot.history.orders.rows[0]?.value).toEqual(f.parent)
      }),
    )
  })

  test.each([
    'missing-child',
    'changed-price',
    'wrong-parent',
    'duplicate-root',
    'duplicate-nested',
    'duplicate-client',
    'full-page',
    'nested-overflow',
  ] as const)('rejects an unproven open-order cut: %s', async (changed) => {
    const f = protectionFixture()
    const rows: readonly Order[] =
      changed === 'missing-child'
        ? [f.profit, f.pending]
        : changed === 'changed-price'
          ? [f.profit, { ...f.stop, stopPriceMicros: '197000000' }, f.pending]
          : changed === 'wrong-parent'
            ? [{ ...f.profit, parentBrokerOrderId: 'different-parent' }, f.stop, f.pending]
            : changed === 'duplicate-root'
              ? [f.profit, f.profit, f.stop, f.pending]
              : changed === 'duplicate-nested'
                ? [{ ...f.parent, legs: [f.profit, f.profit] }, f.pending]
                : changed === 'duplicate-client'
                  ? [f.profit, f.stop, { ...f.pending, clientOrderId: f.profit.clientOrderId }]
                  : changed === 'full-page'
                    ? Array.from({ length: 500 }, (_, i) => ({
                        ...f.pending,
                        brokerOrderId: `open-${i}`,
                        clientOrderId: `open-client-${i}`,
                      }))
                    : [
                        f.parent,
                        ...Array.from({ length: 497 }, (_, i) => ({
                          ...f.pending,
                          brokerOrderId: `open-${i}`,
                          clientOrderId: `open-client-${i}`,
                        })),
                      ]
    f.setOpen(rows)
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const failure = yield* capture(f.read, { generation: 1, startedAt: at }, 15_000).pipe(Effect.flip)
        expect(failure.kind).toBe(BrokerReadErrorKind.Timeout)
        expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
        expect(f.source.calls.filter((call) => call.includes('"status":"open"'))).toHaveLength(1)
      }),
    )
  })

  test('a failed open-order read stays unavailable and prevents reuse of the prior complete history', async () => {
    const f = protectionFixture()
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        yield* capture(f.read, { generation: 1, startedAt: at }, 15_000)
        const failed = new BrokerReadError({
          operation: 'orders',
          kind: BrokerReadErrorKind.Timeout,
          retryable: true,
          message: 'open orders failed',
        })
        f.failOpen(failed)
        yield* TestClock.adjust(1)
        expect(
          yield* capture(f.read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000).pipe(Effect.flip),
        ).toBe(failed)
        f.failOpen(undefined)
        f.source.calls.length = 0
        yield* TestClock.adjust(1)
        const refreshed = yield* capture(f.read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
        expect(refreshed.openOrders.value).toEqual([f.profit, f.stop, f.pending])
        expect(f.source.calls.filter((call) => call.includes('"status":"all"'))).toHaveLength(2)
      }),
    )
  })

  const pollNow = (
    capture: Effect.Success<ReturnType<typeof makeBrokerObservationCapture>>,
    read: BrokerReadShape,
    generation: number,
    timeoutMs = 15_000,
  ) => Effect.flatMap(currentUtcInstant, (startedAt) => capture(read, { generation, startedAt }, timeoutMs))

  const drive = <A, E>(ms: number, effect: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.forkChild(effect, { startImmediately: true }), (fiber) =>
      TestClock.adjust(ms).pipe(Effect.andThen(Fiber.join(fiber))),
    )

  test('brackets openOrders after initial multi-page history and on warm reuse without calling it in generic reconciliation', async () => {
    const f = protectionFixture()
    const cancelAt = '2026-11-13T18:00:02.000Z'
    const cancelAtMs = Date.parse(cancelAt)
    const profitCanceled: Order = {
      ...f.profit,
      status: OrderStatus.Canceled,
      canceledAt: cancelAt,
      updatedAt: cancelAt,
    }
    const baseMs = Date.parse(f.parent.submittedAt ?? at)
    const fillers: readonly Order[] = Array.from({ length: 500 }, (_, i) => ({
      ...f.pending,
      brokerOrderId: `filler-${i}`,
      clientOrderId: `filler-c-${i}`,
      status: OrderStatus.Canceled,
      submittedAt: new Date(baseMs - (i + 1) * 1_000).toISOString(),
    }))
    const events: string[] = []
    let allCalls = 0
    let openCalls = 0
    let midInFlight = 0
    let maxMidInFlight = 0
    const trackMid = <A, E>(name: string, delayMs: number, effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        events.push(`start:${name}`)
        maxMidInFlight = Math.max(maxMidInFlight, ++midInFlight)
        yield* Effect.sleep(delayMs)
        const result = yield* effect
        midInFlight -= 1
        events.push(`end:${name}`)
        return result
      })
    const withRows = (result: ReadResult<readonly Order[]>, value: readonly Order[]): ReadResult<readonly Order[]> => ({
      value,
      evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(value)) },
    })
    const read: BrokerReadShape = {
      ...f.source.read,
      account: trackMid('account', 100, f.source.read.account),
      positions: trackMid('positions', 150, f.source.read.positions),
      orders: (query) => {
        if (query?.status === OrderCollection.Open) {
          openCalls += 1
          return trackMid(
            'openOrders',
            400,
            Effect.gen(function* () {
              const rows =
                (yield* Clock.currentTimeMillis) >= cancelAtMs
                  ? [f.standalone(f.stop)]
                  : [f.standalone(f.profit), f.standalone(f.stop)]
              return withRows(yield* f.source.read.orders(query), rows)
            }),
          )
        }
        return Effect.gen(function* () {
          const call = ++allCalls
          events.push(`start:all-${call}`)
          yield* Effect.sleep(call === 1 ? 3_000 : call === 2 ? 2_000 : 500)
          const parent: Order = {
            ...f.parent,
            legs: [(yield* Clock.currentTimeMillis) >= cancelAtMs ? profitCanceled : f.profit, f.stop],
          }
          const eligible = [parent, ...fillers].filter(
            (o) => query?.until === undefined || (o.submittedAt ?? '') < query.until,
          )
          const result = withRows(
            yield* f.source.read.orders(query),
            eligible.slice(0, eligible[0] === parent ? 498 : 500),
          )
          events.push(`end:all-${call}`)
          return result
        })
      },
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const cold = yield* drive(10_000, pollNow(capture, read, 1, 30_000))
        expect(Date.parse(cold.completedAt) - Date.parse(at)).toBe(5_900)
        expect([openCalls, allCalls, maxMidInFlight]).toEqual([1, 4, 3])
        expect(events.indexOf('end:all-2')).toBeLessThan(events.indexOf('start:openOrders'))
        expect(events.indexOf('end:openOrders')).toBeLessThan(events.indexOf('start:all-3'))
        expect(cold.openOrders.value.map((o) => [o.brokerOrderId, o.parentBrokerOrderId])).toEqual([
          [f.stop.brokerOrderId, f.parent.brokerOrderId],
        ])
        expect(Result.isSuccess(decodeObservedBrokerSnapshot(cold))).toBe(true)
        expect(
          Result.isSuccess(
            yield* validateObservedBrokerSnapshot(cold, accountId, yield* currentUtcInstant, config.maxAgeMs).pipe(
              Effect.result,
            ),
          ),
        ).toBe(true)

        events.length = 0
        maxMidInFlight = 0
        const warmStart = yield* Clock.currentTimeMillis
        const warm = yield* drive(2_000, pollNow(capture, read, 2, 30_000))
        expect(Date.parse(warm.completedAt) - warmStart).toBe(900)
        expect([openCalls, allCalls, maxMidInFlight]).toEqual([2, 6, 3])
        expect(events.indexOf('end:openOrders')).toBeLessThan(events.indexOf('start:all-5'))
        expect(warm.openOrders.value.map((o) => o.brokerOrderId)).toEqual([f.stop.brokerOrderId])

        expect(
          (yield* drive(5_000, readStableBrokerSnapshot(read, currentUtcInstant))).history.orders.rows,
        ).toHaveLength(501)
        expect(openCalls).toBe(2)
      }),
    )
  })

  test('fails closed when a protection child cancels mid-bracket on cold or warm cuts or disagrees with canceled history', async () => {
    const cancelAt = '2026-11-13T18:00:02.000Z'
    const makeScenario = (onCall: (kind: 'all' | 'open', allCalls: number) => void) => {
      const f = protectionFixture()
      const profitCanceled: Order = {
        ...f.profit,
        status: OrderStatus.Canceled,
        canceledAt: cancelAt,
        updatedAt: cancelAt,
      }
      let profit = f.profit
      const allCount = () => f.source.calls.filter((c) => c.includes('"status":"all"')).length
      const read: BrokerReadShape = {
        ...f.read,
        orders: (q) =>
          Effect.suspend(() => {
            const isOpen = q?.status === OrderCollection.Open
            const rows: readonly Order[] = [{ ...f.parent, legs: [profit, f.stop] }, f.pending]
            const effect = isOpen ? f.read.orders(q) : f.read.orders(q).pipe(Effect.map((r) => ({ ...r, value: rows })))
            return Effect.tap(effect, () => Effect.sync(() => onCall(isOpen ? 'open' : 'all', allCount())))
          }),
      }
      return {
        f,
        read,
        allCount,
        cancel: (updateOpen = true) => {
          profit = profitCanceled
          if (updateOpen) f.setOpen([f.standalone(f.stop), f.pending])
        },
      }
    }
    const expectHistoryChanged = (failure: BrokerReadError) => {
      expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
      expect(brokerPollFailureAnnotations(failure)['broker.snapshot_failure_reason']).toBe('HistoryChanged')
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        for (const trigger of ['all', 'open'] as const) {
          const s = makeScenario((kind, calls) => {
            if ((trigger === 'all' && kind === 'all' && calls === 1) || (trigger === 'open' && kind === 'open'))
              s.cancel()
          })
          expectHistoryChanged(yield* pollNow(yield* makeBrokerObservationCapture(), s.read, 1).pipe(Effect.flip))
        }

        let cancelOnOpen = false
        const warm = makeScenario((kind) => {
          if (kind === 'open' && cancelOnOpen) warm.cancel()
        })
        const warmCapture = yield* makeBrokerObservationCapture()
        yield* pollNow(warmCapture, warm.read, 1)
        expect(warm.allCount()).toBe(2)
        cancelOnOpen = true
        yield* TestClock.adjust(1_000)
        expectHistoryChanged(yield* pollNow(warmCapture, warm.read, 2).pipe(Effect.flip))
        expect(warm.allCount()).toBe(3)
        cancelOnOpen = false
        yield* TestClock.adjust(1_000)
        const rebuilt = yield* pollNow(warmCapture, warm.read, 3)
        expect(warm.allCount()).toBe(5)
        expect(rebuilt.openOrders.value.map((o) => o.brokerOrderId)).toEqual([
          warm.f.stop.brokerOrderId,
          warm.f.pending.brokerOrderId,
        ])

        const stale = makeScenario(() => undefined)
        stale.cancel(false)
        const staleFailure = yield* pollNow(yield* makeBrokerObservationCapture(), stale.read, 1).pipe(Effect.flip)
        expect(staleFailure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
        expect(staleFailure.message).toBe('Open protection child differs from the complete broker history')
      }),
    )
  })

  test('skips openOrders on before-history failure and cancels mid-bracket openOrders at deadline or sibling error', async () => {
    const err = (kind: BrokerReadErrorKind, message: string) =>
      new BrokerReadError({ operation: 'orders', kind, retryable: true, message })
    const beforeError = err(BrokerReadErrorKind.Transport, 'before history failed')
    const openError = err(BrokerReadErrorKind.RateLimited, 'open orders rate limited')
    const allCount = (s: ReturnType<typeof fixture>) => s.calls.filter((c) => c.includes('"status":"all"')).length
    const makeBlocker = () => {
      let interrupted = 0
      return {
        interrupted: () => interrupted,
        effect: Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted += 1
            }),
          ),
        ),
      }
    }
    await run(
      Effect.gen(function* () {
        const s1 = fixture()
        let openCalls = 0
        const beforeRead: BrokerReadShape = {
          ...s1.read,
          orders: (q) => {
            if (q?.status === OrderCollection.Open) {
              openCalls += 1
              return s1.read.orders(q)
            }
            return Effect.fail(beforeError)
          },
        }
        expect(yield* pollNow(yield* makeBrokerObservationCapture(), beforeRead, 1).pipe(Effect.flip)).toBe(beforeError)
        expect(openCalls).toBe(0)

        const s2 = fixture()
        const openStarted = yield* Deferred.make<void>()
        const openBlocker = makeBlocker()
        let hangOpen = false
        const timeoutRead: BrokerReadShape = {
          ...s2.read,
          orders: (q) =>
            q?.status === OrderCollection.Open && hangOpen
              ? Deferred.succeed(openStarted, undefined).pipe(Effect.andThen(openBlocker.effect))
              : s2.read.orders(q),
        }
        const timeoutCapture = yield* makeBrokerObservationCapture()
        yield* pollNow(timeoutCapture, timeoutRead, 1)
        hangOpen = true
        yield* TestClock.adjust(1_000)
        const pending = yield* pollNow(timeoutCapture, timeoutRead, 2, 1_000).pipe(
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(openStarted)
        yield* TestClock.adjust(1_000)
        expect((yield* Fiber.join(pending)).pollFailureReason).toBe(BrokerPollFailureReason.PollDeadline)
        expect([openBlocker.interrupted(), allCount(s2)]).toEqual([1, 2])
        hangOpen = false
        yield* TestClock.adjust(1_000)
        yield* pollNow(timeoutCapture, timeoutRead, 3)
        expect(allCount(s2)).toBe(4)

        const s3 = fixture()
        const accountBlocker = makeBlocker()
        s3.blockAccount(accountBlocker.effect)
        const siblingRead: BrokerReadShape = {
          ...s3.read,
          orders: (q) =>
            q?.status === OrderCollection.Open
              ? Effect.sleep(50).pipe(Effect.andThen(Effect.fail(openError)))
              : s3.read.orders(q),
        }
        expect(
          yield* drive(100, pollNow(yield* makeBrokerObservationCapture(), siblingRead, 1).pipe(Effect.flip)),
        ).toBe(openError)
        expect([accountBlocker.interrupted(), allCount(s3)]).toEqual([1, 1])
      }),
    )
  })
})

describe('complete history reuse between broker captures', () => {
  test('projects recent history from the verified cut without redundant requests at production page counts', async () => {
    const at = '2026-11-13T18:00:00.000Z'
    const template = observedBrokerSnapshotFixture(accountId, at, '2026-11-12T18:00:00.000Z')
    const order = template.snapshot.history.orders.rows[0]?.value
    const fill = template.snapshot.history.fills[0]?.value
    if (order === undefined || fill === undefined) throw new Error('missing history fixture')
    // Match the traced capture: four order pages, twenty-two fill pages and five fee pages.
    const orders = Array.from({ length: 1500 }, (_, i) => ({
      ...order,
      brokerOrderId: `order-${i}`,
      clientOrderId: `client-${i}`,
      submittedAt: new Date(Date.parse('2026-11-12T18:00:00.000Z') - i * 1000).toISOString(),
      filledQuantityAtoms: i === 0 ? '2168000000000' : '0',
      quantityAtoms: i === 0 ? '2168000000000' : '1000000000',
      status: i === 0 ? OrderStatus.Filled : OrderStatus.Canceled,
    }))
    const fills = Array.from({ length: 2168 }, (_, i) => ({
      ...fill,
      activityId: `fill::${i}`,
      brokerOrderId: 'order-0',
      transactionTime: new Date(Date.parse(at) - (2200 - i) * 1000).toISOString(),
    }))
    const fees = Array.from({ length: 401 }, (_, i) => ({
      accountId,
      activityId: `fee-${i}`,
      date: '2026-11-12',
      netAmountMicros: '-1',
    }))
    const source = fixture({ orders, fills, fees })
    const pageEvidence = <A>(result: ReadResult<unknown>, value: A): ReadResult<A> => ({
      value,
      evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(value)) },
    })
    const read: BrokerReadShape = {
      ...source.read,
      orders: (query) =>
        source.read.orders(query).pipe(
          Effect.map((result) =>
            pageEvidence(
              result,
              result.value
                .filter((row) => query?.until === undefined || (row.submittedAt ?? '') < query.until)
                .slice(0, query?.limit)
                .map((row) => ({ ...row, observedAt: result.evidence.observedAt })),
            ),
          ),
        ),
      fillActivities: (query) =>
        source.read.fillActivities(query).pipe(
          Effect.map((result) => {
            const ordered = query?.direction === SortDirection.Descending ? [...fills].reverse() : fills
            const start =
              query?.pageToken === undefined ? 0 : ordered.findIndex((row) => row.activityId === query.pageToken) + 1
            const items = ordered.slice(start, start + (query?.pageSize ?? 100))
            const last = items.at(-1)
            return pageEvidence(result, {
              items,
              ...(items.length === query?.pageSize && last !== undefined ? { nextPageToken: last.activityId } : {}),
            })
          }),
        ),
      feeActivities: (query) =>
        source.read.feeActivities(query).pipe(
          Effect.map((result) => {
            const start =
              query?.pageToken === undefined ? 0 : fees.findIndex((row) => row.activityId === query.pageToken) + 1
            const items = fees.slice(start, start + (query?.pageSize ?? 100))
            const last = items.at(-1)
            return pageEvidence(result, {
              items,
              ...(items.length === query?.pageSize && last !== undefined ? { nextPageToken: last.activityId } : {}),
            })
          }),
        ),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        const first = yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        expect(source.calls).toHaveLength(66)
        expect(first.snapshot.history.orders.rows).toHaveLength(1500)
        expect(first.snapshot.history.fills).toHaveLength(2168)
        expect(first.snapshot.history.fees).toHaveLength(401)
        const recentOrder = first.snapshot.history.orders.rows[0]
        const recentFill = first.snapshot.history.fills.at(-1)
        if (recentOrder === undefined || recentFill === undefined) throw new Error('missing captured history')
        expect(first.recentOrders.value).toEqual([recentOrder.value])
        expect(first.recentOrders.evidence).toEqual(recentOrder.evidence)
        expect(first.recentFills.value).toEqual({ items: [recentFill.value], nextPageToken: 'fill::2167' })
        expect(first.recentFills.evidence).toEqual(recentFill.evidence)
        yield* TestClock.adjust(40_000)
        source.calls.length = 0
        const second = yield* capture(read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000)
        expect(source.calls).toHaveLength(36)
        expect(second.snapshot.history.fills.map((row) => row.value)).toEqual(fills)
        expect(second.recentOrders.evidence.observedAt).toBe('2026-11-13T18:00:40.000Z')
        expect(second.recentFills.evidence.observedAt).toBe('2026-11-13T18:00:40.000Z')
        const replayRead: BrokerReadShape = {
          ...read,
          fillActivities: () => Effect.die('unexpected REST fill read on PAPER stream'),
          accountActivity: currentUtcInstant.pipe(
            Effect.map((observedAt) => {
              source.calls.push('execution-stream-view')
              const evidence = { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt }
              return {
                version: `${fills.length}:${JSON.stringify([...feeCounts])}`,
                feeVersion: JSON.stringify([...feeCounts]),
                fills: fills.map((value) => ({ value, evidence })),
                feeCounts,
                evidence,
              }
            }),
          ),
        }
        const feeCounts = new Map([['["FEE","2026-11-12","-1","0"]', 401]])
        const previousOrder = orders[0]
        if (previousOrder === undefined) throw new Error('missing filled order')
        fills.push({
          ...fill,
          activityId: 'fill::2168',
          brokerOrderId: 'order-0',
          transactionTime: '2026-11-13T18:00:50.000Z',
        })
        orders[0] = { ...previousOrder, filledQuantityAtoms: '2169000000000', quantityAtoms: '2169000000000' }
        yield* TestClock.adjust(20_000)
        source.calls.length = 0
        const changed = yield* capture(replayRead, { generation: 4, startedAt: yield* currentUtcInstant }, 15_000)
        expect(source.calls.filter((call) => call === 'execution-stream-view')).toHaveLength(3)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(5)
        expect(changed.snapshot.history.fills.map((row) => row.value)).toEqual(fills)
        expect(changed.snapshot.history.fees.map((row) => row.value)).toEqual(fees)
        const oldFill = fills[0]
        if (oldFill === undefined) throw new Error('missing retained fill')
        fills[0] = { ...oldFill, priceAtoms: '199000000000' }
        const correction = yield* capture(
          replayRead,
          { generation: 5, startedAt: yield* currentUtcInstant },
          15_000,
        ).pipe(Effect.result)
        expect(correction).toMatchObject({
          _tag: 'Failure',
          failure: { cause: { failure: { reason: 'HistoryChanged' } } },
        })
        const recovered = yield* capture(replayRead, { generation: 6, startedAt: yield* currentUtcInstant }, 15_000)
        expect(recovered.snapshot.history.fills[0]?.value).toEqual(fills[0])
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(10)
        const steady = yield* capture(replayRead, { generation: 7, startedAt: yield* currentUtcInstant }, 15_000)
        expect(steady.snapshot.history.fills[0]?.value).toEqual(fills[0])
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(10)
        const unavailableReplay = (kind: BrokerReadErrorKind) => ({
          ...read,
          accountActivity: Effect.fail(
            new BrokerReadError({ operation: 'fill-activities', kind, message: 'fixture', retryable: true }),
          ),
        })
        const timedOut = yield* capture(
          unavailableReplay(BrokerReadErrorKind.Timeout),
          { generation: 8, startedAt: yield* currentUtcInstant },
          15_000,
        ).pipe(Effect.result)
        expect(timedOut).toMatchObject({ _tag: 'Failure', failure: { kind: BrokerReadErrorKind.Timeout } })
        const rateLimited = yield* capture(
          unavailableReplay(BrokerReadErrorKind.RateLimited),
          { generation: 9, startedAt: yield* currentUtcInstant },
          15_000,
        ).pipe(Effect.result)
        expect(rateLimited).toMatchObject({ _tag: 'Failure', failure: { kind: BrokerReadErrorKind.RateLimited } })
      }),
    )
  })

  test('reads PAPER fee identities and coin prices once per streamed change and rejects a fee gap', async () => {
    const fees: FeeActivity[] = []
    let activityRead = 0
    let changing = false
    let feeCounts: ReadonlyMap<string, number> = new Map()
    const source = fixture({ fees })
    const read: BrokerReadShape = {
      ...source.read,
      fillActivities: () => Effect.die('unexpected REST fill read'),
      accountActivity: currentUtcInstant.pipe(
        Effect.map((observedAt) => ({
          version: changing ? String(++activityRead) : JSON.stringify([...feeCounts]),
          feeVersion: JSON.stringify([...feeCounts]),
          fills: [],
          feeCounts,
          evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
        })),
      ),
    }
    const publishedFee = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'CFEE',
        ref_id: 'streamed-fee',
        status: 'executed',
        currency: 'USD',
        net_amount: '0.0',
        qty: '-0.000200',
        price: '260.102',
        settle_date: '2026-11-14',
        details: { system_date: '2026-11-13' },
      }),
    )
    const confirmed = {
      accountId,
      activityId: 'rest-fee',
      date: '2026-11-13',
      netAmountMicros: '0',
      sourceCreatedAt: '2026-11-13T18:00:01.000Z',
      coinDebit: { symbol: 'ETH/USD', quantityAtoms: '200000', priceAtoms: '260100000000' },
    } satisfies FeeActivity
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-11-13T18:00:01.000Z'))
        const capture = yield* makeBrokerObservationCapture()
        const observe = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { startedAt, generation }, 15_000)))
        yield* observe(1)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(1)
        yield* observe(2)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(1)
        feeCounts = new Map([[publishedFee.key, 1]])
        const missing = yield* observe(3).pipe(Effect.flip)
        expect(missing.message).toBe('Alpaca Activity SSE and fee authority have not converged')
        expect(brokerPollFailureAnnotations(missing)).toEqual({
          'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
          'broker.snapshot_failure_reason': 'FeeAuthorityMismatch',
        })
        fees.push({ ...confirmed, coinDebit: { ...confirmed.coinDebit, quantityAtoms: '100000' } })
        const incorrect = yield* observe(4).pipe(Effect.flip)
        expect(incorrect.message).toBe(missing.message)
        fees[0] = confirmed
        const recovered = yield* observe(5)
        expect(recovered.snapshot.history.fees.map(({ value }) => value)).toEqual([confirmed])
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
        yield* observe(6)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
        changing = true
        const changed = yield* observe(8).pipe(Effect.flip)
        expect(brokerPollFailureAnnotations(changed)).toEqual({
          'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
          'broker.snapshot_failure_reason': 'ActivityVersionChanged',
        })
      }),
    )
  })

  test('keeps witnessed cash fees pending across UTC rollover and restart until REST settles them', async () => {
    const fees: FeeActivity[] = []
    const source = fixture({ fees })
    const key = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'streamed-cash-fee',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.02',
        details: { system_date: '2026-11-19' },
      }),
    ).key
    let feeCounts = new Map([[key, 2]])
    const read: BrokerReadShape = {
      ...source.read,
      fillActivities: () => Effect.die('unexpected REST fill read'),
      accountActivity: currentUtcInstant.pipe(
        Effect.map((observedAt) => ({
          version: JSON.stringify([...feeCounts]),
          feeVersion: JSON.stringify([...feeCounts]),
          fills: [],
          feeCounts,
          evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
        })),
      ),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-11-20T01:15:00.000Z'))
        const capture = yield* makeBrokerObservationCapture()
        const observe = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { startedAt, generation }, 15_000)))
        const pending = yield* observe(1)
        expect(pending.pendingCashFeeCount).toBe(2)
        expect(pending.snapshot.history.fees).toEqual([])
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(1)
        expect(Result.isSuccess(decodeObservedBrokerSnapshot(pending))).toBe(true)
        fees.push({ accountId, activityId: 'rest-one', date: '2026-11-19', netAmountMicros: '-20000' })
        const partial = yield* observe(2)
        expect(partial.pendingCashFeeCount).toBe(1)
        expect(partial.snapshot.history.fees.map(({ value }) => value)).toEqual(fees)
        fees.push({ ...fees[0], accountId, activityId: 'rest-two', date: '2026-11-19', netAmountMicros: '-30000' })
        expect(yield* observe(3).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'Alpaca Activity SSE and fee authority have not converged' },
        })
        fees.pop()
        yield* TestClock.setTime(Date.parse('2026-11-20T23:59:59.999Z'))
        expect((yield* observe(4)).pendingCashFeeCount).toBe(1)

        yield* TestClock.setTime(Date.parse('2026-11-21T00:00:00.000Z'))
        const restarted = yield* makeBrokerObservationCapture()
        const observeAfterRestart = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => restarted(read, { startedAt, generation }, 15_000)))
        const lingering = yield* observeAfterRestart(5)
        expect(lingering.observedAt).toBe('2026-11-21T00:00:00.000Z')
        expect(lingering.pendingCashFeeCount).toBe(1)
        expect(lingering.snapshot.history.fees.map(({ value }) => value)).toEqual(fees)
        expect(Result.isSuccess(decodeObservedBrokerSnapshot(lingering))).toBe(true)

        fees.push({ accountId, activityId: 'rest-two', date: '2026-11-19', netAmountMicros: '-20000' })
        const settled = yield* observeAfterRestart(6)
        expect(settled.pendingCashFeeCount).toBe(0)
        expect(settled.snapshot.history.fees.map(({ value }) => value)).toEqual(fees)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(6)
        yield* observeAfterRestart(7)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(6)
        feeCounts = new Map([
          [key, 2],
          [key.replace('2026-11-19', '2026-11-22'), 1],
        ])
        yield* TestClock.setTime(Date.parse('2026-11-21T23:59:59.999Z'))
        const future = yield* observeAfterRestart(8).pipe(Effect.flip)
        expect(future.message).toBe('Alpaca Activity SSE and fee authority have not converged')
        expect(brokerPollFailureAnnotations(future)).toEqual({
          'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
          'broker.snapshot_failure_reason': 'FeeAuthorityMismatch',
        })
        yield* TestClock.adjust(1)
        expect((yield* observeAfterRestart(9)).pendingCashFeeCount).toBe(1)
      }),
    )
  })

  test('retains witnessed cash fee fences during canonical REST fallback without caching REST fees', async () => {
    const fees: FeeActivity[] = []
    const source = fixture({ fees })
    const cashFeeKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'streamed-cash-fee-fallback',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.02',
        details: { system_date: '2026-12-08' },
      }),
    ).key
    const coinFeeKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'CFEE',
        ref_id: 'streamed-coin-fee-fallback',
        status: 'executed',
        currency: 'USD',
        net_amount: '0.0',
        qty: '-0.000200',
        price: '260.102',
        details: { system_date: '2026-12-08' },
      }),
    ).key
    let feeCounts = new Map([[cashFeeKey, 2]])
    let feeVersion = 'v1'
    let failWitnessRead = false
    let driftOnRead = false
    let witnessReads = 0
    const read: BrokerReadShape = {
      ...source.read,
      retainedFeeWitnesses: Effect.suspend(() => {
        witnessReads++
        if (failWitnessRead)
          return Effect.fail(
            new BrokerReadError({
              operation: 'preflight',
              kind: BrokerReadErrorKind.Timeout,
              retryable: true,
              message: 'retained fee witness read failed',
            }),
          )
        const version = driftOnRead && witnessReads % 2 === 0 ? `${feeVersion}-drifted` : feeVersion
        return Effect.succeed({ feeVersion: version, feeCounts })
      }),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-09T03:28:50.000Z'))
        const capture = yield* makeBrokerObservationCapture()
        const observe = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { startedAt, generation }, 15_000)))

        const pending = yield* observe(1)
        expect(pending.pendingCashFeeCount).toBe(2)
        expect(pending.snapshot.history.fees).toEqual([])
        expect(source.calls.filter((call) => call.startsWith('fills:'))).toHaveLength(2)

        // Unwitnessed REST rows are admitted during REST fallback while remaining retained witnesses stay pending.
        fees.push(
          { accountId, activityId: 'rest-settled-1', date: '2026-12-08', netAmountMicros: '-20000' },
          { accountId, activityId: 'rest-unwitnessed', date: '2026-12-09', netAmountMicros: '-30000' },
        )
        const partial = yield* observe(2)
        expect(partial.pendingCashFeeCount).toBe(1)
        expect(partial.snapshot.history.fees.map(({ value }) => value)).toEqual(fees)

        // Settling all retained witnesses clears pendingCashFeeCount, and subsequent REST fallback captures still read REST fees.
        fees.push({ accountId, activityId: 'rest-settled-2', date: '2026-12-08', netAmountMicros: '-20000' })
        const settled = yield* observe(3)
        expect(settled.pendingCashFeeCount).toBe(0)
        const feeCallsAfterSettled = source.calls.filter((call) => call === 'fees').length
        const repeated = yield* observe(4)
        expect(repeated.pendingCashFeeCount).toBe(0)
        expect(source.calls.filter((call) => call === 'fees').length).toBeGreaterThan(feeCallsAfterSettled)

        // Unresolved CFEE and future-dated FEE witnesses still reject capture in REST fallback mode.
        feeCounts = new Map([
          [cashFeeKey, 2],
          [coinFeeKey, 1],
        ])
        feeVersion = 'v2-cfee'
        expect(yield* observe(5).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'Alpaca Activity SSE and fee authority have not converged' },
        })
        feeCounts = new Map([
          [cashFeeKey, 2],
          [cashFeeKey.replace('2026-12-08', '2026-12-10'), 1],
        ])
        feeVersion = 'v3-future'
        expect(yield* observe(6).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'Alpaca Activity SSE and fee authority have not converged' },
        })

        // Mid-capture witness drift and witness storage failure both fail closed.
        feeCounts = new Map([[cashFeeKey, 2]])
        feeVersion = 'v4-drift'
        driftOnRead = true
        const drifted = yield* observe(7).pipe(Effect.flip)
        expect(drifted.message).toBe('Alpaca Activity SSE and fee authority have not converged')
        expect(brokerPollFailureAnnotations(drifted)).toEqual({
          'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
          'broker.snapshot_failure_reason': 'FeeWitnessVersionChanged',
        })
        driftOnRead = false
        failWitnessRead = true
        expect(yield* observe(8).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'retained fee witness read failed' },
        })
      }),
    )
  })

  test('empty recent-history projections retain real response evidence without additional probes', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const capture = yield* makeBrokerObservationCapture()
        const value = yield* capture(source.read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        expect(value.recentOrders.value).toEqual([])
        expect(value.recentFills.value).toEqual({ items: [] })
        expect(value.recentOrders.evidence.requestId).toContain('orders:')
        expect(value.recentFills.evidence.requestId).toContain('fills:')
        expect(source.calls).toHaveLength(10)
        expect(Result.isSuccess(decodeObservedBrokerSnapshot(value))).toBe(true)
      }),
    )
  })

  test('a new latest fill rebuilds the bracket, while a correction with the same identity still rejects it', async () => {
    const at = '2026-11-13T18:00:00.000Z'
    const template = observedBrokerSnapshotFixture(accountId, at, '2026-11-13T17:59:59.000Z')
    const order = template.snapshot.history.orders.rows[0]?.value
    const fill = template.snapshot.history.fills[0]?.value
    if (order === undefined || fill === undefined) throw new Error('missing history fixture')
    const orders: Order[] = []
    const fills: FillActivity[] = []
    const source = fixture({ orders, fills })
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        const capture = yield* makeBrokerObservationCapture()
        yield* capture(source.read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        orders.push(order)
        fills.push(fill)
        const fresh = yield* capture(source.read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
        expect(fresh.recentFills.value.items).toEqual([fill])
        fills[0] = { ...fill, priceAtoms: '199000000000' }
        const corrected = yield* capture(
          source.read,
          { generation: 3, startedAt: yield* currentUtcInstant },
          15_000,
        ).pipe(Effect.result)
        expect(corrected).toMatchObject({
          _tag: 'Failure',
          failure: { cause: { failure: { reason: 'HistoryChanged' } } },
        })
        const rebuilt = yield* capture(source.read, { generation: 4, startedAt: yield* currentUtcInstant }, 15_000)
        expect(rebuilt.recentFills.value.items[0]?.priceAtoms).toBe('199000000000')
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(7)
      }),
    )
  })

  test('stable polls use one fresh full scan after the initial bracket', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const capture = yield* makeBrokerObservationCapture()
        const first = yield* capture(source.read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(2)
        yield* TestClock.adjust(1_000)
        const second = yield* capture(source.read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(3)
        expect(second.snapshot.history).not.toBe(first.snapshot.history)
        expect(second.snapshot.history.orders.observedAt).toBe('1970-01-01T00:00:01.000Z')
        expect(second.observedAt).toBe('1970-01-01T00:00:01.000Z')
      }),
    )
  })

  test('an old fee correction rejects the retained bracket and rebuilds on the next capture', async () => {
    const source = fixture()
    let amount = '-1'
    const read: BrokerReadShape = {
      ...source.read,
      feeActivities: (query) =>
        source.read.feeActivities(query).pipe(
          Effect.map((page) => ({
            ...page,
            value: { items: [{ accountId, activityId: 'old-fee', date: '1970-01-01', netAmountMicros: amount }] },
          })),
        ),
    }
    await run(
      Effect.gen(function* () {
        const capture = yield* makeBrokerObservationCapture()
        yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        amount = '-2'
        const changed = yield* capture(read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000).pipe(
          Effect.result,
        )
        expect(changed).toMatchObject({
          _tag: 'Failure',
          failure: { cause: { failure: { reason: 'HistoryChanged' } } },
        })
        const rebuilt = yield* capture(read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
        expect(rebuilt.snapshot.history.fees[0]?.value.netAmountMicros).toBe('-2')
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(5)
      }),
    )
  })

  test('a typed account failure discards the retained before-history', async () => {
    const source = fixture()
    const error = new BrokerReadError({
      operation: 'account',
      kind: BrokerReadErrorKind.Transport,
      retryable: true,
      message: 'unavailable',
    })
    await run(
      Effect.gen(function* () {
        const capture = yield* makeBrokerObservationCapture()
        yield* capture(source.read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        source.failAccount(error)
        const failed = yield* capture(source.read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000).pipe(
          Effect.result,
        )
        expect(failed).toMatchObject({ _tag: 'Failure', failure: error })
        source.failAccount(undefined)
        yield* capture(source.read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
      }),
    )
  })

  test('defects and timeout cancellation discard retained history and release the capture permit', async () => {
    for (const defect of [true, false]) {
      const source = fixture()
      let cancelled = 0
      await run(
        Effect.gen(function* () {
          const capture = yield* makeBrokerObservationCapture()
          yield* capture(source.read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
          const entered = yield* Deferred.make<void>()
          source.blockAccount(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(
                defect
                  ? Effect.die('broken broker adapter')
                  : Effect.never.pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() => {
                          cancelled++
                        }),
                      ),
                    ),
              ),
            ),
          )
          const pending = yield* capture(
            source.read,
            { generation: 2, startedAt: yield* currentUtcInstant },
            1_000,
          ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(entered)
          if (!defect) yield* TestClock.adjust(1_000)
          const exit = yield* Fiber.join(pending)
          expect(Exit.isFailure(exit)).toBe(true)
          expect(cancelled).toBe(defect ? 0 : 1)
          source.blockAccount(Effect.void)
          yield* capture(source.read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
          expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
        }),
      )
    }
  })

  test('concurrent captures serialize around the complete account/history bracket', async () => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const capture = yield* makeBrokerObservationCapture()
        yield* capture(source.read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let accounts = 0
        source.blockAccount(
          Effect.sync(() => {
            accounts++
          }).pipe(Effect.andThen(Deferred.succeed(entered, undefined)), Effect.andThen(Deferred.await(release))),
        )
        const first = yield* capture(source.read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(entered)
        const second = yield* capture(source.read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        expect(accounts).toBe(1)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(first)
        yield* Fiber.join(second)
        expect(accounts).toBe(2)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
      }),
    )
  })
})

test('a durable invalidation starts a fresh bracket instead of comparing across a known mutation', async () => {
  const source = fixture()
  let amount = '-1'
  const read: BrokerReadShape = {
    ...source.read,
    feeActivities: (query) =>
      source.read.feeActivities(query).pipe(
        Effect.map((page) => ({
          ...page,
          value: { items: [{ accountId, activityId: 'old-fee', date: '1970-01-01', netAmountMicros: amount }] },
        })),
      ),
  }
  await run(
    Effect.gen(function* () {
      const capture = yield* makeBrokerObservationCapture()
      yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
      amount = '-2'
      const refreshed = yield* capture(read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
      expect(refreshed.snapshot.history.fees[0]?.value.netAmountMicros).toBe('-2')
      expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
    }),
  )
})

test.each([500, 1_500])(
  'a clock regression discards future history with a durable ticket at %sms',
  async (ticketAt) => {
    const source = fixture()
    await run(
      Effect.gen(function* () {
        const capture = yield* makeBrokerObservationCapture()
        yield* TestClock.setTime(1_000)
        yield* capture(source.read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        yield* TestClock.setTime(500)
        const refreshed = yield* capture(
          source.read,
          { generation: 2, startedAt: new Date(ticketAt).toISOString() },
          15_000,
        )
        expect(refreshed.observedAt).toBe('1970-01-01T00:00:00.500Z')
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
      }),
    )
  },
)

test('the unchanged capture deadline cancels an endlessly advancing history cursor', async () => {
  const source = fixture()
  let pages = 0
  let cancellations = 0
  const read: BrokerReadShape = {
    ...source.read,
    feeActivities: () =>
      Effect.sleep(10).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            cancellations++
          }),
        ),
        Effect.map(() => {
          const id = `fee-${++pages}`
          return {
            value: {
              items: [{ accountId, activityId: id, date: '1970-01-01', netAmountMicros: '-1' }],
              nextPageToken: id,
            },
            evidence: {
              requestId: id,
              status: 200,
              contentHash: 'a'.repeat(64),
              observedAt: '1970-01-01T00:00:00.000Z',
            },
          }
        }),
      ),
  }
  await run(
    Effect.gen(function* () {
      const capture = yield* makeBrokerObservationCapture()
      const pending = yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 50).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(50)
      const result = yield* Fiber.join(pending)
      expect(result).toMatchObject({
        _tag: 'Failure',
        failure: { message: 'Broker observation polling exceeded its deadline' },
      })
      expect(pages).toBeGreaterThan(0)
      expect(cancellations).toBe(1)
      const stoppedAt = pages
      yield* TestClock.adjust(1_000)
      expect(pages).toBe(stoppedAt)
    }),
  )
})

test('retains order pagination hints through pending fees and session replacement while revalidating shifted pages', async () => {
  const at = '2026-11-13T18:00:00.000Z'
  const template = observedBrokerSnapshotFixture(accountId, at, '2026-11-12T18:00:00.000Z')
  const baseOrder = template.snapshot.history.orders.rows[0]?.value
  if (baseOrder === undefined) throw new Error('missing order fixture')
  const orders = Array.from({ length: 1_600 }, (_, i) => ({
    ...baseOrder,
    brokerOrderId: `pending-fee-order-${i}`,
    clientOrderId: `pending-fee-client-${i}`,
    submittedAt: new Date(Date.parse('2026-11-12T18:00:00.000Z') - i * 1_000).toISOString(),
    filledQuantityAtoms: '0',
    quantityAtoms: '1000000000',
    status: OrderStatus.Canceled,
  }))
  const source = fixture({ orders, fills: [], fees: [] })
  let allOrdersInFlight = 0
  let maxAllOrdersInFlight = 0
  let allOrdersCalls = 0
  const feeCounts = new Map([['["FEE","2026-11-12","-1","0"]', 1]])
  const read: BrokerReadShape = {
    ...source.read,
    orders: (query) =>
      Effect.gen(function* () {
        const isAllHistory = query?.status === OrderCollection.All
        if (isAllHistory) {
          allOrdersCalls += 1
          allOrdersInFlight += 1
          maxAllOrdersInFlight = Math.max(maxAllOrdersInFlight, allOrdersInFlight)
          yield* Effect.sleep(50)
        }
        const result = yield* source.read.orders(query)
        if (isAllHistory) allOrdersInFlight -= 1
        const filtered = result.value
          .filter((row) => query?.until === undefined || (row.submittedAt ?? '') < query.until)
          .slice(0, query?.limit)
          .map((row) => ({ ...row, observedAt: result.evidence.observedAt }))
        return {
          value: filtered,
          evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(filtered)) },
        }
      }),
    accountActivity: currentUtcInstant.pipe(
      Effect.map((observedAt) => ({
        version: '0:pending-fee',
        feeVersion: 'pending-fee',
        fills: [],
        feeCounts,
        evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
      })),
    ),
  }

  await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at))
      const pages = makeBrokerPageHints()
      const capture = yield* makeBrokerObservationCapture(pages)
      const runCapture = (generation: number, owner = capture, fresh = read) =>
        Effect.gen(function* () {
          const fiber = yield* owner(fresh, { generation, startedAt: yield* currentUtcInstant }, 15_000).pipe(
            Effect.forkChild({ startImmediately: true }),
          )
          for (let step = 0; step < 12; step++) yield* TestClock.adjust(50)
          return yield* Fiber.join(fiber)
        })

      const first = yield* runCapture(1)
      expect(first.pendingCashFeeCount).toBe(1)
      expect(first.snapshot.history.orders.rows).toHaveLength(1_600)
      expect(Result.isSuccess(decodeObservedBrokerSnapshot(first))).toBe(true)

      // Reset counters before capture 2: previous history was NOT cached because pendingCashFeeCount === 1,
      // Both sides reread full history. The freshly confirmed after cursors can overlap the head as well.
      allOrdersCalls = 0
      maxAllOrdersInFlight = 0
      yield* TestClock.adjust(10_000)
      const second = yield* runCapture(2)
      expect(second.pendingCashFeeCount).toBe(1)
      expect(second.snapshot.history.orders.rows).toHaveLength(1_600)
      expect(allOrdersCalls).toBe(8)
      expect(maxAllOrdersInFlight).toBe(4)

      // Dispatchers can be replaced after an orders transport failure. Only request boundaries may survive.
      const freshCapture = yield* makeBrokerObservationCapture(pages)
      const firstRequest = source.calls.length
      const startedAt = Date.parse(yield* currentUtcInstant)
      const replacement = { ...source.read, orders: read.orders }
      const recovered = yield* runCapture(3, freshCapture, replacement)
      expect(recovered.snapshot.history.orders.rows).toHaveLength(1_600)
      expect(recovered.pendingCashFeeCount).toBe(0)
      expect(
        recovered.snapshot.history.orders.rows.every((row) => Date.parse(row.evidence.observedAt) >= startedAt),
      ).toBe(true)
      const calls = source.calls.slice(firstRequest)
      expect(calls.filter((call) => call.startsWith('orders:') && call.includes('"all"'))).toHaveLength(8)
      expect(calls.filter((call) => call === 'fees')).toHaveLength(2)
      expect(calls.filter((call) => call.startsWith('fills:'))).toHaveLength(2)
      // Both `before` and `after` overlap page 0 with the retained hints (50ms + 50ms = 100ms).
      expect(Date.parse(recovered.completedAt) - startedAt).toBe(100)

      // A new head moves every boundary. The old hints must not skip a row or admit stale evidence.
      const inserted = {
        ...orders[0]!,
        brokerOrderId: 'new-head',
        clientOrderId: 'new-head-client',
        submittedAt: '2026-11-12T18:00:01.000Z',
      }
      orders.unshift(inserted)
      const nextCapture = yield* makeBrokerObservationCapture(pages)
      const next = yield* runCapture(4, nextCapture, replacement)
      const rows = next.snapshot.history.orders.rows
      expect(rows.map((row) => row.value.brokerOrderId)).toEqual(orders.map((order) => order.brokerOrderId))
      expect(Result.isSuccess(decodeObservedBrokerSnapshot(next))).toBe(true)

      // A transport failure follows three validated pages after a second head shift.
      orders.unshift({
        ...inserted,
        brokerOrderId: 'latest-head',
        clientOrderId: 'latest-head-client',
        submittedAt: '2026-11-12T18:00:02.000Z',
      })
      let requests = 0
      const unavailable = new BrokerReadError({
        operation: 'orders',
        kind: BrokerReadErrorKind.Transport,
        retryable: true,
        message: 'fourth page unavailable',
      })
      const failureCapture = yield* makeBrokerObservationCapture(pages)
      const failure = yield* runCapture(6, failureCapture, {
        ...replacement,
        orders: (query) =>
          query?.status === OrderCollection.All && ++requests === 4 ? Effect.fail(unavailable) : read.orders(query),
      }).pipe(Effect.result)
      expect(failure).toMatchObject({ _tag: 'Failure', failure: unavailable })

      const restart = yield* makeBrokerObservationCapture(pages)
      const resumedAt = yield* Clock.currentTimeMillis
      allOrdersCalls = 0
      const complete = yield* runCapture(7, restart, replacement)
      const fresh = complete.snapshot.history.orders.rows
      expect(fresh.map((row) => row.value.brokerOrderId)).toEqual(orders.map((row) => row.brokerOrderId))
      expect(fresh.every((row) => Date.parse(row.evidence.observedAt) >= resumedAt)).toBe(true)
      expect(allOrdersCalls).toBe(8)
      // Even after a shifted head + transport failure + restart, stable anchors keep both sweeps at 50ms each.
      expect(Date.parse(complete.completedAt) - resumedAt).toBe(100)
    }),
  )
})

test('reconciles a standalone OCO held stop via orderById and rejects when parent profit is missing or readback differs', async () => {
  const checkedAt = '2026-12-07T15:25:15.000Z'
  const confirmedAt = '2026-12-07T15:25:15.001Z'
  const template = observedBrokerSnapshotFixture(accountId, checkedAt, '2026-12-07T15:25:09.28267Z')
  const baseOrder = template.snapshot.history.orders.rows[0]?.value
  if (baseOrder === undefined) throw new Error('Expected broker order fixture')
  const { filledAt: _filledAt, filledAveragePriceMicros: _filledPrice, ...openBase } = baseOrder
  const ocoStop: Order = {
    ...openBase,
    brokerOrderId: 'oco-stop',
    parentBrokerOrderId: 'oco-profit',
    clientOrderId: 'oco-stop-client',
    symbol: 'INTC',
    side: OrderSide.Sell,
    quantityAtoms: '100000000000',
    filledQuantityAtoms: '0',
    orderClass: OrderClass.OneCancelsOther,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    status: OrderStatus.Held,
    stopPriceMicros: '20500000',
    limitPriceMicros: '20480000',
    createdAt: '2026-12-07T15:25:09.28267Z',
    submittedAt: '2026-12-07T15:25:09.319038Z',
    updatedAt: '2026-12-07T15:25:12.894626Z',
  }
  const ocoParent: Order = {
    ...openBase,
    brokerOrderId: 'oco-profit',
    clientOrderId: 'oco-profit-client',
    symbol: 'INTC',
    side: OrderSide.Sell,
    quantityAtoms: '100000000000',
    filledQuantityAtoms: '0',
    orderClass: OrderClass.OneCancelsOther,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    status: OrderStatus.New,
    limitPriceMicros: '21500000',
    createdAt: '2026-12-07T15:25:09.28267Z',
    submittedAt: '2026-12-07T15:25:09.319038Z',
    updatedAt: '2026-12-07T15:25:12.894626Z',
    legs: [ocoStop],
  }
  const { legs: _legs, ...flatParent } = ocoParent
  const { parentBrokerOrderId: _parentId, ...directStopBase } = ocoStop
  const directStop: Order = {
    ...directStopBase,
    createdAt: '2026-12-07T15:25:09.28267039Z',
    submittedAt: '2026-12-07T15:25:09.319038113Z',
    updatedAt: '2026-12-07T15:25:12.894626027Z',
    observedAt: confirmedAt,
  }
  const source = fixture({ orders: [ocoParent], fills: [] })
  let openRows: readonly Order[] = [flatParent]
  let directStopResponse: Order = directStop
  const requested: string[] = []
  const read: BrokerReadShape = {
    ...source.read,
    orders: (query) =>
      source.read.orders(query).pipe(
        Effect.map((response) =>
          query?.status !== OrderCollection.Open
            ? response
            : {
                value: openRows,
                evidence: { ...response.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
              },
        ),
      ),
    orderById: (id) =>
      Effect.gen(function* () {
        requested.push(id)
        yield* TestClock.setTime(Date.parse(confirmedAt))
        return {
          value: directStopResponse,
          evidence: {
            requestId: 'confirmed-oco-held-stop',
            status: 200,
            observedAt: confirmedAt,
            contentHash: Result.getOrThrow(canonicalHashV1Result(directStopResponse)),
          },
        }
      }),
  }

  await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(checkedAt))
      const capture = yield* makeBrokerObservationCapture()
      const accepted = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
      expect(requested).toEqual([ocoStop.brokerOrderId])
      expect(accepted.openOrders.value).toEqual([
        flatParent,
        { ...directStop, parentBrokerOrderId: ocoParent.brokerOrderId },
      ])
      expect(Result.isSuccess(decodeObservedBrokerSnapshot(accepted))).toBe(true)

      // Missing parent limit order must fail closed without invoking orderById.
      requested.length = 0
      openRows = []
      const captureMissingParent = yield* makeBrokerObservationCapture()
      yield* TestClock.setTime(Date.parse(checkedAt))
      const missingParent = yield* captureMissingParent(read, { generation: 1, startedAt: checkedAt }, 15_000).pipe(
        Effect.result,
      )
      expect(Result.isFailure(missingParent)).toBe(true)
      if (Result.isFailure(missingParent)) {
        expect(missingParent.failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
      }
      expect(requested).toEqual([])

      // Mutated stop readback must fail closed.
      openRows = [flatParent]
      directStopResponse = { ...directStop, stopPriceMicros: '20490000' }
      const captureMutated = yield* makeBrokerObservationCapture()
      yield* TestClock.setTime(Date.parse(checkedAt))
      const mutated = yield* captureMutated(read, { generation: 1, startedAt: checkedAt }, 15_000).pipe(Effect.result)
      expect(Result.isFailure(mutated)).toBe(true)
      if (Result.isFailure(mutated)) {
        expect(mutated.failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
        expect(mutated.failure.message).toBe('Held broker stop differs from the complete broker history')
      }
    }),
  )
})

test('reads multiple omitted held stops via orderById with bounded concurrency while preserving order', async () => {
  const checkedAt = '2026-12-07T15:25:15.000Z'
  const template = observedBrokerSnapshotFixture(accountId, checkedAt, '2026-12-07T15:25:09.000Z')
  const baseParent = template.snapshot.history.orders.rows[0]?.value
  const baseFill = template.snapshot.history.fills[0]?.value
  if (baseParent === undefined || baseFill === undefined) throw new Error('Expected broker fixture')
  const { filledAt: _filledAt, filledAveragePriceMicros: _filledPrice, ...openBase } = baseParent

  const parents: Order[] = []
  const fills: FillActivity[] = []
  const openRows: Order[] = []
  const directStops = new Map<string, Order>()
  for (let i = 0; i < 5; i += 1) {
    const ts = new Date(Date.parse('2026-12-07T15:25:09.000Z') - i * 1_000).toISOString()
    const parentId = `multi-parent-${i}`
    const profit: Order = {
      ...openBase,
      brokerOrderId: `multi-profit-${i}`,
      parentBrokerOrderId: parentId,
      clientOrderId: `multi-profit-client-${i}`,
      side: OrderSide.Sell,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Bracket,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.New,
      limitPriceMicros: '21500000',
      createdAt: ts,
      submittedAt: ts,
      updatedAt: ts,
    }
    const stop: Order = {
      ...profit,
      brokerOrderId: `multi-stop-${i}`,
      clientOrderId: `multi-stop-client-${i}`,
      orderType: OrderType.StopLimit,
      status: OrderStatus.Held,
      stopPriceMicros: '20500000',
      limitPriceMicros: '20480000',
    }
    parents.push({
      ...baseParent,
      brokerOrderId: parentId,
      clientOrderId: `multi-parent-client-${i}`,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: '1000000000',
      orderClass: OrderClass.Bracket,
      status: OrderStatus.Filled,
      createdAt: ts,
      submittedAt: ts,
      updatedAt: ts,
      filledAt: ts,
      legs: [profit, stop],
    })
    fills.push({
      ...baseFill,
      activityId: `20261207102509::multi-${i}`,
      brokerOrderId: parentId,
      quantityAtoms: '1000000000',
      cumulativeQuantityAtoms: '1000000000',
      leavesQuantityAtoms: '0',
      transactionTime: ts,
    })
    const { parentBrokerOrderId: _p1, ...flatProfit } = profit
    openRows.push(flatProfit)
    const { parentBrokerOrderId: _p2, ...flatStop } = stop
    directStops.set(stop.brokerOrderId, flatStop)
  }

  const source = fixture({ orders: parents, fills })
  let inFlight = 0
  let maxInFlight = 0
  const read: BrokerReadShape = {
    ...source.read,
    orders: (query) =>
      source.read.orders(query).pipe(
        Effect.map((response) =>
          query?.status !== OrderCollection.Open
            ? response
            : {
                value: openRows.map((row) => ({ ...row, observedAt: response.evidence.observedAt })),
                evidence: { ...response.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
              },
        ),
      ),
    orderById: (id) =>
      Effect.gen(function* () {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        yield* Effect.sleep(50)
        inFlight -= 1
        const stop = directStops.get(id)
        if (stop === undefined) return yield* Effect.die(`unexpected stop ${id}`)
        const observedAt = yield* currentUtcInstant
        const value = { ...stop, observedAt }
        return {
          value,
          evidence: {
            requestId: `confirm-${id}`,
            status: 200,
            observedAt,
            contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
          },
        }
      }),
  }

  await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(checkedAt))
      const capture = yield* makeBrokerObservationCapture()
      const fiber = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      for (let step = 0; step < 5; step += 1) yield* TestClock.adjust(50)
      const result = yield* Fiber.join(fiber)
      expect(maxInFlight).toBe(4)
      expect(result.openOrders.value.map((order) => order.brokerOrderId)).toEqual([
        'multi-profit-0',
        'multi-profit-1',
        'multi-profit-2',
        'multi-profit-3',
        'multi-profit-4',
        'multi-stop-0',
        'multi-stop-1',
        'multi-stop-2',
        'multi-stop-3',
        'multi-stop-4',
      ])
    }),
  )
})

describe('replaced stop-leg lineage reconciliation in completeOpenOrders', () => {
  const checkedAt = '2026-12-10T16:30:00.000Z'
  const confirmedAt = '2026-12-10T16:30:00.001Z'
  const createdAt = '2026-12-10T15:30:00.28267Z'
  const replacedAt = '2026-12-10T16:05:00.123456Z'

  const buildBracketOrders = (mode: 'nested-replacement' | 'nested-prior', tipStatus: OrderStatus) => {
    const template = observedBrokerSnapshotFixture(accountId, checkedAt, createdAt)
    const baseParent = template.snapshot.history.orders.rows[0]?.value
    const baseFill = template.snapshot.history.fills[0]?.value
    if (baseParent === undefined || baseFill === undefined) throw new Error('Expected broker fixture')
    const { filledAt: _filledAt, filledAveragePriceMicros: _filledPrice, ...openBase } = baseParent

    const profit: Order = {
      ...openBase,
      brokerOrderId: 'ratchet-profit',
      parentBrokerOrderId: baseParent.brokerOrderId,
      clientOrderId: 'ratchet-profit-client',
      symbol: 'AAPL',
      side: OrderSide.Sell,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.New,
      limitPriceMicros: '205000000',
      createdAt,
      submittedAt: createdAt,
      updatedAt: createdAt,
    }
    const priorStopBase: Order = {
      ...profit,
      brokerOrderId: 'ratchet-stop-0',
      clientOrderId: 'ratchet-stop-0-client',
      orderType: OrderType.StopLimit,
      status: OrderStatus.Replaced,
      stopPriceMicros: '198000000',
      limitPriceMicros: '197800000',
      replacedAt,
      replacedBy: 'ratchet-stop-1',
      updatedAt: replacedAt,
    }
    const replacementStopBase: Order = {
      ...profit,
      brokerOrderId: 'ratchet-stop-1',
      clientOrderId: 'b1r_ratchet-stop-1-client',
      orderType: OrderType.StopLimit,
      status: tipStatus,
      stopPriceMicros: '200100000',
      limitPriceMicros: '199900000',
      replaces: 'ratchet-stop-0',
      createdAt: replacedAt,
      submittedAt: replacedAt,
      updatedAt: replacedAt,
    }

    const { parentBrokerOrderId: _p0, ...standalonePriorStop } = priorStopBase
    const { parentBrokerOrderId: _p1, ...standaloneReplacementStop } = replacementStopBase
    const { parentBrokerOrderId: _pp, ...standaloneProfit } = profit

    const parent: Order = {
      ...baseParent,
      symbol: 'AAPL',
      orderClass: OrderClass.Bracket,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.Filled,
      createdAt,
      submittedAt: createdAt,
      updatedAt: createdAt,
      legs: mode === 'nested-replacement' ? [profit, replacementStopBase] : [profit, priorStopBase],
    }
    const historyOrders: readonly Order[] =
      mode === 'nested-replacement' ? [parent, standalonePriorStop] : [standaloneReplacementStop, parent]

    return {
      parent,
      profit,
      priorStopNested: priorStopBase,
      replacementStopNested: replacementStopBase,
      standaloneProfit,
      standalonePriorStop,
      standaloneReplacementStop,
      historyOrders,
      fills: [baseFill],
    }
  }

  // Alpaca's nested history can contain just the successor, while the open filter hides it when held.
  const nestedOnly = (status: OrderStatus, prior: (value: Order, pass: number) => Order) => {
    const f = buildBracketOrders('nested-replacement', status)
    const source = fixture({ orders: [f.parent], fills: f.fills })
    const open = status === OrderStatus.Held ? [f.standaloneProfit] : [f.standaloneProfit, f.standaloneReplacementStop]
    const requested: string[] = []
    let pass = 0
    const read: BrokerReadShape = {
      ...source.read,
      orders: (query) =>
        source.read.orders(query).pipe(
          Effect.map((page) =>
            query?.status !== OrderCollection.Open
              ? page
              : {
                  value: open,
                  evidence: { ...page.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(open)) },
                },
          ),
        ),
      orderById: (id) =>
        Effect.gen(function* () {
          requested.push(id)
          const observedAt = yield* currentUtcInstant
          const order =
            id === f.standalonePriorStop.brokerOrderId
              ? prior(f.standalonePriorStop, ++pass)
              : f.standaloneReplacementStop
          const value = { ...order, observedAt }
          return {
            value,
            evidence: {
              requestId: 'direct-' + requested.length,
              status: 200,
              observedAt,
              contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
            },
          }
        }),
    }
    return { f, read, requested }
  }

  test('reads an omitted predecessor on both sides of the account cut, then verifies the held successor', async () => {
    const { f, read, requested } = nestedOnly(OrderStatus.Held, (prior) => prior)
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        const snapshot = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
        const priorId = f.standalonePriorStop.brokerOrderId
        expect(requested).toEqual([priorId, priorId, f.standaloneReplacementStop.brokerOrderId])
        expect(snapshot.snapshot.history.orders.rows).toHaveLength(2)
        expect(snapshot.snapshot.history.orders.rows[1]).toMatchObject({
          value: { ...f.standalonePriorStop, observedAt: checkedAt },
          evidence: { requestId: 'direct-2' },
        })
        expect(snapshot.recentOrders.value).toEqual([f.parent])
        expect(snapshot.openOrders.value).toEqual([f.profit, { ...f.replacementStopNested, observedAt: checkedAt }])
        expect(Result.isSuccess(decodeObservedBrokerSnapshot(snapshot))).toBe(true)
      }),
    )
  })

  test('reconciles the terminal successor fill without reopening the canceled profit or the replaced stop', async () => {
    const { f, read, requested } = nestedOnly(OrderStatus.Filled, (prior) => prior)
    const stop: Order = {
      ...f.replacementStopNested,
      filledQuantityAtoms: '1000000000',
      filledAt: checkedAt,
      filledAveragePriceMicros: '200050000',
      updatedAt: checkedAt,
    }
    const profit = { ...f.profit, status: OrderStatus.Canceled, canceledAt: checkedAt, updatedAt: checkedAt }
    const source = fixture({
      orders: [{ ...f.parent, legs: [profit, stop] }],
      fills: [
        ...f.fills,
        {
          ...f.fills[0]!,
          activityId: 'ratchet-stop-fill',
          brokerOrderId: stop.brokerOrderId,
          priceAtoms: '200050000000',
          side: OrderSide.Sell,
          transactionTime: checkedAt,
        },
      ],
    })
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        const snapshot = yield* capture(
          { ...source.read, orderById: read.orderById },
          { generation: 1, startedAt: checkedAt },
          15_000,
        )
        expect(requested).toEqual([f.standalonePriorStop.brokerOrderId, f.standalonePriorStop.brokerOrderId])
        expect(snapshot.openOrders.value).toEqual([])
        expect(snapshot.snapshot.history.fills.map(({ value }) => value.brokerOrderId)).toEqual([
          f.parent.brokerOrderId,
          stop.brokerOrderId,
        ])
        expect(Result.isSuccess(decodeObservedBrokerSnapshot(snapshot))).toBe(true)
      }),
    )
  })

  test('a later broker correction to a replaced stop invalidates a warm capture', async () => {
    const { read } = nestedOnly(OrderStatus.New, (prior, pass) =>
      pass <= 2 ? prior : { ...prior, replacedBy: 'another-order' },
    )
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
        yield* TestClock.adjust(1_000)
        const startedAt = yield* currentUtcInstant
        const result = yield* capture(read, { generation: 3, startedAt }, 15_000).pipe(Effect.result)
        expect(Result.isFailure(result)).toBe(true)
      }),
    )
  })

  test('rejects a wrong, unrelated, filled or changing direct predecessor', async () => {
    for (const tamper of [
      { brokerOrderId: 'other' },
      { replacedBy: 'other' },
      { accountId: 'other' },
      { status: OrderStatus.New },
      { parentBrokerOrderId: 'other' },
      { filledQuantityAtoms: '1' },
      { symbol: 'OTHER' },
      { orderType: OrderType.Limit },
      { legs: [] },
    ]) {
      const { read, requested } = nestedOnly(OrderStatus.New, (prior) => ({ ...prior, ...tamper }))
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkedAt))
          const capture = yield* makeBrokerObservationCapture()
          const result = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000).pipe(Effect.result)
          expect(Result.isFailure(result)).toBe(true)
          expect(requested.length).toBeGreaterThan(0)
        }),
      )
    }
    const { read } = nestedOnly(OrderStatus.New, (prior, pass) =>
      pass === 1 ? prior : { ...prior, limitPriceMicros: '197810000' },
    )
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        const result = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000).pipe(Effect.result)
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result))
          expect(brokerPollFailureAnnotations(result.failure)['broker.snapshot_failure_reason']).toBe('HistoryChanged')
      }),
    )
  })

  test.each(['nested-replacement', 'nested-prior'] as const)(
    'reconciles an active ratcheted bracket stop without blackout (%s)',
    async (mode) => {
      const f = buildBracketOrders(mode, OrderStatus.New)
      const source = fixture({ orders: f.historyOrders, fills: f.fills })
      const openRows: readonly Order[] = [f.standaloneProfit, f.standaloneReplacementStop]
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          source.read.orders(query).pipe(
            Effect.map((response) =>
              query?.status !== OrderCollection.Open
                ? response
                : {
                    value: openRows,
                    evidence: { ...response.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
                  },
            ),
          ),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkedAt))
          const capture = yield* makeBrokerObservationCapture()
          const snapshot = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
          expect(snapshot.openOrders.value).toEqual([f.profit, f.replacementStopNested])
          expect(Result.isSuccess(decodeObservedBrokerSnapshot(snapshot))).toBe(true)
        }),
      )
    },
  )

  test.each(['nested-replacement', 'nested-prior'] as const)(
    'reconciles an omitted HELD ratcheted bracket stop via exact orderById readback (%s)',
    async (mode) => {
      const f = buildBracketOrders(mode, OrderStatus.Held)
      const source = fixture({ orders: f.historyOrders, fills: f.fills })
      const openRows: readonly Order[] = [f.standaloneProfit]
      const directStop: Order = {
        ...f.standaloneReplacementStop,
        createdAt: '2026-12-10T16:05:00.123456027Z',
        submittedAt: '2026-12-10T16:05:00.123456027Z',
        updatedAt: '2026-12-10T16:05:00.123456027Z',
        observedAt: confirmedAt,
      }
      const requested: string[] = []
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          source.read.orders(query).pipe(
            Effect.map((response) =>
              query?.status !== OrderCollection.Open
                ? response
                : {
                    value: openRows,
                    evidence: { ...response.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
                  },
            ),
          ),
        orderById: (id) =>
          Effect.gen(function* () {
            requested.push(id)
            yield* TestClock.setTime(Date.parse(confirmedAt))
            return {
              value: directStop,
              evidence: {
                requestId: 'confirmed-ratcheted-held-stop',
                status: 200,
                observedAt: confirmedAt,
                contentHash: Result.getOrThrow(canonicalHashV1Result(directStop)),
              },
            }
          }),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkedAt))
          const capture = yield* makeBrokerObservationCapture()
          const snapshot = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
          expect(requested).toEqual([f.replacementStopNested.brokerOrderId])
          expect(snapshot.openOrders.value).toEqual([
            f.profit,
            { ...directStop, parentBrokerOrderId: f.parent.brokerOrderId },
          ])
          expect(Result.isSuccess(decodeObservedBrokerSnapshot(snapshot))).toBe(true)
        }),
      )
    },
  )

  test('reconciles a multi-hop SHORT (RESISTANCE_REJECTION) OCO ratcheted held stop and post-exit closed history', async () => {
    const template = observedBrokerSnapshotFixture(accountId, checkedAt, createdAt)
    const baseOrder = template.snapshot.history.orders.rows[0]?.value
    if (baseOrder === undefined) throw new Error('Expected broker fixture')
    const { filledAt: _filledAt, filledAveragePriceMicros: _filledPrice, ...openBase } = baseOrder

    const stop0: Order = {
      ...openBase,
      brokerOrderId: 'short-oco-stop-0',
      parentBrokerOrderId: 'short-oco-tp',
      clientOrderId: 'short-oco-stop-0-client',
      symbol: 'GOOGL',
      side: OrderSide.Buy,
      quantityAtoms: '5000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.OneCancelsOther,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.Replaced,
      stopPriceMicros: '275000000',
      limitPriceMicros: '275550000',
      replacedAt,
      replacedBy: 'short-oco-stop-1',
      createdAt,
      submittedAt: createdAt,
      updatedAt: replacedAt,
    }
    const stop1: Order = {
      ...stop0,
      brokerOrderId: 'short-oco-stop-1',
      clientOrderId: 'b1r_short-oco-stop-1',
      stopPriceMicros: '270900000',
      limitPriceMicros: '271440000',
      replaces: 'short-oco-stop-0',
      replacedBy: 'short-oco-stop-2',
      status: OrderStatus.Replaced,
    }
    const { parentBrokerOrderId: _p1, ...flatStop1 } = stop1
    const stop2: Order = {
      ...openBase,
      brokerOrderId: 'short-oco-stop-2',
      clientOrderId: 'b1r_short-oco-stop-2',
      symbol: 'GOOGL',
      side: OrderSide.Buy,
      quantityAtoms: '5000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.OneCancelsOther,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.Held,
      stopPriceMicros: '266500000',
      limitPriceMicros: '267030000',
      replaces: 'short-oco-stop-1',
      createdAt: replacedAt,
      submittedAt: replacedAt,
      updatedAt: replacedAt,
    }
    const ocoParent: Order = {
      ...openBase,
      brokerOrderId: 'short-oco-tp',
      clientOrderId: 'short-oco-tp-client',
      symbol: 'GOOGL',
      side: OrderSide.Buy,
      quantityAtoms: '5000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.OneCancelsOther,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.New,
      limitPriceMicros: '262000000',
      createdAt,
      submittedAt: createdAt,
      updatedAt: createdAt,
      legs: [stop0],
    }
    const { legs: _legs, ...flatParent } = ocoParent

    const source = fixture({ orders: [stop2, flatStop1, ocoParent], fills: [] })
    const directStop2: Order = { ...stop2, observedAt: confirmedAt }
    const requested: string[] = []
    const read: BrokerReadShape = {
      ...source.read,
      orders: (query) =>
        source.read.orders(query).pipe(
          Effect.map((response) =>
            query?.status !== OrderCollection.Open
              ? response
              : {
                  value: [flatParent],
                  evidence: {
                    ...response.evidence,
                    contentHash: Result.getOrThrow(canonicalHashV1Result([flatParent])),
                  },
                },
          ),
        ),
      orderById: (id) =>
        Effect.gen(function* () {
          requested.push(id)
          yield* TestClock.setTime(Date.parse(confirmedAt))
          return {
            value: directStop2,
            evidence: {
              requestId: 'confirmed-short-oco-stop-2',
              status: 200,
              observedAt: confirmedAt,
              contentHash: Result.getOrThrow(canonicalHashV1Result(directStop2)),
            },
          }
        }),
    }

    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        const snapshot = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000)
        expect(requested).toEqual(['short-oco-stop-2'])
        expect(snapshot.openOrders.value).toEqual([flatParent, { ...directStop2, parentBrokerOrderId: 'short-oco-tp' }])
      }),
    )

    // Post-exit: stop2 filled and TP parent canceled -> zero open orders, history remains valid.
    const baseFill = template.snapshot.history.fills[0]?.value
    if (baseFill === undefined) throw new Error('Expected fill fixture')
    const closedParent: Order = { ...ocoParent, status: OrderStatus.Canceled, canceledAt: checkedAt }
    const filledStop2: Order = {
      ...stop2,
      status: OrderStatus.Filled,
      filledQuantityAtoms: '5000000000',
      filledAt: checkedAt,
    }
    const stop2Fill: FillActivity = {
      ...baseFill,
      activityId: '20261210163000::short-oco-stop-2-fill',
      brokerOrderId: filledStop2.brokerOrderId,
      symbol: 'GOOGL',
      side: OrderSide.Buy,
      quantityAtoms: '5000000000',
      cumulativeQuantityAtoms: '5000000000',
      leavesQuantityAtoms: '0',
      priceAtoms: '266500000000',
      transactionTime: checkedAt,
    }
    const closedSource = fixture({ orders: [filledStop2, flatStop1, closedParent], fills: [stop2Fill] })
    const closedRead: BrokerReadShape = {
      ...closedSource.read,
      orders: (query) =>
        closedSource.read.orders(query).pipe(
          Effect.map((response) =>
            query?.status !== OrderCollection.Open
              ? response
              : {
                  value: [],
                  evidence: { ...response.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result([])) },
                },
          ),
        ),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt))
        const capture = yield* makeBrokerObservationCapture()
        const closedSnapshot = yield* capture(closedRead, { generation: 1, startedAt: checkedAt }, 15_000)
        expect(closedSnapshot.openOrders.value).toEqual([])
      }),
    )
  })

  test('fails closed on missing, broken, cyclic, loosened, TP-crossing, or tampered replaced stop lineage', async () => {
    const expectRejected = async (
      historyOrders: readonly Order[],
      openRows: readonly Order[],
      expectedMessage: string,
      directReadback?: Order,
    ) => {
      const template = observedBrokerSnapshotFixture(accountId, checkedAt, createdAt)
      const baseFill = template.snapshot.history.fills[0]?.value
      if (baseFill === undefined) throw new Error('Expected fill fixture')
      const source = fixture({ orders: historyOrders, fills: [baseFill] })
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          source.read.orders(query).pipe(
            Effect.map((response) =>
              query?.status !== OrderCollection.Open
                ? response
                : {
                    value: openRows,
                    evidence: { ...response.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)) },
                  },
            ),
          ),
        ...(directReadback === undefined
          ? {}
          : {
              orderById: () =>
                Effect.succeed({
                  value: directReadback,
                  evidence: {
                    requestId: 'tampered-readback',
                    status: 200,
                    observedAt: confirmedAt,
                    contentHash: Result.getOrThrow(canonicalHashV1Result(directReadback)),
                  },
                }),
            }),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkedAt))
          const capture = yield* makeBrokerObservationCapture()
          const result = yield* capture(read, { generation: 1, startedAt: checkedAt }, 15_000).pipe(Effect.result)
          expect(Result.isFailure(result)).toBe(true)
          if (Result.isFailure(result)) {
            expect(result.failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
            expect(result.failure.message).toBe(expectedMessage)
          }
        }),
      )
    }

    // 1. Missing replacement order in history (dangling replacedBy)
    const missing = buildBracketOrders('nested-prior', OrderStatus.New)
    await expectRejected(
      [missing.parent],
      [missing.standaloneProfit],
      'Replaced broker stop leg is missing its replacement order in broker history',
    )

    // 2. Broken replaces back-link
    const brokenBack = buildBracketOrders('nested-prior', OrderStatus.New)
    await expectRejected(
      [{ ...brokenBack.standaloneReplacementStop, replaces: 'wrong-prior-id' }, brokenBack.parent],
      [brokenBack.standaloneProfit, { ...brokenBack.standaloneReplacementStop, replaces: 'wrong-prior-id' }],
      'Replacement broker stop leg is missing or disagrees with its replaced prior order',
    )

    // 3. Loosened LONG stop (198 -> 197)
    const loosened = buildBracketOrders('nested-replacement', OrderStatus.New)
    const looserStop: Order = {
      ...loosened.replacementStopNested,
      stopPriceMicros: '197000000',
      limitPriceMicros: '196800000',
    }
    const { parentBrokerOrderId: _pL, ...flatLooserStop } = looserStop
    await expectRejected(
      [{ ...loosened.parent, legs: [loosened.profit, looserStop] }, loosened.standalonePriorStop],
      [loosened.standaloneProfit, flatLooserStop],
      'Replaced broker stop leg loosened protection or inverted stop-limit collar',
    )

    // 4. Crossed take-profit (LONG stop 205 >= TP 205)
    const crossed = buildBracketOrders('nested-replacement', OrderStatus.New)
    const crossedStop: Order = {
      ...crossed.replacementStopNested,
      stopPriceMicros: '205000000',
      limitPriceMicros: '204800000',
    }
    const { parentBrokerOrderId: _pC, ...flatCrossedStop } = crossedStop
    await expectRejected(
      [{ ...crossed.parent, legs: [crossed.profit, crossedStop] }, crossed.standalonePriorStop],
      [crossed.standaloneProfit, flatCrossedStop],
      'Replaced broker stop leg crosses or touches take-profit limit price',
    )

    // 5. Quantity inflation tampering (1000000000 -> 2000000000)
    const inflated = buildBracketOrders('nested-replacement', OrderStatus.New)
    const inflatedStop: Order = { ...inflated.replacementStopNested, quantityAtoms: '2000000000' }
    const { parentBrokerOrderId: _pI, ...flatInflatedStop } = inflatedStop
    await expectRejected(
      [{ ...inflated.parent, legs: [inflated.profit, inflatedStop] }, inflated.standalonePriorStop],
      [inflated.standaloneProfit, flatInflatedStop],
      'Replaced broker stop leg has tampered replacement terms',
    )

    // 6. Cyclic replaced_by lineage
    const cyclic = buildBracketOrders('nested-prior', OrderStatus.Replaced)
    await expectRejected(
      [
        {
          ...cyclic.standaloneReplacementStop,
          status: OrderStatus.Replaced,
          replaces: 'ratchet-stop-0',
          replacedBy: 'ratchet-stop-0',
        },
        {
          ...cyclic.parent,
          legs: [
            cyclic.profit,
            { ...cyclic.priorStopNested, replaces: 'ratchet-stop-1', replacedBy: 'ratchet-stop-1' },
          ],
        },
      ],
      [cyclic.standaloneProfit],
      'Replaced broker stop leg loosened protection or inverted stop-limit collar',
    )

    // 6b. Equal-price cyclic replaced_by lineage (passes monotonic price check, caught by cycle detector)
    const equalCyclic = buildBracketOrders('nested-prior', OrderStatus.Replaced)
    await expectRejected(
      [
        {
          ...equalCyclic.standaloneReplacementStop,
          status: OrderStatus.Replaced,
          stopPriceMicros: '198000000',
          limitPriceMicros: '197800000',
          replaces: 'ratchet-stop-0',
          replacedBy: 'ratchet-stop-0',
        },
        {
          ...equalCyclic.parent,
          legs: [
            equalCyclic.profit,
            { ...equalCyclic.priorStopNested, replaces: 'ratchet-stop-1', replacedBy: 'ratchet-stop-1' },
          ],
        },
      ],
      [equalCyclic.standaloneProfit],
      'Broker history contains cyclic stop replacement lineage',
    )

    // 7. Omitted HELD replacement stop readback mismatch (tampered stopPriceMicros)
    const readbackMismatch = buildBracketOrders('nested-replacement', OrderStatus.Held)
    await expectRejected(
      readbackMismatch.historyOrders,
      [readbackMismatch.standaloneProfit],
      'Held broker stop differs from the complete broker history',
      { ...readbackMismatch.standaloneReplacementStop, stopPriceMicros: '200200000', observedAt: confirmedAt },
    )

    // 8. Omitted HELD replacement stop when sibling take-profit is also missing
    const missingSibling = buildBracketOrders('nested-prior', OrderStatus.Held)
    await expectRejected(missingSibling.historyOrders, [], 'Open broker orders differ from the complete broker history')

    // 9. Stale status=open still reporting prior replaced stop as New
    const staleOpen = buildBracketOrders('nested-replacement', OrderStatus.New)
    await expectRejected(
      staleOpen.historyOrders,
      [staleOpen.standaloneProfit, { ...staleOpen.standalonePriorStop, status: OrderStatus.New }],
      'Open broker orders differ from the complete broker history',
    )
  })

  test('clears verifiedFees atomically on generation gap and on capture failure', async () => {
    const fees: FeeActivity[] = [
      { accountId, activityId: 'fee-initial', date: '2026-11-13', netAmountMicros: '-10000' },
    ]
    const feeKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'streamed-fee',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.01',
        details: { system_date: '2026-11-13' },
      }),
    ).key
    const feeCounts = new Map([[feeKey, 1]])
    const source = fixture({ fees })
    let streaming = false
    const read: BrokerReadShape = {
      ...source.read,
      fillActivities: () => Effect.die('unexpected REST fill read'),
      accountActivity: currentUtcInstant.pipe(
        Effect.map((observedAt) => ({
          version: 'v1',
          feeVersion: 'fee-v1',
          ...(streaming ? { sessionEvidence: 'stable-stream-session' } : {}),
          fills: [],
          feeCounts,
          evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
        })),
      ),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-11-13T18:00:01.000Z'))
        const capture = yield* makeBrokerObservationCapture()
        const observe = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { startedAt, generation }, 15_000)))
        // Generation 1 populates previous + verifiedFees.
        yield* observe(1)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(1)
        // Generation 2 (continuous) reuses verifiedFees.
        yield* observe(2)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(1)
        // Generation 4 (generation gap!) MUST clear verifiedFees atomically and re-read REST fees.
        yield* observe(4)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(2)
        // Generation 5 fails on account read -> MUST clear verifiedFees atomically!
        source.failAccount(
          new BrokerReadError({
            operation: 'account',
            kind: BrokerReadErrorKind.Transport,
            retryable: true,
            message: 'synthetic account error',
          }),
        )
        expect(Result.isFailure(yield* observe(5).pipe(Effect.result))).toBe(true)
        source.failAccount(undefined)
        // Generation 6 after error MUST re-read REST fees rather than serving stale verifiedFees.
        streaming = true
        yield* observe(6)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(3)
        // REST can correct a fee before Activity SSE moves its cursor.
        fees[0] = { ...fees[0]!, netAmountMicros: '-20000' }
        const correction = yield* observe(8).pipe(Effect.result)
        expect(correction).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'Alpaca Activity SSE and fee authority have not converged' },
        })
      }),
    )
  })

  test('slides bracket once on fresh HistoryChanged when unfenced and fails closed otherwise', async () => {
    const baseTemplate = observedBrokerSnapshotFixture(
      accountId,
      '2026-12-28T20:01:27.000Z',
      '2026-12-28T20:01:25.000Z',
    ).snapshot.history
    const baseOrder = baseTemplate.orders.rows[0]!.value
    const baseFill = baseTemplate.fills[0]!.value
    const convergedOrder: Order = {
      ...baseOrder,
      brokerOrderId: 'trade-42-sell',
      clientOrderId: 'trade-42-sell-client',
      submittedAt: '2026-12-28T20:01:24.592Z',
      updatedAt: '2026-12-28T20:01:26.475Z',
      filledAt: '2026-12-28T20:01:26.474Z',
    }
    const convergedFill: FillActivity = {
      ...baseFill,
      activityId: 'trade-42-fill',
      brokerOrderId: 'trade-42-sell',
      transactionTime: '2026-12-28T20:01:26.474Z',
    }
    const runScenario = (opts: {
      readonly sequence: readonly (readonly Order[])[]
      readonly fills: readonly FillActivity[]
      readonly canSlide: boolean
      readonly primePrevious?: boolean
      readonly withActivityFees?: boolean
    }) => {
      let orders: Order[] = [...opts.sequence[0]!]
      let fills: FillActivity[] = [...opts.fills]
      let allHistoryReads = 0
      let priming = false
      let canSlideChecks = 0
      const canSlideEstimates: number[] = []
      let feeCalls = 0
      const fees: FeeActivity[] = opts.withActivityFees
        ? [{ accountId, activityId: 'fee-1', date: '2026-12-28', netAmountMicros: '-10000' }]
        : []
      const feeKey = Result.getOrThrow(
        decodeFeeActivityWitness({
          activity_type: 'FEE',
          ref_id: 'streamed-fee-slide',
          status: 'executed',
          currency: 'USD',
          net_amount: '-0.01',
          details: { system_date: '2026-12-28' },
        }),
      ).key
      const feeCounts = opts.withActivityFees ? new Map([[feeKey, 1]]) : new Map<string, number>()
      const source = fixture({ orders, fills, fees })
      const read: BrokerReadShape = {
        ...source.read,
        ...(opts.withActivityFees
          ? {
              accountActivity: currentUtcInstant.pipe(
                Effect.map((observedAt) => ({
                  version: 'act-v1',
                  feeVersion: 'fee-v1',
                  sessionEvidence: 'stable-session',
                  fills: fills.map((value) => ({
                    value,
                    evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
                  })),
                  feeCounts,
                  evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
                })),
              ),
            }
          : {}),
        feeActivities: (query) => {
          feeCalls += 1
          return source.read.feeActivities(query)
        },
        orders: (query) => {
          if (query?.status === OrderCollection.All && query.until !== undefined && !priming) {
            const idx = Math.min(allHistoryReads, opts.sequence.length - 1)
            orders.length = 0
            orders.push(...opts.sequence[idx]!)
            allHistoryReads += 1
          }
          return source.read.orders(query)
        },
      }
      return run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-12-28T20:01:27.000Z'))
          const capture = yield* makeBrokerObservationCapture()
          if (opts.primePrevious) {
            const primingOrders = [...opts.sequence[0]!]
            priming = true
            orders.length = 0
            orders.push(...opts.sequence[1]!)
            const primed = yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
            expect(primed.snapshot.history.orders.rows.map((r) => r.value.brokerOrderId)).toEqual(['trade-42-sell'])
            priming = false
            orders.length = 0
            orders.push(...primingOrders)
            allHistoryReads = 0
            feeCalls = 0
            yield* TestClock.adjust(1_000)
          }
          const result = yield* capture(
            read,
            { generation: opts.primePrevious ? 2 : 1, startedAt: yield* currentUtcInstant },
            15_000,
            {
              canSlideHistory: (estimatedAdditionalReads) =>
                Effect.sync(() => {
                  canSlideChecks += 1
                  canSlideEstimates.push(estimatedAdditionalReads)
                  return opts.canSlide
                }),
            },
          ).pipe(Effect.result)
          return {
            result,
            allHistoryReads,
            canSlideChecks,
            canSlideEstimates,
            feeCalls,
            accountCalls: source.calls.filter((c) => c === 'account').length,
          }
        }),
      )
    }

    // 1. Fresh post-mutation cut sees pre-convergence before, converged after; slides once & reuses fees.
    const slid = await runScenario({
      sequence: [[], [convergedOrder], [convergedOrder]],
      fills: [convergedFill],
      canSlide: true,
      withActivityFees: true,
    })
    expect(Result.isSuccess(slid.result)).toBe(true)
    if (Result.isSuccess(slid.result)) {
      expect(slid.result.success.snapshot.history.orders.rows.map((r) => r.value.brokerOrderId)).toEqual([
        'trade-42-sell',
      ])
    }
    expect(slid.canSlideChecks).toBe(1)
    expect(slid.canSlideEstimates).toEqual([4])
    expect(slid.allHistoryReads).toBe(3)
    expect(slid.accountCalls).toBe(2)
    expect(slid.feeCalls).toBe(1)

    // 2. Negative control: fenced ticket / insufficient budget refuses slide and fails with HistoryChanged.
    // Without a ready activity stream, estimate includes fill + fee page reads (3 + 1 + 1 + 1 = 6).
    const fenced = await runScenario({
      sequence: [[], [convergedOrder], [convergedOrder]],
      fills: [convergedFill],
      canSlide: false,
    })
    expect(fenced.canSlideChecks).toBe(1)
    expect(fenced.canSlideEstimates).toEqual([6])
    expect(fenced.allHistoryReads).toBe(2)
    expect(fenced.result).toMatchObject({
      _tag: 'Failure',
      failure: { cause: { failure: { reason: 'HistoryChanged' } } },
    })

    // 3. Negative control: continuous cached generation NEVER slides even when canSlide is true.
    const cachedDrift = await runScenario({
      sequence: [[], [convergedOrder], [convergedOrder]],
      fills: [convergedFill],
      canSlide: true,
      primePrevious: true,
    })
    expect(cachedDrift.canSlideChecks).toBe(0)
    expect(cachedDrift.allHistoryReads).toBe(1)
    expect(cachedDrift.result).toMatchObject({
      _tag: 'Failure',
      failure: { cause: { failure: { reason: 'HistoryChanged' } } },
    })

    // 4. Negative control: repeated change on the slid after-read fails closed after strictly 1 slide.
    const secondOrder: Order = { ...convergedOrder, brokerOrderId: 'trade-42-second', clientOrderId: 'second-client' }
    const stillChanging = await runScenario({
      sequence: [[], [convergedOrder], [convergedOrder, secondOrder]],
      fills: [convergedFill],
      canSlide: true,
    })
    expect(stillChanging.canSlideChecks).toBe(1)
    expect(stillChanging.allHistoryReads).toBe(3)
    expect(stillChanging.result).toMatchObject({
      _tag: 'Failure',
      failure: { cause: { failure: { reason: 'HistoryChanged' } } },
    })
  })

  test('includes replaced-stop orderById reads and exact fill page reads in bracket-slide quota estimate', async () => {
    const baseTemplate = observedBrokerSnapshotFixture(
      accountId,
      '2026-12-28T20:01:27.000Z',
      '2026-12-28T20:01:25.000Z',
    ).snapshot.history
    const baseOrder = baseTemplate.orders.rows[0]!.value
    const baseFill = baseTemplate.fills[0]!.value
    const parentId = 'slide-bracket-parent'
    const fillQuantityAtoms = baseOrder.filledQuantityAtoms
    const {
      filledAt: _ignoredFilledAt,
      filledAveragePriceMicros: _ignoredFillPrice,
      ...orderWithoutFillMeta
    } = baseOrder
    const profitLeg: Order = {
      ...orderWithoutFillMeta,
      brokerOrderId: 'slide-profit-1',
      clientOrderId: 'slide-profit-1-client',
      parentBrokerOrderId: parentId,
      orderClass: OrderClass.Bracket,
      orderType: OrderType.Limit,
      side: OrderSide.Sell,
      status: OrderStatus.Canceled,
      timeInForce: TimeInForce.Day,
      quantityAtoms: fillQuantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: '205000000',
      submittedAt: '2026-12-28T20:01:25.000Z',
      updatedAt: '2026-12-28T20:01:26.000Z',
    }
    const stopLeg: Order = {
      ...profitLeg,
      brokerOrderId: 'slide-stop-1',
      clientOrderId: 'slide-stop-1-client',
      orderType: OrderType.StopLimit,
      replaces: 'slide-stop-0',
      stopPriceMicros: '199000000',
      limitPriceMicros: '198800000',
    }
    const { parentBrokerOrderId: _ignoredParent, replaces: _ignoredReplaces, ...priorStopBase } = stopLeg
    const priorStop: Order = {
      ...priorStopBase,
      brokerOrderId: 'slide-stop-0',
      clientOrderId: 'slide-stop-0-client',
      status: OrderStatus.Replaced,
      replacedBy: stopLeg.brokerOrderId,
      replacedAt: '2026-12-28T20:01:25.000Z',
      stopPriceMicros: '198000000',
      limitPriceMicros: '197800000',
    }
    const bracketParent: Order = {
      ...baseOrder,
      brokerOrderId: parentId,
      clientOrderId: 'slide-bracket-parent-client',
      orderClass: OrderClass.Bracket,
      timeInForce: TimeInForce.Day,
      submittedAt: '2026-12-28T20:01:24.592Z',
      updatedAt: '2026-12-28T20:01:26.475Z',
      filledAt: '2026-12-28T20:01:26.474Z',
      legs: [profitLeg, stopLeg],
    }
    const fill1: FillActivity = {
      ...baseFill,
      activityId: 'slide-fill-1',
      brokerOrderId: parentId,
      quantityAtoms: (BigInt(fillQuantityAtoms) / 2n).toString(),
      transactionTime: '2026-12-28T20:01:26.470Z',
    }
    const fill2: FillActivity = {
      ...baseFill,
      activityId: 'slide-fill-2',
      brokerOrderId: parentId,
      quantityAtoms: (BigInt(fillQuantityAtoms) - BigInt(fill1.quantityAtoms)).toString(),
      transactionTime: '2026-12-28T20:01:26.474Z',
    }
    const feeKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'streamed-fee-stop-slide',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.01',
        details: { system_date: '2026-12-28' },
      }),
    ).key
    const fees: FeeActivity[] = [{ accountId, activityId: 'fee-1', date: '2026-12-28', netAmountMicros: '-10000' }]
    const feeCounts = new Map([[feeKey, 1]])

    const runScenario = (opts: {
      readonly withActivityFees?: boolean
      readonly splitFillPages?: boolean
      readonly canSlide: boolean
    }) => {
      const orders: Order[] = []
      const fills: readonly FillActivity[] = opts.splitFillPages
        ? [fill1, fill2]
        : [{ ...fill1, quantityAtoms: fillQuantityAtoms }]
      let allHistoryReads = 0
      const canSlideEstimates: number[] = []
      const source = fixture({
        orders,
        openOrders: [],
        fills,
        fees: opts.withActivityFees ? fees : [],
        orderById: (id) => {
          if (id === priorStop.brokerOrderId) return priorStop
          throw new Error(`unexpected order lookup: ${id}`)
        },
      })
      const read: BrokerReadShape = {
        ...source.read,
        ...(opts.withActivityFees
          ? {
              accountActivity: currentUtcInstant.pipe(
                Effect.map((observedAt) => ({
                  version: 'act-v1',
                  feeVersion: 'fee-v1',
                  sessionEvidence: 'stable-session',
                  fills: fills.map((value) => ({
                    value,
                    evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
                  })),
                  feeCounts,
                  evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
                })),
              ),
            }
          : {}),
        ...(opts.splitFillPages
          ? {
              fillActivities: (query) =>
                currentUtcInstant.pipe(
                  Effect.map((observedAt) => {
                    const page =
                      query?.pageToken === undefined
                        ? { items: [fill1], nextPageToken: fill1.activityId }
                        : { items: [fill2] }
                    return {
                      value: page,
                      evidence: {
                        requestId: `fills-${query?.pageToken ?? 'head'}`,
                        status: 200,
                        contentHash: Result.getOrThrow(canonicalHashV1Result(page)),
                        observedAt,
                      },
                    }
                  }),
                ),
            }
          : {}),
        orders: (query) => {
          if (query?.status === OrderCollection.All && query.until !== undefined) {
            orders.length = 0
            if (allHistoryReads > 0) orders.push(bracketParent)
            allHistoryReads += 1
          }
          return source.read.orders(query)
        },
      }
      return run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-12-28T20:01:27.000Z'))
          const capture = yield* makeBrokerObservationCapture()
          const result = yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000, {
            canSlideHistory: (estimatedAdditionalReads) =>
              Effect.sync(() => {
                canSlideEstimates.push(estimatedAdditionalReads)
                return opts.canSlide
              }),
          }).pipe(Effect.result)
          return {
            result,
            canSlideEstimates,
            allHistoryReads,
            orderByIdCalls: source.calls.filter((c) => c === `order:${priorStop.brokerOrderId}`).length,
          }
        }),
      )
    }

    // With ready activity stream: 3 bracket + 1 order page + 1 replaced-stop orderById = 5.
    const withStream = await runScenario({ withActivityFees: true, canSlide: true })
    expect(withStream.result).toMatchObject({ _tag: 'Success' })
    expect(withStream.canSlideEstimates).toEqual([5])
    expect(withStream.orderByIdCalls).toBe(2)

    // Without ready activity stream: 3 bracket + 1 order page + 1 orderById + 1 fill page + 1 fee page = 7.
    const withoutStream = await runScenario({ canSlide: false })
    expect(withoutStream.canSlideEstimates).toEqual([7])
    expect(withoutStream.orderByIdCalls).toBe(1)

    // With two short fill pages: uses exact fill page count (2) rather than floor(2 / 100) + 1 (1) => 8.
    const twoFillPages = await runScenario({ splitFillPages: true, canSlide: true })
    expect(twoFillPages.result).toMatchObject({ _tag: 'Success' })
    expect(twoFillPages.canSlideEstimates).toEqual([8])
    expect(twoFillPages.allHistoryReads).toBe(3)
    expect(twoFillPages.orderByIdCalls).toBe(2)
  })

  test('makeProjectedBrokerRead always delegates assetBySymbol live without caching stale authorization', async () => {
    const source = fixture()
    let freshCalls = 0
    let tradable = true
    const authPurposes: AssetReadPurpose[] = []
    const observedAt = '2026-12-28T18:32:00.000Z'
    const baseRead: BrokerReadShape = {
      ...source.read,
      assetBySymbol: (symbol, purpose) =>
        Effect.sync(() => {
          freshCalls += 1
          authPurposes.push(purpose)
          const asset = { ...brokerAssetFixture(symbol, observedAt), tradable }
          return {
            value: asset,
            evidence: {
              requestId: `req-asset-${freshCalls}`,
              status: 200,
              contentHash: Result.getOrThrow(canonicalHashV1Result(asset)),
              observedAt,
            },
          }
        }),
    }
    const fakeObservations: BrokerObservations['Service'] = {
      readState: Effect.die('unused'),
      readForReconciliation: Effect.die('unused'),
      readForSubmit: () => Effect.die('unused'),
      invalidate: Effect.void,
      health: Effect.die('unused'),
    } as unknown as BrokerObservations['Service']

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        const projected = yield* makeProjectedBrokerRead(baseRead)

        const first = yield* projected.assetBySymbol('NVDA', AssetReadPurpose.ExecutionAuthorization)
        expect(first.value.tradable).toBe(true)

        tradable = false
        const second = yield* projected.assetBySymbol('NVDA', AssetReadPurpose.ExecutionAuthorization)
        expect(second.value.tradable).toBe(false)
        expect(second.evidence.requestId).not.toBe(first.evidence.requestId)

        yield* projected.assetBySymbol('NVDA', AssetReadPurpose.EntryEligibility)
        yield* projected.projection!.fresh.assetBySymbol('NVDA', AssetReadPurpose.ExecutionAuthorization)
        expect(freshCalls).toBe(4)
        expect(authPurposes).toEqual([
          AssetReadPurpose.ExecutionAuthorization,
          AssetReadPurpose.ExecutionAuthorization,
          AssetReadPurpose.EntryEligibility,
          AssetReadPurpose.ExecutionAuthorization,
        ])
      }).pipe(Effect.provideService(BrokerObservations, fakeObservations), Effect.provide(TestClock.layer())),
    )
  })

  const settledOrderFixture = () => {
    const nowIso = '2026-12-28T20:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const oldBaseMs = nowMs - 48 * 60 * 60 * 1_000
    const recentBaseMs = nowMs - 5 * 60 * 1_000
    const template = observedBrokerSnapshotFixture(accountId, nowIso, new Date(oldBaseMs).toISOString())
    const {
      filledAt: _filledAt,
      filledAveragePriceMicros: _price,
      ...baseOrder
    } = template.snapshot.history.orders.rows[0]!.value
    const makeTerminal = (id: string, submittedMs: number): Order => {
      const at = new Date(submittedMs).toISOString()
      return {
        ...baseOrder,
        brokerOrderId: id,
        clientOrderId: `client-${id}`,
        status: OrderStatus.Canceled,
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '0',
        createdAt: at,
        submittedAt: at,
        updatedAt: at,
        canceledAt: at,
        observedAt: at,
      }
    }
    const { canceledAt: _canceled, ...baseWithoutTerminal } = makeTerminal('seed', oldBaseMs)
    const priorStop: Order = {
      ...baseWithoutTerminal,
      brokerOrderId: 'hist-replaced-stop',
      clientOrderId: 'client-hist-replaced-stop',
      parentBrokerOrderId: 'hist-parent',
      side: OrderSide.Sell,
      orderClass: OrderClass.Simple,
      orderType: OrderType.StopLimit,
      status: OrderStatus.Replaced,
      stopPriceMicros: '100000000',
      limitPriceMicros: '99900000',
      replacedBy: 'hist-replacement-stop',
      replacedAt: new Date(oldBaseMs - 602_000).toISOString(),
      createdAt: new Date(oldBaseMs - 603_000).toISOString(),
      submittedAt: new Date(oldBaseMs - 603_000).toISOString(),
      updatedAt: new Date(oldBaseMs - 602_000).toISOString(),
    }
    const replacementStop: Order = {
      ...baseWithoutTerminal,
      brokerOrderId: 'hist-replacement-stop',
      clientOrderId: 'client-hist-replacement-stop',
      parentBrokerOrderId: 'hist-parent',
      side: OrderSide.Sell,
      orderClass: OrderClass.Simple,
      orderType: OrderType.StopLimit,
      status: OrderStatus.Canceled,
      stopPriceMicros: '101000000',
      limitPriceMicros: '100900000',
      replaces: priorStop.brokerOrderId,
      canceledAt: new Date(oldBaseMs - 601_000).toISOString(),
      createdAt: new Date(oldBaseMs - 602_000).toISOString(),
      submittedAt: new Date(oldBaseMs - 602_000).toISOString(),
      updatedAt: new Date(oldBaseMs - 601_000).toISOString(),
    }
    const takeProfitLeg: Order = {
      ...baseWithoutTerminal,
      brokerOrderId: 'hist-take-profit',
      clientOrderId: 'client-hist-take-profit',
      parentBrokerOrderId: 'hist-parent',
      side: OrderSide.Sell,
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      status: OrderStatus.Canceled,
      limitPriceMicros: '120000000',
      canceledAt: new Date(oldBaseMs - 601_000).toISOString(),
      createdAt: new Date(oldBaseMs - 600_000).toISOString(),
      submittedAt: new Date(oldBaseMs - 600_000).toISOString(),
      updatedAt: new Date(oldBaseMs - 601_000).toISOString(),
    }
    const tailParent: Order = {
      ...makeTerminal('hist-parent', oldBaseMs - 600_000),
      side: OrderSide.Buy,
      orderClass: OrderClass.Bracket,
      legs: [takeProfitLeg, replacementStop],
    }
    const orders: Order[] = [
      ...Array.from({ length: 10 }, (_, i) => makeTerminal(`recent-${i}`, recentBaseMs - i * 1_000)),
      ...Array.from({ length: 1_200 }, (_, i) =>
        i === 600 ? tailParent : makeTerminal(`old-${i}`, oldBaseMs - i * 1_000),
      ),
    ]
    const counts = { pages: 0, predecessors: 0 }
    const feeKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'tail-fee',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.01',
        details: { system_date: '2026-12-28' },
      }),
    ).key
    const feeCounts = new Map([[feeKey, 1]])
    const fees: FeeActivity[] = [{ accountId, activityId: 'tail-fee', date: '2026-12-28', netAmountMicros: '-10000' }]
    const filledOrder = {
      ...template.snapshot.history.orders.rows[0]!.value,
      submittedAt: new Date(oldBaseMs - 1_180_000).toISOString(),
      createdAt: new Date(oldBaseMs - 1_180_000).toISOString(),
      filledAt: new Date(oldBaseMs - 1_179_000).toISOString(),
      updatedAt: new Date(oldBaseMs - 1_179_000).toISOString(),
    }
    const filledIndex = orders.findIndex(({ brokerOrderId }) => brokerOrderId === 'old-1180')
    orders[filledIndex] = filledOrder
    const fills = [
      {
        ...template.snapshot.history.fills[0]!,
        value: { ...template.snapshot.history.fills[0]!.value, transactionTime: filledOrder.filledAt },
      },
    ]
    const readWithFees = fixture({ orders, fills: [], fees })
    const read: BrokerReadShape = {
      ...readWithFees.read,
      orders: (query) =>
        Effect.gen(function* () {
          if (query?.status === OrderCollection.All) counts.pages += 1
          const res = yield* readWithFees.read.orders(query)
          if (query?.status !== OrderCollection.All) return res
          const filtered = orders
            .filter((row) => query.until === undefined || (row.submittedAt ?? '') < query.until)
            .slice(0, query.limit)
            .map((row) => ({ ...row, observedAt: res.evidence.observedAt }))
          return {
            value: filtered,
            evidence: { ...res.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(filtered)) },
          }
        }),
      orderById: (id) =>
        Effect.gen(function* () {
          if (id === priorStop.brokerOrderId) counts.predecessors += 1
          const observedAt = yield* currentUtcInstant
          const value = { ...priorStop, observedAt }
          return {
            value,
            evidence: {
              requestId: `direct-${id}`,
              status: 200,
              observedAt,
              contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
            },
          }
        }),
      accountActivity: currentUtcInstant.pipe(
        Effect.map((observedAt) => ({
          version: JSON.stringify([fills.map(({ value }) => value.activityId), ...feeCounts]),
          feeVersion: JSON.stringify([...feeCounts]),
          fills: [...fills],
          feeCounts,
          evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
        })),
      ),
    }

    return { nowMs, read, counts, readWithFees, orders, filledIndex, fills, fees, feeCounts, feeKey, priorStop }
  }

  test.each(['generation gap', 'fee change'] as const)(
    'rejects a same-quantity price correction after a %s and audits the next ticket',
    async (change) => {
      const { nowMs, read, counts, orders, filledIndex, fills, feeCounts, feeKey, fees } = settledOrderFixture()
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(nowMs)
          const capture = yield* makeBrokerObservationCapture()
          const observe = (generation: number) =>
            currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { generation, startedAt }, 15_000)))
          const first = yield* observe(1)
          expect(first.snapshot.history.orders.rows[filledIndex]!.value.filledAveragePriceMicros).toBe('200000000')
          yield* TestClock.adjust(1_000)
          orders[filledIndex] = {
            ...orders[filledIndex]!,
            filledAveragePriceMicros: '201000000',
            updatedAt: yield* currentUtcInstant,
          }
          if (change === 'fee change') {
            feeCounts.set(feeKey, 2)
            fees.push({ ...fees[0]!, activityId: 'new-fee' })
          }
          const activityId = change === 'fee change' ? fills[0]!.value.activityId : 'trade-correction'
          fills[0] = {
            ...fills[0]!,
            value: { ...fills[0]!.value, activityId, priceAtoms: '201000000000' },
          }
          const generation = change === 'fee change' ? 2 : 3
          const result = yield* observe(generation).pipe(Effect.result)
          expect(result._tag).toBe('Failure')
          if (Result.isFailure(result)) expect(result.failure.message).toContain('settled order fill')
          counts.pages = 0
          const audited = yield* observe(generation + 1)
          expect(counts.pages).toBe(6)
          expect(audited.snapshot.history.orders.rows[filledIndex]!.value.filledAveragePriceMicros).toBe('201000000')
          expect(audited.snapshot.history.fills[0]!.value.priceAtoms).toBe('201000000000')
        }),
      )
    },
  )

  test('keeps settled orders on new head fills and discards them when a fee is pending', async () => {
    const { nowMs, read, counts, orders, filledIndex, fills, fees, feeCounts, feeKey } = settledOrderFixture()
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const capture = yield* makeBrokerObservationCapture()
        const observe = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { generation, startedAt }, 15_000)))
        yield* observe(1)
        counts.pages = 0
        counts.predecessors = 0
        yield* TestClock.adjust(1_000)
        const now = yield* currentUtcInstant
        orders.unshift({
          ...orders[filledIndex]!,
          brokerOrderId: 'new-order',
          clientOrderId: 'client-new-order',
          createdAt: now,
          submittedAt: now,
          updatedAt: now,
          filledAt: now,
        })
        fills.push({
          ...fills[0]!,
          value: { ...fills[0]!.value, activityId: 'new-fill', brokerOrderId: 'new-order', transactionTime: now },
        })
        yield* TestClock.adjust(1_000)
        const updated = yield* observe(2)
        expect(updated.snapshot.history.orders.rows[0]!.value.brokerOrderId).toBe('new-order')
        expect(updated.snapshot.history.fills.at(-1)!.value.activityId).toBe('new-fill')
        expect(counts).toEqual({ pages: 2, predecessors: 0 })
        feeCounts.set(feeKey, 2)
        const pending = yield* observe(3)
        expect(pending.pendingCashFeeCount).toBe(1)
        fees.push({ ...fees[0]!, activityId: 'new-fee' })
        counts.pages = 0
        counts.predecessors = 0
        const settled = yield* observe(4)
        expect(settled.pendingCashFeeCount).toBe(0)
        expect(settled.snapshot.history.fees).toHaveLength(2)
        expect(counts).toEqual({ pages: 6, predecessors: 2 })
      }),
    )
  })

  test('retained terminal rows cannot be rewritten through a previously returned snapshot', async () => {
    const { nowMs, read, filledIndex } = settledOrderFixture()
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const capture = yield* makeBrokerObservationCapture()
        const first = yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        const retained = first.snapshot.history.orders.rows[filledIndex]!
        Reflect.set(retained.value, 'filledAveragePriceMicros', '999000000')
        Reflect.set(retained.evidence, 'requestId', 'bad-request')
        yield* TestClock.adjust(1_000)
        const second = yield* capture(read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
        const row = second.snapshot.history.orders.rows[filledIndex]!
        expect(row.value.filledAveragePriceMicros).toBe('200000000')
        expect(row.evidence.requestId).not.toBe('bad-request')
      }),
    )
  })

  test('rereads the replaced stop when settled history expires during the broker poll', async () => {
    const { nowMs, read, counts, priorStop } = settledOrderFixture()
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const capture = yield* makeBrokerObservationCapture()
        yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        counts.pages = 0
        counts.predecessors = 0
        yield* TestClock.adjust(599_999)
        const crossed = yield* capture(
          { ...read, account: TestClock.adjust(1).pipe(Effect.andThen(read.account)) },
          { generation: 2, startedAt: yield* currentUtcInstant },
          15_000,
        )
        expect(counts).toEqual({ pages: 3, predecessors: 1 })
        const auditedStop = crossed.snapshot.history.orders.rows.find(
          ({ value }) => value.brokerOrderId === priorStop.brokerOrderId,
        )
        expect(auditedStop?.evidence.observedAt).toBe(crossed.completedAt)
      }),
    )
  })

  test('caches settled >24h terminal order tail across generation gaps, expires at 10m, and clears on failure', async () => {
    const { nowMs, read, counts, readWithFees } = settledOrderFixture()
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const pages = makeBrokerPageHints()
        const capture = yield* makeBrokerObservationCapture(pages)

        const first = yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        expect(first.snapshot.history.orders.rows).toHaveLength(1_211)
        expect(counts.pages).toBe(6)
        expect(counts.predecessors).toBe(2)

        counts.pages = 0
        counts.predecessors = 0
        yield* TestClock.adjust(1_000)
        const second = yield* capture(read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000)
        expect(second.snapshot.history.orders.rows).toHaveLength(1_211)
        expect(counts.pages).toBe(1)
        expect(counts.predecessors).toBe(0)

        counts.pages = 0
        counts.predecessors = 0
        const feesBeforeGap = readWithFees.calls.filter((call) => call === 'fees').length
        yield* TestClock.adjust(1_000)
        const afterGap = yield* capture(read, { generation: 4, startedAt: yield* currentUtcInstant }, 15_000)
        expect(afterGap.snapshot.history.orders.rows).toHaveLength(1_211)
        expect(counts.pages).toBe(2)
        expect(counts.predecessors).toBe(0)
        expect(readWithFees.calls.filter((call) => call === 'fees').length).toBe(feesBeforeGap + 1)

        counts.pages = 0
        counts.predecessors = 0
        yield* TestClock.setTime(nowMs + 600_000 - 1)
        yield* capture(read, { generation: 5, startedAt: yield* currentUtcInstant }, 15_000)
        expect(counts).toEqual({ pages: 1, predecessors: 0 })
        counts.pages = 0
        yield* TestClock.adjust(1)
        const audited = yield* capture(read, { generation: 7, startedAt: yield* currentUtcInstant }, 15_000)
        expect(audited.snapshot.history.orders.rows).toHaveLength(1_211)
        expect(counts.pages).toBe(6)
        expect(counts.predecessors).toBe(2)

        readWithFees.failAccount(
          new BrokerReadError({
            operation: 'account',
            kind: BrokerReadErrorKind.Transport,
            retryable: true,
            message: 'synthetic failure',
          }),
        )
        yield* TestClock.adjust(1_000)
        expect(
          Result.isFailure(
            yield* capture(read, { generation: 8, startedAt: yield* currentUtcInstant }, 15_000).pipe(Effect.result),
          ),
        ).toBe(true)
        readWithFees.failAccount(undefined)

        counts.pages = 0
        counts.predecessors = 0
        yield* TestClock.adjust(1_000)
        const recovered = yield* capture(read, { generation: 10, startedAt: yield* currentUtcInstant }, 15_000)
        expect(recovered.snapshot.history.orders.rows).toHaveLength(1_211)
        expect(counts.pages).toBe(6)
        expect(counts.predecessors).toBe(2)
      }),
    )
  })

  test('caches settled >48h fee tail across generation gaps, catches live REST corrections, expires at 10m, and clears on pending/failure', async () => {
    const nowIso = '2026-12-28T20:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const settledDate = '2026-12-24'
    const recentDate = '2026-12-28'
    const fees: FeeActivity[] = [
      ...Array.from({ length: 8 }, (_, index) => ({
        accountId,
        activityId: `recent-fee-${String(8 - index).padStart(4, '0')}`,
        date: recentDate,
        netAmountMicros: '-10000',
      })),
      ...Array.from({ length: 420 }, (_, index) => ({
        accountId,
        activityId: `settled-fee-${String(420 - index).padStart(4, '0')}`,
        date: settledDate,
        netAmountMicros: '-20000',
      })),
    ]
    const recentKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'recent-fee',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.01',
        details: { system_date: recentDate },
      }),
    ).key
    const settledKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'settled-fee',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.02',
        details: { system_date: settledDate },
      }),
    ).key
    const feeCounts = new Map<string, number>([
      [recentKey, 8],
      [settledKey, 420],
    ])
    const source = fixture({ fees: [] })
    let feePageCalls = 0
    const read: BrokerReadShape = {
      ...source.read,
      fillActivities: () => Effect.die('unexpected REST fill read'),
      feeActivities: (query) => {
        feePageCalls += 1
        return source.read.feeActivities(query).pipe(
          Effect.map((result) => {
            const cursor = query?.pageToken
            const start = cursor === undefined ? 0 : fees.findIndex((fee) => fee.activityId === cursor) + 1
            const pageSize = query?.pageSize ?? 100
            const items = fees.slice(start, start + pageSize)
            const nextPageToken = items.length === pageSize ? items.at(-1)!.activityId : undefined
            return {
              ...result,
              value: { items, ...(nextPageToken === undefined ? {} : { nextPageToken }) },
            }
          }),
        )
      },
      accountActivity: currentUtcInstant.pipe(
        Effect.map((observedAt) => ({
          version: JSON.stringify([...feeCounts]),
          feeVersion: JSON.stringify([...feeCounts]),
          fills: [],
          feeCounts,
          evidence: { status: 200, requestId: 'stream', contentHash: '0'.repeat(64), observedAt },
        })),
      ),
    }

    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const capture = yield* makeBrokerObservationCapture()
        const observe = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { startedAt, generation }, 15_000)))

        // Generation 1 cold audit fetches all 5 fee pages and retains settled tail.
        const first = yield* observe(1)
        expect(first.snapshot.history.fees).toHaveLength(428)
        expect(feePageCalls).toBe(5)

        // Retained fee rows are frozen and cannot be mutated through previously returned snapshots.
        const retainedRow = first.snapshot.history.fees[20]!
        Reflect.set(retainedRow.value, 'netAmountMicros', '-999999')
        expect(retainedRow.value.netAmountMicros).toBe('-20000')

        // Generation 2 (continuous) hits verifiedFees with 0 REST fee reads.
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        yield* observe(2)
        expect(feePageCalls).toBe(0)

        // Generation 4 (generation gap!) clears verifiedFees, hits REST page 1, and splices settled tail (1 call vs 5!).
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        const afterGap = yield* observe(4)
        expect(afterGap.snapshot.history.fees).toHaveLength(428)
        expect(feePageCalls).toBe(1)

        // A new head fee arrives: still splices settled tail in 1 page read.
        fees.unshift({ accountId, activityId: 'recent-fee-0009', date: recentDate, netAmountMicros: '-10000' })
        feeCounts.set(recentKey, 9)
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        const withNewFee = yield* observe(5)
        expect(withNewFee.snapshot.history.fees).toHaveLength(429)
        expect(feePageCalls).toBe(1)

        // At 10m TTL expiry, generation gap forces a full 5-page fee audit.
        feePageCalls = 0
        yield* TestClock.setTime(nowMs + 600_000)
        const audited = yield* observe(7)
        expect(audited.snapshot.history.fees).toHaveLength(429)
        expect(feePageCalls).toBe(5)

        // A REST fee correction on a generation gap is still caught immediately via page 1.
        fees[0] = { ...fees[0]!, netAmountMicros: '-50000' }
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        const correction = yield* observe(9).pipe(Effect.result)
        expect(correction).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'Alpaca Activity SSE and fee authority have not converged' },
        })
        expect(feePageCalls).toBe(1)

        // Restore valid fee; previous capture failed so retainedFeeTail was cleared -> next capture runs full 5-page audit.
        fees[0] = { ...fees[0]!, netAmountMicros: '-10000' }
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        yield* observe(10)
        expect(feePageCalls).toBe(5)

        // Pending cash fee clears retainedFeeTail -> next settled capture runs full 5-page audit.
        feeCounts.set(recentKey, 10)
        const pending = yield* observe(11)
        expect(pending.pendingCashFeeCount).toBe(1)
        fees.unshift({ accountId, activityId: 'recent-fee-0010', date: recentDate, netAmountMicros: '-10000' })
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        const resettled = yield* observe(12)
        expect(resettled.pendingCashFeeCount).toBe(0)
        expect(resettled.snapshot.history.fees).toHaveLength(430)
        // Pending cash fee cleared retainedFeeTail; adding recent-fee-0010 shifted the 4 prefetched page cursors (1 + 4 + 4 = 9).
        expect(feePageCalls).toBe(9)
      }),
    )
  })

  test('RetainedFees mode reuses settled fee tail across captures while keeping live after-bracket reads to detect unwitnessed REST fees', async () => {
    const nowIso = '2026-12-28T20:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const fees: FeeActivity[] = [
      ...Array.from({ length: 5 }, (_, index) => ({
        accountId,
        activityId: `rf-recent-${5 - index}`,
        date: '2026-12-28',
        netAmountMicros: '-10000',
      })),
      ...Array.from({ length: 250 }, (_, index) => ({
        accountId,
        activityId: `rf-settled-${250 - index}`,
        date: '2026-12-24',
        netAmountMicros: '-20000',
      })),
    ]
    const recentKey = Result.getOrThrow(
      decodeFeeActivityWitness({
        activity_type: 'FEE',
        ref_id: 'rf-recent',
        status: 'executed',
        currency: 'USD',
        net_amount: '-0.01',
        details: { system_date: '2026-12-28' },
      }),
    ).key
    const feeCounts = new Map([[recentKey, 5]])
    let feeVersion = 'rf-v1'
    let driftAfterBefore = false
    let injectUnwitnessedFeeOnAccountRead = false
    let witnessReads = 0
    let feePageCalls = 0
    const source = fixture({ fees: [] })
    const read: BrokerReadShape = {
      ...source.read,
      account: Effect.suspend(() => {
        if (injectUnwitnessedFeeOnAccountRead) {
          injectUnwitnessedFeeOnAccountRead = false
          fees.unshift({
            accountId,
            activityId: 'rf-unwitnessed-mid-bracket',
            date: '2026-12-28',
            netAmountMicros: '-15000',
          })
        }
        return source.read.account
      }),
      feeActivities: (query) => {
        feePageCalls += 1
        return source.read.feeActivities(query).pipe(
          Effect.map((result) => {
            const cursor = query?.pageToken
            const start = cursor === undefined ? 0 : fees.findIndex((fee) => fee.activityId === cursor) + 1
            const pageSize = query?.pageSize ?? 100
            const items = fees.slice(start, start + pageSize)
            const nextPageToken = items.length === pageSize ? items.at(-1)!.activityId : undefined
            return {
              ...result,
              value: { items, ...(nextPageToken === undefined ? {} : { nextPageToken }) },
            }
          }),
        )
      },
      retainedFeeWitnesses: Effect.suspend(() => {
        witnessReads += 1
        const version = driftAfterBefore && witnessReads === 3 ? `${feeVersion}-drifted` : feeVersion
        return Effect.succeed({ feeVersion: version, feeCounts })
      }),
    }

    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const capture = yield* makeBrokerObservationCapture()
        const observe = (generation: number) =>
          currentUtcInstant.pipe(Effect.flatMap((startedAt) => capture(read, { startedAt, generation }, 15_000)))

        // Cold capture reads both before and after brackets (3 + 3 = 6 pages) and retains the settled >48h fee tail.
        const first = yield* observe(1)
        expect(first.snapshot.history.fees).toHaveLength(255)
        expect(feePageCalls).toBe(6)

        // Subsequent continuous capture reuses previous before-cut and splices settled tail on after in 1 page read.
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        const second = yield* observe(2)
        expect(second.snapshot.history.fees).toHaveLength(255)
        expect(feePageCalls).toBe(1)

        // Generation-gap cold capture with an unwitnessed REST fee arriving during the account read MUST detect
        // HistoryChanged (using 1 page before + 1 page after via settled tail), never accepting stale before-fees.
        feePageCalls = 0
        injectUnwitnessedFeeOnAccountRead = true
        yield* TestClock.adjust(1_000)
        const midBracketFee = yield* observe(4).pipe(Effect.result)
        expect(midBracketFee).toMatchObject({
          _tag: 'Failure',
          failure: { cause: { failure: { reason: 'HistoryChanged' } } },
        })
        expect(feePageCalls).toBe(2)

        // Immediately retrying after transient HistoryChanged MUST retain the settled fee tail (2 pages, not 6 cold pages).
        feePageCalls = 0
        yield* TestClock.adjust(1_000)
        const recoveredAfterTransient = yield* observe(5)
        expect(recoveredAfterTransient.snapshot.history.fees).toHaveLength(256)
        expect(feePageCalls).toBe(2)

        // Mid-capture witness drift between before and after still fails closed with FeeWitnessVersionChanged.
        driftAfterBefore = true
        witnessReads = 0
        feeVersion = 'rf-v2'
        yield* TestClock.adjust(1_000)
        const drifted = yield* observe(6).pipe(Effect.flip)
        expect(drifted.message).toBe('Alpaca Activity SSE and fee authority have not converged')
        expect(brokerPollFailureAnnotations(drifted)).toEqual({
          'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
          'broker.snapshot_failure_reason': 'FeeWitnessVersionChanged',
        })
      }),
    )
  })

  test('retains immutable settled order tail across transient HistoryChanged invalidation without cold rebuild', async () => {
    const { nowMs, read, counts, orders, filledIndex } = settledOrderFixture()
    const { filledAt: _filledAt, filledAveragePriceMicros: _avgPrice, ...orderBase } = orders[filledIndex]!
    let injectMidBracketOrder = false
    let orderAllCalls = 0
    const mutatingRead: BrokerReadShape = {
      ...read,
      orders: (query) =>
        Effect.suspend(() => {
          if (injectMidBracketOrder && query?.status === OrderCollection.All) {
            orderAllCalls += 1
            if (orderAllCalls === 2) {
              injectMidBracketOrder = false
              orders.unshift({
                ...orderBase,
                brokerOrderId: 'mid-bracket-transient-order',
                clientOrderId: 'client-mid-bracket-transient-order',
                status: OrderStatus.Canceled,
                filledQuantityAtoms: '0',
                createdAt: '2026-12-28T20:00:00.500Z',
                submittedAt: '2026-12-28T20:00:00.500Z',
                updatedAt: '2026-12-28T20:00:00.500Z',
                canceledAt: '2026-12-28T20:00:00.500Z',
              })
            }
          }
          return read.orders(query)
        }),
    }

    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const pages = makeBrokerPageHints()
        const capture = yield* makeBrokerObservationCapture(pages)

        const first = yield* capture(mutatingRead, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
        expect(first.snapshot.history.orders.rows).toHaveLength(1_211)
        expect(counts.pages).toBe(6)
        expect(counts.predecessors).toBe(2)

        // Inject a new live order mid-bracket on a generation gap (with sliding disabled) to trigger transient HistoryChanged.
        counts.pages = 0
        counts.predecessors = 0
        injectMidBracketOrder = true
        yield* TestClock.adjust(1_000)
        const transient = yield* capture(mutatingRead, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000, {
          canSlideHistory: () => Effect.succeed(false),
        }).pipe(Effect.result)
        expect(transient).toMatchObject({
          _tag: 'Failure',
          failure: { cause: { failure: { reason: 'HistoryChanged' } } },
        })
        expect(counts.predecessors).toBe(0)

        // Next capture MUST still reuse retainedTail (2 pages total, 0 predecessors, NOT 6 pages + 2 predecessors).
        counts.pages = 0
        counts.predecessors = 0
        yield* TestClock.adjust(1_000)
        const recovered = yield* capture(mutatingRead, { generation: 4, startedAt: yield* currentUtcInstant }, 15_000)
        expect(recovered.snapshot.history.orders.rows).toHaveLength(1_212)
        expect(counts.pages).toBe(2)
        expect(counts.predecessors).toBe(0)
      }),
    )
  })
})
