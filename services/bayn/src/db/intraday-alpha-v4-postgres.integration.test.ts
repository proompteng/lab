import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, Exit, Layer, ManagedRuntime, Option, Redacted, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  makeCycleDraft,
  makeCycleIdentity,
  makeExecutionCalendarObservation,
  makeIntradayCycleWindow,
} from '../cycle/construction'
import { CycleState, type AutonomousCycle } from '../cycle/model'
import { DecisionConstruction } from '../decision-construction'
import { operationalError } from '../errors'
import {
  Authority,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
} from '../execution/contracts'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { IntentStore } from '../execution/intents/domain'
import { IntentStoreLive } from '../execution/intents/postgres'
import { legacyCycleClosureSchemaVersion } from '../execution/legacy-wire'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { makeIntradayAlphaRuntime } from '../intraday-replay/strategy'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { EntryInferenceJournal } from '../jev/entry-inference'
import { JevEvaluationStore } from '../jev/evaluation'
import { decideJevExit, JevExitReason } from '../jev/exit'
import { currentProtectionEvidenceVersion, decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { decodeJevProtocol, defaultJevProtocolDocument } from '../jev/protocol'
import { jevPricingQuery } from '../jev/runtime'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import {
  intradayAlphaTrailingBaselineSchemaVersion,
  pureEtfCheckpointMinutes,
  type IntradayAlphaTrailingBaseline,
} from '../market-data/intraday/trailing-baseline'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import {
  NativeAlphaBaselinePreparation,
  reproduceAlphaBaselinePreparation,
} from '../observe-composition/alpha-baseline-preparation'
import { preparedAlphaBaselineFixture } from '../observe-composition/alpha-baseline-preparation.test-support'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import {
  buildMutationShadowCycleDecision,
  prepareClosingExecutionCycleDecision,
} from '../observe-composition/decision-builder'
import { prepareObserveStartup } from '../observe-composition/startup'
import { IsoDateSchema } from '../schemas'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { IntradayAlphaPhase } from '../strategy/intraday-alpha/constants'
import { decideIntradayAlphaEntry } from '../strategy/intraday-alpha/decision'
import { makeOwnedIntradayAlphaObservation } from '../strategy/intraday-alpha/observation'
import {
  decodeIntradayAlphaV4Policy,
  decodePureEtfPolicy,
  intradayAlphaStrategyIdentity,
  intradayAlphaV4CandidateSymbols,
  makeIntradayAlphaV4Policy,
  makePureEtfPolicy,
} from '../strategy/intraday-alpha/policy'
import { makeAlphaStreamingSnapshot, makeFlatAlphaPortfolio } from '../strategy/intraday-alpha/test-support'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { makeCandidateObservationStore } from './candidate-observation-postgres'
import { ExecutionCycleClosureStore, makeExecutionCycleClosure } from './execution-cycle-closure'
import { ExecutionCycleClosureStoreLive } from './execution-cycle-closure-postgres'
import { makeJevPositionStore } from './jev-position-postgres'
import { PostgresClientLive } from './postgres-client'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const protocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
const v4Policy = Result.getOrThrow(decodeIntradayAlphaV4Policy(makeIntradayAlphaV4Policy(protocol)))
const v3Policy = Result.getOrThrow(decodePureEtfPolicy(makePureEtfPolicy(protocol)))
const v4Identity = Result.getOrThrow(intradayAlphaStrategyIdentity(v4Policy))
const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-09-04')
const priorDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-09-03')
const accountId = 'alpha-v4-pg-test-account'
const cycleId = '1'.repeat(64)
const peerCycleId = '2'.repeat(64)
const entryDecisionHash = '3'.repeat(64)
const strategyDecisionHash = '4'.repeat(64)
const authorityGenerationHash = '5'.repeat(64)
const policyHash = '6'.repeat(64)
const intentId = '7'.repeat(64)
const fillEventId = '9'.repeat(64)
const observedAt = '2026-09-04T14:00:05.000Z'
const occurredAt = '2026-09-04T14:00:04.000Z'

const makeV4Baseline = (): IntradayAlphaTrailingBaseline => ({
  schemaVersion: intradayAlphaTrailingBaselineSchemaVersion,
  sessionDate,
  lookbackSessions: 14,
  latestPriorSessionDate: priorDate,
  symbols: Object.fromEntries(
    intradayAlphaV4CandidateSymbols.map((symbol) => [
      symbol,
      {
        priorSessions: 14,
        prevClose: symbol === 'QQQ' ? 500 : symbol === 'SMH' ? 250 : 140,
        prev2Close: symbol === 'QQQ' ? 498 : symbol === 'SMH' ? 249 : 140,
        atr14Ratio: symbol === 'QQQ' ? 0.015 : symbol === 'SMH' ? 0.025 : 0.04,
        ...(symbol === 'QQQ' || symbol === 'SMH'
          ? {
              avgSwingByCheckpoint: Object.fromEntries(
                pureEtfCheckpointMinutes.map((cp) => [String(cp), symbol === 'QQQ' ? 0.004 : 0.006]),
              ),
            }
          : {}),
      },
    ]),
  ),
})

const makeV4NoiseEntryTarget = () => {
  const { snapshot, observedAt: entryAt } = makeAlphaStreamingSnapshot({
    minutesFromOpen: 30,
    policy: v4Policy,
    profiles: {
      QQQ: { basePrice: 500, endReturnBps: 100 },
      SMH: { basePrice: 250, endReturnBps: 100 },
    },
    quoteSpreadBps: 6,
  })
  const portfolio = makeFlatAlphaPortfolio(entryAt, '93000000000', '372000000000', accountId)
  const owned = Result.getOrThrow(
    makeOwnedIntradayAlphaObservation({
      schemaVersion: 'bayn.intraday-alpha-observation.v4',
      cycleId,
      authorityGenerationHash,
      protocol,
      portfolio,
      trailingBaseline: makeV4Baseline(),
      equityShortEligibility: Object.fromEntries(
        intradayAlphaV4CandidateSymbols.map((symbol) => [symbol, shortEligibilityFixture(accountId, symbol, entryAt)]),
      ),
      snapshot,
    }),
  )
  const target = Result.getOrThrow(
    decideIntradayAlphaEntry(
      {
        schemaVersion: 'bayn.intraday-alpha-evidence.v2',
        observation: owned.payload,
        morningOrbTakenSymbols: [],
        middayReversionCompleted: false,
        noiseAreaTakenSymbols: [],
        catalystVetos: [],
        decidedAt: entryAt,
      },
      v4Policy,
    ),
  )
  return { target, portfolio }
}

describePostgres('IntradayAlphaV4 PostgreSQL integration proof (connection-local temp tables)', () => {
  const runtime = ManagedRuntime.make(
    PostgresClientLive({
      operationTimeoutMs: 5000,
      postgres: {
        url: Redacted.make(baynTestPostgresUrl ?? 'postgresql://unused/unused'),
        tls: false,
        caPath: '/unused',
      },
    }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
  beforeAll(() => runtime.runPromise(Effect.void))
  afterAll(() => runtime.dispose())

  const withTempSchema = <A>(run: (sql: PgClient.PgClient) => Effect.Effect<A, unknown, PgClient.PgClient>) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE autonomous_cycles (
              cycle_id text PRIMARY KEY, schema_version text, identity_schema_version text, strategy_name text,
              strategy_protocol_hash text, qualification_run_id text, account_id text, execution_policy_hash text,
              execution_calendar_schema_version text, execution_calendar_source text, execution_calendar_hash text,
              execution_session_date text, execution_close_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text, decision_hash text, document jsonb
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE intraday_candidate_observations (
              content_hash text, cycle_id text, observed_at timestamptz, payload jsonb
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE reconciliations (
              reconciliation_id text PRIMARY KEY, account_id text, expected_hash text, observed_hash text,
              content_hash text, status text, discrepancies jsonb, reconciled_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE intents (
              intent_id text PRIMARY KEY, cycle_id text, account_id text, strategy_name text,
              decision_hash text, policy_hash text, authority_generation_hash text, symbol text, side text,
              quantity_atoms numeric, client_order_id text, protection jsonb, state text,
              terminal_outcome text, updated_at timestamptz, created_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE broker_events (
              event_id text PRIMARY KEY, occurred_at timestamptz, observed_at timestamptz,
              source_sequence bigint, content_hash text
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE orders (
              broker_order_id text, account_id text, intent_id text, symbol text, side text,
              order_type text, time_in_force text, stop_price_micros numeric, limit_price_micros numeric,
              quantity_atoms numeric, filled_quantity_atoms numeric, parent_broker_order_id text,
              client_order_id text, status text, event_id text PRIMARY KEY
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE fills (
              fill_id text PRIMARY KEY, schema_version text, event_id text, account_id text, intent_id text,
              broker_order_id text, client_order_id text, symbol text, side text,
              quantity_atoms numeric, price_atoms numeric, fee_micros numeric
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE accounting_transactions (
              broker_event_id text, intent_id text, account_id text, symbol text, side text,
              quantity_atoms numeric, price_atoms numeric, fee_micros numeric,
              quantity_delta_atoms numeric, cost_basis_delta_micros numeric, occurred_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE accounting_receipts (
              broker_event_id text PRIMARY KEY, intent_id text, recorded_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE broker_inventory_debits (
              account_id text, symbol text, quantity_atoms numeric, cost_basis_micros numeric,
              posted boolean, effective_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE jev_be30_commands (
              intent_id text, account_id text, command jsonb, command_hash text, admitted_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE native_protection_cancel_commands (
              intent_id text, account_id text, broker_order_id text, requested_at timestamptz,
              exit_target jsonb, reanchor boolean NOT NULL DEFAULT false
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE native_protection_cancel_receipts (
              intent_id text, account_id text, broker_order_id text, requested_at timestamptz,
              request_hash text, request_id text, response_status integer,
              response_content_hash text, observed_at timestamptz, routing text
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_paper_closures (
              cycle_id text PRIMARY KEY, document jsonb, created_at timestamptz, expires_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_paper_close_replans (
              content_hash text PRIMARY KEY, cycle_id text, document jsonb,
              created_at timestamptz, expires_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE OR REPLACE FUNCTION public.execution_account_commit_now(text)
              RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT '2026-09-04T14:00:10.000Z'::timestamptz $$`
            const out = yield* run(sql)
            yield* sql`DROP FUNCTION IF EXISTS public.execution_account_commit_now(text)`
            return out
          }),
        )
      }),
    )

  test('verifyJevPortfolioSources / makeJevPositionStore accepts v4 entries and rejects unknown schema, tampered exitPolicy, or missing receipt (#4990783599)', async () => {
    const { target, portfolio } = makeV4NoiseEntryTarget()
    await withTempSchema((sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO autonomous_cycles VALUES (
          ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev',
          ${v4Identity.protocolHash}, ${'a'.repeat(64)}, ${accountId}, ${policyHash},
          'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${'b'.repeat(64)},
          ${sessionDate}, '2026-09-04T20:00:00.000Z'
        )`
        const fill = {
          schemaVersion: 'bayn.fill.v2' as const,
          accountId,
          fillId: 'fill-v4-1',
          brokerOrderId: 'order-v4-1',
          clientOrderId: 'client-v4-1',
          intentId,
          symbol: 'QQQ',
          side: OrderSide.Buy,
          quantityAtoms: '1000000000',
          priceAtoms: '502000000000',
          feeMicros: '0',
          occurredAt,
        }
        const entryCostMicros = '502000000'
        const material = {
          account: portfolio.brokerState.account,
          positions: [
            {
              schemaVersion: 'bayn.position.v2' as const,
              accountId,
              symbol: 'QQQ',
              quantityAtoms: fill.quantityAtoms,
              averageEntryPriceMicros: entryCostMicros,
              costBasisMicros: entryCostMicros,
              marketPriceMicros: entryCostMicros,
              marketValueMicros: entryCostMicros,
              unrealizedPnlMicros: '0',
              observedAt,
            },
          ],
          positionsObservedAt: observedAt,
          orders: [
            {
              schemaVersion: 'bayn.order.v3' as const,
              accountId,
              brokerOrderId: fill.brokerOrderId,
              clientOrderId: fill.clientOrderId,
              intentId,
              symbol: 'QQQ',
              side: OrderSide.Buy,
              orderType: OrderType.Limit,
              timeInForce: TimeInForce.Day,
              quantityAtoms: fill.quantityAtoms,
              filledQuantityAtoms: fill.quantityAtoms,
              limitPriceMicros: entryCostMicros,
              status: OrderStatus.Filled,
              observedAt,
            },
          ],
          ordersObservedAt: observedAt,
          accountingHash: portfolio.brokerState.accountingHash,
        }
        const stateHash = Result.getOrThrow(reconciledStateHash(material))
        const { contentHash: _oldHash, reconciliationId: _oldId, ...receipt } = portfolio.brokerState.reconciliation
        const baseReceipt = {
          ...receipt,
          reconciledAt: observedAt,
          expectedHash: stateHash,
          observedHash: stateHash,
        }
        const recId = Result.getOrThrow(canonicalHashV1Result(baseReceipt))
        const recHash = Result.getOrThrow(canonicalHashV1Result({ ...baseReceipt, reconciliationId: recId }))
        const brokerState = {
          ...material,
          unknownOrderCount: 0,
          reconciliation: { ...baseReceipt, reconciliationId: recId, contentHash: recHash },
        }

        yield* sql`INSERT INTO reconciliations VALUES (
          ${recId}, ${accountId}, ${stateHash}, ${stateHash}, ${recHash}, 'EXACT', '[]'::jsonb, ${observedAt}::timestamptz
        )`
        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
          ${cycleId}, ${entryDecisionHash}, ${sql.json({
            createdAt: occurredAt,
            orderedIntentIds: [intentId],
            bindings: {
              accountId,
              strategyDecisionHash,
              authorityGenerationHash,
            },
            strategyDecision: {
              schemaVersion: target.schemaVersion,
              phase: target.phase,
              selectedSymbols: target.selectedSymbols,
              exitPolicy: target.exitPolicy,
            },
          })}
        )`
        yield* sql`INSERT INTO intents VALUES (
          ${intentId}, ${cycleId}, ${accountId}, 'jev', ${strategyDecisionHash}, ${policyHash},
          ${authorityGenerationHash}, 'QQQ', 'BUY', 1000000000, 'client-v4-1', NULL,
          'TERMINAL', 'FILLED', ${occurredAt}::timestamptz, ${occurredAt}::timestamptz
        )`
        yield* sql`INSERT INTO broker_events VALUES (
          ${fillEventId}, ${occurredAt}::timestamptz, ${occurredAt}::timestamptz, 1, ${'c'.repeat(64)}
        )`
        yield* sql`INSERT INTO fills VALUES (
          ${fill.fillId}, ${fill.schemaVersion}, ${fillEventId}, ${accountId}, ${intentId},
          ${fill.brokerOrderId}, ${fill.clientOrderId}, 'QQQ', 'BUY', 1000000000, 502000000000, 0
        )`
        yield* sql`INSERT INTO accounting_transactions VALUES (
          ${fillEventId}, ${intentId}, ${accountId}, 'QQQ', 'BUY',
          1000000000, 502000000000, 0, 1000000000, 502000000, ${occurredAt}::timestamptz
        )`
        yield* sql`INSERT INTO accounting_receipts VALUES (
          ${fillEventId}, ${intentId}, ${occurredAt}::timestamptz
        )`

        const store = yield* makeJevPositionStore
        const verified = yield* store.read({
          cycleId,
          entryDecisionHash,
          brokerState,
          managedSymbol: 'QQQ',
        })
        expect(verified.purpose).toBe(JevPurpose.Manage)
        expect(verified.entryDecisionHash).toBe(entryDecisionHash)

        // Negative control 1: unknown target schema version fails verification.
        yield* sql`UPDATE autonomous_cycle_shadow_decisions
          SET document = jsonb_set(document, '{strategyDecision,schemaVersion}', '"bayn.intraday-alpha-target.v99"')
          WHERE cycle_id = ${cycleId}`
        const badSchema = yield* store
          .read({ cycleId, entryDecisionHash, brokerState, managedSymbol: 'QQQ' })
          .pipe(Effect.exit)
        expect(Exit.isFailure(badSchema)).toBe(true)
        if (Exit.isFailure(badSchema)) {
          expect(Cause.pretty(badSchema.cause)).toContain('Accounted Jev position evidence could not be verified')
        }
        yield* sql`UPDATE autonomous_cycle_shadow_decisions
          SET document = jsonb_set(document, '{strategyDecision,schemaVersion}', '"bayn.intraday-alpha-target.v4"')
          WHERE cycle_id = ${cycleId}`

        // Negative control 2: tampered exitPolicy fails verification.
        yield* sql`UPDATE autonomous_cycle_shadow_decisions
          SET document = jsonb_set(document, '{strategyDecision,exitPolicy,maximumHoldingMinutes}', '10')
          WHERE cycle_id = ${cycleId}`
        const badPolicy = yield* store
          .read({ cycleId, entryDecisionHash, brokerState, managedSymbol: 'QQQ' })
          .pipe(Effect.exit)
        expect(Exit.isFailure(badPolicy)).toBe(true)
        yield* sql`UPDATE autonomous_cycle_shadow_decisions
          SET document = jsonb_set(document, '{strategyDecision,exitPolicy}', ${sql.json(target.exitPolicy)})
          WHERE cycle_id = ${cycleId}`

        // Negative control 3: missing accounting receipt fails verification.
        yield* sql`DELETE FROM accounting_receipts WHERE broker_event_id = ${fillEventId}`
        const missingReceipt = yield* store
          .read({ cycleId, entryDecisionHash, brokerState, managedSymbol: 'QQQ' })
          .pipe(Effect.exit)
        expect(Exit.isFailure(missingReceipt)).toBe(true)
      }),
    )
  })

  test('readIntradayAlphaSessionState latches v4 NOISE_AREA_TREND and MIDDAY_REVERSION across cycles with negative controls (#4990783603)', async () => {
    await withTempSchema((sql) =>
      Effect.gen(function* () {
        const otherHash = 'd'.repeat(64)
        yield* sql`INSERT INTO autonomous_cycles VALUES
          (${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev',
            ${v4Identity.protocolHash}, ${'a'.repeat(64)}, ${accountId}, ${policyHash},
            'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${'b'.repeat(64)},
            ${sessionDate}, '2026-09-04T20:00:00.000Z'),
          (${peerCycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev',
            ${v4Identity.protocolHash}, ${'a'.repeat(64)}, ${accountId}, ${policyHash},
            'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${'b'.repeat(64)},
            ${'2026-09-03'}, '2026-09-03T20:00:00.000Z'),
          (${'e'.repeat(64)}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev',
            ${otherHash}, ${'a'.repeat(64)}, ${accountId}, ${policyHash},
            'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${'b'.repeat(64)},
            ${sessionDate}, '2026-09-04T20:00:00.000Z')`

        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
          ${cycleId}, ${'1'.repeat(64)}, ${sql.json({
            orderedIntentIds: [intentId],
            strategyDecision: {
              schemaVersion: 'bayn.intraday-alpha-target.v4',
              phase: IntradayAlphaPhase.NoiseAreaTrend,
              selectedSymbols: ['QQQ'],
            },
          })}
        )`
        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
          ${cycleId}, ${'2'.repeat(64)}, ${sql.json({
            orderedIntentIds: [],
            strategyDecision: {
              schemaVersion: 'bayn.intraday-alpha-target.v4',
              phase: IntradayAlphaPhase.NoiseAreaTrend,
              selectedSymbols: ['SMH'],
            },
          })}
        )`
        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES
          (${peerCycleId}, ${'3'.repeat(64)}, ${sql.json({
            orderedIntentIds: [intentId],
            strategyDecision: {
              schemaVersion: 'bayn.intraday-alpha-target.v4',
              phase: IntradayAlphaPhase.MiddayReversion,
              selectedSymbols: ['AMD', 'WDC'],
            },
          })}),
          (${'e'.repeat(64)}, ${'4'.repeat(64)}, ${sql.json({
            orderedIntentIds: [intentId],
            strategyDecision: {
              schemaVersion: 'bayn.intraday-alpha-target.v4',
              phase: IntradayAlphaPhase.MiddayReversion,
              selectedSymbols: ['MU', 'COHR'],
            },
          })})`

        const store = yield* makeCandidateObservationStore
        expect(
          yield* store.readIntradayAlphaSessionState({
            cycleId,
            accountId,
            sessionDate,
            strategyProtocolHash: v4Identity.protocolHash,
          }),
        ).toEqual({
          morningOrbTakenSymbols: [],
          middayReversionCompleted: false,
          noiseAreaTakenSymbols: ['QQQ'],
        })

        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
          ${cycleId}, ${'5'.repeat(64)}, ${sql.json({
            orderedIntentIds: [intentId],
            strategyDecision: {
              schemaVersion: 'bayn.intraday-alpha-target.v4',
              phase: IntradayAlphaPhase.MiddayReversion,
              selectedSymbols: ['AMD', 'COHR', 'LITE', 'MRVL', 'MU', 'WDC'],
            },
          })}
        )`
        expect(
          yield* store.readIntradayAlphaSessionState({
            cycleId,
            accountId,
            sessionDate,
            strategyProtocolHash: v4Identity.protocolHash,
          }),
        ).toEqual({
          morningOrbTakenSymbols: [],
          middayReversionCompleted: true,
          noiseAreaTakenSymbols: ['QQQ'],
        })
      }),
    )
  })

  test('latestJevWindowEnd isolates bayn.intraday-alpha-observation.v4 from v1 and v3 windows (#4990783606)', async () => {
    await withTempSchema((sql) =>
      Effect.gen(function* () {
        const v1End = '2026-09-04T14:01:00.000Z'
        const v3End = '2026-09-04T14:30:00.000Z'
        const v4End = '2026-09-04T15:00:00.000Z'
        yield* sql`INSERT INTO autonomous_cycles VALUES
          (${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev',
            ${v4Identity.protocolHash}, ${'a'.repeat(64)}, ${accountId}, ${policyHash},
            'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${'b'.repeat(64)},
            ${sessionDate}, '2026-09-04T20:00:00.000Z'),
          (${peerCycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev',
            ${v4Identity.protocolHash}, ${'a'.repeat(64)}, ${accountId}, ${policyHash},
            'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${'b'.repeat(64)},
            ${sessionDate}, '2026-09-04T20:00:00.000Z')`

        yield* sql`INSERT INTO intraday_candidate_observations VALUES
          ('v1-obs', ${cycleId}, ${v1End}::timestamptz, ${sql.json({
            schemaVersion: 'bayn.jev-observation.v1',
            manifest: { rangeEndAt: v1End },
            portfolio: { purpose: JevPurpose.Entry },
          })}),
          ('v3-obs', ${cycleId}, ${v3End}::timestamptz, ${sql.json({
            schemaVersion: 'bayn.intraday-alpha-observation.v3',
            manifest: { rangeEndAt: v3End },
            portfolio: { purpose: JevPurpose.Entry },
          })}),
          ('v4-obs-peer', ${peerCycleId}, ${v4End}::timestamptz, ${sql.json({
            schemaVersion: 'bayn.intraday-alpha-observation.v4',
            manifest: { rangeEndAt: v4End },
            portfolio: { purpose: JevPurpose.Entry },
          })})`

        const store = yield* makeCandidateObservationStore
        expect(
          yield* store.latestJevWindowEnd({
            cycleId,
            purpose: JevPurpose.Entry,
            schemaVersion: 'bayn.intraday-alpha-observation.v4',
          }),
        ).toEqual(Option.some(v4End))
        expect(
          yield* store.latestJevWindowEnd({
            cycleId,
            purpose: JevPurpose.Entry,
            schemaVersion: 'bayn.intraday-alpha-observation.v3',
          }),
        ).toEqual(Option.some(v3End))
        expect(
          yield* store.latestJevWindowEnd({
            cycleId,
            purpose: JevPurpose.Entry,
            schemaVersion: 'bayn.jev-observation.v1',
          }),
        ).toEqual(Option.some(v1End))
      }),
    )
  })

  test('ExecutionCycleClosureStoreLive enforces 5m flatten lead for v4 NOISE_AREA_TREND and keeps 2m lead for v3', async () => {
    const runFlattenCheck = (mode: 'v4-noise' | 'v3-etf', replanAt: string, shouldSucceed: boolean) =>
      withTempSchema((sql) =>
        Effect.gen(function* () {
          const policy = mode === 'v4-noise' ? v4Policy : v3Policy
          const identity = Result.getOrThrow(intradayAlphaStrategyIdentity(policy))
          const strategy = makeIntradayAlphaRuntime(policy, {
            ...fixtureRuntime.provenance,
            strategy: identity.strategy,
          })
          const startup = Result.getOrThrow(
            prepareObserveStartup({
              strategy,
              accountId,
              authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
            }),
          )
          const cal = Result.getOrThrow(
            normalizeMarketCalendarResult(
              [{ session_open: '0800', session_close: '1700', date: sessionDate, open: '09:30', close: '16:00' }],
              { start: sessionDate, end: sessionDate },
            ),
          )
          const preparedBaseline = preparedAlphaBaselineFixture(sessionDate, policy)
          const qqqBase = preparedBaseline.payload.acquisition.trailingBaseline.symbols['QQQ']!.prevClose
          const smhBase = preparedBaseline.payload.acquisition.trailingBaseline.symbols['SMH']!.prevClose
          const profiles = {
            QQQ: { basePrice: mode === 'v3-etf' ? 500 : Math.ceil(qqqBase) + 2, endReturnBps: 250 },
            SMH: { basePrice: mode === 'v3-etf' ? 250 : Math.ceil(smhBase) + 2, endReturnBps: 250 },
          }
          const {
            snapshot,
            cut,
            observedAt: entryAt,
          } = makeAlphaStreamingSnapshot({
            minutesFromOpen: 30,
            policy,
            pureEtf: mode === 'v3-etf',
            profiles,
            quoteSpreadBps: 6,
            snapshotCalendar: cal,
          })
          const riskPolicy = Result.getOrThrow(
            makeExecutionRiskPolicy(accountId, protocol.universe, BrokerEnvironment.Sandbox, mode === 'v3-etf'),
          )
          const brokerIdentity = Result.getOrThrow(
            makeBrokerIdentity({
              schemaVersion: 'bayn.broker-identity.v2',
              provider: BrokerProvider.Alpaca,
              environment: BrokerEnvironment.Sandbox,
              accountId,
            }),
          )
          const flat = makeFlatAlphaPortfolio(entryAt, '93000000000', '372000000000', accountId)
          const execCal = Result.getOrThrow(
            makeExecutionCalendarObservation({
              schemaVersion: cal.schemaVersion,
              source: cal.source,
              ...cal.sessions[0]!,
            }),
          )
          const cycleIdentity = Result.getOrThrow(
            makeCycleIdentity({
              schemaVersion: 'bayn.autonomous-cycle-identity.v4',
              qualificationRunId: '1'.repeat(64),
              strategyName: 'jev',
              strategyProtocolHash: identity.protocolHash,
              accountId,
              executionSessionDate: sessionDate,
              executionCalendarSchemaVersion: execCal.executionCalendarSchemaVersion,
              executionCalendarSource: execCal.executionCalendarSource,
              executionCalendarHash: execCal.executionCalendarHash,
              entryAttemptOrdinal: 1,
              executionPolicy: startup.executionPolicy,
            }),
          )
          const cycleWindow = Result.getOrThrow(makeIntradayCycleWindow(execCal, startup.executionPolicy))
          const cycle: AutonomousCycle = {
            ...Result.getOrThrow(makeCycleDraft(cycleIdentity, cycleWindow)),
            state: CycleState.Active,
            stateVersion: 1,
            bindings: {},
            createdAt: entryAt,
            updatedAt: entryAt,
          }
          const baseReconciliation = {
            brokerState: flat.brokerState,
            riskContext: {
              authority: {
                schemaVersion: 'bayn.paper-authority.v1' as const,
                generationHash: authorityGenerationHash,
                maximum: Authority.Execution,
                effective: Authority.Execution,
                kill: KillState.Clear,
                version: 2,
                updatedAt: entryAt,
              },
              authorityObservedAt: entryAt,
              brokerIdentity,
              tradingDate: sessionDate,
              dayStartEquityMicros: flat.brokerState.account.equityMicros,
              peakEquityMicros: flat.brokerState.account.equityMicros,
              dailyTradedNotionalMicros: '0',
              dailyLossMicros: '0',
              drawdownMicros: '0',
              unknownMutationCount: 0,
              observedAt: entryAt,
            },
            report: {
              reconciliation: flat.brokerState.reconciliation,
              metrics: {
                reconciliationStatus: ReconciliationStatus.Exact,
                brokerPollAgeMs: 0,
                brokerEventLagMs: 0,
                cashDifferenceMicros: '0',
                positionDifferenceMicros: '0',
                equityDifferenceMicros: '0',
                discrepancyCount: 0,
                unknownMutationCount: 0,
                oldestUnknownMutationAgeMs: 0,
                accountingExact: true,
              },
            },
          }
          const unused = Effect.die('unexpected')
          const entryDoc = yield* TestClock.setTime(Date.parse(entryAt)).pipe(
            Effect.andThen(
              buildMutationShadowCycleDecision({
                authorityGenerationHash,
                cycle,
                executionModel: startup.executionModel,
                policy: riskPolicy,
                strategy,
                reconcile: Effect.succeed(baseReconciliation),
                intradayMarketData: {
                  check: Effect.void,
                  verifyReference: () => unused,
                  loadSnapshot: (query) =>
                    query.purpose === 'ENTRY_PRICING'
                      ? Effect.fromResult(constructStreamingSnapshot(cut, query)).pipe(
                          Effect.mapError((cause) =>
                            operationalError({
                              component: 'market-data',
                              operation: 'load-snapshot',
                              message: 'pricing failed',
                              cause,
                            }),
                          ),
                        )
                      : Effect.succeed(snapshot),
                },
              }),
            ),
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(CandidateObservationStore, {
                  record: () => Effect.void,
                  latestJevWindowEnd: () => Effect.succeed(Option.none()),
                  readIntradayAlphaSessionState: () =>
                    Effect.succeed({
                      morningOrbTakenSymbols: [],
                      middayReversionCompleted: false,
                      noiseAreaTakenSymbols: [],
                    }),
                }),
                Layer.succeed(NativeAlphaBaselinePreparation, {
                  prepare: (request) =>
                    Effect.fromResult(
                      reproduceAlphaBaselinePreparation({ ...preparedBaseline.payload, ...request }),
                    ).pipe(
                      Effect.map(({ contentHash, payload }) => ({
                        contentHash,
                        payload,
                        recordedAt: preparedBaseline.recordedAt,
                      })),
                    ),
                }),
                Layer.succeed(BrokerRead, {
                  ...shortEntryBrokerReads(flat.brokerState.account, entryAt),
                  positions: unused,
                  orders: () => unused,
                  orderById: () => unused,
                  orderByClientId: () => unused,
                  fillActivities: () => unused,
                  feeActivities: () => unused,
                  marketCalendar: () =>
                    Effect.succeed({
                      value: cal,
                      evidence: {
                        requestId: 'cal',
                        status: 200,
                        contentHash: cal.normalizedResponseHash,
                        observedAt: entryAt,
                      },
                    }),
                }),
                Layer.succeed(EntryInferenceJournal, {
                  recordVisualClaims: () => unused,
                  recordTransitions: () => unused,
                }),
                Layer.succeed(JevBatchStore, {
                  read: () => unused,
                  pending: () => unused,
                  begin: () => unused,
                  complete: () => unused,
                  finish: () => unused,
                }),
                Layer.succeed(JevEvaluationStore, {
                  read: () => unused,
                  recordAll: () => unused,
                  abandon: () => unused,
                }),
                Layer.succeed(JevClient, { evaluate: () => unused }),
                Layer.succeed(DecisionConstruction, {
                  observe: constructObserveShadowDecision,
                  execution: constructExecutionDecision,
                }),
                TestClock.layer(),
              ),
            ),
          )
          const entryTarget = entryDoc.strategyDecision
          if (
            entryTarget?.schemaVersion !==
            (mode === 'v4-noise' ? 'bayn.intraday-alpha-target.v4' : 'bayn.intraday-alpha-target.v3')
          ) {
            throw new Error(`Expected ${mode} entry target`)
          }

          const reverse = makeAlphaStreamingSnapshot({
            minutesFromOpen: 60,
            policy,
            pureEtf: true,
            profiles: {
              ...profiles,
              SMH: { ...profiles.SMH, overrideLatestClose: mode === 'v3-etf' ? 245 : Math.floor(smhBase) - 5 },
            },
            quoteSpreadBps: 6,
            snapshotCalendar: cal,
          })
          const entryFills = entryTarget.selectedSymbols.map((symbol, index) => ({
            schemaVersion: 'bayn.fill.v2' as const,
            accountId,
            fillId: `f-${index}`,
            brokerOrderId: `o-${index}`,
            clientOrderId: `c-${index}`,
            intentId: entryDoc.orderedIntentIds[index]!,
            symbol,
            side: OrderSide.Buy,
            quantityAtoms: '1000000000',
            priceAtoms: symbol === 'SMH' ? '103000000000' : '102000000000',
            feeMicros: '0',
            occurredAt: '2026-09-04T14:00:09.000Z',
          }))
          const makeRec = (at: string) => {
            const material = {
              account: { ...flat.brokerState.account, observedAt: at },
              positions: entryFills.map((fill) => {
                const entry = (BigInt(fill.priceAtoms) / 1_000n).toString()
                return {
                  schemaVersion: 'bayn.position.v2' as const,
                  accountId,
                  symbol: fill.symbol,
                  quantityAtoms: fill.quantityAtoms,
                  averageEntryPriceMicros: entry,
                  costBasisMicros: entry,
                  marketPriceMicros: entry,
                  marketValueMicros: entry,
                  unrealizedPnlMicros: '0',
                  observedAt: at,
                }
              }),
              positionsObservedAt: at,
              orders: entryFills.map((fill) => ({
                schemaVersion: 'bayn.order.v3' as const,
                accountId,
                brokerOrderId: fill.brokerOrderId,
                clientOrderId: fill.clientOrderId,
                intentId: fill.intentId,
                symbol: fill.symbol,
                side: OrderSide.Buy,
                orderType: OrderType.Limit,
                timeInForce: TimeInForce.Day,
                quantityAtoms: fill.quantityAtoms,
                filledQuantityAtoms: fill.quantityAtoms,
                limitPriceMicros: (BigInt(fill.priceAtoms) / 1_000n).toString(),
                status: OrderStatus.Filled,
                observedAt: at,
              })),
              ordersObservedAt: at,
              accountingHash: flat.brokerState.accountingHash,
            }
            const stateHash = Result.getOrThrow(reconciledStateHash(material))
            const { contentHash: _oldH, reconciliationId: _oldI, ...receipt } = flat.brokerState.reconciliation
            const baseRec = { ...receipt, reconciledAt: at, expectedHash: stateHash, observedHash: stateHash }
            const recId = Result.getOrThrow(canonicalHashV1Result(baseRec))
            const recHash = Result.getOrThrow(canonicalHashV1Result({ ...baseRec, reconciliationId: recId }))
            return {
              brokerState: {
                ...material,
                unknownOrderCount: 0,
                reconciliation: { ...baseRec, reconciliationId: recId, contentHash: recHash },
              },
              stateHash,
              recId,
              recHash,
            }
          }
          const initialRec = makeRec(reverse.observedAt)
          const managed = Result.getOrThrow(
            decodeJevPortfolio({
              purpose: JevPurpose.Manage,
              protectionEvidenceVersion: currentProtectionEvidenceVersion,
              managedSymbol: 'SMH',
              brokerState: initialRec.brokerState,
              entryDecisionHash: entryDoc.contentHash,
              exitPolicy: entryTarget.exitPolicy,
              entryIntentIds: entryDoc.orderedIntentIds.toSorted(),
              protectionIntentIds: [],
              entryFills,
              entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
              protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
              exitRequestedAt: null,
              profitExitRequested: false,
            }),
          )
          const query = Result.getOrThrow(
            jevPricingQuery(
              cycle,
              protocol,
              cal,
              reverse.observedAt,
              ['SMH'],
              IntradaySnapshotPurpose.PositionCheckpoint,
            ),
          )
          const pricing = Result.getOrThrow(constructStreamingSnapshot(reverse.cut, query))
          const exitTarget = Result.getOrThrow(
            decideJevExit({
              cycleId: cycle.identity.cycleId,
              sessionDate,
              protocol,
              portfolio: managed,
              observedAt: reverse.observedAt,
              symbol: 'SMH',
              trigger: {
                reason: JevExitReason.OppositeBandExit,
                manifest: pricing.manifest,
                rows: Result.getOrThrow(persistIntradayRecordRows(pricing)),
              },
            }),
          )
          const closeReconciliation = {
            ...baseReconciliation,
            brokerState: initialRec.brokerState,
            report: { ...baseReconciliation.report, reconciliation: initialRec.brokerState.reconciliation },
            riskContext: {
              ...baseReconciliation.riskContext,
              authority: { ...baseReconciliation.riskContext.authority, updatedAt: reverse.observedAt },
              authorityObservedAt: reverse.observedAt,
            },
          }
          const closeInput = {
            accountId,
            authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy,
            intradayMarketData: {
              check: Effect.void,
              verifyReference: () => unused,
              loadSnapshot: (request: Parameters<typeof constructStreamingSnapshot>[1]) =>
                Effect.succeed(Result.getOrThrow(constructStreamingSnapshot(reverse.cut, request))),
            },
          }
          const closeBuilt = yield* TestClock.setTime(Date.parse(reverse.observedAt)).pipe(
            Effect.andThen(
              prepareClosingExecutionCycleDecision({
                input: closeInput,
                preparation: startup,
                policy: riskPolicy,
                cycle,
                entryDocument: entryDoc,
                closeExpiresAt: '2026-09-04T20:00:00.000Z',
                reconcile: Effect.succeed(closeReconciliation),
                initialReconciliation: closeReconciliation,
                exitTarget,
              }),
            ),
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(DecisionConstruction, {
                  observe: constructObserveShadowDecision,
                  execution: constructExecutionDecision,
                }),
                TestClock.layer(),
              ),
            ),
          )
          const originalClosure = Result.getOrThrow(
            makeExecutionCycleClosure({
              schemaVersion: legacyCycleClosureSchemaVersion,
              cycleId: cycle.identity.cycleId,
              entryDecisionHash: entryDoc.contentHash,
              document: closeBuilt.document,
              createdAt: closeBuilt.document.createdAt,
              expiresAt: '2026-09-04T20:00:00.000Z',
            }),
          )

          const replanRec = makeRec(replanAt)
          const replanReconciliation = {
            ...baseReconciliation,
            brokerState: replanRec.brokerState,
            report: { ...baseReconciliation.report, reconciliation: replanRec.brokerState.reconciliation },
            riskContext: {
              ...baseReconciliation.riskContext,
              authority: { ...baseReconciliation.riskContext.authority, updatedAt: replanAt },
              authorityObservedAt: replanAt,
            },
          }
          // Construct a fresh genuine liquidation snapshot at replanAt so prepareClosingExecutionCycleDecision builds a real execution-flat replan.
          const replanBuilt = yield* TestClock.setTime(Date.parse(replanAt)).pipe(
            Effect.andThen(
              prepareClosingExecutionCycleDecision({
                input: {
                  ...closeInput,
                  intradayMarketData: {
                    check: Effect.void,
                    verifyReference: () => unused,
                    loadSnapshot: (request) =>
                      Effect.succeed(
                        streamingFixtureFromRaw(
                          makeIntradayMomentumTestSnapshot(
                            protocol,
                            { ...request, archiveWatermarks: [] },
                            { QQQ: 0.001, SMH: 0.001 },
                          ),
                          request,
                        ).snapshot,
                      ),
                  },
                },
                preparation: startup,
                policy: riskPolicy,
                cycle,
                entryDocument: entryDoc,
                closeExpiresAt: '2026-09-04T20:00:00.000Z',
                reconcile: Effect.succeed(replanReconciliation),
                initialReconciliation: replanReconciliation,
                replanGenerationHash: originalClosure.contentHash,
              }),
            ),
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(DecisionConstruction, {
                  observe: constructObserveShadowDecision,
                  execution: constructExecutionDecision,
                }),
                TestClock.layer(),
              ),
            ),
          )
          const replanClosure = Result.getOrThrow(
            makeExecutionCycleClosure({
              schemaVersion: legacyCycleClosureSchemaVersion,
              cycleId: cycle.identity.cycleId,
              entryDecisionHash: entryDoc.contentHash,
              document: replanBuilt.document,
              createdAt: replanBuilt.document.createdAt,
              expiresAt: '2026-09-04T20:00:00.000Z',
            }),
          )

          yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
            ${cycle.identity.cycleId}, ${entryDoc.contentHash}, ${sql.json(entryDoc)}
          )`
          yield* sql`INSERT INTO autonomous_cycle_paper_closures VALUES (
            ${cycle.identity.cycleId}, ${sql.json(originalClosure)},
            ${originalClosure.createdAt}::timestamptz, ${originalClosure.expiresAt}::timestamptz
          )`
          const fenceLayer = Layer.succeed(WriterFence, {
            transaction: (eff: Effect.Effect<unknown, unknown>) => eff,
            assertOwned: Effect.void,
          } as never)
          const store = yield* ExecutionCycleClosureStore.pipe(
            Effect.provide(ExecutionCycleClosureStoreLive.pipe(Layer.provide(fenceLayer))),
          )
          const outcome = yield* store.bindReplan(replanClosure).pipe(Effect.exit)
          expect(Exit.isSuccess(outcome)).toBe(shouldSucceed)
        }),
      )

    await runFlattenCheck('v4-noise', '2026-09-04T19:54:59.999Z', false)
    await runFlattenCheck('v4-noise', '2026-09-04T19:55:00.001Z', true)
    await runFlattenCheck('v3-etf', '2026-09-04T19:55:00.001Z', false)
    await runFlattenCheck('v3-etf', '2026-09-04T19:58:00.001Z', true)
  })

  test('IntentStoreLive.beginProtectionCancel allows reanchor only for v4 NOISE_AREA_TREND, not MIDDAY_REVERSION', async () => {
    const runCancel = (phase: IntradayAlphaPhase.NoiseAreaTrend | IntradayAlphaPhase.MiddayReversion) =>
      withTempSchema((sql) =>
        Effect.gen(function* () {
          const nowIso = '2026-09-04T14:00:10.000Z'
          const orderEventId = 'f'.repeat(64)
          yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
            ${cycleId}, ${entryDecisionHash}, ${sql.json({
              orderedIntentIds: [intentId],
              strategyDecision: {
                schemaVersion: 'bayn.intraday-alpha-target.v4',
                phase,
              },
            })}
          )`
          yield* sql`INSERT INTO intents VALUES (
            ${intentId}, ${cycleId}, ${accountId}, 'jev', ${strategyDecisionHash}, ${policyHash},
            ${authorityGenerationHash}, 'QQQ', 'BUY', 1000000000, 'c-entry',
            ${sql.json({
              _tag: 'Bracket',
              stopPriceMicros: '490000000',
              stopLimitPriceMicros: '485000000',
              profitLimitPriceMicros: '550000000',
              entryDecisionHash,
            })},
            'TERMINAL', 'FILLED', ${nowIso}::timestamptz, ${nowIso}::timestamptz
          )`
          yield* sql`INSERT INTO broker_events VALUES (
            ${orderEventId}, ${nowIso}::timestamptz, ${nowIso}::timestamptz, 1, ${'a'.repeat(64)}
          )`
          yield* sql`INSERT INTO orders VALUES (
            'stop-1', ${accountId}, ${intentId}, 'QQQ', 'SELL', 'STOP_LIMIT', 'DAY',
            490000000, 485000000, 1000000000, 0, 'parent-1', 'c-stop', 'NEW', ${orderEventId}
          )`
          const fenceLayer = Layer.succeed(WriterFence, {
            transaction: (eff: Effect.Effect<unknown, unknown>) => eff,
            assertOwned: Effect.void,
          } as never)
          const intents = yield* IntentStore.pipe(Effect.provide(IntentStoreLive.pipe(Layer.provide(fenceLayer))))
          return yield* intents.beginProtectionCancel(intentId, 'stop-1', nowIso, undefined, true)
        }),
      )

    const noiseResult = await runCancel(IntradayAlphaPhase.NoiseAreaTrend)
    const middayResult = await runCancel(IntradayAlphaPhase.MiddayReversion)
    expect(noiseResult._tag).toBe('New')
    expect(middayResult._tag).toBe('NotEligible')
  })
})
