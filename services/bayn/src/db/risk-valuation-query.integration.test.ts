import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, ManagedRuntime, Redacted, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import riskValuationIndexes from '../../migrations/0117_risk_valuation_indexes'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { postedOpeningCashFees } from './fee-posting'
import { readFinalExecutionRiskContext } from './reconciliation/risk-context'
import { firstSessionEquityQuery, peakEquityQuery } from './risk-valuation-query'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const Plan = Schema.Struct({
  'Shared Hit Blocks': Schema.Number,
  'Shared Read Blocks': Schema.Number,
  'Local Hit Blocks': Schema.optionalKey(Schema.Number),
  'Local Read Blocks': Schema.optionalKey(Schema.Number),
})
const Explain = Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan })) }))

describePostgres('native risk valuation index coverage', () => {
  let runtime: ManagedRuntime.ManagedRuntime<PgClient.PgClient, unknown>
  beforeAll(() => {
    if (baynTestPostgresUrl === undefined) throw new Error('Missing disposable PostgreSQL endpoint')
    const url = new URL(baynTestPostgresUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Risk valuation tests require an isolated local _test database')
    runtime = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }))
  })
  afterAll(async () => runtime?.dispose())

  test('opening debit includes only the entire set of unaccrued prior-session cash fees acknowledged by the account cut', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE broker_fee_accounting(
       account_id text,activity_id text, fee_date date,net_amount_micros numeric,data jsonb,
       first_observed_at timestamptz,read_evidence jsonb,posted_at timestamptz,ledger_plan_hash text) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE broker_fee_posting_acknowledgements(
       account_id text,source_kind text,source_id text,ledger_plan_hash text,acknowledged_at timestamptz) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE broker_fee_accrual_matches(account_id text,activity_id text) ON COMMIT DROP`
            const read = (at = '2026-12-15T14:28:03Z') => postedOpeningCashFees(sql, 'paper', at)
            expect(yield* read()).toBeNull()
            yield* sql`INSERT INTO broker_fee_accounting
       SELECT id,k,'2026-12-14',amount,'{}',at,jsonb_build_object('observedAt',at),'2026-12-15T07:54:55Z',k
       FROM (VALUES
         ('paper','a',-1130000,'2026-12-15T07:54:51Z'::timestamptz),
         ('paper','b',-10000,'2026-12-15T07:54:51Z'),
         ('paper','prior',-20000,'2026-12-15T04:59:59Z'),
         ('paper','later',-20000,'2026-12-15T14:28:04Z'),
         ('other','a',-20000,'2026-12-15T07:54:51Z')
       ) x(id,k,amount,at)`
            yield* sql`INSERT INTO broker_fee_posting_acknowledgements VALUES
       ('paper','ACTIVITY','a','a','2026-12-15T07:54:56Z'),('paper','ACTIVITY','b','wrong','2026-12-15T07:54:57Z')`
            expect(yield* read()).toBeNull()
            yield* sql`UPDATE broker_fee_posting_acknowledgements SET ledger_plan_hash='b' WHERE source_id='b'`
            expect(yield* read('2026-12-15T07:54:56Z')).toBeNull()
            expect(yield* read()).toBe('1140000')
            expect(yield* read('2026-12-15T14:28:05Z')).toBeNull()
            yield* sql`UPDATE broker_fee_accounting SET fee_date='2026-12-15' WHERE activity_id='b'`
            expect(yield* read()).toBeNull()
            yield* sql`UPDATE broker_fee_accounting SET fee_date='2026-12-14',data='{"coinDebit":true}' WHERE activity_id='b'`
            expect(yield* read()).toBeNull()
            yield* sql`UPDATE broker_fee_accounting SET data='{}' WHERE activity_id='b'`
            yield* sql`INSERT INTO broker_fee_accrual_matches VALUES ('paper','a')`
            expect(yield* read()).toBeNull()
          }),
        )
      }),
    )
  })

  test('preserves account, cutoff, session boundaries and tie-breaking without scanning history', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE valuations (
              valuation_id text PRIMARY KEY, account_id text NOT NULL, as_of timestamptz NOT NULL,
              equity_micros numeric NOT NULL
            ) ON COMMIT DROP`
            yield* sql`INSERT INTO valuations
              SELECT md5(i::text), 'fixture-account',
                '2026-01-01T00:00Z'::timestamptz + i * interval '1 minute', 100
              FROM generate_series(1, 12000) AS series(i)`
            yield* sql`INSERT INTO valuations VALUES
              ('prior-day', 'fixture-account', '2026-10-16T03:59:59Z', 250),
              ('opening-b', 'fixture-account', '2026-10-16T04:00Z', 300),
              ('opening-a', 'fixture-account', '2026-10-16T04:00Z', 200),
              ('current', 'fixture-account', '2026-10-16T16:00Z', 700),
              ('future', 'fixture-account', '2026-10-16T16:00:00.001Z', 9000),
              ('foreign', 'other-account', '2026-10-16T04:00Z', 99000)`
            yield* sql`ANALYZE valuations`
            const observedAt = '2026-10-16T16:00:00.000Z'
            const explain = (query: ReturnType<typeof peakEquityQuery>) =>
              sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Explain)),
                Effect.map((rows) => {
                  const plan = rows[0]?.['QUERY PLAN'][0]?.Plan
                  if (plan === undefined) throw new Error('Missing executed PostgreSQL plan')
                  return (
                    plan['Shared Hit Blocks'] +
                    plan['Shared Read Blocks'] +
                    (plan['Local Hit Blocks'] ?? 0) +
                    (plan['Local Read Blocks'] ?? 0)
                  )
                }),
              )
            const opening = firstSessionEquityQuery(sql, 'fixture-account', observedAt)
            const peak = peakEquityQuery(sql, 'fixture-account', observedAt)
            for (const query of [opening, peak]) expect(yield* explain(query)).toBeGreaterThan(64)
            yield* riskValuationIndexes.pipe(Effect.provideService(SqlClient.SqlClient, sql))
            yield* sql`ANALYZE valuations`
            for (const query of [opening, peak]) expect(yield* explain(query)).toBeLessThan(32)
            expect(yield* opening).toEqual([{ equity_micros: '200' }])
            yield* sql`CREATE TEMP TABLE accounting_transactions (
              account_id text NOT NULL, occurred_at timestamptz NOT NULL, notional_micros numeric NOT NULL
            ) ON COMMIT DROP`
            yield* sql`INSERT INTO accounting_transactions VALUES
              ('fixture-account','2026-10-16T03:59:59Z',10),
              ('fixture-account','2026-10-16T04:00Z',20),
              ('fixture-account','2026-10-16T16:00Z',30),
              ('fixture-account','2026-10-16T16:00:00.001Z',40),
              ('other-account','2026-10-16T04:00Z',50)`
            expect(yield* readFinalExecutionRiskContext(sql, 'fixture-account', observedAt)).toEqual({
              dayStartEquityMicros: '200',
              peakEquityMicros: '700',
              dailyTradedNotionalMicros: '50',
            })
            const replayOpening = {
              peakEquityMicros: '800',
              firstSession: { date: '2026-10-16', dayStartEquityMicros: '240' },
            }
            expect(yield* readFinalExecutionRiskContext(sql, 'fixture-account', observedAt, replayOpening)).toEqual({
              dayStartEquityMicros: '240',
              peakEquityMicros: '800',
              dailyTradedNotionalMicros: '50',
            })
            expect(
              yield* readFinalExecutionRiskContext(sql, 'fixture-account', '2026-10-17T04:00Z', replayOpening),
            ).toEqual({
              dayStartEquityMicros: null,
              peakEquityMicros: '9000',
              dailyTradedNotionalMicros: '0',
            })
            expect(yield* peak).toEqual([{ equity_micros: '700' }])
            const inheritedPeak = peakEquityQuery(sql, 'fixture-account', observedAt, '800')
            expect(yield* explain(inheritedPeak)).toBeLessThan(32)
            expect(yield* inheritedPeak).toEqual([{ equity_micros: '800' }])
            expect(yield* peakEquityQuery(sql, 'fixture-account', observedAt, '500')).toEqual([
              { equity_micros: '700' },
            ])
            expect(yield* firstSessionEquityQuery(sql, 'missing-account', observedAt)).toEqual([])
            expect(yield* peakEquityQuery(sql, 'missing-account', observedAt)).toEqual([{ equity_micros: null }])
            expect(yield* peakEquityQuery(sql, 'missing-account', observedAt, '800')).toEqual([{ equity_micros: null }])

            yield* sql`CREATE TEMP TABLE reconciliations (
              reconciliation_id text PRIMARY KEY, reconciled_at timestamptz NOT NULL
            ) ON COMMIT DROP`
            yield* sql`INSERT INTO reconciliations VALUES ('rec-1', ${observedAt}::timestamptz)`
            const correlatedPeak = (account: string, floor: string) => sql`
              SELECT (${peakEquityQuery(sql, account, sql`reconciliation.reconciled_at`, floor)}) AS equity_micros
              FROM (VALUES (1)) AS scope(singleton)
              LEFT JOIN reconciliations AS reconciliation ON reconciliation.reconciliation_id = 'rec-1'
            `
            expect(yield* explain(correlatedPeak('fixture-account', '800'))).toBeLessThan(32)
            expect(yield* correlatedPeak('fixture-account', '800')).toEqual([{ equity_micros: '800' }])
            expect(yield* correlatedPeak('fixture-account', '500')).toEqual([{ equity_micros: '700' }])
            expect(yield* correlatedPeak('missing-account', '800')).toEqual([{ equity_micros: null }])

            // New York midnight changes offset across DST; UTC calendar dates are not substitutes.
            yield* sql`INSERT INTO valuations VALUES
              ('spring-prior', 'dst-account', '2026-03-08T04:59:59Z', 900),
              ('spring-open', 'dst-account', '2026-03-08T05:00Z', 400),
              ('spring-next', 'dst-account', '2026-03-09T04:00Z', 500),
              ('fall-prior', 'dst-account', '2026-11-01T03:59:59Z', 900),
              ('fall-open', 'dst-account', '2026-11-01T04:00Z', 600),
              ('fall-next', 'dst-account', '2026-11-02T05:00Z', 800)`
            const first = { date: '2026-03-08', dayStartEquityMicros: '550' }
            const anchor = (at: string, amount = first.dayStartEquityMicros) =>
              firstSessionEquityQuery(sql, 'dst-account', at, { ...first, dayStartEquityMicros: amount })
            expect(yield* anchor('2026-03-09T03:59:59Z')).toEqual([{ equity_micros: '550' }])
            expect(yield* anchor('2026-03-09T03:59:59Z', '300')).toEqual([{ equity_micros: '400' }])
            expect(yield* anchor('2026-03-09T04:00:00Z')).toEqual([{ equity_micros: '500' }])
            expect(yield* firstSessionEquityQuery(sql, 'missing-account', '2026-03-09T03:59:59Z', first)).toEqual([])
            expect(yield* firstSessionEquityQuery(sql, 'dst-account', '2026-03-09T03:59:59Z')).toEqual([
              { equity_micros: '400' },
            ])
            expect(yield* firstSessionEquityQuery(sql, 'dst-account', '2026-11-02T04:59:59Z')).toEqual([
              { equity_micros: '600' },
            ])
          }),
        )
      }),
    )
  })
})
