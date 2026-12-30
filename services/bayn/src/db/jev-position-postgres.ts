import { decodeBe30Command } from '../execution/be30'
import { RecordedEntryFeatureFlagsSchema } from '../feature-flags/catalog'
import { canonicalJsonEqualV1 } from '../hash'
import { JevPositionExitPolicySchema } from '../jev/exit-policy'
import { XenonHistorySchema } from '../jev/xenon-history'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Schema } from 'effect'
import { JevExitReason, JevExitTargetSchema } from '../jev/exit'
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

const closeMetadataReadyClients = new WeakSet<PgClient.PgClient>()

export const hasCloseBindingMetadata = (sql: PgClient.PgClient) =>
  Effect.suspend(() => {
    if (closeMetadataReadyClients.has(sql)) return Effect.succeed(true)
    return sql<{ readonly ready: boolean }>`
      SELECT (
        to_regclass('public.execution_shadow_decision_metadata') IS NOT NULL
        AND to_regclass('public.execution_cycle_closure_metadata') IS NOT NULL
        AND to_regclass('public.execution_cycle_close_replan_metadata') IS NOT NULL
        AND to_regclass('public.protection_release_close_plan_metadata') IS NOT NULL
      ) AS ready
    `.pipe(
      Effect.map((rows) => {
        const ready = rows[0]?.ready === true
        if (ready) closeMetadataReadyClients.add(sql)
        return ready
      }),
    )
  })

const requireMatch = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]),
  strictParseOptions,
)

export interface VerifyJevPortfolioSourcesOptions {
  readonly skipAlreadyReadSelfChecks?: boolean
  readonly skipReconciliationCheck?: boolean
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
    const useMetadata = yield* hasCloseBindingMetadata(sql)
    const verifiedExternalIntentIds = externalOpenIntentIds.filter((id): id is string => id !== undefined).sort()
    if (verifiedExternalIntentIds.length > 0) {
      yield* requireMatch(
        yield* useMetadata
          ? sql`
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
                    AND to_regclass('pg_temp.autonomous_cycle_paper_closures') IS NULL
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
                  FROM public.autonomous_cycle_paper_close_replans r
                  LEFT JOIN public.execution_cycle_close_replan_metadata rm
                    ON rm.content_hash = r.content_hash
                  LEFT JOIN LATERAL (
                    SELECT ${jsonbValue('r.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
                    WHERE rm.content_hash IS NULL
                    OFFSET 0
                  ) fb ON rm.content_hash IS NULL
                  WHERE to_regclass('pg_temp.autonomous_cycle_paper_close_replans') IS NULL
                  UNION ALL
                  SELECT r.cycle_id,
                    ${jsonbValue('r.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
                  FROM autonomous_cycle_paper_close_replans r
                  WHERE to_regclass('pg_temp.autonomous_cycle_paper_close_replans') IS NOT NULL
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
    `
          : sql`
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
                  SELECT cycle_id, document FROM autonomous_cycle_paper_closures
                  UNION ALL
                  SELECT cycle_id, document FROM autonomous_cycle_paper_close_replans
                ) cl
                JOIN autonomous_cycles c ON c.cycle_id = cl.cycle_id
                WHERE cl.cycle_id = i.cycle_id
                  AND c.account_id = i.account_id
                  AND c.state = 'ACTIVE'
                  AND c.cycle_id <> ${cycleId}
                  AND ${jsonbValue('cl.document', ClosureDocumentPaths.orderedIntentIds)} ? i.intent_id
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
      yield* useMetadata
        ? sql`
    WITH target_decision AS MATERIALIZED (
      SELECT
        cycle.account_id,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.account_id ELSE fb.account_id END AS binding_account_id,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.authority_generation_hash ELSE fb.authority_generation_hash END AS authority_generation_hash,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_decision_hash ELSE fb.strategy_decision_hash END AS strategy_decision_hash,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_decision_schema_version ELSE fb.strategy_decision_schema_version END AS strategy_decision_schema_version,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_exit_policy ELSE fb.strategy_exit_policy END AS strategy_exit_policy,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.protocol_equity_policy_hash ELSE fb.protocol_equity_policy_hash END AS protocol_equity_policy_hash,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_xenon_history ELSE fb.strategy_xenon_history END AS strategy_xenon_history,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_feature_flags ELSE fb.strategy_feature_flags END AS strategy_feature_flags,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.created_at ELSE fb.created_at END AS created_at,
        CASE WHEN meta.cycle_id IS NOT NULL THEN meta.ordered_intent_ids ELSE fb.ordered_intent_ids END AS ordered_intent_ids
      FROM autonomous_cycles AS cycle
      LEFT JOIN execution_shadow_decision_metadata AS meta
        ON meta.cycle_id = cycle.cycle_id
        AND meta.decision_hash = ${portfolio.entryDecisionHash}
        AND meta.strategy_exit_policy IS NOT NULL
        AND to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
      LEFT JOIN LATERAL (
        SELECT
          doc."bindings" ->> 'accountId' AS account_id,
          doc."bindings" ->> 'authorityGenerationHash' AS authority_generation_hash,
          doc."bindings" ->> 'strategyDecisionHash' AS strategy_decision_hash,
          doc."strategyDecision" ->> 'schemaVersion' AS strategy_decision_schema_version,
          doc."strategyDecision" -> 'exitPolicy' AS strategy_exit_policy,
          doc."strategyDecision" #>> '{evidence,observation,protocol,equityPolicyHash}' AS protocol_equity_policy_hash,
          doc."strategyDecision" #> '{evidence,observation,xenonHistory}' AS strategy_xenon_history,
          doc."strategyDecision" -> 'featureFlags' AS strategy_feature_flags,
          (doc."createdAt")::timestamptz AS created_at,
          doc."orderedIntentIds" AS ordered_intent_ids,
          true AS matched
        FROM autonomous_cycle_shadow_decisions AS decision
        CROSS JOIN LATERAL jsonb_to_record(decision.document) AS doc(
          "bindings" jsonb,
          "strategyDecision" jsonb,
          "createdAt" text,
          "orderedIntentIds" jsonb
        )
        WHERE meta.cycle_id IS NULL
          AND decision.cycle_id = cycle.cycle_id
          AND decision.decision_hash = ${portfolio.entryDecisionHash}
        OFFSET 0
      ) AS fb ON meta.cycle_id IS NULL
      WHERE cycle.cycle_id = ${cycleId}
        AND cycle.strategy_name = 'jev'
        AND cycle.account_id = ${state.account.accountId}
        AND (meta.cycle_id IS NOT NULL OR fb.matched IS TRUE)
    )
    SELECT EXISTS (
      SELECT 1 FROM target_decision AS td
      WHERE td.binding_account_id = td.account_id
        AND td.strategy_decision_schema_version IN ('bayn.jev-entry-target.v7', 'bayn.entry-ablation-target.v1', 'bayn.repeated-momentum-target.v1', 'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
        AND td.strategy_exit_policy = ${JSON.stringify(portfolio.exitPolicy)}::jsonb
        AND (${portfolio.xenonOpeningEntryOnly !== true} OR
             td.protocol_equity_policy_hash = ANY(${reconciledXenonEquityPolicyHashes}::text[]))
        AND td.strategy_xenon_history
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
  `
        : sql`
    WITH target_decision AS MATERIALIZED (
      SELECT
        cycle.account_id,
        doc."bindings" ->> 'accountId' AS binding_account_id,
        doc."bindings" ->> 'authorityGenerationHash' AS authority_generation_hash,
        doc."bindings" ->> 'strategyDecisionHash' AS strategy_decision_hash,
        doc."strategyDecision" ->> 'schemaVersion' AS strategy_decision_schema_version,
        doc."strategyDecision" -> 'exitPolicy' AS strategy_exit_policy,
        doc."strategyDecision" #>> '{evidence,observation,protocol,equityPolicyHash}' AS protocol_equity_policy_hash,
        doc."strategyDecision" #> '{evidence,observation,xenonHistory}' AS strategy_xenon_history,
        doc."strategyDecision" -> 'featureFlags' AS strategy_feature_flags,
        (doc."createdAt")::timestamptz AS created_at,
        doc."orderedIntentIds" AS ordered_intent_ids
      FROM autonomous_cycle_shadow_decisions AS decision
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = decision.cycle_id
      CROSS JOIN LATERAL jsonb_to_record(decision.document) AS doc(
        "bindings" jsonb,
        "strategyDecision" jsonb,
        "createdAt" text,
        "orderedIntentIds" jsonb
      )
      WHERE decision.cycle_id = ${cycleId}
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
             td.protocol_equity_policy_hash = ANY(${reconciledXenonEquityPolicyHashes}::text[]))
        AND td.strategy_xenon_history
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
    const useMetadata = yield* hasCloseBindingMetadata(sql)
    const [request] = yield* Schema.decodeUnknownEffect(
      Schema.Array(
        Schema.Struct({
          target: Schema.NullOr(JevExitTargetSchema),
          requestedAt: UtcInstantSchema,
          bound: Schema.Literal(true),
        }),
      ),
      strictParseOptions,
    )(
      yield* useMetadata
        ? sql`
      SELECT c.exit_target AS target,
        to_char(c.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "requestedAt",
        (c.exit_target IS NULL OR (c.exit_target ->> 'cycleId' = i.cycle_id
          AND c.exit_target #>> '{evidence,portfolio,brokerState,account,accountId}' = c.account_id
          AND EXISTS (
            SELECT 1
            FROM (SELECT 1) AS _shadow_anchor
            LEFT JOIN execution_shadow_decision_metadata dm
              ON dm.cycle_id = i.cycle_id
              AND dm.decision_hash = c.exit_target ->> 'entryDecisionHash'
              AND dm.strategy_exit_policy IS NOT NULL
              AND to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
            LEFT JOIN LATERAL (
              SELECT
                ${jsonbValue('d.document', DecisionDocumentPaths.strategyExitPolicy)} AS strategy_exit_policy,
                ${jsonbValue('d.document', DecisionDocumentPaths.strategyFeatureFlags)} AS strategy_feature_flags,
                true AS matched
              FROM autonomous_cycle_shadow_decisions d
              WHERE dm.cycle_id IS NULL
                AND d.cycle_id = i.cycle_id
                AND d.decision_hash = c.exit_target ->> 'entryDecisionHash'
              OFFSET 0
            ) fb ON dm.cycle_id IS NULL
            WHERE (dm.cycle_id IS NOT NULL OR fb.matched IS TRUE)
              AND (CASE WHEN dm.cycle_id IS NOT NULL THEN dm.strategy_exit_policy ELSE fb.strategy_exit_policy END)
                = c.exit_target #> '{evidence,portfolio,exitPolicy}'
              AND (c.exit_target #> '{evidence,portfolio,entryFeatureFlags}' IS NULL
                OR (CASE WHEN dm.cycle_id IS NOT NULL THEN dm.strategy_feature_flags ELSE fb.strategy_feature_flags END)
                  = c.exit_target #> '{evidence,portfolio,entryFeatureFlags}')
          ))) AS bound
      FROM native_protection_cancel_commands c JOIN intents i USING (intent_id)
      WHERE i.cycle_id = ${cycleId} AND NOT c.reanchor
        AND (${managedSymbol ?? null}::text IS NULL OR i.symbol = ${managedSymbol ?? null})
        AND (${cutoff}::timestamptz IS NULL OR c.requested_at < ${cutoff}::timestamptz)
      ORDER BY c.requested_at, c.broker_order_id COLLATE "C" LIMIT 1
    `
        : sql`
      SELECT c.exit_target AS target,
        to_char(c.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "requestedAt",
        (c.exit_target IS NULL OR (c.exit_target ->> 'cycleId' = i.cycle_id
          AND c.exit_target #>> '{evidence,portfolio,brokerState,account,accountId}' = c.account_id
          AND EXISTS (
            SELECT 1 FROM autonomous_cycle_shadow_decisions d
            WHERE d.cycle_id = i.cycle_id
              AND d.decision_hash = c.exit_target ->> 'entryDecisionHash'
              AND ${jsonbValue('d.document', DecisionDocumentPaths.strategyExitPolicy)}
                = c.exit_target #> '{evidence,portfolio,exitPolicy}'
              AND (c.exit_target #> '{evidence,portfolio,entryFeatureFlags}' IS NULL
                OR ${jsonbValue('d.document', DecisionDocumentPaths.strategyFeatureFlags)}
                  = c.exit_target #> '{evidence,portfolio,entryFeatureFlags}')
          ))) AS bound
      FROM native_protection_cancel_commands c JOIN intents i USING (intent_id)
      WHERE i.cycle_id = ${cycleId} AND NOT c.reanchor
        AND (${managedSymbol ?? null}::text IS NULL OR i.symbol = ${managedSymbol ?? null})
        AND (${cutoff}::timestamptz IS NULL OR c.requested_at < ${cutoff}::timestamptz)
      ORDER BY c.requested_at, c.broker_order_id COLLATE "C" LIMIT 1
    `,
    )
    if (
      request?.target !== undefined &&
      request.target !== null &&
      (request.target.cycleId !== cycleId ||
        request.target.entryDecisionHash !== entryDecisionHash ||
        request.target.observedAt > request.requestedAt)
    )
      return yield* operationalError({
        component: 'database',
        operation: 'jev-position',
        message: 'Protection cancellation exit evidence differs from its durable entry binding',
      })
    const [disposals] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([JevInventoryDebitSchema]),
      strictParseOptions,
    )(
      yield* useMetadata
        ? sql`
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
              AND to_regclass('pg_temp.autonomous_cycle_paper_closures') IS NULL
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
            FROM public.autonomous_cycle_paper_close_replans r
            LEFT JOIN public.execution_cycle_close_replan_metadata rm
              ON rm.content_hash = r.content_hash
            LEFT JOIN LATERAL (
              SELECT
                ${jsonbText('r.document', ClosureDocumentPaths.entryDecisionHash)} AS entry_decision_hash,
                ${jsonbValue('r.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
              WHERE rm.content_hash IS NULL
              OFFSET 0
            ) fb ON rm.content_hash IS NULL
            WHERE to_regclass('pg_temp.autonomous_cycle_paper_close_replans') IS NULL
              AND r.cycle_id = i.cycle_id
            UNION ALL
            SELECT
              ${jsonbText('r.document', ClosureDocumentPaths.entryDecisionHash)} AS entry_decision_hash,
              ${jsonbValue('r.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
            FROM autonomous_cycle_paper_close_replans r
            WHERE to_regclass('pg_temp.autonomous_cycle_paper_close_replans') IS NOT NULL
              AND r.cycle_id = i.cycle_id
          ) close_plan
          WHERE close_plan.entry_decision_hash = ${entryDecisionHash}
            AND close_plan.ordered_intent_ids ? i.intent_id
        )))
  `
        : sql`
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
            SELECT cycle_id, document FROM autonomous_cycle_paper_closures
            UNION ALL
            SELECT cycle_id, document FROM autonomous_cycle_paper_close_replans
          ) close_plan
          WHERE close_plan.cycle_id = i.cycle_id
            AND ${jsonbText('close_plan.document', ClosureDocumentPaths.entryDecisionHash)} = ${entryDecisionHash}
            AND ${jsonbValue('close_plan.document', ClosureDocumentPaths.orderedIntentIds)} ? i.intent_id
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
        request.target !== null &&
        (request.target.reason === JevExitReason.ProfitTarget ||
          (request.target.reason === JevExitReason.ProtectionReleased &&
            request.target.evidence.portfolio.purpose === JevPurpose.Manage &&
            request.target.evidence.portfolio.profitExitRequested)),
      protectionDisposals: disposals,
    }
  })

export const makeJevPositionStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  return {
    read: ({ cycleId, entryDecisionHash, brokerState, managedSymbol }) =>
      Effect.gen(function* () {
        // Extract all needed fields from the potentially multi-MB TOASTed decision document in one pass.
        const useMetadata = yield* hasCloseBindingMetadata(sql)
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
          yield* useMetadata
            ? sql`
          SELECT
            CASE WHEN meta.cycle_id IS NOT NULL THEN meta.ordered_intent_ids ELSE fb.ordered_intent_ids END AS "orderedIntentIds",
            CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_exit_policy ELSE fb.strategy_exit_policy END AS "exitPolicy",
            CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_xenon_history ELSE fb.strategy_xenon_history END AS "xenonHistory",
            CASE WHEN meta.cycle_id IS NOT NULL THEN meta.strategy_feature_flags ELSE fb.strategy_feature_flags END AS "entryFeatureFlags",
            CASE WHEN meta.cycle_id IS NOT NULL THEN meta.protocol_schema_version ELSE fb.protocol_schema_version END AS "protocolVersion",
            CASE WHEN meta.cycle_id IS NOT NULL THEN meta.protocol_equity_policy_hash ELSE fb.protocol_equity_policy_hash END AS "equityPolicyHash"
          FROM autonomous_cycles AS cycle
          LEFT JOIN execution_shadow_decision_metadata AS meta
            ON meta.cycle_id = cycle.cycle_id
            AND meta.decision_hash = ${entryDecisionHash}
            AND meta.strategy_exit_policy IS NOT NULL
            AND to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
          LEFT JOIN LATERAL (
            SELECT
              doc."orderedIntentIds" AS ordered_intent_ids,
              doc."strategyDecision" -> 'exitPolicy' AS strategy_exit_policy,
              doc."strategyDecision" #> '{evidence,observation,xenonHistory}' AS strategy_xenon_history,
              doc."strategyDecision" -> 'featureFlags' AS strategy_feature_flags,
              doc."strategyDecision" #>> '{evidence,observation,protocol,schemaVersion}' AS protocol_schema_version,
              doc."strategyDecision" #>> '{evidence,observation,protocol,equityPolicyHash}' AS protocol_equity_policy_hash,
              true AS matched
            FROM autonomous_cycle_shadow_decisions AS decision
            CROSS JOIN LATERAL jsonb_to_record(decision.document) AS doc(
              "orderedIntentIds" jsonb,
              "strategyDecision" jsonb
            )
            WHERE meta.cycle_id IS NULL
              AND decision.cycle_id = cycle.cycle_id
              AND decision.decision_hash = ${entryDecisionHash}
            OFFSET 0
          ) AS fb ON meta.cycle_id IS NULL
          WHERE cycle.cycle_id = ${cycleId}
            AND (meta.cycle_id IS NOT NULL OR fb.matched IS TRUE)
        `
            : sql`
          SELECT
            doc."orderedIntentIds" AS "orderedIntentIds",
            doc."strategyDecision" -> 'exitPolicy' AS "exitPolicy",
            doc."strategyDecision" #> '{evidence,observation,xenonHistory}' AS "xenonHistory",
            doc."strategyDecision" -> 'featureFlags' AS "entryFeatureFlags",
            doc."strategyDecision" #>> '{evidence,observation,protocol,schemaVersion}' AS "protocolVersion",
            doc."strategyDecision" #>> '{evidence,observation,protocol,equityPolicyHash}' AS "equityPolicyHash"
          FROM autonomous_cycle_shadow_decisions AS decision
          CROSS JOIN LATERAL jsonb_to_record(decision.document) AS doc(
            "orderedIntentIds" jsonb,
            "strategyDecision" jsonb
          )
          WHERE decision.cycle_id = ${cycleId} AND decision.decision_hash = ${entryDecisionHash}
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
        yield* verifyJevPortfolioSourcesWithOptions(sql, cycleId, portfolio, { skipAlreadyReadSelfChecks: true })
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

export const JevPositionStoreLive = Layer.effect(JevPositionStore, makeJevPositionStore)
