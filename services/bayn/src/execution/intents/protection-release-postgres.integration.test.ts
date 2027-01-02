import { expect, setDefaultTimeout, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Option, Result } from 'effect'

import { MutationOperation } from '../../broker/alpaca-mutations/model'
import { sourceTimestamp } from '../../broker/observations'
import { CycleStore } from '../../cycle/store/model'
import { canonicalHashV1Result } from '../../hash'
import { JevExitReason, type JevExitTarget } from '../../jev/exit'
import { evaluateJevPositionManagement } from '../../jev/runtime'
import type { IntradayMarketDataService } from '../../market-data/intraday/model'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import {
  atObservation,
  describeNativeJevPostgres,
  fixture,
  nativeInput,
  replayAccountId,
  seedManagedPosition,
} from '../../db/jev-native-postgres.test-support'
import { IntentStore } from './domain'

setDefaultTimeout(30_000)

const fourSymbols = ['AAPL', 'MSFT', 'NVDA', 'META'] as const

describeNativeJevPostgres((postgres) => {
  test('4-symbol concurrent phase/rebalance/max-hold/EOD protection releases admit all 4 distinct symbols in parallel while strictly serializing same-symbol duplicates', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio, managed } = yield* seedManagedPosition({
          nativeProtection: 'strategy',
          heldMinutes: 44.5,
        })
        const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
        const management = yield* evaluateJevPositionManagement({
          cycle,
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          protocol: fixture.protocol,
          calendar: managed.snapshot.manifest.calendar,
          brokerState: portfolio.brokerState,
          marketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
              Effect.succeed(
                streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0 }),
                  query,
                ).snapshot,
              ),
          },
        })
        if (management._tag !== 'Exit') throw new Error('Expected soft MaximumHold exit target')
        expect(management.target.evidence.maximumHoldExitAt).toBeDefined()

        const baseIntentId = portfolio.entryIntentIds[0]
        const basePosition = portfolio.brokerState.positions[0]
        const baseLevels = portfolio.exitPolicy.plans['AAPL']?.levels
        if (baseIntentId === undefined || basePosition === undefined || baseLevels === undefined) {
          throw new Error('Expected seeded AAPL intent, position, and protection levels')
        }

        const sql = yield* PgClient.PgClient
        const observedAt = management.target.observedAt
        const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))

        // Seed 4 distinct active cycles, protected entry intents, and protective stop orders for AAPL/MSFT/NVDA/META,
        // plus a duplicate second active cycle/intent on the SAME symbol AAPL to verify strict per-symbol single-flight.
        const symbolSpecs = fourSymbols.map((symbol, index) => ({
          symbol,
          cycleId: index === 0 ? nativeInput.cycleId : String(index + 1).repeat(64),
          intentId: index === 0 ? baseIntentId : `${String(index + 1)}a`.repeat(32),
          brokerOrderId: `${symbol.toLowerCase()}-protective-child`,
          eventId: `${String(index + 1)}b`.repeat(32),
          decisionHash: portfolio.entryDecisionHash,
        }))
        const duplicateAaplSpec = {
          symbol: 'AAPL' as const,
          cycleId: 'd'.repeat(64),
          intentId: 'e'.repeat(64),
          brokerOrderId: 'aapl-duplicate-protective-child',
          eventId: 'f'.repeat(64),
          decisionHash: portfolio.entryDecisionHash,
        }

        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Insert AAPL's protective order first on the seeded intent.
            const first = symbolSpecs[0]!
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${first.eventId},'bayn.paper-broker-event.v1',${first.eventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${first.brokerOrderId}:${providerUpdatedAt}`},100,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${first.eventId},${replayAccountId},'bayn.order.v3',${first.brokerOrderId},${`${first.brokerOrderId}-client`},${first.intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${baseLevels.stopLimitPriceMicros},${baseLevels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`

            const clones = [...symbolSpecs.slice(1), duplicateAaplSpec]
            for (const [offset, clone] of clones.entries()) {
              yield* sql`DROP TABLE IF EXISTS pg_temp.clone_cycle`
              yield* sql`CREATE TEMP TABLE clone_cycle ON COMMIT DROP AS
                SELECT * FROM autonomous_cycles WHERE cycle_id = ${nativeInput.cycleId}`
              yield* sql`UPDATE clone_cycle
                SET cycle_id = ${clone.cycleId},
                    entry_attempt_ordinal = ${offset + 10},
                    state = 'PENDING',
                    state_version = 1,
                    snapshot_id = NULL,
                    decision_hash = NULL,
                    terminal_reason = NULL,
                    terminal_at = NULL,
                    created_at = ${observedAt}::timestamptz,
                    updated_at = ${observedAt}::timestamptz,
                    submission_cutoff_at = GREATEST(submission_cutoff_at, ${observedAt}::timestamptz + interval '10 minutes')`
              yield* sql`INSERT INTO autonomous_cycles SELECT * FROM clone_cycle`
              yield* sql`UPDATE autonomous_cycles
                SET state = 'ACTIVE',
                    state_version = 2,
                    updated_at = ${observedAt}::timestamptz + interval '1 millisecond'
                WHERE cycle_id = ${clone.cycleId}`
              yield* sql`UPDATE autonomous_cycles
                SET snapshot_id = (SELECT snapshot_id FROM autonomous_cycles WHERE cycle_id = ${nativeInput.cycleId}),
                    decision_hash = ${clone.decisionHash},
                    state_version = 3,
                    updated_at = ${observedAt}::timestamptz + interval '2 milliseconds'
                WHERE cycle_id = ${clone.cycleId}`

              yield* sql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
                SELECT
                  ${clone.cycleId},
                  schema_version,
                  jsonb_set(
                    jsonb_set(
                      jsonb_set(
                        document,
                        '{bindings,cycleId}',
                        to_jsonb(${clone.cycleId}::text)
                      ),
                      '{orderedIntentIds}',
                      jsonb_build_array(${clone.intentId}::text)
                    ),
                    ARRAY['strategyDecision', 'exitPolicy', 'plans', ${clone.symbol}::text],
                    jsonb_set(
                      document #> ARRAY['strategyDecision', 'exitPolicy', 'plans', 'AAPL'],
                      '{levels,symbol}',
                      to_jsonb(${clone.symbol}::text)
                    )
                  ),
                  created_at
                FROM autonomous_cycle_shadow_decisions
                WHERE cycle_id = ${nativeInput.cycleId} AND decision_hash = ${portfolio.entryDecisionHash}`

              yield* sql`DROP TABLE IF EXISTS pg_temp.clone_intent`
              yield* sql`CREATE TEMP TABLE clone_intent ON COMMIT DROP AS
                SELECT * FROM intents WHERE intent_id = ${baseIntentId}`
              yield* sql`UPDATE clone_intent
                SET intent_id = ${clone.intentId},
                    risk_decision_id = NULL,
                    cycle_id = ${clone.cycleId},
                    client_order_id = ${`${clone.brokerOrderId}-entry-client`},
                    symbol = ${clone.symbol},
                    state = 'PLANNED',
                    terminal_outcome = NULL,
                    state_version = 1,
                    updated_at = created_at`
              yield* sql`INSERT INTO intents SELECT * FROM clone_intent`

              yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
                source_event_id,source_sequence,occurred_at,observed_at)
                VALUES(${clone.eventId},'bayn.paper-broker-event.v1',${clone.eventId},'ORDER','ALPACA',${replayAccountId},
                  ${`order:${clone.brokerOrderId}:${providerUpdatedAt}`},${101 + offset},${observedAt},${observedAt})`

              yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
                symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
                broker_updated_at)
                VALUES(${clone.eventId},${replayAccountId},'bayn.order.v3',${clone.brokerOrderId},${`${clone.brokerOrderId}-client`},${clone.intentId},
                  ${clone.symbol},'SELL','STOP_LIMIT','DAY',5000000000,0,${baseLevels.stopLimitPriceMicros},${baseLevels.stopPriceMicros},'NEW',
                  ${providerUpdatedAt})`
            }
          }),
        )

        const fourPositions = fourSymbols.map((symbol) => ({ ...basePosition, symbol }))
        const sharedBook = { ...portfolio.brokerState, positions: fourPositions }
        const sharedHash = Result.getOrThrow(reconciledStateHash(sharedBook))
        const sharedBrokerState = {
          ...sharedBook,
          reconciliation: {
            ...sharedBook.reconciliation,
            expectedHash: sharedHash,
            observedHash: sharedHash,
          },
        }
        const basePlan = portfolio.exitPolicy.plans['AAPL']
        if (basePlan === undefined || basePlan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') {
          throw new Error('Expected v4 funded exit plan for AAPL')
        }
        const exitPolicyForSymbol = (symbol: string) =>
          symbol === 'AAPL'
            ? portfolio.exitPolicy
            : {
                ...portfolio.exitPolicy,
                plans: {
                  ...portfolio.exitPolicy.plans,
                  [symbol]: {
                    ...basePlan,
                    levels: {
                      ...basePlan.levels,
                      symbol,
                    },
                  },
                },
              }
        const buildTarget = (
          spec: { readonly symbol: string; readonly cycleId: string; readonly decisionHash: string },
          reason: JevExitReason,
        ): JevExitTarget => ({
          ...management.target,
          cycleId: spec.cycleId,
          entryDecisionHash: spec.decisionHash,
          symbols: [spec.symbol],
          reason,
          evidence: {
            ...management.target.evidence,
            portfolio: {
              ...portfolio,
              concurrentDisjointPositions: true,
              exitPolicy: exitPolicyForSymbol(spec.symbol),
              brokerState: sharedBrokerState,
            },
          },
        })

        const store = yield* IntentStore

        // 1. Concurrent 4-symbol XenonPhaseClose release across AAPL, MSFT, NVDA, META admits all 4 distinct symbols.
        const fourAdmissions = yield* Effect.forEach(
          symbolSpecs,
          (spec) =>
            store
              .beginProtectionCancel(
                spec.intentId,
                spec.brokerOrderId,
                observedAt,
                buildTarget(spec, JevExitReason.XenonPhaseClose),
              )
              .pipe(Effect.map((admission) => ({ symbol: spec.symbol, admission }))),
          { concurrency: 4 },
        )
        expect(fourAdmissions.map((item) => [item.symbol, item.admission._tag])).toEqual([
          ['AAPL', 'New'],
          ['MSFT', 'New'],
          ['NVDA', 'New'],
          ['META', 'New'],
        ])
        expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 4 }])

        // 2. Duplicate concurrent release attempts on the SAME (intentId, brokerOrderId) stay strictly serialized (PendingUnknown).
        const aaplSpec = symbolSpecs[0]!
        const duplicateSameOrder = yield* Effect.forEach(
          [1, 2, 3],
          () =>
            store.beginProtectionCancel(
              aaplSpec.intentId,
              aaplSpec.brokerOrderId,
              observedAt,
              buildTarget(aaplSpec, JevExitReason.XenonPhaseClose),
            ),
          { concurrency: 3 },
        )
        expect(duplicateSameOrder.map((item) => item._tag)).toEqual([
          'PendingUnknown',
          'PendingUnknown',
          'PendingUnknown',
        ])

        // 3. A second intent/order on the SAME symbol AAPL is rejected cleanly (NotEligible) for all scheduled release reasons.
        for (const reason of [
          JevExitReason.XenonPhaseClose,
          JevExitReason.XenonRebalance,
          JevExitReason.MaximumHold,
        ] as const) {
          const blockedDuplicateSymbol = yield* store.beginProtectionCancel(
            duplicateAaplSpec.intentId,
            duplicateAaplSpec.brokerOrderId,
            observedAt,
            buildTarget(duplicateAaplSpec, reason),
          )
          expect(blockedDuplicateSymbol._tag, `same-symbol duplicate blocked for ${reason}`).toBe('NotEligible')
        }
        expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 4 }])

        // 4. Urgent ProtectiveStop on AAPL remains exempt from scheduledReleaseGuard and admits cleanly.
        const urgentStop = yield* store.beginProtectionCancel(
          duplicateAaplSpec.intentId,
          duplicateAaplSpec.brokerOrderId,
          observedAt,
          buildTarget(duplicateAaplSpec, JevExitReason.ProtectiveStop),
        )
        expect(urgentStop._tag).toBe('New')
        expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 5 }])
      }).pipe(atObservation),
    )
  })

  test('concurrent duplicate beginProtectionCancel calls racing on the same symbol and order admit strictly once', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio, managed } = yield* seedManagedPosition({
          nativeProtection: 'strategy',
          heldMinutes: 44.5,
        })
        const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
        const management = yield* evaluateJevPositionManagement({
          cycle,
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          protocol: fixture.protocol,
          calendar: managed.snapshot.manifest.calendar,
          brokerState: portfolio.brokerState,
          marketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
              Effect.succeed(
                streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0 }),
                  query,
                ).snapshot,
              ),
          },
        })
        if (management._tag !== 'Exit') throw new Error('Expected exit trigger')
        const intentId = portfolio.entryIntentIds[0]!
        const levels = portfolio.exitPolicy.plans['AAPL']!.levels
        const observedAt = management.target.observedAt
        const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))
        const brokerOrderId = 'aapl-race-protective-child'
        const eventId = '7'.repeat(64)

        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${eventId},'bayn.paper-broker-event.v1',${eventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${brokerOrderId}:${providerUpdatedAt}`},100,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${eventId},${replayAccountId},'bayn.order.v3',${brokerOrderId},'aapl-race-client',${intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${levels.stopLimitPriceMicros},${levels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`
          }),
        )

        const store = yield* IntentStore
        const raceResults = yield* Effect.forEach(
          [1, 2, 3, 4],
          () =>
            store.beginProtectionCancel(intentId, brokerOrderId, observedAt, {
              ...management.target,
              reason: JevExitReason.XenonPhaseClose,
            }),
          { concurrency: 4 },
        )
        const tags = raceResults.map((item) => item._tag).toSorted()
        expect(tags).toEqual(['New', 'PendingUnknown', 'PendingUnknown', 'PendingUnknown'])
        expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 1 }])
      }).pipe(atObservation),
    )
  })

  test('concurrent beginProtectionCancel calls racing across two distinct cycles and intents on the SAME symbol admit strictly once', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio, managed } = yield* seedManagedPosition({
          nativeProtection: 'strategy',
          heldMinutes: 44.5,
        })
        const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
        const management = yield* evaluateJevPositionManagement({
          cycle,
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          protocol: fixture.protocol,
          calendar: managed.snapshot.manifest.calendar,
          brokerState: portfolio.brokerState,
          marketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
              Effect.succeed(
                streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0 }),
                  query,
                ).snapshot,
              ),
          },
        })
        if (management._tag !== 'Exit') throw new Error('Expected soft MaximumHold exit target')

        const baseIntentId = portfolio.entryIntentIds[0]!
        const baseLevels = portfolio.exitPolicy.plans['AAPL']!.levels
        const observedAt = management.target.observedAt
        const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))

        const cycleASpec = {
          cycleId: nativeInput.cycleId,
          intentId: baseIntentId,
          brokerOrderId: 'aapl-cross-cycle-a-stop',
          eventId: '8a'.repeat(32),
        }
        const cycleBSpec = {
          cycleId: '9'.repeat(64),
          intentId: '9a'.repeat(32),
          brokerOrderId: 'aapl-cross-cycle-b-stop',
          eventId: '9b'.repeat(32),
        }

        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Protective order for Cycle A (seeded AAPL cycle/intent).
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${cycleASpec.eventId},'bayn.paper-broker-event.v1',${cycleASpec.eventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${cycleASpec.brokerOrderId}:${providerUpdatedAt}`},100,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${cycleASpec.eventId},${replayAccountId},'bayn.order.v3',${cycleASpec.brokerOrderId},${`${cycleASpec.brokerOrderId}-client`},${cycleASpec.intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${baseLevels.stopLimitPriceMicros},${baseLevels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`

            // Clone Cycle B on the SAME symbol AAPL with a distinct cycleId, intentId, and protective order.
            yield* sql`DROP TABLE IF EXISTS pg_temp.clone_cycle`
            yield* sql`CREATE TEMP TABLE clone_cycle ON COMMIT DROP AS
              SELECT * FROM autonomous_cycles WHERE cycle_id = ${nativeInput.cycleId}`
            yield* sql`UPDATE clone_cycle
              SET cycle_id = ${cycleBSpec.cycleId},
                  entry_attempt_ordinal = 20,
                  state = 'PENDING',
                  state_version = 1,
                  snapshot_id = NULL,
                  decision_hash = NULL,
                  terminal_reason = NULL,
                  terminal_at = NULL,
                  created_at = ${observedAt}::timestamptz,
                  updated_at = ${observedAt}::timestamptz,
                  submission_cutoff_at = GREATEST(submission_cutoff_at, ${observedAt}::timestamptz + interval '10 minutes')`
            yield* sql`INSERT INTO autonomous_cycles SELECT * FROM clone_cycle`
            yield* sql`UPDATE autonomous_cycles
              SET state = 'ACTIVE',
                  state_version = 2,
                  updated_at = ${observedAt}::timestamptz + interval '1 millisecond'
              WHERE cycle_id = ${cycleBSpec.cycleId}`
            yield* sql`UPDATE autonomous_cycles
              SET snapshot_id = (SELECT snapshot_id FROM autonomous_cycles WHERE cycle_id = ${nativeInput.cycleId}),
                  decision_hash = ${portfolio.entryDecisionHash},
                  state_version = 3,
                  updated_at = ${observedAt}::timestamptz + interval '2 milliseconds'
              WHERE cycle_id = ${cycleBSpec.cycleId}`

            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
              SELECT
                ${cycleBSpec.cycleId},
                schema_version,
                jsonb_set(
                  jsonb_set(document, '{bindings,cycleId}', to_jsonb(${cycleBSpec.cycleId}::text)),
                  '{orderedIntentIds}',
                  jsonb_build_array(${cycleBSpec.intentId}::text)
                ),
                created_at
              FROM autonomous_cycle_shadow_decisions
              WHERE cycle_id = ${nativeInput.cycleId} AND decision_hash = ${portfolio.entryDecisionHash}`

            yield* sql`DROP TABLE IF EXISTS pg_temp.clone_intent`
            yield* sql`CREATE TEMP TABLE clone_intent ON COMMIT DROP AS
              SELECT * FROM intents WHERE intent_id = ${baseIntentId}`
            yield* sql`UPDATE clone_intent
              SET intent_id = ${cycleBSpec.intentId},
                  risk_decision_id = NULL,
                  cycle_id = ${cycleBSpec.cycleId},
                  client_order_id = ${`${cycleBSpec.brokerOrderId}-entry-client`},
                  symbol = 'AAPL',
                  state = 'PLANNED',
                  terminal_outcome = NULL,
                  state_version = 1,
                  updated_at = created_at`
            yield* sql`INSERT INTO intents SELECT * FROM clone_intent`

            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${cycleBSpec.eventId},'bayn.paper-broker-event.v1',${cycleBSpec.eventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${cycleBSpec.brokerOrderId}:${providerUpdatedAt}`},101,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${cycleBSpec.eventId},${replayAccountId},'bayn.order.v3',${cycleBSpec.brokerOrderId},${`${cycleBSpec.brokerOrderId}-client`},${cycleBSpec.intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${baseLevels.stopLimitPriceMicros},${baseLevels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`
          }),
        )

        const store = yield* IntentStore
        const crossCycleRace = yield* Effect.forEach(
          [cycleASpec, cycleBSpec],
          (spec) =>
            store.beginProtectionCancel(spec.intentId, spec.brokerOrderId, observedAt, {
              ...management.target,
              cycleId: spec.cycleId,
              reason: JevExitReason.XenonPhaseClose,
            }),
          { concurrency: 2 },
        )
        expect(crossCycleRace.map((item) => item._tag).toSorted()).toEqual(['New', 'NotEligible'])
        expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 1 }])
      }).pipe(atObservation),
    )
  })

  test('earlier unrelated canceled broker child on the same intent does not block scheduled release admission', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio, managed } = yield* seedManagedPosition({
          nativeProtection: 'strategy',
          heldMinutes: 44.5,
        })
        const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
        const management = yield* evaluateJevPositionManagement({
          cycle,
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          protocol: fixture.protocol,
          calendar: managed.snapshot.manifest.calendar,
          brokerState: portfolio.brokerState,
          marketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
              Effect.succeed(
                streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0 }),
                  query,
                ).snapshot,
              ),
          },
        })
        if (management._tag !== 'Exit') throw new Error('Expected exit trigger')

        const intentId = portfolio.entryIntentIds[0]!
        const levels = portfolio.exitPolicy.plans['AAPL']!.levels
        const observedAt = management.target.observedAt
        const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))
        const targetBrokerOrderId = 'aapl-target-child'
        const unrelatedBrokerOrderId = 'aapl-unrelated-child'
        const reanchorBrokerOrderId = 'aapl-reanchor-child'
        const unrelatedAt = new Date(Date.parse(observedAt) - 500).toISOString()
        const unrelatedReqHash = Result.getOrThrow(
          canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: unrelatedBrokerOrderId }),
        )
        const nullContentHash = Result.getOrThrow(canonicalHashV1Result(null))
        const eventId = '8'.repeat(64)

        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${eventId},'bayn.paper-broker-event.v1',${eventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${targetBrokerOrderId}:${providerUpdatedAt}`},100,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${eventId},${replayAccountId},'bayn.order.v3',${targetBrokerOrderId},'aapl-target-client',${intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${levels.stopLimitPriceMicros},${levels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`

            // Earlier unrelated accepted non-reanchor cancel on the SAME intent (different broker_order_id).
            yield* sql`INSERT INTO native_protection_cancel_commands(
              intent_id,account_id,broker_order_id,requested_at,exit_target,reanchor
            ) VALUES (
              ${intentId},${replayAccountId},${unrelatedBrokerOrderId},${unrelatedAt}::timestamptz,NULL,false
            )`
            yield* sql`INSERT INTO native_protection_cancel_receipts(
              intent_id,account_id,broker_order_id,requested_at,
              request_hash,request_id,response_status,response_content_hash,observed_at
            ) VALUES (
              ${intentId},${replayAccountId},${unrelatedBrokerOrderId},${unrelatedAt}::timestamptz,
              ${unrelatedReqHash},'unrelated-cancel-req',204,${nullContentHash},${unrelatedAt}::timestamptz
            )`

            // Earlier reanchor=true cancel on the SAME intent.
            yield* sql`INSERT INTO native_protection_cancel_commands(
              intent_id,account_id,broker_order_id,requested_at,exit_target,reanchor
            ) VALUES (
              ${intentId},${replayAccountId},${reanchorBrokerOrderId},${unrelatedAt}::timestamptz,NULL,true
            )`
          }),
        )

        const store = yield* IntentStore
        const phaseCloseTarget: JevExitTarget = {
          ...management.target,
          reason: JevExitReason.XenonPhaseClose,
        }
        const first = yield* store.beginProtectionCancel(intentId, targetBrokerOrderId, observedAt, phaseCloseTarget)
        expect(first._tag).toBe('New')

        const immediateDuplicate = yield* store.beginProtectionCancel(
          intentId,
          targetBrokerOrderId,
          observedAt,
          phaseCloseTarget,
        )
        expect(immediateDuplicate._tag).toBe('PendingUnknown')
      }).pipe(atObservation),
    )
  })

  test('concurrent distinct live intents racing on the same symbol admit strictly once under ambiguous acknowledgement while distinct symbols remain unblocked', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio, managed } = yield* seedManagedPosition({
          nativeProtection: 'strategy',
          heldMinutes: 44.5,
        })
        const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
        const management = yield* evaluateJevPositionManagement({
          cycle,
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          protocol: fixture.protocol,
          calendar: managed.snapshot.manifest.calendar,
          brokerState: portfolio.brokerState,
          marketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
              Effect.succeed(
                streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0 }),
                  query,
                ).snapshot,
              ),
          },
        })
        if (management._tag !== 'Exit') throw new Error('Expected exit trigger')

        const baseIntentId = portfolio.entryIntentIds[0]!
        const basePosition = portfolio.brokerState.positions[0]!
        const basePlan = portfolio.exitPolicy.plans['AAPL']
        if (basePlan === undefined || basePlan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') {
          throw new Error('Expected v4 funded exit plan for AAPL')
        }
        const baseLevels = basePlan.levels
        const observedAt = management.target.observedAt
        const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))

        const aaplPrimary = {
          symbol: 'AAPL' as const,
          cycleId: nativeInput.cycleId,
          intentId: baseIntentId,
          brokerOrderId: 'aapl-primary-race-child',
          eventId: '1a'.repeat(32),
          decisionHash: portfolio.entryDecisionHash,
        }
        const aaplSibling = {
          symbol: 'AAPL' as const,
          cycleId: '4b'.repeat(32),
          intentId: '4c'.repeat(32),
          brokerOrderId: 'aapl-sibling-race-child',
          eventId: '4d'.repeat(32),
          decisionHash: portfolio.entryDecisionHash,
        }
        const msftSpec = {
          symbol: 'MSFT' as const,
          cycleId: '5b'.repeat(32),
          intentId: '5c'.repeat(32),
          brokerOrderId: 'msft-race-child',
          eventId: '5d'.repeat(32),
          decisionHash: portfolio.entryDecisionHash,
        }

        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${aaplPrimary.eventId},'bayn.paper-broker-event.v1',${aaplPrimary.eventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${aaplPrimary.brokerOrderId}:${providerUpdatedAt}`},100,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${aaplPrimary.eventId},${replayAccountId},'bayn.order.v3',${aaplPrimary.brokerOrderId},'aapl-primary-race-client',${aaplPrimary.intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${baseLevels.stopLimitPriceMicros},${baseLevels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`

            for (const [offset, clone] of [aaplSibling, msftSpec].entries()) {
              yield* sql`DROP TABLE IF EXISTS pg_temp.clone_cycle`
              yield* sql`CREATE TEMP TABLE clone_cycle ON COMMIT DROP AS
                SELECT * FROM autonomous_cycles WHERE cycle_id = ${nativeInput.cycleId}`
              yield* sql`UPDATE clone_cycle
                SET cycle_id = ${clone.cycleId},
                    entry_attempt_ordinal = ${offset + 20},
                    state = 'PENDING',
                    state_version = 1,
                    snapshot_id = NULL,
                    decision_hash = NULL,
                    terminal_reason = NULL,
                    terminal_at = NULL,
                    created_at = ${observedAt}::timestamptz,
                    updated_at = ${observedAt}::timestamptz,
                    submission_cutoff_at = GREATEST(submission_cutoff_at, ${observedAt}::timestamptz + interval '10 minutes')`
              yield* sql`INSERT INTO autonomous_cycles SELECT * FROM clone_cycle`
              yield* sql`UPDATE autonomous_cycles
                SET state = 'ACTIVE',
                    state_version = 2,
                    updated_at = ${observedAt}::timestamptz + interval '1 millisecond'
                WHERE cycle_id = ${clone.cycleId}`
              yield* sql`UPDATE autonomous_cycles
                SET snapshot_id = (SELECT snapshot_id FROM autonomous_cycles WHERE cycle_id = ${nativeInput.cycleId}),
                    decision_hash = ${clone.decisionHash},
                    state_version = 3,
                    updated_at = ${observedAt}::timestamptz + interval '2 milliseconds'
                WHERE cycle_id = ${clone.cycleId}`

              yield* sql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
                SELECT
                  ${clone.cycleId},
                  schema_version,
                  jsonb_set(
                    jsonb_set(
                      jsonb_set(
                        document,
                        '{bindings,cycleId}',
                        to_jsonb(${clone.cycleId}::text)
                      ),
                      '{orderedIntentIds}',
                      jsonb_build_array(${clone.intentId}::text)
                    ),
                    ARRAY['strategyDecision', 'exitPolicy', 'plans', ${clone.symbol}::text],
                    jsonb_set(
                      document #> ARRAY['strategyDecision', 'exitPolicy', 'plans', 'AAPL'],
                      '{levels,symbol}',
                      to_jsonb(${clone.symbol}::text)
                    )
                  ),
                  created_at
                FROM autonomous_cycle_shadow_decisions
                WHERE cycle_id = ${nativeInput.cycleId} AND decision_hash = ${portfolio.entryDecisionHash}`

              yield* sql`DROP TABLE IF EXISTS pg_temp.clone_intent`
              yield* sql`CREATE TEMP TABLE clone_intent ON COMMIT DROP AS
                SELECT * FROM intents WHERE intent_id = ${baseIntentId}`
              yield* sql`UPDATE clone_intent
                SET intent_id = ${clone.intentId},
                    risk_decision_id = NULL,
                    cycle_id = ${clone.cycleId},
                    client_order_id = ${`${clone.brokerOrderId}-entry-client`},
                    symbol = ${clone.symbol},
                    state = 'PLANNED',
                    terminal_outcome = NULL,
                    state_version = 1,
                    updated_at = created_at`
              yield* sql`INSERT INTO intents SELECT * FROM clone_intent`

              yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
                source_event_id,source_sequence,occurred_at,observed_at)
                VALUES(${clone.eventId},'bayn.paper-broker-event.v1',${clone.eventId},'ORDER','ALPACA',${replayAccountId},
                  ${`order:${clone.brokerOrderId}:${providerUpdatedAt}`},${101 + offset},${observedAt},${observedAt})`

              yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
                symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
                broker_updated_at)
                VALUES(${clone.eventId},${replayAccountId},'bayn.order.v3',${clone.brokerOrderId},${`${clone.brokerOrderId}-client`},${clone.intentId},
                  ${clone.symbol},'SELL','STOP_LIMIT','DAY',5000000000,0,${baseLevels.stopLimitPriceMicros},${baseLevels.stopPriceMicros},'NEW',
                  ${providerUpdatedAt})`
            }
          }),
        )

        const sharedBook = {
          ...portfolio.brokerState,
          positions: [basePosition, { ...basePosition, symbol: 'MSFT' }],
        }
        const sharedHash = Result.getOrThrow(reconciledStateHash(sharedBook))
        const sharedBrokerState = {
          ...sharedBook,
          reconciliation: {
            ...sharedBook.reconciliation,
            expectedHash: sharedHash,
            observedHash: sharedHash,
          },
        }
        const exitPolicyForSymbol = (symbol: string) =>
          symbol === 'AAPL'
            ? portfolio.exitPolicy
            : {
                ...portfolio.exitPolicy,
                plans: {
                  ...portfolio.exitPolicy.plans,
                  [symbol]: {
                    ...basePlan,
                    levels: {
                      ...basePlan.levels,
                      symbol,
                    },
                  },
                },
              }
        const buildTarget = (spec: {
          readonly symbol: string
          readonly cycleId: string
          readonly decisionHash: string
        }): JevExitTarget => ({
          ...management.target,
          cycleId: spec.cycleId,
          entryDecisionHash: spec.decisionHash,
          symbols: [spec.symbol],
          reason: JevExitReason.XenonPhaseClose,
          evidence: {
            ...management.target.evidence,
            portfolio: {
              ...portfolio,
              concurrentDisjointPositions: true,
              exitPolicy: exitPolicyForSymbol(spec.symbol),
              brokerState: sharedBrokerState,
            },
          },
        })

        const store = yield* IntentStore
        // Race two distinct live AAPL intents concurrently; winner leaves an ambiguous ack (no receipt row).
        const raceResults = yield* Effect.forEach(
          [aaplPrimary, aaplSibling],
          (spec) =>
            store
              .beginProtectionCancel(spec.intentId, spec.brokerOrderId, observedAt, buildTarget(spec))
              .pipe(Effect.map((admission) => ({ spec, tag: admission._tag }))),
          { concurrency: 2 },
        )
        expect(raceResults.map((item) => item.tag).toSorted()).toEqual(['New', 'NotEligible'])
        expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 1 }])

        // Loser retry while winner has no receipt (ambiguous ack) stays strictly NotEligible.
        const loser = raceResults.find((item) => item.tag === 'NotEligible')!.spec
        const loserRetry = yield* store.beginProtectionCancel(
          loser.intentId,
          loser.brokerOrderId,
          observedAt,
          buildTarget(loser),
        )
        expect(loserRetry._tag).toBe('NotEligible')

        // Distinct symbol MSFT remains unblocked and admits cleanly.
        const msftAdmission = yield* store.beginProtectionCancel(
          msftSpec.intentId,
          msftSpec.brokerOrderId,
          observedAt,
          buildTarget(msftSpec),
        )
        expect(msftAdmission._tag).toBe('New')
        expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 2 }])
      }).pipe(atObservation),
    )
  })
})
