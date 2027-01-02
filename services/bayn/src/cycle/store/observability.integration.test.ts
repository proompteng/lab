import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Deferred, Effect, Fiber, Layer, Logger, ManagedRuntime, Redacted, References, Result, Schema } from 'effect'
import { CurrentTransformer, type Statement } from 'effect/sql/Statement'
import * as Reactivity from 'effect/reactivity/Reactivity'
import {
  makeCycleDraft,
  makeCycleExecutionPolicyFromModel,
  makeCycleIdentity,
  makeExecutionCalendarObservation,
  makeIntradayCycleWindow,
} from '../construction'
import { PostgresClientLive } from '../../db/postgres-client'
import { runDatabase } from '../../db/database-error'
import { postgresMigrations } from '../../db/postgres-migrations'
import { Authority, KillState } from '../../execution/contracts'
import { canonicalHashV1Result } from '../../hash'
import { intradayMomentumExecutionModel } from '../../strategy/intraday-momentum/protocol'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import { continuousExecutionPolicy, continuousMarketHours, tradingWindow } from '../../market-hours'
import { defaultJevProtocolDocument } from '../../jev/protocol'
import { makeIntradayCycleDraft } from '../runner/calendar-decisions'
import { ForwardPerformanceUnavailableReason } from '../observability'
import { EntryAllocationReason } from '../entry-allocation-observation'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../../testing/runtime-fixtures'
import { CycleObservability, CycleObservabilityLive } from './observability'
import { CycleStore } from './model'
import { CycleStoreLive } from './postgres'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const qualificationRunId = '1'.repeat(64)
const accountId = 'paper-account-intraday-observability'
const authorityGenerationHash = '2'.repeat(64)
const reconciliationId = '3'.repeat(64)
const stateHash = '4'.repeat(64)
const reconciliationHash = '5'.repeat(64)
const sessionDate = '2026-08-28' as const
const acquiredAt = '2026-08-28T13:00:00.000Z'
const activatedAt = '2026-08-28T14:31:00.000Z'
const reconciledAt = '2026-08-28T14:30:00.000Z'

describePostgres('PostgreSQL operation diagnostics', () => {
  test('identifies a real lock wait and emits its named operation without parameters', async () => {
    const logs: Readonly<Record<string, unknown>>[] = []
    const diagnosticUrl = new URL(testUrl)
    diagnosticUrl.searchParams.set(
      'options',
      '-c log_lock_waits=on -c deadlock_timeout=1s -c log_min_duration_statement=1000ms -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0 -c statement_timeout=5000',
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const blocker = yield* PgClient.make({
          url: Redacted.make(diagnosticUrl.toString()),
          applicationName: 'bayn-diagnostics-holder',
          maxConnections: 1,
        })
        const waiter = yield* PgClient.make({
          url: Redacted.make(diagnosticUrl.toString()),
          applicationName: 'bayn-diagnostics-waiter',
          maxConnections: 1,
        })
        const observer = yield* PgClient.make({
          url: Redacted.make(testUrl),
          applicationName: 'bayn-diagnostics-observer',
          maxConnections: 1,
        })
        const settings = yield* waiter<
          Record<string, string>
        >`SELECT current_setting('log_lock_waits') AS locks, current_setting('log_parameter_max_length') AS parameters, current_setting('log_parameter_max_length_on_error') AS error_parameters`
        expect(settings[0]).toEqual({ locks: 'on', parameters: '0', error_parameters: '0' })
        const [{ pid: waiterPid }] = yield* waiter<{ pid: number }>`SELECT pg_backend_pid() AS pid`
        const acquired = yield* Deferred.make<number>()
        const release = yield* Deferred.make<void>()
        const lock = 1643955326
        const holding = yield* blocker
          .withTransaction(
            Effect.gen(function* () {
              const [{ pid }] = yield* blocker<{
                pid: number
              }>`SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(${lock})`
              yield* Deferred.succeed(acquired, pid)
              yield* Deferred.await(release)
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))
        const blockerPid = yield* Deferred.await(acquired)
        const privateParameter = 'diagnostic-private-parameter'
        const waiting = yield* runDatabase(
          'diagnostic-lock-wait',
          waiter.withTransaction(waiter`SELECT pg_advisory_xact_lock(${lock}), ${privateParameter}::text AS marker`),
        ).pipe(Effect.forkChild({ startImmediately: true }))
        let observed = false
        for (let attempt = 0; attempt < 100 && !observed; attempt++) {
          const rows = yield* observer<{
            event: string | null
            blockers: number[]
          }>`SELECT wait_event_type AS event, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE pid=${waiterPid}`
          observed = rows[0]?.event === 'Lock' && rows[0].blockers.includes(blockerPid)
          if (!observed) yield* Effect.sleep('10 millis')
        }
        expect(observed).toBe(true)
        yield* Effect.sleep('1100 millis')
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        yield* Fiber.join(waiting)
        expect(logs).toContainEqual(
          expect.objectContaining({
            operation: 'diagnostic-lock-wait',
            dependency: 'postgresql',
            outcome: 'succeeded',
          }),
        )
        expect(JSON.stringify(logs)).not.toContain(privateParameter)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Logger.layer([Logger.make(({ fiber }) => logs.push(fiber.getRef(References.CurrentLogAnnotations)))]),
        ),
        Effect.provide(Reactivity.layer),
        Effect.timeout('10 seconds'),
      ),
    )
  }, 15000)
})

const value = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

const draft = (entryAttemptOrdinal = 1) => {
  const calendar = value(
    makeExecutionCalendarObservation({
      schemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
      source: 'alpaca-v2-calendar',
      date: sessionDate,
      openAt: '2026-08-28T13:30:00.000Z',
      closeAt: '2026-08-28T20:00:00.000Z',
    }),
  )
  const executionPolicy = value(makeCycleExecutionPolicyFromModel(intradayMomentumExecutionModel))
  const identity = value(
    makeCycleIdentity({
      schemaVersion: 'bayn.autonomous-cycle-identity.v4',
      entryAttemptOrdinal,
      strategyName: 'jev',
      qualificationRunId,
      strategyProtocolHash: Result.getOrThrow(canonicalHashV1Result({ strategy: 'jev', version: 1 })),
      accountId,
      executionSessionDate: sessionDate,
      executionCalendarSchemaVersion: calendar.executionCalendarSchemaVersion,
      executionCalendarSource: calendar.executionCalendarSource,
      executionCalendarHash: calendar.executionCalendarHash,
      executionPolicy,
    }),
  )
  const candidate = value(makeCycleDraft(identity, value(makeIntradayCycleWindow(calendar, executionPolicy))))
  return candidate
}

const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    Layer.mergeAll(
      CycleStoreLive,
      CycleObservabilityLive({ strategyProtocolHash: draft().identity.strategyProtocolHash, maximumCycles: 2 }),
    ).pipe(
      Layer.provideMerge(
        PostgresClientLive({
          ...fixtureConfig,
          operationTimeoutMs: 5_000,
          postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
  )

const seedSafetyState = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  yield* sql`
    INSERT INTO authority_generations (
      generation_hash, schema_version, previous_generation_hash, maximum,
      authority_version, activated_at
    ) VALUES (
      ${authorityGenerationHash}, 'bayn.authority-generation-history.v1', NULL,
      ${Authority.Observe}, 1, ${reconciledAt}
    )
  `
  yield* sql`
    INSERT INTO authority_state (
      schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
    ) VALUES (
      'bayn.paper-authority.v1', ${authorityGenerationHash}, ${Authority.Observe}, ${Authority.Observe},
      ${KillState.Clear}, NULL, 1, ${reconciledAt}
    )
  `
  yield* sql`
    INSERT INTO reconciliations (
      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at
    ) VALUES (
      ${reconciliationId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${stateHash}, ${stateHash},
      ${reconciliationHash}, 'EXACT', ${sql.json([])}, ${reconciledAt}
    )
  `
})

const seedUnresolvedMutation = (cycleId: string, startedAt = '2026-08-28T14:32:00.000Z') =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const intentId = '6'.repeat(64)
    yield* sql`
      INSERT INTO intents (
        intent_id, schema_version, authority_generation_hash, risk_decision_id, strategy_name, cycle_id,
        decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type, time_in_force,
        quantity_atoms, notional_limit_micros, limit_price_micros, state, terminal_outcome, state_version, created_at, updated_at
      ) VALUES (
        ${intentId}, 'bayn.execution-intent.v5', ${authorityGenerationHash}, NULL, 'intraday-momentum', ${cycleId},
        ${'7'.repeat(64)}, ${'8'.repeat(64)}, ${accountId}, 'bayn-observability-unresolved', 'SPY', 'BUY',
        'LIMIT', 'DAY', 1000000, 1000000, 1000000000, 'PLANNED', NULL, 1,
        '2026-08-28T14:32:00.000Z', '2026-08-28T14:32:00.000Z'
      )
    `
    yield* sql`
      INSERT INTO mutation_events (
        event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
        request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
        response_content_hash, occurred_at
      ) VALUES (
        ${'9'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${'a'.repeat(64)}, ${intentId}, 1,
        'SUBMIT', 'SUBMIT_STARTED', ${'b'.repeat(64)}, 1000, NULL, NULL, NULL, NULL,
        ${startedAt}
      )
    `
  })

const seedAccountSnapshots = (
  snapshots: ReadonlyArray<{
    readonly eventId: string
    readonly sourceSequence: number
    readonly observedAt: string
    readonly cashMicros: string
  }>,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    for (const snapshot of snapshots) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO broker_events (
              event_id, schema_version, content_hash, event_kind, broker, account_id,
              source_event_id, source_sequence, occurred_at, observed_at
            ) VALUES (
              ${snapshot.eventId}, 'bayn.paper-broker-event.v1', ${snapshot.eventId}, 'ACCOUNT', 'ALPACA',
              ${accountId}, ${`account-${snapshot.sourceSequence}`}, ${snapshot.sourceSequence},
              ${snapshot.observedAt}, ${snapshot.observedAt}
            )
          `
          yield* sql`
            INSERT INTO account_snapshots (
              event_id, account_id, schema_version, status, currency,
              cash_micros, equity_micros, buying_power_micros
            ) VALUES (
              ${snapshot.eventId}, ${accountId}, 'bayn.paper-account-snapshot.v2', 'ACTIVE', 'USD',
              ${snapshot.cashMicros}, ${snapshot.cashMicros}, ${snapshot.cashMicros}
            )
          `
        }),
      )
    }
  })

const seedPositionSnapshots = (
  snapshots: ReadonlyArray<{
    readonly snapshotId: string
    readonly observedAt: string
    readonly positionCount: number
    readonly trusted?: boolean
  }>,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    for (const snapshot of snapshots) {
      yield* sql`
        INSERT INTO position_snapshots (
          snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash,
          ingestion_order_trusted
        ) VALUES (
          ${snapshot.snapshotId}, 'bayn.paper-position-snapshot.v1', ${accountId}, ${snapshot.snapshotId},
          ${snapshot.observedAt}, ${snapshot.positionCount}, ${snapshot.snapshotId}, ${snapshot.trusted ?? true}
        )
      `
    }
  })

describePostgres('PostgreSQL intraday observability projection', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const initializer = makeRuntime(url)
      try {
        await initializer.runPromise(postgresMigrations)
      } finally {
        await initializer.dispose()
      }
    })
  })

  beforeEach(async () => {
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

  test('projects the persisted continuous calendar for a native crypto admission', async () => {
    const window = value(
      tradingWindow(continuousMarketHours, activatedAt, { ...continuousExecutionPolicy, sessionEntryCutoffMs: 0 }),
    )
    if (window === null) throw new Error('Expected continuous admission')
    const executionPolicy = value(makeCycleExecutionPolicyFromModel(defaultJevProtocolDocument.executionModel))
    if (executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
      throw new Error('Expected native policy')
    const candidate = value(
      makeIntradayCycleDraft(
        {
          cycleBindingId: qualificationRunId,
          strategyName: 'jev',
          strategyProtocolHash: '6'.repeat(64),
          accountId,
          executionPolicy,
        },
        continuousMarketHours,
        window,
      ),
    )
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* (yield* CycleStore).acquire(candidate, activatedAt)
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )
    expect(projection.current).toMatchObject({
      cycleId: candidate.identity.cycleId,
      executionCalendarSchemaVersion: 'bayn.continuous-market-hours.v1',
      submissionOpenAt: activatedAt,
    })
  })

  test('recognizes one fresh attempt alongside disjoint protected cycles only within the active protocol', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CycleStore
        const observer = yield* CycleObservability
        yield* seedSafetyState
        yield* store.acquire(draft(), activatedAt)
        yield* store.acquire(draft(2), '2026-08-28T14:32:00.000Z')
        yield* store.acquire(draft(3), '2026-08-28T14:33:00.000Z')
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Exercise contradictory projections without mutating the append-only execution tables.
            yield* sql`CREATE TEMP TABLE autonomous_cycles ON COMMIT DROP AS
              SELECT * FROM public.autonomous_cycles WHERE entry_attempt_ordinal <= 2`
            yield* sql`CREATE TEMP TABLE intents ON COMMIT DROP AS TABLE public.intents`
            yield* sql`CREATE TEMP TABLE orders ON COMMIT DROP AS TABLE public.orders`
            const read = observer.read(qualificationRunId, accountId)
            expect((yield* read).concurrentHoldings).toBeUndefined()
            const hold = (ordinal: number, symbol: string) =>
              Effect.gen(function* () {
                yield* sql`UPDATE autonomous_cycles SET decision_hash = ${'a'.repeat(64)} WHERE entry_attempt_ordinal = ${ordinal}`
                yield* sql`
                  INSERT INTO intents (intent_id, cycle_id, account_id, authority_generation_hash, symbol, side, client_order_id, quantity_atoms, protection, state, terminal_outcome)
                  SELECT cycle_id, cycle_id, account_id, ${authorityGenerationHash}, ${symbol}, 'BUY', cycle_id, 1000000000,
                    '{"_tag":"Bracket","stopPriceMicros":"190000000","stopLimitPriceMicros":"189000000","profitLimitPriceMicros":"210000000"}', 'TERMINAL', 'FILLED'
                  FROM autonomous_cycles WHERE entry_attempt_ordinal = ${ordinal}
                `
              })
            yield* hold(1, 'NVDA')
            expect((yield* read).concurrentHoldings?.[0]?.parentOrderId).toBeNull()
            yield* sql`
              INSERT INTO orders (account_id, intent_id, client_order_id, broker_order_id, side, symbol, status, filled_quantity_atoms)
              SELECT account_id, intent_id, client_order_id, 'nvda-parent', side, symbol, 'FILLED', quantity_atoms FROM intents
            `
            expect(yield* read).toMatchObject({
              unfinishedCycleCount: 2,
              concurrentHoldings: [{ symbol: 'NVDA', parentOrderId: 'nvda-parent' }],
            })
            yield* sql`UPDATE intents SET terminal_outcome = 'CANCELED'`
            expect((yield* read).concurrentHoldings).toBeUndefined()
            yield* sql`UPDATE intents SET terminal_outcome = 'FILLED'`
            yield* hold(2, 'NVDA')
            expect((yield* read).concurrentHoldings).toBeUndefined()
            yield* sql`UPDATE intents SET symbol = 'NFLX' WHERE cycle_id = ${draft(2).identity.cycleId}`
            expect((yield* read).concurrentHoldings).toHaveLength(2)
            yield* sql`UPDATE intents SET protection = NULL`
            expect((yield* read).concurrentHoldings).toBeUndefined()
            yield* sql`UPDATE intents SET protection = '{"_tag":"Bracket","stopPriceMicros":"190000000","stopLimitPriceMicros":"189000000","profitLimitPriceMicros":"210000000"}'`
            yield* sql`UPDATE intents SET authority_generation_hash = ${'e'.repeat(64)}`
            expect((yield* read).concurrentHoldings).toBeUndefined()
            yield* sql`UPDATE intents SET authority_generation_hash = ${authorityGenerationHash}`
            yield* sql`UPDATE autonomous_cycles SET strategy_protocol_hash = ${'b'.repeat(64)}`
            expect((yield* read).concurrentHoldings).toBeUndefined()
            yield* sql`UPDATE autonomous_cycles SET strategy_protocol_hash = ${draft().identity.strategyProtocolHash}`
            expect((yield* read).concurrentHoldings).toHaveLength(2)
            yield* sql`INSERT INTO autonomous_cycles SELECT * FROM public.autonomous_cycles WHERE entry_attempt_ordinal = 3`
            expect((yield* read).concurrentHoldings).toBeUndefined()
          }),
        )
      }),
    )
  })

  test('tracks all released brackets from broker clocks across active cycles and delayed observations', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CycleStore
        const observer = yield* CycleObservability
        yield* seedSafetyState
        yield* store.acquire(draft(), activatedAt)
        yield* store.acquire(draft(2), '2026-08-28T14:32:00.000Z')
        const read = observer.read(qualificationRunId, accountId)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE position_snapshots ON COMMIT DROP AS TABLE public.position_snapshots`
            // Keep the public evidence immutable. The transaction clock freezes the age at each assertion.
            yield* sql`CREATE TEMP TABLE intents ON COMMIT DROP AS TABLE public.intents`
            yield* sql`CREATE TEMP TABLE orders ON COMMIT DROP AS TABLE public.orders`
            yield* sql`CREATE TEMP TABLE fills ON COMMIT DROP AS TABLE public.fills`
            yield* sql`CREATE TEMP TABLE broker_events ON COMMIT DROP AS TABLE public.broker_events`
            yield* sql`INSERT INTO intents (intent_id, cycle_id, account_id, symbol, side, quantity_atoms, protection, state, terminal_outcome)
            SELECT 'entry', cycle_id, account_id, 'SMH','BUY',67000000000,'{"_tag":"Bracket"}','TERMINAL','FILLED'
            FROM autonomous_cycles WHERE entry_attempt_ordinal = 1`
            yield* sql`INSERT INTO broker_events (account_id, event_id, source_sequence, occurred_at, observed_at)
            SELECT ${accountId}, name, seq, CURRENT_TIMESTAMP - age, CURRENT_TIMESTAMP
            FROM (VALUES ('bought',1,interval '1 hour'),('stop',2,interval '120 seconds'),
              ('pending',3,interval '0.590 seconds'),('live',4,interval '0.585 seconds'),
              ('partial',5,interval '0.1 seconds'),('ended',6,interval '0 seconds')) AS events(name,seq,age)`
            yield* sql`INSERT INTO orders (event_id,account_id,intent_id,broker_order_id,parent_broker_order_id,symbol,side,order_type,status,quantity_atoms,filled_quantity_atoms)
            VALUES ('stop',${accountId},'entry','stop','parent','SMH','SELL','STOP_LIMIT','CANCELED',67000000000,0)`
            const clear = { awaitingMs: 0, confirmedMs: 0 }
            // Canceled unfilled entry, then a held but protected position.
            expect((yield* read).releasedStopGap).toEqual(clear)
            yield* sql`INSERT INTO fills (event_id,account_id,intent_id,symbol,side,quantity_atoms) VALUES ('bought',${accountId},'entry','SMH','BUY',67000000000)`
            yield* sql`UPDATE orders SET status='PENDING' WHERE event_id='stop'`
            expect((yield* read).releasedStopGap).toEqual(clear)
            yield* sql`UPDATE orders SET status='CANCELED' WHERE event_id='stop'`
            expect((yield* read).releasedStopGap).toEqual({ awaitingMs: 120000, confirmedMs: 0 })
            yield* sql`INSERT INTO intents (intent_id, cycle_id, account_id, symbol, side, quantity_atoms, state)
            SELECT 'exit', cycle_id, account_id, 'SMH','SELL',67000000000,'ACKNOWLEDGED'
            FROM autonomous_cycles WHERE entry_attempt_ordinal = 2`
            yield* sql`INSERT INTO orders (event_id,account_id,intent_id,broker_order_id,symbol,side,order_type,status,quantity_atoms,filled_quantity_atoms)
            VALUES ('pending',${accountId},'exit','sell','SMH','SELL','LIMIT','PENDING',67000000000,0),
              ('live',${accountId},'exit','sell','SMH','SELL','LIMIT','NEW',67000000000,0)`
            // Same symbol on another cycle cannot close this gap. PENDING alone cannot close it either.
            expect((yield* read).releasedStopGap?.awaitingMs).toBe(120000)
            yield* sql`UPDATE intents SET cycle_id=(SELECT cycle_id FROM intents WHERE intent_id='entry') WHERE intent_id='exit'`
            yield* sql`UPDATE orders SET status='PENDING' WHERE event_id='live'`
            expect((yield* read).releasedStopGap?.awaitingMs).toBe(120000)
            yield* sql`UPDATE orders SET status='NEW' WHERE event_id='live'`
            expect((yield* read).releasedStopGap).toEqual({ awaitingMs: 0, confirmedMs: 119415 })
            yield* sql`UPDATE orders SET quantity_atoms=66000000000 WHERE event_id='live'`
            expect((yield* read).releasedStopGap).toEqual({ awaitingMs: 120000, confirmedMs: 0 })
            yield* sql`UPDATE orders SET quantity_atoms=67000000000 WHERE event_id='live'`
            // Delayed ingestion cannot turn a two-second broker gap into a two-minute confirmed exposure.
            yield* sql`UPDATE broker_events SET occurred_at=CURRENT_TIMESTAMP - interval '118 seconds' WHERE event_id='live'`
            expect((yield* read).releasedStopGap).toEqual({ awaitingMs: 0, confirmedMs: 2000 })
            yield* sql`UPDATE broker_events SET occurred_at=occurred_at - interval '3 minutes'`
            expect((yield* read).releasedStopGap).toEqual(clear)
            yield* sql`UPDATE orders SET status='CANCELED' WHERE event_id='live'`
            expect((yield* read).releasedStopGap?.awaitingMs).toBeGreaterThan(0)
            yield* sql`INSERT INTO fills (event_id,account_id,intent_id,symbol,side,quantity_atoms) VALUES ('partial',${accountId},'exit','SMH','SELL',40000000000)`
            expect((yield* read).releasedStopGap?.awaitingMs).toBeGreaterThan(0)
            yield* sql`INSERT INTO position_snapshots (account_id,snapshot_id,observed_at,position_count,ingestion_order_trusted)
              VALUES (${accountId},'flat',CURRENT_TIMESTAMP,0,true)`
            expect((yield* read).releasedStopGap).toEqual(clear)
            yield* sql`UPDATE position_snapshots SET observed_at=CURRENT_TIMESTAMP - interval '1 hour'`
            expect((yield* read).releasedStopGap?.awaitingMs).toBeGreaterThan(0)
            yield* sql`INSERT INTO fills (event_id,account_id,intent_id,symbol,side,quantity_atoms) VALUES ('ended',${accountId},'exit','SMH','SELL',27000000000)`
            expect((yield* read).releasedStopGap).toEqual(clear)
          }),
        )
      }),
    )
  })

  test.each([
    { name: 'a released standalone stop', original: 'StopLimit', awaitingMs: 30000, confirmedMs: 0 },
    { name: 'a short standalone stop', original: 'EquityShortStopLimit', awaitingMs: 30000, confirmedMs: 0 },
    { name: 'standalone coverage of a bracket', replacement: 'StopLimit', awaitingMs: 0, confirmedMs: 20000 },
    {
      name: 'short standalone coverage of a bracket',
      replacement: 'EquityShortStopLimit',
      awaitingMs: 0,
      confirmedMs: 20000,
    },
    { name: 'a pending standalone stop', replacement: 'StopLimit', pending: true, awaitingMs: 30000, confirmedMs: 0 },
    { name: 'a fill at the NEW clock', soldAt: 20, awaitingMs: 0, confirmedMs: 20000 },
    {
      name: 'an OCO with an undersized parent',
      pending: true,
      parent: 'undersized',
      awaitingMs: 30000,
      confirmedMs: 0,
    },
    { name: 'a partial exit before NEW', soldAt: 10, awaitingMs: 0, confirmedMs: 20000 },
    { name: 'a partial exit after NEW', soldAt: 25, awaitingMs: 0, confirmedMs: 0 },
    { name: 'a suspended stop without a parent', pending: true, awaitingMs: 30000, confirmedMs: 0 },
    { name: 'an OCO with a working parent', pending: true, parent: 'NEW', awaitingMs: 0, confirmedMs: 21000 },
    { name: 'an OCO with an inactive parent', pending: true, parent: 'PENDING', awaitingMs: 30000, confirmedMs: 0 },
    { name: 'an OCO with a different parent', pending: true, parent: 'unrelated', awaitingMs: 30000, confirmedMs: 0 },
    { name: 'an OCO after losing its parent', pending: true, parent: 'CANCELED', awaitingMs: 6000, confirmedMs: 21000 },
    { name: 'a second release before a scrape', second: 'CANCELED', awaitingMs: 9000, confirmedMs: 20000 },
    { name: 'a second release and recovery', second: 'NEW', awaitingMs: 0, confirmedMs: 20000 },
  ])('retains the source-time replacement interval for $name', async (scenario) => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const read = (yield* CycleObservability).read(qualificationRunId, accountId)
        yield* seedSafetyState
        yield* (yield* CycleStore).acquire(draft(), activatedAt)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE intents ON COMMIT DROP AS TABLE public.intents`
            yield* sql`CREATE TEMP TABLE orders ON COMMIT DROP AS TABLE public.orders`
            yield* sql`CREATE TEMP TABLE fills ON COMMIT DROP AS TABLE public.fills`
            yield* sql`CREATE TEMP TABLE broker_events ON COMMIT DROP AS TABLE public.broker_events`
            const short =
              scenario.original === 'EquityShortStopLimit' || scenario.replacement === 'EquityShortStopLimit'
            const entry = short ? 'SELL' : 'BUY'
            const closing = short ? 'BUY' : 'SELL'
            // The transaction clock is t=30s. Release at t=0 and vary the first replacement at t=20.
            const replacement = scenario.replacement ?? (scenario.pending || scenario.second ? 'Oco' : null)
            const quantity = scenario.soldAt === undefined ? 67 : 27
            const intent = (id: string, tag: string | null, side: string, shares: number) =>
              sql`INSERT INTO intents (intent_id, client_order_id, cycle_id, account_id, symbol, side, quantity_atoms, protection, state)
              SELECT ${id}, ${id}, cycle_id, account_id, 'SMH', ${side}, ${shares}::bigint*1000000000,
                CASE WHEN ${tag}::text IS NOT NULL THEN jsonb_build_object('_tag',${tag}::text) END, 'ACKNOWLEDGED'
              FROM autonomous_cycles WHERE entry_attempt_ordinal=1`
            yield* intent('entry', short ? 'EquityShortBracket' : 'Bracket', entry, 67)
            if (scenario.original) yield* intent('prior', scenario.original, closing, 67)
            if (scenario.soldAt !== undefined) yield* intent('partial', null, closing, 40)
            yield* intent('next', replacement, closing, quantity)
            yield* intent('last', null, closing, 67)
            let seq = 0
            const event = (id: string, seconds: number) => sql`
              INSERT INTO broker_events (account_id,event_id,source_sequence,occurred_at,observed_at)
              VALUES (${accountId},${id},${++seq},CURRENT_TIMESTAMP - ${30 - seconds}::integer * interval '1 second',CURRENT_TIMESTAMP)`
            const order = (
              at: number,
              id: string,
              owner: string,
              status: string,
              kind: string,
              parent: string | null = null,
            ) =>
              Effect.gen(function* () {
                const key = id + status
                yield* event(key, at)
                yield* sql`INSERT INTO orders (event_id,account_id,intent_id,broker_order_id,parent_broker_order_id,client_order_id,symbol,side,order_type,status,quantity_atoms,filled_quantity_atoms)
                  SELECT ${key},account_id,intent_id,${id},${parent},client_order_id,symbol,${closing},${kind},${status},quantity_atoms,0
                  FROM intents WHERE intent_id=${owner}`
              })
            const fill = (id: string, at: number) =>
              Effect.gen(function* () {
                yield* event(id, at)
                yield* sql`INSERT INTO fills (event_id,account_id,intent_id,symbol,side,quantity_atoms)
                  SELECT ${id},account_id,intent_id,symbol,side,quantity_atoms FROM intents WHERE intent_id=${id}`
              })
            yield* fill('entry', -10)
            yield* order(
              0,
              'old-stop',
              scenario.original ? 'prior' : 'entry',
              'CANCELED',
              'STOP_LIMIT',
              scenario.original ? null : 'bracket',
            )
            if (scenario.soldAt !== undefined) yield* fill('partial', scenario.soldAt)
            if (!scenario.original)
              yield* order(
                20,
                'next',
                'next',
                scenario.pending ? 'PENDING' : 'NEW',
                replacement ? 'STOP_LIMIT' : 'LIMIT',
                replacement === 'Oco' ? 'oco' : null,
              )
            if (scenario.parent) {
              yield* order(
                21,
                scenario.parent === 'unrelated' ? 'other' : 'oco',
                'next',
                scenario.parent === 'PENDING' ? 'PENDING' : 'NEW',
                'LIMIT',
              )
              if (scenario.parent === 'undersized')
                yield* sql`UPDATE orders SET quantity_atoms=66000000000 WHERE broker_order_id='oco'`
              if (scenario.parent === 'CANCELED') yield* order(24, 'oco', 'next', 'CANCELED', 'LIMIT')
            }
            if (scenario.second) {
              yield* order(21, 'next', 'next', 'CANCELED', 'STOP_LIMIT', 'oco')
              if (scenario.second === 'NEW') yield* order(22, 'last', 'last', 'NEW', 'LIMIT')
            }
            expect((yield* read).releasedStopGap).toEqual({
              awaitingMs: scenario.awaitingMs,
              confirmedMs: scenario.confirmedMs,
            })
          }),
        )
      }),
    )
  })

  test('projects the active intraday cycle with exact safety and zero execution facts', async () => {
    const candidate = draft()
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(candidate, acquiredAt)
        yield* store.activate(candidate.identity.cycleId, activatedAt)
        yield* seedSafetyState
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.current).toMatchObject({
      cycleId: candidate.identity.cycleId,
      accountId,
      executionSessionDate: sessionDate,
      phase: 'ACTIVE',
    })
    expect(projection.last).toBeNull()
    expect(projection.unfinishedCycleCount).toBe(1)
    expect(projection.authority).toMatchObject({
      generationHash: authorityGenerationHash,
      maximum: Authority.Observe,
      effective: Authority.Observe,
      kill: KillState.Clear,
    })
    expect(projection.reconciliation).toMatchObject({
      reconciliationId,
      accountId,
      status: 'EXACT',
      coversLatestMutation: true,
    })
    expect(projection.mutations).toMatchObject({ eventCount: 0, unresolvedCount: 0 })
    expect(projection.execution).toMatchObject({ decision: null, intentCount: 0, fillCount: 0 })
    expect(projection.economics?.accounting).toMatchObject({
      scope: 'ACCOUNT_HISTORY',
      fillCount: 0,
      transactionCount: 0,
      netRealizedPnlAfterExecutionFeesMicros: '0',
    })
    expect(projection.economics?.forwardPerformance).toBeNull()
    expect(projection.economics?.forwardPerformanceUnavailableReason).toBe(
      ForwardPerformanceUnavailableReason.NoPersistedReceipt,
    )
  })

  test('reports the retained receipt generation, source and window independently of current authority', async () => {
    const receiptGeneration = '9'.repeat(64)
    const receiptSourceRevision = 'a'.repeat(40)
    const windowOpenedAt = '2026-07-24T13:30:00.000Z'
    const windowClosedAt = '2026-07-24T20:06:00.000Z'
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* (yield* CycleStore).acquire(draft(), acquiredAt)
        yield* seedSafetyState
        const sql = yield* PgClient.PgClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            // Isolate retained receipt projections without manufacturing a qualifying financial receipt.
            yield* sql`CREATE TEMP TABLE authority_generations (
              generation_hash text, account_id text
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_forward_performance_receipts (
              authority_generation_hash text, created_at timestamptz, document jsonb
            ) ON COMMIT DROP`
            const document = {
              receipt: {
                bindings: { source: { sourceRevision: receiptSourceRevision } },
                window: { openedAt: windowOpenedAt, closedAt: windowClosedAt },
                evidence: { status: 'SUFFICIENT' },
                profitability: 'UNDETERMINED',
                totals: {
                  grossRealizedPnlMicros: '12500000',
                  brokerExecutionFeesMicros: '500000',
                  otherChargedCostsMicros: null,
                  netRealizedPnlAfterCostsMicros: null,
                  netRealizedReturn: null,
                },
                counts: { completedExecutionCount: 4, realizedCloseCount: 2 },
                reconciliationProof: { accountingReceiptsExact: true, ledgerExact: true },
              },
            }
            for (const receipt of [
              { generation: receiptGeneration, account: accountId, createdAt: windowClosedAt },
              {
                generation: 'b'.repeat(64),
                account: 'other-account',
                createdAt: '2026-08-27T20:06:00.000Z',
              },
            ]) {
              yield* sql`INSERT INTO authority_generations VALUES (${receipt.generation}, ${receipt.account})`
              yield* sql`INSERT INTO autonomous_forward_performance_receipts VALUES (
                ${receipt.generation}, ${receipt.createdAt}, ${sql.json(document)}
              )`
            }
            return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
          }),
        )
      }),
    )
    expect(projection.authority?.generationHash).toBe(authorityGenerationHash)
    expect(projection.economics).toMatchObject({
      accounting: { scope: 'ACCOUNT_HISTORY', grossRealizedPnlMicros: '0' },
      forwardPerformance: {
        createdAt: windowClosedAt,
        authorityGenerationHash: receiptGeneration,
        sourceRevision: receiptSourceRevision,
        windowOpenedAt,
        windowClosedAt,
        grossRealizedPnlMicros: '12500000',
        brokerExecutionFeesMicros: '500000',
        otherChargedCostsMicros: null,
        netRealizedPnlAfterCostsMicros: null,
      },
      forwardPerformanceUnavailableReason: null,
    })
  })

  test.each([
    {
      label: 'unsupported setup',
      rejections: { 'BTC/USD': 'MODEL_SETUP_UNSUPPORTED' },
      expected: 'JEV_MODEL_ABSTAINED',
    },
    { label: 'wait', rejections: { 'BTC/USD': 'MODEL_WAIT' }, expected: 'JEV_MODEL_ABSTAINED' },
    { label: 'avoid', rejections: { 'BTC/USD': 'MODEL_AVOID' }, expected: 'JEV_MODEL_ABSTAINED' },
    {
      label: 'funded setup abstention mixed with unfunded candidates',
      rejections: { 'BTC/USD': 'MODEL_SETUP_UNSUPPORTED', 'ETH/USD': 'NO_FUNDED_CANDIDATES' },
      expected: 'JEV_MODEL_ABSTAINED',
    },
    {
      label: 'wait mixed with unfunded candidates',
      rejections: { 'BTC/USD': 'MODEL_WAIT', 'ETH/USD': 'NO_FUNDED_CANDIDATES' },
      expected: 'JEV_MODEL_ABSTAINED',
    },
    {
      label: 'only genuinely unfunded candidates',
      rejections: { 'BTC/USD': 'NO_FUNDED_CANDIDATES', 'ETH/USD': 'NO_FUNDED_CANDIDATES' },
      expected: 'JEV_NO_FUNDED_CANDIDATES',
    },
    { label: 'unknown rejection', rejections: { 'BTC/USD': 'FUTURE_REJECTION' }, expected: null },
    { label: 'null rejection', rejections: { 'BTC/USD': null }, expected: null },
    {
      label: 'unknown rejection mixed with known abstention',
      rejections: { 'BTC/USD': 'FUTURE_REJECTION', 'ETH/USD': 'MODEL_WAIT' },
      expected: null,
    },
    { label: 'no entry rejections', rejections: {}, expected: 'TARGETS_SATISFIED' },
  ])('reports the retained no-trade reason honestly: $label', async ({ rejections, expected }) => {
    const candidate = draft()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* (yield* CycleStore).acquire(candidate, acquiredAt)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Exercise the full production status reader with isolated retained-document projections.
            yield* sql`CREATE TEMP TABLE execution_shadow_decision_metadata (LIKE public.execution_shadow_decision_metadata) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text, created_at timestamptz, document jsonb
            ) ON COMMIT DROP`
            const document = {
              targetPlan: { status: 'NO_TRADE', reason: 'TARGETS_SATISFIED', targets: [] },
              strategyDecision: {
                schemaVersion: 'bayn.jev-entry-target.v7',
                entryPlanRejections: rejections,
                evidence: {
                  batchPlan: {
                    candidates: [
                      { symbol: 'NVDA', status: 'REQUESTED' },
                      { symbol: 'NFLX', status: 'EXCLUDED', reason: 'spread' },
                      { symbol: 'QQQ', status: 'REQUESTED' },
                    ],
                  },
                  batchResult: {
                    candidates: [
                      { symbol: 'NVDA', receipt: { outcome: { completion: { jev: { status: 'RECEIVED' } } } } },
                      { symbol: 'QQQ', status: 'FAILED' },
                    ],
                  },
                },
              },
              orderedIntentIds: [],
              dispatchable: false,
            }
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
              ${candidate.identity.cycleId}, ${activatedAt}, ${sql.json(document)}
            )`
            const projection = yield* (yield* CycleObservability).read(qualificationRunId, accountId)
            expect(projection.execution).toMatchObject({
              decision: {
                targetPlanStatus: 'NO_TRADE',
                targetPlanReason: expected,
                candidateScreen: {
                  screenedCount: 3,
                  excludedSymbols: { NFLX: 'spread' },
                  requestedSymbols: ['NVDA', 'QQQ'],
                  receivedSymbols: ['NVDA'],
                },
                targetCount: 0,
                dispatchable: false,
              },
              intentCount: 0,
              orderCount: 0,
              fillCount: 0,
            })
            const retained = yield* sql<{ document: unknown }>`SELECT document FROM autonomous_cycle_shadow_decisions`
            expect(retained[0]?.document).toEqual(document)
          }),
        )
      }),
    )
  })

  test.each([
    {
      accepted: true,
      fillAt: '2026-08-28T14:32:00.800000000Z',
      brokerFillLatency: 800,
      ingestionLatency: 1200,
      regressions: 0,
    },
    {
      accepted: false,
      fillAt: '2026-08-28T14:32:00.800000000Z',
      brokerFillLatency: 800,
      ingestionLatency: 1200,
      regressions: 0,
    },
    {
      accepted: true,
      fillAt: '2026-08-28T14:32:02.500000000Z',
      brokerFillLatency: 2500,
      ingestionLatency: null,
      regressions: 1,
    },
  ])(
    'separates submit acceptance, broker-fill time, ingestion, and clock regressions (%j)',
    async ({ accepted, fillAt, brokerFillLatency, ingestionLatency, regressions }) => {
      const candidate = draft()
      const projection = await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const store = yield* CycleStore
          yield* store.acquire(candidate, acquiredAt)
          yield* store.activate(candidate.identity.cycleId, activatedAt)
          yield* seedSafetyState
          yield* seedUnresolvedMutation(candidate.identity.cycleId, '2026-08-28T14:32:00.100Z')
          if (accepted)
            yield* sql`
        INSERT INTO mutation_events (
          event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
          request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
          response_content_hash, occurred_at
        ) VALUES (
          ${'d'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${'a'.repeat(64)}, ${'6'.repeat(64)}, 2,
          'SUBMIT', 'SUBMIT_ACCEPTED', ${'b'.repeat(64)}, 1000, 'latency-order', 'latency-request', 200,
          ${'c'.repeat(64)}, '2026-08-28T14:32:00.350Z'
        )`
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
          INSERT INTO broker_events (
            event_id, schema_version, content_hash, event_kind, broker, account_id,
            source_event_id, source_sequence, occurred_at, observed_at
          ) VALUES
            (${'e'.repeat(64)}, 'bayn.paper-broker-event.v1', ${'e'.repeat(64)}, 'ORDER', 'ALPACA', ${accountId},
              'order:latency-order:2026-08-28T14:32:00.350000000Z', 1,
              '2026-08-28T14:32:00.350Z', '2026-08-28T14:32:01.500Z'),
            (${'f'.repeat(64)}, 'bayn.paper-broker-event.v1', ${'f'.repeat(64)}, 'FILL', 'ALPACA', ${accountId},
              'latency-fill-observed', 2, '2026-08-28T14:32:00.800Z', '2026-08-28T14:32:02.000Z')`
              yield* sql`
          INSERT INTO orders (
            event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id, symbol,
            side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros, status,
            broker_updated_at
          ) VALUES (
            ${'e'.repeat(64)}, ${accountId}, 'bayn.order.v3', 'latency-order', 'bayn-observability-unresolved',
            ${'6'.repeat(64)}, 'SPY', 'BUY', 'LIMIT', 'IOC', 1000000, 500000, 1000000, 'CANCELED',
            '2026-08-28T14:32:00.350000000Z'
          )`
              yield* sql`
          INSERT INTO fills (
            event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
            symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
          ) VALUES (
            ${'f'.repeat(64)}, ${accountId}, 'bayn.fill.v2', 'latency-fill', 'latency-order',
            'bayn-observability-unresolved', ${'6'.repeat(64)}, 'SPY', 'BUY', 500000, 1000000, 0,
            ${fillAt}
          )`
            }),
          )
          return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
        }),
      )
      expect(projection.execution).toMatchObject({
        maximumIntentToSubmitLatencyMs: 100,
        maximumOrderAcknowledgementLatencyMs: accepted ? 250 : null,
        maximumOrderObservationLatencyMs: 1500,
        maximumIntentToBrokerFillLatencyMs: brokerFillLatency,
        maximumFillLatencyMs: 2000,
        maximumFillIngestionLatencyMs: ingestionLatency,
        latencyClockRegressionCount: regressions,
      })
    },
  )

  test('includes posted broker fees and refunds in account economics without mixing accounts or future posts', async () => {
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(draft(), acquiredAt)
        yield* seedSafetyState
        const sql = yield* PgClient.PgClient
        for (const fee of [
          { id: 'fee', account: accountId, net: '-230000', posted: reconciledAt },
          { id: 'refund', account: accountId, net: '10000', posted: reconciledAt },
          { id: 'pending', account: accountId, net: '-900000', posted: null },
          { id: 'future', account: accountId, net: '-900000', posted: '2999-01-01T00:00:00.000Z' },
          { id: 'other', account: 'other-account', net: '-900000', posted: reconciledAt },
        ]) {
          const data = { accountId: fee.account, activityId: fee.id, date: sessionDate, netAmountMicros: fee.net }
          yield* sql`INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,data,read_evidence,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at,posted_at)
          VALUES (${fee.account},${fee.id},${sessionDate},${fee.net},${sql.json(data)},${sql.json({ requestId: 'fee-read', status: 200, contentHash: stateHash, observedAt: reconciledAt })},${stateHash},${stateHash},1,1,${reconciledAt},${fee.posted})`
        }
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )
    expect(projection.economics?.accounting).toMatchObject({
      fillCount: 0,
      transactionCount: 0,
      grossRealizedPnlMicros: '0',
      executionFeesMicros: '220000',
      netRealizedPnlAfterExecutionFeesMicros: '-220000',
    })
  })

  test('selects account snapshots by durable broker sequence', async () => {
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* seedSafetyState
        yield* seedAccountSnapshots([
          {
            eventId: 'c'.repeat(64),
            sourceSequence: 1,
            observedAt: '2026-08-28T14:32:00.000Z',
            cashMicros: '1000000',
          },
          {
            eventId: 'd'.repeat(64),
            sourceSequence: 2,
            observedAt: '2026-08-28T14:32:00.000Z',
            cashMicros: '2000000',
          },
        ])
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.execution).toMatchObject({
      accountObservedAt: '2026-08-28T14:32:00.000Z',
      cashMicros: '2000000',
      equityMicros: '2000000',
      buyingPowerMicros: '2000000',
    })
  })

  test('fails closed when a newer account snapshot regresses its observation clock', async () => {
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* seedSafetyState
        yield* seedAccountSnapshots([
          {
            eventId: 'c'.repeat(64),
            sourceSequence: 1,
            observedAt: '2026-08-28T14:32:01.000Z',
            cashMicros: '1000000',
          },
          {
            eventId: 'd'.repeat(64),
            sourceSequence: 2,
            observedAt: '2026-08-28T14:32:00.000Z',
            cashMicros: '2000000',
          },
        ])
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.execution).toMatchObject({
      accountObservedAt: null,
      cashMicros: null,
      equityMicros: null,
      buyingPowerMicros: null,
    })
  })

  test('selects tied position snapshots by durable ingestion sequence', async () => {
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* seedSafetyState
        yield* seedPositionSnapshots([
          {
            snapshotId: 'c'.repeat(64),
            observedAt: '2026-08-28T14:32:00.000Z',
            positionCount: 1,
          },
          {
            snapshotId: 'd'.repeat(64),
            observedAt: '2026-08-28T14:32:00.000Z',
            positionCount: 0,
          },
        ])
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.execution).toMatchObject({
      positionSnapshotObservedAt: '2026-08-28T14:32:00.000Z',
      positionCount: 0,
      grossExposureMicros: '0',
      netExposureMicros: '0',
      unrealizedPnlMicros: '0',
    })
  })

  test('fails closed when a later trusted position snapshot regresses its observation clock', async () => {
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* seedSafetyState
        yield* seedPositionSnapshots([
          {
            snapshotId: 'a'.repeat(64),
            observedAt: '2026-08-28T14:31:59.000Z',
            positionCount: 0,
            trusted: false,
          },
          {
            snapshotId: 'c'.repeat(64),
            observedAt: '2026-08-28T14:32:01.000Z',
            positionCount: 1,
          },
          {
            snapshotId: 'd'.repeat(64),
            observedAt: '2026-08-28T14:32:00.000Z',
            positionCount: 0,
          },
        ])
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.execution).toMatchObject({
      positionSnapshotObservedAt: null,
      positionCount: null,
      grossExposureMicros: null,
      netExposureMicros: null,
      unrealizedPnlMicros: null,
    })
    expect(projection.authority).toMatchObject({
      maximum: Authority.Observe,
      effective: Authority.Observe,
    })
  })

  test('fails closed when the first trusted position snapshot regresses the legacy clock', async () => {
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* seedSafetyState
        yield* seedPositionSnapshots([
          {
            snapshotId: 'c'.repeat(64),
            observedAt: '2026-08-28T14:32:01.000Z',
            positionCount: 1,
            trusted: false,
          },
          {
            snapshotId: 'd'.repeat(64),
            observedAt: '2026-08-28T14:32:00.000Z',
            positionCount: 0,
          },
        ])
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.execution).toMatchObject({
      positionSnapshotObservedAt: null,
      positionCount: null,
      grossExposureMicros: null,
      netExposureMicros: null,
      unrealizedPnlMicros: null,
    })
  })

  test('indexes recurring snapshot lookups by durable sequence', async () => {
    const indexes = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql<{ indexname: string; indexdef: string }>`
          SELECT indexname, indexdef
          FROM pg_indexes
          WHERE schemaname = 'public'
            AND indexname IN (
              'position_snapshots_account_ingestion_sequence_idx',
              'broker_events_account_snapshot_order_idx',
              'broker_events_account_snapshot_clock_idx'
            )
        `
      }),
    )
    const byName = Object.fromEntries(indexes.map((index) => [index.indexname, index.indexdef]))

    expect(byName['broker_events_account_snapshot_order_idx']).toContain(
      '(account_id, source_sequence DESC, observed_at DESC, event_id DESC)',
    )
    expect(byName['broker_events_account_snapshot_clock_idx']).toContain(
      '(account_id, observed_at DESC, source_sequence DESC, event_id DESC)',
    )
    expect(byName['position_snapshots_account_ingestion_sequence_idx']).toContain(
      '(account_id, ingestion_sequence DESC)',
    )
  })

  test.each([false, true])('legacy-only snapshots preserve ambiguity and future exclusion (tied=%s)', async (tied) => {
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        yield* seedSafetyState
        yield* seedPositionSnapshots([
          { snapshotId: 'c'.repeat(64), observedAt: '2026-08-28T14:32:00.000Z', positionCount: 0, trusted: false },
          { snapshotId: 'd'.repeat(64), observedAt: '2099-08-28T14:32:00.000Z', positionCount: 1, trusted: false },
          ...(tied
            ? [{ snapshotId: 'e'.repeat(64), observedAt: '2026-08-28T14:32:00.000Z', positionCount: 1, trusted: false }]
            : []),
        ])
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )
    expect(projection.execution).toMatchObject({
      positionSnapshotObservedAt: tied ? null : '2026-08-28T14:32:00.000Z',
      positionCount: tied ? null : 0,
    })
  })

  test('trusted clock regression avoids retained history without adding an index', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedSafetyState
        // Both rows precede the selected snapshot in ingestion order. Neither may reject its clock.
        yield* seedPositionSnapshots([
          { snapshotId: 'f'.repeat(64), observedAt: '2099-08-28T14:32:00.000Z', positionCount: 1 },
        ])
        yield* sql`INSERT INTO position_snapshots (
          snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash,
          ingestion_order_trusted
        ) VALUES (
          ${'e'.repeat(64)}, 'bayn.paper-position-snapshot.v1', 'foreign-account', ${'e'.repeat(64)},
          '2026-08-28T14:32:00Z', 0, ${'e'.repeat(64)}, true
        )`
        // Keep every statement inside the existing deadline while retaining a substantial mixed history.
        for (let first = 1; first <= 60000; first += 1000) {
          yield* sql`INSERT INTO position_snapshots (
            snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash,
            ingestion_order_trusted
          ) SELECT md5('snapshot-' || n) || md5(n::text), 'bayn.paper-position-snapshot.v1', ${accountId},
              md5('source-' || n) || md5(n::text), '2026-08-27T00:00:00Z'::timestamptz + n * interval '1 second',
              0, md5('content-' || n) || md5(n::text), n > 20000
            FROM generate_series(${first}::integer, ${first + 999}::integer) AS n ORDER BY n`
        }
        expect(yield* sql`SELECT count(*)::integer AS count FROM position_snapshots`).toEqual([{ count: 60002 }])
        yield* sql`ANALYZE position_snapshots`
        const lookups: Statement<unknown>[] = []
        const projection = yield* (yield* CycleObservability).read(qualificationRunId, accountId).pipe(
          Effect.provideService(CurrentTransformer, (statement) =>
            Effect.sync(() => {
              lookups.push(statement)
              return statement
            }),
          ),
        )
        expect(projection.execution).toMatchObject({
          positionSnapshotObservedAt: '2026-08-27T16:40:00.000Z',
          positionCount: 0,
        })
        expect(lookups).toHaveLength(1)
        const lookup = lookups[0]
        if (lookup === undefined) throw new Error('Observability did not execute its projection query')
        const [query, parameters] = lookup.compile()
        const explanation = yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
        const plans = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Unknown })) })),
        )(explanation)
        const snapshotScans: Readonly<Record<string, unknown>>[] = []
        const collectSnapshotScans = (node: unknown): void => {
          if (node === null || typeof node !== 'object') return
          if ('Relation Name' in node && node['Relation Name'] === 'position_snapshots') snapshotScans.push(node)
          if ('Plans' in node && Array.isArray(node.Plans)) node.Plans.forEach(collectSnapshotScans)
        }
        collectSnapshotScans(plans[0]?.['QUERY PLAN'][0]?.Plan)
        const visitedRows = (node: Readonly<Record<string, unknown>>): number =>
          ['Actual Rows', 'Rows Removed by Filter', 'Rows Removed by Index Recheck'].reduce(
            (sum, key) => sum + Number(node[key] ?? 0),
            0,
          ) * Number(node['Actual Loops'] ?? 0)
        // EXPLAIN may rename repeated aliases across CTEs. This comparison uniquely identifies the clock scan.
        const clockScans = snapshotScans.filter((node) =>
          ['Index Cond', 'Recheck Cond', 'Filter'].some(
            (key) => typeof node[key] === 'string' && /\bingestion_sequence"?\s*</.test(String(node[key])),
          ),
        )
        yield* Effect.logInfo('Query-only snapshot scan candidates').pipe(
          Effect.annotateLogs(
            'scans',
            snapshotScans.map((node) => ({
              alias: node['Alias'],
              index: node['Index Name'],
              indexCondition: node['Index Cond'],
              filter: node['Filter'],
              loops: node['Actual Loops'],
              visitedRows: visitedRows(node),
            })),
          ),
        )
        expect(clockScans).toHaveLength(1)
        const clockScan = clockScans[0]
        if (clockScan === undefined) throw new Error('PostgreSQL did not return the trusted clock regression scan')
        expect(Number(clockScan['Actual Loops'])).toBeGreaterThan(0)
        const clockVisitedRows = visitedRows(clockScan)
        const clockBlocks = Number(clockScan['Shared Hit Blocks']) + Number(clockScan['Shared Read Blocks'])
        const totalVisitedRows = snapshotScans.reduce((sum, node) => sum + visitedRows(node), 0)
        yield* Effect.logInfo('Query-only snapshot fixture plan').pipe(
          Effect.annotateLogs({ fixtureRows: 60002, clockVisitedRows, clockBlocks, totalVisitedRows }),
        )
        // Count buffer work too: a bitmap can scan index pages without reporting heap rows.
        expect(clockVisitedRows).toBeLessThan(128)
        expect(clockBlocks).toBeLessThan(128)
      }),
    )
  }, 30000)

  test('ignores future-dated broker snapshots when selecting observable state', async () => {
    const candidate = draft()
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CycleStore
        yield* store.acquire(candidate, acquiredAt)
        yield* store.activate(candidate.identity.cycleId, activatedAt)
        yield* seedSafetyState

        const insertAccountSnapshot = (
          eventId: string,
          sourceSequence: number,
          observedAt: string,
          cashMicros: string,
        ) =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO broker_events (
                  event_id, schema_version, content_hash, event_kind, broker, account_id,
                  source_event_id, source_sequence, occurred_at, observed_at
                ) VALUES (
                  ${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'ACCOUNT', 'ALPACA',
                  ${accountId}, ${`account-${eventId}`}, ${sourceSequence}, ${observedAt}, ${observedAt}
                )
              `
              yield* sql`
                INSERT INTO account_snapshots (
                  event_id, account_id, schema_version, status, currency,
                  cash_micros, equity_micros, buying_power_micros
                ) VALUES (
                  ${eventId}, ${accountId}, 'bayn.paper-account-snapshot.v2', 'ACTIVE', 'USD',
                  ${cashMicros}, ${cashMicros}, ${cashMicros}
                )
              `
            }),
          )

        yield* insertAccountSnapshot('a'.repeat(64), 1, '2026-08-28T14:32:00.000Z', '2000000')
        yield* insertAccountSnapshot('b'.repeat(64), 2, '2099-08-28T14:32:00.000Z', '9000000')
        yield* sql`
          INSERT INTO position_snapshots (
            snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash
          ) VALUES
            (
              ${'c'.repeat(64)}, 'bayn.paper-position-snapshot.v1', ${accountId}, ${'d'.repeat(64)},
              '2026-08-28T14:32:00.000Z', 0, ${'e'.repeat(64)}
            ),
            (
              ${'f'.repeat(64)}, 'bayn.paper-position-snapshot.v1', ${accountId}, ${'0'.repeat(64)},
              '2099-08-28T14:32:00.000Z', 0, ${'1'.repeat(64)}
            )
        `

        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.execution).toMatchObject({
      accountObservedAt: '2026-08-28T14:32:00.000Z',
      cashMicros: '2000000',
      positionSnapshotObservedAt: '2026-08-28T14:32:00.000Z',
      positionCount: 0,
    })
  })

  test('exposes unresolved broker mutation pressure and stale reconciliation without ambiguity', async () => {
    const candidate = draft()
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(candidate, acquiredAt)
        yield* store.activate(candidate.identity.cycleId, activatedAt)
        yield* seedSafetyState
        yield* seedUnresolvedMutation(candidate.identity.cycleId)
        return yield* (yield* CycleObservability).read(qualificationRunId, accountId)
      }),
    )

    expect(projection.mutations).toMatchObject({
      eventCount: 1,
      unresolvedCount: 1,
      oldestUnresolvedAt: '2026-08-28T14:32:00.000Z',
      latestOccurredAt: '2026-08-28T14:32:00.000Z',
    })
    expect(projection.reconciliation).toMatchObject({ status: 'EXACT', coversLatestMutation: false })
    expect(projection.execution).toMatchObject({ intentCount: 1, plannedIntentCount: 1 })
  })

  test('avoids table scans and repeated TOAST detoasts under retained multi-row history', async () => {
    const candidate = draft()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CycleStore
        yield* seedSafetyState
        yield* store.acquire(candidate, acquiredAt)
        yield* store.activate(candidate.identity.cycleId, activatedAt)

        // Insert unrelated historical cycles, account snapshots, position snapshots, and terminal mutations.
        for (let first = 1; first <= 2000; first += 500) {
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO broker_events (
                  event_id, schema_version, content_hash, event_kind, broker, account_id,
                  source_event_id, source_sequence, occurred_at, observed_at
                ) SELECT md5('ev-' || n) || md5(n::text), 'bayn.paper-broker-event.v1', md5('evc-' || n) || md5(n::text),
                    'ACCOUNT', 'ALPACA', ${accountId}, 'obs-acc-' || n, n,
                    '2026-08-27T00:00:00Z'::timestamptz + n * interval '1 second',
                    '2026-08-27T00:00:00Z'::timestamptz + n * interval '1 second'
                  FROM generate_series(${first}::integer, ${first + 499}::integer) AS n
              `
              yield* sql`
                INSERT INTO account_snapshots (
                  event_id, account_id, schema_version, status, currency,
                  cash_micros, equity_micros, buying_power_micros
                ) SELECT md5('ev-' || n) || md5(n::text), ${accountId}, 'bayn.paper-account-snapshot.v2',
                    'ACTIVE', 'USD', 2000000, 2000000, 2000000
                  FROM generate_series(${first}::integer, ${first + 499}::integer) AS n
              `
            }),
          )
          yield* sql`
            INSERT INTO position_snapshots (
              snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash,
              ingestion_order_trusted
            ) SELECT md5('ps-' || n) || md5(n::text), 'bayn.paper-position-snapshot.v1', ${accountId},
                md5('pss-' || n) || md5(n::text),
                '2026-08-27T00:00:00Z'::timestamptz + n * interval '1 second',
                0, md5('psc-' || n) || md5(n::text), n > 500
              FROM generate_series(${first}::integer, ${first + 499}::integer) AS n ORDER BY n
          `
        }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL session_replication_role = replica`
            for (let first = 1; first <= 1000; first += 500) {
              yield* sql`
                INSERT INTO autonomous_cycles (
                  cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
                  strategy_protocol_hash, account_id, signal_session_date, execution_session_date,
                  execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
                  execution_policy_schema_version, execution_policy_hash, strategy_execution_model_hash,
                  submission_window_ms, submission_cutoff_before_open_ms, submission_cutoff_after_open_ms,
                  warmup_after_open_ms, submission_cutoff_before_close_ms, window_schema_version,
                  state, snapshot_id, decision_hash, terminal_reason, state_version,
                  publication_deadline_at, submission_open_at, submission_cutoff_at,
                  execution_open_at, execution_close_at, created_at, updated_at, terminal_at,
                  entry_attempt_ordinal
                ) SELECT
                    md5('hc-' || n) || md5(n::text), schema_version, identity_schema_version, strategy_name,
                    md5('hr-' || (n % 5)) || md5((n % 5)::text),
                    strategy_protocol_hash, account_id, signal_session_date, execution_session_date,
                    execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
                    execution_policy_schema_version, execution_policy_hash, strategy_execution_model_hash,
                    submission_window_ms, submission_cutoff_before_open_ms, submission_cutoff_after_open_ms,
                    warmup_after_open_ms, submission_cutoff_before_close_ms, window_schema_version,
                    'NO_TRADE', ${'c'.repeat(64)}, ${'d'.repeat(64)}, NULL, state_version,
                    publication_deadline_at, submission_open_at, submission_cutoff_at,
                    execution_open_at, execution_close_at, created_at, updated_at, updated_at,
                    n + 100
                  FROM autonomous_cycles
                  CROSS JOIN generate_series(${first}::integer, ${first + 499}::integer) AS n
                  WHERE cycle_id = ${candidate.identity.cycleId}
              `
            }
            yield* sql`SET LOCAL session_replication_role = origin`
          }),
        )
        yield* sql`ANALYZE autonomous_cycles, broker_events, account_snapshots, position_snapshots`

        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL session_replication_role = replica`
            yield* sql`
              UPDATE autonomous_cycles
              SET state = 'NO_TRADE',
                  snapshot_id = ${'c'.repeat(64)},
                  decision_hash = ${'d'.repeat(64)},
                  updated_at = '2026-08-28T14:32:00.000Z',
                  terminal_at = '2026-08-28T14:32:00.000Z'
              WHERE cycle_id = ${candidate.identity.cycleId}
            `
            yield* sql`SET LOCAL session_replication_role = origin`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text PRIMARY KEY, created_at timestamptz NOT NULL, document jsonb NOT NULL
            ) ON COMMIT DROP`
            yield* sql`
              INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, created_at, document)
              SELECT
                ${candidate.identity.cycleId},
                '2026-08-28T14:32:00.000Z'::timestamptz,
                jsonb_build_object(
                  'targetPlan', jsonb_build_object('status', 'NO_TRADE', 'reason', 'TARGETS_SATISFIED', 'targets', '[]'::jsonb),
                  'bindings', jsonb_build_object(
                    'accountId', ${accountId}::text,
                    'executionMarketData', jsonb_build_object(
                      'observedAt', '2026-08-28T14:31:59.000Z',
                      'barCount', 10,
                      'quoteCount', 20,
                      'tradeCount', 30
                    )
                  ),
                  'plannerInput', jsonb_build_object(
                    'entryRestriction', 'NONE',
                    'allocationCapitalMicros', '1000000',
                    'targetWeights', '{}'::jsonb,
                    'brokerState', jsonb_build_object('positions', '[]'::jsonb)
                  ),
                  'riskPolicy', jsonb_build_object('maxDailyTradedNotionalMicros', '5000000'),
                  'orderedIntentIds', '[]'::jsonb,
                  'dispatchable', false,
                  'bigPad', (SELECT jsonb_agg(md5(g::text) || md5((g + 1)::text)) FROM generate_series(1, 20000) g)
                )
            `
            yield* sql`ANALYZE autonomous_cycle_shadow_decisions`

            const lookups: Statement<unknown>[] = []
            const projection = yield* (yield* CycleObservability).read(qualificationRunId, accountId).pipe(
              Effect.provideService(CurrentTransformer, (statement) =>
                Effect.sync(() => {
                  lookups.push(statement)
                  return statement
                }),
              ),
            )
            expect(projection.execution).toMatchObject({
              accountObservedAt: '2026-08-27T00:33:20.000Z',
              positionSnapshotObservedAt: '2026-08-27T00:33:20.000Z',
              decision: {
                targetPlanStatus: 'NO_TRADE',
                targetPlanReason: 'TARGETS_SATISFIED',
                barCount: 10,
                quoteCount: 20,
                tradeCount: 30,
              },
            })
            expect(lookups).toHaveLength(1)
            const lookup = lookups[0]
            if (lookup === undefined) throw new Error('Observability did not execute its projection query')
            const [query, parameters] = lookup.compile()
            // Warm read so buffer assertions reflect steady-state detoast and index work.
            yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
            const explanation = yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
            const plans = yield* Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Unknown })) })),
            )(explanation)
            const rootPlan = plans[0]?.['QUERY PLAN'][0]?.Plan as Readonly<Record<string, unknown>> | undefined
            if (rootPlan === undefined) throw new Error('Missing root query plan')

            const seqScans: string[] = []
            const collectSeqScans = (node: unknown): void => {
              if (node === null || typeof node !== 'object') return
              if (
                'Node Type' in node &&
                node['Node Type'] === 'Seq Scan' &&
                'Relation Name' in node &&
                typeof node['Relation Name'] === 'string' &&
                ['broker_events', 'position_snapshots', 'autonomous_cycles'].includes(node['Relation Name'])
              ) {
                seqScans.push(node['Relation Name'])
              }
              if ('Plans' in node && Array.isArray(node.Plans)) node.Plans.forEach(collectSeqScans)
            }
            collectSeqScans(rootPlan)
            expect(seqScans).toEqual([])

            const totalSharedBlocks =
              Number(rootPlan['Shared Hit Blocks'] ?? 0) + Number(rootPlan['Shared Read Blocks'] ?? 0)
            const toastShadowBlocks =
              Number(rootPlan['Local Hit Blocks'] ?? 0) + Number(rootPlan['Local Read Blocks'] ?? 0)
            // Single JSON_TABLE detoast on the ~2.5MB raw / ~700KB compressed temp doc stays well under 300 blocks
            // (repeated #>> detoasting hits 1,500+ blocks).
            expect(toastShadowBlocks).toBeLessThan(300)
            expect(totalSharedBlocks).toBeLessThan(256)
          }),
        )
      }),
    )
  }, 30000)

  test('computes last_entry_allocation when current_cycle is active and last_cycle is NO_TRADE', async () => {
    const first = draft(1)
    const second = draft(2)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CycleStore
        yield* seedSafetyState
        yield* store.acquire(first, acquiredAt)
        yield* store.activate(first.identity.cycleId, activatedAt)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Test both branches of last_entry_allocation: active current_cycle with separate NO_TRADE last_cycle.
            yield* sql`SET LOCAL session_replication_role = replica`
            yield* sql`
              UPDATE autonomous_cycles
              SET state = 'NO_TRADE',
                  snapshot_id = ${'c'.repeat(64)},
                  decision_hash = ${'d'.repeat(64)},
                  updated_at = '2026-08-28T14:32:00.000Z',
                  terminal_at = '2026-08-28T14:32:00.000Z'
              WHERE cycle_id = ${first.identity.cycleId}
            `
            yield* sql`SET LOCAL session_replication_role = origin`
            yield* store.acquire(second, '2026-08-28T14:33:00.000Z')
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text PRIMARY KEY, created_at timestamptz NOT NULL, document jsonb NOT NULL
            ) ON COMMIT DROP`
            yield* sql`
              INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, created_at, document)
              VALUES (
                ${first.identity.cycleId},
                '2026-08-28T14:32:00.000Z'::timestamptz,
                ${sql.json({
                  bindings: { accountId },
                  targetPlan: { status: 'NO_TRADE', reason: 'TARGETS_SATISFIED', targets: [] },
                  plannerInput: {
                    allocationCapitalMicros: '0',
                    targetWeights: { SPY: 0.5 },
                    brokerState: { positions: [] },
                  },
                  riskPolicy: { maxDailyTradedNotionalMicros: '1000000' },
                })}
              )
            `
            const projection = yield* (yield* CycleObservability).read(qualificationRunId, accountId)
            expect(projection.current?.cycleId).toBe(second.identity.cycleId)
            expect(projection.last?.cycleId).toBe(first.identity.cycleId)
            expect(projection.last?.entryAllocationReason).toBe(EntryAllocationReason.ZeroAllocation)
            expect(projection.execution?.decision).toBeNull()
          }),
        )
      }),
    )
  })

  test('rejects a configured account that differs from the durable cycle', async () => {
    const candidate = draft()
    const error = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(candidate, acquiredAt)
        return yield* (yield* CycleObservability).read(qualificationRunId, 'different-account').pipe(Effect.flip)
      }),
    )

    expect(error).toMatchObject({ operation: 'read', failure: 'invariant' })
  })

  test('caches account history in one query, skips scanning history tables on hit, invalidates on all 5 tracked tables, keeps future fees live, and bypasses pg_temp shadows', async () => {
    const prior = draft(1)
    const candidate = draft(2)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CycleStore
        const observer = yield* CycleObservability
        yield* seedSafetyState
        yield* store.acquire(prior, acquiredAt)
        yield* store.activate(prior.identity.cycleId, activatedAt)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL session_replication_role = replica`
            yield* sql`
              UPDATE autonomous_cycles
              SET state = 'COMPLETED',
                  snapshot_id = ${'c'.repeat(64)},
                  decision_hash = ${'d'.repeat(64)},
                  updated_at = '2026-08-28T14:05:00.000Z',
                  terminal_at = '2026-08-28T14:05:00.000Z'
              WHERE cycle_id = ${prior.identity.cycleId}
            `
            yield* sql`SET LOCAL session_replication_role = origin`
          }),
        )
        yield* store.acquire(candidate, '2026-08-28T14:10:00.000Z')
        yield* store.activate(candidate.identity.cycleId, '2026-08-28T14:11:00.000Z')

        // Seed a reconciliation with microsecond timestamp .123100Z and a mutation at .123456Z (same ms, 356us later)
        // to prove cached mutation timestamps retain full microsecond precision.
        yield* sql`
          INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at
          ) VALUES (
            ${'b'.repeat(64)}, 'bayn.paper-reconciliation.v1', ${accountId}, ${stateHash}, ${stateHash},
            ${reconciliationHash}, 'EXACT', ${sql.json([])}, '2026-08-28T14:32:00.123100Z'
          )
        `

        // Seed 60 historical terminal intents, mutations, fills, accounting transactions, and receipts.
        const historyCount = 60
        for (let i = 1; i <= historyCount; i++) {
          const hex = i.toString(16).padStart(8, '0')
          const intentId = `1${hex}${'0'.repeat(55)}`
          const fillEventId = `2${hex}${'0'.repeat(55)}`
          const txId = `3${hex}${'0'.repeat(55)}`
          const receiptId = `4${hex}${'0'.repeat(55)}`
          const mutEventId = `5${hex}${'0'.repeat(55)}`
          const mutId = `6${hex}${'0'.repeat(55)}`
          const occurredAt = i === historyCount ? '2026-08-28T14:32:00.123456Z' : '2026-08-28T14:00:01.000000Z'
          const side = i % 2 === 0 ? 'SELL' : 'BUY'
          const pnl = side === 'SELL' ? 5000 : 0
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO intents (
                  intent_id, schema_version, authority_generation_hash, risk_decision_id, strategy_name, cycle_id,
                  decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type, time_in_force,
                  quantity_atoms, notional_limit_micros, limit_price_micros, state, terminal_outcome, state_version, created_at, updated_at
                ) VALUES (
                  ${intentId}, 'bayn.execution-intent.v5', ${authorityGenerationHash}, NULL, 'intraday-momentum', ${prior.identity.cycleId},
                  ${intentId}, ${'8'.repeat(64)}, ${accountId}, ${`hist-intent-${i}`}, 'SPY', ${side},
                  'LIMIT', 'DAY', 1000000000, 100000000, 100000000, 'PLANNED', NULL, 1,
                  '2026-08-28T14:00:00.000Z', '2026-08-28T14:00:00.000Z'
                )
              `
              yield* sql`
                INSERT INTO risk_decisions (
                  decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
                ) VALUES (
                  ${intentId}, 'bayn.paper-risk-decision.v1', ${intentId}, ${intentId},
                  ${'8'.repeat(64)}, 'APPROVED', ARRAY[]::text[], '2026-08-28T14:00:00.000Z', '2999-01-01T00:00:00.000Z'
                )
              `
              yield* sql`UPDATE intents SET state = 'APPROVED', risk_decision_id = ${intentId}, state_version = 2, updated_at = '2026-08-28T14:00:00.100Z' WHERE intent_id = ${intentId}`
            }),
          )
          yield* sql`
            INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
              request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
              response_content_hash, occurred_at
            ) VALUES (
              ${mutEventId}, 'bayn.paper-mutation-event.v1', ${mutId}, ${intentId}, 1,
              'SUBMIT', 'SUBMIT_STARTED', ${'b'.repeat(64)}, 1000,
              NULL, NULL, NULL, NULL, '2026-08-28T14:00:00.000000Z'
            )
          `
          if (i % 10 === 0) {
            yield* sql`
              INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
                response_content_hash, occurred_at
              ) VALUES (
                ${`7${hex}${'0'.repeat(55)}`}, 'bayn.paper-mutation-event.v1', ${mutId}, ${intentId}, 2,
                'SUBMIT', 'SUBMIT_UNKNOWN', ${'b'.repeat(64)}, 1000,
                NULL, NULL, NULL, NULL, '2026-08-28T14:00:00.500000Z'
              )
            `
            yield* sql`
              INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
                response_content_hash, occurred_at
              ) VALUES (
                ${`8${hex}${'0'.repeat(55)}`}, 'bayn.paper-mutation-event.v1', ${mutId}, ${intentId}, 3,
                'SUBMIT', 'RECOVERY_FOUND', ${'b'.repeat(64)}, 1000,
                ${`order-${i}`}, ${`req-${i}`}, 200, ${'c'.repeat(64)}, ${occurredAt}
              )
            `
          } else {
            yield* sql`
              INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
                response_content_hash, occurred_at
              ) VALUES (
                ${`7${hex}${'0'.repeat(55)}`}, 'bayn.paper-mutation-event.v1', ${mutId}, ${intentId}, 2,
                'SUBMIT', 'SUBMIT_ACCEPTED', ${'b'.repeat(64)}, 1000,
                ${`order-${i}`}, ${`req-${i}`}, 200, ${'c'.repeat(64)}, ${occurredAt}
              )
            `
          }
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO broker_events (
                  event_id, schema_version, content_hash, event_kind, broker, account_id,
                  source_event_id, source_sequence, occurred_at, observed_at
                ) VALUES (
                  ${fillEventId}, 'bayn.paper-broker-event.v1', ${fillEventId}, 'FILL', 'ALPACA',
                  ${accountId}, ${`hist-fill-src-${i}`}, ${100 + i}, '2026-08-28T14:00:02.000Z', '2026-08-28T14:00:02.000Z'
                )
              `
              yield* sql`
                INSERT INTO fills (
                  event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
                  symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
                ) VALUES (
                  ${fillEventId}, ${accountId}, 'bayn.fill.v2', ${`hist-fill-${i}`}, ${`order-${i}`},
                  ${`hist-intent-${i}`}, ${intentId}, 'SPY', ${side}, 1000000000, 100000000, 100, '2026-08-28T14:00:02.000000000Z'
                )
              `
            }),
          )
          yield* sql`
            INSERT INTO accounting_transactions (
              transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol,
              side, quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros, realized_pnl_micros,
              quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
            ) VALUES (
              ${txId}, 'bayn.accounting-transaction.v2', ${fillEventId}, ${intentId}, ${accountId}, 'SPY',
              ${side}, 1000000000, 100000000, 100000000, 100, ${100000000 - pnl}, ${pnl},
              ${side === 'BUY' ? 1000000000 : -1000000000}, ${side === 'BUY' ? 100000000 : -(100000000 - pnl)},
              ${side === 'BUY' ? -100000100 : 99999900}, ${'d'.repeat(64)}, ${txId}, '2026-08-28T14:00:02.000Z'
            )
          `
          yield* sql`
            INSERT INTO accounting_receipts (
              receipt_id, schema_version, broker_event_id, intent_id, tigerbeetle_cluster_id,
              tigerbeetle_ledger, account_ids, transfer_ids, debit_micros, credit_micros, content_hash, recorded_at
            ) VALUES (
              ${receiptId}, 'bayn.paper-accounting-receipt.v1', ${fillEventId}, ${intentId}, 1,
              1, ARRAY[1, 2]::numeric[], ARRAY[${i}]::numeric[], 100000000, 100000000, ${receiptId}, '2026-08-28T14:00:03.000Z'
            )
          `
        }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL session_replication_role = replica`
            yield* sql`UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'FILLED', risk_decision_id = intent_id, state_version = 5, updated_at = '2026-08-28T14:00:04.000Z' WHERE account_id = ${accountId}`
            yield* sql`SET LOCAL session_replication_role = origin`
          }),
        )
        yield* sql`ANALYZE intents, mutation_events, fills, accounting_transactions, accounting_receipts, reconciliation_account_revisions`

        // Seed a past posted broker fee and a near-future posted broker fee (400ms ahead of DB clock).
        const [{ future_at: futureFeeAt }] = yield* sql<{ future_at: Date }>`
          SELECT clock_timestamp() + interval '400 milliseconds' AS future_at
        `
        for (const fee of [
          { id: 'obs-fee-past', net: '-500', at: reconciledAt },
          { id: 'obs-fee-future', net: '-700', at: futureFeeAt.toISOString() },
        ]) {
          const data = { accountId, activityId: fee.id, date: sessionDate, netAmountMicros: fee.net }
          yield* sql`
            INSERT INTO broker_fee_accounting (
              account_id, activity_id, fee_date, net_amount_micros, data, read_evidence,
              content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at
            ) VALUES (
              ${accountId}, ${fee.id}, ${sessionDate}, ${fee.net}, ${sql.json(data)},
              ${sql.json({ requestId: fee.id, status: 200, contentHash: stateHash, observedAt: fee.at })},
              ${stateHash}, ${stateHash}, 1, 1, ${fee.at}, ${fee.at}
            )
          `
        }

        const readCapturing = (explicitAccountId?: string) =>
          Effect.gen(function* () {
            const lookups: Statement<unknown>[] = []
            const projection = yield* observer.read(qualificationRunId, explicitAccountId).pipe(
              Effect.provideService(CurrentTransformer, (statement) =>
                Effect.sync(() => {
                  lookups.push(statement)
                  return statement
                }),
              ),
            )
            expect(lookups).toHaveLength(1)
            return { projection, lookup: lookups[0]! }
          })

        const explainPlan = (lookup: Statement<unknown>) =>
          Effect.gen(function* () {
            const [query, parameters] = lookup.compile()
            const explanation = yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
            const plans = yield* Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Unknown })) })),
            )(explanation)
            return plans[0]?.['QUERY PLAN'][0]?.Plan as Readonly<Record<string, unknown>>
          })

        const collectRelationLoops = (root: unknown, relation: string): number[] => {
          const loops: number[] = []
          const walk = (node: unknown): void => {
            if (node === null || typeof node !== 'object') return
            const rec = node as Readonly<Record<string, unknown>>
            if (rec['Relation Name'] === relation) {
              loops.push(Number(rec['Actual Loops'] ?? 0))
            }
            if (Array.isArray(rec['Plans'])) rec['Plans'].forEach(walk)
          }
          walk(root)
          return loops
        }

        const findSubplan = (root: unknown, subplanName: string): unknown => {
          if (root === null || typeof root !== 'object') return undefined
          const rec = root as Readonly<Record<string, unknown>>
          if (rec['Subplan Name'] === subplanName) return rec
          if (Array.isArray(rec['Plans'])) {
            for (const child of rec['Plans']) {
              const found = findSubplan(child, subplanName)
              if (found !== undefined) return found
            }
          }
          return undefined
        }

        // Total seeded mutation_events: 2 per non-10th intent + 3 per 10th intent = 60*2 + 6 = 126.
        const initialMutationEventCount = historyCount * 2 + historyCount / 10
        // 1. Cold read populates the LRU cache.
        const cold = yield* readCapturing(accountId)
        expect(cold.projection.economics?.accounting).toEqual({
          scope: 'ACCOUNT_HISTORY',
          fillCount: historyCount,
          transactionCount: historyCount,
          receiptCount: historyCount,
          realizedCloseCount: historyCount / 2,
          unaccountedFillCount: 0,
          unreceiptedTransactionCount: 0,
          grossRealizedPnlMicros: String((historyCount / 2) * 5000),
          executionFeesMicros: String(historyCount * 100 + 500),
          netRealizedPnlAfterExecutionFeesMicros: String((historyCount / 2) * 5000 - (historyCount * 100 + 500)),
        })
        expect(cold.projection.mutations).toMatchObject({
          eventCount: initialMutationEventCount,
          recoveryFoundCount: historyCount / 10,
        })
        // Microsecond precision: .123100Z is NOT > .123456Z.
        expect(cold.projection.reconciliation?.coversLatestMutation).toBe(false)

        // 2. Warm steady-state read executes in 1 query, hits cache, returns exact parity (including microseconds),
        //    and skips scanning accounting_transactions, accounting_receipts, fills (history), and mutation_events (history).
        const warm = yield* readCapturing(accountId)
        expect(warm.projection).toEqual(cold.projection)
        expect(warm.projection.reconciliation?.coversLatestMutation).toBe(false)

        const coldPlan = yield* explainPlan(cold.lookup)
        const warmPlan = yield* explainPlan(warm.lookup)
        expect(collectRelationLoops(warmPlan, 'accounting_transactions').every((l) => l === 0)).toBe(true)
        expect(collectRelationLoops(warmPlan, 'accounting_receipts').every((l) => l === 0)).toBe(true)
        const warmFillSummary = findSubplan(warmPlan, 'CTE fill_summary')
        expect(warmFillSummary).toBeDefined()
        expect(collectRelationLoops(warmFillSummary, 'fills').every((l) => l === 0)).toBe(true)
        const warmMutationSummary = findSubplan(warmPlan, 'CTE account_mutation_summary')
        expect(warmMutationSummary).toBeDefined()
        expect(collectRelationLoops(warmMutationSummary, 'mutation_events').every((l) => l === 0)).toBe(true)
        expect(collectRelationLoops(warmMutationSummary, 'intents').every((l) => l === 0)).toBe(true)
        // Warm plan skips the full-history scans so it touches strictly fewer shared blocks than cold.
        const coldBlocks = Number(coldPlan['Shared Hit Blocks'] ?? 0) + Number(coldPlan['Shared Read Blocks'] ?? 0)
        const warmBlocks = Number(warmPlan['Shared Hit Blocks'] ?? 0) + Number(warmPlan['Shared Read Blocks'] ?? 0)
        expect(warmBlocks).toBeLessThan(coldBlocks)

        // 3. Caller omitting accountId still reuses the cached history via the runId -> accountId hint.
        const warmOmitted = yield* readCapturing(undefined)
        expect(warmOmitted.projection).toEqual(cold.projection)
        const omittedPlan = yield* explainPlan(warmOmitted.lookup)
        expect(collectRelationLoops(omittedPlan, 'accounting_transactions').every((l) => l === 0)).toBe(true)
        expect(collectRelationLoops(omittedPlan, 'accounting_receipts').every((l) => l === 0)).toBe(true)

        // 4. Future-dated broker fee crossing CURRENT_TIMESTAMP is immediately reflected even on a history cache hit!
        const waitMs = Math.max(50, futureFeeAt.getTime() - Date.now() + 100)
        yield* Effect.sleep(`${waitMs} millis`)
        const afterFutureFee = yield* readCapturing(accountId)
        expect(afterFutureFee.projection.economics?.accounting).toMatchObject({
          executionFeesMicros: String(historyCount * 100 + 500 + 700),
          netRealizedPnlAfterExecutionFeesMicros: String((historyCount / 2) * 5000 - (historyCount * 100 + 500 + 700)),
        })
        const afterFeePlan = yield* explainPlan(afterFutureFee.lookup)
        expect(collectRelationLoops(afterFeePlan, 'accounting_transactions').every((l) => l === 0)).toBe(true)

        // 5. Mutations across EVERY ONE of the 5 tracked tables immediately invalidate the cache:
        // (a) intents (INSERT + UPDATE)
        const extraIntentId = `a${'0'.repeat(63)}`
        yield* sql`
          INSERT INTO intents (
            intent_id, schema_version, authority_generation_hash, risk_decision_id, strategy_name, cycle_id,
            decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, state, terminal_outcome, state_version, created_at, updated_at
          ) VALUES (
            ${extraIntentId}, 'bayn.execution-intent.v5', ${authorityGenerationHash}, NULL, 'intraday-momentum', ${candidate.identity.cycleId},
            ${extraIntentId}, ${'8'.repeat(64)}, ${accountId}, 'hist-extra-intent', 'SPY', 'SELL',
            'LIMIT', 'DAY', 1000000000, 100000000, 100000000, 'PLANNED', NULL, 1,
            '2026-08-28T14:35:00.000Z', '2026-08-28T14:35:00.000Z'
          )
        `
        const afterIntent = yield* readCapturing(accountId)
        expect(afterIntent.projection.execution?.plannedIntentCount).toBe(1)
        const afterIntentPlan = yield* explainPlan(afterIntent.lookup)
        expect(collectRelationLoops(afterIntentPlan, 'accounting_transactions').some((l) => l > 0)).toBe(true)

        // Update intent to APPROVED via real risk_decision (invalidating cache via UPDATE trigger) and then TERMINAL.
        const extraRiskDecisionId = `a${'1'.repeat(63)}`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO risk_decisions (
                decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
              ) VALUES (
                ${extraRiskDecisionId}, 'bayn.paper-risk-decision.v1', ${extraRiskDecisionId}, ${extraIntentId},
                ${'8'.repeat(64)}, 'APPROVED', ARRAY[]::text[], '2026-08-28T14:35:00.000Z', '2999-01-01T00:00:00.000Z'
              )
            `
            yield* sql`UPDATE intents SET state = 'APPROVED', risk_decision_id = ${extraRiskDecisionId}, state_version = 2, updated_at = '2026-08-28T14:35:01.000Z' WHERE intent_id = ${extraIntentId}`
          }),
        )
        const afterIntentUpdate = yield* readCapturing(accountId)
        expect(afterIntentUpdate.projection.mutations.approvedIntentCount).toBe(1)
        const afterIntentUpdatePlan = yield* explainPlan(afterIntentUpdate.lookup)
        expect(collectRelationLoops(afterIntentUpdatePlan, 'accounting_transactions').some((l) => l > 0)).toBe(true)
        yield* sql`UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'CANCELED', state_version = 3, updated_at = '2026-08-28T14:35:04.000Z' WHERE intent_id = ${extraIntentId}`
        const afterIntentTerminal = yield* readCapturing(accountId)
        expect(afterIntentTerminal.projection.mutations.approvedIntentCount).toBe(0)

        // (b) mutation_events (INSERT)
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${`b${'1'.repeat(63)}`}, 'bayn.paper-mutation-event.v1', ${`b${'2'.repeat(63)}`}, ${extraIntentId}, 1,
            'SUBMIT', 'SUBMIT_STARTED', ${'b'.repeat(64)}, 1000,
            NULL, NULL, NULL, NULL, '2026-08-28T14:35:58.000Z'
          )
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${`b${'3'.repeat(63)}`}, 'bayn.paper-mutation-event.v1', ${`b${'2'.repeat(63)}`}, ${extraIntentId}, 2,
            'SUBMIT', 'SUBMIT_UNKNOWN', ${'b'.repeat(64)}, 1000,
            NULL, NULL, NULL, NULL, '2026-08-28T14:35:59.000Z'
          )
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${`b${'4'.repeat(63)}`}, 'bayn.paper-mutation-event.v1', ${`b${'2'.repeat(63)}`}, ${extraIntentId}, 3,
            'SUBMIT', 'RECOVERY_FOUND', ${'b'.repeat(64)}, 1000,
            'order-extra', 'req-extra', 200, ${'c'.repeat(64)}, '2026-08-28T14:36:00.000Z'
          )
        `
        const afterMutation = yield* readCapturing(accountId)
        expect(afterMutation.projection.mutations).toMatchObject({
          eventCount: initialMutationEventCount + 3,
          recoveryFoundCount: historyCount / 10 + 1,
          latestOccurredAt: '2026-08-28T14:36:00.000Z',
        })

        // (c) fills (INSERT)
        const extraFillEventId = `c${'0'.repeat(63)}`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO broker_events (
                event_id, schema_version, content_hash, event_kind, broker, account_id,
                source_event_id, source_sequence, occurred_at, observed_at
              ) VALUES (
                ${extraFillEventId}, 'bayn.paper-broker-event.v1', ${extraFillEventId}, 'FILL', 'ALPACA',
                ${accountId}, 'hist-extra-fill-src', 9999, '2026-08-28T14:36:02.000Z', '2026-08-28T14:36:02.000Z'
              )
            `
            yield* sql`
              INSERT INTO fills (
                event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
                symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
              ) VALUES (
                ${extraFillEventId}, ${accountId}, 'bayn.fill.v2', 'hist-extra-fill', 'order-extra',
                'hist-extra-intent', ${extraIntentId}, 'SPY', 'SELL', 1000000000, 100000000, 250, '2026-08-28T14:36:02.000000000Z'
              )
            `
          }),
        )
        const afterFill = yield* readCapturing(accountId)
        expect(afterFill.projection.economics?.accounting).toMatchObject({
          fillCount: historyCount + 1,
          unaccountedFillCount: 1,
        })

        // (d) accounting_transactions (INSERT)
        const extraTxId = `d${'0'.repeat(63)}`
        yield* sql`
          INSERT INTO accounting_transactions (
            transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol,
            side, quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros, realized_pnl_micros,
            quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
          ) VALUES (
            ${extraTxId}, 'bayn.accounting-transaction.v2', ${extraFillEventId}, ${extraIntentId}, ${accountId}, 'SPY',
            'SELL', 1000000000, 100000000, 100000000, 250, 99990000, 10000,
            -1000000000, -99990000, 99999750, ${'d'.repeat(64)}, ${extraTxId}, '2026-08-28T14:36:02.000Z'
          )
        `
        const afterTx = yield* readCapturing(accountId)
        expect(afterTx.projection.economics?.accounting).toMatchObject({
          fillCount: historyCount + 1,
          transactionCount: historyCount + 1,
          receiptCount: historyCount,
          realizedCloseCount: historyCount / 2 + 1,
          unaccountedFillCount: 0,
          unreceiptedTransactionCount: 1,
          grossRealizedPnlMicros: String((historyCount / 2) * 5000 + 10000),
          executionFeesMicros: String(historyCount * 100 + 250 + 500 + 700),
        })

        // (e) accounting_receipts (INSERT)
        const extraReceiptId = `e${'0'.repeat(63)}`
        yield* sql`
          INSERT INTO accounting_receipts (
            receipt_id, schema_version, broker_event_id, intent_id, tigerbeetle_cluster_id,
            tigerbeetle_ledger, account_ids, transfer_ids, debit_micros, credit_micros, content_hash, recorded_at
          ) VALUES (
            ${extraReceiptId}, 'bayn.paper-accounting-receipt.v1', ${extraFillEventId}, ${extraIntentId}, 1,
            1, ARRAY[1, 2]::numeric[], ARRAY[9999]::numeric[], 100000000, 100000000, ${extraReceiptId}, '2026-08-28T14:36:03.000Z'
          )
        `
        const afterReceipt = yield* readCapturing(accountId)
        expect(afterReceipt.projection.economics?.accounting).toMatchObject({
          receiptCount: historyCount + 1,
          unreceiptedTransactionCount: 0,
        })

        // 6. pg_temp shadow tables and disabled revision triggers bypass the cache without corrupting retained public cache.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE fills ON COMMIT DROP AS TABLE public.fills`
            yield* sql`DELETE FROM pg_temp.fills`
            const shadowed = yield* readCapturing(accountId)
            expect(shadowed.projection.economics?.accounting.fillCount).toBe(0)
          }),
        )
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`ALTER TABLE public.fills DISABLE TRIGGER reconciliation_rev_insert`
            const triggerDisabled = yield* readCapturing(accountId)
            expect(triggerDisabled.projection.economics?.accounting.fillCount).toBe(historyCount + 1)
            const disabledPlan = yield* explainPlan(triggerDisabled.lookup)
            expect(collectRelationLoops(disabledPlan, 'accounting_transactions').some((l) => l > 0)).toBe(true)
            yield* sql`ALTER TABLE public.fills ENABLE TRIGGER reconciliation_rev_insert`
          }),
        )
        const afterTempDrop = yield* readCapturing(accountId)
        expect(afterTempDrop.projection.economics?.accounting.fillCount).toBe(historyCount + 1)
      }),
    )
  }, 30_000)

  test('rewrites broker_cash_fee_deltas and broker_inventory_debits with LEFT JOINs matching correlated semantics without SubPlan loops', async () => {
    const candidate = draft()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CycleStore
        yield* seedSafetyState
        yield* store.acquire(candidate, acquiredAt)
        yield* store.activate(candidate.identity.cycleId, activatedAt)

        const otherAccount = 'other-fee-view-account'
        const accEventByAcct: Record<string, string> = {
          [accountId]: `a${'a'.repeat(63)}`,
          [otherAccount]: `b${'b'.repeat(63)}`,
        }
        const posSnapByAcct: Record<string, string> = {
          [accountId]: `c${'c'.repeat(63)}`,
          [otherAccount]: `d${'d'.repeat(63)}`,
        }
        // Seed parent account/position snapshots under normal origin triggers first.
        for (const acct of [accountId, otherAccount]) {
          const accEventId = accEventByAcct[acct]!
          const posSnapId = posSnapByAcct[acct]!
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO broker_events (
                  event_id, schema_version, content_hash, event_kind, broker, account_id,
                  source_event_id, source_sequence, occurred_at, observed_at
                ) VALUES (
                  ${accEventId}, 'bayn.paper-broker-event.v1', ${accEventId}, 'ACCOUNT', 'ALPACA',
                  ${acct}, ${`fee-view-acct-${acct}`}, 1, ${reconciledAt}, ${reconciledAt}
                )
              `
              yield* sql`
                INSERT INTO account_snapshots (
                  event_id, account_id, schema_version, status, currency,
                  cash_micros, equity_micros, buying_power_micros
                ) VALUES (
                  ${accEventId}, ${acct}, 'bayn.paper-account-snapshot.v2', 'ACTIVE', 'USD',
                  1000000, 1000000, 1000000
                )
              `
              yield* sql`
                INSERT INTO position_snapshots (
                  snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash
                ) VALUES (
                  ${posSnapId}, 'bayn.paper-position-snapshot.v1', ${acct}, ${posSnapId}, ${reconciledAt}, 0, ${posSnapId}
                )
              `
            }),
          )
        }
        // Bypass domain guard triggers only to seed synthetic matched/unmatched/partial/correction rows cleanly across all branches.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL session_replication_role = replica`
            // Seed 40 cash fee activities + 40 coin debit activities + accruals + partial/multi matches + corrections.
            for (let i = 1; i <= 40; i++) {
              const cashActivityId = `cash-act-${i}`
              const coinActivityId = `coin-act-${i}`
              const acct = i <= 35 ? accountId : otherAccount
              const accEventId = accEventByAcct[acct]!
              const posSnapId = posSnapByAcct[acct]!
              const postedAt = i % 5 === 0 ? null : reconciledAt
              yield* sql`
                INSERT INTO broker_fee_accounting (
                  account_id, activity_id, fee_date, net_amount_micros, coin_cost_basis_micros,
                  data, read_evidence, content_hash, ledger_plan_hash,
                  tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at
                ) VALUES (
                  ${acct}, ${cashActivityId}, ${sessionDate}, ${-1000 * i}, NULL,
                  ${sql.json({ accountId: acct, activityId: cashActivityId, date: sessionDate, netAmountMicros: String(-1000 * i), cryptoCashFee: true })},
                  ${sql.json({ requestId: cashActivityId, status: 200, contentHash: stateHash, observedAt: reconciledAt })},
                  ${stateHash}, ${stateHash}, 1, 1, ${reconciledAt}, ${postedAt}
                )
              `
              yield* sql`
                INSERT INTO broker_fee_accounting (
                  account_id, activity_id, fee_date, net_amount_micros, coin_cost_basis_micros,
                  data, read_evidence, content_hash, ledger_plan_hash,
                  tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at
                ) VALUES (
                  ${acct}, ${coinActivityId}, ${sessionDate}, 0, ${500 * i},
                  ${sql.json({ accountId: acct, activityId: coinActivityId, date: sessionDate, netAmountMicros: '0', coinDebit: { symbol: 'BTC/USD', quantityAtoms: String(10000 * i) } })},
                  ${sql.json({ requestId: coinActivityId, status: 200, contentHash: stateHash, observedAt: reconciledAt })},
                  ${stateHash}, ${stateHash}, 1, 1, ${reconciledAt}, ${postedAt}
                )
              `
              // Create 2 accruals per activity for i <= 15 (multi-match + partial match); leave i > 15 unmatched.
              if (i <= 15) {
                for (const part of [1, 2]) {
                  const cashAccrualId = `${i.toString(16).padStart(4, '0')}${part}a${'0'.repeat(58)}`
                  const coinAccrualId = `${i.toString(16).padStart(4, '0')}${part}b${'0'.repeat(58)}`
                  yield* sql`
                    INSERT INTO broker_fee_accruals (
                      accrual_id, account_id, kind, symbol, cycle_id, fee_date,
                      account_event_id, observed_at, cash_debit_micros, expense_micros,
                      data, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, posted_at
                    ) VALUES (
                      ${cashAccrualId}, ${acct}, 'CASH', 'USD', ${candidate.identity.cycleId}, ${sessionDate},
                      ${accEventId}, ${reconciledAt}, ${200 * i}, ${200 * i},
                      ${sql.json({ schemaVersion: 'bayn.broker-fee-accrual.v2', accountId: acct, kind: 'CASH', symbol: 'USD', cycleId: candidate.identity.cycleId, date: sessionDate, observedAt: reconciledAt, accountEventId: accEventId, openingAccountEventId: accEventId, openingCashReportingQuantumMicros: '1', cashReportingQuantumMicros: '1', projectedCashMicros: '1000000', observedCashMicros: String(1000000 - 200 * i) })},
                      ${stateHash}, ${stateHash}, 1, 1, ${postedAt}
                    )
                  `
                  yield* sql`
                    INSERT INTO broker_fee_accrual_matches (
                      accrual_id, account_id, activity_id, activity_cash_micros, accrual_cash_micros
                    ) VALUES (${cashAccrualId}, ${acct}, ${cashActivityId}, ${190 * i}, ${200 * i})
                  `
                  yield* sql`
                    INSERT INTO broker_fee_accruals (
                      accrual_id, account_id, kind, symbol, cycle_id, fee_date,
                      position_snapshot_id, observed_at, coin_quantity_atoms, expense_micros,
                      data, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, posted_at
                    ) VALUES (
                      ${coinAccrualId}, ${acct}, 'COIN', 'BTC/USD', ${candidate.identity.cycleId}, ${sessionDate},
                      ${posSnapId}, ${reconciledAt}, ${2500 * i}, ${100 * i},
                      ${sql.json({ schemaVersion: 'bayn.broker-fee-accrual.v1', accountId: acct, kind: 'COIN', symbol: 'BTC/USD', cycleId: candidate.identity.cycleId, date: sessionDate, observedAt: reconciledAt, positionSnapshotId: posSnapId, projectedQuantityAtoms: '1000000', observedQuantityAtoms: String(1000000 - 2500 * i), projectedCostMicros: '1000000', observedCostMicros: String(1000000 - 100 * i) })},
                      ${stateHash}, ${stateHash}, 1, 1, ${postedAt}
                    )
                  `
                  yield* sql`
                    INSERT INTO broker_fee_accrual_matches (
                      accrual_id, account_id, activity_id, coin_quantity_atoms
                    ) VALUES (${coinAccrualId}, ${acct}, ${coinActivityId}, ${2500 * i})
                  `
                  if (i === 1 && part === 1) {
                    const correctionId = `f${'1'.repeat(63)}`
                    yield* sql`
                      INSERT INTO broker_fee_match_corrections (
                        correction_id, account_id, activity_id, accrual_id, cash_debit_micros,
                        data, content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, posted_at
                      ) VALUES (
                        ${correctionId}, ${acct}, ${cashActivityId}, ${cashAccrualId}, 200,
                        ${sql.json({ schemaVersion: 'bayn.fee-match-correction.v1', accountId: acct, activityId: cashActivityId, accrualId: cashAccrualId, accrualCashMicros: '200', readEvidence: { status: '200', observedAt: reconciledAt } })},
                        ${stateHash}, ${stateHash}, 1, 1, ${reconciledAt}
                      )
                    `
                  }
                }
              }
            }
            yield* sql`SET LOCAL session_replication_role = origin`
          }),
        )
        yield* sql`ANALYZE broker_fee_accounting, broker_fee_accruals, broker_fee_accrual_matches, broker_fee_match_corrections`

        // 1. Exact multiset parity for broker_inventory_debits against original correlated subquery definition.
        const viewInventory = yield* sql`
          SELECT account_id, symbol, quantity_atoms::text, cost_basis_micros::text, effective_at, posted
          FROM broker_inventory_debits
          ORDER BY account_id, symbol, quantity_atoms, cost_basis_micros NULLS LAST, effective_at, posted
        `
        const referenceInventory = yield* sql`
          SELECT account_id, symbol, quantity_atoms::text, cost_basis_micros::text, effective_at, posted
          FROM (
            SELECT
              f.account_id,
              f.data->'coinDebit'->>'symbol' AS symbol,
              (f.data->'coinDebit'->>'quantityAtoms')::numeric - COALESCE((
                SELECT sum(m.coin_quantity_atoms)
                FROM broker_fee_accrual_matches m
                WHERE m.account_id = f.account_id AND m.activity_id = f.activity_id
              ), 0) AS quantity_atoms,
              f.coin_cost_basis_micros AS cost_basis_micros,
              f.first_observed_at AS effective_at,
              f.posted_at IS NOT NULL AS posted
            FROM broker_fee_accounting f
            WHERE f.data ? 'coinDebit'
            UNION ALL
            SELECT account_id, symbol, coin_quantity_atoms, expense_micros, observed_at, posted_at IS NOT NULL
            FROM broker_fee_accruals
            WHERE kind = 'COIN'
          ) AS ref
          ORDER BY account_id, symbol, quantity_atoms, cost_basis_micros NULLS LAST, effective_at, posted
        `
        expect(viewInventory).toEqual(referenceInventory)
        expect(viewInventory.length).toBe(40 + 30)

        // 2. Exact multiset parity for broker_cash_fee_deltas against original correlated subquery definition.
        const viewCash = yield* sql`
          SELECT account_id, cash_delta_micros::text, effective_at, posted_at
          FROM broker_cash_fee_deltas
          ORDER BY account_id, cash_delta_micros, effective_at, posted_at NULLS LAST
        `
        const referenceCash = yield* sql`
          SELECT account_id, cash_delta_micros::text, effective_at, posted_at
          FROM (
            SELECT
              f.account_id,
              f.net_amount_micros + COALESCE((
                SELECT sum(m.accrual_cash_micros)
                FROM broker_fee_accrual_matches m
                WHERE m.account_id = f.account_id AND m.activity_id = f.activity_id
              ), 0) AS cash_delta_micros,
              f.first_observed_at AS effective_at,
              f.posted_at
            FROM broker_fee_accounting f
            UNION ALL
            SELECT account_id, -cash_debit_micros, observed_at, posted_at
            FROM broker_fee_accruals
            WHERE kind = 'CASH'
            UNION ALL
            SELECT account_id, -cash_debit_micros, (data->'readEvidence'->>'observedAt')::timestamptz, posted_at
            FROM broker_fee_match_corrections
          ) AS ref
          ORDER BY account_id, cash_delta_micros, effective_at, posted_at NULLS LAST
        `
        expect(viewCash).toEqual(referenceCash)
        expect(viewCash.length).toBe(80 + 30 + 1)

        // 3. EXPLAIN (ANALYZE, BUFFERS) proves zero correlated SubPlan loops on both views.
        const hasSubPlan = (node: unknown): boolean => {
          if (node === null || typeof node !== 'object') return false
          const rec = node as Readonly<Record<string, unknown>>
          if (rec['Parent Relationship'] === 'SubPlan') return true
          if (typeof rec['Subplan Name'] === 'string' && rec['Subplan Name'].startsWith('SubPlan')) return true
          return Array.isArray(rec['Plans']) && rec['Plans'].some(hasSubPlan)
        }
        const [invExplain] = yield* sql<{ 'QUERY PLAN': ReadonlyArray<{ Plan: unknown }> }>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT * FROM broker_inventory_debits WHERE account_id = ${accountId}
        `
        const [cashExplain] = yield* sql<{ 'QUERY PLAN': ReadonlyArray<{ Plan: unknown }> }>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT * FROM broker_cash_fee_deltas WHERE account_id = ${accountId}
        `
        expect(hasSubPlan(invExplain?.['QUERY PLAN']?.[0]?.Plan)).toBe(false)
        expect(hasSubPlan(cashExplain?.['QUERY PLAN']?.[0]?.Plan)).toBe(false)
      }),
    )
  }, 30_000)
})
