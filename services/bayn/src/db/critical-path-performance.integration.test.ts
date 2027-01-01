import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Redacted, Schema } from 'effect'

import { BrokerStreamReconciliationReason } from '../broker/trade-update-projection'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { resetPublicSchema } from '../testing/postgres-schema.test-support'
import { makeNotificationProjectionStore } from './broker-observations/notification-projection-store'
import { PostgresClientLive } from './postgres-client'
import { runStartupMigrations } from './postgres-migrations'
import { readIntentsFingerprint } from './reconciliation/fingerprints'
import { sessionDrawdownQuery } from './risk-valuation-query'

const postgresTest = baynTestPostgresUrl === undefined ? test.skip : test

const fixtureUrl = () => {
  if (baynTestPostgresUrl === undefined) throw new Error('Missing isolated PostgreSQL fixture')
  const url = new URL(baynTestPostgresUrl)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
    throw new Error('Critical-path PostgreSQL tests require an isolated local _test database')
  return Redacted.make(url.toString())
}

const ExplainSchema = Schema.Tuple([
  Schema.Struct({
    'QUERY PLAN': Schema.Tuple([
      Schema.Struct({
        Plan: Schema.Struct({
          'Shared Hit Blocks': Schema.Int,
          'Shared Read Blocks': Schema.Int,
        }),
      }),
    ]),
  }),
])

const decodeExplain = Schema.decodeUnknownEffect(ExplainSchema)

postgresTest('migration 0287 accelerates session drawdowns, intent fingerprints, and projection guards', async () => {
  const url = fixtureUrl()
  const config = { postgres: { url, tls: false, caPath: '/unused' } }

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      yield* resetPublicSchema(sql)
      yield* runStartupMigrations(config)

      // 1. valuation_session_drawdowns maintains O(1) running session drawdown and falls back on backdated/out-of-order marks.
      const accountId = 'acc-wave13-perf'
      const baseMs = Date.parse('2026-12-31T14:30:00.000Z')
      yield* sql`INSERT INTO valuations (valuation_id, schema_version, account_id, source_hash, cash_micros, long_market_value_micros, short_market_value_micros, equity_micros, as_of)
        SELECT
          encode(sha256(('v-' || lpad(i::text, 4, '0'))::bytea), 'hex'),
          'bayn.paper-valuation.v1',
          ${accountId},
          encode(sha256(('src-' || i::text)::bytea), 'hex'),
          eq,
          0,
          0,
          eq,
          to_timestamp(${baseMs / 1000}::double precision + i)
        FROM (
          SELECT
            i,
            CASE
              WHEN i = 100 THEN 120000000000::numeric
              WHEN i = 200 THEN 114000000000::numeric
              WHEN i = 300 THEN 125000000000::numeric
              ELSE 118000000000::numeric
            END AS eq
          FROM generate_series(1, 350) AS s(i)
        ) AS marks`
      yield* sql`ANALYZE valuations`
      yield* sql`ANALYZE valuation_session_drawdowns`

      const tipAt = new Date(baseMs + 350 * 1000).toISOString()
      const tipQuery = sessionDrawdownQuery(sql, accountId, tipAt)
      const [tipPlan] = yield* sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${tipQuery}`.pipe(
        Effect.flatMap(decodeExplain),
      )
      const tipBlocks =
        tipPlan['QUERY PLAN'][0].Plan['Shared Hit Blocks'] + tipPlan['QUERY PLAN'][0].Plan['Shared Read Blocks']
      // O(1) summary lookup must stay well under scanning all 350 valuations.
      expect(tipBlocks).toBeLessThan(12)
      expect(yield* tipQuery).toEqual([
        { session_drawdown: { highWaterEquityMicros: '125000000000', maxDrawdownBpsFloor: 560 } },
      ])

      // Backdated observation before the peak at i=100 falls back to exact window computation.
      const beforePeakAt = new Date(baseMs + 50 * 1000).toISOString()
      expect(yield* sessionDrawdownQuery(sql, accountId, beforePeakAt)).toEqual([
        { session_drawdown: { highWaterEquityMicros: '118000000000', maxDrawdownBpsFloor: 0 } },
      ])

      // Out-of-order insert marks summary out_of_order and still produces exact drawdown via fallback.
      const outOfOrderAt = new Date(baseMs + 150 * 1000).toISOString()
      yield* sql`INSERT INTO valuations (valuation_id, schema_version, account_id, source_hash, cash_micros, long_market_value_micros, short_market_value_micros, equity_micros, as_of)
        VALUES (encode(sha256('v-ooo'::bytea), 'hex'), 'bayn.paper-valuation.v1', ${accountId}, encode(sha256('src-ooo'::bytea), 'hex'), 108000000000, 0, 0, 108000000000, ${outOfOrderAt}::timestamptz)`
      const [summaryState] = yield* sql<{ readonly out_of_order: boolean }>`
        SELECT out_of_order FROM valuation_session_drawdowns
        WHERE account_id = ${accountId} AND trading_date = '2026-12-31'::date
      `
      expect(summaryState?.out_of_order).toBe(true)
      expect(yield* sessionDrawdownQuery(sql, accountId, tipAt)).toEqual([
        { session_drawdown: { highWaterEquityMicros: '125000000000', maxDrawdownBpsFloor: 1000 } },
      ])

      // Delayed insert into an unbackfilled historical session must mark out_of_order = true and use exact fallback.
      const histAccount = 'acc-wave13-hist'
      yield* sql`INSERT INTO valuations (valuation_id, schema_version, account_id, source_hash, cash_micros, long_market_value_micros, short_market_value_micros, equity_micros, as_of)
        VALUES
          (encode(sha256('h-1'::bytea), 'hex'), 'bayn.paper-valuation.v1', ${histAccount}, encode(sha256('h-1'::bytea), 'hex'), 100000000000, 0, 0, 100000000000, '2026-10-01T14:30:00Z'::timestamptz),
          (encode(sha256('h-2'::bytea), 'hex'), 'bayn.paper-valuation.v1', ${histAccount}, encode(sha256('h-2'::bytea), 'hex'), 95000000000, 0, 0, 95000000000, '2026-10-01T14:31:00Z'::timestamptz)`
      // Simulate pre-migration session outside backfill window by clearing its summary row before a later insert arrives.
      yield* sql`DELETE FROM valuation_session_drawdowns WHERE account_id = ${histAccount} AND trading_date = '2026-10-01'::date`
      yield* sql`INSERT INTO valuations (valuation_id, schema_version, account_id, source_hash, cash_micros, long_market_value_micros, short_market_value_micros, equity_micros, as_of)
        VALUES (encode(sha256('h-3'::bytea), 'hex'), 'bayn.paper-valuation.v1', ${histAccount}, encode(sha256('h-3'::bytea), 'hex'), 94000000000, 0, 0, 94000000000, '2026-10-01T14:32:00Z'::timestamptz)`
      const [histState] = yield* sql<{ readonly out_of_order: boolean }>`
        SELECT out_of_order FROM valuation_session_drawdowns
        WHERE account_id = ${histAccount} AND trading_date = '2026-10-01'::date
      `
      expect(histState?.out_of_order).toBe(true)
      expect(yield* sessionDrawdownQuery(sql, histAccount, '2026-10-01T14:32:00.000Z')).toEqual([
        { session_drawdown: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 600 } },
      ])

      // Verify insert_native_protection_cancel_command_metadata matches serialized JevPurpose.Manage ('MANAGE').
      const [fnDef] = yield* sql<{ readonly def: string }>`
        SELECT pg_get_functiondef('public.insert_native_protection_cancel_command_metadata(text,text,timestamp with time zone,text,jsonb)'::regprocedure) AS def
      `
      expect(fnDef?.def).toContain("jt.portfolio_purpose = 'MANAGE'")

      // 2. readIntentsFingerprint tracks both intents and jev_be30_commands via trigger-backed revisions.
      const fp0 = yield* readIntentsFingerprint(sql, accountId)
      const fp0Repeat = yield* readIntentsFingerprint(sql, accountId)
      expect(fp0Repeat).toBe(fp0)

      // 3. readProjectionGuards and recordProjection RETURNING preserve exact guard & idempotency semantics.
      const sourceRevision = 'c'.repeat(40)
      const boundaryEventId = '1'.repeat(64)
      const tradeEventId = '2'.repeat(64)
      const store = makeNotificationProjectionStore({
        sql,
        accountId,
        sourceRevision,
        maximumAgeMs: 60_000,
      })
      yield* sql`INSERT INTO broker_observations (
          account_id, source_revision, generation, available,
          poll_started_at, observed_at, completed_at, snapshot_hash, state_hash,
          notification_fence_at, financial_reconciliation_fence_at
        )
        VALUES (
          ${accountId}, ${sourceRevision}, 1, true,
          '2026-12-31T14:29:59Z'::timestamptz, '2026-12-31T14:30:00Z'::timestamptz, '2026-12-31T14:30:00Z'::timestamptz,
          ${'a'.repeat(64)}, ${'b'.repeat(64)},
          '2026-12-31T14:30:00Z'::timestamptz, '2026-12-31T14:30:00Z'::timestamptz
        )
        ON CONFLICT (account_id) DO NOTHING`
      yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification)
        VALUES
          (${accountId}, ${boundaryEventId}, ${sourceRevision}, '2026-12-31T14:29:00Z'::timestamptz, '2026-12-31T14:29:00Z'::timestamptz, 'SessionReady', 'sess-1', '{}'::jsonb),
          (${accountId}, ${tradeEventId}, ${sourceRevision}, '2026-12-31T14:31:00Z'::timestamptz, '2026-12-31T14:31:00Z'::timestamptz, 'TradeUpdate', 'sess-1', '{}'::jsonb)`

      const guards = yield* store.readProjectionGuards(tradeEventId, 'sess-1')
      expect(guards).toEqual({
        notificationCovered: false,
        sessionBoundaryCovered: true,
        hasSessionGap: false,
      })

      const firstRecorded = yield* store.recordProjection({
        _tag: 'CanonicallyCovered',
        eventId: tradeEventId,
        observedAt: '2026-12-31T14:31:01.000Z',
      })
      expect(firstRecorded).toEqual({
        _tag: 'CanonicallyCovered',
        eventId: tradeEventId,
        observedAt: '2026-12-31T14:31:01.000Z',
      })

      // Conflict keeps original persisted receipt via fallback read.
      const duplicateRecorded = yield* store.recordProjection({
        _tag: 'ReconcileRequired',
        eventId: tradeEventId,
        observedAt: '2026-12-31T14:31:05.000Z',
        reason: BrokerStreamReconciliationReason.UnresolvedGap,
      })
      expect(duplicateRecorded).toEqual(firstRecorded)
    }).pipe(
      Effect.scoped,
      Effect.provide(PostgresClientLive({ ...config, operationTimeoutMs: 30_000 })),
      Effect.provide(NodeServices.layer),
    ),
  )
})
