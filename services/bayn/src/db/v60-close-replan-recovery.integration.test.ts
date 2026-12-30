import { expect, setDefaultTimeout, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { clientOrderIdForIntentId } from '../execution/intents/domain'
import { JevPurpose } from '../jev/portfolio'
import { ExecutionCycleClosureStore } from './execution-cycle-closure'
import {
  atObservation,
  describeNativeJevPostgres,
  replayAccountId,
  nativeInput,
  seedManagedPosition,
} from './jev-native-postgres.test-support'
import { buildReleaseEntry, withReleaseProviders } from './protection-release-dispatch.test-support'
import { verifyJevPortfolioSources } from './jev-position-postgres'

setDefaultTimeout(30_000)

describeNativeJevPostgres((postgres) => {
  test('sibling cycle JevPositionStore verification accepts open LIMIT close order owned by autonomous_cycle_paper_close_replans and rejects invalid rows', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio } = yield* seedManagedPosition({ nativeProtection: 'strategy' })
        const sql = yield* PgClient.PgClient
        const siblingIntentId = 'a'.repeat(64)
        const siblingOpenOrder = {
          schemaVersion: 'bayn.order.v3' as const,
          accountId: replayAccountId,
          brokerOrderId: 'sibling-replan-open-limit',
          clientOrderId: clientOrderIdForIntentId(siblingIntentId),
          intentId: siblingIntentId,
          symbol: 'NVDA',
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: '1000000000',
          filledQuantityAtoms: '0',
          limitPriceMicros: '125000000',
          status: OrderStatus.New,
          observedAt: portfolio.brokerState.reconciliation.reconciledAt,
        }
        const siblingState = {
          ...portfolio.brokerState,
          orders: [...portfolio.brokerState.orders, siblingOpenOrder],
        }
        const siblingPortfolio = {
          ...portfolio,
          purpose: JevPurpose.Entry as const,
          brokerState: siblingState,
        }

        // Verify inside a rolled-back transaction using temp tables mirroring production schema predicates.
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const otherCycleId = 'f'.repeat(64)
              const [baseIntent] = yield* sql<{
                readonly account_id: string
                readonly strategy_name: string
                readonly policy_hash: string
                readonly authority_generation_hash: string
                readonly created_at: string
                readonly updated_at: string
              }>`
              SELECT account_id, strategy_name, policy_hash, authority_generation_hash, created_at, updated_at
              FROM intents
              LIMIT 1
            `
              if (baseIntent === undefined) throw new Error('Expected seeded intent')
              const [baseCycle] = yield* sql<{ readonly execution_close_at: string }>`
              SELECT execution_close_at FROM autonomous_cycles LIMIT 1
            `
              if (baseCycle === undefined) throw new Error('Expected seeded cycle')
              yield* sql`
              INSERT INTO autonomous_cycles (
                cycle_id, schema_version, identity_schema_version, strategy_name,
                qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
                signal_session_date, signal_calendar_version,
                execution_policy_schema_version, execution_policy_hash,
                strategy_execution_model_hash, submission_window_ms,
                submission_cutoff_before_open_ms, submission_cutoff_after_open_ms,
                warmup_after_open_ms, submission_cutoff_before_close_ms,
                window_schema_version, execution_calendar_schema_version,
                execution_calendar_source, execution_calendar_hash, execution_session_date,
                signal_close_at, publication_deadline_at, submission_open_at,
                execution_open_at, execution_close_at, submission_cutoff_at, state, snapshot_id,
                decision_hash, terminal_reason, state_version,
                created_at, updated_at, terminal_at
              )
              SELECT
                ${otherCycleId}, schema_version, identity_schema_version, strategy_name,
                qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal + 1,
                signal_session_date, signal_calendar_version,
                execution_policy_schema_version, execution_policy_hash,
                strategy_execution_model_hash, submission_window_ms,
                submission_cutoff_before_open_ms, submission_cutoff_after_open_ms,
                warmup_after_open_ms, submission_cutoff_before_close_ms,
                window_schema_version, execution_calendar_schema_version,
                execution_calendar_source, execution_calendar_hash, execution_session_date,
                signal_close_at, publication_deadline_at, submission_open_at,
                execution_open_at, execution_close_at, submission_cutoff_at, 'PENDING', NULL,
                NULL, NULL, 1,
                ${baseIntent.created_at}, ${baseIntent.created_at}, NULL
              FROM autonomous_cycles
              LIMIT 1
            `
              yield* sql`
              UPDATE autonomous_cycles
              SET state = 'ACTIVE', state_version = 2, updated_at = ${baseIntent.updated_at}
              WHERE cycle_id = ${otherCycleId}
            `
              yield* sql`
              INSERT INTO intents (
                intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
                time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
                created_at, updated_at, cycle_id, strategy_name, decision_hash, policy_hash,
                authority_generation_hash
              ) VALUES (
                ${siblingOpenOrder.intentId}, 'bayn.execution-intent.v5', ${baseIntent.account_id},
                ${siblingOpenOrder.clientOrderId}, 'NVDA', 'SELL', 'LIMIT', 'DAY',
                1000000000, 125000000, 125000000, 'PLANNED',
                ${baseIntent.created_at}, ${baseIntent.created_at}, ${otherCycleId},
                ${baseIntent.strategy_name}, ${'7'.repeat(64)}, ${baseIntent.policy_hash},
                ${baseIntent.authority_generation_hash}
              )
            `
              yield* sql`
              INSERT INTO autonomous_cycle_paper_close_replans (
                content_hash, cycle_id, document, created_at, expires_at
              )
              VALUES (
                ${'8'.repeat(64)},
                ${otherCycleId},
                ${sql.json({
                  schemaVersion: 'bayn.paper-cycle-closure.v1',
                  contentHash: '8'.repeat(64),
                  cycleId: otherCycleId,
                  createdAt: baseIntent.created_at,
                  expiresAt: baseCycle.execution_close_at,
                  document: {
                    schemaVersion: 'bayn.paper-cycle-decision.v2',
                    contentHash: '9'.repeat(64),
                    orderedIntentIds: [siblingOpenOrder.intentId],
                  },
                })},
                ${baseIntent.created_at},
                ${baseCycle.execution_close_at}
              )
            `
              const store = yield* ExecutionCycleClosureStore
              expect(yield* store.containsIntent(siblingOpenOrder.intentId)).toBe(true)

              const ownedCycleId = nativeInput.cycleId
              const checkSibling = (targetPortfolio = siblingPortfolio) =>
                Effect.result(verifyJevPortfolioSources(sql, ownedCycleId, targetPortfolio))

              // Valid open LIMIT close order owned by sibling ACTIVE cycle's replan must succeed.
              const ok = yield* checkSibling()
              if (Result.isFailure(ok)) throw ok.failure

              // Negative case 1: LIMIT open order NOT bound to any closure/replan must fail closed.
              const unboundIntentId = 'b'.repeat(64)
              const unboundClientOrderId = clientOrderIdForIntentId(unboundIntentId)
              yield* sql`
              INSERT INTO intents (
                intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
                time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
                created_at, updated_at, cycle_id, strategy_name, decision_hash, policy_hash,
                authority_generation_hash
              ) VALUES (
                ${unboundIntentId}, 'bayn.execution-intent.v5', ${baseIntent.account_id},
                ${unboundClientOrderId}, 'NVDA', 'SELL', 'LIMIT', 'DAY',
                1000000000, 125000000, 125000000, 'PLANNED',
                ${baseIntent.created_at}, ${baseIntent.created_at}, ${otherCycleId},
                ${baseIntent.strategy_name}, ${'6'.repeat(64)}, ${baseIntent.policy_hash},
                ${baseIntent.authority_generation_hash}
              )
            `
              const unboundLimit = yield* checkSibling({
                ...siblingPortfolio,
                brokerState: {
                  ...siblingState,
                  orders: [
                    ...portfolio.brokerState.orders,
                    {
                      ...siblingOpenOrder,
                      intentId: unboundIntentId,
                      clientOrderId: unboundClientOrderId,
                    },
                  ],
                },
              })
              expect(Result.isFailure(unboundLimit)).toBe(true)

              // Negative case 2: non-ACTIVE sibling cycle must fail closed.
              yield* sql`
              UPDATE autonomous_cycles
              SET state = 'BLOCKED', terminal_reason = 'BLOCKED_RISK', terminal_at = ${baseIntent.updated_at},
                  state_version = 3, updated_at = ${baseIntent.updated_at}
              WHERE cycle_id = ${otherCycleId}
            `
              const inactive = yield* checkSibling()
              expect(Result.isFailure(inactive)).toBe(true)

              // Negative case 3: unknown intent id must fail closed.
              const unknown = yield* checkSibling({
                ...siblingPortfolio,
                brokerState: {
                  ...siblingState,
                  orders: [...portfolio.brokerState.orders, { ...siblingOpenOrder, intentId: '0'.repeat(64) }],
                },
              })
              expect(Result.isFailure(unknown)).toBe(true)

              return yield* Effect.fail('rollback' as const)
            }),
          )
          .pipe(Effect.catch((e) => (e === 'rollback' ? Effect.void : Effect.fail(e))))
      }),
    )
  })

  test('superseded untouched APPROVED close intent does not block paper_cycle_completion_evidence_matches after replan fills', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { entryDocument } = yield* withReleaseProviders(atObservation(buildReleaseEntry))
        const { portfolio } = yield* seedManagedPosition({
          nativeProtection: 'strategy',
          entryDocument,
          completeNativeEntry: true,
          settleEntry: true,
          observedAt: new Date(Date.parse(entryDocument.createdAt) + 3 * 60_000 + 2_000).toISOString(),
        })
        const sql = yield* PgClient.PgClient
        const [entryCycle] = yield* sql<{ readonly cycle_id: string; readonly decision_hash: string }>`
          SELECT cycle_id, decision_hash FROM autonomous_cycles WHERE decision_hash IS NOT NULL LIMIT 1
        `
        if (entryCycle === undefined) throw new Error('Expected seeded bound cycle')
        const [baseIntent] = yield* sql<{
          readonly account_id: string
          readonly strategy_name: string
          readonly policy_hash: string
          readonly authority_generation_hash: string
          readonly risk_decision_id: string
          readonly created_at: string
          readonly updated_at: string
        }>`
          SELECT account_id, strategy_name, policy_hash, authority_generation_hash, risk_decision_id, created_at, updated_at
          FROM intents
          WHERE risk_decision_id IS NOT NULL
          LIMIT 1
        `
        if (baseIntent === undefined) throw new Error('Expected seeded risk-approved intent')
        const approvedCloseAt = new Date(
          Date.parse(portfolio.brokerState.reconciliation.reconciledAt) + 10_000,
        ).toISOString()
        const reconciledAt = new Date(Date.parse(approvedCloseAt) + 120_000).toISOString()
        const expiredCloseIntentId = 'c'.repeat(64)
        const expiredRiskDecisionId = 'd'.repeat(64)

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${approvedCloseAt} WHERE account_id = ${replayAccountId}`
              yield* sql`
              INSERT INTO intents (
                intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
                time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
                created_at, updated_at, cycle_id, strategy_name, decision_hash, policy_hash,
                authority_generation_hash
              ) VALUES (
                ${expiredCloseIntentId}, 'bayn.execution-intent.v5', ${baseIntent.account_id},
                ${clientOrderIdForIntentId(expiredCloseIntentId)}, 'AAPL', 'SELL', 'LIMIT', 'DAY',
                1000000000, 100000000, 100000000, 'PLANNED',
                ${approvedCloseAt}, ${approvedCloseAt}, ${entryCycle.cycle_id},
                ${baseIntent.strategy_name}, ${'a'.repeat(64)}, ${baseIntent.policy_hash},
                ${baseIntent.authority_generation_hash}
              )
            `
              const [baseRisk] = yield* sql<{ readonly schema_version: string }>`
              SELECT schema_version FROM risk_decisions WHERE decision_id = ${baseIntent.risk_decision_id} LIMIT 1
            `
              if (baseRisk === undefined) throw new Error('Expected seeded risk decision')
              yield* sql`
              INSERT INTO risk_decisions (
                decision_id, schema_version, input_hash, intent_id, policy_hash,
                outcome, reason_codes, decided_at, expires_at
              ) VALUES (
                ${expiredRiskDecisionId}, ${baseRisk.schema_version}, ${'b'.repeat(64)},
                ${expiredCloseIntentId}, ${baseIntent.policy_hash},
                'APPROVED', ARRAY[]::text[], ${approvedCloseAt},
                ${new Date(Date.parse(approvedCloseAt) + 60_000).toISOString()}
              )
            `
              const approvedUpdateAt = new Date(Date.parse(approvedCloseAt) + 1).toISOString()
              yield* sql`
              UPDATE intents
              SET state = 'APPROVED', risk_decision_id = ${expiredRiskDecisionId},
                  state_version = state_version + 1, updated_at = ${approvedUpdateAt}
              WHERE intent_id = ${expiredCloseIntentId}
            `
              const r = portfolio.brokerState.reconciliation
              yield* sql`
              INSERT INTO reconciliations (
                reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
                content_hash, status, discrepancies, reconciled_at
              ) VALUES (
                ${'5'.repeat(64)}, ${r.schemaVersion}, ${r.accountId}, ${r.expectedHash}, ${r.expectedHash},
                ${'6'.repeat(64)}, 'EXACT', '[]'::jsonb, ${reconciledAt}
              )
            `
              const [row] = yield* sql<{ readonly matches: boolean }>`
              SELECT paper_cycle_completion_evidence_matches(
                ${entryCycle.cycle_id},
                ${entryCycle.decision_hash},
                ${reconciledAt}::timestamptz
              ) AS matches
            `
              expect(row?.matches).toBe(true)
              return yield* Effect.fail('rollback')
            }),
          )
          .pipe(Effect.catch((e) => (e === 'rollback' ? Effect.void : Effect.fail(e))))
      }),
    )
  })
})
