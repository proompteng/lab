import type { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { compareCodePoint } from '../../compare'
import { OrderType } from '../../execution/contracts'
import { Sha256Schema, strictParseOptions } from '../../schemas'
import { accountTradingDate } from '../../time'
import { ClosureDocumentPaths, jsonbText, jsonbValue } from '../jsonb-paths'
import { runStore, type AccountReconciliationCache, type BrokerSnapshot, type ReconciliationStoreError } from './types'

const ProtectiveStopIntentRowsSchema = Schema.Array(Schema.Struct({ intent_id: Sha256Schema }))
const decodeProtectiveStopIntentRows = Schema.decodeUnknownEffect(ProtectiveStopIntentRowsSchema, strictParseOptions)

export const sameSessionNonStopLimitFilledIntentIds = (
  snapshot: Pick<BrokerSnapshot, 'orders' | 'fills' | 'reconciledAt'>,
): readonly string[] => {
  const sessionDate = accountTradingDate(snapshot.reconciledAt)
  const filledOrderIds = new Set<string>()
  for (const fill of snapshot.fills) {
    if (BigInt(fill.quantityAtoms) > 0n && accountTradingDate(fill.occurredAt) === sessionDate) {
      filledOrderIds.add(fill.brokerOrderId)
    }
  }
  if (filledOrderIds.size === 0) return []
  const intentIds = new Set<string>()
  for (const order of snapshot.orders) {
    if (
      order.intentId !== undefined &&
      order.orderType !== OrderType.StopLimit &&
      filledOrderIds.has(order.brokerOrderId)
    ) {
      intentIds.add(order.intentId)
    }
  }
  return [...intentIds].sort(compareCodePoint)
}

export const buildSessionProtectiveStopIntentQuery = (
  sql: PgClient.PgClient,
  accountId: string,
  candidateIntentIds: readonly string[],
) => sql`
  WITH candidate_intents AS (
    SELECT i.intent_id, i.cycle_id, i.account_id, i.symbol
    FROM intents AS i
    WHERE i.account_id = ${accountId}
      AND i.intent_id IN ${sql.in(candidateIntentIds)}
  ),
  closing_decisions AS (
    SELECT
      closure.cycle_id,
      ${jsonbValue('closure.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids,
      ${jsonbText('closure.document', ClosureDocumentPaths.strategySchemaVersion)} AS strategy_schema_version,
      ${jsonbText('closure.document', ClosureDocumentPaths.strategyExitReason)} AS exit_reason
    FROM autonomous_cycle_paper_closures AS closure
    WHERE closure.cycle_id IN (SELECT cycle_id FROM candidate_intents)
    UNION ALL
    SELECT
      replan.cycle_id,
      ${jsonbValue('replan.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids,
      ${jsonbText('replan.document', ClosureDocumentPaths.strategySchemaVersion)} AS strategy_schema_version,
      ${jsonbText('replan.document', ClosureDocumentPaths.strategyExitReason)} AS exit_reason
    FROM autonomous_cycle_paper_close_replans AS replan
    WHERE replan.cycle_id IN (SELECT cycle_id FROM candidate_intents)
  )
  SELECT stopped.intent_id
  FROM (
    SELECT DISTINCT ci.intent_id
    FROM candidate_intents AS ci
    JOIN closing_decisions AS cd
      ON cd.cycle_id = ci.cycle_id
      AND cd.ordered_intent_ids ? ci.intent_id
    WHERE cd.strategy_schema_version = 'bayn.jev-exit-target.v5'
      AND (
        cd.exit_reason = 'PROTECTIVE_STOP'
        OR (
          cd.exit_reason = 'PROTECTION_RELEASED'
          AND EXISTS (
            SELECT 1
            FROM native_protection_cancel_commands AS c
            JOIN intents AS pi ON pi.intent_id = c.intent_id AND pi.account_id = c.account_id
            WHERE c.account_id = ci.account_id
              AND pi.cycle_id = ci.cycle_id
              AND pi.symbol = ci.symbol
              AND NOT c.reanchor
              AND c.exit_target ->> 'reason' = 'PROTECTIVE_STOP'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM native_protection_cancel_commands AS c
            JOIN intents AS pi ON pi.intent_id = c.intent_id AND pi.account_id = c.account_id
            WHERE c.account_id = ci.account_id
              AND pi.cycle_id = ci.cycle_id
              AND pi.symbol = ci.symbol
              AND NOT c.reanchor
              AND c.exit_target ->> 'reason' IS NOT NULL
              AND c.exit_target ->> 'reason' NOT IN ('PROTECTIVE_STOP', 'PROTECTION_RELEASED')
          )
        )
      )
  ) AS stopped
  ORDER BY stopped.intent_id COLLATE "C" ASC
`

export const readSessionProtectiveStopIntentIds = (
  sql: PgClient.PgClient,
  accountId: string,
  snapshot: Pick<BrokerSnapshot, 'orders' | 'fills' | 'reconciledAt'>,
  intentsFp: string,
  cache: AccountReconciliationCache,
): Effect.Effect<readonly string[], ReconciliationStoreError> => {
  const candidateIntentIds = sameSessionNonStopLimitFilledIntentIds(snapshot)
  if (candidateIntentIds.length === 0) return Effect.succeed([])
  const key = `${intentsFp}|${candidateIntentIds.join(',')}`
  const cached = cache.protectiveStopIntents
  if (cached?.key === key) return Effect.succeed(cached.intentIds)
  return runStore(
    'reconcile',
    buildSessionProtectiveStopIntentQuery(sql, accountId, candidateIntentIds).pipe(
      Effect.flatMap(decodeProtectiveStopIntentRows),
      Effect.map((rows) => {
        const intentIds = Object.freeze(rows.map((row) => row.intent_id))
        cache.protectiveStopIntents = { key, intentIds }
        return intentIds
      }),
    ),
  )
}
