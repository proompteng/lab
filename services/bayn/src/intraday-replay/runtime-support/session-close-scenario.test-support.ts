import { expect } from 'bun:test'
import { Clock, Effect, Ref, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import {
  OrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
} from '../../broker/alpaca/model'
import { JevBatchPlanVersion } from '../../jev/batch'
import { reproduceJevCandidateObservation } from '../../jev/observation'
import { hasCompositeEntryProtocol } from '../../jev/protocol-features'
import { makeJevTradingSignalBatch } from '../../jev/trading-signals'
import { IntradayBenchmarkEvidencePolicy } from '../../market-data/intraday/model'
import { CandidateObservationStore } from '../../observe-composition/candidate-observation'
import { OperationDeadlineClock } from '../../operation-timeout'
import { RepeatedMomentumTargetSchema } from '../../strategy/repeated-momentum/decision'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import type { RuntimeScenarioContext } from './harness.test-support'

export const runSessionCloseFillScenario = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      flags: { scenario, ablation, momentum },
      prepared: { protocol, fixture, closeAtMs, closeArrivals, accountId },
      sql,
      clock,
      advanceCursorArrivals,
      advanceMarketTo,
      broker,
      passes,
      stallReconciliation,
      interrupted,
      createRuntime,
      runtime,
    } = ctx

    let managementStartedAt = yield* currentUtcInstant
    let waiting = yield* runtime.advance
    for (
      let attempt = 0;
      attempt < 20 && waiting.result?.outcome === 'RECOVERED' && waiting.result.waitReason !== 'JEV_POSITION_HELD';
      attempt++
    ) {
      const nextMs = (yield* Clock.currentTimeMillis) + 1000
      yield* advanceMarketTo(nextMs)
      managementStartedAt = yield* currentUtcInstant
      waiting = yield* runtime.advance
    }
    const entryFill = (yield* broker.snapshot).fills.find((fill) => fill.side === OrderSide.Buy)
    if (entryFill === undefined) throw new Error('Held-position wait requires its actual entry fill')
    expect(waiting.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
      maximumHoldDueAt: utcInstantFromEpochMillis(
        Date.parse(entryFill.transactionTime) + protocol.maximumHoldingMinutes * 60_000,
      ),
    })
    if (waiting.result?.outcome !== 'RECOVERED' || waiting.result.action !== 'WAITING')
      throw new Error('Expected the full execution cycle to forward its held-position wait')
    expect(typeof waiting.result.maximumHoldEvaluatedAt).toBe('string')
    const evaluatedMs = Date.parse(waiting.result.maximumHoldEvaluatedAt ?? '')
    expect(evaluatedMs).toBeGreaterThanOrEqual(Date.parse(managementStartedAt))
    expect(evaluatedMs).toBeLessThanOrEqual(Date.parse(waiting.result.observedAt))
    expect(Date.parse(waiting.nextWakeAt ?? '')).toBeLessThanOrEqual(evaluatedMs + 5000)
    expect(Date.parse(waiting.nextWakeAt ?? '')).toBeLessThanOrEqual(Date.parse(waiting.result.maximumHoldDueAt ?? ''))
    expect(waiting.nextDelayMs).toBeGreaterThan(0)
    const recreated = yield* createRuntime
    expect(recreated.authorityGenerationHash).toBe(runtime.authorityGenerationHash)
    const frozenAt = yield* Clock.currentTimeMillis
    const liveClock = yield* TestClock.withLive(Clock.clockWith(Effect.succeed))
    yield* Ref.set(stallReconciliation, true)
    const stalledFinal = yield* Effect.exit(
      runtime.reconcile.pipe(Effect.provideService(OperationDeadlineClock, liveClock)),
    )
    expect(stalledFinal._tag).toBe('Failure')
    expect(JSON.stringify(stalledFinal)).toContain('Replay reconciliation exceeded 1000ms')
    expect(yield* Ref.get(interrupted)).toBe(true)
    expect(yield* Clock.currentTimeMillis).toBe(frozenAt)
    yield* Ref.set(stallReconciliation, false)
    yield* advanceMarketTo(closeAtMs)
    yield* advanceCursorArrivals(closeArrivals)
    yield* clock.advanceTo(utcInstantFromEpochMillis(closeAtMs))
    yield* TestClock.setTime(closeAtMs)
    for (let attempt = 0; attempt < 20 && (yield* broker.snapshot).ledger.positions.length > 0; attempt++) {
      yield* runtime.advance
      const nextMs = (yield* Clock.currentTimeMillis) + 1000
      yield* clock.advanceTo(utcInstantFromEpochMillis(nextMs))
      yield* TestClock.setTime(nextMs)
    }
    const brokerState = yield* broker.snapshot
    const reconciliation = yield* runtime.reconcile
    if (scenario === 'fallback') {
      expect(brokerState.orders.at(-1)?.order).toMatchObject({
        orderType: BrokerOrderType.Limit,
        timeInForce: BrokerTimeInForce.Day,
        extendedHours: true,
      })
    }
    expect(
      brokerState.ledger.positions,
      JSON.stringify(brokerState.orders.map((entry) => ({ order: entry.order, execution: entry.executions.at(-1) }))),
    ).toHaveLength(0)
    const entryOrder = brokerState.orders.find(({ order }) => order.side === OrderSide.Buy)?.order
    expect(entryOrder?.nativeProtection?._tag).toBe('Bracket')
    expect(
      brokerState.orders.filter(({ order }) => order.parentBrokerOrderId === entryOrder?.brokerOrderId),
    ).toHaveLength(2)
    expect(
      brokerState.orders.every(({ order }) =>
        [OrderStatus.Filled, OrderStatus.Canceled, OrderStatus.Expired, OrderStatus.Rejected].includes(order.status),
      ),
    ).toBe(true)
    const [nativeEvidence] = yield* sql<{ matches: boolean }>`SELECT bool_and(
      i.protection ->> '_tag' = 'Bracket' AND m.request_body ->> 'order_class' = 'bracket'
      AND m.request_body #>> '{stop_loss,stop_price}' IS NOT NULL
      AND m.request_body #>> '{take_profit,limit_price}' IS NOT NULL) AS matches
      FROM intents i JOIN mutation_events m USING (intent_id)
      WHERE i.side = 'BUY' AND i.account_id = ${accountId} AND m.event_type = 'SUBMIT_STARTED'`
    expect(nativeEvidence?.matches).toBe(true)
    expect(brokerState.fills.map((fill) => fill.side)).toEqual([OrderSide.Buy, OrderSide.Sell])
    const rows = yield* sql<Record<string, unknown>>`SELECT
      (SELECT count(*)::int FROM intents WHERE account_id = ${accountId}) AS intents,
      (SELECT count(*)::int FROM fills WHERE account_id = ${accountId}) AS fills,
      (SELECT count(*)::int FROM accounting_transactions WHERE account_id = ${accountId}) AS transactions`
    if (scenario === 'missing-benchmark') {
      const [source] = yield* sql<{
        count: number
        candidate_only: boolean
        optional_spy: boolean
        current_protocol: boolean
      }>`SELECT
        count(*)::int AS count,
        bool_and(NOT ((payload #> '{manifest,symbols}') ? 'SPY')) AS candidate_only,
        bool_and(
          (payload #> '{manifest,symbols}') ? 'SPY'
          AND NOT ((payload #> '{manifest,candidateSymbols}') ? 'SPY')
          AND payload #>> '{manifest,benchmarkEvidencePolicy}' = ${IntradayBenchmarkEvidencePolicy.OptionalSpyBars}
        ) AS optional_spy,
        bool_and(payload #>> '{protocol,schemaVersion}' = ${fixture.protocol.schemaVersion}) AS current_protocol
        FROM (
          SELECT candidate_observation_payload(payload) AS payload
          FROM intraday_candidate_observations WHERE payload->>'schemaVersion' = 'bayn.jev-observation.v1'
        ) AS observations`
      expect(source?.count).toBeGreaterThan(0)
      expect(hasCompositeEntryProtocol(fixture.protocol) ? source?.optional_spy : source?.candidate_only).toBe(true)
      expect(source?.current_protocol).toBe(true)
    }
    if (momentum) {
      expect(yield* sql`SELECT request_id FROM jev_evaluation_requests`).toEqual([])
      expect(yield* sql`SELECT batch_id FROM jev_batch_plans`).toEqual([])
      const targets = yield* sql<{
        schema: string
        policy: string
      }>`SELECT document #>> '{strategyDecision,schemaVersion}' AS schema,
        document #>> '{strategyDecision,policy,schemaVersion}' AS policy
        FROM autonomous_cycle_shadow_decisions WHERE document #>> '{strategyDecision,schemaVersion}' = 'bayn.repeated-momentum-target.v1'`
      expect(targets.length).toBeGreaterThan(0)
      expect(targets.every((target) => target.policy === 'bayn.repeated-momentum-policy.v1')).toBe(true)
      const [retained] = yield* sql<{
        target: unknown
      }>`SELECT cycle_decision_document(document)->'strategyDecision' AS target
        FROM autonomous_cycle_shadow_decisions WHERE document #>> '{strategyDecision,schemaVersion}' = 'bayn.repeated-momentum-target.v1' LIMIT 1`
      const target = yield* Schema.decodeUnknownEffect(RepeatedMomentumTargetSchema)(retained?.target)
      const reproduced = yield* Effect.fromResult(reproduceJevCandidateObservation(target.evidence.observation))
      const { contentHash, snapshot, ...payload } = reproduced
      const source = { contentHash, payload: { ...payload, manifest: snapshot.manifest } }
      const observationStore = yield* CandidateObservationStore
      yield* Effect.all(
        [observationStore.record(source, target.policy), observationStore.record(source, target.policy)],
        { concurrency: 2 },
      )
      const duplicates = yield* sql<{
        count: number
      }>`SELECT count(*)::int AS count FROM intraday_candidate_observations WHERE content_hash = ${source.contentHash}`
      expect(duplicates).toEqual([{ count: 1 }])
      expect(yield* observationStore.record(source).pipe(Effect.result, Effect.map(Result.isFailure))).toBe(true)
      const forbidden = yield* Effect.fromResult(
        makeJevTradingSignalBatch({
          observation: source.payload,
          expiresAt: utcInstantFromEpochMillis(Date.parse(source.payload.observedAt) + protocol.inferenceValidityMs),
          planVersion: JevBatchPlanVersion.V8,
        }),
      )
      const inserted =
        yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
        VALUES (${forbidden.batchId}, ${forbidden.cycleId}, ${forbidden.authorityGenerationHash}, ${forbidden.observationHash}, ${sql.json(forbidden)})`.pipe(
          Effect.result,
        )
      expect(Result.isFailure(inserted)).toBe(true)
      if (Result.isFailure(inserted))
        expect(inserted.failure).toMatchObject({
          reason: {
            _tag: 'ConstraintError',
            cause: { code: '23514', where: expect.stringContaining('enforce_entry_policy_identity') },
          },
        })
    }
    if (ablation) {
      const receipts = yield* sql<{ count: number }>`SELECT count(*)::int AS count FROM jev_evaluation_receipts
        WHERE payload #>> '{outcome,completion,jev,status}' = 'OMITTED_BY_POLICY'`
      expect(receipts[0]?.count).toBeGreaterThan(0)
      expect(
        yield* sql`SELECT request_id FROM jev_evaluation_receipts
        WHERE payload #>> '{outcome,completion,jev,status}' = 'RECEIVED'`,
      ).toEqual([])
    }
    return { _tag: 'Fill' as const, brokerState, reconciliation, rows, passes: yield* Ref.get(passes) }
  })

export const assertSessionCloseFillOutcome = (
  outcome: Effect.Success<ReturnType<typeof runSessionCloseFillScenario>>,
) => {
  expect(outcome.brokerState.fills.length, JSON.stringify(outcome.passes)).toBeGreaterThan(0)
  expect(outcome.rows[0]?.['intents']).toBeGreaterThan(0)
  expect(outcome.rows[0]?.['fills']).toBe(outcome.brokerState.fills.length)
  expect(outcome.rows[0]?.['transactions']).toBe(outcome.brokerState.fills.length)
  expect(outcome.reconciliation.brokerState.unknownOrderCount).toBe(0)
  expect(outcome.reconciliation.brokerState.account.cashMicros).toBe(outcome.brokerState.ledger.cashMicros)
  expect(outcome.reconciliation.report.metrics.accountingExact).toBe(true)
  expect(outcome.reconciliation.riskContext.unknownMutationCount).toBe(0)
}
