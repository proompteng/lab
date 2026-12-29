import { expect } from 'bun:test'
import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderStatus } from '../../broker/alpaca/model'
import { DecisionReadinessReason } from '../../cycle/runner/readiness'
import { utcInstantFromEpochMillis } from '../../time'
import { assessBacktestSession, BacktestIssue } from '../backtest'
import { ReplayBrokerFailure } from '../broker'
import { driveReplaySession } from '../session'
import type { RuntimeScenarioContext } from './harness.test-support'

export const runCoverageRuntimeScenario = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      flags: { scenario, noTrade },
      prepared: { eligibleEntrySymbols, finalizationAtMs, fixture, accountId, shared },
      sql,
      initialMs,
      clock,
      advanceMarketTo,
      broker,
      runtime,
      expectConsumedEntryWindowWait,
      expectNoUnusedEntryExpiry,
    } = ctx

    if (scenario === 'no-trade-finalization') {
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
      yield* runtime.advance
      yield* advanceMarketTo(initialMs + 2)
      yield* expectConsumedEntryWindowWait(runtime.advance, 'NO_TRADE')
      expect(
        yield* sql`SELECT state, decision_hash IS NOT NULL AS bound FROM autonomous_cycles ORDER BY created_at`,
      ).toEqual([{ state: 'NO_TRADE', bound: true }])
      yield* advanceMarketTo(finalizationAtMs)
      const schedule = yield* driveReplaySession(
        runtime,
        (at) =>
          advanceMarketTo(at).pipe(
            Effect.mapError((cause) => new ReplayBrokerFailure({ message: 'Finalization test clock failed', cause })),
          ),
        finalizationAtMs + 1,
        finalizationAtMs + 120_001,
        true,
      )
      const reconciliation = yield* runtime.reconcile
      const state = yield* broker.snapshot
      expect(shared.managementCalls).toBe(0)
      expect(state.orders).toEqual([])
      expect(state.fills).toEqual([])
      expect(state.ledger.positions).toEqual([])
      expect(
        yield* sql`SELECT state, decision_hash IS NOT NULL AS bound FROM autonomous_cycles WHERE execution_session_date = '2026-09-04' AND execution_calendar_schema_version = 'bayn.alpaca-market-calendar-observation.v2' ORDER BY entry_attempt_ordinal`,
      ).toEqual([
        { state: 'NO_TRADE', bound: true },
        { state: 'NO_TRADE', bound: true },
      ])
      yield* expectNoUnusedEntryExpiry
      expect(yield* sql`SELECT count(*)::int AS count FROM intents`).toEqual([{ count: 0 }])
      yield* advanceMarketTo(finalizationAtMs + 180_001)
      expect((yield* runtime.advance).observation).toMatchObject({
        result: 'SUCCESS',
        outcome: 'WINDOW_CLOSED',
      })
      yield* advanceMarketTo(finalizationAtMs + 240_000)
      expect((yield* runtime.advance).observation).toMatchObject({
        result: 'SUCCESS',
        outcome: 'WINDOW_CLOSED',
      })
      yield* advanceMarketTo(finalizationAtMs + 240_001)
      const successor = yield* runtime.advance
      expect(successor.observation).toMatchObject({ result: 'SUCCESS', outcome: 'WINDOW_CLOSED' })
      expect(
        yield* sql`SELECT state, entry_attempt_ordinal::int AS ordinal FROM autonomous_cycles ORDER BY entry_attempt_ordinal`,
      ).toEqual([
        { state: 'NO_TRADE', ordinal: 1 },
        { state: 'NO_TRADE', ordinal: 2 },
      ])
      expect(
        yield* sql`SELECT count(*)::int AS count FROM autonomous_cycles WHERE execution_calendar_schema_version='bayn.continuous-market-hours.v1'`,
      ).toEqual([{ count: 0 }])
      expect(schedule.failedPassCount).toBe(0)
      expect(schedule.unavailableDecisionPassCount).toBe(0)
      expect(yield* sql`SELECT effective, kill_state FROM authority_state`).toEqual([
        { effective: 'PAPER', kill_state: 'CLEAR' },
      ])
      expect(
        assessBacktestSession({
          finalWindow: true,
          ...schedule,
          valuationFailureCount: 0,
          remainingPositionCount: state.ledger.positions.length,
          remainingOpenOrderCount: state.orders.filter(({ order }) =>
            [OrderStatus.New, OrderStatus.PartiallyFilled].includes(order.status),
          ).length,
          reconciliation: {
            status: reconciliation.report.reconciliation.status,
            metrics: reconciliation.report.metrics,
            unknownOrderCount: reconciliation.brokerState.unknownOrderCount,
            unknownMutationCount: reconciliation.riskContext.unknownMutationCount,
          },
        }),
      ).toEqual({ completion: 'COMPLETE', issues: [] })
      return { _tag: 'Coverage' as const }
    }

    if (
      scenario === 'missing-candidate' ||
      scenario === 'no-trade' ||
      scenario === 'no-trade-with-excluded-source' ||
      scenario === 'failed-model-response'
    ) {
      if (scenario === 'no-trade') yield* advanceMarketTo(initialMs + 1)
      const schedule = yield* driveReplaySession(
        runtime,
        (at) =>
          clock.advanceTo(utcInstantFromEpochMillis(at)).pipe(
            Effect.andThen(TestClock.setTime(at)),
            Effect.mapError((cause) => new ReplayBrokerFailure({ message: 'Coverage test clock failed', cause })),
          ),
        initialMs + 1,
        initialMs + 4001,
        true,
      )
      const reconciliation = yield* runtime.reconcile
      const state = yield* broker.snapshot
      expect(schedule.failedPassCount).toBe(0)
      expect(state.orders).toEqual([])
      expect(state.fills).toEqual([])
      if (scenario === 'missing-candidate') {
        expect(schedule.passCount).toBeGreaterThanOrEqual(5)
        expect(yield* sql`SELECT count(*)::int AS count FROM jev_evaluation_requests`).toEqual([{ count: 0 }])
        expect(
          yield* sql`SELECT
          (SELECT count(*)::int FROM intents WHERE account_id = ${accountId}) AS intents,
          (SELECT count(*)::int FROM fills WHERE account_id = ${accountId}) AS fills,
          (SELECT count(*)::int FROM accounting_transactions WHERE account_id = ${accountId}) AS transactions
        `,
        ).toEqual([{ intents: 0, fills: 0, transactions: 0 }])
      }
      const assessment = assessBacktestSession({
        finalWindow: true,
        ...schedule,
        valuationFailureCount: 0,
        remainingPositionCount: state.ledger.positions.length,
        remainingOpenOrderCount: state.orders.filter(({ order }) =>
          [OrderStatus.New, OrderStatus.PartiallyFilled].includes(order.status),
        ).length,
        reconciliation: {
          status: reconciliation.report.reconciliation.status,
          metrics: reconciliation.report.metrics,
          unknownOrderCount: reconciliation.brokerState.unknownOrderCount,
          unknownMutationCount: reconciliation.riskContext.unknownMutationCount,
        },
      })
      if (!noTrade) {
        expect(schedule.unavailableDecisionPassCount).toBeGreaterThan(0)
        expect(assessment).toEqual({ completion: 'INCOMPLETE', issues: [BacktestIssue.MissingDecisionData] })
        if (scenario === 'failed-model-response') {
          expect(schedule.readinessCounts[DecisionReadinessReason.InferenceUnavailable]).toBeGreaterThan(0)
          expect(schedule.readinessCounts[DecisionReadinessReason.NoEligibleCandidate]).toBeUndefined()
        }
      } else {
        expect(schedule.readinessCounts[DecisionReadinessReason.NoEligibleCandidate]).toBeGreaterThan(0)
        expect(schedule.unavailableDecisionPassCount).toBe(0)
        expect(assessment).toEqual({ completion: 'COMPLETE', issues: [] })
      }
      if (scenario === 'no-trade' || scenario === 'no-trade-with-excluded-source') {
        const requestedCount =
          scenario === 'no-trade' ? eligibleEntrySymbols.length : fixture.snapshot.manifest.candidateSymbols?.length
        expect(yield* sql`SELECT count(*)::int AS calls FROM jev_evaluation_requests`).toEqual([
          { calls: requestedCount },
        ])
        expect(yield* sql`SELECT count(*)::int AS batches FROM jev_batch_results`).toEqual([{ batches: 1 }])
        if (scenario === 'no-trade-with-excluded-source')
          expect(
            yield* sql`SELECT count(*)::int AS count FROM jev_batch_plans p,
              jsonb_array_elements(p.payload -> 'candidates') c
              WHERE c ->> 'status' = 'EXCLUDED' AND c ->> 'reason' IN ('not-ready', 'freshness')`,
          ).toEqual([{ count: eligibleEntrySymbols.length - (requestedCount ?? 0) }])
      }
      return { _tag: 'Coverage' as const }
    }

    return undefined
  })
