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

/** Reuse the observed cycle's projection or read the prior decision when a new cycle is active.
 * Metadata v2+ records inapplicable allocation facts as NULL. Only older decisions need the document.
 */
export const lastEntryAllocationQuery = (sql: PgClient.PgClient): Fragment => sql`
  WITH retained AS (
    SELECT cycle_id, account_id, execution_session_date
    FROM last_cycle
    WHERE account_id = (SELECT account_id FROM selected_account)
      AND state = 'NO_TRADE'
  ), metadata AS (
    SELECT meta.account_id, meta.created_at, meta.entry_allocation_facts
    FROM execution_shadow_decision_metadata AS meta
    JOIN retained USING (cycle_id)
    WHERE meta.metadata_version >= 2
  ), documents AS (
    SELECT
      observed.created_at,
      observed.target_plan_status,
      observed.target_weights,
      observed.allocation_capital_micros,
      observed.max_daily_traded_notional_micros,
      observed.entry_restriction,
      observed.planner_input,
      observed.bindings_account_id,
      observed.planner_broker_state,
      observed.strategy_obs_purpose,
      observed.strategy_obs_broker_state
    FROM observed_decision AS observed
    JOIN retained USING (cycle_id)
    WHERE NOT EXISTS (SELECT 1 FROM metadata)
    UNION ALL
    SELECT decision.created_at, fields.*
    FROM autonomous_cycle_shadow_decisions AS decision
    JOIN retained USING (cycle_id)
    CROSS JOIN LATERAL JSON_TABLE(
      cycle_decision_document(decision.document), '$' COLUMNS (${entryAllocationDocumentColumns(sql)})
    ) AS fields
    WHERE NOT EXISTS (SELECT 1 FROM metadata)
      AND NOT EXISTS (SELECT 1 FROM observed_decision WHERE cycle_id = decision.cycle_id)
  ), allocation AS (
    SELECT account_id, created_at, entry_allocation_facts AS facts
    FROM metadata
    WHERE entry_allocation_facts IS NOT NULL
    UNION ALL
    SELECT src.bindings_account_id, src.created_at, jsonb_build_object(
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
      'maximumTurnoverMicros', src.max_daily_traded_notional_micros
    )
    FROM documents AS src
    CROSS JOIN LATERAL (
      SELECT coalesce(
        src.planner_broker_state,
        CASE WHEN src.strategy_obs_purpose = 'ENTRY' THEN src.strategy_obs_broker_state END
      ) AS broker_state
    ) AS planning
    WHERE src.entry_restriction IS DISTINCT FROM 'P2_SHADOW_ONLY'
      AND jsonb_typeof(src.planner_input) = 'object'
      AND jsonb_typeof(planning.broker_state -> 'positions') = 'array'
  )
  SELECT allocation.facts || jsonb_build_object('priorRecordedTurnoverMicros', (
    SELECT coalesce(sum(transaction.notional_micros), 0)::text
    FROM accounting_transactions AS transaction
    WHERE transaction.account_id = retained.account_id
      AND transaction.occurred_at <= allocation.created_at
      AND transaction.occurred_at >= (retained.execution_session_date::timestamp AT TIME ZONE 'America/New_York')
      AND transaction.occurred_at < ((retained.execution_session_date + 1)::timestamp AT TIME ZONE 'America/New_York')
      AND EXISTS (
        SELECT 1 FROM accounting_receipts AS receipt
        WHERE receipt.intent_id = transaction.intent_id
          AND receipt.broker_event_id = transaction.broker_event_id
          AND receipt.recorded_at <= allocation.created_at
      )
  )) AS facts
  FROM retained
  JOIN allocation USING (account_id)
`
