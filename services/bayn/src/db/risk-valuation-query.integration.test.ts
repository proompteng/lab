import { cycleEvidenceReaders } from '../../migrations/0295_cycle_evidence_references'
import {
  defaultBaynFeatureFlags,
  entryFeatureFlagsVersion,
  formatRecordedEntryFeatureFlags,
  resolveBaynFeatureFlagsOverride,
} from '../feature-flags/catalog'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, Exit, ManagedRuntime, Option, Redacted, Result, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import riskValuationIndexes from '../../migrations/0117_risk_valuation_indexes'
import {
  AccountStatus,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type Order,
  type Position,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../execution/authority'
import {
  brokerAssetFixture,
  cachedBrokerStateFixture,
  submissionProjectionFixture,
} from '../execution/broker-state-cache.fixture'
import { IntentState, OrderSide, OrderType, RiskOutcome, TimeInForce, type Intent } from '../execution/contracts'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { authorizeFinalBrokerSubmit, type ExecutionProgramDependencies } from '../execution/runtime-program'
import { canonicalHashV1Result } from '../hash'
import {
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicyHash,
  v61EquityPolicyHash,
} from '../jev/protocol-schema'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { createUnprojectedCloseMetadata } from './close-metadata.test-support'
import { postedOpeningCashFees } from './fee-posting'
import { readFinalExecutionRiskContext, readReconciliationRiskContext } from './reconciliation/risk-context'
import { firstSessionEquityQuery, peakEquityQuery, sessionDrawdownQuery } from './risk-valuation-query'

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
            yield* createUnprojectedCloseMetadata(sql)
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
            const session = sessionDrawdownQuery(sql, 'fixture-account', observedAt)
            expect(yield* explain(session)).toBeLessThan(32)
            // No prior-session, future or foreign marks. The two opening marks have
            // identical instants and the lower mark sorts before the higher one.
            expect(yield* session).toEqual([
              { session_drawdown: { highWaterEquityMicros: '700', maxDrawdownBpsFloor: 0 } },
            ])
            expect(yield* sessionDrawdownQuery(sql, 'missing-account', observedAt)).toEqual([
              { session_drawdown: null },
            ])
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
            expect(yield* sessionDrawdownQuery(sql, 'dst-account', '2026-03-09T03:59:59Z', first)).toEqual([
              { session_drawdown: { highWaterEquityMicros: '550', maxDrawdownBpsFloor: 2727 } },
            ])
            expect(yield* sessionDrawdownQuery(sql, 'dst-account', '2026-03-09T04:00Z', first)).toEqual([
              { session_drawdown: { highWaterEquityMicros: '500', maxDrawdownBpsFloor: 0 } },
            ])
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

  test('retains the worst observed drawdown without rounding, using no later peak or cross-session history', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE valuations (
          valuation_id text PRIMARY KEY, account_id text NOT NULL, as_of timestamptz NOT NULL,
          equity_micros numeric NOT NULL
        ) ON COMMIT DROP`
            yield* createUnprojectedCloseMetadata(sql)
            yield* sql`INSERT INTO valuations VALUES
          ('prior', 'paper', '2026-12-29T04:59Z', 999999999999),
          ('open', 'paper', '2026-12-29T14:30Z', 100000000000),
          ('near', 'paper', '2026-12-29T14:31Z', 96000000001),
          ('line', 'paper', '2026-12-29T14:32Z', 96000000000),
          ('recovery', 'paper', '2026-12-29T14:33Z', 108000000000),
          ('loss', 'paper', '2026-12-29T15:01Z', 0),
          ('next', 'paper', '2026-12-30T05:00Z', 94000000000)`
            const read = (at: string) => sessionDrawdownQuery(sql, 'paper', at)
            expect(yield* read('2026-12-29T14:31Z')).toEqual([
              { session_drawdown: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 399 } },
            ])
            expect(yield* read('2026-12-29T14:33Z')).toEqual([
              { session_drawdown: { highWaterEquityMicros: '108000000000', maxDrawdownBpsFloor: 400 } },
            ])
            expect(yield* read('2026-12-30T04:59Z')).toEqual([
              { session_drawdown: { highWaterEquityMicros: '108000000000', maxDrawdownBpsFloor: 10_000 } },
            ])
            expect(yield* read('2026-12-30T05:00Z')).toEqual([
              { session_drawdown: { highWaterEquityMicros: '94000000000', maxDrawdownBpsFloor: 0 } },
            ])
            // First mark after open on a fresh account session establishes a 0bp anchor.
            yield* sql`INSERT INTO valuations VALUES ('first-open', 'fresh', '2026-12-30T14:30Z', 100000000000)`
            // Missing evidence before the first mark returns null (fails closed as EntryProtectionUnverified).
            expect(yield* sessionDrawdownQuery(sql, 'fresh', '2026-12-30T05:00:01Z')).toEqual([
              { session_drawdown: null },
            ])
            expect(yield* sessionDrawdownQuery(sql, 'fresh', '2026-12-30T14:29:59Z')).toEqual([
              { session_drawdown: null },
            ])
            expect(yield* sessionDrawdownQuery(sql, 'fresh', '2026-12-30T14:30:00Z')).toEqual([
              { session_drawdown: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 0 } },
            ])
          }),
        )
      }),
    )
  })

  test('verifies committed Xenon v60 triple-risk binding against immutable decision rows and drives authorizeFinalBrokerSubmit', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE valuations (
              valuation_id text PRIMARY KEY, account_id text NOT NULL, as_of timestamptz NOT NULL,
              equity_micros numeric NOT NULL
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE accounting_transactions (
              account_id text NOT NULL, occurred_at timestamptz NOT NULL, notional_micros numeric NOT NULL
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE intents (
              intent_id text PRIMARY KEY,
              account_id text NOT NULL,
              symbol text NOT NULL DEFAULT 'NVDA',
              cycle_id text NOT NULL,
              authority_generation_hash text NOT NULL,
              decision_hash text NOT NULL,
              policy_hash text NOT NULL
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE mutation_events (
              intent_id text NOT NULL, occurred_at timestamptz NOT NULL,
              event_type text NOT NULL, denial_reason text
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycles (
              cycle_id text PRIMARY KEY,
              account_id text NOT NULL,
              decision_hash text NOT NULL
            ) ON COMMIT DROP`
            yield* Effect.provideService(cycleEvidenceReaders, SqlClient.SqlClient, sql)
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text NOT NULL,
              decision_hash text NOT NULL,
              document jsonb NOT NULL,
              PRIMARY KEY (cycle_id, decision_hash)
            ) ON COMMIT DROP`
            yield* createUnprojectedCloseMetadata(sql)
            yield* sql`SET LOCAL search_path TO pg_temp, public`

            const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
            const observedAt = '2026-12-29T17:20:00.000Z'
            const intentId = 'a'.repeat(64)
            const cycleId = 'b'.repeat(64)
            const cycleDecisionHash = 'c'.repeat(64)
            const strategyDecisionHash = 'd'.repeat(64)
            const authorityGenerationHash = '1'.repeat(64)
            const v8Policy = Result.getOrThrow(
              makeV8PaperExecutionRiskPolicy(accountId, ['AAPL', 'AMD', 'META', 'MU', 'NVDA', 'QQQ']),
            )
            const v8PolicyHash = Result.getOrThrow(canonicalHashV1Result(v8Policy))

            yield* sql`INSERT INTO valuations VALUES ('v1', ${accountId}, ${observedAt}::timestamptz, 100000000000)`
            yield* sql`INSERT INTO intents (
              intent_id, account_id, cycle_id, authority_generation_hash, decision_hash, policy_hash
            ) VALUES (
              ${intentId}, ${accountId}, ${cycleId}, ${authorityGenerationHash}, ${strategyDecisionHash}, ${v8PolicyHash}
            )`
            yield* sql`INSERT INTO autonomous_cycles VALUES (${cycleId}, ${accountId}, ${cycleDecisionHash})`

            interface TestDecisionDocument {
              mode: string
              dispatchable: boolean
              orderedIntentIds: string[]
              deltaRisk: {
                evaluation: { decision: { intentId: string; outcome: string } }
                facts: { state: { referencePriceMicros: string } }
              }[]
              bindings: {
                accountId: string
                authorityGenerationHash: string
                strategyDecisionHash: string
                policyHash: string
              }
              riskPolicy: {
                schemaVersion: string
              }
              strategyDecision: {
                schemaVersion: string
                featureFlags?: Record<string, unknown>
                exitPolicy?: {
                  plans: Record<string, { levels: { source: { tag: string } } }>
                }
                evidence: {
                  observation: {
                    protocol: {
                      schemaVersion: string
                      equityPolicyHash: string
                    }
                    xenonFilledSymbols?: string[]
                  }
                }
              }
            }

            const validDocument = (): TestDecisionDocument => ({
              mode: 'PAPER',
              dispatchable: true,
              orderedIntentIds: [intentId],
              deltaRisk: [
                {
                  evaluation: { decision: { intentId, outcome: RiskOutcome.Approved } },
                  facts: { state: { referencePriceMicros: '100000000' } },
                },
              ],
              bindings: {
                accountId,
                authorityGenerationHash,
                strategyDecisionHash,
                policyHash: v8PolicyHash,
              },
              riskPolicy: {
                schemaVersion: 'bayn.execution-risk-policy.v8',
              },
              strategyDecision: {
                schemaVersion: 'bayn.jev-entry-target.v7',
                featureFlags: {
                  ...defaultBaynFeatureFlags,
                  schemaVersion: entryFeatureFlagsVersion,
                  xenonTripleRisk: true,
                },
                evidence: {
                  observation: {
                    protocol: {
                      schemaVersion: 'bayn.jev.protocol.v60',
                      equityPolicyHash: v60EquityPolicyHash,
                    },
                  },
                },
              },
            })

            const setDocument = (doc: TestDecisionDocument) =>
              sql`DELETE FROM autonomous_cycle_shadow_decisions`.pipe(
                Effect.andThen(
                  sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
                    ${cycleId}, ${cycleDecisionHash}, ${sql.json(doc)}
                  )`,
                ),
              )

            const readFlag = (id: string | undefined = intentId) =>
              readFinalExecutionRiskContext(sql, accountId, observedAt, undefined, id)

            // Valid committed v3 (2-field) ON decision with observedRanking=false returns true.
            yield* setDocument(validDocument())
            expect(yield* readFlag()).toEqual({
              dayStartEquityMicros: '100000000000',
              peakEquityMicros: '100000000000',
              dailyTradedNotionalMicros: '0',
              sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
              committedXenonTripleRisk: true,
              committedEntryReferencePriceMicros: '100000000',
            })

            // Valid committed v3 (2-field) ON decision with observedRanking=true also returns true.
            const v3BothOnDoc = validDocument()
            v3BothOnDoc.strategyDecision.featureFlags = formatRecordedEntryFeatureFlags(
              resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonObservedRanking: true }),
            )
            yield* setDocument(v3BothOnDoc)
            expect(yield* readFlag()).toEqual({
              dayStartEquityMicros: '100000000000',
              peakEquityMicros: '100000000000',
              dailyTradedNotionalMicros: '0',
              sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
              committedXenonTripleRisk: true,
              committedEntryReferencePriceMicros: '100000000',
            })

            // Valid v61 paired with v61EquityPolicyHash returns true; cross-paired hashes return false.
            const v61Doc = validDocument()
            v61Doc.strategyDecision.evidence.observation.protocol = {
              schemaVersion: 'bayn.jev.protocol.v61',
              equityPolicyHash: v61EquityPolicyHash,
            }
            yield* setDocument(v61Doc)
            expect((yield* readFlag()).committedXenonTripleRisk, 'v61 with v61EquityPolicyHash').toBe(true)

            const v61WithV60Hash = validDocument()
            v61WithV60Hash.strategyDecision.evidence.observation.protocol = {
              schemaVersion: 'bayn.jev.protocol.v61',
              equityPolicyHash: v60OrderFlowEquityPolicyHash,
            }
            yield* setDocument(v61WithV60Hash)
            expect((yield* readFlag()).committedXenonTripleRisk, 'v61 with v60 hash rejected').toBe(false)

            const v60WithV61Hash = validDocument()
            v60WithV61Hash.strategyDecision.evidence.observation.protocol = {
              schemaVersion: 'bayn.jev.protocol.v60',
              equityPolicyHash: v61EquityPolicyHash,
            }
            yield* setDocument(v60WithV61Hash)
            expect((yield* readFlag()).committedXenonTripleRisk, 'v60 with v61 hash rejected').toBe(false)

            // A discounted sell limit does not erase the approved bid, including at 1x.
            const secondLeg = validDocument()
            delete secondLeg.strategyDecision.featureFlags
            secondLeg.orderedIntentIds.unshift('9'.repeat(64))
            secondLeg.deltaRisk.unshift({
              evaluation: { decision: { intentId: '9'.repeat(64), outcome: RiskOutcome.Approved } },
              facts: { state: { referencePriceMicros: '50000000' } },
            })
            yield* setDocument(secondLeg)
            expect(yield* readFlag()).toMatchObject({
              committedXenonTripleRisk: false,
              committedEntryReferencePriceMicros: '100000000',
            })
            secondLeg.deltaRisk.reverse()
            yield* setDocument(secondLeg)
            expect((yield* readFlag()).committedEntryReferencePriceMicros).toBeUndefined()

            // Omitting intentId omits committedXenonTripleRisk entirely.
            expect(yield* readFinalExecutionRiskContext(sql, accountId, observedAt, undefined, undefined)).toEqual({
              dayStartEquityMicros: '100000000000',
              peakEquityMicros: '100000000000',
              dailyTradedNotionalMicros: '0',
            })

            // Extract committedF1HedgeHeldDirSymbols only for F1_MEGA_HEDGE with non-empty xenonFilledSymbols.
            const f1HedgeDoc = validDocument()
            f1HedgeDoc.strategyDecision.exitPolicy = {
              plans: {
                AAPL: { levels: { source: { tag: 'F1_MEGA_HEDGE' } } },
              },
            }
            f1HedgeDoc.strategyDecision.evidence.observation.xenonFilledSymbols = ['NVDA', 'AMD']
            yield* sql`UPDATE intents SET symbol = 'AAPL' WHERE intent_id = ${intentId}`
            yield* setDocument(f1HedgeDoc)
            expect(yield* readFlag()).toEqual({
              dayStartEquityMicros: '100000000000',
              peakEquityMicros: '100000000000',
              dailyTradedNotionalMicros: '0',
              committedXenonTripleRisk: true,
              committedEntryReferencePriceMicros: '100000000',
              committedF1HedgeHeldDirSymbols: ['NVDA', 'AMD'],
              sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
            })
            // Empty xenonFilledSymbols or non-F1_MEGA_HEDGE tag omits committedF1HedgeHeldDirSymbols.
            f1HedgeDoc.strategyDecision.evidence.observation.xenonFilledSymbols = []
            yield* setDocument(f1HedgeDoc)
            expect((yield* readFlag()).committedF1HedgeHeldDirSymbols).toBeUndefined()
            f1HedgeDoc.strategyDecision.evidence.observation.xenonFilledSymbols = ['NVDA']
            f1HedgeDoc.strategyDecision.exitPolicy = {
              plans: {
                AAPL: { levels: { source: { tag: 'F1_DIR_SEMI' } } },
              },
            }
            yield* setDocument(f1HedgeDoc)
            expect((yield* readFlag()).committedF1HedgeHeldDirSymbols).toBeUndefined()
            yield* sql`UPDATE intents SET symbol = 'NVDA' WHERE intent_id = ${intentId}`

            // Missing intents row returns false.
            expect((yield* readFlag('0'.repeat(64))).committedXenonTripleRisk).toBe(false)

            // Every negative predicate must fail closed to false.
            const mutations: readonly [string, (doc: TestDecisionDocument) => void][] = [
              [
                'no bound risk delta',
                (doc) => {
                  doc.deltaRisk = []
                },
              ],
              [
                'wrong delta identity',
                (doc) => {
                  doc.deltaRisk[0]!.evaluation.decision.intentId = '0'.repeat(64)
                },
              ],
              [
                'blocked delta',
                (doc) => {
                  doc.deltaRisk[0]!.evaluation.decision.outcome = RiskOutcome.Blocked
                },
              ],
              [
                'featureFlags omitted',
                (doc) => {
                  delete doc.strategyDecision.featureFlags
                },
              ],
              [
                'explicit v2 10-field persisted snapshot must never authorize 3x',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    schemaVersion: 'bayn.jev-entry-feature-flags.v2',
                    xenonTripleRisk: true,
                    xenonTightQuoteUnclampedEntry: false,
                    xenonP2SingleLegPerWindow: false,
                    xenonStrongRollingGate: false,
                    xenonRetireRollingEntries: false,
                    xenonRollingConvictionMode: false,
                    jevEntryEvidenceDriftGuard: false,
                    xenonSessionReentryGate: false,
                    xenonWinnerHoldExtension: false,
                    xenonMatureGivebackExit: false,
                  }
                },
              ],
              [
                'explicit v2 2-field persisted snapshot must never authorize 3x',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    schemaVersion: 'bayn.jev-entry-feature-flags.v2',
                    xenonTripleRisk: true,
                    xenonObservedRanking: false,
                  }
                },
              ],
              [
                'v3 missing xenonObservedRanking',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: true,
                  }
                },
              ],
              [
                'v3 non-boolean xenonObservedRanking',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: true,
                    xenonObservedRanking: 'false',
                  }
                },
              ],
              [
                'v3 with extra retired key',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: true,
                    xenonObservedRanking: false,
                    xenonRollingConvictionMode: false,
                  }
                },
              ],
              [
                'unversioned flag cannot grant extra risk',
                (doc) => {
                  doc.strategyDecision.featureFlags = { xenonTripleRisk: true }
                },
              ],
              [
                'v1 persisted snapshot version',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    ...defaultBaynFeatureFlags,
                    schemaVersion: 'bayn.jev-entry-feature-flags.v1',
                    xenonTripleRisk: true,
                  }
                },
              ],
              [
                'v4 persisted snapshot version',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    ...defaultBaynFeatureFlags,
                    schemaVersion: 'bayn.jev-entry-feature-flags.v4',
                    xenonTripleRisk: true,
                  }
                },
              ],
              [
                'unknown persisted snapshot version',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    ...defaultBaynFeatureFlags,
                    schemaVersion: 'unknown',
                    xenonTripleRisk: true,
                  }
                },
              ],
              [
                'featureFlags.xenonTripleRisk false',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    ...defaultBaynFeatureFlags,
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: false,
                  }
                },
              ],
              [
                'featureFlags.xenonTripleRisk string "true"',
                (doc) => {
                  doc.strategyDecision.featureFlags = {
                    ...defaultBaynFeatureFlags,
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: 'true',
                  }
                },
              ],
              [
                'mode OBSERVE',
                (doc) => {
                  doc.mode = 'OBSERVE'
                },
              ],
              [
                'dispatchable false',
                (doc) => {
                  doc.dispatchable = false
                },
              ],
              [
                'riskPolicy v7',
                (doc) => {
                  doc.riskPolicy = { schemaVersion: 'bayn.execution-risk-policy.v7' }
                },
              ],
              [
                'protocol v59',
                (doc) => {
                  doc.strategyDecision.evidence.observation.protocol.schemaVersion = 'bayn.jev.protocol.v59'
                },
              ],
              [
                'wrong equityPolicyHash',
                (doc) => {
                  doc.strategyDecision.evidence.observation.protocol.equityPolicyHash = 'f'.repeat(64)
                },
              ],
              [
                'intentId absent from orderedIntentIds',
                (doc) => {
                  doc.orderedIntentIds = ['9'.repeat(64)]
                },
              ],
              [
                'mismatched bindings.accountId',
                (doc) => {
                  doc.bindings.accountId = 'other-account'
                },
              ],
              [
                'mismatched bindings.authorityGenerationHash',
                (doc) => {
                  doc.bindings.authorityGenerationHash = '8'.repeat(64)
                },
              ],
              [
                'mismatched bindings.strategyDecisionHash',
                (doc) => {
                  doc.bindings.strategyDecisionHash = '7'.repeat(64)
                },
              ],
              [
                'mismatched bindings.policyHash',
                (doc) => {
                  doc.bindings.policyHash = '6'.repeat(64)
                },
              ],
            ]

            for (const [label, mutate] of mutations) {
              const doc = validDocument()
              mutate(doc)
              yield* setDocument(doc)
              expect((yield* readFlag()).committedXenonTripleRisk, label).toBe(false)
            }

            // End-to-end: wire real readFinalExecutionRiskContext into authorizeFinalBrokerSubmit.
            const strategy = {
              name: 'jev',
              behaviorHash: '2'.repeat(64),
              parameterHash: '3'.repeat(64),
              parameterSchemaVersion: 'bayn.jev.protocol.v60',
            }
            const brokerIdentity = Result.getOrThrow(
              makeBrokerIdentity({
                schemaVersion: 'bayn.broker-identity.v2',
                provider: BrokerProvider.Alpaca,
                environment: BrokerEnvironment.Sandbox,
                accountId,
              }),
            )
            const authority = Result.getOrThrow(
              makeExecutionAuthority({
                brokerIdentity,
                brokerAccess: BrokerAccess.Mutation,
                capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
                strategy,
                observedAt,
              }),
            )
            if (authority.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')

            const account: Account = {
              cryptoStatus: null,
              cryptoFeeTier: null,
              cashReportingQuantumMicros: '1',
              nonMarginableBuyingPowerMicros: '400000000000',
              shortingEnabled: true,
              id: accountId,
              status: AccountStatus.Active,
              currency: 'USD',
              cashMicros: '100000000000',
              equityMicros: '100000000000',
              lastEquityMicros: '100000000000',
              buyingPowerMicros: '400000000000',
              accountBlocked: false,
              tradingBlocked: false,
              tradeSuspendedByUser: false,
              observedAt,
            }
            const heldPosition: Position = {
              accountId,
              assetId: 'asset-nvda',
              symbol: 'NVDA',
              exchange: AssetExchange.Nasdaq,
              assetClass: AssetClass.UsEquity,
              side: PositionSide.Long,
              quantityAtoms: '760000000000',
              averageEntryPriceMicros: '100000000',
              costBasisMicros: '76000000000',
              marketPriceMicros: '100000000',
              marketValueMicros: '76000000000',
              unrealizedPnlMicros: '0',
              observedAt,
            }
            const heldOrders: Order[] = [
              {
                accountId,
                brokerOrderId: 'stop-nvda',
                parentBrokerOrderId: 'parent-nvda',
                clientOrderId: 'stop-nvda-c',
                createdAt: observedAt,
                submittedAt: observedAt,
                assetId: 'asset-nvda',
                symbol: 'NVDA',
                assetClass: AssetClass.UsEquity,
                quantityAtoms: '760000000000',
                filledQuantityAtoms: '0',
                orderClass: OrderClass.Bracket,
                orderType: BrokerOrderType.StopLimit,
                side: BrokerOrderSide.Sell,
                timeInForce: BrokerTimeInForce.Day,
                status: OrderStatus.Held,
                extendedHours: false,
                stopPriceMicros: '95100000',
                limitPriceMicros: '95000000', // $3,800 open risk == 380bp (> 375bp V7, < 400bp 3x session)
                observedAt,
              },
              {
                accountId,
                brokerOrderId: 'tp-nvda',
                parentBrokerOrderId: 'parent-nvda',
                clientOrderId: 'tp-nvda-c',
                createdAt: observedAt,
                submittedAt: observedAt,
                assetId: 'asset-nvda',
                symbol: 'NVDA',
                assetClass: AssetClass.UsEquity,
                quantityAtoms: '760000000000',
                filledQuantityAtoms: '0',
                orderClass: OrderClass.Bracket,
                orderType: BrokerOrderType.Limit,
                side: BrokerOrderSide.Sell,
                timeInForce: BrokerTimeInForce.Day,
                status: OrderStatus.New,
                extendedHours: false,
                limitPriceMicros: '115000000',
                observedAt,
              },
            ]
            const intent: Intent = {
              schemaVersion: 'bayn.execution-intent.v5',
              intentId,
              authorityGenerationHash,
              riskDecisionId: '6'.repeat(64),
              strategyName: 'jev',
              cycleId,
              decisionHash: strategyDecisionHash,
              policyHash: v8PolicyHash,
              accountId,
              clientOrderId: 'v60-pg-e2e',
              symbol: 'MU',
              side: OrderSide.Buy,
              orderType: OrderType.Limit,
              timeInForce: TimeInForce.Day,
              quantityAtoms: '1000000000',
              limitPriceMicros: '100000000',
              notionalLimitMicros: '100000000',
              state: IntentState.Approved,
              createdAt: observedAt,
              protection: {
                _tag: 'Bracket',
                profitLimitPriceMicros: '115000000',
                stopPriceMicros: '99500000',
                stopLimitPriceMicros: '99000000',
              },
            }
            const readEvidence: ReadEvidence = {
              requestId: 'pg-e2e',
              status: 200,
              contentHash: '4'.repeat(64),
              observedAt,
            }
            const deps: ExecutionProgramDependencies = {
              brokerStateCache: {
                record: () => Effect.void,
                invalidate: Effect.void,
                take: () => Effect.succeed(cachedBrokerStateFixture(account, [heldPosition], heldOrders)),
              },
              verifyBrokerStateVersion: () => Effect.succeed(null),
              brokerRead: submissionProjectionFixture({
                account: Effect.succeed({ value: account, evidence: readEvidence }),
                accountConfiguration: Effect.die('unused'),
                assetBySymbol: (symbol) =>
                  Effect.succeed({
                    value: {
                      ...brokerAssetFixture(symbol, observedAt),
                      equityShort: { marginable: true, shortable: true, easyToBorrow: true },
                    },
                    evidence: readEvidence,
                  }),
                positions: Effect.succeed({ value: [heldPosition], evidence: readEvidence }),
                orders: () => Effect.succeed({ value: heldOrders, evidence: readEvidence }),
                orderById: () => Effect.die('unused'),
                orderByClientId: () => Effect.die('unused'),
                feeActivities: () => Effect.die('unused'),
                fillActivities: () => Effect.die('unused'),
                marketCalendar: () => Effect.die('unused'),
              }),
              brokerMutation: {
                submit: () => Effect.die('unused'),
                cancel: () => Effect.die('unused'),
              },
              intentStore: {
                read: () =>
                  Effect.succeed(
                    Option.some({
                      intent: { ...intent, state: IntentState.IoStarted },
                      decision: {
                        schemaVersion: 'bayn.paper-risk-decision.v1',
                        decisionId: '6'.repeat(64),
                        inputHash: '7'.repeat(64),
                        intentId,
                        policyHash: v8PolicyHash,
                        outcome: RiskOutcome.Approved,
                        reasonCodes: [],
                        decidedAt: observedAt,
                        expiresAt: '2026-12-29T18:00:00.000Z',
                      },
                      stateVersion: 1,
                      updatedAt: observedAt,
                    }),
                  ),
              } as unknown as ExecutionProgramDependencies['intentStore'],
              mutationStore: {
                authorizeSubmit: () => Effect.void,
              } as unknown as ExecutionProgramDependencies['mutationStore'],
              writerFence: { check: Effect.void, transaction: (effect) => effect },
              riskPolicy: v8Policy,
              readFinalExecutionRiskContext: (at, committedTripleRiskIntentId) =>
                readFinalExecutionRiskContext(sql, accountId, at, undefined, committedTripleRiskIntentId),
              persistedCapitalGrants: {
                lockForSubmit: () => Effect.die('unused'),
                read: () => Effect.die('unused'),
              },
              currentUtcInstant: Effect.succeed(observedAt),
              entrySubmitExpiresAt: '2026-12-29T18:00:00.000Z',
              closeSubmitExpiresAt: '2026-12-29T18:00:00.000Z',
            }

            // Only a session halt for this account on this New York day may latch.
            yield* sql`INSERT INTO intents (
              intent_id, account_id, symbol, cycle_id, authority_generation_hash, decision_hash, policy_hash
            ) SELECT 'other-intent', 'other-account', symbol, cycle_id,
              authority_generation_hash, decision_hash, policy_hash FROM intents WHERE intent_id = ${intentId}`
            yield* sql`INSERT INTO mutation_events VALUES
              ('other-intent', '2026-12-29T14:30Z', 'SUBMIT_DENIED', 'SESSION_DRAWDOWN_HALTED'),
              (${intentId}, '2026-12-29T04:59:59Z', 'SUBMIT_DENIED', 'SESSION_DRAWDOWN_HALTED'),
              (${intentId}, '2026-12-29T17:20:00.001Z', 'SUBMIT_DENIED', 'SESSION_DRAWDOWN_HALTED'),
              (${intentId}, '2026-12-29T15:30Z', 'SUBMIT_DENIED', 'DRAWDOWN_EXCEEDED')`

            // ON decision admits the 500bp entry.
            yield* setDocument(validDocument())
            let onPosts = 0
            const onExit = yield* authorizeFinalBrokerSubmit(
              authority,
              intent,
              Effect.sync(() => {
                onPosts += 1
              }),
              deps,
            ).pipe(Effect.exit)
            expect(Exit.isSuccess(onExit)).toBe(true)
            expect(onPosts).toBe(1)

            // In the same New York session, a 4% loss off the recovered account's
            // prior high must still block this otherwise admissible PAPER order.
            yield* sql`INSERT INTO valuations VALUES
              ('high', ${accountId}, '2026-12-29T15:00:00Z', 102000000000),
              ('dip', ${accountId}, '2026-12-29T15:01:00Z', 97920000000)`
            const halted = yield* authorizeFinalBrokerSubmit(
              authority,
              intent,
              Effect.sync(() => {
                onPosts += 1
              }),
              deps,
            ).pipe(Effect.exit)
            expect(onPosts).toBe(1)
            expect(Exit.isFailure(halted)).toBe(true)
            if (Exit.isFailure(halted))
              expect(Cause.squash(halted.cause)).toMatchObject({
                _tag: 'SessionDrawdownHalted',
                limitBps: 400,
                observedBpsFloor: 400,
              })
            yield* sql`DELETE FROM valuations WHERE valuation_id IN ('high','dip')`

            // OFF decision rejects the exact same entry at 375bp baseline.
            const offDoc = validDocument()
            delete offDoc.strategyDecision.featureFlags
            yield* setDocument(offDoc)
            let offPosts = 0
            const offExit = yield* authorizeFinalBrokerSubmit(
              authority,
              intent,
              Effect.sync(() => {
                offPosts += 1
              }),
              deps,
            ).pipe(Effect.exit)
            expect(Exit.isFailure(offExit)).toBe(true)
            if (Exit.isFailure(offExit)) {
              const squashed = Cause.squash(offExit.cause)
              expect(squashed).toMatchObject({ _tag: 'ProjectedEntryRiskExceeded', budget: 'open' })
            }
            expect(offPosts).toBe(0)

            // V60 order-flow successor hash must preserve both 3x risk binding and exact-leg short bid reference.
            const orderFlowDoc = (featureFlags?: Record<string, unknown>, referencePriceMicros = '100000000') => {
              const doc = validDocument()
              doc.strategyDecision.evidence.observation.protocol.equityPolicyHash = v60OrderFlowEquityPolicyHash
              doc.deltaRisk[0]!.facts.state.referencePriceMicros = referencePriceMicros
              if (featureFlags === undefined) delete doc.strategyDecision.featureFlags
              else doc.strategyDecision.featureFlags = featureFlags
              return doc
            }

            // LONG 3x with xenonObservedRanking=false and true both read true and pass 500bp final submit fence.
            for (const observedRanking of [false, true]) {
              const flags = formatRecordedEntryFeatureFlags(
                resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonObservedRanking: observedRanking }),
              )
              yield* setDocument(orderFlowDoc(flags, '100000000'))
              expect(yield* readFlag()).toEqual({
                dayStartEquityMicros: '100000000000',
                peakEquityMicros: '100000000000',
                dailyTradedNotionalMicros: '0',
                sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
                committedXenonTripleRisk: true,
                committedEntryReferencePriceMicros: '100000000',
              })
              let flowPosts = 0
              const flowExit = yield* authorizeFinalBrokerSubmit(
                authority,
                intent,
                Effect.sync(() => {
                  flowPosts += 1
                }),
                deps,
              ).pipe(Effect.exit)
              expect(Exit.isSuccess(flowExit), `v60_order_flow LONG 3x observedRanking=${observedRanking}`).toBe(true)
              expect(flowPosts).toBe(1)
            }

            // SHORT 1x and 3x EquityShortBracket must recover committed bid reference under v60_order_flow.
            const shortIntent: Intent = {
              ...intent,
              clientOrderId: 'v60-flow-short-e2e',
              side: OrderSide.Sell,
              limitPriceMicros: '99500000',
              notionalLimitMicros: '99500000',
              protection: {
                _tag: 'EquityShortBracket',
                profitLimitPriceMicros: '95000000',
                stopPriceMicros: '100500000',
                stopLimitPriceMicros: '101000000',
              },
            }
            const shortDeps: ExecutionProgramDependencies = {
              ...deps,
              brokerRead: submissionProjectionFixture({
                account: Effect.succeed({ value: account, evidence: readEvidence }),
                accountConfiguration: Effect.succeed({
                  value: {
                    schemaVersion: accountConfigurationObservationSchemaVersion,
                    source: accountConfigurationObservationSource,
                    requestHash: 'b'.repeat(64),
                    fractionalTrading: true,
                    noShorting: false,
                    observedAt,
                    normalizedResponseHash: 'c'.repeat(64),
                  },
                  evidence: readEvidence,
                }),
                assetBySymbol: (symbol) =>
                  Effect.succeed({
                    value: {
                      ...brokerAssetFixture(symbol, observedAt),
                      equityShort: { marginable: true, shortable: true, easyToBorrow: true },
                    },
                    evidence: readEvidence,
                  }),
                positions: Effect.succeed({ value: [heldPosition], evidence: readEvidence }),
                orders: () => Effect.succeed({ value: heldOrders, evidence: readEvidence }),
                orderById: () => Effect.die('unused'),
                orderByClientId: () => Effect.die('unused'),
                feeActivities: () => Effect.die('unused'),
                fillActivities: () => Effect.die('unused'),
                marketCalendar: () => Effect.die('unused'),
              }),
              intentStore: {
                read: () =>
                  Effect.succeed(
                    Option.some({
                      intent: { ...shortIntent, state: IntentState.IoStarted },
                      decision: {
                        schemaVersion: 'bayn.paper-risk-decision.v1',
                        decisionId: '6'.repeat(64),
                        inputHash: '7'.repeat(64),
                        intentId,
                        policyHash: v8PolicyHash,
                        outcome: RiskOutcome.Approved,
                        reasonCodes: [],
                        decidedAt: observedAt,
                        expiresAt: '2026-12-29T18:00:00.000Z',
                      },
                      stateVersion: 1,
                      updatedAt: observedAt,
                    }),
                  ),
              } as unknown as ExecutionProgramDependencies['intentStore'],
            }
            const regularEquityCloseAt = '2026-12-29T21:00:00.000Z'
            const shortCases: readonly [string, Record<string, unknown> | undefined, boolean][] = [
              ['SHORT 1x', undefined, false],
              [
                'SHORT 3x',
                formatRecordedEntryFeatureFlags(
                  resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonObservedRanking: true }),
                ),
                true,
              ],
            ]
            for (const [label, flags, expectSuccess] of shortCases) {
              yield* setDocument(orderFlowDoc(flags, '100000000'))
              expect(yield* readFlag(), label).toEqual({
                dayStartEquityMicros: '100000000000',
                peakEquityMicros: '100000000000',
                dailyTradedNotionalMicros: '0',
                sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
                committedXenonTripleRisk: expectSuccess,
                committedEntryReferencePriceMicros: '100000000',
              })
              let shortPosts = 0
              const shortExit = yield* authorizeFinalBrokerSubmit(
                authority,
                shortIntent,
                Effect.sync(() => {
                  shortPosts += 1
                }),
                shortDeps,
                undefined,
                undefined,
                regularEquityCloseAt,
              ).pipe(Effect.exit)
              if (expectSuccess) {
                expect(Exit.isSuccess(shortExit), label).toBe(true)
                expect(shortPosts).toBe(1)
              } else {
                expect(Exit.isFailure(shortExit), label).toBe(true)
                if (Exit.isFailure(shortExit)) {
                  expect(Cause.squash(shortExit.cause)).toMatchObject({
                    _tag: 'ProjectedEntryRiskExceeded',
                    budget: 'open',
                  })
                }
                expect(shortPosts).toBe(0)
              }
            }

            // Adverse checks: v59 hash on v60 or v59, unknown hash, and swapped deltaRisk order all fail closed.
            const adverseFlowDocs: readonly [string, () => TestDecisionDocument][] = [
              [
                'v59 equityPolicyHash under v60',
                () => {
                  const doc = orderFlowDoc(
                    formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })),
                  )
                  doc.strategyDecision.evidence.observation.protocol.equityPolicyHash = v59EquityPolicyHash
                  return doc
                },
              ],
              [
                'v59 equityPolicyHash under v59',
                () => {
                  const doc = orderFlowDoc(
                    formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })),
                  )
                  doc.strategyDecision.evidence.observation.protocol.schemaVersion = 'bayn.jev.protocol.v59'
                  doc.strategyDecision.evidence.observation.protocol.equityPolicyHash = v59EquityPolicyHash
                  return doc
                },
              ],
              [
                'unknown equityPolicyHash under v60',
                () => {
                  const doc = orderFlowDoc(
                    formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })),
                  )
                  doc.strategyDecision.evidence.observation.protocol.equityPolicyHash = 'e'.repeat(64)
                  return doc
                },
              ],
              [
                'swapped deltaRisk order under v60_order_flow',
                () => {
                  const doc = orderFlowDoc(
                    formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })),
                  )
                  doc.orderedIntentIds.unshift('9'.repeat(64))
                  doc.deltaRisk.unshift({
                    evaluation: { decision: { intentId: '9'.repeat(64), outcome: RiskOutcome.Approved } },
                    facts: { state: { referencePriceMicros: '50000000' } },
                  })
                  doc.deltaRisk.reverse()
                  return doc
                },
              ],
            ]
            for (const [label, makeDoc] of adverseFlowDocs) {
              yield* setDocument(makeDoc())
              const ctx = yield* readFlag()
              expect(ctx.committedXenonTripleRisk, label).toBe(false)
              expect(ctx.committedEntryReferencePriceMicros, label).toBeUndefined()
              let posts = 0
              const exit = yield* authorizeFinalBrokerSubmit(
                authority,
                shortIntent,
                Effect.sync(() => {
                  posts += 1
                }),
                shortDeps,
                undefined,
                undefined,
                regularEquityCloseAt,
              ).pipe(Effect.exit)
              expect(Exit.isFailure(exit), label).toBe(true)
              if (Exit.isFailure(exit)) {
                expect(Cause.squash(exit.cause)).toMatchObject({ _tag: 'EntryProtectionUnverified' })
              }
              expect(posts).toBe(0)
            }

            // A breach seen only during a submit can recover before the next
            // valuation. A new authorization must still honor its denial.
            yield* sql`INSERT INTO intents (
              intent_id, account_id, symbol, cycle_id, authority_generation_hash, decision_hash, policy_hash
            ) SELECT 'previous', account_id, symbol, cycle_id,
              authority_generation_hash, decision_hash, policy_hash FROM intents WHERE intent_id = ${intentId}`
            yield* sql`INSERT INTO mutation_events VALUES
              ('previous', ${observedAt}::timestamptz, 'SUBMIT_DENIED', 'SESSION_DRAWDOWN_HALTED')`
            yield* setDocument(validDocument())
            const restart = yield* authorizeFinalBrokerSubmit(
              authority,
              intent,
              Effect.sync(() => {
                onPosts += 1
              }),
              deps,
            ).pipe(Effect.exit)
            expect(onPosts).toBe(1)
            expect(Exit.isFailure(restart)).toBe(true)
            if (Exit.isFailure(restart))
              expect(Cause.squash(restart.cause)).toMatchObject({ _tag: 'SessionDrawdownHalted' })
          }),
        )
      }),
    )
  })

  test('readReconciliationRiskContext returns sessionDrawdown and never latches on PROJECTED_ENTRY_RISK_EXCEEDED', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE valuations (
              valuation_id text PRIMARY KEY, account_id text NOT NULL, as_of timestamptz NOT NULL,
              equity_micros numeric NOT NULL
            ) ON COMMIT DROP`
            yield* createUnprojectedCloseMetadata(sql)
            yield* sql`CREATE TEMP TABLE accounting_transactions (
              account_id text NOT NULL, occurred_at timestamptz NOT NULL, notional_micros numeric NOT NULL
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE authority_state (
              singleton boolean PRIMARY KEY,
              schema_version text,
              generation_hash text,
              maximum text,
              effective text,
              kill_state text,
              reason text,
              version bigint,
              updated_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE intents (
              intent_id text PRIMARY KEY,
              account_id text NOT NULL
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE mutation_events (
              intent_id text NOT NULL,
              occurred_at timestamptz NOT NULL,
              event_type text NOT NULL,
              denial_reason text
            ) ON COMMIT DROP`
            yield* sql`SET LOCAL search_path TO pg_temp, public`

            const accountId = 'paper-rc-account'
            const reconciledAt = '2026-12-30T16:00:00.000Z'
            yield* sql`INSERT INTO valuations VALUES
              ('v1', ${accountId}, '2026-12-30T14:30:00.000Z', 100000000000),
              ('v2', ${accountId}, '2026-12-30T15:30:00.000Z', 98000000000)`
            yield* sql`INSERT INTO intents VALUES ('i1', ${accountId})`
            // A projected refusal MUST NOT latch priorDenial.
            yield* sql`INSERT INTO mutation_events VALUES
              ('i1', '2026-12-30T15:45:00.000Z', 'SUBMIT_DENIED', 'PROJECTED_ENTRY_RISK_EXCEEDED')`
            const clock = { now: sql`${reconciledAt}::timestamptz` }
            const afterProjected = yield* readReconciliationRiskContext(sql, clock, accountId, reconciledAt, 0)
            expect(afterProjected.sessionDrawdown).toEqual({
              highWaterEquityMicros: '100000000000',
              maxDrawdownBpsFloor: 200,
              priorDenial: false,
            })
            // A real SESSION_DRAWDOWN_HALTED denial latches priorDenial.
            yield* sql`INSERT INTO mutation_events VALUES
              ('i1', '2026-12-30T15:50:00.000Z', 'SUBMIT_DENIED', 'SESSION_DRAWDOWN_HALTED')`
            const afterHalt = yield* readReconciliationRiskContext(sql, clock, accountId, reconciledAt, 0)
            expect(afterHalt.sessionDrawdown).toEqual({
              highWaterEquityMicros: '100000000000',
              maxDrawdownBpsFloor: 200,
              priorDenial: true,
            })
          }),
        )
      }),
    )
  })
})
