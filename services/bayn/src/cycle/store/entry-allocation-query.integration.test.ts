import { SqlClient } from 'effect/sql'
import { cycleEvidenceReaders } from '../../../migrations/0295_cycle_evidence_references'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, ManagedRuntime, Redacted, Schema } from 'effect'

import { baynTestPostgresUrl } from '../../test-environment.test-support'
import {
  describeEntryAllocation,
  EntryAllocationFactsSchema,
  EntryAllocationReason,
} from '../entry-allocation-observation'
import { entryAllocationDocumentColumns, lastEntryAllocationQuery } from './entry-allocation-query'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

describePostgres('retained entry allocation SQL attribution', () => {
  let runtime: ManagedRuntime.ManagedRuntime<PgClient.PgClient, unknown>
  beforeAll(() => {
    if (baynTestPostgresUrl === undefined) throw new Error('Missing disposable PostgreSQL endpoint')
    const url = new URL(baynTestPostgresUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Allocation attribution tests require an isolated local _test database')
    runtime = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }))
  })
  afterAll(async () => runtime?.dispose())

  test('counts only prior account-session receipts and keeps the exhausted reason separate from stored plan identity', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* Effect.provideService(cycleEvidenceReaders, SqlClient.SqlClient, sql)
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text, created_at timestamptz, document jsonb
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE execution_shadow_decision_metadata (
              cycle_id text PRIMARY KEY, created_at timestamptz, account_id text,
              metadata_version smallint, entry_allocation_facts jsonb
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE accounting_transactions (
              account_id text, intent_id text, broker_event_id text, occurred_at timestamptz, notional_micros numeric
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE accounting_receipts (
              intent_id text, broker_event_id text, recorded_at timestamptz
            ) ON COMMIT DROP`
            const document = {
              bindings: { accountId: 'fixture-account' },
              targetPlan: { status: 'NO_TRADE', reason: 'TARGETS_SATISFIED' },
              plannerInput: {
                allocationCapitalMicros: '0',
                targetWeights: { EXAMPLE: 0.2 },
                brokerState: { positions: [] },
              },
              riskPolicy: { maxDailyTradedNotionalMicros: '1000000' },
            }
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
              'fixture-cycle', '2026-01-05T16:00Z', ${sql.json(document)}
            )`
            yield* sql`INSERT INTO accounting_transactions VALUES
              ('fixture-account', 'buy', 'one', '2026-01-05T14:00Z', 500000),
              ('fixture-account', 'sell', 'two', '2026-01-05T15:00Z', 500000),
              ('other-account', 'other', 'three', '2026-01-05T15:00Z', 9000000),
              ('fixture-account', 'prior', 'four', '2026-01-02T15:00Z', 9000000),
              ('fixture-account', 'later', 'five', '2026-01-05T17:00Z', 9000000),
              ('fixture-account', 'late-receipt', 'six', '2026-01-05T15:00Z', 9000000),
              ('fixture-account', 'prior-ny-date', 'seven', '2026-01-05T01:00Z', 9000000)`
            yield* sql`INSERT INTO accounting_receipts VALUES
              ('buy', 'one', '2026-01-05T14:00:01Z'), ('sell', 'two', '2026-01-05T15:00:01Z'),
              ('buy', 'one', '2026-01-05T14:00:02Z'),
              ('other', 'three', '2026-01-05T15:00:01Z'), ('prior', 'four', '2026-01-02T15:00:01Z'),
              ('later', 'five', '2026-01-05T17:00:01Z'), ('late-receipt', 'six', '2026-01-05T17:00:01Z'),
              ('prior-ny-date', 'seven', '2026-01-05T01:00:01Z')`
            const documentReads = sql<{ reads: number }>`SELECT (
              pg_stat_get_xact_tuples_returned('pg_temp.autonomous_cycle_shadow_decisions'::regclass) +
              pg_stat_get_xact_tuples_fetched('pg_temp.autonomous_cycle_shadow_decisions'::regclass)
            )::int AS reads`
            const read = (account: string, observed = false) => sql<{ facts: unknown }>`
              WITH last_cycle AS (
                SELECT 'fixture-cycle' AS cycle_id, 'fixture-account' AS account_id,
                  '2026-01-05'::date AS execution_session_date, 'NO_TRADE' AS state
              ), selected_account AS (SELECT ${account}::text AS account_id),
              observed_decision AS (
                SELECT d.cycle_id, d.created_at, fields.*
                FROM autonomous_cycle_shadow_decisions AS d
                CROSS JOIN LATERAL JSON_TABLE(d.document, '$' COLUMNS (${entryAllocationDocumentColumns(sql)})) AS fields
                WHERE ${observed}::boolean
              )
              SELECT * FROM (${lastEntryAllocationQuery(sql)}) AS allocation
            `
            const [row] = yield* read('fixture-account')
            expect(yield* read('fixture-account', true)).toEqual([row])
            const facts = yield* Schema.decodeUnknownEffect(EntryAllocationFactsSchema)(row?.facts)
            expect(facts.priorRecordedTurnoverMicros).toBe('1000000')
            expect(describeEntryAllocation(facts)).toBe(EntryAllocationReason.TurnoverBudgetExhausted)
            expect(yield* read('other-account')).toEqual([])
            const { brokerState, ...plannerFacts } = document.plannerInput
            const compact = {
              ...document,
              plannerInput: plannerFacts,
              strategyDecision: { evidence: { observation: { portfolio: { purpose: 'ENTRY', brokerState } } } },
            }
            yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document=${sql.json(compact)}`
            const [compactRow] = yield* read('fixture-account')
            expect(compactRow?.facts).toEqual(row?.facts)
            const { plannerInput: _input, ...missingPlanner } = compact
            yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document=${sql.json(missingPlanner)}`
            expect(yield* read('fixture-account')).toEqual([])
            yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document=${sql.json(compact)}`
            yield* sql`DELETE FROM accounting_receipts WHERE intent_id = 'sell'`
            const [withoutReceipt] = yield* read('fixture-account')
            const incomplete = yield* Schema.decodeUnknownEffect(EntryAllocationFactsSchema)(withoutReceipt?.facts)
            expect(describeEntryAllocation(incomplete)).toBe(EntryAllocationReason.ZeroAllocation)
            // No retained decision document is read when the complete metadata projection exists.
            yield* sql`INSERT INTO execution_shadow_decision_metadata
              VALUES ('fixture-cycle', '2026-01-05T16:00Z', 'fixture-account', 2,
                ${sql.json(facts)}::jsonb - 'priorRecordedTurnoverMicros')`
            yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document=${sql.json(missingPlanner)}`
            const before = yield* documentReads
            expect(before[0]?.reads).toBeGreaterThan(0)
            expect(yield* read('fixture-account')).toEqual([withoutReceipt])
            expect(yield* read('other-account')).toEqual([])
            yield* sql`UPDATE execution_shadow_decision_metadata SET metadata_version=3`
            yield* sql`INSERT INTO accounting_receipts VALUES ('sell', 'two', '2026-01-05T15:00:01Z')`
            expect(yield* read('fixture-account')).toEqual([row])
            expect(yield* documentReads).toEqual(before)
            yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document=${sql.json(compact)}`
            yield* sql`UPDATE execution_shadow_decision_metadata SET account_id='other-account'`
            expect(yield* read('fixture-account')).toEqual([])
            yield* sql`UPDATE execution_shadow_decision_metadata SET account_id='fixture-account', entry_allocation_facts=NULL`
            expect(yield* read('fixture-account')).toEqual([])
            yield* sql`UPDATE execution_shadow_decision_metadata SET metadata_version=1`
            expect(yield* read('fixture-account')).toEqual([row])
            const retained = yield* sql<{ reason: string }>`SELECT document #>> '{targetPlan,reason}' AS reason
              FROM autonomous_cycle_shadow_decisions`
            expect(retained[0]?.reason).toBe('TARGETS_SATISFIED')
          }),
        )
      }),
    )
  })
})
