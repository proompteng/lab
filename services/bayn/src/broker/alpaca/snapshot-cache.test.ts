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
import { brokerPollFailureAnnotations } from '../../composition/broker-observation-runtime'
import { checkHealth } from '../../health/program'
import { makeBrokerObservationStore } from '../../db/broker-observations'
import { config as runtimeConfig, provenance, readyState } from '../../testing/runtime-fixtures'
import { statusFacts } from '../../http'
import { readStableBrokerSnapshot } from '../../simulation-reconciliation/broker-history'
import { currentUtcInstant } from '../../time'
import { unusedAssetBySymbol, unusedMarketCalendar } from '../alpaca-test-support'
import { decodeFeeActivityWitness } from './activity-fees'
import { BrokerPollFailureReason, BrokerReadError, BrokerReadErrorKind } from './failures'
import {
  AccountStatus,
  OrderClass,
  OrderCollection,
  OrderSide,
  OrderStatus,
  OrderType,
  SortDirection,
  TimeInForce,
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
          ? orders.filter((order) => order.status === OrderStatus.Accepted)
          : orders
      }),
    fillActivities: (query) => observe(`fills:${JSON.stringify(query)}`, () => ({ items: history.fills ?? [] })),
    feeActivities: () => observe('fees', () => ({ items: history.fees ?? [] })),
    orderById: () => Effect.die(new Error('unexpected order lookup')),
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
          broker: { readAvailable: false, reasonCode: 'BROKER_CASH_FEES_PENDING', error: 'BROKER_CASH_FEES_PENDING' },
        })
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
              readAvailable: false,
              reasonCode: 'BROKER_ACCOUNT_PERMISSION_DRIFT',
              error: 'BROKER_ACCOUNT_PERMISSION_DRIFT',
            },
          })
        }
        snapshot = settled
        expect((yield* facts()).status).toMatchObject({
          operational: { ready: true },
          broker: { readAvailable: true, reasonCode: null, error: null },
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
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(5)
        const unavailableReplay = (kind: BrokerReadErrorKind) => ({
          ...read,
          accountActivity: Effect.fail(
            new BrokerReadError({ operation: 'fill-activities', kind, message: 'fixture', retryable: true }),
          ),
        })
        const timedOut = yield* capture(
          unavailableReplay(BrokerReadErrorKind.Timeout),
          { generation: 7, startedAt: yield* currentUtcInstant },
          15_000,
        ).pipe(Effect.result)
        expect(timedOut).toMatchObject({ _tag: 'Failure', failure: { kind: BrokerReadErrorKind.Timeout } })
        const rateLimited = yield* capture(
          unavailableReplay(BrokerReadErrorKind.RateLimited),
          { generation: 8, startedAt: yield* currentUtcInstant },
          15_000,
        ).pipe(Effect.result)
        expect(rateLimited).toMatchObject({ _tag: 'Failure', failure: { kind: BrokerReadErrorKind.RateLimited } })
      }),
    )
  })

  test('reads PAPER fee identities and coin prices once per streamed change and rejects a fee gap', async () => {
    const fees: FeeActivity[] = []
    let feeCounts: ReadonlyMap<string, number> = new Map()
    const source = fixture({ fees })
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
        fees.push({ ...confirmed, coinDebit: { ...confirmed.coinDebit, quantityAtoms: '100000' } })
        const incorrect = yield* observe(4).pipe(Effect.flip)
        expect(incorrect.message).toBe(missing.message)
        fees[0] = confirmed
        const recovered = yield* observe(5)
        expect(recovered.snapshot.history.fees.map(({ value }) => value)).toEqual([confirmed])
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
        yield* observe(6)
        expect(source.calls.filter((call) => call === 'fees')).toHaveLength(4)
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
        expect(yield* observeAfterRestart(8).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'Alpaca Activity SSE and fee authority have not converged' },
        })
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
        expect(yield* observe(7).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'Alpaca Activity SSE and fee authority have not converged' },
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
      expect(Date.parse(recovered.completedAt) - startedAt).toBe(150)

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
})

describe('mid-bracket open order collection', () => {
  const buildNflxBracketFixture = (entryAt: string, startAt: string, cancelAt: string, fillerCount: number) => {
    const template = observedBrokerSnapshotFixture(accountId, startAt, entryAt)
    const baseParent = template.snapshot.history.orders.rows[0]?.value
    const baseFill = template.snapshot.history.fills[0]?.value
    if (baseParent === undefined || baseFill === undefined) throw new Error('Expected broker fixture')
    const { filledAt: _filledAt, filledAveragePriceMicros: _filledPrice, ...openBase } = baseParent

    const profitOpen: Order = {
      ...openBase,
      brokerOrderId: 'nflx-profit',
      parentBrokerOrderId: 'nflx-parent',
      clientOrderId: 'nflx-profit-client',
      symbol: 'NFLX',
      side: OrderSide.Sell,
      quantityAtoms: '242000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Bracket,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.New,
      limitPriceMicros: '59200000',
      createdAt: entryAt,
      submittedAt: entryAt,
      updatedAt: entryAt,
    }
    const profitCanceled: Order = {
      ...profitOpen,
      status: OrderStatus.Canceled,
      canceledAt: cancelAt,
      updatedAt: cancelAt,
    }
    const stopOpen: Order = {
      ...profitOpen,
      brokerOrderId: 'nflx-stop',
      clientOrderId: 'nflx-stop-client',
      orderType: OrderType.StopLimit,
      status: OrderStatus.New,
      stopPriceMicros: '58100000',
      limitPriceMicros: '58050000',
    }
    const makeParent = (profit: Order, stop: Order = stopOpen): Order => ({
      ...baseParent,
      brokerOrderId: 'nflx-parent',
      clientOrderId: 'nflx-parent-client',
      symbol: 'NFLX',
      side: OrderSide.Buy,
      quantityAtoms: '242000000000',
      filledQuantityAtoms: '242000000000',
      filledAveragePriceMicros: '58670000',
      limitPriceMicros: '58700000',
      orderClass: OrderClass.Bracket,
      timeInForce: TimeInForce.Day,
      status: OrderStatus.Filled,
      createdAt: entryAt,
      submittedAt: entryAt,
      updatedAt: entryAt,
      filledAt: entryAt,
      legs: [profit, stop],
    })
    const fillers: readonly Order[] = Array.from({ length: fillerCount }, (_, index) => {
      const ts = new Date(Date.parse(entryAt) - (index + 1) * 1_000).toISOString()
      return {
        ...openBase,
        brokerOrderId: `history-filler-${index}`,
        clientOrderId: `history-filler-client-${index}`,
        symbol: 'AAPL',
        side: OrderSide.Buy,
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '0',
        orderClass: OrderClass.Simple,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        status: OrderStatus.Canceled,
        limitPriceMicros: '200000000',
        createdAt: ts,
        submittedAt: ts,
        updatedAt: ts,
        canceledAt: ts,
      }
    })
    const fill: FillActivity = {
      ...baseFill,
      activityId: '20261215155408::nflx-entry',
      brokerOrderId: 'nflx-parent',
      symbol: 'NFLX',
      side: OrderSide.Buy,
      quantityAtoms: '242000000000',
      cumulativeQuantityAtoms: '242000000000',
      leavesQuantityAtoms: '0',
      priceAtoms: '58670000000',
      transactionTime: entryAt,
    }
    const standalone = ({ parentBrokerOrderId: _parent, ...order }: Order): Order => order
    return { profitOpen, profitCanceled, stopOpen, makeParent, fillers, fill, standalone }
  }

  test('Dec 15 NFLX cancel during initial multi-page history does not fail closed from an early open-order cut', async () => {
    const entryAt = '2026-12-15T20:54:08.903Z'
    const startAt = '2026-12-15T20:55:02.023Z'
    const cancelAt = '2026-12-15T20:55:03.961Z'
    const cancelAtMs = Date.parse(cancelAt)
    const f = buildNflxBracketFixture(entryAt, startAt, cancelAt, 500)
    const source = fixture({ fills: [f.fill] })

    const events: string[] = []
    let allPageCalls = 0
    let openCalls = 0
    let midInFlight = 0
    let maxMidInFlight = 0
    const trackMid = <A, E>(name: string, delayMs: number, effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        events.push(`start:${name}`)
        midInFlight += 1
        maxMidInFlight = Math.max(maxMidInFlight, midInFlight)
        yield* Effect.sleep(delayMs)
        const result = yield* effect
        midInFlight -= 1
        events.push(`end:${name}`)
        return result
      })

    const read: BrokerReadShape = {
      ...source.read,
      account: trackMid('account', 89, source.read.account),
      positions: trackMid('positions', 163, source.read.positions),
      orders: (query) => {
        if (query?.status === OrderCollection.Open) {
          openCalls += 1
          return trackMid(
            'openOrders',
            459,
            Effect.gen(function* () {
              const nowMs = yield* Clock.currentTimeMillis
              const observedAt = yield* currentUtcInstant
              const rows =
                nowMs >= cancelAtMs
                  ? [{ ...f.standalone(f.stopOpen), observedAt }]
                  : [
                      { ...f.standalone(f.profitOpen), observedAt },
                      { ...f.standalone(f.stopOpen), observedAt },
                    ]
              return {
                value: rows,
                evidence: {
                  requestId: `open-${openCalls}`,
                  status: 200,
                  observedAt,
                  contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
                },
              }
            }),
          )
        }
        return Effect.gen(function* () {
          const call = ++allPageCalls
          const isBeforePage0 = call === 1
          const isBeforePage1 = call === 2
          events.push(`start:all-${call}`)
          // Match production latency shape: before page 0 finishes after cancelAt (6.241s),
          // before page 1 takes 4.839s (~11s total), after pages overlap at 1s.
          yield* Effect.sleep(isBeforePage0 ? 6_241 : isBeforePage1 ? 4_839 : 1_000)
          const nowMs = yield* Clock.currentTimeMillis
          const observedAt = yield* currentUtcInstant
          const currentProfit = nowMs >= cancelAtMs ? f.profitCanceled : f.profitOpen
          const allOrders = [f.makeParent(currentProfit), ...f.fillers]
          const eligible = allOrders.filter(
            (order) => query?.until === undefined || (order.submittedAt ?? '') < query.until,
          )
          const page: Order[] = []
          let slots = 0
          const limit = query?.limit ?? 500
          for (const order of eligible) {
            const cost = 1 + (order.legs?.length ?? 0)
            if (slots + cost > limit && page.length > 0) break
            page.push({
              ...order,
              observedAt,
              ...(order.legs === undefined ? {} : { legs: order.legs.map((leg) => ({ ...leg, observedAt })) }),
            })
            slots += cost
            if (slots >= limit) break
          }
          events.push(`end:all-${call}`)
          return {
            value: page,
            evidence: {
              requestId: `all-${call}`,
              status: 200,
              observedAt,
              contentHash: Result.getOrThrow(canonicalHashV1Result(page)),
            },
          }
        })
      },
    }

    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(startAt))
        const capture = yield* makeBrokerObservationCapture()
        const fiber = yield* capture(read, { generation: 1, startedAt: startAt }, 30_000).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(25_000)
        const snapshot = yield* Fiber.join(fiber)
        expect(openCalls).toBe(1)
        expect(allPageCalls).toBe(4)
        expect(maxMidInFlight).toBe(3)
        expect(snapshot.openOrders.value.map((order) => order.brokerOrderId)).toEqual(['nflx-stop'])
        expect(snapshot.openOrders.value[0]?.parentBrokerOrderId).toBe('nflx-parent')
        expect(events.indexOf('end:all-2')).toBeLessThan(events.indexOf('start:openOrders'))
        expect(events.indexOf('end:openOrders')).toBeLessThan(events.indexOf('start:all-3'))
        expect(Result.isSuccess(decodeObservedBrokerSnapshot(snapshot))).toBe(true)
        const now = yield* currentUtcInstant
        expect(
          Result.isSuccess(
            yield* validateObservedBrokerSnapshot(snapshot, accountId, now, config.maxAgeMs).pipe(Effect.result),
          ),
        ).toBe(true)
      }),
    )
  })

  test('brackets openOrders strictly between before and after on cold and warm reuse captures without calling openOrders in generic reconciliation', async () => {
    const entryAt = '2026-12-15T20:54:08.903Z'
    const startAt = '2026-12-15T20:55:02.023Z'
    const f = buildNflxBracketFixture(entryAt, startAt, startAt, 0)
    const parent = f.makeParent(f.profitOpen)
    const source = fixture({ orders: [parent], fills: [f.fill] })

    const events: string[] = []
    let allCalls = 0
    let openCalls = 0
    let midInFlight = 0
    let maxMidInFlight = 0

    const trackMid = <A, E>(name: string, delayMs: number, effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        events.push(`start:${name}`)
        midInFlight += 1
        maxMidInFlight = Math.max(maxMidInFlight, midInFlight)
        yield* Effect.sleep(delayMs)
        const result = yield* effect
        midInFlight -= 1
        events.push(`end:${name}`)
        return result
      })

    const read: BrokerReadShape = {
      ...source.read,
      account: trackMid('account', 100, source.read.account),
      positions: trackMid('positions', 100, source.read.positions),
      orders: (query) => {
        if (query?.status === OrderCollection.Open) {
          openCalls += 1
          // Make openOrders slower than account/positions to prove after-history waits for it.
          return trackMid(
            'openOrders',
            300,
            Effect.gen(function* () {
              const observedAt = yield* currentUtcInstant
              const rows = [
                { ...f.standalone(f.profitOpen), observedAt },
                { ...f.standalone(f.stopOpen), observedAt },
              ]
              return {
                value: rows,
                evidence: {
                  requestId: `open-${openCalls}`,
                  status: 200,
                  observedAt,
                  contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
                },
              }
            }),
          )
        }
        return Effect.gen(function* () {
          const call = ++allCalls
          events.push(`start:all-${call}`)
          yield* Effect.sleep(200)
          const result = yield* source.read.orders(query)
          events.push(`end:all-${call}`)
          return result
        })
      },
    }

    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(startAt))
        const capture = yield* makeBrokerObservationCapture()

        // Cold capture (generation 1): before (200ms) -> [account, positions, openOrders] (300ms) -> after (200ms) = 700ms
        const coldStart = yield* Clock.currentTimeMillis
        const coldFiber = yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(1_000)
        const cold = yield* Fiber.join(coldFiber)
        expect(Date.parse(cold.completedAt) - coldStart).toBe(700)
        expect(allCalls).toBe(2)
        expect(openCalls).toBe(1)
        expect(maxMidInFlight).toBe(3)
        expect(events.indexOf('end:all-1')).toBeLessThan(events.indexOf('start:openOrders'))
        expect(events.indexOf('end:openOrders')).toBeLessThan(events.indexOf('start:all-2'))

        // Warm reuse capture (generation 2): reuses before (0 before all-calls), overlaps mid (300ms), then after (200ms) = 500ms
        events.length = 0
        maxMidInFlight = 0
        const warmStart = yield* Clock.currentTimeMillis
        const warmFiber = yield* capture(read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(1_000)
        const warm = yield* Fiber.join(warmFiber)
        expect(Date.parse(warm.completedAt) - warmStart).toBe(500)
        expect(allCalls).toBe(3)
        expect(openCalls).toBe(2)
        expect(maxMidInFlight).toBe(3)
        expect(events.indexOf('end:openOrders')).toBeLessThan(events.indexOf('start:all-3'))
        expect(warm.openOrders.value.map((order) => order.brokerOrderId)).toEqual(['nflx-profit', 'nflx-stop'])

        // Generic reconciliation must never issue status=open reads.
        const openBeforeReconcile = openCalls
        const reconcileFiber = yield* readStableBrokerSnapshot(read, currentUtcInstant).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(1_000)
        const reconciled = yield* Fiber.join(reconcileFiber)
        expect(reconciled.history.orders.rows).toHaveLength(1)
        expect(openCalls).toBe(openBeforeReconcile)
      }),
    )
  })

  test('fails closed when a bracket child changes or goes missing after the opening sample on cold or warm cuts', async () => {
    const entryAt = '2026-12-15T20:54:08.903Z'
    const startAt = '2026-12-15T20:55:02.023Z'
    const cancelAt = '2026-12-15T20:55:04.000Z'
    const f = buildNflxBracketFixture(entryAt, startAt, cancelAt, 0)

    // 1. Cold cut: child canceled AFTER Phase 2 openOrders completes, BEFORE after-history reads it -> HistoryChanged
    {
      const source = fixture({ fills: [f.fill] })
      let profitState: Order = f.profitOpen
      let openSeen = false
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          Effect.gen(function* () {
            const observedAt = yield* currentUtcInstant
            if (query?.status === OrderCollection.Open) {
              const rows = [
                { ...f.standalone(profitState), observedAt },
                { ...f.standalone(f.stopOpen), observedAt },
              ]
              openSeen = true
              // Child is canceled right after openOrders finishes, before after-history runs.
              profitState = f.profitCanceled
              return {
                value: rows,
                evidence: {
                  requestId: 'open-before-cancel',
                  status: 200,
                  observedAt,
                  contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
                },
              }
            }
            const parent = f.makeParent(profitState)
            const rows: readonly Order[] = [
              {
                ...parent,
                observedAt,
                ...(parent.legs === undefined ? {} : { legs: parent.legs.map((leg) => ({ ...leg, observedAt })) }),
              },
            ]
            return {
              value: rows,
              evidence: {
                requestId: openSeen ? 'after-post-cancel' : 'before-pre-cancel',
                status: 200,
                observedAt,
                contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
              },
            }
          }),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: startAt }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(brokerPollFailureAnnotations(failure)['broker.snapshot_failure_reason']).toBe('HistoryChanged')
        }),
      )
    }

    // 2. Warm reuse cut: child canceled AFTER Phase 2 openOrders completes, BEFORE after-history -> HistoryChanged and discards previous
    {
      const source = fixture({ fills: [f.fill] })
      let profitState: Order = f.profitOpen
      let cancelAfterOpen = false
      let allCalls = 0
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          Effect.gen(function* () {
            const observedAt = yield* currentUtcInstant
            if (query?.status === OrderCollection.Open) {
              const rows =
                profitState.status === OrderStatus.Canceled
                  ? [{ ...f.standalone(f.stopOpen), observedAt }]
                  : [
                      { ...f.standalone(profitState), observedAt },
                      { ...f.standalone(f.stopOpen), observedAt },
                    ]
              if (cancelAfterOpen) profitState = f.profitCanceled
              return {
                value: rows,
                evidence: {
                  requestId: 'open-warm',
                  status: 200,
                  observedAt,
                  contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
                },
              }
            }
            allCalls += 1
            const parent = f.makeParent(profitState)
            const rows: readonly Order[] = [
              {
                ...parent,
                observedAt,
                ...(parent.legs === undefined ? {} : { legs: parent.legs.map((leg) => ({ ...leg, observedAt })) }),
              },
            ]
            return {
              value: rows,
              evidence: {
                requestId: `all-${allCalls}`,
                status: 200,
                observedAt,
                contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
              },
            }
          }),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
          expect(allCalls).toBe(2)

          cancelAfterOpen = true
          yield* TestClock.adjust(1_000)
          const failure = yield* capture(read, { generation: 2, startedAt: yield* currentUtcInstant }, 15_000).pipe(
            Effect.flip,
          )
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(brokerPollFailureAnnotations(failure)['broker.snapshot_failure_reason']).toBe('HistoryChanged')
          expect(allCalls).toBe(3)

          // Generation 3 must rebuild with 2 fresh history scans (previous was discarded).
          cancelAfterOpen = false
          yield* TestClock.adjust(1_000)
          const rebuilt = yield* capture(read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
          expect(allCalls).toBe(5)
          expect(rebuilt.openOrders.value.map((order) => order.brokerOrderId)).toEqual(['nflx-stop'])
        }),
      )
    }

    // 3. Before saw pre-cancel state, then cancel happened before openOrders/after -> HistoryChanged
    {
      const source = fixture({ fills: [f.fill] })
      let profitState: Order = f.profitOpen
      let allCalls = 0
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          Effect.gen(function* () {
            const observedAt = yield* currentUtcInstant
            if (query?.status === OrderCollection.Open) {
              const rows = [{ ...f.standalone(f.stopOpen), observedAt }]
              return {
                value: rows,
                evidence: {
                  requestId: 'open-post-cancel',
                  status: 200,
                  observedAt,
                  contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
                },
              }
            }
            allCalls += 1
            const parent = f.makeParent(profitState)
            const rows: readonly Order[] = [
              {
                ...parent,
                observedAt,
                ...(parent.legs === undefined ? {} : { legs: parent.legs.map((leg) => ({ ...leg, observedAt })) }),
              },
            ]
            // Cancel happens right after before-history already captured the open profit leg.
            if (allCalls === 1) profitState = f.profitCanceled
            return {
              value: rows,
              evidence: {
                requestId: `all-${allCalls}`,
                status: 200,
                observedAt,
                contentHash: Result.getOrThrow(canonicalHashV1Result(rows)),
              },
            }
          }),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: startAt }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(brokerPollFailureAnnotations(failure)['broker.snapshot_failure_reason']).toBe('HistoryChanged')
        }),
      )
    }

    // 4. Stale or missing non-held child in openOrders relative to stable history still fails closed.
    for (const [label, historyProfit, openRows, expectedMessage] of [
      [
        'stale open protection child after both history cuts already show canceled',
        f.profitCanceled,
        [f.standalone(f.profitOpen), f.standalone(f.stopOpen)],
        'Open protection child differs from the complete broker history',
      ],
      [
        'missing non-held protection child omitted from openOrders',
        f.profitOpen,
        [f.standalone(f.profitOpen)],
        'Open broker orders differ from the complete broker history',
      ],
    ] as const) {
      const source = fixture({ orders: [f.makeParent(historyProfit)], fills: [f.fill] })
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          source.read.orders(query).pipe(
            Effect.map((response) =>
              query?.status !== OrderCollection.Open
                ? response
                : {
                    value: openRows.map((row) => ({ ...row, observedAt: response.evidence.observedAt })),
                    evidence: {
                      ...response.evidence,
                      contentHash: Result.getOrThrow(canonicalHashV1Result(openRows)),
                    },
                  },
            ),
          ),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: startAt }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(failure.message, label).toBe(expectedMessage)
        }),
      )
    }

    // 5. Omitted held stop canceled AFTER opening sample and after-history (before orderById) still fails closed.
    {
      const heldStop: Order = { ...f.stopOpen, status: OrderStatus.Held }
      const parentWithHeld = f.makeParent(f.profitOpen, heldStop)
      const source = fixture({ orders: [parentWithHeld], fills: [f.fill] })
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) =>
          source.read.orders(query).pipe(
            Effect.map((response) =>
              query?.status !== OrderCollection.Open
                ? response
                : {
                    value: [{ ...f.standalone(f.profitOpen), observedAt: response.evidence.observedAt }],
                    evidence: {
                      ...response.evidence,
                      contentHash: Result.getOrThrow(canonicalHashV1Result([f.standalone(f.profitOpen)])),
                    },
                  },
            ),
          ),
        orderById: () =>
          Effect.gen(function* () {
            const observedAt = yield* currentUtcInstant
            const canceledStop: Order = {
              ...f.standalone(heldStop),
              status: OrderStatus.Canceled,
              canceledAt: cancelAt,
              updatedAt: cancelAt,
              observedAt,
            }
            return {
              value: canceledStop,
              evidence: {
                requestId: 'held-stop-canceled-after-sample',
                status: 200,
                observedAt,
                contentHash: Result.getOrThrow(canonicalHashV1Result(canceledStop)),
              },
            }
          }),
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: startAt }, 15_000).pipe(Effect.flip)
          expect(failure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
          expect(failure.message).toBe('Held broker stop differs from the complete broker history')
        }),
      )
    }
  })

  test('skips openOrders when before-history fails and enforces deadline/interruption bounds during mid-bracket openOrders', async () => {
    const startAt = '2026-12-15T20:55:02.023Z'
    const beforeError = new BrokerReadError({
      operation: 'orders',
      kind: BrokerReadErrorKind.Transport,
      retryable: true,
      message: 'before history transport failure',
    })

    // 1. Failed before-history never issues an open-order read.
    {
      const source = fixture()
      let openCalls = 0
      const read: BrokerReadShape = {
        ...source.read,
        orders: (query) => {
          if (query?.status === OrderCollection.Open) {
            openCalls += 1
            return source.read.orders(query)
          }
          return Effect.fail(beforeError)
        },
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          const failure = yield* capture(read, { generation: 1, startedAt: startAt }, 15_000).pipe(Effect.flip)
          expect(failure).toBe(beforeError)
          expect(openCalls).toBe(0)
        }),
      )
    }

    // 2. Hanging openOrders in Phase 2 cancels cleanly at deadline without starting after-history, discards previous, and releases permit.
    {
      const source = fixture()
      let hangOpen = false
      let openInterrupted = 0
      let allCalls = 0
      await run(
        Effect.gen(function* () {
          const openStarted = yield* Deferred.make<void>()
          const read: BrokerReadShape = {
            ...source.read,
            orders: (query) => {
              if (query?.status === OrderCollection.Open) {
                return hangOpen
                  ? Deferred.succeed(openStarted, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() =>
                        Effect.sync(() => {
                          openInterrupted += 1
                        }),
                      ),
                    )
                  : source.read.orders(query)
              }
              allCalls += 1
              return source.read.orders(query)
            },
          }
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          yield* capture(read, { generation: 1, startedAt: yield* currentUtcInstant }, 15_000)
          expect(allCalls).toBe(2)

          hangOpen = true
          yield* TestClock.adjust(1_000)
          const pending = yield* capture(read, { generation: 2, startedAt: yield* currentUtcInstant }, 1_000).pipe(
            Effect.result,
            Effect.forkChild({ startImmediately: true }),
          )
          yield* Deferred.await(openStarted)
          yield* TestClock.adjust(1_000)
          const result = yield* Fiber.join(pending)
          expect(Result.isFailure(result)).toBe(true)
          if (Result.isFailure(result)) {
            expect(result.failure.pollFailureReason).toBe(BrokerPollFailureReason.PollDeadline)
          }
          expect(openInterrupted).toBe(1)
          // After-history was never started while openOrders hung in Phase 2.
          expect(allCalls).toBe(2)

          // Permit is released and previous was discarded, so generation 3 rebuilds cleanly with 2 all-order scans.
          hangOpen = false
          yield* TestClock.adjust(1_000)
          yield* capture(read, { generation: 3, startedAt: yield* currentUtcInstant }, 15_000)
          expect(allCalls).toBe(4)
        }),
      )
    }

    // 3. Failed openOrders in Phase 2 interrupts in-flight account read without starting after-history.
    {
      const source = fixture()
      const openError = new BrokerReadError({
        operation: 'orders',
        kind: BrokerReadErrorKind.RateLimited,
        retryable: true,
        message: 'open orders rate limited',
      })
      let accountInterrupted = 0
      let allCalls = 0
      const read: BrokerReadShape = {
        ...source.read,
        account: Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              accountInterrupted += 1
            }),
          ),
        ),
        orders: (query) => {
          if (query?.status === OrderCollection.Open)
            return Effect.sleep(50).pipe(Effect.andThen(Effect.fail(openError)))
          allCalls += 1
          return source.read.orders(query)
        },
      }
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(startAt))
          const capture = yield* makeBrokerObservationCapture()
          const fiber = yield* capture(read, { generation: 1, startedAt: startAt }, 15_000).pipe(
            Effect.flip,
            Effect.forkChild({ startImmediately: true }),
          )
          yield* TestClock.adjust(100)
          const failure = yield* Fiber.join(fiber)
          expect(failure).toBe(openError)
          expect(accountInterrupted).toBe(1)
          // Only before-history ran; after-history was never started.
          expect(allCalls).toBe(1)
        }),
      )
    }
  })
})
