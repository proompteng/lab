import { decodeBe30Command } from '../execution/be30'
import { RecordedEntryFeatureFlagsSchema } from '../feature-flags/catalog'
import { canonicalJsonEqualV1 } from '../hash'
import { JevPositionExitPolicySchema } from '../jev/exit-policy'
import { XenonHistorySchema } from '../jev/xenon-history'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Schema } from 'effect'
import { JevExitReason, JevExitTargetSchema, makeJevExitTargetSchema } from '../jev/exit'
import { incumbentXenonPolicyDescriptor } from '../jev/setups/incumbent-policy'
import type { AnySetupDefinition, CompiledServingPolicy } from '../jev/setups/types'
import { readOnlyOpeningEntry } from './xenon-opening'

import { operationalError } from '../errors'
import { FillSchema } from '../execution/contracts'
import { reconciledXenonEquityPolicyHashes, usesReconciledXenonBaskets } from '../jev/protocol-schema'
import { isJevProtocolV52OrNewer } from '../jev/protocol-features'
import {
  decodeJevPortfolio,
  isTerminalJevOrder,
  currentProtectionEvidenceVersion,
  JevInventoryDebitSchema,
  JevPositionStore,
  JevPurpose,
  type JevPortfolio,
} from '../jev/portfolio'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import {
  ClosureDocumentPaths,
  DecisionDocumentPaths,
  ProtectionJsonbPaths,
  jsonbNumeric,
  jsonbText,
  jsonbValue,
} from './jsonb-paths'

const requireMatch = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]),
  strictParseOptions,
)

export interface VerifyJevPortfolioSourcesOptions {
  readonly skipAlreadyReadSelfChecks?: boolean
  readonly skipReconciliationCheck?: boolean
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

const verifyJevPortfolioSourcesWithOptions = (
  sql: PgClient.PgClient,
  cycleId: string,
  portfolio: JevPortfolio,
  options?: VerifyJevPortfolioSourcesOptions,
) =>
  Effect.gen(function* () {
    const state = portfolio.brokerState
    const r = state.reconciliation
    if (options?.skipReconciliationCheck !== true) {
      yield* requireMatch(
        yield* sql`
    SELECT EXISTS (
      SELECT 1 FROM reconciliations WHERE reconciliation_id = ${r.reconciliationId}
        AND account_id = ${state.account.accountId} AND expected_hash = ${r.expectedHash}
        AND observed_hash = ${r.observedHash} AND content_hash = ${r.contentHash}
        AND status = 'EXACT' AND discrepancies = '[]'::jsonb AND reconciled_at = ${r.reconciledAt}::timestamptz
    ) AS matches
  `,
      )
    }
    const externalOpenIntentIds = [
      ...new Set(
        state.orders
          .filter(
            (order) =>
              !isTerminalJevOrder(order.status) &&
              (portfolio.purpose === JevPurpose.Entry || portfolio.exitPolicy.plans[order.symbol] === undefined),
          )
          .map((order) => order.intentId),
      ),
    ]
    if (externalOpenIntentIds.some((id) => id === undefined)) {
      return yield* operationalError({
        component: 'database',
        operation: 'jev-position',
        message: 'Concurrent open order is missing its durable intent identity',
      })
    }
    const verifiedExternalIntentIds = externalOpenIntentIds.filter((id): id is string => id !== undefined).sort()
    if (verifiedExternalIntentIds.length > 0) {
      yield* requireMatch(
        yield* sql`
      SELECT (
        SELECT count(*)::integer FROM intents i
        WHERE i.account_id = ${state.account.accountId}
          AND i.intent_id = ANY(${verifiedExternalIntentIds}::text[])
          AND (
            i.protection IS NOT NULL
            OR (
              i.order_type = 'LIMIT'
              AND EXISTS (
                SELECT 1 FROM (
                  SELECT c.cycle_id,
                    CASE
                      WHEN cm.cycle_id IS NOT NULL THEN cm.ordered_intent_ids
                      ELSE fb.ordered_intent_ids
                    END AS ordered_intent_ids
                  FROM autonomous_cycle_paper_closures c
                  LEFT JOIN execution_cycle_closure_metadata cm
                    ON cm.cycle_id = c.cycle_id
                  LEFT JOIN LATERAL (
                    SELECT ${jsonbValue('c.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
                    WHERE cm.cycle_id IS NULL
                    OFFSET 0
                  ) fb ON cm.cycle_id IS NULL
                  UNION ALL
                  SELECT r.cycle_id,
                    CASE
                      WHEN rm.content_hash IS NOT NULL THEN rm.ordered_intent_ids
                      ELSE fb.ordered_intent_ids
                    END AS ordered_intent_ids
                  FROM autonomous_cycle_paper_close_replans r
                  LEFT JOIN execution_cycle_close_replan_metadata rm
                    ON rm.content_hash = r.content_hash
                  LEFT JOIN LATERAL (
                    SELECT ${jsonbValue('r.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
                    WHERE rm.content_hash IS NULL
                    OFFSET 0
                  ) fb ON rm.content_hash IS NULL
                ) cl
                JOIN autonomous_cycles c ON c.cycle_id = cl.cycle_id
                WHERE cl.cycle_id = i.cycle_id
                  AND c.account_id = i.account_id
                  AND c.state = 'ACTIVE'
                  AND c.cycle_id <> ${cycleId}
                  AND cl.ordered_intent_ids ? i.intent_id
              )
            )
          )
      ) = ${verifiedExternalIntentIds.length} AS matches
    `,
      )
    }
    if (portfolio.purpose !== JevPurpose.Manage) return
    if (
      options?.skipAlreadyReadSelfChecks !== true &&
      portfolio.xenonOpeningEntryOnly === true &&
      !(yield* readOnlyOpeningEntry(sql, portfolio))
    )
      return yield* operationalError({
        component: 'database',
        operation: 'jev-position',
        message: 'Unmatched opening evidence conflicts with the reconciled fill history',
      })
    const sortedEntryIntentIdsJson = JSON.stringify([...portfolio.entryIntentIds].sort())
    yield* requireMatch(
      yield* sql`
    WITH target_meta AS MATERIALIZED (
      SELECT
        cycle.account_id,
        meta.account_id AS binding_account_id,
        meta.strategy_decision_hash,
        meta.authority_generation_hash,
        meta.strategy_decision_schema_version,
        meta.strategy_exit_policy,
        meta.strategy_observation_equity_policy_hash,
        meta.strategy_observation_xenon_history,
        meta.strategy_feature_flags,
        meta.created_at,
        meta.ordered_intent_ids
      FROM execution_shadow_decision_metadata AS meta
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = meta.cycle_id
      WHERE meta.cycle_id = ${cycleId}
        AND meta.decision_hash = ${portfolio.entryDecisionHash}
        AND meta.metadata_version >= 2
        AND cycle.strategy_name = 'jev'
        AND cycle.account_id = ${state.account.accountId}
    ), target_decision AS MATERIALIZED (
      SELECT * FROM target_meta
      UNION ALL
      SELECT
        cycle.account_id,
        doc."bindings" ->> 'accountId' AS binding_account_id,
        doc."bindings" ->> 'strategyDecisionHash' AS strategy_decision_hash,
        doc."bindings" ->> 'authorityGenerationHash' AS authority_generation_hash,
        doc."strategyDecision" ->> 'schemaVersion' AS strategy_decision_schema_version,
        doc."strategyDecision" -> 'exitPolicy' AS strategy_exit_policy,
        doc."strategyDecision" #>> '{evidence,observation,protocol,equityPolicyHash}' AS strategy_observation_equity_policy_hash,
        doc."strategyDecision" #> '{evidence,observation,xenonHistory}' AS strategy_observation_xenon_history,
        doc."strategyDecision" -> 'featureFlags' AS strategy_feature_flags,
        (doc."createdAt")::timestamptz AS created_at,
        doc."orderedIntentIds" AS ordered_intent_ids
      FROM autonomous_cycle_shadow_decisions AS decision
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = decision.cycle_id
      CROSS JOIN LATERAL jsonb_to_record(cycle_decision_document(decision.document)) AS doc(
        "bindings" jsonb,
        "strategyDecision" jsonb,
        "createdAt" text,
        "orderedIntentIds" jsonb
      )
      WHERE NOT EXISTS (SELECT 1 FROM target_meta)
        AND decision.cycle_id = ${cycleId}
        AND decision.decision_hash = ${portfolio.entryDecisionHash}
        AND cycle.strategy_name = 'jev'
        AND cycle.account_id = ${state.account.accountId}
    )
    SELECT EXISTS (
      SELECT 1 FROM target_decision AS td
      WHERE td.binding_account_id = td.account_id
        AND td.strategy_decision_schema_version IN ('bayn.jev-entry-target.v7', 'bayn.entry-ablation-target.v1', 'bayn.repeated-momentum-target.v1', 'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
        AND td.strategy_exit_policy = ${JSON.stringify(portfolio.exitPolicy)}::jsonb
        AND (${portfolio.xenonOpeningEntryOnly !== true} OR
             td.strategy_observation_equity_policy_hash = ANY(${reconciledXenonEquityPolicyHashes}::text[]))
        AND td.strategy_observation_xenon_history
            IS NOT DISTINCT FROM ${portfolio.xenonHistory === undefined ? null : JSON.stringify(portfolio.xenonHistory)}::jsonb
        AND td.strategy_feature_flags
            IS NOT DISTINCT FROM ${portfolio.entryFeatureFlags === undefined ? null : JSON.stringify(portfolio.entryFeatureFlags)}::jsonb
        AND NOT EXISTS (
          SELECT 1 FROM intents AS intent WHERE intent.cycle_id = ${cycleId} AND td.ordered_intent_ids ? intent.intent_id
            AND (intent.account_id <> td.account_id OR intent.strategy_name <> 'jev'
              OR intent.decision_hash IS DISTINCT FROM td.strategy_decision_hash
              OR intent.authority_generation_hash IS DISTINCT FROM td.authority_generation_hash)
        )
        AND td.created_at <= ${portfolio.entryFills[0]?.occurredAt ?? r.reconciledAt}::timestamptz
        AND ARRAY(SELECT value FROM jsonb_array_elements_text(td.ordered_intent_ids) AS item(value) ORDER BY value COLLATE "C")
          = ARRAY(SELECT jsonb_array_elements_text(${sortedEntryIntentIdsJson}::jsonb))
    ) AND ARRAY(
      SELECT i.intent_id FROM intents i JOIN target_decision AS td ON true
      WHERE i.cycle_id = ${cycleId}
        AND td.ordered_intent_ids ? i.intent_id ORDER BY i.intent_id COLLATE "C"
    ) = ARRAY(SELECT jsonb_array_elements_text(${sortedEntryIntentIdsJson}::jsonb)) AS matches
  `,
    )
    if (options?.skipAlreadyReadSelfChecks !== true) {
      const protection = yield* readProtectionEvidence(
        sql,
        cycleId,
        portfolio.entryDecisionHash,
        portfolio.protectionEvidenceVersion,
        r.reconciledAt,
        portfolio.managedSymbol,
        options?.servingPolicy === undefined ? undefined : { servingPolicy: options.servingPolicy },
      )
      if (
        !canonicalJsonEqualV1(protection.be30Command ?? null, portfolio.be30Command ?? null) ||
        JSON.stringify(protection.protectionIntentIds) !== JSON.stringify(portfolio.protectionIntentIds) ||
        protection.exitRequestedAt !== portfolio.exitRequestedAt ||
        protection.profitExitRequested !== portfolio.profitExitRequested ||
        JSON.stringify(protection.protectionDisposals) !== JSON.stringify(portfolio.protectionDisposals)
      )
        return yield* operationalError({
          component: 'database',
          operation: 'jev-position',
          message: 'Protection evidence differs from its durable entry binding',
        })
      const debit = yield* readEntryInventoryDebit(
        sql,
        portfolio.brokerState.account.accountId,
        [...new Set(portfolio.entryFills.map((fill) => fill.symbol))].sort(),
        portfolio.entryFills[0]?.occurredAt ?? r.reconciledAt,
        r.reconciledAt,
      )
      if (
        debit.quantityAtoms !== portfolio.entryInventoryDebit.quantityAtoms ||
        debit.costBasisMicros !== portfolio.entryInventoryDebit.costBasisMicros
      )
        return yield* operationalError({
          component: 'database',
          operation: 'jev-position',
          message: 'Held position inventory debit differs from posted accounting',
        })
    }
    for (const fill of portfolio.entryFills) {
      yield* requireMatch(
        yield* sql`
      SELECT EXISTS (
        SELECT 1 FROM fills AS fill JOIN broker_events AS event ON event.event_id = fill.event_id
        JOIN accounting_transactions AS transaction ON transaction.broker_event_id = event.event_id
        JOIN accounting_receipts AS receipt ON receipt.broker_event_id = event.event_id
        WHERE fill.account_id = ${fill.accountId} AND fill.fill_id = ${fill.fillId}
          AND fill.broker_order_id = ${fill.brokerOrderId} AND fill.client_order_id = ${fill.clientOrderId}
          AND fill.intent_id = ${fill.intentId ?? null} AND fill.symbol = ${fill.symbol} AND fill.side = ${fill.side}
          AND fill.quantity_atoms = ${fill.quantityAtoms} AND fill.price_atoms = ${fill.priceAtoms}
          AND fill.fee_micros = ${fill.feeMicros} AND event.occurred_at = ${fill.occurredAt}::timestamptz
          AND event.observed_at <= ${r.reconciledAt}::timestamptz AND receipt.recorded_at <= ${r.reconciledAt}::timestamptz
          AND receipt.intent_id = fill.intent_id
          AND transaction.intent_id = fill.intent_id AND transaction.account_id = fill.account_id
          AND transaction.symbol = fill.symbol AND transaction.side = fill.side
          AND transaction.quantity_atoms = fill.quantity_atoms AND transaction.price_atoms = fill.price_atoms
          AND transaction.fee_micros = fill.fee_micros AND transaction.occurred_at = event.occurred_at
      ) AS matches
    `,
      )
    }
  })

export const verifyJevPortfolioSources = (
  sql: PgClient.PgClient,
  cycleId: string,
  portfolio: JevPortfolio,
  options?: VerifyJevPortfolioSourcesOptions,
) => verifyJevPortfolioSourcesWithOptions(sql, cycleId, portfolio, options)

const readEntryInventoryDebit = (
  sql: PgClient.PgClient,
  accountId: string,
  symbols: readonly string[],
  firstFillAt: string,
  reconciledAt: string,
) =>
  Effect.gen(function* () {
    if (symbols.length === 0) return { quantityAtoms: '0', costBasisMicros: '0' }
    const [debit] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([JevInventoryDebitSchema]),
      strictParseOptions,
    )(
      yield* sql`
      SELECT COALESCE(sum(quantity_atoms),0)::text AS "quantityAtoms", COALESCE(sum(cost_basis_micros),0)::text AS "costBasisMicros"
      FROM broker_inventory_debits WHERE account_id=${accountId} AND symbol = ANY(${symbols}::text[]) AND posted
        AND effective_at >= ${firstFillAt}::timestamptz AND effective_at <= ${reconciledAt}::timestamptz
    `,
    )
    return debit
  })

export const readProtectionEvidence = (
  sql: PgClient.PgClient,
  cycleId: string,
  entryDecisionHash: string,
  version?: typeof currentProtectionEvidenceVersion,
  asOf?: string,
  managedSymbol?: string,
  options?: { readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition> },
) =>
  Effect.gen(function* () {
    const cutoff =
      version === currentProtectionEvidenceVersion ? yield* Schema.decodeUnknownEffect(UtcInstantSchema)(asOf) : null
    const rows = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ intentId: Sha256Schema })),
      strictParseOptions,
    )(
      yield* sql`
    SELECT intent_id AS "intentId" FROM intents WHERE cycle_id = ${cycleId} AND protection IS NOT NULL
      AND (${jsonbText('protection', ProtectionJsonbPaths.tag)} IN ('Bracket','EquityShortBracket') OR ${jsonbText('protection', ProtectionJsonbPaths.entryDecisionHash)} = ${entryDecisionHash})
      AND (${cutoff}::timestamptz IS NULL OR created_at <= ${cutoff}::timestamptz)
    ORDER BY intent_id COLLATE "C"
  `,
    )
    const replacements =
      cutoff === null
        ? []
        : yield* sql<{ command: unknown; command_hash: string }>`
      SELECT b.command,b.command_hash FROM jev_be30_commands b JOIN intents i USING(intent_id,account_id)
      WHERE i.cycle_id=${cycleId} AND b.command->>'entryDecisionHash'=${entryDecisionHash}
        AND b.admitted_at <= ${cutoff}::timestamptz
        AND EXISTS (SELECT 1 FROM orders o JOIN broker_events e USING (event_id)
          WHERE o.intent_id=i.intent_id AND o.client_order_id=b.command->>'replacementClientOrderId'
          AND e.observed_at <= ${cutoff}::timestamptz)`
    if (replacements.length > 1)
      return yield* operationalError({
        component: 'database',
        operation: 'jev-position',
        message: 'Ambiguous BE30 stop replacement',
      })
    const replacement = replacements[0]
    const be30Command =
      replacement === undefined
        ? undefined
        : yield* Effect.fromResult(decodeBe30Command(replacement.command, replacement.command_hash))
    // Untagged retained portfolios reproduce the original all-disposal latch. New evidence keeps a
    // verified native take-profit as inventory disposal; stop fills and unproven child roles still exit.
    const [latch] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          exitRequestedAt: Schema.NullOr(Schema.String),
          commandOnlyAtEarliest: Schema.Boolean,
          stopDisposalSeen: Schema.Boolean,
        }),
      ]),
      strictParseOptions,
    )(
      yield* sql`
    WITH requests AS (
      SELECT c.requested_at AS at, true AS command, false AS stopped FROM native_protection_cancel_commands c JOIN intents i USING (intent_id)
        WHERE i.cycle_id = ${cycleId} AND NOT c.reanchor
          AND (${managedSymbol ?? null}::text IS NULL OR i.symbol = ${managedSymbol ?? null})
          AND (${cutoff}::timestamptz IS NULL OR c.requested_at < ${cutoff}::timestamptz)
      UNION ALL
      SELECT i.updated_at, false, false FROM intents i WHERE i.cycle_id = ${cycleId} AND ${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
        AND i.state = 'TERMINAL' AND i.terminal_outcome = 'REJECTED'
        AND (${managedSymbol ?? null}::text IS NULL OR i.symbol = ${managedSymbol ?? null})
        AND (${cutoff}::timestamptz IS NULL OR i.updated_at <= ${cutoff}::timestamptz)
      UNION ALL
      SELECT t.occurred_at, false, ${version === currentProtectionEvidenceVersion} AND EXISTS (
        SELECT 1 FROM fills f JOIN orders stop ON stop.broker_order_id = f.broker_order_id
          AND stop.account_id = f.account_id AND stop.intent_id = f.intent_id
        JOIN broker_events order_event ON order_event.event_id = stop.event_id
        WHERE f.event_id = t.broker_event_id AND f.account_id = t.account_id AND f.intent_id = t.intent_id
          AND t.account_id = i.account_id AND t.symbol = i.symbol AND f.symbol = t.symbol AND f.side = t.side
          AND f.quantity_atoms = t.quantity_atoms AND f.price_atoms = t.price_atoms
          AND stop.symbol = t.symbol AND stop.side = t.side AND stop.order_type = 'STOP_LIMIT'
          AND stop.time_in_force = 'DAY'
          AND ((stop.stop_price_micros = ${jsonbNumeric('i.protection', ProtectionJsonbPaths.stopPriceMicros)}
              AND stop.limit_price_micros = ${jsonbNumeric('i.protection', ProtectionJsonbPaths.stopLimitPriceMicros)})
            OR (stop.intent_id = ${be30Command?.intentId ?? null}
              AND stop.parent_broker_order_id = ${be30Command?.parentBrokerOrderId ?? null}
              AND stop.client_order_id = ${be30Command?.replacementClientOrderId ?? null}
              AND stop.stop_price_micros = ${be30Command?.stopPriceMicros ?? null}::numeric
              AND stop.limit_price_micros = ${be30Command?.stopLimitPriceMicros ?? null}::numeric))
          AND stop.quantity_atoms > 0 AND stop.quantity_atoms <= i.quantity_atoms
          AND stop.filled_quantity_atoms >= t.quantity_atoms AND stop.filled_quantity_atoms <= stop.quantity_atoms
          AND order_event.observed_at <= ${cutoff}::timestamptz AND order_event.occurred_at <= ${cutoff}::timestamptz
          AND (
            (${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('Bracket','EquityShortBracket','Oco','EquityShortOco') AND EXISTS (
              SELECT 1 FROM orders parent JOIN broker_events parent_event ON parent_event.event_id = parent.event_id
              WHERE parent.broker_order_id = stop.parent_broker_order_id AND parent.account_id = i.account_id
                AND parent.intent_id = i.intent_id AND parent.client_order_id = i.client_order_id
                AND parent.symbol = i.symbol AND parent.side = i.side AND parent.quantity_atoms = i.quantity_atoms
                AND parent.order_type = 'LIMIT' AND parent.time_in_force = 'DAY'
                AND parent.parent_broker_order_id IS NULL AND parent.stop_price_micros IS NULL
                AND parent_event.observed_at <= ${cutoff}::timestamptz AND parent_event.occurred_at <= ${cutoff}::timestamptz
            )) OR
            (${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('StopLimit','EquityShortStopLimit') AND stop.client_order_id = i.client_order_id
              AND stop.parent_broker_order_id IS NULL)
          )
      ) FROM accounting_transactions t JOIN intents i USING (intent_id)
        JOIN accounting_receipts r USING (broker_event_id)
        JOIN broker_events fill_event ON fill_event.event_id = t.broker_event_id
        WHERE i.cycle_id = ${cycleId} AND i.protection IS NOT NULL
          AND (${managedSymbol ?? null}::text IS NULL OR i.symbol = ${managedSymbol ?? null})
          AND (${cutoff}::timestamptz IS NULL OR (t.occurred_at <= ${cutoff}::timestamptz
            AND r.recorded_at <= ${cutoff}::timestamptz AND fill_event.observed_at <= ${cutoff}::timestamptz))
          AND t.side = CASE WHEN ${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('EquityShortBracket','EquityShortOco','EquityShortStopLimit') THEN 'BUY' ELSE 'SELL' END
          AND NOT (${version === currentProtectionEvidenceVersion} AND EXISTS (
            SELECT 1 FROM fills f JOIN orders profit ON profit.broker_order_id = f.broker_order_id
              AND profit.account_id = f.account_id AND profit.intent_id = f.intent_id
            JOIN broker_events order_event ON order_event.event_id = profit.event_id
            WHERE f.event_id = t.broker_event_id AND f.account_id = t.account_id
              AND t.account_id = i.account_id AND t.symbol = i.symbol
              AND f.intent_id = t.intent_id AND f.symbol = t.symbol AND f.side = t.side
              AND f.quantity_atoms = t.quantity_atoms AND f.price_atoms = t.price_atoms
              AND (CASE WHEN ${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('EquityShortBracket','EquityShortOco')
                THEN t.price_atoms <= ${jsonbNumeric('i.protection', ProtectionJsonbPaths.profitLimitPriceMicros)} * 1000
                ELSE t.price_atoms >= ${jsonbNumeric('i.protection', ProtectionJsonbPaths.profitLimitPriceMicros)} * 1000 END)
              AND profit.symbol = t.symbol AND profit.side = t.side AND profit.order_type = 'LIMIT'
              AND profit.time_in_force = 'DAY' AND profit.stop_price_micros IS NULL
              AND profit.limit_price_micros = ${jsonbNumeric('i.protection', ProtectionJsonbPaths.profitLimitPriceMicros)}
              AND profit.quantity_atoms > 0 AND profit.quantity_atoms <= i.quantity_atoms
              AND profit.filled_quantity_atoms >= t.quantity_atoms
              AND profit.filled_quantity_atoms <= profit.quantity_atoms
              AND order_event.observed_at <= ${cutoff}::timestamptz AND order_event.occurred_at <= ${cutoff}::timestamptz
              AND (
                (${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('Bracket','EquityShortBracket') AND EXISTS (
                  SELECT 1 FROM orders parent JOIN broker_events parent_event ON parent_event.event_id = parent.event_id
                  WHERE parent.broker_order_id = profit.parent_broker_order_id
                    AND parent.account_id = i.account_id AND parent.intent_id = i.intent_id
                    AND parent.client_order_id = i.client_order_id AND parent.symbol = i.symbol
                    AND parent.side = i.side AND parent.quantity_atoms = i.quantity_atoms
                    AND parent.order_type = 'LIMIT' AND parent.time_in_force = 'DAY'
                    AND parent.parent_broker_order_id IS NULL AND parent.stop_price_micros IS NULL
                    AND parent_event.observed_at <= ${cutoff}::timestamptz AND parent_event.occurred_at <= ${cutoff}::timestamptz
                )) OR
                (${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('Oco','EquityShortOco')
                  AND profit.client_order_id = i.client_order_id AND profit.parent_broker_order_id IS NULL)
              )
          ))
    )
    SELECT to_char(min(at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "exitRequestedAt",
      COALESCE(bool_and(command) FILTER (WHERE at = (SELECT min(at) FROM requests)), false) AS "commandOnlyAtEarliest",
      COALESCE(bool_or(stopped), false) AS "stopDisposalSeen"
    FROM requests
  `,
    )
    const exitTargetSchema =
      options?.servingPolicy !== undefined &&
      options.servingPolicy.policyVersionHash !== incumbentXenonPolicyDescriptor.policyVersionHash
        ? makeJevExitTargetSchema(options)
        : JevExitTargetSchema
    const [request] = yield* Schema.decodeUnknownEffect(
      Schema.Array(
        Schema.Struct({
          usedMeta: Schema.Boolean,
          hasTarget: Schema.Boolean,
          targetCycleId: Schema.NullOr(Schema.String),
          targetEntryDecisionHash: Schema.NullOr(Schema.String),
          targetObservedAt: Schema.NullOr(UtcInstantSchema),
          targetProfitExitRequested: Schema.Boolean,
          target: Schema.NullOr(exitTargetSchema),
          requestedAt: UtcInstantSchema,
          bound: Schema.Literal(true),
        }),
      ),
      strictParseOptions,
    )(
      yield* sql`
      SELECT
        (cm.intent_id IS NOT NULL) AS "usedMeta",
        CASE WHEN cm.intent_id IS NOT NULL THEN cm.has_exit_target ELSE fb.exit_target IS NOT NULL END AS "hasTarget",
        cm.exit_target_cycle_id AS "targetCycleId",
        cm.exit_target_entry_decision_hash AS "targetEntryDecisionHash",
        cm.exit_target_observed_at AS "targetObservedAt",
        COALESCE(cm.exit_target_profit_exit_requested, false) AS "targetProfitExitRequested",
        fb.exit_target AS target,
        to_char(c.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "requestedAt",
        CASE
          WHEN cm.intent_id IS NOT NULL THEN (
            NOT cm.has_exit_target OR (
              cm.exit_target_cycle_id = i.cycle_id
              AND cm.exit_target_account_id = c.account_id
              AND (
                EXISTS (SELECT 1 FROM execution_shadow_decision_metadata m WHERE m.cycle_id = i.cycle_id
                  AND m.decision_hash = cm.exit_target_entry_decision_hash
                  AND m.metadata_version >= 2
                  AND m.strategy_exit_policy = cm.exit_target_exit_policy
                  AND (cm.exit_target_entry_feature_flags IS NULL
                    OR m.strategy_feature_flags = cm.exit_target_entry_feature_flags))
                OR (
                  NOT EXISTS (SELECT 1 FROM execution_shadow_decision_metadata m WHERE m.cycle_id = i.cycle_id
                    AND m.decision_hash = cm.exit_target_entry_decision_hash
                    AND m.metadata_version >= 2)
                  AND EXISTS (SELECT 1 FROM autonomous_cycle_shadow_decisions d WHERE d.cycle_id = i.cycle_id
                    AND d.decision_hash = cm.exit_target_entry_decision_hash
                    AND ${jsonbValue('d.document', DecisionDocumentPaths.strategyExitPolicy)} = cm.exit_target_exit_policy
                    AND (cm.exit_target_entry_feature_flags IS NULL
                      OR ${jsonbValue('d.document', DecisionDocumentPaths.strategyFeatureFlags)} = cm.exit_target_entry_feature_flags))
                )
              )
            )
          )
          ELSE (
            fb.exit_target IS NULL OR (fb.exit_target ->> 'cycleId' = i.cycle_id
              AND fb.exit_target #>> '{evidence,portfolio,brokerState,account,accountId}' = c.account_id
              AND (
                EXISTS (SELECT 1 FROM execution_shadow_decision_metadata m WHERE m.cycle_id = i.cycle_id
                  AND m.decision_hash = fb.exit_target ->> 'entryDecisionHash'
                  AND m.metadata_version >= 2
                  AND m.strategy_exit_policy = fb.exit_target #> '{evidence,portfolio,exitPolicy}'
                  AND (fb.exit_target #> '{evidence,portfolio,entryFeatureFlags}' IS NULL
                    OR m.strategy_feature_flags = fb.exit_target #> '{evidence,portfolio,entryFeatureFlags}'))
                OR (
                  NOT EXISTS (SELECT 1 FROM execution_shadow_decision_metadata m WHERE m.cycle_id = i.cycle_id
                    AND m.decision_hash = fb.exit_target ->> 'entryDecisionHash'
                    AND m.metadata_version >= 2)
                  AND EXISTS (SELECT 1 FROM autonomous_cycle_shadow_decisions d WHERE d.cycle_id = i.cycle_id
                    AND d.decision_hash = fb.exit_target ->> 'entryDecisionHash'
                    AND ${jsonbValue('d.document', DecisionDocumentPaths.strategyExitPolicy)} = fb.exit_target #> '{evidence,portfolio,exitPolicy}'
                    AND (fb.exit_target #> '{evidence,portfolio,entryFeatureFlags}' IS NULL
                      OR ${jsonbValue('d.document', DecisionDocumentPaths.strategyFeatureFlags)} = fb.exit_target #> '{evidence,portfolio,entryFeatureFlags}'))
                )
              ))
          )
        END AS bound
      FROM native_protection_cancel_commands c
      JOIN intents i USING (intent_id)
      LEFT JOIN native_protection_cancel_command_metadata cm
        ON to_regclass('pg_temp.native_protection_cancel_commands') IS NULL
       AND cm.intent_id = c.intent_id
       AND cm.broker_order_id = c.broker_order_id
       AND cm.requested_at = c.requested_at
      LEFT JOIN LATERAL (
        SELECT c.exit_target
        WHERE cm.intent_id IS NULL
        OFFSET 0
      ) fb ON cm.intent_id IS NULL
      WHERE i.cycle_id = ${cycleId} AND NOT c.reanchor
        AND (${managedSymbol ?? null}::text IS NULL OR i.symbol = ${managedSymbol ?? null})
        AND (${cutoff}::timestamptz IS NULL OR c.requested_at < ${cutoff}::timestamptz)
      ORDER BY c.requested_at, c.broker_order_id COLLATE "C" LIMIT 1
    `,
    )
    if (request !== undefined && request.hasTarget) {
      const targetCycleId = request.usedMeta ? request.targetCycleId : request.target?.cycleId
      const targetEntryDecisionHash = request.usedMeta
        ? request.targetEntryDecisionHash
        : request.target?.entryDecisionHash
      const targetObservedAt = request.usedMeta ? request.targetObservedAt : request.target?.observedAt
      if (
        targetCycleId !== cycleId ||
        targetEntryDecisionHash !== entryDecisionHash ||
        targetObservedAt === null ||
        targetObservedAt === undefined ||
        targetObservedAt > request.requestedAt
      )
        return yield* operationalError({
          component: 'database',
          operation: 'jev-position',
          message: 'Protection cancellation exit evidence differs from its durable entry binding',
        })
    }
    const [disposals] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([JevInventoryDebitSchema]),
      strictParseOptions,
    )(
      yield* sql`
    SELECT COALESCE(sum(abs(t.quantity_delta_atoms)),0)::text AS "quantityAtoms", COALESCE(sum(abs(t.cost_basis_delta_micros)),0)::text AS "costBasisMicros"
    FROM accounting_transactions t JOIN accounting_receipts receipt ON receipt.broker_event_id = t.broker_event_id AND receipt.intent_id = t.intent_id JOIN intents i ON i.intent_id = t.intent_id
    JOIN broker_events fill_event ON fill_event.event_id = t.broker_event_id
    WHERE i.cycle_id = ${cycleId}
      AND (${cutoff}::timestamptz IS NULL OR (t.occurred_at <= ${cutoff}::timestamptz
        AND receipt.recorded_at <= ${cutoff}::timestamptz AND fill_event.observed_at <= ${cutoff}::timestamptz))
      AND ((i.protection IS NOT NULL AND
        t.side = CASE WHEN ${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('EquityShortBracket','EquityShortOco','EquityShortStopLimit') THEN 'BUY' ELSE 'SELL' END)
        OR (${managedSymbol ?? null}::text IS NOT NULL AND i.protection IS NULL AND EXISTS (
          SELECT 1 FROM (
            SELECT
              CASE WHEN cm.cycle_id IS NOT NULL THEN cm.entry_decision_hash ELSE fb.entry_decision_hash END AS entry_decision_hash,
              CASE WHEN cm.cycle_id IS NOT NULL THEN cm.ordered_intent_ids ELSE fb.ordered_intent_ids END AS ordered_intent_ids
            FROM autonomous_cycle_paper_closures c
            LEFT JOIN execution_cycle_closure_metadata cm
              ON cm.cycle_id = c.cycle_id
            LEFT JOIN LATERAL (
              SELECT
                ${jsonbText('c.document', ClosureDocumentPaths.entryDecisionHash)} AS entry_decision_hash,
                ${jsonbValue('c.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
              WHERE cm.cycle_id IS NULL
              OFFSET 0
            ) fb ON cm.cycle_id IS NULL
            WHERE c.cycle_id = i.cycle_id
            UNION ALL
            SELECT
              CASE WHEN rm.content_hash IS NOT NULL THEN rm.entry_decision_hash ELSE fb.entry_decision_hash END AS entry_decision_hash,
              CASE WHEN rm.content_hash IS NOT NULL THEN rm.ordered_intent_ids ELSE fb.ordered_intent_ids END AS ordered_intent_ids
            FROM autonomous_cycle_paper_close_replans r
            LEFT JOIN execution_cycle_close_replan_metadata rm
              ON rm.content_hash = r.content_hash
            LEFT JOIN LATERAL (
              SELECT
                ${jsonbText('r.document', ClosureDocumentPaths.entryDecisionHash)} AS entry_decision_hash,
                ${jsonbValue('r.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
              WHERE rm.content_hash IS NULL
              OFFSET 0
            ) fb ON rm.content_hash IS NULL
            WHERE r.cycle_id = i.cycle_id
          ) close_plan
          WHERE close_plan.entry_decision_hash = ${entryDecisionHash}
            AND close_plan.ordered_intent_ids ? i.intent_id
        )))
  `,
    )
    return {
      ...(be30Command === undefined ? {} : { be30Command }),
      protectionIntentIds: rows.map((row) => row.intentId),
      exitRequestedAt: latch.exitRequestedAt,
      profitExitRequested:
        request !== undefined &&
        (version === currentProtectionEvidenceVersion
          ? latch.commandOnlyAtEarliest && !latch.stopDisposalSeen
          : request.requestedAt === latch.exitRequestedAt) &&
        request.hasTarget &&
        (request.usedMeta
          ? request.targetProfitExitRequested
          : request.target !== null &&
            (request.target.reason === JevExitReason.ProfitTarget ||
              (request.target.reason === JevExitReason.ProtectionReleased &&
                request.target.evidence.portfolio.purpose === JevPurpose.Manage &&
                request.target.evidence.portfolio.profitExitRequested))),
      protectionDisposals: disposals,
    }
  })

export const makeJevPositionStoreWithOptions = (options?: {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const policyOption = options?.servingPolicy === undefined ? undefined : { servingPolicy: options.servingPolicy }
    return {
      read: ({ cycleId, entryDecisionHash, brokerState, managedSymbol }) =>
        Effect.gen(function* () {
          // Extract all needed fields from the potentially multi-MB TOASTed decision document in one pass.
          const [entry] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([
              Schema.Struct({
                orderedIntentIds: Schema.Array(Sha256Schema).check(Schema.isMinLength(1)),
                exitPolicy: JevPositionExitPolicySchema,
                xenonHistory: Schema.NullOr(XenonHistorySchema),
                entryFeatureFlags: Schema.NullOr(RecordedEntryFeatureFlagsSchema),
                protocolVersion: Schema.NullOr(Schema.String),
                equityPolicyHash: Schema.NullOr(Schema.String),
              }),
            ]),
            strictParseOptions,
          )(
            yield* sql`
          WITH entry_meta AS MATERIALIZED (
            SELECT
              meta.ordered_intent_ids AS "orderedIntentIds",
              meta.strategy_exit_policy AS "exitPolicy",
              meta.strategy_observation_xenon_history AS "xenonHistory",
              meta.strategy_feature_flags AS "entryFeatureFlags",
              meta.protocol_schema_version AS "protocolVersion",
              meta.strategy_observation_equity_policy_hash AS "equityPolicyHash"
            FROM execution_shadow_decision_metadata AS meta
            WHERE meta.cycle_id = ${cycleId}
              AND meta.decision_hash = ${entryDecisionHash}
              AND meta.metadata_version >= 2
          )
          SELECT * FROM entry_meta
          UNION ALL
          SELECT
            doc."orderedIntentIds" AS "orderedIntentIds",
            doc."strategyDecision" -> 'exitPolicy' AS "exitPolicy",
            doc."strategyDecision" #> '{evidence,observation,xenonHistory}' AS "xenonHistory",
            doc."strategyDecision" -> 'featureFlags' AS "entryFeatureFlags",
            doc."strategyDecision" #>> '{evidence,observation,protocol,schemaVersion}' AS "protocolVersion",
            doc."strategyDecision" #>> '{evidence,observation,protocol,equityPolicyHash}' AS "equityPolicyHash"
          FROM autonomous_cycle_shadow_decisions AS decision
          CROSS JOIN LATERAL jsonb_to_record(cycle_decision_document(decision.document)) AS doc(
            "orderedIntentIds" jsonb,
            "strategyDecision" jsonb
          )
          WHERE NOT EXISTS (SELECT 1 FROM entry_meta)
            AND decision.cycle_id = ${cycleId} AND decision.decision_hash = ${entryDecisionHash}
        `,
          )
          const intents = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ intent_id: Sha256Schema })).check(Schema.isMinLength(1)),
            strictParseOptions,
          )(
            yield* sql`
        SELECT intent_id FROM intents
        WHERE cycle_id = ${cycleId}
          AND account_id = ${brokerState.account.accountId}
          AND intent_id = ANY(${entry.orderedIntentIds}::text[])
        ORDER BY intent_id COLLATE "C"
      `,
          )
          const entryIntentIds = intents.map(({ intent_id }) => intent_id)
          const rows = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ fill: FillSchema })),
            strictParseOptions,
          )(
            yield* sql`
        SELECT jsonb_build_object(
          'schemaVersion', fill.schema_version, 'accountId', fill.account_id, 'fillId', fill.fill_id,
          'brokerOrderId', fill.broker_order_id, 'clientOrderId', fill.client_order_id, 'intentId', fill.intent_id,
          'symbol', fill.symbol, 'side', fill.side, 'quantityAtoms', fill.quantity_atoms::text,
          'priceAtoms', fill.price_atoms::text, 'feeMicros', fill.fee_micros::text,
          'occurredAt', to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) AS fill
        FROM fills AS fill JOIN broker_events AS event ON event.event_id = fill.event_id
        JOIN intents AS intent ON intent.intent_id = fill.intent_id
        WHERE intent.cycle_id = ${cycleId} AND fill.account_id = ${brokerState.account.accountId}
          AND fill.side = intent.side
          AND intent.intent_id = ANY(${entryIntentIds}::text[])
        ORDER BY event.occurred_at, fill.fill_id COLLATE "C"
      `,
          )
          const concurrentDisjointManage =
            entry.protocolVersion !== null && isJevProtocolV52OrNewer({ schemaVersion: entry.protocolVersion })
          const entryFills = rows.map(({ fill }) => fill)
          const xenonOpeningEntryOnly =
            entry.protocolVersion !== null &&
            entry.equityPolicyHash !== null &&
            usesReconciledXenonBaskets({
              schemaVersion: entry.protocolVersion,
              equityPolicyHash: entry.equityPolicyHash,
            }) &&
            (yield* readOnlyOpeningEntry(sql, { brokerState, entryFills, exitPolicy: entry.exitPolicy }))
          const portfolio = yield* Effect.fromResult(
            decodeJevPortfolio({
              purpose: JevPurpose.Manage,
              protectionEvidenceVersion: currentProtectionEvidenceVersion,
              ...(concurrentDisjointManage ? { concurrentDisjointPositions: true as const } : {}),
              brokerState,
              entryDecisionHash,
              ...(managedSymbol === undefined ? {} : { managedSymbol }),
              ...(yield* readProtectionEvidence(
                sql,
                cycleId,
                entryDecisionHash,
                currentProtectionEvidenceVersion,
                brokerState.reconciliation.reconciledAt,
                managedSymbol,
                policyOption,
              )),
              exitPolicy: entry.exitPolicy,
              ...(entry.xenonHistory === null ? {} : { xenonHistory: entry.xenonHistory }),
              ...(entry.entryFeatureFlags === null ? {} : { entryFeatureFlags: entry.entryFeatureFlags }),
              entryIntentIds,
              entryFills,
              ...(xenonOpeningEntryOnly ? { xenonOpeningEntryOnly } : {}),
              entryInventoryDebit: yield* readEntryInventoryDebit(
                sql,
                brokerState.account.accountId,
                [...new Set(rows.map(({ fill }) => fill.symbol))].sort(),
                rows[0]?.fill.occurredAt ?? brokerState.reconciliation.reconciledAt,
                brokerState.reconciliation.reconciledAt,
              ),
            }),
          )
          if (portfolio.purpose !== JevPurpose.Manage)
            return yield* operationalError({
              component: 'database',
              operation: 'jev-position',
              message: 'Expected a held Jev position',
            })
          yield* verifyJevPortfolioSourcesWithOptions(sql, cycleId, portfolio, {
            skipAlreadyReadSelfChecks: true,
            ...policyOption,
          })
          return portfolio
        }).pipe(
          Effect.mapError((cause) =>
            operationalError({
              component: 'database',
              operation: 'jev-position',
              message: 'Accounted Jev position evidence could not be verified',
              cause,
            }),
          ),
        ),
    } satisfies JevPositionStore['Service']
  })

export const makeJevPositionStore = makeJevPositionStoreWithOptions()

export const JevPositionStoreLive = Layer.effect(JevPositionStore, makeJevPositionStore)
