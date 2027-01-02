import { entryFeatureFlagsVersion } from '../../feature-flags/catalog'
import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'
import type { Fragment } from 'effect/sql/Statement'

import {
  CryptoFeeTierSchema,
  cryptoTakerFeeBps,
  effectiveCryptoFeeTier,
  type CryptoTakerFeeBps,
} from '../../broker/crypto-fees'
import type { BrokerStateVersion } from '../../execution/broker-state-cache'
import {
  Authority,
  KillState,
  PositiveMicrosSchema,
  RiskOutcome,
  SignedMicrosSchema,
  UnsignedMicrosSchema,
} from '../../execution/contracts'
import { legacyExecutionAuthorityToken } from '../../execution/legacy-wire'
import {
  isExecutionMandateFailureRestriction,
  isExecutionMandateRecoveryRestriction,
  isRetiredOneShotMandateRestriction,
} from '../../execution/mandate'
import { JEV_PROTOCOL_VERSIONS } from '../../jev/protocol-registry'
import { v60EquityPolicyHashes, v61EquityPolicyHash, v62EquityPolicyHash } from '../../jev/protocol-schema'
import { riskContextFromRow } from '../../reconciliation/algebra'
import {
  IsoDateSchema,
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcDatabaseInstantSchema,
  UtcInstantSchema as UtcInstant,
  strictParseOptions,
} from '../../schemas'
import type { ReconciliationRiskContext } from '../../reconciliation/broker-model'
import { brokerActivitySourceContentIsConsistent } from '../broker-activity-conflicts'
import { readOnlyTerminalSubmitRecoveryAtReconciliation } from '../broker-observations/shared'
import { databaseUtcInstant, type DatabaseClock } from '../clock'
import { feeActivitiesCovered } from '../fee-posting'
import {
  DecisionDeltaRiskPaths,
  DecisionDocumentPaths,
  FeeDataJsonbPaths,
  jsonbInteger,
  jsonbText,
  jsonbTimestamptz,
  jsonbValue,
} from '../jsonb-paths'
import {
  firstSessionEquityQuery,
  peakEquityQuery,
  sessionDrawdownQuery,
  type ReplayOpeningEquity,
} from '../risk-valuation-query'
import {
  fromDecision,
  runStore,
  storeError,
  type FinalExecutionRiskContext,
  type ReconciliationStoreError,
} from './types'

const SessionDrawdownRowSchema = Schema.Struct({
  highWaterEquityMicros: SignedMicrosSchema,
  maxDrawdownBpsFloor: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
})

const priorSessionHaltQuery = (sql: PgClient.PgClient, accountId: string, observedAt: string) => sql`
  EXISTS (
    SELECT 1 FROM mutation_events AS event
    JOIN intents AS intent ON intent.intent_id = event.intent_id
    WHERE intent.account_id = ${accountId}
      AND event.event_type = 'SUBMIT_DENIED'
      AND event.denial_reason = 'SESSION_DRAWDOWN_HALTED'
      AND event.occurred_at >= (boundary.trading_date::timestamp AT TIME ZONE 'America/New_York')
      AND event.occurred_at <= ${observedAt}::timestamptz
  )
`

const FinalExecutionRiskContextRow = Schema.Tuple([
  Schema.Struct({
    daily_traded_notional_micros: UnsignedMicrosSchema,
    day_start_equity_micros: Schema.NullOr(SignedMicrosSchema),
    peak_equity_micros: Schema.NullOr(SignedMicrosSchema),
    prior_session_halt: Schema.Boolean,
    session_drawdown: Schema.NullOr(SessionDrawdownRowSchema),
    committed_xenon_triple_risk: Schema.Boolean,
    committed_entry_reference_price_micros: Schema.NullOr(PositiveMicrosSchema),
    committed_f1_hedge_held_dir_symbols: Schema.NullOr(Schema.Array(NonEmptyString)),
  }),
])

const ReconciliationRiskContextRow = Schema.Tuple([
  Schema.Struct({
    trading_date: IsoDateSchema,
    authority_schema_version: Schema.NullOr(Schema.Literal('bayn.paper-authority.v1')),
    authority_generation_hash: Schema.NullOr(Sha256),
    authority_maximum: Schema.NullOr(Schema.Enum(Authority)),
    authority_effective: Schema.NullOr(Schema.Enum(Authority)),
    authority_kill: Schema.NullOr(Schema.Enum(KillState)),
    authority_reason: Schema.NullOr(NonEmptyString),
    authority_version: Schema.NullOr(Schema.String),
    authority_updated_at: Schema.NullOr(UtcDatabaseInstantSchema),
    authority_observed_at: Schema.NullOr(Schema.Date),
    daily_traded_notional_micros: UnsignedMicrosSchema,
    day_start_equity_micros: SignedMicrosSchema,
    peak_equity_micros: SignedMicrosSchema,
    prior_session_halt: Schema.Boolean,
    session_drawdown: Schema.NullOr(SessionDrawdownRowSchema),
  }),
])

const decodeFinalExecutionRiskContext = Schema.decodeUnknownEffect(FinalExecutionRiskContextRow, strictParseOptions)
const decodeRiskContext = Schema.decodeUnknownEffect(ReconciliationRiskContextRow, strictParseOptions)

const isTransientReconciliationRestriction = (reason: string | null): boolean =>
  reason === 'reconciliation pass incomplete' ||
  (reason?.startsWith('reconciliation discrepancy ') === true && isExecutionMandateFailureRestriction(reason))

const isRecoverableRestriction = (reason: string | null): boolean =>
  isExecutionMandateRecoveryRestriction(reason ?? undefined) || isRetiredOneShotMandateRestriction(reason ?? undefined)

const shouldPromoteRestrictionReason = (currentReason: string | null, nextReason: string): boolean =>
  (isRecoverableRestriction(currentReason) && !isRecoverableRestriction(nextReason)) ||
  (currentReason === 'reconciliation pass incomplete' && nextReason.startsWith('reconciliation discrepancy ')) ||
  (isTransientReconciliationRestriction(currentReason) &&
    !isTransientReconciliationRestriction(nextReason) &&
    isExecutionMandateFailureRestriction(nextReason))

const archivedCryptoFeeTierJevProtocolVersions = [
  'bayn.jev.protocol.v33',
  'bayn.jev.protocol.v34',
  'bayn.jev.protocol.v35',
  'bayn.jev.protocol.v36',
  'bayn.jev.protocol.v37',
  'bayn.jev.protocol.v38',
  'bayn.jev.protocol.v39',
] as const

const cryptoFeeTierJevProtocolVersions = [
  ...archivedCryptoFeeTierJevProtocolVersions,
  ...JEV_PROTOCOL_VERSIONS,
] as const

const verifiedCommittedEntryProtocolPolicies = Object.freeze([
  ...v60EquityPolicyHashes.map((equityPolicyHash) => ({
    protocolVersion: 'bayn.jev.protocol.v60' as const,
    equityPolicyHash,
  })),
  { protocolVersion: 'bayn.jev.protocol.v61' as const, equityPolicyHash: v61EquityPolicyHash },
  { protocolVersion: 'bayn.jev.protocol.v62' as const, equityPolicyHash: v62EquityPolicyHash },
])

const verifiedCommittedEntryProtocolVersions = verifiedCommittedEntryProtocolPolicies.map(
  (entry) => entry.protocolVersion,
)
const verifiedCommittedEntryEquityPolicyHashes = verifiedCommittedEntryProtocolPolicies.map(
  (entry) => entry.equityPolicyHash,
)

const verifiedCommittedEntryProtocolMatch = (
  sql: PgClient.PgClient,
  protocolVersionSql: Fragment,
  equityPolicyHashSql: Fragment,
): Fragment => sql`
  EXISTS (
    SELECT 1
    FROM unnest(
      ${verifiedCommittedEntryProtocolVersions}::text[],
      ${verifiedCommittedEntryEquityPolicyHashes}::text[]
    ) AS verified(protocol_version, equity_policy_hash)
    WHERE verified.protocol_version = ${protocolVersionSql}
      AND verified.equity_policy_hash = ${equityPolicyHashSql}
  )
`

export const restrictAuthority = (
  sql: PgClient.PgClient,
  reason: string,
  updatedAt: string,
): Effect.Effect<void, ReconciliationStoreError> =>
  runStore(
    'restrict-authority',
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended('bayn.paper-authority-generation.v1', 0)
          )
        `
        const existing = yield* sql<{
          effective: Authority
          kill_state: KillState
          reason: string | null
        }>`
          SELECT effective, kill_state, reason
          FROM authority_state
          WHERE singleton
          FOR UPDATE
        `
        const state = existing[0]
        if (state === undefined) {
          return yield* storeError(
            'restrict-authority',
            'invariant',
            'authority restriction requires initialized durable authority state',
          )
        }
        const isRestricted = state.effective === Authority.Observe && state.kill_state === KillState.Active
        const promoteReason = isRestricted && shouldPromoteRestrictionReason(state.reason, reason)
        if (isRestricted && !promoteReason) return

        const restricted = yield* sql<Record<string, unknown>>`
          UPDATE authority_state
          SET
            effective = 'OBSERVE',
            kill_state = 'ACTIVE',
            reason = ${reason},
            version = version + 1,
            updated_at = greatest(
              ${updatedAt}::timestamptz,
              updated_at + interval '1 millisecond'
            )
          WHERE singleton
          RETURNING singleton
        `
        if (restricted.length !== 1) {
          return yield* storeError('restrict-authority', 'invariant', 'authority restriction was not durably applied')
        }
      }),
    ),
  )

export const readFinalExecutionRiskContext = (
  sql: PgClient.PgClient,
  accountId: string,
  observedAt: string,
  replayOpening?: ReplayOpeningEquity,
  committedEntryIntentId?: string,
): Effect.Effect<FinalExecutionRiskContext, ReconciliationStoreError> =>
  runStore(
    'risk-context',
    Effect.gen(function* () {
      // The final account read may have breached between persisted valuations.
      // A dedicated receipt keeps that halt distinct from the lifetime dollar limit.
      const priorSessionHalt =
        committedEntryIntentId === undefined ? sql`false` : priorSessionHaltQuery(sql, accountId, observedAt)
      // The bid used to approve a short is distinct from its discounted sell limit.
      // Read the exact approved leg at either scale, never a sibling's quote.
      const committedEntryQuery =
        committedEntryIntentId === undefined
          ? sql`SELECT false AS triple_risk, NULL::text AS reference_price_micros, NULL::jsonb AS f1_hedge_held_dir_symbols`
          : sql`WITH entry_scope AS MATERIALIZED (
                SELECT
                  intent.intent_id,
                  intent.symbol,
                  intent.authority_generation_hash,
                  intent.decision_hash,
                  intent.policy_hash,
                  cycle.cycle_id,
                  cycle.decision_hash AS cycle_decision_hash
                FROM intents AS intent
                JOIN autonomous_cycles AS cycle
                  ON cycle.cycle_id = intent.cycle_id
                  AND cycle.account_id = intent.account_id
                WHERE intent.intent_id = ${committedEntryIntentId}
                  AND intent.account_id = ${accountId}
              ), entry_meta AS MATERIALIZED (
                SELECT
                  meta.mode,
                  meta.dispatchable,
                  meta.account_id,
                  meta.authority_generation_hash,
                  meta.strategy_decision_hash,
                  meta.policy_hash,
                  meta.ordered_intent_ids,
                  meta.delta_risk_bindings,
                  meta.risk_policy_schema_version,
                  meta.strategy_decision_schema_version,
                  meta.protocol_schema_version,
                  meta.strategy_observation_equity_policy_hash,
                  meta.strategy_feature_flags,
                  meta.strategy_exit_plans,
                  meta.strategy_observation_xenon_filled_symbols
                FROM entry_scope AS scope
                JOIN execution_shadow_decision_metadata AS meta
                  ON meta.cycle_id = scope.cycle_id
                  AND meta.decision_hash = scope.cycle_decision_hash
                WHERE meta.metadata_version >= 2
                  AND to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
              )
              SELECT
                meta.strategy_feature_flags IN (
                  ${JSON.stringify({
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: true,
                    xenonObservedRanking: false,
                  })}::jsonb,
                  ${JSON.stringify({
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: true,
                    xenonObservedRanking: true,
                  })}::jsonb
                ) AS triple_risk,
                leg.risk ->> 'referencePriceMicros' AS reference_price_micros,
                CASE
                  WHEN (meta.strategy_exit_plans -> scope.symbol #>> '{levels,source,tag}') = 'F1_MEGA_HEDGE'
                    AND jsonb_typeof(meta.strategy_observation_xenon_filled_symbols) = 'array'
                    AND jsonb_array_length(meta.strategy_observation_xenon_filled_symbols) > 0
                  THEN meta.strategy_observation_xenon_filled_symbols
                  ELSE NULL::jsonb
                END AS f1_hedge_held_dir_symbols
              FROM entry_scope AS scope
              CROSS JOIN entry_meta AS meta
              CROSS JOIN LATERAL jsonb_array_elements(meta.delta_risk_bindings)
                WITH ORDINALITY AS leg(risk, ordinal)
              WHERE meta.mode = ${legacyExecutionAuthorityToken}
                AND meta.dispatchable
                AND meta.account_id = ${accountId}
                AND scope.authority_generation_hash = meta.authority_generation_hash
                AND scope.decision_hash = meta.strategy_decision_hash
                AND scope.policy_hash = meta.policy_hash
                AND (meta.ordered_intent_ids -> (leg.ordinal::int - 1)) = to_jsonb(scope.intent_id)
                AND (leg.risk ->> 'decisionIntentId') = scope.intent_id
                AND (leg.risk ->> 'outcome') = ${RiskOutcome.Approved}
                AND (leg.risk ->> 'referencePriceMicros') IS NOT NULL
                AND meta.risk_policy_schema_version = 'bayn.execution-risk-policy.v8'
                AND meta.strategy_decision_schema_version = 'bayn.jev-entry-target.v7'
                AND ${verifiedCommittedEntryProtocolMatch(
                  sql,
                  sql`meta.protocol_schema_version`,
                  sql`meta.strategy_observation_equity_policy_hash`,
                )}
              UNION ALL
              SELECT
                (${jsonbValue('decision.document', DecisionDocumentPaths.strategyFeatureFlags)}) IN (
                  ${JSON.stringify({
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: true,
                    xenonObservedRanking: false,
                  })}::jsonb,
                  ${JSON.stringify({
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: true,
                    xenonObservedRanking: true,
                  })}::jsonb
                ) AS triple_risk,
                ${jsonbText('leg.risk', DecisionDeltaRiskPaths.referencePriceMicros)} AS reference_price_micros,
                CASE
                  WHEN ((${jsonbValue('decision.document', DecisionDocumentPaths.strategyExitPolicy)}) -> 'plans' -> scope.symbol #>> '{levels,source,tag}') = 'F1_MEGA_HEDGE'
                    AND jsonb_typeof(${jsonbValue('decision.document', DecisionDocumentPaths.strategyObservationXenonFilledSymbols)}) = 'array'
                    AND jsonb_array_length(${jsonbValue('decision.document', DecisionDocumentPaths.strategyObservationXenonFilledSymbols)}) > 0
                  THEN ${jsonbValue('decision.document', DecisionDocumentPaths.strategyObservationXenonFilledSymbols)}
                  ELSE NULL::jsonb
                END AS f1_hedge_held_dir_symbols
              FROM entry_scope AS scope
              JOIN autonomous_cycle_shadow_decisions AS stored
                ON stored.cycle_id = scope.cycle_id
                AND stored.decision_hash = scope.cycle_decision_hash
              CROSS JOIN LATERAL (SELECT cycle_decision_document(stored.document) AS document OFFSET 0) decision
              CROSS JOIN LATERAL jsonb_array_elements(${jsonbValue('decision.document', DecisionDocumentPaths.deltaRisk)})
                WITH ORDINALITY AS leg(risk, ordinal)
              WHERE NOT EXISTS (SELECT 1 FROM entry_meta)
                AND ${jsonbText('decision.document', DecisionDocumentPaths.mode)} = ${legacyExecutionAuthorityToken}
                AND (${jsonbValue('decision.document', DecisionDocumentPaths.dispatchable)}) = 'true'::jsonb
                AND ${jsonbText('decision.document', DecisionDocumentPaths.bindingsAccountId)} = ${accountId}
                AND scope.authority_generation_hash = ${jsonbText('decision.document', DecisionDocumentPaths.bindingsAuthorityGenerationHash)}
                AND scope.decision_hash = ${jsonbText('decision.document', DecisionDocumentPaths.bindingsStrategyDecisionHash)}
                AND scope.policy_hash = ${jsonbText('decision.document', DecisionDocumentPaths.bindingsPolicyHash)}
                AND (${jsonbValue('decision.document', DecisionDocumentPaths.orderedIntentIds)}) -> (leg.ordinal::int - 1) = to_jsonb(scope.intent_id)
                AND ${jsonbText('leg.risk', DecisionDeltaRiskPaths.intentId)} = scope.intent_id
                AND ${jsonbText('leg.risk', DecisionDeltaRiskPaths.outcome)} = ${RiskOutcome.Approved}
                AND ${jsonbText('leg.risk', DecisionDeltaRiskPaths.referencePriceMicros)} IS NOT NULL
                AND ${jsonbText('decision.document', DecisionDocumentPaths.riskPolicySchemaVersion)} = 'bayn.execution-risk-policy.v8'
                AND ${jsonbText('decision.document', DecisionDocumentPaths.strategySchemaVersion)} = 'bayn.jev-entry-target.v7'
                AND ${verifiedCommittedEntryProtocolMatch(
                  sql,
                  jsonbText('decision.document', DecisionDocumentPaths.strategyObservationProtocolVersion),
                  jsonbText('decision.document', DecisionDocumentPaths.strategyObservationEquityPolicyHash),
                )}`
      const [row] = yield* sql<Record<string, unknown>>`
        WITH boundary AS (
          SELECT (${observedAt}::timestamptz AT TIME ZONE 'America/New_York')::date AS trading_date
        )
        SELECT coalesce((
          SELECT sum(transaction.notional_micros)::text
          FROM accounting_transactions AS transaction
          WHERE transaction.account_id = ${accountId}
            AND transaction.occurred_at <= ${observedAt}
            AND (transaction.occurred_at AT TIME ZONE 'America/New_York')::date = boundary.trading_date
        ), '0') AS daily_traded_notional_micros,
        (
          ${firstSessionEquityQuery(sql, accountId, observedAt, replayOpening?.firstSession)}
        ) AS day_start_equity_micros,
        (
          ${peakEquityQuery(sql, accountId, observedAt, replayOpening?.peakEquityMicros)}
        ) AS peak_equity_micros,
        (
          ${
            committedEntryIntentId === undefined
              ? sql`NULL::jsonb`
              : sessionDrawdownQuery(sql, accountId, observedAt, replayOpening?.firstSession)
          }
        ) AS session_drawdown,
        ${priorSessionHalt} AS prior_session_halt,
        coalesce(entry.triple_risk, false) AS committed_xenon_triple_risk,
        entry.reference_price_micros AS committed_entry_reference_price_micros,
        entry.f1_hedge_held_dir_symbols AS committed_f1_hedge_held_dir_symbols
        FROM boundary
        LEFT JOIN (${committedEntryQuery}) AS entry ON true
      `.pipe(Effect.flatMap(decodeFinalExecutionRiskContext))
      if (row.peak_equity_micros === null) {
        return yield* storeError(
          'risk-context',
          'invariant',
          'durable peak equity is unavailable for final execution authorization',
        )
      }
      return {
        dailyTradedNotionalMicros: row.daily_traded_notional_micros,
        dayStartEquityMicros: row.day_start_equity_micros,
        peakEquityMicros: row.peak_equity_micros,
        ...(row.session_drawdown === null
          ? {}
          : { sessionDrawdown: { ...row.session_drawdown, priorDenial: row.prior_session_halt } }),
        ...(committedEntryIntentId === undefined ? {} : { committedXenonTripleRisk: row.committed_xenon_triple_risk }),
        ...(row.committed_entry_reference_price_micros === null
          ? {}
          : { committedEntryReferencePriceMicros: row.committed_entry_reference_price_micros }),
        ...(row.committed_f1_hedge_held_dir_symbols === null
          ? {}
          : { committedF1HedgeHeldDirSymbols: row.committed_f1_hedge_held_dir_symbols }),
      }
    }),
  )

// Both ordinary submissions and protection releases depend on the same posted cash and activity evidence.
export const currentAccountPostingBasis = (sql: PgClient.PgClient, accountId: string, reconciledAt: string) =>
  sql`NOT EXISTS (SELECT 1 FROM broker_fee_accruals WHERE account_id = ${accountId} AND posted_at IS NULL)
      AND ${feeActivitiesCovered(sql, accountId, sql`${reconciledAt}::timestamptz`)}
      AND NOT EXISTS (SELECT 1 FROM broker_cash_settlements WHERE account_id = ${accountId}
        AND (posted_at IS NULL OR posted_at > ${reconciledAt}::timestamptz))
      AND NOT EXISTS (SELECT 1 FROM broker_fee_match_corrections WHERE account_id = ${accountId}
        AND (posted_at IS NULL OR posted_at > ${reconciledAt}::timestamptz
          OR ${jsonbTimestamptz('data', FeeDataJsonbPaths.readEvidenceObservedAt)} > ${reconciledAt}::timestamptz))
      AND NOT EXISTS (SELECT 1 FROM broker_activity_events WHERE account_id = ${accountId}
        AND recorded_at > ${reconciledAt}::timestamptz)
      AND (${brokerActivitySourceContentIsConsistent(sql, accountId)})
      AND NOT EXISTS (SELECT 1 FROM broker_activity_source_conflicts WHERE account_id = ${accountId}
        AND recorded_at > ${reconciledAt}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM broker_activity_coverage_receipts WHERE account_id = ${accountId}
        AND status = 'POISONED')`

/** A candidate check has no reserved start. Final submission may exclude only its own. */
export const brokerReconciliationVersionMatches = (
  sql: PgClient.PgClient,
  accountId: string,
  version: BrokerStateVersion,
  intentId: string | null,
) => sql`(
      (SELECT reconciliation_id FROM reconciliations WHERE account_id = ${accountId}
        ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1) = ${version.reconciliationId}
      AND EXISTS (SELECT 1 FROM reconciliations WHERE account_id = ${accountId}
        AND reconciliation_id = ${version.reconciliationId}
        AND reconciled_at = ${version.reconciledAt}::timestamptz AND status = 'EXACT')
      AND EXISTS (SELECT 1 FROM authority_state WHERE generation_hash = ${version.authorityGenerationHash}
        AND version = ${version.authorityVersion}::bigint)
      AND NOT EXISTS (SELECT 1 FROM native_protection_cancel_commands c WHERE c.account_id = ${accountId}
        AND c.requested_at >= ${version.reconciledAt}::timestamptz)
      AND NOT EXISTS (
        SELECT 1 FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
        WHERE intent.account_id = ${accountId} AND mutation.occurred_at >= ${version.reconciledAt}::timestamptz
          AND NOT (${intentId}::text IS NOT NULL AND mutation.intent_id = ${intentId}
            AND mutation.event_type = 'SUBMIT_STARTED')
          AND NOT ${readOnlyTerminalSubmitRecoveryAtReconciliation(sql, version.reconciledAt)}
      )
      AND (${currentAccountPostingBasis(sql, accountId, version.reconciledAt)})
      AND NOT EXISTS (SELECT 1 FROM broker_events WHERE account_id = ${accountId}
        AND observed_at > ${version.reconciledAt}::timestamptz)
    )`

export const brokerReconciliationVersionIsCurrent = (
  sql: PgClient.PgClient,
  accountId: string,
  version: BrokerStateVersion,
) =>
  runStore(
    'risk-context',
    sql`SELECT ${brokerReconciliationVersionMatches(sql, accountId, version, null)} IS TRUE AS valid`.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ valid: Schema.Boolean })]), strictParseOptions),
      ),
      Effect.map(([row]) => row.valid),
    ),
  )

/** Called under the account writer fence; the current durable start reserves this cache version. */
export const verifyBrokerStateVersion = (
  sql: PgClient.PgClient,
  accountId: string,
  version: BrokerStateVersion,
  intentId: string,
  requireCryptoEntryFeeBound: boolean,
): Effect.Effect<CryptoTakerFeeBps | null, ReconciliationStoreError> =>
  runStore(
    'risk-context',
    Effect.gen(function* () {
      const [row] = yield* sql<Record<string, unknown>>`
        SELECT ${brokerReconciliationVersionMatches(sql, accountId, version, intentId)} AS valid
  `.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ valid: Schema.NullOr(Schema.Boolean) })]),
            strictParseOptions,
          ),
        ),
      )
      if (row.valid !== true)
        return yield* storeError(
          'risk-context',
          'invariant',
          'cached broker reconciliation version changed before submit',
        )
      if (!requireCryptoEntryFeeBound) return null
      const [fee] = yield* sql`
        SELECT
          ${jsonbInteger('d.document', DecisionDocumentPaths.strategyObservationAccountCryptoFeeTier)} AS tier,
          ${jsonbText('d.document', DecisionDocumentPaths.strategyObservationAccountObservedAt)} AS account_observed_at,
          ${jsonbText('d.document', DecisionDocumentPaths.strategyObservationObservedAt)} AS priced_at
        FROM intents i
        JOIN autonomous_cycles c ON c.cycle_id = i.cycle_id
        JOIN autonomous_cycle_shadow_decisions stored ON stored.cycle_id = c.cycle_id AND stored.decision_hash = c.decision_hash
        CROSS JOIN LATERAL (SELECT cycle_decision_document(stored.document) AS document OFFSET 0) d
        WHERE i.intent_id = ${intentId} AND i.account_id = ${accountId} AND i.side = 'BUY'
          AND i.decision_hash = ${jsonbText('d.document', DecisionDocumentPaths.bindingsStrategyDecisionHash)}
          AND ${jsonbText('d.document', DecisionDocumentPaths.bindingsAccountId)} = ${accountId}
          AND ${jsonbText('d.document', DecisionDocumentPaths.strategyObservationProtocolVersion)} IN ${sql.in(cryptoFeeTierJevProtocolVersions)}
          AND (
            ${jsonbText('d.document', DecisionDocumentPaths.strategySchemaVersion)} = 'bayn.jev-entry-target.v7'
            OR (${jsonbText('d.document', DecisionDocumentPaths.strategySchemaVersion)} = 'bayn.entry-ablation-target.v1'
              AND ${jsonbText('d.document', DecisionDocumentPaths.strategyPolicySchemaVersion)} = 'bayn.entry-ablation-policy.v1')
            OR (${jsonbText('d.document', DecisionDocumentPaths.strategySchemaVersion)} = 'bayn.repeated-momentum-target.v1'
              AND ${jsonbText('d.document', DecisionDocumentPaths.strategyPolicySchemaVersion)} = 'bayn.repeated-momentum-policy.v1')
            OR (${jsonbText('d.document', DecisionDocumentPaths.strategySchemaVersion)} = 'bayn.intraday-alpha-target.v1'
              AND ${jsonbText('d.document', DecisionDocumentPaths.strategyPolicySchemaVersion)} = 'bayn.intraday-alpha-policy.v1')
            OR (${jsonbText('d.document', DecisionDocumentPaths.strategySchemaVersion)} IN ('bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
              AND ${jsonbText('d.document', DecisionDocumentPaths.strategyPolicySchemaVersion)} IN ('bayn.intraday-alpha-policy.v2', 'bayn.intraday-alpha-policy.v3', 'bayn.intraday-alpha-policy.v4'))
          )
          AND ${jsonbText('d.document', DecisionDocumentPaths.strategyObservationAccountSchemaVersion)} = 'bayn.paper-account-snapshot.v2'
          AND ${jsonbText('d.document', DecisionDocumentPaths.strategyObservationAccountId)} = ${accountId}
          AND (${jsonbValue('d.document', DecisionDocumentPaths.strategyObservationAccount)}) ? 'cryptoFeeTier'
          AND (${jsonbValue('d.document', DecisionDocumentPaths.orderedIntentIds)}) @> ${JSON.stringify([intentId])}::jsonb
      `.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([
              Schema.Struct({
                tier: Schema.NullOr(CryptoFeeTierSchema),
                account_observed_at: UtcInstant,
                priced_at: UtcInstant,
              }),
            ]),
            strictParseOptions,
          ),
        ),
      )
      return cryptoTakerFeeBps(effectiveCryptoFeeTier(fee.tier, fee.account_observed_at, fee.priced_at))
    }),
  )

export const readReconciliationRiskContext = (
  sql: PgClient.PgClient,
  clock: DatabaseClock,
  accountId: string,
  reconciledAt: string,
  unknownMutationCount: number,
  replayOpening?: ReplayOpeningEquity,
): Effect.Effect<ReconciliationRiskContext, ReconciliationStoreError> =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const [riskContextRow] = yield* sql<Record<string, unknown>>`
        WITH boundary AS (
          SELECT (${reconciledAt}::timestamptz AT TIME ZONE 'America/New_York')::date AS trading_date
        )
        SELECT
          boundary.trading_date::text AS trading_date,
          authority.schema_version AS authority_schema_version,
          authority.generation_hash AS authority_generation_hash,
          authority.maximum AS authority_maximum,
          authority.effective AS authority_effective,
          authority.kill_state AS authority_kill,
          authority.reason AS authority_reason,
          authority.version::text AS authority_version,
          ${databaseUtcInstant(sql, sql`authority.updated_at`)} AS authority_updated_at,
          CASE WHEN authority.singleton IS NULL THEN NULL ELSE ${clock.now} END AS authority_observed_at,
          coalesce((
            SELECT sum(transaction.notional_micros)::text
            FROM accounting_transactions AS transaction
            WHERE transaction.account_id = ${accountId}
              AND transaction.occurred_at <= ${reconciledAt}
              AND (transaction.occurred_at AT TIME ZONE 'America/New_York')::date = boundary.trading_date
          ), '0') AS daily_traded_notional_micros,
          (
            ${firstSessionEquityQuery(sql, accountId, reconciledAt, replayOpening?.firstSession)}
          ) AS day_start_equity_micros,
          (
            ${peakEquityQuery(sql, accountId, reconciledAt, replayOpening?.peakEquityMicros)}
          ) AS peak_equity_micros,
          ${priorSessionHaltQuery(sql, accountId, reconciledAt)} AS prior_session_halt,
          (
            ${sessionDrawdownQuery(sql, accountId, reconciledAt, replayOpening?.firstSession)}
          ) AS session_drawdown
        FROM boundary
        LEFT JOIN authority_state AS authority ON authority.singleton
      `.pipe(Effect.flatMap(decodeRiskContext))
      return yield* fromDecision('risk-context', riskContextFromRow(riskContextRow, unknownMutationCount))
    }),
  )
