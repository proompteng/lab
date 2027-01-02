import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Redacted, Result } from 'effect'

import { brokerFeeLedgerPlan } from '@/src/accounting/domain'
import { hashLedgerPlanResult } from '@/src/ledger-plan'
import { BrokerEnvironment } from '@/src/broker/identity'
import { postgresMigrations } from '@/src/db/postgres-migrations'
import { provideTestLayer } from '@/src/effect-test-support'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { prepareClonedPostgres } from '@/src/testing/postgres-template.test-support'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import { readClosedDayFeeDebit, readOvernightCash } from '@/tools/reports/scorecard/execution-quality-postgres'
import { decodeAuditInput } from './evidence'
import { analyzeProfitability } from './live-profitability-audit-core'
import { readProfitability, readTimedProfitability } from './live-profitability-audit-postgres'

const postgresTest = baynTestPostgresUrl === undefined ? test.skip : test
const session = '2025-12-19'
const midnight = '2025-12-20T05:00:00.000Z'
const proof = '2025-12-20T08:28:54.498Z'

const testLayer = (database = baynTestPostgresUrl) => {
  const url = localPostgresTestUrl(database)
  return Layer.mergeAll(NodeServices.layer, PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }))
}

const fixture = Effect.gen(function* () {
  yield* postgresMigrations
  const sql = yield* PgClient.PgClient
  for (const table of [
    'authority_generations',
    'intraday_alpha_baseline_preparations',
    'broker_events',
    'orders',
    'position_snapshots',
    'account_snapshots',
    'reconciliations',
    'broker_fee_accounting',
  ])
    yield* sql`CREATE TEMP TABLE ${sql(table)} AS SELECT * FROM public.${sql(table)} WITH NO DATA`

  return sql
})

const rejectedXenonDecisions = Effect.gen(function* () {
  const sql = yield* fixture
  const rolling = 'fb57f34a40effffaed0653e4466acc902b23f7c9cacf6f88e960c3d6bedf042c'
  const veto = '73eb82de000d7d704e125d1774b631eb60de5a5d8f01b0399fdea8313b27d9f7'
  const morning = '3a89ed161395b2f7ea106bb7e769695bb84cfb8112452090cd9ac8bb134dff56'
  yield* sql`INSERT INTO authority_generations(account_id,broker_environment,broker_identity_hash)
    VALUES ('paper','sandbox','paper-key')`
  yield* sql`CREATE TEMP TABLE autonomous_cycles AS SELECT * FROM public.autonomous_cycles WITH NO DATA`
  // The audit reader resolves only persisted public rows. Isolate the malformed historical
  // documents in the disposable database without touching the migrated table or its guards.
  yield* sql`ALTER TABLE public.autonomous_cycle_shadow_decisions RENAME TO migrated_decisions`
  yield* sql`CREATE TABLE public.autonomous_cycle_shadow_decisions AS SELECT * FROM public.migrated_decisions WITH NO DATA`
  yield* sql`INSERT INTO autonomous_cycles(cycle_id,decision_hash,account_id,execution_session_date,
      execution_calendar_source,state,strategy_protocol_hash)
    VALUES ('first','one','paper',${session},'alpaca-v2-calendar','NO_TRADE',${morning}),
           ('second','two','paper',${session},'alpaca-v2-calendar','NO_TRADE',${morning}),
           ('third','three','paper',${session},'alpaca-v2-calendar','NO_TRADE',${rolling}),
           ('fourth','four','paper',${session},'alpaca-v2-calendar','NO_TRADE',${veto})`
  yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id,decision_hash,created_at,document)
    SELECT cycle_id,decision_hash,'2025-12-19T14:32:00Z',
      jsonb_build_object('bindings',jsonb_build_object('strategyProtocolHash',strategy_protocol_hash))
    FROM autonomous_cycles`
  const { input, clocks } = yield* readTimedProfitability(sql, 'paper', [session], BrokerEnvironment.Sandbox)
  expect(input.sessions[0]?.unverifiedDecisions).toBe(4)
  expect(clocks.get(session)?.strategyProtocol).toBeNull()
})

postgresTest(
  'audits every historical Xenon no-trade decision and rejects protocol labels without supporting evidence',
  async () => {
    const db = await prepareClonedPostgres(localPostgresTestUrl(baynTestPostgresUrl).toString(), (url) =>
      Effect.runPromise(provideTestLayer(rejectedXenonDecisions, testLayer(url))),
    )
    await db.dispose()
  },
  60_000,
)

const datedFees = Effect.gen(function* () {
  const sql = yield* fixture
  yield* sql`INSERT INTO authority_generations(account_id,broker_environment,broker_identity_hash)
    VALUES ('paper','sandbox','paper-key')`
  yield* sql`INSERT INTO broker_fee_accounting(account_id,fee_date,net_amount_micros,data,first_observed_at,posted_at)
    VALUES ('paper',${session},-1730000,'{}','2025-12-20T07:53:00Z','2025-12-20T07:53:01Z'),
           ('paper',${session},20000,'{}','2025-12-20T07:54:00Z','2025-12-20T07:54:01Z'),
           ('paper',${session},-550000,'{}','2025-12-20T07:55:00Z',NULL),
           ('paper',${session},-140000,'{}','2025-12-20T07:55:00Z',now()+interval '1 day'),
           ('paper',${session},-130000,'{}',now()+interval '1 day',NULL),
           ('paper',${session},-100000,'{"cryptoCashFee":true}',now(),now()),
           ('other',${session},-120000,'{}',now(),now())`
  const audit = yield* readProfitability(sql, 'paper', [session, '2025-12-20'], BrokerEnvironment.Sandbox)
  const evidence = Result.getOrThrow(decodeAuditInput(audit))
  const [first, next] = evidence.sessions
  expect(first).toMatchObject({
    postedFeeDebitMicros: '1710000',
    pendingFees: 2,
    lastCashFeePostedAt: '2025-12-20T07:54:01.000Z',
  })
  expect(next).toMatchObject({ postedFeeDebitMicros: '0', pendingFees: 0 })
  expect(analyzeProfitability(evidence).sessions[0]).toMatchObject({
    evidence: { feeSettlementStatus: 'PENDING' },
    metrics: { netRealizedMicros: '-1710000' },
  })
})

postgresTest(
  'dates cash fees to the economic day and distinguishes future, pending and next-day postings',
  () => Effect.runPromise(provideTestLayer(datedFees, testLayer())),
  60_000,
)

const lateReplacement = Effect.gen(function* () {
  const sql = yield* fixture
  yield* sql`INSERT INTO authority_generations(account_id,broker_environment,broker_identity_hash)
    VALUES ('paper','sandbox','paper-key')`
  yield* sql`INSERT INTO intraday_alpha_baseline_preparations(account_id,session_date,recorded_at,scope_text)
    VALUES ('paper',${session},'2025-12-19T14:00:00Z',
      '{"providerSession":{"regularOpenAt":"2025-12-19T14:30:00.000Z","regularCloseAt":"2025-12-19T21:00:00.000Z"}}')`
  yield* sql`INSERT INTO broker_events(event_id,account_id,event_kind,occurred_at,observed_at,source_sequence)
    VALUES ('stop','paper','ORDER','2025-12-19T16:02:29.971Z','2025-12-20T08:11:51.690Z',1),
           ('foreign','other','FILL','2025-12-20T08:00:00Z','2025-12-20T08:00:00Z',2),
           ('next','paper','FILL','2025-12-20T14:30:00Z','2025-12-20T14:30:00Z',3)`
  yield* sql`INSERT INTO orders(event_id,account_id,broker_order_id,parent_broker_order_id,symbol,side,order_type,
    quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,broker_updated_at)
    VALUES ('stop','paper','stop','entry','NFLX','SELL','STOP_LIMIT',1000000000,0,90000000,91000000,
      'REPLACED','2025-12-19T16:02:29.971000000Z')`
  yield* sql`INSERT INTO broker_fee_accounting(account_id,fee_date,net_amount_micros,data,first_observed_at,posted_at)
    VALUES ('paper',${session},-5390000,'{}','2025-12-20T07:53:00Z','2025-12-20T07:53:01Z'),
           ('paper','2025-12-20',-1000000,'{}','2025-12-20T14:31:00Z',NULL)`
  yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at)
    VALUES ('close','paper',0,'2025-12-20T01:06:32Z'),('proof','paper',0,'2025-12-20T08:28:54Z')`
  yield* sql`INSERT INTO account_snapshots(event_id,account_id,cash_micros,equity_micros)
    VALUES ('close','paper',1000000000,1000000000),('proof','paper',994610000,994610000)`
  yield* sql`INSERT INTO reconciliations(
    reconciliation_id,account_id,position_snapshot_id,account_event_id,reconciled_at,status,discrepancies)
    VALUES ('close','paper','close','close','2025-12-20T01:06:32.450Z','EXACT','[]'),
           ('proof','paper','proof','proof',${proof},'EXACT','[]')`

  const audit = readProfitability(sql, 'paper', [session], BrokerEnvironment.Sandbox).pipe(
    Effect.map((input) => analyzeProfitability(Result.getOrThrow(decodeAuditInput(input))).sessions[0]!),
  )
  const recovered = yield* audit
  expect(recovered).toMatchObject({
    date: session,
    asOf: proof,
    evidence: { eodEvidence: true, reconciliationAt: proof, missingFillEvents: 0, pendingFees: 0 },
    metrics: { fills: 0, unallocatedPostedFeesMicros: '5390000', netRealizedMicros: '-5390000' },
  })

  const uncovered = Effect.gen(function* () {
    expect(yield* audit).toMatchObject({ asOf: midnight, evidence: { eodEvidence: false } })
  })
  yield* sql`UPDATE reconciliations SET reconciled_at='2025-12-20T14:30:00Z' WHERE reconciliation_id='proof'`
  yield* uncovered
  yield* sql`UPDATE reconciliations SET reconciled_at=${proof},account_id='other' WHERE reconciliation_id='proof'`
  yield* uncovered
  yield* sql`UPDATE reconciliations SET account_id='paper' WHERE reconciliation_id='proof'`
  yield* sql`UPDATE position_snapshots SET position_count=1 WHERE snapshot_id='proof'`
  yield* uncovered
  yield* sql`UPDATE position_snapshots SET position_count=0,observed_at='2025-12-20T08:11:51.689Z' WHERE snapshot_id='proof'`
  yield* uncovered
  yield* sql`UPDATE position_snapshots SET observed_at='2025-12-20T08:28:54Z' WHERE snapshot_id='proof'`
  yield* sql`UPDATE reconciliations SET status='DISCREPANCY',discrepancies='["cash"]' WHERE reconciliation_id='close'`
  yield* uncovered
  yield* sql`UPDATE reconciliations SET status='EXACT',discrepancies='[]' WHERE reconciliation_id='close'`
  yield* sql`UPDATE broker_fee_accounting SET posted_at='2025-12-20T08:30:00Z' WHERE fee_date=${session}`
  yield* uncovered
  yield* sql`UPDATE broker_fee_accounting SET posted_at='2025-12-20T07:53:01Z' WHERE fee_date=${session}`
  yield* sql`UPDATE orders SET status='FILLED',filled_quantity_atoms=quantity_atoms WHERE event_id='stop'`
  yield* uncovered
  yield* sql`UPDATE orders SET status='REPLACED',filled_quantity_atoms=0 WHERE event_id='stop'`
  yield* sql`UPDATE broker_events SET occurred_at='2025-12-19T17:00:00Z',observed_at='2025-12-20T08:00:00Z' WHERE event_id='next'`
  yield* uncovered
  yield* sql`UPDATE broker_events SET occurred_at='2025-12-20T07:59:00Z' WHERE event_id='next'`
  yield* uncovered
  yield* sql`UPDATE broker_events SET event_kind='ORDER' WHERE event_id='next'`
  yield* uncovered
  yield* sql`UPDATE broker_events SET occurred_at='2025-12-20T14:30:00Z',observed_at='2025-12-20T14:30:00Z' WHERE event_id='next'`
  expect((yield* audit).evidence.eodEvidence).toBe(true)
  yield* sql`INSERT INTO reconciliations(
    reconciliation_id,account_id,position_snapshot_id,account_event_id,reconciled_at,status,discrepancies)
    VALUES ('later','paper','proof','proof','2025-12-20T08:29:00Z','DISCREPANCY','["cash"]')`
  yield* uncovered

  yield* sql`UPDATE broker_events SET observed_at=occurred_at WHERE event_id='stop'`
  expect(yield* audit).toMatchObject({ asOf: midnight, evidence: { eodEvidence: true } })
})

postgresTest(
  'a late, unfilled replacement needs exact flat overnight broker evidence before the next open',
  () => Effect.runPromise(provideTestLayer(lateReplacement, testLayer())),
  60_000,
)

const catchup = Effect.gen(function* () {
  const sql = yield* fixture
  const [clock] = yield* sql<{ date: string; expired: string; nextOpen: string; tooSoon: string; past: string }>`
    WITH bounds AS (SELECT (statement_timestamp() AT TIME ZONE 'America/New_York')::date AS today)
    SELECT (today - 2)::text AS date,(today - 5)::text AS expired,
      to_char(((today+1+TIME '09:30') AT TIME ZONE 'America/New_York') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "nextOpen",
      to_char((statement_timestamp()+interval '1 hour') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "tooSoon",
      to_char((statement_timestamp()-interval '1 hour') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS past
    FROM bounds`
  if (clock === undefined) throw new Error('Missing PostgreSQL clock')
  yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at)
    VALUES ('flat','paper',0,statement_timestamp()-interval '31 seconds')`
  yield* sql`INSERT INTO account_snapshots(event_id,account_id,cash_micros,equity_micros)
    VALUES ('balance','paper',12500000000,12500000000)`
  yield* sql`INSERT INTO reconciliations(
    reconciliation_id,account_id,position_snapshot_id,account_event_id,reconciled_at,status,discrepancies)
    VALUES ('flat','paper','flat','balance',statement_timestamp()-interval '30 seconds','EXACT','[]')`
  const cash = (nextOpen: string | null) => readOvernightCash(sql, clock.date, 'paper', nextOpen)
  expect((yield* cash(clock.nextOpen))?.cashMicros).toBe('12500000000')
  expect(yield* cash(null)).toBeNull()
  expect(yield* cash(clock.past)).toBeNull()
  expect(yield* cash(clock.tooSoon)).toBeNull()
  expect(yield* readOvernightCash(sql, clock.expired, 'paper', clock.nextOpen)).toBeNull()

  yield* sql`UPDATE reconciliations SET reconciled_at=statement_timestamp()-interval '3 minutes'`
  expect(yield* cash(clock.nextOpen)).toBeNull()
  yield* sql`UPDATE reconciliations SET reconciled_at=statement_timestamp()-interval '30 seconds'`

  yield* sql`INSERT INTO broker_events(event_id,account_id,event_kind,occurred_at,observed_at)
    VALUES ('recent','paper','ORDER',statement_timestamp()-interval '5 seconds',statement_timestamp())`
  expect(yield* cash(clock.nextOpen)).toBeNull()
  yield* sql`UPDATE broker_events SET event_kind='FILL',occurred_at=statement_timestamp()-interval '1 hour'`
  expect(yield* cash(clock.nextOpen)).toBeNull()
  yield* sql`UPDATE broker_events SET account_id='other'`
  expect((yield* cash(clock.nextOpen))?.cashMicros).toBe('12500000000')

  yield* sql`INSERT INTO reconciliations(
    reconciliation_id,account_id,position_snapshot_id,account_event_id,reconciled_at,status,discrepancies)
    VALUES ('failed','paper','flat','balance',statement_timestamp(),'DISCREPANCY','["cash"]')`
  expect(yield* cash(clock.nextOpen)).toBeNull()
})

postgresTest(
  'a closure catch-up requires fresh cash and no activity before the verified next open',
  () => Effect.runPromise(provideTestLayer(catchup, testLayer())),
  60_000,
)

const closedDay = Effect.gen(function* () {
  const sql = yield* fixture
  const date = '2026-12-25'
  const plan = (amount: string) =>
    Result.getOrThrow(hashLedgerPlanResult(brokerFeeLedgerPlan('paper', 'fee', amount, 7001)))
  const debit = readClosedDayFeeDebit(sql, 'paper', date, '93007010000', '2026-12-26T10:19:59.000Z')
  yield* sql`CREATE TEMP TABLE autonomous_cycles AS SELECT * FROM public.autonomous_cycles WITH NO DATA`
  yield* sql`INSERT INTO authority_generations(account_id,broker_environment,broker_identity_hash)
    VALUES ('paper','sandbox','paper-key')`
  expect(yield* debit).toBeNull()
  yield* sql`INSERT INTO broker_events(event_id,account_id,event_kind,occurred_at,observed_at,source_sequence)
    VALUES ('start','paper','ACCOUNT','2026-12-25T04:59:30Z','2026-12-25T04:59:30Z',1),
           ('end','paper','ACCOUNT','2026-12-26T04:59:55Z','2026-12-26T04:59:55Z',2)`
  yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at)
    VALUES ('flat','paper',0,'2026-12-26T04:59:56Z')`
  yield* sql`INSERT INTO account_snapshots(event_id,account_id,cash_micros,equity_micros)
    VALUES ('start','paper',93007010000,93007010000),('end','paper',93005280000,93005280000)`
  yield* sql`INSERT INTO reconciliations(
    reconciliation_id,account_id,position_snapshot_id,account_event_id,reconciled_at,status,discrepancies)
    VALUES ('close','paper','flat','end','2026-12-26T04:59:58Z','EXACT','[]')`
  expect(yield* debit).toBe('0')
  yield* sql`INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,data,
    first_observed_at,posted_at,read_evidence,tigerbeetle_ledger,ledger_plan_hash)
    VALUES ('paper','fee','2026-12-24',-1730000,
      '{"accountId":"paper","activityId":"fee","date":"2026-12-24","netAmountMicros":"-1730000"}',
      '2026-12-25T07:51:31Z','2026-12-25T07:51:33Z','{"observedAt":"2026-12-25T07:51:31Z"}',7001,${plan('-1730000')})`
  const { input } = yield* readTimedProfitability(sql, 'paper', [date], BrokerEnvironment.Sandbox)
  expect(input.sessions[0]).toMatchObject({
    calendar: null,
    expectedSession: null,
    openingEquityMicros: '93007010000',
    postedFeeDebitMicros: '0',
    asOf: '2026-12-26T05:00:00.000Z',
    reconciliation: { exact: true, positionCount: 0, coversActivity: true },
  })
  expect(yield* debit).toBe('1730000')
  yield* sql`UPDATE broker_fee_accounting SET ledger_plan_hash=${plan('-730000')}`
  expect(yield* debit).toBeNull()
  yield* sql`UPDATE broker_fee_accounting SET ledger_plan_hash=${plan('-1730000')},posted_at=NULL`
  expect(yield* debit).toBeNull()
  yield* sql`UPDATE broker_fee_accounting SET posted_at='2026-12-26T10:20:00Z'`
  expect(yield* debit).toBeNull()
  yield* sql`UPDATE broker_fee_accounting SET posted_at='2026-12-25T07:51:33Z',fee_date=${date},
    data=data || '{"date":"2026-12-25"}'::jsonb`
  expect(yield* debit).toBeNull()
  yield* sql`UPDATE broker_fee_accounting SET fee_date='2026-12-24',data=data || '{"date":"2026-12-24","cryptoCashFee":true}'::jsonb`
  expect(yield* debit).toBeNull()
  yield* sql`UPDATE broker_fee_accounting SET data=data-'cryptoCashFee'`
  expect(yield* debit).toBe('1730000')
  yield* sql`INSERT INTO autonomous_cycles(account_id,execution_session_date) VALUES ('paper',${date})`
  expect(yield* debit).toBeNull()
  yield* sql`DELETE FROM autonomous_cycles`
  yield* sql`INSERT INTO broker_events(account_id,event_kind,occurred_at) VALUES ('paper','ORDER','2026-12-26T06:00:00Z')`
  expect(yield* debit).toBeNull()
})

postgresTest(
  'a closed day separates prior posted equity fees from its own ledger and rejects ambiguity or trading activity',
  () => Effect.runPromise(provideTestLayer(closedDay, testLayer())),
  60_000,
)
