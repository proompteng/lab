import type { PgClient } from '@effect/sql-pg'
import type { Fragment } from 'effect/sql/Statement'

export const entryAllocationDocumentColumns = (sql: PgClient.PgClient): Fragment => sql`
  target_plan_status text PATH '$.targetPlan.status',
  target_weights jsonb PATH '$.plannerInput.targetWeights',
  allocation_capital_micros text PATH '$.plannerInput.allocationCapitalMicros',
  max_daily_traded_notional_micros text PATH '$.riskPolicy.maxDailyTradedNotionalMicros',
  entry_restriction text PATH '$.plannerInput.entryRestriction',
  planner_input jsonb PATH '$.plannerInput',
  bindings_account_id text PATH '$.bindings.accountId',
  planner_broker_state jsonb PATH '$.plannerInput.brokerState',
  strategy_obs_purpose text PATH '$.strategyDecision.evidence.observation.portfolio.purpose',
  strategy_obs_broker_state jsonb PATH '$.strategyDecision.evidence.observation.portfolio.brokerState'
`

export const entryAllocationPriorTurnoverSubquery = (
  sql: PgClient.PgClient,
  accountIdExpr: Fragment,
  sessionDateExpr: Fragment,
  createdAtExpr: Fragment,
): Fragment => sql`
  SELECT coalesce(sum(transaction.notional_micros), 0)::text
  FROM accounting_transactions AS transaction
  WHERE transaction.account_id = ${accountIdExpr}
    AND transaction.occurred_at <= ${createdAtExpr}
    AND transaction.occurred_at >= (${sessionDateExpr}::timestamp AT TIME ZONE 'America/New_York')
    AND transaction.occurred_at < ((${sessionDateExpr} + 1)::timestamp AT TIME ZONE 'America/New_York')
    AND EXISTS (
      SELECT 1 FROM accounting_receipts AS receipt
      WHERE receipt.intent_id = transaction.intent_id
        AND receipt.broker_event_id = transaction.broker_event_id
        AND receipt.recorded_at <= ${createdAtExpr}
    )
`

export const entryAllocationFactsProjection = (sql: PgClient.PgClient, source: Fragment): Fragment => sql`
  SELECT jsonb_build_object(
    'noTrade', coalesce(src.target_plan_status = 'NO_TRADE', false),
    'positiveTarget', EXISTS (
      SELECT 1 FROM jsonb_each_text(coalesce(src.target_weights, '{}'::jsonb))
      AS weight(symbol, value) WHERE weight.value::numeric > 0
    ),
    'flat', NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(planning.broker_state -> 'positions') AS position
      WHERE (position ->> 'quantityAtoms')::numeric <> 0
    ),
    'allocationCapitalMicros', src.allocation_capital_micros,
    'maximumTurnoverMicros', src.max_daily_traded_notional_micros,
    'priorRecordedTurnoverMicros', (
      ${entryAllocationPriorTurnoverSubquery(sql, sql`src.account_id`, sql`src.execution_session_date`, sql`src.created_at`)}
    )
  ) AS facts
  FROM (${source}) AS src
  CROSS JOIN LATERAL (
    SELECT coalesce(
      src.planner_broker_state,
      CASE WHEN src.strategy_obs_purpose = 'ENTRY' THEN src.strategy_obs_broker_state END
    ) AS broker_state
  ) AS planning
  WHERE src.entry_restriction IS DISTINCT FROM 'P2_SHADOW_ONLY'
    AND jsonb_typeof(src.planner_input) = 'object'
    AND src.bindings_account_id = src.account_id
    AND jsonb_typeof(planning.broker_state -> 'positions') = 'array'
`

/** Composed into the single status read so a new session cannot change the attribution midway through the read. */
export const lastEntryAllocationQuery = (sql: PgClient.PgClient) =>
  entryAllocationFactsProjection(
    sql,
    sql`
      SELECT
        cycle.account_id,
        cycle.execution_session_date,
        decision.created_at,
        jt.target_plan_status,
        jt.target_weights,
        jt.allocation_capital_micros,
        jt.max_daily_traded_notional_micros,
        jt.entry_restriction,
        jt.planner_input,
        jt.bindings_account_id,
        jt.planner_broker_state,
        jt.strategy_obs_purpose,
        jt.strategy_obs_broker_state
      FROM last_cycle AS cycle
      JOIN autonomous_cycle_shadow_decisions AS decision ON decision.cycle_id = cycle.cycle_id
      LEFT JOIN LATERAL JSON_TABLE(
        decision.document,
        '$'
        COLUMNS (
          ${entryAllocationDocumentColumns(sql)}
        )
      ) AS jt ON true
      WHERE cycle.account_id = (SELECT account_id FROM selected_account)
        AND cycle.state = 'NO_TRADE'
    `,
  )
